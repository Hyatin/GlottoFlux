import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { ExternalAuthorizationGrant, ProcessingArtifact } from '@glottoflux/contracts';
import {
  BudgetLedger,
  RateLimitStore,
  acceptProcessingResult,
  advanceStage,
  assessTranslation,
  myMemoryAdapter,
  openWindow,
  planInvalidation,
  recordCompletedRange,
  runDirectTranslation,
  startWindow,
  type DirectAdapter,
  type DirectResponse,
  type DirectTask,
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
  headers: { 'access-control-allow-origin': '*' },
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
const grant = (contentVersionId = 'cv1', expiresAtMs = 10_000): ExternalAuthorizationGrant => ({
  id: 'grant-1',
  version: 1,
  purpose: 'translation',
  serviceProfileId: 'svc-free',
  serviceProfileVersion: 'v1',
  providerId: 'mock-free',
  bookId: 'book-1',
  languages: [{ source: 'en', target: 'zh-Hans' }],
  fields: ['selected_passage'],
  bookRange: { contentVersionId, start: 0, end: 2 },
  expiresAtMs,
  revoked: false,
});
const segment = (text: string, contentVersionId = 'cv1') => ({
  id: 's0',
  chapterId: 'ch1',
  range: { contentVersionId, start: 0, end: 2 },
  text,
});
function transportMock(
  handler: (q: string, call: number) => DirectResponse | Promise<DirectResponse>,
) {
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

describe('review R01 translation resume identity', () => {
  it('R01 does not reuse a result when segment text changes but id stays', async () => {
    const t = transportMock((q) => okResponse(q));
    const first = await runDirectTranslation([segment('The rain stopped.')], options(t.transport));
    expect(first.error).toBeUndefined();
    expect(first.requests).toBe(1);
    const second = await runDirectTranslation(
      [segment('The wind turned west.')],
      options(t.transport),
      first.task,
    );
    expect(second.requests).toBe(1);
    expect(second.task.results['s0']?.translation).toBe('译:The wind turned west.');
  });

  it('R01 does not reuse a result when contentVersionId changes', async () => {
    const t = transportMock((q) => okResponse(q));
    const first = await runDirectTranslation(
      [segment('The rain stopped.', 'cv1')],
      options(t.transport, { grant: grant('cv1') }),
    );
    expect(first.requests).toBe(1);
    const second = await runDirectTranslation(
      [segment('The rain stopped.', 'cv2')],
      options(t.transport, {
        grant: grant('cv2'),
        contentVersionId: 'cv2',
      }),
      first.task,
    );
    expect(second.requests).toBe(1);
    expect(second.task.results['s0']?.translation).toBe('译:The rain stopped.');
  });
});

describe('review R02 authorization checks before every send', () => {
  it('R02 stops retry after authorization expires during Retry-After wait', async () => {
    let clock = 0;
    const t = transportMock((q, call) => {
      if (call === 1) return { status: 429, headers: { 'Retry-After': '1' }, body: '' };
      return okResponse(q);
    });
    const result = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        grant: grant('cv1', 500),
        nowMs: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      }),
    );
    expect(t.calls).toBe(1);
    expect(result.error?.code).toBe('GRANT_EXPIRED');
  });

  it('R02 re-checks revoked authorization after async beforeRequest', async () => {
    const mutableGrant = { ...grant() };
    const t = transportMock((q) => okResponse(q));
    const result = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        grant: mutableGrant,
        beforeRequest: async () => {
          (mutableGrant as { revoked: boolean }).revoked = true;
        },
      }),
    );
    expect(t.calls).toBe(0);
    expect(result.error?.code).toBe('GRANT_REVOKED');
  });
});

describe('review R03 saved rate-limit deadline on resume', () => {
  it('R03 refuses immediate resume before stored resumeAfterMs', async () => {
    const clock = 0;
    const limited = transportMock(() => ({
      status: 429,
      headers: { 'Retry-After': '60' },
      body: '',
    }));
    const first = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(limited.transport, {
        grant: grant('cv1', 1_000_000),
        nowMs: () => clock,
        maxRetries: 0,
      }),
    );
    expect(first.error?.code).toBe('RATE_LIMITED');
    expect(first.task.resumeAfterMs).toBe(60_000);
    const t = transportMock((q) => okResponse(q));
    const resumed = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        grant: grant('cv1', 1_000_000),
        nowMs: () => clock,
      }),
      first.task,
    );
    expect(t.calls).toBe(0);
    expect(resumed.error?.code).toBe('RATE_LIMITED');
    expect(resumed.task.resumeAfterMs).toBe(60_000);
  });
});

describe('review R04 processing result completeness', () => {
  const CV = 'cv1';
  const inputRefs = [{ assetId: 'raw-audio', assetVersion: 'v1', digest: sha('a') }];
  const range = { contentVersionId: CV, start: 0, end: 4 };
  const open = () => {
    const w = openWindow({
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
    if (!w.ok) throw Error(w.error.code);
    const s = startWindow(w.value);
    if (!s.ok) throw Error(s.error.code);
    return s.value;
  };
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
    lineage: {
      kind: 'translation',
      inputs: [{ assetId: 'raw-audio', assetVersion: 'v1' }],
      processorRef: 'free-mt-v1',
      paramsVersion: '1',
    },
    ...patch,
  });
  const result = (windowVersion: string, patch: Record<string, unknown> = {}) => ({
    taskId: 'win-1',
    windowId: 'win-1',
    windowVersion,
    inputRefs,
    processingProfile: { id: 'proc-1', version: 'v1' },
    range: { contentVersionId: CV, start: 0, end: 2 },
    artifacts: [artifact()],
    ...patch,
  });

  it('R04 rejects an empty artifact result', () => {
    const w = open();
    const accepted = acceptProcessingResult(w, result(w.version, { artifacts: [] }) as never);
    expect(accepted.ok).toBe(false);
  });

  it('R04 confirms only artifact-covered range for partial results', () => {
    const w = open();
    const partial = artifact({ range: { contentVersionId: CV, start: 0, end: 1 } });
    const accepted = acceptProcessingResult(w, result(w.version, { artifacts: [partial] }) as never);
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.value.window.completedRanges).toEqual([
        { contentVersionId: CV, start: 0, end: 1 },
      ]);
    }
  });
});

function pairTransport(outputFor: (target: string, q: string) => string) {
  let calls = 0;
  const seenPairs: string[] = [];
  const transport: DirectTransport = async (req) => {
    calls++;
    const url = new URL(req.url);
    const q = url.searchParams.get('q') ?? '';
    const langpair = url.searchParams.get('langpair') ?? '';
    seenPairs.push(langpair);
    const target = langpair.split('|')[1] ?? '';
    return { status: 200, headers: {}, body: okBody(outputFor(target, q)) };
  };
  return {
    transport,
    get calls() {
      return calls;
    },
    seenPairs,
  };
}

describe('review R01 extended identity and local invalidation', () => {
  it('reuses results only for identical task and per-segment input identity', async () => {
    const t = pairTransport((_target, q) => '译:' + q);
    const first = await runDirectTranslation([segment('The rain stopped.')], options(t.transport));
    expect(first.requests).toBe(1);
    const resumed = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport),
      first.task,
    );
    expect(resumed.requests).toBe(0);
    expect(resumed.skipped).toBe(1);
  });

  it('rejects identity changes: language, provider, config, context, book and duplicate ids', async () => {
    const seg = segment('The rain stopped.');
    // Language change (en->zh vs en->fr) must request again.
    const lt = pairTransport((target, q) => (target === 'zh-Hans' ? '雨停了。' : `La pluie ${q}`));
    const enZh = {
      ...grant(),
      languages: [{ source: 'en', target: 'zh-Hans' }],
    };
    const firstLang = await runDirectTranslation([seg], options(lt.transport, { grant: enZh }));
    expect(firstLang.requests).toBe(1);
    const enFr = { ...grant(), languages: [{ source: 'en', target: 'fr' }] };
    const secondLang = await runDirectTranslation(
      [seg],
      options(lt.transport, { grant: enFr }),
      firstLang.task,
    );
    expect(secondLang.requests).toBe(1);
    expect(secondLang.task.results.s0?.translation).not.toBe('雨停了。');
    expect(secondLang.task.key).not.toBe(firstLang.task.key);

    // Provider/service change with matching grant requests again.
    const t1 = transportMock((q) => okResponse(q));
    const p1 = await runDirectTranslation([seg], options(t1.transport));
    const otherProfile = {
      ...profile,
      id: 'svc-other',
      version: 'v2',
      providerId: 'other-free',
    };
    const otherAdapter: DirectAdapter = {
      ...adapter,
      id: 'other-free-v1',
      version: 'v1',
      providerId: 'other-free',
    };
    const otherGrant = {
      ...grant(),
      serviceProfileId: otherProfile.id,
      serviceProfileVersion: otherProfile.version,
      providerId: otherProfile.providerId,
    };
    const t2 = transportMock((q) => okResponse(q));
    const p2 = await runDirectTranslation(
      [seg],
      options(t2.transport, { profile: otherProfile, adapter: otherAdapter, grant: otherGrant }),
      p1.task,
    );
    expect(p2.requests).toBe(1);
    expect(p2.task.identity.providerId).toBe('other-free');
    // Switching provider without matching grant is rejected before any request.
    const tMismatch = transportMock((q) => okResponse(q));
    const mismatch = await runDirectTranslation(
      [seg],
      options(tMismatch.transport, { profile: otherProfile, adapter: otherAdapter }),
      p1.task,
    );
    expect(tMismatch.calls).toBe(0);
    expect(mismatch.error?.code).toBe('SERVICE_MISMATCH');

    // Configuration/context changes each change the task identity and request again.
    const baseCfg: Partial<RunOptions> = {
      modelRef: 'm1',
      paramsVersion: 'p1',
      promptRef: 'prompt-1',
      glossaryRef: 'glossary-1',
      contextRefs: ['ctx-a'],
      generationConfig: { style: 'plain' },
    };
    const ct = transportMock((q) => okResponse(q));
    const cfg0 = await runDirectTranslation([seg], options(ct.transport, baseCfg));
    expect(cfg0.requests).toBe(1);
    for (const patch of [
      { modelRef: 'm2' },
      { paramsVersion: 'p2' },
      { promptRef: 'prompt-2' },
      { glossaryRef: 'glossary-2' },
      { contextRefs: ['ctx-b'] },
      { contextRefs: ['ctx-a', 'ctx-b'] },
      { generationConfig: { style: 'formal' } },
    ] as const) {
      const before = ct.calls;
      const changed = await runDirectTranslation(
        [seg],
        options(ct.transport, { ...baseCfg, ...patch }),
        cfg0.task,
      );
      expect(changed.requests).toBe(1);
      expect(ct.calls - before).toBe(1);
      expect(changed.task.key).not.toBe(cfg0.task.key);
    }

    // Cross-book same segment id must not reuse.
    const bt = transportMock((q) => okResponse(q));
    const b1 = await runDirectTranslation(
      [seg],
      options(bt.transport, { bookId: 'book-1', grant: { ...grant(), bookId: 'book-1' } }),
    );
    const beforeB = bt.calls;
    const b2 = await runDirectTranslation(
      [seg],
      options(bt.transport, { bookId: 'book-2', grant: { ...grant(), bookId: 'book-2' } }),
      b1.task,
    );
    expect(b2.requests).toBe(1);
    expect(bt.calls - beforeB).toBe(1);
    expect(b2.task.identity.bookId).toBe('book-2');

    // Duplicate segment ids are rejected before any outbound request.
    const dt = transportMock((q) => okResponse(q));
    const dup = await runDirectTranslation(
      [segment('One.'), segment('Two.')],
      options(dt.transport),
    );
    expect(dt.calls).toBe(0);
    expect(dup.error?.code).toBe('DUPLICATE_SEGMENT_ID');
  });

  it('retains independent segment results across reorder and invalidates only the edited segment', async () => {
    const t = transportMock((q) => okResponse(q));
    const s0 = { id: 's0', chapterId: 'ch1', range: { contentVersionId: 'cv1', start: 0, end: 1 }, text: 'The rain stopped.' };
    const s1 = { id: 's1', chapterId: 'ch1', range: { contentVersionId: 'cv1', start: 1, end: 2 }, text: 'The wind turned west.' };
    const first = await runDirectTranslation([s0, s1], options(t.transport));
    expect(first.persisted).toBe(2);
    const beforeReorder = t.calls;
    const reordered = await runDirectTranslation([s1, s0], options(t.transport), first.task);
    expect(reordered.requests).toBe(0);
    expect(reordered.skipped).toBe(2);
    expect(t.calls - beforeReorder).toBe(0);
    expect(reordered.task.segments.map((s) => s.id)).toEqual(['s1', 's0']);
    expect(reordered.task.results.s0?.translation).toBe('译:The rain stopped.');
    expect(reordered.task.results.s1?.translation).toBe('译:The wind turned west.');
    // Change only s1 text: s0 stays cached, s1 is re-requested.
    const s1Edited = { ...s1, text: 'The wind turned east.' };
    const beforeEdit = t.calls;
    const edited = await runDirectTranslation([s0, s1Edited], options(t.transport), first.task);
    expect(edited.requests).toBe(1);
    expect(edited.skipped).toBe(1);
    expect(t.calls - beforeEdit).toBe(1);
    expect(edited.task.results.s0?.translation).toBe('译:The rain stopped.');
    expect(edited.task.results.s1?.translation).toBe('译:The wind turned east.');
  });

  it('rejects corrupted previous tasks without sending requests or reusing old results', async () => {
    const t = transportMock((q) => okResponse(q));
    const first = await runDirectTranslation([segment('The rain stopped.')], options(t.transport));
    expect(first.requests).toBe(1);
    const before = t.calls;
    const done = first.task.results.s0!;
    const corruptVariants: unknown[] = [
      {},
      { ...first.task, schemaVersion: 2 },
      { ...first.task, key: 'tampered' },
      { ...first.task, results: { ...first.task.results, s0: { ...done, inputKey: 'wrong' } } },
      { ...first.task, results: { ...first.task.results, s0: { ...done, translation: '  ' } } },
      { ...first.task, results: { ...first.task.results, extra: { status: 'pending', attempts: 0, inputKey: 'x' } } },
      { ...first.task, quotaUsed: -1 },
      { ...first.task, resumeAfterMs: -5 },
      { ...first.task, unknown: true },
    ];
    for (const bad of corruptVariants) {
      const r = await runDirectTranslation(
        [segment('The rain stopped.')],
        options(t.transport),
        bad as DirectTask,
      );
      expect(r.error?.code).toBe('CORRUPT_TASK');
      expect(r.requests).toBe(0);
      expect(r.task.blocked).toBe('CORRUPT');
      expect(r.task.results.s0?.status).toBe('pending');
      expect(r.task.results.s0?.translation).toBeUndefined();
    }
    expect(t.calls).toBe(before);
  });
});

describe('review R02 extended authorization checks before every send', () => {
  it('stops new requests for provider, purpose, range, local-mode, disabled-service and budget changes in async hooks', async () => {
    const seg = segment('The rain stopped.');
    const grantObj = () => ({ ...grant() });
    // provider changed during beforeRequest
    const g1 = grantObj();
    const t1 = transportMock((q) => okResponse(q));
    const r1 = await runDirectTranslation(
      [seg],
      options(t1.transport, {
        grant: g1,
        beforeRequest: async () => {
          (g1 as { providerId: string }).providerId = 'changed-provider';
        },
      }),
    );
    expect(t1.calls).toBe(0);
    expect(r1.error?.code).toBe('SERVICE_MISMATCH');
    // purpose changed
    const g2 = grantObj();
    const t2 = transportMock((q) => okResponse(q));
    const r2 = await runDirectTranslation(
      [seg],
      options(t2.transport, {
        grant: g2,
        beforeRequest: async () => {
          (g2 as { purpose: string }).purpose = 'asr';
        },
      }),
    );
    expect(t2.calls).toBe(0);
    expect(r2.error?.code).toBe('PURPOSE_NOT_AUTHORIZED');
    // authorized range narrowed
    const g3 = grantObj();
    const t3 = transportMock((q) => okResponse(q));
    const r3 = await runDirectTranslation(
      [seg],
      options(t3.transport, {
        grant: g3,
        beforeRequest: async () => {
          (g3 as { bookRange: { contentVersionId: string; start: number; end: number } }).bookRange = {
            contentVersionId: 'cv1',
            start: 0,
            end: 1,
          };
        },
      }),
    );
    expect(t3.calls).toBe(0);
    expect(r3.error?.code).toBe('RANGE_NOT_AUTHORIZED');
    // user switches to local mode
    let local = false;
    const t4 = transportMock((q) => okResponse(q));
    const r4 = await runDirectTranslation(
      [seg],
      options(t4.transport, {
        localOnly: () => local,
        beforeRequest: async () => {
          local = true;
        },
      }),
    );
    expect(t4.calls).toBe(0);
    expect(r4.error?.code).toBe('LOCAL_MODE');
    expect(r4.task.blocked).toBe('POLICY');
    // service disabled
    let enabled = true;
    const t5 = transportMock((q) => okResponse(q));
    const r5 = await runDirectTranslation(
      [seg],
      options(t5.transport, {
        serviceEnabled: () => enabled,
        beforeRequest: async () => {
          enabled = false;
        },
      }),
    );
    expect(t5.calls).toBe(0);
    expect(r5.error?.code).toBe('SERVICE_DISABLED');
    // budget guard denies after beforeRequest
    let budgetDenied = false;
    const t6 = transportMock((q) => okResponse(q));
    const r6 = await runDirectTranslation(
      [seg],
      options(t6.transport, {
        authorize: () =>
          budgetDenied ? { ok: false, error: { code: 'BUDGET_EXCEEDED' } } : { ok: true, value: undefined },
        beforeRequest: async () => {
          budgetDenied = true;
        },
      }),
    );
    expect(t6.calls).toBe(0);
    expect(r6.error?.code).toBe('BUDGET_EXCEEDED');
    expect(r6.task.blocked).toBe('POLICY');
    // initial local-only / disabled states produce zero requests
    const t7 = transportMock((q) => okResponse(q));
    expect((await runDirectTranslation([seg], options(t7.transport, { localOnly: true }))).error?.code).toBe('LOCAL_MODE');
    expect((await runDirectTranslation([seg], options(t7.transport, { serviceEnabled: false }))).error?.code).toBe(
      'SERVICE_DISABLED',
    );
    expect(t7.calls).toBe(0);
  });

  it('handles cancellation during async beforeRequest and preserves earlier completed segments', async () => {
    const controller = new AbortController();
    const t = transportMock((q) => okResponse(q));
    const s0 = { id: 's0', chapterId: 'ch1', range: { contentVersionId: 'cv1', start: 0, end: 1 }, text: 'The rain stopped.' };
    const s1 = { id: 's1', chapterId: 'ch1', range: { contentVersionId: 'cv1', start: 1, end: 2 }, text: 'The wind turned west.' };
    const r = await runDirectTranslation(
      [s0, s1],
      options(t.transport, {
        signal: controller.signal,
        beforeRequest: async (id) => {
          if (id === 's1') {
            await Promise.resolve();
            controller.abort();
          }
        },
      }),
    );
    expect(t.calls).toBe(1);
    expect(r.requests).toBe(1);
    expect(r.error?.code).toBe('CANCELLED');
    expect(r.task.blocked).toBe('CANCELLED');
    expect(r.task.results.s0?.status).toBe('done');
    expect(r.task.results.s1?.status).toBe('pending');
  });

  it('ignores a late transport response after cancellation without persisting it', async () => {
    const controller = new AbortController();
    const persisted: string[] = [];
    const t = transportMock((q) => {
      controller.abort();
      return okResponse(q);
    });
    const r = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        signal: controller.signal,
        onPersist: (id) => void persisted.push(id),
      }),
    );
    expect(r.error?.code).toBe('CANCELLED');
    expect(r.requests).toBe(1);
    expect(r.persisted).toBe(0);
    expect(persisted).toEqual([]);
    expect(r.task.results.s0?.status).toBe('failed');
    expect(r.task.quotaUsed).toBe(0);
  });

  it('re-checks revoked authorization after retry wait', async () => {
    let clock = 0;
    const g = { ...grant('cv1', 1_000_000) };
    const t = transportMock((q, call) => {
      if (call === 1) return { status: 429, headers: { 'Retry-After': '1' }, body: '' };
      return okResponse(q);
    });
    const r = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        grant: g,
        nowMs: () => clock,
        sleep: async (ms) => {
          clock += ms;
          (g as { revoked: boolean }).revoked = true;
        },
      }),
    );
    expect(t.calls).toBe(1);
    expect(r.requests).toBe(1);
    expect(r.error?.code).toBe('GRANT_REVOKED');
    expect(r.task.blocked).toBe('AUTH');
    expect(r.task.results.s0?.status).not.toBe('done');
  });
});

describe('review R03 extended rate-limit deadlines', () => {
  const makePaused = async () => {
    let clock = 0;
    const limited = transportMock(() => ({
      status: 429,
      headers: { 'Retry-After': '60' },
      body: '',
    }));
    const first = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(limited.transport, {
        grant: grant('cv1', 1_000_000),
        nowMs: () => clock,
        maxRetries: 0,
      }),
    );
    if (first.error?.code !== 'RATE_LIMITED' || first.task.resumeAfterMs !== 60_000)
      throw Error('fixture did not pause as expected');
    return { first, get clock() { return clock; }, set clock(v: number) { clock = v; } };
  };

  it('blocks repeated clicks before the deadline and allows resume after it, including serialized tasks', async () => {
    const state = await makePaused();
    const t = transportMock((q) => okResponse(q));
    for (let i = 0; i < 2; i++) {
      const blocked = await runDirectTranslation(
        [segment('The rain stopped.')],
        options(t.transport, { grant: grant('cv1', 1_000_000), nowMs: () => state.clock }),
        state.first.task,
      );
      expect(t.calls).toBe(0);
      expect(blocked.error?.code).toBe('RATE_LIMITED');
      expect(blocked.task.resumeAfterMs).toBe(60_000);
    }
    // Simulate reload/reopen through JSON serialization.
    const reloaded = JSON.parse(JSON.stringify(state.first.task)) as DirectTask;
    const blockedReload = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, { grant: grant('cv1', 1_000_000), nowMs: () => state.clock }),
      reloaded,
    );
    expect(blockedReload.requests).toBe(0);
    expect(blockedReload.error?.code).toBe('RATE_LIMITED');
    state.clock = 59_999;
    expect(
      (
        await runDirectTranslation(
          [segment('The rain stopped.')],
          options(t.transport, { grant: grant('cv1', 1_000_000), nowMs: () => state.clock }),
          reloaded,
        )
      ).requests,
    ).toBe(0);
    state.clock = 60_000;
    const allowed = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, { grant: grant('cv1', 1_000_000), nowMs: () => state.clock }),
      reloaded,
    );
    expect(allowed.error).toBeUndefined();
    expect(allowed.requests).toBe(1);
    expect(allowed.task.results.s0?.status).toBe('done');
    expect(allowed.task.resumeAfterMs).toBeUndefined();
  });

  it('parses HTTP-date Retry-After and allows cancellation while waiting', async () => {
    const wallNow = 1_000_000_000;
    let clock = 0;
    const date = new Date(wallNow + 30_000).toUTCString();
    const limited = transportMock(() => ({ status: 429, headers: { 'Retry-After': date }, body: '' }));
    const first = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(limited.transport, {
        grant: grant('cv1', 1_000_000),
        nowMs: () => clock,
        wallNowMs: () => wallNow,
        maxRetries: 0,
      }),
    );
    expect(first.error?.code).toBe('RATE_LIMITED');
    expect(first.task.resumeAfterMs).toBe(30_000);
    const t = transportMock((q) => okResponse(q));
    const immediate = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        grant: grant('cv1', 1_000_000),
        nowMs: () => clock,
        wallNowMs: () => wallNow,
      }),
      first.task,
    );
    expect(t.calls).toBe(0);
    expect(immediate.error?.code).toBe('RATE_LIMITED');
    const controller = new AbortController();
    controller.abort();
    const cancelled = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        grant: grant('cv1', 1_000_000),
        nowMs: () => clock,
        wallNowMs: () => wallNow,
        signal: controller.signal,
      }),
      first.task,
    );
    expect(t.calls).toBe(0);
    expect(cancelled.error?.code).toBe('CANCELLED');
    clock = 30_000;
    const after = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        grant: grant('cv1', 1_000_000),
        nowMs: () => clock,
        wallNowMs: () => wallNow,
      }),
      first.task,
    );
    expect(after.requests).toBe(1);
    expect(after.task.results.s0?.status).toBe('done');
  });

  it('shares provider rate limits across tasks through the bounded RateLimitStore', async () => {
    const store = new RateLimitStore(8);
    let clock = 0;
    const limited = transportMock(() => ({ status: 429, headers: { 'Retry-After': '60' }, body: '' }));
    const a = await runDirectTranslation(
      [segment('The rain stopped.', 'cv1')],
      options(limited.transport, {
        grant: grant('cv1', 1_000_000),
        nowMs: () => clock,
        maxRetries: 0,
        rateLimitStore: store,
      }),
    );
    expect(a.task.resumeAfterMs).toBe(60_000);
    expect(store.size()).toBe(1);
    const t = transportMock((q) => okResponse(q));
    const b = await runDirectTranslation(
      [segment('The wind turned west.', 'cv2')],
      options(t.transport, {
        grant: grant('cv2', 1_000_000),
        contentVersionId: 'cv2',
        nowMs: () => clock,
        rateLimitStore: store,
      }),
    );
    expect(t.calls).toBe(0);
    expect(b.error?.code).toBe('RATE_LIMITED');
    expect(b.task.resumeAfterMs).toBe(60_000);
    clock = 60_000;
    const c = await runDirectTranslation(
      [segment('The wind turned west.', 'cv2')],
      options(t.transport, {
        grant: grant('cv2', 1_000_000),
        contentVersionId: 'cv2',
        nowMs: () => clock,
        rateLimitStore: store,
      }),
    );
    expect(c.requests).toBe(1);
    expect(c.task.results.s0?.status).toBe('done');
  });
});

describe('review R04 extended processing integrity', () => {
  const CV = 'cv1';
  const inputRefs = [{ assetId: 'raw-audio', assetVersion: 'v1', digest: sha('a') }];
  const baseRange = { contentVersionId: CV, start: 0, end: 4 };
  const open = (opts: {
    range?: { contentVersionId: string; start: number; end: number };
    languages?: { source: string; target: string; native: string };
    stages?: { stage: 'asr' | 'alignment' | 'translation' | 'synthesis' | 'proofreading'; totalUnits: number }[];
  } = {}) => {
    const w = openWindow({
      id: 'win-1',
      contentVersionId: CV,
      chapterId: 'ch-1',
      range: opts.range ?? baseRange,
      inputRefs,
      processingProfile: { id: 'proc-1', version: 'v1' },
      stages: opts.stages ?? [
        { stage: 'asr', totalUnits: 2 },
        { stage: 'alignment', totalUnits: 1 },
        { stage: 'translation', totalUnits: 2 },
        { stage: 'synthesis', totalUnits: 2 },
      ],
      ...(opts.languages ? { languages: opts.languages } : {}),
    });
    if (!w.ok) throw Error(w.error.code);
    const s = startWindow(w.value);
    if (!s.ok) throw Error(s.error.code);
    return s.value;
  };
  const artifact = (patch: Partial<ProcessingArtifact> = {}): ProcessingArtifact => ({
    id: 'a-1',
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
    lineage: {
      kind: 'translation',
      inputs: [{ assetId: 'raw-audio', assetVersion: 'v1' }],
      processorRef: 'free-mt-v1',
      paramsVersion: '1',
    },
    ...patch,
  });
  const result = (
    window: { version: string },
    patch: Record<string, unknown> = {},
  ) => ({
    taskId: 'win-1',
    windowId: 'win-1',
    windowVersion: window.version,
    inputRefs,
    processingProfile: { id: 'proc-1', version: 'v1' },
    range: { contentVersionId: CV, start: 0, end: 2 },
    artifacts: [artifact()],
    ...patch,
  });

  it('accepts multi-artifact joint coverage and confirms gaps only where artifacts exist', () => {
    const w = open();
    const a1 = artifact({ id: 'a-1', range: { contentVersionId: CV, start: 0, end: 1 } });
    const a2 = artifact({ id: 'a-2', fingerprint: 'key-2', range: { contentVersionId: CV, start: 1, end: 2 } });
    const full = acceptProcessingResult(w, result(w, { artifacts: [a1, a2] }) as never);
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.value.window.completedRanges).toEqual([{ contentVersionId: CV, start: 0, end: 2 }]);
      expect(full.value.confirmedRanges).toEqual([{ contentVersionId: CV, start: 0, end: 2 }]);
      expect(full.value.incomplete).toBe(false);
    }
    const g1 = artifact({ id: 'g-1', range: { contentVersionId: CV, start: 0, end: 1 } });
    const g2 = artifact({ id: 'g-2', fingerprint: 'key-2', range: { contentVersionId: CV, start: 2, end: 3 } });
    const gap = acceptProcessingResult(
      w,
      result(w, { range: { contentVersionId: CV, start: 0, end: 3 }, artifacts: [g1, g2] }) as never,
    );
    expect(gap.ok).toBe(true);
    if (gap.ok) {
      expect(gap.value.confirmedRanges).toEqual([
        { contentVersionId: CV, start: 0, end: 1 },
        { contentVersionId: CV, start: 2, end: 3 },
      ]);
      expect(gap.value.window.completedRanges).toEqual([
        { contentVersionId: CV, start: 0, end: 1 },
        { contentVersionId: CV, start: 2, end: 3 },
      ]);
      expect(gap.value.incomplete).toBe(true);
    }
  });

  it('rejects duplicates, overlaps, stale/outside ranges and blank artifacts', () => {
    const w = open();
    const dupArt = artifact();
    const dup = acceptProcessingResult(w, result(w, { artifacts: [dupArt, dupArt] }) as never);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error.code).toBe('DUPLICATE_ARTIFACT');
    const overlap = acceptProcessingResult(
      w,
      result(w, {
        artifacts: [
          artifact({ id: 'o1', range: { contentVersionId: CV, start: 0, end: 2 } }),
          artifact({ id: 'o2', range: { contentVersionId: CV, start: 1, end: 2 } }),
        ],
      }) as never,
    );
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) expect(overlap.error.code).toBe('OVERLAPPING_ARTIFACT_RANGE');
    const stale = acceptProcessingResult(
      w,
      result(w, { artifacts: [artifact({ state: 'stale' })] }) as never,
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('STALE_ARTIFACT');
    const outside = acceptProcessingResult(
      w,
      result(w, { artifacts: [artifact({ range: { contentVersionId: CV, start: 0, end: 3 } })] }) as never,
    );
    expect(outside.ok).toBe(false);
    if (!outside.ok) expect(outside.error.code).toBe('ARTIFACT_RANGE_MISMATCH');
    const blank = acceptProcessingResult(
      w,
      result(w, { artifacts: [artifact({ fingerprint: '   ' })] }) as never,
    );
    expect(blank.ok).toBe(false);
    const nullArt = acceptProcessingResult(w, result(w, { artifacts: [null] }) as never);
    expect(nullArt.ok).toBe(false);
    const emptyRefs = acceptProcessingResult(
      w,
      result(w, { artifacts: [artifact({ sourceRefs: [] })] }) as never,
    );
    expect(emptyRefs.ok).toBe(false);
    if (!emptyRefs.ok) expect(emptyRefs.error.code).toBe('EMPTY_SOURCE_REFS');
    // Failed publish is atomic and leaves the input window untouched.
    const before = JSON.stringify(w);
    acceptProcessingResult(w, result(w, { artifacts: [artifact(), artifact({ state: 'stale' })] }) as never);
    expect(JSON.stringify(w)).toBe(before);
  });

  it('rejects wrong language, sources, versions, profiles, untrusted alignment and invalid dependencies', () => {
    const languages = { source: 'en', target: 'zh-Hans', native: 'zh-Hans' };
    const wl = open({ languages });
    const wrongLang = acceptProcessingResult(
      wl,
      result(wl, { artifacts: [artifact({ language: 'en' })] }) as never,
    );
    expect(wrongLang.ok).toBe(false);
    if (!wrongLang.ok) expect(wrongLang.error.code).toBe('LANGUAGE_MISMATCH');
    const { language: _lang, ...noLangArtifact } = artifact();
    void _lang;
    const noLang = acceptProcessingResult(
      wl,
      result(wl, { artifacts: [noLangArtifact] }) as never,
    );
    expect(noLang.ok).toBe(false);
    if (!noLang.ok) expect(noLang.error.code).toBe('MISSING_LANGUAGE');
    const w = open();
    const wrongSource = acceptProcessingResult(
      w,
      result(w, { artifacts: [artifact({ sourceRefs: [{ assetId: 'unknown', assetVersion: 'v1' }] })] }) as never,
    );
    expect(wrongSource.ok).toBe(false);
    if (!wrongSource.ok) expect(wrongSource.error.code).toBe('ARTIFACT_INPUT_MISMATCH');
    const wrongDigest = acceptProcessingResult(
      w,
      result(w, {
        artifacts: [artifact({ sourceRefs: [{ assetId: 'raw-audio', assetVersion: 'v1', digest: sha('b') }] })],
      }) as never,
    );
    expect(wrongDigest.ok).toBe(false);
    if (!wrongDigest.ok) expect(wrongDigest.error.code).toBe('ARTIFACT_INPUT_MISMATCH');
    const wrongVersion = acceptProcessingResult(
      w,
      result(w, {
        artifacts: [
          artifact({
            contentVersionId: 'cv2',
            range: { contentVersionId: 'cv2', start: 0, end: 2 },
          }),
        ],
      }) as never,
    );
    expect(wrongVersion.ok).toBe(false);
    if (!wrongVersion.ok) expect(wrongVersion.error.code).toBe('STALE_ARTIFACT');
    const wrongProfile = acceptProcessingResult(
      w,
      result(w, { artifacts: [artifact({ processingProfile: { id: 'proc-1', version: 'v2' } })] }) as never,
    );
    expect(wrongProfile.ok).toBe(false);
    if (!wrongProfile.ok) expect(wrongProfile.error.code).toBe('ARTIFACT_PROFILE_MISMATCH');
    const wrongResultProfile = acceptProcessingResult(
      w,
      result(w, { processingProfile: { id: 'proc-1', version: 'v2' } }) as never,
    );
    expect(wrongResultProfile.ok).toBe(false);
    if (!wrongResultProfile.ok) expect(wrongResultProfile.error.code).toBe('PROFILE_VERSION_CHANGED');
    const staleCallback = acceptProcessingResult(w, result(w, { windowVersion: '0' }) as never);
    expect(staleCallback.ok).toBe(false);
    if (!staleCallback.ok) expect(staleCallback.error.code).toBe('STALE_RESULT');

    const alignment = (patch: Partial<ProcessingArtifact> = {}) => {
      const { language: _language, ...rest } = artifact({
        id: 'align-1',
        kind: 'alignment',
        lineage: {
          kind: 'alignment',
          inputs: [{ assetId: 'raw-audio', assetVersion: 'v1' }],
          processorRef: 'aligner',
          paramsVersion: '1',
        },
        ...patch,
      } as unknown as ProcessingArtifact);
      void _language;
      return rest as unknown as ProcessingArtifact;
    };
    const untrusted = acceptProcessingResult(
      w,
      result(w, { stage: 'alignment', artifacts: [alignment({ alignmentState: 'approximate' })] }) as never,
    );
    expect(untrusted.ok).toBe(false);
    if (!untrusted.ok) expect(untrusted.error.code).toBe('UNTRUSTED_ALIGNMENT');
    const missingTrust = acceptProcessingResult(
      w,
      result(w, { stage: 'alignment', artifacts: [alignment()] }) as never,
    );
    expect(missingTrust.ok).toBe(false);
    if (!missingTrust.ok) expect(missingTrust.error.code).toBe('UNTRUSTED_ALIGNMENT');
    const trusted = acceptProcessingResult(
      w,
      result(w, { stage: 'alignment', artifacts: [alignment({ alignmentState: 'user_confirmed' })] }) as never,
    );
    expect(trusted.ok).toBe(true);

    const missingDep = acceptProcessingResult(
      w,
      result(w, {
        artifacts: [
          artifact({
            dependencies: [{ artifactId: 'missing', artifactVersion: 'v1', fingerprint: 'key-1' }],
          }),
        ],
      }) as never,
    );
    expect(missingDep.ok).toBe(false);
    if (!missingDep.ok) expect(missingDep.error.code).toBe('INVALID_DEPENDENCY');
    const wrongDep = acceptProcessingResult(
      w,
      result(w, {
        artifacts: [
          artifact({ id: 'd1', range: { contentVersionId: CV, start: 0, end: 1 } }),
          artifact({
            id: 'd2',
            range: { contentVersionId: CV, start: 1, end: 2 },
            dependencies: [{ artifactId: 'd1', artifactVersion: 'v1', fingerprint: 'wrong' }],
          }),
        ],
      }) as never,
    );
    expect(wrongDep.ok).toBe(false);
    if (!wrongDep.ok) expect(wrongDep.error.code).toBe('INVALID_DEPENDENCY');
    const cycle = acceptProcessingResult(
      w,
      result(w, {
        artifacts: [
          artifact({
            id: 'c1',
            range: { contentVersionId: CV, start: 0, end: 1 },
            dependencies: [{ artifactId: 'c2', artifactVersion: 'v1', fingerprint: 'key-2' }],
          }),
          artifact({
            id: 'c2',
            range: { contentVersionId: CV, start: 1, end: 2 },
            fingerprint: 'key-2',
            dependencies: [{ artifactId: 'c1', artifactVersion: 'v1', fingerprint: 'key-1' }],
          }),
        ],
      }) as never,
    );
    expect(cycle.ok).toBe(false);
    if (!cycle.ok) expect(cycle.error.code).toBe('INVALID_DEPENDENCY');
  });

  it('does not allow recordCompletedRange or advanceStage to bypass artifact verification', () => {
    const w = open({ range: { contentVersionId: CV, start: 0, end: 2 }, stages: [{ stage: 'translation', totalUnits: 1 }] });
    const advanced = advanceStage(w, 'translation', 1);
    expect(advanced.ok).toBe(true);
    if (!advanced.ok) return;
    expect(advanced.value.state).toBe('partial');
    expect(advanced.value.verificationPending).toBe(true);
    expect(advanced.value.verifiedCoverage).toBeUndefined();
    const manual = recordCompletedRange(advanced.value, { contentVersionId: CV, start: 0, end: 2 });
    expect(manual.ok).toBe(true);
    if (!manual.ok) return;
    const partial = acceptProcessingResult(
      manual.value,
      result(manual.value, {
        range: { contentVersionId: CV, start: 0, end: 2 },
        artifacts: [artifact({ range: { contentVersionId: CV, start: 0, end: 1 } })],
      }) as never,
    );
    expect(partial.ok).toBe(true);
    if (!partial.ok) return;
    expect(partial.value.window.completedRanges).toEqual([{ contentVersionId: CV, start: 0, end: 1 }]);
    expect(partial.value.window.verifiedCoverage).toEqual([{ contentVersionId: CV, start: 0, end: 1 }]);
    expect(partial.value.window.state).toBe('partial');
    expect(partial.value.window.verificationPending).toBe(true);
    const complete = acceptProcessingResult(
      partial.value.window,
      result(partial.value.window, {
        range: { contentVersionId: CV, start: 0, end: 2 },
        artifacts: [
          artifact({
            id: 'a-2',
            fingerprint: 'key-2',
            range: { contentVersionId: CV, start: 1, end: 2 },
          }),
        ],
      }) as never,
    );
    expect(complete.ok).toBe(true);
    if (complete.ok) {
      expect(complete.value.window.completedRanges).toEqual([{ contentVersionId: CV, start: 0, end: 2 }]);
      expect(complete.value.window.state).toBe('complete');
      expect(complete.value.window.verificationPending).toBeUndefined();
    }
  });

  it('preserves manual edits from automatic invalidation but allows explicit translation editing', () => {
    const manual = artifact({ id: 'manual-tr', manualEdit: true, range: { contentVersionId: CV, start: 0, end: 2 } });
    const speech = artifact({
      id: 'sp',
      kind: 'speech',
      voiceRef: 'voice-a',
      dependencies: [{ artifactId: 'manual-tr', artifactVersion: 'v1', fingerprint: 'key-1' }],
      fingerprint: 'tts-key',
    });
    const textRevision = planInvalidation([manual, speech], {
      kind: 'text_revision',
      contentVersionId: CV,
      range: { contentVersionId: CV, start: 0, end: 2 },
    });
    expect(textRevision.stale).toEqual([]);
    expect(textRevision.preserved.map((p) => p.artifactId).sort()).toEqual(['manual-tr', 'sp']);
    const translationEdit = planInvalidation([manual, speech], {
      kind: 'translation_edit',
      contentVersionId: CV,
      range: { contentVersionId: CV, start: 0, end: 2 },
    });
    expect(translationEdit.stale.map((p) => p.artifactId).sort()).toEqual(['manual-tr', 'sp']);
  });
});

describe('review R05 bounded budget ledger and period boundaries', () => {
  const openLimits = {
    bookLimitMinor: null,
    dayLimitMinor: null,
    monthLimitMinor: null,
    allowUnknownCost: true,
    allowPaid: false,
  };
  it('keeps snapshot bounded across 10k and 100k reserve/settle cycles and blocks old double settlement', () => {
    const ledger = new BudgetLedger(openLimits);
    for (let i = 0; i < 10_000; i++) {
      const r = ledger.reserve({ id: `r${i}`, estimate: { known: true, amountMinor: 1 } });
      expect(r.ok).toBe(true);
      expect(ledger.settle(`r${i}`, 1).ok).toBe(true);
    }
    const snap10k = ledger.snapshot();
    expect(snap10k.reservations.length).toBeLessThanOrEqual(128);
    expect(snap10k.bookSpentMinor).toBe(10_000);
    const jsonSize10k = JSON.stringify(snap10k).length;
    expect(jsonSize10k).toBeLessThan(100_000);
    const started = performance.now();
    const restored10k = BudgetLedger.fromSnapshot(snap10k);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(restored10k.remainingMinor()).toEqual(ledger.remainingMinor());
    expect(restored10k.snapshot().reservations.length).toBe(snap10k.reservations.length);
    // Recent terminal receipts still protect duplicate/conflict requests.
    expect(ledger.reserve({ id: 'r9999', estimate: { known: true, amountMinor: 1 } })).toEqual({
      ok: true,
      value: { reservationId: 'r9999', duplicate: true },
    });
    const conflict = ledger.reserve({ id: 'r9999', estimate: { known: true, amountMinor: 2 } });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('RESERVATION_CONFLICT');
    // Evicted old receipts can never re-settle or double charge.
    const before = ledger.snapshot().bookSpentMinor;
    const oldSettle = ledger.settle('r0', 1);
    expect(oldSettle.ok).toBe(false);
    if (!oldSettle.ok) expect(oldSettle.error.code).toBe('RESERVATION_NOT_HELD');
    expect(ledger.release('r0').ok).toBe(false);
    expect(ledger.snapshot().bookSpentMinor).toBe(before);
    // Extend to 100k cycles; storage remains bounded.
    for (let i = 10_000; i < 100_000; i++) {
      expect(ledger.reserve({ id: `r${i}`, estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
      expect(ledger.settle(`r${i}`, 1).ok).toBe(true);
    }
    const snap100k = ledger.snapshot();
    expect(snap100k.bookSpentMinor).toBe(100_000);
    expect(snap100k.reservations.length).toBeLessThanOrEqual(128);
    expect(JSON.stringify(snap100k).length).toBeLessThan(100_000);
    expect(snap100k.reservations.length).toBeLessThanOrEqual(snap10k.reservations.length);
    const restored100k = BudgetLedger.fromSnapshot(snap100k);
    expect(restored100k.snapshot().bookSpentMinor).toBe(100_000);
  });

  it('supports held/unknown recovery, released receipts, held cap and bounded receipt eviction', () => {
    const ledger = new BudgetLedger(openLimits, { maxHeld: 2, maxReceipts: 2 });
    expect(ledger.reserve({ id: 'h1', estimate: { known: false } }).ok).toBe(true);
    expect(ledger.reserve({ id: 'h2', estimate: { known: true, amountMinor: 5 } }).ok).toBe(true);
    const cap = ledger.reserve({ id: 'h3', estimate: { known: true, amountMinor: 0 } });
    expect(cap.ok).toBe(false);
    if (!cap.ok) expect(cap.error.code).toBe('TOO_MANY_HELD_RESERVATIONS');
    const snap = ledger.snapshot();
    expect(snap.reservations.map((r) => [r.id, r.state])).toEqual([
      ['h1', 'held'],
      ['h2', 'held'],
    ]);
    const restored = BudgetLedger.fromSnapshot(snap, { maxHeld: 2, maxReceipts: 2 });
    expect(restored.remainingMinor()).toEqual(ledger.remainingMinor());
    expect(restored.settle('h1', 3)).toEqual({ ok: true, value: { spentMinor: 3 } });
    expect(restored.settle('h1', 3).ok).toBe(false); // cannot double-settle after recovery
    expect(restored.release('h2').ok).toBe(true);
    const releasedReplay = restored.reserve({ id: 'h2', estimate: { known: true, amountMinor: 5 } });
    expect(releasedReplay.ok).toBe(false);
    if (!releasedReplay.ok) expect(releasedReplay.error.code).toBe('RESERVATION_RELEASED');
    // Receipt window stays bounded at maxReceipts.
    expect(restored.reserve({ id: 'x1', estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
    expect(restored.settle('x1', 1).ok).toBe(true);
    expect(restored.reserve({ id: 'x2', estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
    expect(restored.settle('x2', 1).ok).toBe(true);
    expect(restored.snapshot().reservations.length).toBeLessThanOrEqual(2);
  });

  it('rejects corrupted snapshots and keeps scope/period consistency', () => {
    const ledger = new BudgetLedger(
      { bookLimitMinor: 100, dayLimitMinor: 10, monthLimitMinor: 25, allowUnknownCost: true, allowPaid: false },
      { maxHeld: 2, maxReceipts: 2 },
    );
    const base = ledger.snapshot();
    for (const bad of [
      null,
      {},
      { ...base, schemaVersion: 2 },
      { ...base, extra: 1 },
      { ...base, bookSpentMinor: -1 },
      { ...base, daySpentMinor: 1.5 },
      { ...base, limits: { ...base.limits, allowPaid: 'yes' } },
      { ...base, limits: { ...base.limits, bookLimitMinor: -1 } },
      { ...base, reservations: [{ id: 'x', amountMinor: -1, known: true, state: 'held' }] },
      { ...base, reservations: [{ id: 'x', amountMinor: 1, known: false, state: 'held' }] },
      { ...base, reservations: [{ id: 'x', amountMinor: 1, known: true, state: 'bogus' }] },
      {
        ...base,
        reservations: [
          { id: 'x', amountMinor: 1, known: true, state: 'held' },
          { id: 'x', amountMinor: 1, known: true, state: 'settled' },
        ],
      },
      {
        ...base,
        reservations: Array.from({ length: 3 }, (_, i) => ({
          id: 'r' + i,
          amountMinor: 1,
          known: true,
          state: 'settled',
        })),
      },
      {
        ...base,
        reservations: Array.from({ length: 3 }, (_, i) => ({
          id: 'h' + i,
          amountMinor: 0,
          known: true,
          state: 'held',
        })),
      },
      { ...base, bookSpentMinor: 99, reservations: [{ id: 'h', amountMinor: 2, known: true, state: 'held' }] },
    ]) {
      expect(() => BudgetLedger.fromSnapshot(bad as never, { maxHeld: 2, maxReceipts: 2 })).toThrow();
    }
    // Cross-scope enforcement and day/month boundaries.
    expect(ledger.reserve({ id: 'a', estimate: { known: true, amountMinor: 10 } }).ok).toBe(true);
    expect(ledger.settle('a', 10).ok).toBe(true);
    expect(ledger.remainingMinor()).toEqual({ book: 90, day: 0, month: 15 });
    const dayBlocked = ledger.reserve({ id: 'b', estimate: { known: true, amountMinor: 1 } });
    expect(dayBlocked.ok).toBe(false);
    if (!dayBlocked.ok) expect(dayBlocked.error.path).toBe('day');
    ledger.rollover('day');
    expect(ledger.remainingMinor()).toEqual({ book: 90, day: 10, month: 15 });
    expect(ledger.reserve({ id: 'b', estimate: { known: true, amountMinor: 10 } }).ok).toBe(true);
    expect(ledger.settle('b', 10).ok).toBe(true);
    expect(ledger.remainingMinor()).toEqual({ book: 80, day: 0, month: 5 });
    ledger.rollover('day');
    const monthBlocked = ledger.reserve({ id: 'c', estimate: { known: true, amountMinor: 6 } });
    expect(monthBlocked.ok).toBe(false);
    if (!monthBlocked.ok) expect(monthBlocked.error.code).toBe('BUDGET_EXCEEDED');
    if (!monthBlocked.ok) expect(monthBlocked.error.path).toBe('month');
    expect(ledger.reserve({ id: 'c', estimate: { known: true, amountMinor: 5 } }).ok).toBe(true);
    expect(ledger.settle('c', 5).ok).toBe(true);
    ledger.rollover('month');
    expect(ledger.remainingMinor()).toEqual({ book: 75, day: 10, month: 25 });
    // Held reservations count against every scope.
    expect(ledger.reserve({ id: 'held', estimate: { known: true, amountMinor: 4 } }).ok).toBe(true);
    expect(ledger.remainingMinor()).toEqual({ book: 71, day: 6, month: 21 });
    expect(ledger.release('held').ok).toBe(true);
    expect(ledger.remainingMinor()).toEqual({ book: 75, day: 10, month: 25 });
  });
});

describe('review R06 translation success assessment', () => {
  const pair = { source: 'en', target: 'zh-Hans' };
  const st = (_q: string, translation: string): DirectResponse => ({
    status: 200,
    headers: {},
    body: JSON.stringify({
      responseStatus: 200,
      quotaFinished: false,
      responseData: { translatedText: translation },
    }),
  });
  it('strengthens MyMemory response parsing for business status, provider errors and empty results', () => {
    const ok = myMemoryAdapter.parseResponse(st('x', '雨停了。'));
    expect(ok).toEqual({ ok: true, value: { translation: '雨停了。' } });
    for (const [body, code] of [
      [JSON.stringify({ quotaFinished: false, responseData: { translatedText: '雨停了。' } }), 'INVALID_RESPONSE'],
      [JSON.stringify({ responseStatus: 200, quotaFinished: 'no', responseData: { translatedText: '雨停了。' } }), 'INVALID_RESPONSE'],
      [JSON.stringify({ responseStatus: 200, quotaFinished: false, responseDetails: 'INVALID LANGUAGE PAIR', responseData: {} }), 'PROVIDER_ERROR'],
      [JSON.stringify({ responseStatus: 200, quotaFinished: false, exception_code: 10, responseData: {} }), 'PROVIDER_ERROR'],
      [JSON.stringify({ responseStatus: 200, quotaFinished: false, responseData: [] }), 'INVALID_RESPONSE'],
      [JSON.stringify({ responseStatus: 200, quotaFinished: false, responseData: { translatedText: '   \u200b  ' } }), 'EMPTY_TRANSLATION'],
      [JSON.stringify({ responseStatus: 200, quotaFinished: false, responseData: { translatedText: '<html>error</html>' } }), 'ERROR_TEXT_RESPONSE'],
    ] as const) {
      const r = myMemoryAdapter.parseResponse({ status: 200, headers: {}, body });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe(code);
    }
  });

  it('assesses translation quality separately from technical connectivity', () => {
    expect(assessTranslation('The rain stopped.', '雨停了。', pair)).toEqual({
      ok: true,
      value: { assessment: 'auto', flags: [] },
    });
    const empty = assessTranslation('The rain stopped.', '  \u200b ', pair);
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error.code).toBe('EMPTY_TRANSLATION');
    const long = assessTranslation('The rain stopped.', '雨'.repeat(2000), pair);
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.error.code).toBe('ABNORMAL_TRANSLATION_LENGTH');
    const control = assessTranslation('The rain stopped.', '雨\u0001停了。', pair);
    expect(control.ok).toBe(false);
    if (!control.ok) expect(control.error.code).toBe('INVALID_TRANSLATION_CHARS');
    const errorText = assessTranslation('The rain stopped.', 'Internal Server Error', pair);
    expect(errorText.ok).toBe(false);
    if (!errorText.ok) expect(errorText.error.code).toBe('ERROR_TEXT_RESPONSE');
    const wrongLanguage = assessTranslation('The rain stopped.', 'The rain stopped.', pair);
    expect(wrongLanguage.ok).toBe(false);
    if (!wrongLanguage.ok) expect(wrongLanguage.error.code).toBe('TARGET_LANGUAGE_MISMATCH');
    const uncertainTarget = assessTranslation('The rain stopped.', '12345', pair);
    expect(uncertainTarget.ok).toBe(true);
    if (uncertainTarget.ok) {
      expect(uncertainTarget.value.assessment).toBe('needs_review');
      expect(uncertainTarget.value.flags).toContain('LANGUAGE_UNCERTAIN');
    }
    const unknownLanguage = assessTranslation('The rain stopped.', 'La pluie', { source: 'en', target: 'und' });
    expect(unknownLanguage.ok).toBe(true);
    if (unknownLanguage.ok) expect(unknownLanguage.value.assessment).toBe('needs_review');
    const unchanged = assessTranslation('The rain stopped.', 'The rain stopped.', { source: 'en', target: 'fr' });
    expect(unchanged.ok).toBe(true);
    if (unchanged.ok) {
      expect(unchanged.value.assessment).toBe('needs_review');
      expect(unchanged.value.flags).toContain('UNCHANGED_SOURCE');
    }
  });

  // RR03 product-rule revision: short reasonable duplicates are allowed; burst anomalies are
  // handled in tests/review-fixes-2.test.ts. Original failure evidence is kept in the reports.
  it('marks uncertain outputs and allows reasonable duplicate translations in the runner', async () => {
    const t1 = transportMock((q) => st(q, '译文'));
    const r1 = await runDirectTranslation(
      [
        { ...segment('The rain stopped.'), id: 's0' },
        { ...segment('The wind turned west.'), id: 's1' },
      ],
      options(t1.transport),
    );
    expect(r1.error).toBeUndefined();
    expect(r1.persisted).toBe(2);
    expect(r1.task.results.s0?.status).toBe('done');
    expect(r1.task.results.s1?.status).toBe('done');
    expect(r1.task.results.s1?.flags).toEqual(
      expect.arrayContaining(['REPEATED_OUTPUT', 'REASONABLE_DUPLICATE']),
    );
    // Wrong target language is rejected.
    const t2 = transportMock(() => st('x', 'This is still English.'));
    const r2 = await runDirectTranslation([segment('The rain stopped.')], options(t2.transport));
    expect(r2.error?.code).toBe('TARGET_LANGUAGE_MISMATCH');
    expect(r2.task.results.s0?.status).toBe('failed');
    // Uncertain output is stored with needs_review rather than claiming accuracy.
    const t3 = transportMock(() => st('x', '12345'));
    const r3 = await runDirectTranslation([segment('The rain stopped.')], options(t3.transport));
    expect(r3.error).toBeUndefined();
    expect(r3.task.results.s0).toMatchObject({
      status: 'done',
      assessment: 'needs_review',
      flags: ['LANGUAGE_UNCERTAIN'],
    });
    expect(r3.needsReview).toBe(1);
    expect(r3.autoAccepted).toBe(0);
  });
});

describe('review R06 probe self-test', () => {
  it('classifies synthetic responses without network access and claims no accuracy', () => {
    const raw = execFileSync(process.execPath, ['scripts/direct-probe.mjs', '--self-test'], {
      encoding: 'utf8',
    });
    const out = JSON.parse(raw) as {
      status: string;
      cases: Record<string, { technicalOk: boolean; assessment: string; flags: string[] }>;
    };
    expect(out.status).toBe('SELF TEST PASS');
    expect(out.cases.ok).toMatchObject({ technicalOk: true, assessment: 'auto_checked' });
    expect(out.cases.missingStatus).toMatchObject({ technicalOk: false, assessment: 'failed' });
    expect(out.cases.empty).toMatchObject({ technicalOk: false, assessment: 'failed' });
    expect(out.cases.wrongLanguage?.flags).toContain('TARGET_LANGUAGE_MISMATCH');
    expect(out.cases.uncertain).toMatchObject({ assessment: 'needs_review' });
    expect(out.cases.duplicate?.flags).toContain('REPEATED_OUTPUT');
    const offline = JSON.parse(
      execFileSync(process.execPath, ['scripts/direct-probe.mjs'], { encoding: 'utf8' }),
    ) as { status: string };
    expect(offline.status).toBe('NOT RUN');
  });
});
