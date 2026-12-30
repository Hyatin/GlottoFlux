import { test, expect, vi, afterEach } from 'vitest';
import { paged, windowFor } from '../apps/web/src/paging.ts';
import { initial, preview, reduce } from '@glottoflux/core';
import type { Policy } from '@glottoflux/contracts';
import { readFile } from 'node:fs/promises';
const policy: Policy = {
  schemaVersion: 1,
  id: 'chapters',
  revision: 1,
  grain: { kind: 'chapter' },
  steps: [
    { id: 'one', selector: { role: 'target_full' }, count: 1 },
    { id: 'two', selector: { role: 'native_full' }, count: 1 },
    { id: 'three', selector: { role: 'native_support', supportKind: 'summary' }, count: 1 },
  ],
  cycleCount: 1,
  rates: { default: 1, native: 1, target: 1 },
  repeatGapMs: 0,
  stepGapMs: 0,
  cycleGapMs: 0,
  unitGapMs: 0,
  advancement: { kind: 'auto' },
};
afterEach(() => {
  vi.unstubAllGlobals();
});
test.each([10000, 100000])('D-L01 bounded windows and original media references %i', async (n) => {
  vi.stubGlobal(
    'fetch',
    async (path: string) => new Response(await readFile('apps/web/public/' + path, 'utf8')),
  );
  const { manifest: b } = await paged(n);
  let s = initial(b, policy, 'j', 'run');
  for (const ordinal of [16, 640, 1024, n - 16]) {
    const input = { kind: 'seek_explicit' as const, ordinal, reason: 'test' };
    await windowFor(b, s.cp, input);
    s = reduce(b, s, input).state;
    expect(s.cp.storyCursor).toBe(ordinal);
    expect(b.anchors.length).toBeLessThanOrEqual(80);
    const r = preview(b, policy, ordinal);
    expect(r.failures).toEqual([]);
    expect(r.requested.end).toBe(ordinal + 16);
    expect(b.assets.every((a) => a.boundaries.every((z) => z.ordinal >= 0 && z.ordinal <= n))).toBe(true);
  }
  const prev = b.anchors;
  vi.stubGlobal('fetch', async () => new Response('{}'));
  await expect(windowFor(b, s.cp, { kind: 'seek_explicit', ordinal: 320, reason: 'test' })).rejects.toThrow(
    'PAGE_DIGEST',
  );
  expect(b.anchors).toBe(prev);
});
