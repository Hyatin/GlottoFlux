import { PublicDemoSource, LocalPrivateSource, shelf } from './content.ts';
import { safePolicy, opaque } from '@glottoflux/contracts';
import { type Policy } from '@glottoflux/contracts';
import { type Stamp } from '@glottoflux/contracts';
import { Library, installation, erase } from './database.ts';
import { compile } from '@glottoflux/core';
import { credentialClearSession, eraseServiceData } from './service-store.ts';
import { eraseTextData } from './text-store.ts';
import { eraseAudioData } from './audio-store.ts';
import { eraseAsrData } from './asr-store.ts';
import {
  abortOwnerInFlight, eraseOwnerPrivateData, markPendingEraseFailure, registerPrivateLifecycleHandler,
  retryPendingPrivateErasures, runOwnerLogoutHooks,
} from './private-lifecycle.ts';

type Head = { b: string; edition: string; v: number; cursor: number; counters: string };
type Profile = {
  name: string;
  handle: string;
  devices: { device: string; handle: string; expires: number }[];
  settings: { scope: string; v: number; data: string }[];
  books: Head[];
};
export const account = sessionStorage.getItem('gf-account') ?? '';
const tab = sessionStorage.getItem('gf-tab') ?? crypto.randomUUID();
sessionStorage.setItem('gf-tab', tab);
// Unified owner-scoped private lifecycle registry: future TTS/assist tasks can register additional handlers.
registerPrivateLifecycleHandler({ id: 'sessions', erase: (owner) => erase(owner) });
registerPrivateLifecycleHandler({ id: 'services', erase: (owner) => eraseServiceData(owner) });
registerPrivateLifecycleHandler({ id: 'text', erase: (owner) => eraseTextData(owner) });
registerPrivateLifecycleHandler({ id: 'audio', erase: (owner) => eraseAudioData(owner) });
registerPrivateLifecycleHandler({ id: 'asr', erase: (owner) => eraseAsrData(owner) });
registerPrivateLifecycleHandler({ id: 'translation', erase: async (owner) => { const m = await import('./translation-store.ts'); await m.eraseTranslationData(owner); } });
registerPrivateLifecycleHandler({ id: 'alignment', erase: async (owner) => { const m = await import('./alignment-store.ts'); await m.eraseAlignmentData(owner); } });
try {
  window.addEventListener('online', () => { void retryPendingPrivateErasures(); });
  window.addEventListener('focus', () => { void retryPendingPrivateErasures(); });
  setTimeout(() => { void retryPendingPrivateErasures(); }, 1500);
} catch { /* non-browser test import */ }
export async function retryPendingLocalErasures() { return retryPendingPrivateErasures(); }
export let profile: Profile | undefined;
export const channel = new BroadcastChannel('gf-auth');
function leave() {
  sessionStorage.removeItem('gf-offline');
  sessionStorage.removeItem('gf-private-' + account);
  sessionStorage.removeItem('gf-account');
  sessionStorage.removeItem('gf-tab');
  document.body.replaceChildren();
  location.reload();
}
channel.onmessage = (e) => {
  if (account && e.data === account) leave();
};
window.addEventListener('pageshow', (e) => {
  if (e.persisted && account) location.reload();
});
export async function api<T>(action: string, body: object = {}): Promise<T> {
  const payload = JSON.stringify({ ...body, version: 2 });
  const response = await fetch('./api/' + action, {
    keepalive: action === 'push' && new TextEncoder().encode(payload).length < 60000,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Tab': tab, 'X-Account': account },
    body: payload,
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 401 && account) leave();
  if (response.status >= 500 || response.status === 429) throw Error('TEMPORARY_API');
  if (!response.ok) throw Error(response.status === 409 ? 'CONFLICT' : 'HTTP ' + response.status);
  const x = await response.json();
  if (x.version !== 2 || x.account !== account) throw Error('IDENTITY');
  return x.data;
}
export async function auth(action: string, name: string, password: string) {
  const key = crypto.randomUUID();
  const r = await fetch('./api/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Tab': key },
    body: JSON.stringify({ name, password, device: await installation(), version: 1 }),
  });
  if (!r.ok) throw Error('HTTP ' + r.status);
  const x = await r.json();
  if (x.version !== 1 || !/^[a-f0-9-]{36}$/.test(x.account)) throw Error('IDENTITY');
  const issued = Date.now();
  sessionStorage.setItem(
    'gf-offline',
    JSON.stringify({ a: x.account, tab: key, issued, until: issued + offlineWindow }),
  );
  localStorage.removeItem('gf-removing-' + x.account);
  sessionStorage.setItem('gf-account', x.account);
  sessionStorage.setItem('gf-tab', key);
  location.reload();
}
let flushActive: (() => Promise<void>) | undefined;
export function bindFlush(f?: () => Promise<void>) {
  flushActive = f;
}
export async function beforeLeave() {
  if (flushActive)
    await Promise.race([flushActive().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 700))]);
}
export async function exit(remove: boolean) {
  if (!remove) await beforeLeave();
  try {
    await api(remove ? 'delete' : 'logout');
  } catch (e) {
    if (remove) throw e;
    alert(
      '本标签将退出。服务端会话未确认撤销，联网后请检查登录设备。 / Signing this tab out locally. Check server sessions when online.',
    );
  }
  if (remove) {
    abortOwnerInFlight(account, 'delete');
    channel.postMessage(account);
    localStorage.removeItem('gf-modes-'+account);
    for(const suffix of [".device",".study"])localStorage.removeItem("glottoflux.v1."+account+suffix)
    const result = await eraseOwnerPrivateData(account, { retries: 2, retryDelayMs: 150 });
    if (!result.ok) {
      markPendingEraseFailure(account, result.failed);
      const names = result.failed.map((f) => f.id).join(', ');
      alert(
        `账户已删除，但本机部分私人数据仍被其他标签占用或清除失败（${names}）。关闭其他标签后将自动重试；如仍失败请清除站点数据。 / Account deleted, but some local private data could not be erased yet (${names}). Close other tabs to retry; clear site data if it persists.`,
      );
    } else {
      try { localStorage.removeItem('gf-private-erase-pending:' + account); } catch { /* ignore */ }
    }
  } else {
    // Logout stops/isolates in-flight owner work and clears session-only credentials; persistent data stays.
    await runOwnerLogoutHooks(account);
    abortOwnerInFlight(account, 'logout');
    credentialClearSession(account);
  }
  leave();
}
const offlineWindow = 86300000;
function remaining() {
  try {
    const grant = JSON.parse(sessionStorage.getItem('gf-offline') ?? 'null');
    const now = Date.now();
    if (
      !account ||
      grant?.a !== account ||
      sessionStorage.getItem('gf-account') !== account ||
      !Number.isSafeInteger(grant.until) ||
      grant.until - now > offlineWindow ||
      localStorage.getItem('gf-removing-' + account)
    )
      return 0;
    // Older, unbound grants are never extended. Accept only their original remaining time.
    if (
      ('tab' in grant || 'issued' in grant) &&
      (grant.tab !== tab ||
        !Number.isSafeInteger(grant.issued) ||
        grant.issued > now ||
        grant.until - grant.issued !== offlineWindow)
    )
      return 0;
    return Math.max(0, grant.until - now);
  } catch {
    return 0;
  }
}
if (account && remaining()) {
  const expire = () => {
    if (!remaining() && sessionStorage.getItem('gf-account') === account) {
      // Keep the account partition selected. Online refresh must authenticate again,
      // and an unavailable API must show a blocked recovery, never a guest session.
      sessionStorage.removeItem('gf-offline');
      location.reload();
    }
  };
  window.setTimeout(expire, remaining() + 100);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) expire();
  });
}
export function offlineAccess(e: unknown) {
  return (
    remaining() > 0 &&
    (e instanceof TypeError ||
      (e instanceof Error && e.message === 'TEMPORARY_API') ||
      (e instanceof DOMException && e.name === 'TimeoutError'))
  );
}
export async function refresh() {
  profile = await api<Profile>('profile');
  return profile;
}
export function preference(scope: string): Policy | undefined {
  const setting = profile?.settings.find((z) => z.scope === scope);
  if (setting) {
    const p = JSON.parse(setting.data);
    safePolicy(p);
    compile(p);
    return p;
  }
}
export async function save(scope: string, value: Policy | string) {
  if (typeof value !== 'string') safePolicy(value);
  const v = profile?.settings.find((z) => z.scope === scope)?.v ?? 0;
  await api('setting', { scope, value, v });
  await refresh();
}
export async function migrateGuest(book: Library['book']) {
  const guest = await Library.connect(book);
  try {
    const info = await guest.info();
    if (!info || !info.state.cp.revision) throw Error('EMPTY');
    const b = guest.b;
    const remote = await api<{ stamp?: Stamp }>('pull', { b });
    if (remote.stamp && remote.stamp.j !== info.state.cp.journeyId) throw Error('CONFLICT');
    if (remote.stamp) return 'IMPORTED';
    const target = await Library.connect(book, account, true);
    try {
      const local = await target.info();
      if (
        local &&
        (local.h.dirty || local.h.v || local.state.cp.storyCursor || local.h.counters.some(Boolean))
      )
        throw Error('CONFLICT');
    } finally {
      target.close();
    }
    await api('push', {
      b,
      key: crypto.randomUUID(),
      v: 0,
      stamp: guest.stamp(info.state),
      delta: info.h.counters,
    });
    location.reload();
  } finally {
    guest.close();
  }
}
export const delivery = new Map<string, string>();
const activeUploads = new Map<string, Promise<void>>();
export function upload(lib: Library, force: boolean) {
  const active = activeUploads.get(lib.b);
  if (active) return active;
  const send = sendOne(lib, force).finally(() => activeUploads.delete(lib.b));
  activeUploads.set(lib.b, send);
  return send;
}
async function sendOne(lib: Library, force: boolean) {
  if (!account || lib.account !== account) throw Error('IDENTITY');
  const packet = await lib.batch(force);
  if (packet) {
    const { v } = await api<{ v: number }>('push', packet);
    await lib.ack(packet.key, v);
  }
}
export async function pull(lib: Library) {
  if (!account || lib.account !== account) throw Error('IDENTITY');
  const local = await lib.info();
  if (local?.h.dirty) {
    return; // resume locally first, the mounted coordinator will retry
  }
  const head = profile?.books.find((x) => x.b === lib.b);
  if (head && head.edition !== lib.edition) throw Error('EDITION_MISMATCH');
  if (!head || local?.h.v === head.v) return;
  const remote = await api<{ stamp: Stamp; v: number }>('pull', { b: lib.b });
  if (remote.v < head.v) throw Error('CONFLICT');
  await lib.install(remote.stamp, remote.v);
}
let tick = 0;
export async function flushShelf(active: Library, others: Map<string, Library>, urgent = false) {
  const force = urgent || tick++ % 6 === 0;
  const pending = await active.pendingBooks();
  const ids = (pending ? [...pending].filter(opaque) : (await shelf(account)).map((x) => x.b)).filter(
    (b) => b !== active.b,
  );
  const demos = ['F-A', 'F-B'].filter((b) => !pending || pending.has(b));
  const available = new Set([active.b, ...demos, ...ids]);
  for (const id of delivery.keys()) if (!available.has(id)) delivery.delete(id);
  const extra = ids.length ? [ids[(tick + ids.length - 1) % ids.length]!] : [];
  for (const [id, l] of others)
    if (!available.has(id) || (opaque(id) && !extra.includes(id))) {
      l.close();
      others.delete(id);
    }
  for (const b of new Set([active.b, ...demos, ...extra])) {
    if (delivery.get(b) === 'conflict') continue;
    try {
      let lib = b === active.b ? active : others.get(b);
      if (!lib) {
        const source = opaque(b) ? new LocalPrivateSource(account, b) : new PublicDemoSource('/' + b);
        const data = await source.read();
        lib = await Library.connect(
          data.manifest,
          account,
          true,
          source instanceof LocalPrivateSource ? source.identity : undefined,
        );
        others.set(b, lib);
      }
      await upload(lib, force || b !== active.b);
      const latest = await lib.info();
      delivery.set(b, latest?.h.dirty ? 'pending' : latest?.h.v ? 'synced' : 'local');
    } catch (e) {
      delivery.set(b, String(e).includes('CONFLICT') ? 'conflict' : 'retry');
    }
  }
}
