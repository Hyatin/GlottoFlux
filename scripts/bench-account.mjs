// I-D-R synthetic latest-state load. No voice time or history replay inferred.
import { migrate } from '../apps/api/schema.ts';
import { exchange } from '../apps/api/sync.ts';
import { mkdtempSync, statSync, rmSync, readFileSync, statfsSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'gf-stamp-')),
  file = process.env.GF_DIRECT ? ':memory:' : dir + '/test.sqlite';
const db = migrate(file);
const device = randomUUID(),
  b = randomUUID(),
  edition = randomUUID(),
  media = randomUUID(),
  j = randomUUID();
const stamp = {
  schema: 1,
  b,
  edition,
  media,
  j,
  cursor: 0,
  intent: 0,
  continuous: true,
  active: {
    id: 'custom',
    schemaVersion: 1,
    revision: 1,
    steps: [{ id: 's0', selector: { role: 'target_full' }, count: 1 }],
    cycleCount: 1,
    rates: { default: 1, native: 1, target: 1 },
    grain: { kind: 'phrase' },
    advancement: { kind: 'auto' },
    stepGapMs: 0,
    unitGapMs: 0,
    cycleGapMs: 0,
    repeatGapMs: 0,
  },
};
const field = (file, re) => Number(readFileSync(file, 'utf8').match(re)[1]);
let last = 0,
  start = 0;
function guard() {
  const t = performance.now(),
    sw = field('/proc/vmstat', /pswpin (\d+)/) + field('/proc/vmstat', /pswpout (\d+)/);
  const fs = statfsSync('.');
  assert(
    field('/proc/meminfo', /MemAvailable:\s+(\d+)/) > 1048576 &&
      Number(readFileSync('/sys/class/thermal/thermal_zone0/temp')) < 75000 &&
      fs.bsize * fs.bavail >= 5 * 2 ** 30,
  );
  if (!start || t - start >= 2000) {
    assert(!start || sw - last <= 2048);
    last = sw;
    start = t;
  }
}
try {
  db.exec("insert into accounts values('test','test','unused','unused')");
  let v = 0;
  const t = performance.now(),
    times = [];
  const limit = Number(process.env.GF_ROWS ?? 100000);
  assert([10000, 50000, 100000].includes(limit));
  for (let i = 1; i <= limit; i++) {
    stamp.intent = i;
    stamp.cursor = i % 1000;
    stamp.active.revision = i;
    stamp.active.steps[0].count = (i % 100) + 1;
    // Last-wins coalescing before transport, never across clients.
    if (i % 50 && !process.env.GF_DIRECT) continue;
    if (i % 1000 === 0) guard();
    const before = performance.now();
    const x = { version: 2, b, v, stamp, key: randomUUID(), delta: [0, 0, 0] };
    const result = exchange(db, 'test', 'push', x, device);
    assert.equal(result.v, ++v);
    times.push(performance.now() - before);
    if ([10000, 50000, 100000].includes(i)) {
      const sorted = times.slice().sort((x, y) => x - y);
      const data = exchange(db, 'test', 'pull', { version: 2, b });
      assert.deepEqual(stamp, data.stamp);
      const row = db.prepare('select count(*) records,length(data) bytes from stamps').get();
      assert.equal(row.records, 1);
      console.log(
        JSON.stringify({
          changes: i,
          pushes: v,
          ...row,
          sqlite: process.env.GF_DIRECT ? null : statSync(file).size,
          receipts: db.prepare('select count(*) n from receipts').get().n,
          sidecars: ['-wal', '-shm', '-journal'].map((k) =>
            existsSync(file + k) ? statSync(file + k).size : 0,
          ),
          freePages: db.prepare('pragma freelist_count').get().freelist_count,
          ms: performance.now() - t,
          percentiles: [0.5, 0.95, 0.99].map((q) => sorted[Math.ceil(q * v) - 1]),
          rss: process.memoryUsage().rss,
        }),
      );
    }
  }
} finally {
  db.close();
  rmSync(dir, { recursive: true });
}
