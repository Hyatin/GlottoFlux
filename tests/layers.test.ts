import { test, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { pack, checkStamp, type Policy, type Book } from '@glottoflux/contracts';
import { estimate, preview, initial, reduce, token } from '@glottoflux/core';
import { resumeStamp } from '@glottoflux/application';
import data from '../apps/web/public/F-A/book.json';
const book = data.manifest as Book;
const policy: Policy = {
  schemaVersion: 1,
  id: 'custom',
  revision: 1,
  grain: { kind: 'phrase' },
  steps: [{ id: 's0', selector: { role: 'target_full' }, count: 1 }],
  cycleCount: 1,
  rates: { default: 1, target: 1, native: 1 },
  repeatGapMs: 0,
  stepGapMs: 0,
  cycleGapMs: 0,
  unitGapMs: 0,
  advancement: { kind: 'auto' },
};
const b = randomUUID(),
  edition = randomUUID(),
  media = randomUUID();
const nested: Policy = {
  ...policy,
  grain: { kind: 'chapter' },
  cycleCount: 2,
  steps: ['target_full', 'native_full', 'target_full'].map((role, i) => ({
    id: 's' + i,
    count: i ? 1 : 2,
    selector: { role: role as 'target_full' | 'native_full' },
  })),
  hierarchy: {
    version: 1,
    layers: [
      { lo: 0, hi: 2, cycles: 1, grain: { kind: 'paragraph' } },
      { lo: 0, hi: 2, cycles: 1, grain: { kind: 'sentence' } },
      { lo: 0, hi: 1, cycles: 2, grain: { kind: 'phrase' }, unitGapMs: 47 },
    ],
  },
  repeatGapMs: 11,
  stepGapMs: 21,
  cycleGapMs: 31,
  unitGapMs: 41,
};
test('E04 E06-08 E23 E25 E38 bounded stack and exact cost including nested transitions', () => {
  const r = preview(book, nested, 0);
  expect(r.failures).toEqual([]);
  let s = reduce(book, initial(book, nested, b, randomUUID()), { kind: 'play' }).state;
  let ms = 0,
    advances = 0;
  const cost = estimate(book, nested, 0)!.group;
  const delays = new Set<number>();
  for (let i = 0; i < 1000 && s.cp.cycle?.range.start === 0; i++) {
    const c = s.cp;
    expect(estimate(book, nested, 0, c)?.group).toBeCloseTo(cost - ms);
    const stamp = pack(s, b, edition, media);
    expect(checkStamp(stamp).schema).toBe(2);
    expect(resumeStamp(book, stamp, b, edition, media, randomUUID()).cp.cycle).toEqual(c.cycle);
    if (c.gap) {
      delays.add(c.gap.totalMs);
      ms += c.gap.totalMs;
      s = reduce(book, s, { kind: 'elapsed', revision: c.revision, ms: c.gap.totalMs }).state;
      continue;
    }
    const j = c.focus!.job,
      t = token(j),
      { startMs: fromMs, endMs: toMs } = j.slice;
    ms += toMs - fromMs;
    s = reduce(book, s, {
      kind: 'media',
      event: { kind: 'started', token: t, sequence: 1, mediaMs: fromMs },
    }).state;
    s = reduce(book, s, {
      kind: 'media',
      event: { kind: 'progress', sequence: 2, token: t, fromMs, toMs, effectiveWallMs: toMs - fromMs },
    }).state;
    if (s.cp.storyCursor > c.storyCursor) {
      expect(j.primary).toBe(true);
      advances++;
    } else expect(j.primary).toBe(false);
  }
  expect(advances).toBe(r.actual.end);
  expect(ms).toBeCloseTo(cost);
  expect(delays).toEqual(new Set([11, 21, 31, 41, 47]));
});
test('E37 invalid repeat product and crossing layers rejected', () => {
  for (const layers of [
    nested.hierarchy!.layers.map((l) => ({ ...l, cycles: 100 })),
    [
      { lo: 0, hi: 2 },
      { lo: 1, hi: 3 },
    ].map((l) => ({ ...l, cycles: 1, grain: policy.grain })),
  ]) {
    expect(() =>
      preview(book, { ...nested, cycleCount: 100, hierarchy: { version: 1, layers } }, 0),
    ).toThrow();
  }
});

import { checkModes, type Layer, type Selector, validatePolicy } from '@glottoflux/contracts';
function layer(lo: number, hi: number, kind: 'phrase' | 'sentence' | 'paragraph' | 'count'): Layer {
  return { lo, hi, cycles: 1, grain: kind === 'count' ? { kind, sentences: 3 } : { kind } };
}
function example(seq: string, layers: Layer[], chapter = false): Policy {
  return {
    ...policy,
    grain: { kind: chapter ? 'chapter' : 'paragraph' },
    hierarchy: { version: 1, layers },
    steps: [...seq].map((k, i) => {
      const selector: Selector =
        k === 's' || k === 'e'
          ? { role: 'native_support', supportKind: k === 's' ? 'summary' : 'explanation' }
          : { role: k === 'n' ? 'native_full' : 'target_full' };
      return { selector, id: 's' + i, count: k === 'T' ? 2 : 1 };
    }),
  };
}
const samples = [
  example('Tntts', [layer(0, 3, 'sentence')]),
  example('TnTnte', [layer(0, 4, 'sentence'), layer(0, 2, 'phrase')]),
  example('tsTnt', [layer(2, 4, 'sentence')]),
  example('tnTts', [layer(0, 3, 'count')], true),
  example('Ttntt', [layer(0, 2, 'sentence'), layer(0, 1, 'phrase'), layer(2, 4, 'sentence')]),
  example('Tntst', [layer(0, 4, 'paragraph'), layer(0, 3, 'count'), layer(0, 2, 'sentence')], true),
];
test.each(samples.map((q, i) => [String.fromCharCode(i + 65), q] as const))(
  'E02–05 E28 example %s preflight and order',
  (key, q) => {
    const report = preview(book, q, 0);
    if (key === 'B') {
      expect(report.failures.some((z) => z.step === 's5')).toBe(true);
      expect(estimate(book, q, 0)).toBeUndefined();
      return;
    }
    expect(report.failures).toEqual([]);
    let s = reduce(book, initial(book, q, b, randomUUID()), { kind: 'play' }).state;
    const order: string[] = [];
    while (s.cp.cycle?.range.start === 0 && order.length < 200) {
      const j = s.cp.focus!.job,
        t = token(j),
        { startMs: fromMs, endMs: toMs } = j.slice;
      order.push(j.stepId.slice(1));
      s = reduce(book, s, {
        kind: 'media',
        event: { kind: 'started', token: t, sequence: 1, mediaMs: fromMs },
      }).state;
      s = reduce(book, s, {
        kind: 'media',
        event: { kind: 'progress', sequence: 2, token: t, fromMs, toMs, effectiveWallMs: toMs - fromMs },
      }).state;
    }
    expect(s.cp.storyCursor).toBe(report.actual.end);
    if (key === 'C') expect(order.join('')).toBe('00001' + '2222332232234444');
    if (key === 'E') expect(order.join('')).toBe('000011001001223323234444');
  },
);
test('E09–11 E30 E33–34 E37 deterministic nested switches, pending and stale callbacks', () => {
  let seed = 4391;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  let s = reduce(book, initial(book, policy, b, randomUUID()), { kind: 'play' }).state;
  const stale = token(s.cp.focus!.job);
  for (let i = 2; i < 90; i++) {
    const q = { ...samples[[0, 2, 4, 5][random() % 4]!]!, revision: i };
    const when = i % 3 ? 'now' : 'next_cycle';
    s = reduce(book, s, {
      kind: 'policy_request',
      request: {
        id: randomUUID(),
        requestSequence: i,
        policy: q,
        when,
        disposition: i % 5 ? 'cancel_pending' : 'preserve_pending',
      },
    }).state;
    expect(!!s.cp.pending).toBe(when === 'next_cycle' || i % 5 === 0);
    if (s.cp.pending && i % 2) s = reduce(book, s, { kind: 'cancel', id: s.cp.pending.id }).state;
    s = reduce(book, s, { kind: 'pause' }).state;
    const stamp = pack(s, b, edition, media);
    expect(JSON.stringify(stamp).length).toBeLessThan(16000);
    s = reduce(book, s, { kind: 'play' }).state;
    expect(s.cp.storyCursor).toBe(0);
    expect(() =>
      reduce(book, s, { kind: 'media', event: { kind: 'started', token: stale, sequence: 1, mediaMs: 0 } }),
    ).toThrow();
    expect(
      validatePolicy({
        ...q,
        hierarchy: { version: 1, layers: [layer(0, random() % 2 ? 'sentence'.length : 0, 'sentence')] },
      }).ok,
    ).toBe(false);
  }
});
test('E12 E31 modes accept only deliberate configuration, not content', () => {
  const x = {
    version: 1 as const,
    items: [{ id: b, name: 'Commute', policy: nested }],
    hidden: [0],
    stars: [b],
  };
  expect(checkModes(x)).toEqual(x);
  for (const extra of [
    { name: 'x'.repeat(41) },
    { path: 'local' },
    { policy: { ...policy, title: 'private' } },
  ])
    expect(() => checkModes({ ...x, items: [{ ...x.items[0]!, ...extra }] })).toThrow();
});
test('E25 step override, half played and paused gap leave distinct estimates', () => {
  const q: Policy = {
    ...policy,
    rates: { default: 1, target: 1, native: 0.5 },
    steps: [{ ...policy.steps[0]!, rate: 2, count: 2 }],
    repeatGapMs: 400,
  };
  let s = reduce(book, initial(book, q, b, randomUUID()), { kind: 'play' }).state;
  const j = s.cp.focus!.job,
    t = token(j),
    duration = j.slice.endMs - j.slice.startMs;
  const cost = duration + 400;
  expect(estimate(book, q, 0, s.cp)?.group).toBe(cost);
  const fromMs = j.slice.startMs,
    toMs = fromMs + Math.floor(duration / 2);
  s = reduce(book, s, {
    kind: 'media',
    event: { kind: 'started', token: t, sequence: 1, mediaMs: fromMs },
  }).state;
  s = reduce(book, s, {
    kind: 'media',
    event: {
      kind: 'progress',
      sequence: 2,
      token: t,
      fromMs,
      toMs,
      effectiveWallMs: Math.round((toMs - fromMs) / 2),
    },
  }).state;
  expect(estimate(book, q, 0, s.cp)?.group).toBe(cost - (toMs - fromMs) / 2);
  s = reduce(book, s, {
    kind: 'media',
    event: {
      kind: 'progress',
      sequence: 3,
      token: t,
      fromMs: toMs,
      toMs: j.slice.endMs,
      effectiveWallMs: Math.round((j.slice.endMs - toMs) / 2),
    },
  }).state;
  s = reduce(book, s, { kind: 'elapsed', revision: s.cp.revision, ms: 200 }).state;
  s = reduce(book, s, { kind: 'pause' }).state;
  expect(estimate(book, q, 0, s.cp)?.group).toBe(200 + duration / 2);
});
test.each(['target_full', 'native_full', 'explanation'] as const)(
  'E16 E18 E36 isolated %s has exposure but no story ledger',
  (role) => {
    const selector: Selector =
      role === 'explanation' ? { role: 'native_support', supportKind: role } : { role };
    const q: Policy = {
      ...policy,
      grain: { kind: 'sentence' },
      steps: [{ id: 's0', selector, count: 1 }],
      advancement: { kind: 'review_only' },
    };
    expect(() => initial(book, q, b, randomUUID(), 2)).toThrow('REVIEW_ONLY');
    let s = reduce(book, initial(book, q, b, randomUUID(), 2, true), { kind: 'play' }).state;
    const j = s.cp.focus!.job,
      t = token(j),
      { startMs: fromMs, endMs: toMs } = j.slice;
    expect(j.primary).toBe(false);
    s = reduce(book, s, {
      kind: 'media',
      event: { kind: 'started', token: t, sequence: 1, mediaMs: fromMs },
    }).state;
    const r = reduce(book, s, {
      kind: 'media',
      event: { kind: 'progress', sequence: 2, token: t, fromMs, toMs, effectiveWallMs: toMs - fromMs },
    });
    expect(r.ledger).toEqual([]);
    expect(r.exposures[0]?.review).toBe(true);
    expect(r.state.cp.storyCursor).toBe(2);
    expect(r.state.cp.status).toBe('paused');
    expect(r.state.cp.cycle).toBeUndefined();
  },
);

test('E05 E07 E10 E11 E38 parent preview, nested primary, intervening parent replay and outer pending boundary', () => {
  const q: Policy = {
    ...example('tntt', [layer(1, 2, 'phrase'), layer(3, 4, 'sentence')]),
    cycleCount: 2,
    advancement: { kind: 'explicit', stepId: 's1', allowReduced: false },
  };
  let s = reduce(book, initial(book, q, b, randomUUID()), { kind: 'play' }).state;
  s = reduce(book, s, {
    kind: 'policy_request',
    request: {
      id: randomUUID(),
      requestSequence: 1,
      policy: { ...policy, revision: 2 },
      when: 'now',
      disposition: 'preserve_pending',
    },
  }).state;
  const order: string[] = [];
  let count = 0;
  while (s.cp.pending && order.length < 40) {
    const job = s.cp.focus!.job,
      t = token(job),
      { startMs: fromMs, endMs: toMs } = job.slice;
    order.push(job.stepId);
    expect(job.primary).toBe(job.stepId === 's1' && job.cycleIndex === 0);
    s = reduce(book, s, {
      kind: 'media',
      event: { kind: 'started', token: t, sequence: 1, mediaMs: fromMs },
    }).state;
    const row = reduce(book, s, {
      kind: 'media',
      event: { kind: 'progress', sequence: 2, token: t, fromMs, toMs, effectiveWallMs: toMs - fromMs },
    });
    count += row.ledger.length;
    s = row.state;
    if (job.stepId === 's0' && !job.cycleIndex) expect(s.cp.storyCursor).toBe(0);
  }
  expect(order.join('')).toEqual('s0s0s0s0s1s1s1s1s2s2s2s2s3s3s3s3'.repeat(2));
  expect(count).toBe(4);
  expect(s.cp.storyCursor).toBe(4);
  expect(s.cp.activePolicy.grain.kind).toBe('phrase');
  expect(s.cp.cycle?.range.start).toBe(4);
});
test('E25 chapter duration folds bilingual rates, overrides, and exact intergroup delays', () => {
  const q: Policy = {
    ...policy,
    steps: nested.steps.slice(0, 2),
    unitGapMs: 470,
    stepGapMs: 295,
    repeatGapMs: 170,
    rates: { default: 1, target: 2, native: 0.5 },
  };
  const costs = Array.from({ length: 7 }, (_, i) => {
    const s = reduce(book, initial(book, policy, b, randomUUID(), i), { kind: 'play' }).state;
    const slice = s.cp.focus!.job.slice;
    const m = reduce(book, initial(book, { ...policy, steps: [q.steps[1]!] }, b, randomUUID(), i), {
      kind: 'play',
    }).state.cp.focus!.job.slice;
    const unit = (slice.endMs - slice.startMs) / 2;
    return { unit, group: unit * 2 + 170 + 295 + (m.endMs - m.startMs) * 2 };
  });
  const chapter = costs.reduce((sum, z) => sum + z.group, 0) + 470 * 6;
  expect(estimate(book, q, 0)).toEqual({ ...costs[0], chapter });
  expect(estimate({ ...book, assets: [] }, q, 0)).toBeUndefined();
});
test('E23 E34 reject crossed frames and mismatched stamp revisions while preserving flat v1', () => {
  const make = (q: Policy) =>
    pack(reduce(book, initial(book, q, b, randomUUID()), { kind: 'play' }).state, b, edition, media);
  const flat = make(policy);
  expect(flat.schema).toBe(1);
  expect(resumeStamp(book, flat, b, edition, media, randomUUID()).cp.status).toBe('paused');
  const x = make(nested);
  expect(() => checkStamp({ ...x, schema: 1 })).toThrow();
  x.group!.frames![2]!.end = 2;
  expect(() => resumeStamp(book, x, b, edition, media, randomUUID())).toThrow('INVALID_FRAME');
  x.group!.frames![2]!.end = 5;
  expect(() => checkStamp(x)).toThrow();
});
