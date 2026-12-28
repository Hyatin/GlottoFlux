import { migrate } from '../apps/api/schema.ts';
import { exchange } from '../apps/api/sync.ts';
import data from '../apps/web/public/F-A/book.json' with { type: 'json' };
import { initial } from '@glottoflux/core';
import { prepareTransaction } from '@glottoflux/application';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, statSync, rmSync } from 'node:fs';
import assert from 'node:assert/strict';
const dir = mkdtempSync('/tmp/gf-growth-'),
  file = dir + '/growth.sqlite';
const db = migrate(file);
try {
  const book = data.manifest;
  const p = {
    schemaVersion: 1,
    id: 'bench',
    revision: 1,
    grain: { kind: 'sentence' },
    steps: [{ id: 'one', selector: { role: 'target_full' }, count: 1 }],
    cycleCount: 1,
    rates: { default: 1, native: 1, target: 1 },
    repeatGapMs: 0,
    stepGapMs: 0,
    cycleGapMs: 0,
    unitGapMs: 0,
    advancement: { kind: 'auto' },
  };
  db.exec("insert into accounts values('test','test','unused','unused')");
  const seed = initial(book, p, randomUUID(), randomUUID());
  let state = seed,
    v = 0;
  const device = randomUUID();
  const times = [];
  console.log(
    process.version,
    process.arch,
    db.prepare('select sqlite_version() as sqlite').get(),
    statSync(file).size,
  );
  for (let batch = 0; batch < 100; batch++) {
    const from = state.cp.revision,
      facts = [];
    for (let i = 0; i < 48; i++) {
      const row = prepareTransaction(book, state, { kind: 'continuous', enabled: i % 2 === 0 }, device).row;
      state = row.state;
      facts.push({ payload: row.payload, operation: row.operation });
    }
    const start = performance.now();
    const result = exchange(db, 'test', 'push', { b: 'F-A', page: { seed, from, guest: false, facts }, v });
    times.push(performance.now() - start);
    assert.equal(result.n, state.cp.revision);
    v = result.v;
    if (v % 25 === 0)
      console.log('operations', result.n, 'bytes', statSync(file).size, 'rss', process.memoryUsage().rss);
  }
  console.log(
    '100 x 48 metadata operations, SQLite exchange ms',
    JSON.stringify({
      sum: times.reduce((x, y) => x + y),
      p95: times.sort((x, y) => x - y)[94],
      peak: times.at(-1),
    }),
  );
} finally {
  db.close();
  rmSync(dir, { recursive: true });
}
