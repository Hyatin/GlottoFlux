import type {
  AiServiceProfile, ServiceCenterState, TranslationAuthorizationBinding, TranslationBatch, TranslationDocument,
  TranslationServiceBinding, TranslationTask, TranslationTaskCostSummary,
} from '@glottoflux/contracts';
import {
  createDefaultAdapterRegistry, createServiceExecutor, mapExecutorCostToTranslationCost,
  translationEndpointIdentity, validateTranslationAuthorization, validateTranslationBatchResult,
  type ServiceExecuteCost,
} from '@glottoflux/application';
import {
  claimTranslationBatch, commitTranslationBatchAtomic, failTranslationBatchAtomic, getTranslationTask,
  getTranslationTaskHeader, heartbeatTranslationBatchLease, markTranslationBatchDispatched,
  markTranslationBatchOutcomeUncertainAtomic, nextPendingTranslationBatchId, validateTranslationBatchOwnership, waitTranslationBatchAtomic,
} from './translation-store.ts';
import {
  buildOwnerBudgetLedger, getTranslationBudgetLimits, withOwnerBudgetLock,
} from './budget-store.ts';
import { browserTransport } from './service-transport.ts';
import { credentialGet, credentialPresentSync, loadServiceCenter, readServiceMeta } from './service-store.ts';
import { registerPrivateLifecycleHandler } from './private-lifecycle.ts';

const registry = createDefaultAdapterRegistry();
const activeRuns = new Map<string, Set<AbortController>>();
try {
  registerPrivateLifecycleHandler({
    id: 'translation-runner',
    abortInFlight: (owner, reason) => {
      const set = activeRuns.get(owner);
      if (!set) return;
      for (const c of set) { try { c.abort(reason); } catch { /* ignore */ } }
    },
  });
} catch { /* ignore duplicate registration in HMR */ }
export function abortTranslationRunsForOwner(owner: string, reason = 'abort'): void {
  const set = activeRuns.get(owner);
  if (!set) return;
  for (const c of set) { try { c.abort(reason); } catch { /* ignore */ } }
}
function registerRunController(owner: string, controller: AbortController): void {
  let set = activeRuns.get(owner);
  if (!set) { set = new Set(); activeRuns.set(owner, set); }
  set.add(controller);
  controller.signal.addEventListener('abort', () => {
    set?.delete(controller);
    if (set && set.size === 0) activeRuns.delete(owner);
  }, { once: true });
}

export function translationEnvironmentForConnection(connection: TranslationServiceBinding['connection']): TranslationServiceBinding['environment'] {
  if (connection === 'browser_builtin') return 'browser_local';
  if (connection === 'local' || connection === 'self_hosted') return 'user_local_service';
  if (connection === 'official_hosted') return 'platform_managed';
  return 'authorized_provider_direct';
}
export function translationBindingForProfile(profile: AiServiceProfile, opts: Readonly<{ protocol?: 'structured' | 'plain' }> = {}): TranslationServiceBinding {
  const model = (profile.selectedModelId ? profile.models.find((m) => m.id === profile.selectedModelId) : undefined)
    ?? profile.models.find((m) => m.capabilities.includes('translation'))
    ?? profile.models[0];
  const protocol = opts.protocol ?? (profile.customParams?.protocol === 'plain' ? 'plain' : 'structured');
  const promptRev = typeof profile.customParams?.promptVersion === 'string' ? profile.customParams.promptVersion : String(profile.revision);
  const paramsRev = typeof profile.customParams?.paramsVersion === 'string' ? profile.customParams.paramsVersion : String(profile.revision);
  const endpointIdentity = translationEndpointIdentity({
    providerId: profile.providerId, connection: profile.connection,
    ...(profile.endpointUrl !== undefined ? { endpointUrl: profile.endpointUrl } : {}),
    ...(profile.endpointHost !== undefined ? { endpointHost: profile.endpointHost } : {}),
  });
  return {
    serviceId: profile.id, serviceVersion: profile.version, providerId: profile.providerId,
    connection: profile.connection, environment: translationEnvironmentForConnection(profile.connection),
    ...(model ? { modelId: model.id, modelVersion: model.version } : {}),
    paramsVersion: 'params-' + paramsRev, promptVersion: 'prompt-' + promptRev,
    cost: profile.cost, licenseRef: profile.licenseRef, protocol,
    adapterId: profile.providerId, endpointIdentity,
  };
}
function currentSessionOwner(): string {
  try { return sessionStorage.getItem('gf-account') ?? ''; } catch { return ''; }
}
function isLocalConnection(connection: string): boolean {
  return connection === 'local' || connection === 'browser_builtin';
}
export type TranslationAuthorizationSnapshot = Readonly<{
  ok: boolean;
  code?: string;
  task?: TranslationTask;
  binding?: TranslationAuthorizationBinding;
}>;
/** Realtime authorization + latest service config/identity/local-only/credential validation (called after async waits and before each network send). */
export async function validateTranslationTaskAuthorizationNow(
  owner: string, taskId: string, opts: Readonly<{ now?: number; freshState?: ServiceCenterState }> = {},
): Promise<TranslationAuthorizationSnapshot> {
  const now = opts.now ?? Date.now();
  const task = await getTranslationTaskHeader(owner, taskId);
  if (!task) return { ok: false, code: 'TRANSLATION_TASK_NOT_FOUND' };
  const binding = task.authorization;
  if (!binding) return { ok: false, code: 'TRANSLATION_AUTHORIZATION_REQUIRED', task };
  let freshState = opts.freshState;
  if (!freshState) {
    try { freshState = await loadServiceCenter(owner); } catch { return { ok: false, code: 'SERVICE_NOT_FOUND', task, binding }; }
  }
  const meta = readServiceMeta(owner);
  const profile = freshState.services.find((s) => s.id === binding.serviceId);
  const nowOwner = currentSessionOwner();
  const model = profile
    ? (profile.selectedModelId ? profile.models.find((m) => m.id === profile.selectedModelId) : undefined) ?? profile.models.find((m) => m.capabilities.includes('translation')) ?? profile.models[0]
    : undefined;
  const runtime = {
    owner: nowOwner,
    workspace: nowOwner || 'guest',
    identity: nowOwner,
    now,
    accountActive: nowOwner === owner,
    localOnly: meta?.localOnly ?? freshState.localOnly,
    remote: profile ? !isLocalConnection(profile.connection) : true,
    ...(profile ? {
      providerId: profile.providerId, serviceId: profile.id,
      serviceVersion: meta?.services?.[profile.id]?.version ?? profile.version,
      enabled: (meta?.services?.[profile.id]?.enabled ?? profile.enabled) !== false,
      ...(profile.endpointUrl !== undefined ? { endpointUrl: profile.endpointUrl } : {}),
      ...(profile.endpointHost !== undefined ? { endpointHost: profile.endpointHost } : {}),
      ...(model ? { modelId: model.id, modelVersion: model.version } : {}),
      serviceCostKind: profile.cost.kind,
      credentialRequired: Boolean(profile.credentialRef),
      credentialPresent: profile.credentialRef ? credentialPresentSync(owner, profile.credentialRef) : true,
      credentialRevoked: false,
    } : { enabled: false }),
    budgetLimits: getTranslationBudgetLimits(owner),
  } as const;
  const check = validateTranslationAuthorization(task, binding, runtime);
  if (!check.ok) return { ok: false, code: check.error.code, task, binding };
  // Explicit user consent is bound into the authorization; revoked/expired bindings cannot consent implicitly.
  return { ok: true, task, binding };
}
export async function createTranslationWebExecutor(
  owner: string,
  stateReader: () => ServiceCenterState,
  opts: Readonly<{ transport?: NonNullable<import('@glottoflux/contracts').AdapterContext['transport']>; now?: () => number; budgetLedger?: ReturnType<typeof buildOwnerBudgetLedger>['ledger'] }> = {},
) {
  const budget = opts.budgetLedger ? undefined : buildOwnerBudgetLedger(owner, (opts.now ?? Date.now)());
  const ledger = opts.budgetLedger ?? budget!.ledger;
  const limits = getTranslationBudgetLimits(owner);
  return createServiceExecutor({
    registry,
    getState: () => stateReader(),
    getRuntime: () => {
      const meta = readServiceMeta(owner);
      const nowOwner = currentSessionOwner();
      return {
        localOnly: meta?.localOnly ?? stateReader().localOnly,
        ...(meta?.services ? { services: meta.services } : {}),
        identity: nowOwner,
        accountActive: nowOwner === owner,
      };
    },
    workspaceId: owner || 'guest',
    ledger,
    budgetLimits: limits,
    resolveCredential: (ref) => credentialGet(owner, ref),
    isCredentialPresent: (ref) => credentialPresentSync(owner, ref),
    transport: opts.transport ?? browserTransport(),
    nowMs: opts.now ?? (() => Date.now()),
  });
}

export type TranslationBatchOutcome =
  | Readonly<{
      ok: true;
      translations: readonly Readonly<{ segmentId: string; text: string }>[];
      costState: ReturnType<typeof mapExecutorCostToTranslationCost>['state'];
      costAmountMinor?: number; currency?: string;
      usage?: Readonly<{ characters?: number; tokens?: number; requests?: number }>;
      requestId?: string; duplicate: boolean; costSummary: TranslationTaskCostSummary;
    }>
  | Readonly<{
      ok: false; code: string; category: string; retryable: boolean;
      wait?: 'authorization' | 'budget' | 'external'; cancelled?: boolean; detail?: string;
    }>;

export function mapTranslationServiceError(code: string, retryable = false, category = 'unknown'): TranslationBatchOutcome {
  const authCodes = new Set([
    'LOCAL_ONLY_BLOCKED', 'LOCAL_MODE', 'EXPLICIT_CONSENT_REQUIRED', 'AUTH_REQUIRED', 'CREDENTIAL_REVOKED',
    'AUTHORIZATION_REQUIRED', 'GRANT_REVOKED', 'GRANT_EXPIRED', 'GRANT_VERSION_MISMATCH', 'IDENTITY_CHANGED',
    'ACCOUNT_INACTIVE', 'SERVICE_DISABLED', 'SERVICE_VERSION_CHANGED', 'SERVICE_NOT_FOUND', 'NO_DEFAULT_SERVICE',
    'EXTERNAL_TRANSLATION_NOT_AUTHORIZED', 'TRANSLATION_AUTHORIZATION_REQUIRED', 'TRANSLATION_AUTHORIZATION_REVOKED',
    'TRANSLATION_AUTHORIZATION_EXPIRED', 'TRANSLATION_AUTHORIZATION_SCOPE_MISMATCH', 'TRANSLATION_AUTHORIZATION_SERVICE_CHANGED',
    'TRANSLATION_AUTHORIZATION_ENDPOINT_CHANGED', 'TRANSLATION_AUTHORIZATION_BUDGET_CHANGED',
    'TRANSLATION_AUTHORIZATION_CONTEXT_CHANGED', 'TRANSLATION_AUTHORIZATION_GLOSSARY_CHANGED',
    'TASK_OWNERSHIP_LOST', 'TASK_LEASE_EXPIRED', 'TASK_LEASED_BY_OTHER', 'OWNER_ERASED',
  ]);
  const budgetCodes = new Set([
    'PAID_NOT_AUTHORIZED', 'BUDGET_EXCEEDED', 'OPERATION_COST_UNCERTAIN', 'OPERATION_IDENTITY_REQUIRED',
    'QUOTA_EXHAUSTED', 'QUOTA_INSUFFICIENT', 'OPERATION_DUPLICATE', 'RESERVATION_UNCERTAIN',
    'UNKNOWN_COST_REQUIRES_ACTUAL', 'BUDGET_RECONCILIATION_REQUIRED', 'COST_UNKNOWN_NOT_ALLOWED',
    'UNKNOWN_COST_NOT_ALLOWED', 'ZERO_BUDGET_UNKNOWN_COST', 'OPERATION_OUT_OF_WINDOW', 'OPERATION_WINDOW_FULL',
  ]);
  if (code === 'CANCELLED' || code === 'ABORT_ERR') return { ok: false, code: 'CANCELLED', category: 'cancelled', retryable: false, cancelled: true };
  // Explicit budget/quota codes win over the generic authorization category so paid/unknown-cost holds surface as waiting_budget.
  if (budgetCodes.has(code)) return { ok: false, code, category: 'budget', retryable, wait: 'budget' };
  if (authCodes.has(code) || category === 'authorization' || category === 'auth') return { ok: false, code, category, retryable, wait: 'authorization' };
  if (category === 'quota' || category === 'budget') return { ok: false, code, category, retryable, wait: 'budget' };
  if (retryable || category === 'rate_limit' || category === 'timeout' || category === 'network' || category === 'provider_unavailable') {
    return { ok: false, code, category, retryable: true, wait: 'external' };
  }
  return { ok: false, code, category, retryable };
}

export async function executeTranslationBatch(
  task: Pick<TranslationTask, 'id' | 'sourceLanguage' | 'targetLanguage' | 'service'>,
  batch: TranslationBatch,
  opts: Readonly<{
    executor: Awaited<ReturnType<typeof createTranslationWebExecutor>>;
    explicitConsent?: boolean;
    paidAuthorized?: boolean;
    signal?: AbortSignal;
    executionId?: string;
    operation?: TranslationBatch['operation'];
  }>,
): Promise<TranslationBatchOutcome> {
  const executionId = opts.executionId ?? 'exec-' + crypto.randomUUID();
  const operation = opts.operation ?? batch.operation;
  const segments = batch.items.map((item) => ({
    id: item.segmentId, text: item.sourceText,
    ...(item.contextText ? { context: item.contextText } : {}),
    ...(item.relevantTerms.length ? { glossary: item.relevantTerms.map((t) => ({ source: t.source, target: t.target, status: t.status, category: t.category })) } : {}),
  }));
  const text = batch.mode === 'plain' ? (batch.items[0]?.sourceText ?? '') : batch.items.map((i) => i.sourceText).join('\n');
  const stableSuffix = operation ? `op-${operation.issuer}-${operation.sequence}` : executionId;
  const outcome = await opts.executor.execute({
    capability: 'translation',
    serviceId: task.service.serviceId,
    taskId: `${task.id}:${batch.id}:${stableSuffix}`,
    text, sourceLanguage: task.sourceLanguage, targetLanguage: task.targetLanguage,
    translationSegments: segments,
    ...(batch.mode === 'plain' ? { translationMode: 'plain' as const } : {}),
    ...(batch.items[0]?.contextId ? { contextId: batch.items[0].contextId } : {}),
    promptVersion: batch.promptVersion,
    ...(batch.glossaryVersion ? { glossaryVersion: batch.glossaryVersion } : {}),
    explicitConsent: opts.explicitConsent === true,
    paidAuthorized: opts.paidAuthorized === true,
    ...(operation ? { operation: { issuer: operation.issuer, scope: operation.scope, sequence: operation.sequence } } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!outcome.ok) return mapTranslationServiceError(outcome.error.code, outcome.error.retryable === true, outcome.error.category);
  if (outcome.result.capability !== 'translation') return { ok: false, code: 'INVALID_TRANSLATION_RESPONSE', category: 'provider', retryable: false, detail: 'wrong_capability' };
  const r = outcome.result;
  const raw = batch.mode === 'plain'
    ? { text: r.text, ...(r.finishReason ? { finishReason: r.finishReason } : {}), ...(r.truncated ? { truncated: true } : {}) }
    : {
        segments: (r.segments ?? []).map((s) => ({ id: s.id, text: s.text })),
        ...(r.finishReason ? { finishReason: r.finishReason } : {}), ...(r.truncated ? { truncated: true } : {}),
      };
  const validation = validateTranslationBatchResult(batch, raw, {
    targetLanguage: task.targetLanguage,
    ...(r.truncated === true ? { truncated: true } : {}),
    ...(r.finishReason ? { finishReason: r.finishReason } : {}),
  });
  if (!validation.ok) return { ok: false, code: 'TRANSLATION_' + validation.code, category: 'validation', retryable: false, ...(validation.detail ? { detail: validation.detail } : {}) };
  const summary = mapExecutorCostToTranslationCost(outcome.cost as ServiceExecuteCost | undefined, task.service);
  return {
    ok: true, translations: validation.translations, costState: summary.state,
    ...(summary.confirmedMinor !== undefined ? { costAmountMinor: summary.confirmedMinor } : {}),
    ...(summary.currency ? { currency: summary.currency } : {}),
    ...(r.usage ? { usage: r.usage } : {}), ...(r.requestId ? { requestId: r.requestId } : {}),
    duplicate: outcome.duplicate === true, costSummary: summary,
  };
}

export type RunTranslationTaskOptions = Readonly<{
  serviceState: ServiceCenterState;
  explicitConsent?: boolean;
  paidAuthorized?: boolean;
  signal?: AbortSignal;
  shouldStop?: () => boolean;
  onTask?: (task: TranslationTask) => void;
  onDocument?: (doc: TranslationDocument) => void;
  onBatch?: (batch: TranslationBatch, outcome: TranslationBatchOutcome) => void;
  maxBatches?: number;
  executionId?: string;
  ownerId?: string;
  leaseMs?: number;
}>;

/** Bounded sequential batch loop with lease ownership/fence, realtime authorization and persistent shared budget. */
export async function runTranslationTaskLoop(owner: string, taskId: string, opts: RunTranslationTaskOptions): Promise<TranslationTask | undefined> {
  const initial = await getTranslationTask(owner, taskId);
  if (!initial) return undefined;
  // Legacy tasks without authorization are not silently sent: they wait for explicit reauthorization.
  const runController = new AbortController();
  registerRunController(owner, runController);
  const externalSignal = opts.signal;
  if (externalSignal) {
    if (externalSignal.aborted) runController.abort();
    else externalSignal.addEventListener('abort', () => runController.abort(), { once: true });
  }
  const runId = opts.ownerId ?? opts.executionId ?? 'trun-' + crypto.randomUUID();
  const leaseMs = Math.max(3000, opts.leaseMs ?? 30_000);
  let processed = 0;
  let task: TranslationTask | undefined = initial;
  while (true) {
    if (opts.shouldStop?.() || runController.signal.aborted) break;
    task = await getTranslationTaskHeader(owner, taskId);
    if (!task) break;
    if (['paused', 'cancelled', 'complete', 'waiting_authorization', 'waiting_budget', 'waiting_external', 'waiting_review'].includes(task.state)) break;
    const summary = task.batchSummary;
    if (!summary || summary.pendingBatches === 0) break;
    if (opts.maxBatches !== undefined && processed >= opts.maxBatches) break;
    // Find next pending batch id via translated store accessor (uses header + batches metadata only).
    const pendingBatchId = await nextPendingBatchId(owner, taskId);
    if (!pendingBatchId) break;
    processed++;
    const executionId = `${runId}:${pendingBatchId}:${crypto.randomUUID()}`;
    const claimed = await claimTranslationBatch(owner, taskId, pendingBatchId, executionId, Date.now(), { ownerId: runId, leaseMs });
    if (!claimed.ok) {
      if (claimed.error.code === 'TRANSLATION_BATCH_ALREADY_CLAIMED' || claimed.error.code === 'TASK_LEASED_BY_OTHER' || claimed.error.code === 'BATCH_OUTCOME_UNCERTAIN') break;
      if (claimed.error.code === 'INVALID_TRANSLATION_TASK_TRANSITION') break;
      break;
    }
    if (claimed.value.duplicate) continue;
    const claimedBatch = claimed.value.batch;
    const fence = claimed.value.fence;
    let currentTask = claimed.value.task;
    opts.onTask?.(currentTask);
    if (!claimedBatch) { await waitTranslationBatchAtomic(owner, taskId, pendingBatchId, executionId, 'authorization', 'TRANSLATION_BATCH_NOT_FOUND', Date.now()).catch(() => undefined); break; }
    // Pre-dispatch authorization check (after claim / async wait).
    const preAuth = await validateTranslationTaskAuthorizationNow(owner, taskId, { freshState: opts.serviceState });
    if (!preAuth.ok) {
      const waited = await waitTranslationBatchAtomic(owner, taskId, pendingBatchId, executionId, 'authorization', preAuth.code ?? 'TRANSLATION_AUTHORIZATION_REQUIRED', Date.now());
      if (waited.ok) opts.onTask?.(waited.value);
      break;
    }
    let outcome: TranslationBatchOutcome | undefined;
    let dispatchError: string | undefined;
    await withOwnerBudgetLock(owner, async () => {
      if (runController.signal.aborted) { dispatchError = 'CANCELLED'; return; }
      // Revalidate after waiting on the cross-tab/exclusive lock.
      const authNow = await validateTranslationTaskAuthorizationNow(owner, taskId, { freshState: opts.serviceState });
      if (!authNow.ok) { dispatchError = authNow.code ?? 'TRANSLATION_AUTHORIZATION_REQUIRED'; return; }
      const budget = buildOwnerBudgetLedger(owner, Date.now());
      const authorizedTransport: NonNullable<import('@glottoflux/contracts').AdapterContext['transport']> = async (req) => {
        if (runController.signal.aborted) throw Object.assign(Error('CANCELLED'), { code: 'CANCELLED' });
        const own = await validateTranslationBatchOwnership(owner, taskId, pendingBatchId, runId, fence, Date.now());
        if (!own.ok) throw Object.assign(Error(own.error.code), { code: own.error.code });
        const authAtSend = await validateTranslationTaskAuthorizationNow(owner, taskId);
        if (!authAtSend.ok) throw Object.assign(Error(authAtSend.code ?? 'TRANSLATION_AUTHORIZATION_REQUIRED'), { code: authAtSend.code ?? 'TRANSLATION_AUTHORIZATION_REQUIRED' });
        return browserTransport()(req);
      };
      const executor = await createTranslationWebExecutor(owner, () => opts.serviceState, { transport: authorizedTransport, budgetLedger: budget.ledger });
      // Mark sent immediately before adapter execution; store enforces ownership/fence/lease.
      const dispatched = await markTranslationBatchDispatched(owner, taskId, pendingBatchId, runId, fence, 'sent', Date.now(), leaseMs);
      if (!dispatched.ok) { dispatchError = dispatched.error.code; return; }
      currentTask = dispatched.value; opts.onTask?.(currentTask);
      const heartbeat = setInterval(() => {
        void heartbeatTranslationBatchLease(owner, taskId, runId, fence, Date.now(), leaseMs).catch(() => undefined);
      }, Math.max(1000, Math.floor(leaseMs / 3)));
      try {
        outcome = await executeTranslationBatch(
          authNow.task!,
          claimedBatch,
          {
            executor,
            explicitConsent: Boolean(authNow.binding) || opts.explicitConsent === true,
            paidAuthorized: opts.paidAuthorized === true,
            signal: runController.signal,
            executionId,
            ...(claimedBatch.operation ? { operation: claimedBatch.operation } : {}),
          },
        );
      } finally { clearInterval(heartbeat); }
    });
    if (dispatchError) {
      if (dispatchError === 'CANCELLED') {
        await waitTranslationBatchAtomic(owner, taskId, pendingBatchId, executionId, 'external', 'cancelled', Date.now()).catch(() => undefined);
        break;
      }
      if (dispatchError === 'TASK_OWNERSHIP_LOST' || dispatchError === 'TASK_LEASE_EXPIRED' || dispatchError === 'TASK_FENCE_MISMATCH' || dispatchError === 'TRANSLATION_BATCH_CLAIM_CONFLICT') break;
      const mapped = mapTranslationServiceError(dispatchError, false, 'authorization');
      if (mapped.ok) break;
      if (mapped.wait) {
        const waited = await waitTranslationBatchAtomic(owner, taskId, pendingBatchId, executionId, mapped.wait, mapped.code, Date.now());
        if (waited.ok) { currentTask = waited.value; opts.onTask?.(currentTask); }
      } else {
        const failed = await failTranslationBatchAtomic(owner, taskId, pendingBatchId, executionId, mapped.code, Date.now());
        if (failed.ok) { currentTask = failed.value; opts.onTask?.(currentTask); }
      }
      break;
    }
    if (!outcome) break;
    opts.onBatch?.(claimedBatch, outcome);
    if (!outcome.ok) {
      if (outcome.cancelled || runController.signal.aborted) {
        await waitTranslationBatchAtomic(owner, taskId, pendingBatchId, executionId, 'external', 'cancelled', Date.now()).catch(() => undefined);
        task = await getTranslationTaskHeader(owner, taskId); if (task) opts.onTask?.(task);
        break;
      }
      if (outcome.wait) {
        const paidService = currentTask.service?.cost?.kind === 'metered' || currentTask.service?.cost?.kind === 'unknown';
        if (paidService && (outcome.category === 'timeout' || outcome.category === 'network')) {
          // Sent paid/unknown-cost request with no trustworthy response: keep uncertain and require explicit reconciliation.
          const uncertain = await markTranslationBatchOutcomeUncertainAtomic(owner, taskId, pendingBatchId, executionId, outcome.code, Date.now());
          if (uncertain.ok) { currentTask = uncertain.value; opts.onTask?.(currentTask); }
          break;
        }
        await markTranslationBatchDispatched(owner, taskId, pendingBatchId, runId, fence, 'outcome_uncertain', Date.now(), leaseMs).catch(() => undefined);
        const waited = await waitTranslationBatchAtomic(owner, taskId, pendingBatchId, executionId, outcome.wait, outcome.code, Date.now());
        if (waited.ok) { currentTask = waited.value; opts.onTask?.(currentTask); }
        task = await getTranslationTaskHeader(owner, taskId);
        break;
      }
      const failed = await failTranslationBatchAtomic(owner, taskId, pendingBatchId, executionId, outcome.code, Date.now());
      if (failed.ok) { currentTask = failed.value; opts.onTask?.(currentTask); }
      continue;
    }
    // Response received: record dispatch state before local atomic commit; ownership/fence checked again at commit.
    const responseMark = await markTranslationBatchDispatched(owner, taskId, pendingBatchId, runId, fence, 'response_received', Date.now(), leaseMs);
    if (!responseMark.ok) break;
    const committed = await commitTranslationBatchAtomic(owner, taskId, pendingBatchId, executionId, {
      translations: outcome.translations, costState: outcome.costState,
      ...(outcome.costAmountMinor !== undefined ? { costAmountMinor: outcome.costAmountMinor } : {}),
      ...(outcome.currency !== undefined ? { currency: outcome.currency } : {}),
      ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
      ...(outcome.requestId !== undefined ? { requestId: outcome.requestId } : {}),
    }, Date.now(), { ownerId: runId, fence });
    if (!committed.ok) {
      const latest = await getTranslationTaskHeader(owner, taskId);
      if (latest) { currentTask = latest; opts.onTask?.(currentTask); }
      if (committed.error.code === 'TRANSLATION_BATCH_CLAIM_CONFLICT' || committed.error.code === 'TASK_OWNERSHIP_LOST' || committed.error.code === 'TASK_FENCE_MISMATCH' || committed.error.code === 'TASK_LEASE_EXPIRED') break;
      break;
    }
    currentTask = committed.value.task;
    opts.onTask?.(currentTask);
    // Do not surface a partial batch-local document to UI state; workspace refreshes the full document after loop.
    if (committed.value.duplicate) continue;
  }
  const final = await getTranslationTaskHeader(owner, taskId);
  if (final) opts.onTask?.(final);
  return final;
}
async function nextPendingBatchId(owner: string, taskId: string): Promise<string | undefined> {
  return nextPendingTranslationBatchId(owner, taskId);
}
export function mapTranslationTaskCost(result: TranslationBatchOutcome): TranslationTaskCostSummary | undefined {
  return result.ok ? result.costSummary : undefined;
}
