import { sha256Text } from '@glottoflux/adapters';
import {
  canonical,
  validateSession,
  type SessionStore,
  type SessionTransaction,
  type Session,
  type Book,
  type CommitResult,
  type Policy,
  type Result,
  type StoryLedgerEntry,
} from '@glottoflux/contracts';
import { prepareTransaction, reproduce, seedFor, type Page, type Fact } from '@glottoflux/application';
import { initial } from '@glottoflux/core';

const names = [
  'meta',
  'leases',
  'sessions',
  'heads',
  'policies',
  'stories',
  'exposures',
  'events',
  'operations',
  'outbox',
  'payloads',
];
const lifespan = 12000;
type Lease = { owner: string; until: number; fence: number };
type Head = {
  state: Session;
  last?: StoryLedgerEntry;
  operation?: SessionTransaction['operation'];
  ids: string[];
  exposureIds: string[];
};
function get<T>(s: IDBObjectStore, key: IDBValidKey): Promise<T | undefined> {
  return new Promise((ok, no) => {
    const r = s.get(key);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
function assert(ok: unknown, code = 'INCONSISTENT_HISTORY'): asserts ok {
  if (!ok) throw Error(code);
}
const namespace = (a: string) => 'GlottoFlux.sessions' + (a ? '.' + a : '');
function open(account: string) {
  return new Promise<IDBDatabase>((ok, no) => {
    const r = indexedDB.open(namespace(account), 1);
    r.onupgradeneeded = () => {
      for (const n of names) {
        const store = r.result.createObjectStore(n);
        if (n === 'operations') store.createIndex('byId', 'operationId', { unique: true });
        if (n === 'events') store.createIndex('page', ['journeyId', 'sequence'], { unique: true });
        if (n === 'stories') store.createIndex('frontier', ['journeyId', 'range.end'], { unique: true });
      }
    };
    r.onsuccess = () => {
      r.result.onversionchange = () => r.result.close();
      ok(r.result);
    };
    r.onblocked = () => no(Error('DATABASE_BLOCKED'));
    r.onerror = () => no(r.error);
  });
}
type Stores = (name: string) => IDBObjectStore;
async function atomic<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  fn: (s: Stores) => Promise<T>,
  stores = names,
) {
  const tx = db.transaction(stores, mode);
  const done = new Promise<void>((ok, no) => {
    tx.oncomplete = () => ok();
    tx.onabort = () => no(tx.error ?? Error('ABORTED'));
  });
  try {
    const result = await fn((n) => tx.objectStore(n));
    await done;
    return result;
  } catch (e) {
    try {
      tx.abort();
    } catch {
      /* already aborted */
    }
    await done.catch(() => {});
    throw e;
  }
}
export function browserDevice() {
  const d = localStorage.getItem('gf-device') ?? crypto.randomUUID();
  localStorage.setItem('gf-device', d);
  return d;
}
export async function erase(a: string) {
  assert(a);
  const databases = await indexedDB.databases();
  await Promise.all(
    databases
      .filter((x) => x.name === namespace(a) || x.name?.startsWith(namespace(a) + '.'))
      .map((x) => removeDatabase(x.name!)),
  );
}
function removeDatabase(a: string) {
  assert(a);
  return new Promise<void>((ok, no) => {
    const r = indexedDB.deleteDatabase(a);
    r.onsuccess = () => ok();
    r.onerror = () => no(r.error);
    r.onblocked = () => no(Error('CLOSE_OTHER_TABS'));
  });
}
export class Library implements SessionStore {
  readonly owner = crypto.randomUUID();
  private reloading: string | null = null;
  private db: IDBDatabase;
  readonly book: Book;
  readonly slot: string;
  device = '';
  id = '';
  fence = 0;
  constructor(db: IDBDatabase, book: Book, account: string) {
    this.db = db;
    this.book = book;
    this.slot = 'book:' + book.context.id + (account ? ':' + account + ':' + book.content.id : '');
  }
  static async connect(book: Book, account = '', passive = false) {
    let lib = new Library(await open(account), book, account);
    for (; account;) {
      const next = await atomic(lib.db, 'readonly', (s) => get<string>(s('meta'), ['redirect', lib.slot]));
      if (!next) break;
      lib.db.close();
      lib = new Library(await open(account + '.' + next), book, account);
    }
    lib.account = account;
    // A reload can reclaim its own slot. A newly opened tab never inherits this right.
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (!passive && nav?.type === 'reload') lib.reloading = sessionStorage.getItem(lib.slot);

    await atomic(lib.db, 'readwrite', async (s) => {
      const m = s('meta');
      lib.device = (await get<string>(m, 'device')) ?? browserDevice();
      m.put(lib.device, 'device');
    });
    return lib;
  }
  private async verify(s: Stores, id: string) {
    const state = await get<Session>(s('sessions'), id),
      head = await get<Head>(s('heads'), id);
    assert(
      validateSession(state, this.book) && head && canonical(head.state) === canonical(state),
      'INCOMPATIBLE_SESSION',
    );
    const c = state.cp;
    assert(c.journeyId === id);
    const check = async (name: string, key: IDBValidKey, x: unknown) =>
      assert(canonical(await get(s(name), key)) === canonical(x));
    const checks = [check('policies', [id, c.activePolicy.id, c.activePolicy.revision], c.activePolicy)];
    if (c.pending)
      checks.push(check('policies', [id, c.pending.policy.id, c.pending.policy.revision], c.pending.policy));
    if (head.last) {
      assert(head.last.range.end === c.storyCursor && head.last.journeyId === id);
      checks.push(check('stories', [id, head.last.id], head.last));
    } else assert(c.storyCursor === c.journeyStart);
    const evidence = new Set([
      ...head.exposureIds,
      ...(head.last?.evidenceEventIds ?? []),
      ...state.evidence,
    ]);
    for (const key of evidence) {
      checks.push(
        Promise.all([
          get<SessionTransaction['events'][number]>(s('events'), [id, key]),
          get<SessionTransaction['exposures'][number]>(s('exposures'), [id, key]),
        ]).then(([ev, x]) => {
          const e = ev?.evidence;
          assert(
            ev?.eventId === key &&
              ev.journeyId === id &&
              ev.contentVersionId === this.book.content.id &&
              ev.sequence <= c.eventWatermark &&
              e?.kind === 'progress' &&
              x?.id === key &&
              x.journeyId === id &&
              x.assetDigest === e.token.digest &&
              x.attemptId === e.token.attemptId &&
              x.startMs === e.fromMs &&
              x.endMs === e.toMs &&
              x.effectiveWallMs === e.effectiveWallMs,
          );
          const i = state.evidence.indexOf(key);
          if (i >= 0)
            assert(
              canonical(state.proofs[i]!.event) === canonical(ev) &&
                canonical(state.proofs[i]!.exposure) === canonical(x),
            );
        }),
      );
    }
    if (c.revision) {
      const op = head.operation;
      assert(
        op &&
          op.localSequence === c.revision &&
          op.journeyId === id &&
          op.operationId === canonical([op.deviceId, id, c.revision]),
      );
      checks.push(check('operations', [op.deviceId, id, c.revision], op));
      checks.push(
        get<SessionTransaction['payload']>(s('payloads'), op.payloadRef).then((p) =>
          assert(
            p?.id === op.payloadRef &&
              p.data &&
              typeof p.data === 'object' &&
              'watermark' in p.data &&
              p.data.watermark === c.eventWatermark &&
              p.data.storyCursor === c.storyCursor,
          ),
        ),
      );
      checks.push(
        get<SessionTransaction['events'][number]>(s('events'), [id, head.ids.at(-1)!]).then((ev) =>
          assert(ev?.sequence === c.eventWatermark && ev.kind === 'CHECKPOINT_SAVED'),
        ),
      );
    }
    await Promise.all(checks);
    return head;
  }
  async load(id: string): Promise<Result<Session | null>> {
    try {
      return {
        ok: true,
        value: await atomic(this.db, 'readonly', async (s) => {
          await this.available(s);
          return (await this.verify(s, id)).state;
        }),
      };
    } catch (e) {
      return { ok: false, error: { code: String(e) } };
    }
  }
  account = '';
  private async available(s: Stores) {
    assert(!(await get(s('meta'), ['redirect', this.slot])), 'STALE_WRITER');
    assert(!(await get(s('meta'), ['staging', this.slot])), 'RECOVERY_INCOMPLETE');
  }
  async archiveBranch() {
    assert(this.account && this.id);
    await atomic(this.db, 'readwrite', async (s) => {
      await this.available(s);
      const l = await get<Lease>(s('leases'), this.slot);
      assert(l?.owner === this.owner && l.fence === this.fence && l.until > Date.now(), 'STALE_WRITER');
      s('leases').delete(this.slot);
      s('meta').add(crypto.randomUUID(), ['redirect', this.slot]);
    });
  }
  async abandonStage() {
    await atomic(this.db, 'readwrite', async (s) => {
      const m = s('meta'),
        id = await get<string>(m, ['staging', this.slot]);
      assert(id, 'NO_STAGING');
      const lease = await get<Lease>(s('leases'), this.slot);
      assert(!lease || lease.until <= Date.now() || lease.owner === this.reloading, 'READ_ONLY');
      assert((await this.verify(s, id)).state.cp.revision === (await get(m, ['ack', id])), 'CONFLICT');
      m.add(crypto.randomUUID(), ['redirect', this.slot]);
    });
  }
  async reserve() {
    const fence = await atomic(this.db, 'readwrite', async (s) => {
      const l = await get<Lease>(s('leases'), this.slot);
      const fence = (l?.fence ?? 0) + 1;
      s('leases').put({ fence, owner: this.owner, until: Date.now() + lifespan }, this.slot);
      return fence;
    });
    this.fence = fence;
    this.reloading = this.owner;
    sessionStorage.setItem(this.slot, this.owner);
  }
  async staged() {
    return atomic(this.db, 'readonly', (s) => get<string>(s('meta'), ['staging', this.slot]));
  }
  async publish(id: string, n: number, v: number, cursor: number, digest: string) {
    // WebCrypto cannot be awaited in an open IDB write transaction.
    const expected = await atomic(this.db, 'readonly', async (s) =>
      canonical((await this.verify(s, id)).state),
    );
    assert((await sha256Text(expected)) === digest, 'REMOTE_STATE_MISMATCH');
    await atomic(this.db, 'readwrite', async (s) => {
      const m = s('meta');
      assert(!(await get(m, ['redirect', this.slot])), 'STALE_WRITER');
      const lease = await get<Lease>(s('leases'), this.slot);
      assert(!lease || lease.until <= Date.now() || lease.owner === this.reloading, 'READ_ONLY');
      assert((await get(m, ['staging', this.slot])) === id, 'CONFLICT');
      const h = await this.verify(s, id);
      assert(
        canonical(h.state) === expected &&
          h.state.cp.storyCursor === cursor &&
          h.state.cp.revision === n &&
          (await get(m, ['ack', id])) === n,
        'CONFLICT',
      );
      m.put(id, this.slot);
      m.put(v, ['server', id]);
      m.delete(['staging', this.slot]);
    });
  }
  async claim(policy: Policy, take = false, start?: number) {
    const result = await atomic(this.db, 'readwrite', async (s) => {
      const lease = await get<Lease>(s('leases'), this.slot);
      await this.available(s);
      const existing = await get<string>(s('meta'), this.slot);
      const busy = lease && lease.until > Date.now() && lease.owner !== this.owner;
      if (start !== undefined)
        assert(
          lease?.owner === this.owner &&
            lease.fence === this.fence &&
            lease.until > Date.now() &&
            existing === this.id,
          'STALE_WRITER',
        );
      if (busy && !take && lease.owner !== this.reloading) throw Error('READ_ONLY');
      const fence = (lease?.fence ?? 0) + 1;
      const id = start === undefined && existing ? existing : crypto.randomUUID();
      let head: Head;
      if (existing === id) head = await this.verify(s, id);
      else {
        const state = initial(this.book, policy, id, crypto.randomUUID(), start ?? 0);
        head = { state, ids: [], exposureIds: [] };
        s('meta').add(state, ['seed', id]);
        if (existing) s('meta').put(existing, ['parent', id]);
        s('policies').add(policy, [id, policy.id, policy.revision]);
        if (start !== undefined)
          s('meta').add({ kind: 'SEEK_EXPLICIT', parent: existing, start }, 'fork:' + id);
      }
      head.state.cp.writerFence = fence;
      s('sessions').put(head.state, id);
      s('heads').put(head, id);
      s('meta').put(id, this.slot);
      s('leases').put({ fence, owner: this.owner, until: Date.now() + lifespan }, this.slot);
      return { state: head.state, restore: existing === id };
    });
    sessionStorage.setItem(this.slot, this.owner);
    this.reloading = null;
    this.fence = result.state.cp.writerFence;
    this.id = result.state.cp.journeyId;
    return result;
  }
  async renew(release = false) {
    return atomic(
      this.db,
      'readwrite',
      async (s) => {
        const x = await get<Lease>(s('leases'), this.slot);
        if (!x || x.owner !== this.owner || x.fence !== this.fence || x.until <= Date.now()) return false;
        s('leases').put({ ...x, until: release ? 0 : Date.now() + lifespan }, this.slot);
        return true;
      },
      ['leases'],
    );
  }
  async commit(tx: SessionTransaction): Promise<CommitResult> {
    try {
      return await atomic(this.db, 'readwrite', async (s) => {
        const id = this.id;
        const valid = (l?: Lease) =>
          l &&
          l.until > Date.now() &&
          l.owner === this.owner &&
          l.fence === this.fence &&
          l.fence === tx.writerFence;
        const lease = await get<Lease>(s('leases'), this.slot);
        if (!valid(lease)) return { kind: 'conflict', reason: 'STALE_WRITER' };
        const h = await this.verify(s, id),
          c = h.state.cp;
        if (c.revision !== tx.expectedRevision || c.writerFence !== tx.writerFence)
          return { kind: 'conflict', reason: 'CAS_CONFLICT' };
        assert(
          canonical(prepareTransaction(this.book, h.state, tx.input, this.device).row) === canonical(tx),
          'INVALID_TRANSACTION',
        );
        const policy =
          tx.input.kind === 'policy_request' ? tx.input.request.policy : tx.state.cp.activePolicy;
        const key = [id, policy.id, policy.revision];
        const saved = await get<Policy>(s('policies'), key);
        if (saved) assert(canonical(saved) === canonical(policy), 'POLICY_VERSION_CONFLICT');
        else s('policies').add(policy, key);
        assert(valid(lease), 'STALE_WRITER');
        this.append(s, h, tx, true);
        return { kind: 'committed', revision: tx.state.cp.revision };
      });
    } catch (e) {
      return { kind: 'unavailable', reason: String(e) };
    }
  }

  private append(s: Stores, h: Head, tx: SessionTransaction, pending: boolean) {
    const id = tx.state.cp.journeyId;
    for (const e of tx.events) s('events').add(e, [id, e.eventId]);
    for (const x of tx.exposures) s('exposures').add(x, [id, x.id]);
    for (const x of tx.ledger) {
      s('stories').add(x, [id, x.id]);
      h.last = x;
    }
    s('operations').add(tx.operation, [tx.operation.deviceId, id, tx.operation.localSequence]);
    s('payloads').add(tx.payload, tx.payload.id);
    s('meta').add(tx.operation.deviceId, ['producer', id, tx.operation.localSequence]);
    if (pending) s('outbox').add(tx.operation, tx.operation.operationId);
    s('sessions').put(tx.state, id);
    s('heads').put(
      {
        ...h,
        state: tx.state,
        operation: tx.operation,
        ids: tx.events.map((x) => x.eventId),
        exposureIds: tx.exposures.map((x) => x.id),
      },
      id,
    );
  }
  close() {
    this.db.close();
  }
  async info(journey?: string) {
    return atomic(this.db, 'readonly', async (s) => {
      const m = s('meta'),
        id = journey ?? (await get<string>(m, this.slot));
      if (!id) return;
      const h = await this.verify(s, id);
      return {
        id,
        n: h.state.cp.revision,
        ack: (await get<number>(m, ['ack', id])) ?? 0,
        v: (await get<number>(m, ['server', id])) ?? 0,
        parent: await get<string>(m, ['parent', id]),
        parentV: await get<number>(m, ['server', (await get<string>(m, ['parent', id])) ?? '']),
      };
    });
  }
  async batch(id: string, from: number, guest = false): Promise<Page> {
    return atomic(this.db, guest ? 'readonly' : 'readwrite', async (s) => {
      await this.available(s);
      const m = s('meta'),
        h = await this.verify(s, id);
      let seed = await get<Session>(m, ['seed', id]);
      if (!seed) {
        // Pre-account guest databases have no seed record.
        const ev = await get<SessionTransaction['events'][number]>(s('events'), [id, canonical([id, 1, 1])]);
        const policies = await new Promise<Policy[]>((ok, no) => {
          const r = s('policies').getAll(IDBKeyRange.bound([id], [id, []]));
          r.onsuccess = () => ok(r.result);
          r.onerror = () => no(r.error);
        });
        seed = initial(
          this.book,
          policies.sort((x, y) => x.revision - y.revision)[0]!,
          id,
          ev?.runId ?? h.state.cp.runId,
          h.state.cp.journeyStart,
        );
      }
      const facts: Fact[] = [];
      // A lost response must retry the exact page even if playback continued.
      const key = ['inflight', id, from];
      const max = Math.min(from + 48, h.state.cp.revision);
      const end = guest ? max : ((await get<number>(m, key)) ?? max);
      assert(Number.isSafeInteger(end) && end >= from && end <= max);
      if (!guest && end > from) m.put(end, key);
      for (let n = from + 1; n <= end; n++) {
        const d = (await get<string>(m, ['producer', id, n])) ?? this.device;
        const operation = await get<Fact['operation']>(s('operations'), [d, id, n]);
        assert(operation);
        const payload = await get<Fact['payload']>(s('payloads'), operation.payloadRef);
        assert(payload);
        facts.push({ operation, payload });
      }
      return { seed, from, facts, guest };
    });
  }
  async ack(page: Page, v: number) {
    await atomic(this.db, 'readwrite', async (s) => {
      await this.available(s);
      const id = page.seed.cp.journeyId,
        m = s('meta'),
        end = page.from + page.facts.length;
      assert(Number.isSafeInteger(v) && v > 0);
      if (((await get<number>(m, ['ack', id])) ?? 0) > end) return;
      m.delete(['inflight', id, page.from]);
      for (const f of page.facts) s('outbox').delete(f.operation.operationId);
      m.put(end, ['ack', id]);
      m.put(v, ['server', id]);
    });
  }
  async ingest(page: Page, v: number, parent?: string) {
    await atomic(this.db, 'readwrite', async (s) => {
      const m = s('meta'),
        id = page.seed.cp.journeyId,
        old = await get<string>(m, this.slot);
      assert(!(await get(m, ['redirect', this.slot])), 'STALE_WRITER');
      const lease = await get<Lease>(s('leases'), this.slot);
      assert(!lease || lease.until <= Date.now() || lease.owner === this.reloading, 'READ_ONLY');
      const stage = await get(m, ['staging', this.slot]);
      assert(!stage || stage === id, 'CONFLICT');
      m.put(id, ['staging', this.slot]);
      assert(!old || old === id || old === parent || stage === id, 'CONFLICT');
      if (old && old !== id) {
        const previous = await this.verify(s, old);
        assert(previous.state.cp.revision === ((await get<number>(m, ['ack', old])) ?? 0), 'CONFLICT');
      }
      let h: Head;
      if (!page.from) {
        assert(!(await get(s('sessions'), id)), 'CONFLICT');
        const state = seedFor(this.book, page.seed);
        h = { state, ids: [], exposureIds: [] };
        m.add(state, ['seed', id]);

        const p = state.cp.activePolicy;
        s('policies').add(p, [id, p.id, p.revision]);
        s('sessions').add(state, id);
        s('heads').add(h, id);
      } else {
        h = await this.verify(s, id);
        assert(canonical(await get(m, ['seed', id])) === canonical(page.seed), 'CONFLICT');
        assert(h.state.cp.revision === page.from && (await get(m, ['ack', id])) === page.from, 'CONFLICT');
      }
      for (const f of page.facts) {
        const row = reproduce(this.book, h.state, f);
        if (row.input.kind === 'policy_request') {
          const p = row.input.request.policy,
            k = [id, p.id, p.revision],
            old = await get(s('policies'), k);
          assert(!old || canonical(old) === canonical(p));
          s('policies').put(p, k);
        }
        this.append(s, h, row, false);
        h.state = row.state;
      }
      m.put(h.state.cp.revision, ['ack', id]);
      m.put(v, ['server', id]);
    });
  }
}
