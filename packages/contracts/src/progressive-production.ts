/**
 * Phase II-6.0 progressive content production & TTS architecture contracts (design-only this round).
 * No real TTS provider call, no model download, no batch TTS implementation.
 */
import type { Id } from './model.ts';

/** Four formal content entry paths converge into one semantic content model + playback scheduler. */
export type ContentEntryPath =
  | 'single_language_text'        // A: text -> segmentation -> translation -> speech
  | 'multilingual_existing_text'  // B: existing editions -> alignment -> speech (no unnecessary retranslation)
  | 'original_audio'              // C: original audio -> ASR -> correction -> translation -> other-language speech; keep user original
  | 'mixed_text_audio_translation'; // D: mixed text/translation/audio -> align -> only fill missing assets

export type ProductionPriority =
  | 'user_explicit_request'       // 1. current explicit user request
  | 'playback_current_and_imminent_gap' // 2. current playback position & imminent missing assets
  | 'next_chapter_prefetch_window' // 3. next chapter / bounded prefetch window
  | 'user_selected_scope'         // 4. explicit production range
  | 'background_remaining';       // 5. other background content

export const PRODUCTION_PRIORITY_ORDER: readonly ProductionPriority[] = [
  'user_explicit_request', 'playback_current_and_imminent_gap', 'next_chapter_prefetch_window', 'user_selected_scope', 'background_remaining',
];

export type ContentAssetRole =
  | 'source_original_text'
  | 'source_corrected_transcript'
  | 'source_original_audio'
  | 'target_learning_full_text'
  | 'native_full_text'
  | 'native_simplified_text'
  | 'native_summary_text'
  | 'native_explanation_text'
  | 'imported_translation'
  | 'machine_translation'
  | 'user_corrected_translation'
  | 'user_confirmed_translation'
  | 'tts_target_learning_audio'
  | 'tts_native_full_audio'
  | 'tts_native_simplified_audio'
  | 'tts_native_summary_audio'
  | 'tts_native_explanation_audio'
  | 'aligned_relation'
  | 'glossary'
  | 'playback_policy';

export type ProductionAssetRef = Readonly<{
  id: Id;
  role: ContentAssetRole;
  contentVersionId: Id;
  bookId?: Id;
  chapterId?: Id;
  semanticWindowId?: Id;
  language?: string;
  voiceId?: Id;
  modelId?: Id;
  modelVersion?: Id;
  synthesisRate?: number; // model synthesis rate; distinct from player playback rate
  derivedFrom?: readonly Id[];
  sourceRevision?: number;
  provenance?: Id;
  createdAt: number;
}>;

export type ProductionInvalidationCause =
  | 'playback_grain_changed'
  | 'repeat_count_changed'
  | 'language_order_changed'
  | 'playback_gap_changed'
  | 'playback_rate_changed'
  | 'translation_text_edited'
  | 'voice_changed'
  | 'model_changed'
  | 'source_revision_changed'
  | 'alignment_changed'
  | 'glossary_changed';

/** Pure invalidation contract: player-only policy changes never invalidate translation/TTS assets. */
export const PRODUCTION_INVALIDATION_RULES: Readonly<Record<ProductionInvalidationCause, readonly ContentAssetRole[]>> = Object.freeze({
  playback_grain_changed: [],
  repeat_count_changed: [],
  language_order_changed: [],
  playback_gap_changed: [],
  playback_rate_changed: [],
  translation_text_edited: ['tts_target_learning_audio', 'tts_native_full_audio', 'tts_native_simplified_audio', 'tts_native_summary_audio', 'tts_native_explanation_audio'],
  voice_changed: ['tts_target_learning_audio', 'tts_native_full_audio', 'tts_native_simplified_audio', 'tts_native_summary_audio', 'tts_native_explanation_audio'],
  model_changed: ['machine_translation', 'tts_target_learning_audio', 'tts_native_full_audio', 'tts_native_simplified_audio', 'tts_native_summary_audio', 'tts_native_explanation_audio'],
  source_revision_changed: ['source_original_text', 'source_corrected_transcript', 'target_learning_full_text', 'native_full_text', 'native_simplified_text', 'native_summary_text', 'native_explanation_text', 'aligned_relation', 'machine_translation', 'tts_target_learning_audio', 'tts_native_full_audio', 'tts_native_simplified_audio', 'tts_native_summary_audio', 'tts_native_explanation_audio'],
  alignment_changed: ['aligned_relation'],
  glossary_changed: ['machine_translation', 'tts_target_learning_audio', 'tts_native_full_audio', 'tts_native_simplified_audio', 'tts_native_summary_audio', 'tts_native_explanation_audio'],
});

export type ProgressiveWindow = Readonly<{
  id: Id;
  bookId: Id;
  chapterId?: Id;
  chapterOrder: number;
  semanticStartOrdinal: number;
  semanticEndOrdinal: number;
  characterCount: number;
  estimatedAudioMs?: number;
  createdAt: number;
}>;

export type ProductionJob = Readonly<{
  schemaVersion: 1;
  id: Id;
  owner: Id;
  bookId: Id;
  entryPath: ContentEntryPath;
  scope: Readonly<{ kind: 'whole_book' } | { kind: 'chapter'; chapterId: Id } | { kind: 'window'; windowId: Id } | { kind: 'range'; semanticStart: number; semanticEnd: number }>;
  requestedRoles: readonly ContentAssetRole[];
  priority: ProductionPriority;
  state: 'queued' | 'processing' | 'paused' | 'waiting_network' | 'waiting_quota' | 'waiting_storage' | 'waiting_authorization' | 'partially_complete' | 'complete' | 'cancelled' | 'failed';
  limits: Readonly<{ maxConcurrency: number; maxMemoryBytes: number; maxStorageBytes: number; maxBudgetMinor?: number }>;
  completedUnits: number;
  totalUnits: number;
  completedAssetIds: readonly Id[];
  missingAssetRoles: readonly ContentAssetRole[];
  createdAt: number;
  updatedAt: number;
}>;

export type TtsProviderBoundary = Readonly<{
  providerId: Id;
  modelId: Id;
  modelVersion: Id;
  /** Must be project-local/loopback or authorized direct/hosted; never implicitly called. */
  execution: 'browser_local' | 'user_local_service' | 'authorized_provider_direct' | 'platform_managed_reserved';
  localOnlySafe: boolean;
  supportsSynthesisRate: boolean;
  supportsWordTiming: boolean;
  licenseRef?: Id;
}>;

export type SynthesisRequest = Readonly<{
  text: string;
  language: string;
  voiceId?: Id;
  synthesisRate?: number;
  format?: 'wav' | 'mp3' | 'opus';
  chapterId?: Id;
  windowId?: Id;
}>;
export type SynthesisResponse = Readonly<{
  audioRef: Id;
  durationMs: number;
  sampleRate?: number;
  format?: string;
  wordTimings?: readonly Readonly<{ startMs: number; endMs: number; text: string }>[];
  providerReceipt?: Id;
  costState?: 'free' | 'estimated' | 'confirmed' | 'uncertain' | 'released';
}>;
export interface ProgressiveSynthesisProvider {
  readonly boundary: TtsProviderBoundary;
  synthesize(request: SynthesisRequest): Promise<SynthesisResponse>;
}

export const PROGRESSIVE_AUTHORIZATION_BOUNDARY: Readonly<{ defaultStorageClient: true; accountSyncPrivateText: false; shareRequiresSeparateOptIn: true; ttsVendorCallsThisRound: 0 }> = Object.freeze({
  defaultStorageClient: true,
  accountSyncPrivateText: false,
  shareRequiresSeparateOptIn: true,
  ttsVendorCallsThisRound: 0,
});
