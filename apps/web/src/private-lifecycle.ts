/**
 * Unified client-local private-data lifecycle registry (TR-R01).
 * Future TTS/assist/production tasks register cleanup/abort handlers here without editing account deletion repeatedly.
 */
export type PrivateLifecycleHandler = Readonly<{
  id: string;
  /** Delete owner-scoped private data. Must not touch other owners/guest. */
  erase?: (owner: string) => Promise<void>;
  /** Stop/isolate in-flight work for normal logout or account deletion (late responses must not commit). */
  abortInFlight?: (owner: string, reason: 'logout' | 'delete' | 'identity_change') => void;
  /** Normal logout cleanup that must keep allowed persistent local data. */
  logout?: (owner: string) => void | Promise<void>;
}>;
const handlers = new Map<string, PrivateLifecycleHandler>();
export function registerPrivateLifecycleHandler(handler: PrivateLifecycleHandler): void {
  if (!handler.id || typeof handler.id !== 'string') throw Error('INVALID_LIFECYCLE_HANDLER');
  handlers.set(handler.id, handler);
}
export function unregisterPrivateLifecycleHandler(id: string): void {
  handlers.delete(id);
}
export function listPrivateLifecycleHandlers(): readonly string[] {
  return [...handlers.keys()];
}
export function abortOwnerInFlight(owner: string, reason: 'logout' | 'delete' | 'identity_change' = 'logout'): void {
  for (const h of handlers.values()) {
    try { h.abortInFlight?.(owner, reason); } catch { /* best effort abort */ }
  }
}
export async function runOwnerLogoutHooks(owner: string): Promise<void> {
  abortOwnerInFlight(owner, 'logout');
  for (const h of handlers.values()) {
    try { await h.logout?.(owner); } catch { /* session credentials clear best effort; persistent data remains */ }
  }
}
export type PrivateEraseResult = Readonly<{
  ok: boolean;
  owner: string;
  erased: readonly string[];
  failed: readonly Readonly<{ id: string; code: string }>[];
}>;
export async function eraseOwnerPrivateData(
  owner: string,
  opts: Readonly<{ retries?: number; retryDelayMs?: number }> = {},
): Promise<PrivateEraseResult> {
  if (!owner) return { ok: false, owner, erased: [], failed: [{ id: 'owner', code: 'INVALID_OWNER' }] };
  abortOwnerInFlight(owner, 'delete');
  const retries = Math.max(0, Math.min(5, opts.retries ?? 2));
  const retryDelayMs = Math.max(0, Math.min(2000, opts.retryDelayMs ?? 120));
  const erased: string[] = [];
  const failed: Array<{ id: string; code: string }> = [];
  for (const h of handlers.values()) {
    if (!h.erase) continue;
    let done = false;
    let lastCode = 'ERASE_FAILED';
    for (let attempt = 0; attempt <= retries && !done; attempt++) {
      try {
        await h.erase(owner);
        done = true;
        erased.push(h.id);
      } catch (e) {
        const msg = String(e instanceof Error ? e.message : e);
        lastCode = /^[A-Z0-9_]+/.exec(msg)?.[0] ?? 'ERASE_FAILED';
        if (attempt < retries) await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
    if (!done) failed.push({ id: h.id, code: lastCode });
  }
  return { ok: failed.length === 0, owner, erased, failed };
}
const pendingKey = (owner: string) => 'gf-private-erase-pending:' + owner;
export function pendingEraseOwners(): string[] {
  const out: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith('gf-private-erase-pending:')) out.push(k.slice('gf-private-erase-pending:'.length));
    }
  } catch { /* ignore */ }
  return out;
}
export async function retryPendingPrivateErasures(): Promise<PrivateEraseResult[]> {
  const results: PrivateEraseResult[] = [];
  for (const owner of pendingEraseOwners()) {
    const r = await eraseOwnerPrivateData(owner, { retries: 1, retryDelayMs: 80 });
    results.push(r);
    try {
      if (r.ok) localStorage.removeItem(pendingKey(owner));
      else localStorage.setItem(pendingKey(owner), JSON.stringify(r.failed));
    } catch { /* ignore */ }
  }
  return results;
}
export function markPendingEraseFailure(owner: string, failed: readonly Readonly<{ id: string; code: string }>[]): void {
  try { localStorage.setItem(pendingKey(owner), JSON.stringify(failed)); } catch { /* ignore */ }
}
export function clearPendingEraseFailure(owner: string): void {
  try { localStorage.removeItem(pendingKey(owner)); } catch { /* ignore */ }
}
