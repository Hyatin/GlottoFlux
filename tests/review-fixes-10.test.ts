import { describe, expect, it } from 'vitest';
import {
  applyReRecognizedTranscript,
  beginAsrChunk,
  completeAsrChunk,
  createAsrTask,
  createTranscriptFromAsr,
  editTranscriptSegmentText,
  mergeAsrChunkResults,
  nextRunnableAsrChunks,
  planAsrChunks,
  recoverInterruptedAsrTask,
  undoTranscriptEdit,
  verifyTranscriptScopeConservation,
  type AsrChunkResult,
} from '@glottoflux/application';
import type { AsrChunk, AsrServiceBinding } from '@glottoflux/contracts';

const service: AsrServiceBinding = {
  serviceId: 'svc-local', serviceVersion: 'v1', providerId: 'glottoflux-local-asr', connection: 'local', environment: 'user_local_service', modelId: 'tiny', modelVersion: '1', cost: { kind: 'free' },
};
const done = (c: AsrChunk, result: AsrChunkResult, at = 10): AsrChunk => ({
  ...c, state: 'done', attempts: 1, result, completedAt: at,
  completedRange: { assetId: c.assetId, ...(c.assetVersion !== undefined ? { assetVersion: c.assetVersion } : {}), startMs: c.coreStartMs, endMs: c.coreEndMs },
});

function plan(chapters: Parameters<typeof planAsrChunks>[0]['chapters'], extra: Partial<Parameters<typeof planAsrChunks>[0]> = {}) {
  const res = planAsrChunks({ chapters, selection: { kind: 'whole_book' }, service, language: 'zh', policy: { maxChunkMs: 60_000, overlapMs: 0 }, ...extra });
  if (!res.ok) throw Error(res.error.code + ' ' + (res.error.detail ?? ''));
  return res.value;
}

describe('Phase II-4-R baseline regressions (ASR-R01..R04)', () => {
  it('ASR-R01 preserves chapter/book logical order instead of assetId lexical order', () => {
    const chunks = plan([
      { id: 'ch0', index: 0, ranges: [{ assetId: 'z', startMs: 0, endMs: 10_000 }] },
      { id: 'ch1', index: 1, ranges: [{ assetId: 'a', startMs: 0, endMs: 10_000 }] },
    ]);
    expect(chunks).toHaveLength(2);
    const withResults = chunks.map((c, i) => done(c, { transcript: i === 0 ? '第一章' : '第二章', segments: [{ startMs: 0, endMs: 10_000, text: i === 0 ? '第一章' : '第二章' }], language: 'zh' }, 10 + i));
    const merged = mergeAsrChunkResults([...withResults].reverse());
    expect(merged.map((s) => s.text)).toEqual(['第一章', '第二章']);
    const doc = createTranscriptFromAsr({ id: 'r1', bookId: 'b', chunks: [...withResults].reverse(), createdAt: 1 });
    expect(doc.segments.map((s) => s.text)).toEqual(['第一章', '第二章']);
  });

  it('ASR-R01 keeps explicit repeated media references and exposes stable logical order metadata', () => {
    const chapters = [
      { id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'same', startMs: 0, endMs: 10_000 }, { id: 'r1', assetId: 'same', startMs: 0, endMs: 10_000 }] },
      { id: 'ch1', index: 1, ranges: [{ id: 'r0', assetId: 'same', startMs: 0, endMs: 10_000 }] },
    ] as Parameters<typeof planAsrChunks>[0]['chapters'];
    const chunks = plan(chapters);
    expect(chunks).toHaveLength(3);
    expect(new Set(chunks.map((c) => c.chunkFingerprint)).size).toBe(1); // same media fingerprint reusable
    expect(chunks.map((c) => c.index)).toEqual([0, 1, 2]);
  });

  it('ASR-R02 preserves independent identical utterances inside one window', () => {
    const chunks = plan([{ id: 'ch0', index: 0, ranges: [{ assetId: 'A', startMs: 0, endMs: 10_000 }] }]);
    const c = done(chunks[0]!, { transcript: '好 好', segments: [{ startMs: 0, endMs: 800, text: '好' }, { startMs: 1000, endMs: 1700, text: '好' }] }, 10);
    const merged = mergeAsrChunkResults([c]);
    expect(merged.map((s) => s.text)).toEqual(['好', '好']);
    expect(merged.map((s) => [s.startMs, s.endMs])).toEqual([[0, 800], [1000, 1700]]);
  });

  it('ASR-R02 preserves repeated Yes/No/dialogue and repeated names without content loss', () => {
    const chunks = plan([{ id: 'ch0', index: 0, ranges: [{ assetId: 'A', startMs: 0, endMs: 10_000 }] }]);
    const c = done(chunks[0]!, {
      transcript: 'Yes. Yes. No. No. No. 张三 张三 等等 等等',
      segments: [
        { startMs: 0, endMs: 500, text: 'Yes.' }, { startMs: 600, endMs: 1100, text: 'Yes.' },
        { startMs: 1200, endMs: 1700, text: 'No.' }, { startMs: 1800, endMs: 2300, text: 'No.' }, { startMs: 2400, endMs: 2900, text: 'No.' },
        { startMs: 3000, endMs: 3500, text: '张三' }, { startMs: 3600, endMs: 4100, text: '张三' },
        { startMs: 4200, endMs: 4700, text: '等等' }, { startMs: 4800, endMs: 5300, text: '等等' },
      ],
    }, 10);
    const merged = mergeAsrChunkResults([c]);
    expect(merged).toHaveLength(9);
  });

  it('ASR-R02 diverging logical locations with same source/time are not deduplicated', () => {
    const chunks = plan([
      { id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'same', startMs: 0, endMs: 10_000 }] },
      { id: 'ch1', index: 1, ranges: [{ id: 'r0', assetId: 'same', startMs: 0, endMs: 10_000 }] },
    ]);
    expect(chunks).toHaveLength(2);
    const c0 = done(chunks[0]!, { transcript: '谢谢大家', segments: [{ startMs: 0, endMs: 1000, text: '谢谢大家' }] }, 10);
    const c1 = done(chunks[1]!, { transcript: '谢谢大家', segments: [{ startMs: 0, endMs: 1000, text: '谢谢大家' }] }, 11);
    const merged = mergeAsrChunkResults([c0, c1]);
    expect(merged.map((s) => s.text)).toEqual(['谢谢大家', '谢谢大家']);
  });

  it('ASR-R03 blocks destructive partial-scope replacement and keeps full old segment', () => {
    const chunks = plan([{ id: 'ch0', index: 0, ranges: [{ assetId: 'A', startMs: 0, endMs: 10_000 }] }]);
    const c = done(chunks[0]!, { transcript: '零到十秒完整原文', segments: [{ startMs: 0, endMs: 10_000, text: '零到十秒完整原文' }] }, 10);
    const doc = createTranscriptFromAsr({ id: 'doc-r3', bookId: 'b', chunks: [c], createdAt: 1 });
    const candidate = doc.segments.map((s) => ({ ...s, id: 'cand-new', text: '四到六秒新候选', media: [{ assetId: 'A', startMs: 4000, endMs: 6000 }] }));
    const applied = applyReRecognizedTranscript(doc, candidate, { assetId: 'A', startMs: 4000, endMs: 6000 }, 'replace_pending_unconfirmed', 20);
    expect(applied.ok).toBe(false);
    expect(doc.segments[0]!.text).toBe('零到十秒完整原文');
  });

  it('ASR-R03 rejects candidates extending outside the selected range', () => {
    const chunks = plan([{ id: 'ch0', index: 0, ranges: [{ assetId: 'A', startMs: 0, endMs: 10_000 }] }]);
    const c = done(chunks[0]!, { transcript: 'first', segments: [{ startMs: 0, endMs: 2000, text: 'first' }, { startMs: 2000, endMs: 8000, text: 'second' }] }, 10);
    const doc = createTranscriptFromAsr({ id: 'doc-r3b', bookId: 'b', chunks: [c], createdAt: 1 });
    // Scope covers first segment fully so replacement would be legal, but candidate crosses scope end.
    const candidate = [{ ...doc.segments[0]!, id: 'cand-bad', text: 'candidate spills out', media: [{ assetId: 'A', startMs: 1000, endMs: 5000 }] }];
    const applied = applyReRecognizedTranscript(doc, candidate, { assetId: 'A', startMs: 0, endMs: 2000 }, 'replace_pending_unconfirmed', 20);
    expect(applied.ok).toBe(false);
    if (!applied.ok) expect(applied.error.code).toMatch(/CANDIDATE_OUT_OF_SCOPE|SCOPE/);
  });

  it('ASR-R04 explicit rerecognize never reuses prior completed chunks', () => {
    const chapters = [{ id: 'ch0', index: 0, ranges: [{ assetId: 'A', startMs: 0, endMs: 10_000 }] }];
    const first = createAsrTask({ id: 't1', bookId: 'b', selection: { kind: 'current_chapter', chapterIndex: 0 }, chapters, service, language: 'en', policy: { maxChunkMs: 10_000, overlapMs: 0 }, now: 1 });
    expect(first.ok).toBe(true); if (!first.ok) return;
    const b = beginAsrChunk(first.value, first.value.chunks[0]!.id, 2); expect(b.ok).toBe(true); if (!b.ok) return;
    const d = completeAsrChunk(b.value, first.value.chunks[0]!.id, { transcript: 'old', segments: [{ startMs: 0, endMs: 1000, text: 'old' }] }, 3);
    expect(d.ok).toBe(true); if (!d.ok) return;
    const second = createAsrTask({
      id: 't2', bookId: 'b', selection: { kind: 'range', chapterIndex: 0, rangeIndex: 0, startMs: 0, endMs: 10_000 },
      chapters, service, language: 'en', policy: { maxChunkMs: 10_000, overlapMs: 0 },
      priorChunks: d.value.chunks, purpose: 'rerecognize', targetTranscriptId: 'doc', now: 4,
    });
    expect(second.ok).toBe(true); if (!second.ok) return;
    expect(second.value.chunks[0]!.state).toBe('pending');
    expect(second.value.chunks[0]!.attempts).toBe(0);
    expect(second.value.state).toBe('queued');
  });

  it('ASR-R04 force_rerecognize intent skips reuse and creates new operation identity', () => {
    const chapters = [{ id: 'ch0', index: 0, ranges: [{ assetId: 'A', startMs: 0, endMs: 10_000 }] }];
    const first = createAsrTask({ id: 't1', bookId: 'b', selection: { kind: 'current_chapter', chapterIndex: 0 }, chapters, service, language: 'en', policy: { maxChunkMs: 10_000, overlapMs: 0 }, now: 1 });
    expect(first.ok).toBe(true); if (!first.ok) return;
    const done1 = done(first.value.chunks[0]!, { transcript: 'old', segments: [{ startMs: 0, endMs: 1000, text: 'old' }] });
    const second = createAsrTask({
      id: 't2', bookId: 'b', selection: { kind: 'range', chapterIndex: 0, rangeIndex: 0, startMs: 0, endMs: 10_000 },
      chapters, service, language: 'en', policy: { maxChunkMs: 10_000, overlapMs: 0 },
      priorChunks: [done1], intent: 'force_rerecognize', now: 4,
    } as Parameters<typeof createAsrTask>[0]);
    expect(second.ok).toBe(true); if (!second.ok) return;
    expect(second.value.chunks[0]!.state).toBe('pending');
    expect((second.value as unknown as { intent?: string }).intent).toBe('force_rerecognize');
    expect((second.value as unknown as { operationId?: string }).operationId).not.toBe((first.value as unknown as { operationId?: string }).operationId);
  });
});

describe('Phase II-4-R extended R01/R02/R03/R04/R07 regressions', () => {
  const doneAt = (c: AsrChunk, text: string, at = 10): AsrChunk => done(c, { transcript: text, segments: [{ startMs: 0, endMs: 10_000, text }] }, at);

  it('ASR-R01 deterministic random chapter/asset permutations preserve book order across out-of-order completion', () => {
    let seed = 123456789;
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
    for (let round = 0; round < 40; round++) {
      const n = 6 + Math.floor(rand() * 6);
      const ids = Array.from({ length: n }, (_, i) => `id-${String.fromCharCode(122 - i)}-${Math.floor(rand() * 9999)}`);
      const chapters = Array.from({ length: n }, (_, logical) => ({
        id: `chapter-${logical}`, index: logical,
        ranges: [{ id: `range-${logical}`, assetId: ids[logical]!, startMs: 0, endMs: 10_000 }],
      }));
      // Feed chapters in a shuffled array order while chapter.index expresses stable book order.
      const shuffledChapters = [...chapters].sort(() => rand() - 0.5);
      const chunks = plan(shuffledChapters);
      expect(chunks).toHaveLength(n);
      const doneChunks = chunks.map((c) => doneAt(c, `第${c.chapterOrder! + 1}章`, 10));
      const shuffledDone = [...doneChunks].sort(() => rand() - 0.5);
      const merged = mergeAsrChunkResults(shuffledDone);
      expect(merged.map((s) => s.text)).toEqual(Array.from({ length: n }, (_, i) => `第${i + 1}章`));
      expect(merged.map((s) => s.chapterOrder)).toEqual(Array.from({ length: n }, (_, i) => i));
      const doc = createTranscriptFromAsr({ id: `doc-${round}`, bookId: 'b', chunks: shuffledDone, createdAt: 1 });
      expect(doc.segments.map((s) => s.text)).toEqual(Array.from({ length: n }, (_, i) => `第${i + 1}章`));
      expect(doc.segments.every((s) => s.segmentOrder !== undefined && s.chapterOrder !== undefined && s.rangeOccurrence !== undefined)).toBe(true);
    }
  });

  it('ASR-R01 repeated media references and non-contiguous ranges stay distinct; reorder changes logical order', () => {
    const chapters = [
      { id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'same', startMs: 0, endMs: 10_000 }, { id: 'r1', assetId: 'same', startMs: 0, endMs: 10_000 }] },
      { id: 'ch1', index: 1, ranges: [{ id: 'r0', assetId: 'same', startMs: 0, endMs: 10_000 }] },
    ];
    const chunks = plan(chapters);
    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => c.chapterOrder)).toEqual([0, 0, 1]);
    expect(chunks.map((c) => c.rangeOccurrence)).toEqual([0, 1, 2]);
    expect(chunks.map((c) => c.chapterId)).toEqual(['ch0', 'ch0', 'ch1']);
    expect(chunks.map((c) => c.rangeId)).toEqual(['r0', 'r1', 'r0']);
    expect(new Set(chunks.map((c) => c.chunkFingerprint)).size).toBe(1);
    const doneChunks = [
      doneAt(chunks[0]!, '第一章第一处', 1),
      doneAt(chunks[1]!, '第一章第二处', 2),
      doneAt(chunks[2]!, '第二章', 3),
    ];
    expect(mergeAsrChunkResults(doneChunks.reverse()).map((s) => s.text)).toEqual(['第一章第一处', '第一章第二处', '第二章']);
    // Chapter reorder swaps logical reading order without changing asset identity.
    const reordered = [
      { id: 'ch0', index: 1, ranges: chapters[0]!.ranges },
      { id: 'ch1', index: 0, ranges: chapters[1]!.ranges },
    ];
    const newChunks = plan(reordered);
    const newDone = newChunks.map((c) => doneAt(c, c.chapterId === 'ch1' ? '第二章原章' : `第一章-${c.rangeId}`, 10));
    expect(mergeAsrChunkResults(newDone).map((s) => s.text)).toEqual(['第二章原章', '第一章-r0', '第一章-r1']);
  });

  it('ASR-R01 applyReRecognizedTranscript keeps logical order rather than assetId lexical order', () => {
    const chunks = plan([
      { id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'z-asset', startMs: 0, endMs: 10_000 }] },
      { id: 'ch1', index: 1, ranges: [{ id: 'r0', assetId: 'a-asset', startMs: 0, endMs: 10_000 }] },
    ]);
    const doneChunks = chunks.map((c, i) => doneAt(c, i === 0 ? '第一章原文' : '第二章原文', 10 + i));
    const doc = createTranscriptFromAsr({ id: 'doc-order', bookId: 'b', chunks: doneChunks, createdAt: 1 });
    const scope = { assetId: 'a-asset', startMs: 0, endMs: 10_000, chapterOrder: 1, rangeOccurrence: 1, rangeId: 'r0' };
    const candidate = [{ ...doc.segments[1]!, id: 'cand-1', text: '第二章修订', media: [{ assetId: 'a-asset', startMs: 0, endMs: 10_000, chapterOrder: 1, rangeOccurrence: 1, rangeId: 'r0', segmentOrder: 0 }] }];
    const applied = applyReRecognizedTranscript(doc, candidate, scope, 'replace_pending_unconfirmed', 20);
    expect(applied.ok).toBe(true);
    if (applied.ok) expect(applied.value.segments.map((s) => s.text)).toEqual(['第一章原文', '第二章修订']);
  });

  it('ASR-R02 preserves every repeated utterance case within one window', () => {
    const chunks = plan([{ id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'A', startMs: 0, endMs: 30_000 }] }]);
    const cases = [
      ['好', '好'], ['不', '不', '不'], ['等等', '等等'], ['Yes.', 'Yes.'], ['No.', 'No.', 'No.'],
      ['张三', '张三'], ['第一章', '第一章'], ['谢谢大家', '谢谢大家'], ['嗯', '嗯', '嗯'],
    ];
    for (const texts of cases) {
      const segments = texts.map((text, i) => ({ startMs: i * 600, endMs: i * 600 + 450, text }));
      const c = done(chunks[0]!, { transcript: texts.join(' '), segments }, 10);
      const merged = mergeAsrChunkResults([c]);
      expect(merged.map((s) => s.text)).toEqual(texts);
      expect(merged.map((s) => [s.startMs, s.endMs])).toEqual(segments.map((s) => [s.startMs, s.endMs]));
    }
  });

  it('ASR-R02 true cross-window overlap duplicate merges only with strong audio/logical evidence', () => {
    const chunks = plan([{ id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'A', startMs: 0, endMs: 56_000 }] }], { policy: { maxChunkMs: 30_000, overlapMs: 2_000 } });
    expect(chunks).toHaveLength(2);
    const c0 = done(chunks[0]!, { transcript: '重复句', segments: [{ startMs: 28_000, endMs: 30_500, text: '重复句' }] }, 10);
    const c1 = done(chunks[1]!, { transcript: '重复句', segments: [{ startMs: 2_000, endMs: 2_500, text: '重复句' }] }, 11);
    const merged = mergeAsrChunkResults([c0, c1]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ startMs: 28_000, endMs: 30_500 });
    expect(merged[0]!.chunkIds).toEqual([chunks[0]!.id, chunks[1]!.id]);
  });

  it('ASR-R02 ambiguous same-text cross-window case is preserved and marked needs review', () => {
    const chunks = plan([{ id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'A', startMs: 0, endMs: 56_000 }] }], { policy: { maxChunkMs: 30_000, overlapMs: 2_000 } });
    const c0 = done(chunks[0]!, { transcript: '重复', segments: [{ startMs: 1_000, endMs: 2_000, text: '重复' }] }, 10);
    const c1 = done(chunks[1]!, { transcript: '重复', segments: [{ startMs: 14_000, endMs: 15_000, text: '重复' }] }, 11);
    const merged = mergeAsrChunkResults([c0, c1]);
    expect(merged).toHaveLength(2);
    expect(merged.every((s) => s.needsReview === true)).toBe(true);
  });

  it('ASR-R02 same text across different logical locations/chapters/adjacent chapter boundary is never deduplicated', () => {
    const chunks = plan([
      { id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'A', startMs: 0, endMs: 10_000 }] },
      { id: 'ch1', index: 1, ranges: [{ id: 'r0', assetId: 'A', startMs: 0, endMs: 10_000 }] },
      { id: 'ch2', index: 2, ranges: [{ id: 'r0', assetId: 'B', startMs: 0, endMs: 10_000 }] },
    ]);
    const c0 = done(chunks[0]!, { transcript: '相同结尾', segments: [{ startMs: 8_000, endMs: 10_000, text: '相同结尾' }] }, 10);
    const c1 = done(chunks[1]!, { transcript: '相同结尾', segments: [{ startMs: 0, endMs: 2_000, text: '相同结尾' }] }, 11);
    const c2 = done(chunks[2]!, { transcript: '相同结尾', segments: [{ startMs: 0, endMs: 2_000, text: '相同结尾' }] }, 12);
    const merged = mergeAsrChunkResults([c0, c1, c2]);
    expect(merged.map((s) => s.text)).toEqual(['相同结尾', '相同结尾', '相同结尾']);
    expect(new Set(merged.map((s) => s.chapterOrder))).toEqual(new Set([0, 1, 2]));
  });

  it('ASR-R02 unused original chunk result stays immutable and reused results do not collapse logical locations', () => {
    const chapters = [
      { id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'A', startMs: 0, endMs: 10_000 }] },
      { id: 'ch1', index: 1, ranges: [{ id: 'r0', assetId: 'A', startMs: 0, endMs: 10_000 }] },
    ];
    const first = plan(chapters);
    const result = { transcript: '复用正文', segments: [{ startMs: 0, endMs: 2000, text: '复用正文' }] };
    const prev = done(first[0]!, result, 10);
    const snapshot = JSON.stringify(prev);
    const reused = createAsrTask({
      id: 'reuse-task', bookId: 'b', selection: { kind: 'whole_book' }, chapters, service, language: 'zh',
      policy: { maxChunkMs: 60_000, overlapMs: 0 }, priorChunks: [prev], now: 20,
    });
    expect(reused.ok).toBe(true); if (!reused.ok) return;
    expect(reused.value.chunks).toHaveLength(2);
    expect(reused.value.chunks.every((c) => c.state === 'done' && c.attempts === 0)).toBe(true);
    expect(mergeAsrChunkResults(reused.value.chunks)).toHaveLength(2);
    expect(JSON.stringify(prev)).toBe(snapshot);
  });

  it('ASR-R03 randomized aligned-scope replacement conserves all out-of-scope content', () => {
    let seed = 987654321;
    const rand = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 0x100000000; };
    for (let round = 0; round < 60; round++) {
      const count = 2 + Math.floor(rand() * 6);
      const boundaries = Array.from({ length: count + 1 }, (_, i) => i * 1000);
      const chunks = plan([{ id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'A', startMs: 0, endMs: count * 1000 }] }]);
      const segments = Array.from({ length: count }, (_, i) => ({ startMs: boundaries[i]!, endMs: boundaries[i + 1]!, text: `原句${i}` }));
      const doc = createTranscriptFromAsr({ id: `doc-${round}`, bookId: 'b', chunks: [done(chunks[0]!, { transcript: segments.map((s) => s.text).join(''), segments }, 10)], createdAt: 1 });
      const startIdx = Math.floor(rand() * count);
      const endIdx = startIdx + 1 + Math.floor(rand() * (count - startIdx));
      const scope = { assetId: 'A', startMs: boundaries[startIdx]!, endMs: boundaries[endIdx]! };
      const candidates = [{ ...doc.segments[startIdx]!, id: `cand-${round}`, text: `新候选${startIdx}-${endIdx}`, media: [{ assetId: 'A', startMs: scope.startMs, endMs: scope.endMs }] }];
      const applied = applyReRecognizedTranscript(doc, candidates, scope, 'replace_pending_unconfirmed', 20);
      expect(applied.ok).toBe(true);
      if (!applied.ok) continue;
      for (const s of doc.segments) {
        const inside = s.media.every((m) => m.startMs >= scope.startMs && m.endMs <= scope.endMs);
        if (!inside) expect(applied.value.segments.find((x) => x.id === s.id)).toEqual(s);
      }
      const conserved = verifyTranscriptScopeConservation(doc, applied.value, scope);
      expect(conserved.ok).toBe(true);
      expect(applied.value.segments.find((s) => s.id === `cand-${round}`)?.text).toBe(`新候选${startIdx}-${endIdx}`);
    }
  });

  it('ASR-R03 protects confirmed/manual/subtitle/multi-anchor/cross-asset content and blocks partial scope', () => {
    const chunks = plan([{ id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'A', startMs: 0, endMs: 10_000 }] }]);
    const doc = createTranscriptFromAsr({ id: 'doc-protect', bookId: 'b', chunks: [done(chunks[0]!, { transcript: 'manual', segments: [{ startMs: 0, endMs: 2000, text: 'manual' }, { startMs: 2000, endMs: 5000, text: 'pending' }, { startMs: 5000, endMs: 8000, text: 'shared' }] }, 10)], createdAt: 1 });
    const confirmed = { ...doc.segments[0]!, userConfirmed: true, reviewStatus: 'confirmed' as const };
    const multiAnchor = { ...doc.segments[2]!, media: [{ assetId: 'A', startMs: 5000, endMs: 8000 }, { assetId: 'A', startMs: 1000, endMs: 1500 }] };
    const protectedDoc = { ...doc, segments: [confirmed, doc.segments[1]!, multiAnchor] };
    // partial overlap with pending segment [2000,5000) blocks replacement entirely
    const partial = applyReRecognizedTranscript(protectedDoc, [{ ...doc.segments[1]!, id: 'cand-part', media: [{ assetId: 'A', startMs: 3000, endMs: 4000 }], text: 'part' }], { assetId: 'A', startMs: 3000, endMs: 4000 }, 'replace_pending_unconfirmed', 20);
    expect(partial.ok).toBe(false);
    if (!partial.ok) expect(partial.error.code).toBe('SCOPE_PARTIAL_OVERLAP_CONFIRM_REQUIRED');
    // candidate crossing scope boundary rejected
    const badCand = applyReRecognizedTranscript(protectedDoc, [{ ...doc.segments[1]!, id: 'cand-out', media: [{ assetId: 'A', startMs: 4500, endMs: 5500 }], text: 'out' }], { assetId: 'A', startMs: 2000, endMs: 5000 }, 'replace_pending_unconfirmed', 20);
    expect(badCand.ok).toBe(false);
    if (!badCand.ok) expect(badCand.error.code).toBe('CANDIDATE_OUT_OF_SCOPE');
    // multi-anchor segment crossing scope is partial/cross and protected from destructive replacement
    const cross = applyReRecognizedTranscript(protectedDoc, [{ ...protectedDoc.segments[0]!, id: 'cand-cross', media: [{ assetId: 'A', startMs: 1000, endMs: 2000 }], text: 'x' }], { assetId: 'A', startMs: 1000, endMs: 2000 }, 'replace_pending_unconfirmed', 20);
    expect(cross.ok).toBe(false);
    if (!cross.ok) expect(cross.error.code).toBe('SCOPE_PARTIAL_OVERLAP_CONFIRM_REQUIRED');
    // fully inside pending scope can be replaced while confirmed remains
    const ok = applyReRecognizedTranscript(protectedDoc, [{ ...doc.segments[1]!, id: 'cand-ok', media: [{ assetId: 'A', startMs: 2000, endMs: 5000 }], text: 'new pending' }], { assetId: 'A', startMs: 2000, endMs: 5000 }, 'replace_pending_unconfirmed', 20);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.segments.some((s) => s.id === confirmed.id && s.text === 'manual')).toBe(true);
      expect(ok.value.segments.some((s) => s.id === multiAnchor.id)).toBe(true);
      expect(ok.value.segments.some((s) => s.text === 'new pending')).toBe(true);
      expect(verifyTranscriptScopeConservation(protectedDoc, ok.value, { assetId: 'A', startMs: 2000, endMs: 5000 }).ok).toBe(true);
    }
  });

  it('ASR-R03 logical scope does not replace same media in a different logical occurrence', () => {
    const chunks = plan([
      { id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'same', startMs: 0, endMs: 10_000 }] },
      { id: 'ch1', index: 1, ranges: [{ id: 'r0', assetId: 'same', startMs: 0, endMs: 10_000 }] },
    ]);
    const doneChunks = chunks.map((c, i) => doneAt(c, i === 0 ? '第一章' : '第二章', 10 + i));
    const doc = createTranscriptFromAsr({ id: 'doc-occ', bookId: 'b', chunks: doneChunks, createdAt: 1 });
    const candidate = [{ ...doc.segments[0]!, id: 'cand-occ', text: '第一章新', media: [{ assetId: 'same', startMs: 0, endMs: 10_000, chapterOrder: 0, rangeOccurrence: 0, rangeId: 'r0' }] }];
    const applied = applyReRecognizedTranscript(doc, candidate, { assetId: 'same', startMs: 0, endMs: 10_000, chapterOrder: 0, rangeOccurrence: 0, rangeId: 'r0' }, 'replace_pending_unconfirmed', 20);
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.value.segments.some((s) => s.id === doc.segments[1]!.id && s.text === '第二章')).toBe(true);
      expect(applied.value.segments.some((s) => s.text === '第一章新')).toBe(true);
      expect(applied.value.segments.some((s) => s.text === '第一章')).toBe(false);
    }
  });

  it('ASR-R04 intents distinguish reuse vs force/compare and service/model switch creates new calls keys', () => {
    const chapters = [{ id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'A', startMs: 0, endMs: 10_000 }] }];
    const normal = createAsrTask({ id: 'n1', bookId: 'b', selection: { kind: 'whole_book' }, chapters, service, language: 'en', policy: { maxChunkMs: 10_000, overlapMs: 0 }, now: 1 });
    expect(normal.ok).toBe(true); if (!normal.ok) return;
    const doneChunk = done(normal.value.chunks[0]!, { transcript: 'old', segments: [{ startMs: 0, endMs: 1000, text: 'old' }] }, 2);
    for (const intent of ['force_rerecognize', 'compare_candidate'] as const) {
      const forced = createAsrTask({
        id: `forced-${intent}`, bookId: 'b', selection: { kind: 'range', chapterIndex: 0, rangeIndex: 0, startMs: 0, endMs: 10_000 },
        chapters, service, language: 'en', policy: { maxChunkMs: 10_000, overlapMs: 0 }, priorChunks: [doneChunk], intent, now: 3,
      });
      expect(forced.ok).toBe(true); if (!forced.ok) continue;
      expect(forced.value.intent).toBe(intent);
      expect(forced.value.operationId).not.toBe(doneChunk.id);
      expect(forced.value.chunks[0]!.state).toBe('pending');
      expect(forced.value.chunks[0]!.attempts).toBe(0);
    }
    const reuse = createAsrTask({ id: 'reuse', bookId: 'b', selection: { kind: 'whole_book' }, chapters, service, language: 'en', policy: { maxChunkMs: 10_000, overlapMs: 0 }, priorChunks: [doneChunk], intent: 'reuse_existing', now: 4 });
    expect(reuse.ok && reuse.value.chunks[0]!.state).toBe('done');
    const switched = createAsrTask({ id: 'switched', bookId: 'b', selection: { kind: 'whole_book' }, chapters, service: { ...service, modelId: 'small' }, language: 'en', policy: { maxChunkMs: 10_000, overlapMs: 0 }, priorChunks: [doneChunk], now: 5 });
    expect(switched.ok && switched.value.chunks[0]!.state).toBe('pending');
    // Normal resume/recover retains completed windows and never re-calls done chunks.
    const withProcessing = { ...normal.value, state: 'processing' as const, chunks: [{ ...normal.value.chunks[0]!, state: 'processing' as const, attempts: 1 }, { ...normal.value.chunks[0]!, id: 'pending-2', index: 1, state: 'pending' as const }] };
    const recovered = recoverInterruptedAsrTask(withProcessing as never, 6);
    expect(recovered.ok && recovered.value.chunks[0]!.state).toBe('pending');
    expect(nextRunnableAsrChunks(doneChunk ? { ...normal.value, chunks: [doneChunk, { ...normal.value.chunks[0]!, id: 'p2', index: 1, state: 'pending' as const }] } : normal.value, 4).map((c) => c.id)).toEqual(['p2']);
  });

  it('ASR-R07 auto recognition append does not consume human undo history; undo is compact and bounded', () => {
    const chunks = plan([{ id: 'ch0', index: 0, ranges: [{ id: 'r0', assetId: 'A', startMs: 0, endMs: 30_000 }] }]);
    const doc = createTranscriptFromAsr({ id: 'doc-undo', bookId: 'b', chunks: [done(chunks[0]!, { transcript: '原句', segments: [{ startMs: 0, endMs: 5000, text: '原句' }] }, 10)], createdAt: 1 });
    const edited = editTranscriptSegmentText(doc, doc.segments[0]!.id, '人工修订', 20);
    expect(edited.ok).toBe(true); if (!edited.ok) return;
    expect(edited.value.undoStack).toHaveLength(1);
    expect(edited.value.undoStack![0]!.segments).toBeUndefined();
    expect(edited.value.undoStack![0]!.before).toHaveLength(1);
    // Automatic ASR append (recordUndo false) must not alter human undo stack.
    const autoCandidate = [{ ...doc.segments[0]!, id: 'auto-seg', text: '自动新段', media: [{ assetId: 'A', startMs: 5000, endMs: 10000 }] }];
    const auto = applyReRecognizedTranscript(edited.value, autoCandidate, { assetId: 'A', startMs: 5000, endMs: 10000 }, 'replace_pending_unconfirmed', 30, { recordUndo: false });
    expect(auto.ok).toBe(true); if (!auto.ok) return;
    expect(auto.value.undoStack).toHaveLength(1);
    expect(auto.value.segments.some((s) => s.text === '人工修订')).toBe(true);
    expect(auto.value.segments.some((s) => s.text === '自动新段')).toBe(true);
    const undone = undoTranscriptEdit(auto.value, 40);
    expect(undone.ok).toBe(true);
    if (undone.ok) {
      expect(undone.value.segments.some((s) => s.text === '原句')).toBe(true);
      expect(undone.value.segments.some((s) => s.text === '自动新段')).toBe(true);
    }
    // Bounded undo entries and bytes even after many human edits; entries store diffs, not whole snapshots.
    let many = doc;
    for (let i = 0; i < 30; i++) {
      const e = editTranscriptSegmentText(many, many.segments[0]!.id, `修订${i}`, 100 + i);
      expect(e.ok).toBe(true); if (!e.ok) break; many = e.value;
    }
    expect(many.undoStack!.length).toBeLessThanOrEqual(20);
    expect(many.undoStack!.every((e) => !e.segments || e.segments.length <= 1)).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(many.undoStack)).length).toBeLessThanOrEqual(512 * 1024);
  });
});
