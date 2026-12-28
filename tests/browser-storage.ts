import { Library } from '../apps/web/src/database.ts';
import { loadSpeechBook } from '@glottoflux/adapters';
import { prepareTransaction } from '@glottoflux/application';
import type { Policy } from '@glottoflux/contracts';

export async function storage() {
  const loaded = await loadSpeechBook(await (await fetch('/F-A/book.json')).json());
  if (!loaded.ok) throw Error('fixture');
  const book = loaded.value.manifest;
  const p: Policy = {
    schemaVersion: 1,
    id: 'bench',
    revision: 1,
    grain: { kind: 'chapter' },
    steps: [{ id: 'one', selector: { role: 'target_full' }, count: 1 }],
    cycleCount: 1,
    rates: { default: 1, native: 1, target: 1 },
    repeatGapMs: 0,
    stepGapMs: 0,
    cycleGapMs: 0,
    unitGapMs: 0,
    advancement: { kind: 'auto' },
  };
  const a = await Library.connect(book),
    b = await Library.connect(book);
  let { state } = await a.claim(p, true);
  const first = prepareTransaction(book, state, { kind: 'continuous', enabled: true }, a.device).row;
  const race = await Promise.all([a.commit(first), a.commit(first)]);
  const takeover = await b.claim(p, true);
  state = takeover.state;
  const stale = await a.commit(prepareTransaction(book, state, { kind: 'pause' }, a.device).row);
  const db = await new Promise<IDBDatabase>((ok) => {
    const r = indexedDB.open('GlottoFlux.sessions');
    r.onsuccess = () => ok(r.result);
  });
  const before = (await navigator.storage.estimate()).usage ?? 0;
  const timings = [];
  const start = performance.now();
  for (let i = 0; i < 2000; i++) {
    if (i % 200 === 0 && !(await b.renew())) throw Error('lost lease');
    const row = prepareTransaction(book, state, { kind: 'continuous', enabled: i % 2 === 0 }, b.device).row;
    const t = performance.now();
    const result = await b.commit(row);
    if (result.kind !== 'committed') throw Error(result.reason);
    timings.push(performance.now() - t);
    state = row.state;
  }
  const duration = performance.now() - start;
  const bytes = ((await navigator.storage.estimate()).usage ?? 0) - before;
  const p95 = (list: number[]) => list.sort((a, b) => a - b)[Math.ceil(list.length * 0.95) - 1];
  const corrupt = structuredClone(state);
  corrupt.sequence = NaN;
  await new Promise<void>((ok) => {
    const tx = db.transaction('sessions', 'readwrite');
    tx.objectStore('sessions').put(corrupt, b.id);
    tx.oncomplete = () => ok();
  });
  const rejected = !(await b.load(b.id)).ok;
  db.close();
  return {
    race,
    stale,
    duration,
    bytes,
    rejected,
    count: timings.length,
    early: p95(timings.slice(0, 200)),
    late: p95(timings.slice(-200)),
    p95: p95(timings),
  };
}
