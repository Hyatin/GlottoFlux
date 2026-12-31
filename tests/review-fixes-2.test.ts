import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { validateProcessingWindow } from '@glottoflux/contracts';
import type { ExternalAuthorizationGrant, ProcessingArtifact, StageRequirement } from '@glottoflux/contracts';
import {
  BudgetLedger,
  RateLimitStore,
  acceptProcessingResult,
  advanceStage,
  chapterAvailability,
  myMemoryAdapter,
  openWindow,
  rateLimitKey,
  runDirectTranslation,
  startWindow,
  type DirectAdapter,
  type DirectResponse,
  type DirectTransport,
  type RunOptions,
} from '@glottoflux/application';

const sha = (s: string) => 'sha256:' + createHash('sha256').update(s).digest('hex');

const okBody = (translation: string) =>
  JSON.stringify({
    responseStatus: 200,
    quotaFinished: false,
    responseData: { translatedText: translation },
  });
const okResponse = (q: string): DirectResponse => ({
  status: 200,
  headers: {},
  body: okBody('译:' + q),
});
const adapter: DirectAdapter = {
  id: 'mock-free-v1',
  version: '2026-12-31',
  providerId: 'mock-free',
  endpointHost: 'api.example.org',
  unit: 'characters',
  maxSegmentBytes: 500,
  anonymousDailyLimit: 5000,
  buildRequest(segment, pair) {
    return {
      url: `https://api.example.org/get?q=${encodeURIComponent(segment)}&langpair=${encodeURIComponent(`${pair.source}|${pair.target}`)}`,
      method: 'GET',
      headers: { Accept: 'application/json' },
    };
  },
  parseResponse(response) {
    if (response.status !== 200)
      return { ok: false, error: { code: 'HTTP_STATUS', detail: String(response.status) } };
    const data = JSON.parse(response.body) as {
      responseStatus?: number;
      quotaFinished?: boolean;
      responseData?: { translatedText?: string };
    };
    if (data.quotaFinished === true || data.responseStatus !== 200)
      return { ok: false, error: { code: 'SERVICE_ERROR' } };
    const text = data.responseData?.translatedText;
    if (typeof text !== 'string' || !text.trim())
      return { ok: false, error: { code: 'EMPTY_TRANSLATION' } };
    return { ok: true, value: { translation: text } };
  },
};
const profile = {
  id: 'svc-free',
  version: 'v1',
  providerId: 'mock-free',
  cost: { kind: 'free_quota' as const, freeQuota: { amount: 5000, period: 'day' as const } },
  connection: 'client_direct' as const,
};
const grant = (expiresAtMs = 10_000): ExternalAuthorizationGrant => ({
  id: 'grant-1',
  version: 1,
  purpose: 'translation',
  serviceProfileId: 'svc-free',
  serviceProfileVersion: 'v1',
  providerId: 'mock-free',
  bookId: 'book-1',
  languages: [{ source: 'en', target: 'zh-Hans' }],
  fields: ['selected_passage'],
  bookRange: { contentVersionId: 'cv1', start: 0, end: 2 },
  expiresAtMs,
  revoked: false,
});
const segment = (text: string, id = 's0') => ({
  id,
  chapterId: 'ch1',
  range: { contentVersionId: 'cv1', start: 0, end: 2 },
  text,
});
function transportMock(handler: (q: string, call: number) => DirectResponse | Promise<DirectResponse>) {
  let calls = 0;
  const transport: DirectTransport = async (req) => {
    calls++;
    const q = new URL(req.url).searchParams.get('q') ?? '';
    return handler(q, calls);
  };
  return {
    transport,
    get calls() {
      return calls;
    },
  };
}
function options(transport: DirectTransport, patch: Partial<RunOptions> = {}): RunOptions {
  return {
    adapter,
    transport,
    profile,
    grant: grant(),
    contentVersionId: 'cv1',
    bookId: 'book-1',
    nowMs: () => 0,
    sleep: async () => {},
    ...patch,
  };
}

describe('RR01 multi-stage completion evidence', () => {
  const CV = 'cv1';
  const inputRefs = [{ assetId: 'raw-audio', assetVersion: 'v1', digest: sha('a') }];
  const range = { contentVersionId: CV, start: 0, end: 4 };
  const artifact = (patch: Partial<ProcessingArtifact> = {}): ProcessingArtifact => ({
    id: 'a-translation-1',
    version: 'v1',
    kind: 'translation',
    contentVersionId: CV,
    range: { contentVersionId: CV, start: 0, end: 4 },
    language: 'zh-Hans',
    sourceRefs: inputRefs,
    dependencies: [],
    serviceProfile: { id: 'svc-free', version: 'v1' },
    processingProfile: { id: 'proc-1', version: 'v1' },
    processorRef: 'free-mt-v1',
    paramsVersion: '1',
    fingerprint: 'key-translation',
    state: 'ready',
    lineage: {
      kind: 'translation',
      inputs: [{ assetId: 'raw-audio', assetVersion: 'v1' }],
      processorRef: 'free-mt-v1',
      paramsVersion: '1',
    },
    ...patch,
  });
  it('does not mark complete from stage counters plus a single translation artifact', () => {
    const opened = openWindow({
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
    if (!opened.ok) throw Error(opened.error.code);
    let w = opened.value;
    const started = startWindow(w);
    if (!started.ok) throw Error(started.error.code);
    w = started.value;
    for (const [stage, units] of [
      ['asr', 2],
      ['alignment', 1],
      ['translation', 2],
      ['synthesis', 2],
    ] as const) {
      const next = advanceStage(w, stage, units);
      if (!next.ok) throw Error(next.error.code);
      w = next.value;
    }
    const accepted = acceptProcessingResult(w, {
      taskId: 'win-1',
      windowId: 'win-1',
      windowVersion: w.version,
      inputRefs,
      processingProfile: { id: 'proc-1', version: 'v1' },
      range,
      artifacts: [artifact()],
    } as never);
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.value.window.state).not.toBe('complete');
  });
});

describe('RR02 replay of evicted budget operations', () => {
  it('blocks full reserve+settle replay of the first operation after 129 cycles and snapshot restore', () => {
    const limits = {
      bookLimitMinor: null,
      dayLimitMinor: null,
      monthLimitMinor: null,
      allowUnknownCost: true,
      allowPaid: false,
    };
    const ledger = new BudgetLedger(limits);
    for (let i = 0; i < 129; i++) {
      const r = ledger.reserve({ id: `r${i}`, estimate: { known: true, amountMinor: 1 } });
      expect(r.ok).toBe(true);
      expect(ledger.settle(`r${i}`, 1).ok).toBe(true);
    }
    expect(ledger.snapshot().bookSpentMinor).toBe(129);
    const restored = BudgetLedger.fromSnapshot(ledger.snapshot());
    const replayReserve = restored.reserve({ id: 'r0', estimate: { known: true, amountMinor: 1 } });
    const replaySettle = restored.settle('r0', 1);
    expect(replayReserve.ok).toBe(false);
    expect(replaySettle.ok).toBe(false);
    expect(restored.snapshot().bookSpentMinor).toBe(129);
  });
});

describe('RR03 reasonable duplicate translations', () => {
  it('allows different short source sentences to share the same translation', async () => {
    const translations: Record<string, string> = {
      'Thanks.': '谢谢。',
      'Thank you.': '谢谢。',
      'Good morning.': '早上好。',
    };
    const t = transportMock((q) => ({
      status: 200,
      headers: {},
      body: okBody(translations[q] ?? '译文。'),
    }));
    const segments = [
      segment('Thanks.', 's1'),
      segment('Thank you.', 's2'),
      segment('Good morning.', 's3'),
    ];
    const outcome = await runDirectTranslation(segments, options(t.transport));
    expect(outcome.error).toBeUndefined();
    expect(outcome.persisted).toBe(3);
    expect(outcome.task.results.s1).toMatchObject({ status: 'done', translation: '谢谢。' });
    expect(outcome.task.results.s2).toMatchObject({ status: 'done', translation: '谢谢。' });
    expect(outcome.task.results.s3).toMatchObject({ status: 'done', translation: '早上好。' });
  });
});

describe('RR04 authorization expiry during async guard', () => {
  it('performs synchronous final authorization check after async guard completes', async () => {
    let clock = 0;
    let guardCalls = 0;
    const t = transportMock((q) => okResponse(q));
    const outcome = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        grant: grant(500),
        nowMs: () => clock,
        authorize: async () => {
          guardCalls++;
          if (guardCalls === 2) clock = 1000;
          return { ok: true, value: undefined };
        },
      }),
    );
    expect(t.calls).toBe(0);
    expect(outcome.error?.code).toBe('GRANT_EXPIRED');
    expect(outcome.requests).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// RR01 extended: per-stage evidence, existing resources, partial ranges, old snapshots
// ---------------------------------------------------------------------------
describe('RR01 stage-specific evidence extended', () => {
  const CV = 'cv1';
  const inputRefs = [{ assetId: 'raw-audio', assetVersion: 'v1', digest: sha('a') }];
  const range = { contentVersionId: CV, start: 0, end: 4 };
  const languages = { source: 'en', target: 'zh-Hans', native: 'zh-Hans' };
  const defaultStages = [
    { stage: 'asr' as const, totalUnits: 2 },
    { stage: 'alignment' as const, totalUnits: 1 },
    { stage: 'translation' as const, totalUnits: 2 },
    { stage: 'synthesis' as const, totalUnits: 2 },
  ];
  const open = (
    opts: {
      range?: { contentVersionId: string; start: number; end: number };
      stages?: { stage: 'asr' | 'alignment' | 'translation' | 'synthesis' | 'auxiliary'; totalUnits: number }[];
      stageRequirements?: readonly StageRequirement[];
      withLanguages?: boolean;
    } = {},
  ) => {
    const opened = openWindow({
      id: 'win-1',
      contentVersionId: CV,
      chapterId: 'ch-1',
      range: opts.range ?? range,
      inputRefs,
      processingProfile: { id: 'proc-1', version: 'v1' },
      stages: opts.stages ?? defaultStages,
      ...(opts.withLanguages ? { languages } : {}),
      ...(opts.stageRequirements ? { stageRequirements: opts.stageRequirements } : {}),
    });
    if (!opened.ok) throw Error(opened.error.code);
    const started = startWindow(opened.value);
    if (!started.ok) throw Error(started.error.code);
    return started.value;
  };
  const advanceAll = (w: ReturnType<typeof open>) => {
    let out = w;
    for (const s of out.stages) {
      const next = advanceStage(out, s.stage, s.totalUnits);
      if (!next.ok) throw Error(next.error.code);
      out = next.value;
    }
    return out;
  };
  const artifact = (kind: ProcessingArtifact['kind'], patch: Partial<ProcessingArtifact> = {}): ProcessingArtifact => {
    const lineageKind =
      kind === 'transcript'
        ? 'asr'
        : kind === 'alignment'
          ? 'alignment'
          : kind === 'translation'
            ? 'translation'
            : kind === 'speech'
              ? 'synthesis'
              : 'auxiliary';
    return {
      id: `a-${kind}`,
      version: 'v1',
      kind,
      contentVersionId: CV,
      range: { ...range },
      language: kind === 'transcript' || kind === 'alignment' ? 'en' : 'zh-Hans',
      sourceRefs: inputRefs,
      dependencies: [],
      serviceProfile: { id: 'svc-free', version: 'v1' },
      processingProfile: { id: 'proc-1', version: 'v1' },
      processorRef: `${kind}-processor`,
      paramsVersion: '1',
      fingerprint: `key-${kind}`,
      state: 'ready',
      lineage: {
        kind: lineageKind,
        inputs: [{ assetId: 'raw-audio', assetVersion: 'v1' }],
        processorRef: `${kind}-processor`,
        paramsVersion: '1',
      },
      ...(kind === 'alignment' ? { alignmentState: 'trusted' as const } : {}),
      ...patch,
    } as ProcessingArtifact;
  };
  const result = (
    window: { version: string },
    artifacts: ProcessingArtifact[],
    patch: Record<string, unknown> = {},
  ) => ({
    taskId: 'win-1',
    windowId: 'win-1',
    windowVersion: window.version,
    inputRefs,
    processingProfile: { id: 'proc-1', version: 'v1' },
    range,
    artifacts,
    ...patch,
  });

  it('requires each required stage artifact even when every stage counter is done', () => {
    const w = advanceAll(open());
    // Missing alignment.
    const accepted = acceptProcessingResult(
      w,
      result(w, [artifact('transcript'), artifact('translation'), artifact('speech')]) as never,
    );
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value.window.state).toBe('partial');
    expect(accepted.value.window.verificationPending).toBe(true);
    expect(accepted.value.window.verifiedCoverage).toBeUndefined();
    expect(accepted.value.window.stageCoverage?.find((c) => c.stage === 'alignment')?.artifactRanges).toEqual([]);
    expect(accepted.value.window.stageCoverage?.find((c) => c.stage === 'translation')?.artifactRanges).toEqual([
      range,
    ]);
  });

  it('confirms only global intersection for partial TTS and handles disjoint complementary stages', () => {
    const w = advanceAll(open());
    const partialSpeech = artifact('speech', { range: { contentVersionId: CV, start: 0, end: 2 } });
    const accepted = acceptProcessingResult(
      w,
      result(w, [
        artifact('transcript'),
        artifact('alignment'),
        artifact('translation'),
        partialSpeech,
      ]) as never,
    );
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value.window.state).toBe('partial');
    expect(accepted.value.window.verifiedCoverage).toEqual([{ contentVersionId: CV, start: 0, end: 2 }]);
    expect(accepted.value.window.completedRanges).toEqual([range]);
    expect(accepted.value.window.stageCoverage?.find((c) => c.stage === 'synthesis')?.artifactRanges).toEqual([
      { contentVersionId: CV, start: 0, end: 2 },
    ]);

    // Complementary ranges across different stages do not prove any global range.
    const twoStages = open({ stages: [{ stage: 'asr', totalUnits: 1 }, { stage: 'translation', totalUnits: 1 }] });
    const transcriptPart = artifact('transcript', { range: { contentVersionId: CV, start: 0, end: 2 } });
    const first = acceptProcessingResult(
      twoStages,
      result(twoStages, [transcriptPart], { range: { contentVersionId: CV, start: 0, end: 2 } }) as never,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const translationPart = artifact('translation', {
      range: { contentVersionId: CV, start: 2, end: 4 },
    });
    const second = acceptProcessingResult(
      first.value.window,
      result(first.value.window, [translationPart], {
        range: { contentVersionId: CV, start: 2, end: 4 },
      }) as never,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.window.state).not.toBe('complete');
    expect(second.value.window.verifiedCoverage).toBeUndefined();
    expect(second.value.window.stageCoverage?.find((c) => c.stage === 'asr')?.artifactRanges).toEqual([
      { contentVersionId: CV, start: 0, end: 2 },
    ]);
    expect(second.value.window.stageCoverage?.find((c) => c.stage === 'translation')?.artifactRanges).toEqual([
      { contentVersionId: CV, start: 2, end: 4 },
    ]);
  });

  it('completes only when all required stages are truly evidenced; optional auxiliary may remain incomplete', () => {
    const w = open({
      withLanguages: true,
      stages: [...defaultStages, { stage: 'auxiliary', totalUnits: 1 }],
    });
    expect(w.state).toBe('running');
    const accepted = acceptProcessingResult(
      w,
      result(w, [
        artifact('transcript'),
        artifact('alignment'),
        artifact('translation'),
        artifact('speech'),
      ]) as never,
    );
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value.window.state).toBe('complete');
    expect(accepted.value.window.verifiedCoverage).toEqual([range]);
    expect(accepted.value.window.completedRanges).toEqual([range]);
    expect(accepted.value.window.verificationPending).toBeUndefined();
    expect(accepted.value.published).toHaveLength(4);
    expect(accepted.value.window.stageCoverage?.find((c) => c.stage === 'auxiliary')?.artifactRanges).toEqual([]);

    // Required stages cannot be skipped.
    const badReqs: StageRequirement[] = [
      { stage: 'asr', necessity: 'required', evidenceKinds: ['transcript'], skipped: true },
    ];
    const opened = openWindow({
      id: 'bad-skip',
      contentVersionId: CV,
      chapterId: 'ch-1',
      range,
      inputRefs,
      processingProfile: { id: 'proc-1', version: 'v1' },
      stages: [{ stage: 'asr', totalUnits: 1 }],
      stageRequirements: badReqs,
    });
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.error.code).toBe('CANNOT_SKIP_REQUIRED_STAGE');
  });

  it('accepts trusted existing audio, text, alignment and translation without regeneration', () => {
    const full = [range];
    const resource = inputRefs[0]!;
    const reqs = (translationExisting: boolean): StageRequirement[] => [
      {
        stage: 'asr',
        necessity: 'required',
        evidenceKinds: ['transcript'],
        satisfiedBy: [
          { resource, resourceKind: 'original_text', trust: 'trusted', evidenceRef: 'src-text', ranges: full },
        ],
      },
      {
        stage: 'alignment',
        necessity: 'required',
        evidenceKinds: ['alignment'],
        satisfiedBy: [
          { resource, resourceKind: 'existing_alignment', trust: 'user_confirmed', evidenceRef: 'align', ranges: full },
        ],
      },
      {
        stage: 'translation',
        necessity: 'required',
        evidenceKinds: ['translation'],
        ...(translationExisting
          ? {
              satisfiedBy: [
                {
                  resource,
                  resourceKind: 'existing_translation' as const,
                  trust: 'trusted' as const,
                  evidenceRef: 'existing-tr',
                  ranges: full,
                },
              ],
            }
          : {}),
      },
      {
        stage: 'synthesis',
        necessity: 'required',
        evidenceKinds: ['speech'],
        satisfiedBy: [
          { resource, resourceKind: 'original_audio', trust: 'trusted', evidenceRef: 'orig-audio', ranges: full },
        ],
      },
    ];
    const withoutTranslation = open({ withLanguages: true, stageRequirements: reqs(false) });
    expect(withoutTranslation.state).toBe('running');
    const availability = chapterAvailability({
      hasOriginalAudio: false,
      hasTextSource: false,
      window: withoutTranslation,
    });
    expect(availability).toEqual({
      originalAudioPlayable: true,
      transcriptReady: true,
      alignmentTrusted: true,
      translationReadable: false,
      speechPlayable: true,
    });
    const accepted = acceptProcessingResult(
      withoutTranslation,
      result(withoutTranslation, [artifact('translation')]) as never,
    );
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value.window.state).toBe('complete');
    expect(accepted.value.window.verifiedCoverage).toEqual([range]);
    expect(accepted.value.published.map((a) => a.kind)).toEqual(['translation']);

    // All required stages satisfied by verified existing resources: complete without artifacts.
    const allExisting = openWindow({
      id: 'win-1',
      contentVersionId: CV,
      chapterId: 'ch-1',
      range,
      inputRefs,
      processingProfile: { id: 'proc-1', version: 'v1' },
      stages: defaultStages,
      languages,
      stageRequirements: reqs(true),
    });
    expect(allExisting.ok).toBe(true);
    if (allExisting.ok) {
      expect(allExisting.value.state).toBe('complete');
      expect(allExisting.value.verifiedCoverage).toEqual([range]);
      expect(
        chapterAvailability({ hasOriginalAudio: false, hasTextSource: false, window: allExisting.value }),
      ).toEqual({
        originalAudioPlayable: true,
        transcriptReady: true,
        alignmentTrusted: true,
        translationReadable: true,
        speechPlayable: true,
      });
    }
    // Untrusted / mismatched existing resources are rejected.
    for (const [patch, code] of [
      [
        {
          satisfiedBy: [
            { resource, resourceKind: 'original_text', trust: 'approximate', evidenceRef: 'e', ranges: full },
          ],
        },
        'UNTRUSTED_RESOURCE_SATISFACTION',
      ],
      [
        {
          satisfiedBy: [
            {
              resource: { assetId: 'other', assetVersion: 'v1' },
              resourceKind: 'original_text',
              trust: 'trusted',
              evidenceRef: 'e',
              ranges: full,
            },
          ],
        },
        'SATISFACTION_RESOURCE_MISMATCH',
      ],
      [
        {
          satisfiedBy: [
            { resource, resourceKind: 'original_audio', trust: 'trusted', evidenceRef: 'e', ranges: full },
          ],
        },
        'INCOMPATIBLE_RESOURCE_SATISFACTION',
      ],
    ] as const) {
      const bad = openWindow({
        id: 'bad-resource',
        contentVersionId: CV,
        chapterId: 'ch-1',
        range,
        inputRefs,
        processingProfile: { id: 'proc-1', version: 'v1' },
        stages: [{ stage: 'asr', totalUnits: 1 }],
        stageRequirements: [
          {
            stage: 'asr',
            necessity: 'required',
            evidenceKinds: ['transcript'],
            ...(patch as unknown as Record<string, unknown>),
          } as unknown as StageRequirement,
        ],
      });
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.error.code).toBe(code);
    }
  });

  it('restores legacy snapshot windows without trusting old verifiedCoverage', () => {
    const w = advanceAll(open());
    const {
      stageRequirements: _r,
      stageCoverage: _c,
      verifiedCoverage: _v,
      verificationPending: _p,
      ...legacyFields
    } = w;
    void _r;
    void _c;
    void _v;
    void _p;
    const legacy = {
      ...legacyFields,
      state: 'running' as const,
      stages: w.stages.map((s, i) => (i === 0 ? { ...s, status: 'running' as const, doneUnits: 0 } : s)),
      verifiedCoverage: [range],
    };
    const restored = JSON.parse(JSON.stringify(legacy)) as typeof legacy;
    expect(validateProcessingWindow(restored).ok).toBe(true);
    const accepted = acceptProcessingResult(
      restored as never,
      result(restored, [
        artifact('transcript'),
        artifact('alignment'),
        artifact('translation'),
        artifact('speech'),
      ]) as never,
    );
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.value.window.state).toBe('complete');
      expect(accepted.value.window.verifiedCoverage).toEqual([range]);
    }
    // Legacy "complete" without stage evidence is not accepted as verified.
    expect(validateProcessingWindow({ ...legacy, state: 'complete' } as never).ok).toBe(false);
  });

  it('keeps partial production results playable before completion', () => {
    const w = open();
    const partialTranslation = artifact('translation', {
      range: { contentVersionId: CV, start: 0, end: 2 },
    });
    const accepted = acceptProcessingResult(
      w,
      result(w, [partialTranslation], { range: { contentVersionId: CV, start: 0, end: 2 } }) as never,
    );
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value.window.state).not.toBe('complete');
    const availability = chapterAvailability({
      hasOriginalAudio: true,
      hasTextSource: false,
      window: accepted.value.window,
    });
    expect(availability).toEqual({
      originalAudioPlayable: true,
      transcriptReady: false,
      alignmentTrusted: false,
      translationReadable: true,
      speechPlayable: false,
    });
  });
});

// ---------------------------------------------------------------------------
// RR02 extended: bounded idempotency, replay, scopes, out-of-order, corruption
// ---------------------------------------------------------------------------
describe('RR02 extended budget idempotency', () => {
  const openLimits = {
    bookLimitMinor: null,
    dayLimitMinor: null,
    monthLimitMinor: null,
    allowUnknownCost: true,
    allowPaid: false,
  };
  it('blocks replay after 10k/100k operations and keeps snapshot scale bounded', () => {
    const ledger = new BudgetLedger(openLimits);
    for (let i = 0; i < 10_000; i++) {
      expect(ledger.reserve({ id: `r${i}`, estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
      expect(ledger.settle(`r${i}`, 1).ok).toBe(true);
    }
    const snap10k = ledger.snapshot();
    expect(snap10k.bookSpentMinor).toBe(10_000);
    expect(snap10k.reservations.length).toBeLessThanOrEqual(128);
    expect(snap10k.watermarks).toHaveLength(1);
    const restored10k = BudgetLedger.fromSnapshot(snap10k);
    expect(restored10k.reserve({ id: 'r0', estimate: { known: true, amountMinor: 1 } }).ok).toBe(false);
    expect(restored10k.settle('r0', 1).ok).toBe(false);
    expect(restored10k.snapshot().bookSpentMinor).toBe(10_000);
    expect(JSON.stringify(snap10k).length).toBeLessThan(200_000);
    for (let i = 10_000; i < 100_000; i++) {
      expect(ledger.reserve({ id: `r${i}`, estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
      expect(ledger.settle(`r${i}`, 1).ok).toBe(true);
    }
    const snap100k = ledger.snapshot();
    expect(snap100k.bookSpentMinor).toBe(100_000);
    expect(snap100k.reservations.length).toBeLessThanOrEqual(128);
    expect(snap100k.watermarks).toHaveLength(1);
    expect(JSON.stringify(snap100k).length).toBeLessThan(200_000);
    const restored100k = BudgetLedger.fromSnapshot(snap100k);
    expect(restored100k.reserve({ id: 'r0', estimate: { known: true, amountMinor: 1 } }).ok).toBe(false);
    expect(restored100k.settle('r0', 1).ok).toBe(false);
    expect(restored100k.snapshot().bookSpentMinor).toBe(100_000);
  });

  it('preserves replay protection across day/month rollover and snapshot restore', () => {
    const ledger = new BudgetLedger(
      { bookLimitMinor: 1000, dayLimitMinor: 1000, monthLimitMinor: 1000, allowUnknownCost: true, allowPaid: false },
      { maxReceipts: 2 },
    );
    for (let i = 0; i < 5; i++) {
      expect(ledger.reserve({ id: `r${i}`, estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
      expect(ledger.settle(`r${i}`, 1).ok).toBe(true);
    }
    expect(ledger.snapshot().reservations.some((r) => r.id === 'r0')).toBe(false);
    ledger.rollover('day');
    const restored = BudgetLedger.fromSnapshot(ledger.snapshot());
    expect(restored.reserve({ id: 'r0', estimate: { known: true, amountMinor: 1 } }).ok).toBe(false);
    restored.rollover('month');
    const snapshot2 = restored.snapshot();
    const restored2 = BudgetLedger.fromSnapshot(snapshot2);
    expect(restored2.reserve({ id: 'r0', estimate: { known: true, amountMinor: 1 } }).ok).toBe(false);
    expect(restored2.snapshot().bookSpentMinor).toBe(5);
    expect(restored2.snapshot().daySpentMinor).toBe(0);
    expect(restored2.snapshot().monthSpentMinor).toBe(0);
  });

  it('handles concurrent reservations, out-of-order settlement and bounded out-of-order window', () => {
    const ledger = new BudgetLedger(openLimits, { maxOutOfOrder: 4 });
    const operation = (seq: number, issuer = 'actor') => ({
      issuer,
      scope: 'book-1',
      sequence: seq,
    });
    const results = Array.from({ length: 4 }, (_, seq) =>
      ledger.reserve({
        id: `op-${seq}`,
        operation: operation(seq),
        estimate: { known: true, amountMinor: 1 },
      }),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(ledger.heldMinor()).toBe(4);
    // Out-of-order settlement: highest settles first; watermark only advances once lower settled.
    expect(ledger.settle('op-3', 1).ok).toBe(true);
    let wm = ledger.snapshot().watermarks.find((w) => w.key === 'o:actor\u0000book-1')!;
    expect(wm.watermark).toBe(-1);
    expect(wm.window).toEqual(
      expect.arrayContaining([
        { sequence: 0, state: 'held' },
        { sequence: 1, state: 'held' },
        { sequence: 2, state: 'held' },
        { sequence: 3, state: 'done' },
      ]),
    );
    for (const seq of [2, 1, 0]) expect(ledger.settle(`op-${seq}`, 1).ok).toBe(true);
    wm = ledger.snapshot().watermarks.find((w) => w.key === 'o:actor\u0000book-1')!;
    expect(wm.watermark).toBe(3);
    expect(wm.window).toEqual([]);
    expect(ledger.snapshot().bookSpentMinor).toBe(4);
    // Window full / out-of-window requests are safely blocked.
    const tiny = new BudgetLedger(openLimits, { maxOutOfOrder: 2 });
    expect(tiny.reserve({ id: 't0', operation: operation(0), estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
    expect(tiny.reserve({ id: 't1', operation: operation(1), estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
    const tooFar = tiny.reserve({ id: 't2', operation: operation(2), estimate: { known: true, amountMinor: 1 } });
    expect(tooFar.ok).toBe(false);
    if (!tooFar.ok) expect(tooFar.error.code).toBe('OPERATION_OUT_OF_WINDOW');
    expect(tiny.settle('t0', 1).ok).toBe(true);
    expect(tiny.reserve({ id: 't2', operation: operation(2), estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
  });

  it('keeps duplicate billing local-safe and treats unknown external cost as requiring actual settlement', () => {
    const ledger = new BudgetLedger(openLimits);
    const op = { issuer: 'actor', scope: 'book', sequence: 0 };
    expect(ledger.reserve({ id: 'dup', operation: op, estimate: { known: true, amountMinor: 5 } }).ok).toBe(true);
    expect(ledger.reserve({ id: 'dup', operation: op, estimate: { known: true, amountMinor: 5 } })).toEqual({
      ok: true,
      value: { reservationId: 'dup', duplicate: true },
    });
    expect(ledger.heldMinor()).toBe(5);
    expect(ledger.settle('dup', 5)).toEqual({ ok: true, value: { spentMinor: 5 } });
    expect(ledger.settle('dup', 5).ok).toBe(false);
    expect(ledger.snapshot().bookSpentMinor).toBe(5);
    // Unknown cost is never treated as zero: settle without actual is rejected.
    expect(
      ledger.reserve({ id: 'unk', operation: { ...op, sequence: 1 }, estimate: { known: false } }).ok,
    ).toBe(true);
    const unknownZero = ledger.settle('unk', null);
    expect(unknownZero.ok).toBe(false);
    if (!unknownZero.ok) expect(unknownZero.error.code).toBe('UNKNOWN_COST_REQUIRES_ACTUAL');
    expect(ledger.snapshot().bookSpentMinor).toBe(5);
    expect(ledger.snapshot().reservations.some((r) => r.id === 'unk' && r.state === 'held')).toBe(true);
    const restored = BudgetLedger.fromSnapshot(ledger.snapshot());
    expect(restored.settle('unk', 7)).toEqual({ ok: true, value: { spentMinor: 7 } });
    expect(restored.snapshot().bookSpentMinor).toBe(12);
  });

  it('isolates same operation numbers across different scopes and rejects corrupted watermarks', () => {
    const ledger = new BudgetLedger(openLimits, { maxReceipts: 0 });
    const op = (issuer: string, scope: string, sequence = 0) => ({ issuer, scope, sequence });
    expect(
      ledger.reserve({ id: 'a0', operation: op('task-a', 'book-1'), estimate: { known: true, amountMinor: 1 } }).ok,
    ).toBe(true);
    expect(
      ledger.reserve({ id: 'b0', operation: op('task-b', 'book-1'), estimate: { known: true, amountMinor: 1 } }).ok,
    ).toBe(true);
    expect(ledger.settle('a0', 1).ok).toBe(true);
    expect(ledger.settle('b0', 1).ok).toBe(true);
    expect(ledger.snapshot().bookSpentMinor).toBe(2);
    expect(ledger.snapshot().watermarks).toHaveLength(2);
    const restored = BudgetLedger.fromSnapshot(ledger.snapshot());
    expect(
      restored.reserve({ id: 'a0', operation: op('task-a', 'book-1'), estimate: { known: true, amountMinor: 1 } }).ok,
    ).toBe(false);
    expect(
      restored.reserve({ id: 'b0', operation: op('task-b', 'book-1'), estimate: { known: true, amountMinor: 1 } }).ok,
    ).toBe(false);
    expect(restored.snapshot().bookSpentMinor).toBe(2);

    // Corrupted watermark snapshots are rejected.
    const base = new BudgetLedger(openLimits, { maxReceipts: 2, maxOutOfOrder: 4 });
    expect(base.reserve({ id: 'h1', operation: op('actor', 'scope', 1), estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
    expect(base.reserve({ id: 'h2', operation: op('actor', 'scope', 2), estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
    expect(base.settle('h1', 1).ok).toBe(true);
    while (base.reserve({ id: `h2x${base.snapshot().bookSpentMinor}`, operation: op('actor', 'scope', 2), estimate: { known: true, amountMinor: 1 } }).ok) {
      break;
    }
    const snap = base.snapshot();
    const wm = snap.watermarks[0]!;
    const corruptions: unknown[] = [
      { ...snap, watermarks: 'bad' },
      { ...snap, watermarks: [wm, wm] },
      { ...snap, watermarks: [{ ...wm, watermark: -2 }] },
      { ...snap, watermarks: [{ ...wm, watermark: 1.5 }] },
      { ...snap, watermarks: [{ ...wm, watermark: '0' }] },
      { ...snap, watermarks: [{ ...wm, window: 'bad' }] },
      { ...snap, watermarks: [{ ...wm, window: Array.from({ length: 5 }, (_, i) => ({ sequence: 10 + i, state: 'held' })) }] },
      { ...snap, watermarks: [{ ...wm, watermark: 2, window: [{ sequence: 2, state: 'done' }] }] },
      { ...snap, watermarks: [{ ...wm, window: [{ sequence: 1, state: 'pending' }] }] },
      { ...snap, watermarks: [{ ...wm, window: [{ sequence: 1, state: 'done' }, { sequence: 1, state: 'held' }] }] },
      { ...snap, watermarks: [{ ...wm, extra: true }] },
      { ...snap, watermarks: [{ ...wm, window: [{ sequence: 1, state: 'held', extra: 1 }] }] },
      { ...snap, watermarks: [] },
      { ...snap, watermarks: [{ ...wm, window: [] }] },
    ];
    for (const bad of corruptions)
      expect(() => BudgetLedger.fromSnapshot(bad as never, { maxReceipts: 2, maxOutOfOrder: 4 })).toThrow();
    // Legacy shape without watermarks and without operation fields remains restorable.
    const legacySnap = {
      ...snap,
      watermarks: undefined,
      reservations: snap.reservations.map(({ operationKey: _k, sequence: _s, ...rest }) => {
        void _k;
        void _s;
        return rest;
      }),
    };
    expect(() => BudgetLedger.fromSnapshot(legacySnap as never, { maxReceipts: 2, maxOutOfOrder: 4 })).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// RR03 extended: reasonable duplicates vs suspicious repeated output
// ---------------------------------------------------------------------------
describe('RR03 duplicate translation quality handling', () => {
  const makeTransport = (map: Record<string, string>, fallback = '译文。') => {
    const t = transportMock((q, call) => ({
      status: 200,
      headers: {},
      body: okBody(map[q] ?? fallback + call),
    }));
    return t;
  };
  const run = async (texts: string[], map: Record<string, string>, fallback?: string) => {
    const t = makeTransport(map, fallback);
    const segments = texts.map((text, i) => segment(text, `s${i}`));
    return runDirectTranslation(segments, options(t.transport));
  };
  it('allows reasonable duplicates: short phrases, names/abbreviations, dialogue and titles', async () => {
    const cases: [string[], Record<string, string>][] = [
      [['Thanks.', 'Thank you.'], { 'Thanks.': '谢谢。', 'Thank you.': '谢谢。' }],
      [['Yes.', 'Yeah.'], { 'Yes.': '是的。', 'Yeah.': '是的。' }],
      [['Okay.', 'All right.'], { 'Okay.': '好的。', 'All right.': '好的。' }],
      [
        ['Dr. Smith arrived.', 'Doctor Smith arrived.'],
        { 'Dr. Smith arrived.': '史密斯医生到了。', 'Doctor Smith arrived.': '史密斯医生到了。' },
      ],
      [['"Wait!"', '“Wait,”'], { '"Wait!"': '“等等！”', '“Wait,”': '“等等。”' }],
      [
        ['Chapter One', 'Chapter 1', 'CHAPTER I'],
        { 'Chapter One': '第一章', 'Chapter 1': '第一章', 'CHAPTER I': '第一章' },
      ],
    ];
    for (const [texts, map] of cases) {
      const outcome = await run(texts, map);
      expect(outcome.error).toBeUndefined();
      expect(outcome.persisted).toBe(texts.length);
      for (const s of outcome.task.results ? Object.values(outcome.task.results) : [])
        expect(s.status).toBe('done');
    }
  });

  it('marks suspicious repeats and safely pauses on a large consecutive burst', async () => {
    const texts = Array.from(
      { length: 8 },
      (_, i) => `Unrelated sentence number ${i + 1} describes a different quiet harbor event.`,
    );
    const same = '这是一个非常可疑且不断重复的异常译文内容用于测试连续大量无关句子返回相同内容的场景。';
    const t = transportMock(() => ({ status: 200, headers: {}, body: okBody(same) }));
    const outcome = await runDirectTranslation(
      texts.map((text, i) => segment(text, `s${i}`)),
      options(t.transport),
    );
    expect(outcome.error?.code).toBe('REPEATED_OUTPUT_REVIEW');
    expect(outcome.task.blocked).toBe('REVIEW');
    expect(outcome.persisted).toBe(6); // threshold 5 consecutive repeats, plus the first occurrence
    expect(t.calls).toBe(6);
    expect(outcome.task.results.s0?.status).toBe('done');
    expect(outcome.task.results.s5).toMatchObject({
      status: 'done',
      assessment: 'needs_review',
    });
    expect(outcome.task.results.s5?.flags).toEqual(
      expect.arrayContaining(['REPEATED_OUTPUT', 'REPEATED_OUTPUT_BURST']),
    );
    expect(outcome.task.results.s6?.status).toBe('pending');
    expect(outcome.needsReview).toBeGreaterThan(0);
    // Resume without acknowledgement stays safely paused; explicit acknowledgement continues.
    const noAck = transportMock(() => ({ status: 200, headers: {}, body: okBody(same) }));
    const pausedAgain = await runDirectTranslation(
      texts.map((text, i) => segment(text, `s${i}`)),
      options(noAck.transport),
      outcome.task,
    );
    expect(noAck.calls).toBe(0);
    expect(pausedAgain.error?.code).toBe('REPEATED_OUTPUT_REVIEW');
    const ack = transportMock(() => ({ status: 200, headers: {}, body: okBody(same) }));
    const continued = await runDirectTranslation(
      texts.map((text, i) => segment(text, `s${i}`)),
      options(ack.transport, { acknowledgeRepeatedOutput: true }),
      outcome.task,
    );
    expect(ack.calls).toBe(2);
    expect(continued.error).toBeUndefined();
    expect(continued.task.results.s7?.status).toBe('done');
  });

  it('still rejects provider quota, blank and malformed responses', async () => {
    const memProfile = { ...profile, providerId: 'mymemory' };
    const memGrant: ExternalAuthorizationGrant = {
      ...grant(),
      serviceProfileId: 'svc-free',
      serviceProfileVersion: 'v1',
      providerId: 'mymemory',
    };
    const memOptions = (body: string, status = 200): RunOptions =>
      options(
        async () => ({ status, headers: {}, body }),
        { adapter: myMemoryAdapter, profile: memProfile, grant: memGrant },
      );
    const quota = await runDirectTranslation(
      [segment('The rain stopped.')],
      memOptions(JSON.stringify({ responseStatus: 200, quotaFinished: true, responseData: {} })),
    );
    expect(quota.error?.code).toBe('QUOTA_EXHAUSTED');
    const blank = await runDirectTranslation(
      [segment('The rain stopped.')],
      memOptions(JSON.stringify({ responseStatus: 200, quotaFinished: false, responseData: { translatedText: '  ' } })),
    );
    expect(blank.error?.code).toBe('EMPTY_TRANSLATION');
    const malformed = await runDirectTranslation(
      [segment('The rain stopped.')],
      memOptions('not-json'),
    );
    expect(malformed.error?.code).toBe('INVALID_JSON');
  });
});

// ---------------------------------------------------------------------------
// RR04 extended: final synchronous checks after async guard, side-effect hook
// ---------------------------------------------------------------------------
describe('RR04 final synchronous verification and side-effect isolation', () => {
  it('stops before transport when authorization or realtime state changes during async guard', async () => {
    const scenarios: Array<{
      name: string;
      patch: () => { options: Partial<RunOptions>; cleanup?: () => void };
      code: string;
    }> = [
      {
        name: 'revoked',
        patch: () => {
          const g = { ...grant() };
          return {
            options: {
              grant: g,
              authorize: async () => {
                (g as { revoked: boolean }).revoked = true;
                return { ok: true, value: undefined };
              },
            },
          };
        },
        code: 'GRANT_REVOKED',
      },
      {
        name: 'local mode',
        patch: () => {
          let local = false;
          return {
            options: {
              localOnly: () => local,
              authorize: async () => {
                local = true;
                return { ok: true, value: undefined };
              },
            },
          };
        },
        code: 'LOCAL_MODE',
      },
      {
        name: 'service disabled',
        patch: () => {
          let enabled = true;
          return {
            options: {
              serviceEnabled: () => enabled,
              authorize: async () => {
                enabled = false;
                return { ok: true, value: undefined };
              },
            },
          };
        },
        code: 'SERVICE_DISABLED',
      },
      {
        name: 'profile config change',
        patch: () => {
          const p = { ...profile };
          return {
            options: {
              profile: p,
              authorize: async () => {
                (p as { version: string }).version = 'v2';
                return { ok: true, value: undefined };
              },
            },
          };
        },
        code: 'SERVICE_MISMATCH',
      },
      {
        name: 'adapter identity change',
        patch: () => {
          const a = { ...adapter };
          return {
            options: {
              adapter: a,
              authorize: async () => {
                (a as { version: string }).version = 'changed';
                return { ok: true, value: undefined };
              },
            },
          };
        },
        code: 'SERVICE_MISMATCH',
      },
      {
        name: 'grant version change',
        patch: () => {
          const g = { ...grant() };
          return {
            options: {
              grant: g,
              authorize: async () => {
                (g as { version: number }).version = 2;
                return { ok: true, value: undefined };
              },
            },
          };
        },
        code: 'GRANT_VERSION_MISMATCH',
      },
      {
        name: 'shared rate limit change',
        patch: () => {
          const store = new RateLimitStore();
          return {
            options: {
              rateLimitStore: store,
              authorize: async () => {
                store.record(rateLimitKey(profile.providerId, adapter), 60_000, 0);
                return { ok: true, value: undefined };
              },
            },
          };
        },
        code: 'RATE_LIMITED',
      },
    ];
    for (const scenario of scenarios) {
      const t = transportMock((q) => okResponse(q));
      const transformed = scenario.patch();
      const outcome = await runDirectTranslation(
        [segment('The rain stopped.')],
        options(t.transport, transformed.options),
      );
      expect(t.calls, scenario.name).toBe(0);
      expect(outcome.requests, scenario.name).toBe(0);
      expect(outcome.error?.code, scenario.name).toBe(scenario.code);
    }
    // Cancellation inside async guard.
    const controller = new AbortController();
    const t = transportMock((q) => okResponse(q));
    const cancelled = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        signal: controller.signal,
        authorize: async () => {
          controller.abort();
          return { ok: true, value: undefined };
        },
      }),
    );
    expect(t.calls).toBe(0);
    expect(cancelled.error?.code).toBe('CANCELLED');
  });

  it('executes pure authorization checks without duplicating side-effect budget reservation', async () => {
    let guardCalls = 0;
    let reservations = 0;
    const t = transportMock((q) => okResponse(q));
    const ok = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        authorize: async () => {
          guardCalls++;
          return { ok: true, value: undefined };
        },
        reserveBudget: () => {
          reservations++;
          return { ok: true, value: undefined };
        },
      }),
    );
    expect(ok.error).toBeUndefined();
    expect(t.calls).toBe(1);
    expect(guardCalls).toBe(2); // pure check before and after async wait
    expect(reservations).toBe(1); // side-effect hook once per actual send
    const t2 = transportMock((q) => okResponse(q));
    let reservations2 = 0;
    const denied = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t2.transport, {
        reserveBudget: () => {
          reservations2++;
          return { ok: false, error: { code: 'BUDGET_EXCEEDED' } };
        },
      }),
    );
    expect(t2.calls).toBe(0);
    expect(reservations2).toBe(1);
    expect(denied.error?.code).toBe('BUDGET_EXCEEDED');
  });

  it('marks unknown provider quota when a late response is discarded after cancellation', async () => {
    const controller = new AbortController();
    const t = transportMock((q) => {
      controller.abort();
      return okResponse(q);
    });
    const outcome = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, { signal: controller.signal }),
    );
    expect(outcome.error?.code).toBe('CANCELLED');
    expect(outcome.task.quotaUncertain).toBe(true);
    expect(outcome.persisted).toBe(0);
    expect(outcome.task.quotaUsed).toBe(0);
  });
});
