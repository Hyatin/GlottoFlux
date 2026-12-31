import type { ChapterReferenceTrack, SourceGraph } from './sources.ts';

/** Version 1 domain contracts. No browser, storage or provider dependency. */
export const SCHEMA_VERSION = 1 as const;
export type Id = string;
export type Digest = string;
export type Range = Readonly<{ contentVersionId: Id; start: number; end: number }>;
export type FullRole = 'target_full' | 'native_full';
export type Role = FullRole | 'native_support';
export type SupportKind = 'simplified' | 'summary' | 'explanation';
export type Quality = 'unreviewed' | 'reviewed' | 'rejected';
export type SourceDocument = Readonly<{
  id: Id; bookId: Id; language: string; digest: Digest; textRef: Id;
  provenanceRef: Id; rightsRef: Id;
}>;
export type ContentVersion = Readonly<{
  id: Id; bookId: Id; sourceDocumentId: Id; sourceLanguage: string;
  anchorCount: number; chapterIndex: Id; manifestDigest: Digest;
}>;
export type SourceLocator = Readonly<
  {kind: 'unicode_code_point'; start: number; end: number} |
  {kind: 'epub_resource'; resourceId: Id; start: number; end: number}
>;
export type Anchor = Readonly<{id: Id; ordinal: number; chapterId: Id; sourceLocator: SourceLocator}>;
export type Structure = Readonly<{
  id: Id; kind: 'phrase' | 'sentence' | 'paragraph' | 'semantic' | 'chapter'; range: Range
}>;
export type Track = Readonly<{
  id: Id; version: Id; contentVersionId: Id; language: string; role: FullRole; representationIndex: Id
}>;
/** A span may map multiple source anchors, or multiple spans may map one anchor.
 * Text offsets are Unicode code points in the independent representation text. */
export type TextSpan = Readonly<{id: Id; start: number; end: number; range: Range}>;
type RepresentationBase = Readonly<{
  id: Id; version: Id; range: Range; language: string;
  textRef: Id; textDigest: Digest; quality: Quality; provenanceRef: Id;
  contextRanges: readonly Range[]; spans: readonly TextSpan[];
}>;
export type Representation = RepresentationBase & (
  Readonly<{role: FullRole; kind: 'full'; trackVersion: Id; coverageKind: 'full'}> |
  Readonly<{role: 'native_support'; kind: 'simplified' | 'summary'; coverageKind: 'reduced'}> |
  Readonly<{role: 'native_support'; kind: 'explanation'; coverageKind: 'explanation'}>
);
export type Boundary = Readonly<
  {ordinal: number; mediaMs: number; status: 'trusted'; evidenceRef: Id} |
  {ordinal: number; status: 'unavailable'; evidenceRef: Id}
>;
export type MediaAsset = Readonly<{
  id: Id; version: Id; representationId: Id; representationVersion: Id;
  contentVersionId: Id; textDigest: Digest; mediaDigest: Digest; codec: string;
  durationMs: number; provenanceRef: Id;
  boundaries: readonly Boundary[];
} & (
  | {origin?: 'synthesized'; voiceRef: Id; synthesisParamsRef: Id}
  | {origin: 'original'; voiceRef?: never; synthesisParamsRef?: never}
)>;
export type LearningContext = Readonly<{
  id: Id; localActorId: Id; bookId: Id; contentVersionId: Id;
  targetTrackVersion: Id; nativeTrackVersion: Id
}>;
export type Grain = Readonly<
  {kind: 'phrase' | 'sentence' | 'paragraph' | 'semantic' | 'chapter'} |
  {kind: 'count'; sentences: number} |
  {kind: 'duration'; targetMs: number}
>;
export type MediaSelection = Readonly<{assetId: Id; assetVersion: Id}>;
export type Selector = Readonly<
  {role: FullRole; representationVersion?: Id; trackVersion?: Id; media?: MediaSelection} |
  {role: 'native_support'; supportKind: SupportKind; representationVersion?: Id; media?: MediaSelection}
>;
export type Step = Readonly<{
  display?: typeof import('./display.ts').overrides[number]; id: Id; selector: Selector; count: number; rate?: number; repeatGapMs?: number; gapAfterMs?: number
}>;
export type Advancement = Readonly<
  {kind: 'auto'} | {kind: 'explicit'; stepId: Id; allowReduced: boolean} | {kind: 'review_only'}
>;
export type Layer={lo:number;hi:number;grain:Grain;cycles:number;repeatGapMs?:number;stepGapMs?:number;cycleGapMs?:number;unitGapMs?:number}
export type Frame={start:number;end:number;cycle:number}
export type Policy = Readonly<{
  id: Id; revision: number; schemaVersion: typeof SCHEMA_VERSION; grain: Grain;
  hierarchy?:{version:1;layers:Layer[]}; steps: readonly Step[]; cycleCount: number; rates: Readonly<{default: number; target: number; native: number}>;
  repeatGapMs: number; stepGapMs: number; cycleGapMs: number; unitGapMs: number; advancement: Advancement
}>;
/** Internal IR is reserved for I-B/I-E; it is not an executable scheduler. */
export type StrategyNode = Readonly<
  {kind: 'partition'; grain: Grain; child: StrategyNode} |
  {kind: 'sequence'; children: readonly StrategyNode[]} |
  {kind: 'repeat'; count: number; gap: 'repeat' | 'cycle'; child: StrategyNode} |
  {kind: 'play'; step: Step; intent: 'primary_candidate' | 'nonadvancing'} |
  {kind: 'gap'; gap: 'repeat' | 'step' | 'cycle' | 'unit'; durationMs: number}
>;
export type SwitchRequest = Readonly<{
  id: Id; policy: Policy; requestSequence: number; when: 'now' | 'next_anchor' | 'next_cycle';
  disposition: 'cancel_pending' | 'preserve_pending'; approvedReplayPrefix?: Range
}>;
export type MediaSlice = Readonly<{
  assetId: Id; assetVersion: Id; digest: Digest; range: Range; startMs: number; endMs: number
}>;
export type ExecutionToken = Readonly<{runId: Id; epoch: number; attemptId: Id; logicalId: Id; digest: Digest}>;
export type Job = Readonly<{
  logicalId: Id; attemptId: Id; epoch: number; runId: Id; policyRevision: number;
  groupRange: Range; stepId: Id; cycleIndex: number; repeatIndex: number;
  slice: MediaSlice; primary: boolean; rate: number
}>;
export type StoryDisposition = 'full_target' | 'full_native' | 'reduced' | 'explicit_skip';
export type StoryLedgerEntry = Readonly<{
  id: Id; journeyId: Id; range: Range; disposition: StoryDisposition;
  evidenceEventIds: readonly Id[]; policyRevision: number
}>;
export type Exposure = Readonly<{
  id: Id; journeyId: Id; attemptId: Id; representationId: Id; representationVersion: Id;
  role: Role; assetDigest: Digest; startMs: number; endMs: number; effectiveWallMs: number; review: boolean
}>;
export type Checkpoint = Readonly<{
  schemaVersion: typeof SCHEMA_VERSION; contextId: Id; journeyId: Id; journeyStart: number;
  storyCursor: number; revision: number; runId: Id; epoch: number; activePolicy: Policy;
  pending?: SwitchRequest; status: 'ready' | 'playing' | 'gap' | 'paused' | 'blocked' | 'error' | 'finished';
  focus?: Readonly<{job: Job; confirmedMediaMs: number}>;
  cycle?: Readonly<{frames?:Frame[];range: Range; cycleIndex: number; stepIndex: number; repeatIndex: number; sliceIndex: number; primaryEvidenceRef?: Id}>;
  gap?: Readonly<{kind: 'repeat' | 'step' | 'cycle' | 'unit'; remainingMs: number; totalMs: number}>;
  eventWatermark: number; writerFence: number; reviewCheckpointRef?: Id
}>;
export type OperationEnvelope = Readonly<{
  schemaVersion: typeof SCHEMA_VERSION; operationId: Id; actorId: Id; deviceId: Id;
  journeyId: Id; contextId: Id; contentVersionId: Id; localSequence: number;
  expectedRevision: number; kind: string; payloadRef: Id
}>;
/** Production chapter paging is separate from the small whole-fixture manifest. */
export type ChapterIndexEntry = Readonly<{chapterId: Id; range: Range; manifestRef: Id; manifestDigest: Digest}>;
export type ChapterIndexPage = Readonly<{contentVersionId: Id; entries: readonly ChapterIndexEntry[]; nextCursor?: string}>;
export type ChapterManifest = Readonly<{
  schemaVersion: typeof SCHEMA_VERSION; contentVersionId: Id; chapter: ChapterIndexEntry;
  anchors: readonly Anchor[]; structures: readonly Structure[];
  representations: readonly Representation[]; assets: readonly MediaAsset[];
}>;
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | {readonly [key:string]:JsonValue};
/** Versioned operation body is persisted with the envelope, never a secret/whole book by default. */
export type OperationPayload = Readonly<{id: Id; schemaVersion: typeof SCHEMA_VERSION; kind: string; data: JsonValue}>;
/** Whole-document manifest is a reference/fixture transport, not a required in-memory representation. */
export type ContentManifest = Readonly<{
  schemaVersion: typeof SCHEMA_VERSION; source: SourceDocument; content: ContentVersion;
  anchors: readonly Anchor[]; structures: readonly Structure[]; tracks: readonly Track[];
  representations: readonly Representation[]; assets: readonly MediaAsset[];
  context: LearningContext;
  /** Phase II optional extensions; absent in v1 packages. */
  referenceTracks?: readonly ChapterReferenceTrack[];
  sourceGraph?: SourceGraph;
}>;
