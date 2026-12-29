import { checkStamp, only, opaque, pack, totals, uint, type Stamp, type Totals } from '@glottoflux/contracts';
import {
  canonical,
  validateSession,
  type SessionStore,
  type Exposure,
  type SessionTransaction,
  type Session,
  type Book,
  type CommitResult,
  type Policy,
  type Result,
} from '@glottoflux/contracts';
import { prepareTransaction, resumeStamp } from '@glottoflux/application';
import { initial } from '@glottoflux/core';

const names = ['meta', 'leases', 'sessions', 'heads', 'outbox'];
const lifespan = 12000;
type Lease = { owner: string; until: number; fence: number };
type Packet = {
  key: string;
  v: number;
  b: string;
  stamp: Stamp;
  delta: Totals;
};
type Head = {
  media?: string;
  edition?: string;
  seal: string;
  v: number;
  ack: number;
  counters: Totals;
  dirty: boolean;
  sending?: Packet;
  sentRevision?: number;
  frozenDevice?: string;
  urgent: boolean;
};
const empty = (): Head => ({
  seal: '',
  v: 0,
  ack: 0,
  counters: [0, 0, 0],
  dirty: false,
  urgent: false,
});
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
    const r = indexedDB.open(namespace(account), 2);
    r.onupgradeneeded = (e) => {
      if (e.oldVersion === 1 && r.result.objectStoreNames.contains('outbox'))
        r.transaction!.objectStore('outbox').name = 'legacyOutbox';
      for (const n of names) {
        if (!r.result.objectStoreNames.contains(n)) r.result.createObjectStore(n);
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
  const tx = db.transaction(
    stores === names && db.objectStoreNames.contains('legacyOutbox')
      ? Array.from(db.objectStoreNames)
      : stores,
    mode,
  );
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
  const cached = localStorage.getItem('gf-device');
  const d = opaque(cached) ? cached : crypto.randomUUID();
  localStorage.setItem('gf-device', d);
  return d;
}
export async function installation() {
  const db = await open('');
  try {
    const id = await atomic(
      db,
      'readwrite',
      async (s) => {
        const m = s('meta'),
          old = await get<string>(m, 'device');
        if (opaque(old)) return old;
        const id = browserDevice();
        m.put(id, 'device');
        return id;
      },
      ['meta'],
    );
    localStorage.setItem('gf-device', id);
    return id;
  } finally {
    db.close();
  }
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
  slot: string;
  b: string;
  edition: string;
  media: string;
  device = '';
  id = '';
  fence = 0;
  constructor(db: IDBDatabase, book: Book, account: string) {
    this.db = db;
    this.book = book;
    this.b = book.context.bookId;
    this.edition = book.content.id;
    this.media = book.content.id;
    this.slot = 'book:' + book.context.id + (account ? ':' + account + ':' + book.content.id : '');
  }
  static async connect(
    book: Book,
    account = '',
    passive = false,
    identity?: { b: string; edition: string; media: string },
  ) {
    let lib = new Library(await open(account), book, account);
    if (identity) {
      Object.assign(lib, identity);
      lib.slot = 'private:' + identity.b;
    }
    for (let hop = 0; account; hop++) {
      assert(hop < 32, 'LEGACY_BRANCH');
      const next = await atomic(lib.db, 'readonly', (s) => get<string>(s('meta'), ['redirect', lib.slot]));
      if (!next) break;
      lib.db.close();
      lib = new Library(await open(account + '.' + next), book, account);
    }
    lib.account = account;
    // A reload can reclaim its own slot. A newly opened tab never inherits this right.
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (!passive && nav?.type === 'reload') lib.reloading = sessionStorage.getItem(lib.slot);

    const stable = account ? await installation() : undefined;
    await atomic(lib.db, 'readwrite', async (s) => {
      const m = s('meta'),
        prior = await get<string>(m, 'device');
      lib.device = stable ?? prior ?? browserDevice();
      if (prior !== lib.device) m.put(lib.device, 'device');
    });
    return lib;
  }
  account = '';
  close() {
    this.db.close();
  }
  // The index contains opaque ids only. Legacy redirected slots need the compatibility lookup.
  async pendingBooks() {
    if (this.db.name !== namespace(this.account) || this.db.objectStoreNames.contains('legacyOutbox')) return;
    const list = await atomic(
      this.db,
      'readonly',
      (s) =>
        new Promise<{ b?: string }[]>((ok, no) => {
          const r = s('outbox').getAll();
          r.onsuccess = () => ok(r.result);
          r.onerror = () => no(r.error);
        }),
      ['outbox'],
    );
    if (list.every((z) => typeof z.b === 'string')) return new Set(list.map((z) => z.b!));
  }
  async staged() {
    return atomic(this.db, 'readonly', (s) => get<string>(s('meta'), ['staging', this.slot]));
  }
  private async check(s: Stores, write = false) {
    const m = s('meta');
    assert(!(await get(m, ['redirect', this.slot])), 'STALE_WRITER');
    assert(!(await get(m, ['staging', this.slot])), 'LEGACY_INCOMPLETE');
    if (write) {
      const l = await get<Lease>(s('leases'), this.slot);
      assert(
        !l || l.until <= Date.now() || l.owner === this.owner || l.owner === this.reloading,
        'READ_ONLY',
      );
    }
  }
  private async current(s: Stores) {
    const id = await get<string>(s('meta'), this.slot);
    if (!id) return;
    const state = await get<Session>(s('sessions'), id);
    assert(state && state.cp.journeyId === id, 'INCOMPATIBLE_SESSION');
    const raw = await get<
      Head & {
        state?: Session;
        operation?: SessionTransaction['operation'];
        last?: SessionTransaction['ledger'][number];
      }
    >(s('heads'), id);
    assert(raw);
    if (raw.sending) {
      const q = raw.sending;
      only(q, 'b v stamp key delta');
      assert(
        raw.dirty &&
          q.b === this.b &&
          q.v === raw.v &&
          opaque(q.key) &&
          checkStamp(q.stamp).b === q.b &&
          q.stamp.edition === this.edition,
        'INVALID_PACKET',
      );
      totals(q.delta);
      uint(q.v);
      if (raw.sentRevision !== undefined) uint(raw.sentRevision);
    }
    if (raw.edition && raw.edition !== this.edition) throw Error('EDITION_MISMATCH');
    if (raw.media && raw.media !== this.media) {
      assert(!raw.sending && raw.seal === canonical(state), 'UNSYNCED_MEDIA');
      const adjusted = resumeStamp(
        this.book,
        pack(state, this.b, this.edition, raw.media),
        this.b,
        this.edition,
        this.media,
        crypto.randomUUID(),
      );
      adjusted.cp.revision = state.cp.revision;
      adjusted.cp.eventWatermark = state.cp.eventWatermark;
      return { state: adjusted, h: raw };
    }
    assert(validateSession(state, this.book), 'INCOMPATIBLE_SESSION');
    if (raw.state) {
      assert(canonical(raw.state) === canonical(state), 'LEGACY_INCONSISTENT');
      const h = empty();
      const ownVersion = await get<number>(s('meta'), ['server', id]);
      const parent = await get<string>(s('meta'), ['parent', id]);
      const fork = !!this.account && !!parent && ownVersion === undefined;
      if (fork) {
        const prior = await get<Session>(s('sessions'), parent);
        const done = (await get<number>(s('meta'), ['ack', parent])) ?? 0;
        assert(
          prior &&
            prior.cp.journeyId === parent &&
            prior.cp.revision === done &&
            validateSession(prior, this.book),
          'LEGACY_PARENT_UNCONFIRMED',
        );
        h.v = (await get<number>(s('meta'), ['server', parent])) ?? 0;
      } else h.v = ownVersion ?? 0;
      h.ack = (await get<number>(s('meta'), ['ack', id])) ?? 0;
      uint(h.ack, state.cp.revision);
      uint(h.v);
      h.dirty = fork || (!!this.account && h.ack < state.cp.revision);
      const c = state.cp;
      if (c.revision) {
        const op = raw.operation;
        assert(
          op &&
            op.journeyId === id &&
            op.localSequence === c.revision &&
            canonical(await get(s('operations'), [op.deviceId, id, c.revision])) === canonical(op),
          'LEGACY_OPERATION',
        );
        const payload = await get<{
          data: { storyCursor: number; watermark: number };
        }>(s('payloads'), op.payloadRef);
        assert(
          payload?.data.storyCursor === c.storyCursor && payload.data.watermark === c.eventWatermark,
          'LEGACY_WATERMARK',
        );
      }
      if (raw.last)
        assert(
          raw.last.range.end === c.storyCursor &&
            canonical(await get(s('stories'), [id, raw.last.id])) === canonical(raw.last),
          'LEGACY_LEDGER',
        );
      else assert(c.storyCursor === c.journeyStart, 'LEGACY_GAP');
      // Iterate only this producer-independent journey and only unacknowledged exposures.
      if (h.ack < c.revision) {
        let after = 0;
        if (h.ack) {
          const producer = await get<string>(s('meta'), ['producer', id, h.ack]);
          assert(producer, 'LEGACY_PRODUCER');
          const op = await get<{ payloadRef: string }>(s('operations'), [producer, id, h.ack]);
          assert(op);
          const fact = await get<{ data: { watermark: number } }>(s('payloads'), op.payloadRef);
          assert(fact);
          after = fact.data.watermark;
          uint(after, c.eventWatermark);
        }
        let sequence = after;
        const events = s('events').index('page');
        await new Promise<void>((ok, no) => {
          const r = events.openCursor(IDBKeyRange.bound([id, after], [id, c.eventWatermark], true));
          r.onerror = () => no(r.error);
          r.onsuccess = async () => {
            const cursor = r.result;
            if (!cursor) {
              ok();
              return;
            }
            try {
              const event = cursor.value;
              assert(
                event.sequence === ++sequence &&
                  event.journeyId === id &&
                  event.contentVersionId === this.book.content.id,
                'LEGACY_WATERMARK',
              );
              if (event.kind === 'MEDIA_PROGRESS') {
                const x = await get<Exposure>(s('exposures'), [id, event.eventId]);
                assert(
                  x &&
                    x.journeyId === id &&
                    x.effectiveWallMs === event.evidence.effectiveWallMs &&
                    x.attemptId === event.evidence.token.attemptId &&
                    ['target_full', 'native_full', 'native_support'].includes(x.role),
                  'LEGACY_EXPOSURE',
                );
                uint(x.effectiveWallMs);
                h.counters[x.role === 'target_full' ? 0 : x.role === 'native_full' ? 1 : 2] +=
                  x.effectiveWallMs;
              }
              cursor.continue();
            } catch (e) {
              no(e);
            }
          };
        });
        assert(sequence === c.eventWatermark, 'LEGACY_WATERMARK');
      }
      totals(h.counters);
      if (s('heads').transaction.mode === 'readwrite')
        s('meta').put({ state, raw }, ['legacyBackup', this.slot]);
      return { state, h };
    }
    assert(raw.seal === canonical(state), 'INCONSISTENT_STATE');
    totals(raw.counters);
    uint(raw.v);
    uint(raw.ack, state.cp.revision);
    return { state, h: raw };
  }
  private save(s: Stores, state: Session, h: Head) {
    const id = state.cp.journeyId;
    h.edition = this.edition;
    h.media = this.media;
    h.seal = canonical(state);
    s('heads').put(h, id);
    s('sessions').put(state, id);
    s('meta').put(id, this.slot);
    if (h.dirty) s('outbox').put({ b: this.b, revision: state.cp.revision }, this.slot);
    else s('outbox').delete(this.slot);
  }
  private drop(s: Stores, id: string) {
    for (const k of ['sessions', 'heads']) s(k).delete(id);
    s('meta').delete(this.slot);
    s('outbox').delete(this.slot);
  }
  async load(id: string): Promise<Result<Session | null>> {
    try {
      return {
        ok: true,
        value: await atomic(this.db, 'readonly', async (s) => {
          await this.check(s);
          const v = await this.current(s);
          return v?.state.cp.journeyId === id ? v.state : null;
        }),
      };
    } catch (e) {
      return { ok: false, error: { code: String(e) } };
    }
  }
  async info() {
    return atomic(this.db, 'readonly', async (s) => {
      await this.check(s);
      return this.current(s);
    });
  }
  async archiveBranch() {
    await atomic(this.db, 'readwrite', async (s) => {
      await this.check(s, true);
      const old = await this.current(s);
      assert(old);
      s('meta').put(old, ['archive', this.slot]);
      s('meta').put(old.h.counters, ['carry', this.slot]);
      this.drop(s, old.state.cp.journeyId);
      s('leases').delete(this.slot);
    });
  }
  async reserve() {
    await atomic(this.db, 'readwrite', async (s) => {
      const l = await get<Lease>(s('leases'), this.slot);
      s('leases').put(
        {
          owner: this.owner,
          fence: (l?.fence ?? 0) + 1,
          until: Date.now() + lifespan,
        },
        this.slot,
      );
    });
  }
  async claim(policy: Policy, take = false, start?: number) {
    const result = await atomic(this.db, 'readwrite', async (s) => {
      await this.check(s, !take);
      assert(!(await get(s('meta'), ['carry', this.slot])), 'REMOTE_REQUIRED');
      const lease = await get<Lease>(s('leases'), this.slot);
      if (start !== undefined)
        assert(
          lease?.owner === this.owner && lease?.fence === this.fence && lease.until > Date.now(),
          'STALE_WRITER',
        );
      const old = await this.current(s),
        h = old?.h ?? empty(),
        restore = !!old && start === undefined;
      const state = restore
        ? old!.state
        : initial(this.book, policy, crypto.randomUUID(), crypto.randomUUID(), start ?? 0);
      if (old && !restore) {
        this.drop(s, old.state.cp.journeyId);
        h.dirty = !!this.account;
        h.urgent = true;
        h.ack = 0;
      }
      const fence = (lease?.fence ?? 0) + 1;
      state.cp.writerFence = fence;
      s('leases').put({ owner: this.owner, fence, until: Date.now() + lifespan }, this.slot);
      this.save(s, state, h);
      return { state, restore };
    });
    delete this.buffered;
    sessionStorage.setItem(this.slot, this.owner);
    this.reloading = null;
    if (start !== undefined) this.critical?.(false);
    this.id = result.state.cp.journeyId;
    this.fence = result.state.cp.writerFence;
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
  private buffered?: { state: Session; delta: Totals; base: number };
  critical?: (merge: boolean) => void;
  private savedAt = 0;
  // Temporary replay shares the lease and the learning clock, never the main cursor.
  async review(before: Session, tx: SessionTransaction) {
    await atomic(this.db, 'readwrite', async (s) => {
      await this.check(s, true);
      const lease = await get<Lease>(s('leases'), this.slot);
      const main = await this.current(s);
      assert(
        lease?.owner === this.owner &&
          lease.fence === this.fence &&
          lease.until > Date.now() &&
          main &&
          main.state.cp.journeyId === this.id &&
          main.state.cp.writerFence === this.fence,
        'STALE_WRITER',
      );
      assert(
        before.cp.journeyId !== this.id &&
          before.cp.activePolicy.advancement.kind === 'review_only' &&
          tx.ledger.length === 0 &&
          canonical(prepareTransaction(this.book, before, tx.input, this.device).row) === canonical(tx),
        'INVALID_TRANSACTION',
      );
      if (!tx.exposures.length) return;
      for (const exposure of tx.exposures) {
        main.h.counters[exposure.role === 'target_full' ? 0 : exposure.role === 'native_full' ? 1 : 2] +=
          exposure.effectiveWallMs;
      }
      totals(main.h.counters);
      if (this.account) main.h.dirty = true;
      this.save(s, main.state, main.h);
    });
  }
  async commit(tx: SessionTransaction): Promise<CommitResult> {
    const urgent =
      ['pause', 'policy_request', 'seek_explicit', 'cancel'].includes(tx.input.kind) ||
      tx.state.cp.status === 'finished';
    const defer =
      tx.input.kind === 'media' &&
      tx.input.event.kind === 'progress' &&
      tx.state.proofs.length > 0 &&
      performance.now() - this.savedAt < 1900;
    try {
      const result = await atomic<CommitResult>(this.db, defer ? 'readonly' : 'readwrite', async (s) => {
        const l = await get<Lease>(s('leases'), this.slot);
        if (
          !l ||
          l.owner !== this.owner ||
          l.until <= Date.now() ||
          l.fence !== tx.writerFence ||
          l.fence !== this.fence
        )
          return { kind: 'conflict', reason: 'STALE_WRITER' };
        const old = await this.current(s);
        if (
          !old ||
          old.state.cp.journeyId !== this.id ||
          old.state.cp.revision !== (this.buffered?.base ?? tx.expectedRevision) ||
          (this.buffered && this.buffered.state.cp.revision !== tx.expectedRevision)
        )
          return { kind: 'conflict', reason: 'CAS_CONFLICT' };
        assert(
          canonical(
            prepareTransaction(this.book, this.buffered?.state ?? old.state, tx.input, this.device).row,
          ) === canonical(tx),
          'INVALID_TRANSACTION',
        );
        const h = old.h;
        const delta: Totals = (this.buffered?.delta.slice() as Totals) ?? [0, 0, 0];
        for (const x of tx.exposures)
          delta[x.role === 'target_full' ? 0 : x.role === 'native_full' ? 1 : 2] += x.effectiveWallMs;
        const state = tx.state;
        if (state.proofs.length && state.cp.focus) {
          let expected = state.prefix?.expected ?? 0,
            wall = state.prefix?.wall ?? 0;
          for (const x of state.proofs) {
            expected += (x.exposure.endMs - x.exposure.startMs) / x.rate;
            wall += x.exposure.effectiveWallMs;
          }
          state.prefix = {
            expected,
            wall,
            to: state.cp.focus.confirmedMediaMs,
          };
          state.evidence = [];
          state.proofs = [];
          assert(validateSession(state, this.book));
        }
        if (defer) {
          this.buffered = { state, delta, base: old.state.cp.revision };
          return { kind: 'committed', revision: state.cp.revision };
        }
        delete this.buffered;
        this.savedAt = performance.now();
        h.counters = h.counters.map((n, i) => n + delta[i]!) as Totals;
        totals(h.counters);
        if (this.account && tx.input.kind !== 'restore') {
          h.dirty = true;
          h.urgent ||= urgent;
        }
        this.save(s, tx.state, h);
        return { kind: 'committed', revision: tx.state.cp.revision };
      });
      if (result.kind === 'committed' && this.account && urgent)
        this.critical?.(tx.input.kind === 'policy_request');
      return result;
    } catch (e) {
      return { kind: 'unavailable', reason: String(e) };
    }
  }
  stamp(state: Session) {
    return pack(state, this.b, this.edition, this.media);
  }
  async batch(force: boolean) {
    return atomic(this.db, 'readwrite', async (s) => {
      await this.check(s);
      const old = await this.current(s);
      if (!old?.h.dirty) return;
      const { state, h } = old;
      if (h.sending) return h.sending;
      if (!force && !h.urgent) return;
      h.sending = {
        key: crypto.randomUUID(),
        v: h.v,
        b: this.b,
        stamp: this.stamp(state),
        delta: h.counters,
      };
      h.counters = [0, 0, 0];
      h.urgent = false;
      h.frozenDevice = this.device;
      h.sentRevision = state.cp.revision;
      this.save(s, state, h);
      return h.sending;
    });
  }
  async ack(key: string, v: number) {
    await atomic(this.db, 'readwrite', async (s) => {
      await this.check(s);
      const old = await this.current(s);
      assert(old);
      const { h, state } = old;
      if (!h.sending || h.sending.key !== key) return;
      assert(v === h.v + 1);
      h.v = v;
      const same = h.sending.stamp.j === state.cp.journeyId;
      h.ack = same ? (h.sentRevision ?? h.ack) : 0;
      h.dirty = !same || h.ack !== state.cp.revision || h.counters.some(Boolean);
      delete h.frozenDevice;
      delete h.sentRevision;
      delete h.sending;
      this.save(s, state, h);
    });
  }
  async adopt(stamp: Stamp, counters: Totals) {
    totals(counters);
    const state = resumeStamp(this.book, stamp, this.b, this.edition, this.media, crypto.randomUUID());
    await atomic(this.db, 'readwrite', async (s) => {
      await this.check(s, true);
      const old = await this.current(s);
      if (old?.state.cp.journeyId === stamp.j) return;
      assert(!old && !(await get(s('meta'), ['carry', this.slot])), 'CONFLICT');
      this.save(s, state, { ...empty(), counters, dirty: true, urgent: true });
    });
  }
  async install(stamp: Stamp, v: number) {
    uint(v);
    const state = resumeStamp(this.book, stamp, this.b, this.edition, this.media, crypto.randomUUID());
    await atomic(this.db, 'readwrite', async (s) => {
      await this.check(s, true);
      const old = await this.current(s);
      if (old?.h.dirty || (old && old.h.v > v)) throw Error('CONFLICT');
      if (old) this.drop(s, old.state.cp.journeyId);
      const carry = (await get<Totals>(s('meta'), ['carry', this.slot])) ?? [0, 0, 0];
      totals(carry);
      this.save(s, state, {
        ...empty(),
        v,
        counters: carry,
        dirty: carry.some(Boolean),
        urgent: true,
      });
      s('meta').delete(['carry', this.slot]);
    });
  }
}
