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
  AsrTaskIntent,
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
  /** Stable range identity when available (audio chapter range id). */
  id?: string;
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
  bookId?: string;
  structureRevision?: number;
  /** Execution intent: force_rerecognize/compare_candidate never reuse prior chunk results. */
  intent?: import('@glottoflux/contracts').AsrTaskIntent;
  operationId?: string;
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

export type AsrOrderFields = Readonly<{
  bookId?: string;
  structureRevision?: number;
  chapterId?: string;
  chapterOrder?: number;
  rangeId?: string;
  rangeOccurrence?: number;
  chunkOrder?: number;
  segmentOrder?: number;
}>;
function hasLogicalOrder(v: AsrOrderFields): boolean {
  return typeof v.chapterOrder === 'number' || typeof v.rangeOccurrence === 'number' || typeof v.chunkOrder === 'number' || typeof v.segmentOrder === 'number';
}
/** Compare stable logical book positions (never assetId lexical order). Returns 0 when metadata is absent or equal. */
export function compareAsrLogicalOrder(a: AsrOrderFields, b: AsrOrderFields): number {
  for (const k of ['chapterOrder', 'rangeOccurrence', 'chunkOrder', 'segmentOrder'] as const) {
    const av = a[k]; const bv = b[k];
    if (typeof av === 'number' && typeof bv === 'number' && av !== bv) return av - bv;
  }
  return 0;
}
export function compareAsrChunksForReading(a: AsrChunk, b: AsrChunk): number {
  if (hasLogicalOrder(a) && hasLogicalOrder(b)) {
    const c = compareAsrLogicalOrder(a, b);
    if (c !== 0) return c;
  }
  if (a.index !== b.index) return a.index - b.index;
  if (a.mediaStartMs !== b.mediaStartMs) return a.mediaStartMs - b.mediaStartMs;
  if (a.mediaEndMs !== b.mediaEndMs) return a.mediaEndMs - b.mediaEndMs;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
/**
 * R4-02 long-term transcript document order: logical book location + original media time.
 * Task-local chunkOrder/segmentOrder are execution/within-task order only and never reorder a document.
 */
export function compareTranscriptSegmentsForDocument(a: TranscriptSegment, b: TranscriptSegment): number {
  const ta = transcriptSegmentTarget(a);
  const tb = transcriptSegmentTarget(b);
  const aChapter = a.chapterOrder ?? ta?.chapterOrder;
  const bChapter = b.chapterOrder ?? tb?.chapterOrder;
  if (typeof aChapter === 'number' && typeof bChapter === 'number' && aChapter !== bChapter) return aChapter - bChapter;
  const aOcc = a.rangeOccurrence ?? ta?.rangeOccurrence;
  const bOcc = b.rangeOccurrence ?? tb?.rangeOccurrence;
  if (typeof aOcc === 'number' && typeof bOcc === 'number' && aOcc !== bOcc) return aOcc - bOcc;
  if (ta && tb) {
    if (ta.startMs !== tb.startMs) return ta.startMs - tb.startMs;
    if (ta.endMs !== tb.endMs) return ta.endMs - tb.endMs;
  }
  return 0;
}

type OrderedRangeEntry = Readonly<{
  range: AsrSourceRange;
  chapter: AsrChapterSource;
  chapterIndex: number;
  rangeIndex: number;
  chapterId?: string;
  chapterOrder: number;
  rangeId?: string;
  rangeOccurrence: number;
}>;
function orderedBookRanges(chapters: readonly AsrChapterSource[]): OrderedRangeEntry[] {
  const chapterEntries = chapters.map((chapter, chapterIndex) => ({
    chapter, chapterIndex,
    chapterOrder: typeof chapter.index === 'number' && Number.isFinite(chapter.index) ? chapter.index : chapterIndex,
  })).sort((a, b) => a.chapterOrder - b.chapterOrder || a.chapterIndex - b.chapterIndex);
  const out: OrderedRangeEntry[] = [];
  let rangeOccurrence = 0;
  for (const ce of chapterEntries) {
    for (let ri = 0; ri < ce.chapter.ranges.length; ri++) {
      const range = ce.chapter.ranges[ri]!;
      out.push({
        range, chapter: ce.chapter, chapterIndex: ce.chapterIndex, rangeIndex: ri,
        ...(ce.chapter.id !== undefined ? { chapterId: ce.chapter.id } : {}),
        chapterOrder: ce.chapterOrder,
        ...(range.id !== undefined ? { rangeId: range.id } : {}),
        rangeOccurrence: rangeOccurrence++,
      });
    }
  }
  return out;
}
function selectedOrderedRanges(chapters: readonly AsrChapterSource[], selection: AsrSelection): OrderedRangeEntry[] {
  const all = orderedBookRanges(chapters);
  switch (selection.kind) {
    case 'whole_book':
    case 'missing_only':
      return all;
    case 'chapters': {
      const wanted = new Set(selection.chapterIndexes);
      return all.filter((e) => wanted.has(e.chapterIndex));
    }
    case 'current_chapter':
      return all.filter((e) => e.chapterIndex === selection.chapterIndex);
    case 'range': {
      const entry = all.find((e) => e.chapterIndex === selection.chapterIndex && e.rangeIndex === selection.rangeIndex);
      if (!entry) return [];
      const startMs = Math.max(entry.range.startMs, selection.startMs);
      const endMs = Math.min(entry.range.endMs, selection.endMs);
      return endMs > startMs ? [{ ...entry, range: { ...entry.range, startMs, endMs } }] : [];
    }
    case 'failed_only':
      return [];
  }
}

function physicalRangeKey(assetId: string, assetVersion: string | undefined, startMs: number, endMs: number): string {
  return [assetId, assetVersion ?? '', startMs, endMs].join('|');
}
function hasCoverageLocationIdentity(c: AsrMediaRange): boolean {
  return c.bookId !== undefined || c.structureRevision !== undefined || c.chapterId !== undefined || c.chapterOrder !== undefined || c.rangeId !== undefined || c.rangeOccurrence !== undefined;
}
/**
 * R4-01: coverage matches a specific logical book occurrence + language/service/model/asset version.
 * Physical media processing coverage and reusable inference results are separate concepts.
 * Legacy coverage without a full occurrence identity is conservative when the physical range is referenced more than once.
 */
function coverageMatchesEntry(
  c: AsrMediaRange,
  entry: OrderedRangeEntry,
  input: PlanAsrChunksInput,
  physicalCounts: ReadonlyMap<string, number>,
): boolean {
  const range = entry.range;
  if (c.assetId !== range.assetId) return false;
  if (c.assetVersion !== undefined && c.assetVersion !== (range.assetVersion ?? '')) return false;
  if (c.startMs >= range.endMs || c.endMs <= range.startMs) return false;
  if (c.bookId !== undefined && input.bookId !== undefined && c.bookId !== input.bookId) return false;
  if (c.structureRevision !== undefined && input.structureRevision !== undefined && c.structureRevision !== input.structureRevision) return false;
  if (c.language !== undefined && input.language !== undefined && c.language !== input.language) return false;
  if (c.serviceId !== undefined && c.serviceId !== input.service.serviceId) return false;
  if (c.modelId !== undefined && c.modelId !== input.service.modelId) return false;
  const key = physicalRangeKey(range.assetId, range.assetVersion, range.startMs, range.endMs);
  const occurrences = physicalCounts.get(key) ?? 0;
  if (!hasCoverageLocationIdentity(c)) {
    // Legacy coverage without logical location: safe only when the physical range has one logical occurrence.
    return occurrences <= 1;
  }
  if (c.chapterId !== undefined && entry.chapterId !== c.chapterId) return false;
  if (c.chapterOrder !== undefined && entry.chapterOrder !== c.chapterOrder) return false;
  if (c.rangeId !== undefined && entry.rangeId !== c.rangeId) return false;
  if (c.rangeOccurrence !== undefined && entry.rangeOccurrence !== c.rangeOccurrence) return false;
  // Without rangeOccurrence, duplicate physical references remain ambiguous unless uniquely referenced.
  if (c.rangeOccurrence === undefined && occurrences > 1) return false;
  // Logical location must identify this occurrence (not another chapter/range occurrence).
  if (c.rangeOccurrence !== undefined && c.chapterOrder !== undefined && entry.chapterOrder !== c.chapterOrder) return false;
  return true;
}

export function planAsrChunks(input: PlanAsrChunksInput): Result<readonly AsrChunk[]> {
  const policy = normalizeAsrChunkPolicy(input.policy);
  if (!policy.ok) return policy;
  const pol = policy.value;
  const intent = input.intent ?? 'reuse_existing';
  const allowReuse = intent !== 'force_rerecognize' && intent !== 'compare_candidate';
  if (input.selection.kind === 'failed_only') {
    const failed = [...(input.failedChunks ?? [])].filter((c) => c.state === 'failed').sort(compareAsrChunksForReading);
    const clean: AsrChunk[] = failed.map((c, i) => ({
      id: c.id, index: i, assetId: c.assetId, ...(c.assetVersion !== undefined ? { assetVersion: c.assetVersion } : {}),
      ...(c.bookId !== undefined ? { bookId: c.bookId } : {}),
      ...(c.structureRevision !== undefined ? { structureRevision: c.structureRevision } : {}),
      ...(c.chapterId !== undefined ? { chapterId: c.chapterId } : {}),
      ...(c.chapterOrder !== undefined ? { chapterOrder: c.chapterOrder } : {}),
      ...(c.rangeId !== undefined ? { rangeId: c.rangeId } : {}),
      ...(c.rangeOccurrence !== undefined ? { rangeOccurrence: c.rangeOccurrence } : {}),
      ...(c.chunkOrder !== undefined ? { chunkOrder: c.chunkOrder } : {}),
      mediaStartMs: c.mediaStartMs, mediaEndMs: c.mediaEndMs, coreStartMs: c.coreStartMs, coreEndMs: c.coreEndMs,
      overlapMs: c.overlapMs, ...(c.contextMs !== undefined ? { contextMs: c.contextMs } : {}),
      chunkFingerprint: c.chunkFingerprint, reuseKey: asrChunkReuseKey({ chunkFingerprint: c.chunkFingerprint, ...(input.language !== undefined ? { language: input.language } : {}), service: input.service }), state: 'pending', attempts: c.attempts,
    }));
    return clean.length ? { ok: true, value: clean } : fail('NO_FAILED_RANGES');
  }
  const coveredInput = input.selection.kind === 'missing_only' ? (input.coveredRanges ?? []) : [];
  const ordered = selectedOrderedRanges(input.chapters, input.selection);
  const physicalCounts = new Map<string, number>();
  if (input.selection.kind === 'missing_only') {
    for (const e of orderedBookRanges(input.chapters)) {
      const key = physicalRangeKey(e.range.assetId, e.range.assetVersion, e.range.startMs, e.range.endMs);
      physicalCounts.set(key, (physicalCounts.get(key) ?? 0) + 1);
    }
  }
  const ranges: Array<{ entry: OrderedRangeEntry; range: AsrMediaRange }> = [];
  for (const entry of ordered) {
    const r = entry.range;
    if (!r.assetId || !isFiniteNonNeg(r.startMs) || !isFiniteNonNeg(r.endMs) || r.endMs <= r.startMs) continue;
    const base: AsrMediaRange = { assetId: r.assetId, ...(r.assetVersion !== undefined ? { assetVersion: r.assetVersion } : {}), startMs: Math.min(r.startMs, r.endMs), endMs: Math.max(r.startMs, r.endMs) };
    if (input.selection.kind === 'missing_only') {
      const matchingCovered = coveredInput.filter((c) => coverageMatchesEntry(c, entry, input, physicalCounts));
      for (const rest of subtractMediaRanges(base, matchingCovered)) ranges.push({ entry, range: rest });
    } else ranges.push({ entry, range: base });
  }
  if (!ranges.length) return fail(input.selection.kind === 'missing_only' ? 'NO_MISSING_RANGES' : 'NO_ASR_RANGES');
  // Reuse map from previous completed chunk results by reuse key (never for forced/compare re-recognition).
  const priorByReuse = new Map<string, AsrChunk>();
  const priorByFingerprint = new Map<string, AsrChunk>();
  if (allowReuse) {
    for (const pc of input.priorChunks ?? []) if (pc.state === 'done' && pc.result) priorByReuse.set(pc.reuseKey, pc);
    for (const pc of input.priorChunks ?? []) if (pc.state === 'done' && pc.result) priorByFingerprint.set(pc.chunkFingerprint, pc);
  }
  const hintsByAsset = new Map<string, number[]>();
  if (pol.snapToSilenceHints) {
    for (const h of input.silenceHints ?? []) {
      if (!hintsByAsset.has(h.assetId)) hintsByAsset.set(h.assetId, []);
      hintsByAsset.get(h.assetId)!.push(h.startMs, h.endMs);
    }
    for (const arr of hintsByAsset.values()) arr.sort((a, b) => a - b);
  }
  const chunks: AsrChunk[] = [];
  const minCut = Math.max(1000, Math.floor(pol.maxChunkMs / 4));
  const prefix = input.idPrefix ?? 'asr';
  const chunkOrdinalByOccurrence = new Map<number, number>();
  for (const { entry, range: r } of ranges) {
    let windowStart = r.startMs;
    let first = true;
    let prevCoreEnd = r.startMs;
    let guard = 0;
    const occ = entry.rangeOccurrence;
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
      const chunkOrder = chunkOrdinalByOccurrence.get(occ) ?? 0;
      chunkOrdinalByOccurrence.set(occ, chunkOrder + 1);
      const reuseKey = asrChunkReuseKey({ chunkFingerprint: fingerprint, ...(input.language !== undefined ? { language: input.language } : {}), service: input.service });
      const prior = allowReuse ? (priorByReuse.get(reuseKey) ?? (priorByFingerprint.get(fingerprint) && priorByFingerprint.get(fingerprint)!.reuseKey === reuseKey ? priorByFingerprint.get(fingerprint) : undefined)) : undefined;
      const id = `${prefix}-${chunks.length + 1}-${fingerprint}-c${entry.chapterOrder}-o${occ}-k${chunkOrder}`;
      const orderFields = {
        ...(input.bookId !== undefined ? { bookId: input.bookId } : {}),
        ...(input.structureRevision !== undefined ? { structureRevision: input.structureRevision } : {}),
        ...(entry.chapterId !== undefined ? { chapterId: entry.chapterId } : {}),
        chapterOrder: entry.chapterOrder,
        ...(entry.rangeId !== undefined ? { rangeId: entry.rangeId } : {}),
        rangeOccurrence: occ,
        chunkOrder,
      };
      if (prior?.result && prior.completedRange) {
        chunks.push({
          id, index: chunks.length, assetId: r.assetId, ...(r.assetVersion !== undefined ? { assetVersion: r.assetVersion } : {}),
          ...orderFields,
          mediaStartMs: windowStart, mediaEndMs: windowEnd, coreStartMs, coreEndMs, overlapMs: pol.overlapMs, ...(pol.contextMs ? { contextMs: pol.contextMs } : {}),
          chunkFingerprint: fingerprint, reuseKey, state: 'done', attempts: 0, result: prior.result, completedRange: prior.completedRange,
          ...(prior.completedAt !== undefined ? { completedAt: prior.completedAt } : {}),
        });
      } else {
        chunks.push({
          id, index: chunks.length, assetId: r.assetId, ...(r.assetVersion !== undefined ? { assetVersion: r.assetVersion } : {}),
          ...orderFields,
          mediaStartMs: windowStart, mediaEndMs: windowEnd, coreStartMs, coreEndMs, overlapMs: pol.overlapMs, ...(pol.contextMs ? { contextMs: pol.contextMs } : {}),
          chunkFingerprint: fingerprint, reuseKey, state: 'pending', attempts: 0,
        });
      }
      if (windowEnd >= r.endMs) break;
      prevCoreEnd = windowEnd;
      windowStart = Math.max(windowStart + 1, windowEnd - pol.overlapMs);
      first = false;
      if (windowEnd - rangeStartGuard(r) > 10_000_000) break;
    }
  }
  if (!chunks.length) return fail('NO_ASR_RANGES');
  return { ok: true, value: chunks };
}
function rangeStartGuard(r: AsrMediaRange): number {
  return r.startMs;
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
export type CreateAsrTaskInput = PlanAsrChunksInput & Readonly<{
  id: string; bookId: string; contentVersionId?: string; now: number;
  purpose?: 'transcribe' | 'rerecognize'; targetTranscriptId?: string;
  intent?: AsrTaskIntent; operationId?: string; structureRevision?: number;
}>;
export function createAsrTask(input: CreateAsrTaskInput): Result<AsrTask> {
  if (!input.id || !input.bookId) return fail('INVALID_TASK');
  const requestedIntent: AsrTaskIntent = input.intent ?? (input.purpose === 'rerecognize' ? 'compare_candidate' : 'reuse_existing');
  // Explicit re-recognition must always execute a fresh model call, never reuse prior results.
  const intent: AsrTaskIntent = input.purpose === 'rerecognize'
    ? (requestedIntent === 'compare_candidate' || requestedIntent === 'force_rerecognize' ? requestedIntent : 'force_rerecognize')
    : requestedIntent;
  const planned = planAsrChunks({ ...input, intent, bookId: input.bookId, ...(input.structureRevision !== undefined ? { structureRevision: input.structureRevision } : {}) });
  if (!planned.ok) return planned;
  const policy = normalizeAsrChunkPolicy(input.policy);
  if (!policy.ok) return policy;
  const state: AsrTaskState = planned.value.every((c) => c.state === 'done') ? 'complete' : 'queued';
  const operationId = input.operationId ?? (intent === 'force_rerecognize' || intent === 'compare_candidate' ? `${input.id}:${intent}` : input.id);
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
    ...(input.purpose === 'rerecognize' ? { purpose: 'rerecognize' as const } : { purpose: 'transcribe' as const }),
    ...(input.targetTranscriptId !== undefined ? { targetTranscriptId: input.targetTranscriptId } : {}),
    intent,
    operationId,
    ...(input.structureRevision !== undefined ? { structureRevision: input.structureRevision } : {}),
  };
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
  /** Stable logical book position (never assetId lexical order). */
  bookId?: string;
  structureRevision?: number;
  chapterId?: string;
  chapterOrder?: number;
  rangeId?: string;
  rangeOccurrence?: number;
  chunkOrder?: number;
  segmentOrder: number;
  /** Set when duplicate-likeness is ambiguous; both segments are preserved for human review. */
  needsReview?: boolean;
}>;
function normalizeTextForDedup(text: string): string {
  return text.toLowerCase().replace(/[\s\u3000.,!?;:，。！？；：、"'“”‘’()[\]{}]/g, '');
}
function chunkLogicalLocationKey(c: AsrChunk): string | undefined {
  const hasOrder = typeof c.chapterOrder === 'number' || typeof c.rangeOccurrence === 'number' || typeof c.chunkOrder === 'number';
  if (!hasOrder) return undefined;
  return [c.bookId ?? '', c.structureRevision ?? '', c.chapterId ?? '', c.chapterOrder ?? '', c.rangeId ?? '', c.rangeOccurrence ?? ''].join('|');
}
export function mergeAsrChunkResults(chunks: readonly AsrChunk[]): readonly MergedAsrSegment[] {
  const done = chunks.filter((c) => c.state === 'done' && c.result).sort(compareAsrChunksForReading);
  const chunkById = new Map<string, AsrChunk>();
  for (const c of done) chunkById.set(c.id, c);
  const out: MergedAsrSegment[] = [];
  type EmittedMeta = {
    chunkId: string;
    chunkIds: string[];
    logicalKey?: string;
    norm: string;
    rawStart: number;
    rawEnd: number;
    assetVersion?: string;
  };
  const meta: EmittedMeta[] = [];
  const byTextKey = new Map<string, number[]>();
  const TOLERANCE_MS = 150;
  for (const c of done) {
    const res = c.result!;
    let raw = res.segments;
    if (!raw.length && res.transcript.trim()) raw = [{ startMs: 0, endMs: Math.max(1, c.mediaEndMs - c.mediaStartMs), text: res.transcript, timingGranularity: 'segment' as const }];
    const logicalKey = chunkLogicalLocationKey(c);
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
      let mergedDuplicate = false;
      if (norm && logicalKey) {
        const key = `${logicalKey}|${norm}`;
        const priorIndexes = byTextKey.get(key) ?? [];
        let ambiguous = false;
        for (let pi = priorIndexes.length - 1; pi >= 0; pi--) {
          const oi = priorIndexes[pi]!;
          const pm = meta[oi]!;
          if (pm.chunkIds.includes(c.id)) continue; // same window: independent repeated utterances always stay
          const pc = chunkById.get(pm.chunkId);
          if (!pc) continue;
          // Only different recognition windows with real overlapping audio can be duplicate evidence.
          const windowsOverlap = pc.mediaStartMs < c.mediaEndMs && c.mediaStartMs < pc.mediaEndMs;
          if (!windowsOverlap) continue;
          if ((pc.assetVersion ?? '') !== (c.assetVersion ?? '')) continue;
          const logicalSame = chunkLogicalLocationKey(pc) === logicalKey;
          if (!logicalSame) continue;
          const timeConsistent = Math.min(pm.rawEnd, absEnd) - Math.max(pm.rawStart, absStart) >= -TOLERANCE_MS;
          if (timeConsistent) {
            const prev = out[oi]!;
            out[oi] = {
              ...prev,
              startMs: Math.min(prev.startMs, startMs),
              endMs: Math.max(prev.endMs, endMs),
              chunkIds: [...new Set([...prev.chunkIds, c.id])],
            };
            pm.rawStart = Math.min(pm.rawStart, absStart);
            pm.rawEnd = Math.max(pm.rawEnd, absEnd);
            pm.chunkIds.push(c.id);
            mergedDuplicate = true;
            break;
          }
          // Same text overlaps in time/window but timing evidence does not corroborate a duplicate:
          // preserve both and mark for review rather than deleting content.
          if (out[oi]) {
            out[oi] = { ...out[oi]!, needsReview: true };
            meta[oi]!.norm = norm;
          }
          ambiguous = true;
        }
        if (!mergedDuplicate) {
          const orderFields = {
            ...(c.bookId !== undefined ? { bookId: c.bookId } : {}),
            ...(c.structureRevision !== undefined ? { structureRevision: c.structureRevision } : {}),
            ...(c.chapterId !== undefined ? { chapterId: c.chapterId } : {}),
            ...(c.chapterOrder !== undefined ? { chapterOrder: c.chapterOrder } : {}),
            ...(c.rangeId !== undefined ? { rangeId: c.rangeId } : {}),
            ...(c.rangeOccurrence !== undefined ? { rangeOccurrence: c.rangeOccurrence } : {}),
            ...(c.chunkOrder !== undefined ? { chunkOrder: c.chunkOrder } : {}),
          };
          const seg: MergedAsrSegment = {
            assetId: c.assetId,
            ...(c.assetVersion !== undefined ? { assetVersion: c.assetVersion } : {}),
            startMs, endMs, text,
            timingGranularity: res.providerId || res.serviceId ? (s.timingGranularity ?? 'segment') : s.timingGranularity ?? 'segment',
            chunkIds: [c.id],
            ...orderFields,
            segmentOrder: out.length,
            ...(ambiguous ? { needsReview: true } : {}),
            ...(res.serviceId ? { serviceId: res.serviceId } : {}),
            ...(res.serviceVersion ? { serviceVersion: res.serviceVersion } : {}),
            ...(res.providerId ? { providerId: res.providerId } : {}),
            ...(res.modelId ? { modelId: res.modelId } : {}),
            ...(res.language ? { language: res.language } : {}),
          };
          const oi = out.length;
          out.push(seg);
          meta.push({
            chunkId: c.id, chunkIds: [c.id], logicalKey, norm, rawStart: absStart, rawEnd: absEnd,
            ...(c.assetVersion !== undefined ? { assetVersion: c.assetVersion } : {}),
          });
          if (norm) {
            const priorList = byTextKey.get(key) ?? [];
            priorList.push(oi);
            byTextKey.set(key, priorList);
          }
        } else {
          // Still index this occurrence for later windows? The merged segment remains indexed by
          // previous key; merged chunkIds include this chunk so same-chunk skip works via pm chunkId only.
          const oi = byTextKey.get(key)!.find((idx) => out[idx]?.chunkIds.includes(c.id));
          void oi;
        }
      } else {
        const orderFields = {
          ...(c.bookId !== undefined ? { bookId: c.bookId } : {}),
          ...(c.structureRevision !== undefined ? { structureRevision: c.structureRevision } : {}),
          ...(c.chapterId !== undefined ? { chapterId: c.chapterId } : {}),
          ...(c.chapterOrder !== undefined ? { chapterOrder: c.chapterOrder } : {}),
          ...(c.rangeId !== undefined ? { rangeId: c.rangeId } : {}),
          ...(c.rangeOccurrence !== undefined ? { rangeOccurrence: c.rangeOccurrence } : {}),
          ...(c.chunkOrder !== undefined ? { chunkOrder: c.chunkOrder } : {}),
        };
        const seg: MergedAsrSegment = {
          assetId: c.assetId,
          ...(c.assetVersion !== undefined ? { assetVersion: c.assetVersion } : {}),
          startMs, endMs, text,
          timingGranularity: res.providerId || res.serviceId ? (s.timingGranularity ?? 'segment') : s.timingGranularity ?? 'segment',
          chunkIds: [c.id],
          ...orderFields,
          segmentOrder: out.length,
          ...(res.serviceId ? { serviceId: res.serviceId } : {}),
          ...(res.serviceVersion ? { serviceVersion: res.serviceVersion } : {}),
          ...(res.providerId ? { providerId: res.providerId } : {}),
          ...(res.modelId ? { modelId: res.modelId } : {}),
          ...(res.language ? { language: res.language } : {}),
        };
        const oi = out.length;
        out.push(seg);
        meta.push({
          chunkId: c.id, chunkIds: [c.id], ...(logicalKey !== undefined ? { logicalKey } : {}), norm, rawStart: absStart, rawEnd: absEnd,
          ...(c.assetVersion !== undefined ? { assetVersion: c.assetVersion } : {}),
        });
        if (norm) {
          const key = `${logicalKey ?? ''}|${norm}`;
          const priorList = byTextKey.get(key) ?? [];
          priorList.push(oi);
          byTextKey.set(key, priorList);
        }
      }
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
export const MAX_UNDO_ENTRIES = 20;
/** Bounded byte budget for compact human-edit undo history (automatic ASR append never writes here). */
export const MAX_UNDO_BYTES = 512 * 1024;
type TranscriptUndoEntryList = NonNullable<TranscriptDocument['undoStack']>;
function undoStackBytes(stack: readonly TranscriptUndoEntryList[number][]): number {
  let bytes = 0;
  for (const e of stack) bytes += JSON.stringify(e).length * 2;
  return bytes;
}
/** Push a compact diff entry; skip if even the new entry alone exceeds the bounded budget. */
function withUndoDiff(
  doc: TranscriptDocument,
  label: string,
  at: number,
  index: number,
  before: readonly TranscriptSegment[],
  afterIds: readonly string[],
  recordUndo = true,
): TranscriptUndoEntryList {
  const existing = doc.undoStack ?? [];
  if (!recordUndo) return existing;
  const entry: NonNullable<TranscriptDocument['undoStack']>[number] = {
    label, at, index, before: cloneSegments(before), afterIds: [...afterIds],
  };
  const stack = [...existing, entry];
  while (stack.length > MAX_UNDO_ENTRIES || undoStackBytes(stack) > MAX_UNDO_BYTES) {
    if (stack.length === 1) return existing; // keep history bounded; do not store an unbounded snapshot
    stack.shift();
  }
  return stack;
}
/** Push a multi-position/non-contiguous restore diff (bounded; affected segments only). */
function withUndoRestore(
  doc: TranscriptDocument,
  label: string,
  at: number,
  restore: ReadonlyArray<Readonly<{ segment: TranscriptSegment; originalIndex: number; prevId?: string; nextId?: string }>>,
  removeIds: readonly string[],
  recordUndo = true,
): TranscriptUndoEntryList {
  const existing = doc.undoStack ?? [];
  if (!recordUndo) return existing;
  const entry: TranscriptUndoEntryList[number] = {
    label, at,
    restore: restore.map((r) => ({
      segment: cloneSegments([r.segment])[0]!, originalIndex: r.originalIndex,
      ...(r.prevId !== undefined ? { prevId: r.prevId } : {}),
      ...(r.nextId !== undefined ? { nextId: r.nextId } : {}),
    })),
    removeIds: [...removeIds],
  };
  const stack = [...existing, entry];
  while (stack.length > MAX_UNDO_ENTRIES || undoStackBytes(stack) > MAX_UNDO_BYTES) {
    if (stack.length === 1) return existing;
    stack.shift();
  }
  return stack;
}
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
    const orderFields = {
      ...(s.bookId !== undefined ? { bookId: s.bookId } : {}),
      ...(s.structureRevision !== undefined ? { structureRevision: s.structureRevision } : {}),
      ...(s.chapterId !== undefined ? { chapterId: s.chapterId } : {}),
      ...(s.chapterOrder !== undefined ? { chapterOrder: s.chapterOrder } : {}),
      ...(s.rangeId !== undefined ? { rangeId: s.rangeId } : {}),
      ...(s.rangeOccurrence !== undefined ? { rangeOccurrence: s.rangeOccurrence } : {}),
      ...(s.chunkOrder !== undefined ? { chunkOrder: s.chunkOrder } : {}),
      segmentOrder: s.segmentOrder,
    };
    return {
      id: `${input.id}:seg-${i + 1}`,
      text: s.text,
      media: [{
        assetId: s.assetId, ...(s.assetVersion !== undefined ? { assetVersion: s.assetVersion } : {}), startMs: s.startMs, endMs: s.endMs,
        ...orderFields, chunkIds: chunkIdList,
      }],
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
      timingGranularity: 'segment',
      reviewStatus: (s.needsReview ? 'needs_review' : 'pending') as TranscriptSegment['reviewStatus'],
      ...(s.needsReview ? { needsReview: true } : {}),
      userConfirmed: false,
      manualEdit: false,
      ...orderFields,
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
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndoDiff(doc, 'edit-text', now, idx, [old], [updated.id]), sourceKind: doc.sourceKind === 'asr' ? 'asr_revision' : doc.sourceKind }, now) };
}
export function confirmTranscriptSegment(doc: TranscriptDocument, segmentId: string, now: number): Result<TranscriptDocument> {
  const idx = doc.segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return fail('SEGMENT_NOT_FOUND');
  const old = doc.segments[idx]!;
  const updated: TranscriptSegment = { ...old, reviewStatus: 'confirmed' as const, userConfirmed: true, needsReview: false };
  const segments = doc.segments.map((s, i) => (i === idx ? updated : s));
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndoDiff(doc, 'confirm', now, idx, [old], [updated.id]) }, now) };
}
export function markTranscriptSegmentNeedsReview(doc: TranscriptDocument, segmentId: string, now: number): Result<TranscriptDocument> {
  const idx = doc.segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return fail('SEGMENT_NOT_FOUND');
  const old = doc.segments[idx]!;
  const updated: TranscriptSegment = { ...old, reviewStatus: 'needs_review' as const, needsReview: true, userConfirmed: false };
  const segments = doc.segments.map((s, i) => (i === idx ? updated : s));
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndoDiff(doc, 'needs-review', now, idx, [old], [updated.id]) }, now) };
}
export function nextTranscriptSegmentId(doc: TranscriptDocument, kind: string, existingCount: number, id?: string): string {
  return id ?? `${doc.id}:${kind}-${doc.revision + 1}-${existingCount + 1}`;
}

function anchorOrderFields(a: AsrMediaAnchor): AsrOrderFields {
  return {
    ...(a.bookId !== undefined ? { bookId: a.bookId } : {}),
    ...(a.structureRevision !== undefined ? { structureRevision: a.structureRevision } : {}),
    ...(a.chapterId !== undefined ? { chapterId: a.chapterId } : {}),
    ...(a.chapterOrder !== undefined ? { chapterOrder: a.chapterOrder } : {}),
    ...(a.rangeId !== undefined ? { rangeId: a.rangeId } : {}),
    ...(a.rangeOccurrence !== undefined ? { rangeOccurrence: a.rangeOccurrence } : {}),
    ...(a.chunkOrder !== undefined ? { chunkOrder: a.chunkOrder } : {}),
    ...(a.segmentOrder !== undefined ? { segmentOrder: a.segmentOrder } : {}),
  };
}
function compareAnchorForReading(a: AsrMediaAnchor, b: AsrMediaAnchor): number {
  if (hasLogicalOrder(anchorOrderFields(a)) && hasLogicalOrder(anchorOrderFields(b))) {
    const c = compareAsrLogicalOrder(anchorOrderFields(a), anchorOrderFields(b));
    if (c !== 0) return c;
  }
  if (a.startMs !== b.startMs) return a.startMs - b.startMs;
  if (a.endMs !== b.endMs) return a.endMs - b.endMs;
  // assetId is only a final deterministic tie-breaker after stable logical/time coordinates, never reading order.
  return a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0;
}
function unionAnchors(anchors: readonly AsrMediaAnchor[]): readonly AsrMediaAnchor[] {
  const map = new Map<string, AsrMediaAnchor>();
  for (const a of anchors) {
    const key = [a.assetId, a.assetVersion ?? '', a.startMs, a.endMs, a.bookId ?? '', a.structureRevision ?? '', a.chapterId ?? '', a.chapterOrder ?? '', a.rangeId ?? '', a.rangeOccurrence ?? '', a.chunkOrder ?? '', a.segmentOrder ?? ''].join('|');
    const prev = map.get(key);
    if (!prev) map.set(key, { ...a, ...(a.chunkIds ? { chunkIds: [...new Set(a.chunkIds)] } : {}) });
    else if (a.chunkIds?.length) map.set(key, { ...prev, chunkIds: [...new Set([...(prev.chunkIds ?? []), ...a.chunkIds])] });
  }
  return [...map.values()].sort(compareAnchorForReading);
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
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndoDiff(doc, 'split', now, idx, [seg], [left.id, right.id]), sourceKind: 'user_correction' }, now) };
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
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndoDiff(doc, 'merge', now, firstIndex, picked.map((x) => x.s), [merged.id]), sourceKind: 'user_correction' }, now) };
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
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: withUndoDiff(doc, 'adjust-time', now, idx, [seg], [updated.id]), sourceKind: 'user_correction' }, now) };
}
export function undoTranscriptEdit(doc: TranscriptDocument, now: number): Result<TranscriptDocument> {
  const stack = doc.undoStack ?? [];
  if (!stack.length) return fail('NOTHING_TO_UNDO');
  const last = stack[stack.length - 1]!;
  let segments: TranscriptSegment[];
  if (last.restore || last.removeIds) {
    const removeIds = new Set(last.removeIds ?? []);
    segments = doc.segments.filter((s) => !removeIds.has(s.id));
    const restores = [...(last.restore ?? [])].sort((a, b) => a.originalIndex - b.originalIndex);
    for (const item of restores) {
      if (segments.some((s) => s.id === item.segment.id)) continue;
      let insertAt = -1;
      if (item.prevId !== undefined) {
        const pi = segments.findIndex((s) => s.id === item.prevId);
        if (pi >= 0) insertAt = pi + 1;
      } else if (item.nextId !== undefined) {
        const ni = segments.findIndex((s) => s.id === item.nextId);
        if (ni >= 0) insertAt = ni;
      }
      if (insertAt < 0 && item.nextId !== undefined) {
        const ni = segments.findIndex((s) => s.id === item.nextId);
        if (ni >= 0) insertAt = ni;
      }
      if (insertAt < 0) insertAt = Math.max(0, Math.min(item.originalIndex, segments.length));
      segments.splice(insertAt, 0, cloneSegments([item.segment])[0]!);
    }
  } else if (last.segments) {
    // Legacy full-snapshot undo entry (migration compatibility).
    segments = cloneSegments(last.segments);
  } else if (typeof last.index === 'number' && last.before) {
    const afterIds = new Set(last.afterIds ?? []);
    const filtered = doc.segments.filter((s) => !afterIds.has(s.id));
    const insertAt = Math.max(0, Math.min(last.index, filtered.length));
    segments = [...filtered.slice(0, insertAt), ...cloneSegments(last.before), ...filtered.slice(insertAt)];
  } else return fail('INVALID_UNDO_ENTRY');
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: stack.slice(0, -1) }, now) };
}
export function restoreOriginalTranscript(doc: TranscriptDocument, now: number): Result<TranscriptDocument> {
  const segments = cloneSegments(doc.originalSegments);
  const stack = withUndoDiff(doc, 'restore-original', now, 0, doc.segments, segments.map((s) => s.id));
  return { ok: true, value: bumpDoc(doc, { segments, undoStack: stack, sourceKind: doc.originalSegments.every((s) => s.source === 'subtitle_import') ? 'subtitle_import' : 'asr' }, now) };
}

export type ReRecognizeMode = 'keep_existing' | 'replace_pending_unconfirmed' | 'compare_only';
function anchorMatchesScopeLocation(m: AsrMediaAnchor, scope: AsrMediaRange): boolean {
  if (m.assetId !== scope.assetId) return false;
  if (scope.assetVersion !== undefined && m.assetVersion !== undefined && m.assetVersion !== scope.assetVersion) return false;
  if (scope.rangeOccurrence !== undefined && m.rangeOccurrence !== undefined && m.rangeOccurrence !== scope.rangeOccurrence) return false;
  if (scope.chapterOrder !== undefined && m.chapterOrder !== undefined && m.chapterOrder !== scope.chapterOrder) return false;
  if (scope.rangeId !== undefined && m.rangeId !== undefined && m.rangeId !== scope.rangeId) return false;
  return true;
}
function anchorsOverlapScope(seg: TranscriptSegment, scope: AsrMediaRange): boolean {
  return seg.media.some((m) => anchorMatchesScopeLocation(m, scope) && m.endMs > scope.startMs && m.startMs < scope.endMs);
}
function segmentScopeRelation(seg: TranscriptSegment, scope: AsrMediaRange): 'inside' | 'partial' | 'outside' {
  if (!seg.media.length) return 'outside';
  let inside = 0, outside = 0;
  for (const m of seg.media) {
    const assetMatches = anchorMatchesScopeLocation(m, scope);
    if (!assetMatches) { outside++; continue; }
    const overlaps = m.endMs > scope.startMs && m.startMs < scope.endMs;
    const within = m.startMs >= scope.startMs && m.endMs <= scope.endMs && m.endMs > m.startMs;
    if (within) inside++;
    else if (overlaps) return 'partial';
    else outside++;
  }
  if (inside > 0 && outside === 0) return 'inside';
  if (inside > 0 && outside > 0) return 'partial';
  return 'outside';
}
function candidateSegmentInScope(seg: TranscriptSegment, scope: AsrMediaRange): boolean {
  if (!seg.media.length) return false;
  return seg.media.every((m) =>
    anchorMatchesScopeLocation(m, scope)
    && m.startMs >= scope.startMs && m.endMs <= scope.endMs && m.endMs > m.startMs
  );
}
function isProtectedSegment(seg: TranscriptSegment): boolean {
  return seg.userConfirmed || seg.manualEdit || seg.reviewStatus === 'confirmed' || seg.timingTrust === 'manual_confirmed' || seg.source === 'subtitle_import' || seg.provenance.origin === 'subtitle_import';
}
function anchorLocationsCompatible(a: AsrMediaAnchor, b: AsrMediaAnchor): boolean {
  if (a.assetId !== b.assetId) return false;
  if (a.assetVersion !== undefined && b.assetVersion !== undefined && a.assetVersion !== b.assetVersion) return false;
  if (a.rangeOccurrence !== undefined && b.rangeOccurrence !== undefined && a.rangeOccurrence !== b.rangeOccurrence) return false;
  if (a.chapterOrder !== undefined && b.chapterOrder !== undefined && a.chapterOrder !== b.chapterOrder) return false;
  if (a.rangeId !== undefined && b.rangeId !== undefined && a.rangeId !== b.rangeId) return false;
  if (a.chapterId !== undefined && b.chapterId !== undefined && a.chapterId !== b.chapterId) return false;
  return true;
}
type ProtectedConflictAnalysis = Readonly<{
  excludedCandidateIds: readonly string[];
  blocking: readonly Readonly<{ candidateId: string; protectedIds: readonly string[]; kind: 'multi_anchor' | 'spans' | 'ambiguous' }>[];
}>;
function analyzeProtectedConflicts(candidate: readonly TranscriptSegment[], docSegments: readonly TranscriptSegment[]): ProtectedConflictAnalysis {
  const protectedOld = docSegments.filter(isProtectedSegment);
  const excluded: string[] = [];
  const blocking: Array<{ candidateId: string; protectedIds: string[]; kind: 'multi_anchor' | 'spans' | 'ambiguous' }> = [];
  for (const cand of candidate) {
    const overlaps: Array<{ seg: TranscriptSegment; anchor: AsrMediaAnchor; contained: boolean }> = [];
    for (const p of protectedOld) for (const pa of p.media) for (const ca of cand.media) {
      if (anchorLocationsCompatible(ca, pa) && ca.startMs < pa.endMs && pa.startMs < ca.endMs) {
        overlaps.push({ seg: p, anchor: pa, contained: ca.startMs >= pa.startMs && ca.endMs <= pa.endMs });
      }
    }
    if (!overlaps.length) continue;
    const protectedIds = [...new Set(overlaps.map((o) => o.seg.id))];
    if (cand.media.length > 1) {
      blocking.push({ candidateId: cand.id, protectedIds, kind: 'multi_anchor' });
      continue;
    }
    const containedAnchors = new Set(overlaps.filter((o) => o.contained).map((o) => `${o.seg.id}|${o.anchor.startMs}|${o.anchor.endMs}`));
    if (overlaps.every((o) => o.contained) && containedAnchors.size === 1) {
      // Candidate range lies within one protected old segment: protected old content wins; candidate is not auto-added.
      excluded.push(cand.id);
      continue;
    }
    blocking.push({ candidateId: cand.id, protectedIds, kind: overlaps.some((o) => !o.contained) ? 'spans' : 'ambiguous' });
  }
  return { excludedCandidateIds: excluded, blocking };
}
export function compareTranscriptCandidate(
  doc: TranscriptDocument,
  candidate: readonly TranscriptSegment[],
  scope: AsrMediaRange,
): Readonly<{
  preservedSegmentIds: readonly string[];
  replaceableSegmentIds: readonly string[];
  candidateSegmentIds: readonly string[];
  partialOverlapSegmentIds: readonly string[];
  candidateOutOfScopeIds: readonly string[];
  protectedConflictCandidateIds: readonly string[];
  blockingProtectedConflictCandidateIds: readonly string[];
  scopeBlocked?: 'partial_overlap' | 'candidate_out_of_scope' | 'protected_segment_conflict' | 'multi_anchor_conflict';
}> {
  const existing = doc.segments.filter((s) => anchorsOverlapScope(s, scope));
  const preserved = existing.filter(isProtectedSegment).map((s) => s.id);
  const replaceable = existing.filter((s) => !isProtectedSegment(s) && segmentScopeRelation(s, scope) === 'inside').map((s) => s.id);
  const partialOverlap = existing.filter((s) => !isProtectedSegment(s) && segmentScopeRelation(s, scope) === 'partial').map((s) => s.id);
  const candidateOutOfScope = candidate.filter((s) => !candidateSegmentInScope(s, scope)).map((s) => s.id);
  const cand = candidate.filter((s) => anchorsOverlapScope(s, scope)).map((s) => s.id);
  const conflict = analyzeProtectedConflicts(candidate, doc.segments);
  const blockingProtected = conflict.blocking.map((b) => b.candidateId);
  const scopeBlocked = partialOverlap.length ? 'partial_overlap' as const
    : candidateOutOfScope.length ? 'candidate_out_of_scope' as const
    : conflict.blocking.some((b) => b.kind === 'multi_anchor') ? 'multi_anchor_conflict' as const
    : conflict.blocking.length ? 'protected_segment_conflict' as const
    : undefined;
  return {
    preservedSegmentIds: preserved,
    replaceableSegmentIds: replaceable,
    candidateSegmentIds: cand,
    partialOverlapSegmentIds: partialOverlap,
    candidateOutOfScopeIds: candidateOutOfScope,
    protectedConflictCandidateIds: conflict.excludedCandidateIds,
    blockingProtectedConflictCandidateIds: blockingProtected,
    ...(scopeBlocked ? { scopeBlocked } : {}),
  };
}
/** Verify that applying a replacement never changes content/order outside the selected scope, including protected segments. */
export function verifyTranscriptScopeConservation(
  before: TranscriptDocument,
  after: TranscriptDocument,
  scope: AsrMediaRange,
): Readonly<{ ok: boolean; violations: readonly string[] }> {
  const violations: string[] = [];
  const afterById = new Map(after.segments.map((s) => [s.id, s]));
  const mustRemainIds: string[] = [];
  for (const s of before.segments) {
    const relation = segmentScopeRelation(s, scope);
    const mustRemain = isProtectedSegment(s) || relation !== 'inside';
    if (mustRemain) {
      mustRemainIds.push(s.id);
      const kept = afterById.get(s.id);
      if (!kept) violations.push(`missing_preserved_segment:${s.id}`);
      else if (JSON.stringify(kept) !== JSON.stringify(s)) violations.push(`modified_preserved_segment:${s.id}`);
    }
  }
  const mustSet = new Set(mustRemainIds);
  const afterMustOrder = after.segments.map((s) => s.id).filter((id) => mustSet.has(id));
  if (JSON.stringify(afterMustOrder) !== JSON.stringify(mustRemainIds)) violations.push('preserved_order_changed');
  const beforeIds = new Set(before.segments.map((s) => s.id));
  const seenAfter = new Set<string>();
  for (const s of after.segments) {
    if (seenAfter.has(s.id)) violations.push(`duplicate_segment_id:${s.id}`);
    seenAfter.add(s.id);
    if (beforeIds.has(s.id)) continue;
    if (!candidateSegmentInScope(s, scope)) violations.push(`out_of_scope_segment:${s.id}`);
  }
  return { ok: violations.length === 0, violations };
}
export function applyReRecognizedTranscript(
  doc: TranscriptDocument,
  candidate: readonly TranscriptSegment[],
  scope: AsrMediaRange,
  mode: ReRecognizeMode,
  now: number,
  options: Readonly<{ recordUndo?: boolean }> = {},
): Result<TranscriptDocument> {
  if (mode === 'keep_existing') return { ok: false, error: { code: 'CANDIDATE_NOT_APPLIED' } };
  // Never auto-overwrite confirmed/user-corrected/subtitle-original segments; compare mode leaves doc unchanged.
  if (mode === 'compare_only') return { ok: true, value: doc };
  if (!candidate.length) return fail('EMPTY_CANDIDATE');
  const outOfScope = candidate.filter((s) => !candidateSegmentInScope(s, scope));
  if (outOfScope.length) return fail('CANDIDATE_OUT_OF_SCOPE', outOfScope.map((s) => s.id).join(','));
  const overlapping = doc.segments.filter((s) => anchorsOverlapScope(s, scope));
  const partialUnprotected = overlapping.filter((s) => !isProtectedSegment(s) && segmentScopeRelation(s, scope) === 'partial');
  if (partialUnprotected.length) {
    let minStart = scope.startMs; let maxEnd = scope.endMs;
    for (const s of partialUnprotected) for (const m of s.media) {
      if (m.assetId !== scope.assetId) continue;
      minStart = Math.min(minStart, m.startMs); maxEnd = Math.max(maxEnd, m.endMs);
    }
    return fail('SCOPE_PARTIAL_OVERLAP_CONFIRM_REQUIRED', JSON.stringify({ segmentIds: partialUnprotected.map((s) => s.id), suggestedRange: { assetId: scope.assetId, startMs: minStart, endMs: maxEnd } }));
  }
  // Full protected-conflict analysis before any candidate is applied.
  const conflict = analyzeProtectedConflicts(candidate, doc.segments);
  if (conflict.blocking.length) {
    const multi = conflict.blocking.some((b) => b.kind === 'multi_anchor');
    return fail(multi ? 'MULTI_ANCHOR_PROTECTED_CONFLICT' : 'PROTECTED_SEGMENT_CONFLICT_REQUIRES_REVIEW', JSON.stringify(conflict.blocking));
  }
  const excludedIds = new Set(conflict.excludedCandidateIds);
  const effectiveCandidate = candidate.filter((s) => !excludedIds.has(s.id));
  if (!effectiveCandidate.length) return fail('CANDIDATE_CONFLICTS_PROTECTED', [...excludedIds].join(','));
  const removedOld: Array<{ seg: TranscriptSegment; origIndex: number }> = [];
  const kept: TranscriptSegment[] = [];
  doc.segments.forEach((s, origIndex) => {
    if (!isProtectedSegment(s) && anchorsOverlapScope(s, scope) && segmentScopeRelation(s, scope) === 'inside') {
      removedOld.push({ seg: s, origIndex });
      return;
    }
    kept.push(s);
  });
  const normalizedCandidate = effectiveCandidate.map((s, i) => ({
    ...s,
    id: s.id && !doc.segments.some((x) => x.id === s.id) ? s.id : `${doc.id}:re-${doc.revision + 1}-${i + 1}`,
    source: 'asr_revision' as const,
    provenance: { ...s.provenance, origin: 'asr' as const, createdAt: now, note: 'rerecognized' as const },
    reviewStatus: 'pending' as const,
    userConfirmed: false,
    manualEdit: false,
    needsReview: false,
    media: s.media.map((m) => ({ ...m })),
  }));
  const candidates = normalizedCandidate.map((seg, idx) => ({ seg, idx })).sort((a, b) => {
    const c = compareTranscriptSegmentsForDocument(a.seg, b.seg);
    return c !== 0 ? c : a.idx - b.idx;
  }).map((x) => x.seg);
  // Merge by long-term document order (logical book location + original media time), preserving protected/outside relative order.
  const combined: TranscriptSegment[] = [];
  let ki = 0, ci = 0;
  while (ki < kept.length || ci < candidates.length) {
    if (ci >= candidates.length) { combined.push(kept[ki++]!); continue; }
    if (ki >= kept.length) { combined.push(candidates[ci++]!); continue; }
    if (compareTranscriptSegmentsForDocument(kept[ki]!, candidates[ci]!) <= 0) combined.push(kept[ki++]!);
    else combined.push(candidates[ci++]!);
  }
  const restore = removedOld.map(({ seg, origIndex }) => ({
    segment: seg, originalIndex: origIndex,
    ...(origIndex > 0 ? { prevId: doc.segments[origIndex - 1]!.id } : {}),
    ...(origIndex + 1 < doc.segments.length ? { nextId: doc.segments[origIndex + 1]!.id } : {}),
  }));
  const removeIds = candidates.map((s) => s.id).filter((id) => !doc.segments.some((s) => s.id === id));
  const next: TranscriptDocument = bumpDoc(doc, {
    segments: combined,
    undoStack: withUndoRestore(doc, 'rerecognized', now, restore, removeIds, options.recordUndo !== false),
    sourceKind: 'mixed',
  }, now);
  const conserved = verifyTranscriptScopeConservation(doc, next, scope);
  if (!conserved.ok) return fail('SCOPE_CONSERVATION_VIOLATION', conserved.violations.join(','));
  return { ok: true, value: next };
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
  return [...seg.media].sort(compareAnchorForReading)[0];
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
