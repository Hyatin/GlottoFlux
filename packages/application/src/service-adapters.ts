import type {
  AdapterContext,
  AdapterHttpRequest,
  AdapterHttpResponse,
  AdapterRuntimeState,
  AiServiceProfile,
  Capability,
  ConnectionKind,
  CostEstimateInput,
  DomainFailure,
  Result,
  ServiceAdapter,
  ServiceCapabilityRequest,
  ServiceCapabilityResult,
  ServiceCostEstimate,
  ServiceError,
  ServiceErrorCategory,
  ServiceHealthState,
  ServiceTestChecks,
} from '@glottoflux/contracts';
import { validateAiServiceProfile } from '@glottoflux/contracts';
import { myMemoryAdapter } from './direct.ts';
import type { LanguagePair } from './direct.ts';
import { createAdapterRegistry } from './service-center.ts';
import { detectBrowserNativeCapabilities } from './browser-native.ts';
import type { BrowserNativeCapability } from './browser-native.ts';

function fail(code: string, path?: string, detail?: string): { ok: false; error: DomainFailure } {
  return { ok: false, error: { code, ...(path ? { path } : {}), ...(detail ? { detail } : {}) } };
}
function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

interface ErrorSpec {
  category: ServiceErrorCategory;
  retryable: boolean;
  suggestion: string;
}
const ERROR_SPECS: Readonly<Record<string, ErrorSpec>> = {
  CONFIG_INVALID: { category: 'config', retryable: false, suggestion: 'check_config' },
  INVALID_CONFIG: { category: 'config', retryable: false, suggestion: 'check_config' },
  UNKNOWN_MODEL: { category: 'config', retryable: false, suggestion: 'select_model' },
  MODEL_NOT_FOUND: { category: 'config', retryable: false, suggestion: 'select_model' },
  EMPTY_MODEL_LIST: { category: 'config', retryable: false, suggestion: 'check_endpoint_and_model' },
  INVALID_ENDPOINT_URL: { category: 'config', retryable: false, suggestion: 'check_endpoint' },
  ENDPOINT_HOST_MISMATCH: { category: 'config', retryable: false, suggestion: 'check_endpoint' },
  SERVICE_VERSION_CHANGED: { category: 'config', retryable: false, suggestion: 'reload_service' },
  AUTH_REQUIRED: { category: 'authorization', retryable: false, suggestion: 'add_credential' },
  CREDENTIAL_REVOKED: { category: 'authorization', retryable: false, suggestion: 'replace_credential' },
  AUTHORIZATION_REQUIRED: { category: 'authorization', retryable: false, suggestion: 'grant_permission' },
  EXPLICIT_CONSENT_REQUIRED: { category: 'authorization', retryable: false, suggestion: 'confirm_before_probe' },
  GRANT_REVOKED: { category: 'authorization', retryable: false, suggestion: 'reauthorize' },
  GRANT_EXPIRED: { category: 'authorization', retryable: false, suggestion: 'reauthorize' },
  GRANT_VERSION_MISMATCH: { category: 'authorization', retryable: false, suggestion: 'reauthorize' },
  IDENTITY_CHANGED: { category: 'authorization', retryable: false, suggestion: 'reauthorize_identity' },
  ACCOUNT_INACTIVE: { category: 'authorization', retryable: false, suggestion: 'sign_in_again' },
  HTTP_401: { category: 'auth', retryable: false, suggestion: 'check_credential' },
  HTTP_403: { category: 'auth', retryable: false, suggestion: 'check_credential_and_permissions' },
  HTTP_402: { category: 'quota', retryable: false, suggestion: 'check_quota_do_not_autopay' },
  HTTP_404: { category: 'config', retryable: false, suggestion: 'check_endpoint_and_model' },
  HTTP_429: { category: 'rate_limit', retryable: true, suggestion: 'wait_retry_after' },
  RATE_LIMITED: { category: 'rate_limit', retryable: true, suggestion: 'wait_retry_after' },
  HTTP_400: { category: 'provider', retryable: false, suggestion: 'check_request' },
  HTTP_422: { category: 'provider', retryable: false, suggestion: 'check_request' },
  HTTP_5XX: { category: 'provider', retryable: true, suggestion: 'retry_later' },
  QUOTA_EXHAUSTED: { category: 'quota', retryable: false, suggestion: 'wait_quota_or_review' },
  QUOTA_INSUFFICIENT: { category: 'quota', retryable: false, suggestion: 'wait_quota_or_review' },
  TIMEOUT: { category: 'timeout', retryable: true, suggestion: 'increase_timeout_or_retry' },
  NETWORK_ERROR: { category: 'network', retryable: true, suggestion: 'check_network' },
  EMPTY_TRANSLATION: { category: 'provider', retryable: false, suggestion: 'check_provider_response' },
  EMPTY_TRANSCRIPTION: { category: 'provider', retryable: false, suggestion: 'check_provider_response' },
  INVALID_AUDIO_INPUT: { category: 'config', retryable: false, suggestion: 'check_audio_input' },
  INVALID_ASR_RESPONSE: { category: 'provider', retryable: false, suggestion: 'check_provider_response' },
  ASR_ONLY_LOCAL: { category: 'local_only', retryable: false, suggestion: 'use_local_service' },
  EXTERNAL_ASR_NOT_AUTHORIZED: { category: 'authorization', retryable: false, suggestion: 'use_local_service' },
  INVALID_JSON: { category: 'provider', retryable: false, suggestion: 'check_provider_response' },
  INVALID_PROTOCOL: { category: 'provider', retryable: false, suggestion: 'check_endpoint_and_model' },
  INVALID_CONTENT_TYPE: { category: 'provider', retryable: false, suggestion: 'check_endpoint_and_model' },
  INVALID_RESPONSE: { category: 'provider', retryable: false, suggestion: 'check_provider_response' },
  PROVIDER_ERROR: { category: 'provider', retryable: false, suggestion: 'check_provider_response' },
  SERVICE_ERROR: { category: 'provider', retryable: false, suggestion: 'retry_later' },
  ERROR_TEXT_RESPONSE: { category: 'provider', retryable: false, suggestion: 'check_provider_response' },
  NOT_IMPLEMENTED: { category: 'unsupported', retryable: false, suggestion: 'pending_integration' },
  PENDING_INTEGRATION: { category: 'unsupported', retryable: false, suggestion: 'pending_integration' },
  UNSUPPORTED: { category: 'unsupported', retryable: false, suggestion: 'choose_supported_service' },
  UNSUPPORTED_CAPABILITY: { category: 'unsupported', retryable: false, suggestion: 'choose_supported_service' },
  LANGUAGE_NOT_SUPPORTED: { category: 'unsupported', retryable: false, suggestion: 'configure_languages' },
  LANGUAGE_COVERAGE_UNKNOWN: { category: 'config', retryable: false, suggestion: 'configure_languages' },
  LOCAL_ONLY_BLOCKED: { category: 'local_only', retryable: false, suggestion: 'disable_local_only' },
  LOCAL_MODE: { category: 'local_only', retryable: false, suggestion: 'disable_local_only' },
  SERVICE_DISABLED: { category: 'config', retryable: false, suggestion: 'enable_service' },
  SERVICE_NOT_FOUND: { category: 'config', retryable: false, suggestion: 'select_service' },
  NO_DEFAULT_SERVICE: { category: 'config', retryable: false, suggestion: 'set_default_service' },
  CANCELLED: { category: 'cancelled', retryable: false, suggestion: 'restart_task' },
  BUDGET_EXCEEDED: { category: 'quota', retryable: false, suggestion: 'review_budget' },
  PAID_NOT_AUTHORIZED: { category: 'authorization', retryable: false, suggestion: 'explicit_paid_authorization' },
  CONCURRENCY_LIMIT: { category: 'config', retryable: true, suggestion: 'wait_or_increase_concurrency' },
  IDEMPOTENCY_CONFLICT: { category: 'config', retryable: false, suggestion: 'use_new_idempotency_key' },
  OPERATION_RESULT_UNAVAILABLE: { category: 'config', retryable: false, suggestion: 'do_not_resend_use_reconciliation' },
  OPERATION_IN_PROGRESS: { category: 'config', retryable: true, suggestion: 'wait_for_running_operation' },
  OPERATION_COST_UNCERTAIN: { category: 'quota', retryable: false, suggestion: 'reconcile_unknown_cost' },
  OPERATION_RELEASED: { category: 'config', retryable: false, suggestion: 'use_new_operation_identity' },
  OPERATION_DUPLICATE: { category: 'config', retryable: false, suggestion: 'do_not_resend_use_reconciliation' },
  OPERATION_CONFLICT: { category: 'config', retryable: false, suggestion: 'check_operation_identity' },
  RESERVATION_RELEASED: { category: 'config', retryable: false, suggestion: 'use_new_operation_identity' },
  RESERVATION_CONFLICT: { category: 'config', retryable: false, suggestion: 'check_operation_identity' },
  RESERVATION_UNCERTAIN: { category: 'quota', retryable: false, suggestion: 'reconcile_unknown_cost' },
  RESERVATION_NOT_UNCERTAIN: { category: 'config', retryable: false, suggestion: 'check_operation_identity' },
  RESERVATION_NOT_HELD: { category: 'config', retryable: false, suggestion: 'check_operation_identity' },
  INVALID_FINGERPRINT: { category: 'config', retryable: false, suggestion: 'check_request' },
  INVALID_RECONCILIATION: { category: 'config', retryable: false, suggestion: 'check_request' },
  UNKNOWN_COST_REQUIRES_ACTUAL: { category: 'quota', retryable: false, suggestion: 'reconcile_unknown_cost' },
  BUDGET_RECONCILIATION_REQUIRED: { category: 'quota', retryable: false, suggestion: 'reconcile_unknown_cost' },
  OPERATION_ALREADY_CONFIRMED: { category: 'config', retryable: false, suggestion: 'do_not_resend_use_reconciliation' },
  SEQUENCE_CONFLICT: { category: 'config', retryable: false, suggestion: 'check_operation_identity' },
  OPERATION_OUT_OF_WINDOW: { category: 'config', retryable: false, suggestion: 'check_operation_identity' },
  OPERATION_WINDOW_FULL: { category: 'quota', retryable: false, suggestion: 'reconcile_unknown_cost' },
  TOO_MANY_HELD_RESERVATIONS: { category: 'quota', retryable: false, suggestion: 'reconcile_unknown_cost' },
  TOO_MANY_OPERATION_SCOPES: { category: 'quota', retryable: false, suggestion: 'reconcile_unknown_cost' },
  REQUEST_INVALID: { category: 'config', retryable: false, suggestion: 'check_request' },
  UNKNOWN_ERROR: { category: 'unknown', retryable: false, suggestion: 'check_service_configuration' },
};

function makeError(code: string, retryAfterMs?: number, resumeAfterMs?: number): ServiceError {
  const spec = ERROR_SPECS[code] ?? {
    category: 'unknown' as const,
    retryable: false,
    suggestion: 'check_service_configuration',
  };
  return {
    code,
    category: spec.category,
    retryable: spec.retryable,
    suggestion: spec.suggestion,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(resumeAfterMs !== undefined ? { resumeAfterMs } : {}),
  };
}

/** Normalized error; never echoes arbitrary upstream text which may contain secrets. */
export function normalizeServiceError(error: unknown): ServiceError {
  if (isRecord(error)) {
    const rawCode = typeof error.code === 'string' ? error.code : '';
    if (ERROR_SPECS[rawCode]) return makeError(rawCode);
    if (/^HTTP_[3-5]\d\d$/.test(rawCode)) {
      const status = Number(rawCode.slice(5));
      return httpStatusError(status);
    }
    const status =
      typeof error.status === 'number'
        ? error.status
        : typeof error.statusCode === 'number'
          ? error.statusCode
          : undefined;
    if (status !== undefined) return httpStatusError(status);
    const name = typeof error.name === 'string' ? error.name : '';
    if (name === 'AbortError') return makeError('CANCELLED');
    if (name === 'TimeoutError') return makeError('TIMEOUT');
    if (error instanceof TypeError || name === 'TypeError') return makeError('NETWORK_ERROR');
  }
  if (typeof error === 'string') {
    if (ERROR_SPECS[error]) return makeError(error);
    const m = /^HTTP[_ ]?(\d{3})$/.exec(error);
    if (m) return httpStatusError(Number(m[1]));
    if (/abort|cancel/i.test(error)) return makeError('CANCELLED');
    if (/timeout|timed out/i.test(error)) return makeError('TIMEOUT');
  }
  return {
    code: 'UNKNOWN_ERROR',
    category: 'unknown',
    retryable: false,
    suggestion: 'check_service_configuration',
  };
}
function httpStatusError(status: number): ServiceError {
  if (status === 401) return makeError('HTTP_401');
  if (status === 402) return makeError('HTTP_402');
  if (status === 403) return makeError('HTTP_403');
  if (status === 404) return makeError('HTTP_404');
  if (status === 429) return makeError('HTTP_429');
  if (status >= 500) return makeError('HTTP_5XX');
  if (status >= 400) return makeError('HTTP_400');
  return makeError('UNKNOWN_ERROR');
}
function errorStatus(error: ServiceError): ServiceHealthState {
  if (error.category === 'authorization' || error.category === 'auth') return 'authorization_required';
  if (error.category === 'config') return 'unconfigured';
  if (error.category === 'unsupported') return 'unsupported';
  if (error.category === 'local_only') return 'blocked';
  if (error.category === 'rate_limit' || error.category === 'quota') return 'degraded';
  if (error.category === 'cancelled') return 'unavailable';
  if (error.category === 'unknown') return 'unavailable';
  return 'unavailable';
}
function fromServiceError(e: ServiceError): { ok: false; error: DomainFailure } {
  return fail(e.code, e.category, e.suggestion);
}
function checksForError(error: ServiceError, platform = true): ServiceTestChecks {
  if (error.category === 'network' || error.category === 'timeout')
    return { network: false, protocol: false, execution: 'not_run' };
  if (error.category === 'local_only' || error.category === 'cancelled')
    return { network: false, protocol: false, execution: 'not_run' };
  if (error.category === 'authorization' || error.category === 'auth')
    return { network: true, protocol: true, auth: false, execution: 'not_run' };
  if (error.code === 'INVALID_PROTOCOL' || error.code === 'INVALID_CONTENT_TYPE' || error.code === 'INVALID_JSON')
    return { network: true, protocol: false, execution: 'not_run' };
  if (error.code === 'MODEL_NOT_FOUND' || error.code === 'EMPTY_MODEL_LIST')
    return { network: true, protocol: true, auth: true, model: false, capability: platform, execution: 'not_run' };
  return { network: true, protocol: true, execution: 'not_run' };
}

function isLocalConnection(connection: string) {
  return connection === 'local' || connection === 'browser_builtin';
}

function validateProfileWithAdapter(
  adapter: {
    providerId: string;
    connection: string;
    capabilities: readonly Capability[];
  },
  profile: AiServiceProfile,
): Result<AiServiceProfile> {
  const valid = validateAiServiceProfile(profile);
  if (!valid.ok) return valid;
  const p = valid.value;
  if (p.providerId !== adapter.providerId || p.connection !== adapter.connection)
    return fail('CONFIG_INVALID', 'providerId');
  if (!p.capabilities.some((c) => adapter.capabilities.includes(c)))
    return fail('UNSUPPORTED_CAPABILITY', 'capabilities');
  return { ok: true, value: p };
}

function modelLanguages(profile: AiServiceProfile): readonly string[] {
  const model = profile.selectedModelId
    ? profile.models.find((m) => m.id === profile.selectedModelId)
    : profile.models[0];
  if (model?.languages && model.languages.length) return model.languages;
  return profile.languages;
}

function commonCheckLanguages(
  profile: AiServiceProfile,
  capability: Capability,
  pair: Readonly<{ source: string; target: string }>,
): Result<void> {
  if (!profile.capabilities.includes(capability))
    return fail('CAPABILITY_NOT_SUPPORTED', 'capability');
  const languages = modelLanguages(profile);
  if (!languages.length) return fail('LANGUAGE_COVERAGE_UNKNOWN', 'languages');
  if (capability === 'translation' || capability === 'proofreading') {
    if (!languages.includes(pair.source) || !languages.includes(pair.target))
      return fail('LANGUAGE_NOT_SUPPORTED', 'languages');
  } else if (pair.target && !languages.includes(pair.target)) {
    return fail('LANGUAGE_NOT_SUPPORTED', 'languages');
  }
  return { ok: true, value: undefined };
}

function commonEstimateCost(profile: AiServiceProfile, input: CostEstimateInput): Result<ServiceCostEstimate> {
  if (!profile.capabilities.includes(input.capability))
    return fail('CAPABILITY_NOT_SUPPORTED', 'capability');
  const cost = profile.cost;
  if (cost.kind === 'free')
    return { ok: true, value: { known: true, amountMinor: 0, unit: 'request' } };
  if (cost.kind === 'free_quota')
    return { ok: true, value: { known: true, amountMinor: 0, unit: cost.unit ?? 'quota' } };
  if (cost.kind === 'unknown')
    return { ok: true, value: { known: false, reason: 'provider_cost_unknown' } };
  const price = cost.unitPriceMinor ?? 0;
  const unit = cost.unit ?? 'character';
  const qty =
    unit === 'character'
      ? input.characters
      : unit === 'byte'
        ? input.bytes
        : unit === 'token'
          ? input.tokens
          : unit === 'audio_ms'
            ? input.audioMs
            : unit === 'request'
              ? input.requests
              : undefined;
  if (qty === undefined || !Number.isSafeInteger(qty) || qty < 0)
    return {
      ok: true,
      value: { known: false, reason: unit === 'token' ? 'token_count_unavailable' : 'missing_quantity' },
    };
  const amount = qty * price;
  if (!Number.isSafeInteger(amount))
    return { ok: true, value: { known: false, reason: 'amount_out_of_range' } };
  return { ok: true, value: { known: true, amountMinor: amount, unit } };
}

function cancelledResult(): Result<never> {
  return fromServiceError(makeError('CANCELLED'));
}
function localOnlyResult(): Result<never> {
  return fromServiceError(makeError('LOCAL_ONLY_BLOCKED'));
}

/** Synchronous realtime check used before every real external request/probe. */
function checkRuntime(
  profile: AiServiceProfile,
  ctx: AdapterContext,
  opts: Readonly<{ remote: boolean; requireCredential: boolean }>,
): ServiceError | undefined {
  const rt: AdapterRuntimeState | undefined = ctx.runtime?.();
  if (ctx.signal?.aborted || rt?.cancelled) return makeError('CANCELLED');
  if (rt?.accountActive === false) return makeError('ACCOUNT_INACTIVE');
  if (ctx.identity !== undefined && rt?.identity !== undefined && rt.identity !== ctx.identity)
    return makeError('IDENTITY_CHANGED');
  if (rt?.authorizationError) {
    const code = ERROR_SPECS[rt.authorizationError] ? rt.authorizationError : 'AUTHORIZATION_REQUIRED';
    return makeError(code);
  }
  if (rt?.serviceEnabled === false) return makeError('SERVICE_DISABLED');
  if (rt?.serviceVersion !== undefined && rt.serviceVersion !== profile.version)
    return makeError('SERVICE_VERSION_CHANGED');
  if (opts.remote && (ctx.localOnly === true || rt?.localOnly === true))
    return makeError('LOCAL_ONLY_BLOCKED');
  if (rt?.credentialRevoked === true) return makeError('CREDENTIAL_REVOKED');
  if (opts.requireCredential && (rt?.credentialPresent === false || !ctx.credential))
    return makeError('AUTH_REQUIRED');
  return undefined;
}

class CancelRegistry {
  readonly #controllers = new Map<string, AbortController>();
  register(taskId: string | undefined, external?: AbortSignal): AbortSignal {
    const controller = new AbortController();
    if (taskId) this.#controllers.set(taskId, controller);
    const onAbort = () => controller.abort();
    if (external) {
      if (external.aborted) controller.abort();
      else external.addEventListener('abort', onAbort, { once: true });
    }
    return controller.signal;
  }
  cleanup(taskId: string | undefined): void {
    if (taskId) this.#controllers.delete(taskId);
  }
  cancel(taskId: string): boolean {
    const c = this.#controllers.get(taskId);
    if (!c) return false;
    c.abort();
    this.#controllers.delete(taskId);
    return true;
  }
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const entry = Object.entries(headers).find(([k]) => k.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

function parseRetryAfterMs(
  headers: Readonly<Record<string, string>>,
  nowMs: number,
  wallNowMs: number,
): number | undefined {
  void nowMs;
  const raw = headerValue(headers, 'retry-after');
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.max(0, Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - wallNowMs);
  return undefined;
}

async function callWithTimeout(
  transport: NonNullable<AdapterContext['transport']>,
  request: AdapterHttpRequest,
  timeoutMs: number,
  signal: AbortSignal,
  preSend?: () => ServiceError | undefined,
  onSend?: () => void,
): Promise<{ ok: true; value: AdapterHttpResponse } | { ok: false; error: ServiceError }> {
  if (signal.aborted) return { ok: false, error: makeError('CANCELLED') };
  // Final synchronous state check immediately before the real transport invocation.
  if (preSend) {
    const blocked = preSend();
    if (blocked) return { ok: false, error: blocked };
  }
  onSend?.();
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await transport({ ...request, signal: controller.signal });
    return { ok: true, value: response };
  } catch (e) {
    if (signal.aborted && !timedOut) return { ok: false, error: makeError('CANCELLED') };
    if (timedOut) return { ok: false, error: makeError('TIMEOUT') };
    return { ok: false, error: normalizeServiceError(e) };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

type RetryResult = { ok: true; value: AdapterHttpResponse } | { ok: false; error: ServiceError };

async function callWithRetries(
  transport: NonNullable<AdapterContext['transport']>,
  build: () => AdapterHttpRequest,
  profile: AiServiceProfile,
  ctx: AdapterContext,
  signal: AbortSignal,
  opts: Readonly<{ remote: boolean; requireCredential: boolean }>,
): Promise<RetryResult> {
  const attempts =
    ctx.automaticRetryAllowed === false ? 1 : (profile.maxRetries ?? 0) + 1;
  const timeoutMs = profile.timeoutMs ?? 30_000;
  const sleep = ctx.sleepMs ?? (() => Promise.resolve());
  const now = () => ctx.nowMs();
  const wallNow = () => (ctx.wallNowMs ? ctx.wallNowMs() : now());
  const maxWait = ctx.maxRetryWaitMs ?? 60_000;
  const rateKey = ctx.rateLimitKey ?? `${profile.providerId}:${profile.endpointHost ?? profile.endpointUrl ?? 'local'}`;
  let last: ServiceError = makeError('UNKNOWN_ERROR');
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (ctx.signal?.aborted) return { ok: false, error: makeError('CANCELLED') };
    const runtimeError = checkRuntime(profile, ctx, opts);
    if (runtimeError) return { ok: false, error: runtimeError };
    if (ctx.rateLimitStore) {
      const until = ctx.rateLimitStore.waitUntil(rateKey, now());
      if (until !== undefined && until > now()) {
        const wait = until - now();
        return {
          ok: false,
          error: makeError('RATE_LIMITED', wait, until),
        };
      }
    }
    const result = await callWithTimeout(
      transport,
      build(),
      timeoutMs,
      signal,
      () => checkRuntime(profile, ctx, opts),
      ctx.onSend,
    );
    if (result.ok) {
      const response = result.value;
      if (response.status >= 200 && response.status < 300) return result;
      const retryHeader = parseRetryAfterMs(response.headers, now(), wallNow());
      const error = httpStatusError(response.status);
      last = error;
      const retryable = error.retryable;
      if (!retryable) return { ok: false, error };
      const fallback =
        response.status === 429 ? 1000 * 2 ** attempt : Math.min(1000, 100 * 2 ** attempt);
      const waitMs = retryHeader ?? fallback;
      const exhausted = attempt === attempts - 1 || waitMs > maxWait;
      const withRetry = makeError(
        error.code,
        retryHeader !== undefined || response.status === 429 ? waitMs : undefined,
        exhausted ? now() + waitMs : undefined,
      );
      if (exhausted) {
        if (ctx.rateLimitStore) ctx.rateLimitStore.record(rateKey, now() + waitMs, now());
        return { ok: false, error: withRetry };
      }
      if (ctx.rateLimitStore) ctx.rateLimitStore.record(rateKey, now() + waitMs, now());
      await sleep(waitMs);
      continue;
    }
    last = result.error;
    if (result.error.category === 'cancelled' || result.error.category === 'local_only') {
      last = result.error;
      if (result.error.category === 'cancelled') return result;
    }
    if (result.error.category === 'local_only' || result.error.category === 'authorization') return result;
    if (!result.error.retryable || attempt === attempts - 1) return result;
    if (ctx.rateLimitStore && result.error.category === 'rate_limit') {
      // network/timeout retry backoff
    }
    await sleep(Math.min(1000, 100 * 2 ** attempt));
  }
  return { ok: false, error: last };
}

function contentType(response: AdapterHttpResponse): string {
  return headerValue(response.headers, 'content-type') ?? '';
}

function parseJsonProtocol(
  response: AdapterHttpResponse,
): { ok: true; value: unknown } | { ok: false; error: ServiceError } {
  const ct = contentType(response);
  if (ct && !/json/i.test(ct)) return { ok: false, error: makeError('INVALID_CONTENT_TYPE') };
  if (!response.body || !response.body.trim()) return { ok: false, error: makeError('INVALID_PROTOCOL') };
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    return { ok: false, error: makeError('INVALID_PROTOCOL') };
  }
  if (parsed === null || parsed === undefined) return { ok: false, error: makeError('INVALID_PROTOCOL') };
  return { ok: true, value: parsed };
}

function providerErrorInBody(parsed: unknown): boolean {
  if (!isRecord(parsed)) return false;
  const error = parsed.error;
  if (typeof error === 'string' && error.trim()) return true;
  if (isRecord(error)) {
    const code = error.code;
    const message = error.message;
    if (typeof code === 'string' && code.trim()) return true;
    if (typeof message === 'string' && message.trim()) return true;
  }
  if (parsed.ok === false) return true;
  if (typeof parsed.success === 'boolean' && parsed.success === false) return true;
  return false;
}

function callAdapter(
  adapterName: string,
  overrides: Partial<ServiceAdapter> & Pick<ServiceAdapter, 'testConnection' | 'execute'>,
): ServiceAdapter {
  return {
    id: adapterName,
    providerId: adapterName,
    connection: 'local',
    capabilities: [],
    validateConfig: () => ({ ok: true, value: undefined }),
    estimateCost: () => ({ ok: true, value: { known: false, reason: 'cost_unknown' } }),
    checkLanguages: () => ({ ok: true, value: undefined }),
    cancel: () => false,
    normalizeError: normalizeServiceError,
    ...overrides,
  };
}

function testToneWavBase64(durationMs = 300): string {
  const sampleRate = 8000;
  const samples = Math.floor((sampleRate * durationMs) / 1000);
  const buffer = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    const sample = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.15;
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return globalThis.btoa(binary);
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return globalThis.btoa(bin);
}
function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = globalThis.atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function sanitizeAsrSegments(raw: unknown): { ok: true; segments: readonly { startMs: number; endMs: number; text: string }[] } | { ok: false } {
  if (raw === undefined) return { ok: true, segments: [] };
  if (!Array.isArray(raw)) return { ok: false };
  const out: { startMs: number; endMs: number; text: string }[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return { ok: false };
    let startMs: number;
    let endMs: number;
    // OpenAI verbose_json uses seconds; our local helper uses milliseconds.
    if (typeof item.startMs === 'number' && typeof item.endMs === 'number') {
      startMs = Math.round(item.startMs);
      endMs = Math.round(item.endMs);
    } else if (typeof item.start === 'number' && typeof item.end === 'number') {
      startMs = Math.round(item.start * 1000);
      endMs = Math.round(item.end * 1000);
    } else return { ok: false };
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs < startMs) return { ok: false };
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!text) continue;
    out.push({ startMs, endMs, text });
  }
  out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return { ok: true, segments: out };
}
function buildMultipartFormData(
  fields: readonly Readonly<{ name: string; value: string }>[],
  file: Readonly<{ field: string; filename: string; mimeType: string; bytes: Uint8Array }>,
): { contentType: string; bodyBase64: string } {
  const boundary = '----glottoflux-asr-' + Math.random().toString(16).slice(2) + Date.now().toString(16);
  const chunks: Uint8Array[] = [];
  const enc = new TextEncoder();
  for (const f of fields) {
    chunks.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"\r\n\r\n${f.value}\r\n`));
  }
  const safeName = file.filename.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'audio.wav';
  chunks.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${safeName}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`));
  chunks.push(file.bytes);
  chunks.push(enc.encode(`\r\n--${boundary}--\r\n`));
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { merged.set(c, off); off += c.length; }
  return { contentType: `multipart/form-data; boundary=${boundary}`, bodyBase64: bytesToBase64(merged) };
}
function extensionForMime(mime: string): string {
  if (/mpeg|mp3/i.test(mime)) return 'mp3';
  if (/flac/i.test(mime)) return 'flac';
  if (/ogg/i.test(mime)) return 'ogg';
  if (/mp4|m4a/i.test(mime)) return 'm4a';
  if (/webm/i.test(mime)) return 'webm';
  return 'wav';
}
function loopbackEndpoint(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
  } catch { return false; }
}

/** Deterministic local adapter for development and automated verification only. */
export function createLocalTestAdapter(): ServiceAdapter {
  const cancel = new CancelRegistry();
  const adapter = callAdapter('local-test', {
    providerId: 'glottoflux-local-test',
    connection: 'local',
    capabilities: [
      'translation', 'asr', 'synthesis', 'segmentation', 'alignment',
      'simplification', 'summary', 'explanation', 'proofreading',
    ],
    validateConfig(profile) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return base;
      return { ok: true, value: undefined };
    },
    estimateCost(profile, input) {
      return commonEstimateCost(profile, input);
    },
    checkLanguages(profile, capability, pair) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return base;
      return commonCheckLanguages(base.value, capability, pair);
    },
    testConnection(profile, ctx) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) {
        const error = normalizeServiceError(base.error);
        return Promise.resolve({
          status: 'unconfigured',
          checkedAt: ctx.nowMs(),
          error,
          checks: checksForError(error),
        });
      }
      const runtimeError = checkRuntime(base.value, ctx, { remote: false, requireCredential: false });
      if (runtimeError) {
        return Promise.resolve({
          status: errorStatus(runtimeError),
          checkedAt: ctx.nowMs(),
          error: runtimeError,
          checks: checksForError(runtimeError),
        });
      }
      return Promise.resolve({
        status: 'available',
        checkedAt: ctx.nowMs(),
        capabilities: [...base.value.capabilities],
        languages: [...base.value.languages],
        note: 'local-test-adapter',
        checks: { network: true, protocol: true, capability: true, execution: 'not_run' },
      });
    },
    async execute(profile, request, ctx) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return fromServiceError(normalizeServiceError(base.error));
      const signal = cancel.register(ctx.taskId, ctx.signal);
      await Promise.resolve();
      if (signal.aborted) {
        cancel.cleanup(ctx.taskId);
        return cancelledResult();
      }
      try {
        const runtimeError = checkRuntime(base.value, ctx, { remote: false, requireCredential: false });
        if (runtimeError) return fromServiceError(runtimeError);
        if (!request.capability) return fromServiceError(makeError('UNSUPPORTED'));
        let output: ServiceCapabilityResult;
        switch (request.capability) {
          case 'translation':
            output = { capability: 'translation', text: `[local-test] ${request.text}`, testOnly: true };
            break;
          case 'asr':
            output = {
              capability: 'asr',
              transcript: `[local-test] ${request.audioRef}`,
              segments: [],
              testOnly: true,
            };
            break;
          case 'synthesis':
            output = {
              capability: 'synthesis',
              audioRef: `local-test-audio:${request.text.length}`,
              mimeType: 'audio/wav',
              bytes: 44 + 8000 * 0.3 * 2,
              testOnly: true,
              audioBase64: testToneWavBase64(300),
              durationMs: 300,
            };
            break;
          case 'segmentation':
            output = {
              capability: 'segmentation',
              segments: [{ start: 0, end: request.text.length, text: request.text }],
              testOnly: true,
            };
            break;
          case 'alignment':
            output = { capability: 'alignment', state: 'audio_only', anchors: [], testOnly: true };
            break;
          case 'simplification':
          case 'summary':
          case 'explanation':
            output = {
              capability: request.capability,
              text: `[local-test:${request.capability}] ${request.text}`,
              testOnly: true,
            };
            break;
          case 'proofreading':
            output = { capability: 'proofreading', text: request.text, suggestions: [], testOnly: true };
            break;
        }
        if (signal.aborted) return cancelledResult();
        const finalError = checkRuntime(base.value, ctx, { remote: false, requireCredential: false });
        if (finalError) return fromServiceError(finalError);
        return { ok: true, value: output };
      } finally {
        cancel.cleanup(ctx.taskId);
      }
    },
    cancel: (taskId) => cancel.cancel(taskId),
  });
  return adapter;
}

function endpointBase(profile: AiServiceProfile): string | undefined {
  if (profile.endpointUrl) return profile.endpointUrl.replace(/\/+$/, '');
  if (profile.endpointHost) return `https://${profile.endpointHost}`.replace(/\/+$/, '');
  return undefined;
}

function selectedModel(profile: AiServiceProfile): { id: string; version: string } | undefined {
  const model = profile.selectedModelId
    ? profile.models.find((m) => m.id === profile.selectedModelId)
    : profile.models.find((m) => m.capabilities.some((c) => profile.capabilities.includes(c))) ??
      profile.models[0];
  return model ? { id: model.id, version: model.version } : undefined;
}

function mapRequestToTextCapability(request: ServiceCapabilityRequest): string | undefined {
  switch (request.capability) {
    case 'translation':
      return `Translate from ${request.sourceLanguage} to ${request.targetLanguage}:\n${request.text}`;
    case 'simplification':
      return `Simplify in ${request.language}:\n${request.text}`;
    case 'summary':
      return `Summarize in ${request.language}:\n${request.text}`;
    case 'explanation':
      return `Explain in ${request.language}:\n${request.text}`;
    case 'proofreading':
      return `Proofread in ${request.language} and return corrected text:\n${request.text}`;
    default:
      return undefined;
  }
}

function capabilityOutput(request: ServiceCapabilityRequest, text: string): ServiceCapabilityResult {
  switch (request.capability) {
    case 'translation':
      return { capability: 'translation', text };
    case 'simplification':
    case 'summary':
    case 'explanation':
      return { capability: request.capability, text };
    case 'proofreading':
      return { capability: 'proofreading', text, suggestions: [] };
    default:
      throw new Error('UNSUPPORTED');
  }
}

type ChatEndpointKind = 'openai' | 'custom' | 'libretranslate';

interface ChatLikeOptions {
  id: string;
  providerId: string;
  connection: ConnectionKind;
  capabilities: readonly Capability[];
  endpointKind: ChatEndpointKind;
  requiresConsent: boolean;
  credentialRequired: boolean;
}

function createChatLikeAdapter(options: ChatLikeOptions): ServiceAdapter {
  const cancel = new CancelRegistry();
  const remote = !isLocalConnection(options.connection);
  const adapter = callAdapter(options.id, {
    providerId: options.providerId,
    connection: options.connection,
    capabilities: options.capabilities,
    validateConfig(profile) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return base;
      const p = base.value;
      if (!endpointBase(p)) return fail('INVALID_ENDPOINT_URL', 'endpointUrl');
      return { ok: true, value: undefined };
    },
    estimateCost(profile, input) {
      return commonEstimateCost(profile, input);
    },
    checkLanguages(profile, capability, pair) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return base;
      return commonCheckLanguages(base.value, capability, pair);
    },
    async testConnection(profile, ctx) {
      const checkedAt = ctx.nowMs();
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) {
        const error = normalizeServiceError(base.error);
        return { status: 'unconfigured', checkedAt, error, checks: checksForError(error) };
      }
      const p = base.value;
      const runtimeError = checkRuntime(p, ctx, {
        remote,
        requireCredential: options.credentialRequired,
      });
      if (runtimeError) {
        return {
          status: errorStatus(runtimeError),
          checkedAt,
          error: runtimeError,
          checks: checksForError(runtimeError),
        };
      }
      if (options.credentialRequired && !ctx.credential)
        return {
          status: 'authorization_required',
          checkedAt,
          error: makeError('AUTH_REQUIRED'),
          checks: { network: false, protocol: false, auth: false, execution: 'not_run' },
        };
      if (options.requiresConsent && ctx.explicitConsent !== true)
        return {
          status: 'authorization_required',
          checkedAt,
          error: makeError('EXPLICIT_CONSENT_REQUIRED'),
          checks: { network: false, protocol: false, auth: false, execution: 'not_run' },
        };
      const baseUrl = endpointBase(p);
      if (!baseUrl) {
        const error = makeError('INVALID_ENDPOINT_URL');
        return { status: 'unconfigured', checkedAt, error, checks: checksForError(error) };
      }
      if (!ctx.transport)
        return {
          status: 'not_tested',
          checkedAt,
          note: 'transport_unavailable',
          checks: { network: false, protocol: false, execution: 'not_run' },
        };
      const startedAt = ctx.nowMs();
      const buildRequest = (): AdapterHttpRequest =>
        options.endpointKind === 'openai'
          ? {
              url: `${baseUrl}/models`,
              method: 'GET',
              headers: {
                Accept: 'application/json',
                ...(ctx.credential ? { Authorization: `Bearer ${ctx.credential}` } : {}),
              },
            }
          : options.endpointKind === 'libretranslate'
            ? { url: `${baseUrl}/languages`, method: 'GET', headers: { Accept: 'application/json' } }
            : { url: baseUrl, method: 'GET', headers: { Accept: 'application/json' } };
      const signal = new AbortController().signal;
      const response = await callWithRetries(
        ctx.transport,
        buildRequest,
        p,
        ctx,
        signal,
        { remote, requireCredential: options.credentialRequired },
      );
      const finishedAt = ctx.nowMs();
      const latency = finishedAt > startedAt ? { latencyMs: finishedAt - startedAt } : {};
      if (!response.ok) {
        const error = response.error;
        return {
          status: errorStatus(error),
          checkedAt: finishedAt,
          ...latency,
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
          ...(error.resumeAfterMs !== undefined ? { resumeAfterMs: error.resumeAfterMs } : {}),
          error,
          checks: checksForError(error),
        };
      }
      const parsed = parseJsonProtocol(response.value);
      if (!parsed.ok) {
        return {
          status: errorStatus(parsed.error),
          checkedAt: finishedAt,
          ...latency,
          error: parsed.error,
          checks: { network: true, protocol: false, execution: 'not_run' },
        };
      }
      const body = parsed.value;
      if (providerErrorInBody(body)) {
        const error = makeError('PROVIDER_ERROR');
        return {
          status: 'unavailable',
          checkedAt: finishedAt,
          ...latency,
          error,
          checks: { network: true, protocol: true, auth: true, execution: 'not_run' },
        };
      }
      if (options.endpointKind === 'openai') {
        if (!isRecord(body) || !Array.isArray(body.data)) {
          const error = makeError('INVALID_PROTOCOL');
          return {
            status: 'unavailable',
            checkedAt: finishedAt,
            ...latency,
            error,
            checks: { network: true, protocol: false, execution: 'not_run' },
          };
        }
        const ids: string[] = [];
        for (const item of body.data) {
          if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) {
            const error = makeError('INVALID_PROTOCOL');
            return {
              status: 'unavailable',
              checkedAt: finishedAt,
              ...latency,
              error,
              checks: { network: true, protocol: false, execution: 'not_run' },
            };
          }
          ids.push(item.id);
        }
        if (!ids.length) {
          const error = makeError('EMPTY_MODEL_LIST');
          return {
            status: 'unavailable',
            checkedAt: finishedAt,
            ...latency,
            error,
            checks: { network: true, protocol: true, auth: true, model: false, execution: 'not_run' },
          };
        }
        const model = selectedModel(p);
        if (!model || !ids.includes(model.id)) {
          const error = makeError('MODEL_NOT_FOUND');
          return {
            status: 'unconfigured',
            checkedAt: finishedAt,
            ...latency,
            error,
            checks: { network: true, protocol: true, auth: true, model: false, execution: 'not_run' },
          };
        }
        return {
          status: 'available',
          checkedAt: finishedAt,
          ...latency,
          capabilities: [...p.capabilities],
          languages: [...p.languages],
          note: 'models-verified',
          checks: {
            network: true,
            protocol: true,
            auth: true,
            model: true,
            capability: true,
            execution: 'not_run',
          },
        };
      }
      if (options.endpointKind === 'libretranslate') {
        if (!Array.isArray(body) || !body.length) {
          const error = makeError('INVALID_PROTOCOL');
          return {
            status: 'unavailable',
            checkedAt: finishedAt,
            ...latency,
            error,
            checks: { network: true, protocol: false, execution: 'not_run' },
          };
        }
        for (const item of body) {
          if (!isRecord(item) || typeof item.code !== 'string' || !item.code.trim()) {
            const error = makeError('INVALID_PROTOCOL');
            return {
              status: 'unavailable',
              checkedAt: finishedAt,
              ...latency,
              error,
              checks: { network: true, protocol: false, execution: 'not_run' },
            };
          }
        }
        return {
          status: 'available',
          checkedAt: finishedAt,
          ...latency,
          capabilities: [...p.capabilities],
          languages: [...p.languages],
          note: 'languages-verified',
          checks: { network: true, protocol: true, capability: true, execution: 'not_run' },
        };
      }
      // Custom endpoint health handshake: JSON object with explicit ok/status/models.
      const okBody =
        isRecord(body) &&
        (body.ok === true ||
          body.status === 'ok' ||
          (Array.isArray(body.models) && body.models.length > 0));
      if (!okBody) {
        const error = makeError('INVALID_PROTOCOL');
        return {
          status: 'unavailable',
          checkedAt: finishedAt,
          ...latency,
          error,
          checks: { network: true, protocol: false, execution: 'not_run' },
        };
      }
      return {
        status: 'available',
        checkedAt: finishedAt,
        ...latency,
        capabilities: [...p.capabilities],
        languages: [...p.languages],
        note: 'custom-health-verified',
        checks: { network: true, protocol: true, capability: true, execution: 'not_run' },
      };
    },
    async execute(profile, request, ctx) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return fromServiceError(normalizeServiceError(base.error));
      const p = base.value;
      if (!p.capabilities.includes(request.capability))
        return fromServiceError(makeError('UNSUPPORTED_CAPABILITY'));
      if (ctx.localOnly && remote) return localOnlyResult();
      if (options.credentialRequired && !ctx.credential)
        return fromServiceError(makeError('AUTH_REQUIRED'));
      if (options.requiresConsent && ctx.explicitConsent !== true)
        return fromServiceError(makeError('EXPLICIT_CONSENT_REQUIRED'));
      const baseUrl = endpointBase(p);
      if (!baseUrl) return fromServiceError(makeError('INVALID_ENDPOINT_URL'));
      if (!ctx.transport) return fromServiceError(makeError('NETWORK_ERROR'));
      const model = selectedModel(p);
      if (!model) return fromServiceError(makeError('UNKNOWN_MODEL'));
      const signal = cancel.register(ctx.taskId, ctx.signal);
      try {
        if (signal.aborted) return cancelledResult();
        if (request.capability === 'asr') {
          if (options.endpointKind !== 'openai') return fromServiceError(makeError('UNSUPPORTED_CAPABILITY'));
          // Phase II-4 has zero real external ASR provider permission; only isolated loopback mock endpoints are allowed.
          if (!loopbackEndpoint(baseUrl)) return fromServiceError(makeError('EXTERNAL_ASR_NOT_AUTHORIZED'));
          if (typeof request.audioBase64 !== 'string' || !request.audioBase64 || !request.mimeType)
            return fromServiceError(makeError('INVALID_AUDIO_INPUT'));
          const mime = request.mimeType;
          const form = buildMultipartFormData(
            [
              { name: 'model', value: model.id },
              { name: 'response_format', value: 'verbose_json' },
              ...(request.language ? [{ name: 'language', value: request.language }] : []),
            ],
            { field: 'file', filename: `${request.audioRef.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'chunk'}.${extensionForMime(mime)}`, mimeType: mime, bytes: base64ToBytes(request.audioBase64) },
          );
          const reply = await callWithRetries(
            ctx.transport,
            () => ({
              url: `${baseUrl}/audio/transcriptions`,
              method: 'POST',
              headers: {
                'Content-Type': form.contentType,
                Accept: 'application/json',
                ...(ctx.credential ? { Authorization: `Bearer ${ctx.credential}` } : {}),
                ...(ctx.taskId ? { 'Idempotency-Key': ctx.taskId } : {}),
              },
              bodyBase64: form.bodyBase64,
            }),
            p, ctx, signal, { remote, requireCredential: options.credentialRequired },
          );
          if (!reply.ok) return fromServiceError(reply.error);
          const parsedAsr = parseJsonProtocol(reply.value);
          if (!parsedAsr.ok) return fromServiceError(parsedAsr.error);
          if (providerErrorInBody(parsedAsr.value)) return fromServiceError(makeError('PROVIDER_ERROR'));
          if (!isRecord(parsedAsr.value) || typeof parsedAsr.value.text !== 'string')
            return fromServiceError(makeError('INVALID_ASR_RESPONSE'));
          const transcript = parsedAsr.value.text.trim();
          if (!transcript) return fromServiceError(makeError('EMPTY_TRANSCRIPTION'));
          const segs = sanitizeAsrSegments(parsedAsr.value.segments);
          if (!segs.ok) return fromServiceError(makeError('INVALID_ASR_RESPONSE'));
          return {
            ok: true,
            value: {
              capability: 'asr', transcript, segments: segs.segments,
              ...(typeof parsedAsr.value.language === 'string' ? { language: parsedAsr.value.language } : {}),
              ...(typeof parsedAsr.value.duration === 'number' && Number.isFinite(parsedAsr.value.duration) ? { durationMs: Math.round(parsedAsr.value.duration * 1000) } : {}),
              ...(typeof parsedAsr.value.model === 'string' ? { modelName: parsedAsr.value.model } : { modelName: model.id }),
              segmentTiming: segs.segments.length ? 'segment' : 'none',
            },
          };
        }
        if (options.endpointKind === 'libretranslate') {
          if (request.capability !== 'translation')
            return fromServiceError(makeError('UNSUPPORTED_CAPABILITY'));
          const requestBody = JSON.stringify({
            q: request.text,
            source: request.sourceLanguage,
            target: request.targetLanguage,
            format: 'text',
          });
          const reply = await callWithRetries(
            ctx.transport,
            () => ({
              url: `${baseUrl}/translate`,
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                ...(ctx.taskId ? { 'Idempotency-Key': ctx.taskId } : {}),
              },
              body: requestBody,
            }),
            p,
            ctx,
            signal,
            { remote, requireCredential: options.credentialRequired },
          );
          if (!reply.ok) return fromServiceError(reply.error);
          const parsed = parseJsonProtocol(reply.value);
          if (!parsed.ok) return fromServiceError(parsed.error);
          if (providerErrorInBody(parsed.value))
            return fromServiceError(makeError('PROVIDER_ERROR'));
          if (
            !isRecord(parsed.value) ||
            typeof parsed.value.translatedText !== 'string' ||
            !parsed.value.translatedText.trim()
          )
            return fromServiceError(makeError('EMPTY_TRANSLATION'));
          return { ok: true, value: { capability: 'translation', text: parsed.value.translatedText } };
        }
        if (request.capability === 'translation' && request.segments && request.segments.length > 0) {
          if (!isRecord(request)) return fromServiceError(makeError('INVALID_REQUEST'));
          const batchPrompt = [
            `Translate the following segments from ${request.sourceLanguage} to ${request.targetLanguage}.`,
            'Return only strict JSON: {"segments":[{"id":"<same id>","text":"<translation>"}]}. Never change ids, omit segments, or add explanations.',
            JSON.stringify({ segments: request.segments }),
          ].join('\n');
          const system = p.customPrompt ? `${p.customPrompt}\n\n${batchPrompt}` : batchPrompt;
          const isOpenAi = options.endpointKind === 'openai';
          const url = isOpenAi ? `${baseUrl}/chat/completions` : baseUrl;
          const body = JSON.stringify({ model: model.id, messages: [{ role: 'user', content: system }], ...(p.customParams ? { params: p.customParams } : {}) });
          const reply = await callWithRetries(
            ctx.transport,
            () => ({ url, method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(ctx.credential ? { Authorization: `Bearer ${ctx.credential}` } : {}), ...(ctx.taskId ? { 'Idempotency-Key': ctx.taskId } : {}) }, body }),
            p, ctx, signal, { remote, requireCredential: options.credentialRequired },
          );
          if (!reply.ok) return fromServiceError(reply.error);
          const parsed = parseJsonProtocol(reply.value);
          if (!parsed.ok) return fromServiceError(parsed.error);
          if (providerErrorInBody(parsed.value)) return fromServiceError(makeError('PROVIDER_ERROR'));
          let text: string | undefined;
          if (isRecord(parsed.value)) {
            if (Array.isArray(parsed.value.choices)) {
              const first = parsed.value.choices[0];
              if (isRecord(first) && isRecord(first.message) && typeof first.message.content === 'string') text = first.message.content;
            }
            if (text === undefined && typeof parsed.value.text === 'string') text = parsed.value.text;
          }
          if (typeof text !== 'string' || !text.trim()) return fromServiceError(makeError('EMPTY_TRANSLATION'));
          const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
          let batchJson: unknown;
          try { batchJson = JSON.parse(cleaned); } catch { return fromServiceError(makeError('INVALID_PROTOCOL')); }
          if (!isRecord(batchJson) || !Array.isArray(batchJson.segments)) return fromServiceError(makeError('INVALID_RESPONSE'));
          const rows: Array<{ id: string; text: string }> = [];
          for (const row of batchJson.segments) {
            if (!isRecord(row) || typeof row.id !== 'string' || typeof row.text !== 'string') return fromServiceError(makeError('INVALID_RESPONSE'));
            rows.push({ id: row.id, text: row.text });
          }
          return { ok: true, value: { capability: 'translation', text: rows.map((r) => r.text).join('\n'), segments: rows } };
        }
        const prompt = mapRequestToTextCapability(request);
        if (!prompt) return fromServiceError(makeError('UNSUPPORTED_CAPABILITY'));
        const system = p.customPrompt ? `${p.customPrompt}\n\n${prompt}` : prompt;
        const isOpenAi = options.endpointKind === 'openai';
        const url = isOpenAi ? `${baseUrl}/chat/completions` : baseUrl;
        const body = JSON.stringify({
          model: model.id,
          messages: [{ role: 'user', content: system }],
          ...(p.customParams ? { params: p.customParams } : {}),
        });
        const reply = await callWithRetries(
          ctx.transport,
          () => ({
            url,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              ...(ctx.credential ? { Authorization: `Bearer ${ctx.credential}` } : {}),
              ...(ctx.taskId ? { 'Idempotency-Key': ctx.taskId } : {}),
            },
            body,
          }),
          p,
          ctx,
          signal,
          { remote, requireCredential: options.credentialRequired },
        );
        if (!reply.ok) return fromServiceError(reply.error);
        const parsed = parseJsonProtocol(reply.value);
        if (!parsed.ok) return fromServiceError(parsed.error);
        if (providerErrorInBody(parsed.value))
          return fromServiceError(makeError('PROVIDER_ERROR'));
        const bodyJson = parsed.value;
        let text: string | undefined;
        if (isRecord(bodyJson)) {
          if (Array.isArray(bodyJson.choices)) {
            const first = bodyJson.choices[0];
            if (isRecord(first) && isRecord(first.message) && typeof first.message.content === 'string')
              text = first.message.content;
          }
          if (text === undefined) {
            if (typeof bodyJson.translation === 'string') text = bodyJson.translation;
            else if (typeof bodyJson.text === 'string') text = bodyJson.text;
          }
        }
        if (typeof text !== 'string' || !text.trim())
          return fromServiceError(makeError('EMPTY_TRANSLATION'));
        return { ok: true, value: capabilityOutput(request, text) };
      } finally {
        cancel.cleanup(ctx.taskId);
      }
    },
    cancel: (taskId) => cancel.cancel(taskId),
  });
  return adapter;
}

/**
 * Project-local translation HTTP protocol adapter (loopback only).
 * Structured mode: POST /translate {segments:[{id,text,context,glossary}]} -> {segments:[{id,text}]}.
 * Plain mode (profile.customParams.protocol === 'plain'): POST /translate plain {text} -> {text}.
 * Never calls real external providers; loopback endpoint required.
 */
export function createLocalTranslationServiceAdapter(): ServiceAdapter {
  const cancel = new CancelRegistry();
  const adapter = callAdapter('local-translation-http', {
    providerId: 'glottoflux-local-translation',
    connection: 'local',
    capabilities: ['translation'],
    validateConfig(profile) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return base;
      const url = endpointBase(base.value);
      if (!url || !loopbackEndpoint(url)) return fail('INVALID_ENDPOINT_URL', 'endpointUrl', 'LOOPBACK_ONLY');
      return { ok: true, value: undefined };
    },
    estimateCost(profile, input) { return commonEstimateCost(profile, input); },
    checkLanguages(profile, capability, pair) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return base;
      return commonCheckLanguages(base.value, capability, pair);
    },
    async testConnection(profile, ctx) {
      const checkedAt = ctx.nowMs();
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return { status: 'unconfigured', checkedAt, error: normalizeServiceError(base.error), checks: checksForError(normalizeServiceError(base.error)) };
      const p = base.value;
      const runtimeError = checkRuntime(p, ctx, { remote: false, requireCredential: false });
      if (runtimeError) return { status: errorStatus(runtimeError), checkedAt, error: runtimeError, checks: checksForError(runtimeError) };
      const baseUrl = endpointBase(p);
      if (!baseUrl || !loopbackEndpoint(baseUrl)) return { status: 'unconfigured', checkedAt, error: makeError('INVALID_ENDPOINT_URL'), checks: checksForError(makeError('INVALID_ENDPOINT_URL')) };
      if (!ctx.transport) return { status: 'not_tested', checkedAt, note: 'transport_unavailable', checks: { network: false, protocol: false, execution: 'not_run' } };
      const response = await callWithRetries(ctx.transport, () => ({ url: `${baseUrl}/health`, method: 'GET', headers: { Accept: 'application/json' } }), p, ctx, new AbortController().signal, { remote: false, requireCredential: false });
      const finishedAt = ctx.nowMs();
      if (!response.ok) return { status: errorStatus(response.error), checkedAt: finishedAt, error: response.error, checks: checksForError(response.error) };
      const parsed = parseJsonProtocol(response.value);
      if (!parsed.ok) return { status: errorStatus(parsed.error), checkedAt: finishedAt, error: parsed.error, checks: { network: true, protocol: false, execution: 'not_run' } };
      const body = parsed.value;
      const caps = isRecord(body) && Array.isArray(body.capabilities) ? body.capabilities : [];
      if (!isRecord(body) || body.ok !== true || !caps.includes('translation')) {
        const error = makeError('INVALID_PROTOCOL');
        return { status: 'unavailable', checkedAt: finishedAt, error, checks: { network: true, protocol: false, execution: 'not_run' } };
      }
      return { status: 'available', checkedAt: finishedAt, capabilities: [...p.capabilities], languages: [...p.languages], note: 'local-translation-http', checks: { network: true, protocol: true, capability: true, model: true, execution: 'not_run' } };
    },
    async execute(profile, request, ctx) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return fromServiceError(normalizeServiceError(base.error));
      const p = base.value;
      if (!p.capabilities.includes(request.capability)) return fromServiceError(makeError('UNSUPPORTED_CAPABILITY'));
      if (request.capability !== 'translation') return fromServiceError(makeError('UNSUPPORTED_CAPABILITY'));
      const runtimeError = checkRuntime(p, ctx, { remote: false, requireCredential: false });
      if (runtimeError) return fromServiceError(runtimeError);
      const baseUrl = endpointBase(p);
      if (!baseUrl || !loopbackEndpoint(baseUrl)) return fromServiceError(makeError('INVALID_ENDPOINT_URL'));
      if (!ctx.transport) return fromServiceError(makeError('NETWORK_ERROR'));
      const model = selectedModel(p);
      const signal = cancel.register(ctx.taskId, ctx.signal);
      try {
        if (signal.aborted) return cancelledResult();
        const mode = request.mode ?? (p.customParams?.protocol === 'plain' ? 'plain' as const : 'structured');
        const payload = JSON.stringify({
          model: model?.id ?? 'mock-mt', sourceLanguage: request.sourceLanguage, targetLanguage: request.targetLanguage,
          mode, text: request.text,
          segments: request.segments ?? [{ id: request.contextId ?? 'single', text: request.text }],
          ...(request.promptVersion ? { promptVersion: request.promptVersion } : {}),
          ...(request.glossaryVersion ? { glossaryVersion: request.glossaryVersion } : {}),
          ...(request.contextId ? { contextId: request.contextId } : {}),
          params: p.customParams ?? {},
        });
        const reply = await callWithRetries(
          ctx.transport,
          () => ({ url: `${baseUrl}/translate`, method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(ctx.taskId ? { 'Idempotency-Key': ctx.taskId } : {}) }, body: payload }),
          p, ctx, signal, { remote: false, requireCredential: false },
        );
        if (!reply.ok) return fromServiceError(reply.error);
        const parsed = parseJsonProtocol(reply.value);
        if (!parsed.ok) return fromServiceError(parsed.error);
        if (providerErrorInBody(parsed.value)) return fromServiceError(makeError('PROVIDER_ERROR'));
        const body = parsed.value;
        if (!isRecord(body)) return fromServiceError(makeError('INVALID_RESPONSE'));
        if (mode === 'plain') {
          const text = typeof body.text === 'string' ? body.text : typeof body.translation === 'string' ? body.translation : typeof body.translatedText === 'string' ? body.translatedText : undefined;
          if (text === undefined) return fromServiceError(makeError('INVALID_RESPONSE'));
          if (!text.trim()) return fromServiceError(makeError('EMPTY_TRANSLATION'));
          return { ok: true, value: { capability: 'translation', text, ...(body.truncated === true ? { truncated: true } : {}), ...(typeof body.finishReason === 'string' ? { finishReason: body.finishReason } : {}) } };
        }
        const rows = Array.isArray(body.segments) ? body.segments : Array.isArray(body.translations) ? body.translations : undefined;
        if (!rows) return fromServiceError(makeError('INVALID_RESPONSE'));
        const segments: Array<{ id: string; text: string }> = [];
        for (const row of rows) {
          if (!isRecord(row) || typeof row.id !== 'string' || typeof row.text !== 'string') return fromServiceError(makeError('INVALID_RESPONSE'));
          segments.push({ id: row.id, text: row.text });
        }
        const textOut = segments.map((r) => r.text).join('\n');
        return {
          ok: true, value: {
            capability: 'translation', text: textOut, segments,
            ...(body.truncated === true ? { truncated: true } : {}),
            ...(typeof body.finishReason === 'string' ? { finishReason: body.finishReason } : {}),
            ...(typeof body.requestId === 'string' ? { requestId: body.requestId } : {}),
            ...(isRecord(body.usage) ? { usage: { ...(typeof body.usage.characters === 'number' ? { characters: body.usage.characters } : {}), ...(typeof body.usage.tokens === 'number' ? { tokens: body.usage.tokens } : {}), ...(typeof body.usage.requests === 'number' ? { requests: body.usage.requests } : {}) } } : {}),
          },
        };
      } finally { cancel.cleanup(ctx.taskId); }
    },
    cancel: (taskId) => cancel.cancel(taskId),
  });
  return adapter;
}

export function createOpenAiCompatibleAdapter(): ServiceAdapter {
  return createChatLikeAdapter({
    id: 'openai-compatible',
    providerId: 'openai-compatible',
    connection: 'byok',
    capabilities: ['translation', 'asr', 'simplification', 'summary', 'explanation', 'proofreading'],
    endpointKind: 'openai',
    requiresConsent: true,
    credentialRequired: true,
  });
}
export function createDeepSeekCompatibleAdapter(): ServiceAdapter {
  return createChatLikeAdapter({
    id: 'deepseek-compatible',
    providerId: 'deepseek-compatible',
    connection: 'byok',
    capabilities: ['translation', 'simplification', 'summary', 'explanation', 'proofreading'],
    endpointKind: 'openai',
    requiresConsent: true,
    credentialRequired: true,
  });
}
export function createXiaomiMiMoCompatibleAdapter(): ServiceAdapter {
  return createChatLikeAdapter({
    id: 'xiaomi-mimo-compatible',
    providerId: 'xiaomi-mimo-compatible',
    connection: 'byok',
    capabilities: ['translation', 'simplification', 'summary', 'explanation', 'proofreading'],
    endpointKind: 'openai',
    requiresConsent: true,
    credentialRequired: true,
  });
}
export function createLocalModelAdapter(): ServiceAdapter {
  return createChatLikeAdapter({
    id: 'local-model',
    providerId: 'local-model',
    connection: 'local',
    capabilities: ['translation', 'simplification', 'summary', 'explanation', 'proofreading'],
    endpointKind: 'openai',
    requiresConsent: false,
    credentialRequired: false,
  });
}

export function createCustomEndpointAdapter(): ServiceAdapter {
  return createChatLikeAdapter({
    id: 'custom-endpoint',
    providerId: 'custom-endpoint',
    connection: 'byok',
    capabilities: ['translation', 'simplification', 'summary', 'explanation', 'proofreading'],
    endpointKind: 'custom',
    requiresConsent: true,
    credentialRequired: false,
  });
}

export function createSelfHostedAdapter(): ServiceAdapter {
  return createChatLikeAdapter({
    id: 'libretranslate',
    providerId: 'libretranslate',
    connection: 'self_hosted',
    capabilities: ['translation'],
    endpointKind: 'libretranslate',
    requiresConsent: true,
    credentialRequired: false,
  });
}

function browserTranslatorCapability(
  profile: AiServiceProfile,
  ctx: AdapterContext,
): BrowserNativeCapability {
  const browser = ctx.browser;
  const availability = browser?.translatorAvailability
    ? browser.translatorAvailability
    : browser?.availability
      ? { 'en->zh': browser.availability }
      : undefined;
  const caps = detectBrowserNativeCapabilities({
    hasTranslator: browser?.hasTranslator ?? false,
    ...(availability ? { translatorAvailability: availability } : {}),
  });
  void profile;
  return caps.find((c) => c.id === 'browser-translator')!;
}

export function createBrowserNativeAdapter(): ServiceAdapter {
  const adapter: ServiceAdapter = {
    id: 'browser-native',
    providerId: 'browser-native',
    connection: 'browser_builtin',
    capabilities: ['translation', 'asr'],
    validateConfig(profile) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return base;
      if (!base.value.languages.length) return fail('LANGUAGE_COVERAGE_UNKNOWN', 'languages');
      return { ok: true, value: undefined };
    },
    estimateCost(profile, input) {
      return commonEstimateCost(profile, input);
    },
    checkLanguages(profile, capability, pair) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return base;
      return commonCheckLanguages(base.value, capability, pair);
    },
    testConnection(profile, ctx) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) {
        const error = normalizeServiceError(base.error);
        return Promise.resolve({
          status: 'unconfigured',
          checkedAt: ctx.nowMs(),
          error,
          checks: checksForError(error),
        });
      }
      if (base.value.capabilities.includes('asr') && !base.value.capabilities.includes('translation')) {
        const local = ctx.browser?.speechRecognitionLocal === true && ctx.browser?.hasSpeechRecognition === true;
        if (!ctx.browser?.hasSpeechRecognition) {
          const error = makeError('UNSUPPORTED');
          return Promise.resolve({ status: 'unsupported', checkedAt: ctx.nowMs(), error, note: 'browser-speech-recognition-unsupported', checks: { network: false, protocol: true, capability: false, execution: 'not_run' } });
        }
        if (ctx.localOnly && !local) {
          const error = makeError('LOCAL_ONLY_BLOCKED');
          return Promise.resolve({ status: 'blocked', checkedAt: ctx.nowMs(), error, note: 'browser-speech-recognition-remote-or-unknown', checks: checksForError(error) });
        }
        return Promise.resolve({
          status: local ? 'degraded' : 'unavailable',
          checkedAt: ctx.nowMs(),
          languages: base.value.languages,
          capabilities: base.value.capabilities,
          note: local ? 'browser-speech-recognition-local-not-wired' : 'browser-speech-recognition-remote-not-allowed',
          checks: { network: false, protocol: true, capability: local, execution: 'not_run' },
        });
      }
      const capability = browserTranslatorCapability(base.value, ctx);
      if (ctx.localOnly && !capability.localOnlyAllowed) {
        const error = makeError('LOCAL_ONLY_BLOCKED');
        return Promise.resolve({
          status: 'blocked',
          checkedAt: ctx.nowMs(),
          error,
          note: capability.reasonKey,
          checks: checksForError(error),
        });
      }
      if (capability.state === 'unsupported') {
        const error = makeError('UNSUPPORTED');
        return Promise.resolve({
          status: 'unsupported',
          checkedAt: ctx.nowMs(),
          error,
          note: capability.reasonKey,
          checks: { network: false, protocol: true, capability: false, execution: 'not_run' },
        });
      }
      const status: ServiceHealthState =
        capability.state === 'available_offline'
          ? 'available'
          : capability.state === 'language_pack_required' || capability.state === 'downloading'
            ? 'degraded'
            : capability.state === 'unknown'
              ? 'degraded'
              : 'unavailable';
      return Promise.resolve({
        status,
        checkedAt: ctx.nowMs(),
        languages: base.value.languages,
        capabilities: base.value.capabilities,
        note: `browser-translator-${capability.state}`,
        checks: {
          network: false,
          protocol: true,
          capability: capability.state === 'available_offline',
          execution: 'not_run',
        },
      });
    },
    async execute(profile, request, ctx) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return fromServiceError(normalizeServiceError(base.error));
      if (request.capability === 'asr') {
        if (!ctx.browser?.hasSpeechRecognition) return fromServiceError(makeError('UNSUPPORTED'));
        if (ctx.localOnly && ctx.browser.speechRecognitionLocal !== true) return localOnlyResult();
        // No browser SpeechRecognition execution is auto-routed: remote/unknown processing is
        // never silently used for private audio; local recognition is not wired in this build.
        return fromServiceError(makeError('PENDING_INTEGRATION'));
      }
      const cap = browserTranslatorCapability(base.value, ctx);
      if (ctx.localOnly && !cap.localOnlyAllowed) return localOnlyResult();
      if (cap.state !== 'available_offline')
        return fromServiceError(makeError('PENDING_INTEGRATION'));
      void request;
      // Actual browser Translator execution is wired in the lab when a language pack is
      // already available offline; adapters never download language packs implicitly.
      return fromServiceError(makeError('PENDING_INTEGRATION'));
    },
    cancel: () => false,
    normalizeError: normalizeServiceError,
  };
  return adapter;
}

export function createMyMemoryServiceAdapter(): ServiceAdapter {
  const cancel = new CancelRegistry();
  const adapter: ServiceAdapter = {
    id: 'mymemory-restricted',
    providerId: 'mymemory',
    connection: 'client_direct',
    capabilities: ['translation'],
    validateConfig(profile) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return base;
      if (base.value.endpointHost !== 'api.mymemory.translated.net')
        return fail('INVALID_ENDPOINT_HOST', 'endpointHost');
      return { ok: true, value: undefined };
    },
    estimateCost(profile, input) {
      return commonEstimateCost(profile, input);
    },
    checkLanguages(profile, capability, pair) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return base;
      return commonCheckLanguages(base.value, capability, pair);
    },
    async testConnection(profile, ctx) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) {
        const error = normalizeServiceError(base.error);
        return { status: 'unconfigured', checkedAt: ctx.nowMs(), error, checks: checksForError(error) };
      }
      const runtimeError = checkRuntime(base.value, ctx, { remote: true, requireCredential: false });
      if (runtimeError)
        return {
          status: errorStatus(runtimeError),
          checkedAt: ctx.nowMs(),
          error: runtimeError,
          checks: checksForError(runtimeError),
        };
      if (ctx.explicitConsent !== true)
        return {
          status: 'authorization_required',
          checkedAt: ctx.nowMs(),
          error: makeError('EXPLICIT_CONSENT_REQUIRED'),
          checks: { network: false, protocol: false, auth: false, execution: 'not_run' },
        };
      if (!ctx.transport)
        return {
          status: 'not_tested',
          checkedAt: ctx.nowMs(),
          note: 'transport_unavailable',
          checks: { network: false, protocol: false, execution: 'not_run' },
        };
      const started = ctx.nowMs();
      const request = myMemoryAdapter.buildRequest('The rain stopped.', { source: 'en', target: 'zh-CN' });
      const response = await callWithRetries(
        ctx.transport,
        () => request,
        base.value,
        ctx,
        new AbortController().signal,
        { remote: true, requireCredential: false },
      );
      const finished = ctx.nowMs();
      if (!response.ok)
        return {
          status: errorStatus(response.error),
          checkedAt: finished,
          ...(finished > started ? { latencyMs: finished - started } : {}),
          error: response.error,
          checks: checksForError(response.error),
        };
      const parsed = myMemoryAdapter.parseResponse({
        status: response.value.status,
        headers: response.value.headers,
        body: response.value.body,
      });
      if (!parsed.ok) {
        const error = normalizeServiceError(parsed.error);
        return {
          status: errorStatus(error),
          checkedAt: finished,
          ...(finished > started ? { latencyMs: finished - started } : {}),
          error,
          checks: checksForError(error),
        };
      }
      return {
        status: 'degraded',
        checkedAt: finished,
        ...(finished > started ? { latencyMs: finished - started } : {}),
        capabilities: [...base.value.capabilities],
        languages: [...base.value.languages],
        note: 'mymemory-restricted-short-sentence',
        checks: { network: true, protocol: true, capability: true, execution: 'not_run' },
      };
    },
    async execute(profile, request, ctx) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return fromServiceError(normalizeServiceError(base.error));
      if (request.capability !== 'translation')
        return fromServiceError(makeError('UNSUPPORTED_CAPABILITY'));
      if (ctx.localOnly) return localOnlyResult();
      if (ctx.explicitConsent !== true)
        return fromServiceError(makeError('EXPLICIT_CONSENT_REQUIRED'));
      if (!ctx.transport) return fromServiceError(makeError('NETWORK_ERROR'));
      const signal = cancel.register(ctx.taskId, ctx.signal);
      try {
        const req = myMemoryAdapter.buildRequest(request.text, {
          source: request.sourceLanguage,
          target: request.targetLanguage,
        });
        const response = await callWithRetries(
          ctx.transport,
          () => req,
          base.value,
          ctx,
          signal,
          { remote: true, requireCredential: false },
        );
        if (!response.ok) return fromServiceError(response.error);
        const parsed = myMemoryAdapter.parseResponse({
          status: response.value.status,
          headers: response.value.headers,
          body: response.value.body,
        });
        if (!parsed.ok) return fromServiceError(normalizeServiceError(parsed.error));
        return { ok: true, value: { capability: 'translation', text: parsed.value.translation } };
      } finally {
        cancel.cleanup(ctx.taskId);
      }
    },
    cancel: (taskId) => cancel.cancel(taskId),
    normalizeError: normalizeServiceError,
  };
  return adapter;
}

/** User-run local ASR HTTP service adapter (loopback only; no credential required). */
export function createLocalAsrServiceAdapter(): ServiceAdapter {
  const cancel = new CancelRegistry();
  const adapter = callAdapter('local-asr-http', {
    providerId: 'glottoflux-local-asr',
    connection: 'local',
    capabilities: ['asr'],
    validateConfig(profile) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return base;
      const p = base.value;
      const url = endpointBase(p);
      if (!url || !loopbackEndpoint(url)) return fail('INVALID_ENDPOINT_URL', 'endpointUrl', 'LOOPBACK_ONLY');
      return { ok: true, value: undefined };
    },
    estimateCost(profile, input) {
      return commonEstimateCost(profile, input);
    },
    checkLanguages(profile, capability, pair) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return base;
      return commonCheckLanguages(base.value, capability, pair);
    },
    async testConnection(profile, ctx) {
      const checkedAt = ctx.nowMs();
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) {
        const error = normalizeServiceError(base.error);
        return { status: 'unconfigured', checkedAt, error, checks: checksForError(error) };
      }
      const p = base.value;
      const runtimeError = checkRuntime(p, ctx, { remote: false, requireCredential: false });
      if (runtimeError) return { status: errorStatus(runtimeError), checkedAt, error: runtimeError, checks: checksForError(runtimeError) };
      const baseUrl = endpointBase(p);
      if (!baseUrl || !loopbackEndpoint(baseUrl)) {
        const error = makeError('INVALID_ENDPOINT_URL');
        return { status: 'unconfigured', checkedAt, error, checks: checksForError(error) };
      }
      if (!ctx.transport) return { status: 'not_tested', checkedAt, note: 'transport_unavailable', checks: { network: false, protocol: false, execution: 'not_run' } };
      const startedAt = ctx.nowMs();
      const signal = new AbortController().signal;
      const response = await callWithRetries(
        ctx.transport,
        () => ({ url: `${baseUrl}/health`, method: 'GET', headers: { Accept: 'application/json' } }),
        p, ctx, signal, { remote: false, requireCredential: false },
      );
      const finishedAt = ctx.nowMs();
      const latency = finishedAt > startedAt ? { latencyMs: finishedAt - startedAt } : {};
      if (!response.ok) return { status: errorStatus(response.error), checkedAt: finishedAt, ...latency, error: response.error, checks: checksForError(response.error) };
      const parsed = parseJsonProtocol(response.value);
      if (!parsed.ok) return { status: errorStatus(parsed.error), checkedAt: finishedAt, ...latency, error: parsed.error, checks: { network: true, protocol: false, execution: 'not_run' } };
      const body = parsed.value;
      const caps = isRecord(body) && Array.isArray(body.capabilities) ? body.capabilities : [];
      if (!isRecord(body) || body.ok !== true || !caps.includes('asr')) {
        const error = makeError('INVALID_PROTOCOL');
        return { status: 'unavailable', checkedAt: finishedAt, ...latency, error, checks: { network: true, protocol: false, execution: 'not_run' } };
      }
      const models = Array.isArray(body.models) ? body.models.filter((m): m is string => typeof m === 'string') : undefined;
      const model = selectedModel(p);
      if (models && models.length && model && !models.includes(model.id)) {
        const error = makeError('MODEL_NOT_FOUND');
        return { status: 'unconfigured', checkedAt: finishedAt, ...latency, error, checks: { network: true, protocol: true, model: false, execution: 'not_run' } };
      }
      return {
        status: 'available', checkedAt: finishedAt, ...latency, capabilities: [...p.capabilities], languages: [...p.languages],
        note: typeof body.engine === 'string' ? `local-asr-${body.engine}` : 'local-asr-verified',
        checks: { network: true, protocol: true, capability: true, model: models ? Boolean(model) : true, execution: 'not_run' },
      };
    },
    async execute(profile, request, ctx) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return fromServiceError(normalizeServiceError(base.error));
      const p = base.value;
      if (!p.capabilities.includes(request.capability)) return fromServiceError(makeError('UNSUPPORTED_CAPABILITY'));
      if (request.capability !== 'asr') return fromServiceError(makeError('UNSUPPORTED_CAPABILITY'));
      const runtimeError = checkRuntime(p, ctx, { remote: false, requireCredential: false });
      if (runtimeError) return fromServiceError(runtimeError);
      const baseUrl = endpointBase(p);
      if (!baseUrl || !loopbackEndpoint(baseUrl)) return fromServiceError(makeError('INVALID_ENDPOINT_URL'));
      if (!ctx.transport) return fromServiceError(makeError('NETWORK_ERROR'));
      if (typeof request.audioBase64 !== 'string' || !request.audioBase64) return fromServiceError(makeError('INVALID_AUDIO_INPUT'));
      const model = selectedModel(p);
      const signal = cancel.register(ctx.taskId, ctx.signal);
      try {
        if (signal.aborted) return cancelledResult();
        const payload = JSON.stringify({
          audioRef: request.audioRef,
          audioBase64: request.audioBase64,
          mimeType: request.mimeType ?? 'audio/wav',
          ...(request.language ? { language: request.language } : {}),
          ...(request.audioDurationMs !== undefined ? { audioDurationMs: request.audioDurationMs } : {}),
          ...(request.audioRange ? { range: request.audioRange } : {}),
          ...(model ? { modelId: model.id } : {}),
        });
        const reply = await callWithRetries(
          ctx.transport,
          () => ({ url: `${baseUrl}/transcribe`, method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: payload }),
          p, ctx, signal, { remote: false, requireCredential: false },
        );
        if (!reply.ok) return fromServiceError(reply.error);
        const parsed = parseJsonProtocol(reply.value);
        if (!parsed.ok) return fromServiceError(parsed.error);
        if (providerErrorInBody(parsed.value)) return fromServiceError(makeError('PROVIDER_ERROR'));
        if (!isRecord(parsed.value) || typeof parsed.value.transcript !== 'string') return fromServiceError(makeError('INVALID_ASR_RESPONSE'));
        const transcript = parsed.value.transcript.trim();
        const noSpeech = parsed.value.noSpeech === true;
        if (!transcript && !noSpeech) return fromServiceError(makeError('EMPTY_TRANSCRIPTION'));
        const segs = sanitizeAsrSegments(parsed.value.segments);
        if (!segs.ok) return fromServiceError(makeError('INVALID_ASR_RESPONSE'));
        return {
          ok: true,
          value: {
            capability: 'asr', transcript, segments: segs.segments,
            ...(typeof parsed.value.language === 'string' ? { language: parsed.value.language } : {}),
            ...(typeof parsed.value.durationMs === 'number' && Number.isFinite(parsed.value.durationMs) ? { durationMs: parsed.value.durationMs } : {}),
            ...(typeof parsed.value.engine === 'string' ? { engine: parsed.value.engine } : {}),
            ...(typeof parsed.value.modelName === 'string' ? { modelName: parsed.value.modelName } : model ? { modelName: model.id } : {}),
            ...(noSpeech ? { noSpeech: true } : {}),
            ...(typeof parsed.value.energyRms === 'number' && Number.isFinite(parsed.value.energyRms) ? { energyRms: parsed.value.energyRms } : {}),
            segmentTiming: segs.segments.length ? 'segment' : 'none',
          },
        };
      } finally {
        cancel.cleanup(ctx.taskId);
      }
    },
    cancel: (taskId) => cancel.cancel(taskId),
  });
  return adapter;
}

export function createDefaultAdapterRegistry(): import('./service-center.ts').AdapterRegistryApi {
  const registry = createAdapterRegistry();
  for (const adapter of [
    createLocalTestAdapter(),
    createLocalAsrServiceAdapter(),
    createLocalTranslationServiceAdapter(),
    createMyMemoryServiceAdapter(),
    createBrowserNativeAdapter(),
    createOpenAiCompatibleAdapter(),
    createDeepSeekCompatibleAdapter(),
    createXiaomiMiMoCompatibleAdapter(),
    createLocalModelAdapter(),
    createCustomEndpointAdapter(),
    createSelfHostedAdapter(),
  ]) {
    const registered = registry.register(adapter);
    if (!registered.ok) throw Error(registered.error.code);
  }
  return registry;
}

export type { LanguagePair };
