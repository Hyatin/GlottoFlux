import { describe, expect, it } from 'vitest';
import {
  ASR_TRUST_INVARIANT,
  applyReRecognizedTranscript,
  beginAsrChunk,
  cancelAsrTask,
  completeAsrChunk,
  confirmTranscriptSegment,
  createAsrTask,
  createTranscriptFromAsr,
  createTranscriptFromSubtitle,
  editTranscriptSegmentText,
  energySilenceVad,
  failAsrChunk,
  mergeAsrChunkResults,
  mergeTranscriptSegments,
  nextRunnableAsrChunks,
  normalizeAsrChunkPolicy,
  pauseAsrTask,
  planAsrChunks,
  retryFailedAsrChunks,
  resumeAsrTask,
  splitTranscriptSegment,
  startAsrTask,
  switchAsrTaskService,
  adjustTranscriptSegmentTiming,
  undoTranscriptEdit,
  restoreOriginalTranscript,
  transcriptMediaGaps,
  transcriptStats,
  invalidateAsrChunksForRange,
  type AsrChunkResult,
} from '@glottoflux/application';
import type { AsrChunk, AsrServiceBinding } from '@glottoflux/contracts';

const service: AsrServiceBinding = {
  serviceId: 'svc-local', serviceVersion: 'v1', providerId: 'glottoflux-local-asr', connection: 'local', environment: 'user_local_service', modelId: 'tiny', modelVersion: '1', cost: { kind: 'free' },
};
const chapters = [
  { id: 'c0', index: 0, ranges: [{ assetId: 'A', assetVersion: 'sha256:' + 'a'.repeat(64), startMs: 0, endMs: 120_000 }] },
  { id: 'c1', index: 1, ranges: [{ assetId: 'B', assetVersion: 'sha256:' + 'b'.repeat(64), startMs: 0, endMs: 90_000 }] },
];

describe('II-4.1 bounded ASR chunk planning and task lifecycle', () => {
  it('normalizes chunk policy and plans overlapping windows with half-open contiguous cores', () => {
    const bad = normalizeAsrChunkPolicy({ maxChunkMs: 10 });
    expect(bad.ok).toBe(false);
    const norm = normalizeAsrChunkPolicy({ maxChunkMs: 30_000, overlapMs: 2_000 });
    expect(norm.ok && norm.value).toMatchObject({ maxChunkMs: 30_000, overlapMs: 2_000 });
    const plan = planAsrChunks({ chapters, selection: { kind: 'current_chapter', chapterIndex: 0 }, service, language: 'en', policy: { maxChunkMs: 30_000, overlapMs: 2_000 } });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.value.map((c) => [c.mediaStartMs, c.mediaEndMs, c.coreStartMs, c.coreEndMs])).toEqual([
      [0, 30_000, 0, 30_000],
      [28_000, 58_000, 30_000, 58_000],
      [56_000, 86_000, 58_000, 86_000],
      [84_000, 114_000, 86_000, 114_000],
      [112_000, 120_000, 114_000, 120_000],
    ]);
    for (let i = 1; i < plan.value.length; i++) expect(plan.value[i]!.coreStartMs).toBe(plan.value[i - 1]!.coreEndMs);
    for (const c of plan.value) expect(c.coreEndMs - c.coreStartMs).toBeGreaterThan(0);
    expect(plan.value.every((c) => c.mediaEndMs - c.mediaStartMs <= 30_000)).toBe(true);
  });

  it('supports selections: whole book, chapters, range, missing_only and failed_only', () => {
    const whole = planAsrChunks({ chapters, selection: { kind: 'whole_book' }, service, policy: { maxChunkMs: 60_000, overlapMs: 0 } });
    expect(whole.ok && whole.value.reduce((n, c) => n + (c.coreEndMs - c.coreStartMs), 0)).toBe(210_000);
    const chap = planAsrChunks({ chapters, selection: { kind: 'chapters', chapterIndexes: [1] }, service, policy: { maxChunkMs: 60_000, overlapMs: 0 } });
    expect(chap.ok && chap.value.every((c) => c.assetId === 'B')).toBe(true);
    const range = planAsrChunks({ chapters, selection: { kind: 'range', chapterIndex: 0, rangeIndex: 0, startMs: 10_000, endMs: 50_000 }, service, policy: { maxChunkMs: 60_000, overlapMs: 0 } });
    expect(range.ok && range.value.map((c) => [c.assetId, c.coreStartMs, c.coreEndMs])).toEqual([['A', 10_000, 50_000]]);
    const missing = planAsrChunks({
      chapters, selection: { kind: 'missing_only' }, service, policy: { maxChunkMs: 60_000, overlapMs: 0 },
      coveredRanges: [
        { assetId: 'A', assetVersion: chapters[0]!.ranges[0]!.assetVersion, startMs: 0, endMs: 30_000 },
        { assetId: 'A', assetVersion: chapters[0]!.ranges[0]!.assetVersion, startMs: 30_000, endMs: 60_000 },
        { assetId: 'B', assetVersion: chapters[1]!.ranges[0]!.assetVersion, startMs: 0, endMs: 90_000 },
      ],
    });
    expect(missing.ok).toBe(true);
    if (missing.ok) {
      const total = missing.value.reduce((n, c) => n + c.coreEndMs - c.coreStartMs, 0);
      expect(total).toBe(60_000);
      expect(missing.value.every((c) => c.assetId === 'A' && c.coreStartMs >= 60_000)).toBe(true);
    }
    const none = planAsrChunks({ chapters, selection: { kind: 'missing_only' }, service, coveredRanges: [
      { assetId: 'A', startMs: 0, endMs: 120_000 }, { assetId: 'B', startMs: 0, endMs: 90_000 },
    ] });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error.code).toBe('NO_MISSING_RANGES');
    const failedOnly = planAsrChunks({ chapters, selection: { kind: 'failed_only' }, service, failedChunks: [{ ...(whole.ok ? whole.value[0]! : ({} as AsrChunk)), state: 'failed', errorCode: 'TIMEOUT' }] });
    expect(failedOnly.ok).toBe(true);
    if (failedOnly.ok) expect(failedOnly.value).toHaveLength(1);
  });

  it('snaps chunk boundaries to local silence hints without claiming semantic VAD', () => {
    const res = planAsrChunks({
      chapters, selection: { kind: 'current_chapter', chapterIndex: 0 }, service,
      policy: { maxChunkMs: 30_000, overlapMs: 0, snapToSilenceHints: true },
      silenceHints: [{ assetId: 'A', startMs: 24_000, endMs: 25_000 }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value[0]!.mediaEndMs).toBe(25_000);
      expect(res.value[0]!.coreEndMs).toBe(25_000);
    }
  });

  it('creates, pauses, cancels, retries, resumes and reuses completed chunks without duplicate calls', () => {
    const created = createAsrTask({ id: 'task-1', bookId: 'book', selection: { kind: 'current_chapter', chapterIndex: 0 }, chapters, service, language: 'en', policy: { maxChunkMs: 30_000, overlapMs: 0 }, now: 100 });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    let t = created.value;
    expect(t.state).toBe('queued');
    expect(t.originalAssetIntact).toBe(true);
    expect(t.semanticProgressEffect).toBe('none');
    const started = startAsrTask(t, 110); expect(started.ok).toBe(true); if (!started.ok) return; t = started.value;
    const next = nextRunnableAsrChunks(t, 2); expect(next).toHaveLength(2);
    const b = beginAsrChunk(t, next[0]!.id, 120); expect(b.ok).toBe(true); if (!b.ok) return; t = b.value;
    const result: AsrChunkResult = { transcript: 'hello world', segments: [{ startMs: 0, endMs: 3_000, text: 'hello world' }], language: 'en', modelId: 'tiny' };
    const c = completeAsrChunk(t, next[0]!.id, result, 130); expect(c.ok).toBe(true); if (!c.ok) return; t = c.value;
    const paused = pauseAsrTask(t, 140); expect(paused.ok).toBe(true); if (!paused.ok) return; t = paused.value;
    expect(t.state).toBe('paused');
    const resumed = resumeAsrTask(t, 150); expect(resumed.ok).toBe(true); if (!resumed.ok) return; t = resumed.value;
    const b2 = beginAsrChunk(t, t.chunks[1]!.id, 160); expect(b2.ok).toBe(true); if (!b2.ok) return; t = b2.value;
    const f = failAsrChunk(t, t.chunks[1]!.id, 'TIMEOUT', 170); expect(f.ok).toBe(true); if (!f.ok) return; t = f.value;
    expect(t.state).toBe('partially_complete');
    const retried = retryFailedAsrChunks(t, 180); expect(retried.ok).toBe(true); if (!retried.ok) return; t = retried.value;
    expect(t.chunks[1]!.state).toBe('pending');
    const switched = switchAsrTaskService(t, { ...service, serviceId: 'svc-2', serviceVersion: 'v2' }, 190); expect(switched.ok).toBe(true); if (!switched.ok) return; t = switched.value;
    expect(t.chunks[0]!.state).toBe('done');
    expect(t.chunks[1]!.reuseKey).not.toBe(t.chunks[0]!.reuseKey);
    const cancelled = cancelAsrTask(t, 200); expect(cancelled.ok).toBe(true); if (!cancelled.ok) return;
    expect(cancelled.value.state).toBe('cancelled');
    expect(cancelled.value.chunks[0]!.state).toBe('done');
    expect(cancelled.value.chunks[1]!.state).toBe('cancelled');
    // Reuse prior done chunks by reuse key.
    const second = createAsrTask({ id: 'task-2', bookId: 'book', selection: { kind: 'current_chapter', chapterIndex: 0 }, chapters, service, language: 'en', policy: { maxChunkMs: 30_000, overlapMs: 0 }, priorChunks: [cancelled.value.chunks[0]!], now: 210 });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.value.chunks[0]!.state).toBe('done');
      expect(second.value.chunks[0]!.attempts).toBe(0);
      expect(second.value.chunks[1]!.state).toBe('pending');
    }
    // Input invalidation resets only overlapping completed chunk.
    const inv = invalidateAsrChunksForRange(second.ok ? second.value : t, { assetId: 'A', startMs: 0, endMs: 1_000 }, 220);
    expect(inv.ok).toBe(true);
    if (inv.ok) expect(inv.value.chunks[0]!.state).toBe('pending');
  });

  it('handles 100/1000/10000 windows with bounded queue selection and no quadratic blowup', () => {
    for (const count of [100, 1000, 10000]) {
      const hugeChapters = Array.from({ length: count }, (_, i) => ({ id: `ch-${i}`, index: i, ranges: [{ assetId: `asset-${i}`, startMs: 0, endMs: 10_000 }] }));
      const t0 = performance.now();
      const res = createAsrTask({ id: `big-${count}`, bookId: 'book', selection: { kind: 'whole_book' }, chapters: hugeChapters, service, policy: { maxChunkMs: 60_000, overlapMs: 0 }, now: 1 });
      const elapsed = performance.now() - t0;
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      expect(res.value.chunks).toHaveLength(count);
      expect(nextRunnableAsrChunks(res.value, 4)).toHaveLength(4);
      expect(elapsed).toBeLessThan(5000);
      // bounded step simulation on first 50 windows
      let task = res.value;
      for (let i = 0; i < Math.min(50, count); i++) {
        const nextOne = nextRunnableAsrChunks(task, 1)[0]!;
        const b = beginAsrChunk(task, nextOne.id, 2 + i); expect(b.ok).toBe(true); if (!b.ok) break; task = b.value;
        const c = completeAsrChunk(task, nextOne.id, { transcript: '', segments: [] }, 3 + i); expect(c.ok).toBe(true); if (!c.ok) break; task = c.value;
      }
      expect(nextRunnableAsrChunks(task, 1)).toHaveLength(count > 50 ? 1 : 0);
    }
  });
});

describe('II-4.1/4.3 chunk merging and transcript editing', () => {
  const makeChunks = () => {
    const created = planAsrChunks({ chapters, selection: { kind: 'current_chapter', chapterIndex: 0 }, service, language: 'en', policy: { maxChunkMs: 30_000, overlapMs: 2_000 } });
    if (!created.ok) throw Error('plan');
    return created.value;
  };
  const doneChunk = (c: AsrChunk, result: AsrChunkResult, at: number): AsrChunk => ({ ...c, state: 'done', attempts: 1, result, completedRange: { assetId: c.assetId, ...(c.assetVersion ? { assetVersion: c.assetVersion } : {}), startMs: c.coreStartMs, endMs: c.coreEndMs }, completedAt: at });

  it('merges overlapping chunk results, clips/deduplicates overlap text and keeps segment timing only', () => {
    const chunks = makeChunks();
    const c0 = doneChunk(chunks[0]!, { transcript: 'Hello world. Overlap words.', segments: [{ startMs: 0, endMs: 2_000, text: 'Hello world.' }, { startMs: 28_000, endMs: 30_000, text: 'Overlap words.' }], serviceId: 'svc', modelId: 'tiny', language: 'en' }, 10);
    // second window starts at 28000; its 0..2000 local maps to overlap belonging to first chunk core [0,30000]
    const c1 = doneChunk(chunks[1]!, { transcript: 'Overlap words. Next sentence.', segments: [{ startMs: 0, endMs: 2_000, text: 'Overlap words.' }, { startMs: 2_000, endMs: 5_000, text: 'Next sentence.' }], serviceId: 'svc', modelId: 'tiny', language: 'en' }, 11);
    const merged = mergeAsrChunkResults([c0, c1]);
    expect(merged.map((s) => s.text)).toEqual(['Hello world.', 'Overlap words.', 'Next sentence.']);
    expect(merged.every((s) => s.timingGranularity === 'segment')).toBe(true);
    expect(merged[1]!.startMs).toBe(28_000);
    expect(merged[1]!.endMs).toBe(30_000);
    expect(merged[2]!.startMs).toBe(30_000);
    expect(merged[2]!.endMs).toBe(33_000);
    const doc = createTranscriptFromAsr({ id: 'doc-1', bookId: 'book', language: 'en', chunks: [c1, c0], createdAt: 20, service });
    expect(doc.segments.length).toBe(3);
    expect(doc.trustedAlignment).toBe(false);
    expect(doc.eligibleForSemanticProgress).toBe(false);
    expect(doc.segments.every((s) => s.timingTrust === 'asr_inferred' && s.source === 'asr' && !s.userConfirmed && !s.manualEdit)).toBe(true);
    expect(doc.segments.every((s) => s.provenance.serviceId === 'svc' && s.provenance.modelId === 'tiny')).toBe(true);
    expect(ASR_TRUST_INVARIANT).toEqual({ trustedAlignment: false, eligibleForSemanticProgress: false });
  });

  it('edits, confirms, splits without fake averaged time, merges many-to-many anchors, adjusts time, undo/restore, and protects confirmed edits from re-recognition', () => {
    const chunks = makeChunks();
    const c0 = doneChunk(chunks[0]!, { transcript: 'Hello world. Second part.', segments: [{ startMs: 0, endMs: 2_000, text: 'Hello world. Second part.' }], language: 'en' }, 10);
    let doc = createTranscriptFromAsr({ id: 'doc-1', bookId: 'book', language: 'en', chunks: [c0], createdAt: 20 });
    const segId = doc.segments[0]!.id;
    const ed = editTranscriptSegmentText(doc, segId, 'Hello, corrected world. Second part.', 30); expect(ed.ok).toBe(true); if (!ed.ok) return; doc = ed.value;
    expect(doc.segments[0]!.manualEdit).toBe(true);
    expect(doc.segments[0]!.source).toBe('user_correction');
    // split without manual time: both share original media anchor, no averaged/fake boundary
    const sp = splitTranscriptSegment(doc, segId, 23, 40); expect(sp.ok).toBe(true); if (!sp.ok) return; doc = sp.value;
    expect(doc.segments).toHaveLength(2);
    expect(doc.segments[0]!.media).toEqual(doc.segments[1]!.media);
    expect(doc.segments[0]!.timingGranularity).toBe('shared');
    expect(doc.segments.every((s) => s.timingTrust === 'asr_inferred')).toBe(true);
    expect(doc.segments[0]!.media[0]!.endMs).toBe(2_000);
    // adjust timing explicitly -> manual_confirmed
    const adj = adjustTranscriptSegmentTiming(doc, doc.segments[0]!.id, 0, 1_200, 50); expect(adj.ok).toBe(true); if (!adj.ok) return; doc = adj.value;
    expect(doc.segments[0]!.timingTrust).toBe('manual_confirmed');
    expect(doc.segments[0]!.media[0]!.endMs).toBe(1_200);
    // confirm second; undo adjustment; restore original
    const cf = confirmTranscriptSegment(doc, doc.segments[1]!.id, 60); expect(cf.ok).toBe(true); if (!cf.ok) return; doc = cf.value;
    expect(doc.segments[1]!.userConfirmed).toBe(true);
    const undo = undoTranscriptEdit(doc, 70); expect(undo.ok).toBe(true); if (!undo.ok) return; doc = undo.value;
    expect(doc.segments[1]!.userConfirmed).toBe(false);
    expect(doc.segments[0]!.timingTrust).toBe('manual_confirmed');
    const restored = restoreOriginalTranscript(doc, 80); expect(restored.ok).toBe(true); if (!restored.ok) return; doc = restored.value;
    expect(doc.segments).toEqual(doc.originalSegments);
    // re-recognize: confirmed/manual protected, pending replaced
    const re = editTranscriptSegmentText(doc, doc.segments[0]!.id, 'Protected final text', 90); expect(re.ok).toBe(true); if (!re.ok) return; doc = re.value;
    const conf = confirmTranscriptSegment(doc, doc.segments[0]!.id, 91); expect(conf.ok).toBe(true); if (!conf.ok) return; doc = conf.value;
    const candSeg = { ...doc.segments[0]!, id: 'candidate-1', text: 'Recognized replacement', media: [{ assetId: 'A', startMs: 2000, endMs: 4000 }], reviewStatus: 'pending' as const, userConfirmed: false, manualEdit: false, source: 'asr' as const, provenance: { origin: 'asr' as const, createdAt: 92 } };
    const applied = applyReRecognizedTranscript(doc, [candSeg], { assetId: 'A', startMs: 0, endMs: 30_000 }, 'replace_pending_unconfirmed', 93); expect(applied.ok).toBe(true); if (!applied.ok) return;
    expect(applied.value.segments.some((s) => s.text === 'Protected final text')).toBe(true);
    expect(applied.value.segments.some((s) => s.text === 'Recognized replacement')).toBe(true);
    // merge two segments -> shared anchors union
    const r1 = splitTranscriptSegment(applied.value, applied.value.segments[0]!.id, Math.floor(applied.value.segments[0]!.text.length / 2), 94); expect(r1.ok).toBe(true); if (!r1.ok) return;
    const mg = mergeTranscriptSegments(r1.value, [r1.value.segments[0]!.id, r1.value.segments[1]!.id], 95); expect(mg.ok).toBe(true); if (!mg.ok) return;
    const mergedSeg = mg.value.segments.find((s) => s.provenance.note === 'merged')!;
    expect(mergedSeg).toBeTruthy();
    expect(mergedSeg.manualEdit).toBe(true);
    expect(mergedSeg.timingGranularity).toBe('shared');
    const stats = transcriptStats(mg.value);
    expect(stats.manualEdits).toBeGreaterThan(0);
    // gaps & subtitle reuse
    const gaps = transcriptMediaGaps(doc, { assetId: 'A', startMs: 0, endMs: 30_000 });
    expect(gaps.length).toBe(1);
    expect(gaps[0]!.startMs).toBe(2_000);
    const sub = createTranscriptFromSubtitle({ id: 'sub-doc', bookId: 'book', assetId: 'A', language: 'en', track: { offsetMs: 250, cues: [{ startMs: 0, endMs: 1_000, text: 'Sub one', status: 'confirmed' }, { startMs: 1_000, endMs: 1_500, text: 'Sub two', status: 'original' }] }, createdAt: 100 });
    expect(sub.segments[0]!.timingTrust).toBe('subtitle_timing');
    expect(sub.segments[0]!.media[0]!.startMs).toBe(250);
    expect(sub.segments[0]!.userConfirmed).toBe(true);
    expect(sub.segments[1]!.userConfirmed).toBe(false);
    expect(sub.trustedAlignment).toBe(false);
  });
});

describe('II-4.1 local energy/silence VAD (non-semantic)', () => {
  it('detects speech bursts separated by silence and honestly reports non-semantic method', () => {
    const sr = 16000;
    const samples = new Float32Array(sr * 2);
    for (let i = Math.floor(sr * 0.2); i < sr * 0.6; i++) samples[i] = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.2;
    for (let i = Math.floor(sr * 1.2); i < sr * 1.6; i++) samples[i] = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.2;
    const r = energySilenceVad.detect(samples, sr, { thresholdDb: -40, minSpeechMs: 100, minSilenceMs: 200, paddingMs: 0 });
    expect(r.method).toBe('energy_silence_v1');
    expect(r.semanticVad).toBe(false);
    expect(r.modelUsed).toBe(false);
    expect(r.silent).toBe(false);
    expect(r.segments.length).toBe(2);
    expect(r.segments[0]!.startMs).toBeGreaterThanOrEqual(150);
    expect(r.segments[0]!.endMs).toBeLessThanOrEqual(700);
    expect(r.segments[1]!.startMs).toBeGreaterThanOrEqual(1100);
    const silent = energySilenceVad.detect(new Float32Array(sr), sr, { thresholdDb: -40 });
    expect(silent.silent).toBe(true);
    expect(silent.segments).toEqual([]);
    expect(silent.semanticVad).toBe(false);
  });
});
