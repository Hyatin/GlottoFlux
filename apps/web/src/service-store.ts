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
    return valid.ok ? valid.value : emptyServiceCenterState();
  } catch {
    return emptyServiceCenterState();
  }
}

export async function saveServiceCenter(owner: string, state: ServiceCenterState): Promise<void> {
  const valid = validateServiceCenterState(state);
  if (!valid.ok) throw Error(valid.error.code);
  await withStore(owner, 'state', 'readwrite', async (s) => {
    await request(s.put(valid.value, 'center'));
  });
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
  } else {
    sessionStorage.removeItem(sessionKey(owner, ref));
    await withStore(owner, 'credentials', 'readwrite', async (st) => {
      await request(st.put({ secret, mode: 'persistent' }, ref));
    });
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
