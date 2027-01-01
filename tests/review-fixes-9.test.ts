import { describe, expect, it } from 'vitest';
import { restoreMediaProgress } from '@glottoflux/application';

type P = Parameters<typeof restoreMediaProgress>[0];
type Ch = Parameters<typeof restoreMediaProgress>[1];

const chapter = (id: string, index: number, ranges: Array<{ id?: string; assetId: string; startMs: number; endMs: number }>): Ch[number] => ({
  id,
  index,
  title: id,
  ranges,
});

const baseProgress: NonNullable<P> = {
  bookId: 'b',
  assetId: 'A',
  rangeId: 'old',
  chapterIndex: 0,
  rangeIndex: 0,
  rangeStartMs: 30000,
  rangeEndMs: 60000,
  offsetInRangeMs: 15000,
  absoluteMediaMs: 45000,
  playbackRate: 1,
  updatedAt: 1,
};

describe('R3-01 same-asset re-segmentation progress identity', () => {
  it('repro 1: maps original media time 45000 into new [30000,60000) instead of reusing offset on [0,30000)', () => {
    const chapters = [chapter('ch0', 0, [
      { id: 'new0', assetId: 'A', startMs: 0, endMs: 30000 },
      { id: 'new1', assetId: 'A', startMs: 30000, endMs: 60000 },
    ])];
    const r = restoreMediaProgress(baseProgress, chapters);
    expect(r).toMatchObject({ chapterIndex: 0, rangeIndex: 1, rangeId: 'new1', assetId: 'A', offsetInRangeMs: 15000, absoluteMediaMs: 45000, needsReview: false });
  });

  it('repro 2: maps original media time 45000 into shifted range [40000,60000) with offset 5000, not 55000', () => {
    const chapters = [chapter('ch0', 0, [{ id: 'new1', assetId: 'A', startMs: 40000, endMs: 60000 }])];
    const r = restoreMediaProgress(baseProgress, chapters);
    expect(r).toMatchObject({ rangeIndex: 0, offsetInRangeMs: 5000, absoluteMediaMs: 45000, needsReview: false });
  });

  it('repro 3: identical duplicate ranges without discriminating identity require explicit review', () => {
    const chapters = [chapter('ch0', 0, [
      { id: 'dupA', assetId: 'A', startMs: 30000, endMs: 60000 },
      { id: 'dupB', assetId: 'A', startMs: 30000, endMs: 60000 },
    ])];
    const r = restoreMediaProgress(baseProgress, chapters);
    expect(r.assetId).toBe('A');
    expect(r.rangeStartMs).toBe(30000);
    expect(r.offsetInRangeMs).toBe(15000);
    expect(r.absoluteMediaMs).toBe(45000);
    expect(r.needsReview).toBe(true);
    expect(r.ambiguous).toBe(true);
  });

  it('valid stable rangeId uniquely disambiguates duplicate ranges without review', () => {
    const chapters = [chapter('ch0', 0, [
      { id: 'dupA', assetId: 'A', startMs: 30000, endMs: 60000 },
      { id: 'dupB', assetId: 'A', startMs: 30000, endMs: 60000 },
    ])];
    const r = restoreMediaProgress({ ...baseProgress, rangeId: 'dupB' }, chapters);
    expect(r).toMatchObject({ rangeIndex: 1, rangeId: 'dupB', offsetInRangeMs: 15000, absoluteMediaMs: 45000, needsReview: false });
  });

  it('unique old bounds disambiguate overlapping ranges while preserving media time', () => {
    const chapters = [chapter('ch0', 0, [
      { id: 'x', assetId: 'A', startMs: 45000, endMs: 90000 },
      { id: 'y', assetId: 'A', startMs: 30000, endMs: 60000 },
    ])];
    const r = restoreMediaProgress(baseProgress, chapters);
    expect(r).toMatchObject({ rangeIndex: 1, rangeId: 'y', offsetInRangeMs: 15000, absoluteMediaMs: 45000, needsReview: false });
  });

  it('same rangeId with changed bounds maps by trusted original media time, never reuses raw offset', () => {
    const chapters = [chapter('ch0', 0, [{ id: 'old', assetId: 'A', startMs: 40000, endMs: 60000 }])];
    const r = restoreMediaProgress({ ...baseProgress, needsReview: false }, chapters);
    expect(r).toMatchObject({ rangeId: 'old', offsetInRangeMs: 5000, absoluteMediaMs: 45000 });
    expect(r.needsReview).toBe(false);
  });

  it('old indices never beat verified original media time', () => {
    const chapters = [
      chapter('ch0', 0, [{ id: 'r0', assetId: 'A', startMs: 0, endMs: 30000 }]),
      chapter('ch1', 1, [{ id: 'r1', assetId: 'A', startMs: 30000, endMs: 60000 }]),
    ];
    const r = restoreMediaProgress({ ...baseProgress, chapterIndex: 0, rangeIndex: 0 }, chapters);
    expect(r).toMatchObject({ chapterIndex: 1, rangeIndex: 0, rangeId: 'r1', offsetInRangeMs: 15000, absoluteMediaMs: 45000, needsReview: false });
  });

  it('migrates legacy rate-multiplied absoluteMediaMs from trusted offset and flags review', () => {
    const chapters = [chapter('ch0', 0, [{ id: 'new', assetId: 'A', startMs: 40000, endMs: 60000 }])];
    const r = restoreMediaProgress({ ...baseProgress, playbackRate: 2, absoluteMediaMs: 90000 }, chapters);
    expect(r).toMatchObject({ offsetInRangeMs: 5000, absoluteMediaMs: 45000, playbackRate: 2, needsReview: true });
  });

  it('handles half-open adjacent boundary by selecting the range starting at the boundary', () => {
    const chapters = [chapter('ch0', 0, [
      { id: 'n0', assetId: 'A', startMs: 0, endMs: 30000 },
      { id: 'n1', assetId: 'A', startMs: 30000, endMs: 60000 },
    ])];
    const r = restoreMediaProgress({ bookId: 'b', assetId: 'A', chapterIndex: 0, rangeIndex: 0, rangeStartMs: 0, rangeEndMs: 30000, offsetInRangeMs: 30000, absoluteMediaMs: 30000, playbackRate: 1, updatedAt: 1 }, chapters);
    expect(r).toMatchObject({ rangeIndex: 1, rangeId: 'n1', offsetInRangeMs: 0, absoluteMediaMs: 30000, needsReview: false });
  });

  it('handles terminal end of chapter without inventing another position', () => {
    const chapters = [chapter('ch0', 0, [{ id: 'last', assetId: 'A', startMs: 0, endMs: 60000 }])];
    const r = restoreMediaProgress({ ...baseProgress, rangeId: 'old', rangeStartMs: 0, rangeEndMs: 60000, offsetInRangeMs: 60000, absoluteMediaMs: 60000 }, chapters);
    expect(r).toMatchObject({ rangeId: 'last', offsetInRangeMs: 60000, absoluteMediaMs: 60000, needsReview: false });
  });

  it('maps non-contiguous ranges on repeated same asset occurrence and multiple chapters', () => {
    const chapters = [
      chapter('ch0', 0, [{ id: 'p0', assetId: 'A', startMs: 10000, endMs: 20000 }, { id: 'p1', assetId: 'A', startMs: 40000, endMs: 50000 }]),
      chapter('ch1', 1, [{ id: 'p2', assetId: 'A', startMs: 50000, endMs: 80000 }]),
    ];
    const r = restoreMediaProgress({ ...baseProgress, rangeId: 'old', rangeStartMs: 0, rangeEndMs: 100000, offsetInRangeMs: 45000, absoluteMediaMs: 45000 }, chapters);
    expect(r).toMatchObject({ chapterIndex: 0, rangeIndex: 1, rangeId: 'p1', offsetInRangeMs: 5000, absoluteMediaMs: 45000, needsReview: false });
  });

  it('gap between new ranges preserves original time marker and requires review', () => {
    const chapters = [chapter('ch0', 0, [
      { id: 'g0', assetId: 'A', startMs: 10000, endMs: 20000 },
      { id: 'g1', assetId: 'A', startMs: 50000, endMs: 60000 },
    ])];
    const r = restoreMediaProgress({ ...baseProgress, rangeId: 'old', rangeStartMs: 0, rangeEndMs: 100000, offsetInRangeMs: 35000, absoluteMediaMs: 35000 }, chapters);
    expect(r.needsReview).toBe(true);
    expect(r.unresolved).toBe(true);
    expect(r.preservedAbsoluteMediaMs).toBe(35000);
  });

  it('missing asset returns unresolved review hint and never silently maps to another asset', () => {
    const chapters = [chapter('ch0', 0, [{ id: 'b0', assetId: 'B', startMs: 0, endMs: 60000 }])];
    const r = restoreMediaProgress(baseProgress, chapters);
    expect(r.unresolved).toBe(true);
    expect(r.needsReview).toBe(true);
    expect(r.preservedAbsoluteMediaMs).toBe(45000);
    expect(r.assetId).not.toBe('B');
  });

  it('assetVersion mismatch forces review even when time falls in a range', () => {
    const chapters = [chapter('ch0', 0, [{ id: 'n1', assetId: 'A', startMs: 30000, endMs: 60000 }])];
    const r = restoreMediaProgress({ ...baseProgress, assetVersion: 'v-old' }, chapters, { assetVersions: { A: 'v-new' } });
    expect(r.offsetInRangeMs).toBe(15000);
    expect(r.absoluteMediaMs).toBe(45000);
    expect(r.needsReview).toBe(true);
    expect(r.versionMismatch).toBe(true);
  });

  it('legacy progress without stable IDs stays conservative when structure changed', () => {
    const legacy: NonNullable<P> = { bookId: 'b', chapterIndex: 0, rangeIndex: 0, offsetInRangeMs: 15000, absoluteMediaMs: 45000, playbackRate: 1, updatedAt: 1 };
    const same = [chapter('ch0', 0, [{ assetId: 'A', startMs: 30000, endMs: 60000 }])];
    const r1 = restoreMediaProgress({ ...legacy, rangeStartMs: 30000, rangeEndMs: 60000 }, same);
    expect(r1).toMatchObject({ offsetInRangeMs: 15000, absoluteMediaMs: 45000 });
    const moved = [chapter('ch0', 0, [{ assetId: 'A', startMs: 0, endMs: 30000 }, { assetId: 'A', startMs: 30000, endMs: 60000 }])];
    const r2 = restoreMediaProgress({ ...legacy, rangeStartMs: 30000, rangeEndMs: 60000 }, moved);
    expect(r2.needsReview).toBe(true);
    expect(r2.preservedAbsoluteMediaMs).toBe(45000);
  });

  it('random legal re-segmentation conserves original media time with half-open boundaries', () => {
    let seed = 0x51f15e;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
    for (let iter = 0; iter < 250; iter++) {
      const total = 60000 + Math.floor(rnd() * 240000);
      const cuts = new Set<number>([0, total]);
      const n = 2 + Math.floor(rnd() * 9);
      while (cuts.size < n + 1) cuts.add(1 + Math.floor(rnd() * (total - 1)));
      const sorted = [...cuts].sort((a, b) => a - b);
      const oldRanges = [];
      for (let i = 0; i + 1 < sorted.length; i++) oldRanges.push({ id: `old-${iter}-${i}`, assetId: 'A', startMs: sorted[i]!, endMs: sorted[i + 1]! });
      const target = Math.floor(rnd() * total);
      const oldRange = oldRanges.find((r) => target >= r.startMs && target < r.endMs)!;
      const offset = target - oldRange.startMs;
      // New randomized partition, shuffled across chapters, with different stable IDs and no useful old rangeId.
      const cuts2 = new Set<number>([0, total]);
      const m = 2 + Math.floor(rnd() * 12);
      while (cuts2.size < m + 1) cuts2.add(1 + Math.floor(rnd() * (total - 1)));
      const sorted2 = [...cuts2].sort((a, b) => a - b);
      const newRanges = [];
      for (let i = 0; i + 1 < sorted2.length; i++) newRanges.push({ id: `new-${iter}-${i}`, assetId: 'A', startMs: sorted2[i]!, endMs: sorted2[i + 1]! });
      for (let i = newRanges.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [newRanges[i], newRanges[j]] = [newRanges[j]!, newRanges[i]!]; }
      const chapters: Ch = newRanges.map((r, i) => chapter(`c${i}`, i, [r]));
      const progress: P = {
        bookId: 'b', assetId: 'A', rangeId: oldRange.id,
        chapterIndex: 0, rangeIndex: 0,
        rangeStartMs: oldRange.startMs, rangeEndMs: oldRange.endMs,
        offsetInRangeMs: offset, absoluteMediaMs: target,
        playbackRate: 1, updatedAt: 1,
      };
      const r = restoreMediaProgress(progress, chapters);
      expect(r.absoluteMediaMs, `iter ${iter} target ${target}`).toBe(target);
      expect(r.offsetInRangeMs).toBe(target - r.rangeStartMs);
      expect(target >= r.rangeStartMs && target < r.rangeEndMs || (target === total && r.rangeEndMs === total)).toBe(true);
      expect(r.assetId).toBe('A');
      expect(r.needsReview, `iter ${iter}`).toBe(false);
    }
  });
});
