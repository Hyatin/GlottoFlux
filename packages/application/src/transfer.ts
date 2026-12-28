import {
  canonical,
  type Session,
  type SessionTransaction,
  type Book,
  type Input,
  validateSession,
} from '@glottoflux/contracts';
import { initial } from '@glottoflux/core';
import { prepareTransaction } from './memory.ts';
export type Fact = Pick<SessionTransaction, 'operation' | 'payload'>;
export type Page = { seed: Session; from: number; facts: Fact[]; guest: boolean };
export function seedFor(book: Book, s: Session) {
  const c = s.cp;
  if (
    !validateSession(s, book) ||
    canonical(initial(book, c.activePolicy, c.journeyId, c.runId, c.journeyStart)) !== canonical(s)
  )
    throw Error('BAD_SEED');
  return s;
}
export function reproduce(book: Book, source: Session, f: Fact) {
  const prev = structuredClone(source);
  const { writerFence, intent, intentVersion } = f.payload.data as unknown as {
    writerFence: number;
    intent: Input;
    intentVersion: number;
  };
  if (intentVersion !== 1 || !Number.isSafeInteger(writerFence) || writerFence < 1)
    throw Error('BAD_OPERATION');
  const fields: Record<Input['kind'], string[]> = {
    play: [],
    pause: [],
    retry: [],
    media: ['event'],
    continuous: ['enabled'],
    restore: ['runId', 'freshAttempt'],
    policy_request: ['request'],
    elapsed: ['ms', 'revision'],
    cancel: ['id'],
    seek_explicit: ['ordinal', 'reason'],
  };
  if (
    !Object.hasOwn(fields, intent.kind) ||
    Object.keys(intent).some((k) => k !== 'kind' && !fields[intent.kind].includes(k))
  )
    throw Error('BAD_INTENT');
  if (
    intent.kind === 'restore' &&
    intent.freshAttempt !== undefined &&
    typeof intent.freshAttempt !== 'boolean'
  )
    throw Error('BAD_RESTORE');
  if (intent.kind === 'media') {
    const e = intent.event;
    if (!['started', 'progress', 'paused', 'buffering', 'failed', 'ended'].includes(e.kind))
      throw Error('BAD_MEDIA');
    if ('mediaMs' in e && (!Number.isSafeInteger(e.mediaMs) || e.mediaMs < 0)) throw Error('BAD_POSITION');
  }
  prev.cp.writerFence = writerFence;
  const row = prepareTransaction(book, prev, intent, f.operation.deviceId).row;
  if (canonical({ operation: row.operation, payload: row.payload }) !== canonical(f)) throw Error('DIVERGED');
  return row;
}
