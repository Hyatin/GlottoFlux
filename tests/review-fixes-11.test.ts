import { describe, expect, it } from 'vitest';
import * as app from '@glottoflux/application';
import type { AsrChunk, AsrMediaRange, AsrServiceBinding } from '@glottoflux/contracts';

const service: AsrServiceBinding = {
  serviceId: 'svc-local', serviceVersion: 'v1', providerId: 'glottoflux-local-asr', connection: 'local', environment: 'user_local_service', modelId: 'tiny', modelVersion: '1', cost: { kind: 'free' },
};
const done = (c: AsrChunk, segments: readonly { startMs: number; endMs: number; text: string }[], at = 10): AsrChunk => ({
  ...c, state: 'done', attempts: 1, result: { transcript: segments.map((s) => s.text).join(' '), segments, language: 'zh', serviceId: 'svc-local', modelId: 'tiny' }, completedAt: at,
  completedRange: { assetId: c.assetId, ...(c.assetVersion !== undefined ? { assetVersion: c.assetVersion } : {}), startMs: c.coreStartMs, endMs: c.coreEndMs },
});

describe('Phase II-4-R2 baseline regressions (R4-01/R4-02/R4-03)', () => {
  it('R4-01 missing_only keeps same physical range in a second logical chapter/occurrence', () => {
    const chapters = [
      { id: 'c0', index: 0, ranges: [{ id: 'r-a', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] },
      { id: 'c1', index: 1, ranges: [{ id: 'r-b', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] },
    ];
    const covered = [{ assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000, bookId: 'book-1', chapterId: 'c0', rangeId: 'r-a', rangeOccurrence: 0 }];
    const res = app.planAsrChunks({ chapters, selection: { kind: 'missing_only' }, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, coveredRanges: covered, bookId: 'book-1' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toHaveLength(1);
    expect(res.value[0]).toMatchObject({ chapterId: 'c1', chapterOrder: 1, rangeOccurrence: 1, assetId: 'z', assetVersion: 'v1' });
  });

  it('R4-01 same chapter repeated references cover only matching rangeOccurrence and preserve repeated chunks', () => {
    const chapters = [
      { id: 'c0', index: 0, ranges: [
        { id: 'r0', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 },
        { id: 'r0', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 },
      ] },
    ];
    const covered = [{ assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000, bookId: 'book-1', chapterId: 'c0', rangeId: 'r0', rangeOccurrence: 0 }];
    const res = app.planAsrChunks({ chapters, selection: { kind: 'missing_only' }, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, coveredRanges: covered, bookId: 'book-1' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toHaveLength(1);
    expect(res.value[0]).toMatchObject({ chapterId: 'c0', rangeOccurrence: 1, rangeId: 'r0' });
  });

  it('R4-01 legacy covered range without logical occurrence is conservative when physical media is referenced more than once', () => {
    const chapters = [
      { id: 'c0', index: 0, ranges: [{ id: 'r-a', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] },
      { id: 'c1', index: 1, ranges: [{ id: 'r-b', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] },
    ];
    const legacyCovered = [{ assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }];
    const res = app.planAsrChunks({ chapters, selection: { kind: 'missing_only' }, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, coveredRanges: legacyCovered, bookId: 'book-1' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toHaveLength(2);
    // Unique legacy physical range still counts as covered when there is only one logical occurrence.
    const unique = app.planAsrChunks({ chapters: [chapters[0]!], selection: { kind: 'missing_only' }, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, coveredRanges: legacyCovered, bookId: 'book-1' });
    expect(unique.ok).toBe(false);
    if (!unique.ok) expect(unique.error.code).toBe('NO_MISSING_RANGES');
  });

  it('R4-01 missing content reopens for different language/model/assetVersion and can reuse inference without duplicate cost', () => {
    const chapters = [{ id: 'c0', index: 0, ranges: [{ id: 'r0', assetId: 'z', assetVersion: 'v2', startMs: 0, endMs: 10_000 }] }];
    const coveredLang = [{ assetId: 'z', assetVersion: 'v2', startMs: 0, endMs: 10_000, chapterId: 'c0', rangeId: 'r0', rangeOccurrence: 0, language: 'en' }] as unknown as readonly AsrMediaRange[];
    const en = app.planAsrChunks({ chapters, selection: { kind: 'missing_only' }, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, coveredRanges: coveredLang, bookId: 'book-1' });
    expect(en.ok).toBe(true);
    const coveredVersion = [{ assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000, chapterId: 'c0', rangeId: 'r0', rangeOccurrence: 0, language: 'zh' }] as unknown as readonly AsrMediaRange[];
    const replaced = app.planAsrChunks({ chapters, selection: { kind: 'missing_only' }, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, coveredRanges: coveredVersion, bookId: 'book-1' });
    expect(replaced.ok).toBe(true);
    // Reuse completed inference for a new logical reference of the same physical range/config.
    const chaptersTwo = [
      { id: 'c0', index: 0, ranges: [{ id: 'r-a', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] },
      { id: 'c1', index: 1, ranges: [{ id: 'r-b', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] },
    ];
    const first = app.createAsrTask({ id: 't1', bookId: 'book-1', selection: { kind: 'current_chapter', chapterIndex: 0 }, chapters: chaptersTwo, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, now: 1 });
    expect(first.ok).toBe(true); if (!first.ok) return;
    const completed = done(first.value.chunks[0]!, [{ startMs: 0, endMs: 10_000, text: '共享识别正文' }]);
    const missing = app.createAsrTask({
      id: 't2', bookId: 'book-1', selection: { kind: 'missing_only' }, chapters: chaptersTwo, service, language: 'zh',
      policy: { maxChunkMs: 60_000, overlapMs: 0 }, priorChunks: [completed],
      coveredRanges: [{ assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000, bookId: 'book-1', chapterId: 'c0', rangeId: 'r-a', rangeOccurrence: 0 }], now: 2,
    });
    expect(missing.ok).toBe(true); if (!missing.ok) return;
    expect(missing.value.chunks).toHaveLength(1);
    expect(missing.value.chunks[0]).toMatchObject({ chapterId: 'c1', rangeOccurrence: 1, state: 'done', attempts: 0 });
    expect(missing.value.chunks[0]!.result?.transcript).toBe('共享识别正文');
  });

  it('R4-02 local re-recognition document order remains stable after persistence round-trip sorting', () => {
    const chapters = [{ id: 'c0', index: 0, ranges: [{ id: 'r0', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] }];
    const task = app.createAsrTask({ id: 'orig', bookId: 'book-1', selection: { kind: 'whole_book' }, chapters, service, language: 'zh', policy: { maxChunkMs: 5000, overlapMs: 0 }, now: 1 });
    expect(task.ok).toBe(true); if (!task.ok) return;
    expect(task.value.chunks).toHaveLength(2);
    const c0 = done(task.value.chunks[0]!, [{ startMs: 0, endMs: 2100, text: 'A' }, { startMs: 2100, endMs: 5000, text: 'B' }], 10);
    const c1 = done(task.value.chunks[1]!, [{ startMs: 0, endMs: 2100, text: 'C' }, { startMs: 2100, endMs: 5000, text: 'D' }], 11);
    const doc = app.createTranscriptFromAsr({ id: 'doc-r402', bookId: 'book-1', chunks: [c0, c1], createdAt: 1, service });
    expect(doc.segments.map((s) => s.text)).toEqual(['A', 'B', 'C', 'D']);
    const reTask = app.createAsrTask({ id: 're', bookId: 'book-1', selection: { kind: 'range', chapterIndex: 0, rangeIndex: 0, startMs: 5000, endMs: 10_000 }, chapters, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, now: 2 });
    expect(reTask.ok).toBe(true); if (!reTask.ok) return;
    const reDone = done(reTask.value.chunks[0]!, [{ startMs: 0, endMs: 2100, text: "C'" }, { startMs: 2100, endMs: 5000, text: "D'" }], 20);
    const candDoc = app.createTranscriptFromAsr({ id: 'cand', bookId: 'book-1', chunks: [reDone], createdAt: 2, service });
    const applied = app.applyReRecognizedTranscript(doc, candDoc.segments, { assetId: 'z', assetVersion: 'v1', startMs: 5000, endMs: 10_000, chapterOrder: 0, rangeOccurrence: 0, rangeId: 'r0' }, 'replace_pending_unconfirmed', 30);
    expect(applied.ok).toBe(true); if (!applied.ok) return;
    expect(applied.value.segments.map((s) => s.text)).toEqual(['A', 'B', "C'", "D'"]);
    // Persistence reads sort segments by the document comparator export; baseline only has task comparator.
    const appAny = app as unknown as Record<string, unknown>;
    const comparator = (typeof appAny.compareTranscriptSegmentsForDocument === 'function'
      ? appAny.compareTranscriptSegmentsForDocument
      : app.compareAsrLogicalOrder) as (a: unknown, b: unknown) => number;
    const reloaded = [...applied.value.segments].sort((a, b) => comparator(a, b));
    expect(reloaded.map((s) => s.text)).toEqual(['A', 'B', "C'", "D'"]);
  });

  it('R4-03 protected confirmed segment stays in place and conflicting candidate is not duplicated; undo restores original positions', () => {
    const chapters = [{ id: 'c0', index: 0, ranges: [{ id: 'r0', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] }];
    const task = app.createAsrTask({ id: 'orig3', bookId: 'book-1', selection: { kind: 'whole_book' }, chapters, service, language: 'zh', policy: { maxChunkMs: 5000, overlapMs: 0 }, now: 1 });
    expect(task.ok).toBe(true); if (!task.ok) return;
    const c0 = done(task.value.chunks[0]!, [{ startMs: 0, endMs: 2100, text: 'A' }, { startMs: 2100, endMs: 5000, text: 'B' }], 10);
    const c1 = done(task.value.chunks[1]!, [{ startMs: 0, endMs: 2100, text: 'C' }, { startMs: 2100, endMs: 5000, text: 'D' }], 11);
    let doc = app.createTranscriptFromAsr({ id: 'doc-r403', bookId: 'book-1', chunks: [c0, c1], createdAt: 1, service });
    const bId = doc.segments[1]!.id;
    const confirmed = app.confirmTranscriptSegment(doc, bId, 20);
    expect(confirmed.ok).toBe(true); if (!confirmed.ok) return;
    doc = confirmed.value;
    const fullChunk: AsrChunk = { ...task.value.chunks[0]!, id: 'cand-full', index: 0, mediaStartMs: 0, mediaEndMs: 10_000, coreStartMs: 0, coreEndMs: 10_000 };
    const candChunk = done(fullChunk, [
      { startMs: 0, endMs: 2100, text: "A'" }, { startMs: 2100, endMs: 5000, text: "B'" }, { startMs: 5000, endMs: 7100, text: "C'" }, { startMs: 7100, endMs: 10_000, text: "D'" },
    ], 30);
    const candDoc = app.createTranscriptFromAsr({ id: 'cand3', bookId: 'book-1', chunks: [candChunk], createdAt: 30, service });
    const applied = app.applyReRecognizedTranscript(doc, candDoc.segments, { assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000, chapterOrder: 0, rangeOccurrence: 0, rangeId: 'r0' }, 'replace_pending_unconfirmed', 40);
    expect(applied.ok).toBe(true); if (!applied.ok) return;
    expect(applied.value.segments.map((s) => s.text)).toEqual(["A'", 'B', "C'", "D'"]);
    expect(applied.value.segments[1]!.userConfirmed).toBe(true);
    const undone = app.undoTranscriptEdit(applied.value, 50);
    expect(undone.ok).toBe(true); if (!undone.ok) return;
    expect(undone.value.segments.map((s) => s.text)).toEqual(['A', 'B', 'C', 'D']);
    expect(undone.value.segments[1]!.userConfirmed).toBe(true);
  });
});

describe('Phase II-4-R2 extended R4-01/R4-02/R4-03 regressions', () => {
  it('R4-01 logical coverage survives manual edit, deletion, reorder/replacement distinction and split/merge structure changes', () => {
    const chapters = [
      { id: 'c0', index: 0, ranges: [{ id: 'r0', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] },
      { id: 'c1', index: 1, ranges: [{ id: 'r0', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] },
    ];
    const task = app.createAsrTask({ id: 'logical', bookId: 'b', selection: { kind: 'whole_book' }, chapters, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, now: 1 });
    expect(task.ok).toBe(true); if (!task.ok) return;
    const c0 = done(task.value.chunks[0]!, [{ startMs: 0, endMs: 10_000, text: '第一章正文' }], 10);
    const doc = app.createTranscriptFromAsr({ id: 'doc-logical', bookId: 'b', chunks: [c0], createdAt: 1, service });
    // Manual correction on chapter 1 does not cover chapter 2 logical reference.
    const edited = app.editTranscriptSegmentText(doc, doc.segments[0]!.id, '第一章人工修订', 20);
    expect(edited.ok).toBe(true); if (!edited.ok) return;
    const coveredFromEdited: readonly AsrMediaRange[] = edited.value.segments.flatMap((s) => s.media.map((m) => ({
      assetId: m.assetId, ...(m.assetVersion !== undefined ? { assetVersion: m.assetVersion } : {}), startMs: m.startMs, endMs: m.endMs,
      bookId: 'b', structureRevision: 1,
      ...(m.chapterId !== undefined ? { chapterId: m.chapterId } : {}),
      ...(m.chapterOrder !== undefined ? { chapterOrder: m.chapterOrder } : {}),
      ...(m.rangeId !== undefined ? { rangeId: m.rangeId } : {}),
      ...(m.rangeOccurrence !== undefined ? { rangeOccurrence: m.rangeOccurrence } : {}),
      language: 'zh', serviceId: 'svc-local', modelId: 'tiny',
    })));
    const missing = app.planAsrChunks({ chapters, selection: { kind: 'missing_only' }, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, coveredRanges: coveredFromEdited, bookId: 'b', structureRevision: 1 });
    expect(missing.ok).toBe(true);
    if (missing.ok) expect(missing.value.map((c) => [c.chapterId, c.rangeOccurrence])).toEqual([['c1', 1]]);
    // Deleting chapter 1 transcript reference leaves it missing again; chapter 2 remains covered if present.
    const coveredOnlyC1 = coveredFromEdited.map((c) => ({ ...c, chapterId: 'c1', chapterOrder: 1, rangeOccurrence: 1 }));
    const missingC0 = app.planAsrChunks({ chapters, selection: { kind: 'missing_only' }, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, coveredRanges: coveredOnlyC1, bookId: 'b', structureRevision: 1 });
    expect(missingC0.ok && missingC0.value.map((c) => c.chapterId)).toEqual(['c0']);
    // Chapter reorder changes structureRevision/chapterOrder: old coverage is not silently treated as covering the new logical position.
    const reordered = [
      { id: 'c0', index: 1, ranges: chapters[0]!.ranges },
      { id: 'c1', index: 0, ranges: chapters[1]!.ranges },
    ];
    const afterReorder = app.planAsrChunks({ chapters: reordered, selection: { kind: 'missing_only' }, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, coveredRanges: coveredFromEdited, bookId: 'b', structureRevision: 2 });
    expect(afterReorder.ok && afterReorder.value.length).toBeGreaterThanOrEqual(1);
    // Different model configuration reopens missing content even with same logical identity.
    const otherModel = { ...service, modelId: 'small' };
    const newModel = app.planAsrChunks({ chapters, selection: { kind: 'missing_only' }, service: otherModel, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, coveredRanges: coveredFromEdited.filter((c) => c.chapterId === 'c0'), bookId: 'b', structureRevision: 1 });
    expect(newModel.ok && newModel.value.map((c) => c.chapterId)).toEqual(['c0', 'c1']);
    // Chapter split/merge with new logical IDs must be conservatively reported missing (reuse can avoid cost).
    const splitChapters = [
      { id: 'c0-a', index: 0, ranges: [{ id: 'r0', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] },
      { id: 'c0-b', index: 1, ranges: [{ id: 'r0', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] },
    ];
    const splitRes = app.planAsrChunks({ chapters: splitChapters, selection: { kind: 'missing_only' }, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, coveredRanges: coveredFromEdited, bookId: 'b', structureRevision: 2 });
    expect(splitRes.ok && splitRes.value).toHaveLength(2);
  });

  it('R4-02 randomized partitions/out-of-order completion/local re-recognition keep stable document order across sorting', () => {
    let seed = 24681357;
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
    for (let round = 0; round < 30; round++) {
      const chapters = [{ id: 'c0', index: 0, ranges: [{ id: 'r0', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 12_000 }] }];
      const chunkMs = [2000, 3000, 4000, 6000][Math.floor(rand() * 4)]!;
      const task = app.createAsrTask({ id: `part-${round}`, bookId: 'b', selection: { kind: 'whole_book' }, chapters, service, language: 'zh', policy: { maxChunkMs: chunkMs, overlapMs: 0 }, now: 1 });
      expect(task.ok).toBe(true); if (!task.ok) continue;
      const doneChunks = task.value.chunks.map((c, idx) => {
        const span = c.coreEndMs - c.coreStartMs;
        const pieces = 1 + Math.floor(rand() * 2);
        const cut = Math.floor(span * (0.35 + rand() * 0.3));
        const segs = pieces === 1 ? [{ startMs: 0, endMs: span, text: `s${idx}-0` }] : [{ startMs: 0, endMs: cut, text: `s${idx}-0` }, { startMs: cut, endMs: span, text: `s${idx}-1` }];
        return done(c, segs, 10 + idx);
      });
      const shuffled = [...doneChunks].sort(() => rand() - 0.5);
      let doc = app.createTranscriptFromAsr({ id: `doc-part-${round}`, bookId: 'b', chunks: shuffled, createdAt: 1, service });
      const expected = doc.segments.map((s) => s.text);
      expect(expected.length).toBeGreaterThanOrEqual(doneChunks.length);
      // Local re-recognition of a random half.
      const start = Math.floor(rand() * 3) * 3000;
      const end = 6000 + Math.floor(rand() * 3) * 2000;
      if (end > start) {
        const rangeTask = app.createAsrTask({ id: `re-${round}`, bookId: 'b', selection: { kind: 'range', chapterIndex: 0, rangeIndex: 0, startMs: start, endMs: end }, chapters, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, now: 2 });
        if (rangeTask.ok && rangeTask.value.chunks.length) {
          const rc = rangeTask.value.chunks[0]!;
          const dur = rc.coreEndMs - rc.coreStartMs;
          const cand = done(rc, [{ startMs: 0, endMs: Math.floor(dur / 2), text: `re-${round}-a` }, { startMs: Math.floor(dur / 2), endMs: dur, text: `re-${round}-b` }], 30);
          const candDoc = app.createTranscriptFromAsr({ id: `cand-${round}`, bookId: 'b', chunks: [cand], createdAt: 30, service });
          const applied = app.applyReRecognizedTranscript(doc, candDoc.segments, { assetId: 'z', assetVersion: 'v1', startMs: rc.coreStartMs, endMs: rc.coreEndMs, chapterOrder: 0, rangeOccurrence: 0, rangeId: 'r0' }, 'replace_pending_unconfirmed', 40);
          if (applied.ok) doc = applied.value;
        }
      }
      const sorted = [...doc.segments].sort((a, b) => app.compareTranscriptSegmentsForDocument(a, b));
      expect(sorted.map((s) => s.text)).toEqual(doc.segments.map((s) => s.text));
      const starts = sorted.map((s) => app.transcriptSegmentTarget(s)!.startMs);
      expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    }
  });

  it('R4-03 protects first/last/multiple/all segments, blocks spanning/multi-anchor conflicts and restores exact positions across multi-step undo + async append', () => {
    const chapters = [{ id: 'c0', index: 0, ranges: [{ id: 'r0', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000 }] }];
    const task = app.createAsrTask({ id: 'orig-proto', bookId: 'b', selection: { kind: 'whole_book' }, chapters, service, language: 'zh', policy: { maxChunkMs: 5000, overlapMs: 0 }, now: 1 });
    expect(task.ok).toBe(true); if (!task.ok) return;
    const fullChunk = { ...task.value.chunks[0]!, id: 'full', index: 0, mediaStartMs: 0, mediaEndMs: 10_000, coreStartMs: 0, coreEndMs: 10_000 };
    const c0 = done(task.value.chunks[0]!, [{ startMs: 0, endMs: 2100, text: 'A' }, { startMs: 2100, endMs: 5000, text: 'B' }], 10);
    const c1 = done(task.value.chunks[1]!, [{ startMs: 0, endMs: 2100, text: 'C' }, { startMs: 2100, endMs: 5000, text: 'D' }], 11);
    const baseDoc = app.createTranscriptFromAsr({ id: 'doc-proto', bookId: 'b', chunks: [c0, c1], createdAt: 1, service });
    const candSegs = (texts: readonly string[]) => app.createTranscriptFromAsr({ id: 'cand-proto', bookId: 'b', chunks: [done(fullChunk, [
      { startMs: 0, endMs: 2100, text: texts[0]! }, { startMs: 2100, endMs: 5000, text: texts[1]! }, { startMs: 5000, endMs: 7100, text: texts[2]! }, { startMs: 7100, endMs: 10_000, text: texts[3]! },
    ], 50)], createdAt: 50, service }).segments;
    const scope = { assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 10_000, chapterOrder: 0, rangeOccurrence: 0, rangeId: 'r0' };
    // Protect interval B and C; candidate B'/C' conflicting with protected are skipped, A'/D' applied.
    let doc = baseDoc;
    for (const id of [baseDoc.segments[1]!.id, baseDoc.segments[2]!.id]) {
      const c = app.confirmTranscriptSegment(doc, id, 20); expect(c.ok).toBe(true); if (c.ok) doc = c.value;
    }
    const applyBC = app.applyReRecognizedTranscript(doc, candSegs(["A'", "B'", "C'", "D'"]), scope, 'replace_pending_unconfirmed', 30);
    expect(applyBC.ok).toBe(true); if (!applyBC.ok) return;
    expect(applyBC.value.segments.map((s) => s.text)).toEqual(["A'", 'B', 'C', "D'"]);
    const undBC = app.undoTranscriptEdit(applyBC.value, 31); expect(undBC.ok).toBe(true); if (undBC.ok) expect(undBC.value.segments.map((s) => s.text)).toEqual(['A', 'B', 'C', 'D']);
    // Protect first and last; async append after apply; undo must preserve appended segment.
    let docFL = baseDoc;
    const cFirst = app.confirmTranscriptSegment(docFL, baseDoc.segments[0]!.id, 20); expect(cFirst.ok).toBe(true); if (!cFirst.ok) return;
    docFL = cFirst.value;
    const cLast = app.confirmTranscriptSegment(docFL, docFL.segments[3]!.id, 21); expect(cLast.ok).toBe(true); if (!cLast.ok) return;
    docFL = cLast.value;
    const applyFL = app.applyReRecognizedTranscript(docFL, candSegs(["A'", "B'", "C'", "D'"]), scope, 'replace_pending_unconfirmed', 30);
    expect(applyFL.ok).toBe(true); if (!applyFL.ok) return;
    expect(applyFL.value.segments.map((s) => s.text)).toEqual(['A', "B'", "C'", 'D']);
    // Async automatic append (recordUndo false) of a new segment at end.
    const asyncSeg = { ...baseDoc.segments[0]!, id: 'async-extra', text: 'E', media: [{ assetId: 'z', assetVersion: 'v1', startMs: 10_000, endMs: 11_000, chapterOrder: 0, rangeOccurrence: 0, rangeId: 'r0' }], provenance: { ...baseDoc.segments[0]!.provenance, origin: 'asr' as const, createdAt: 35 }, source: 'asr' as const, reviewStatus: 'pending' as const, userConfirmed: false, manualEdit: false };
    const appended = app.applyReRecognizedTranscript(applyFL.value, [asyncSeg], { assetId: 'z', assetVersion: 'v1', startMs: 10_000, endMs: 11_000 }, 'replace_pending_unconfirmed', 35, { recordUndo: false });
    expect(appended.ok).toBe(true); if (!appended.ok) return;
    const undFL = app.undoTranscriptEdit(appended.value, 40);
    expect(undFL.ok).toBe(true); if (undFL.ok) expect(undFL.value.segments.map((s) => s.text)).toEqual(['A', 'B', 'C', 'D', 'E']);
    // All protected: all candidates conflict -> explicit block, no silent mutation.
    let allProt = baseDoc;
    for (const s of baseDoc.segments) { const r = app.confirmTranscriptSegment(allProt, s.id, 60); expect(r.ok).toBe(true); if (r.ok) allProt = r.value; }
    const allRes = app.applyReRecognizedTranscript(allProt, candSegs(["A'", "B'", "C'", "D'"]), scope, 'replace_pending_unconfirmed', 70);
    expect(allRes.ok).toBe(false); if (!allRes.ok) expect(allRes.error.code).toBe('CANDIDATE_CONFLICTS_PROTECTED');
    // Candidate spanning protected B and unprotected C has no reliable cut point -> blocked.
    const spanSeg = [{ ...candSegs(["A","B","C","D"])[0]!, id: 'span-cand', text: 'span', media: [{ assetId: 'z', assetVersion: 'v1', startMs: 3000, endMs: 6000, chapterOrder: 0, rangeOccurrence: 0, rangeId: 'r0' }] }];
    let protB = doc; // B and C protected from earlier; use a fresh doc with only B protected to test spanning.
    protB = baseDoc; const confB = app.confirmTranscriptSegment(protB, baseDoc.segments[1]!.id, 20); expect(confB.ok).toBe(true); if (confB.ok) protB = confB.value;
    const spanRes = app.applyReRecognizedTranscript(protB, spanSeg, scope, 'replace_pending_unconfirmed', 80);
    expect(spanRes.ok).toBe(false); if (!spanRes.ok) expect(['PROTECTED_SEGMENT_CONFLICT_REQUIRES_REVIEW', 'MULTI_ANCHOR_PROTECTED_CONFLICT']).toContain(spanRes.error.code);
    // Multi-anchor candidate touching protected is blocked explicitly.
    const multiSeg = [{ ...candSegs(["A","B","C","D"])[0]!, id: 'multi-cand', text: 'multi', media: [{ assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 2000, chapterOrder: 0, rangeOccurrence: 0, rangeId: 'r0' }, { assetId: 'z', assetVersion: 'v1', startMs: 2100, endMs: 3000, chapterOrder: 0, rangeOccurrence: 0, rangeId: 'r0' }] }];
    const multiRes = app.applyReRecognizedTranscript(protB, multiSeg, scope, 'replace_pending_unconfirmed', 90);
    expect(multiRes.ok).toBe(false); if (!multiRes.ok) expect(multiRes.error.code).toBe('MULTI_ANCHOR_PROTECTED_CONFLICT');
  });

  it('R4-01 reused physical inference still yields distinct logical chunk/segment IDs for each chapter occurrence', () => {
    const chapters = [
      { id: 'c0', index: 0, ranges: [{ id: 'r-a', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 3000 }] },
      { id: 'c1', index: 1, ranges: [{ id: 'r-b', assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 3000 }] },
    ];
    const first = app.createAsrTask({ id: 'id-t1', bookId: 'b', selection: { kind: 'current_chapter', chapterIndex: 0 }, chapters, service, language: 'zh', policy: { maxChunkMs: 10_000, overlapMs: 0 }, now: 1 });
    expect(first.ok).toBe(true); if (!first.ok) return;
    const doneFirst = done(first.value.chunks[0]!, [{ startMs: 0, endMs: 3000, text: '共享正文' }]);
    const second = app.createAsrTask({ id: 'id-t2', bookId: 'b', selection: { kind: 'missing_only' }, chapters, service, language: 'zh', policy: { maxChunkMs: 10_000, overlapMs: 0 }, coveredRanges: [{ assetId: 'z', assetVersion: 'v1', startMs: 0, endMs: 3000, bookId: 'b', chapterId: 'c0', rangeId: 'r-a', rangeOccurrence: 0 }], priorChunks: [doneFirst], now: 2 });
    expect(second.ok).toBe(true); if (!second.ok) return;
    expect(second.value.chunks[0]!.state).toBe('done');
    expect(second.value.chunks[0]!.attempts).toBe(0);
    expect(second.value.chunks[0]!.id).not.toBe(doneFirst.id);
    const doc1 = app.createTranscriptFromAsr({ id: 'doc-a', bookId: 'b', chunks: [doneFirst], createdAt: 1, service });
    const doc2 = app.createTranscriptFromAsr({ id: 'doc-b', bookId: 'b', chunks: [second.value.chunks[0]!], createdAt: 2, service });
    expect(doc2.segments[0]!.id).not.toBe(doc1.segments[0]!.id);
  });
});
