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

export type ReservationState = 'held' | 'uncertain' | 'settled' | 'released';
export type BudgetOperationIdentity = Readonly<{
  /** Stable operation issuer (e.g. local actor/device/task issuer). */
  issuer: string;
  /** Budget scope identifier; different scopes have independent sequence watermarks. */
  scope: string;
  /** Monotonically issued sequence number per (issuer, scope). */
  sequence: number;
}>;
export type Reservation = Readonly<{
  id: string;
  amountMinor: number | null;
  known: boolean;
  /** Original estimated amount at reserve time; retained after receipt settles actual cost. */
  estimatedMinor?: number | null;
  state: ReservationState;
  purpose?: string;
  operationKey?: string;
  sequence?: number;
  /** Optional stable request fingerprint bound to this reservation/operation (hash only). */
  fingerprint?: string;
}>;
export type WatermarkWindowEntry = Readonly<{ sequence: number; state: 'held' | 'done' }>;
export type BudgetWatermark = Readonly<{
  key: string;
  /** Highest confirmed/retired sequence; -1 when nothing is retired yet. */
  watermark: number;
  /** Bounded out-of-order window of active/terminal sequences above the watermark. */
  window: readonly WatermarkWindowEntry[];
}>;
export type LedgerSnapshot = Readonly<{
  schemaVersion: 1;
  limits: BudgetLimits;
  bookSpentMinor: number;
  daySpentMinor: number;
  monthSpentMinor: number;
  /** Active held reservations plus a bounded window of terminal receipts. */
  reservations: readonly Reservation[];
  /** Bounded monotonic operation watermarks and out-of-order windows. */
  watermarks: readonly BudgetWatermark[];
}>;
export type ReserveRequest = Readonly<{
  id: string;
  estimate: CostEstimate;
  service?: Pick<AiServiceProfile, 'cost'>;
  paid?: boolean;
  purpose?: string;
  /** Stable request/params fingerprint (hash only, never private content). */
  fingerprint?: string;
  /** Recommended structured operation identity for replay-safe bounded idempotency. */
  operation?: BudgetOperationIdentity;
}>;
export type BudgetLedgerOptions = Readonly<{
  maxHeld?: number;
  maxReceipts?: number;
  maxWatermarkKeys?: number;
  maxOutOfOrder?: number;
  /** Optional synchronous persistence hook invoked after every state mutation (snapshot is bounded). */
  onChange?: (snapshot: LedgerSnapshot) => void;
}>;

export const BUDGET_LEDGER_DEFAULTS = Object.freeze({
  maxHeld: 1024,
  maxReceipts: 128,
  maxWatermarkKeys: 128,
  maxOutOfOrder: 256,
});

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
  const allowed = ['id', 'amountMinor', 'known', 'estimatedMinor', 'state', 'purpose', 'operationKey', 'sequence', 'fingerprint'];
  if (Object.keys(o).some((k) => !allowed.includes(k))) return { ok: false };
  if (typeof o.id !== 'string' || !o.id.trim() || o.id.length > 512) return { ok: false };
  if (typeof o.known !== 'boolean') return { ok: false };
  if (!['held', 'uncertain', 'settled', 'released'].includes(o.state as string)) return { ok: false };
  if (o.purpose !== undefined && (typeof o.purpose !== 'string' || o.purpose.length > 256))
    return { ok: false };
  if (
    o.fingerprint !== undefined &&
    (typeof o.fingerprint !== 'string' || !o.fingerprint.trim() || o.fingerprint.length > 128)
  )
    return { ok: false };
  if (o.known) {
    if (!Number.isSafeInteger(o.amountMinor) || (o.amountMinor as number) < 0) return { ok: false };
  } else if (o.amountMinor !== null) {
    return { ok: false };
  }
  if (o.state === 'settled' && !o.known) return { ok: false };
  if (
    o.estimatedMinor !== undefined &&
    o.estimatedMinor !== null &&
    (!Number.isSafeInteger(o.estimatedMinor) || (o.estimatedMinor as number) < 0)
  )
    return { ok: false };
  const hasKey = o.operationKey !== undefined;
  const hasSeq = o.sequence !== undefined;
  if (hasKey !== hasSeq) return { ok: false };
  if (hasKey) {
    if (
      typeof o.operationKey !== 'string' ||
      !o.operationKey.trim() ||
      o.operationKey.length > 600 ||
      !Number.isSafeInteger(o.sequence) ||
      (o.sequence as number) < 0
    )
      return { ok: false };
  }
  return {
    ok: true,
    value: {
      id: o.id,
      amountMinor: o.amountMinor as number | null,
      known: o.known,
      ...(o.estimatedMinor !== undefined ? { estimatedMinor: o.estimatedMinor as number | null } : {}),
      state: o.state as ReservationState,
      ...(o.purpose !== undefined ? { purpose: o.purpose as string } : {}),
      ...(o.fingerprint !== undefined ? { fingerprint: o.fingerprint as string } : {}),
      ...(hasKey
        ? { operationKey: o.operationKey as string, sequence: o.sequence as number }
        : {}),
    },
  };
}

function operationFromRequest(
  req: ReserveRequest,
): { ok: true; value?: { key: string; sequence: number } } | { ok: false; error: { code: string } } {
  if (req.operation !== undefined) {
    const raw = req.operation as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: { code: 'INVALID_OPERATION' } };
    const o = raw as Record<string, unknown>;
    if (Object.keys(o).some((k) => !['issuer', 'scope', 'sequence'].includes(k)))
      return { ok: false, error: { code: 'INVALID_OPERATION' } };
    if (
      typeof o.issuer !== 'string' ||
      !o.issuer.trim() ||
      o.issuer.length > 256 ||
      o.issuer.includes('\u0000') ||
      typeof o.scope !== 'string' ||
      !o.scope.trim() ||
      o.scope.length > 256 ||
      o.scope.includes('\u0000') ||
      !Number.isSafeInteger(o.sequence) ||
      (o.sequence as number) < 0
    )
      return { ok: false, error: { code: 'INVALID_OPERATION' } };
    return {
      ok: true,
      value: { key: `o:${o.issuer}\u0000${o.scope}`, sequence: o.sequence as number },
    };
  }
  // Legacy compatibility: simple short-prefix ids with a trailing decimal sequence use a
  // bounded monotonic watermark. Arbitrary/opaque ids still use bounded terminal receipts.
  const match = /^([A-Za-z0-9_.:-]{0,32}?)(\d+)$/.exec(req.id);
  if (match && match[2]!.length <= 15) {
    const sequence = Number(match[2]);
    if (Number.isSafeInteger(sequence) && sequence >= 0)
      return { ok: true, value: { key: `l:${match[1]!}`, sequence } };
  }
  return { ok: true };
}

interface WatermarkState {
  watermark: number;
  window: Map<number, 'held' | 'done'>;
}

/**
 * Deterministic single-threaded budget ledger. `reserve` is synchronous so concurrent callers
 * cannot both pass the remaining-budget check; callers settle or release after completion.
 *
 * Storage is bounded:
 * - active held reservations (`maxHeld`);
 * - recent terminal receipts (`maxReceipts`);
 * - monotonic operation watermarks (`maxWatermarkKeys`) with bounded out-of-order windows
 *   (`maxOutOfOrder`) that reject replayed old operations even after receipts are evicted.
 *
 * Local logical spend is distinct from provider billing: when a provider does not support
 * idempotency, this ledger can prevent local double counting/replay but cannot guarantee
 * exactly-once external billing. Unknown external results remain held/reconciliation states.
 */
export class BudgetLedger {
  readonly #limits: BudgetLimits;
  #bookSpent = 0;
  #daySpent = 0;
  #monthSpent = 0;
  readonly #held = new Map<string, Reservation>();
  readonly #receipts = new Map<string, Reservation>();
  readonly #watermarks = new Map<string, WatermarkState>();
  readonly #maxHeld: number;
  readonly #maxReceipts: number;
  readonly #maxWatermarkKeys: number;
  readonly #maxOutOfOrder: number;
  readonly #onChange: ((snapshot: LedgerSnapshot) => void) | undefined;

  constructor(limits: BudgetLimits, options: BudgetLedgerOptions = {}) {
    const valid = validateBudgetLimits(limits);
    if (!valid.ok) throw Error(valid.error.code);
    this.#limits = valid.value;
    this.#maxHeld = options.maxHeld ?? BUDGET_LEDGER_DEFAULTS.maxHeld;
    this.#maxReceipts = options.maxReceipts ?? BUDGET_LEDGER_DEFAULTS.maxReceipts;
    this.#maxWatermarkKeys = options.maxWatermarkKeys ?? BUDGET_LEDGER_DEFAULTS.maxWatermarkKeys;
    this.#maxOutOfOrder = options.maxOutOfOrder ?? BUDGET_LEDGER_DEFAULTS.maxOutOfOrder;
    this.#onChange = options.onChange;
    for (const n of [this.#maxHeld, this.#maxWatermarkKeys, this.#maxOutOfOrder])
      if (!Number.isSafeInteger(n) || n < 1) throw Error('INVALID_LEDGER_OPTIONS');
    if (!Number.isSafeInteger(this.#maxReceipts) || this.#maxReceipts < 0)
      throw Error('INVALID_LEDGER_OPTIONS');
  }
  static fromSnapshot(snapshot: LedgerSnapshot, options: BudgetLedgerOptions = {}): BudgetLedger {
    if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot))
      throw Error('INVALID_SNAPSHOT');
    const raw = snapshot as unknown as Record<string, unknown>;
    const allowed = [
      'schemaVersion', 'limits', 'bookSpentMinor', 'daySpentMinor', 'monthSpentMinor',
      'reservations', 'watermarks',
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
      if (r.state === 'held' || r.state === 'uncertain') {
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
    const rawWatermarks = raw.watermarks ?? [];
    if (!Array.isArray(rawWatermarks) || rawWatermarks.length > ledger.#maxWatermarkKeys)
      throw Error('INVALID_SNAPSHOT');
    for (const entry of rawWatermarks) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
        throw Error('INVALID_SNAPSHOT');
      const entryObj = entry as Record<string, unknown>;
      if (Object.keys(entryObj).some((k) => !['key', 'watermark', 'window'].includes(k)))
        throw Error('INVALID_SNAPSHOT');
      if (
        typeof entryObj.key !== 'string' ||
        !entryObj.key.trim() ||
        entryObj.key.length > 600 ||
        ledger.#watermarks.has(entryObj.key)
      )
        throw Error('INVALID_SNAPSHOT');
      if (!Number.isSafeInteger(entryObj.watermark) || (entryObj.watermark as number) < -1)
        throw Error('INVALID_SNAPSHOT');
      const watermark = entryObj.watermark as number;
      if (!Array.isArray(entryObj.window) || entryObj.window.length > ledger.#maxOutOfOrder)
        throw Error('INVALID_SNAPSHOT');
      const window = new Map<number, 'held' | 'done'>();
      for (const item of entryObj.window) {
        if (typeof item !== 'object' || item === null || Array.isArray(item))
          throw Error('INVALID_SNAPSHOT');
        const it = item as Record<string, unknown>;
        if (Object.keys(it).some((k) => !['sequence', 'state'].includes(k)))
          throw Error('INVALID_SNAPSHOT');
        if (!Number.isSafeInteger(it.sequence) || (it.sequence as number) <= watermark)
          throw Error('INVALID_SNAPSHOT');
        if (it.state !== 'held' && it.state !== 'done') throw Error('INVALID_SNAPSHOT');
        if (window.has(it.sequence as number)) throw Error('INVALID_SNAPSHOT');
        window.set(it.sequence as number, it.state);
      }
      ledger.#watermarks.set(entryObj.key, { watermark, window });
    }
    // Reservation ↔ watermark consistency validation.
    for (const r of ledger.#held.values()) {
      if (r.operationKey === undefined) continue;
      const state = ledger.#watermarks.get(r.operationKey);
      if (!state) throw Error('INVALID_SNAPSHOT');
      if (r.sequence === undefined || r.sequence <= state.watermark) throw Error('INVALID_SNAPSHOT');
      if (state.window.get(r.sequence) !== 'held') throw Error('INVALID_SNAPSHOT');
    }
    for (const [key, state] of ledger.#watermarks) {
      for (const [sequence, status] of state.window) {
        if (status === 'held') {
          const found = [...ledger.#held.values()].some(
            (r) => r.operationKey === key && r.sequence === sequence,
          );
          if (!found) throw Error('INVALID_SNAPSHOT');
        } else {
          const isHeld = [...ledger.#held.values()].some(
            (r) => r.operationKey === key && r.sequence === sequence,
          );
          if (isHeld) throw Error('INVALID_SNAPSHOT');
        }
      }
    }
    for (const r of ledger.#receipts.values()) {
      if (r.operationKey === undefined) continue;
      const state = ledger.#watermarks.get(r.operationKey);
      if (!state || r.sequence === undefined) throw Error('INVALID_SNAPSHOT');
      if (r.sequence <= state.watermark) continue;
      if (state.window.get(r.sequence) !== 'done') throw Error('INVALID_SNAPSHOT');
    }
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
      watermarks: [...this.#watermarks.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, state]) => ({
          key,
          watermark: state.watermark,
          window: [...state.window.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([sequence, status]) => ({ sequence, state: status })),
        })),
    };
  }
  limits(): BudgetLimits {
    return this.#limits;
  }
  #changed(): void {
    if (this.#onChange) {
      try { this.#onChange(this.snapshot()); } catch { /* persistence must not corrupt in-memory budget state */ }
    }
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
  #completeOperation(r: Reservation): void {
    if (r.operationKey === undefined || r.sequence === undefined) return;
    const state = this.#watermarks.get(r.operationKey);
    if (!state) return;
    if (r.sequence <= state.watermark) return;
    state.window.set(r.sequence, 'done');
    let maxDone = -1;
    for (const [seq, status] of state.window) if (status === 'done' && seq > maxDone) maxDone = seq;
    if (maxDone < 0) return;
    let hasEarlierHeld = false;
    for (const [seq, status] of state.window)
      if (status === 'held' && seq < maxDone) hasEarlierHeld = true;
    if (hasEarlierHeld) return;
    if (maxDone > state.watermark) state.watermark = maxDone;
    for (const seq of [...state.window.keys()]) if (seq <= state.watermark) state.window.delete(seq);
  }
  /** Calendar boundary rollover: "month" also resets the day counter. Watermarks persist. */
  rollover(boundary: 'day' | 'month'): void {
    if (boundary === 'day') this.#daySpent = 0;
    else if (boundary === 'month') {
      this.#monthSpent = 0;
      this.#daySpent = 0;
    } else throw Error('INVALID_BOUNDARY');
    this.#changed();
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
    if (
      req.fingerprint !== undefined &&
      (typeof req.fingerprint !== 'string' || !req.fingerprint.trim() || req.fingerprint.length > 128)
    )
      return { ok: false, error: { code: 'INVALID_FINGERPRINT', path: 'fingerprint' } };
    const cost = req.service?.cost;
    const paid = req.paid === true || (cost?.kind === 'metered' && (cost.unitPriceMinor ?? 0) > 0);
    const potentiallyPaid =
      req.paid === true ||
      (cost?.kind === 'metered' && (cost.unitPriceMinor ?? 0) > 0) ||
      cost?.kind === 'unknown';
    if (paid && !this.#limits.allowPaid)
      return { ok: false, error: { code: 'PAID_NOT_AUTHORIZED' } };
    if (cost && !req.paid && cost.kind !== 'free' && cost.kind !== 'free_quota') {
      if (cost.kind === 'metered' || cost.kind === 'unknown') {
        if (!this.#limits.allowPaid) return { ok: false, error: { code: 'PAID_NOT_AUTHORIZED' } };
      }
    }
    let opResult: ReturnType<typeof operationFromRequest>;
    if (req.operation !== undefined) {
      opResult = operationFromRequest(req);
    } else if (potentiallyPaid) {
      // Potentially charged requests must carry a reliable structured operation identity;
      // never infer sequence from opaque/trailing-digit ids for paid operations.
      return { ok: false, error: { code: 'OPERATION_IDENTITY_REQUIRED', path: 'operation' } };
    } else {
      opResult = operationFromRequest(req);
    }
    if (!opResult.ok) return opResult;
    const op = opResult.value;
    const existing = this.#held.get(req.id) ?? this.#receipts.get(req.id);
    if (existing) {
      if (existing.fingerprint !== undefined && req.fingerprint !== undefined && existing.fingerprint !== req.fingerprint)
        return { ok: false, error: { code: 'IDEMPOTENCY_CONFLICT', path: 'fingerprint' } };
      if (
        op &&
        existing.operationKey !== undefined &&
        (existing.operationKey !== op.key || existing.sequence !== op.sequence)
      )
        return { ok: false, error: { code: 'RESERVATION_CONFLICT', path: 'id' } };
      if (existing.state === 'released')
        return { ok: false, error: { code: 'RESERVATION_RELEASED', path: 'id' } };
      const sameKnown = existing.known === req.estimate.known;
      const reservedEstimate =
        existing.estimatedMinor !== undefined ? existing.estimatedMinor : existing.amountMinor;
      const sameAmount = !req.estimate.known || reservedEstimate === req.estimate.amountMinor;
      if (!sameKnown || !sameAmount)
        return { ok: false, error: { code: 'RESERVATION_CONFLICT', path: 'id' } };
      return { ok: true, value: { reservationId: existing.id, duplicate: true } };
    }
    if (this.#held.size >= this.#maxHeld)
      return { ok: false, error: { code: 'TOO_MANY_HELD_RESERVATIONS' } };
    let checkWatermark: WatermarkState | undefined;
    if (op) {
      checkWatermark = this.#watermarks.get(op.key);
      if (!checkWatermark) {
        if (this.#watermarks.size >= this.#maxWatermarkKeys)
          return { ok: false, error: { code: 'TOO_MANY_OPERATION_SCOPES' } };
      } else {
        if (op.sequence <= checkWatermark.watermark)
          return { ok: false, error: { code: 'OPERATION_ALREADY_CONFIRMED', path: 'operation' } };
        if (checkWatermark.window.has(op.sequence))
          return { ok: false, error: { code: 'SEQUENCE_CONFLICT', path: 'operation' } };
        if (op.sequence > checkWatermark.watermark + this.#maxOutOfOrder)
          return { ok: false, error: { code: 'OPERATION_OUT_OF_WINDOW', path: 'operation' } };
        if (checkWatermark.window.size >= this.#maxOutOfOrder)
          return { ok: false, error: { code: 'OPERATION_WINDOW_FULL' } };
      }
      if (!checkWatermark && op.sequence > -1 + this.#maxOutOfOrder)
        return { ok: false, error: { code: 'OPERATION_OUT_OF_WINDOW', path: 'operation' } };
    }
    const makeReservation = (amountMinor: number | null, known: boolean): Reservation => ({
      id: req.id,
      amountMinor,
      known,
      estimatedMinor: known ? amountMinor : null,
      state: 'held',
      ...(req.purpose ? { purpose: req.purpose } : {}),
      ...(req.fingerprint !== undefined ? { fingerprint: req.fingerprint } : {}),
      ...(op ? { operationKey: op.key, sequence: op.sequence } : {}),
    });
    const commitOperation = (reservation: Reservation): void => {
      if (op) {
        let state = this.#watermarks.get(op.key);
        if (!state) {
          state = { watermark: -1, window: new Map() };
          this.#watermarks.set(op.key, state);
        }
        state.window.set(op.sequence, 'held');
      }
      this.#held.set(reservation.id, reservation);
    };
    if (!req.estimate.known) {
      if (this.isZeroBudget())
        return { ok: false, error: { code: 'ZERO_BUDGET_UNKNOWN_COST' } };
      if (!this.#limits.allowUnknownCost)
        return { ok: false, error: { code: 'UNKNOWN_COST_NOT_ALLOWED' } };
      const reservation = makeReservation(null, false);
      commitOperation(reservation);
      this.#changed();
      return { ok: true, value: { reservationId: reservation.id } };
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
    const reservation = makeReservation(amount, true);
    commitOperation(reservation);
    this.#changed();
    return { ok: true, value: { reservationId: reservation.id } };
  }
  settle(id: string, actualMinor: number | null): Result<{ spentMinor: number }> {
    const r = this.#held.get(id);
    if (!r) return { ok: false, error: { code: 'RESERVATION_NOT_HELD', path: 'id' } };
    if (actualMinor === null)
      return {
        ok: false,
        error: { code: r.known ? 'INVALID_SETTLEMENT' : 'UNKNOWN_COST_REQUIRES_ACTUAL' },
      };
    const actual = actualMinor;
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
    const receipt: Reservation = { ...r, state: 'settled', amountMinor: actual, known: true };
    this.#addReceipt(receipt);
    this.#completeOperation(receipt);
    this.#changed();
    return { ok: true, value: { spentMinor: actual } };
  }
  lookup(id: string): Reservation | undefined {
    const r = this.#held.get(id) ?? this.#receipts.get(id);
    return r ? { ...r } : undefined;
  }

  /**
   * Mark a sent request's cost as unknown/pending reconciliation. The reservation continues to
   * occupy budget (bounded by maxHeld) and cannot be auto-released for reuse.
   */
  markUncertain(id: string): Result<{ uncertain: true }> {
    const r = this.#held.get(id);
    if (!r) return { ok: false, error: { code: 'RESERVATION_NOT_HELD', path: 'id' } };
    if (r.state !== 'held' && r.state !== 'uncertain')
      return { ok: false, error: { code: 'RESERVATION_NOT_HELD', path: 'id' } };
    this.#held.set(id, { ...r, state: 'uncertain' });
    this.#changed();
    return { ok: true, value: { uncertain: true } };
  }

  pendingUncertain(): readonly Reservation[] {
    const out: Reservation[] = [];
    for (const r of this.#held.values()) if (r.state === 'uncertain') out.push({ ...r });
    return out;
  }

  /** Explicit user reconciliation for a sent request whose actual cost was unknown. */
  reconcileUncertain(
    id: string,
    decision:
      | Readonly<{ decision: 'not_charged' }>
      | Readonly<{ decision: 'charged'; actualMinor: number }>,
  ): Result<{ state: 'released' | 'settled'; spentMinor?: number }> {
    const r = this.#held.get(id);
    if (!r) return { ok: false, error: { code: 'RESERVATION_NOT_HELD', path: 'id' } };
    if (r.state !== 'uncertain')
      return { ok: false, error: { code: 'RESERVATION_NOT_UNCERTAIN', path: 'id' } };
    if (decision.decision === 'not_charged') {
      this.#held.delete(id);
      const receipt: Reservation = { ...r, state: 'released' };
      this.#addReceipt(receipt);
      this.#completeOperation(receipt);
      this.#changed();
      return { ok: true, value: { state: 'released' } };
    }
    if (decision.decision !== 'charged')
      return { ok: false, error: { code: 'INVALID_RECONCILIATION' } };
    const settled = this.settle(id, decision.actualMinor);
    if (!settled.ok) return settled;
    return { ok: true, value: { state: 'settled', spentMinor: settled.value.spentMinor } };
  }

  release(id: string): Result<{ released: boolean }> {
    const r = this.#held.get(id);
    if (!r) return { ok: false, error: { code: 'RESERVATION_NOT_HELD', path: 'id' } };
    if (r.state === 'uncertain')
      return { ok: false, error: { code: 'RESERVATION_UNCERTAIN', path: 'id' } };
    this.#held.delete(id);
    const receipt: Reservation = { ...r, state: 'released' };
    this.#addReceipt(receipt);
    this.#completeOperation(receipt);
    this.#changed();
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
