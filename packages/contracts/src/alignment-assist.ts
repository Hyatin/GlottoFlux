/**
 * Phase II-4B.2 original-text-assisted alignment contracts (lexical candidate only).
 * Layers are strictly separated: original_text, raw_asr, corrected_transcript,
 * alignment_candidate and user_confirmed_alignment. Candidates are never automatically
 * promoted to trusted forced completion and never overwrite the original source text.
 */
export type AlignmentLayer = 'original_text' | 'raw_asr' | 'corrected_transcript' | 'alignment_candidate' | 'user_confirmed_alignment';
export type AlignmentScript = 'simplified' | 'traditional' | 'mixed' | 'latin' | 'unknown';
export type AlignmentMappingKind = 'one_to_one' | 'one_to_many' | 'many_to_one' | 'partial' | 'unmatched';
export type AlignmentGapKind = 'original_missing' | 'original_addition' | 'transcript_extra' | 'unknown';

export type NormalizedTextUnit = Readonly<{
  text: string;
  /** Original UTF-16 offsets [start,end) for this unit. */
  originalStart: number;
  originalEnd: number;
  normalizedStart: number;
  normalizedEnd: number;
}>;

export type NormalizedTextView = Readonly<{
  originalText: string;
  normalized: string;
  /** For each normalized char index -> original UTF-16 index; reversible offset mapping. */
  normalizedToOriginal: readonly number[];
  /** For each original UTF-16 index -> normalized index or -1 when skipped (punctuation/space). */
  originalToNormalized: readonly number[];
  units: readonly NormalizedTextUnit[];
  normalization: Readonly<{ caseFold: boolean; punctuationStripped: boolean; traditionalFolded: boolean; digitsKept: boolean }>;
}>;

export type AlignmentCandidateSegment = Readonly<{
  id: string;
  transcriptSegmentId?: string;
  transcriptText: string;
  originalStart: number;
  originalEnd: number;
  originalText: string;
  normalizedStart: number;
  normalizedEnd: number;
  confidence: number;
  kind: AlignmentMappingKind;
  matchedUnits: number;
  originalUnits: number;
  transcriptUnits: number;
  notes?: readonly string[];
}>;

export type AlignmentGap = Readonly<{
  id: string;
  kind: AlignmentGapKind;
  originalStart?: number;
  originalEnd?: number;
  originalText?: string;
  transcriptSegmentId?: string;
  transcriptText?: string;
  reason?: string;
}>;

export type AlignmentCandidateMetrics = Readonly<{
  method: 'lexical_local_alignment_v1';
  rawNormalizedSimilarity: number;
  simplifiedNormalizedSimilarity: number;
  traditionalFoldChangedOriginal: number;
  traditionalFoldChangedTranscript: number;
  scriptDifferenceEvaluatedSeparately: true;
  matchedOriginalUnits: number;
  totalOriginalUnits: number;
  matchedTranscriptUnits: number;
  totalTranscriptUnits: number;
  confidence: number;
  numbersFiltered: boolean;
  punctuationRules: readonly string[];
}>;

export type AlignmentCandidate = Readonly<{
  schemaVersion: 1;
  id: string;
  bookId: string;
  language?: string;
  sourceLayer: 'alignment_candidate' | 'user_confirmed_alignment';
  status: 'candidate' | 'accepted' | 'rejected';
  acceptedByUser: boolean;
  /** Never true for automatic lexical candidates; this phase does not run neural forced alignment. */
  forcedCompletion: false;
  trustedAlignmentAuto: false;
  originalTextUnchanged: true;
  segments: readonly AlignmentCandidateSegment[];
  gaps: readonly AlignmentGap[];
  metrics: AlignmentCandidateMetrics;
  createdAt: number;
  decidedAt?: number;
  decisionNote?: string;
}>;

export type AlignmentAssistInput = Readonly<{
  id: string;
  bookId: string;
  language?: string;
  originalText: string;
  transcriptSegments: readonly Readonly<{ id?: string; text: string }>[];
  createdAt: number;
  options?: Readonly<{
    foldCase?: boolean;
    stripPunctuation?: boolean;
    foldTraditional?: boolean;
    keepDigits?: boolean;
    minConfidence?: number;
  }>;
}>;
export type AlignmentAcceptResult = Readonly<{ candidate: AlignmentCandidate; originalTextUnchanged: true }>;
