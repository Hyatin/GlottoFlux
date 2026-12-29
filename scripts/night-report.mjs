import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const lines = readFileSync(process.argv[2] ?? 'docs/evidence/id/night/audio.jsonl', 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));
assert.equal(lines.filter((x) => x.mode === 'audio').length, 1);
assert.equal(lines.at(-1).pass, 'audio');
const rows = lines.filter((x) => x.elapsed !== undefined);
const last = rows.at(-1);
for (const [i, x] of rows.entries()) {
  const prior = rows[i - 1];
  assert.equal(x.status, x === last ? 'paused' : 'playing');
  assert.equal(x.m.frames / x.m.rate, x.seconds);
  assert(x.m.peak > 0 && x.m.nodes === 1 && x.m.contexts === 1);
  assert(!(x.m.stale || x.m.failed || x.m.pauses || x.errors || x.pushFailures));
  if (x.counts) {
    assert.deepEqual(x.counts, [1, 1, x.outbox, 2]);
    assert(
      x.outbox <= 1 &&
        (x.ack ?? 0) <= x.revision &&
        x.stats.records <= 1 &&
        x.localBytes < 65536 &&
        x.stats.bytes < 16384,
    );
  } else assert.equal(x.revision - (x.ack ?? 0), x.outbox);
  if (!prior) continue;
  assert(x.elapsed > prior.elapsed && x.elapsed - prior.elapsed < 305);
  assert(x.cursor >= prior.cursor && x.revision > prior.revision && x.v >= (prior.v ?? 0));
  assert(x === last ? x.seconds >= prior.seconds : x.seconds > prior.seconds);
}
assert(last.seconds >= (last.counts ? 3600 : 21600) && last.ack === last.revision && last.outbox === 0);
console.log('PASS', rows.length, 'samples', last.elapsed, 'elapsed', last.seconds, 'rendered');
console.log('metric first middle final min max');
for (const key of [
  'chromiumKiB',
  'apiKiB',
  'nodeRSS',
  'nodeHeap',
  'heap',
  'nodes',
  'jsEventListeners',
  'availableKiB',
  'swapKiB',
  'zramKiB',
  'load',
  'temp',
  'diskGiB',
  'storage',
  'sqlite',
  'outbox',
]) {
  const a = rows.map((x) => Number(x[key]));
  assert(a.every(Number.isFinite));
  console.log(key, a[0], a[Math.floor(a.length / 2)], a.at(-1), Math.min(...a), Math.max(...a));
}
