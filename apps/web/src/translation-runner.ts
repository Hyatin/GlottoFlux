import type {
  AiServiceProfile, ServiceCenterState, TranslationBatch, TranslationDocument, TranslationServiceBinding,
  TranslationTask, TranslationTaskCostSummary,
} from '@glottoflux/contracts';
import {
  createDefaultAdapterRegistry, createServiceExecutor, mapExecutorCostToTranslationCost,
  validateTranslationBatchResult, type ServiceExecuteCost,
} from '@glottoflux/application';
import {
  claimTranslationBatch, commitTranslationBatchAtomic, failTranslationBatchAtomic, getTranslationTask,
  waitTranslationBatchAtomic,
} from './translation-store.ts';
import { browserTransport } from './service-transport.ts';
import { credentialGet, credentialPresentSync, readServiceMeta } from './service-store.ts';

const registry = createDefaultAdapterRegistry();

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
  return {
    serviceId: profile.id,
    serviceVersion: profile.version,
    providerId: profile.providerId,
    connection: profile.connection,
    environment: translationEnvironmentForConnection(profile.connection),
    ...(model ? { modelId: model.id, modelVersion: model.version } : {}),
    paramsVersion: 'params-' + paramsRev,
    promptVersion: 'prompt-' + promptRev,
    cost: profile.cost,
    licenseRef: profile.licenseRef,
    protocol,
  };
}

export async function createTranslationWebExecutor(owner: string, stateReader: () => ServiceCenterState) {
  return createServiceExecutor({
    registry,
    getState: () => stateReader(),
    getRuntime: () => {
      const meta = readServiceMeta(owner);
      return {
        localOnly: meta?.localOnly ?? stateReader().localOnly,
        ...(meta?.services ? { services: meta.services } : {}),
        identity: owner || 'guest',
        accountActive: true,
      };
    },
    workspaceId: owner || 'guest',
    resolveCredential: (ref) => credentialGet(owner, ref),
    isCredentialPresent: (ref) => credentialPresentSync(owner, ref),
    transport: browserTransport(),
    nowMs: () => Date.now(),
  });
}

export type TranslationBatchOutcome =
  | Readonly<{
      ok: true;
      translations: readonly Readonly<{ segmentId: string; text: string }>[];
      costState: ReturnType<typeof mapExecutorCostToTranslationCost>['state'];
      costAmountMinor?: number;
      currency?: string;
      usage?: Readonly<{ characters?: number; tokens?: number; requests?: number }>;
      requestId?: string;
      duplicate: boolean;
      costSummary: TranslationTaskCostSummary;
    }>
  | Readonly<{
      ok: false;
      code: string;
      category: string;
      retryable: boolean;
      wait?: 'authorization' | 'budget' | 'external';
      cancelled?: boolean;
      detail?: string;
    }>;

export function mapTranslationServiceError(code: string, retryable = false, category = 'unknown'): TranslationBatchOutcome {
  const authCodes = new Set([
    'LOCAL_ONLY_BLOCKED', 'LOCAL_MODE', 'EXPLICIT_CONSENT_REQUIRED', 'AUTH_REQUIRED', 'CREDENTIAL_REVOKED',
    'AUTHORIZATION_REQUIRED', 'GRANT_REVOKED', 'GRANT_EXPIRED', 'GRANT_VERSION_MISMATCH', 'IDENTITY_CHANGED',
    'ACCOUNT_INACTIVE', 'SERVICE_DISABLED', 'SERVICE_VERSION_CHANGED', 'SERVICE_NOT_FOUND', 'NO_DEFAULT_SERVICE',
    'EXTERNAL_TRANSLATION_NOT_AUTHORIZED',
  ]);
  const budgetCodes = new Set([
    'PAID_NOT_AUTHORIZED', 'BUDGET_EXCEEDED', 'OPERATION_COST_UNCERTAIN', 'OPERATION_IDENTITY_REQUIRED',
    'QUOTA_EXHAUSTED', 'QUOTA_INSUFFICIENT', 'OPERATION_DUPLICATE', 'RESERVATION_UNCERTAIN',
    'UNKNOWN_COST_REQUIRES_ACTUAL', 'BUDGET_RECONCILIATION_REQUIRED', 'COST_UNKNOWN_NOT_ALLOWED',
  ]);
  if (code === 'CANCELLED' || code === 'ABORT_ERR') return { ok: false, code: 'CANCELLED', category: 'cancelled', retryable: false, cancelled: true };
  if (authCodes.has(code) || category === 'authorization' || category === 'auth') return { ok: false, code, category, retryable, wait: 'authorization' };
  if (budgetCodes.has(code) || category === 'quota' || category === 'budget') return { ok: false, code, category, retryable, wait: 'budget' };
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
  }>,
): Promise<TranslationBatchOutcome> {
  const executionId = opts.executionId ?? 'exec-' + crypto.randomUUID();
  const segments = batch.items.map((item) => ({
    id: item.segmentId,
    text: item.sourceText,
    ...(item.contextText ? { context: item.contextText } : {}),
    ...(item.relevantTerms.length ? { glossary: item.relevantTerms.map((t) => ({ source: t.source, target: t.target, status: t.status, category: t.category })) } : {}),
  }));
  const text = batch.mode === 'plain'
    ? (batch.items[0]?.sourceText ?? '')
    : batch.items.map((i) => i.sourceText).join('\n');
  const outcome = await opts.executor.execute({
    capability: 'translation',
    serviceId: task.service.serviceId,
    taskId: `${task.id}:${batch.id}:${executionId}`,
    text,
    sourceLanguage: task.sourceLanguage,
    targetLanguage: task.targetLanguage,
    translationSegments: segments,
    ...(batch.mode === 'plain' ? { translationMode: 'plain' as const } : {}),
    ...(batch.items[0]?.contextId ? { contextId: batch.items[0].contextId } : {}),
    promptVersion: batch.promptVersion,
    ...(batch.glossaryVersion ? { glossaryVersion: batch.glossaryVersion } : {}),
    explicitConsent: opts.explicitConsent === true,
    paidAuthorized: opts.paidAuthorized === true,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!outcome.ok) {
    return mapTranslationServiceError(outcome.error.code, outcome.error.retryable === true, outcome.error.category);
  }
  if (outcome.result.capability !== 'translation') {
    return { ok: false, code: 'INVALID_TRANSLATION_RESPONSE', category: 'provider', retryable: false, detail: 'wrong_capability' };
  }
  const r = outcome.result;
  const raw = batch.mode === 'plain'
    ? { text: r.text, ...(r.finishReason ? { finishReason: r.finishReason } : {}), ...(r.truncated ? { truncated: true } : {}) }
    : {
        segments: (r.segments ?? []).map((s) => ({ id: s.id, text: s.text })),
        ...(r.finishReason ? { finishReason: r.finishReason } : {}),
        ...(r.truncated ? { truncated: true } : {}),
      };
  const validation = validateTranslationBatchResult(batch, raw, {
    targetLanguage: task.targetLanguage,
    ...(r.truncated === true ? { truncated: true } : {}),
    ...(r.finishReason ? { finishReason: r.finishReason } : {}),
  });
  if (!validation.ok) {
    return {
      ok: false, code: 'TRANSLATION_' + validation.code, category: 'validation', retryable: false,
      ...(validation.detail ? { detail: validation.detail } : {}),
    };
  }
  const summary = mapExecutorCostToTranslationCost(outcome.cost as ServiceExecuteCost | undefined, task.service);
  return {
    ok: true,
    translations: validation.translations,
    costState: summary.state,
    ...(summary.confirmedMinor !== undefined ? { costAmountMinor: summary.confirmedMinor } : {}),
    ...(summary.currency ? { currency: summary.currency } : {}),
    ...(r.usage ? { usage: r.usage } : {}),
    ...(r.requestId ? { requestId: r.requestId } : {}),
    duplicate: outcome.duplicate === true,
    costSummary: summary,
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
}>;

/** Bounded sequential batch loop: no whole-book submit, no duplicate completed calls, resume after interruption. */
export async function runTranslationTaskLoop(owner: string, taskId: string, opts: RunTranslationTaskOptions): Promise<TranslationTask | undefined> {
  const state = opts.serviceState;
  const executor = await createTranslationWebExecutor(owner, () => state);
  let task = await getTranslationTask(owner, taskId);
  if (!task) return undefined;
  let processed = 0;
  const runId = opts.executionId ?? 'trun-' + crypto.randomUUID();
  while (true) {
    if (opts.shouldStop?.() || opts.signal?.aborted) break;
    task = await getTranslationTask(owner, taskId);
    if (!task) break;
    if (['paused', 'cancelled', 'complete', 'waiting_authorization', 'waiting_budget', 'waiting_external', 'waiting_review'].includes(task.state)) break;
    const batch = task.batches.find((b) => b.state === 'pending');
    if (!batch) break;
    if (opts.maxBatches !== undefined && processed >= opts.maxBatches) break;
    processed++;
    const executionId = `${runId}:${batch.id}:${processed}`;
    const claimed = await claimTranslationBatch(owner, taskId, batch.id, executionId, Date.now());
    if (!claimed.ok) {
      if (claimed.error.code === 'TRANSLATION_BATCH_ALREADY_CLAIMED') continue;
      task = await getTranslationTask(owner, taskId);
      break;
    }
    if (claimed.value.duplicate) continue;
    task = claimed.value.task;
    opts.onTask?.(task);
    const outcome = await executeTranslationBatch(task, batch, {
      executor, explicitConsent: opts.explicitConsent === true, paidAuthorized: opts.paidAuthorized === true,
      ...(opts.signal ? { signal: opts.signal } : {}), executionId,
    });
    opts.onBatch?.(batch, outcome);
    if (!outcome.ok) {
      if (outcome.cancelled || opts.signal?.aborted) {
        await waitTranslationBatchAtomic(owner, taskId, batch.id, executionId, 'external', 'cancelled', Date.now()).catch(() => undefined);
        task = await getTranslationTask(owner, taskId);
        opts.onTask?.(task as TranslationTask);
        break;
      }
      if (outcome.wait) {
        const waited = await waitTranslationBatchAtomic(owner, taskId, batch.id, executionId, outcome.wait, outcome.code, Date.now());
        if (waited.ok) { task = waited.value; opts.onTask?.(task); }
        break;
      }
      const failed = await failTranslationBatchAtomic(owner, taskId, batch.id, executionId, outcome.code, Date.now());
      if (failed.ok) { task = failed.value; opts.onTask?.(task); }
      continue;
    }
    const committed = await commitTranslationBatchAtomic(owner, taskId, batch.id, executionId, {
      translations: outcome.translations, costState: outcome.costState,
      ...(outcome.costAmountMinor !== undefined ? { costAmountMinor: outcome.costAmountMinor } : {}),
      ...(outcome.currency !== undefined ? { currency: outcome.currency } : {}),
      ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
      ...(outcome.requestId !== undefined ? { requestId: outcome.requestId } : {}),
    }, Date.now());
    if (!committed.ok) {
      const latest = await getTranslationTask(owner, taskId);
      if (latest) { task = latest; opts.onTask?.(task); }
      if (committed.error.code === 'TRANSLATION_BATCH_CLAIM_CONFLICT') continue;
      break;
    }
    task = committed.value.task;
    opts.onTask?.(task);
    if (committed.value.doc) opts.onDocument?.(committed.value.doc);
    if (committed.value.duplicate) continue;
  }
  return task ?? await getTranslationTask(owner, taskId);
}
