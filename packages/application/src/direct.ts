/**
 * Phase II-1A direct client translation orchestration (free, key-less services).
 * Pure segmentation, UTF-8 byte checks, quota preflight, bounded retry/rate-limit handling,
 * resumable gap processing, duplicate-safe persistence and revocation checks.
 * No credentials, no automatic paid use and no cross-service fallback.
 */
import type {
  AiServiceProfile,
  ExternalAuthorizationGrant,
  Id,
  Range,
  Result,
} from '@glottoflux/contracts';
import { authorizeOutbound, assertFreeProfile } from './budget.ts';

export type LanguagePair = Readonly<{ source: string; target: string }>;
export type TranslationSegment = Readonly<{ id: Id; chapterId?: Id; range?: Range; text: string }>;
export type SegmentStatus = 'pending' | 'done' | 'failed' | 'skipped';
export type SegmentResult = Readonly<{
  status: SegmentStatus;
  translation?: string;
  error?: string;
  attempts: number;
}>;
export type DirectTaskBlock = 'QUOTA' | 'RATE_LIMIT' | 'AUTH' | 'NETWORK' | 'PAID' | 'CANCELLED';
export type DirectTask = Readonly<{
  schemaVersion: 1;
  key: string;
  contentVersionId: string;
  languagePair: LanguagePair;
  segments: readonly TranslationSegment[];
  results: Readonly<Record<Id, SegmentResult>>;
  quotaUsed: number;
  blocked?: DirectTaskBlock;
  resumeAfterMs?: number;
  lastError?: string;
}>;

export type DirectRequest = Readonly<{
  url: string;
  method: 'GET' | 'POST';
  headers: Readonly<Record<string, string>>;
  body?: string;
  signal?: AbortSignal;
}>;
export type DirectResponse = Readonly<{
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
}>;
export type DirectTransport = (request: DirectRequest) => Promise<DirectResponse>;
export type DirectAdapter = Readonly<{
  id: Id;
  version: Id;
  providerId: Id;
  endpointHost: string;
  unit: 'characters' | 'bytes';
  maxSegmentBytes?: number;
  maxSegmentChars?: number;
  anonymousDailyLimit: number | null;
  buildRequest(segment: string, pair: LanguagePair): DirectRequest;
  parseResponse(response: DirectResponse): Result<{ translation: string }>;
}>;

const byteLength = (s: string) => new TextEncoder().encode(s).length;
const charLength = (s: string) => [...s].length;
const DEFAULT_FIELDS = ['selected_passage'] as const;

/**
 * Split at trustworthy sentence boundaries without losing characters.
 * A single indivisible sentence over the service limit is reported, not silently truncated.
 */
export function segmentText(
  text: string,
  limits: Readonly<{ maxBytes?: number; maxChars?: number }> = {},
): Result<readonly string[]> {
  if (typeof text !== 'string') return { ok: false, error: { code: 'INVALID_TEXT' } };
  const chars = [...text];
  const raw: string[] = [];
  let current = '';
  const isEnd = (c: string, next: string | undefined) =>
    c === '。' || c === '！' || c === '？' || c === '!' || c === '?' || c === '\n' ||
    (c === '.' && (next === undefined || /\s/.test(next)));
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    current += c;
    // Closing quotes/brackets belong to the sentence that just ended.
    if (isEnd(c, chars[i + 1])) {
      while (i + 1 < chars.length && /[”’」』）)\]】"']/.test(chars[i + 1]!)) {
        current += chars[++i]!;
      }
      raw.push(current);
      current = '';
    }
  }
  if (current) raw.push(current);
  // Preserve every source character; whitespace-only runs attach to a neighbouring sentence.
  const out: string[] = [];
  let pending = '';
  for (const chunk of raw) {
    if (!chunk.trim()) {
      if (out.length) out[out.length - 1] += chunk;
      else pending += chunk;
      continue;
    }
    out.push(pending + chunk);
    pending = '';
  }
  if (pending && out.length) out[out.length - 1] += pending;
  for (const [i, s] of out.entries()) {
    if (limits.maxBytes !== undefined && byteLength(s) > limits.maxBytes)
      return { ok: false, error: { code: 'SEGMENT_EXCEEDS_LIMIT', path: String(i), detail: 'bytes' } };
    if (limits.maxChars !== undefined && charLength(s) > limits.maxChars)
      return { ok: false, error: { code: 'SEGMENT_EXCEEDS_LIMIT', path: String(i), detail: 'characters' } };
  }
  return { ok: true, value: out };
}

export function segmentsForChapter(
  chapter: Readonly<{ chapterId: Id; range: Range; text: string }>,
  limits: Readonly<{ maxBytes?: number; maxChars?: number }> = {},
  idPrefix = 'seg',
): Result<readonly TranslationSegment[]> {
  const split = segmentText(chapter.text, limits);
  if (!split.ok) return split;
  return {
    ok: true,
    value: split.value.map((text, i) => ({
      id: `${idPrefix}-${chapter.chapterId}-${i}`,
      chapterId: chapter.chapterId,
      range: chapter.range,
      text,
    })),
  };
}

/** MyMemory public GET adapter; no application key, 500 UTF-8 bytes/segment, 5000 chars/day anonymous. */
export const myMemoryAdapter: DirectAdapter = {
  id: 'mymemory-public-v1',
  version: '2026-12-31',
  providerId: 'mymemory',
  endpointHost: 'api.mymemory.translated.net',
  unit: 'characters',
  maxSegmentBytes: 500,
  anonymousDailyLimit: 5000,
  buildRequest(segment, pair) {
    const q = new URLSearchParams({ q: segment, langpair: `${pair.source}|${pair.target}` });
    return {
      url: `https://api.mymemory.translated.net/get?${q.toString()}`,
      method: 'GET',
      headers: { Accept: 'application/json' },
    };
  },
  parseResponse(response) {
    if (response.status !== 200)
      return { ok: false, error: { code: 'HTTP_STATUS', detail: String(response.status) } };
    let data: unknown;
    try {
      data = JSON.parse(response.body);
    } catch {
      return { ok: false, error: { code: 'INVALID_JSON' } };
    }
    if (!data || typeof data !== 'object')
      return { ok: false, error: { code: 'INVALID_RESPONSE' } };
    const o = data as Record<string, unknown>;
    const status = o.responseStatus;
    if (o.quotaFinished === true || (typeof status === 'number' && status === 429))
      return { ok: false, error: { code: 'QUOTA_EXHAUSTED' } };
    if (status !== undefined && Number(status) !== 200)
      return { ok: false, error: { code: 'SERVICE_ERROR', detail: String(status) } };
    const inner = o.responseData;
    if (!inner || typeof inner !== 'object')
      return { ok: false, error: { code: 'INVALID_RESPONSE' } };
    const text = (inner as Record<string, unknown>).translatedText;
    if (typeof text !== 'string' || !text.trim())
      return { ok: false, error: { code: 'EMPTY_TRANSLATION' } };
    if (/MYMEMORY WARNING/i.test(text))
      return { ok: false, error: { code: 'QUOTA_EXHAUSTED' } };
    return { ok: true, value: { translation: text } };
  },
};

export type RunOptions = Readonly<{
  adapter: DirectAdapter;
  transport: DirectTransport;
  profile: Pick<AiServiceProfile, 'id' | 'version' | 'providerId' | 'cost' | 'connection'>;
  providerId?: string;
  grant: ExternalAuthorizationGrant;
  contentVersionId: string;
  bookId: string;
  fields?: readonly string[];
  nowMs: () => number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  maxRetries?: number;
  maxRetryWaitMs?: number;
  allowPaid?: boolean;
  initialQuotaUsed?: number;
  onPersist?: (segmentId: Id, result: SegmentResult) => void | Promise<void>;
  /** Test/host hook invoked immediately before each outbound request. */
  beforeRequest?: (segmentId: Id) => void | Promise<void>;
}>;
export type RunOutcome = Readonly<{
  task: DirectTask;
  requests: number;
  retries: number;
  skipped: number;
  persisted: number;
  error?: { code: string; segmentId?: Id };
}>;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
const unitOf = (adapter: DirectAdapter, text: string) =>
  adapter.unit === 'bytes' ? byteLength(text) : charLength(text);

export async function runDirectTranslation(
  segments: readonly TranslationSegment[],
  options: RunOptions,
  previous?: DirectTask,
): Promise<RunOutcome> {
  const adapter = options.adapter;
  const pair: LanguagePair = (() => {
    const g = options.grant.languages[0]!;
    return { source: g.source, target: g.target };
  })();
  const baseResults: Record<Id, SegmentResult> = {};
  for (const s of segments)
    baseResults[s.id] = previous?.results[s.id] ?? { status: 'pending', attempts: 0 };
  const task: {
    schemaVersion: 1;
    key: string;
    contentVersionId: string;
    languagePair: LanguagePair;
    segments: readonly TranslationSegment[];
    results: Record<Id, SegmentResult>;
    quotaUsed: number;
    blocked?: DirectTaskBlock;
    resumeAfterMs?: number;
    lastError?: string;
  } = {
    schemaVersion: 1,
    key: `${adapter.id}@${adapter.version}:${options.profile.id}@${options.profile.version}:${options.contentVersionId}:${pair.source}>${pair.target}`,
    contentVersionId: options.contentVersionId,
    languagePair: pair,
    segments: [...segments],
    results: baseResults,
    quotaUsed: previous?.quotaUsed ?? options.initialQuotaUsed ?? 0,
  };
  const outcome = (extra: Partial<RunOutcome> = {}): RunOutcome => ({
    task: {
      ...task,
      results: Object.fromEntries(Object.entries(task.results).map(([k, v]) => [k, { ...v }])),
    },
    requests: 0,
    retries: 0,
    skipped: 0,
    persisted: 0,
    ...extra,
  });
  const fail = (code: string, segmentId?: Id, block?: DirectTaskBlock): RunOutcome => {
    if (block) task.blocked = block;
    task.lastError = code;
    return outcome({ error: { code, ...(segmentId ? { segmentId } : {}) } });
  };

  const free = assertFreeProfile(options.profile, options.allowPaid === true);
  if (!free.ok) return fail(free.error.code, undefined, 'PAID');
  if (options.grant.purpose !== 'translation')
    return fail('PURPOSE_NOT_AUTHORIZED', undefined, 'AUTH');
  if (options.grant.serviceProfileId !== options.profile.id ||
      options.grant.serviceProfileVersion !== options.profile.version ||
      options.grant.providerId !== (options.providerId ?? options.profile.providerId))
    return fail('SERVICE_MISMATCH', undefined, 'AUTH');
  if (!options.grant.languages.some((l) => l.source === pair.source && l.target === pair.target))
    return fail('LANGUAGE_NOT_AUTHORIZED', undefined, 'AUTH');
  const fields = options.fields ?? DEFAULT_FIELDS;
  for (const s of segments) {
    const bytes = byteLength(s.text);
    if (adapter.maxSegmentBytes !== undefined && bytes > adapter.maxSegmentBytes)
      return fail('SEGMENT_EXCEEDS_LIMIT', s.id);
    if (adapter.maxSegmentChars !== undefined && charLength(s.text) > adapter.maxSegmentChars)
      return fail('SEGMENT_EXCEEDS_LIMIT', s.id);
  }
  const authFor = (s: TranslationSegment) =>
    authorizeOutbound(
      options.grant,
      {
        grantId: options.grant.id,
        grantVersion: options.grant.version,
        purpose: 'translation',
        serviceProfileId: options.profile.id,
        serviceProfileVersion: options.profile.version,
        providerId: options.providerId ?? options.profile.providerId,
        bookId: options.bookId,
        language: pair,
        fields,
        ...(s.range ? { range: s.range } : {}),
      },
      options.nowMs(),
    );
  // Authorization and quota are preflighted before the first outbound request.
  for (const s of segments) {
    if (task.results[s.id]!.status === 'done') continue;
    const auth = authFor(s);
    if (!auth.ok) return fail(auth.error.code, s.id, 'AUTH');
  }
  if (adapter.anonymousDailyLimit !== null) {
    const pending = segments.filter((s) => task.results[s.id]!.status !== 'done');
    const needed = pending.reduce((n, s) => n + unitOf(adapter, s.text), 0);
    if (needed > adapter.anonymousDailyLimit - task.quotaUsed) {
      task.blocked = 'QUOTA';
      task.lastError = 'QUOTA_INSUFFICIENT';
      return outcome({ error: { code: 'QUOTA_INSUFFICIENT' } });
    }
  }
  const maxRetries = options.maxRetries ?? 2;
  const maxRetryWaitMs = options.maxRetryWaitMs ?? 60_000;
  const sleep = options.sleep ?? defaultSleep;
  let requests = 0,
    retries = 0,
    skipped = 0,
    persisted = 0;
  const doneOutcome = () => outcome({ requests, retries, skipped, persisted });
  for (const seg of segments) {
    const prior = task.results[seg.id]!;
    if (prior.status === 'done') {
      skipped++;
      continue;
    }
    if (options.signal?.aborted) {
      task.blocked = 'CANCELLED';
      task.lastError = 'CANCELLED';
      return outcome({ requests, retries, skipped, persisted, error: { code: 'CANCELLED', segmentId: seg.id } });
    }
    const auth = authFor(seg);
    if (!auth.ok) {
      task.blocked = 'AUTH';
      task.lastError = auth.error.code;
      return outcome({ requests, retries, skipped, persisted, error: { code: auth.error.code, segmentId: seg.id } });
    }
    const req = adapter.buildRequest(seg.text, pair);
    let host: string;
    try {
      const url = new URL(req.url);
      if (url.protocol !== 'https:') {
        task.lastError = 'INSECURE_ENDPOINT';
        return outcome({ requests, retries, skipped, persisted, error: { code: 'INSECURE_ENDPOINT', segmentId: seg.id } });
      }
      host = url.hostname;
    } catch {
      task.lastError = 'INVALID_ENDPOINT';
      return outcome({ requests, retries, skipped, persisted, error: { code: 'INVALID_ENDPOINT', segmentId: seg.id } });
    }
    if (host !== adapter.endpointHost) {
      task.lastError = 'ENDPOINT_MISMATCH';
      return outcome({ requests, retries, skipped, persisted, error: { code: 'ENDPOINT_MISMATCH', segmentId: seg.id } });
    }
    if (
      Object.keys(req.headers).some((k) =>
        ['authorization', 'x-api-key', 'api-key', 'cookie', 'proxy-authorization'].includes(k.toLowerCase()),
      )
    ) {
      task.lastError = 'CREDENTIAL_HEADER_FORBIDDEN';
      return outcome({ requests, retries, skipped, persisted, error: { code: 'CREDENTIAL_HEADER_FORBIDDEN', segmentId: seg.id } });
    }
    let attempts = prior.attempts;
    let settled = false;
    for (let retry = 0; retry <= maxRetries && !settled; retry++) {
      if (options.signal?.aborted) {
        task.blocked = 'CANCELLED';
        task.lastError = 'CANCELLED';
        return outcome({ requests, retries, skipped, persisted, error: { code: 'CANCELLED', segmentId: seg.id } });
      }
      if (options.beforeRequest) await options.beforeRequest(seg.id);
      requests++;
      attempts++;
      let response: DirectResponse;
      try {
        response = await options.transport({
          ...req,
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } catch {
        if (options.signal?.aborted) {
          task.blocked = 'CANCELLED';
          task.lastError = 'CANCELLED';
          task.results[seg.id] = { ...prior, status: 'failed', error: 'CANCELLED', attempts };
          return outcome({ requests, retries, skipped, persisted, error: { code: 'CANCELLED', segmentId: seg.id } });
        }
        if (retry < maxRetries) {
          retries++;
          await sleep(Math.min(1000, 50 * 2 ** retry));
          continue;
        }
        task.results[seg.id] = { ...prior, status: 'failed', error: 'NETWORK_ERROR', attempts };
        task.blocked = 'NETWORK';
        task.lastError = 'NETWORK_ERROR';
        return outcome({ requests, retries, skipped, persisted, error: { code: 'NETWORK_ERROR', segmentId: seg.id } });
      }
      if (response.status === 429) {
        const headerWait = Object.entries(response.headers).find(([k]) => k.toLowerCase() === 'retry-after')?.[1];
        const waitMs = headerWait !== undefined && Number.isFinite(Number(headerWait))
          ? Math.max(0, Number(headerWait) * 1000)
          : 1000 * 2 ** retry;
        task.results[seg.id] = { ...prior, status: 'pending', error: 'RATE_LIMITED', attempts };
        if (waitMs > maxRetryWaitMs) {
          task.blocked = 'RATE_LIMIT';
          task.resumeAfterMs = options.nowMs() + waitMs;
          task.lastError = 'RATE_LIMITED';
          return outcome({ requests, retries, skipped, persisted, error: { code: 'RATE_LIMITED', segmentId: seg.id } });
        }
        if (retry < maxRetries) {
          retries++;
          await sleep(waitMs);
          continue;
        }
        task.blocked = 'RATE_LIMIT';
        task.resumeAfterMs = options.nowMs() + waitMs;
        task.lastError = 'RATE_LIMITED';
        return outcome({ requests, retries, skipped, persisted, error: { code: 'RATE_LIMITED', segmentId: seg.id } });
      }
      if (response.status === 402) {
        task.blocked = 'PAID';
        task.lastError = 'PAID_REQUIRED';
        task.results[seg.id] = { ...prior, status: 'failed', error: 'PAID_REQUIRED', attempts };
        return outcome({ requests, retries, skipped, persisted, error: { code: 'PAID_REQUIRED', segmentId: seg.id } });
      }
      if (response.status === 401 || response.status === 403) {
        task.blocked = 'AUTH';
        task.lastError = 'HTTP_UNAUTHORIZED';
        task.results[seg.id] = { ...prior, status: 'failed', error: 'HTTP_UNAUTHORIZED', attempts };
        return outcome({ requests, retries, skipped, persisted, error: { code: 'HTTP_UNAUTHORIZED', segmentId: seg.id } });
      }
      if (response.status >= 500) {
        if (retry < maxRetries) {
          retries++;
          await sleep(Math.min(1000, 50 * 2 ** retry));
          continue;
        }
        task.results[seg.id] = { ...prior, status: 'failed', error: 'HTTP_5XX', attempts };
        task.blocked = 'NETWORK';
        task.lastError = 'HTTP_5XX';
        return outcome({ requests, retries, skipped, persisted, error: { code: 'HTTP_5XX', segmentId: seg.id } });
      }
      if (response.status !== 200) {
        const code = `HTTP_${response.status}`;
        task.results[seg.id] = { ...prior, status: 'failed', error: code, attempts };
        task.lastError = code;
        return outcome({ requests, retries, skipped, persisted, error: { code, segmentId: seg.id } });
      }
      const parsed = adapter.parseResponse(response);
      if (!parsed.ok) {
        task.results[seg.id] = { ...prior, status: 'failed', error: parsed.error.code, attempts };
        task.lastError = parsed.error.code;
        return outcome({ requests, retries, skipped, persisted, error: { code: parsed.error.code, segmentId: seg.id } });
      }
      const result: SegmentResult = { status: 'done', translation: parsed.value.translation, attempts };
      // Idempotent per segment id: a duplicate response never double counts or double persists.
      if (task.results[seg.id]!.status !== 'done') {
        task.results[seg.id] = result;
        task.quotaUsed += unitOf(adapter, seg.text);
        if (options.onPersist) await options.onPersist(seg.id, result);
        persisted++;
      }
      settled = true;
    }
    if (!settled) {
      task.lastError = 'RETRY_EXHAUSTED';
      return outcome({ requests, retries, skipped, persisted, error: { code: 'RETRY_EXHAUSTED', segmentId: seg.id } });
    }
  }
  return doneOutcome();
}
