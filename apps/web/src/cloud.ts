import { type Policy } from '@glottoflux/contracts';
import { type Page } from '@glottoflux/application';
import { Library, browserDevice, erase } from './database.ts';
import { compile } from '@glottoflux/core';

type Head = { b: string; j: string; v: number; cursor: number; n: number };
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
    body: JSON.stringify({ ...body, version: 1 }),
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 401 && account) leave();
  if (!response.ok) throw Error(response.status === 409 ? 'CONFLICT' : 'HTTP ' + response.status);
  const x = await response.json();
  if (x.version !== 1 || x.account !== account) throw Error('IDENTITY');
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
async function send(b: string, page: Page, v: number, extra = {}) {
  const ack = await api<{ n: number; tip: number; v: number }>('push', { b, page, v, ...extra });
  if (
    ack.n !== page.from + page.facts.length ||
    (!page.guest && ack.tip !== ack.n) ||
    !Number.isSafeInteger(ack.v) ||
    ack.v < (page.guest ? 0 : 1)
  )
    throw Error('CONFLICT');
  return ack;
}
export async function migrateGuest(book: Library['book']) {
  const guest = await Library.connect(book);
  const info = await guest.info();
  if (!info) throw Error('EMPTY');
  let n = 0,
    v = 0;
  const b = book.context.bookId;
  const remote = (await refresh()).books.find((h) => h.b === b);
  if (remote && remote.j !== info.id) throw Error('CONFLICT');
  if (remote) return 'IMPORTED';
  if (!info.n) throw Error('EMPTY');
  while (n < info.n) {
    const page = await guest.batch(info.id, n, true);
    page.facts = page.facts.slice(0, info.n - n);
    if (!page.facts.length) throw Error('INCOMPLETE');
    const ack = await send(b, page, v, { total: info.n });
    n = ack.n;
    v = ack.v;
  }
  location.reload();
}
export async function pull(lib: Library) {
  const b = lib.book.context.bookId,
    remote = profile!.books.find((x) => x.b === b);
  if (!remote) return;
  const local = await lib.info();
  let from = local?.n ?? 0;
  if (local && local.id !== remote.j) {
    if (local.parent === remote.j) {
      await sync(lib);
      return;
    }
    if (local.n !== 0 && local.ack !== local.n) throw Error('CONFLICT');
    from = 0;
  }
  if (local && local.id === remote.j && local.ack < local.n) {
    await sync(lib);
    return;
  }
  if (from > remote.n || !Number.isSafeInteger(remote.n)) throw Error('CONFLICT');
  if (local?.id === remote.j && local.ack === remote.n && local.v !== remote.v) throw Error('CONFLICT');
  while (from < remote.n || (!from && (!local || local.id !== remote.j))) {
    const { page, n, v } = await api<{ page: Page; n: number; v: number }>('pull', { b, from, v: remote.v });
    if (
      v !== remote.v ||
      n !== remote.n ||
      page.from !== from ||
      page.seed.cp.journeyId !== remote.j ||
      (!page.facts.length && n !== 0) ||
      page.facts.length > 48 ||
      from + page.facts.length > n
    )
      throw Error('CONFLICT');
    await lib.ingest(page, v, local?.id);
    if (!n) break;
    from += page.facts.length;
  }
}
async function upload(lib: Library, id?: string) {
  const b = lib.book.context.bookId;
  let h = await lib.info(id);
  if (!h || (h.v && h.ack === h.n) || (!h.n && !h.parent)) return;
  if (!h.v && h.parent) {
    await upload(lib, h.parent);
    h = (await lib.info(h.id))!;
  }
  if (!h.n && !h.v) {
    const page = await lib.batch(h.id, 0);
    const ack = await send(b, page, 0, { parent: h.parent, parentV: h.parentV });
    await lib.ack(page, ack.v);
    return;
  }
  let n = h.ack,
    v = h.v;
  while (n < h.n) {
    const page = await lib.batch(h.id, n);
    const ack = await send(b, page, v, { parent: h.parent, parentV: h.parentV });
    await lib.ack(page, ack.v);
    n = ack.n;
    v = ack.v;
  }
}

export async function sync(lib: Library) {
  await upload(lib);
}
