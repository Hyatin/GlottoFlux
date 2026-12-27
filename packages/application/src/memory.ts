import { reduce, Block, token, type Session, type Book, type Input } from '@glottoflux/core';
import type { AudioCommand, OperationEnvelope, OperationPayload } from '@glottoflux/contracts';
import { validateOperationEnvelope } from '@glottoflux/contracts';

type Delta = ReturnType<typeof reduce>;
type Row = Omit<Delta, 'state' | 'commands'> & {
  operation: OperationEnvelope;
  payload: OperationPayload;
  input: Input;
  writerFence: number;
};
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
    if (initial.cp.revision !== 0 || initial.cp.storyCursor !== initial.cp.journeyStart)
      throw new Block('NOT_INITIAL');
    this.#state = structuredClone(initial);
    this.#device = device;
    const p = initial.cp.activePolicy;
    this.#policies.set(JSON.stringify([p.id, p.revision]), JSON.stringify(p));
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
      const c = db.#state.cp;
      if (row.writerFence !== c.writerFence) {
        if (
          !Number.isSafeInteger(row.writerFence) ||
          row.writerFence < c.writerFence ||
          row.input.kind !== 'restore'
        )
          throw new Block('INVALID_FENCE');
        c.writerFence = row.writerFence;
      }
      db.dispatch(windowFor(db.snapshot()), c, row.input);
      if (JSON.stringify(db.#rows.at(-1)) !== JSON.stringify(row)) throw new Block('INCONSISTENT_HISTORY');
    }
    db.#halted = true;
    return db;
  }
  get halted() {
    return this.#halted;
  }
  takeover(acknowledgeReplay: boolean) {
    if (!acknowledgeReplay) throw new Block('READ_ONLY');
    this.#state.cp.writerFence++;
    this.#halted = true;
    return this.snapshot();
  }
  dispatch(book: Book, expected: Expected, input: Input) {
    const c = this.#state.cp;
    if (c.writerFence !== expected.writerFence || c.revision !== expected.revision)
      throw new Block('CONFLICT');
    if (this.#halted && input.kind !== 'restore') throw new Block('RESTORE_REQUIRED');
    const policy = input.kind === 'policy_request' ? input.request.policy : undefined;
    const key = policy ? JSON.stringify([policy.id, policy.revision]) : '';
    if (policy && this.#policies.has(key) && this.#policies.get(key) !== JSON.stringify(policy))
      throw new Block('POLICY_VERSION_CONFLICT');
    const { state, commands, ...delta } = reduce(book, this.#state, input);
    let f = c.storyCursor;
    for (const entry of delta.ledger) {
      if (entry.range.start !== f || entry.range.end <= f) throw new Block('LEDGER_CONFLICT');
      f = entry.range.end;
    }
    if (f !== state.cp.storyCursor || delta.events.some((e, i) => e.sequence !== c.eventWatermark + i + 1))
      throw new Block('WATERMARK_CONFLICT');
    const localSequence = state.cp.revision,
      operationId = JSON.stringify([this.#device, c.journeyId, localSequence]);
    const operation: OperationEnvelope = {
      schemaVersion: 1,
      operationId,
      actorId: book.context.localActorId,
      deviceId: this.#device,
      journeyId: c.journeyId,
      contextId: c.contextId,
      contentVersionId: book.content.id,
      localSequence,
      expectedRevision: c.revision,
      kind: input.kind,
      payloadRef: operationId,
    };
    if (!validateOperationEnvelope(operation).ok) throw new Block('INVALID_OPERATION');
    const payload: OperationPayload = {
      schemaVersion: 1,
      id: operationId,
      kind: input.kind,
      data: {
        revision: localSequence,
        watermark: state.cp.eventWatermark,
        storyCursor: f,
        policyId: state.cp.activePolicy.id,
        policyRevision: state.cp.activePolicy.revision,
      },
    };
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
    const row = structuredClone({ ...delta, input: safe, operation, payload, writerFence: c.writerFence });
    if (this.failNext) {
      this.failNext = false;
      this.#halted = true;
      const safety: AudioCommand[] = c.focus ? [{ kind: 'stop', token: token(c.focus.job) }] : [];
      return { kind: 'unavailable' as const, commands: safety };
    }
    if (policy) this.#policies.set(key, JSON.stringify(policy));
    this.#rows.push(row);
    this.#state = state;
    this.#halted = false;
    return { kind: 'committed' as const, commands: structuredClone(commands) };
  }
}
