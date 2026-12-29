import { initial, reduce } from '@glottoflux/core';
import fa from '../fixtures/F-A.json' with { type: 'json' };
import assert from 'node:assert/strict';
const m = fa.manifest;
// Synthetic metadata only. The chapter directory is resident, chapter bodies are generated on demand.
const size = Number(process.argv[2]);
assert([10000, 100000].includes(size));
const version = 'fc-' + size;
const range = (start, end) => ({ contentVersionId: version, start, end });
const directory = Array.from({ length: size / 100 }, (_, i) => ({
  kind: 'chapter',
  id: 'ch' + i,
  range: range(i * 100, i * 100 + 100),
}));
function windowAt(at) {
  const chapter = directory[Math.floor(at / 100)],
    start = chapter.range.start;
  const structures = [chapter],
    representations = [],
    assets = [];
  for (let i = start; i < start + 100; i++) {
    const q = range(i, i + 1),
      id = 'r' + i,
      durationMs = 1000 + (i % 7) * 500;
    structures.push({ kind: 'sentence', id: 's' + i, range: q });
    representations.push({
      ...m.representations[0],
      id,
      range: q,
      spans: [{ id, start: 0, end: 1, range: q }],
    });
    assets.push({
      ...m.assets[0],
      contentVersionId: version,
      id: 'a' + i,
      representationId: id,
      durationMs,
      boundaries: [
        { ordinal: i, status: 'trusted', mediaMs: 0, evidenceRef: 'fc' },
        { ordinal: i + 1, status: 'trusted', mediaMs: durationMs, evidenceRef: 'fc' },
      ],
    });
  }
  return {
    content: { ...m.content, id: version, anchorCount: size },
    context: { ...m.context, contentVersionId: version },
    structures,
    representations,
    assets,
  };
}
const p = {
  schemaVersion: 1,
  id: 'bench',
  revision: 1,
  grain: { kind: 'sentence' },
  steps: [{ id: 't', selector: { role: 'target_full' }, count: 100 }],
  cycleCount: 100,
  rates: { default: 1, target: 1, native: 1 },
  repeatGapMs: 0,
  stepGapMs: 0,
  cycleGapMs: 0,
  unitGapMs: 0,
  advancement: { kind: 'auto' },
};
for (const cold of [true, false]) {
  const times = [];
  let maxQueue = 0,
    rss = 0,
    heap = 0;
  for (const at of [0, size / 2, size - 1]) {
    const b = windowAt(at),
      state = reduce(b, initial(b, p, 'j', 'run', at), { kind: 'play' }).state;
    for (let i = 0; i < 30; i++) {
      const input = {
        kind: 'policy_request',
        request: {
          id: 'switch',
          requestSequence: 1,
          policy: { ...p, revision: 2, grain: { kind: 'chapter' } },
          when: 'now',
          disposition: 'cancel_pending',
        },
      };
      const t = performance.now();
      const result = reduce(cold ? windowAt(at) : b, state, input);
      times.push(performance.now() - t);
      const c = result.state.cp;
      assert.equal(c.cycle.range.start, at);
      assert.equal(c.cycle.range.end, Math.floor(at / 100) * 100 + 100);
      assert.equal(c.status, 'playing');
      maxQueue = Math.max(maxQueue, result.commands.filter((x) => x.kind === 'load').length);
      const mem = process.memoryUsage();
      rss = Math.max(rss, mem.rss);
      heap = Math.max(heap, mem.heapUsed);
    }
  }
  assert.equal(maxQueue, 1);
  times.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      size,
      cold,
      samples: times.length,
      p95: times[85],
      max: times.at(-1),
      maxQueue,
      rss,
      heap,
    }),
  );
}
// Separate fault probes, excluded from latency samples.
for (const at of [0, size / 2, size - 1]) {
  const b = windowAt(at);
  const seed = initial(b, p, 'fault', 'run', at);
  const i = at % 100;
  b.assets[i].boundaries[0] = { ordinal: at, status: 'unavailable', evidenceRef: 'fc' };
  assert.equal(reduce(b, seed, { kind: 'play' }).state.cp.status, 'blocked');
  b.assets.splice(i, 1);
  assert.equal(reduce(b, seed, { kind: 'play' }).state.problem.failures[0].reason, 'missing_audio');
}
import { estimate } from '@glottoflux/core';
import { pack } from '@glottoflux/contracts';
import { randomUUID } from 'node:crypto';
for (const at of [0, size / 2, size - 1]) {
  const b = windowAt(at),
    j = randomUUID(),
    n = randomUUID();
  const state = reduce(b, initial(b, p, j, n, at), { kind: 'play' }).state;
  const times = [],
    cost = [];
  let bytes = 0,
    local = 0;
  const rss = process.memoryUsage().rss;
  for (let i = 1; i <= 36; i++) {
    const policy = {
      ...p,
      revision: 2,
      steps: [{ ...p.steps[0], id: 's0', count: i }],
      grain: { kind: 'chapter' },
      hierarchy: {
        version: 1,
        layers: [30, 3, 1].map((sentences) => ({
          lo: 0,
          hi: 1,
          cycles: 10,
          grain: { kind: 'count', sentences },
        })),
      },
    };
    const start = performance.now();
    const { state: next, commands } = reduce(b, state, {
      kind: 'policy_request',
      request: { id: randomUUID(), requestSequence: 1, policy, when: 'now', disposition: 'cancel_pending' },
    });
    times.push(performance.now() - start);
    assert.equal(next.cp.cycle.frames.length, 3);
    assert.equal(commands.filter((x) => x.kind === 'load').length, 1);
    const paused = reduce(b, next, { kind: 'pause' }).state;
    assert.equal(reduce(b, paused, { kind: 'play' }).state.cp.storyCursor, at);
    const t = performance.now();
    assert(estimate(b, policy, at, paused.cp).group > 0);
    cost.push(performance.now() - t);
    local = Math.max(local, Buffer.byteLength(JSON.stringify(paused)));
    bytes = Math.max(bytes, Buffer.byteLength(JSON.stringify(pack(paused, 'F-C', 'F-C-1', 'F-C-2'))));
  }
  times.sort((a, b) => a - b);
  cost.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      size,
      at,
      depth: 4,
      load: 1,
      p50: times[17],
      p95: times[34],
      max: times.at(-1),
      estimate95: cost[34],
      bytes,
      local,
      rssDelta: process.memoryUsage().rss - rss,
    }),
  );
  assert(times[34] < 100);
}
