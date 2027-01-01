/**
 * Persistent per-owner translation budget ledger (TR-R06).
 * - Bounded snapshots stored locally; cumulative spend survives new executor/workspace instances.
 * - Cross-tab provider sends are serialized by Web Locks (when available) so concurrent reservations cannot overrun limits.
 * - Uncertain sent operations stay held across refresh/restart/date rollover until explicitly reconciled.
 * - Does not keep unlimited order history: BudgetLedger's bounded receipts/watermarks are reused.
 */
import { BudgetLedger, type BudgetOperationIdentity, type LedgerSnapshot } from '@glottoflux/application';
import { validateBudgetLimits, type BudgetLimits, type Result } from '@glottoflux/contracts';

const limitsKey = (owner: string) => 'gf-translation-budget-limits:' + (owner || 'guest');
const ledgerKey = (owner: string) => 'gf-translation-budget:' + (owner || 'guest');
export const DEFAULT_TRANSLATION_BUDGET_LIMITS: BudgetLimits = Object.freeze({
  bookLimitMinor: null, dayLimitMinor: null, monthLimitMinor: null, allowPaid: false, allowUnknownCost: false,
});
type StoredBudget = Readonly<{
  schemaVersion: 1; dayKey: string; monthKey: string; limits: BudgetLimits; snapshot: LedgerSnapshot; updatedAt: number;
}>;
const dayKeyOf = (now: number) => new Date(now).toISOString().slice(0, 10);
const monthKeyOf = (now: number) => new Date(now).toISOString().slice(0, 7);
function readJson<T>(key: string): T | undefined {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) as T : undefined; } catch { return undefined; }
}
function writeJson(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable: in-memory ledger still guards this run */ }
}
export function getTranslationBudgetLimits(owner: string): BudgetLimits {
  const raw = readJson<unknown>(limitsKey(owner));
  const parsed = validateBudgetLimits(raw ?? DEFAULT_TRANSLATION_BUDGET_LIMITS);
  return parsed.ok ? parsed.value : DEFAULT_TRANSLATION_BUDGET_LIMITS;
}
export function setTranslationBudgetLimits(owner: string, limits: BudgetLimits): Result<BudgetLimits> {
  const valid = validateBudgetLimits(limits);
  if (!valid.ok) return valid;
  writeJson(limitsKey(owner), valid.value);
  return { ok: true, value: valid.value };
}
function emptySnapshot(limits: BudgetLimits): LedgerSnapshot {
  return { schemaVersion: 1, limits, bookSpentMinor: 0, daySpentMinor: 0, monthSpentMinor: 0, reservations: [], watermarks: [] };
}
function effectiveLimitsForSnapshot(configured: BudgetLimits, snapshot: LedgerSnapshot): BudgetLimits {
  // If the user lowers a limit below already-confirmed spend, block further spending without erasing recorded spend.
  const cap = (limit: number | null, spent: number) => limit === null ? null : Math.max(limit, spent);
  return {
    ...configured,
    bookLimitMinor: cap(configured.bookLimitMinor, snapshot.bookSpentMinor),
    dayLimitMinor: cap(configured.dayLimitMinor, snapshot.daySpentMinor),
    monthLimitMinor: cap(configured.monthLimitMinor, snapshot.monthSpentMinor),
  };
}
export type OwnerBudgetLedger = Readonly<{
  ledger: BudgetLedger;
  limits: BudgetLimits;
  snapshot: LedgerSnapshot;
  rolledDay: boolean;
  rolledMonth: boolean;
}>;
export function buildOwnerBudgetLedger(owner: string, now = Date.now()): OwnerBudgetLedger {
  const configured = getTranslationBudgetLimits(owner);
  const stored = readJson<StoredBudget>(ledgerKey(owner));
  const dayKey = dayKeyOf(now);
  const monthKey = monthKeyOf(now);
  let snapshot = stored?.schemaVersion === 1 && stored.snapshot ? stored.snapshot : emptySnapshot(configured);
  let rolledDay = false;
  let rolledMonth = false;
  const check = validateBudgetLimits(snapshot.limits);
  if (!check.ok) snapshot = emptySnapshot(configured);
  // Apply configured limits preserving spend/pending reservations.
  const effectiveLimits = effectiveLimitsForSnapshot(configured, snapshot);
  snapshot = { ...snapshot, limits: effectiveLimits };
  let ledger: BudgetLedger;
  try {
    ledger = BudgetLedger.fromSnapshot(snapshot, {
      onChange: (next) => {
        const record: StoredBudget = { schemaVersion: 1, dayKey: dayKeyOf(Date.now()), monthKey: monthKeyOf(Date.now()), limits: getTranslationBudgetLimits(owner), snapshot: next, updatedAt: Date.now() };
        writeJson(ledgerKey(owner), record);
      },
    });
  } catch {
    snapshot = emptySnapshot(configured);
    ledger = BudgetLedger.fromSnapshot(snapshot, {
      onChange: (next) => {
        const record: StoredBudget = { schemaVersion: 1, dayKey: dayKeyOf(Date.now()), monthKey: monthKeyOf(Date.now()), limits: getTranslationBudgetLimits(owner), snapshot: next, updatedAt: Date.now() };
        writeJson(ledgerKey(owner), record);
      },
    });
  }
  if (stored?.monthKey && stored.monthKey !== monthKey) {
    ledger.resetMonth();
    rolledMonth = true;
    rolledDay = true;
  } else if (stored?.dayKey && stored.dayKey !== dayKey) {
    ledger.resetDay();
    rolledDay = true;
  }
  const finalSnapshot = ledger.snapshot();
  // Persist rollover/initial state with current date keys even if no mutation happened.
  writeJson(ledgerKey(owner), {
    schemaVersion: 1, dayKey: rolledMonth ? monthKey : dayKey, monthKey, limits: configured, snapshot: finalSnapshot, updatedAt: Date.now(),
  } satisfies StoredBudget);
  return { ledger, limits: configured, snapshot: finalSnapshot, rolledDay, rolledMonth };
}
export function readOwnerBudgetSnapshot(owner: string, now = Date.now()): StoredBudget | undefined {
  const built = buildOwnerBudgetLedger(owner, now);
  return { schemaVersion: 1, dayKey: dayKeyOf(now), monthKey: monthKeyOf(now), limits: built.limits, snapshot: built.snapshot, updatedAt: Date.now() };
}
export function pendingOwnerBudgetReconciliation(owner: string, now = Date.now()) {
  return buildOwnerBudgetLedger(owner, now).ledger.pendingUncertain();
}
export function reconcileOwnerBudgetUnknown(
  owner: string,
  reservationId: string,
  decision: Readonly<{ decision: 'not_charged' } | { decision: 'charged'; actualMinor: number }>,
  now = Date.now(),
) {
  const built = buildOwnerBudgetLedger(owner, now);
  const result = built.ledger.reconcileUncertain(reservationId, decision);
  return result;
}
const localLocks = new Map<string, Promise<unknown>>();
/** Cross-tab exclusive budget/provider section. Serializes paid/unknown-cost sends per owner when locks are available. */
export async function withOwnerBudgetLock<T>(owner: string, fn: () => Promise<T>): Promise<T> {
  const key = 'glottoflux-translation-budget:' + (owner || 'guest');
  const locks = (globalThis as unknown as { navigator?: { locks?: { request: (name: string, cb: () => Promise<T>) => Promise<T> } } }).navigator?.locks;
  if (locks?.request) return locks.request(key, fn);
  const prev = localLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chained = prev.then(() => gate, () => gate);
  localLocks.set(key, chained);
  await prev.catch(() => {});
  try { return await fn(); } finally { release(); if (localLocks.get(key) === chained) localLocks.delete(key); }
}
export function operationFromTaskBatch(taskId: string, batchId: string, operation: BudgetOperationIdentity): BudgetOperationIdentity {
  // Stable operation identity is already stored on the batch; this helper keeps call sites explicit.
  return { issuer: operation.issuer || taskId, scope: operation.scope || `${batchId}`, sequence: operation.sequence };
}
