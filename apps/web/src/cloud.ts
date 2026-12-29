import { loadSpeechBook } from '@glottoflux/adapters';
import { type Policy } from '@glottoflux/contracts';
import { type Stamp } from '@glottoflux/contracts';
import { Library, browserDevice, erase } from './database.ts';
import { compile } from '@glottoflux/core';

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
export let profile: Profile | undefined;
export const channel = new BroadcastChannel('gf-auth');
function leave() {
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
  const response = await fetch('/api/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Tab': tab, 'X-Account': account },
    body: JSON.stringify({ ...body, version: 2 }),
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 401 && account) leave();
  if (!response.ok) throw Error(response.status === 409 ? 'CONFLICT' : 'HTTP ' + response.status);
  const x = await response.json();
  if (x.version !== 2 || x.account !== account) throw Error('IDENTITY');
  return x.data;
}
export async function auth(action: string, name: string, password: string) {
  const key = crypto.randomUUID();
  const r = await fetch('/api/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Tab': key },
    body: JSON.stringify({ name, password, device: browserDevice(), version: 1 }),
  });
  if (!r.ok) throw Error('HTTP ' + r.status);
  const x = await r.json();
  if (x.version !== 1 || !/^[a-f0-9-]{36}$/.test(x.account)) throw Error('IDENTITY');
  sessionStorage.setItem('gf-account', x.account);
  sessionStorage.setItem('gf-tab', key);
  location.reload();
}
export async function exit(remove: boolean) {
  await api(remove ? 'delete' : 'logout');
  if (remove) {
    channel.postMessage(account);
    await erase(account);
  }
  leave();
}
export async function refresh() {
  profile = await api<Profile>('profile');
  return profile;
}
export function preference(scope: string): Policy | undefined {
  const setting = profile?.settings.find((z) => z.scope === scope);
  if (setting) {
    const p = JSON.parse(setting.data);
    compile(p);
    return p;
  }
}
export async function save(scope: string, value: Policy | string) {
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
    if (!remote.stamp)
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
async function upload(lib: Library, force: boolean) {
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
    await upload(lib, true);
    return;
  }
  const head = profile?.books.find((x) => x.b === lib.b);
  if (!head || local?.h.v === head.v) return;
  const remote = await api<{ stamp: Stamp; v: number }>('pull', { b: lib.b });
  if (remote.v < head.v) throw Error('CONFLICT');
  await lib.install(remote.stamp, remote.v);
}
let tick = 0;
export async function flushShelf(active: Library, others: Map<string, Library>) {
  const force = tick++ % 6 === 0;
  for (const b of new Set([active.b, 'F-A', 'F-B'])) {
    if (delivery.get(b) === 'conflict') continue;
    try {
      let lib = b === active.b ? active : others.get(b);
      if (!lib) {
        const data = await loadSpeechBook(
          await (await fetch('/' + b + '/book.json', { signal: AbortSignal.timeout(5000) })).json(),
        );
        if (!data.ok) throw Error('BOOK');
        lib = await Library.connect(data.value.manifest, account, true);
        others.set(b, lib);
      }
      await upload(lib, force);
      delivery.set(b, (await lib.info())?.h.dirty ? 'pending' : 'synced');
    } catch (e) {
      delivery.set(b, String(e).includes('CONFLICT') ? 'conflict' : 'retry');
    }
  }
}
