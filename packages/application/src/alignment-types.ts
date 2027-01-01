export type {
  AlignmentProvider, AlignmentReviewState, ChapterStructureKind, SemanticAnchor, AlignmentLocalRange,
} from '@glottoflux/contracts';
export type AlignmentEditionInput = Readonly<{
  editionId: string; bookId: string; language: string; role?: 'original' | 'translation' | 'parallel' | 'audio_source' | 'other';
  chapters: readonly Readonly<{ id: string; index: number; title?: string; text: string }>[];
}>;
