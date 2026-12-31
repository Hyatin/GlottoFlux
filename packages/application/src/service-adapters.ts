import type {
  AdapterContext,
  AdapterHttpRequest,
  AdapterHttpResponse,
  AiServiceProfile,
  Capability,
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
} from '@glottoflux/contracts';
import { validateAiServiceProfile } from '@glottoflux/contracts';
import { myMemoryAdapter } from './direct.ts';
import type { LanguagePair } from './direct.ts';
import { createAdapterRegistry } from './service-center.ts';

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
  INVALID_ENDPOINT_URL: { category: 'config', retryable: false, suggestion: 'check_endpoint' },
  ENDPOINT_HOST_MISMATCH: { category: 'config', retryable: false, suggestion: 'check_endpoint' },
  AUTH_REQUIRED: { category: 'authorization', retryable: false, suggestion: 'add_credential' },
  AUTHORIZATION_REQUIRED: { category: 'authorization', retryable: false, suggestion: 'grant_permission' },
  EXPLICIT_CONSENT_REQUIRED: { category: 'authorization', retryable: false, suggestion: 'confirm_before_probe' },
  GRANT_REVOKED: { category: 'authorization', retryable: false, suggestion: 'reauthorize' },
  GRANT_EXPIRED: { category: 'authorization', retryable: false, suggestion: 'reauthorize' },
  GRANT_VERSION_MISMATCH: { category: 'authorization', retryable: false, suggestion: 'reauthorize' },
  HTTP_401: { category: 'auth', retryable: false, suggestion: 'check_credential' },
  HTTP_403: { category: 'auth', retryable: false, suggestion: 'check_credential_and_permissions' },
  HTTP_402: { category: 'quota', retryable: false, suggestion: 'check_quota_do_not_autopay' },
  HTTP_404: { category: 'config', retryable: false, suggestion: 'check_endpoint_and_model' },
  HTTP_429: { category: 'rate_limit', retryable: true, suggestion: 'wait_retry_after' },
  HTTP_400: { category: 'provider', retryable: false, suggestion: 'check_request' },
  HTTP_422: { category: 'provider', retryable: false, suggestion: 'check_request' },
  HTTP_5XX: { category: 'provider', retryable: true, suggestion: 'retry_later' },
  QUOTA_EXHAUSTED: { category: 'quota', retryable: false, suggestion: 'wait_quota_or_review' },
  QUOTA_INSUFFICIENT: { category: 'quota', retryable: false, suggestion: 'wait_quota_or_review' },
  TIMEOUT: { category: 'timeout', retryable: true, suggestion: 'increase_timeout_or_retry' },
  NETWORK_ERROR: { category: 'network', retryable: true, suggestion: 'check_network' },
  EMPTY_TRANSLATION: { category: 'provider', retryable: false, suggestion: 'check_provider_response' },
  INVALID_JSON: { category: 'provider', retryable: false, suggestion: 'check_provider_response' },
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
};

export function normalizeServiceError(error: unknown): ServiceError {
  // Never echo arbitrary upstream text/messages: they may include credentials or private data.
  if (isRecord(error)) {
    const rawCode = typeof error.code === 'string' ? error.code : '';
    if (/^HTTP_[3-5]\d\d$/.test(rawCode)) {
      if (rawCode === 'HTTP_403') return makeError('HTTP_403');
      if (rawCode === 'HTTP_400') return makeError('HTTP_400');
      if (rawCode === 'HTTP_404') return makeError('HTTP_404');
    }
    if (ERROR_SPECS[rawCode]) return makeError(rawCode);
    const status = typeof error.status === 'number' ? error.status : typeof error.statusCode === 'number' ? error.statusCode : undefined;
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
function makeError(code: string): ServiceError {
  const spec = ERROR_SPECS[code] ?? { category: 'unknown' as const, retryable: false, suggestion: 'check_service_configuration' };
  return {
    code,
    category: spec.category,
    retryable: spec.retryable,
    suggestion: spec.suggestion,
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
    return { ok: true, value: { known: false, reason: unit === 'token' ? 'token_count_unavailable' : 'missing_quantity' } };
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

async function callWithTimeout(
  transport: NonNullable<AdapterContext['transport']>,
  request: AdapterHttpRequest,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ ok: true; value: AdapterHttpResponse } | { ok: false; error: ServiceError }> {
  if (signal.aborted) return { ok: false, error: makeError('CANCELLED') };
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

async function callWithRetries(
  transport: NonNullable<AdapterContext['transport']>,
  build: () => AdapterHttpRequest,
  profile: AiServiceProfile,
  ctx: AdapterContext,
  signal: AbortSignal,
): Promise<{ ok: true; value: AdapterHttpResponse } | { ok: false; error: ServiceError }> {
  const attempts = (profile.maxRetries ?? 0) + 1;
  const timeoutMs = profile.timeoutMs ?? 30_000;
  const sleep = ctx.sleepMs ?? (() => Promise.resolve());
  let last: ServiceError = makeError('UNKNOWN_ERROR');
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (signal.aborted) return { ok: false, error: makeError('CANCELLED') };
    const result = await callWithTimeout(transport, build(), timeoutMs, signal);
    if (result.ok) {
      const response = result.value;
      if (response.status >= 200 && response.status < 300) return result;
      const error = httpStatusError(response.status);
      last = error;
      if (!error.retryable || attempt === attempts - 1) return { ok: false, error };
    } else {
      last = result.error;
      if (!result.error.retryable || attempt === attempts - 1) return result;
    }
    await sleep(Math.min(1000, 100 * 2 ** attempt));
  }
  return { ok: false, error: last };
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
        });
      }
      return Promise.resolve({
        status: 'available',
        checkedAt: ctx.nowMs(),
        capabilities: [...base.value.capabilities],
        languages: [...base.value.languages],
        note: 'local-test-adapter',
      });
    },
    async execute(profile, request, ctx) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return fromServiceError(normalizeServiceError(base.error));
      if (ctx.localOnly) {
        // local adapter is allowed in local-only mode
      }
      const signal = cancel.register(ctx.taskId, ctx.signal);
      await Promise.resolve();
      if (signal.aborted) {
        cancel.cleanup(ctx.taskId);
        return cancelledResult();
      }
      try {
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
              mimeType: 'application/x-glottoflux-local-test',
              bytes: 0,
              testOnly: true,
            };
            break;
          case 'segmentation': {
            output = {
              capability: 'segmentation',
              segments: [{ start: 0, end: request.text.length, text: request.text }],
              testOnly: true,
            };
            break;
          }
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
            output = {
              capability: 'proofreading',
              text: request.text,
              suggestions: [],
              testOnly: true,
            };
            break;
        }
        if (signal.aborted) return cancelledResult();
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

function createChatLikeAdapter(options: {
  id: string;
  providerId: string;
  connection: AiServiceProfile['connection'];
  capabilities: readonly Capability[];
  endpointKind: 'openai' | 'custom' | 'libretranslate';
  requiresConsent: boolean;
  credentialRequired: boolean;
}): ServiceAdapter {
  const cancel = new CancelRegistry();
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
        return { status: 'unconfigured', checkedAt, error: normalizeServiceError(base.error) };
      }
      const p = base.value;
      if (ctx.localOnly && p.connection !== 'local' && p.connection !== 'browser_builtin')
        return { status: 'blocked', checkedAt, error: makeError('LOCAL_ONLY_BLOCKED') };
      if (options.credentialRequired && !ctx.credential)
        return { status: 'authorization_required', checkedAt, error: makeError('AUTH_REQUIRED') };
      if (options.requiresConsent && ctx.explicitConsent !== true)
        return { status: 'authorization_required', checkedAt, error: makeError('EXPLICIT_CONSENT_REQUIRED') };
      const baseUrl = endpointBase(p);
      if (!baseUrl) return { status: 'unconfigured', checkedAt, error: makeError('INVALID_ENDPOINT_URL') };
      if (!ctx.transport) return { status: 'not_tested', checkedAt, note: 'transport_unavailable' };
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
      const response = await callWithRetries(ctx.transport, buildRequest, p, ctx, signal);
      const finishedAt = ctx.nowMs();
      if (!response.ok)
        return {
          status: errorStatus(response.error),
          checkedAt: finishedAt,
          ...(finishedAt > startedAt ? { latencyMs: finishedAt - startedAt } : {}),
          error: response.error,
        };
      if (response.value.status < 200 || response.value.status >= 300) {
        const error = httpStatusError(response.value.status);
        return {
          status: errorStatus(error),
          checkedAt: finishedAt,
          ...(finishedAt > startedAt ? { latencyMs: finishedAt - startedAt } : {}),
          error,
        };
      }
      return {
        status: options.endpointKind === 'libretranslate' ? 'available' : 'available',
        checkedAt: finishedAt,
        ...(finishedAt > startedAt ? { latencyMs: finishedAt - startedAt } : {}),
        capabilities: [...p.capabilities],
        languages: [...p.languages],
        note: 'connection-reachable',
      };
    },
    async execute(profile, request, ctx) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) return fromServiceError(normalizeServiceError(base.error));
      const p = base.value;
      if (!p.capabilities.includes(request.capability))
        return fromServiceError(makeError('UNSUPPORTED_CAPABILITY'));
      if (ctx.localOnly && p.connection !== 'local' && p.connection !== 'browser_builtin')
        return localOnlyResult();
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
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: requestBody,
            }),
            p,
            ctx,
            signal,
          );
          if (!reply.ok) return fromServiceError(reply.error);
          let parsed: unknown;
          try {
            parsed = JSON.parse(reply.value.body);
          } catch {
            return fromServiceError(makeError('INVALID_JSON'));
          }
          if (!isRecord(parsed) || typeof parsed.translatedText !== 'string' || !parsed.translatedText.trim())
            return fromServiceError(makeError('EMPTY_TRANSLATION'));
          return { ok: true, value: { capability: 'translation', text: parsed.translatedText } };
        }
        const prompt = mapRequestToTextCapability(request);
        if (!prompt) return fromServiceError(makeError('UNSUPPORTED_CAPABILITY'));
        const system = p.customPrompt
          ? `${p.customPrompt}\n\n${prompt}`
          : prompt;
        const isOpenAi = options.endpointKind === 'openai';
        const url = isOpenAi ? `${baseUrl}/chat/completions` : baseUrl;
        const body = JSON.stringify({
          ...(isOpenAi ? { model: model.id } : { model: model.id }),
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
            },
            body,
          }),
          p,
          ctx,
          signal,
        );
        if (!reply.ok) return fromServiceError(reply.error);
        let parsed: unknown;
        try {
          parsed = JSON.parse(reply.value.body);
        } catch {
          return fromServiceError(makeError('INVALID_JSON'));
        }
        let text: string | undefined;
        if (isRecord(parsed)) {
          if (Array.isArray(parsed.choices)) {
            const first = parsed.choices[0];
            if (isRecord(first) && isRecord(first.message) && typeof first.message.content === 'string')
              text = first.message.content;
          }
          if (text === undefined) {
            if (typeof parsed.translation === 'string') text = parsed.translation;
            else if (typeof parsed.text === 'string') text = parsed.text;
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

function capabilityOutput(
  request: ServiceCapabilityRequest,
  text: string,
): ServiceCapabilityResult {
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

export function createOpenAiCompatibleAdapter(): ServiceAdapter {
  return createChatLikeAdapter({
    id: 'openai-compatible',
    providerId: 'openai-compatible',
    connection: 'byok',
    capabilities: ['translation', 'simplification', 'summary', 'explanation', 'proofreading'],
    endpointKind: 'openai',
    requiresConsent: true,
    credentialRequired: true,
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

export function createBrowserNativeAdapter(): ServiceAdapter {
  const adapter: ServiceAdapter = {
    id: 'browser-native',
    providerId: 'browser-native',
    connection: 'browser_builtin',
    capabilities: ['translation'],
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
        return Promise.resolve({
          status: 'unconfigured',
          checkedAt: ctx.nowMs(),
          error: normalizeServiceError(base.error),
        });
      }
      const browser =
        ctx.browser ??
        (typeof globalThis !== 'undefined' && 'Translator' in globalThis
          ? { hasTranslator: typeof (globalThis as { Translator?: unknown }).Translator !== 'undefined' }
          : { hasTranslator: false });
      if (!browser.hasTranslator) {
        return Promise.resolve({
          status: 'unsupported',
          checkedAt: ctx.nowMs(),
          error: makeError('UNSUPPORTED'),
        });
      }
      const availability = browser.availability ?? 'unknown';
      if (availability === 'unavailable') {
        return Promise.resolve({
          status: 'unavailable',
          checkedAt: ctx.nowMs(),
          error: makeError('UNSUPPORTED'),
        });
      }
      return Promise.resolve({
        status: availability === 'available' ? 'available' : 'degraded',
        checkedAt: ctx.nowMs(),
        languages: [...base.value.languages],
        capabilities: [...base.value.capabilities],
        note: `browser-translator-${availability}`,
      });
    },
    async execute() {
      // Detection is implemented for II-1B; actual browser translation execution is reserved.
      return fromServiceError(makeError('PENDING_INTEGRATION'));
    },
    cancel: () => false,
    normalizeError: normalizeServiceError,
  };
  return adapter;
}

export function createMyMemoryServiceAdapter(): ServiceAdapter {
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
    testConnection(profile, ctx) {
      const base = validateProfileWithAdapter(adapter, profile);
      if (!base.ok) {
        return Promise.resolve({
          status: 'unconfigured',
          checkedAt: ctx.nowMs(),
          error: normalizeServiceError(base.error),
        });
      }
      if (ctx.localOnly) {
        return Promise.resolve({
          status: 'blocked',
          checkedAt: ctx.nowMs(),
          error: makeError('LOCAL_ONLY_BLOCKED'),
        });
      }
      if (ctx.explicitConsent !== true) {
        return Promise.resolve({
          status: 'authorization_required',
          checkedAt: ctx.nowMs(),
          error: makeError('EXPLICIT_CONSENT_REQUIRED'),
        });
      }
      if (!ctx.transport) {
        return Promise.resolve({
          status: 'not_tested',
          checkedAt: ctx.nowMs(),
          note: 'transport_unavailable',
        });
      }
      const request = myMemoryAdapter.buildRequest('The rain stopped.', { source: 'en', target: 'zh-CN' });
      const started = ctx.nowMs();
      return callWithTimeout(ctx.transport, request, profile.timeoutMs ?? 30_000, new AbortController().signal).then(
        (response) => {
          const finished = ctx.nowMs();
          if (!response.ok) {
            return {
              status: errorStatus(response.error),
              checkedAt: finished,
              error: response.error,
            };
          }
          if (response.value.status !== 200) {
            const error = httpStatusError(response.value.status);
            return { status: errorStatus(error), checkedAt: finished, error };
          }
          const parsed = myMemoryAdapter.parseResponse({
            status: response.value.status,
            headers: response.value.headers,
            body: response.value.body,
          });
          if (!parsed.ok) {
            const error = normalizeServiceError(parsed.error);
            return { status: errorStatus(error), checkedAt: finished, error };
          }
          return {
            status: 'degraded',
            checkedAt: finished,
            ...(finished > started ? { latencyMs: finished - started } : {}),
            capabilities: [...base.value.capabilities],
            languages: [...base.value.languages],
            note: 'mymemory-restricted-short-sentence',
          };
        },
      );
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
      const req = myMemoryAdapter.buildRequest(request.text, {
        source: request.sourceLanguage,
        target: request.targetLanguage,
      });
      const response = await callWithTimeout(
        ctx.transport,
        req,
        base.value.timeoutMs ?? 30_000,
        ctx.signal ?? new AbortController().signal,
      );
      if (!response.ok) return fromServiceError(response.error);
      if (response.value.status !== 200)
        return fromServiceError(httpStatusError(response.value.status));
      const parsed = myMemoryAdapter.parseResponse({
        status: response.value.status,
        headers: response.value.headers,
        body: response.value.body,
      });
      if (!parsed.ok) return fromServiceError(normalizeServiceError(parsed.error));
      return { ok: true, value: { capability: 'translation', text: parsed.value.translation } };
    },
    cancel: () => false,
    normalizeError: normalizeServiceError,
  };
  return adapter;
}

export function createDefaultAdapterRegistry(): import('./service-center.ts').AdapterRegistryApi {
  const registry = createAdapterRegistry();
  for (const adapter of [
    createLocalTestAdapter(),
    createMyMemoryServiceAdapter(),
    createBrowserNativeAdapter(),
    createOpenAiCompatibleAdapter(),
    createCustomEndpointAdapter(),
    createSelfHostedAdapter(),
  ]) {
    const registered = registry.register(adapter);
    if (!registered.ok) throw Error(registered.error.code);
  }
  return registry;
}
export type { LanguagePair };
