import { describe, expect, it } from 'vitest';
import {
  validateManifest,
  validateProcessingWindow,
  validateProcessingArtifact,
  validateSourceGraph,
  validatePolicy,
  type ContentManifest,
  type ProcessingArtifact,
  type SourceGraph,
} from '@glottoflux/contracts';
import {
  createMediaBookmark,
  resolveSemanticMedia,
  acceptProcessingResult,
  advanceStage,
  cancelWindow,
  chapterAvailability,
  failStage,
  openWindow,
  planInvalidation,
  pauseWindow,
  recordCompletedRange,
  resumeWindow,
  reuseArtifact,
  reuseKey,
  startWindow,
} from '@glottoflux/application';
import fa from '../fixtures/F-A.json';

const hash = (c: string) => 'sha256:' + c.repeat(64).slice(0, 64);
const CV = 'cv-1';

function audioGraph(): SourceGraph {
  return {
    schemaVersion: 1,
    bookId: 'book-1',
    sources: [
      {
        id: 'raw-audio',
        version: 'v1',
        bookId: 'book-1',
        kind: 'audio',
        language: 'en',
        digest: hash('a'),
        provenanceRef: 'import-1',
        rightsRef: 'user-recording',
        media: { timeBaseId: 'tb-orig', durationMs: 60_000, codec: 'audio/flac', origin: 'original' },
        lineage: { kind: 'import', inputs: [], processorRef: 'file-import', paramsVersion: '1' },
      },
    ],
    tracks: [
      {
        id: 'track-en-original',
        version: 'v1',
        language: 'en',
        role: 'target_full',
        origin: 'original',
        sourceAssetId: 'raw-audio',
        sourceAssetVersion: 'v1',
        timeBaseId: 'tb-orig',
      },
    ],
    alignments: [
      {
        id: 'align-1',
        version: 'v1',
        timeBaseId: 'tb-orig',
        sourceAssetId: 'raw-audio',
        sourceAssetVersion: 'v1',
        state: 'audio_only',
        points: [],
      },
    ],
    timeMappings: [],
  };
}

describe('II-0 multi-source contracts', () => {
  it('accepts audio-only sources without transcript or fabricated semantic anchors', () => {
    const r = validateSourceGraph(audioGraph());
    expect(r.ok).toBe(true);
  });

  it('rejects fabricated semantic anchors for audio-only and invalid point states', () => {
    const g = audioGraph();
    const bad = {
      ...g,
      alignments: [
        {
          ...g.alignments[0]!,
          points: [{ ordinal: 0, mediaMs: 1000, state: 'trusted', evidenceRef: 'fake' }],
        },
      ],
    };
    const r = validateSourceGraph(bad);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FABRICATED_SEMANTIC_ANCHOR');
    const textOnly = {
      ...g,
      alignments: [{ ...g.alignments[0]!, state: 'text_only', points: [{ ordinal: 0, mediaMs: 1000, state: 'trusted', evidenceRef: 'e' }] }],
    };
    expect(validateSourceGraph(textOnly).ok).toBe(false);
  });

  it('models immutable original and derived lineage chains (ASR, correction, translation, synthesis, alignment)', () => {
    const g = audioGraph();
    const rich: SourceGraph = {
      ...g,
      sources: [
        ...g.sources,
        {
          id: 'asr-en',
          version: 'v1',
          bookId: 'book-1',
          kind: 'text',
          language: 'en',
          digest: hash('b'),
          provenanceRef: 'asr-provider',
          rightsRef: 'user-recording',
          lineage: {
            kind: 'asr',
            inputs: [{ assetId: 'raw-audio', assetVersion: 'v1', digest: hash('a') }],
            processorRef: 'local-asr-model',
            paramsVersion: '2',
            language: 'en',
          },
        },
        {
          id: 'asr-en-fixed',
          version: 'v2',
          bookId: 'book-1',
          kind: 'text',
          language: 'en',
          digest: hash('c'),
          provenanceRef: 'human-edit',
          rightsRef: 'user-recording',
          lineage: {
            kind: 'human_revision',
            inputs: [{ assetId: 'asr-en', assetVersion: 'v1' }],
            processorRef: 'reader',
            paramsVersion: '1',
          },
        },
      ],
    };
    expect(validateSourceGraph(rich).ok).toBe(true);
    const missingInput = validateSourceGraph({
      ...rich,
      sources: rich.sources.map((s) =>
        s.id === 'asr-en' ? { ...s, lineage: { ...s.lineage, inputs: [{ assetId: 'nope', assetVersion: 'v1' }] } } : s,
      ),
    });
    expect(missingInput.ok).toBe(false);
    if (!missingInput.ok) expect(missingInput.error.code).toBe('UNKNOWN_LINEAGE_INPUT');
    const cycle = validateSourceGraph({
      ...rich,
      sources: rich.sources.map((s) =>
        s.id === 'asr-en'
          ? { ...s, lineage: { ...s.lineage, inputs: [{ assetId: 'asr-en-fixed', assetVersion: 'v2' }] } }
          : s,
      ),
    });
    expect(cycle.ok).toBe(false);
    if (!cycle.ok) expect(cycle.error.code).toBe('LINEAGE_CYCLE');
    const wrongDigest = validateSourceGraph({
      ...rich,
      sources: rich.sources.map((s) =>
        s.id === 'asr-en'
          ? { ...s, lineage: { ...s.lineage, inputs: [{ assetId: 'raw-audio', assetVersion: 'v1', digest: hash('f') }] } }
          : s,
      ),
    });
    expect(wrongDigest.ok).toBe(false);
    if (!wrongDigest.ok) expect(wrongDigest.error.code).toBe('LINEAGE_DIGEST_MISMATCH');
  });

  it('supports separate original/semantic/derived time mappings and rejects overlaps', () => {
    const g = audioGraph();
    const withDerived: SourceGraph = {
      ...g,
      sources: [
        ...g.sources,
        {
          id: 'tts-a',
          version: 'v1',
          bookId: 'book-1',
          kind: 'audio',
          language: 'en',
          digest: hash('d'),
          provenanceRef: 'tts-provider',
          rightsRef: 'generated',
          media: { timeBaseId: 'tb-derived', durationMs: 30_000, codec: 'audio/flac', origin: 'derived' },
          lineage: {
            kind: 'synthesis',
            inputs: [{ assetId: 'raw-audio', assetVersion: 'v1' }],
            processorRef: 'voice-a',
            paramsVersion: '1',
          },
        },
      ],
      timeMappings: [
        {
          id: 'map-1',
          version: 'v1',
          semanticVersion: CV,
          fromTimeBaseId: 'tb-orig',
          toTimeBaseId: 'tb-derived',
          segments: [
            { from: { startMs: 0, endMs: 10_000 }, to: { startMs: 0, endMs: 5000 }, kind: 'stretch' },
            { from: { startMs: 10_000, endMs: 10_000 }, to: { startMs: 5000, endMs: 6000 }, kind: 'inserted' },
            { from: { startMs: 10_000, endMs: 20_000 }, to: { startMs: 6000, endMs: 16_000 }, kind: 'exact' },
            { from: { startMs: 20_000, endMs: 25_000 }, to: { startMs: 16_000, endMs: 16_000 }, kind: 'removed' },
          ],
        },
      ],
    };
    expect(validateSourceGraph(withDerived).ok).toBe(true);
    const exactMismatch = validateSourceGraph({
      ...withDerived,
      timeMappings: withDerived.timeMappings.map((m) => ({
        ...m,
        segments: [{ from: { startMs: 0, endMs: 10_000 }, to: { startMs: 0, endMs: 9000 }, kind: 'exact' as const }],
      })),
    });
    expect(exactMismatch.ok).toBe(false);
    if (!exactMismatch.ok) expect(exactMismatch.error.code).toBe('EXACT_MAPPING_DURATION_MISMATCH');
    const overlap = validateSourceGraph({
      ...withDerived,
      timeMappings: withDerived.timeMappings.map((m) => ({
        ...m,
        segments: [
          { from: { startMs: 0, endMs: 10_000 }, to: { startMs: 0, endMs: 5000 }, kind: 'stretch' as const },
          { from: { startMs: 5000, endMs: 9000 }, to: { startMs: 4000, endMs: 8000 }, kind: 'stretch' as const },
        ],
      })),
    });
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) expect(overlap.error.code).toBe('OVERLAPPING_TIME_MAP');
  });

  it('supports multiple languages and multiple original/synthesized tracks per language', () => {
    const g = audioGraph();
    const multi: SourceGraph = {
      ...g,
      tracks: [
        ...g.tracks,
        {
          id: 'track-en-original-b',
          version: 'v1',
          language: 'en',
          role: 'target_full',
          origin: 'original',
          sourceAssetId: 'raw-audio',
          sourceAssetVersion: 'v1',
          timeBaseId: 'tb-orig',
        },
        {
          id: 'track-zh-native',
          version: 'v1',
          language: 'zh-Hans',
          role: 'native_full',
          origin: 'synthesized',
        },
      ],
    };
    expect(validateSourceGraph(multi).ok).toBe(true);
    const badTrack = validateSourceGraph({
      ...multi,
      tracks: [...multi.tracks, { ...multi.tracks[0]! }],
    });
    expect(badTrack.ok).toBe(false);
    if (!badTrack.ok) expect(badTrack.error.code).toBe('DUPLICATE_ID');
  });

  it('never infers semantic progress for audio-only and allows exact media-only resume bookmarks', () => {
    const g = audioGraph();
    const a = validateSourceGraph(g);
    if (!a.ok) throw Error('graph');
    const alignment = a.value.alignments[0]!;
    expect(resolveSemanticMedia(alignment, { contentVersionId: CV, start: 0, end: 2 })).toEqual({
      kind: 'unmapped',
      reason: 'AUDIO_ONLY',
    });
    const bookmark = createMediaBookmark({
      bookId: 'book-1',
      trackId: 'track-en-original',
      trackVersion: 'v1',
      timeBaseId: 'tb-orig',
      mediaMs: 12_345,
      durationMs: 60_000,
    });
    expect(bookmark.ok).toBe(true);
    if (bookmark.ok) {
      expect(bookmark.value).toEqual({
        bookId: 'book-1',
        trackId: 'track-en-original',
        trackVersion: 'v1',
        timeBaseId: 'tb-orig',
        mediaMs: 12_345,
      });
      expect('storyCursor' in bookmark.value).toBe(false);
      expect('semanticRange' in bookmark.value).toBe(false);
    }
    expect(
      createMediaBookmark({ bookId: 'book-1', timeBaseId: 'tb-orig', mediaMs: -1, durationMs: 60_000 }).ok,
    ).toBe(false);
    expect(
      createMediaBookmark({ bookId: 'book-1', timeBaseId: 'tb-orig', mediaMs: 60_001, durationMs: 60_000 }).ok,
    ).toBe(false);
    const withPoints = {
      ...alignment,
      state: 'trusted' as const,
      points: [
        { ordinal: 0, mediaMs: 0, state: 'trusted' as const, evidenceRef: 'e0' },
        { ordinal: 2, mediaMs: 1500, state: 'trusted' as const, evidenceRef: 'e1' },
      ],
    };
    expect(resolveSemanticMedia(withPoints, { contentVersionId: CV, start: 0, end: 2 })).toEqual({
      kind: 'exact',
      startMs: 0,
      endMs: 1500,
    });
    expect(resolveSemanticMedia(withPoints, { contentVersionId: CV, start: 0, end: 1 }).kind).toBe('hint');
    expect(
      resolveSemanticMedia({ ...withPoints, state: 'approximate' }, { contentVersionId: CV, start: 0, end: 2 }).kind,
    ).toBe('hint');
    expect(
      resolveSemanticMedia({ ...withPoints, state: 'text_only', points: [] }, { contentVersionId: CV, start: 0, end: 2 }).kind,
    ).toBe('unmapped');
    const confirmed = {
      ...withPoints,
      state: 'user_confirmed' as const,
      points: withPoints.points.map((p) => ({ ...p, state: 'user_confirmed' as const })),
    };
    expect(resolveSemanticMedia(confirmed, { contentVersionId: CV, start: 0, end: 2 }).kind).toBe('exact');
  });

  it('keeps v1 packages valid and validates explicit chapter reference track bindings', () => {
    const manifest = fa.manifest as unknown as ContentManifest;
    const chapter = manifest.structures.find((s) => s.kind === 'chapter')!;
    const targetTrack = manifest.tracks.find((t) => t.role === 'target_full')!;
    const graph = { ...audioGraph(), bookId: manifest.content.bookId };
    const bound = {
      ...manifest,
      referenceTracks: [
        {
          chapterId: chapter.id,
          contentVersionId: manifest.content.id,
          trackId: targetTrack.id,
          trackVersion: targetTrack.version,
        },
      ],
      sourceGraph: graph,
    };
    const r = validateManifest(bound);
    expect(r.ok).toBe(true);
    expect(validateManifest(manifest).ok).toBe(true);
    for (const [patch, code] of [
      [{ referenceTracks: [{ chapterId: 'missing', contentVersionId: manifest.content.id, trackId: targetTrack.id, trackVersion: targetTrack.version }] }, 'UNKNOWN_CHAPTER'],
      [{ referenceTracks: [{ chapterId: chapter.id, contentVersionId: 'other', trackId: targetTrack.id, trackVersion: targetTrack.version }] }, 'TRACK_VERSION_MISMATCH'],
      [{ referenceTracks: [{ chapterId: chapter.id, contentVersionId: manifest.content.id, trackId: targetTrack.id, trackVersion: 'wrong' }] }, 'REFERENCE_TRACK_NOT_TARGET'],
      [{ referenceTracks: [bound.referenceTracks[0], bound.referenceTracks[0]] }, 'DUPLICATE_CHAPTER_BINDING'],
      [{ sourceGraph: { ...graph, bookId: 'other-book' } }, 'SOURCE_GRAPH_BOOK_MISMATCH'],
    ] as const) {
      const bad = validateManifest({ ...manifest, ...patch });
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.error.code).toBe(code);
    }
  });

  it('rejects invalid selectors for media/track selection and accepts valid overrides', () => {
    const base = {
      schemaVersion: 1, id: 'p', revision: 1, grain: { kind: 'phrase' }, cycleCount: 1,
      steps: [{ id: 's', selector: { role: 'target_full' }, count: 1 }],
      rates: { default: 1, target: 1, native: 1 }, repeatGapMs: 0, stepGapMs: 0, cycleGapMs: 0, unitGapMs: 0,
      advancement: { kind: 'auto' },
    };
    expect(
      validatePolicy({
        ...base,
        steps: [{ id: 's', selector: { role: 'target_full', trackVersion: 't1', media: { assetId: 'a1', assetVersion: 'v1' } }, count: 1 }],
      }).ok,
    ).toBe(true);
    expect(
      validatePolicy({ ...base, steps: [{ id: 's', selector: { role: 'target_full', media: { assetId: 'a1' } }, count: 1 }] }).ok,
    ).toBe(false);
  });
});

describe('II-0 progressive processing, pause/cancel/resume and atomic publish', () => {
  const inputRefs = [{ assetId: 'raw-audio', assetVersion: 'v1', digest: hash('a') }];
  const range = { contentVersionId: CV, start: 0, end: 4 };
  const open = () =>
    openWindow({
      id: 'win-1',
      contentVersionId: CV,
      chapterId: 'ch-1',
      range,
      inputRefs,
      processingProfile: { id: 'proc-1', version: 'v1' },
      stages: [
        { stage: 'asr', totalUnits: 2 },
        { stage: 'alignment', totalUnits: 1 },
        { stage: 'translation', totalUnits: 2 },
        { stage: 'synthesis', totalUnits: 2 },
      ],
    });

  it('creates queued windows and progresses through partial stages', () => {
    const w0 = open();
    expect(w0.ok).toBe(true);
    if (!w0.ok) return;
    expect(w0.value.state).toBe('queued');
    const w1 = startWindow(w0.value);
    expect(w1.ok).toBe(true);
    if (!w1.ok) return;
    const w2 = advanceStage(w1.value, 'asr', 1);
    expect(w2.ok).toBe(true);
    if (!w2.ok) return;
    expect(w2.value.stages[0]).toMatchObject({ status: 'running', doneUnits: 1 });
    const w3 = advanceStage(w2.value, 'asr', 2);
    expect(w3.ok).toBe(true);
    if (!w3.ok) return;
    expect(w3.value.stages[0]?.status).toBe('done');
    expect(w3.value.stages[1]?.status).toBe('running');
    // audio-only chapter remains playable before transcript is ready
    expect(
      chapterAvailability({ hasOriginalAudio: true, hasTextSource: false, window: w1.value }),
    ).toEqual({
      originalAudioPlayable: true,
      transcriptReady: false,
      alignmentTrusted: false,
      translationReadable: false,
      speechPlayable: false,
    });
    const partial = advanceStage(w3.value, 'alignment', 1);
    expect(partial.ok && partial.value.stages[1]?.status).toBe('done');
    const done = chapterAvailability({
      hasOriginalAudio: true,
      hasTextSource: false,
      ...(partial.ok ? { window: partial.value } : {}),
    });
    expect(done).toMatchObject({ transcriptReady: true, alignmentTrusted: true, translationReadable: false });
  });

  it('pauses, resumes, fails partially, cancels and keeps completed ranges available', () => {
    const w0 = open();
    if (!w0.ok) throw Error('open');
    const running = startWindow(w0.value);
    if (!running.ok) throw Error('start');
    const paused = pauseWindow(running.value);
    expect(paused.ok).toBe(true);
    if (!paused.ok) return;
    expect(paused.value.state).toBe('paused');
    expect(paused.value.resumeToken).toBeTruthy();
    expect(paused.value.stages[0]?.status).toBe('paused');
    expect(pauseWindow(w0.value).ok).toBe(true); // queued can pause
    const resumed = resumeWindow(paused.value);
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.value.state).toBe('running');
    expect(resumed.value.stages.some((s) => s.status === 'running')).toBe(true);
    const failed = failStage(resumed.value, 'asr', 'provider-timeout');
    expect(failed.ok).toBe(true);
    if (!failed.ok) return;
    expect(failed.value.state).toBe('failed');
    expect(failed.value.failureReason).toBe('provider-timeout');
    expect(chapterAvailability({ hasOriginalAudio: true, hasTextSource: false, window: failed.value })).toMatchObject({
      originalAudioPlayable: true,
      failureReason: 'provider-timeout',
    });
    const partialAvail = chapterAvailability({
      hasOriginalAudio: true,
      hasTextSource: false,
      window: { ...failed.value, state: 'partial' },
    });
    expect(partialAvail.failureReason).toBe('provider-timeout');
    const withRange = recordCompletedRange(resumed.value, { ...range, end: 2 });
    expect(withRange.ok).toBe(true);
    if (!withRange.ok) return;
    expect(withRange.value.completedRanges).toEqual([{ ...range, end: 2 }]);
    // overlapping completed ranges rejected by validator
    const overlap = recordCompletedRange(withRange.value, { ...range, start: 1, end: 3 });
    expect(overlap.ok).toBe(false);
    const cancelled = cancelWindow(withRange.value);
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.value.state).toBe('cancelled');
    expect(cancelled.value.stages[0]?.status).toBe('cancelled');
    expect(cancelWindow(cancelled.value).ok).toBe(false);
    expect(resumeWindow(cancelled.value).ok).toBe(false);
    expect(startWindow(cancelled.value).ok).toBe(false);
  });

  it('validator rejects inconsistent windows and stage units', () => {
    const w = open();
    if (!w.ok) throw Error('open');
    expect(validateProcessingWindow({ ...w.value, state: 'complete' }).ok).toBe(false);
    expect(
      validateProcessingWindow({
        ...w.value,
        state: 'queued',
        stages: [{ ...w.value.stages[0]!, status: 'done', doneUnits: 2, totalUnits: 2 }],
      }).ok,
    ).toBe(false);
    expect(
      validateProcessingWindow({
        ...w.value,
        state: 'failed',
        stages: w.value.stages,
      }).ok,
    ).toBe(false); // missing top failureReason
    expect(
      validateProcessingWindow({
        ...w.value,
        state: 'failed',
        failureReason: 'x',
        stages: [{ ...w.value.stages[0]!, status: 'failed', doneUnits: 0, totalUnits: 2, failure: 'x' }],
      }).ok,
    ).toBe(true);
  });

  const artifact = (patch: Partial<ProcessingArtifact> = {}): ProcessingArtifact => ({
    id: 'a-translation-1',
    version: 'v1',
    kind: 'translation',
    contentVersionId: CV,
    range: { contentVersionId: CV, start: 0, end: 2 },
    language: 'zh-Hans',
    sourceRefs: inputRefs,
    dependencies: [],
    serviceProfile: { id: 'svc-free', version: 'v1' },
    processingProfile: { id: 'proc-1', version: 'v1' },
    processorRef: 'free-mt-v1',
    paramsVersion: '1',
    fingerprint: 'key-1',
    state: 'ready',
    lineage: { kind: 'translation', inputs: [{ assetId: 'raw-audio', assetVersion: 'v1' }], processorRef: 'free-mt-v1', paramsVersion: '1' },
    ...patch,
  });

  it('publishes results atomically and rejects late or mismatched task results', () => {
    expect(validateProcessingArtifact(artifact()).ok).toBe(true);
    const w0 = open();
    if (!w0.ok) throw Error('open');
    const w1 = startWindow(w0.value);
    if (!w1.ok) throw Error('start');
    const result = {
      taskId: 'win-1',
      windowId: 'win-1',
      windowVersion: w1.value.version,
      inputRefs,
      processingProfile: { id: 'proc-1', version: 'v1' },
      range: { ...range, end: 2 },
      artifacts: [artifact()],
    };
    const accepted = acceptProcessingResult(w1.value, result);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value.window.completedRanges).toEqual([{ ...range, end: 2 }]);
    expect(accepted.value.published[0]?.state).toBe('ready');
    // old version callback cannot overwrite the newer window
    const late = acceptProcessingResult(accepted.value.window, result);
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe('STALE_RESULT');
    const staleTask = acceptProcessingResult(accepted.value.window, {
      ...result,
      windowVersion: accepted.value.window.version,
      taskId: 'old-task',
      windowId: 'old-task',
    });
    expect(staleTask.ok).toBe(false);
    if (!staleTask.ok) expect(staleTask.error.code).toBe('STALE_TASK');
    const staleInput = acceptProcessingResult(accepted.value.window, {
      ...result,
      windowVersion: accepted.value.window.version,
      inputRefs: [{ ...inputRefs[0]!, digest: hash('f') }],
    });
    expect(staleInput.ok).toBe(false);
    if (!staleInput.ok) expect(staleInput.error.code).toBe('INPUT_VERSION_CHANGED');
    const staleProfile = acceptProcessingResult(accepted.value.window, {
      ...result,
      windowVersion: accepted.value.window.version,
      processingProfile: { id: 'proc-1', version: 'v2' },
    });
    expect(staleProfile.ok).toBe(false);
    if (!staleProfile.ok) expect(staleProfile.error.code).toBe('PROFILE_VERSION_CHANGED');
    const badArtifact = acceptProcessingResult(accepted.value.window, {
      ...result,
      windowVersion: accepted.value.window.version,
      artifacts: [artifact({ range: { contentVersionId: CV, start: 0, end: 4 } })],
    });
    expect(badArtifact.ok).toBe(false);
    if (!badArtifact.ok) expect(badArtifact.error.code).toBe('ARTIFACT_RANGE_MISMATCH');
  });

  it('reuses cached artifacts only for identical keys and invalidates only dependent artifacts', () => {
    const baseInput = {
      kind: 'translation' as const,
      inputs: [{ ref: 'asr-en', version: 'v1', range }],
      range,
      languagePair: { source: 'en', target: 'zh-Hans' },
      algorithm: 'sentence-mt',
      processorRef: 'free-mt-v1',
      paramsVersion: '1',
      modelRef: 'm1',
      processingProfile: { id: 'proc-1', version: 'v1' },
    };
    const k1 = reuseKey(baseInput);
    const k2 = reuseKey({ ...baseInput, inputs: [...baseInput.inputs].reverse() });
    expect(k1.ok && k2.ok && k1.value === k2.value).toBe(true);
    const changedVoice = reuseKey({ ...baseInput, voiceRef: 'voice-b' });
    expect(changedVoice.ok && k1.ok && changedVoice.value !== k1.value).toBe(true);
    const withPlayback = reuseKey({ ...baseInput, rate: 1.5 } as unknown as typeof baseInput);
    expect(withPlayback.ok).toBe(false);
    if (!withPlayback.ok) expect(withPlayback.error.code).toBe('UNKNOWN_FIELD');

    const key = k1.ok ? k1.value : '';
    const artifacts: ProcessingArtifact[] = [
      artifact({ id: 'tr-1', range: { contentVersionId: CV, start: 0, end: 2 }, fingerprint: key }),
      artifact({
        id: 'tr-2',
        range: { contentVersionId: CV, start: 2, end: 4 },
        fingerprint: 'key-2',
      }),
      artifact({
        id: 'speech-1',
        kind: 'speech',
        range: { contentVersionId: CV, start: 0, end: 2 },
        dependencies: [{ artifactId: 'tr-1', artifactVersion: 'v1', fingerprint: key }],
        voiceRef: 'voice-a',
        fingerprint: 'key-tts-1',
      }),
      artifact({
        id: 'aux-1',
        kind: 'auxiliary',
        range: { contentVersionId: CV, start: 0, end: 2 },
        dependencies: [{ artifactId: 'tr-1', artifactVersion: 'v1', fingerprint: key }],
        fingerprint: 'key-aux-1',
      }),
      artifact({
        id: 'speech-2',
        kind: 'speech',
        range: { contentVersionId: CV, start: 2, end: 4 },
        dependencies: [{ artifactId: 'tr-2', artifactVersion: 'v1', fingerprint: 'key-2' }],
        voiceRef: 'voice-a',
        fingerprint: 'key-tts-2',
      }),
    ];
    expect(reuseArtifact(artifacts, key)?.id).toBe('tr-1');
    expect(reuseArtifact(artifacts, 'missing')).toBeUndefined();

    const playback = planInvalidation(artifacts, { kind: 'playback_profile' });
    expect(playback).toEqual({
      stale: [],
      preserved: artifacts.map((a) => ({ artifactId: a.id, artifactVersion: a.version, fingerprint: a.fingerprint })),
      automaticGenerationCalls: 0,
      reason: 'PLAYBACK_ONLY',
    });
    const edit = planInvalidation(artifacts, {
      kind: 'translation_edit',
      contentVersionId: CV,
      range: { contentVersionId: CV, start: 0, end: 2 },
    });
    expect(edit.stale.map((s) => s.artifactId).sort()).toEqual(['aux-1', 'speech-1', 'tr-1']);
    expect(edit.preserved.map((s) => s.artifactId).sort()).toEqual(['speech-2', 'tr-2']);
    expect(edit.automaticGenerationCalls).toBe(0);

    const voice = planInvalidation(artifacts, {
      kind: 'voice_change',
      contentVersionId: CV,
      fromVoiceRef: 'voice-a',
      toVoiceRef: 'voice-b',
    });
    expect(voice.stale.map((s) => s.artifactId).sort()).toEqual(['speech-1', 'speech-2']);
    expect(voice.preserved.map((s) => s.artifactId).sort()).toEqual(['aux-1', 'tr-1', 'tr-2']);

    const textRevision = planInvalidation(artifacts, {
      kind: 'text_revision',
      contentVersionId: CV,
      range: { contentVersionId: CV, start: 0, end: 2 },
    });
    expect(textRevision.stale.map((s) => s.artifactId).sort()).toEqual(['aux-1', 'speech-1', 'tr-1']);
    const prompt = planInvalidation(
      artifacts.map((a) => (a.id === 'tr-1' ? { ...a, promptRef: 'p1' } : a)),
      { kind: 'prompt_change', contentVersionId: CV, fromPromptRef: 'p1', toPromptRef: 'p2' },
    );
    expect(prompt.stale.map((s) => s.artifactId).sort()).toEqual(['aux-1', 'speech-1', 'tr-1']);
  });
});
