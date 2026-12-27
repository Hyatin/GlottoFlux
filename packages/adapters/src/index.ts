import type { Clock, OperationEnvelope, SyncPort, SyncResult } from '@glottoflux/contracts';
/** Virtual time is explicitly advanced by tests only; no wall-clock dependency. */
export class VirtualClock implements Clock {
  #now = 0;
  nowMs(): number { return this.#now; }
  advance(ms: number): number {
    if (!Number.isSafeInteger(ms) || ms < 0 || !Number.isSafeInteger(this.#now + ms)) throw new RangeError('INVALID_CLOCK_ADVANCE');
    this.#now += ms;
    return this.#now;
  }
}
/** Keeps pending outbox owned by the checkpoint store. Never falsely acknowledges remote sync. */
export class LocalOnlySync implements SyncPort {
  async exchange(pending: readonly OperationEnvelope[]): Promise<SyncResult> {
    return {kind:'local_only',pendingCount:pending.length};
  }
}
export * from './fixture.ts';
