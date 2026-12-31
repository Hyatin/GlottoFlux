import {leaf} from './validation.ts'
import type {
  Checkpoint,
  ContentManifest,
  Exposure,
  OperationEnvelope,
  OperationPayload,
  Range,
  StoryLedgerEntry,
} from './model.ts';
import type { DomainEvent, AudioCommand, SchedulerInput, CommitResult, Result } from './ports.ts';
import { validateCheckpoint, validateRange } from './validation.ts';
export type Book = Pick<
  ContentManifest,
  'context' | 'content' | 'representations' | 'assets' | 'structures'
> & Pick<ContentManifest, 'tracks' | 'referenceTracks'>;
export type Input =
  | Exclude<SchedulerInput, { kind: 'play' | 'pause' | 'gap_elapsed' }>
  | { kind: 'play' | 'pause' | 'retry' }
  | { kind: 'cancel'; id: string }
  | { kind: 'elapsed'; ms: number; revision: number }
  | { kind: 'restore'; runId: string; freshAttempt?: boolean }
  | { kind: 'continuous'; enabled: boolean };
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
export type Session = {
  schemaVersion: 2;
  cp: Mutable<Checkpoint>;
  manifest: string;
  context: Book['context'];
  continuous: boolean;
  sequence: number;
  intent: number;
  evidence: string[];
  proofs: { event: DomainEvent; exposure: Exposure; rate: number }[];
  prefix?:{to:number,expected:number,wall:number};
  started: boolean;
  buffering?: boolean;
  deviationMs?: number;
  boundaryBlocked?: boolean;
  resumeAt?: number;
  problem?:
    | string
    | {
        requested: Range;
        actual: Range;
        failures: { step: string; reason: string; candidate: Range | undefined }[];
        deviationMs: number;
      };
};
export type SessionDelta = {
  state: Session;
  ledger: StoryLedgerEntry[];
  exposures: Exposure[];
  events: DomainEvent[];
};
export type SessionTransaction = SessionDelta & {
  expectedRevision: number;
  writerFence: number;
  input: Input;
  operation: OperationEnvelope;
  payload: OperationPayload;
};
export interface SessionScheduler {
  transition(book: Book, state: Session, input: Input): SessionDelta & { commands: AudioCommand[] };
}
export interface SessionStore {
  load(journeyId: string): Promise<Result<Session | null>>;
  commit(transaction: SessionTransaction): Promise<CommitResult>;
}
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
const uint = (n: number) => Number.isSafeInteger(n) && n >= 0;
export function plausible(from: number, to: number, wall: number, rate: number) {
  const expected = (to - from) / rate;
  return (
    uint(from) &&
    uint(to) &&
    to > from &&
    uint(wall) &&
    wall > 0 &&
    Math.abs(wall - expected) <= 2 + expected * 0.05
  );
}
export function validateSession(value: unknown, b: Book): value is Session {
  try {
    const s = value as Session,
      c = s.cp,
      f = c.focus,
      x = c.cycle;
    const allowed = [
      'schemaVersion',
      'cp',
      'manifest',
      'context',
      'continuous',
      'sequence',
      'intent',
      'evidence',
      'proofs',
      'started','prefix',
      'buffering',
      'deviationMs',
      'boundaryBlocked',
      'resumeAt',
      'problem',
    ];
    if (Object.keys(s).some((k) => !allowed.includes(k))) return false;
    if (s.problem !== undefined && typeof s.problem !== 'string') {
      const valid = (r: Range) => validateRange(r, b.content.id, b.content.anchorCount).ok;
      if (
        !valid(s.problem.actual) ||
        !valid(s.problem.requested) ||
        !Number.isSafeInteger(s.problem.deviationMs) ||
        !Array.isArray(s.problem.failures) ||
        !s.problem.failures.every(
          (z) =>
            typeof z.step === 'string' &&
            typeof z.reason === 'string' &&
            (!z.candidate || valid(z.candidate)),
        )
      )
        return false;
    }
    if (
      s.schemaVersion !== 2 ||
      s.manifest !== b.content.manifestDigest ||
      canonical(s.context) !== canonical(b.context) ||
      c.contextId !== b.context.id ||
      !validateCheckpoint(c, b.content.id, b.content.anchorCount).ok ||
      !uint(s.sequence) ||
      s.sequence === Number.MAX_SAFE_INTEGER ||
      !uint(s.intent) ||
      !c.writerFence ||
      c.eventWatermark < c.revision ||
      typeof s.continuous !== 'boolean' ||
      typeof s.started !== 'boolean' ||
      (s.buffering !== undefined && typeof s.buffering !== 'boolean') ||
      (s.boundaryBlocked !== undefined && typeof s.boundaryBlocked !== 'boolean') ||
      (s.deviationMs !== undefined && !Number.isSafeInteger(s.deviationMs)) ||
      (s.started && (c.status !== 'playing' || s.buffering || !s.sequence)) ||
      (c.status === 'ready' && (x || c.pending || c.storyCursor !== c.journeyStart)) ||
      (c.status === 'playing' && c.gap) ||
      (c.status === 'finished' && c.pending) ||
      (x && (c.storyCursor < x.range.start || c.storyCursor > x.range.end)) ||
      (s.buffering && c.status !== 'playing') ||
      (c.pending && c.pending.requestSequence !== s.intent) ||
      (s.boundaryBlocked && !c.pending) ||
      (c.gap && (!x || c.status === 'playing')) ||
      !Array.isArray(s.proofs) ||
      !Array.isArray(s.evidence) ||
      s.evidence.length !== s.proofs.length ||
      new Set(s.evidence).size !== s.evidence.length
    )
      return false;
    if (
      s.resumeAt !== undefined &&
      (!x ||
        f ||
        !uint(s.resumeAt) ||
        s.resumeAt < leaf(x).start ||
        s.resumeAt >= leaf(x).end ||
        !['paused', 'blocked'].includes(c.status))
    )
      return false;
    if (!f) return !s.prefix && !s.evidence.length && (!x || s.resumeAt !== undefined);
    const j = f.job,
      a = j.slice,
      p = c.activePolicy;
    if (
      (c.gap && f.confirmedMediaMs !== a.startMs) ||
      (x && (x.sliceIndex === 0) !== (leaf(x).start === a.range.start)) ||
      (j.primary && a.range.start > c.storyCursor)
    )
      return false;
    if (
      !x ||
      x.repeatIndex !== j.repeatIndex ||
      x.cycleIndex !== j.cycleIndex ||
      canonical(leaf(x)) !== canonical(j.groupRange) ||
      p.steps[x.stepIndex]?.id !== j.stepId ||
      f.confirmedMediaMs >= a.endMs ||
      c.status === 'ready'
    )
      return false;
    const step = p.steps[x.stepIndex]!;
    const primary =
      p.advancement.kind==='review_only'?undefined:p.advancement.kind === 'explicit'
        ? p.advancement.stepId
        : (
            p.steps.find((z) => z.selector.role === 'target_full') ??
            p.steps.find((z) => z.selector.role === 'native_full')
          )?.id;
    if (
      j.primary !== (primary === j.stepId && !x.repeatIndex && !x.cycleIndex && !x.frames?.some(z=>z.cycle)) ||
      j.rate !== (step.rate ?? (step.selector.role === 'target_full' ? p.rates.target : p.rates.native))
    )
      return false;
    let at = a.startMs,
      last = 0;
    if(s.prefix){
      const {to,expected,wall}=s.prefix;
      if(!uint(to)||to<=at||to>=a.endMs||!uint(wall)||!Number.isFinite(expected)||expected<(to-at)/2.5||expected>(to-at)*2||Math.abs(expected-wall)>2+expected*.05)return false;
      at=to;
    }
    for (const [i, { event, exposure, rate }] of s.proofs.entries()) {
      const e = event.evidence;
      if (
        !Number.isFinite(rate) ||
        rate < 0.5 ||
        rate > 2.5 ||
        event.kind !== 'MEDIA_PROGRESS' ||
        event.eventId !== s.evidence[i] ||
        event.journeyId !== c.journeyId ||
        event.contentVersionId !== b.content.id ||
        !uint(event.sequence) ||
        event.sequence <= last ||
        event.sequence > c.eventWatermark ||
        e?.kind !== 'progress' ||
        e.token.digest !== a.digest ||
        e.token.runId !== event.runId ||
        e.token.epoch !== event.epoch ||
        !uint(e.sequence) ||
        !e.sequence ||
        !plausible(e.fromMs, e.toMs, e.effectiveWallMs, rate) ||
        (e.token.attemptId === j.attemptId && e.sequence > s.sequence) ||
        e.fromMs !== at ||
        !uint(e.toMs) ||
        e.toMs <= at ||
        !uint(e.effectiveWallMs) ||
        !e.effectiveWallMs ||
        exposure.id !== event.eventId ||
        exposure.journeyId !== c.journeyId ||
        exposure.assetDigest !== a.digest ||
        exposure.attemptId !== e.token.attemptId ||
        exposure.startMs !== at ||
        exposure.endMs !== e.toMs ||
        exposure.effectiveWallMs !== e.effectiveWallMs ||
        exposure.role !== step.selector.role
      )
        return false;
      last = event.sequence;
      at = e.toMs;
    }
    return at === f.confirmedMediaMs;
  } catch {
    return false;
  }
}

// Compare identities and payloads only. Independent histories require an explicit future merge.
export function compareOperations(
  a: Pick<SessionTransaction, 'operation' | 'payload'>,
  b: Pick<SessionTransaction, 'operation' | 'payload'>,
) {
  const x = a.operation,
    y = b.operation;
  if (
    x.operationId !== y.operationId &&
    (x.deviceId !== y.deviceId || x.journeyId !== y.journeyId || x.localSequence !== y.localSequence)
  )
    return 'independent';
  return canonical(x) === canonical(y) && canonical(a.payload) === canonical(b.payload)
    ? 'duplicate'
    : 'conflict';
}
