import type { AiServiceProfile, AsrChunk, AsrChunkResult, AsrServiceBinding, AsrTask, ServiceCenterState, TranscriptDocument } from '@glottoflux/contracts';
import {
  applyReRecognizedTranscript,
  beginAsrChunk,
  completeAsrChunk,
  createDefaultAdapterRegistry,
  createServiceExecutor,
  createTranscriptFromAsr,
  failAsrChunk,
  nextRunnableAsrChunks,
  requeueAsrChunk,
  type ServiceExecuteCost,
} from '@glottoflux/application';
import { asrEnvironmentForConnection } from '@glottoflux/contracts';
import { getAudioAssets, type AudioAsset } from './audio-store.ts';
import { extractAsrChunkWav, type AsrChunkWav } from './asr-audio.ts';
import { getAsrTask, getTranscript, saveAsrTask, saveTranscript, transcriptIdForBook } from './asr-store.ts';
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
  task: AsrTask,
  chunk: AsrChunk,
  asset: Pick<AudioAsset, 'id' | 'storage' | 'storageKey' | 'format' | 'durationMs' | 'fileName'>,
  opts: Readonly<{ executor: ReturnType<typeof import('@glottoflux/application').createServiceExecutor>; explicitConsent?: boolean; signal?: AbortSignal }>,
): Promise<AsrChunkOutcome> {
  let wav: AsrChunkWav;
  try {
    wav = await extractAsrChunkWav(owner, asset, chunk.mediaStartMs, chunk.mediaEndMs);
  } catch (e) {
    return { ok: false, code: String(e instanceof Error ? e.message : e), category: 'config', retryable: false };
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

async function updateTranscriptForCompletedChunk(
  owner: string,
  task: AsrTask,
  chunkId: string,
  now: number,
  onTranscript?: (doc: TranscriptDocument) => void,
): Promise<void> {
  const chunk = task.chunks.find((c) => c.id === chunkId && c.state === 'done' && c.result);
  if (!chunk) return;
  const transcriptId = task.targetTranscriptId ?? transcriptIdForBook(task.bookId);
  const existing = await getTranscript(owner, transcriptId);
  if (!existing) {
    const doneChunks = task.chunks.filter((c) => c.state === 'done');
    const doc = createTranscriptFromAsr({
      id: transcriptId, bookId: task.bookId,
      ...(task.language !== undefined ? { language: task.language } : {}),
      chunks: doneChunks, createdAt: now, service: task.service,
    });
    await saveTranscript(owner, doc);
    onTranscript?.(doc);
    return;
  }
  const draft = createTranscriptFromAsr({
    id: `${task.id}:chunk:${chunkId}`, bookId: task.bookId,
    ...(task.language !== undefined ? { language: task.language } : {}),
    chunks: [chunk], createdAt: now, service: task.service,
  });
  if (!draft.segments.length) return;
  const applied = applyReRecognizedTranscript(existing, draft.segments, {
    assetId: chunk.assetId, ...(chunk.assetVersion !== undefined ? { assetVersion: chunk.assetVersion } : {}),
    startMs: chunk.coreStartMs, endMs: chunk.coreEndMs,
  }, 'replace_pending_unconfirmed', now);
  if (!applied.ok) return;
  // Original recognized snapshot keeps growing as new initial windows arrive; user edits remain
  // in segments but do not mutate originalSegments.
  const existingOriginalIds = new Set(existing.originalSegments.map((s) => s.id));
  const appendedOriginal = draft.originalSegments.filter((s) => !existingOriginalIds.has(s.id));
  const nextOriginal = appendedOriginal.length ? [...existing.originalSegments, ...appendedOriginal] : existing.originalSegments;
  const stored = appendedOriginal.length ? { ...applied.value, originalSegments: nextOriginal } : applied.value;
  await saveTranscript(owner, stored);
  onTranscript?.(stored);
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
}>;

export async function runAsrTaskLoop(owner: string, taskId: string, opts: RunAsrTaskOptions): Promise<AsrTask | undefined> {
  const state = opts.serviceState ?? (await loadServiceCenter(owner));
  const executor = await createAsrWebExecutor(owner, () => state);
  void state;
  let task = await getAsrTask(owner, taskId);
  if (!task) return undefined;
  let assets = opts.assets ? [...opts.assets] : await getAudioAssets(owner, task.bookId);
  let processed = 0;
  const now = () => Date.now();
  while (true) {
    if (opts.shouldStop?.() || opts.signal?.aborted) break;
    task = (await getAsrTask(owner, taskId)) ?? task;
    if (['cancelled', 'paused', 'complete', 'waiting_authorization', 'waiting_budget', 'waiting_external', 'waiting_review'].includes(task.state)) break;
    const next = nextRunnableAsrChunks(task, 1)[0];
    if (!next) break;
    if (task.state === 'queued' || task.state === 'partially_complete' || task.state === 'failed') {
      const started = startOrResume(task, now());
      if (started) task = started;
    }
    const begun = beginAsrChunk(task, next.id, now());
    if (!begun.ok) break;
    task = begun.value;
    await saveAsrTask(owner, task);
    opts.onTask?.(task);
    let asset = assets.find((a) => a.id === next.assetId);
    if (!asset) {
      assets = await getAudioAssets(owner, task.bookId);
      asset = assets.find((a) => a.id === next.assetId);
    }
    if (!asset) {
      const failed = failAsrChunk(task, next.id, 'MISSING_AUDIO', now());
      if (failed.ok) { task = failed.value; await saveAsrTask(owner, task); opts.onTask?.(task); }
      processed++;
      if (opts.maxChunks !== undefined && processed >= opts.maxChunks) break;
      continue;
    }
    const outcome = await executeAsrChunk(owner, task, next, asset, {
      executor, ...(opts.explicitConsent !== undefined ? { explicitConsent: opts.explicitConsent } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const latest = (await getAsrTask(owner, taskId)) ?? task;
    if (latest.state === 'cancelled') { task = latest; break; }
    if (outcome.ok) {
      const base = latest.chunks.find((c) => c.id === next.id)?.state === 'processing' ? latest : task;
      const done = completeAsrChunk(base, next.id, outcome.result, now());
      if (done.ok) {
        task = done.value;
        if (latest.state === 'paused' && task.state !== 'complete') task = { ...task, state: 'paused' };
        await saveAsrTask(owner, task);
        opts.onTask?.(task);
        if ((task.purpose ?? 'transcribe') !== 'rerecognize') {
          await updateTranscriptForCompletedChunk(owner, task, next.id, now(), opts.onTranscript);
        }
      }
    } else if (outcome.cancelled) {
      const requeued = requeueAsrChunk(latest, next.id, now());
      if (requeued.ok) { task = requeued.value; await saveAsrTask(owner, task); opts.onTask?.(task); }
      break;
    } else if (outcome.waiting) {
      const t = requeueAsrChunk(latest, next.id, now());
      if (t.ok) task = t.value; else task = latest;
      task = setWaiting(task, outcome.waiting, outcome.code, now());
      await saveAsrTask(owner, task);
      opts.onTask?.(task);
      break;
    } else {
      const failed = failAsrChunk(latest, next.id, outcome.code, now());
      if (failed.ok) { task = failed.value; await saveAsrTask(owner, task); opts.onTask?.(task); }
    }
    processed++;
    if (opts.maxChunks !== undefined && processed >= opts.maxChunks) break;
  }
  return (await getAsrTask(owner, taskId)) ?? task;
}

function startOrResume(task: AsrTask, now: number): AsrTask | undefined {
  // Start queued/partial/failed tasks without resetting completed windows.
  const chunks = task.chunks.map((c) => (c.state === 'processing' ? { ...c, state: 'pending' as const } : c));
  const { waitReason: _w, errorCode: _e, ...rest } = task;
  void _w; void _e;
  return { ...rest, chunks, state: 'processing', revision: task.revision + 1, updatedAt: now };
}
function setWaiting(task: AsrTask, reason: 'authorization' | 'budget' | 'external', code: string, now: number): AsrTask {
  const state = reason === 'authorization' ? 'waiting_authorization' : reason === 'budget' ? 'waiting_budget' : 'waiting_external';
  return { ...task, state, waitReason: reason, errorCode: code, revision: task.revision + 1, updatedAt: now };
}

export function buildCandidateTranscript(task: AsrTask, now: number): TranscriptDocument {
  return createTranscriptFromAsr({
    id: `${task.id}:candidate`, bookId: task.bookId,
    ...(task.language !== undefined ? { language: task.language } : {}),
    chunks: task.chunks.filter((c) => c.state === 'done'),
    createdAt: now, service: task.service,
  });
}
