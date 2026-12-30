import { reference } from '../apps/web/src/reference.ts';
import assert from 'node:assert/strict';
for (const n of [10000, 100000]) {
  const range = { start: 0, end: n, contentVersionId: 'bench' };
  const rep = {
    id: 'r',
    role: 'target_full',
    range,
    kind: 'full',
    quality: 'reviewed',
    trackVersion: 't',
    textDigest: 'd',
    version: 'v',
    contextRanges: [],
    spans: Array.from({ length: n }, (_, i) => ({ range: { start: i, end: i + 1 } })),
  };
  let sum = 0;
  const asset = {
    representationId: 'r',
    contentVersionId: 'bench',
    textDigest: 'd',
    representationVersion: 'v',
    boundaries: Array.from({ length: n + 1 }, (_, i) => ({
      ordinal: i,
      status: 'trusted',
      mediaMs: (sum += i ? 900 + (i % 293) : 0),
    })),
    durationMs: sum,
  };
  const book = { context: { targetTrackVersion: 't' }, representations: [rep], assets: [asset] };
  const startMem = process.memoryUsage(),
    start = performance.now();
  const index = reference(book, range);
  const build = performance.now() - start,
    mem = process.memoryUsage();
  assert(index.timed && index.total === sum);
  const timing = [];
  for (let i = 0; i < 20000; i++) {
    const j = (i * 7919) % n,
      t = asset.boundaries[j].mediaMs;
    const a = performance.now();
    const k = index.locate(t + 500);
    const p = index.time(k);
    timing.push((performance.now() - a) * 1000);
    assert.equal(j, k);
    assert.equal(p, t);
  }
  timing.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      n,
      buildMs: build,
      lookupPairUsP50: timing[9999],
      p95: timing[18999],
      heapDelta: mem.heapUsed - startMem.heapUsed,
      rssDelta: mem.rss - startMem.rss,
      total: sum,
    }),
  );
}
