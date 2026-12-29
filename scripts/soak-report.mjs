import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const lines = readFileSync(process.argv[2] ?? 'docs/evidence/id/soak.txt', 'utf8')
  .trim()
  .split('\n');
const runs = lines.filter((x) => x.startsWith('F-B real-time speech'));
assert.equal(runs.length, 1, 'never concatenate runs');
const target = Number(runs[0].split(' ').at(-1));
const samples = lines.filter((x) => x.startsWith('{"elapsed"')).map((x) => JSON.parse(x));
assert(samples.length);
const last = samples.at(-1);
const first = samples[0];
const round = (n) => +n.toFixed(3);
let gap = 0;
for (const [i, s] of samples.entries()) {
  const prev = samples[i - 1];
  assert(
    s.seconds > (prev?.seconds ?? 0) && s.elapsed > (prev?.elapsed ?? 0) && s.frames > (prev?.frames ?? 0),
  );
  assert(s.errors === 0 && s.peak > 0 && Math.abs(s.frames / 48000 - s.seconds) < 0.001);
  gap = Math.max(gap, s.elapsed - (prev?.elapsed ?? 0));
}
console.log(runs[0]);
console.log('status', last.seconds >= target && lines.at(-1) === 'PASS soak' ? 'PASS' : 'INCOMPLETE');
console.log(
  'samples',
  samples.length,
  'max interval s',
  round(gap),
  'rendered s',
  round(last.seconds),
  'elapsed s',
  round(last.elapsed),
  'frames',
  last.frames,
  'starts',
  last.starts,
  'worklet failures',
  last.errors,
);
console.log(
  'RSS MiB sum (includes shared memory), CPU % of one core (live process tree), JS heap MiB, origin storage MiB',
);
console.log('minute rss cpu heap storage');
const points = [
  first,
  ...[15, 30, 45, 60, 75, 90, 105, 120].map((m) => samples.find((s) => s.elapsed >= m * 60)).filter(Boolean),
  last,
];
for (const s of new Set(points))
  console.log(
    round(s.elapsed / 60),
    round(s.rssKiB / 1024),
    round((100 * s.cpuSeconds) / s.elapsed),
    round(s.heap / 1048576),
    round(s.storage / 1048576),
  );
console.log(
  'max sampled RSS MiB',
  round(Math.max(...samples.map((s) => s.rssKiB)) / 1024),
  'max sampled heap MiB',
  round(Math.max(...samples.map((s) => s.heap)) / 1048576),
  'origin storage delta B',
  last.storage - first.storage,
);
