import { it, expect } from 'vitest';
import { partition, resolve } from '@glottoflux/core';
import type { Book } from '@glottoflux/core';
import fa from '../fixtures/F-A.json';
import phrase from '../fixtures/F-A-phrase.json';
import bad from '../fixtures/F-A-unaligned.json';
const b = fa.manifest as Book;
it('T01–05 suffix and duration', () => {
  for (const kind of ['sentence', 'paragraph', 'semantic', 'chapter'] as const)
    expect(partition(b, 1, { kind })).toMatchObject({
      start: 1,
      end: kind === 'sentence' ? 2 : kind === 'chapter' ? 6 : 3,
    });
  for (const sentences of [2, 3, 10])
    expect(partition(b, 1, { kind: 'count', sentences }).end).toBe(Math.min(6, 1 + sentences));
  for (const targetMs of [1000, 5000])
    expect(partition(b, 0, { kind: 'duration', targetMs }).end).toBe(targetMs === 1000 ? 1 : 2);
  expect(partition(phrase.manifest as Book, 1, { kind: 'sentence' }).end).toBe(2);
  expect(partition(phrase.manifest as Book, 0, { kind: 'phrase' }).end).toBe(1);
  expect(() => partition(b, 0, { kind: 'phrase' })).toThrow();
});
it('T22–25 T38 T57 exact support and classified failures', () => {
  const q = partition(b, 1, { kind: 'sentence' }),
    s = { role: 'target_full' } as const;
  expect(resolve(b, { role: 'native_support', supportKind: 'summary' }, q)).toMatchObject({
    kind: 'unsafe_boundary',
    candidate: { start: 0, end: 3 },
  });
  expect(resolve({ ...b, assets: [] }, s, q)).toMatchObject({ reason: 'missing_audio' });
  expect(resolve(b, { ...s, representationVersion: 'wrong' }, q).kind).toBe('incompatible');
  const u = bad.manifest as Book;
  expect(resolve(u, s, partition(u, 3, { kind: 'sentence' })).kind).toBe('unsafe_boundary');
});
