import { describe, expect, it } from 'vitest';
import type { AiServiceProfile, ExternalAuthorizationGrant } from '@glottoflux/contracts';
import {
  myMemoryAdapter,
  runDirectTranslation,
  segmentText,
  segmentsForChapter,
  type DirectAdapter,
  type DirectRequest,
  type DirectResponse,
  type DirectTransport,
  type RunOptions,
} from '@glottoflux/application';

const freeProfile: Pick<AiServiceProfile, 'id' | 'version' | 'providerId' | 'cost' | 'connection'> = {
  id: 'svc-free',
  version: 'v1',
  providerId: 'mymemory',
  cost: { kind: 'free_quota', freeQuota: { amount: 5000, period: 'day' } },
  connection: 'client_direct',
};
const meteredProfile: typeof freeProfile = {
  ...freeProfile,
  id: 'svc-paid',
  providerId: 'paid',
  cost: { kind: 'metered', currency: 'USD', unit: 'character', unitPriceMinor: 1 },
};
const unknownCostProfile: typeof freeProfile = {
  ...freeProfile,
  id: 'svc-unknown',
  providerId: 'unknown',
  cost: { kind: 'unknown' },
};
const grant: ExternalAuthorizationGrant = {
  id: 'grant-1',
  version: 1,
  purpose: 'translation',
  serviceProfileId: 'svc-free',
  serviceProfileVersion: 'v1',
  providerId: 'mymemory',
  bookId: 'book-1',
  languages: [{ source: 'en', target: 'zh-Hans' }],
  fields: ['selected_passage'],
  bookRange: { contentVersionId: 'cv1', start: 0, end: 2 },
  expiresAtMs: 10_000,
  revoked: false,
};
const chapterSegments = () => {
  const r = segmentsForChapter(
    { chapterId: 'ch1', range: { contentVersionId: 'cv1', start: 0, end: 2 }, text: '第一句。第二句！' },
    { maxBytes: 500 },
  );
  if (!r.ok) throw Error(r.error.code);
  return r.value;
};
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
function transportMock(
  handler: (q: string, call: number, req: DirectRequest) => DirectResponse | Promise<DirectResponse>,
) {
  let calls = 0;
  const requests: DirectRequest[] = [];
  const transport: DirectTransport = async (req) => {
    calls++;
    requests.push(req);
    const q = new URL(req.url).searchParams.get('q') ?? '';
    return handler(q, calls, req);
  };
  return {
    transport,
    requests,
    get calls() {
      return calls;
    },
  };
}
function options(
  transport: DirectTransport,
  patch: Partial<RunOptions> = {},
): RunOptions {
  return {
    adapter: myMemoryAdapter,
    transport,
    profile: freeProfile,
    grant,
    contentVersionId: 'cv1',
    bookId: 'book-1',
    nowMs: () => 0,
    sleep: async () => {},
    ...patch,
  };
}

describe('II-1A segmentation and MyMemory request adapter', () => {
  it('segments at sentence boundaries without losing characters and rejects overlong units', () => {
    const zh = '雨停了。我们回家吧！“明天见。”下一句';
    const split = segmentText(zh, { maxBytes: 500 });
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    expect(split.value).toEqual(['雨停了。', '我们回家吧！', '“明天见。”', '下一句']);
    expect(split.value.join('')).toBe(zh);
    const en = 'Hello world. How are you?\nFine.';
    const enSplit = segmentText(en, { maxBytes: 500 });
    expect(enSplit.ok).toBe(true);
    if (!enSplit.ok) return;
    expect(enSplit.value.join('')).toBe(en);
    const overlong = segmentText('字'.repeat(200), { maxBytes: 500 });
    expect(overlong.ok).toBe(false);
    if (!overlong.ok) expect(overlong.error.code).toBe('SEGMENT_EXCEEDS_LIMIT');
    const overChars = segmentText('Hello world. Again!', { maxChars: 5 });
    expect(overChars.ok).toBe(false);
  });

  it('builds key-less GET requests and parses MyMemory responses with strict failure evidence', () => {
    const req = myMemoryAdapter.buildRequest('The rain stopped.', { source: 'en', target: 'zh-Hans' });
    const url = new URL(req.url);
    expect(req.method).toBe('GET');
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toBe('api.mymemory.translated.net');
    expect(url.pathname).toBe('/get');
    expect(url.searchParams.get('q')).toBe('The rain stopped.');
    expect(url.searchParams.get('langpair')).toBe('en|zh-Hans');
    expect(Object.keys(req.headers).map((k) => k.toLowerCase())).not.toContain('authorization');
    expect(Object.keys(req.headers).map((k) => k.toLowerCase())).not.toContain('x-api-key');
    const ok = myMemoryAdapter.parseResponse({
      status: 200,
      headers: {},
      body: okBody('雨停了。'),
    });
    expect(ok).toEqual({ ok: true, value: { translation: '雨停了。' } });
    for (const [response, code] of [
      [{ status: 403, headers: {}, body: '' }, 'HTTP_STATUS'],
      [{ status: 200, headers: {}, body: 'not-json' }, 'INVALID_JSON'],
      [{ status: 200, headers: {}, body: JSON.stringify({ responseStatus: 200, quotaFinished: true, responseData: { translatedText: 'x' } }) }, 'QUOTA_EXHAUSTED'],
      [{ status: 200, headers: {}, body: JSON.stringify({ responseStatus: 200, quotaFinished: false, responseData: { translatedText: '' } }) }, 'EMPTY_TRANSLATION'],
      [{ status: 200, headers: {}, body: okBody('MYMEMORY WARNING: quota exceeded') }, 'QUOTA_EXHAUSTED'],
      [{ status: 200, headers: {}, body: JSON.stringify({ responseStatus: 400, responseData: {} }) }, 'SERVICE_ERROR'],
    ] as const) {
      const r = myMemoryAdapter.parseResponse(response);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe(code);
    }
  });
});

describe('II-1A direct translation orchestration: resumes, limits and privacy guards', () => {
  it('translates segments directly, records evidence and makes resume idempotent', async () => {
    const t = transportMock((q) => okResponse(q));
    const persisted: string[] = [];
    const segments = chapterSegments();
    const outcome = await runDirectTranslation(
      segments,
      options(t.transport, { onPersist: (id) => void persisted.push(id) }),
    );
    expect(outcome.error).toBeUndefined();
    expect(outcome.requests).toBe(2);
    expect(outcome.persisted).toBe(2);
    expect(persisted).toEqual(['seg-ch1-0', 'seg-ch1-1']);
    expect(outcome.task.results['seg-ch1-0']).toMatchObject({ status: 'done', translation: '译:第一句。' });
    expect(outcome.task.results['seg-ch1-1']).toMatchObject({ status: 'done', translation: '译:第二句！' });
    expect(outcome.task.quotaUsed).toBe([...'第一句。第二句！'].length);
    expect(t.requests[0]!.url).toContain('api.mymemory.translated.net');
    expect(t.requests[0]!.headers.authorization).toBeUndefined();
    // Re-running completed segments skips them and never duplicates persisted results.
    const resumed = await runDirectTranslation(
      segments,
      options(t.transport, { onPersist: (id) => void persisted.push(id) }),
      outcome.task,
    );
    expect(resumed.requests).toBe(0);
    expect(resumed.skipped).toBe(2);
    expect(resumed.persisted).toBe(0);
    expect(persisted).toHaveLength(2);
    expect(resumed.task.results).toEqual(outcome.task.results);
  });

  it('preflights quota in service units before any outbound request', async () => {
    const t = transportMock((q) => okResponse(q));
    const segments = chapterSegments();
    const quota = await runDirectTranslation(
      segments,
      options(t.transport, { initialQuotaUsed: 4999 }),
    );
    expect(t.calls).toBe(0);
    expect(quota.requests).toBe(0);
    expect(quota.task.blocked).toBe('QUOTA');
    expect(quota.error?.code).toBe('QUOTA_INSUFFICIENT');
    expect(quota.task.results['seg-ch1-0']?.status).toBe('pending');
    // Byte-unit preflight counts UTF-8 bytes, not characters.
    const byteAdapter: DirectAdapter = {
      ...myMemoryAdapter,
      id: 'byte-adapter',
      unit: 'bytes',
      anonymousDailyLimit: 5,
    };
    const byteOutcome = await runDirectTranslation(
      segments,
      options(t.transport, { adapter: byteAdapter }),
    );
    expect(t.calls).toBe(0);
    expect(byteOutcome.error?.code).toBe('QUOTA_INSUFFICIENT');
  });

  it('honours Retry-After on 429, bounds retries and pauses with a resumable gap', async () => {
    const waits: number[] = [];
    let calls = 0;
    const t = transportMock((q) => {
      calls++;
      if (calls === 1) return { status: 429, headers: { 'Retry-After': '2' }, body: '' };
      return okResponse(q);
    });
    const segments = chapterSegments();
    const retried = await runDirectTranslation(
      segments,
      options(t.transport, { sleep: async (ms) => void waits.push(ms) }),
    );
    expect(waits).toEqual([2000]);
    expect(retried.retries).toBe(1);
    expect(retried.requests).toBe(3); // 429 + retry + second segment
    expect(retried.task.results['seg-ch1-0']?.status).toBe('done');

    // Long Retry-After pauses instead of blocking/looping.
    const longWait = transportMock(() => ({ status: 429, headers: { 'retry-after': '120' }, body: '' }));
    let clock = 5000;
    const longGrant = { ...grant, expiresAtMs: 1_000_000 };
    const paused = await runDirectTranslation(
      segments,
      options(longWait.transport, { nowMs: () => clock, maxRetryWaitMs: 1000, grant: longGrant }),
    );
    expect(paused.requests).toBe(1);
    expect(paused.task.blocked).toBe('RATE_LIMIT');
    expect(paused.task.resumeAfterMs).toBe(125_000);
    expect(paused.error?.code).toBe('RATE_LIMITED');
    expect(paused.task.results['seg-ch1-0']?.status).toBe('pending');
    clock = 125_001;
    const after = transportMock((q) => okResponse(q));
    const resumed = await runDirectTranslation(
      segments,
      options(after.transport, { nowMs: () => clock, grant: longGrant }),
      paused.task,
    );
    expect(resumed.requests).toBe(2);
    expect(resumed.task.results['seg-ch1-0']?.status).toBe('done');

    // Bounded retries then pause.
    const always = transportMock(() => ({ status: 429, headers: { 'Retry-After': '1' }, body: '' }));
    const bounded = await runDirectTranslation(
      segments,
      options(always.transport, { maxRetries: 1 }),
    );
    expect(bounded.requests).toBe(2);
    expect(bounded.retries).toBe(1);
    expect(bounded.error?.code).toBe('RATE_LIMITED');
    expect(bounded.task.blocked).toBe('RATE_LIMIT');
  });

  it('stops on network failure and resumes only the missing segments without duplicate persistence', async () => {
    const segments = chapterSegments();
    const persisted: string[] = [];
    let offline = true;
    const t = transportMock((q, call, req) => {
      void call;
      void req;
      if (q === '第二句！' && offline) throw new Error('offline');
      return okResponse(q);
    });
    const first = await runDirectTranslation(
      segments,
      options(t.transport, { maxRetries: 1, onPersist: (id) => void persisted.push(id) }),
    );
    expect(first.error?.code).toBe('NETWORK_ERROR');
    expect(first.task.blocked).toBe('NETWORK');
    expect(first.task.results['seg-ch1-0']?.status).toBe('done');
    expect(first.task.results['seg-ch1-1']?.status).toBe('failed');
    expect(persisted).toEqual(['seg-ch1-0']);
    offline = false;
    const before = t.calls;
    const resumed = await runDirectTranslation(
      segments,
      options(t.transport, { maxRetries: 1, onPersist: (id) => void persisted.push(id) }),
      first.task,
    );
    expect(resumed.requests).toBe(1);
    expect(resumed.skipped).toBe(1);
    expect(t.calls - before).toBe(1);
    expect(persisted).toEqual(['seg-ch1-0', 'seg-ch1-1']);
    expect(resumed.task.results['seg-ch1-1']?.status).toBe('done');
  });

  it('cancels promptly and keeps completed segments', async () => {
    const controller = new AbortController();
    const t = transportMock((q) => okResponse(q));
    const segments = chapterSegments();
    const outcome = await runDirectTranslation(
      segments,
      options(t.transport, {
        signal: controller.signal,
        onPersist: () => controller.abort(),
      }),
    );
    expect(outcome.error?.code).toBe('CANCELLED');
    expect(outcome.task.blocked).toBe('CANCELLED');
    expect(outcome.task.results['seg-ch1-0']?.status).toBe('done');
    expect(outcome.task.results['seg-ch1-1']?.status).toBe('pending');
    expect(t.calls).toBe(1);
  });

  it('stops new requests when the grant is revoked, expired or out of scope', async () => {
    const t = transportMock((q) => okResponse(q));
    const segments = chapterSegments();
    const preRejected = await runDirectTranslation(
      segments,
      options(t.transport, { grant: { ...grant, revoked: true } }),
    );
    expect(preRejected.requests).toBe(0);
    expect(t.calls).toBe(0);
    expect(preRejected.task.blocked).toBe('AUTH');
    expect(preRejected.error?.code).toBe('GRANT_REVOKED');
    const outOfScope = await runDirectTranslation(
      segments,
      options(t.transport, { grant: { ...grant, fields: ['other'] } }),
    );
    expect(outOfScope.requests).toBe(0);
    expect(outOfScope.error?.code).toBe('FIELD_NOT_AUTHORIZED');
    // Expiry happens between segments: the first request succeeds, the next is blocked.
    let clock = 0;
    const expiryTransport = transportMock((q) => {
      clock = 20_000;
      return okResponse(q);
    });
    const expired = await runDirectTranslation(
      segments,
      options(expiryTransport.transport, { nowMs: () => clock }),
    );
    expect(expired.requests).toBe(1);
    expect(expired.task.results['seg-ch1-0']?.status).toBe('done');
    expect(expired.task.results['seg-ch1-1']?.status).toBe('pending');
    expect(expired.task.blocked).toBe('AUTH');
    expect(expired.error?.code).toBe('GRANT_EXPIRED');
  });

  it('never uses paid or unknown-cost services implicitly', async () => {
    const t = transportMock((q) => okResponse(q));
    const segments = chapterSegments();
    const paid = await runDirectTranslation(
      segments,
      options(t.transport, {
        profile: meteredProfile,
        grant: { ...grant, serviceProfileId: meteredProfile.id, providerId: meteredProfile.providerId },
      }),
    );
    expect(paid.requests).toBe(0);
    expect(t.calls).toBe(0);
    expect(paid.task.blocked).toBe('PAID');
    expect(paid.error?.code).toBe('PAID_NOT_AUTHORIZED');
    const unknown = await runDirectTranslation(
      segments,
      options(t.transport, {
        profile: unknownCostProfile,
        grant: { ...grant, serviceProfileId: unknownCostProfile.id, providerId: unknownCostProfile.providerId },
      }),
    );
    expect(unknown.requests).toBe(0);
    expect(unknown.error?.code).toBe('PAID_NOT_AUTHORIZED');
  });

  it('handles simulated multi-chapter long-form gaps, rate limits and quota preflight deterministically', async () => {
    const chapters = Array.from({ length: 2 }, (_, c) => ({
      chapterId: 'ch' + (c + 1),
      range: { contentVersionId: 'cv1', start: c * 20, end: (c + 1) * 20 },
      text: Array.from(
        { length: 20 },
        (_, i) =>
          `Sentence ${c + 1}-${i + 1} describes the quiet harbor and the western wind before noon.`,
      ).join(' '),
    }));
    const segments: Array<{ id: string; chapterId?: string; range?: { contentVersionId: string; start: number; end: number }; text: string }> = [];
    for (const c of chapters) {
      const r = segmentsForChapter(c, { maxBytes: 500 });
      if (!r.ok) throw Error(r.error.code);
      segments.push(...r.value);
    }
    expect(segments.length).toBe(40);
    const longGrant = {
      ...grant,
      bookRange: { contentVersionId: 'cv1', start: 0, end: 40 },
    };
    // Quota preflight blocks a 40-segment task when remaining daily characters are insufficient.
    let call = 0;
    let offline = true;
    const t = transportMock((q) => {
      call++;
      if (call === 5) return { status: 429, headers: { 'Retry-After': '1' }, body: '' };
      if (q.includes('2-8 ') && offline) throw new Error('temporary offline');
      return okResponse(q);
    });
    const waits: number[] = [];
    const persisted: string[] = [];
    const runOptions = options(t.transport, {
      grant: longGrant,
      sleep: async (ms) => void waits.push(ms),
      maxRetries: 2,
      onPersist: (id) => void persisted.push(id),
    });
    const first = await runDirectTranslation(segments, runOptions);
    expect(first.error).not.toBeUndefined();
    expect(first.task.results['seg-ch1-4']?.status).toBe('done');
    expect(first.task.results['seg-ch2-7']?.status).toBe('failed');
    expect(first.task.blocked).toBe('NETWORK');
    expect(waits[0]).toBe(1000);
    offline = false;
    const resumed = await runDirectTranslation(segments, runOptions, first.task);
    expect(resumed.error).toBeUndefined();
    const allDone = segments.every((s) => resumed.task.results[s.id]?.status === 'done');
    expect(allDone).toBe(true);
    expect(persisted).toHaveLength(40);
    expect(new Set(persisted).size).toBe(40);
    expect(resumed.task.quotaUsed).toBe(segments.reduce((n, s) => n + [...s.text].length, 0));
    // Preflight quota exhaustion for a long batch performs zero requests.
    const exhausted = transportMock((q) => okResponse(q));
    const bigSegments = Array.from({ length: 90 }, (_, i) => ({
      id: 'big-' + i,
      range: { contentVersionId: 'cv1', start: 0, end: 40 },
      text: `Sentence ${i} describes the quiet harbor and the western wind before noon.`,
    }));
    const preflight = await runDirectTranslation(
      bigSegments,
      options(exhausted.transport, { grant: longGrant, initialQuotaUsed: 0 }),
    );
    expect(preflight.requests).toBe(0);
    expect(exhausted.calls).toBe(0);
    expect(preflight.error?.code).toBe('QUOTA_INSUFFICIENT');
    expect(preflight.task.blocked).toBe('QUOTA');
  });

  it('rejects insecure endpoints, host mismatch, credential headers, oversized segments and bad responses', async () => {
    const segments = chapterSegments();
    const t = transportMock((q) => okResponse(q));
    const insecure: DirectAdapter = {
      ...myMemoryAdapter,
      buildRequest: () => ({ url: 'http://api.mymemory.translated.net/get', method: 'GET', headers: {} }),
    };
    const badHost: DirectAdapter = {
      ...myMemoryAdapter,
      buildRequest: () => ({ url: 'https://evil.example/get', method: 'GET', headers: {} }),
    };
    const credential: DirectAdapter = {
      ...myMemoryAdapter,
      buildRequest: (text, pair) => ({
        ...myMemoryAdapter.buildRequest(text, pair),
        headers: { Authorization: 'Bearer secret' },
      }),
    };
    for (const [adapter, code] of [
      [insecure, 'INSECURE_ENDPOINT'],
      [badHost, 'ENDPOINT_MISMATCH'],
      [credential, 'CREDENTIAL_HEADER_FORBIDDEN'],
    ] as const) {
      const r = await runDirectTranslation(segments, options(t.transport, { adapter }));
      expect(r.requests).toBe(0);
      expect(t.calls).toBe(0);
      expect(r.error?.code).toBe(code);
    }
    const { bookRange: _bookRange, ...grantWithoutRange } = grant;
    void _bookRange;
    const tooLong = await runDirectTranslation(
      [{ id: 's0', text: 'a'.repeat(600) }],
      options(t.transport, { grant: grantWithoutRange }),
    );
    expect(tooLong.requests).toBe(0);
    expect(tooLong.error?.code).toBe('SEGMENT_EXCEEDS_LIMIT');
    for (const [response, code, block] of [
      [{ status: 200, headers: {}, body: okBody('') }, 'EMPTY_TRANSLATION', undefined],
      [{ status: 500, headers: {}, body: '' }, 'HTTP_5XX', 'NETWORK'],
      [{ status: 402, headers: {}, body: '' }, 'PAID_REQUIRED', 'PAID'],
      [{ status: 403, headers: {}, body: '' }, 'HTTP_UNAUTHORIZED', 'AUTH'],
    ] as const) {
      const ft = transportMock(() => response as DirectResponse);
      const r = await runDirectTranslation(segments, options(ft.transport, { maxRetries: 1 }));
      expect(r.error?.code).toBe(code);
      if (block) expect(r.task.blocked).toBe(block);
      expect(r.task.results['seg-ch1-0']?.status).toBe('failed');
    }
  });
});
