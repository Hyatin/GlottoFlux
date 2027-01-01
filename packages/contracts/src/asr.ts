/**
 * Phase II-4 ASR contracts: execution environments, bounded chunk tasks, raw ASR timing,
 * editable transcript provenance and explicit trust separation.
 * ASR timing is inferred media evidence, never trusted semantic alignment or learning progress.
 */
import type { Id } from './model.ts';
import type { ConnectionKind, ServiceCost } from './profiles.ts';

export type AsrExecutionEnvironment =
  | 'browser_local'
  | 'user_local_service'
  | 'authorized_provider_direct'
  | 'platform_managed';

export const ASR_EXECUTION_ENVIRONMENTS: readonly AsrExecutionEnvironment[] = [
  'browser_local',
  'user_local_service',
  'authorized_provider_direct',
  'platform_managed',
];

/** Classify a service connection into the four ASR execution environments. */
export function asrEnvironmentForConnection(connection: ConnectionKind): AsrExecutionEnvironment {
  if (connection === 'browser_builtin') return 'browser_local';
  if (connection === 'local') return 'user_local_service';
  if (connection === 'official_hosted') return 'platform_managed';
  return 'authorized_provider_direct';
}

export type AsrAdapterCapabilities = Readonly<{
  engine: Id;
  environment: AsrExecutionEnvironment;
  languages: readonly string[];
  formats: readonly string[];
  maxChunkMs: number;
  maxInputBytes: number;
  segmentTimestamps: boolean;
  /** Word timestamps are never fabricated when the adapter/runtime cannot provide them. */
  wordTimestamps: boolean;
  localOnlySafe: boolean;
  requiresConsent: boolean;
  requiresCredential: boolean;
  modelName?: Id;
  modelSizeBytes?: number;
  license?: Id;
  semanticVad?: false;
  note?: Id;
}>;

export type AsrMediaRange = Readonly<{
  assetId: Id;
  assetVersion?: string;
  startMs: number;
  endMs: number;
}>;

export type AsrSelection =
  | Readonly<{ kind: 'whole_book' }>
  | Readonly<{ kind: 'chapters'; chapterIndexes: readonly number[] }>
  | Readonly<{ kind: 'current_chapter'; chapterIndex: number }>
  | Readonly<{ kind: 'range'; chapterIndex: number; rangeIndex: number; startMs: number; endMs: number }>
  | Readonly<{ kind: 'missing_only' }>
  | Readonly<{ kind: 'failed_only' }>;

export type AsrChunkPolicy = Readonly<{
  maxChunkMs: number;
  overlapMs: number;
  /** Optional decoder context expressed as extra audio before/after the output core range. */
  contextMs?: number;
  /** When true, boundaries may snap to supplied local silence hints (ordinary energy VAD, not semantic). */
  snapToSilenceHints?: boolean;
}>;

export type AsrChunkState = 'pending' | 'processing' | 'done' | 'failed' | 'cancelled';

export type AsrTimedSegment = Readonly<{
  startMs: number;
  endMs: number;
  text: string;
  /** Segment/cue-level timing only unless the adapter genuinely returns verified word timing. */
  timingGranularity?: 'segment' | 'word' | 'none';
}>;

export type AsrChunkResult = Readonly<{
  transcript: string;
  segments: readonly AsrTimedSegment[];
  language?: string;
  durationMs?: number;
  engine?: Id;
  modelName?: Id;
  serviceId?: Id;
  serviceVersion?: string;
  providerId?: Id;
  modelId?: Id;
  noSpeech?: boolean;
  rawServiceResult?: Id;
}>;

export type AsrChunk = Readonly<{
  id: Id;
  index: number;
  assetId: Id;
  assetVersion?: string;
  /** Input window in original asset media milliseconds [mediaStartMs, mediaEndMs). */
  mediaStartMs: number;
  mediaEndMs: number;
  /** Output core range owned by this chunk; overlap belongs to the previous chunk. */
  coreStartMs: number;
  coreEndMs: number;
  overlapMs: number;
  contextMs?: number;
  chunkFingerprint: string;
  reuseKey: string;
  state: AsrChunkState;
  attempts: number;
  errorCode?: Id;
  result?: AsrChunkResult;
  completedRange?: AsrMediaRange;
  startedAt?: number;
  completedAt?: number;
}>;

export type AsrTaskState =
  | 'queued'
  | 'processing'
  | 'waiting_external'
  | 'waiting_authorization'
  | 'waiting_budget'
  | 'waiting_review'
  | 'partially_complete'
  | 'complete'
  | 'failed'
  | 'cancelled'
  | 'paused';

export type AsrServiceBinding = Readonly<{
  serviceId: Id;
  serviceVersion: Id;
  providerId: Id;
  connection: ConnectionKind;
  environment: AsrExecutionEnvironment;
  modelId?: Id;
  modelVersion?: Id;
  cost?: ServiceCost;
  licenseRef?: Id;
}>;

export type AsrTaskStats = Readonly<{
  totalChunks: number;
  doneChunks: number;
  failedChunks: number;
  cancelledChunks: number;
  pendingChunks: number;
  processedMs: number;
  audioMs: number;
  serviceCalls: number;
  cacheHits: number;
}>;

export type AsrTask = Readonly<{
  schemaVersion: 1;
  id: Id;
  bookId: Id;
  contentVersionId?: Id;
  language?: string;
  selection: AsrSelection;
  policy: AsrChunkPolicy;
  service: AsrServiceBinding;
  state: AsrTaskState;
  chunks: readonly AsrChunk[];
  createdAt: number;
  updatedAt: number;
  revision: number;
  waitReason?: Id;
  errorCode?: Id;
  cancelledAt?: number;
  completedAt?: number;
  /** Task results never mutate original audio assets or advance story/learning progress. */
  originalAssetIntact: true;
  semanticProgressEffect: 'none';
  /** Distinguishes first transcription from re-recognition candidate workflows. */
  purpose?: 'transcribe' | 'rerecognize';
  targetTranscriptId?: Id;
}>;

export type TranscriptSourceKind = 'asr' | 'subtitle_import' | 'manual_input' | 'asr_revision' | 'user_correction';

export type TranscriptTimingTrust = 'asr_inferred' | 'subtitle_timing' | 'manual_confirmed' | 'unverified';

export type AsrMediaAnchor = Readonly<{
  assetId: Id;
  assetVersion?: string;
  startMs: number;
  endMs: number;
  /** Chunk ids that contributed to this anchor (more than one when split/shared across chunks). */
  chunkIds?: readonly Id[];
}>;

export type TranscriptProvenance = Readonly<{
  origin: 'asr' | 'subtitle_import' | 'manual' | 'user_correction';
  chunkIds?: readonly Id[];
  serviceId?: Id;
  serviceVersion?: string;
  providerId?: Id;
  modelId?: Id;
  language?: string;
  createdAt: number;
  revisedFromSegmentId?: Id;
  note?: Id;
}>;

export type TranscriptReviewStatus = 'pending' | 'confirmed' | 'needs_review';

export type TranscriptSegment = Readonly<{
  id: Id;
  text: string;
  /** One segment may reference multiple media anchors and multiple segments may share anchors. */
  media: readonly AsrMediaAnchor[];
  source: TranscriptSourceKind;
  provenance: TranscriptProvenance;
  timingTrust: TranscriptTimingTrust;
  timingGranularity: 'segment' | 'cue' | 'manual' | 'shared';
  reviewStatus: TranscriptReviewStatus;
  userConfirmed: boolean;
  manualEdit: boolean;
  needsReview?: boolean;
}>;

export type TranscriptUndoEntry = Readonly<{
  label: string;
  at: number;
  segments: readonly TranscriptSegment[];
}>;

export type TranscriptDocument = Readonly<{
  schemaVersion: 1;
  id: Id;
  bookId: Id;
  language?: string;
  createdAt: number;
  updatedAt: number;
  revision: number;
  sourceKind: TranscriptSourceKind | 'mixed';
  segments: readonly TranscriptSegment[];
  /** Immutable first recognized/imported snapshot for restore-original. */
  originalSegments: readonly TranscriptSegment[];
  undoStack?: readonly TranscriptUndoEntry[];
  /** ASR/subtitle timing never becomes trusted semantic alignment automatically. */
  trustedAlignment: false;
  eligibleForSemanticProgress: false;
}>;

export type TranscriptMediaGap = Readonly<{
  assetId: Id;
  startMs: number;
  endMs: number;
}>;

export const ASR_TRUST_INVARIANT: Readonly<{ trustedAlignment: false; eligibleForSemanticProgress: false }> = Object.freeze({
  trustedAlignment: false,
  eligibleForSemanticProgress: false,
});
