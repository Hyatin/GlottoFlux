import { canonical } from '@glottoflux/contracts';
import type {
  AiServiceProfile,
  AuthorizationPurpose,
  BudgetLimits,
  Capability,
  CostEstimate,
  ExternalAuthorizationGrant,
  Range,
  Result,
} from '@glottoflux/contracts';
import { validateAuthorizationGrant, validateBudgetLimits } from '@glottoflux/contracts';

export type ReservationState = 'held' | 'settled' | 'released';
export type Reservation = Readonly<{
  id: string;
  amountMinor: number | null;
  known: boolean;
  state: ReservationState;
  purpose?: string;
}>;
export type LedgerSnapshot = Readonly<{
  schemaVersion: 1;
  limits: BudgetLimits;
  bookSpentMinor: number;
  daySpentMinor: number;
  monthSpentMinor: number;
  /** Active held reservations plus a bounded window of terminal receipts. */
  reservations: readonly Reservation[];
}>;
export type ReserveRequest = Readonly<{
  id: string;
  estimate: CostEstimate;
  service?: Pick<AiServiceProfile, 'cost'>;
  paid?: boolean;
  purpose?: string;
}>;
export type BudgetLedgerOptions = Readonly<{ maxHeld?: number; maxReceipts?: number }>;

export const BUDGET_LEDGER_DEFAULTS = Object.freeze({ maxHeld: 1024, maxReceipts: 128 });

function isEstimate(x: CostEstimate): boolean {
  if (typeof x !== 'object' || x === null) return false;
  if (x.known === true)
    return Number.isSafeInteger(x.amountMinor) && x.amountMinor >= 0;
  return x.known === false;
}
function scopeRemaining(limit: number | null, spent: number, held: number): number | null {
  return limit === null ? null : Math.max(0, limit - spent - held);
}
function reservationRecord(
  x: unknown,
): { ok: true; value: Reservation } | { ok: false } {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return { ok: false };
  const o = x as Record<string, unknown>;
  const allowed = ['id', 'amountMinor', 'known', 'state', 'purpose'];
  if (Object.keys(o).some((k) => !allowed.includes(k))) return { ok: false };
  if (typeof o.id !== 'string' || !o.id.trim() || o.id.length > 512) return { ok: false };
  if (typeof o.known !== 'boolean') return { ok: false };
  if (!['held', 'settled', 'released'].includes(o.state as string)) return { ok: false };
  if (o.purpose !== undefined && (typeof o.purpose !== 'string' || o.purpose.length > 256))
    return { ok: false };
  if (o.known) {
    if (!Number.isSafeInteger(o.amountMinor) || (o.amountMinor as number) < 0) return { ok: false };
  } else if (o.amountMinor !== null) {
    return { ok: false };
  }
  if (o.state === 'settled' && !o.known) return { ok: false };
  return {
    ok: true,
    value: {
      id: o.id,
      amountMinor: o.amountMinor as number | null,
      known: o.known,
      state: o.state as ReservationState,
      ...(o.purpose !== undefined ? { purpose: o.purpose as string } : {}),
    },
  };
}

/**
 * Deterministic single-threaded budget ledger. `reserve` is synchronous so concurrent callers
 * cannot both pass the remaining-budget check; callers settle or release after completion.
 *
 * Storage is bounded: active held reservations are capped (`maxHeld`), and terminal receipts
 * are kept only in a bounded window (`maxReceipts`) for recent duplicate/conflict detection.
 * Settlement only accepts currently held reservations, so an evicted old receipt can never
 * re-settle or double charge.
 */
export class BudgetLedger {
  readonly #limits: BudgetLimits;
  #bookSpent = 0;
  #daySpent = 0;
  #monthSpent = 0;
  readonly #held = new Map<string, Reservation>();
  readonly #receipts = new Map<string, Reservation>();
  readonly #maxHeld: number;
  readonly #maxReceipts: number;

  constructor(limits: BudgetLimits, options: BudgetLedgerOptions = {}) {
    const valid = validateBudgetLimits(limits);
    if (!valid.ok) throw Error(valid.error.code);
    this.#limits = valid.value;
    this.#maxHeld = options.maxHeld ?? BUDGET_LEDGER_DEFAULTS.maxHeld;
    this.#maxReceipts = options.maxReceipts ?? BUDGET_LEDGER_DEFAULTS.maxReceipts;
    if (
      !Number.isSafeInteger(this.#maxHeld) ||
      this.#maxHeld < 1 ||
      !Number.isSafeInteger(this.#maxReceipts) ||
      this.#maxReceipts < 0
    )
      throw Error('INVALID_LEDGER_OPTIONS');
  }
  static fromSnapshot(snapshot: LedgerSnapshot, options: BudgetLedgerOptions = {}): BudgetLedger {
    if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot))
      throw Error('INVALID_SNAPSHOT');
    const raw = snapshot as unknown as Record<string, unknown>;
    const allowed = [
      'schemaVersion', 'limits', 'bookSpentMinor', 'daySpentMinor', 'monthSpentMinor', 'reservations',
    ];
    if (Object.keys(raw).some((k) => !allowed.includes(k)) || raw.schemaVersion !== 1)
      throw Error('INVALID_SNAPSHOT');
    const limits = validateBudgetLimits(raw.limits);
    if (!limits.ok) throw Error(limits.error.code);
    const spent = [raw.bookSpentMinor, raw.daySpentMinor, raw.monthSpentMinor];
    for (const n of spent)
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw Error('INVALID_SNAPSHOT');
    const [bookSpent, daySpent, monthSpent] = spent as [number, number, number];
    for (const [limit, value] of [
      [limits.value.bookLimitMinor, bookSpent] as const,
      [limits.value.dayLimitMinor, daySpent] as const,
      [limits.value.monthLimitMinor, monthSpent] as const,
    ])
      if (limit !== null && value > limit) throw Error('INVALID_SNAPSHOT');
    if (!Array.isArray(raw.reservations)) throw Error('INVALID_SNAPSHOT');
    const ledger = new BudgetLedger(limits.value, options);
    ledger.#bookSpent = bookSpent;
    ledger.#daySpent = daySpent;
    ledger.#monthSpent = monthSpent;
    const seen = new Set<string>();
    let heldCount = 0,
      receiptCount = 0,
      heldKnown = 0;
    for (const entry of raw.reservations) {
      const parsed = reservationRecord(entry);
      if (!parsed.ok) throw Error('INVALID_SNAPSHOT');
      const r = parsed.value;
      if (seen.has(r.id)) throw Error('INVALID_SNAPSHOT');
      seen.add(r.id);
      if (r.state === 'held') {
        heldCount++;
        if (heldCount > ledger.#maxHeld) throw Error('INVALID_SNAPSHOT');
        if (r.known && r.amountMinor !== null) heldKnown += r.amountMinor;
        ledger.#held.set(r.id, r);
      } else {
        receiptCount++;
        if (receiptCount > ledger.#maxReceipts) throw Error('INVALID_SNAPSHOT');
        ledger.#receipts.set(r.id, r);
      }
    }
    for (const [limit, value] of [
      [limits.value.bookLimitMinor, bookSpent] as const,
      [limits.value.dayLimitMinor, daySpent] as const,
      [limits.value.monthLimitMinor, monthSpent] as const,
    ])
      if (limit !== null && value + heldKnown > limit) throw Error('INVALID_SNAPSHOT');
    return ledger;
  }
  snapshot(): LedgerSnapshot {
    return {
      schemaVersion: 1,
      limits: this.#limits,
      bookSpentMinor: this.#bookSpent,
      daySpentMinor: this.#daySpent,
      monthSpentMinor: this.#monthSpent,
      reservations: [...this.#held.values(), ...this.#receipts.values()].map((r) => ({ ...r })),
    };
  }
  limits(): BudgetLimits {
    return this.#limits;
  }
  isZeroBudget(): boolean {
    return (
      this.#limits.bookLimitMinor === 0 ||
      this.#limits.dayLimitMinor === 0 ||
      this.#limits.monthLimitMinor === 0
    );
  }
  heldMinor(): number {
    let n = 0;
    for (const r of this.#held.values())
      if (r.known && r.amountMinor !== null) n += r.amountMinor;
    return n;
  }
  remainingMinor(): { book: number | null; day: number | null; month: number | null } {
    const held = this.heldMinor();
    return {
      book: scopeRemaining(this.#limits.bookLimitMinor, this.#bookSpent, held),
      day: scopeRemaining(this.#limits.dayLimitMinor, this.#daySpent, held),
      month: scopeRemaining(this.#limits.monthLimitMinor, this.#monthSpent, held),
    };
  }
  #addReceipt(r: Reservation): void {
    this.#receipts.set(r.id, r);
    while (this.#receipts.size > this.#maxReceipts) {
      const oldest = this.#receipts.keys().next().value;
      if (oldest === undefined) break;
      this.#receipts.delete(oldest);
    }
  }
  /** Calendar boundary rollover: "month" also resets the day counter. */
  rollover(boundary: 'day' | 'month'): void {
    if (boundary === 'day') this.#daySpent = 0;
    else if (boundary === 'month') {
      this.#monthSpent = 0;
      this.#daySpent = 0;
    } else throw Error('INVALID_BOUNDARY');
  }
  resetDay(): void {
    this.rollover('day');
  }
  resetMonth(): void {
    this.rollover('month');
  }
  reserve(req: ReserveRequest): Result<{ reservationId: string; duplicate?: boolean }> {
    if (typeof req.id !== 'string' || !req.id || req.id.length > 512)
      return { ok: false, error: { code: 'INVALID_ID', path: 'id' } };
    if (!isEstimate(req.estimate)) return { ok: false, error: { code: 'INVALID_ESTIMATE' } };
    const existing = this.#held.get(req.id) ?? this.#receipts.get(req.id);
    if (existing) {
      if (existing.state === 'released')
        return { ok: false, error: { code: 'RESERVATION_RELEASED', path: 'id' } };
      const sameKnown = existing.known === req.estimate.known;
      const sameAmount = !req.estimate.known || existing.amountMinor === req.estimate.amountMinor;
      if (!sameKnown || !sameAmount)
        return { ok: false, error: { code: 'RESERVATION_CONFLICT', path: 'id' } };
      return { ok: true, value: { reservationId: existing.id, duplicate: true } };
    }
    if (this.#held.size >= this.#maxHeld)
      return { ok: false, error: { code: 'TOO_MANY_HELD_RESERVATIONS' } };
    const cost = req.service?.cost;
    const paid = req.paid === true || (cost?.kind === 'metered' && (cost.unitPriceMinor ?? 0) > 0);
    if (paid && !this.#limits.allowPaid)
      return { ok: false, error: { code: 'PAID_NOT_AUTHORIZED' } };
    if (cost && !req.paid && cost.kind !== 'free' && cost.kind !== 'free_quota') {
      if (cost.kind === 'metered' || cost.kind === 'unknown') {
        if (!this.#limits.allowPaid) return { ok: false, error: { code: 'PAID_NOT_AUTHORIZED' } };
      }
    }
    if (!req.estimate.known) {
      if (this.isZeroBudget())
        return { ok: false, error: { code: 'ZERO_BUDGET_UNKNOWN_COST' } };
      if (!this.#limits.allowUnknownCost)
        return { ok: false, error: { code: 'UNKNOWN_COST_NOT_ALLOWED' } };
      const r: Reservation = {
        id: req.id,
        amountMinor: null,
        known: false,
        state: 'held',
        ...(req.purpose ? { purpose: req.purpose } : {}),
      };
      this.#held.set(req.id, r);
      return { ok: true, value: { reservationId: r.id } };
    }
    const amount = req.estimate.amountMinor;
    const held = this.heldMinor();
    for (const [name, limit, spent] of [
      ['book', this.#limits.bookLimitMinor, this.#bookSpent] as const,
      ['day', this.#limits.dayLimitMinor, this.#daySpent] as const,
      ['month', this.#limits.monthLimitMinor, this.#monthSpent] as const,
    ]) {
      if (limit !== null && spent + held + amount > limit)
        return { ok: false, error: { code: 'BUDGET_EXCEEDED', path: name } };
    }
    const r: Reservation = {
      id: req.id,
      amountMinor: amount,
      known: true,
      state: 'held',
      ...(req.purpose ? { purpose: req.purpose } : {}),
    };
    this.#held.set(req.id, r);
    return { ok: true, value: { reservationId: r.id } };
  }
  settle(id: string, actualMinor: number | null): Result<{ spentMinor: number }> {
    const r = this.#held.get(id);
    if (!r) return { ok: false, error: { code: 'RESERVATION_NOT_HELD', path: 'id' } };
    if (r.known && actualMinor === null)
      return { ok: false, error: { code: 'INVALID_SETTLEMENT' } };
    const actual = actualMinor ?? 0;
    if (!Number.isSafeInteger(actual) || actual < 0)
      return { ok: false, error: { code: 'INVALID_SETTLEMENT' } };
    const otherHeld = this.heldMinor() - (r.known && r.amountMinor !== null ? r.amountMinor : 0);
    for (const [name, limit, spent] of [
      ['book', this.#limits.bookLimitMinor, this.#bookSpent] as const,
      ['day', this.#limits.dayLimitMinor, this.#daySpent] as const,
      ['month', this.#limits.monthLimitMinor, this.#monthSpent] as const,
    ]) {
      if (limit !== null && spent + otherHeld + actual > limit)
        return { ok: false, error: { code: 'BUDGET_EXCEEDED', path: name } };
    }
    this.#bookSpent += actual;
    this.#daySpent += actual;
    this.#monthSpent += actual;
    this.#held.delete(id);
    this.#addReceipt({ ...r, state: 'settled', amountMinor: actual, known: true });
    return { ok: true, value: { spentMinor: actual } };
  }
  release(id: string): Result<{ released: boolean }> {
    const r = this.#held.get(id);
    if (!r) return { ok: false, error: { code: 'RESERVATION_NOT_HELD', path: 'id' } };
    this.#held.delete(id);
    this.#addReceipt({ ...r, state: 'released' });
    return { ok: true, value: { released: true } };
  }
  /** Cancellation/revocation path: held reservations stop consuming budget. */
  revoke(id: string): Result<{ released: boolean }> {
    return this.release(id);
  }
}

export type OutboundRequest = Readonly<{
  grantId: string;
  grantVersion: number;
  purpose: AuthorizationPurpose;
  serviceProfileId: string;
  serviceProfileVersion: string;
  providerId: string;
  bookId: string;
  language: Readonly<{ source: string; target: string }>;
  fields: readonly string[];
  range?: Range;
}>;

export function authorizeOutbound(
  grant: ExternalAuthorizationGrant,
  request: OutboundRequest,
  nowMs: number,
): Result<{ grantId: string }> {
  const valid = validateAuthorizationGrant(grant);
  if (!valid.ok) return valid;
  const g = valid.value;
  if (request.grantId !== g.id || request.grantVersion !== g.version)
    return { ok: false, error: { code: 'GRANT_VERSION_MISMATCH' } };
  if (g.revoked) return { ok: false, error: { code: 'GRANT_REVOKED' } };
  if (g.expiresAtMs !== undefined && nowMs >= g.expiresAtMs)
    return { ok: false, error: { code: 'GRANT_EXPIRED' } };
  if (g.purpose !== request.purpose) return { ok: false, error: { code: 'PURPOSE_NOT_AUTHORIZED' } };
  if (
    g.serviceProfileId !== request.serviceProfileId ||
    g.serviceProfileVersion !== request.serviceProfileVersion ||
    g.providerId !== request.providerId
  )
    return { ok: false, error: { code: 'SERVICE_MISMATCH' } };
  if (g.bookId !== request.bookId) return { ok: false, error: { code: 'BOOK_NOT_AUTHORIZED' } };
  if (!g.languages.some((l) => l.source === request.language.source && l.target === request.language.target))
    return { ok: false, error: { code: 'LANGUAGE_NOT_AUTHORIZED' } };
  if (!request.fields.length) return { ok: false, error: { code: 'FIELD_NOT_AUTHORIZED' } };
  for (const f of request.fields)
    if (!g.fields.includes(f)) return { ok: false, error: { code: 'FIELD_NOT_AUTHORIZED', path: f } };
  if (g.bookRange) {
    if (!request.range || request.range.contentVersionId !== g.bookRange.contentVersionId)
      return { ok: false, error: { code: 'RANGE_NOT_AUTHORIZED' } };
    if (request.range.start < g.bookRange.start || request.range.end > g.bookRange.end)
      return { ok: false, error: { code: 'RANGE_NOT_AUTHORIZED' } };
  }
  return { ok: true, value: { grantId: g.id } };
}

/** Exact service-profile resolution only; never silently falls back to another profile. */
export function resolveServiceRoute(
  profiles: readonly AiServiceProfile[],
  request: Readonly<{ capability: Capability; profileRef: Readonly<{ id: string; version: string }> }>,
): Result<AiServiceProfile> {
  const found = profiles.find(
    (p) => p.id === request.profileRef.id && p.version === request.profileRef.version,
  );
  if (!found) return { ok: false, error: { code: 'SERVICE_UNAVAILABLE' } };
  if (!found.capabilities.includes(request.capability))
    return { ok: false, error: { code: 'CAPABILITY_NOT_SUPPORTED' } };
  if (found.connection === 'byok' && !found.credentialRef)
    return { ok: false, error: { code: 'CREDENTIAL_REQUIRED' } };
  return { ok: true, value: found };
}

/** Free-only guard: paid or unknown-cost profiles can never be invoked implicitly. */
export function assertFreeProfile(
  profile: Pick<AiServiceProfile, 'cost'>,
  allowPaid: boolean,
): Result<void> {
  if (profile.cost.kind === 'free' || profile.cost.kind === 'free_quota')
    return { ok: true, value: undefined };
  if (!allowPaid) return { ok: false, error: { code: 'PAID_NOT_AUTHORIZED' } };
  return { ok: true, value: undefined };
}

export function fingerprintArtifactRef(a: { id: string; version: string; fingerprint: string }) {
  return canonical([a.id, a.version, a.fingerprint]);
}
