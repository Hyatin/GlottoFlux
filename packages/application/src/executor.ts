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
  ServiceError,
} from '@glottoflux/contracts';
import { BudgetLedger } from './budget.ts';
import type { BudgetOperationIdentity } from './budget.ts';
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
}>;

export type ServiceExecuteRequest = Readonly<{
  capability: Capability;
  serviceId?: Id;
  taskId: Id;
  text?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
  language?: string;
  voiceRef?: Id;
  audioRef?: Id;
  sourceRef?: Id;
  transcript?: string;
  /** Explicit local user authorization to send content to a remote service. */
  explicitConsent?: boolean;
  /** Separate explicit authorization for paid/metered/unknown-cost services. */
  paidAuthorized?: boolean;
  operation?: BudgetOperationIdentity;
  idempotencyKey?: string;
  signal?: AbortSignal;
}>;

export type ServiceExecuteCost =
  | Readonly<{ known: true; estimatedMinor: number; chargedMinor: number }>
  | Readonly<{ known: false; chargedMinor: null; reason: string }>;

export type ServiceExecuteSuccess = Readonly<{
  ok: true;
  result: ServiceCapabilityResult;
  serviceId: Id;
  serviceVersion: string;
  providerId: Id;
  cost: ServiceExecuteCost;
  durationMs: number;
  idempotencyKey: string;
  duplicate: boolean;
}>;

export type ServiceExecuteFailure = Readonly<{
  ok: false;
  error: ServiceError;
  serviceId?: Id;
  serviceVersion?: string;
  durationMs: number;
  idempotencyKey?: string;
}>;

export type ServiceExecuteOutcome = ServiceExecuteSuccess | ServiceExecuteFailure;

export type ServiceExecutor = Readonly<{
  execute: (request: ServiceExecuteRequest) => Promise<ServiceExecuteOutcome>;
  cancel: (taskId: Id) => boolean;
  activeCount: () => number;
}>;

const DEFAULT_LIMITS: BudgetLimits = Object.freeze({
  bookLimitMinor: null,
  dayLimitMinor: null,
  monthLimitMinor: null,
  allowUnknownCost: false,
  allowPaid: false,
});

function failure(
  code: string,
  durationMs: number,
  extra: Partial<Pick<ServiceExecuteFailure, 'serviceId' | 'serviceVersion' | 'idempotencyKey'>> = {},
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
        },
      };
    case 'asr':
      if (!req.audioRef) return { ok: false, error: { code: 'REQUEST_INVALID' } };
      return {
        ok: true,
        value: { capability: 'asr', audioRef: req.audioRef, ...(req.language ? { language: req.language } : {}) },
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

function validateResult(capability: Capability, result: ServiceCapabilityResult): boolean {
  if (result.capability !== capability) return false;
  if (result.capability === 'translation') return typeof result.text === 'string' && result.text.length > 0;
  if (result.capability === 'synthesis')
    return typeof result.mimeType === 'string' && typeof result.bytes === 'number' && typeof result.audioRef === 'string';
  return true;
}

function stableIdempotencyKey(req: ServiceExecuteRequest, profile: AiServiceProfile): string {
  if (req.idempotencyKey) return req.idempotencyKey;
  const input = [
    req.taskId,
    req.capability,
    profile.id,
    profile.version,
    req.text ?? '',
    req.sourceLanguage ?? '',
    req.targetLanguage ?? '',
    req.language ?? '',
    req.audioRef ?? '',
    req.sourceRef ?? '',
    req.transcript ?? '',
  ].join('\u0000');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return `gf:${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function createServiceExecutor(options: ServiceExecutorOptions): ServiceExecutor {
  const ledger = options.ledger ?? new BudgetLedger(options.budgetLimits ?? DEFAULT_LIMITS);
  const rateLimitStore = options.rateLimitStore ?? new RateLimitStore();
  const now = options.nowMs ?? (() => Date.now());
  const wallNow = options.wallNowMs ?? now;
  const sleep = options.sleepMs ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const active = new Map<Id, AbortController>();
  const idempotent = new Map<string, Promise<ServiceExecuteOutcome>>();
  const completed = new Map<string, ServiceExecuteSuccess>();
  const maxIdempotent = options.maxIdempotencyEntries ?? 128;
  const maxConcurrency = Math.max(1, options.concurrency ?? 16);
  const runningByService = new Map<string, number>();
  const waiters = new Map<string, Array<() => void>>();
  let activeCount = 0;

  function acquireService(serviceId: string, signal?: AbortSignal): Promise<boolean> {
    const running = runningByService.get(serviceId) ?? 0;
    if (running < maxConcurrency) {
      runningByService.set(serviceId, running + 1);
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const list = waiters.get(serviceId) ?? [];
      const onAbort = () => resolve(false);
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

  function remember(key: string, success: ServiceExecuteSuccess): void {
    completed.set(key, success);
    while (completed.size > maxIdempotent) {
      const oldest = completed.keys().next().value;
      if (oldest === undefined) break;
      completed.delete(oldest);
    }
  }

  async function run(req: ServiceExecuteRequest, idempotencyKey: string): Promise<ServiceExecuteOutcome> {
    const startedAt = now();
    const elapsed = () => Math.max(0, now() - startedAt);
    const state = options.getState();
    const runtimeSnapshot = options.getRuntime?.() ?? {};
    const localOnly = runtimeSnapshot.localOnly ?? state.localOnly;
    if (runtimeSnapshot.accountActive === false) return failure('ACCOUNT_INACTIVE', elapsed(), { idempotencyKey });
    if (runtimeSnapshot.authorizationError)
      return failure(runtimeSnapshot.authorizationError, elapsed(), { idempotencyKey });
    if (runtimeSnapshot.cancelledTaskIds?.has(req.taskId) || req.signal?.aborted)
      return failure('CANCELLED', elapsed(), { idempotencyKey });
    const profile = req.serviceId
      ? state.services.find((s) => s.id === req.serviceId)
      : (() => {
          const d = state.defaults.find((x) => x.capability === req.capability);
          return d ? state.services.find((s) => s.id === d.serviceId) : undefined;
        })();
    if (!profile)
      return failure(req.serviceId ? 'SERVICE_NOT_FOUND' : 'NO_DEFAULT_SERVICE', elapsed(), { idempotencyKey });
    const extraBase = { serviceId: profile.id, serviceVersion: profile.version, idempotencyKey };
    if (profile.enabled === false) return failure('SERVICE_DISABLED', elapsed(), extraBase);
    if (!profile.capabilities.includes(req.capability))
      return failure('UNSUPPORTED_CAPABILITY', elapsed(), extraBase);
    const resolvedAdapter = options.registry.resolve(profile);
    if (!resolvedAdapter.ok) {
      const code = resolvedAdapter.error.code === 'UNSUPPORTED_CAPABILITY' ? 'UNSUPPORTED_CAPABILITY' : 'UNKNOWN_ADAPTER';
      return failure(code, elapsed(), extraBase);
    }
    const adapter = resolvedAdapter.value;
    if (!adapter.capabilities.includes(req.capability))
      return failure('PENDING_INTEGRATION', elapsed(), extraBase);
    const request = serviceRequest(req);
    if (!request.ok) return failure(request.error.code, elapsed(), extraBase);
    const remote = !isLocalConnection(profile.connection);
    if (remote && localOnly) return failure('LOCAL_ONLY_BLOCKED', elapsed(), extraBase);
    if (remote && req.explicitConsent !== true) return failure('EXPLICIT_CONSENT_REQUIRED', elapsed(), extraBase);
    const languagePair = {
      source: req.sourceLanguage ?? req.language ?? 'auto',
      target: req.targetLanguage ?? req.language ?? 'auto',
    };
    const langCheck = adapter.checkLanguages(profile, req.capability, languagePair);
    if (!langCheck.ok) return failure(langCheck.error.code, elapsed(), extraBase);

    const paidKind = profile.cost.kind === 'metered' || profile.cost.kind === 'unknown';
    if (paidKind && req.paidAuthorized !== true)
      return failure('PAID_NOT_AUTHORIZED', elapsed(), extraBase);
    const estimateInput = {
      capability: req.capability,
      ...(req.text !== undefined ? { characters: req.text.length } : {}),
      ...(req.audioRef ? { bytes: 0 } : {}),
      requests: 1,
    };
    const estimated = adapter.estimateCost(profile, estimateInput);
    if (!estimated.ok) return failure(estimated.error.code, elapsed(), extraBase);
    const estimateKnown = estimated.value.known === true && typeof estimated.value.amountMinor === 'number';
    const costEstimate = estimateKnown
      ? ({ known: true, amountMinor: estimated.value.amountMinor ?? 0 } as const)
      : ({ known: false, reason: estimated.value.reason ?? 'cost_unknown' } as const);
    if (!estimateKnown && req.paidAuthorized !== true)
      return failure('PAID_NOT_AUTHORIZED', elapsed(), extraBase);

    let credential: string | undefined;
    if (profile.credentialRef) {
      if (runtimeSnapshot.credentialRevokedRefs?.has(profile.credentialRef))
        return failure('CREDENTIAL_REVOKED', elapsed(), extraBase);
      credential = await options.resolveCredential?.(profile.credentialRef);
      if (credential === undefined) return failure('AUTH_REQUIRED', elapsed(), extraBase);
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (req.signal?.aborted) controller.abort();
    else req.signal?.addEventListener('abort', onExternalAbort, { once: true });
    active.set(req.taskId, controller);
    activeCount++;
    const acquired = await acquireService(profile.id, controller.signal);
    if (!acquired) {
      active.delete(req.taskId);
      activeCount--;
      req.signal?.removeEventListener('abort', onExternalAbort);
      return failure('CANCELLED', elapsed(), extraBase);
    }

    const reservationId = `exec:${idempotencyKey}:done`;
    let reserved = false;
    let costOutcome: ServiceExecuteCost | undefined;
    try {
      if (controller.signal.aborted) return failure('CANCELLED', elapsed(), extraBase);
      if (!estimateKnown && req.paidAuthorized === true) {
        // Unknown cost reserves an explicit unknown entry only when allowed by the ledger.
      }
      const operation =
        req.operation ??
        (paidKind || !estimateKnown
          ? { issuer: 'service-executor', scope: profile.id, sequence: 0 }
          : undefined);
      if (operation !== undefined) {
        // Reusing sequence 0 would trigger conflicts across distinct tasks; only structured caller identity
        // is accepted for potentially paid operations.
        if (req.operation === undefined && (paidKind || !estimateKnown))
          return failure('OPERATION_IDENTITY_REQUIRED', elapsed(), extraBase);
      }
      const reserveResult = ledger.reserve({
        id: reservationId,
        estimate: costEstimate,
        service: { cost: profile.cost },
        ...(req.paidAuthorized === true ? { paid: true } : {}),
        purpose: `service:${req.capability}`,
        ...(req.operation ? { operation: req.operation } : {}),
      });
      if (!reserveResult.ok) {
        const code = reserveResult.error.code === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : reserveResult.error.code;
        return failure(code, elapsed(), extraBase);
      }
      reserved = reserveResult.value.duplicate !== true;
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
          cancelled:
            controller.signal.aborted || latestRuntime.cancelledTaskIds?.has(req.taskId) === true,
          ...(latestRuntime.authorizationError !== undefined
            ? { authorizationError: latestRuntime.authorizationError }
            : {}),
        };
      };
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
        ...(runtimeSnapshot.identity !== undefined ? { identity: runtimeSnapshot.identity } : {}),
        sleepMs: sleep,
        ...(credential !== undefined ? { credential } : {}),
        ...(options.transport && (remote || (profile.connection === 'local' && profile.providerId === 'local-model'))
          ? { transport: options.transport }
          : {}),
        ...(options.browser ? { browser: options.browser } : {}),
      };
      let executed: Result<ServiceCapabilityResult>;
      try {
        executed = await adapter.execute(profile, request.value, context);
      } catch (e) {
        const normalized = adapter.normalizeError ? adapter.normalizeError(e) : normalizeServiceError(e);
        executed = { ok: false, error: { code: normalized.code } };
      }
      if (!executed.ok) {
        ledger.release(reservationId);
        reserved = false;
        const base = normalizeServiceError({ code: executed.error.code });
        const rateKey = `${profile.providerId}:${profile.endpointHost ?? profile.endpointUrl ?? 'local'}`;
        const until = rateLimitStore.waitUntil(rateKey, now());
        const retryAfterMs =
          until !== undefined && until > now() && (base.code === 'RATE_LIMITED' || base.code === 'HTTP_429')
            ? until - now()
            : undefined;
        return {
          ok: false,
          error: {
            ...base,
            ...(retryAfterMs !== undefined && until !== undefined ? { retryAfterMs, resumeAfterMs: until } : {}),
          },
          ...extraBase,
          durationMs: elapsed(),
        };
      }
      if (!validateResult(req.capability, executed.value)) {
        ledger.release(reservationId);
        reserved = false;
        return failure('INVALID_RESPONSE', elapsed(), extraBase);
      }
      if (estimateKnown) {
        const amount = estimated.value.amountMinor ?? 0;
        const settled = ledger.settle(reservationId, amount);
        if (!settled.ok) {
          ledger.release(reservationId);
          reserved = false;
          return failure(settled.error.code, elapsed(), extraBase);
        }
        reserved = false;
        costOutcome = { known: true, estimatedMinor: amount, chargedMinor: amount };
      } else {
        // Unknown cost is never invented as zero; release the unknown hold and report it as unknown.
        ledger.release(reservationId);
        reserved = false;
        costOutcome = { known: false, chargedMinor: null, reason: estimated.value.reason ?? 'cost_unknown' };
      }
      const success: ServiceExecuteSuccess = {
        ok: true,
        result: executed.value,
        serviceId: profile.id,
        serviceVersion: profile.version,
        providerId: profile.providerId,
        cost: costOutcome ?? { known: false, chargedMinor: null, reason: 'cost_unknown' },
        durationMs: elapsed(),
        idempotencyKey,
        duplicate: false,
      };
      return success;
    } finally {
      if (reserved) ledger.release(reservationId);
      releaseService(profile.id);
      active.delete(req.taskId);
      activeCount--;
      req.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  return {
    execute(request) {
      const state = options.getState();
      const profile = request.serviceId
        ? state.services.find((s) => s.id === request.serviceId)
        : (() => {
            const d = state.defaults.find((x) => x.capability === request.capability);
            return d ? state.services.find((s) => s.id === d.serviceId) : undefined;
          })();
      if (!profile) {
        return Promise.resolve(
          failure(request.serviceId ? 'SERVICE_NOT_FOUND' : 'NO_DEFAULT_SERVICE', 0),
        );
      }
      const key = stableIdempotencyKey(request, profile);
      const cached = completed.get(key);
      if (cached) return Promise.resolve({ ...cached, duplicate: true });
      const inFlight = idempotent.get(key);
      if (inFlight) return inFlight.then((r) => (r.ok ? { ...r, duplicate: true } : r));
      const promise = run(request, key).then((outcome) => {
        if (outcome.ok) remember(key, outcome);
        idempotent.delete(key);
        return outcome;
      });
      idempotent.set(key, promise);
      return promise;
    },
    cancel(taskId) {
      const controller = active.get(taskId);
      if (!controller) return false;
      controller.abort();
      return true;
    },
    activeCount: () => activeCount,
  };
}
