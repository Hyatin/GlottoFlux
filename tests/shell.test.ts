import { test, expect } from 'vitest';
import { reached } from '../apps/web/src/boundary.ts';
test('F22 native or child still audible after parent advanced', () => {
  const cp = {
    storyCursor: 7,
    status: 'playing',
    cycle: { range: { start: 0 } },
    focus: { job: { slice: { range: { start: 1 } } } },
  };
  expect(reached(cp, 2)).toBe(false);
  expect(reached(cp, 7)).toBe(false);
  expect(reached(cp, 7, true)).toBe(false);
  expect(reached({ ...cp, status: 'finished' }, 7)).toBe(true);
});
import { due } from '../apps/web/src/boundary.ts';
import { flatten, toTree } from '../apps/web/src/tree.ts';
import type { Policy } from '@glottoflux/contracts';
import { compile } from '@glottoflux/core';
const p: Policy = {
  id: 'custom',
  schemaVersion: 1,
  revision: 1,
  grain: { kind: 'chapter' },
  steps: [0, 1, 2, 3, 4].map((i) => ({
    id: 's' + i,
    count: 2,
    rate: 1.2,
    selector: { role: 'target_full' },
  })),
  advancement: { kind: 'explicit', stepId: 's1', allowReduced: false },
  rates: { target: 1, native: 1, default: 1 },
  cycleCount: 2,
  unitGapMs: 100,
  stepGapMs: 0,
  repeatGapMs: 0,
  cycleGapMs: 200,
};
test.each([0, 1, 2, 3])('F19 reversible root plus %i levels', (depth) => {
  const layers = [
    { lo: 1, hi: 4, cycles: 2, grain: { kind: 'paragraph' as const } },
    { lo: 1, hi: 2, cycles: 1, grain: { kind: 'sentence' as const } },
    { lo: 1, hi: 2, cycles: 1, grain: { kind: 'phrase' as const }, stepGapMs: 57 },
  ].slice(0, depth);
  const q: Policy = depth ? { ...p, hierarchy: { version: 1, layers } } : p;
  expect(flatten(q, toTree(q))).toEqual(q);
  expect(compile(flatten(q, toTree(q))).id).toBe('s1');
});
test('F18 two separate groups survive interleaved steps and reordering', () => {
  const q: Policy = {
    ...p,
    hierarchy: {
      version: 1,
      layers: [1, 3].map((lo) => ({ lo, hi: lo + 1, grain: { kind: 'sentence' }, cycles: 1 })),
    },
  };
  const tree = toTree(q);
  expect(flatten(q, tree)).toEqual(q);
  tree.unshift(tree.splice(3, 1)[0]!);
  const edited = flatten(q, tree);
  expect(edited.steps[0]!.id).toBe('s3');
  expect(edited.hierarchy?.layers.map((l) => l.lo)).toEqual([0, 2]);
  expect(compile(edited).id).toBe('s1');
});
const live = (start: number, storyCursor = 7, group = 0) => ({
  storyCursor,
  status: 'playing',
  cycle: { range: { start: group } },
  focus: { job: { slice: { range: { start } } } },
});
const sentence = { label: 'sentence', edge: 2 };
const focus = { ...live(0, 0), runId: 'local' };
const local = { ...sentence, review: true, run: 'local' };
test.each([
  ['first target', 0, 0, 2],
  ['native full', 1, 7, 2],
  ['summary', 0, 4, 4],
  ['child after prelisten', 3, 9, 4],
  ['repeat', 2, 3, 3],
  ['chapter end obligations', 6, 7, 7],
] as const)('F22 %s waits until heard boundary', (_, start, story, end) => {
  expect(reached(live(start, story), end)).toBe(false);
  expect(reached(live(end, story), end)).toBe(true);
  expect(reached(live(end, story), end, true)).toBe(false);
  expect(reached(live(end, story, end), end, true)).toBe(true);
});
test('F22 previous sentence uses review position', () => expect(due(local, live(7), focus, 0)).toBe(false));
test('F22 main alarm suspended during focus', () => expect(due(sentence, live(2), focus, 0)).toBe(false));
test('F22 repeat loop rotates review run', () =>
  expect(due(local, live(1), { ...focus, runId: 'next' }, 0)).toBe(true));
test('F22 hidden and resumed after deadline', () =>
  expect(due({ label: 'time', deadline: 30 }, live(1), focus, 35)).toBe(true));
test('F22 page change leaves paused deadline in force', () =>
  expect(due({ label: 'time', deadline: 10 }, { ...live(0), status: 'paused' }, undefined, 10)).toBe(true));
test('F22 policy change across sentence', () => expect(due(sentence, live(3), undefined, 0)).toBe(true));
test('F22 cancellation', () => expect(due(undefined, live(7), undefined, 1000)).toBe(false));
test('F22 finish review without main advancement', () =>
  expect(due(local, live(0), undefined, 0)).toBe(true));
