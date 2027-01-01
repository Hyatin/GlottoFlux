/**
 * Phase II-5A cross-language edition alignment contracts.
 * Alignment revisions store anchors/metadata only; they never duplicate full source text.
 * Automatic structural/length/DP matches are candidates, never semantic verification or user confirmation.
 */
import type { Id } from './model.ts';

export type EditionRole = 'original' | 'translation' | 'parallel' | 'audio_source' | 'other';
export type AlignmentReviewState =
  | 'unmatched'
  | 'structurally_aligned'
  | 'inferred'
  | 'needs_review'
  | 'user_confirmed'
  | 'verified';

export type ChapterStructureKind = 'front_matter' | 'prologue' | 'volume' | 'chapter' | 'epilogue' | 'appendix' | 'notes' | 'unknown';

export type AlignmentWork = Readonly<{
  schemaVersion: 1;
  id: Id;
  title?: Id;
  createdAt: number;
  updatedAt: number;
  revision: number;
}>;

export type AlignmentEdition = Readonly<{
  schemaVersion: 1;
  id: Id;
  workId: Id;
  /** Existing local text book identifier (source document remains immutable in text store). */
  bookId: Id;
  /** Anonymous local label; never required to include actual private file name. */
  label: string;
  language: string;
  role: EditionRole;
  sourceRevision: number;
  contentIdentity?: Id;
  structureIdentity?: Id;
  createdAt: number;
  updatedAt: number;
}>;

export type SemanticAnchor = Readonly<{
  id: Id;
  editionId: Id;
  bookId: Id;
  chapterId: Id;
  chapterIndex: number;
  chapterTitleHash?: Id;
  chapterKind?: ChapterStructureKind;
  volumeIndex?: number;
  paragraphIndex: number;
  sentenceIndex: number;
  ordinal: number;
  charStart: number;
  charEnd: number;
  textHash: Id;
  charCount: number;
}>;

export type AlignmentEvidenceKind =
  | 'structural_marker'
  | 'chapter_order'
  | 'length'
  | 'numeric_marker'
  | 'punctuation'
  | 'quotes_dialogue'
  | 'shared_token'
  | 'paragraph_context'
  | 'sequence_dp'
  | 'manual_anchor'
  | 'protected_confirmed'
  | 'semantic_l4'
  | 'model_l5';

export type AlignmentEvidence = Readonly<{
  kind: AlignmentEvidenceKind;
  score: number;
  detail?: string;
}>;

export type AlignmentGroup = Readonly<{
  id: Id;
  left: readonly SemanticAnchor[];
  right: readonly SemanticAnchor[];
  state: AlignmentReviewState;
  /** Numeric heuristic score (0..1), NOT an accuracy guarantee. */
  score: number;
  evidence: readonly AlignmentEvidence[];
  /** True when a human explicitly confirmed this exact group/range. */
  userConfirmed: boolean;
  manual?: true;
  protected?: boolean;
  note?: Id;
  updatedAt: number;
}>;

export type ChapterAlignment = Readonly<{
  id: Id;
  leftChapterId: Id;
  leftChapterIndex: number;
  rightChapterId?: Id;
  rightChapterIndex?: number;
  state: AlignmentReviewState;
  score: number;
  evidence: readonly AlignmentEvidence[];
  orderDelta?: number;
  /** True if chapter indices are not monotonic with neighbors (requires review). */
  orderAnomaly?: boolean;
  sentenceGroups: number;
  unmatchedLeft: number;
  unmatchedRight: number;
  stale?: true;
}>;

export type AlignmentLocalRange = Readonly<{
  leftChapterId: Id;
  rightChapterId?: Id;
  leftSentenceStart: number;
  leftSentenceEnd: number;
  rightSentenceStart: number;
  rightSentenceEnd: number;
}>;

export type AlignmentUndoEntry = Readonly<{
  label: string;
  at: number;
  before: readonly AlignmentGroup[];
  after: readonly AlignmentGroup[];
}>;

export type AlignmentRevision = Readonly<{
  schemaVersion: 1;
  id: Id;
  workId: Id;
  leftEditionId: Id;
  rightEditionId: Id;
  /** Monotonic CAS revision for two-tab conflict protection. */
  revision: number;
  algorithmVersion: Id;
  leftSourceRevision: number;
  rightSourceRevision: number;
  createdAt: number;
  updatedAt: number;
  chapters: readonly ChapterAlignment[];
  groups: readonly AlignmentGroup[];
  unmatchedLeftAnchors: readonly SemanticAnchor[];
  unmatchedRightAnchors: readonly SemanticAnchor[];
  localRanges?: readonly AlignmentLocalRange[];
  undoStack?: readonly AlignmentUndoEntry[];
  warnings?: readonly string[];
  /** Marks revision stale after either source edition changed. */
  staleReason?: Id;
  stats?: Readonly<{
    leftChapters: number; rightChapters: number; matchedChapters: number;
    leftSentences: number; rightSentences: number; groups: number;
    confirmedGroups: number; needsReviewGroups: number; inferredGroups: number;
    unmatchedLeft: number; unmatchedRight: number;
  }>;
}>;

export type AlignmentTaskKind = 'full' | 'chapter' | 'range' | 'local_recompute';
export type AlignmentTaskState = 'queued' | 'processing' | 'paused' | 'cancelled' | 'complete' | 'failed';

export type AlignmentTask = Readonly<{
  schemaVersion: 1;
  id: Id;
  workId: Id;
  leftEditionId: Id;
  rightEditionId: Id;
  kind: AlignmentTaskKind;
  state: AlignmentTaskState;
  /** Units are aligned chapter pairs/items; progress is bounded, no permanent execution history. */
  totalUnits: number;
  completedUnits: number;
  windowStart: number;
  windowEnd: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
  errorCode?: Id;
  resultRevisionId?: Id;
}>;

/** L4/L5 boundaries: this round defines interfaces only; no model download or external call. */
export type AlignmentProviderKind = 'semantic_l4' | 'model_l5';
export type AlignmentProviderRequest = Readonly<{
  leftTexts: readonly string[];
  rightTexts: readonly string[];
  leftLanguage: string;
  rightLanguage: string;
  context?: string;
}>;
export type AlignmentProviderResponse = Readonly<{
  scores: readonly number[];
  evidence?: readonly string[];
}>;
export type AlignmentProvider = Readonly<{
  kind: AlignmentProviderKind;
  id: Id;
  enabled: boolean;
  localOnly: boolean;
  score(request: AlignmentProviderRequest): Promise<AlignmentProviderResponse>;
}>;

export const ALIGNMENT_TRUST_STATES: readonly AlignmentReviewState[] = ['user_confirmed', 'verified'];
export function isTrustedAlignmentState(state: AlignmentReviewState): boolean {
  return state === 'user_confirmed' || state === 'verified';
}
