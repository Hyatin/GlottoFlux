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
