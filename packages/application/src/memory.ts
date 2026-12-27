import { reduce, Block, token, type Session, type Book, type Input } from '@glottoflux/core';
import type { AudioCommand, OperationEnvelope, OperationPayload } from '@glottoflux/contracts';
import {
  canonical,
  type CommitResult,
  type SessionStore,
  type SessionTransaction,
  validateSession,
  validateOperationEnvelope,
} from '@glottoflux/contracts';

type Row = SessionTransaction;
type Expected = Pick<Session['cp'], 'revision' | 'writerFence'>;
// One instance per journey. No await or external effects in the CAS critical section.
export class MemoryJourney {
  #state: Session;
  #device: string;
  #rows: Row[] = [];
  #halted = false;
  #policies = new Map<string, string>();
  failNext = false;
  constructor(initial: Session, device: string) {
    if (
      initial.schemaVersion !== 2 ||
      initial.cp.focus ||
      initial.cp.cycle ||
      initial.evidence.length ||
      initial.proofs.length ||
      initial.sequence ||
      initial.started ||
      initial.cp.pending ||
      initial.cp.gap ||
      initial.intent ||
      !['ready', 'paused'].includes(initial.cp.status)
    )
      throw new Block('NOT_INITIAL');
    if (initial.cp.revision !== 0 || initial.cp.storyCursor !== initial.cp.journeyStart)
      throw new Block('NOT_INITIAL');
    this.#state = structuredClone(initial);
    this.#device = device;
    const p = initial.cp.activePolicy;
    this.#policies.set(canonical([p.id, p.revision]), canonical(p));
  }
  snapshot() {
    return structuredClone(this.#state);
  }
  history() {
    return structuredClone(this.#rows);
  }
  static replay(initial: Session, device: string, rows: readonly Row[], windowFor: (state: Session) => Book) {
    const db = new MemoryJourney(initial, device);
    for (const row of rows) {
      const c = db.snapshot().cp;
      if (row.writerFence !== c.writerFence) {
        if (
          !Number.isSafeInteger(row.writerFence) ||
          row.writerFence < c.writerFence ||
          row.input.kind !== 'restore'
        )
          throw new Block('INVALID_FENCE');
        c.writerFence = row.writerFence;
        db.#state = db.snapshot();
        db.#state.cp.writerFence = row.writerFence;
      }
      if (db.dispatch(windowFor(db.snapshot()), c, row.input).kind !== 'committed')
        throw new Block('INCONSISTENT_HISTORY');
      if (canonical(db.#rows.at(-1)) !== canonical(row)) throw new Block('INCONSISTENT_HISTORY');
    }
    db.#halted = true;
    return db;
  }
  get halted() {
    return this.#halted;
  }
  takeover(acknowledgeReplay: boolean) {
    if (!acknowledgeReplay) throw new Block('READ_ONLY');
    this.#state = structuredClone(this.#state);
    this.#state.cp.writerFence++;
    this.#halted = true;
    return this.snapshot();
  }
  prepare(book: Book, expected: Expected, input: Input) {
    const c = this.#state.cp;
    if (c.writerFence !== expected.writerFence || c.revision !== expected.revision)
      throw new Block('CONFLICT');
    if (this.#halted && input.kind !== 'restore') throw new Block('RESTORE_REQUIRED');
    const policy = input.kind === 'policy_request' ? input.request.policy : undefined;
    const key = policy ? canonical([policy.id, policy.revision]) : '';
    if (policy && this.#policies.has(key) && this.#policies.get(key) !== canonical(policy))
      throw new Block('POLICY_VERSION_CONFLICT');
    return prepareTransaction(book, this.#state, input, this.#device);
  }
  dispatch(book: Book, expected: Expected, input: Input, submitted?: Row) {
    let prepared: ReturnType<MemoryJourney['prepare']>;
    try {
      prepared = this.prepare(book, expected, input);
    } catch (e) {
      if (submitted || !(e instanceof Block) || !['INVALID_EVIDENCE', 'START_OFFSET'].includes(e.message))
        throw e;
      this.#halted = true;
      const safety: AudioCommand[] = [{ kind: 'stop', token: token(this.#state.cp.focus!.job) }];
      return { kind: 'rejected' as const, reason: e.message, commands: safety };
    }
    const { row, commands } = prepared;
    if (submitted && canonical(row) !== canonical(submitted)) throw new Block('INCONSISTENT_TRANSACTION');
    const c = this.#state.cp;
    const policy = row.input.kind === 'policy_request' ? row.input.request.policy : undefined;
    const key = policy ? canonical([policy.id, policy.revision]) : '';
    if (this.failNext) {
      this.failNext = false;
      this.#halted = true;
      const safety: AudioCommand[] =
        c.status === 'playing' && c.focus ? [{ kind: 'stop', token: token(c.focus.job) }] : [];
      return { kind: 'unavailable' as const, commands: safety };
    }
    if (policy) this.#policies.set(key, canonical(policy));
    this.#rows.push(row);
    this.#state = row.state;
    this.#halted = false;
    return { kind: 'committed' as const, commands: structuredClone(commands) };
  }
}

// The injected immutable window is an in-memory oracle for testing a submitted write set.
// Production persistence must not perform media I/O inside an IndexedDB transaction.
export class MemorySessionStore implements SessionStore {
  readonly #db: MemoryJourney;
  readonly #window: () => Book;
  constructor(seed: Session, device: string, window: () => Book) {
    if (!validateSession(seed, window())) throw new Block('INVALID_SESSION');
    this.#db = new MemoryJourney(seed, device);
    this.#window = window;
  }
  async load(journeyId: string) {
    const state = this.#db.snapshot();
    return { ok: true as const, value: state.cp.journeyId === journeyId ? state : null };
  }
  async commit(tx: SessionTransaction): Promise<CommitResult> {
    try {
      const book = this.#window();
      if (!validateSession(tx.state, book)) return { kind: 'conflict', reason: 'INVALID_SESSION' };
      const result = this.#db.dispatch(
        book,
        { revision: tx.expectedRevision, writerFence: tx.writerFence },
        tx.input,
        tx,
      );
      return result.kind === 'committed'
        ? { kind: 'committed', revision: tx.state.cp.revision }
        : { kind: 'unavailable', reason: 'WRITE_FAILED' };
    } catch (e) {
      return { kind: 'conflict', reason: e instanceof Block ? e.message : 'INVALID_TRANSACTION' };
    }
  }
}

// Commands are tentative until SessionStore.commit(row) succeeds.
export function prepareTransaction(book: Book, previous: Session, input: Input, device: string) {
  const c = previous.cp;
  const { state, commands, ...delta } = reduce(book, previous, input);
  let f = c.storyCursor;
  for (const entry of delta.ledger) {
    if (entry.range.start !== f || entry.range.end <= f) throw new Block('LEDGER_CONFLICT');
    f = entry.range.end;
  }
  if (f !== state.cp.storyCursor || delta.events.some((e, i) => e.sequence !== c.eventWatermark + i + 1))
    throw new Block('WATERMARK_CONFLICT');
  const localSequence = state.cp.revision,
    operationId = canonical([device, c.journeyId, localSequence]);
  const operation: OperationEnvelope = {
    schemaVersion: 1,
    operationId,
    actorId: book.context.localActorId,
    deviceId: device,
    journeyId: c.journeyId,
    contextId: c.contextId,
    contentVersionId: book.content.id,
    localSequence,
    expectedRevision: c.revision,
    kind: input.kind,
    payloadRef: operationId,
  };
  if (!validateOperationEnvelope(operation).ok) throw new Block('INVALID_OPERATION');
  const safe =
    input.kind === 'seek_explicit'
      ? { ...input, reason: 'explicit' }
      : input.kind === 'media' && input.event.kind === 'failed'
        ? {
            ...input,
            event: {
              ...input.event,
              code: input.event.code === 'ASSET_MISSING' ? 'ASSET_MISSING' : 'FAILED',
            },
          }
        : input;
  const payload: OperationPayload = {
    schemaVersion: 1,
    id: operationId,
    kind: input.kind,
    data: {
      scope: 'device_journey',
      intentVersion: 1,
      intent: JSON.parse(canonical(safe)),
      manifest: state.manifest,
      writerFence: c.writerFence,
      eventRefs: delta.events.map((x) => x.eventId),
      storyRefs: delta.ledger.map((x) => x.id),
      exposureRefs: delta.exposures.map((x) => x.id),
      revision: localSequence,
      watermark: state.cp.eventWatermark,
      storyCursor: f,
      policyId: state.cp.activePolicy.id,
      policyRevision: state.cp.activePolicy.revision,
    },
  };
  const row: Row = structuredClone({
    state,
    ...delta,
    input: safe,
    operation,
    payload,
    writerFence: c.writerFence,
    expectedRevision: c.revision,
  });
  return { row, commands };
}
