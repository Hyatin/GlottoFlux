import type {
  SessionStore,
  Clock,
  IdFactory,
  OutboxPort,
  ContentRepository,
  RepresentationResolver,
  MediaRepository,
  AudioAdapter,
  EventSink,
  SessionScheduler,
  SyncPort,
  WriterLeasePort,
  PlaybackSnapshot,
  Policy,
  Result,
  SwitchRequest,
} from '@glottoflux/contracts';
/** Composition boundary: no concrete scheduler or DB selected in I-A. */
export interface ApplicationPorts {
  readonly content: ContentRepository;
  readonly resolver: RepresentationResolver;
  readonly media: MediaRepository;
  readonly audio: AudioAdapter;
  readonly scheduler: SessionScheduler;
  readonly clock: Clock;
  readonly ids: IdFactory;
  readonly outbox: OutboxPort;
  readonly sessions: SessionStore;
  readonly events: EventSink;
  readonly sync: SyncPort;
  readonly writerLease: WriterLeasePort;
}
/** UI can issue intents, never write the story cursor directly. I-B implements the coordinator. */
export interface PlaybackController {
  subscribe(listener: (snapshot: PlaybackSnapshot) => void): () => void;
  play(): Promise<Result<void>>;
  pause(): Promise<Result<void>>;
  requestPolicy(request: SwitchRequest): Promise<Result<void>>;
  cancelPending(requestId: string): Promise<Result<void>>;
  preview(policy: Policy): Promise<Result<PlaybackSnapshot>>;
  seekExplicit(ordinal: number, reason: string): Promise<Result<void>>;
}
export * from './memory.ts';
export * from './transfer.ts';
export * from './resume.ts'
export * from './floor.ts';
export * from './axis.ts';
export * from './retarget.ts';
export * from './processing.ts';
export * from './budget.ts';
export * from './sharing.ts';
export * from './boundaries.ts';
export * from './direct.ts';
export * from './alignment.ts';
export * from './service-center.ts';
export * from './service-adapters.ts';
export * from './credentials.ts';
export * from './browser-native.ts';

export * from './executor.ts';

export * from './text-content.ts';

export * from './audio-source.ts';

export * from './asr.ts';
export * from './mp3.ts';
export * from './alignment-assist.ts';
export * from './translation.ts';
export * from './alignment-versions.ts';
export { extractChapterMarker, normalizeNumberTokens, parseNumericToken, romanToInt, chineseNumberToInt, textShapeFeatures } from './alignment-features.ts';
