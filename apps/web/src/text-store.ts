import {
  computeChangeRange,
  invalidateAlignmentsForEdit,
  type AlignmentLink,
  type TextCapabilities,
  type TextImportPreview,
} from '@glottoflux/application';

export type TextBookMeta = {
  schemaVersion: 1;
  id: string;
  title: string;
  author: string;
  sourceFormat: string;
  targetLanguage: string;
  nativeLanguage: string;
  hasNative: boolean;
  alignment: 'none' | 'unconfirmed' | 'partial' | 'confirmed';
  capabilities: TextCapabilities;
  contentHash: string;
  fileNames: readonly string[];
  targetChars: number;
  nativeChars: number;
  chapterCount: number;
  chapterTitles: readonly string[];
  createdAt: number;
  updatedAt: number;
  lastOpenedAt?: number;
  revision: number;
  contentVersion: number;
  version: number;
  versionOf?: string;
  duplicateOf?: string;
  cover?: TextImportPreview['cover'];
  epubToc: readonly Readonly<{ title: string; href: string }>[];
  warnings: readonly string[];
};

export type StoredChapter = {
  bookId: string;
  index: number;
  id: string;
  title: string;
  originalTitle: string;
  targetText: string;
  nativeText?: string;
  alignments?: AlignmentLink[];
  ignored?: boolean;
  updatedAt: number;
};

export type ReadingPosition = {
  bookId: string;
  chapterIndex: number;
  charOffset: number;
  updatedAt: number;
};

export type TextBackup = {
  schemaVersion: 1;
  exportedAt: number;
  book: TextBookMeta;
  chapters: StoredChapter[];
  originals: Array<{ index: number; targetOriginal: string; nativeOriginal?: string }>;
  position?: ReadingPosition;
};

const key = (bookId: string, index: number) => `${bookId}|${index}`;
const dbName = (owner: string) => 'GlottoFlux.texts.' + (owner || 'guest');
const STORES = ['books', 'chapters', 'originals', 'positions'] as const;

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error ?? Error('TEXT_DB_ERROR'));
  });
}
function open(owner: string): Promise<IDBDatabase> {
  if (owner.length > 512 || /[\u0000-\u001f\u007f]/.test(owner)) return Promise.reject(Error('INVALID_OWNER'));
  return new Promise((ok, no) => {
    const r = indexedDB.open(dbName(owner), 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      for (const name of STORES) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
    };
    r.onsuccess = () => {
      r.result.onversionchange = () => r.result.close();
      ok(r.result);
    };
    r.onblocked = () => no(Error('TEXT_DB_BLOCKED'));
    r.onerror = () => no(r.error ?? Error('TEXT_DB_ERROR'));
  });
}
async function withTx<T>(
  owner: string,
  stores: readonly (typeof STORES)[number][],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const db = await open(owner);
  try {
    const tx = db.transaction(stores as string[], mode);
    const done = new Promise<void>((ok, no) => {
      tx.oncomplete = () => ok();
      tx.onabort = () => no(tx.error ?? Error('TEXT_TX_ABORT'));
      tx.onerror = () => no(tx.error ?? Error('TEXT_TX_ERROR'));
    });
    try {
      const value = await fn(tx);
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
function errorCode(e: unknown): string {
  if (e && typeof e === 'object') {
    const name = (e as { name?: string }).name;
    if (name === 'QuotaExceededError') return 'QUOTA_EXCEEDED';
    const msg = String((e as { message?: string }).message ?? '');
    if (/quota/i.test(msg)) return 'QUOTA_EXCEEDED';
    if (/^[A-Z_]+$/.test(msg)) return msg;
  }
  return 'TEXT_STORAGE_ERROR';
}

export async function listTextBooks(owner: string): Promise<TextBookMeta[]> {
  try {
    const all = await withTx(owner, ['books'], 'readonly', (tx) => request(tx.objectStore('books').getAll()));
    return (all as TextBookMeta[]).sort((a, b) => {
      const at = a.lastOpenedAt ?? a.updatedAt;
      const bt = b.lastOpenedAt ?? b.updatedAt;
      return bt - at;
    });
  } catch {
    return [];
  }
}

export async function getTextBook(owner: string, id: string): Promise<TextBookMeta | undefined> {
  try {
    return await withTx(owner, ['books'], 'readonly', (tx) => request(tx.objectStore('books').get(id)));
  } catch {
    return undefined;
  }
}

export async function getTextChapter(owner: string, bookId: string, index: number): Promise<StoredChapter | undefined> {
  try {
    return await withTx(owner, ['chapters'], 'readonly', (tx) => request(tx.objectStore('chapters').get(key(bookId, index))));
  } catch {
    return undefined;
  }
}

export async function getOriginalChapter(
  owner: string,
  bookId: string,
  index: number,
): Promise<{ targetOriginal: string; nativeOriginal?: string } | undefined> {
  try {
    return await withTx(owner, ['originals'], 'readonly', (tx) => request(tx.objectStore('originals').get(key(bookId, index))));
  } catch {
    return undefined;
  }
}

export async function getReadingPosition(owner: string, bookId: string): Promise<ReadingPosition | undefined> {
  try {
    return await withTx(owner, ['positions'], 'readonly', (tx) => request(tx.objectStore('positions').get(bookId)));
  } catch {
    return undefined;
  }
}

/** Small metadata-only touch used when a book is opened. */
export async function touchTextBook(owner: string, bookId: string): Promise<void> {
  try {
    await withTx(owner, ['books'], 'readwrite', async (tx) => {
      const store = tx.objectStore('books');
      const meta = await request<TextBookMeta | undefined>(store.get(bookId));
      if (meta) await request(store.put({ ...meta, lastOpenedAt: Date.now() }, bookId));
    });
  } catch {
    /* ignore */
  }
}

/** Save only a tiny reading position record; never rewrites chapters or book text. */
export async function saveReadingPosition(owner: string, position: ReadingPosition): Promise<void> {
  await withTx(owner, ['positions'], 'readwrite', async (tx) => {
    await request(tx.objectStore('positions').put(position, position.bookId));
  });
}

export async function findDuplicateTextBook(owner: string, contentHash: string): Promise<TextBookMeta | undefined> {
  const books = await listTextBooks(owner);
  return books.find((b) => b.contentHash === contentHash);
}

export type SaveImportOptions = Readonly<{
  versionOf?: string;
  authorOverride?: string;
  titleOverride?: string;
  duplicateOf?: string;
}>;

/** Atomic import: book, chapters, originals and initial position commit in one IDB transaction. */
export async function saveImportedTextBook(
  owner: string,
  preview: TextImportPreview,
  options: SaveImportOptions = {},
): Promise<{ ok: true; value: TextBookMeta } | { ok: false; error: { code: string } }> {
  try {
    const existingVersion = options.versionOf ? await getTextBook(owner, options.versionOf) : undefined;
    if (options.versionOf && !existingVersion) return { ok: false, error: { code: 'VERSION_TARGET_NOT_FOUND' } };
    const now = Date.now();
    const id = 'text-' + crypto.randomUUID();
    const meta: TextBookMeta = {
      schemaVersion: 1,
      id,
      title: (options.titleOverride ?? preview.title).trim().slice(0, 160) || 'Untitled',
      author: (options.authorOverride ?? preview.author).trim().slice(0, 160),
      sourceFormat: preview.sourceFormat,
      targetLanguage: preview.targetLanguage,
      nativeLanguage: preview.nativeLanguage,
      hasNative: preview.hasNative,
      alignment: preview.alignment,
      capabilities: preview.capabilities,
      contentHash: preview.contentHash,
      fileNames: preview.fileNames,
      targetChars: preview.targetChars,
      nativeChars: preview.nativeChars,
      chapterCount: preview.chapters.length,
      chapterTitles: preview.chapters.map((c) => c.title),
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now,
      revision: 1,
      contentVersion: 1,
      version: existingVersion ? existingVersion.version + 1 : 1,
      ...(existingVersion ? { versionOf: existingVersion.id, duplicateOf: existingVersion.id } : {}),
      ...(options.duplicateOf ? { duplicateOf: options.duplicateOf } : {}),
      ...(preview.cover ? { cover: preview.cover } : {}),
      epubToc: preview.epubToc,
      warnings: preview.warnings,
    };
    await withTx(owner, ['books', 'chapters', 'originals', 'positions'], 'readwrite', async (tx) => {
      const books = tx.objectStore('books');
      const chapters = tx.objectStore('chapters');
      const originals = tx.objectStore('originals');
      const positions = tx.objectStore('positions');
      await request(books.put(meta, id));
      for (let i = 0; i < preview.chapters.length; i++) {
        const c = preview.chapters[i]!;
        const stored: StoredChapter = {
          bookId: id,
          index: i,
          id: c.id,
          title: c.title,
          originalTitle: c.title,
          targetText: c.text,
          ...(c.nativeText !== undefined ? { nativeText: c.nativeText } : {}),
          ...(c.alignments ? { alignments: c.alignments } : {}),
          ...(c.ignored ? { ignored: true } : {}),
          updatedAt: now,
        };
        await request(chapters.put(stored, key(id, i)));
        await request(
          originals.put(
            {
              index: i,
              targetOriginal: c.originalText,
              ...(c.nativeOriginalText !== undefined ? { nativeOriginal: c.nativeOriginalText } : {}),
            },
            key(id, i),
          ),
        );
      }
      await request(positions.put({ bookId: id, chapterIndex: 0, charOffset: 0, updatedAt: now }, id));
    });
    return { ok: true, value: meta };
  } catch (e) {
    return { ok: false, error: { code: errorCode(e) } };
  }
}

export async function deleteTextBook(owner: string, bookId: string): Promise<void> {
  await withTx(owner, ['books', 'chapters', 'originals', 'positions'], 'readwrite', async (tx) => {
    const meta = await request<TextBookMeta | undefined>(tx.objectStore('books').get(bookId));
    tx.objectStore('books').delete(bookId);
    tx.objectStore('positions').delete(bookId);
    if (meta) {
      for (let i = 0; i < meta.chapterCount; i++) {
        tx.objectStore('chapters').delete(key(bookId, i));
        tx.objectStore('originals').delete(key(bookId, i));
      }
    }
    // Defensive: remove any chapter/original keys matching this book id (e.g., after merges).
    const chReq = tx.objectStore('chapters').getAllKeys();
    const orReq = tx.objectStore('originals').getAllKeys();
    const [chKeys, orKeys] = await Promise.all([request(chReq), request(orReq)]);
    for (const k of chKeys) if (String(k).startsWith(bookId + '|')) tx.objectStore('chapters').delete(k);
    for (const k of orKeys) if (String(k).startsWith(bookId + '|')) tx.objectStore('originals').delete(k);
  });
}

export type ChapterEditResult = Readonly<{
  chapter: StoredChapter;
  invalidatedAlignments: number;
  change: Readonly<{ start: number; oldEnd: number; newEnd: number; changed: boolean }>;
  book: TextBookMeta;
}>;

/** Manual edit preserves originals, invalidates only overlapping alignments, bumps revision. */
export async function updateChapterText(
  owner: string,
  bookId: string,
  index: number,
  newTargetText: string,
): Promise<{ ok: true; value: ChapterEditResult } | { ok: false; error: { code: string } }> {
  try {
    return await withTx(owner, ['books', 'chapters'], 'readwrite', async (tx) => {
      const books = tx.objectStore('books');
      const chapters = tx.objectStore('chapters');
      const meta = await request<TextBookMeta | undefined>(books.get(bookId));
      const chapter = await request<StoredChapter | undefined>(chapters.get(key(bookId, index)));
      if (!meta || !chapter) return { ok: false, error: { code: 'BOOK_NOT_FOUND' } };
      const change = computeChangeRange(chapter.targetText, newTargetText);
      const inv = invalidateAlignmentsForEdit(chapter.alignments ?? [], change);
      const updated: StoredChapter = {
        ...chapter,
        targetText: newTargetText,
        alignments: inv.kept,
        updatedAt: Date.now(),
      };
      await request(chapters.put(updated, key(bookId, index)));
      const alignment: TextBookMeta['alignment'] = meta.hasNative
        ? inv.invalidated > 0
          ? 'partial'
          : meta.alignment
        : 'none';
      const nextMeta: TextBookMeta = {
        ...meta,
        revision: meta.revision + 1,
        updatedAt: Date.now(),
        targetChars: Math.max(0, meta.targetChars - chapter.targetText.length + newTargetText.length),
        alignment,
        capabilities: { ...meta.capabilities, alignment },
      };
      await request(books.put(nextMeta, bookId));
      return {
        ok: true,
        value: { chapter: updated, invalidatedAlignments: inv.invalidated, change, book: nextMeta },
      };
    });
  } catch (e) {
    return { ok: false, error: { code: errorCode(e) } };
  }
}

export async function saveChapterAlignments(
  owner: string,
  bookId: string,
  index: number,
  links: readonly AlignmentLink[],
): Promise<{ ok: true; value: { book: TextBookMeta; chapter: StoredChapter } } | { ok: false; error: { code: string } }> {
  try {
    return await withTx(owner, ['books', 'chapters'], 'readwrite', async (tx) => {
      const books = tx.objectStore('books');
      const chapters = tx.objectStore('chapters');
      const meta = await request<TextBookMeta | undefined>(books.get(bookId));
      const chapter = await request<StoredChapter | undefined>(chapters.get(key(bookId, index)));
      if (!meta || !chapter) return { ok: false, error: { code: 'BOOK_NOT_FOUND' } };
      const updated: StoredChapter = { ...chapter, alignments: [...links], updatedAt: Date.now() };
      await request(chapters.put(updated, key(bookId, index)));
      const alignment: TextBookMeta['alignment'] =
        links.length > 0 && links.every((l) => l.status === 'confirmed')
          ? 'confirmed'
          : links.some((l) => l.status === 'confirmed')
            ? 'partial'
            : 'unconfirmed';
      const nextMeta: TextBookMeta = {
        ...meta,
        alignment,
        capabilities: { ...meta.capabilities, alignment },
        revision: meta.revision + 1,
        updatedAt: Date.now(),
      };
      await request(books.put(nextMeta, bookId));
      return { ok: true, value: { book: nextMeta, chapter: updated } };
    });
  } catch (e) {
    return { ok: false, error: { code: errorCode(e) } };
  }
}

export async function exportTextBook(owner: string, bookId: string): Promise<TextBackup | undefined> {
  const book = await getTextBook(owner, bookId);
  if (!book) return undefined;
  const chapters: StoredChapter[] = [];
  const originals: TextBackup['originals'] = [];
  for (let i = 0; i < book.chapterCount; i++) {
    const c = await getTextChapter(owner, bookId, i);
    const o = await getOriginalChapter(owner, bookId, i);
    if (c) chapters.push(c);
    if (o) originals.push({ index: i, ...o });
  }
  const position = await getReadingPosition(owner, bookId);
  return {
    schemaVersion: 1,
    exportedAt: Date.now(),
    book: {
      ...book,
      chapterTitles: [...(book.chapterTitles ?? [])],
      fileNames: [...book.fileNames],
      epubToc: [...book.epubToc],
      warnings: [...book.warnings],
    },
    chapters,
    originals,
    ...(position ? { position } : {}),
  };
}

export async function importTextBackup(
  owner: string,
  input: unknown,
): Promise<{ ok: true; value: TextBookMeta } | { ok: false; error: { code: string } }> {
  try {
    if (typeof input !== 'object' || input === null) return { ok: false, error: { code: 'INVALID_BACKUP' } };
    const b = input as Partial<TextBackup>;
    if (b.schemaVersion !== 1 || !b.book || !Array.isArray(b.chapters)) return { ok: false, error: { code: 'INVALID_BACKUP' } };
    const meta = b.book;
    if (
      typeof meta.id !== 'string' ||
      typeof meta.title !== 'string' ||
      !Number.isSafeInteger(meta.chapterCount) ||
      meta.chapterCount < 1 ||
      meta.chapterCount > 100000 ||
      b.chapters.length !== meta.chapterCount
    )
      return { ok: false, error: { code: 'INVALID_BACKUP' } };
    const existing = await listTextBooks(owner);
    let id = meta.id;
    if (existing.some((x) => x.id === id)) id = 'text-' + crypto.randomUUID();
    const nextMeta: TextBookMeta = {
      ...meta,
      id,
      chapterTitles: Array.isArray(meta.chapterTitles)
        ? [...meta.chapterTitles]
        : b.chapters!.sort((a, c) => a.index - c.index).map((c) => c.title),
      fileNames: [...(meta.fileNames ?? [])],
      epubToc: [...(meta.epubToc ?? [])],
      warnings: [...(meta.warnings ?? [])],
    };
    await withTx(owner, ['books', 'chapters', 'originals', 'positions'], 'readwrite', async (tx) => {
      const books = tx.objectStore('books');
      const chapters = tx.objectStore('chapters');
      const originals = tx.objectStore('originals');
      const positions = tx.objectStore('positions');
      await request(books.put(nextMeta, id));
      for (const c of b.chapters!) {
        if (!Number.isSafeInteger(c.index) || c.index < 0 || typeof c.targetText !== 'string')
          throw Error('INVALID_BACKUP');
        await request(chapters.put({ ...c, bookId: id }, key(id, c.index)));
      }
      for (const o of b.originals ?? []) {
        if (!Number.isSafeInteger(o.index)) throw Error('INVALID_BACKUP');
        await request(originals.put({ ...o }, key(id, o.index)));
      }
      if (b.position && Number.isSafeInteger(b.position.chapterIndex) && Number.isSafeInteger(b.position.charOffset))
        await request(positions.put({ ...b.position, bookId: id }, id));
    });
    return { ok: true, value: nextMeta };
  } catch (e) {
    return { ok: false, error: { code: errorCode(e) } };
  }
}

/** Account deletion removes the isolated text library partition. */
export async function eraseTextData(owner: string): Promise<void> {
  await new Promise<void>((ok, no) => {
    const r = indexedDB.deleteDatabase(dbName(owner));
    r.onsuccess = () => ok();
    r.onerror = () => no(r.error ?? Error('TEXT_DB_DELETE_FAILED'));
    r.onblocked = () => no(Error('CLOSE_OTHER_TABS'));
  });
}
