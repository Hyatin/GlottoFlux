import { SCHEMA_VERSION } from './model.ts';
import type { Range } from './model.ts';
import type { DomainFailure, Result } from './ports.ts';

export const LIMITS = Object.freeze({
  repeat: 100,
  nodes: 256,
  depth: 8,
  rateMin: 0.5,
  rateMax: 2.5,
  gapMs: 60_000,
  sentenceCount: 1000,
  durationMin: 1000,
  durationMax: 3_600_000,
  lookaheadJobs: 3,
});
export type Obj = Record<string, unknown>;
class Invalid extends Error {
  constructor(readonly issue: DomainFailure) {
    super(issue.code);
  }
}
export function fail(code: string, path: string, detail?: string): never {
  throw new Invalid(detail === undefined ? { code, path } : { code, path, detail });
}
export function rec(x: unknown, p: string, allowed?: readonly string[]): Obj {
  if (
    typeof x !== 'object' ||
    x === null ||
    Array.isArray(x) ||
    (Object.getPrototypeOf(x) !== Object.prototype && Object.getPrototypeOf(x) !== null)
  )
    fail('EXPECTED_OBJECT', p);
  const o = x as Obj;
  if (allowed)
    for (const k of Object.keys(o)) if (!allowed.includes(k)) fail('UNKNOWN_FIELD', p + '.' + k);
  return o;
}
export function list(x: unknown, p: string, max = Number.MAX_SAFE_INTEGER): readonly unknown[] {
  if (!Array.isArray(x) || x.length > max) fail('INVALID_ARRAY', p);
  return x;
}
export function id(x: unknown, p: string): string {
  if (typeof x !== 'string' || x.trim().length === 0 || x.length > 512) fail('INVALID_ID', p);
  return x;
}
export function int(x: unknown, p: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < min || x > max)
    fail('INVALID_INTEGER', p);
  return x;
}
export function one<T extends string>(x: unknown, vals: readonly T[], p: string): T {
  if (typeof x !== 'string' || !(vals as readonly string[]).includes(x)) fail('INVALID_ENUM', p);
  return x as T;
}
export function bool(x: unknown, p: string): boolean {
  if (typeof x !== 'boolean') fail('INVALID_BOOLEAN', p);
  return x;
}
export function hash(x: unknown, p: string): string {
  if (typeof x !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(x)) fail('INVALID_DIGEST', p);
  return x;
}
export function lang(x: unknown, p: string): string {
  const s = id(x, p);
  try {
    if (Intl.getCanonicalLocales(s)[0] !== s) fail('INVALID_LANGUAGE', p);
  } catch {
    fail('INVALID_LANGUAGE', p);
  }
  return s;
}
export function version(x: unknown, p: string) {
  if (x !== SCHEMA_VERSION) fail('UNSUPPORTED_SCHEMA', p);
}
export function schemaOne(x: unknown, p: string) {
  if (x !== 1) fail('UNSUPPORTED_SCHEMA', p);
}
export function rate(x: unknown, p: string) {
  if (typeof x !== 'number' || !Number.isFinite(x) || x < LIMITS.rateMin || x > LIMITS.rateMax)
    fail('INVALID_RATE', p);
}
export function opt(o: Obj, k: string, fn: (value: unknown, p: string) => unknown, p: string) {
  if (Object.hasOwn(o, k)) fn(o[k], p + '.' + k);
}
export function unique(xs: readonly string[], p: string) {
  if (new Set(xs).size !== xs.length) fail('DUPLICATE_ID', p);
}
export function parse<T>(x: unknown, check: (x: unknown) => void): Result<T> {
  try {
    check(x);
    // Detached snapshot: later input mutation cannot silently change a validated policy.
    return { ok: true, value: structuredClone(x) as T };
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, error: e.issue };
    return { ok: false, error: { code: 'INVALID_INPUT', detail: 'Not a serializable validated record' } };
  }
}
export function range(
  x: unknown,
  p: string,
  context?: { version: string; n: number },
): Range {
  const o = rec(x, p, ['contentVersionId', 'start', 'end']);
  const cv = id(o.contentVersionId, p + '.contentVersionId');
  const start = int(o.start, p + '.start'),
    end = int(o.end, p + '.end');
  if (start >= end) fail('EMPTY_OR_REVERSED_RANGE', p);
  if (context && (cv !== context.version || end > context.n)) fail('RANGE_VERSION_OR_BOUNDS', p);
  return { contentVersionId: cv, start, end };
}
