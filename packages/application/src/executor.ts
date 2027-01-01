import type {
  AdapterContext,
  AdapterTransport,
  AdapterRuntimeState,
  AiServiceProfile,
  BudgetLimits,
  Capability,
  Id,
  Result,
  ServiceCapabilityRequest,
  ServiceCapabilityResult,
  ServiceCenterState,
  ServiceCostReceipt,
  ServiceError,
} from '@glottoflux/contracts';
import { BudgetLedger } from './budget.ts';
import type { BudgetOperationIdentity, Reservation } from './budget.ts';
import { RateLimitStore } from './direct.ts';
import type { AdapterRegistryApi } from './service-center.ts';
import { normalizeServiceError } from './service-adapters.ts';

export type ExecutorRuntimeSnapshot = Readonly<{
  localOnly?: boolean;
  accountActive?: boolean;
  identity?: string;
  authorizationError?: string;
  credentialRevokedRefs?: ReadonlySet<string>;
  cancelledTaskIds?: ReadonlySet<string>;
  /** Optional cross-tab live service enabled/version overrides keyed by service id. */
  services?: Readonly<Record<string, { version: string; enabled: boolean }>>;
}>;

export type ExecutorCredentialResolver = (ref: string) => Promise<string | undefined>;

export type ServiceExecutorOptions = Readonly<{
  registry: AdapterRegistryApi;
  getState: () => ServiceCenterState;
  getRuntime?: () => ExecutorRuntimeSnapshot;
  /** Fallback identity when runtime does not provide one; defaults to 'local'. */
  identity?: string;
  /** Workspace/account partition for request cache and fingerprinting. */
  workspaceId?: string;
  resolveCredential?: ExecutorCredentialResolver;
  /** Optional synchronous realtime credential presence mirror for retry checks. */
  isCredentialPresent?: (ref: string) => boolean;
  budgetLimits?: BudgetLimits;
  ledger?: BudgetLedger;
  transport?: AdapterTransport;
  browser?: AdapterContext['browser'];
  nowMs?: () => number;
  wallNowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  rateLimitStore?: RateLimitStore;
  maxRetryWaitMs?: number;
  maxIdempotencyEntries?: number;
  concurrency?: number;
  /** Optional local result recovery for completed operations after restore. */
  recoverResult?: (info: Readonly<{
    idempotencyKey: string;
    fingerprint: string;
    identity: string;
    workspace: string;
    serviceId: Id;
    serviceVersion: string;
  }>) => Promise<ServiceExecuteSuccess | undefined>;
}>;

export type ServiceExecuteRequest = Readonly<{
  capability: Capability;
  serviceId?: Id;
  taskId: Id;
  text?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
  translationSegments?: readonly Readonly<{
    id: Id;
    text: string;
    context?: string;
    glossary?: readonly Readonly<{ source: string; target: string; status: string; category: string }>[];
  }>[];
  translationMode?: 'structured' | 'plain';
  contextId?: string;
  language?: string;
  voiceRef?: Id;
  rate?: number;
  audioRef?: Id;
  audioRange?: Readonly<{ startMs: number; endMs: number }>;
  audioBase64?: string;
  audioMimeType?: string;
  audioDurationMs?: number;
  sourceRef?: Id;
  inputVersion?: string;
  transcript?: string;
  parameters?: Readonly<Record<string, string | number | boolean>>;
  promptVersion?: string;
  glossaryVersion?: string;
  /** Explicit local user authorization to send content to a remote service. */
  explicitConsent?: boolean;
  /** Separate explicit authorization for paid/metered/unknown-cost services. */
  paidAuthorized?: boolean;
  operation?: BudgetOperationIdentity;
  idempotencyKey?: string;
  signal?: AbortSignal;
}>;

/**
 * Cost lifecycle:
 * - estimatedMinor: local estimate only (never treated as confirmed actual cost)
 * - reservedMinor: ledger-held amount while cost is unresolved (null when unknown)
 * - confirmedMinor: only from a trusted provider receipt / explicit metering basis / free profile
 * - status: confirmed | estimated_only | uncertain | released
 */
export type ServiceExecuteCost =
  | Readonly<{
      status: 'confirmed';
      estimatedMinor: number | null;
      reservedMinor: number | null;
      confirmedMinor: number;
      basis: 'provider_receipt' | 'explicit_metering' | 'free_profile';
    }>
  | Readonly<{
      status: 'estimated_only';
      estimatedMinor: number;
      reservedMinor: number | null;
      confirmedMinor: null;
      reason: string;
      reconciliationRequired: true;
      reservationId: string;
    }>
  | Readonly<{
      status: 'uncertain';
      estimatedMinor: number | null;
      reservedMinor: number | null;
      confirmedMinor: null;
      reason: string;
      reconciliationRequired: true;
      reservationId: string;
    }>
  | Readonly<{
      status: 'released';
      estimatedMinor: number | null;
      reservedMinor: 0;
      confirmedMinor: 0;
      reason: string;
    }>;

export type ServiceExecuteSuccess = Readonly<{
  ok: true;
  result: ServiceCapabilityResult;
  serviceId: Id;
  serviceVersion: string;
  providerId: Id;
  cost: ServiceExecuteCost;
  durationMs: number;
  idempotencyKey: string;
  fingerprint: string;
  duplicate: boolean;
}>;

export type ServiceExecuteFailure = Readonly<{
  ok: false;
  error: ServiceError;
  serviceId?: Id;
  serviceVersion?: string;
  durationMs: number;
  idempotencyKey?: string;
  fingerprint?: string;
  cost?: ServiceExecuteCost;
  reconciliationRequired?: boolean;
}>;

export type ServiceExecuteOutcome = ServiceExecuteSuccess | ServiceExecuteFailure;

export type ServiceExecutor = Readonly<{
  execute: (request: ServiceExecuteRequest) => Promise<ServiceExecuteOutcome>;
  cancel: (taskId: Id) => boolean;
  activeCount: () => number;
  /** Bounded list of sent requests whose actual cost must be reconciled explicitly. */
  pendingCosts: () => readonly Reservation[];
  /** Explicit user reconciliation of an uncertain/estimated-only sent request. */
  reconcileCost: (
    reservationId: string,
    decision:
      | Readonly<{ decision: 'not_charged' }>
      | Readonly<{ decision: 'charged'; actualMinor: number }>,
  ) => Result<{ state: 'released' | 'settled'; spentMinor?: number }>;
}>;

const DEFAULT_LIMITS: BudgetLimits = Object.freeze({
  bookLimitMinor: null,
  dayLimitMinor: null,
  monthLimitMinor: null,
  allowUnknownCost: false,
  allowPaid: false,
});

/** Errors that can occur before any external send; safe for a paid request to release. */
const PRE_SEND_ERROR_CODES = new Set([
  'REQUEST_INVALID',
  'CONFIG_INVALID',
  'INVALID_CONFIG',
  'UNKNOWN_MODEL',
  'INVALID_ENDPOINT_URL',
  'ENDPOINT_HOST_MISMATCH',
  'SERVICE_VERSION_CHANGED',
  'AUTH_REQUIRED',
  'CREDENTIAL_REVOKED',
  'AUTHORIZATION_REQUIRED',
  'EXPLICIT_CONSENT_REQUIRED',
  'GRANT_REVOKED',
  'GRANT_EXPIRED',
  'GRANT_VERSION_MISMATCH',
  'IDENTITY_CHANGED',
  'ACCOUNT_INACTIVE',
  'LOCAL_ONLY_BLOCKED',
  'LOCAL_MODE',
  'SERVICE_DISABLED',
  'SERVICE_NOT_FOUND',
  'NO_DEFAULT_SERVICE',
  'CANCELLED',
  'BUDGET_EXCEEDED',
  'PAID_NOT_AUTHORIZED',
  'CONCURRENCY_LIMIT',
  'UNSUPPORTED',
  'UNSUPPORTED_CAPABILITY',
  'PENDING_INTEGRATION',
  'NOT_IMPLEMENTED',
  'LANGUAGE_NOT_SUPPORTED',
  'LANGUAGE_COVERAGE_UNKNOWN',
  'OPERATION_IDENTITY_REQUIRED',
  'IDEMPOTENCY_CONFLICT',
  'RESERVATION_RELEASED',
  'RESERVATION_CONFLICT',
  'RESERVATION_RELEASED',
]);

function failure(
  code: string,
  durationMs: number,
  extra: Partial<
    Pick<
      ServiceExecuteFailure,
      'serviceId' | 'serviceVersion' | 'idempotencyKey' | 'fingerprint' | 'cost' | 'reconciliationRequired'
    >
  > = {},
): ServiceExecuteFailure {
  const error = normalizeServiceError({ code });
  return {
    ok: false,
    error: {
      code,
      category: error.category,
      retryable: error.retryable,
      ...(error.suggestion !== undefined ? { suggestion: error.suggestion } : {}),
    },
    durationMs,
    ...extra,
  };
}

function isLocalConnection(connection: string): boolean {
  return connection === 'local' || connection === 'browser_builtin';
}

function serviceRequest(req: ServiceExecuteRequest): Result<ServiceCapabilityRequest> {
  switch (req.capability) {
    case 'translation':
      if (typeof req.text !== 'string' || !req.sourceLanguage || !req.targetLanguage)
        return { ok: false, error: { code: 'REQUEST_INVALID' } };
      return {
        ok: true,
        value: {
          capability: 'translation',
          text: req.text,
          sourceLanguage: req.sourceLanguage,
          targetLanguage: req.targetLanguage,
          ...(req.translationSegments?.length ? { segments: req.translationSegments } : {}),
          ...(req.translationMode ? { mode: req.translationMode } : req.translationSegments?.length ? { mode: 'structured' as const } : {}),
          ...(req.promptVersion ? { promptVersion: req.promptVersion } : {}),
          ...(req.glossaryVersion ? { glossaryVersion: req.glossaryVersion } : {}),
          ...(req.contextId ? { contextId: req.contextId } : {}),
          ...(req.parameters ? { parameters: req.parameters } : {}),
        },
      };
    case 'asr':
      if (!req.audioRef) return { ok: false, error: { code: 'REQUEST_INVALID' } };
      return {
        ok: true,
        value: {
          capability: 'asr',
          audioRef: req.audioRef,
          ...(req.language ? { language: req.language } : {}),
          ...(req.audioBase64 !== undefined ? { audioBase64: req.audioBase64 } : {}),
          ...(req.audioMimeType ? { mimeType: req.audioMimeType } : {}),
          ...(req.audioDurationMs !== undefined ? { audioDurationMs: req.audioDurationMs } : {}),
          ...(req.audioRange ? { audioRange: req.audioRange } : {}),
          ...(req.parameters?.modelId && typeof req.parameters.modelId === 'string' ? { modelId: req.parameters.modelId } : {}),
        },
      };
    case 'synthesis':
      if (typeof req.text !== 'string' || !req.language) return { ok: false, error: { code: 'REQUEST_INVALID' } };
      return {
        ok: true,
        value: {
          capability: 'synthesis',
          text: req.text,
          language: req.language,
          ...(req.voiceRef ? { voiceRef: req.voiceRef } : {}),
        },
      };
    case 'alignment':
      if (!req.sourceRef) return { ok: false, error: { code: 'REQUEST_INVALID' } };
      return {
        ok: true,
        value: {
          capability: 'alignment',
          sourceRef: req.sourceRef,
          ...(req.transcript !== undefined ? { transcript: req.transcript } : {}),
          ...(req.language ? { language: req.language } : {}),
        },
      };
    case 'segmentation':
    case 'simplification':
    case 'summary':
    case 'explanation':
    case 'proofreading':
      if (typeof req.text !== 'string' || !req.language) return { ok: false, error: { code: 'REQUEST_INVALID' } };
      return {
        ok: true,
        value: { capability: req.capability, text: req.text, language: req.language } as ServiceCapabilityRequest,
      };
  }
}

function validateReceipt(receipt: unknown): ServiceCostReceipt | undefined {
  if (typeof receipt !== 'object' || receipt === null || Array.isArray(receipt)) return undefined;
  const r = receipt as Record<string, unknown>;
  if (!Number.isSafeInteger(r.amountMinor) || (r.amountMinor as number) < 0) return undefined;
  if (r.basis !== 'provider_receipt' && r.basis !== 'explicit_metering') return undefined;
  if (r.currency !== undefined && (typeof r.currency !== 'string' || !r.currency.trim())) return undefined;
  return {
    amountMinor: r.amountMinor as number,
    basis: r.basis,
    ...(r.currency !== undefined ? { currency: r.currency as string } : {}),
  };
}

function validateResult(capability: Capability, result: ServiceCapabilityResult): boolean {
  if (result.capability !== capability) return false;
  if (result.costReceipt !== undefined && !validateReceipt(result.costReceipt)) return false;
  if (result.capability === 'translation') {
    if (typeof result.text !== 'string') return false;
    if (result.segments !== undefined) {
      return Array.isArray(result.segments) && result.segments.every((x) => typeof x.id === 'string' && x.id.length > 0 && typeof x.text === 'string');
    }
    return result.text.length > 0;
  }
  if (result.capability === 'asr') {
    if (typeof result.transcript !== 'string' || !Array.isArray(result.segments)) return false;
    return result.segments.every((s) => typeof s.text === 'string' && Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && s.startMs >= 0 && s.endMs >= s.startMs);
  }
  if (result.capability === 'synthesis')
    return typeof result.mimeType === 'string' && typeof result.bytes === 'number' && typeof result.audioRef === 'string';
  return true;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  const obj = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(obj)
      .sort()
      .filter((k) => obj[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k]))
      .join(',') +
    '}'
  );
}

/** Local deterministic 128-bit content/identity hash; never stores private text in keys. */
function hash128(input: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  let c = 0x9e3779b9;
  let d = 0x85ebca6b;
  for (let i = 0; i < input.length; i++) {
    const x = input.charCodeAt(i);
    a = Math.imul(a ^ x, 0x01000193) >>> 0;
    b = Math.imul(b + x, 0x85ebca6b) >>> 0;
    c = Math.imul(c ^ x, 0xc2b2ae35) >>> 0;
    d = Math.imul(d + x, 0x27d4eb2f) >>> 0;
  }
  return [a, b, c, d].map((n) => n.toString(16).padStart(8, '0')).join('');
}

function requestFingerprint(
  req: ServiceExecuteRequest,
  profile: AiServiceProfile,
  adapterId: string,
  identity: string,
  workspace: string,
): string {
  const model = profile.selectedModelId
    ? profile.models.find((m) => m.id === profile.selectedModelId)
    : profile.models[0];
  const material = {
    identity,
    workspace,
    service: {
      id: profile.id,
      version: profile.version,
      providerId: profile.providerId,
      adapterId,
      connection: profile.connection,
      endpointHost: profile.endpointHost ?? null,
      endpointUrl: profile.endpointUrl ?? null,
      selectedModelId: profile.selectedModelId ?? null,
      modelVersion: model?.version ?? null,
      modelCapabilities: model?.capabilities ?? [],
      customPrompt: profile.customPrompt ?? null,
      customParams: profile.customParams ?? null,
      cost: profile.cost,
    },
    request: {
      capability: req.capability,
      text: req.text ?? null,
      sourceLanguage: req.sourceLanguage ?? null,
      targetLanguage: req.targetLanguage ?? null,
      language: req.language ?? null,
      voiceRef: req.voiceRef ?? null,
      rate: req.rate ?? null,
      audioRef: req.audioRef ?? null,
      audioRange: req.audioRange ?? null,
      audioMimeType: req.audioMimeType ?? null,
      audioDurationMs: req.audioDurationMs ?? null,
      sourceRef: req.sourceRef ?? null,
      inputVersion: req.inputVersion ?? null,
      transcript: req.transcript ?? null,
      parameters: req.parameters ?? null,
      promptVersion: req.promptVersion ?? null,
      glossaryVersion: req.glossaryVersion ?? null,
      translationSegments: req.translationSegments ?? null,
      translationMode: req.translationMode ?? null,
      contextId: req.contextId ?? null,
    },
  };
  return hash128(canonicalJson(material));
}

function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) return Promise.resolve({ aborted: true });
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      resolve({ aborted: true });
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        if (signal.aborted) resolve({ aborted: true });
        else resolve({ aborted: false, value });
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

type CacheEntry = Readonly<{
  fingerprint: string;
  identity: string;
  workspace: string;
  serviceId: Id;
  serviceVersion: string;
  outcome: ServiceExecuteSuccess;
}>;

export function createServiceExecutor(options: ServiceExecutorOptions): ServiceExecutor {
  const ledger = options.ledger ?? new BudgetLedger(options.budgetLimits ?? DEFAULT_LIMITS);
  const rateLimitStore = options.rateLimitStore ?? new RateLimitStore();
  const now = options.nowMs ?? (() => Date.now());
  const wallNow = options.wallNowMs ?? now;
  const sleep = options.sleepMs ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const active = new Map<Id, AbortController>();
  const inFlight = new Map<string, { fingerprint: string; promise: Promise<ServiceExecuteOutcome> }>();
  const completed = new Map<string, CacheEntry>();
  const maxIdempotent = Math.max(1, options.maxIdempotencyEntries ?? 128);
  const maxConcurrency = Math.max(1, options.concurrency ?? 16);
  const runningByService = new Map<string, number>();
  const waiters = new Map<string, Array<() => void>>();
  let activeCount = 0;

  function identitySnapshot(): { identity: string; workspace: string } {
    const rt = options.getRuntime?.();
    return {
      identity: rt?.identity ?? options.identity ?? 'local',
      workspace: options.workspaceId ?? 'default',
    };
  }

  function acquireService(serviceId: string, signal?: AbortSignal): Promise<boolean> {
    const running = runningByService.get(serviceId) ?? 0;
    if (running < maxConcurrency) {
      runningByService.set(serviceId, running + 1);
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const list = waiters.get(serviceId) ?? [];
      const onAbort = () => {
        const idx = list.indexOf(wake);
        if (idx >= 0) list.splice(idx, 1);
        if (!list.length) waiters.delete(serviceId);
        resolve(false);
      };
      const wake = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve(true);
      };
      list.push(wake);
      waiters.set(serviceId, list);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  function releaseService(serviceId: string): void {
    const list = waiters.get(serviceId);
    if (list && list.length) {
      const wake = list.shift();
      if (!list.length) waiters.delete(serviceId);
      wake?.();
      return;
    }
    const running = (runningByService.get(serviceId) ?? 1) - 1;
    if (running <= 0) runningByService.delete(serviceId);
    else runningByService.set(serviceId, running);
  }

  function remember(key: string, entry: CacheEntry): void {
    completed.set(key, entry);
    while (completed.size > maxIdempotent) {
      const oldest = completed.keys().next().value;
      if (oldest === undefined) break;
      completed.delete(oldest);
    }
  }

  function resolveProfile(req: ServiceExecuteRequest, state: ServiceCenterState): AiServiceProfile | undefined {
    return req.serviceId
      ? state.services.find((s) => s.id === req.serviceId)
      : (() => {
          const d = state.defaults.find((x) => x.capability === req.capability);
          return d ? state.services.find((s) => s.id === d.serviceId) : undefined;
        })();
  }

  function preflight(
    req: ServiceExecuteRequest,
    profile: AiServiceProfile,
    adapterCapabilities: readonly Capability[],
    request: Result<ServiceCapabilityRequest>,
    state: ServiceCenterState,
    runtime: ExecutorRuntimeSnapshot,
  ): ServiceError | undefined {
    if (runtime.accountActive === false)
      return { code: 'ACCOUNT_INACTIVE', category: 'authorization', retryable: false };
    if (runtime.authorizationError) {
      const base = normalizeServiceError({ code: runtime.authorizationError });
      return { code: runtime.authorizationError, category: base.category, retryable: base.retryable };
    }
    if (runtime.cancelledTaskIds?.has(req.taskId) || req.signal?.aborted)
      return { code: 'CANCELLED', category: 'cancelled', retryable: false };
    if (profile.enabled === false)
      return { code: 'SERVICE_DISABLED', category: 'config', retryable: false };
    if (!profile.capabilities.includes(req.capability))
      return { code: 'UNSUPPORTED_CAPABILITY', category: 'unsupported', retryable: false };
    if (!adapterCapabilities.includes(req.capability))
      return { code: 'PENDING_INTEGRATION', category: 'unsupported', retryable: false };
    if (!request.ok) {
      const base = normalizeServiceError({ code: request.error.code });
      return { code: request.error.code, category: base.category, retryable: base.retryable };
    }
    const localOnly = runtime.localOnly ?? state.localOnly;
    const remote = !isLocalConnection(profile.connection);
    if (remote && localOnly)
      return { code: 'LOCAL_ONLY_BLOCKED', category: 'local_only', retryable: false };
    if (remote && req.explicitConsent !== true)
      return { code: 'EXPLICIT_CONSENT_REQUIRED', category: 'authorization', retryable: false };
    const paidKind = profile.cost.kind === 'metered' || profile.cost.kind === 'unknown';
    if (paidKind && req.paidAuthorized !== true)
      return { code: 'PAID_NOT_AUTHORIZED', category: 'authorization', retryable: false };
    if (profile.credentialRef) {
      if (runtime.credentialRevokedRefs?.has(profile.credentialRef))
        return { code: 'CREDENTIAL_REVOKED', category: 'authorization', retryable: false };
      if (options.isCredentialPresent && !options.isCredentialPresent(profile.credentialRef))
        return { code: 'AUTH_REQUIRED', category: 'authorization', retryable: false };
    }
    return undefined;
  }

  async function run(
    req: ServiceExecuteRequest,
    profile: AiServiceProfile,
    adapter: import('@glottoflux/contracts').ServiceAdapter,
    request: ServiceCapabilityRequest,
    idempotencyKey: string,
    fingerprint: string,
    identity: string,
    workspace: string,
    startedAt: number,
  ): Promise<ServiceExecuteOutcome> {
    const elapsed = () => Math.max(0, now() - startedAt);
    const extraBase = { serviceId: profile.id, serviceVersion: profile.version, idempotencyKey, fingerprint };
    // Establish task lifecycle and cancellation identity before any await.
    const controller = new AbortController();
    active.set(req.taskId, controller);
    activeCount++;
    const onExternalAbort = () => controller.abort();
    if (req.signal) {
      if (req.signal.aborted) controller.abort();
      else req.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    let acquired = false;
    let reserved = false;
    let reservationResolved = false;
    let sent = false;
    let reservationId = '';
    let estimateKnown = false;
    let estimatedMinor: number | null = null;

    try {
      if (controller.signal.aborted) return failure('CANCELLED', elapsed(), extraBase);
      const runtimeAtStart = options.getRuntime?.() ?? {};
      const localOnly = runtimeAtStart.localOnly ?? options.getState().localOnly;
      const paidKind = profile.cost.kind === 'metered' || profile.cost.kind === 'unknown';
      const paidAuthorized = req.paidAuthorized === true;

      let credential: string | undefined;
      if (profile.credentialRef) {
        if (!options.resolveCredential) return failure('AUTH_REQUIRED', elapsed(), extraBase);
        const resolved = await raceAbort(
          options.resolveCredential(profile.credentialRef),
          controller.signal,
        );
        if (resolved.aborted || controller.signal.aborted)
          return failure('CANCELLED', elapsed(), extraBase);
        credential = resolved.value;
        if (credential === undefined) return failure('AUTH_REQUIRED', elapsed(), extraBase);
      }

      if (controller.signal.aborted) return failure('CANCELLED', elapsed(), extraBase);
      acquired = await acquireService(profile.id, controller.signal);
      if (!acquired || controller.signal.aborted) return failure('CANCELLED', elapsed(), extraBase);

      if (controller.signal.aborted) return failure('CANCELLED', elapsed(), extraBase);
      const estimateInput = {
        capability: req.capability,
        ...(req.text !== undefined ? { characters: req.text.length } : {}),
        ...(req.audioRef ? { bytes: 0 } : {}),
        ...(req.audioRange ? { audioMs: Math.max(0, req.audioRange.endMs - req.audioRange.startMs) } : {}),
        ...(req.audioDurationMs !== undefined ? { audioMs: Math.max(0, req.audioDurationMs) } : {}),
        requests: 1,
      };
      const estimated = adapter.estimateCost(profile, estimateInput);
      if (!estimated.ok) return failure(estimated.error.code, elapsed(), extraBase);
      estimateKnown = estimated.value.known === true && typeof estimated.value.amountMinor === 'number';
      estimatedMinor = estimateKnown ? (estimated.value.amountMinor ?? 0) : null;
      if (!estimateKnown && !paidAuthorized)
        return failure('PAID_NOT_AUTHORIZED', elapsed(), extraBase);
      if (paidKind && !paidAuthorized)
        return failure('PAID_NOT_AUTHORIZED', elapsed(), extraBase);
      if (paidKind && req.operation === undefined)
        return failure('OPERATION_IDENTITY_REQUIRED', elapsed(), extraBase);
      const costEstimate = estimateKnown
        ? ({ known: true, amountMinor: estimatedMinor ?? 0 } as const)
        : ({ known: false, reason: estimated.value.reason ?? 'cost_unknown' } as const);

      if (controller.signal.aborted) return failure('CANCELLED', elapsed(), extraBase);
      reservationId = `exec:${hash128(identity + '\u0000' + workspace + '\u0000' + idempotencyKey)}:done`;
      const reserveResult = ledger.reserve({
        id: reservationId,
        estimate: costEstimate,
        service: { cost: profile.cost },
        ...(paidAuthorized ? { paid: true } : {}),
        purpose: `service:${req.capability}`,
        fingerprint,
        ...(req.operation ? { operation: req.operation } : {}),
      });
      if (!reserveResult.ok) {
        const code = reserveResult.error.code;
        return failure(code, elapsed(), extraBase);
      }
      reservationId = reserveResult.value.reservationId;
      if (reserveResult.value.duplicate === true) {
        const existing = ledger.lookup(reservationId);
        if (existing?.fingerprint !== undefined && existing.fingerprint !== fingerprint)
          return failure('IDEMPOTENCY_CONFLICT', elapsed(), extraBase);
        if (existing?.state === 'settled') {
          if (options.recoverResult) {
            const recovered = await raceAbort(
              options.recoverResult({
                idempotencyKey,
                fingerprint,
                identity,
                workspace,
                serviceId: profile.id,
                serviceVersion: profile.version,
              }),
              controller.signal,
            );
            if (recovered.aborted) return failure('CANCELLED', elapsed(), extraBase);
            if (
              recovered.value &&
              recovered.value.ok &&
              recovered.value.serviceId === profile.id &&
              recovered.value.serviceVersion === profile.version &&
              recovered.value.fingerprint === fingerprint
            )
              return { ...recovered.value, duplicate: true };
          }
          return failure('OPERATION_RESULT_UNAVAILABLE', elapsed(), extraBase);
        }
        if (existing?.state === 'uncertain')
          return failure('OPERATION_COST_UNCERTAIN', elapsed(), extraBase);
        if (existing?.state === 'held')
          return failure('OPERATION_IN_PROGRESS', elapsed(), extraBase);
        if (existing?.state === 'released')
          return failure('OPERATION_RELEASED', elapsed(), extraBase);
        return failure('OPERATION_DUPLICATE', elapsed(), extraBase);
      }
      reserved = true;

      // Cancellation while waiting for budget/reservation: nothing sent, safe release.
      if (controller.signal.aborted) {
        ledger.release(reservationId);
        reservationResolved = true;
        reserved = false;
        return failure('CANCELLED', elapsed(), {
          ...extraBase,
          cost: {
            status: 'released',
            estimatedMinor,
            reservedMinor: 0,
            confirmedMinor: 0,
            reason: 'cancelled_before_send',
          },
        });
      }

      const runtime = (): AdapterRuntimeState => {
        const latestState = options.getState();
        const latestRuntime = options.getRuntime?.() ?? {};
        const latestProfile = latestState.services.find((s) => s.id === profile.id);
        const liveService = latestRuntime.services?.[profile.id];
        return {
          localOnly: latestRuntime.localOnly ?? latestState.localOnly,
          serviceEnabled: liveService ? liveService.enabled : latestProfile ? latestProfile.enabled !== false : false,
          serviceVersion: liveService?.version ?? latestProfile?.version ?? profile.version,
          credentialPresent: profile.credentialRef
            ? options.isCredentialPresent
              ? options.isCredentialPresent(profile.credentialRef)
              : credential !== undefined
            : true,
          credentialRevoked: profile.credentialRef
            ? latestRuntime.credentialRevokedRefs?.has(profile.credentialRef) === true
            : false,
          ...(latestRuntime.identity !== undefined ? { identity: latestRuntime.identity } : {}),
          ...(latestRuntime.accountActive !== undefined ? { accountActive: latestRuntime.accountActive } : {}),
          cancelled: controller.signal.aborted || latestRuntime.cancelledTaskIds?.has(req.taskId) === true,
          ...(latestRuntime.authorizationError !== undefined
            ? { authorizationError: latestRuntime.authorizationError }
            : {}),
        };
      };
      const automaticRetryAllowed = !(paidKind || !estimateKnown) || adapter.supportsProviderIdempotency === true;
      const context: AdapterContext = {
        nowMs: now,
        wallNowMs: wallNow,
        signal: controller.signal,
        taskId: req.taskId,
        explicitConsent: req.explicitConsent === true,
        localOnly,
        runtime,
        rateLimitStore,
        rateLimitKey: `${profile.providerId}:${profile.endpointHost ?? profile.endpointUrl ?? 'local'}`,
        ...(options.maxRetryWaitMs !== undefined ? { maxRetryWaitMs: options.maxRetryWaitMs } : {}),
        ...(runtimeAtStart.identity !== undefined ? { identity: runtimeAtStart.identity } : {}),
        sleepMs: sleep,
        onSend: () => {
          sent = true;
        },
        automaticRetryAllowed,
        ...(credential !== undefined ? { credential } : {}),
        ...(options.transport ? { transport: options.transport } : {}),
        ...(options.browser ? { browser: options.browser } : {}),
      };

      const markUncertain = (reason: string): ServiceExecuteCost => {
        const marked = ledger.markUncertain(reservationId);
        if (marked.ok) {
          reservationResolved = true;
          reserved = false;
        }
        return estimateKnown
          ? {
              status: 'uncertain',
              estimatedMinor,
              reservedMinor: estimatedMinor,
              confirmedMinor: null,
              reason,
              reconciliationRequired: true,
              reservationId,
            }
          : {
              status: 'uncertain',
              estimatedMinor: null,
              reservedMinor: null,
              confirmedMinor: null,
              reason,
              reconciliationRequired: true,
              reservationId,
            };
      };
      const releaseReservation = (reason: string): ServiceExecuteCost => {
        if (ledger.lookup(reservationId)?.state === 'held') ledger.release(reservationId);
        reservationResolved = true;
        reserved = false;
        return {
          status: 'released',
          estimatedMinor,
          reservedMinor: 0,
          confirmedMinor: 0,
          reason,
        };
      };

      if (controller.signal.aborted) {
        const cost = releaseReservation('cancelled_before_send');
        return failure('CANCELLED', elapsed(), { ...extraBase, cost });
      }

      let executed: Result<ServiceCapabilityResult>;
      try {
        executed = await adapter.execute(profile, request, context);
      } catch (e) {
        const normalized = adapter.normalizeError ? adapter.normalizeError(e) : normalizeServiceError(e);
        executed = { ok: false, error: { code: normalized.code } };
      }

      // Cancellation during response parsing / before result commit.
      if (controller.signal.aborted) {
        const cost =
          sent && (paidKind || !estimateKnown)
            ? markUncertain('cancelled_after_send')
            : releaseReservation(sent ? 'free_cancelled_after_send' : 'cancelled_before_send');
        return failure('CANCELLED', elapsed(), {
          ...extraBase,
          cost,
          ...(cost.status === 'uncertain' ? { reconciliationRequired: true } : {}),
        });
      }

      if (!executed.ok) {
        const base = normalizeServiceError({ code: executed.error.code });
        const rateKey = `${profile.providerId}:${profile.endpointHost ?? profile.endpointUrl ?? 'local'}`;
        const until = rateLimitStore.waitUntil(rateKey, now());
        const retryAfterMs =
          until !== undefined && until > now() && (base.code === 'RATE_LIMITED' || base.code === 'HTTP_429')
            ? until - now()
            : undefined;
        const maybeSent = sent || !PRE_SEND_ERROR_CODES.has(base.code);
        const cost =
          paidKind && maybeSent
            ? markUncertain(base.code)
            : releaseReservation(maybeSent ? 'free_sent_error' : 'not_sent');
        return {
          ok: false,
          error: {
            ...base,
            ...(retryAfterMs !== undefined && until !== undefined ? { retryAfterMs, resumeAfterMs: until } : {}),
          },
          ...extraBase,
          cost,
          ...(cost.status === 'uncertain' ? { reconciliationRequired: true } : {}),
          durationMs: elapsed(),
        };
      }

      if (!validateResult(req.capability, executed.value)) {
        const cost =
          paidKind
            ? markUncertain('INVALID_RESPONSE')
            : releaseReservation(sent ? 'free_invalid_response' : 'invalid_response');
        return failure('INVALID_RESPONSE', elapsed(), {
          ...extraBase,
          cost,
          ...(cost.status === 'uncertain' ? { reconciliationRequired: true } : {}),
        });
      }

      let costOutcome: ServiceExecuteCost;
      const receipt = validateReceipt(executed.value.costReceipt);
      if (receipt) {
        const settled = ledger.settle(reservationId, receipt.amountMinor);
        if (!settled.ok) {
          const cost = markUncertain('BUDGET_SETTLEMENT_FAILED');
          return failure(settled.error.code, elapsed(), {
            ...extraBase,
            cost,
            reconciliationRequired: true,
          });
        }
        reservationResolved = true;
        reserved = false;
        costOutcome = {
          status: 'confirmed',
          estimatedMinor,
          reservedMinor: estimatedMinor,
          confirmedMinor: receipt.amountMinor,
          basis: receipt.basis,
        };
      } else if (!paidKind) {
        if (estimateKnown) {
          const amount = estimatedMinor ?? 0;
          const settled = ledger.settle(reservationId, amount);
          if (!settled.ok) {
            const cost = markUncertain('BUDGET_SETTLEMENT_FAILED');
            return failure(settled.error.code, elapsed(), { ...extraBase, cost, reconciliationRequired: true });
          }
          reservationResolved = true;
          reserved = false;
          costOutcome = {
            status: 'confirmed',
            estimatedMinor,
            reservedMinor: estimatedMinor,
            confirmedMinor: amount,
            basis: 'free_profile',
          };
        } else {
          costOutcome = markUncertain('no_provider_receipt');
        }
      } else {
        const marked = ledger.markUncertain(reservationId);
        if (marked.ok) {
          reservationResolved = true;
          reserved = false;
        }
        costOutcome = estimateKnown
          ? {
              status: 'estimated_only',
              estimatedMinor: estimatedMinor ?? 0,
              reservedMinor: estimatedMinor,
              confirmedMinor: null,
              reason: 'no_provider_receipt',
              reconciliationRequired: true,
              reservationId,
            }
          : {
              status: 'uncertain',
              estimatedMinor: null,
              reservedMinor: null,
              confirmedMinor: null,
              reason: 'no_provider_receipt',
              reconciliationRequired: true,
              reservationId,
            };
      }

      if (controller.signal.aborted) {
        const cost =
          costOutcome.status === 'confirmed'
            ? costOutcome
            : markUncertain('cancelled_before_result_commit');
        return failure('CANCELLED', elapsed(), {
          ...extraBase,
          cost,
          ...(cost.status === 'uncertain' || cost.status === 'estimated_only'
            ? { reconciliationRequired: true }
            : {}),
        });
      }

      const success: ServiceExecuteSuccess = {
        ok: true,
        result: executed.value,
        serviceId: profile.id,
        serviceVersion: profile.version,
        providerId: profile.providerId,
        cost: costOutcome,
        durationMs: elapsed(),
        idempotencyKey,
        fingerprint,
        duplicate: false,
      };
      return success;
    } finally {
      if (reserved) {
        if (!reservationResolved) {
          if (sent && (profile.cost.kind === 'metered' || profile.cost.kind === 'unknown' || !estimateKnown))
            ledger.markUncertain(reservationId);
          else ledger.release(reservationId);
        }
      }
      if (acquired) releaseService(profile.id);
      if (active.get(req.taskId) === controller) active.delete(req.taskId);
      activeCount--;
      req.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  return {
    execute(request) {
      const startedAt = now();
      const state = options.getState();
      const runtime = options.getRuntime?.() ?? {};
      const { identity, workspace } = identitySnapshot();
      const profile = resolveProfile(request, state);
      if (!profile) {
        return Promise.resolve(
          failure(request.serviceId ? 'SERVICE_NOT_FOUND' : 'NO_DEFAULT_SERVICE', 0, {
            ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
          }),
        );
      }
      const resolvedAdapter = options.registry.resolve(profile);
      if (!resolvedAdapter.ok) {
        const code = resolvedAdapter.error.code === 'UNSUPPORTED_CAPABILITY' ? 'UNSUPPORTED_CAPABILITY' : 'UNKNOWN_ADAPTER';
        return Promise.resolve(
          failure(code, 0, {
            serviceId: profile.id,
            serviceVersion: profile.version,
            ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
          }),
        );
      }
      const adapter = resolvedAdapter.value;
      const parsedRequest = serviceRequest(request);
      const languagePair = {
        source: request.sourceLanguage ?? request.language ?? 'auto',
        target: request.targetLanguage ?? request.language ?? 'auto',
      };
      const languageCheck = adapter.checkLanguages(profile, request.capability, languagePair);
      if (!languageCheck.ok)
        return Promise.resolve(
          failure(languageCheck.error.code, 0, {
            serviceId: profile.id,
            serviceVersion: profile.version,
            ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
          }),
        );
      const pre = preflight(request, profile, adapter.capabilities, parsedRequest, state, runtime);
      if (pre)
        return Promise.resolve(
          failure(pre.code, 0, {
            serviceId: profile.id,
            serviceVersion: profile.version,
            ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
          }),
        );
      if (!parsedRequest.ok)
        return Promise.resolve(
          failure('REQUEST_INVALID', 0, {
            serviceId: profile.id,
            serviceVersion: profile.version,
            ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
          }),
        );
      const fingerprint = requestFingerprint(request, profile, adapter.id, identity, workspace);
      const explicitKey = request.idempotencyKey;
      const idempotencyKey = explicitKey
        ? explicitKey
        : `auto:${hash128(request.taskId + '\u0000' + fingerprint)}`;
      const cacheKey = explicitKey
        ? `idem:${identity}:${workspace}:${explicitKey}`
        : `auto:${identity}:${workspace}:${request.taskId}:${fingerprint}`;

      const cached = completed.get(cacheKey);
      if (cached) {
        if (cached.fingerprint !== fingerprint || cached.identity !== identity || cached.workspace !== workspace)
          return Promise.resolve(
            failure('IDEMPOTENCY_CONFLICT', 0, {
              serviceId: profile.id,
              serviceVersion: profile.version,
              idempotencyKey,
              fingerprint,
            }),
          );
        return Promise.resolve({ ...cached.outcome, duplicate: true });
      }
      const running = inFlight.get(cacheKey);
      if (running) {
        if (running.fingerprint !== fingerprint)
          return Promise.resolve(
            failure('IDEMPOTENCY_CONFLICT', 0, {
              serviceId: profile.id,
              serviceVersion: profile.version,
              idempotencyKey,
              fingerprint,
            }),
          );
        return running.promise.then((outcome) => (outcome.ok ? { ...outcome, duplicate: true } : outcome));
      }
      const promise = run(
        request,
        profile,
        adapter,
        parsedRequest.value,
        idempotencyKey,
        fingerprint,
        identity,
        workspace,
        startedAt,
      )
        .then((outcome) => {
          if (outcome.ok) {
            remember(cacheKey, {
              fingerprint,
              identity,
              workspace,
              serviceId: profile.id,
              serviceVersion: profile.version,
              outcome,
            });
          }
          if (inFlight.get(cacheKey)?.promise === promise) inFlight.delete(cacheKey);
          return outcome;
        })
        .catch(() => {
          if (inFlight.get(cacheKey)?.promise === promise) inFlight.delete(cacheKey);
          return failure('UNKNOWN_ERROR', Math.max(0, now() - startedAt), {
            serviceId: profile.id,
            serviceVersion: profile.version,
            idempotencyKey,
            fingerprint,
          });
        });
      inFlight.set(cacheKey, { fingerprint, promise });
      return promise;
    },
    cancel(taskId) {
      const controller = active.get(taskId);
      if (!controller) return false;
      controller.abort();
      return true;
    },
    activeCount: () => activeCount,
    pendingCosts: () => ledger.pendingUncertain(),
    reconcileCost: (reservationId, decision) => ledger.reconcileUncertain(reservationId, decision),
  };
}
