import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadSpeechBook } from '@glottoflux/adapters';
import { preview } from '@glottoflux/core';
import type { Policy } from '@glottoflux/contracts';
for (const name of ['F-A', 'F-B'])
  it('IC speech provenance and playable assets ' + name, async () => {
    const root = 'apps/web/public/' + name + '/';
    const parsed = await loadSpeechBook(JSON.parse(readFileSync(root + 'book.json', 'utf8')));
    if (!parsed.ok) throw Error(parsed.error.code);
    const { manifest: b, texts } = parsed.value;
    if (name === 'F-B') {
      const words = b.representations
        .filter((r) => r.role === 'target_full')
        .map((r) => texts[r.textRef])
        .join(' ')
        .split(/\s+/).length;
      expect(words).toBeGreaterThanOrEqual(1000);
      expect(words).toBeLessThanOrEqual(2000);
    }
    for (const a of b.assets) {
      const bytes = readFileSync(root + a.id + '.flac');
      expect(bytes.subarray(0, 4).toString()).toBe('fLaC');
      expect('sha256:' + createHash('sha256').update(bytes).digest('hex')).toBe(a.mediaDigest);
      expect(a.boundaries.at(-1)).toMatchObject({ mediaMs: a.durationMs });
    }
    const p: Policy = {
      schemaVersion: 1,
      id: 'p',
      revision: 1,
      grain: { kind: 'phrase' },
      steps: [{ id: 'one', selector: { role: 'target_full' }, count: 1 }],
      cycleCount: 1,
      rates: { default: 1, native: 1, target: 1 },
      repeatGapMs: 0,
      stepGapMs: 0,
      cycleGapMs: 0,
      unitGapMs: 0,
      advancement: { kind: 'auto' },
    };
    expect(preview(b, p, 0).failures).toEqual([]);
    expect(preview({ ...b, assets: [] }, p, 0).failures[0]?.reason).toBe('missing_audio');
    const assets = b.assets.map((a) => ({
      ...a,
      boundaries: a.boundaries.map((x) =>
        x.ordinal === 1 ? { ordinal: 1, status: 'unavailable' as const, evidenceRef: 'fault' } : x,
      ),
    }));
    expect(preview({ ...b, assets }, p, 0).failures[0]?.reason).toBe('unsafe_boundary');
  });
