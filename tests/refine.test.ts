import { test, expect } from 'vitest';
import type { Book } from '@glottoflux/core';
import { partition } from '@glottoflux/core';
import { standard, displaySettings, type Step } from '@glottoflux/contracts';
import fa from '../fixtures/F-A.json';
import { reference, clock, seconds, display } from '../apps/web/src/reference.ts';
const b = fa.manifest as Book;
const r = partition(b, 0, { kind: 'chapter' });
test('FR01–03 chapter boundaries', () => {
  const a = reference(b, r);
  expect(a.timed).toBe(true);
  expect(a.locate(a.total)).toBeLessThan(r.end);
  for (const x of a.at.slice(0, -1)) expect(a.locate(a.time(x))).toBe(x);
  expect(clock(5070000)).toBe('1:24:30');
});
test('FR09 missing asset', () => expect(reference({ ...b, assets: [] }, r).timed).toBe(false));
test('FR20/21 decimals', () => {
  for (const n of [0, 1, 100, 250, 375, 500, 1000, 2500, 59999, 60000])
    expect(seconds(String(n / 1000))).toBe(n);
  expect(seconds('')).toBeUndefined();
  expect(seconds('0,375')).toBe(375);
  for (const s of ['0.0001', '60.001', '-1', 'abc', ' ']) expect(() => seconds(s)).toThrow();
});
test('FR24–27 captions', () => {
  const step: Step = { selector: { role: 'target_full' }, count: 2, id: 's0' };
  expect([0, 1].map((n) => display(step, n, 'first', 2, false).native)).toEqual([false, true]);
  expect(
    display({ ...step, selector: { role: 'native_support', supportKind: 'summary' } }, 0, 'native', 2, false)
      .native,
  ).toBe(true);
  expect(display({ ...step, display: 'none' }, 0, 'always', 1, true).native).toBe(false);
  expect(display({ ...step, display: 'tap' }, 0, 'always', 1, false).native).toBe(false);
});
test('FR29/30 settings allowlist', () => {
  expect(() => displaySettings({ ...standard, text: 'reject' })).toThrow();
  expect(() => displaySettings({ ...standard, minus: 0 })).toThrow();
  expect(displaySettings(standard)).toEqual(standard);
});
import { compile, initial } from '@glottoflux/core';
import type { Policy } from '@glottoflux/contracts';
test('FR18 FR36 one million plays remain lazy', () => {
  const policy: Policy = {
    id: 'custom',
    schemaVersion: 1,
    revision: 1,
    cycleCount: 100,
    grain: { kind: 'chapter' },
    steps: [{ id: 's0', selector: { role: 'target_full' }, count: 100, display: 'tap' }],
    hierarchy: { version: 1, layers: [{ lo: 0, hi: 1, cycles: 100, grain: { kind: 'sentence' } }] },
    repeatGapMs: 0,
    stepGapMs: 0,
    unitGapMs: 0,
    cycleGapMs: 0,
    advancement: { kind: 'auto' },
    rates: { default: 1, target: 1, native: 1 },
  };
  const plan = compile(policy);
  expect(JSON.stringify(plan).length).toBeLessThan(4000);
  const s = initial(b, policy, 'journey', 'run');
  expect(JSON.stringify(s).length).toBeLessThan(16000);
  expect(() =>
    compile({ ...policy, steps: [{ ...policy.steps[0]!, display: 'leak' }] } as unknown as Policy),
  ).toThrow();
});
test('FR09 reordered representation cannot contribute a false clock', () => {
  const reps = b.representations.map((x) => ({ ...x, spans: [...x.spans].reverse() }));
  expect(reference({ ...b, representations: reps }, r).timed).toBe(false);
});

import { validateManifest } from '@glottoflux/contracts';
test('aligned original audio needs no synthetic voice and keeps the reference clock', () => {
  const assets = b.assets.map((x) => {
    const y: Record<string, unknown> = { ...x, origin: 'original' };
    delete y.voiceRef;
    delete y.synthesisParamsRef;
    return y;
  });
  const original = { ...b, assets };
  const valid = validateManifest(original);
  expect(valid.ok).toBe(true);
  expect(reference(original as unknown as Book, r).times).toEqual(reference(b, r).times);
  for (const patch of [
    { origin: 'invalid' },
    { origin: 'synthesized' },
    { synthesisParamsRef: 'wrong' },
    { provenanceRef: null },
  ]) {
    expect(validateManifest({ ...original, assets: assets.map((a) => ({ ...a, ...patch })) }).ok).toBe(false);
  }
});
test('mid-cut, longest span, end and fallback stay within chapter', () => {
  const a = reference(b, r);
  for (let i = 1; i < a.times.length; i++) {
    const mid = (a.times[i - 1]! + a.times[i]!) / 2;
    expect(a.locate(mid)).toBe(a.at[i - 1]);
    expect(a.time(a.locate(mid))).toBe(a.times[i - 1]);
  }
  expect(a.locate(-1)).toBe(r.start);
  expect(a.locate(a.total)).toBe(a.at.at(-2));
  const missing = reference({ ...b, assets: [] }, r);
  expect(missing.locate(missing.total)).toBe(r.end - 1);
});
test('caption choices use current pass and actual role without mutating steps', () => {
  const step: Step = { selector: { role: 'target_full' }, count: 3, id: 's' };
  for (const [rule, passes] of Object.entries({
    always: '111',
    never: '000',
    native: '000',
    tap: '000',
    first: '011',
    after: '001',
  })) {
    expect([0, 1, 2].map((n) => Number(display(step, n, rule, 3, false).native)).join('')).toEqual(passes);
  }
  for (const supportKind of ['simplified', 'summary', 'explanation'] as const) {
    const aux: Step = { ...step, selector: { role: 'native_support', supportKind } };
    expect(display(aux, 0, 'native', 2, false).native).toBe(true);
    expect(display(aux, 0, 'never', 2, true).native).toBe(false);
    expect(display({ ...aux, display: 'target' }, 0, 'always', 2, true).native).toBe(false);
  }
  expect(display(step, 1, 'tap', 2, true).native).toBe(true);
  expect(display({ ...step, display: 'both' }, 0, 'never', 2, false).native).toBe(true);
  expect(display({ ...step, display: 'native' }, 1, 'always', 2, false).target).toBe(false);
});
