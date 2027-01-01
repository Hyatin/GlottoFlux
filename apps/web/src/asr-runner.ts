import type { AiServiceProfile, AsrChunk, AsrChunkResult, AsrServiceBinding, AsrTask, ServiceCenterState, TranscriptDocument } from '@glottoflux/contracts';
import {
  beginAsrChunk,
  createDefaultAdapterRegistry,
  createServiceExecutor,
  createTranscriptFromAsr,
  requeueAsrChunk,
  type ServiceExecuteCost,
} from '@glottoflux/application';
import { asrEnvironmentForConnection } from '@glottoflux/contracts';
import { getAudioAssets, type AudioAsset } from './audio-store.ts';
import type { AsrChunkWav } from './asr-audio.ts';
import {
  claimAsrChunk, commitAsrChunkResult, failAsrChunkAtomic, getAsrTask, getAsrTaskSummary,
  getTranscript, listTranscriptMetas, nextPendingAsrChunk, repairTranscriptsForTask,
  requeueAsrChunkAtomic, setAsrTaskWaitingAtomic, transcriptIdForBook,
} from './asr-store.ts';
import { browserTransport } from './service-transport.ts';
import { credentialGet, credentialPresentSync, loadServiceCenter, readServiceMeta } from './service-store.ts';

const registry = createDefaultAdapterRegistry();

export function bindingForProfile(profile: AiServiceProfile): AsrServiceBinding {
  const model = (profile.selectedModelId ? profile.models.find((m) => m.id === profile.selectedModelId) : undefined) ?? profile.models.find((m) => m.capabilities.includes('asr')) ?? profile.models[0];
  const connection = profile.connection;
  return {
    serviceId: profile.id,
    serviceVersion: profile.version,
    providerId: profile.providerId,
    connection,
    environment: asrEnvironmentForConnection(connection),
    ...(model ? { modelId: model.id, modelVersion: model.version } : {}),
    cost: profile.cost,
    licenseRef: profile.licenseRef,
  };
}

export type AsrChunkOutcome =
  | Readonly<{ ok: true; result: AsrChunkResult; cost?: ServiceExecuteCost; duplicate: boolean; wavMode: AsrChunkWav['decodeMode'] }>
  | Readonly<{ ok: false; code: string; category: string; retryable: boolean; waiting?: 'authorization' | 'budget' | 'external'; cancelled?: boolean; detail?: string }>;

export function mapAsrServiceError(code: string, retryable = false, category = 'unknown'): AsrChunkOutcome {
  const authCodes = new Set([
    'LOCAL_ONLY_BLOCKED', 'LOCAL_MODE', 'EXPLICIT_CONSENT_REQUIRED', 'AUTH_REQUIRED', 'CREDENTIAL_REVOKED',
    'AUTHORIZATION_REQUIRED', 'GRANT_REVOKED', 'GRANT_EXPIRED', 'GRANT_VERSION_MISMATCH', 'IDENTITY_CHANGED',
    'ACCOUNT_INACTIVE', 'SERVICE_DISABLED', 'SERVICE_VERSION_CHANGED', 'SERVICE_NOT_FOUND', 'NO_DEFAULT_SERVICE', 'EXTERNAL_ASR_NOT_AUTHORIZED',
  ]);
  const budgetCodes = new Set([
    'PAID_NOT_AUTHORIZED', 'BUDGET_EXCEEDED', 'OPERATION_COST_UNCERTAIN', 'OPERATION_IDENTITY_REQUIRED',
    'QUOTA_EXHAUSTED', 'QUOTA_INSUFFICIENT', 'OPERATION_DUPLICATE', 'RESERVATION_UNCERTAIN', 'UNKNOWN_COST_REQUIRES_ACTUAL',
    'BUDGET_RECONCILIATION_REQUIRED',
  ]);
  if (code === 'CANCELLED') return { ok: false, code, category: 'cancelled', retryable: false, cancelled: true };
  if (authCodes.has(code) || category === 'authorization' || category === 'auth') return { ok: false, code, category, retryable, waiting: 'authorization' };
  if (budgetCodes.has(code) || category === 'quota') return { ok: false, code, category, retryable, waiting: 'budget' };
  if (retryable || category === 'rate_limit' || category === 'timeout' || category === 'network') return { ok: false, code, category, retryable: true, waiting: 'external' };
  return { ok: false, code, category, retryable };
}

export async function createAsrWebExecutor(owner: string, stateReader: () => ServiceCenterState) {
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

export async function executeAsrChunk(
  owner: string,
  task: Pick<AsrTask, 'id' | 'service' | 'language'>,
  chunk: AsrChunk,
  asset: Pick<AudioAsset, 'id' | 'storage' | 'storageKey' | 'format' | 'durationMs' | 'fileName' | 'contentSha256'>,
  opts: Readonly<{ executor: ReturnType<typeof import('@glottoflux/application').createServiceExecutor>; explicitConsent?: boolean; signal?: AbortSignal }>,
): Promise<AsrChunkOutcome> {
  let wav: AsrChunkWav;
  try {
    const { extractAsrChunkWav } = await import('./asr-audio.ts');
    wav = await extractAsrChunkWav(owner, asset, chunk.mediaStartMs, chunk.mediaEndMs, opts.signal ? { signal: opts.signal } : {});
  } catch (e) {
    const code = String(e instanceof Error ? e.message : e);
    if (code === 'CANCELLED' || (e instanceof DOMException && e.name === 'AbortError')) {
      return { ok: false, code: 'CANCELLED', category: 'cancelled', retryable: false, cancelled: true };
    }
    return { ok: false, code, category: 'config', retryable: false };
  }
  const outcome = await opts.executor.execute({
    capability: 'asr',
    serviceId: task.service.serviceId,
    taskId: `${task.id}:${chunk.id}`,
    audioRef: `${chunk.assetId}:${chunk.mediaStartMs}-${chunk.mediaEndMs}:${chunk.chunkFingerprint}`,
    audioBase64: wav.audioBase64,
    audioMimeType: wav.mimeType,
    audioDurationMs: wav.durationMs,
    audioRange: { startMs: chunk.mediaStartMs, endMs: chunk.mediaEndMs },
    ...(task.language ? { language: task.language } : {}),
    explicitConsent: opts.explicitConsent === true,
    paidAuthorized: false,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!outcome.ok) {
    return mapAsrServiceError(outcome.error.code, outcome.error.retryable === true, outcome.error.category);
  }
  if (outcome.result.capability !== 'asr') {
    return { ok: false, code: 'INVALID_ASR_RESPONSE', category: 'provider', retryable: false };
  }
  const result: AsrChunkResult = {
    transcript: outcome.result.transcript,
    segments: outcome.result.segments.map((s) => ({ startMs: s.startMs, endMs: s.endMs, text: s.text, timingGranularity: 'segment' as const })),
    ...(outcome.result.language ? { language: outcome.result.language } : {}),
    ...(outcome.result.durationMs !== undefined ? { durationMs: outcome.result.durationMs } : { durationMs: wav.durationMs }),
    ...(outcome.result.engine ? { engine: outcome.result.engine } : {}),
    ...(outcome.result.modelName ? { modelName: outcome.result.modelName } : {}),
    serviceId: task.service.serviceId,
    serviceVersion: task.service.serviceVersion,
    providerId: task.service.providerId,
    ...(task.service.modelId ? { modelId: task.service.modelId } : {}),
    ...(outcome.result.noSpeech ? { noSpeech: true } : {}),
  };
  return { ok: true, result, cost: outcome.cost, duplicate: outcome.duplicate, wavMode: wav.decodeMode };
}

export type RunAsrTaskOptions = Readonly<{
  serviceState: ServiceCenterState;
  assets?: readonly AudioAsset[];
  explicitConsent?: boolean;
  signal?: AbortSignal;
  shouldStop?: () => boolean;
  onTask?: (task: AsrTask) => void;
  onTranscript?: (doc: TranscriptDocument) => void;
  maxChunks?: number;
  executionId?: string;
}>;

/** Merge store-authoritative task summary fields into the local task used for UI callbacks. */
function applySummary(local: AsrTask, summary: Awaited<ReturnType<typeof getAsrTaskSummary>>, chunk?: AsrChunk): AsrTask {
  if (!summary) return local;
  const chunks = chunk ? local.chunks.map((c) => (c.id === chunk.id ? chunk : c)) : local.chunks;
  const { waitReason: _w, errorCode: _e, completedAt: _ca, ...rest } = local;
  void _w; void _e; void _ca;
  return {
    ...rest,
    state: summary.state,
    revision: summary.revision,
    updatedAt: summary.updatedAt,
    chunks,
    ...(summary.completedAt !== undefined ? { completedAt: summary.completedAt } : {}),
    ...(summary.errorCode !== undefined ? { errorCode: summary.errorCode } : {}),
    ...(summary.waitReason !== undefined ? { waitReason: summary.waitReason } : {}),
  };
}

export async function runAsrTaskLoop(owner: string, taskId: string, opts: RunAsrTaskOptions): Promise<AsrTask | undefined> {
  const state = opts.serviceState ?? (await loadServiceCenter(owner));
  const executor = await createAsrWebExecutor(owner, () => state);
  void state;
  // Deterministic recovery: rebuild missing transcript representation from local saved chunk results first.
  await repairTranscriptsForTask(owner, taskId);
  let task = await getAsrTask(owner, taskId);
  if (!task) return undefined;
  let assets = opts.assets ? [...opts.assets] : await getAudioAssets(owner, task.bookId);
  let processed = 0;
  const now = () => Date.now();
  const executionId = opts.executionId ?? `run-${crypto.randomUUID()}`;
  const transcriptId = task.targetTranscriptId ?? transcriptIdForBook(task.bookId);
  let transcriptCallbackDone = false;
  while (true) {
    if (opts.shouldStop?.() || opts.signal?.aborted) break;
    const summary = await getAsrTaskSummary(owner, taskId);
    if (!summary) break;
    if (['cancelled', 'paused', 'complete', 'waiting_authorization', 'waiting_budget', 'waiting_external', 'waiting_review'].includes(summary.state)) {
      task = applySummary(task, summary);
      break;
    }
    const next = await nextPendingAsrChunk(owner, taskId);
    if (!next) { task = applySummary(task, summary); break; }
    const claimed = await claimAsrChunk(owner, { taskId, chunkId: next.id, executionId, now: now() });
    if (!claimed.ok) {
      // Another tab/execution claimed or task changed; do not duplicate work.
      const latest = await getAsrTaskSummary(owner, taskId);
      task = applySummary(task, latest);
      if (claimed.error.code === 'CHUNK_NOT_PENDING' || claimed.error.code === 'STALE_EXECUTION') continue;
      break;
    }
    const claimedChunk = claimed.value.chunk;
    task = applySummary(task, claimed.value.task, claimedChunk);
    opts.onTask?.(task);
    let asset = assets.find((a) => a.id === claimedChunk.assetId);
    if (!asset) {
      assets = await getAudioAssets(owner, task.bookId);
      asset = assets.find((a) => a.id === claimedChunk.assetId);
    }
    if (!asset) {
      const failed = await failAsrChunkAtomic(owner, { taskId, chunkId: claimedChunk.id, executionId, code: 'MISSING_AUDIO', now: now() });
      if (failed.ok) {
        task = applySummary(task, failed.value.task, failed.value.chunk);
        opts.onTask?.(task);
      }
      processed++;
      if (opts.maxChunks !== undefined && processed >= opts.maxChunks) break;
      continue;
    }
    const outcome = await executeAsrChunk(owner, task, claimedChunk, asset, {
      executor, ...(opts.explicitConsent !== undefined ? { explicitConsent: opts.explicitConsent } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const latestSummary = await getAsrTaskSummary(owner, taskId);
    if (latestSummary?.state === 'cancelled') {
      // Late result after user cancellation must never be committed; keep cancelled chunk/state.
      task = applySummary(task, latestSummary);
      break;
    }
    if (outcome.ok) {
      const committed = await commitAsrChunkResult(owner, {
        taskId, chunkId: claimedChunk.id, executionId, result: outcome.result, now: now(),
        applyToTranscript: (task.purpose ?? 'transcribe') !== 'rerecognize',
      });
      if (!committed.ok) {
        const latest = await getAsrTaskSummary(owner, taskId);
        task = applySummary(task, latest);
        if (committed.error.code === 'STALE_EXECUTION') {
          // Late result from an outdated execution must never overwrite newer state.
          break;
        }
        continue;
      }
      task = applySummary(task, committed.value.task, committed.value.chunk);
      opts.onTask?.(task);
      if (opts.onTranscript && (task.purpose ?? 'transcribe') !== 'rerecognize' && committed.value.transcript?.changed) {
        if (!transcriptCallbackDone || committed.value.task.state === 'complete' || processed % 25 === 0) {
          const doc = await getTranscript(owner, transcriptId);
          if (doc) { opts.onTranscript(doc); transcriptCallbackDone = true; }
        }
      }
    } else if (outcome.cancelled) {
      const requeued = await requeueAsrChunkAtomic(owner, { taskId, chunkId: claimedChunk.id, executionId, now: now() });
      if (requeued.ok) { task = applySummary(task, requeued.value.task, requeued.value.chunk); opts.onTask?.(task); }
      break;
    } else if (outcome.waiting) {
      const requeued = await requeueAsrChunkAtomic(owner, { taskId, chunkId: claimedChunk.id, executionId, now: now() });
      if (requeued.ok) task = applySummary(task, requeued.value.task, requeued.value.chunk);
      const waiting = await setAsrTaskWaitingAtomic(owner, { taskId, reason: outcome.waiting, errorCode: outcome.code, now: now() });
      if (waiting.ok) task = applySummary(task, waiting.value);
      opts.onTask?.(task);
      break;
    } else {
      const failed = await failAsrChunkAtomic(owner, { taskId, chunkId: claimedChunk.id, executionId, code: outcome.code, now: now() });
      if (failed.ok) { task = applySummary(task, failed.value.task, failed.value.chunk); opts.onTask?.(task); }
    }
    processed++;
    if (opts.maxChunks !== undefined && processed >= opts.maxChunks) break;
  }
  // Final refresh from store; deliver final transcript once.
  const finalTask = await getAsrTask(owner, taskId);
  if (finalTask) task = finalTask;
  if (opts.onTranscript) {
    const metas = await listTranscriptMetas(owner, task.bookId);
    const target = metas.find((m) => m.id === transcriptId) ?? metas[0];
    if (target) {
      const doc = await getTranscript(owner, target.id);
      if (doc) opts.onTranscript(doc);
    }
  }
  return task;
}

export function buildCandidateTranscript(task: AsrTask, now: number): TranscriptDocument {
  return createTranscriptFromAsr({
    id: `${task.id}:candidate`, bookId: task.bookId,
    ...(task.language !== undefined ? { language: task.language } : {}),
    chunks: task.chunks.filter((c) => c.state === 'done'),
    createdAt: now, service: task.service,
  });
}

// Keep referenced helpers exported for existing tests/UI compatibility.
export { beginAsrChunk, requeueAsrChunk };
