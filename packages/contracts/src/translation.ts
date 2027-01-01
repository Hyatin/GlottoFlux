/**
 * Phase II-5 translation domain contracts: layered source/target separation, bounded batch tasks,
 * glossary/context strategy, cost states and candidate/user-confirmed translation protections.
 * Translation lives outside the playback core and never mutates original source content.
 */
import type { Id } from './model.ts';
import type { ConnectionKind, ServiceCost } from './profiles.ts';

export type TranslationLayer =
  | 'original_text'
  | 'corrected_transcript'
  | 'imported_translation'
  | 'machine_translation'
  | 'user_corrected_translation'
  | 'user_confirmed_translation';

export type TranslationSourceKind = 'original_text' | 'corrected_transcript';
export type TranslationTargetSourceKind = 'imported_translation' | 'machine_translation' | 'user_corrected_translation' | 'user_confirmed_translation';
export type TranslationLanguageRole = 'source' | 'target_learning' | 'native' | 'other';

export type TranslationCostState = 'free' | 'estimated' | 'reserved' | 'confirmed' | 'estimated_only' | 'uncertain' | 'released';

export type TranslationDispatchState = 'not_sent' | 'sent' | 'response_received' | 'committed' | 'outcome_uncertain';

/** Stable structured operation identity (matches BudgetLedger operation shape). */
export type TranslationOperationIdentity = Readonly<{ issuer: string; scope: string; sequence: number }>;

/** Task/range-bound authorization. Never inherited unverified after service/scope/config changes. */
export type TranslationAuthorizationBinding = Readonly<{
  id: Id;
  version: number;
  owner: Id;
  workspace: Id;
  taskId: Id;
  providerId: Id;
  serviceId: Id;
  serviceVersion: Id;
  adapterId?: Id;
  endpointIdentity: Id;
  modelId?: Id;
  modelVersion?: Id;
  purpose: 'translate' | 'retranslate' | 'candidate_compare';
  bookId: Id;
  sourceRevision: number;
  selectionFingerprint: Id;
  sourceLanguage: string;
  targetLanguage: string;
  fields: readonly string[];
  contextId?: Id;
  contextFingerprint?: Id;
  glossaryVersion?: Id;
  glossaryFingerprint?: Id;
  promptVersion: Id;
  paramsVersion: Id;
  protocol: 'structured' | 'plain';
  costKind: 'free' | 'free_quota' | 'metered' | 'unknown';
  budgetBookLimitMinor?: number | null;
  budgetDayLimitMinor?: number | null;
  budgetMonthLimitMinor?: number | null;
  createdAt: number;
  expiresAt: number;
  revoked: boolean;
  revokedAt?: number;
  revokeReason?: Id;
}>;

export type TranslationSegmentStatus =
  | 'pending'
  | 'queued'
  | 'translating'
  | 'translated'
  | 'candidate'
  | 'failed'
  | 'stale'
  | 'needs_review'
  | 'user_confirmed'
  | 'user_edited'
  | 'cancelled';

export type TranslationSelection =
  | Readonly<{ kind: 'whole_book' }>
  | Readonly<{ kind: 'current_chapter'; chapterIndex: number }>
  | Readonly<{ kind: 'chapters'; chapterIndexes: readonly number[] }>
  | Readonly<{ kind: 'paragraph'; chapterIndex: number; paragraphIndex: number }>
  | Readonly<{ kind: 'sentence'; chapterIndex: number; sentenceIndex: number }>
  | Readonly<{ kind: 'range'; chapterIndex: number; startOffset: number; endOffset: number }>
  | Readonly<{ kind: 'missing_only' }>
  | Readonly<{ kind: 'failed_only' }>;

export type TranslationTaskIntent = 'translate' | 'resume' | 'missing_only' | 'retry_failed' | 'reuse_existing' | 'force_retranslate' | 'compare_candidate';
export type TranslationTaskState = 'queued' | 'processing' | 'paused' | 'waiting_external' | 'waiting_authorization' | 'waiting_budget' | 'waiting_review' | 'partially_complete' | 'complete' | 'failed' | 'cancelled';
export type TranslationBatchState = 'pending' | 'processing' | 'done' | 'failed' | 'cancelled' | 'reused';

export type TranslationSourceSegment = Readonly<{
  id: Id;
  bookId: Id;
  chapterId?: Id;
  chapterIndex: number;
  paragraphIndex: number;
  sentenceIndex: number;
  /** Stable ordinal in logical book order. */
  ordinal: number;
  sourceKind: TranslationSourceKind;
  sourceText: string;
  sourceHash: string;
  sourceRevision: number;
  charCount: number;
  tokenEstimate: number;
  /** Character offsets within the chapter/source text (half-open). */
  startOffset: number;
  endOffset: number;
  paragraphKey: string;
  transcriptSegmentId?: Id;
  language?: string;
}>;

export type TranslationProvenance = Readonly<{
  sourceLayer: TranslationSourceKind;
  targetLayer: TranslationTargetSourceKind;
  taskId?: Id;
  batchId?: Id;
  serviceId?: Id;
  serviceVersion?: string;
  providerId?: Id;
  modelId?: Id;
  modelVersion?: string;
  sourceLanguage: string;
  targetLanguage: string;
  paramsVersion?: Id;
  promptVersion?: Id;
  contextId?: Id;
  glossaryVersion?: Id;
  strategy?: Id;
  sourceRevision?: number;
  createdAt: number;
  revisedFromSegmentId?: Id;
  note?: Id;
}>;

export type TranslationSegment = Readonly<{
  id: Id;
  sourceSegmentId: Id;
  ordinal: number;
  chapterId?: Id;
  chapterIndex: number;
  paragraphIndex: number;
  sentenceIndex: number;
  paragraphKey: string;
  sourceLayer: TranslationSourceKind;
  sourceText: string;
  sourceHash: string;
  sourceRevision: number;
  sourceLanguage: string;
  targetLanguage: string;
  targetText?: string;
  /** First imported/machine target text snapshot for local restore (never whole-book copy). */
  originalTargetText?: string;
  targetLayer?: TranslationTargetSourceKind;
  status: TranslationSegmentStatus;
  userConfirmed: boolean;
  manualEdit: boolean;
  needsReview?: boolean;
  staleReason?: Id;
  provenance?: TranslationProvenance;
  reuseKey?: Id;
  contextId?: Id;
  glossaryVersion?: Id;
  updatedAt: number;
}>;

export type TranslationUndoChange = Readonly<{
  segmentId: Id;
  before?: TranslationSegment;
}>;

export type TranslationUndoEntry = Readonly<{
  label: string;
  at: number;
  changes: readonly TranslationUndoChange[];
}>;

export type TranslationDocument = Readonly<{
  schemaVersion: 1;
  id: Id;
  bookId: Id;
  sourceKind: TranslationSourceKind;
  transcriptId?: Id;
  sourceLanguage: string;
  targetLanguage: string;
  nativeLanguage?: string;
  sourceRevision: number;
  createdAt: number;
  updatedAt: number;
  revision: number;
  segments: readonly TranslationSegment[];
  undoStack?: readonly TranslationUndoEntry[];
  importedFrom?: Id;
  /** Set when the linked source book/transcript was removed locally; derived translation remains exportable. */
  sourceUnavailableAt?: number;
  /** Source/original content is never mutated by translation. */
  originalTextUnchanged: true;
}>;

export type TranslationContextMode = 'none' | 'previous_sentences' | 'current_paragraph' | 'previous_paragraph' | 'chapter_background' | 'user_allowed_terms';

export type TranslationContextPolicy = Readonly<{
  mode: TranslationContextMode;
  maxPreviousSentences?: number;
  maxPreviousParagraphs?: number;
  maxContextChars: number;
  includeGlossaryTerms: boolean;
  includeCharacterInfo?: boolean;
  /** Future content must not be leaked as context (avoid spoilers). */
  exposeFuture: false;
}>;

export type TranslationBatchPolicy = Readonly<{
  maxSegmentsPerBatch: number;
  maxCharsPerBatch: number;
  maxEstimatedTokensPerBatch: number;
  maxRequestBodyBytes: number;
  maxConcurrency: number;
  chapterBoundary: 'hard' | 'soft';
  naturalParagraphBoundary: boolean;
  sentenceBoundary: boolean;
  /** Optional provider absolute limits (single segment exceeding fails explicitly). */
  providerMaxInputChars?: number;
  providerMaxInputBytes?: number;
}>;

export type TranslationServiceBinding = Readonly<{
  serviceId: Id;
  serviceVersion: Id;
  providerId: Id;
  connection: ConnectionKind;
  environment: 'browser_local' | 'user_local_service' | 'authorized_provider_direct' | 'platform_managed';
  modelId?: Id;
  modelVersion?: Id;
  paramsVersion: Id;
  promptVersion: Id;
  glossaryVersion?: Id;
  contextId?: Id;
  cost?: ServiceCost;
  licenseRef?: Id;
  protocol?: 'structured' | 'plain';
  adapterId?: Id;
  endpointIdentity?: Id;
}>;

export type TranslationBatchItem = Readonly<{
  segmentId: Id;
  sourceText: string;
  sourceHash: string;
  contextText: string;
  contextId: Id;
  relevantTerms: readonly Readonly<{ source: string; target: string; status: GlossaryTermStatus; category: GlossaryTermCategory }>[];
  glossaryFingerprint: Id;
  reuseKey: Id;
}>;

export type TranslationBatchResult = Readonly<{
  translations: readonly Readonly<{ segmentId: Id; text: string }>[];
  costState: TranslationCostState;
  costAmountMinor?: number;
  currency?: string;
  usage?: Readonly<{ characters?: number; tokens?: number; requests?: number }>;
  requestId?: Id;
  providerReceipt?: Id;
}>;

export type TranslationBatch = Readonly<{
  id: Id;
  index: number;
  taskId: Id;
  segmentIds: readonly Id[];
  items: readonly TranslationBatchItem[];
  sourceLanguage: string;
  targetLanguage: string;
  mode: 'structured' | 'plain';
  sourceFingerprint: Id;
  reuseKey: Id;
  contextFingerprint: Id;
  glossaryVersion?: Id;
  promptVersion: Id;
  paramsVersion: Id;
  estimatedChars: number;
  estimatedTokens: number;
  requestBodyBytes: number;
  state: TranslationBatchState;
  attempts: number;
  errorCode?: Id;
  executionId?: Id;
  executionOwner?: Id;
  executionFence?: number;
  dispatchState?: TranslationDispatchState;
  operation?: TranslationOperationIdentity;
  startedAt?: number;
  completedAt?: number;
  result?: TranslationBatchResult;
  /** True when this batch was satisfied from an earlier matching translation (attempts=0). */
  reusedFromSegmentId?: Id;
}>;

export type TranslationReusedSegment = Readonly<{
  segmentId: Id;
  targetText: string;
  targetLayer: TranslationTargetSourceKind;
  reuseKey: Id;
  provenance?: TranslationProvenance;
}>;

export type TranslationTaskCostSummary = Readonly<{
  state: TranslationCostState;
  estimatedMinor?: number;
  reservedMinor?: number;
  confirmedMinor?: number;
  currency?: string;
  reason?: string;
  /** Unknown/estimated values are never reported as free. */
  unknownNotFree: true;
}>;

export type TranslationTask = Readonly<{
  schemaVersion: 1;
  id: Id;
  bookId: Id;
  documentId: Id;
  sourceKind: TranslationSourceKind;
  transcriptId?: Id;
  sourceLanguage: string;
  targetLanguage: string;
  nativeLanguage?: string;
  selection: TranslationSelection;
  intent: TranslationTaskIntent;
  purpose?: 'translate' | 'retranslate' | 'compare_candidate';
  policy: TranslationBatchPolicy;
  contextPolicy: TranslationContextPolicy;
  service: TranslationServiceBinding;
  glossaryIds?: readonly Id[];
  glossaryVersion?: Id;
  batches: readonly TranslationBatch[];
  reusedSegments?: readonly TranslationReusedSegment[];
  skippedProtectedSegmentIds?: readonly Id[];
  state: TranslationTaskState;
  revision: number;
  createdAt: number;
  updatedAt: number;
  sourceRevision: number;
  operationId?: Id;
  /** Task execution ownership lease (TR-R02). Valid leases are never reset by observer tabs. */
  executionOwner?: Id;
  executionFence?: number;
  leaseExpiresAt?: number;
  heartbeatAt?: number;
  /** Stable operation identity issuer/scope and next sequence (TR-R06). */
  operationIssuer?: Id;
  operationScope?: Id;
  nextOperationSequence?: number;
  authorization?: TranslationAuthorizationBinding;
  replanRevision?: number;
  /** Lightweight progress summary used by normalized task headers (full task keeps batches). */
  batchSummary?: TranslationBatchSummary;
  waitReason?: Id;
  errorCode?: Id;
  cancelledAt?: number;
  completedAt?: number;
  costSummary: TranslationTaskCostSummary;
  originalTextUnchanged: true;
}>;

export type TranslationBatchSummary = Readonly<{
  totalBatches: number; doneBatches: number; failedBatches: number; pendingBatches: number; processingBatches: number;
  reusedBatches?: number; serviceCalls?: number; totalSegments?: number; translatedSegments?: number; reusedSegments?: number;
}>;
export type TranslationTaskStats = Readonly<{
  totalBatches: number;
  doneBatches: number;
  failedBatches: number;
  pendingBatches: number;
  processingBatches: number;
  totalSegments: number;
  translatedSegments: number;
  reusedSegments: number;
  serviceCalls: number;
  estimatedChars: number;
  estimatedTokens: number;
}>;

// ---------------------------------------------------------------------------
// Glossary contracts
// ---------------------------------------------------------------------------
export type GlossaryTermStatus = 'forced' | 'preferred' | 'candidate' | 'pending' | 'disabled';
export type GlossaryTermCategory = 'person' | 'place' | 'organization' | 'item' | 'term' | 'title' | 'fixed_expression' | 'custom';
export type GlossaryScope = 'global' | 'book';

export type GlossaryTerm = Readonly<{
  id: Id;
  source: string;
  target: string;
  sourceLanguage?: string;
  targetLanguage?: string;
  category: GlossaryTermCategory;
  status: GlossaryTermStatus;
  variants?: readonly string[];
  caseSensitive?: boolean;
  notes?: string;
  userConfirmed: boolean;
  createdAt: number;
  updatedAt: number;
}>;

export type Glossary = Readonly<{
  schemaVersion: 1;
  id: Id;
  scope: GlossaryScope;
  bookId?: Id;
  name: string;
  sourceLanguage?: string;
  targetLanguage?: string;
  version: number;
  revision: number;
  terms: readonly GlossaryTerm[];
  createdAt: number;
  updatedAt: number;
}>;

export type ResolvedGlossaryTerm = Readonly<{
  term: GlossaryTerm;
  glossaryId: Id;
  scope: GlossaryScope;
  priorityScore: number;
}>;

// ---------------------------------------------------------------------------
// Candidate comparisons & execution validation contracts
// ---------------------------------------------------------------------------
export type TranslationCandidate = Readonly<{
  schemaVersion: 1;
  id: Id;
  taskId: Id;
  documentId: Id;
  bookId: Id;
  sourceLanguage: string;
  targetLanguage: string;
  scope: TranslationSelection;
  createdAt: number;
  segments: readonly Readonly<{
    segmentId: Id;
    sourceHash: string;
    targetText: string;
    targetLayer: TranslationTargetSourceKind;
    provenance: TranslationProvenance;
  }>[];
}>;

export type TranslationValidationCode =
  | 'INVALID_STRUCTURE'
  | 'MISSING_SEGMENTS'
  | 'DUPLICATE_SEGMENT_IDS'
  | 'UNKNOWN_SEGMENT_IDS'
  | 'EMPTY_TRANSLATION'
  | 'WRONG_LANGUAGE'
  | 'ABNORMAL_LENGTH'
  | 'TRUNCATED_TRANSLATION'
  | 'UNEXPECTED_EXPLANATION'
  | 'PROVIDER_REFUSAL'
  | 'HTTP_ERROR'
  | 'INVALID_JSON';

export type TranslationBatchValidation =
  | Readonly<{ ok: true; translations: readonly Readonly<{ segmentId: Id; text: string }>[] }>
  | Readonly<{ ok: false; code: TranslationValidationCode; detail?: string; missingIds?: readonly Id[]; unknownIds?: readonly Id[]; duplicateIds?: readonly Id[] }>;

export const TRANSLATION_COST_STATES: readonly TranslationCostState[] = ['free', 'estimated', 'reserved', 'confirmed', 'estimated_only', 'uncertain', 'released'];
export const TRANSLATION_TRUST_BOUNDARY: Readonly<{ translationNeverMutatesOriginalText: true; unknownCostIsNotFree: true }> = Object.freeze({
  translationNeverMutatesOriginalText: true,
  unknownCostIsNotFree: true,
});
export type { Id as TranslationId };
