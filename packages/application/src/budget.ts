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
  limits: BudgetLimits;
  bookSpentMinor: number;
  daySpentMinor: number;
  monthSpentMinor: number;
  reservations: readonly Reservation[];
}>;
export type ReserveRequest = Readonly<{
  id: string;
  estimate: CostEstimate;
  service?: Pick<AiServiceProfile, 'cost'>;
  paid?: boolean;
  purpose?: string;
}>;

function isEstimate(x: CostEstimate): boolean {
  if (typeof x !== 'object' || x === null) return false;
  if (x.known === true)
    return Number.isSafeInteger(x.amountMinor) && x.amountMinor >= 0;
  return x.known === false;
}
function scopeRemaining(limit: number | null, spent: number, held: number): number | null {
  return limit === null ? null : Math.max(0, limit - spent - held);
}

/**
 * Deterministic single-threaded budget ledger. `reserve` is synchronous so concurrent callers
 * cannot both pass the remaining-budget check; callers settle or release after completion.
 */
export class BudgetLedger {
  readonly #limits: BudgetLimits;
  #bookSpent = 0;
  #daySpent = 0;
  #monthSpent = 0;
  readonly #reservations = new Map<string, Reservation>();

  constructor(limits: BudgetLimits) {
    const valid = validateBudgetLimits(limits);
    if (!valid.ok) throw Error(valid.error.code);
    this.#limits = valid.value;
  }
  static fromSnapshot(snapshot: LedgerSnapshot): BudgetLedger {
    const ledger = new BudgetLedger(snapshot.limits);
    ledger.#bookSpent = snapshot.bookSpentMinor;
    ledger.#daySpent = snapshot.daySpentMinor;
    ledger.#monthSpent = snapshot.monthSpentMinor;
    for (const r of snapshot.reservations) {
      ledger.#reservations.set(r.id, { ...r });
    }
    return ledger;
  }
  snapshot(): LedgerSnapshot {
    return {
      limits: this.#limits,
      bookSpentMinor: this.#bookSpent,
      daySpentMinor: this.#daySpent,
      monthSpentMinor: this.#monthSpent,
      reservations: [...this.#reservations.values()].map((r) => ({ ...r })),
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
    for (const r of this.#reservations.values())
      if (r.state === 'held' && r.known && r.amountMinor !== null) n += r.amountMinor;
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
  reserve(req: ReserveRequest): Result<{ reservationId: string; duplicate?: boolean }> {
    if (typeof req.id !== 'string' || !req.id || req.id.length > 512)
      return { ok: false, error: { code: 'INVALID_ID', path: 'id' } };
    if (!isEstimate(req.estimate)) return { ok: false, error: { code: 'INVALID_ESTIMATE' } };
    const existing = this.#reservations.get(req.id);
    if (existing) {
      if (existing.state === 'released')
        return { ok: false, error: { code: 'RESERVATION_RELEASED', path: 'id' } };
      const sameKnown = existing.known === req.estimate.known;
      const sameAmount = !req.estimate.known || existing.amountMinor === req.estimate.amountMinor;
      if (!sameKnown || !sameAmount)
        return { ok: false, error: { code: 'RESERVATION_CONFLICT', path: 'id' } };
      return { ok: true, value: { reservationId: existing.id, duplicate: true } };
    }
    const cost = req.service?.cost;
    const paid =
      req.paid === true ||
      (cost?.kind === 'metered' && (cost.unitPriceMinor ?? 0) > 0) ||
      (cost ? false : false);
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
      this.#reservations.set(req.id, r);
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
    this.#reservations.set(req.id, r);
    return { ok: true, value: { reservationId: r.id } };
  }
  settle(id: string, actualMinor: number | null): Result<{ spentMinor: number }> {
    const r = this.#reservations.get(id);
    if (!r || r.state !== 'held')
      return { ok: false, error: { code: 'RESERVATION_NOT_HELD', path: 'id' } };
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
    this.#reservations.set(id, { ...r, state: 'settled', amountMinor: actual, known: true });
    return { ok: true, value: { spentMinor: actual } };
  }
  release(id: string): Result<{ released: boolean }> {
    const r = this.#reservations.get(id);
    if (!r || r.state !== 'held')
      return { ok: false, error: { code: 'RESERVATION_NOT_HELD', path: 'id' } };
    this.#reservations.set(id, { ...r, state: 'released' });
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
