import { Library } from '../apps/web/src/database.ts';
import { paged, windowFor } from '../apps/web/src/paging.ts';
import { loadSpeechBook } from '@glottoflux/adapters';
import { initial, token } from '@glottoflux/core';
import { prepareTransaction, resumeStamp } from '@glottoflux/application';
import {
  canonical,
  pack,
  requireField as check,
  type Input,
  type Policy,
  type Book,
} from '@glottoflux/contracts';
const policy: Policy = {
  schemaVersion: 1,
  id: 'custom',
  revision: 1,
  grain: { kind: 'sentence' },
  steps: [{ id: 's0', selector: { role: 'target_full' }, count: 100 }],
  cycleCount: 10,
  rates: { default: 1, native: 1, target: 1 },
  repeatGapMs: 0,
  stepGapMs: 0,
  cycleGapMs: 0,
  unitGapMs: 0,
  advancement: { kind: 'auto' },
};
function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = no;
  });
}
function txDone(tx: IDBTransaction) {
  return new Promise<void>((ok, no) => {
    tx.oncomplete = () => ok();
    tx.onabort = no;
  });
}
const namespace = (a: string) => 'GlottoFlux.sessions' + (a ? '.' + a : '');
async function legacy(book: Book, user: string, branch: boolean, rewind = false) {
  const slot = 'book:' + book.context.id + (user ? ':' + user + ':' + book.content.id : '');
  async function create(a: string) {
    const open = indexedDB.open(namespace(a), 1);
    open.onupgradeneeded = () => {
      for (const key of [
        'sessions',
        'outbox',
        'heads',
        'leases',
        'meta',
        'events',
        'operations',
        'payloads',
        'exposures',
        'stories',
        'policies',
      ]) {
        const store = open.result.createObjectStore(key);
        if (key === 'events')
          store.createIndex('page', ['journeyId', 'sequence'], {
            unique: true,
          });
      }
    };
    return request(open);
  }
  let db = await create(user);
  if (branch) {
    const ref = crypto.randomUUID();
    const move = db.transaction('meta', 'readwrite');
    move.objectStore('meta').put(ref, ['redirect', slot]);
    await txDone(move);
    db.close();
    db = await create(user + '.' + ref);
  }
  const tx = db.transaction(Array.from(db.objectStoreNames), 'readwrite'),
    s = (k: string) => tx.objectStore(k);
  const id = crypto.randomUUID();
  let state = initial(book, policy, id, crypto.randomUUID());
  const step = (input: Input) => {
    const row = prepareTransaction(book, state, input, 'legacy').row;
    state = row.state;
    for (const e of row.events) s('events').put(e, [id, e.eventId]);
    for (const e of row.exposures) s('exposures').put(e, [id, e.id]);
    for (const e of row.ledger) s('stories').put(e, [id, e.id]);
    s('operations').put(row.operation, ['legacy', id, state.cp.revision]);
    s('payloads').put(row.payload, row.operation.payloadRef);
    s('outbox').put(row.operation, row.operation.operationId);
    s('sessions').put(state, id);
    s('heads').put({ state, operation: row.operation, last: row.ledger.at(-1) }, id);
  };
  step({ kind: 'play' });
  const f = state.cp.focus!,
    t = token(f.job);
  step({
    kind: 'media',
    event: {
      kind: 'started',
      token: t,
      sequence: 1,
      mediaMs: f.confirmedMediaMs,
    },
  });
  const end = f.job.slice.endMs;
  step({
    kind: 'media',
    event: {
      kind: 'progress',
      token: t,
      sequence: 2,
      fromMs: 0,
      toMs: end,
      effectiveWallMs: end,
    },
  });
  if (rewind) {
    const newId = crypto.randomUUID();
    const child = initial(book, policy, newId, crypto.randomUUID());
    s('meta').put(newId, slot);
    s('meta').put(id, ['parent', newId]);
    s('meta').put(8, ['server', id]);
    s('meta').put(state.cp.revision, ['ack', id]);
    s('sessions').put(child, newId);
    s('heads').put({ state: child }, newId);
  } else s('meta').put(id, slot);
  await txDone(tx);
  db.close();
  const lib = await Library.connect(book, user);
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
    if (this.name === 'sessions') {
      this.transaction.abort();
      IDBObjectStore.prototype.put = put;
    }
    return put.apply(this, args);
  };
  let failed = false;
  try {
    await lib.claim(policy);
  } catch {
    failed = true;
  } finally {
    IDBObjectStore.prototype.put = put;
  }
  check(failed);
  const saved = await lib.claim(policy);
  if (rewind) {
    const packet = await lib.batch(true);
    check(
      packet && packet.v === 8 && packet.stamp.cursor === 0 && packet.stamp.j !== id && packet.delta[0] === 0,
    );
    lib.close();
    return;
  }
  check(saved.restore && saved.state.cp.storyCursor === 1 && saved.state.cp.journeyId === id);
  const info = await lib.info();
  check(info?.h.counters[0] === end && info.h.dirty === !!user);
  check((await lib.info())?.h.counters[0] === end);
  lib.close();
}
export async function latest() {
  const loaded = await loadSpeechBook(await (await fetch('/F-A/book.json')).json());
  check(loaded.ok);
  const book = loaded.value.manifest;
  for (const [user, branch] of [
    ['', false],
    [crypto.randomUUID(), false],
    [crypto.randomUUID(), true],
  ] as const)
    await legacy(book, user, branch);
  await legacy(book, crypto.randomUUID(), false, true);
  console.log('R-S22 v1 guest, account, redirected branch, revision zero rewind abort/retry counters OK');
  const user = crypto.randomUUID(),
    lib = await Library.connect(book, user);
  let { state } = await lib.claim(policy);
  const start = performance.now();
  let ledger = 0,
    steps = 0,
    wall = 0;
  async function step(input: Input) {
    const row = prepareTransaction(book, state, input, lib.device).row;
    if (state.cp.revision % 100 === 0) check(await lib.renew());
    check((await lib.commit(row)).kind === 'committed');
    state = row.state;
    ledger += row.ledger.length;
    steps += row.events.filter((x) => x.kind === 'STEP_COMPLETED').length;
    wall += row.exposures.reduce((n, x) => n + x.effectiveWallMs, 0);
  }
  const db = await request(indexedDB.open(namespace(user)));
  const counts = async () => {
    const names = Array.from(db.objectStoreNames),
      tx = db.transaction(names);
    const n = await Promise.all(names.map((k) => request(tx.objectStore(k).count())));
    const rows = Object.fromEntries(names.map((k, i) => [k, n[i]]));
    check(
      rows.sessions === 1 && rows.heads === 1 && rows.outbox === 1 && rows.leases === 1 && rows.meta === 2,
    );
    return {
      rows,
      storage: (await navigator.storage.estimate()).usage,
      logical: JSON.stringify(await lib.info()).length,
    };
  };
  await step({ kind: 'play' });
  while (steps < 1000) {
    const f = state.cp.focus!,
      t = token(f.job);
    if (!state.started)
      await step({
        kind: 'media',
        event: {
          kind: 'started',
          token: t,
          sequence: state.sequence + 1,
          mediaMs: f.confirmedMediaMs,
        },
      });
    const end = f.job.slice.endMs;
    await step({
      kind: 'media',
      event: {
        kind: 'progress',
        token: t,
        sequence: state.sequence + 1,
        fromMs: f.confirmedMediaMs,
        toMs: end,
        effectiveWallMs: end - f.confirmedMediaMs,
      },
    });
  }
  check(ledger === 2 && state.cp.storyCursor === 2);
  check((await lib.info())?.h.counters[0] === wall);
  console.log('R-S09 synthetic media', JSON.stringify({ steps, ledger, wall, ...(await counts()) }));
  await step({ kind: 'pause' });
  for (let i = 1; i <= 1000; i++)
    await step({
      kind: 'policy_request',
      request: {
        id: crypto.randomUUID(),
        requestSequence: i,
        when: 'now',
        disposition: 'cancel_pending',
        policy: { ...policy, revision: i + 1, cycleCount: 1 + (i % 50) },
      },
    });
  check(state.cp.activePolicy.revision === 1001);
  console.log('R-S10', JSON.stringify(await counts()));
  check((await lib.pendingBooks())?.has(book.context.bookId));
  const sent = await lib.batch(true);
  check(sent);
  check((await lib.info())?.h.ack === 0);
  for (let i = 0; i < 100; i++) {
    const at = [10, 7, 4, 0][i % 4]!;
    state = (await lib.claim(policy, false, at)).state;
    check(state.cp.storyCursor === at);
  }
  check(state.cp.storyCursor === 0);
  check(canonical(await lib.batch(true)) === canonical(sent));
  await lib.ack(sent.key, 1);
  const fresh = await lib.batch(true);
  check(fresh && fresh.stamp.cursor === 0 && fresh.delta[0] === 0);
  console.log('R-S11/12/13', JSON.stringify({ ...(await counts()), ms: performance.now() - start }));
  await lib.ack(fresh.key, 2);
  check(!(await lib.info())?.h.dirty);
  check((await lib.pendingBooks())?.size === 0);
  lib.close();
  db.close();
  const large = await paged(100000),
    sizes = [];
  for (const at of [0, 50000, 99999]) {
    const b = large.manifest;
    const seed = initial(b, policy, crypto.randomUUID(), crypto.randomUUID(), at);
    await windowFor(b, seed.cp);
    const started = prepareTransaction(b, seed, { kind: 'play' }, 'test').row.state;
    const stamp = pack(started, b.context.bookId, b.content.id, b.content.id);
    const fresh = resumeStamp(b, stamp, b.context.bookId, b.content.id, b.content.id, crypto.randomUUID());
    check(fresh.cp.storyCursor === at && fresh.cp.status === 'paused' && !!fresh.cp.focus);
    sizes.push(JSON.stringify(stamp).length);
  }
  check(Math.max(...sizes) - Math.min(...sizes) < 100);
  console.log('R-S17 100k synthetic positions stamp bytes', sizes.join('/'));
}

// A real persistence stressor. Sequential policy applications, no audio or clock simulation.
export async function persistence(tiers: number[]) {
  const loaded = await loadSpeechBook(await (await fetch('/F-A/book.json')).json());
  check(loaded.ok);
  const book = loaded.value.manifest,
    user = crypto.randomUUID();
  let lib = await Library.connect(book, user);
  let { state } = await lib.claim(policy);
  const db = await request(indexedDB.open(namespace(user)));
  const began = performance.now();
  let index = 0;
  for (const tier of tiers) {
    while (index < tier) {
      if (index % 100 === 0) check(await lib.renew());
      const i = ++index;
      const { row } = prepareTransaction(
        book,
        state,
        {
          kind: 'policy_request',
          request: {
            id: crypto.randomUUID(),
            requestSequence: i,
            when: 'now',
            disposition: 'cancel_pending',
            policy: { ...policy, revision: i + 1, cycleCount: 1 + (i % 50) },
          },
        },
        lib.device,
      );
      check((await lib.commit(row)).kind === 'committed');
      state = row.state;
      if (i % 20 === 0) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await lib.renew(true);
    lib.close();
    const before = performance.now();
    lib = await Library.connect(book, user);
    const result = await lib.claim(policy);
    const opened = performance.now();
    const info = await lib.info();
    const hot = performance.now() - opened;
    check(result.restore && info && canonical(info.state) === canonical(result.state));
    check(
      info.state.cp.activePolicy.revision === index + 1 && info.state.cp.storyCursor === 0 && info.h.dirty,
    );
    state = result.state;
    const keys = Array.from(db.objectStoreNames),
      tx = db.transaction(keys);
    const rows = await Promise.all(keys.map((k) => request(tx.objectStore(k).count())));
    check(rows.join(',') === '1,1,2,1,1');
    const summary = {
      changes: index,
      rows,
      logical: new TextEncoder().encode(canonical(info)).length,
      stamp: new TextEncoder().encode(canonical(lib.stamp(state))).length,
      usage: (await navigator.storage.estimate()).usage,
      ms: performance.now() - began,
      reopen: opened - before,
      hot,
    };
    await (window as unknown as { resourceReport: (data: typeof summary) => Promise<void> }).resourceReport(
      summary,
    );
  }
  lib.close();
  db.close();
}
