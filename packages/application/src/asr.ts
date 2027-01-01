import type {
  AsrChunk,
  AsrChunkPolicy,
  AsrChunkResult,
  AsrChunkState,
  AsrMediaAnchor,
  AsrMediaRange,
  AsrSelection,
  AsrServiceBinding,
  AsrTask,
  AsrTaskState,
  AsrTimedSegment,
  Result,
  TranscriptDocument,
  TranscriptMediaGap,
  TranscriptSegment,
  TranscriptSourceKind,
  TranscriptTimingTrust,
} from '@glottoflux/contracts';
import { ASR_TRUST_INVARIANT } from '@glottoflux/contracts';
export { ASR_TRUST_INVARIANT };
type SubtitleTrackLike = Readonly<{ cues: readonly Readonly<{ startMs: number; endMs: number; text: string; status: string }>[]; offsetMs: number }>;

function fail(code: string, detail?: string): { ok: false; error: { code: string; detail?: string } } {
  return { ok: false, error: { code, ...(detail ? { detail } : {}) } };
}
function isFiniteNonNeg(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
export function snapshotHash(text: string): string {
  return fnv1a(text);
}

// ---------------------------------------------------------------------------
// Chunk planning / bounded ASR windows
// ---------------------------------------------------------------------------
export const DEFAULT_ASR_CHUNK_POLICY: Readonly<Required<AsrChunkPolicy>> = Object.freeze({
  maxChunkMs: 60_000,
  overlapMs: 2_000,
  contextMs: 0,
  snapToSilenceHints: false,
});
export const ASR_LIMITS = Object.freeze({
  minChunkMs: 500,
  maxChunkMs: 1_800_000,
  maxOverlapRatio: 0.5,
  maxContextMs: 15_000,
  maxWindowsPerTask: 100_000,
});

export type AsrSourceRange = Readonly<{
  assetId: string;
  assetVersion?: string;
  startMs: number;
  endMs: number;
}>;
export type AsrChapterSource = Readonly<{ id?: string; index?: number; ranges: readonly AsrSourceRange[] }>;
export type AsrSilenceHint = Readonly<{ assetId: string; startMs: number; endMs: number }>;

export type PlanAsrChunksInput = Readonly<{
  chapters: readonly AsrChapterSource[];
  selection: AsrSelection;
  service: AsrServiceBinding;
  language?: string;
  policy?: Partial<AsrChunkPolicy>;
  /** Previously covered ranges used for missing_only selection. */
  coveredRanges?: readonly AsrMediaRange[];
  /** Previous chunk results (same or older task) eligible for reuse by reuseKey. */
  priorChunks?: readonly AsrChunk[];
  /** Existing failed chunks for failed_only selection. */
  failedChunks?: readonly AsrChunk[];
  /** Local energy/silence hints (not a semantic VAD model). */
  silenceHints?: readonly AsrSilenceHint[];
  idPrefix?: string;
}>;

export function normalizeAsrChunkPolicy(policy?: Partial<AsrChunkPolicy>): Result<Required<AsrChunkPolicy>> {
  const maxChunkMs = Math.round(policy?.maxChunkMs ?? DEFAULT_ASR_CHUNK_POLICY.maxChunkMs);
  if (!Number.isFinite(maxChunkMs) || maxChunkMs < ASR_LIMITS.minChunkMs || maxChunkMs > ASR_LIMITS.maxChunkMs)
    return fail('INVALID_CHUNK_POLICY', 'maxChunkMs');
  const rawOverlap = Math.round(policy?.overlapMs ?? DEFAULT_ASR_CHUNK_POLICY.overlapMs);
  const maxOverlap = Math.floor(maxChunkMs * ASR_LIMITS.maxOverlapRatio);
  const overlapMs = Math.max(0, Math.min(maxOverlap, Number.isFinite(rawOverlap) ? rawOverlap : 0));
  const rawContext = Math.round(policy?.contextMs ?? 0);
  const contextMs = Math.max(0, Math.min(ASR_LIMITS.maxContextMs, Number.isFinite(rawContext) ? rawContext : 0));
  return { ok: true, value: { maxChunkMs, overlapMs, contextMs, snapToSilenceHints: policy?.snapToSilenceHints === true } };
}

export function asrChunkFingerprint(input: Readonly<{ assetId: string; assetVersion?: string; startMs: number; endMs: number; overlapMs: number; contextMs?: number }>): string {
  return 'chunk-' + fnv1a(JSON.stringify([input.assetId, input.assetVersion ?? '', input.startMs, input.endMs, input.overlapMs, input.contextMs ?? 0]));
}
export function asrChunkReuseKey(input: Readonly<{ chunkFingerprint: string; language?: string; service: AsrServiceBinding }>): string {
  return 'asr-reuse-' + fnv1a(JSON.stringify([input.chunkFingerprint, input.language ?? '', input.service.serviceId, input.service.serviceVersion, input.service.modelId ?? '', input.service.modelVersion ?? '', input.service.environment]));
}

function mergeIntervals(ranges: readonly AsrMediaRange[]): AsrMediaRange[] {
  const sorted = [...ranges].filter((r) => r.assetId && r.endMs > r.startMs).sort((a, b) => a.assetId.localeCompare(b.assetId) || a.startMs - b.startMs || a.endMs - b.endMs);
  const out: AsrMediaRange[] = [];
  for (const r of sorted) {
    const last = out.at(-1);
    if (last && last.assetId === r.assetId && (last.assetVersion ?? '') === (r.assetVersion ?? '') && r.startMs <= last.endMs) {
      out[out.length - 1] = { ...last, endMs: Math.max(last.endMs, r.endMs) };
    } else out.push({ ...r });
  }
  return out;
}
/** Subtract covered intervals from a single range using half-open [start, end) coordinates. */
export function subtractMediaRanges(range: AsrMediaRange, covered: readonly AsrMediaRange[]): AsrMediaRange[] {
  if (range.endMs <= range.startMs) return [];
  const relevant = mergeIntervals(covered).filter((c) => c.assetId === range.assetId && (c.assetVersion === undefined || range.assetVersion === undefined || c.assetVersion === range.assetVersion));
  let cursor = range.startMs;
  const out: AsrMediaRange[] = [];
  for (const c of relevant) {
    if (c.endMs <= cursor) continue;
    if (c.startMs >= range.endMs) break;
    if (c.startMs > cursor) out.push({ ...range, startMs: cursor, endMs: Math.min(range.endMs, c.startMs) });
    cursor = Math.max(cursor, Math.min(range.endMs, c.endMs));
    if (cursor >= range.endMs) break;
  }
  if (cursor < range.endMs) out.push({ ...range, startMs: cursor, endMs: range.endMs });
  return out;
}

function selectedRanges(chapters: readonly AsrChapterSource[], selection: AsrSelection): AsrSourceRange[] {
  const all: AsrSourceRange[] = [];
  for (const c of chapters) for (const r of c.ranges) all.push(r);
  switch (selection.kind) {
    case 'whole_book':
    case 'missing_only':
      return all;
    case 'chapters': {
      const wanted = new Set(selection.chapterIndexes);
      return chapters.filter((_, i) => wanted.has(i)).flatMap((c) => c.ranges);
    }
    case 'current_chapter': {
      const c = chapters[selection.chapterIndex];
      return c ? [...c.ranges] : [];
    }
    case 'range': {
      const c = chapters[selection.chapterIndex];
      const r = c?.ranges[selection.rangeIndex];
      if (!r) return [];
      const startMs = Math.max(r.startMs, selection.startMs);
      const endMs = Math.min(r.endMs, selection.endMs);
      return endMs > startMs ? [{ ...r, startMs, endMs }] : [];
    }
    case 'failed_only':
      return [];
  }
}

export function planAsrChunks(input: PlanAsrChunksInput): Result<readonly AsrChunk[]> {
  const policy = normalizeAsrChunkPolicy(input.policy);
  if (!policy.ok) return policy;
  const pol = policy.value;
  let ranges = selectedRanges(input.chapters, input.selection);
  if (input.selection.kind === 'failed_only') {
    const failed = (input.failedChunks ?? []).filter((c) => c.state === 'failed');
    const chunks = failed.map((c, i) => ({ ...c, index: i, state: 'pending' as const, errorCode: undefined, result: undefined, completedRange: undefined, startedAt: undefined, completedAt: undefined }));
    // strip optional undefined keys under exactOptionalPropertyTypes by rebuilding explicitly
    const clean: AsrChunk[] = chunks.map((c, i) => ({
      id: c.id, index: i, assetId: c.assetId, ...(c.assetVersion !== undefined ? { assetVersion: c.assetVersion } : {}),
      mediaStartMs: c.mediaStartMs, mediaEndMs: c.mediaEndMs, coreStartMs: c.coreStartMs, coreEndMs: c.coreEndMs,
      overlapMs: c.overlapMs, ...(c.contextMs !== undefined ? { contextMs: c.contextMs } : {}),
      chunkFingerprint: c.chunkFingerprint, reuseKey: asrChunkReuseKey({ chunkFingerprint: c.chunkFingerprint, ...(input.language !== undefined ? { language: input.language } : {}), service: input.service }), state: 'pending', attempts: c.attempts,
    }));
    return clean.length ? { ok: true, value: clean } : fail('NO_FAILED_RANGES');
  }
  const covered = input.selection.kind === 'missing_only' ? mergeIntervals(input.coveredRanges ?? []) : [];
  // Normalize and subtract covered ranges for missing_only.
  const normalized: AsrMediaRange[] = [];
  for (const r of ranges) {
    if (!r.assetId || !isFiniteNonNeg(r.startMs) || !isFiniteNonNeg(r.endMs) || r.endMs <= r.startMs) continue;
    const base: AsrMediaRange = { assetId: r.assetId, ...(r.assetVersion !== undefined ? { assetVersion: r.assetVersion } : {}), startMs: Math.min(r.startMs, r.endMs), endMs: Math.max(r.startMs, r.endMs) };
    if (input.selection.kind === 'missing_only') normalized.push(...subtractMediaRanges(base, covered));
    else normalized.push(base);
  }
  ranges = normalized;
  if (!ranges.length) return fail(input.selection.kind === 'missing_only' ? 'NO_MISSING_RANGES' : 'NO_ASR_RANGES');
  // Reuse map from previous completed chunk results by reuse key.
  const priorByReuse = new Map<string, AsrChunk>();
  for (const pc of input.priorChunks ?? []) if (pc.state === 'done' && pc.result) priorByReuse.set(pc.reuseKey, pc);
  const priorByFingerprint = new Map<string, AsrChunk>();
  for (const pc of input.priorChunks ?? []) if (pc.state === 'done' && pc.result) priorByFingerprint.set(pc.chunkFingerprint, pc);
  const hintsByAsset = new Map<string, number[]>();
  if (pol.snapToSilenceHints) {
    for (const h of input.silenceHints ?? []) {
      if (!hintsByAsset.has(h.assetId)) hintsByAsset.set(h.assetId, []);
      hintsByAsset.get(h.assetId)!.push(h.startMs, h.endMs);
    }
    for (const arr of hintsByAsset.values()) arr.sort((a, b) => a - b);
  }
  const chunks: AsrChunk[] = [];
  const seen = new Set<string>();
  const minCut = Math.max(1000, Math.floor(pol.maxChunkMs / 4));
  const prefix = input.idPrefix ?? 'asr';
  for (const r of ranges) {
    let windowStart = r.startMs;
    let first = true;
    let prevCoreEnd = r.startMs;
    let guard = 0;
    while (windowStart < r.endMs) {
      if (++guard > ASR_LIMITS.maxWindowsPerTask) return fail('TOO_MANY_ASR_WINDOWS');
      let windowEnd = Math.min(r.endMs, windowStart + pol.maxChunkMs);
      if (pol.snapToSilenceHints && windowEnd < r.endMs) {
        const candidates = (hintsByAsset.get(r.assetId) ?? []).filter((b) => b > windowStart + minCut && b <= windowEnd && b < r.endMs);
        if (candidates.length) windowEnd = candidates[candidates.length - 1]!;
      }
      if (windowEnd <= windowStart) windowEnd = Math.min(r.endMs, windowStart + pol.maxChunkMs);
      const coreStartMs = first ? windowStart : Math.min(windowEnd, Math.max(prevCoreEnd, windowStart + pol.overlapMs));
      const coreEndMs = windowEnd;
      const fingerprint = asrChunkFingerprint({ assetId: r.assetId, ...(r.assetVersion !== undefined ? { assetVersion: r.assetVersion } : {}), startMs: windowStart, endMs: windowEnd, overlapMs: pol.overlapMs, contextMs: pol.contextMs });
      if (!seen.has(fingerprint)) {
        seen.add(fingerprint);
        const reuseKey = asrChunkReuseKey({ chunkFingerprint: fingerprint, ...(input.language !== undefined ? { language: input.language } : {}), service: input.service });
        const prior = priorByReuse.get(reuseKey) ?? (priorByFingerprint.get(fingerprint) && priorByFingerprint.get(fingerprint)!.reuseKey === reuseKey ? priorByFingerprint.get(fingerprint) : undefined);
        const id = `${prefix}-${chunks.length + 1}-${fingerprint}`;
        if (prior?.result && prior.completedRange) {
          chunks.push({
            id, index: chunks.length, assetId: r.assetId, ...(r.assetVersion !== undefined ? { assetVersion: r.assetVersion } : {}),
            mediaStartMs: windowStart, mediaEndMs: windowEnd, coreStartMs, coreEndMs, overlapMs: pol.overlapMs, ...(pol.contextMs ? { contextMs: pol.contextMs } : {}),
            chunkFingerprint: fingerprint, reuseKey, state: 'done', attempts: 0, result: prior.result, completedRange: prior.completedRange,
            ...(prior.completedAt !== undefined ? { completedAt: prior.completedAt } : {}),
          });
        } else {
          chunks.push({
            id, index: chunks.length, assetId: r.assetId, ...(r.assetVersion !== undefined ? { assetVersion: r.assetVersion } : {}),
            mediaStartMs: windowStart, mediaEndMs: windowEnd, coreStartMs, coreEndMs, overlapMs: pol.overlapMs, ...(pol.contextMs ? { contextMs: pol.contextMs } : {}),
            chunkFingerprint: fingerprint, reuseKey, state: 'pending', attempts: 0,
          });
        }
      }
      if (windowEnd >= r.endMs) break;
      prevCoreEnd = windowEnd;
      windowStart = Math.max(windowStart + 1, windowEnd - pol.overlapMs);
      first = false;
      if (windowEnd - r.startMs > 10_000_000) break;
    }
  }
  if (!chunks.length) return fail('NO_ASR_RANGES');
  return { ok: true, value: chunks };
}

// ---------------------------------------------------------------------------
// Task lifecycle and bounded queue
// ---------------------------------------------------------------------------
export function asrTaskStats(task: AsrTask): Readonly<{
  totalChunks: number; doneChunks: number; failedChunks: number; cancelledChunks: number; pendingChunks: number;
  processingChunks: number; processedMs: number; audioMs: number; serviceCalls: number; cacheHits: number;
}> {
  let done = 0, failed = 0, cancelled = 0, pending = 0, processing = 0, processedMs = 0, serviceCalls = 0, cacheHits = 0;
  for (const c of task.chunks) {
    if (c.state === 'done') { done++; processedMs += Math.max(0, c.coreEndMs - c.coreStartMs); if (c.attempts === 0) cacheHits++; else serviceCalls += c.attempts; }
    else if (c.state === 'failed') { failed++; serviceCalls += c.attempts; }
    else if (c.state === 'cancelled') cancelled++;
    else if (c.state === 'processing') { processing++; serviceCalls++; }
    else pending++;
  }
  return { totalChunks: task.chunks.length, doneChunks: done, failedChunks: failed, cancelledChunks: cancelled, pendingChunks: pending, processingChunks: processing, processedMs, audioMs: task.chunks.reduce((n, c) => n + Math.max(0, c.coreEndMs - c.coreStartMs), 0), serviceCalls, cacheHits };
}
function deriveState(task: AsrTask, preserve?: AsrTaskState): AsrTaskState {
  if (preserve) return preserve;
  if (task.cancelledAt !== undefined) return 'cancelled';
  const st = asrTaskStats(task);
  if (st.totalChunks === 0) return 'failed';
  if (st.doneChunks === st.totalChunks) return 'complete';
  if (st.processingChunks > 0) return 'processing';
  if (st.doneChunks > 0) return 'partially_complete';
  if (st.failedChunks === st.totalChunks) return 'failed';
  if (st.cancelledChunks === st.totalChunks) return 'cancelled';
  if (st.failedChunks > 0 && st.pendingChunks === 0) return 'failed';
  return 'queued';
}
export type CreateAsrTaskInput = PlanAsrChunksInput & Readonly<{ id: string; bookId: string; contentVersionId?: string; now: number; purpose?: 'transcribe' | 'rerecognize'; targetTranscriptId?: string }>;
export function createAsrTask(input: CreateAsrTaskInput): Result<AsrTask> {
  if (!input.id || !input.bookId) return fail('INVALID_TASK');
  const planned = planAsrChunks(input);
  if (!planned.ok) return planned;
  const policy = normalizeAsrChunkPolicy(input.policy);
  if (!policy.ok) return policy;
  const stats = { total: planned.value.length };
  const state: AsrTaskState = planned.value.every((c) => c.state === 'done') ? 'complete' : 'queued';
  const task: AsrTask = {
    schemaVersion: 1,
    id: input.id,
    bookId: input.bookId,
    ...(input.contentVersionId !== undefined ? { contentVersionId: input.contentVersionId } : {}),
    ...(input.language !== undefined ? { language: input.language } : {}),
    selection: input.selection,
    policy: policy.value,
    service: input.service,
    state,
    chunks: planned.value,
    createdAt: input.now,
    updatedAt: input.now,
    revision: 1,
    ...(state === 'complete' ? { completedAt: input.now } : {}),
    originalAssetIntact: true,
    semanticProgressEffect: 'none',
    ...(input.purpose === 'rerecognize' ? { purpose: 'rerecognize' as const } : {}),
    ...(input.targetTranscriptId !== undefined ? { targetTranscriptId: input.targetTranscriptId } : {}),
  };
  void stats;
  return { ok: true, value: task };
}

export function startAsrTask(task: AsrTask, now: number): Result<AsrTask> {
  if (task.state !== 'queued' && task.state !== 'paused' && task.state !== 'failed' && task.state !== 'partially_complete' && task.state !== 'waiting_external' && task.state !== 'waiting_authorization' && task.state !== 'waiting_budget')
    return fail('INVALID_TASK_TRANSITION', task.state);
  const chunks = task.chunks.map((c) => (c.state === 'processing' ? { ...c, state: 'pending' as const } : c));
  const state = deriveState({ ...task, chunks });
  const { waitReason: _w, errorCode: _e, cancelledAt: _c, ...rest } = task;
  void _w; void _e; void _c;
  return { ok: true, value: { ...rest, chunks, state, revision: task.revision + 1, updatedAt: now } };
}
export function pauseAsrTask(task: AsrTask, now: number): Result<AsrTask> {
  if (task.state === 'complete' || task.state === 'cancelled') return fail('INVALID_TASK_TRANSITION', task.state);
  const chunks = task.chunks.map((c) => (c.state === 'processing' ? { ...c, state: 'pending' as const } : c));
  return { ok: true, value: { ...task, chunks, state: 'paused', revision: task.revision + 1, updatedAt: now } };
}
export function resumeAsrTask(task: AsrTask, now: number): Result<AsrTask> {
  if (task.state !== 'paused' && task.state !== 'waiting_external' && task.state !== 'waiting_authorization' && task.state !== 'waiting_budget' && task.state !== 'failed' && task.state !== 'partially_complete')
    return fail('INVALID_TASK_TRANSITION', task.state);
  const chunks = task.chunks.map((c) => (c.state === 'processing' ? { ...c, state: 'pending' as const } : c));
  const retry = task.state === 'failed' ? chunks.map((c) => (c.state === 'failed' ? { ...c, state: 'pending' as const, errorCode: undefined } : c)) : chunks;
  const clean = retry.map((c) => { if (c.errorCode !== undefined) return c; const { errorCode: _x, ...rest } = c; void _x; return rest as AsrChunk; });
  const state = deriveState({ ...task, chunks: clean });
  const { waitReason: _w, errorCode: _e, ...rest } = task;
  void _w; void _e;
  return { ok: true, value: { ...rest, chunks: clean, state, revision: task.revision + 1, updatedAt: now } };
}
export function cancelAsrTask(task: AsrTask, now: number): Result<AsrTask> {
  if (task.state === 'complete' || task.state === 'cancelled') return fail('INVALID_TASK_TRANSITION', task.state);
  const chunks = task.chunks.map((c) => (c.state === 'pending' || c.state === 'processing' || c.state === 'failed' ? { ...c, state: 'cancelled' as const } : c));
  return { ok: true, value: { ...task, chunks, state: 'cancelled', cancelledAt: now, revision: task.revision + 1, updatedAt: now } };
}
export function setAsrTaskWaiting(task: AsrTask, reason: 'authorization' | 'budget' | 'external', errorCode: string | undefined, now: number): AsrTask {
  const state: AsrTaskState = reason === 'authorization' ? 'waiting_authorization' : reason === 'budget' ? 'waiting_budget' : 'waiting_external';
  return { ...task, state, waitReason: reason, ...(errorCode ? { errorCode } : {}), revision: task.revision + 1, updatedAt: now };
}
export function setAsrTaskReviewWaiting(task: AsrTask, now: number): AsrTask {
  return { ...task, state: 'waiting_review', waitReason: 'review', revision: task.revision + 1, updatedAt: now };
}
export function nextRunnableAsrChunks(task: AsrTask, limit = 1): readonly AsrChunk[] {
  if (task.state === 'paused' || task.state === 'cancelled' || task.state === 'complete') return [];
  const out: AsrChunk[] = [];
  for (const c of task.chunks) {
    if (c.state === 'pending') { out.push(c); if (out.length >= Math.max(1, limit)) break; }
  }
  return out;
}
export function beginAsrChunk(task: AsrTask, chunkId: string, now: number): Result<AsrTask> {
  const idx = task.chunks.findIndex((c) => c.id === chunkId);
  if (idx < 0) return fail('CHUNK_NOT_FOUND');
  const c = task.chunks[idx]!;
  if (c.state !== 'pending') return fail('CHUNK_NOT_PENDING', c.state);
  const next = { ...c, state: 'processing' as const, attempts: c.attempts + 1, startedAt: now };
  const chunks = task.chunks.map((x, i) => (i === idx ? next : x));
  const { waitReason: _w, errorCode: _e, ...restTask } = task;
  void _w; void _e;
  return { ok: true, value: { ...restTask, chunks, state: 'processing', revision: task.revision + 1, updatedAt: now } };
}
export function completeAsrChunk(task: AsrTask, chunkId: string, result: AsrChunkResult, now: number): Result<AsrTask> {
  const idx = task.chunks.findIndex((c) => c.id === chunkId);
  if (idx < 0) return fail('CHUNK_NOT_FOUND');
  const c = task.chunks[idx]!;
  if (c.state !== 'processing' && c.state !== 'pending') return fail('CHUNK_STATE_INVALID', c.state);
  const completed: AsrChunk = {
    ...c,
    state: 'done',
    result,
    completedAt: now,
    errorCode: undefined as never,
    completedRange: { assetId: c.assetId, ...(c.assetVersion !== undefined ? { assetVersion: c.assetVersion } : {}), startMs: c.coreStartMs, endMs: c.coreEndMs },
  };
  const clean: AsrChunk = (() => { const { errorCode: _e, ...rest } = c; void _e; return { ...rest, state: 'done', result, completedAt: now, completedRange: { assetId: c.assetId, ...(c.assetVersion !== undefined ? { assetVersion: c.assetVersion } : {}), startMs: c.coreStartMs, endMs: c.coreEndMs } }; })();
  void completed;
  const chunks = task.chunks.map((x, i) => (i === idx ? clean : x));
  const next = { ...task, chunks };
  const state = deriveState(next);
  return { ok: true, value: { ...next, state, revision: task.revision + 1, updatedAt: now, ...(state === 'complete' ? { completedAt: now } : {}) } };
}
export function failAsrChunk(task: AsrTask, chunkId: string, errorCode: string, now: number): Result<AsrTask> {
  const idx = task.chunks.findIndex((c) => c.id === chunkId);
  if (idx < 0) return fail('CHUNK_NOT_FOUND');
  const c = task.chunks[idx]!;
  const clean: AsrChunk = { ...c, state: 'failed', errorCode, completedAt: undefined as never };
  const { completedAt: _ca, ...rest } = c; void _ca;
  const failedChunk: AsrChunk = { ...rest, state: 'failed', errorCode };
  void clean;
  const chunks = task.chunks.map((x, i) => (i === idx ? failedChunk : x));
  const next = { ...task, chunks };
  return { ok: true, value: { ...next, state: deriveState(next), errorCode, revision: task.revision + 1, updatedAt: now } };
}
export function retryFailedAsrChunks(task: AsrTask, now: number): Result<AsrTask> {
  if (task.state === 'cancelled' || task.state === 'complete') return fail('INVALID_TASK_TRANSITION', task.state);
  let changed = false;
  const chunks = task.chunks.map((c) => {
    if (c.state !== 'failed') return c;
    changed = true;
    const { errorCode: _e, ...rest } = c; void _e;
    return { ...rest, state: 'pending' as const };
  });
  if (!changed) return fail('NO_FAILED_CHUNKS');
  const next = { ...task, chunks };
  const { errorCode: _e, waitReason: _w, ...rest } = task; void _e; void _w;
  return { ok: true, value: { ...rest, chunks, state: deriveState(next), revision: task.revision + 1, updatedAt: now } };
}
export function retrySingleAsrChunk(task: AsrTask, chunkId: string, now: number): Result<AsrTask> {
  const idx = task.chunks.findIndex((c) => c.id === chunkId);
  if (idx < 0) return fail('CHUNK_NOT_FOUND');
  const c = task.chunks[idx]!;
  if (c.state !== 'failed') return fail('CHUNK_NOT_FAILED', c.state);
  const { errorCode: _e, ...rest } = c; void _e;
  const chunks = task.chunks.map((x, i) => (i === idx ? { ...rest, state: 'pending' as const } : x));
  const next = { ...task, chunks };
  return { ok: true, value: { ...next, state: deriveState(next), revision: task.revision + 1, updatedAt: now } };
}
export function requeueAsrChunk(task: AsrTask, chunkId: string, now: number): Result<AsrTask> {
  const idx = task.chunks.findIndex((c) => c.id === chunkId);
  if (idx < 0) return fail('CHUNK_NOT_FOUND');
  const c = task.chunks[idx]!;
  const { errorCode: _e, startedAt: _s, ...rest } = c; void _e; void _s;
  const chunks = task.chunks.map((x, i) => (i === idx ? { ...rest, state: 'pending' as const } : x));
  const next = { ...task, chunks };
  const preserve = task.state === 'paused' || task.state === 'cancelled' || task.state === 'waiting_authorization' || task.state === 'waiting_budget' || task.state === 'waiting_external' || task.state === 'waiting_review' ? task.state : deriveState(next);
  const clean = preserve === 'cancelled' ? next : (() => { const { waitReason: _w, ...r } = next; void _w; return r; })();
  return { ok: true, value: { ...clean, state: preserve, revision: task.revision + 1, updatedAt: now } };
}
/** Crash/interruption recovery: reset in-flight (processing) windows to pending without re-calling done windows. */
export function recoverInterruptedAsrTask(task: AsrTask, now: number): Result<AsrTask> {
  if (task.state === 'cancelled' || task.state === 'complete') return fail('INVALID_TASK_TRANSITION', task.state);
  let changed = false;
  const chunks = task.chunks.map((c) => {
    if (c.state !== 'processing') return c;
    changed = true;
    const { startedAt: _s, ...rest } = c; void _s;
    return { ...rest, state: 'pending' as const };
  });
  if (!changed && task.state !== 'processing') return { ok: true, value: task };
  const next = { ...task, chunks };
  const { waitReason: _w, errorCode: _e, ...rest } = next; void _w; void _e;
  return { ok: true, value: { ...rest, state: deriveState(next), revision: task.revision + 1, updatedAt: now } };
}
export function switchAsrTaskService(task: AsrTask, service: AsrServiceBinding, now: number): Result<AsrTask> {
  if (task.state === 'cancelled' || task.state === 'complete') return fail('INVALID_TASK_TRANSITION', task.state);
  const chunks = task.chunks.map((c) => {
    if (c.state === 'done') return c; // completed windows keep result provenance and are not recalled
    return { ...c, reuseKey: asrChunkReuseKey({ chunkFingerprint: c.chunkFingerprint, ...(task.language !== undefined ? { language: task.language } : {}), service }) };
  });
  const next = { ...task, service, chunks };
  return { ok: true, value: { ...next, state: deriveState(next), revision: task.revision + 1, updatedAt: now } };
}
export function reuseCompletedAsrChunks(task: AsrTask, priorChunks: readonly AsrChunk[], now: number): { task: AsrTask; reused: number } {
  const byReuse = new Map<string, AsrChunk>();
  for (const p of priorChunks) if (p.state === 'done' && p.result) byReuse.set(p.reuseKey, p);
  let reused = 0;
  const chunks = task.chunks.map((c) => {
    if (c.state !== 'pending') return c;
    const prior = byReuse.get(c.reuseKey);
    if (!prior || !prior.result || !prior.completedRange) return c;
    reused++;
    return { ...c, state: 'done' as const, attempts: 0, result: prior.result, completedRange: { ...prior.completedRange }, ...(prior.completedAt !== undefined ? { completedAt: prior.completedAt } : {}) };
  });
  if (!reused) return { task, reused: 0 };
  const next = { ...task, chunks };
  return { task: { ...next, state: deriveState(next), revision: task.revision + 1, updatedAt: now }, reused };
}
export function invalidateAsrChunksForRange(task: AsrTask, range: AsrMediaRange, now: number): Result<AsrTask> {
  let changed = false;
  const chunks = task.chunks.map((c) => {
    const overlaps = c.assetId === range.assetId && c.mediaEndMs > range.startMs && c.mediaStartMs < range.endMs;
    if (!overlaps) return c;
    changed = true;
    const { result: _r, completedRange: _cr, completedAt: _ca, errorCode: _e, startedAt: _sa, ...rest } = c; void _r; void _cr; void _ca; void _e; void _sa;
    return { ...rest, state: 'pending' as const };
  });
  if (!changed) return { ok: true, value: task };
  const next = { ...task, chunks };
  return { ok: true, value: { ...next, state: deriveState(next), revision: task.revision + 1, updatedAt: now } };
}

// ---------------------------------------------------------------------------
// Merging chunk results with overlap de-duplication (segment-level timing only)
// ---------------------------------------------------------------------------
export type MergedAsrSegment = Readonly<{
  assetId: string;
  assetVersion?: string;
  startMs: number;
  endMs: number;
  text: string;
  timingGranularity: 'segment' | 'word' | 'none';
  chunkIds: readonly string[];
  serviceId?: string;
  serviceVersion?: string;
  providerId?: string;
  modelId?: string;
  language?: string;
}>;
function normalizeTextForDedup(text: string): string {
  return text.toLowerCase().replace(/[\s\u3000.,!?;:，。！？；：、"'“”‘’()[\]{}]/g, '');
}
export function mergeAsrChunkResults(chunks: readonly AsrChunk[]): readonly MergedAsrSegment[] {
  const done = chunks.filter((c) => c.state === 'done' && c.result).sort((a, b) => a.assetId.localeCompare(b.assetId) || a.mediaStartMs - b.mediaStartMs || a.index - b.index);
  const out: MergedAsrSegment[] = [];
  let lastText = '';
  const lastEndByAsset = new Map<string, number>();
  for (const c of done) {
    const res = c.result!;
    let raw = res.segments;
    if (!raw.length && res.transcript.trim()) raw = [{ startMs: 0, endMs: Math.max(1, c.mediaEndMs - c.mediaStartMs), text: res.transcript, timingGranularity: 'segment' }];
    for (const s of raw) {
      if (!Number.isFinite(s.startMs) || !Number.isFinite(s.endMs) || s.endMs <= s.startMs) continue;
      const text = s.text.trim();
      if (!text) continue;
      const absStart = c.mediaStartMs + Math.max(0, s.startMs);
      const absEnd = Math.min(c.mediaEndMs, c.mediaStartMs + s.endMs);
      const startMs = Math.max(c.coreStartMs, absStart);
      const endMs = Math.min(c.coreEndMs, absEnd);
      if (endMs <= startMs) continue;
      const norm = normalizeTextForDedup(text);
      const lastEnd = lastEndByAsset.get(c.assetId) ?? -Infinity;
      if (norm && norm === lastText && startMs - lastEnd <= Math.max(c.overlapMs, 750)) {
        const prev = out[out.length - 1];
        if (prev && prev.assetId === c.assetId) {
          // Keep one copy, extend boundary if the duplicate covers the same words.
          out[out.length - 1] = { ...prev, endMs: Math.max(prev.endMs, endMs), chunkIds: [...new Set([...prev.chunkIds, c.id])] };
          lastEndByAsset.set(c.assetId, Math.max(prev.endMs, endMs));
          continue;
        }
      }
      const seg: MergedAsrSegment = {
        assetId: c.assetId,
        ...(c.assetVersion !== undefined ? { assetVersion: c.assetVersion } : {}),
        startMs, endMs, text,
        timingGranularity: res.providerId || res.serviceId ? (s.timingGranularity ?? 'segment') : s.timingGranularity ?? 'segment',
        chunkIds: [c.id],
        ...(res.serviceId ? { serviceId: res.serviceId } : {}),
        ...(res.serviceVersion ? { serviceVersion: res.serviceVersion } : {}),
        ...(res.providerId ? { providerId: res.providerId } : {}),
        ...(res.modelId ? { modelId: res.modelId } : {}),
        ...(res.language ? { language: res.language } : {}),
      };
      out.push(seg);
      lastText = norm;
      lastEndByAsset.set(c.assetId, endMs);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Local energy/silence VAD interface (not a semantic VAD model)
// ---------------------------------------------------------------------------
export interface VoiceActivityDetector {
  readonly id: string;
  readonly semanticModel: false;
  detect(samples: Float32Array, sampleRate: number, options?: EnergyVadOptions): VoiceActivityResult;
}
export type EnergyVadOptions = Readonly<{
  frameMs?: number;
  thresholdDb?: number;
  minSpeechMs?: number;
  minSilenceMs?: number;
  paddingMs?: number;
}>;
export type VoiceActivityResult = Readonly<{
  method: 'energy_silence_v1';
  semanticVad: false;
  modelUsed: false;
  totalMs: number;
  silent: boolean;
  segments: readonly Readonly<{ startMs: number; endMs: number; peakDb: number; meanDb: number }>[];
}>;
export const energySilenceVad: VoiceActivityDetector = Object.freeze({
  id: 'energy_silence_v1',
  semanticModel: false as const,
  detect(samples: Float32Array, sampleRate: number, options: EnergyVadOptions = {}): VoiceActivityResult {
    const frameMs = Math.max(10, Math.min(100, options.frameMs ?? 30));
    const thresholdDb = options.thresholdDb ?? -45;
    const minSpeechMs = Math.max(0, options.minSpeechMs ?? 150);
    const minSilenceMs = Math.max(0, options.minSilenceMs ?? 200);
    const paddingMs = Math.max(0, options.paddingMs ?? 50);
    if (!Number.isFinite(sampleRate) || sampleRate <= 0 || samples.length === 0) {
      return { method: 'energy_silence_v1', semanticVad: false, modelUsed: false, totalMs: 0, silent: true, segments: [] };
    }
    const frameSamples = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
    const totalMs = Math.round((samples.length / sampleRate) * 1000);
    const frames: Array<{ startMs: number; endMs: number; db: number }> = [];
    for (let off = 0; off < samples.length; off += frameSamples) {
      const end = Math.min(samples.length, off + frameSamples);
      let sum = 0;
      for (let i = off; i < end; i++) sum += samples[i]! * samples[i]!;
      const rms = Math.sqrt(sum / Math.max(1, end - off));
      const db = rms <= 1e-9 ? -120 : 20 * Math.log10(rms);
      frames.push({ startMs: Math.round((off / sampleRate) * 1000), endMs: Math.round((end / sampleRate) * 1000), db });
    }
    // Bounded linear scan: merge active frames separated by less than minSilenceMs.
    const raw: Array<{ startMs: number; endMs: number; peakDb: number; sumDb: number; n: number }> = [];
    let active: { startMs: number; endMs: number; peakDb: number; sumDb: number; n: number } | undefined;
    let silenceGap = 0;
    for (const f of frames) {
      if (f.db >= thresholdDb) {
        if (!active) active = { startMs: f.startMs, endMs: f.endMs, peakDb: f.db, sumDb: f.db, n: 1 };
        else { active.endMs = f.endMs; active.peakDb = Math.max(active.peakDb, f.db); active.sumDb += f.db; active.n++; }
        silenceGap = 0;
      } else if (active) {
        silenceGap += f.endMs - f.startMs;
        if (silenceGap >= minSilenceMs) {
          raw.push(active);
          active = undefined;
          silenceGap = 0;
        }
      }
    }
    if (active) raw.push(active);
    const segments = [];
    for (const r of raw) {
      if (r.endMs - r.startMs < minSpeechMs) continue;
      const startMs = Math.max(0, r.startMs - paddingMs);
      const endMs = Math.min(totalMs, r.endMs + paddingMs);
      segments.push({ startMs, endMs, peakDb: Number(r.peakDb.toFixed(1)), meanDb: Number((r.sumDb / Math.max(1, r.n)).toFixed(1)) });
    }
    return { method: 'energy_silence_v1', semanticVad: false, modelUsed: false, totalMs, silent: segments.length === 0, segments };
  },
});

export function estimateAsrTaskCost(
  service: AsrServiceBinding,
  input: Readonly<{ audioMs: number; requestCount: number; bytes?: number }>,
): Readonly<{ known: boolean; amountMinor?: number; display: 'free' | 'free_quota' | 'metered' | 'unknown'; reason?: string }> {
  const cost = service.cost;
  if (!cost || cost.kind === 'free') return { known: true, amountMinor: 0, display: 'free' };
  if (cost.kind === 'free_quota') return { known: true, amountMinor: 0, display: 'free_quota' };
  if (cost.kind === 'unknown') return { known: false, display: 'unknown', reason: 'provider_cost_unknown' };
  const unit = cost.unit ?? 'request';
  const price = cost.unitPriceMinor ?? 0;
  let qty: number | undefined;
  if (unit === 'audio_ms') qty = Math.max(0, Math.round(input.audioMs));
  else if (unit === 'request') qty = Math.max(0, input.requestCount);
  else if (unit === 'byte') qty = input.bytes;
  if (qty === undefined || !Number.isSafeInteger(qty)) return { known: false, display: 'metered', reason: 'missing_quantity' };
  const amount = qty * price;
  if (!Number.isSafeInteger(amount)) return { known: false, display: 'metered', reason: 'amount_out_of_range' };
  return { known: true, amountMinor: amount, display: 'metered' };
}

// ---------------------------------------------------------------------------
// Transcript documents, provenance, editing, review and undo
// ---------------------------------------------------------------------------
function cloneSegments(segments: readonly TranscriptSegment[]): TranscriptSegment[] {
  return segments.map((s) => ({ ...s, media: s.media.map((m) => ({ ...m, ...(m.chunkIds ? { chunkIds: [...m.chunkIds] } : {}) })), provenance: { ...s.provenance, ...(s.provenance.chunkIds ? { chunkIds: [...s.provenance.chunkIds] } : {}) } }));
}
const MAX_UNDO = 20;
function withUndo(doc: TranscriptDocument, label: string, at: number): TranscriptUndoEntryList {
  const entry = { label, at, segments: cloneSegments(doc.segments) };
  const stack = [...(doc.undoStack ?? []), entry].slice(-MAX_UNDO);
  return stack;
}
type TranscriptUndoEntryList = NonNullable<TranscriptDocument['undoStack']>;
function bumpDoc(doc: TranscriptDocument, changes: Partial<TranscriptDocument>, now: number): TranscriptDocument {
  return { ...doc, ...changes, revision: doc.revision + 1, updatedAt: now };
}

export function createTranscriptFromAsr(input: Readonly<{
  id: string;
  bookId: string;
  language?: string;
  chunks: readonly AsrChunk[];
  createdAt: number;
  service?: AsrServiceBinding;
}>): TranscriptDocument {
  const merged = mergeAsrChunkResults(input.chunks);
  const segments: TranscriptSegment[] = merged.map((s, i) => {
    const chunkIdList = [...s.chunkIds];
    return {
      id: `${input.id}:seg-${i + 1}`,
      text: s.text,
      media: [{ assetId: s.assetId, ...(s.assetVersion !== undefined ? { assetVersion: s.assetVersion } : {}), startMs: s.startMs, endMs: s.endMs, chunkIds: chunkIdList }],
      source: 'asr',
      provenance: {
        origin: 'asr',
        chunkIds: chunkIdList,
        ...(s.serviceId !== undefined ? { serviceId: s.serviceId } : input.service ? { serviceId: input.service.serviceId } : {}),
        ...(s.serviceVersion !== undefined ? { serviceVersion: s.serviceVersion } : input.service ? { serviceVersion: input.service.serviceVersion } : {}),
        ...(s.providerId !== undefined ? { providerId: s.providerId } : input.service ? { providerId: input.service.providerId } : {}),
        ...(s.modelId !== undefined ? { modelId: s.modelId } : input.service?.modelId ? { modelId: input.service.modelId } : {}),
        ...(s.language ?? input.language ? { language: s.language ?? input.language } : {}),
        createdAt: input.createdAt,
      },
      timingTrust: 'asr_inferred',
      timingGranularity: s.timingGranularity === 'segment' ? 'segment' : 'segment',
      reviewStatus: 'pending',
      userConfirmed: false,
      manualEdit: false,
    };
  });
  return {
    schemaVersion: 1,
    id: input.id,
    bookId: input.bookId,
    ...(input.language !== undefined ? { language: input.language } : {}),
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    revision: 1,
    sourceKind: 'asr',
    segments,
    originalSegments: cloneSegments(segments),
    undoStack: [],
    ...ASR_TRUST_INVARIANT,
  };
}

export function createTranscriptFromSubtitle(input: Readonly<{
  id: string;
  bookId: string;
  assetId?: string;
  assetVersion?: string;
  language?: string;
  track: SubtitleTrackLike;
  createdAt: number;
}>): TranscriptDocument {
  const segments: TranscriptSegment[] = input.track.cues.map((c, i) => {
    const startMs = Math.max(0, c.startMs + input.track.offsetMs);
    const endMs = Math.max(startMs, c.endMs + input.track.offsetMs);
    const confirmed = c.status === 'confirmed';
    return {
      id: `${input.id}:cue-${i + 1}`,
      text: c.text,
      media: [{ ...(input.assetId !== undefined ? { assetId: input.assetId } : { assetId: '' }), ...(input.assetVersion !== undefined ? { assetVersion: input.assetVersion } : {}), startMs, endMs }],
      source: 'subtitle_import',
      provenance: { origin: 'subtitle_import', ...(input.language ? { language: input.language } : {}), createdAt: input.createdAt, note: c.status },
      timingTrust: 'subtitle_timing',
      timingGranularity: 'cue',
      reviewStatus: confirmed ? 'confirmed' : 'pending',
      userConfirmed: confirmed,
      manualEdit: false,
    };
  });
  return {
    schemaVersion: 1,
    id: input.id,
    bookId: input.bookId,
    ...(input.language !== undefined ? { language: input.language } : {}),
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    revision: 1,
    sourceKind: 'subtitle_import',
    segments,
    originalSegments: cloneSegments(segments),
    undoStack: [],
    ...ASR_TRUST_INVARIANT,
  };
}

export function editTranscriptSegmentText(doc: TranscriptDocument, segmentId: string, text: string, now: number): Result<TranscriptDocument> {
  const idx = doc.segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return fail('SEGMENT_NOT_FOUND');
  const trimmed = text.trim();
  if (!trimmed) return fail('EMPTY_SEGMENT_TEXT');
  const old = doc.segments[idx]!;
  const updated: TranscriptSegment = {
    ...old,
    text: trimmed,
    source: 'user_correction',
    manualEdit: true,
    provenance: { ...old.provenance, origin: 'user_correction', createdAt: now, revisedFromSegmentId: old.id, note: old.provenance.note ?? 'manual_edit' },
  };
  const segments = doc.segments.map((s, i) => (i === idx ? updated : s));
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndo(doc, 'edit-text', now), sourceKind: doc.sourceKind === 'asr' ? 'asr_revision' : doc.sourceKind }, now) };
}
export function confirmTranscriptSegment(doc: TranscriptDocument, segmentId: string, now: number): Result<TranscriptDocument> {
  const idx = doc.segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return fail('SEGMENT_NOT_FOUND');
  const segments = doc.segments.map((s, i) => (i === idx ? { ...s, reviewStatus: 'confirmed' as const, userConfirmed: true, needsReview: false } : s));
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndo(doc, 'confirm', now) }, now) };
}
export function markTranscriptSegmentNeedsReview(doc: TranscriptDocument, segmentId: string, now: number): Result<TranscriptDocument> {
  const idx = doc.segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return fail('SEGMENT_NOT_FOUND');
  const segments = doc.segments.map((s, i) => (i === idx ? { ...s, reviewStatus: 'needs_review' as const, needsReview: true, userConfirmed: false } : s));
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndo(doc, 'needs-review', now) }, now) };
}
export function nextTranscriptSegmentId(doc: TranscriptDocument, kind: string, existingCount: number, id?: string): string {
  return id ?? `${doc.id}:${kind}-${doc.revision + 1}-${existingCount + 1}`;
}

function unionAnchors(anchors: readonly AsrMediaAnchor[]): readonly AsrMediaAnchor[] {
  const map = new Map<string, AsrMediaAnchor>();
  for (const a of anchors) {
    const key = `${a.assetId}|${a.assetVersion ?? ''}|${a.startMs}|${a.endMs}`;
    const prev = map.get(key);
    if (!prev) map.set(key, { ...a, ...(a.chunkIds ? { chunkIds: [...new Set(a.chunkIds)] } : {}) });
    else if (a.chunkIds?.length) map.set(key, { ...prev, chunkIds: [...new Set([...(prev.chunkIds ?? []), ...a.chunkIds])] });
  }
  return [...map.values()].sort((a, b) => a.assetId.localeCompare(b.assetId) || a.startMs - b.startMs || a.endMs - b.endMs);
}
const isChineseText = (s: string) => /[\u3400-\u9fff]/.test(s);
export function splitTranscriptSegment(doc: TranscriptDocument, segmentId: string, charIndex: number, now: number, manualTimeMs?: number, newIds?: readonly [string, string]): Result<TranscriptDocument> {
  const idx = doc.segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return fail('SEGMENT_NOT_FOUND');
  const seg = doc.segments[idx]!;
  if (!Number.isInteger(charIndex) || charIndex <= 0 || charIndex >= seg.text.length) return fail('INVALID_SPLIT_OFFSET');
  const leftText = seg.text.slice(0, charIndex).trim();
  const rightText = seg.text.slice(charIndex).trim();
  if (!leftText || !rightText) return fail('EMPTY_SEGMENT_TEXT');
  let leftMedia = seg.media;
  let rightMedia = seg.media;
  let leftTrust: TranscriptTimingTrust = seg.timingTrust;
  let rightTrust: TranscriptTimingTrust = seg.timingTrust;
  let leftGran: TranscriptSegment['timingGranularity'] = 'shared';
  let rightGran: TranscriptSegment['timingGranularity'] = 'shared';
  if (manualTimeMs !== undefined && Number.isFinite(manualTimeMs) && seg.media.length === 1) {
    const m = seg.media[0]!;
    if (manualTimeMs > m.startMs && manualTimeMs < m.endMs) {
      leftMedia = [{ ...m, startMs: m.startMs, endMs: manualTimeMs }];
      rightMedia = [{ ...m, startMs: manualTimeMs, endMs: m.endMs }];
      leftTrust = 'manual_confirmed'; rightTrust = 'manual_confirmed';
      leftGran = 'manual'; rightGran = 'manual';
    } else return fail('MANUAL_SPLIT_TIME_OUT_OF_RANGE');
  }
  const idA = newIds?.[0] ?? `${doc.id}:split-${doc.revision + 1}-${idx + 1}a`;
  const idB = newIds?.[1] ?? `${doc.id}:split-${doc.revision + 1}-${idx + 1}b`;
  const baseProv = { ...seg.provenance, origin: 'user_correction' as const, createdAt: now, note: 'split' as const };
  const left: TranscriptSegment = { ...seg, id: idA, text: leftText, media: leftMedia.map((m) => ({ ...m })), source: 'user_correction', provenance: baseProv, timingTrust: leftTrust, timingGranularity: leftGran, reviewStatus: 'pending', userConfirmed: false, manualEdit: true };
  const right: TranscriptSegment = { ...seg, id: idB, text: rightText, media: rightMedia.map((m) => ({ ...m })), source: 'user_correction', provenance: baseProv, timingTrust: rightTrust, timingGranularity: rightGran, reviewStatus: 'pending', userConfirmed: false, manualEdit: true };
  const segments = [...doc.segments.slice(0, idx), left, right, ...doc.segments.slice(idx + 1)];
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndo(doc, 'split', now), sourceKind: 'user_correction' }, now) };
}
export function mergeTranscriptSegments(doc: TranscriptDocument, segmentIds: readonly string[], now: number): Result<TranscriptDocument> {
  const unique = [...new Set(segmentIds)];
  if (unique.length < 2) return fail('MERGE_REQUIRES_TWO_SEGMENTS');
  const picked = doc.segments
    .map((s, i) => ({ s, i }))
    .filter((x) => unique.includes(x.s.id))
    .sort((a, b) => a.i - b.i);
  if (picked.length !== unique.length) return fail('SEGMENT_NOT_FOUND');
  const firstIndex = picked[0]!.i;
  const joined = picked.map((x) => x.s.text).reduce((acc, t) => {
    if (!acc) return t;
    const cjk = isChineseText(acc.slice(-1)) && isChineseText(t.slice(0, 1));
    return acc + (cjk ? '' : ' ') + t;
  }, '');
  const media = unionAnchors(picked.flatMap((x) => x.s.media));
  const provs = picked.map((x) => x.s.provenance);
  const chunkIds = [...new Set(provs.flatMap((p) => p.chunkIds ?? []))];
  const allManualTiming = picked.every((x) => x.s.timingTrust === 'manual_confirmed');
  const allSubtitle = picked.every((x) => x.s.timingTrust === 'subtitle_timing');
  const timingTrust: TranscriptTimingTrust = allManualTiming ? 'manual_confirmed' : allSubtitle ? 'subtitle_timing' : picked.some((x) => x.s.timingTrust === 'asr_inferred') ? 'asr_inferred' : 'unverified';
  const merged: TranscriptSegment = {
    id: `${doc.id}:merge-${doc.revision + 1}-${firstIndex + 1}`,
    text: joined,
    media,
    source: 'user_correction',
    provenance: {
      origin: 'user_correction',
      ...(chunkIds.length ? { chunkIds } : {}),
      ...(provs.find((p) => p.serviceId)?.serviceId ? { serviceId: provs.find((p) => p.serviceId)!.serviceId } : {}),
      ...(provs.find((p) => p.modelId)?.modelId ? { modelId: provs.find((p) => p.modelId)!.modelId } : {}),
      ...(provs.find((p) => p.language)?.language ? { language: provs.find((p) => p.language)!.language } : {}),
      createdAt: now,
      note: 'merged',
    },
    timingTrust,
    timingGranularity: 'shared',
    reviewStatus: 'pending',
    userConfirmed: false,
    manualEdit: true,
  };
  const pickedIds = new Set(unique);
  const segments: TranscriptSegment[] = [];
  for (let i = 0; i < doc.segments.length; i++) {
    if (i === firstIndex) segments.push(merged);
    if (!pickedIds.has(doc.segments[i]!.id)) segments.push(doc.segments[i]!);
  }
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndo(doc, 'merge', now), sourceKind: 'user_correction' }, now) };
}
export function adjustTranscriptSegmentTiming(doc: TranscriptDocument, segmentId: string, startMs: number, endMs: number, now: number, anchorIndex = 0): Result<TranscriptDocument> {
  if (!isFiniteNonNeg(startMs) || !isFiniteNonNeg(endMs) || endMs <= startMs) return fail('INVALID_SEGMENT_TIME');
  const idx = doc.segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return fail('SEGMENT_NOT_FOUND');
  const seg = doc.segments[idx]!;
  if (anchorIndex < 0 || anchorIndex >= seg.media.length) return fail('MEDIA_ANCHOR_NOT_FOUND');
  const anchor = seg.media[anchorIndex]!;
  const updated: TranscriptSegment = {
    ...seg,
    media: seg.media.map((m, i) => (i === anchorIndex ? { ...m, startMs, endMs } : m)),
    source: 'user_correction',
    timingTrust: 'manual_confirmed',
    timingGranularity: 'manual',
    manualEdit: true,
    provenance: { ...seg.provenance, origin: 'user_correction', createdAt: now, note: 'timing_adjusted' },
  };
  void anchor;
  const segments = doc.segments.map((s, i) => (i === idx ? updated : s));
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndo(doc, 'adjust-time', now), sourceKind: 'user_correction' }, now) };
}
export function undoTranscriptEdit(doc: TranscriptDocument, now: number): Result<TranscriptDocument> {
  const stack = doc.undoStack ?? [];
  if (!stack.length) return fail('NOTHING_TO_UNDO');
  const last = stack[stack.length - 1]!;
  const segments = cloneSegments(last.segments);
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: stack.slice(0, -1) }, now) };
}
export function restoreOriginalTranscript(doc: TranscriptDocument, now: number): Result<TranscriptDocument> {
  const segments = cloneSegments(doc.originalSegments);
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndo(doc, 'restore-original', now), sourceKind: doc.originalSegments.every((s) => s.source === 'subtitle_import') ? 'subtitle_import' : 'asr' }, now) };
}

export type ReRecognizeMode = 'keep_existing' | 'replace_pending_unconfirmed' | 'compare_only';
function anchorsOverlapScope(seg: TranscriptSegment, scope: AsrMediaRange): boolean {
  return seg.media.some((m) => m.assetId === scope.assetId && m.endMs > scope.startMs && m.startMs < scope.endMs);
}
function isProtectedSegment(seg: TranscriptSegment): boolean {
  return seg.userConfirmed || seg.manualEdit || seg.reviewStatus === 'confirmed' || seg.timingTrust === 'manual_confirmed' || seg.source === 'subtitle_import' || seg.provenance.origin === 'subtitle_import';
}
export function compareTranscriptCandidate(
  doc: TranscriptDocument,
  candidate: readonly TranscriptSegment[],
  scope: AsrMediaRange,
): Readonly<{ preservedSegmentIds: readonly string[]; replaceableSegmentIds: readonly string[]; candidateSegmentIds: readonly string[] }> {
  const existing = doc.segments.filter((s) => anchorsOverlapScope(s, scope));
  const preserved = existing.filter(isProtectedSegment).map((s) => s.id);
  const replaceable = existing.filter((s) => !isProtectedSegment(s)).map((s) => s.id);
  const cand = candidate.filter((s) => s.media.some((m) => m.assetId === scope.assetId && m.endMs > scope.startMs && m.startMs < scope.endMs)).map((s) => s.id);
  return { preservedSegmentIds: preserved, replaceableSegmentIds: replaceable, candidateSegmentIds: cand };
}
export function applyReRecognizedTranscript(
  doc: TranscriptDocument,
  candidate: readonly TranscriptSegment[],
  scope: AsrMediaRange,
  mode: ReRecognizeMode,
  now: number,
): Result<TranscriptDocument> {
  if (mode === 'keep_existing') return { ok: false, error: { code: 'CANDIDATE_NOT_APPLIED' } };
  // Never auto-overwrite confirmed/user-corrected/subtitle-original segments; compare mode leaves doc unchanged.
  if (mode === 'compare_only') return { ok: true, value: doc };
  const candInScope = candidate.filter((s) => s.media.some((m) => m.assetId === scope.assetId && m.endMs > scope.startMs && m.startMs < scope.endMs));
  if (!candInScope.length) return fail('EMPTY_CANDIDATE');
  const kept: TranscriptSegment[] = [];
  const removed: string[] = [];
  for (const s of doc.segments) {
    if (anchorsOverlapScope(s, scope) && !isProtectedSegment(s)) { removed.push(s.id); continue; }
    kept.push(s);
  }
  // Insert new candidate segments after the last segment before the scope by media start order.
  const normalizedCandidate = candInScope.map((s, i) => ({
    ...s,
    id: s.id && !doc.segments.some((x) => x.id === s.id) ? s.id : `${doc.id}:re-${doc.revision + 1}-${i + 1}`,
    source: 'asr_revision' as const,
    provenance: { ...s.provenance, origin: 'asr' as const, createdAt: now, note: 'rerecognized' as const },
    reviewStatus: 'pending' as const,
    userConfirmed: false,
    manualEdit: false,
    media: s.media.map((m) => ({ ...m })),
  }));
  const anchorStart = (s: TranscriptSegment) => s.media[0]?.startMs ?? Number.MAX_SAFE_INTEGER;
  const anchorAsset = (s: TranscriptSegment) => s.media[0]?.assetId ?? '';
  const combined = [...kept, ...normalizedCandidate].sort((a, b) => anchorAsset(a).localeCompare(anchorAsset(b)) || anchorStart(a) - anchorStart(b));
  void removed;
  return { ok: true, value: bumpDoc(doc, { segments: combined, undoStack: withUndo(doc, 'rerecognized', now), sourceKind: 'mixed' }, now) };
}
export function candidateTranscriptSegmentsFromChunks(input: Readonly<{
  docId: string;
  chunks: readonly AsrChunk[];
  now: number;
  service?: AsrServiceBinding;
}>): readonly TranscriptSegment[] {
  const draft = createTranscriptFromAsr({ id: input.docId, bookId: 'candidate', chunks: input.chunks, createdAt: input.now, ...(input.service ? { service: input.service } : {}) });
  return draft.segments;
}

export function transcriptMediaAnchors(segments: readonly TranscriptSegment[]): readonly AsrMediaAnchor[] {
  return unionAnchors(segments.flatMap((s) => s.media));
}
/** Compute uncovered media gaps within a range (background audio/subtitle gaps remain explicit). */
export function transcriptMediaGaps(doc: TranscriptDocument, range: AsrMediaRange): readonly TranscriptMediaGap[] {
  const covered: AsrMediaRange[] = [];
  for (const s of doc.segments) for (const m of s.media) {
    if (m.assetId !== range.assetId) continue;
    const startMs = Math.max(range.startMs, m.startMs);
    const endMs = Math.min(range.endMs, m.endMs);
    if (endMs > startMs) covered.push({ assetId: m.assetId, startMs, endMs });
  }
  return subtractMediaRanges(range, covered).map((r) => ({ assetId: r.assetId, startMs: r.startMs, endMs: r.endMs }));
}
export function transcriptSegmentTarget(seg: TranscriptSegment): AsrMediaAnchor | undefined {
  return [...seg.media].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)[0];
}

export function transcriptStats(doc: TranscriptDocument): Readonly<{ segments: number; confirmed: number; pending: number; needsReview: number; manualEdits: number; asrTiming: number; manualTiming: number; subtitleTiming: number; multiAnchor: number; overlappingMedia: number }> {
  let confirmed = 0, pending = 0, needsReview = 0, manualEdits = 0, asrTiming = 0, manualTiming = 0, subtitleTiming = 0, multiAnchor = 0;
  for (const s of doc.segments) {
    if (s.reviewStatus === 'confirmed') confirmed++;
    else if (s.reviewStatus === 'needs_review') needsReview++;
    else pending++;
    if (s.manualEdit) manualEdits++;
    if (s.timingTrust === 'asr_inferred') asrTiming++;
    else if (s.timingTrust === 'manual_confirmed') manualTiming++;
    else if (s.timingTrust === 'subtitle_timing') subtitleTiming++;
    if (s.media.length > 1) multiAnchor++;
  }
  let overlappingMedia = 0;
  const anchors = transcriptMediaAnchors(doc.segments);
  for (let i = 0; i < anchors.length; i++) for (let j = i + 1; j < anchors.length; j++) {
    const a = anchors[i]!, b = anchors[j]!;
    if (a.assetId === b.assetId && a.startMs < b.endMs && b.startMs < a.endMs) overlappingMedia++;
  }
  return { segments: doc.segments.length, confirmed, pending, needsReview, manualEdits, asrTiming, manualTiming, subtitleTiming, multiAnchor, overlappingMedia };
}

export function timelineFromAsrSegments(segments: readonly AsrTimedSegment[], offsetMs: number): readonly AsrTimedSegment[] {
  return segments.map((s) => ({ ...s, startMs: offsetMs + s.startMs, endMs: offsetMs + s.endMs }));
}

export function isValidAsrSegment(s: AsrTimedSegment): boolean {
  return isFiniteNonNeg(s.startMs) && isFiniteNonNeg(s.endMs) && s.endMs > s.startMs && typeof s.text === 'string';
}
export type { AsrChunkResult, AsrChunkState, TranscriptSourceKind };
