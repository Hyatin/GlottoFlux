import { loadSpeechBook, sha256Text, type SpeechBook } from '@glottoflux/adapters';
import { canonical, only, opaque, requireField as check, uint } from '@glottoflux/contracts';
export type Identity = { b: string; edition: string; media: string };
type Header = Identity & {
  format: 1;
  title: string;
  author: string;
  book: SpeechBook;
  lengths: number[];
};
type Entry = { header: Header; offset: number; file: Blob; semantic: string };
export type Summary = Identity & {
  title: string;
  available: number;
  count: number;
};
const limit = 256 * 1024 * 1024;
const root = 'GlottoFlux.private.';
function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
async function vault<T>(
  owner: string,
  mode: IDBTransactionMode,
  fn: (books: IDBObjectStore, list: IDBObjectStore) => Promise<T>,
) {
  check(!owner || opaque(owner));
  const open = indexedDB.open(root + (owner || 'guest'), 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore('books');
    open.result.createObjectStore('list');
  };
  const db = await request(open);
  try {
    const tx = db.transaction(['books', 'list'], mode);
    const done = new Promise<void>((ok, no) => {
      tx.oncomplete = () => ok();
      tx.onabort = () => no(tx.error ?? Error('STORAGE_ABORT'));
    });
    try {
      const x = await fn(tx.objectStore('books'), tx.objectStore('list'));
      await done;
      return x;
    } catch (e) {
      try {
        tx.abort();
      } catch {
        /* already rejected */
      }
      await done.catch(() => {});
      throw e;
    }
  } finally {
    db.close();
  }
}
export const shelf = (owner: string) => vault(owner, 'readonly', (_, l) => request<Summary[]>(l.getAll()));
const entry = (owner: string, b: string) =>
  vault(owner, 'readonly', (s) => request<Entry | undefined>(s.get(b)));
export function removeBook(owner: string, b: string) {
  return ownership(() => removeBookLocked(owner, b));
}
async function removeBookLocked(owner: string, b: string) {
  await vault(owner, 'readwrite', async (s, l) => {
    s.delete(b);
    l.delete(b);
  });
}
function inspect(x: unknown, depth = 0) {
  check(depth <= 24);
  if (x && typeof x === 'object')
    for (const [k, v] of Object.entries(x)) {
      check(!['__proto__', 'constructor', 'prototype'].includes(k));
      inspect(v, depth + 1);
    }
}
function encode(h: Header, parts: Blob[]) {
  const text = new TextEncoder().encode(JSON.stringify(h)),
    size = new DataView(new ArrayBuffer(4));
  size.setUint32(0, text.length);
  return new Blob([size.buffer, text, ...parts], {
    type: 'application/octet-stream',
  });
}
export function ownership<T>(f: () => Promise<T>) {
  return navigator.locks.request('gf-local-ownership', f);
}
export function importBook(owner: string, file: Blob) {
  return ownership(() => {
    if (
      owner &&
      (sessionStorage.getItem('gf-account') !== owner || localStorage.getItem('gf-removing-' + owner))
    )
      throw Error('IDENTITY');
    return storeBook(owner, file);
  });
}
async function storeBook(owner: string, file: Blob, exclusive = false) {
  check(file.size > 4 && file.size <= limit);
  const n = new DataView(await file.slice(0, 4).arrayBuffer()).getUint32(0);
  check(n <= 16 * 1024 * 1024 && n + 4 <= file.size);
  const h: Header = JSON.parse(await file.slice(4, 4 + n).text());
  inspect(h);
  only(h, 'format b edition media title author book lengths');
  check(h.format === 1 && opaque(h.b) && opaque(h.edition) && opaque(h.media));
  for (const s of [h.title, h.author])
    check(typeof s === 'string' && s.length <= 256 && !/[\\/\x00-\x1f]/.test(s));
  only(h.book, 'manifest texts');
  check(
    Array.isArray(h.lengths) &&
      h.lengths.length <= 4096 &&
      h.lengths.length === h.book.manifest.assets.length &&
      h.book.manifest.anchors.length <= 100000,
  );
  const ok = await loadSpeechBook(h.book);
  check(ok.ok);
  const m = ok.value.manifest;
  const refs = new Set([m.source.textRef, ...m.representations.map((r) => r.textRef)]);
  for (const key of Object.keys(h.book.texts)) check(refs.has(key));
  const ids = [m.source.textRef, ...m.representations.map((r) => r.textRef), ...m.assets.map((a) => a.id)];
  for (const id of ids) check(!/[\\/]|\.\./.test(id));
  const semantic = await sha256Text(
    canonical({
      ...m,
      assets: [],
      content: { ...m.content, manifestDigest: '' },
    }),
  );
  const offset = 4 + n;
  let pos = offset;
  for (const [i, length] of h.lengths.entries()) {
    uint(length, 32 * 1024 * 1024);
    if (!length) continue;
    check(pos + length <= file.size);
    const buffer = await file.slice(pos, pos + length).arrayBuffer();
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
    check('sha256:' + digest === m.assets[i]!.mediaDigest);
    pos += length;
  }
  check(pos === file.size);
  const { b, edition, media, title } = h;
  await vault(owner, 'readwrite', async (s, l) => {
    const prior = await request<Entry | undefined>(s.get(b));
    if (prior) {
      if (prior.header.edition !== edition || prior.semantic !== semantic) throw Error('EDITION_MISMATCH');
      if (
        prior.header.media === media &&
        prior.header.book.manifest.content.manifestDigest !== m.content.manifestDigest
      )
        throw Error('MEDIA_VERSION');
      if (exclusive) {
        if (canonical(prior.header) !== canonical(h)) throw Error('LOCAL_CONFLICT');
        return;
      }
      if (prior.header.lengths.some((v, i) => v && !h.lengths[i])) throw Error('BACKUP_FIRST');
    }
    s.put({ header: h, offset, file: file.slice(), semantic }, b);
    l.put(
      {
        b,
        edition,
        media,
        title,
        count: h.lengths.length,
        available: h.lengths.filter(Boolean).length,
      },
      b,
    );
  });
  return b;
}
export async function exportBook(owner: string, b: string, textOnly = false) {
  const e = await entry(owner, b);
  check(e);
  if (!textOnly) return e.file;
  return encode({ ...e.header, lengths: e.header.lengths.map(() => 0) }, []);
}
export function removeAudio(owner: string, b: string) {
  return ownership(() => removeAudioLocked(owner, b));
}
async function removeAudioLocked(owner: string, b: string) {
  const e = await entry(owner, b);
  check(e);
  const file = encode({ ...e.header, lengths: e.header.lengths.map(() => 0) }, []);
  await vault(owner, 'readwrite', async (s, l) => {
    const item = await request<Entry>(s.get(b));
    check(item.header.media === e.header.media);
    item.file = file;
    item.header.lengths.fill(0);
    item.offset = file.size;
    s.put(item, b);
    const info = await request<Summary>(l.get(b));
    l.put({ ...info, available: 0 }, b);
  });
}
export interface ContentSource {
  read(): Promise<SpeechBook>;
  audio(id: string, signal: AbortSignal): Promise<ArrayBuffer>;
}
export class PublicDemoSource implements ContentSource {
  constructor(readonly path: string) {}
  async read() {
    const data = await loadSpeechBook(
      await (
        await fetch(this.path + '/book.json', {
          signal: AbortSignal.timeout(6000),
        })
      ).json(),
    );
    if (!data.ok) throw Error(data.error.code);
    return data.value;
  }
  async audio(id: string, signal: AbortSignal) {
    const r = await fetch(this.path + '/' + encodeURIComponent(id.replace(/^\d+~/, '')) + '.flac', {
      signal,
    });
    if (!r.ok) throw Error('ASSET_MISSING');
    return r.arrayBuffer();
  }
}
export class LocalPrivateSource implements ContentSource {
  identity?: Identity;
  title = '';
  private file?: Blob;
  private slices = new Map<string, [number, number]>();
  constructor(
    readonly owner: string,
    readonly b: string,
  ) {}
  async read() {
    const e = await entry(this.owner, this.b);
    if (!e) throw Error('LOCAL_BOOK_MISSING');
    const { b, edition, media, title, book, lengths } = e.header;
    check(b === this.b);
    this.identity = { b, edition, media };
    this.title = title;
    const result = await loadSpeechBook(book);
    check(result.ok);
    const m = result.value.manifest;
    this.file = e.file;
    this.slices.clear();
    let offset = e.offset;
    m.assets.forEach((asset, i) => {
      const n = lengths[i]!;
      if (n) this.slices.set(asset.id, [offset, offset + n]);
      offset += n;
    });
    return {
      ...result.value,
      manifest: { ...m, assets: m.assets.filter((_, i) => lengths[i]) },
    };
  }
  async audio(id: string, signal: AbortSignal) {
    const info = await vault(this.owner, 'readonly', async (_, l) => request<Summary>(l.get(this.b)));
    const slice = this.slices.get(id);
    if (!info?.available || info.media !== this.identity?.media || !slice || !this.file)
      throw Error('ASSET_MISSING');
    signal.throwIfAborted();
    const data = await this.file.slice(...slice).arrayBuffer();
    signal.throwIfAborted();
    return data;
  }
}

// Caller holds the origin-wide mutation lock. Blobs stay file-backed.
export async function copyLocked(from: string, to: string, b: string) {
  const file = await exportBook(from, b);
  check((await storeBook(to, file, true)) === b);
  const target = await exportBook(to, b);
  check(target.size === file.size);
  // Verify the actual destination, including previously existing copies.
  await storeBook(to, target, true);
}
export async function clearLocked(owner: string, expected: Summary[]) {
  check(!!owner);
  await vault(owner, 'readwrite', async (s, l) => {
    const current = await request<Summary[]>(l.getAll());
    if (canonical(current) !== canonical(expected) || (await request(s.count())) !== current.length)
      throw Error('LIBRARY_CHANGED');
    s.clear();
    l.clear();
  });
}
