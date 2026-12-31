import {
  emptyServiceCenterState,
  credentialNamespace,
  serviceNamespace,
  validateCredentialSecret,
  validateOwner,
  type CredentialMode,
  type CredentialSummary,
} from '@glottoflux/application';
import { validateServiceCenterState, type Result, type ServiceCenterState } from '@glottoflux/contracts';

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}

function open(owner: string): Promise<IDBDatabase> {
  return new Promise((ok, no) => {
    const r = indexedDB.open(serviceNamespace(owner), 1);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains('state')) r.result.createObjectStore('state');
      if (!r.result.objectStoreNames.contains('credentials')) r.result.createObjectStore('credentials');
    };
    r.onsuccess = () => {
      r.result.onversionchange = () => r.result.close();
      ok(r.result);
    };
    r.onblocked = () => no(Error('SERVICE_DB_BLOCKED'));
    r.onerror = () => no(r.error ?? Error('SERVICE_DB_ERROR'));
  });
}

async function withStore<T>(
  owner: string,
  store: 'state' | 'credentials',
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const db = await open(owner);
  try {
    const tx = db.transaction(store, mode);
    const done = new Promise<void>((ok, no) => {
      tx.oncomplete = () => ok();
      tx.onabort = () => no(tx.error ?? Error('SERVICE_DB_ABORT'));
      tx.onerror = () => no(tx.error ?? Error('SERVICE_DB_ERROR'));
    });
    try {
      const value = await fn(tx.objectStore(store));
      await done;
      return value;
    } catch (e) {
      try {
        tx.abort();
      } catch {
        /* already closed */
      }
      await done.catch(() => {});
      throw e;
    }
  } finally {
    db.close();
  }
}

export async function loadServiceCenter(owner: string): Promise<ServiceCenterState> {
  if (!validateOwner(owner).ok) return emptyServiceCenterState();
  try {
    const raw = await withStore<unknown>(owner, 'state', 'readonly', (s) => request(s.get('center')));
    const valid = validateServiceCenterState(raw ?? emptyServiceCenterState());
    if (valid.ok) {
      writeServiceMeta(owner, valid.value);
      return valid.value;
    }
    return emptyServiceCenterState();
  } catch {
    return emptyServiceCenterState();
  }
}

export type ServiceMeta = Readonly<{
  revision: number;
  localOnly: boolean;
  services: Readonly<Record<string, { version: string; enabled: boolean }>>;
}>;

const metaKey = (owner: string) => `gf-services-meta:${owner || 'guest'}`;

/** Non-secret realtime mirror for synchronous cross-tab runtime checks (never contains credentials). */
export function writeServiceMeta(owner: string, state: ServiceCenterState): void {
  try {
    const meta: ServiceMeta = {
      revision: state.revision,
      localOnly: state.localOnly,
      services: Object.fromEntries(
        state.services.map((s) => [s.id, { version: s.version, enabled: s.enabled !== false }]),
      ),
    };
    localStorage.setItem(metaKey(owner), JSON.stringify(meta));
  } catch {
    /* storage unavailable */
  }
}

export function readServiceMeta(owner: string): ServiceMeta | undefined {
  try {
    const raw = localStorage.getItem(metaKey(owner));
    if (!raw) return undefined;
    const p = JSON.parse(raw) as Partial<ServiceMeta>;
    if (typeof p.revision !== 'number' || typeof p.localOnly !== 'boolean' || typeof p.services !== 'object' || !p.services)
      return undefined;
    return p as ServiceMeta;
  } catch {
    return undefined;
  }
}

export async function saveServiceCenter(
  owner: string,
  state: ServiceCenterState,
  expectedRevision?: number,
): Promise<void> {
  const valid = validateServiceCenterState(state);
  if (!valid.ok) throw Error(valid.error.code);
  await withStore(owner, 'state', 'readwrite', async (s) => {
    const currentRaw = await request<unknown>(s.get('center'));
    const currentValid = currentRaw === undefined ? undefined : validateServiceCenterState(currentRaw);
    const currentRev = currentValid?.ok ? currentValid.value.revision : 0;
    if (expectedRevision !== undefined && currentRev !== expectedRevision)
      throw Error('SERVICE_REVISION_CONFLICT');
    if (valid.value.revision < currentRev || valid.value.revision > currentRev + 1)
      throw Error('SERVICE_REVISION_CONFLICT');
    await request(s.put(valid.value, 'center'));
  });
  writeServiceMeta(owner, valid.value);
}

const sessionKey = (owner: string, ref: string) => `gf-cred:${owner || 'guest'}:${ref}`;
const sessionPrefix = (owner: string) => `gf-cred:${owner || 'guest'}:`;

function listSession(owner: string): CredentialSummary[] {
  const prefix = sessionPrefix(owner);
  const out: CredentialSummary[] = [];
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const ref = key.slice(prefix.length);
    const secret = sessionStorage.getItem(key) ?? '';
    out.push({ ref, mode: 'session', length: secret.length });
  }
  return out;
}

const mirrorKey = (owner: string) => `gf-cred-refs:${owner || 'guest'}`;

function readMirror(owner: string): string[] {
  try {
    const raw = localStorage.getItem(mirrorKey(owner));
    if (!raw) return [];
    const p = JSON.parse(raw) as unknown;
    return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function writeMirror(owner: string, refs: readonly string[]): void {
  try {
    if (!refs.length) localStorage.removeItem(mirrorKey(owner));
    else localStorage.setItem(mirrorKey(owner), JSON.stringify([...new Set(refs)]));
  } catch {
    /* storage unavailable */
  }
}

/** Synchronous presence check used by realtime runtime guards before every request/retry. */
export function credentialPresentSync(owner: string, ref: string): boolean {
  if (sessionStorage.getItem(sessionKey(owner, ref)) !== null) return true;
  return readMirror(owner).includes(ref);
}

export async function credentialSet(
  owner: string,
  ref: string,
  secret: string,
  mode: CredentialMode,
): Promise<Result<CredentialSummary>> {
  const o = validateOwner(owner);
  if (!o.ok) return o;
  if (!ref.trim() || ref.length > 512) return { ok: false, error: { code: 'INVALID_CREDENTIAL_REF' } };
  const s = validateCredentialSecret(secret);
  if (!s.ok) return s;
  if (mode !== 'session' && mode !== 'persistent')
    return { ok: false, error: { code: 'INVALID_CREDENTIAL_MODE' } };
  if (mode === 'session') {
    sessionStorage.setItem(sessionKey(owner, ref), secret);
    await withStore(owner, 'credentials', 'readwrite', async (st) => {
      await request(st.delete(ref));
    });
    writeMirror(owner, readMirror(owner).filter((r) => r !== ref));
  } else {
    sessionStorage.removeItem(sessionKey(owner, ref));
    await withStore(owner, 'credentials', 'readwrite', async (st) => {
      await request(st.put({ secret, mode: 'persistent' }, ref));
    });
    writeMirror(owner, [...readMirror(owner), ref]);
  }
  return { ok: true, value: { ref, mode, length: secret.length } };
}

export async function credentialGet(owner: string, ref: string): Promise<string | undefined> {
  const session = sessionStorage.getItem(sessionKey(owner, ref));
  if (session !== null) return session;
  try {
    const row = await withStore<{ secret?: unknown } | undefined>(
      owner,
      'credentials',
      'readonly',
      (s) => request(s.get(ref)),
    );
    return row && typeof row.secret === 'string' ? row.secret : undefined;
  } catch {
    return undefined;
  }
}

export async function credentialHas(owner: string, ref: string): Promise<boolean> {
  return (await credentialGet(owner, ref)) !== undefined;
}

export async function credentialDelete(owner: string, ref: string): Promise<boolean> {
  const hadSession = sessionStorage.getItem(sessionKey(owner, ref)) !== null;
  sessionStorage.removeItem(sessionKey(owner, ref));
  let hadPersistent = false;
  try {
    hadPersistent = await withStore(owner, 'credentials', 'readwrite', async (s) => {
      const existing = await request<unknown>(s.get(ref));
      if (existing !== undefined) s.delete(ref);
      return existing !== undefined;
    });
  } catch {
    hadPersistent = false;
  }
  writeMirror(owner, readMirror(owner).filter((r) => r !== ref));
  return hadSession || hadPersistent;
}

export async function credentialClear(owner: string): Promise<void> {
  const prefix = sessionPrefix(owner);
  const keys: string[] = [];
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  for (const key of keys) sessionStorage.removeItem(key);
  try {
    await withStore(owner, 'credentials', 'readwrite', async (s) => {
      s.clear();
    });
  } catch {
    /* no persistent store yet */
  }
  writeMirror(owner, []);
}

export async function credentialList(owner: string): Promise<CredentialSummary[]> {
  const session = listSession(owner);
  const sessionRefs = new Set(session.map((s) => s.ref));
  let persistent: CredentialSummary[] = [];
  try {
    const rows = await withStore<Record<string, { secret?: unknown }>>(
      owner,
      'credentials',
      'readonly',
      (s) =>
        new Promise((ok, no) => {
          const out: Record<string, { secret?: unknown }> = {};
          const r = s.openCursor();
          r.onsuccess = () => {
            const c = r.result;
            if (!c) return ok(out);
            out[String(c.key)] = c.value as { secret?: unknown };
            c.continue();
          };
          r.onerror = () => no(r.error);
        }),
    );
    persistent = Object.entries(rows)
      .filter(([ref]) => !sessionRefs.has(ref))
      .map(([ref, row]) => ({
        ref,
        mode: 'persistent' as const,
        length: typeof row.secret === 'string' ? row.secret.length : 0,
      }));
  } catch {
    persistent = [];
  }
  return [...session, ...persistent];
}

export { credentialNamespace };

export function credentialClearSession(owner: string): void {
  const prefix = sessionPrefix(owner);
  const keys: string[] = [];
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  for (const key of keys) sessionStorage.removeItem(key);
}

/** Account deletion: remove service config and persistent/session credentials for that owner. */
export async function eraseServiceData(owner: string): Promise<void> {
  credentialClearSession(owner);
  try {
    localStorage.removeItem(metaKey(owner));
    writeMirror(owner, []);
  } catch {
    /* ignore */
  }
  await new Promise<void>((ok, no) => {
    const r = indexedDB.deleteDatabase(serviceNamespace(owner));
    r.onsuccess = () => ok();
    r.onerror = () => no(r.error ?? Error('SERVICE_DB_DELETE_FAILED'));
    r.onblocked = () => no(Error('CLOSE_OTHER_TABS'));
  });
}
