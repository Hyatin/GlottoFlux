/**
 * Phase II-1A direct client translation orchestration (free, key-less services).
 * Pure segmentation, UTF-8 byte checks, quota preflight, bounded retry/rate-limit handling,
 * resumable gap processing, duplicate-safe persistence and revocation checks.
 * No credentials, no automatic paid use and no cross-service fallback.
 */
import { canonical } from '@glottoflux/contracts';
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
export type SegmentAssessment = 'auto' | 'needs_review';
export type SegmentResult = Readonly<{
  status: SegmentStatus;
  translation?: string;
  error?: string;
  attempts: number;
  /** Canonical identity of the segment input this result belongs to. */
  inputKey?: string;
  assessment?: SegmentAssessment;
  flags?: readonly string[];
}>;
export type DirectTaskBlock =
  | 'QUOTA'
  | 'RATE_LIMIT'
  | 'AUTH'
  | 'NETWORK'
  | 'PAID'
  | 'CANCELLED'
  | 'POLICY'
  | 'CORRUPT'
  | 'REVIEW'
  | 'RECONCILE';

/** Reliable task identity: unrelated task identities never inherit old results. */
export type TaskIdentity = Readonly<{
  schemaVersion: 1;
  bookId: Id;
  contentVersionId: Id;
  languagePair: LanguagePair;
  adapterId: Id;
  adapterVersion: Id;
  providerId: Id;
  serviceProfileId: Id;
  serviceProfileVersion: Id;
  modelRef?: Id;
  paramsVersion?: Id;
  promptRef?: Id;
  glossaryRef?: Id;
  contextRefs?: readonly Id[];
  generationConfig?: Readonly<Record<string, string>>;
}>;
export type DirectTask = Readonly<{
  schemaVersion: 1;
  key: string;
  identity: TaskIdentity;
  bookId: Id;
  contentVersionId: Id;
  languagePair: LanguagePair;
  segments: readonly TranslationSegment[];
  results: Readonly<Record<Id, SegmentResult>>;
  quotaUsed: number;
  blocked?: DirectTaskBlock;
  resumeAfterMs?: number;
  lastError?: string;
  /** Set when a request may have reached the provider but its result was discarded. */
  quotaUncertain?: boolean;
  /** Segments whose provider response was discarded (bounded to current task segments). */
  quotaUncertainSegments?: readonly Id[];
  /** User-confirmed external charges recorded during unknown-result reconciliation. */
  reconciledMinor?: number;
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

export type SendContext = Readonly<{ segmentId: Id; phase: 'initial' | 'retry' | 'resume'; attempt: number }>;
export type BudgetReservationHandle = Readonly<{ release?: () => void | Result<void> }>;
export type QuotaReconciliation = Readonly<{
  state: 'charged' | 'not_charged';
  /** Required for potentially paid/unknown-cost services. */
  chargedMinor?: number;
  /** Explicit user confirmation required for potentially paid reconciliation. */
  userConfirmed?: boolean;
}>;

/** Bounded shared provider rate-limit deadlines (e.g. multiple tasks/process tabs). */
export class RateLimitStore {
  readonly #until = new Map<string, number>();
  constructor(readonly maxEntries = 256) {}
  waitUntil(key: string, nowMs: number): number | undefined {
    const until = this.#until.get(key);
    if (until === undefined) return undefined;
    if (until <= nowMs) {
      this.#until.delete(key);
      return undefined;
    }
    return until;
  }
  record(key: string, untilMs: number, nowMs: number): void {
    const existing = this.#until.get(key);
    if (existing === undefined || untilMs > existing) this.#until.set(key, untilMs);
    for (const [k, until] of this.#until) if (until <= nowMs) this.#until.delete(k);
    while (this.#until.size > this.maxEntries) {
      const oldest = this.#until.keys().next().value;
      if (oldest === undefined) break;
      this.#until.delete(oldest);
    }
  }
  size(): number {
    return this.#until.size;
  }
}

export function rateLimitKey(providerId: Id, adapter: Pick<DirectAdapter, 'id' | 'endpointHost'>): string {
  return canonical([providerId, adapter.id, adapter.endpointHost]);
}

const byteLength = (s: string) => new TextEncoder().encode(s).length;
const charLength = (s: string) => [...s].length;
const DEFAULT_FIELDS = ['selected_passage'] as const;
const ZERO_WIDTH = /[\u200b-\u200d\ufeff]/g;
const visible = (s: string) => s.replace(ZERO_WIDTH, '').trim().length > 0;
const segmentInputKey = (s: TranslationSegment) =>
  canonical({
    id: s.id,
    chapterId: s.chapterId ?? null,
    range: s.range ?? null,
    text: s.text,
  });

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
    if (!data || typeof data !== 'object' || Array.isArray(data))
      return { ok: false, error: { code: 'INVALID_RESPONSE' } };
    const o = data as Record<string, unknown>;
    const status = o.responseStatus;
    if (o.quotaFinished !== undefined && typeof o.quotaFinished !== 'boolean')
      return { ok: false, error: { code: 'INVALID_RESPONSE', detail: 'quotaFinished' } };
    if (
      o.exception_code !== undefined &&
      o.exception_code !== null &&
      o.exception_code !== 0 &&
      o.exception_code !== '0' &&
      o.exception_code !== ''
    )
      return { ok: false, error: { code: 'PROVIDER_ERROR', detail: String(o.exception_code) } };
    if (
      typeof o.responseDetails === 'string' &&
      /error|invalid|quota|warning|unsupported|not supported/i.test(o.responseDetails)
    )
      return { ok: false, error: { code: 'PROVIDER_ERROR', detail: o.responseDetails.slice(0, 120) } };
    if (o.quotaFinished === true) return { ok: false, error: { code: 'QUOTA_EXHAUSTED' } };
    if (status === undefined || status === null || status === '')
      return { ok: false, error: { code: 'INVALID_RESPONSE', detail: 'missing responseStatus' } };
    if (typeof status !== 'number' && typeof status !== 'string')
      return { ok: false, error: { code: 'INVALID_RESPONSE', detail: 'responseStatus' } };
    if (Number(status) === 429) return { ok: false, error: { code: 'QUOTA_EXHAUSTED' } };
    if (Number(status) !== 200)
      return { ok: false, error: { code: 'SERVICE_ERROR', detail: String(status) } };
    const inner = o.responseData;
    if (!inner || typeof inner !== 'object' || Array.isArray(inner))
      return { ok: false, error: { code: 'INVALID_RESPONSE', detail: 'responseData' } };
    const text = (inner as Record<string, unknown>).translatedText;
    if (typeof text !== 'string' || !visible(text))
      return { ok: false, error: { code: 'EMPTY_TRANSLATION' } };
    if (/MYMEMORY WARNING/i.test(text))
      return { ok: false, error: { code: 'QUOTA_EXHAUSTED' } };
    if (/^<!doctype\s+html|^<html\b|<\/html>/i.test(text.trim()))
      return { ok: false, error: { code: 'ERROR_TEXT_RESPONSE' } };
    return { ok: true, value: { translation: text } };
  },
};

const SCRIPT_PATTERNS: Readonly<Record<string, RegExp>> = {
  han: /\p{Script=Han}/u,
  kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
  hangul: /\p{Script=Hangul}/u,
  latin: /\p{Script=Latin}/u,
  cyrillic: /\p{Script=Cyrillic}/u,
  arabic: /\p{Script=Arabic}/u,
  devanagari: /\p{Script=Devanagari}/u,
  greek: /\p{Script=Greek}/u,
  hebrew: /\p{Script=Hebrew}/u,
  thai: /\p{Script=Thai}/u,
};
const LATIN_LANGUAGES = [
  'en', 'fr', 'de', 'es', 'pt', 'it', 'nl', 'sv', 'da', 'no', 'nb', 'nn', 'fi', 'pl', 'cs', 'tr',
  'vi', 'id', 'ms', 'tl', 'sw', 'hu', 'ro', 'ca', 'et', 'lv', 'lt', 'sl', 'sk', 'hr', 'is', 'mt',
];
function targetScripts(language: string): readonly string[] | null {
  const primary = language.toLowerCase().split(/[-_]/)[0] ?? '';
  if (primary === 'zh') return ['han'];
  if (primary === 'ja') return ['han', 'kana'];
  if (primary === 'ko') return ['hangul'];
  if (primary === 'ru' || primary === 'uk' || primary === 'bg' || primary === 'sr') return ['cyrillic'];
  if (primary === 'ar' || primary === 'fa' || primary === 'ur') return ['arabic'];
  if (primary === 'hi' || primary === 'mr' || primary === 'ne') return ['devanagari'];
  if (primary === 'el') return ['greek'];
  if (primary === 'he' || primary === 'yi') return ['hebrew'];
  if (primary === 'th') return ['thai'];
  if (LATIN_LANGUAGES.includes(primary)) return ['latin'];
  return null;
}
const ERROR_TEXT =
  /^(?:error|exception|internal server error|bad gateway|service unavailable|too many requests|quota (?:exceeded|exhausted|finished)|invalid (?:request|language|key|api)|not supported|mymemory warning)\b/i;
const normalizeText = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim();

/**
 * Automatic technical checks are not an accuracy claim. Hard failures reject the result;
 * uncertain or suspicious results are marked `needs_review` with explicit flags.
 */
export function assessTranslation(
  sourceText: string,
  translation: string,
  pair: LanguagePair,
): Result<{ assessment: SegmentAssessment; flags: readonly string[] }> {
  if (typeof translation !== 'string' || !visible(translation))
    return { ok: false, error: { code: 'EMPTY_TRANSLATION' } };
  if (translation.length > Math.max(1000, charLength(sourceText) * 20))
    return { ok: false, error: { code: 'ABNORMAL_TRANSLATION_LENGTH' } };
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(translation))
    return { ok: false, error: { code: 'INVALID_TRANSLATION_CHARS' } };
  const trimmed = translation.trim();
  if (/^<!doctype\s+html|^<html\b|<\/html>|\?>$/i.test(trimmed))
    return { ok: false, error: { code: 'ERROR_TEXT_RESPONSE' } };
  if (ERROR_TEXT.test(trimmed) && trimmed.length <= 300)
    return { ok: false, error: { code: 'ERROR_TEXT_RESPONSE' } };
  const flags: string[] = [];
  if (
    pair.source !== pair.target &&
    charLength(normalizeText(sourceText)) >= 6 &&
    normalizeText(sourceText).toLowerCase() === normalizeText(translation).toLowerCase()
  )
    flags.push('UNCHANGED_SOURCE');
  const scripts = targetScripts(pair.target);
  const hasLetters = /\p{L}/u.test(translation);
  if (scripts === null) {
    flags.push('LANGUAGE_UNCERTAIN');
  } else {
    const matched = scripts.some((name) => SCRIPT_PATTERNS[name]?.test(translation));
    if (!matched) {
      if (hasLetters)
        return { ok: false, error: { code: 'TARGET_LANGUAGE_MISMATCH', detail: pair.target } };
      flags.push('LANGUAGE_UNCERTAIN');
    }
  }
  return { ok: true, value: { assessment: flags.length ? 'needs_review' : 'auto', flags } };
}

export type RunOptions = Readonly<{
  adapter: DirectAdapter;
  transport: DirectTransport;
  profile: Pick<AiServiceProfile, 'id' | 'version' | 'providerId' | 'cost' | 'connection'>;
  providerId?: string;
  grant: ExternalAuthorizationGrant;
  contentVersionId: string;
  bookId: string;
  fields?: readonly string[];
  /** Explicit pair; defaults to the first grant language pair for compatibility. */
  languagePair?: LanguagePair;
  modelRef?: string;
  paramsVersion?: string;
  promptRef?: string;
  glossaryRef?: string;
  contextRefs?: readonly string[];
  generationConfig?: Readonly<Record<string, string>>;
  nowMs: () => number;
  wallNowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  maxRetries?: number;
  maxRetryWaitMs?: number;
  allowPaid?: boolean;
  initialQuotaUsed?: number;
  onPersist?: (segmentId: Id, result: SegmentResult) => void | Promise<void>;
  /** Test/host hook invoked immediately before each outbound request. */
  beforeRequest?: (segmentId: Id) => void | Promise<void>;
  /**
   * Pure permission check (must not mutate budget or other side-effect state). It may be
   * invoked before and after async waits, and is always followed by a synchronous final check.
   */
  authorize?: (context: SendContext) => Result<void> | Promise<Result<void>>;
  /**
   * Side-effectful budget reservation hook, executed synchronously at most once per actual
   * outbound request attempt (never once per pure permission check).
   */
  reserveBudget?: (context: SendContext) => Result<BudgetReservationHandle | void>;
  /** Called once to safely release a reservation when the final pre-send check fails. */
  releaseBudget?: (context: SendContext) => void | Result<void>;
  /**
   * Explicit reconciliation for a previous unknown provider result. Required before resuming
   * finite-quota or potentially paid services; definite-free local/no-quota services may resume.
   */
  reconcileUnknown?: QuotaReconciliation;
  /** Explicitly acknowledge a repeated-output review pause to continue processing. */
  acknowledgeRepeatedOutput?: boolean;
  localOnly?: boolean | (() => boolean);
  serviceEnabled?: boolean | (() => boolean);
  rateLimitStore?: RateLimitStore;
}>;
export type RunOutcome = Readonly<{
  task: DirectTask;
  requests: number;
  retries: number;
  skipped: number;
  persisted: number;
  needsReview: number;
  autoAccepted: number;
  error?: { code: string; segmentId?: Id };
}>;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
const unitOf = (adapter: DirectAdapter, text: string) =>
  adapter.unit === 'bytes' ? byteLength(text) : charLength(text);
const isPlainObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

function validateSegments(input: unknown): Result<readonly TranslationSegment[]> {
  if (!Array.isArray(input)) return { ok: false, error: { code: 'INVALID_SEGMENTS' } };
  const seen = new Set<string>();
  const out: TranslationSegment[] = [];
  for (const raw of input) {
    if (!isPlainObject(raw)) return { ok: false, error: { code: 'INVALID_SEGMENTS' } };
    const allowed = ['id', 'chapterId', 'range', 'text'];
    if (Object.keys(raw).some((k) => !allowed.includes(k)))
      return { ok: false, error: { code: 'INVALID_SEGMENTS', detail: 'unknown field' } };
    if (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > 512)
      return { ok: false, error: { code: 'INVALID_SEGMENTS', detail: 'id' } };
    if (seen.has(raw.id)) return { ok: false, error: { code: 'DUPLICATE_SEGMENT_ID', path: raw.id } };
    seen.add(raw.id);
    if (typeof raw.text !== 'string' || !visible(raw.text))
      return { ok: false, error: { code: 'EMPTY_SEGMENT', path: raw.id } };
    if (raw.chapterId !== undefined && (typeof raw.chapterId !== 'string' || !raw.chapterId.trim()))
      return { ok: false, error: { code: 'INVALID_SEGMENTS', detail: 'chapterId' } };
    let range: Range | undefined;
    if (raw.range !== undefined) {
      if (!isPlainObject(raw.range)) return { ok: false, error: { code: 'INVALID_SEGMENTS', detail: 'range' } };
      if (Object.keys(raw.range).some((k) => !['contentVersionId', 'start', 'end'].includes(k)))
        return { ok: false, error: { code: 'INVALID_SEGMENTS', detail: 'range' } };
      const { contentVersionId, start, end } = raw.range;
      if (
        typeof contentVersionId !== 'string' ||
        !contentVersionId.trim() ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        (start as number) < 0 ||
        (end as number) <= (start as number)
      )
        return { ok: false, error: { code: 'INVALID_SEGMENTS', detail: 'range' } };
      range = { contentVersionId, start: start as number, end: end as number };
    }
    out.push({
      id: raw.id,
      text: raw.text,
      ...(raw.chapterId !== undefined ? { chapterId: raw.chapterId as string } : {}),
      ...(range ? { range } : {}),
    });
  }
  return { ok: true, value: out };
}

function validatePreviousTask(input: unknown): Result<DirectTask> {
  const corrupt = (detail?: string): Result<DirectTask> => ({
    ok: false,
    error: { code: 'CORRUPT_TASK', ...(detail ? { detail } : {}) },
  });
  if (!isPlainObject(input) || input.schemaVersion !== 1) return corrupt('schemaVersion');
  const allowed = [
    'schemaVersion', 'key', 'identity', 'bookId', 'contentVersionId', 'languagePair', 'segments',
    'results', 'quotaUsed', 'blocked', 'resumeAfterMs', 'lastError', 'quotaUncertain',
    'quotaUncertainSegments', 'reconciledMinor',
  ];
  if (Object.keys(input).some((k) => !allowed.includes(k))) return corrupt('unknown field');
  const ident = input.identity;
  if (!isPlainObject(ident) || ident.schemaVersion !== 1) return corrupt('identity');
  const idFields = [
    'bookId', 'contentVersionId', 'adapterId', 'adapterVersion', 'providerId',
    'serviceProfileId', 'serviceProfileVersion',
  ];
  for (const k of idFields)
    if (typeof ident[k] !== 'string' || !(ident[k] as string).trim() || (ident[k] as string).length > 512)
      return corrupt('identity.' + k);
  if (
    !isPlainObject(ident.languagePair) ||
    typeof ident.languagePair.source !== 'string' ||
    !ident.languagePair.source ||
    typeof ident.languagePair.target !== 'string' ||
    !ident.languagePair.target
  )
    return corrupt('languagePair');
  for (const k of ['modelRef', 'paramsVersion', 'promptRef', 'glossaryRef'])
    if (ident[k] !== undefined && (typeof ident[k] !== 'string' || !(ident[k] as string).trim()))
      return corrupt('identity.' + k);
  if (ident.contextRefs !== undefined) {
    if (!Array.isArray(ident.contextRefs) || ident.contextRefs.some((x) => typeof x !== 'string' || !x))
      return corrupt('contextRefs');
  }
  if (ident.generationConfig !== undefined) {
    if (!isPlainObject(ident.generationConfig) || Object.values(ident.generationConfig).some((x) => typeof x !== 'string'))
      return corrupt('generationConfig');
  }
  if (typeof input.key !== 'string' || !input.key || input.key.length > 8192 || input.key !== canonical(ident))
    return corrupt('key');
  if (input.bookId !== ident.bookId || input.contentVersionId !== ident.contentVersionId)
    return corrupt('task identity fields');
  if (!isPlainObject(input.languagePair) || canonical(input.languagePair) !== canonical(ident.languagePair))
    return corrupt('task languagePair');
  const segCheck = validateSegments(input.segments);
  if (!segCheck.ok) return corrupt('segments');
  if (!isPlainObject(input.results)) return corrupt('results');
  const resultKeys = Object.keys(input.results);
  if (resultKeys.length !== segCheck.value.length) return corrupt('results count');
  const segById = new Map(segCheck.value.map((s) => [s.id, s]));
  const resultAllowed = ['status', 'translation', 'error', 'attempts', 'inputKey', 'assessment', 'flags'];
  for (const k of resultKeys) {
    const seg = segById.get(k);
    if (!seg) return corrupt('unknown result id');
    const r = input.results[k];
    if (!isPlainObject(r)) return corrupt('result');
    if (Object.keys(r).some((x) => !resultAllowed.includes(x))) return corrupt('result field');
    if (!['pending', 'done', 'failed', 'skipped'].includes(r.status as string)) return corrupt('status');
    if (!Number.isSafeInteger(r.attempts) || (r.attempts as number) < 0) return corrupt('attempts');
    if (r.inputKey !== segmentInputKey(seg)) return corrupt('inputKey');
    if (r.status === 'done') {
      if (typeof r.translation !== 'string' || !visible(r.translation)) return corrupt('translation');
      if (r.assessment !== undefined && !['auto', 'needs_review'].includes(r.assessment as string))
        return corrupt('assessment');
      if (r.flags !== undefined && (!Array.isArray(r.flags) || r.flags.some((x) => typeof x !== 'string')))
        return corrupt('flags');
    } else if (r.translation !== undefined) return corrupt('unexpected translation');
    if (r.error !== undefined && typeof r.error !== 'string') return corrupt('error');
  }
  if (!Number.isSafeInteger(input.quotaUsed) || (input.quotaUsed as number) < 0) return corrupt('quotaUsed');
  if (
    input.resumeAfterMs !== undefined &&
    (!Number.isSafeInteger(input.resumeAfterMs) || (input.resumeAfterMs as number) < 0)
  )
    return corrupt('resumeAfterMs');
  if (
    input.blocked !== undefined &&
    !['QUOTA', 'RATE_LIMIT', 'AUTH', 'NETWORK', 'PAID', 'CANCELLED', 'POLICY', 'CORRUPT', 'REVIEW', 'RECONCILE'].includes(
      input.blocked as string,
    )
  )
    return corrupt('blocked');
  if (input.lastError !== undefined && typeof input.lastError !== 'string') return corrupt('lastError');
  if (input.quotaUncertain !== undefined && typeof input.quotaUncertain !== 'boolean')
    return corrupt('quotaUncertain');
  if (input.quotaUncertainSegments !== undefined) {
    if (
      !Array.isArray(input.quotaUncertainSegments) ||
      input.quotaUncertainSegments.some(
        (x) => typeof x !== 'string' || !x.trim() || x.length > 512,
      ) ||
      new Set(input.quotaUncertainSegments).size !== input.quotaUncertainSegments.length
    )
      return corrupt('quotaUncertainSegments');
  }
  if (
    input.reconciledMinor !== undefined &&
    (!Number.isSafeInteger(input.reconciledMinor) || (input.reconciledMinor as number) < 0)
  )
    return corrupt('reconciledMinor');
  return { ok: true, value: structuredClone(input) as unknown as DirectTask };
}

function parseRetryAfterMs(
  headers: Readonly<Record<string, string>>,
  wallNowMs: number,
): number | undefined {
  const raw = Object.entries(headers).find(([k]) => k.toLowerCase() === 'retry-after')?.[1];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.max(0, Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - wallNowMs);
  return undefined;
}

export async function runDirectTranslation(
  segmentsInput: readonly TranslationSegment[],
  options: RunOptions,
  previous?: DirectTask,
): Promise<RunOutcome> {
  const adapter = options.adapter;
  const firstLanguage = options.grant.languages[0];
  const pair: LanguagePair = options.languagePair ??
    (firstLanguage ? { source: firstLanguage.source, target: firstLanguage.target } : { source: '', target: '' });
  const effectiveProvider = options.providerId ?? options.profile.providerId;
  const identity: TaskIdentity = {
    schemaVersion: 1,
    bookId: options.bookId,
    contentVersionId: options.contentVersionId,
    languagePair: { source: pair.source, target: pair.target },
    adapterId: adapter.id,
    adapterVersion: adapter.version,
    providerId: effectiveProvider,
    serviceProfileId: options.profile.id,
    serviceProfileVersion: options.profile.version,
    ...(options.modelRef ? { modelRef: options.modelRef } : {}),
    ...(options.paramsVersion ? { paramsVersion: options.paramsVersion } : {}),
    ...(options.promptRef ? { promptRef: options.promptRef } : {}),
    ...(options.glossaryRef ? { glossaryRef: options.glossaryRef } : {}),
    ...(options.contextRefs ? { contextRefs: [...options.contextRefs] } : {}),
    ...(options.generationConfig ? { generationConfig: { ...options.generationConfig } } : {}),
  };
  const key = canonical(identity);
  const segCheck = validateSegments(segmentsInput);
  const freshResults = (validSegs: readonly TranslationSegment[]): Record<Id, SegmentResult> =>
    Object.fromEntries(
      validSegs.map((s) => [s.id, { status: 'pending' as const, attempts: 0, inputKey: segmentInputKey(s) }]),
    );
  const task: {
    schemaVersion: 1;
    key: string;
    identity: TaskIdentity;
    bookId: string;
    contentVersionId: string;
    languagePair: LanguagePair;
    segments: readonly TranslationSegment[];
    results: Record<Id, SegmentResult>;
    quotaUsed: number;
    blocked?: DirectTaskBlock;
    resumeAfterMs?: number;
    lastError?: string;
    quotaUncertain?: boolean;
    quotaUncertainSegments?: readonly Id[];
    reconciledMinor?: number;
  } = {
    schemaVersion: 1,
    key,
    identity,
    bookId: options.bookId,
    contentVersionId: options.contentVersionId,
    languagePair: { source: pair.source, target: pair.target },
    segments: segCheck.ok ? segCheck.value : [],
    results: segCheck.ok ? freshResults(segCheck.value) : {},
    quotaUsed: options.initialQuotaUsed ?? 0,
  };
  let requests = 0,
    retries = 0,
    skipped = 0,
    persisted = 0;
  const outcome = (extra: Partial<RunOutcome> = {}): RunOutcome => {
    const results = Object.fromEntries(Object.entries(task.results).map(([k, v]) => [k, { ...v }]));
    let needsReview = 0,
      autoAccepted = 0;
    for (const r of Object.values(results)) {
      if (r.status !== 'done') continue;
      if (r.assessment === 'needs_review') needsReview++;
      else autoAccepted++;
    }
    return {
      task: { ...task, segments: [...task.segments], results },
      requests,
      retries,
      skipped,
      persisted,
      needsReview,
      autoAccepted,
      ...extra,
    };
  };
  const fail = (code: string, segmentId?: Id, block?: DirectTaskBlock): RunOutcome => {
    if (block) task.blocked = block;
    task.lastError = code;
    return outcome({ error: { code, ...(segmentId ? { segmentId } : {}) } });
  };
  const markQuotaUncertain = (segmentId: Id): void => {
    task.quotaUncertain = true;
    const ids = new Set(task.quotaUncertainSegments ?? []);
    ids.add(segmentId);
    task.quotaUncertainSegments = [...ids];
  };
  if (!segCheck.ok) return fail(segCheck.error.code, segCheck.error.path, 'CORRUPT');
  const segments = segCheck.value;

  let previousValid: DirectTask | undefined;
  if (previous !== undefined) {
    let checked: Result<DirectTask>;
    try {
      checked = validatePreviousTask(previous);
    } catch {
      checked = { ok: false, error: { code: 'CORRUPT_TASK' } };
    }
    if (!checked.ok) return fail('CORRUPT_TASK', undefined, 'CORRUPT');
    previousValid = checked.value;
  }

  let previousSame = false;
  if (previousValid && previousValid.key === key) {
    previousSame = true;
    task.quotaUsed = previousValid.quotaUsed;
    if (previousValid.resumeAfterMs !== undefined) task.resumeAfterMs = previousValid.resumeAfterMs;
    for (const s of segments) {
      const inputKey = segmentInputKey(s);
      const prevSeg = previousValid.segments.find((x) => x.id === s.id);
      const prevResult = previousValid.results[s.id];
      if (prevSeg && segmentInputKey(prevSeg) === inputKey && prevResult && prevResult.inputKey === inputKey) {
        task.results[s.id] = { ...prevResult };
      } else {
        task.results[s.id] = { status: 'pending', attempts: 0, inputKey };
      }
    }
  }

  if (previousSame && previousValid) {
    if (previousValid.quotaUncertain === true) {
      task.quotaUncertain = true;
      if (previousValid.quotaUncertainSegments)
        task.quotaUncertainSegments = [...previousValid.quotaUncertainSegments];
    }
    if (previousValid.reconciledMinor !== undefined)
      task.reconciledMinor = previousValid.reconciledMinor;
  }
  if (previousSame && previousValid?.quotaUncertain === true) {
    const uncertainIds = previousValid.quotaUncertainSegments ?? [];
    const definitelyNoQuota =
      options.profile.connection === 'local' ||
      (options.profile.cost.kind === 'free' && adapter.anonymousDailyLimit === null);
    const potentiallyPaidService =
      options.profile.cost.kind === 'metered' || options.profile.cost.kind === 'unknown';
    if (definitelyNoQuota) {
      delete task.quotaUncertain;
      delete task.quotaUncertainSegments;
    } else {
      const rejectReconciliation = () => {
        task.quotaUncertain = true;
        if (uncertainIds.length) task.quotaUncertainSegments = [...uncertainIds];
        return fail('QUOTA_RECONCILIATION_REQUIRED', undefined, 'RECONCILE');
      };
      const rec = options.reconcileUnknown;
      if (!rec) return rejectReconciliation();
      if (rec.state !== 'charged' && rec.state !== 'not_charged') return rejectReconciliation();
      if (potentiallyPaidService) {
        if (
          rec.userConfirmed !== true ||
          !Number.isSafeInteger(rec.chargedMinor) ||
          (rec.chargedMinor as number) < 0
        )
          return rejectReconciliation();
      }
      if (rec.state === 'charged') {
        if (adapter.anonymousDailyLimit !== null) {
          const ids = uncertainIds.length
            ? uncertainIds
            : segments.filter((s) => task.results[s.id]?.status !== 'done').map((s) => s.id);
          let extra = 0;
          for (const id of ids) {
            const seg = segments.find((s) => s.id === id);
            if (seg) extra += unitOf(adapter, seg.text);
          }
          // Conservative metering for finite free quota: assume the provider processed
          // the uncertain segment(s) once before allowing further requests.
          task.quotaUsed += extra;
        }
        if (potentiallyPaidService && rec.chargedMinor !== undefined)
          task.reconciledMinor = (task.reconciledMinor ?? 0) + rec.chargedMinor;
      }
      delete task.quotaUncertain;
      delete task.quotaUncertainSegments;
    }
  }

  if (previousSame && previousValid?.blocked === 'REVIEW' && options.acknowledgeRepeatedOutput !== true)
    return fail('REPEATED_OUTPUT_REVIEW', undefined, 'REVIEW');

  const free = assertFreeProfile(options.profile, options.allowPaid === true);
  if (!free.ok) return fail(free.error.code, undefined, 'PAID');
  if (options.grant.purpose !== 'translation') return fail('PURPOSE_NOT_AUTHORIZED', undefined, 'AUTH');
  if (
    options.grant.serviceProfileId !== options.profile.id ||
    options.grant.serviceProfileVersion !== options.profile.version ||
    options.grant.providerId !== effectiveProvider
  )
    return fail('SERVICE_MISMATCH', undefined, 'AUTH');
  if (!options.grant.languages.some((l) => l.source === pair.source && l.target === pair.target))
    return fail('LANGUAGE_NOT_AUTHORIZED', undefined, 'AUTH');
  const fields = options.fields ?? DEFAULT_FIELDS;
  const now = () => options.nowMs();
  const wallNow = () => (options.wallNowMs ? options.wallNowMs() : now());
  const localProfile = () => (options.profile as { connection?: string }).connection === 'local';
  const disabledProfile = () => {
    const p = options.profile as { enabled?: boolean; disabled?: boolean };
    return p.disabled === true || p.enabled === false;
  };
  const storeKey = rateLimitKey(effectiveProvider, adapter);
  const initialGrantId = options.grant.id;
  const initialGrantVersion = options.grant.version;
  const initialAdapterIdentity = {
    id: adapter.id,
    version: adapter.version,
    providerId: adapter.providerId,
    endpointHost: adapter.endpointHost,
  };
  const flagValue = (v: boolean | (() => boolean) | undefined, fallback: boolean) =>
    v === undefined ? fallback : typeof v === 'function' ? v() : v;
  const authFor = (seg: TranslationSegment) => {
    const currentProfile = options.profile;
    const currentProvider = options.providerId ?? currentProfile.providerId;
    return authorizeOutbound(
      options.grant,
      {
        grantId: options.grant.id,
        grantVersion: options.grant.version,
        purpose: 'translation',
        serviceProfileId: currentProfile.id,
        serviceProfileVersion: currentProfile.version,
        providerId: currentProvider,
        bookId: options.bookId,
        language: pair,
        fields,
        ...(seg.range ? { range: seg.range } : {}),
      },
      now(),
    );
  };
  type SendFailure = { ok: false; code: string; block: DirectTaskBlock; resumeAfterMs?: number };
  const mapGuardFailure = (code: string): DirectTaskBlock =>
    /GRANT|AUTH|UNAUTHORIZED/i.test(code) ? 'AUTH' : /PAID|QUOTA/i.test(code) ? 'PAID' : 'POLICY';
  /** Purely synchronous real-time state verification (no awaits, no side effects). */
  const syncCheck = (seg: TranslationSegment): { ok: true } | SendFailure => {
    if (options.signal?.aborted) return { ok: false, code: 'CANCELLED', block: 'CANCELLED' };
    if (flagValue(options.localOnly, false) || localProfile())
      return { ok: false, code: 'LOCAL_MODE', block: 'POLICY' };
    if (!flagValue(options.serviceEnabled, true) || disabledProfile())
      return { ok: false, code: 'SERVICE_DISABLED', block: 'POLICY' };
    if (options.grant.id !== initialGrantId || options.grant.version !== initialGrantVersion)
      return { ok: false, code: 'GRANT_VERSION_MISMATCH', block: 'AUTH' };
    if (
      adapter.id !== initialAdapterIdentity.id ||
      adapter.version !== initialAdapterIdentity.version ||
      adapter.providerId !== initialAdapterIdentity.providerId ||
      adapter.endpointHost !== initialAdapterIdentity.endpointHost ||
      options.profile.id !== identity.serviceProfileId ||
      options.profile.version !== identity.serviceProfileVersion ||
      (options.providerId ?? options.profile.providerId) !== identity.providerId
    )
      return { ok: false, code: 'SERVICE_MISMATCH', block: 'AUTH' };
    const freeNow = assertFreeProfile(options.profile, options.allowPaid === true);
    if (!freeNow.ok) return { ok: false, code: freeNow.error.code, block: 'PAID' };
    if (options.rateLimitStore) {
      const until = options.rateLimitStore.waitUntil(storeKey, now());
      if (until !== undefined && until > now())
        return { ok: false, code: 'RATE_LIMITED', block: 'RATE_LIMIT', resumeAfterMs: until };
    }
    if (task.resumeAfterMs !== undefined && now() < task.resumeAfterMs)
      return { ok: false, code: 'RATE_LIMITED', block: 'RATE_LIMIT', resumeAfterMs: task.resumeAfterMs };
    const auth = authFor(seg);
    if (!auth.ok) return { ok: false, code: auth.error.code, block: 'AUTH' };
    return { ok: true };
  };
  const checkSend = async (
    seg: TranslationSegment,
    phase: SendContext['phase'],
    attempt: number,
  ): Promise<{ ok: true } | SendFailure> => {
    const before = syncCheck(seg);
    if (!before.ok) return before;
    if (options.authorize) {
      let guard: Result<void>;
      try {
        guard = await options.authorize({ segmentId: seg.id, phase, attempt });
      } catch {
        guard = { ok: false, error: { code: 'AUTHORIZATION_CHECK_FAILED' } };
      }
      if (!guard.ok)
        return { ok: false, code: guard.error.code, block: mapGuardFailure(guard.error.code) };
    }
    // Synchronous final verification after all async waits (including async guard hooks).
    const after = syncCheck(seg);
    if (!after.ok) return after;
    if (options.signal?.aborted) return { ok: false, code: 'CANCELLED', block: 'CANCELLED' };
    return { ok: true };
  };

  for (const s of segments) {
    const bytes = byteLength(s.text);
    if (adapter.maxSegmentBytes !== undefined && bytes > adapter.maxSegmentBytes)
      return fail('SEGMENT_EXCEEDS_LIMIT', s.id);
    if (adapter.maxSegmentChars !== undefined && charLength(s.text) > adapter.maxSegmentChars)
      return fail('SEGMENT_EXCEEDS_LIMIT', s.id);
  }
  if (options.signal?.aborted) return fail('CANCELLED', undefined, 'CANCELLED');
  if (flagValue(options.localOnly, false) || localProfile()) return fail('LOCAL_MODE', undefined, 'POLICY');
  if (!flagValue(options.serviceEnabled, true) || disabledProfile())
    return fail('SERVICE_DISABLED', undefined, 'POLICY');
  if (task.resumeAfterMs !== undefined && now() < task.resumeAfterMs)
    return fail('RATE_LIMITED', undefined, 'RATE_LIMIT');
  if (task.resumeAfterMs !== undefined && now() >= task.resumeAfterMs) delete task.resumeAfterMs;
  if (options.rateLimitStore) {
    const until = options.rateLimitStore.waitUntil(storeKey, now());
    if (until !== undefined && until > now()) {
      task.resumeAfterMs = until;
      return fail('RATE_LIMITED', undefined, 'RATE_LIMIT');
    }
  }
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
  const REASONABLE_DUPLICATE_MAX_CHARS = 24;
  const REASONABLE_DUPLICATE_MAX_STREAK = 2;
  const REPEATED_OUTPUT_BURST_LIMIT = 5;
  const seenOutputs = new Map<string, string>();
  let lastOutputKey: string | undefined;
  let lastSourceKey: string | undefined;
  let repeatStreak = 0;
  for (const seg of segments) {
    const r = task.results[seg.id];
    if (!r || r.status !== 'done' || !r.translation) continue;
    const outputKey = normalizeText(r.translation);
    const sourceKey = normalizeText(seg.text);
    if (!seenOutputs.has(outputKey)) seenOutputs.set(outputKey, sourceKey);
    if (lastOutputKey === undefined) {
      lastOutputKey = outputKey;
      lastSourceKey = sourceKey;
      repeatStreak = 0;
    } else if (outputKey === lastOutputKey) {
      if (sourceKey !== lastSourceKey) repeatStreak++;
      lastSourceKey = sourceKey;
    } else {
      lastOutputKey = outputKey;
      lastSourceKey = sourceKey;
      repeatStreak = 0;
    }
  }
  if (options.acknowledgeRepeatedOutput === true) repeatStreak = 0;

  for (const seg of segments) {
    if (options.signal?.aborted) {
      task.blocked = 'CANCELLED';
      task.lastError = 'CANCELLED';
      return outcome({ error: { code: 'CANCELLED', segmentId: seg.id } });
    }
    const current = task.results[seg.id]!;
    if (current.status === 'done') {
      skipped++;
      continue;
    }
    const inputKey = segmentInputKey(seg);
    const req = adapter.buildRequest(seg.text, pair);
    let host: string;
    try {
      const url = new URL(req.url);
      if (url.protocol !== 'https:') {
        task.lastError = 'INSECURE_ENDPOINT';
        return outcome({ error: { code: 'INSECURE_ENDPOINT', segmentId: seg.id } });
      }
      host = url.hostname;
    } catch {
      task.lastError = 'INVALID_ENDPOINT';
      return outcome({ error: { code: 'INVALID_ENDPOINT', segmentId: seg.id } });
    }
    if (host !== adapter.endpointHost) {
      task.lastError = 'ENDPOINT_MISMATCH';
      return outcome({ error: { code: 'ENDPOINT_MISMATCH', segmentId: seg.id } });
    }
    if (
      Object.keys(req.headers).some((k) =>
        ['authorization', 'x-api-key', 'api-key', 'cookie', 'proxy-authorization'].includes(k.toLowerCase()),
      )
    ) {
      task.lastError = 'CREDENTIAL_HEADER_FORBIDDEN';
      return outcome({ error: { code: 'CREDENTIAL_HEADER_FORBIDDEN', segmentId: seg.id } });
    }
    let attempts = current.attempts;
    let settled = false;
    for (let retry = 0; retry <= maxRetries && !settled; retry++) {
      const phase: SendContext['phase'] = retry > 0 ? 'retry' : previousSame ? 'resume' : 'initial';
      const pre = await checkSend(seg, phase, attempts + 1);
      if (!pre.ok) {
        if (pre.resumeAfterMs !== undefined) task.resumeAfterMs = pre.resumeAfterMs;
        task.blocked = pre.block;
        task.lastError = pre.code;
        return outcome({ error: { code: pre.code, segmentId: seg.id } });
      }
      if (options.beforeRequest) {
        try {
          await options.beforeRequest(seg.id);
        } catch {
          task.blocked = 'POLICY';
          task.lastError = 'BEFORE_REQUEST_FAILED';
          return outcome({ error: { code: 'BEFORE_REQUEST_FAILED', segmentId: seg.id } });
        }
      }
      // Async hooks and wait periods may have changed authorization or cancellation.
      const post = await checkSend(seg, phase, attempts + 1);
      if (!post.ok) {
        if (post.resumeAfterMs !== undefined) task.resumeAfterMs = post.resumeAfterMs;
        task.blocked = post.block;
        task.lastError = post.code;
        return outcome({ error: { code: post.code, segmentId: seg.id } });
      }
      let reservedContext: SendContext | undefined;
      let reservationHandle: BudgetReservationHandle | undefined;
      if (options.reserveBudget) {
        const ctx: SendContext = { segmentId: seg.id, phase, attempt: attempts + 1 };
        let reserved: Result<BudgetReservationHandle | void>;
        try {
          reserved = options.reserveBudget(ctx);
        } catch {
          reserved = { ok: false, error: { code: 'BUDGET_RESERVATION_FAILED' } };
        }
        if (!reserved.ok) {
          task.blocked = mapGuardFailure(reserved.error.code);
          task.lastError = reserved.error.code;
          return outcome({ error: { code: reserved.error.code, segmentId: seg.id } });
        }
        reservedContext = ctx;
        const value = reserved.value;
        if (value && typeof value === 'object' && 'release' in value)
          reservationHandle = value as BudgetReservationHandle;
      }
      // Final synchronous verification at the real send site, after all awaits and
      // side-effectful reservation. No awaits between this check and transport().
      const finalSync = syncCheck(seg);
      if (!finalSync.ok) {
        if (reservedContext) {
          try {
            if (reservationHandle?.release) {
              const released = reservationHandle.release();
              void released;
            } else if (options.releaseBudget) {
              const released = options.releaseBudget(reservedContext);
              void released;
            }
          } catch {
            /* reservation release failure must never allow sending */
          }
        }
        if (finalSync.resumeAfterMs !== undefined) task.resumeAfterMs = finalSync.resumeAfterMs;
        task.blocked = finalSync.block;
        task.lastError = finalSync.code;
        return outcome({
          requests,
          retries,
          skipped,
          persisted,
          error: { code: finalSync.code, segmentId: seg.id },
        });
      }
      requests++;
      if (retry > 0) retries++;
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
          markQuotaUncertain(seg.id);
          task.results[seg.id] = { status: 'failed', error: 'CANCELLED', attempts, inputKey };
          return outcome({ requests, retries, skipped, persisted, error: { code: 'CANCELLED', segmentId: seg.id } });
        }
        if (retry < maxRetries) {
          await sleep(Math.min(1000, 50 * 2 ** retry));
          continue;
        }
        task.results[seg.id] = { status: 'failed', error: 'NETWORK_ERROR', attempts, inputKey };
        task.blocked = 'NETWORK';
        task.lastError = 'NETWORK_ERROR';
        return outcome({ requests, retries, skipped, persisted, error: { code: 'NETWORK_ERROR', segmentId: seg.id } });
      }
      if (options.signal?.aborted) {
        task.blocked = 'CANCELLED';
        task.lastError = 'CANCELLED';
        markQuotaUncertain(seg.id);
        task.results[seg.id] = { status: 'failed', error: 'CANCELLED', attempts, inputKey };
        return outcome({ requests, retries, skipped, persisted, error: { code: 'CANCELLED', segmentId: seg.id } });
      }
      if (response.status === 429) {
        const headerWait = parseRetryAfterMs(response.headers, wallNow());
        const waitMs = headerWait ?? 1000 * 2 ** retry;
        task.results[seg.id] = { status: 'pending', error: 'RATE_LIMITED', attempts, inputKey };
        if (waitMs > maxRetryWaitMs) {
          task.blocked = 'RATE_LIMIT';
          task.resumeAfterMs = now() + waitMs;
          if (options.rateLimitStore) options.rateLimitStore.record(storeKey, task.resumeAfterMs, now());
          task.lastError = 'RATE_LIMITED';
          return outcome({ requests, retries, skipped, persisted, error: { code: 'RATE_LIMITED', segmentId: seg.id } });
        }
        if (retry < maxRetries) {
          if (options.rateLimitStore) options.rateLimitStore.record(storeKey, now() + waitMs, now());
          await sleep(waitMs);
          continue;
        }
        task.blocked = 'RATE_LIMIT';
        task.resumeAfterMs = now() + waitMs;
        if (options.rateLimitStore) options.rateLimitStore.record(storeKey, task.resumeAfterMs, now());
        task.lastError = 'RATE_LIMITED';
        return outcome({ requests, retries, skipped, persisted, error: { code: 'RATE_LIMITED', segmentId: seg.id } });
      }
      if (response.status === 402) {
        task.blocked = 'PAID';
        task.lastError = 'PAID_REQUIRED';
        task.results[seg.id] = { status: 'failed', error: 'PAID_REQUIRED', attempts, inputKey };
        return outcome({ requests, retries, skipped, persisted, error: { code: 'PAID_REQUIRED', segmentId: seg.id } });
      }
      if (response.status === 401 || response.status === 403) {
        task.blocked = 'AUTH';
        task.lastError = 'HTTP_UNAUTHORIZED';
        task.results[seg.id] = { status: 'failed', error: 'HTTP_UNAUTHORIZED', attempts, inputKey };
        return outcome({ requests, retries, skipped, persisted, error: { code: 'HTTP_UNAUTHORIZED', segmentId: seg.id } });
      }
      if (response.status >= 500) {
        if (retry < maxRetries) {
          await sleep(Math.min(1000, 50 * 2 ** retry));
          continue;
        }
        task.results[seg.id] = { status: 'failed', error: 'HTTP_5XX', attempts, inputKey };
        task.blocked = 'NETWORK';
        task.lastError = 'HTTP_5XX';
        return outcome({ requests, retries, skipped, persisted, error: { code: 'HTTP_5XX', segmentId: seg.id } });
      }
      if (response.status !== 200) {
        const code = `HTTP_${response.status}`;
        task.results[seg.id] = { status: 'failed', error: code, attempts, inputKey };
        task.lastError = code;
        return outcome({ requests, retries, skipped, persisted, error: { code, segmentId: seg.id } });
      }
      const parsed = adapter.parseResponse(response);
      if (!parsed.ok) {
        task.results[seg.id] = { status: 'failed', error: parsed.error.code, attempts, inputKey };
        task.lastError = parsed.error.code;
        return outcome({ requests, retries, skipped, persisted, error: { code: parsed.error.code, segmentId: seg.id } });
      }
      const assessed = assessTranslation(seg.text, parsed.value.translation, pair);
      if (!assessed.ok) {
        task.results[seg.id] = { status: 'failed', error: assessed.error.code, attempts, inputKey };
        task.lastError = assessed.error.code;
        return outcome({ requests, retries, skipped, persisted, error: { code: assessed.error.code, segmentId: seg.id } });
      }
      const outputKey = normalizeText(parsed.value.translation);
      const sourceKey = normalizeText(seg.text);
      const priorSource = seenOutputs.get(outputKey);
      const repeatedDifferentSource =
        (priorSource !== undefined && priorSource !== sourceKey) ||
        (lastOutputKey === outputKey && lastSourceKey !== undefined && lastSourceKey !== sourceKey);
      const newStreak =
        lastOutputKey === undefined
          ? 0
          : outputKey === lastOutputKey
            ? sourceKey !== lastSourceKey
              ? repeatStreak + 1
              : repeatStreak
            : 0;
      const flags = [...assessed.value.flags];
      let assessment = assessed.value.assessment;
      let repeatPause = false;
      if (repeatedDifferentSource) {
        flags.push('REPEATED_OUTPUT');
        const outputLength = charLength(parsed.value.translation.trim());
        const reasonable =
          outputLength <= REASONABLE_DUPLICATE_MAX_CHARS &&
          newStreak <= REASONABLE_DUPLICATE_MAX_STREAK;
        if (reasonable) flags.push('REASONABLE_DUPLICATE');
        else {
          assessment = 'needs_review';
          if (newStreak >= 3) flags.push('REPEATED_OUTPUT_SUSPICIOUS');
        }
        if (newStreak >= REPEATED_OUTPUT_BURST_LIMIT) {
          assessment = 'needs_review';
          flags.push('REPEATED_OUTPUT_BURST');
          repeatPause = true;
        }
      }
      const result: SegmentResult = {
        status: 'done',
        translation: parsed.value.translation,
        attempts,
        inputKey,
        assessment,
        ...(flags.length ? { flags } : {}),
      };
      // Idempotent per segment/input identity: duplicate responses never double persist.
      if (task.results[seg.id]!.status !== 'done') {
        task.results[seg.id] = result;
        if (!seenOutputs.has(outputKey)) seenOutputs.set(outputKey, sourceKey);
        lastOutputKey = outputKey;
        lastSourceKey = sourceKey;
        repeatStreak = newStreak;
        task.quotaUsed += unitOf(adapter, seg.text);
        if (options.onPersist) await options.onPersist(seg.id, result);
        persisted++;
        if (repeatPause) {
          task.blocked = 'REVIEW';
          task.lastError = 'REPEATED_OUTPUT_REVIEW';
          return outcome({
            requests,
            retries,
            skipped,
            persisted,
            error: { code: 'REPEATED_OUTPUT_REVIEW', segmentId: seg.id },
          });
        }
      }
      settled = true;
    }
    if (!settled) {
      task.lastError = 'RETRY_EXHAUSTED';
      return outcome({ error: { code: 'RETRY_EXHAUSTED', segmentId: seg.id } });
    }
  }
  return outcome();
}

export type { Result };
