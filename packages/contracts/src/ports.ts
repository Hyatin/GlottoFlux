import type { Anchor, ChapterIndexPage, Checkpoint, ContentVersion, Digest, ExecutionToken, Exposure, Grain, Id, Job, LearningContext, MediaSlice, OperationEnvelope, OperationPayload, Policy, Range, Representation, Selector, StoryLedgerEntry, Structure, SwitchRequest } from './model.ts';
export type Result<T, E = DomainFailure> = Readonly<{ok: true; value: T} | {ok: false; error: E}>;
export type DomainFailure = Readonly<{code: string; path?: string; detail?: string}>;
export type ContentWindow = Readonly<{
  content: ContentVersion; range: Range; anchors: readonly Anchor[]; structures: readonly Structure[];
}>;
export interface ContentRepository {
  getVersion(versionId: Id): Promise<Result<ContentVersion>>;
  getChapterIndex(versionId: Id, pageSize: number, cursor?: string): Promise<Result<ChapterIndexPage>>;
  getWindow(range: Range): Promise<Result<ContentWindow>>;
}
export type Resolution = Readonly<
  {kind: 'ready'; representations: readonly Representation[]; slices: readonly MediaSlice[]} |
  {kind: 'missing' | 'unsafe_boundary' | 'incompatible'; requested: Range; reason: string; candidate?: Range}
>;
export interface RepresentationResolver {
  resolve(context: LearningContext, selector: Selector, range: Range): Promise<Resolution>;
}
export type MediaHandle = Readonly<{assetId: Id; assetVersion: Id; digest: Digest; playbackRef: string}>;
export interface MediaRepository {
  open(assetId: Id, assetVersion: Id, digest: Digest): Promise<Result<MediaHandle>>;
  release(handle: MediaHandle): void;
}
export type MediaEvent = Readonly<
  {kind: 'started' | 'paused' | 'ended' | 'buffering'; token: ExecutionToken; sequence: number; mediaMs: number} |
  {kind: 'progress'; token: ExecutionToken; sequence: number; fromMs: number; toMs: number; effectiveWallMs: number} |
  {kind: 'failed'; token: ExecutionToken; sequence: number; code: string}
>;
export type AudioCommand = Readonly<
  {kind: 'handoff'; previous: ExecutionToken; token: ExecutionToken; slice: MediaSlice; rate:number} |
  {kind: 'load'; token: ExecutionToken; slice: MediaSlice; rate: number} |
  {kind: 'play' | 'pause' | 'stop'; token: ExecutionToken} |
  {kind: 'seek'; token: ExecutionToken; mediaMs: number} |
  {kind: 'rate'; token: ExecutionToken; rate: number}
>;
export interface AudioAdapter {
  execute(command: AudioCommand): Promise<Result<void>>;
  subscribe(listener: (event: MediaEvent) => void): () => void;
}
export interface Clock { nowMs(): number }
/** Injected by application; replay may supply recorded IDs instead of generating them. */
export interface IdFactory { next(namespace: string): Id }
export type DomainEvent = Readonly<{
  eventId: Id; journeyId: Id; sequence: number; runId: Id; epoch: number;
  contentVersionId: Id; kind: string; reason?: string; evidence?: MediaEvent
}>;
export type SchedulerInput = Readonly<
  {kind: 'media'; event: MediaEvent} |
  {kind: 'policy_request'; request: SwitchRequest} |
  {kind: 'play' | 'pause' | 'gap_elapsed'} |
  {kind: 'seek_explicit'; ordinal: number; reason: string}
>;
export type SchedulerOutput = Readonly<{
  checkpoint: Checkpoint; commands: readonly AudioCommand[]; ledger: readonly StoryLedgerEntry[];
  exposures: readonly Exposure[]; events: readonly DomainEvent[]; operations: readonly OperationEnvelope[]; operationPayloads: readonly OperationPayload[];
}>;
/** @deprecated I-A only. Use SessionScheduler. */
export interface Scheduler {
  transition(checkpoint: Checkpoint, window: ContentWindow, input: SchedulerInput): Result<SchedulerOutput>;
}
export interface PartitionPlanner {
  next(window: ContentWindow, start: number, grain: Grain, policy: Policy): Result<Range>;
}
/** @deprecated I-A only. Use SessionTransaction. */
export type CommitTransaction = Readonly<{
  journeyId: Id; expectedRevision: number; expectedWriterFence: number;
  checkpoint: Checkpoint; ledger: readonly StoryLedgerEntry[]; exposures: readonly Exposure[];
  events: readonly DomainEvent[]; outbox: readonly OperationEnvelope[]; operationPayloads: readonly OperationPayload[]
}>;
export type CommitResult = Readonly<
  {kind: 'committed'; revision: number} | {kind: 'conflict' | 'unavailable'; reason: string}
>;
/** @deprecated I-A only. Use SessionStore. */
export interface CheckpointStore {
  load(journeyId: Id): Promise<Result<Checkpoint | null>>;
  commit(transaction: CommitTransaction): Promise<CommitResult>;
}
export interface EventSink { record(event: DomainEvent): void }
export type SyncResult = Readonly<
  {kind: 'local_only'; pendingCount: number} |
  {kind: 'synced'; acknowledged: readonly Id[]; remoteOperations: readonly OperationEnvelope[]} |
  {kind: 'conflict'; local: readonly Id[]; remote: readonly Id[]; reason: string} |
  {kind: 'unavailable'; reason: string}
>;
export interface SyncPort {
  exchange(pending: readonly OperationEnvelope[], cursor?: string): Promise<SyncResult>;
}
export interface OutboxPort {
  readPending(journeyId: Id, limit: number): Promise<Result<readonly OperationEnvelope[]>>;
  loadPayload(payloadRef: Id): Promise<Result<OperationPayload>>;
  acknowledge(journeyId: Id, operationIds: readonly Id[], expectedFence: number): Promise<Result<void>>;
}
export interface WriterLeasePort {
  acquire(journeyId: Id, deviceId: Id): Promise<Result<{fence: number}>>;
  renew(journeyId: Id, fence: number): Promise<Result<void>>;
  takeover(journeyId: Id, deviceId: Id, acknowledgedReplayRisk: boolean): Promise<Result<{fence: number}>>;
  release(journeyId: Id, fence: number): Promise<void>;
}
export type PlaybackSnapshot = Readonly<{checkpoint: Checkpoint; nextJob?: Job; blockedReason?: DomainFailure}>;

/** Only local references cross the port. Remote processors require a task-scoped grant. */
export type ProcessingTask = {
  id:string; kind:'parse'|'translate'|'speech'|'align'|'package'|'backup';
  inputRefs:readonly string[]; version:string; resumeRef?:string
} & ({destination:'local'}|{destination:'remote';origin:string;approvedFields:readonly string[];consentRef:string})
export interface ProcessingPort {
  run(task:ProcessingTask,progress:(done:number,total:number)=>void):Promise<{status:'saved'|'cancelled'|'failed';localRefs:readonly string[];resumeRef?:string}>
  cancel(taskId:string):void
}
