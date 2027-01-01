import {
  computeChangeRange,
  invalidateAlignmentsForEdit,
  recomputeImportDerived,
  type AlignmentLink,
  type ChapterItem,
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
  sourceIdentity?: string;
  structureIdentity?: string;
  sourceIntegrity?: 'complete' | 'legacy_unverified';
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
  nativeOriginalText?: string;
  sourceSpans?: readonly Readonly<{ cleanStart: number; cleanEnd: number; sourceStart: number; sourceEnd: number }>[];
  nativeSourceSpans?: readonly Readonly<{ cleanStart: number; cleanEnd: number; sourceStart: number; sourceEnd: number }>[];
  alignments?: AlignmentLink[];
  ignored?: boolean;
  manualEdited?: boolean;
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
    const activeChapters: ChapterItem[] = preview.chapters.filter((c) => !c.ignored);
    if (!activeChapters.length) return { ok: false, error: { code: 'EMPTY_CONTENT' } };
    const effectivePreview =
      activeChapters.length === preview.chapters.length &&
      preview.sourceIdentity &&
      preview.structureIdentity
        ? preview
        : await recomputeImportDerived(preview, activeChapters);
    const now = Date.now();
    const id = 'text-' + crypto.randomUUID();
    const meta: TextBookMeta = {
      schemaVersion: 1,
      id,
      title: (options.titleOverride ?? effectivePreview.title).trim().slice(0, 160) || 'Untitled',
      author: (options.authorOverride ?? effectivePreview.author).trim().slice(0, 160),
      sourceFormat: effectivePreview.sourceFormat,
      targetLanguage: effectivePreview.targetLanguage,
      nativeLanguage: effectivePreview.nativeLanguage,
      hasNative: effectivePreview.hasNative,
      alignment: effectivePreview.alignment,
      capabilities: effectivePreview.capabilities,
      contentHash: effectivePreview.contentHash,
      sourceIdentity: effectivePreview.sourceIdentity,
      structureIdentity: effectivePreview.structureIdentity,
      sourceIntegrity: effectivePreview.sourceIntegrity ?? 'complete',
      fileNames: effectivePreview.fileNames,
      targetChars: effectivePreview.targetChars,
      nativeChars: effectivePreview.nativeChars,
      chapterCount: activeChapters.length,
      chapterTitles: activeChapters.map((c) => c.title),
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now,
      revision: 1,
      contentVersion: 1,
      version: existingVersion ? existingVersion.version + 1 : 1,
      ...(existingVersion ? { versionOf: existingVersion.id, duplicateOf: existingVersion.id } : {}),
      ...(options.duplicateOf ? { duplicateOf: options.duplicateOf } : {}),
      ...(effectivePreview.cover ? { cover: effectivePreview.cover } : {}),
      epubToc: effectivePreview.epubToc,
      warnings: effectivePreview.warnings,
    };
    await withTx(owner, ['books', 'chapters', 'originals', 'positions'], 'readwrite', async (tx) => {
      const books = tx.objectStore('books');
      const chapters = tx.objectStore('chapters');
      const originals = tx.objectStore('originals');
      const positions = tx.objectStore('positions');
      await request(books.put(meta, id));
      for (let i = 0; i < activeChapters.length; i++) {
        const c = activeChapters[i]!;
        const stored: StoredChapter = {
          bookId: id,
          index: i,
          id: c.id,
          title: c.title,
          originalTitle: c.title,
          targetText: c.text,
          ...(c.nativeText !== undefined ? { nativeText: c.nativeText } : {}),
          ...(c.nativeOriginalText !== undefined ? { nativeOriginalText: c.nativeOriginalText } : {}),
          ...(c.sourceSpans ? { sourceSpans: c.sourceSpans } : {}),
          ...(c.nativeSourceSpans ? { nativeSourceSpans: c.nativeSourceSpans } : {}),
          ...(c.alignments !== undefined ? { alignments: c.alignments } : {}),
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
  // Derived translations are preserved and marked as detached from the deleted source book (export remains available).
  try {
    const mod = await import('./translation-store.ts');
    await mod.markTranslationDocumentSourceUnavailable(owner, bookId);
  } catch { /* translation store may not exist for this owner */ }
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
        manualEdited: true,
        updatedAt: Date.now(),
      };
      delete (updated as unknown as Record<string, unknown>).sourceSpans;
      await request(chapters.put(updated, key(bookId, index)));
      const alignment: TextBookMeta['alignment'] = meta.hasNative
        ? inv.invalidated > 0
          ? 'partial'
          : meta.alignment
        : 'none';
      const nextMeta: TextBookMeta = {
        ...meta,
        revision: meta.revision + 1,
        contentVersion: meta.contentVersion + 1,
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

export const TEXT_BACKUP_LIMITS = Object.freeze({
  maxChapters: 100_000,
  maxAlignmentsPerChapter: 100_000,
  maxAlignmentsTotal: 1_000_000,
  maxTotalChars: 200_000_000,
  maxJsonBytes: 256 * 1024 * 1024,
  maxCoverDataUrlChars: 2_000_000,
  maxWarnings: 1000,
  maxToc: 10000,
  maxFileNames: 1000,
});

type BackupValidation =
  | Readonly<{ ok: true; value: TextBackup; legacyCompat: boolean }>
  | Readonly<{ ok: false; error: Readonly<{ code: string; path?: string }> }>;

function isRec(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
function bad(code: string, path?: string): BackupValidation {
  return { ok: false, error: { code, ...(path ? { path } : {}) } };
}
function isNonNegInt(x: unknown): x is number {
  return Number.isSafeInteger(x) && (x as number) >= 0;
}
function isPosInt(x: unknown): x is number {
  return Number.isSafeInteger(x) && (x as number) > 0;
}
function isSpanArray(x: unknown, cleanLen: number, sourceLen: number): boolean {
  if (!Array.isArray(x) || x.length > cleanLen + 1) return false;
  let prevClean = -1;
  for (const sp of x) {
    if (!isRec(sp)) return false;
    if (!isNonNegInt(sp.cleanStart) || !isNonNegInt(sp.cleanEnd) || !isNonNegInt(sp.sourceStart) || !isNonNegInt(sp.sourceEnd))
      return false;
    if (sp.cleanStart > sp.cleanEnd || sp.cleanEnd > cleanLen || sp.sourceStart > sp.sourceEnd || sp.sourceEnd > sourceLen)
      return false;
    if (sp.cleanStart < prevClean) return false;
    prevClean = sp.cleanEnd;
  }
  return true;
}

/**
 * Pure, complete backup validation before any IndexedDB transaction.
 * Rejects corrupt/hostile backups; accepts legacy v1 backups missing optional fields by marking
 * sourceIntegrity='legacy_unverified' (never fabricating lost originals).
 */
export function validateTextBackup(input: unknown): BackupValidation {
  if (!isRec(input)) return bad('INVALID_BACKUP', 'root');
  const allowedTop = ['schemaVersion', 'exportedAt', 'book', 'chapters', 'originals', 'position'];
  if (Object.keys(input).some((k) => !allowedTop.includes(k))) return bad('UNKNOWN_BACKUP_FIELD', 'root');
  if (input.schemaVersion !== 1) return bad('UNSUPPORTED_BACKUP_VERSION', 'schemaVersion');
  if (!isRec(input.book)) return bad('INVALID_BOOK', 'book');
  const b = input.book;
  let legacyCompat = false;
  if (b.schemaVersion !== 1) return bad(b.schemaVersion === undefined ? 'INVALID_BOOK' : 'UNSUPPORTED_BOOK_VERSION', 'book.schemaVersion');
  if (typeof b.id !== 'string' || !b.id.trim() || b.id.length > 256) return bad('INVALID_BOOK_ID', 'book.id');
  if (typeof b.title !== 'string' || b.title.length > 500) return bad('INVALID_BOOK_TITLE', 'book.title');
  if (typeof b.author !== 'string' || b.author.length > 500) return bad('INVALID_BOOK_AUTHOR', 'book.author');
  if (typeof b.targetLanguage !== 'string' || !b.targetLanguage.trim() || b.targetLanguage.length > 64)
    return bad('INVALID_LANGUAGE', 'book.targetLanguage');
  if (typeof b.nativeLanguage !== 'string' || b.nativeLanguage.length > 64)
    return bad('INVALID_LANGUAGE', 'book.nativeLanguage');
  if (typeof b.hasNative !== 'boolean') return bad('INVALID_HAS_NATIVE', 'book.hasNative');
  if (!['none', 'unconfirmed', 'partial', 'confirmed'].includes(b.alignment as string))
    return bad('INVALID_ALIGNMENT_STATE', 'book.alignment');
  if (!isPosInt(b.chapterCount) || b.chapterCount > TEXT_BACKUP_LIMITS.maxChapters)
    return bad('INVALID_CHAPTER_COUNT', 'book.chapterCount');
  if (!isPosInt(b.revision) || !isPosInt(b.contentVersion) || !isPosInt(b.version))
    return bad('INVALID_VERSION_FIELDS', 'book');
  if (typeof b.contentHash !== 'string' || !b.contentHash) return bad('INVALID_CONTENT_HASH', 'book.contentHash');
  if (!isNonNegInt(b.targetChars) || !isNonNegInt(b.nativeChars)) return bad('INVALID_CHAR_COUNTS', 'book');
  if (typeof b.createdAt !== 'number' || !Number.isFinite(b.createdAt) || typeof b.updatedAt !== 'number' || !Number.isFinite(b.updatedAt))
    return bad('INVALID_TIMESTAMPS', 'book');
  if (!isRec(b.capabilities)) return bad('INVALID_CAPABILITIES', 'book.capabilities');
  const caps = b.capabilities;
  if (caps.textRead !== true) return bad('INVALID_CAPABILITIES', 'book.capabilities.textRead');
  for (const k of ['audio', 'synthesizedAudio', 'asr', 'translation'])
    if (typeof caps[k] !== 'boolean') return bad('INVALID_CAPABILITIES', 'book.capabilities.' + k);
  if (caps.audio !== false || caps.synthesizedAudio !== false || caps.asr !== false || caps.translation !== false)
    return bad('UNSUPPORTED_CAPABILITY_CLAIM', 'book.capabilities');
  if (!['none', 'unconfirmed', 'partial', 'confirmed'].includes(caps.alignment as string))
    return bad('INVALID_CAPABILITIES', 'book.capabilities.alignment');
  if (b.sourceIntegrity !== undefined && b.sourceIntegrity !== 'complete' && b.sourceIntegrity !== 'legacy_unverified')
    return bad('INVALID_SOURCE_INTEGRITY', 'book.sourceIntegrity');
  const sourceIntegrity: 'complete' | 'legacy_unverified' =
    b.sourceIntegrity === 'complete' ? 'complete' : 'legacy_unverified';
  if (b.sourceIntegrity === undefined) legacyCompat = true;
  const rawFileNames = b.fileNames ?? [];
  if (!Array.isArray(rawFileNames) || rawFileNames.length > TEXT_BACKUP_LIMITS.maxFileNames || rawFileNames.some((x) => typeof x !== 'string' || x.length > 1024))
    return bad('INVALID_FILE_NAMES', 'book.fileNames');
  if (b.fileNames === undefined) legacyCompat = true;
  const rawWarnings = b.warnings ?? [];
  if (!Array.isArray(rawWarnings) || rawWarnings.length > TEXT_BACKUP_LIMITS.maxWarnings || rawWarnings.some((x) => typeof x !== 'string' || x.length > 1000))
    return bad('INVALID_WARNINGS', 'book.warnings');
  if (b.warnings === undefined) legacyCompat = true;
  const rawToc = b.epubToc ?? [];
  if (!Array.isArray(rawToc) || rawToc.length > TEXT_BACKUP_LIMITS.maxToc) return bad('INVALID_TOC', 'book.epubToc');
  const toc: Array<{ title: string; href: string }> = [];
  for (const item of rawToc) {
    if (!isRec(item) || typeof item.title !== 'string' || typeof item.href !== 'string' || item.title.length > 500 || item.href.length > 2048)
      return bad('INVALID_TOC_ITEM', 'book.epubToc');
    toc.push({ title: item.title, href: item.href });
  }
  if (b.epubToc === undefined) legacyCompat = true;
  let cover: TextBookMeta['cover'];
  if (b.cover !== undefined) {
    if (!isRec(b.cover)) return bad('INVALID_COVER', 'book.cover');
    if (typeof b.cover.mediaType !== 'string' || !/^image\//.test(b.cover.mediaType)) return bad('INVALID_COVER', 'book.cover.mediaType');
    if (!isNonNegInt(b.cover.bytesLength)) return bad('INVALID_COVER', 'book.cover.bytesLength');
    if (b.cover.dataUrl !== undefined) {
      if (typeof b.cover.dataUrl !== 'string' || !/^data:image\//.test(b.cover.dataUrl) || b.cover.dataUrl.length > TEXT_BACKUP_LIMITS.maxCoverDataUrlChars)
        return bad('INVALID_COVER_DATA', 'book.cover.dataUrl');
    }
    if (b.cover.path !== undefined && (typeof b.cover.path !== 'string' || b.cover.path.length > 2048))
      return bad('INVALID_COVER_PATH', 'book.cover.path');
    cover = {
      mediaType: b.cover.mediaType,
      bytesLength: b.cover.bytesLength,
      ...(b.cover.dataUrl !== undefined ? { dataUrl: b.cover.dataUrl as string } : {}),
      ...(b.cover.path !== undefined ? { path: b.cover.path as string } : {}),
    };
  }
  const chapterCount = b.chapterCount;
  if (!Array.isArray(input.chapters)) return bad('INVALID_CHAPTERS', 'chapters');
  if (input.chapters.length !== chapterCount) return bad('CHAPTER_COUNT_MISMATCH', 'chapters');
  let totalChars = 0;
  let totalAlignments = 0;
  const indices = new Set<number>();
  const chapterIds = new Set<string>();
  const chapters: StoredChapter[] = [];
  const chapterByIndex = new Map<number, StoredChapter>();
  for (let i = 0; i < input.chapters.length; i++) {
    const raw = input.chapters[i];
    const p = `chapters[${i}]`;
    if (!isRec(raw)) return bad('INVALID_CHAPTER', p);
    if (!isNonNegInt(raw.index) || raw.index >= chapterCount) return bad('CHAPTER_INDEX_OUT_OF_RANGE', p + '.index');
    if (indices.has(raw.index)) return bad('DUPLICATE_CHAPTER_INDEX', p + '.index');
    indices.add(raw.index);
    if (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > 512) return bad('INVALID_CHAPTER_ID', p + '.id');
    if (chapterIds.has(raw.id)) return bad('DUPLICATE_CHAPTER_ID', p + '.id');
    chapterIds.add(raw.id);
    if (raw.bookId !== undefined && raw.bookId !== b.id) return bad('CHAPTER_BOOK_MISMATCH', p + '.bookId');
    if (typeof raw.title !== 'string' || raw.title.length > 500) return bad('INVALID_CHAPTER_TITLE', p + '.title');
    if (typeof raw.originalTitle !== 'string' || raw.originalTitle.length > 500) return bad('INVALID_CHAPTER_TITLE', p + '.originalTitle');
    if (typeof raw.targetText !== 'string') return bad('INVALID_CHAPTER_TEXT', p + '.targetText');
    totalChars += raw.targetText.length;
    if (raw.nativeText !== undefined && typeof raw.nativeText !== 'string') return bad('INVALID_NATIVE_TEXT', p + '.nativeText');
    if (raw.nativeText !== undefined) totalChars += raw.nativeText.length;
    if (totalChars > TEXT_BACKUP_LIMITS.maxTotalChars) return bad('BACKUP_TOO_LARGE', 'chapters');
    if (raw.nativeOriginalText !== undefined && typeof raw.nativeOriginalText !== 'string')
      return bad('INVALID_NATIVE_ORIGINAL', p + '.nativeOriginalText');
    if (raw.updatedAt !== undefined && (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)))
      return bad('INVALID_CHAPTER_UPDATED_AT', p + '.updatedAt');
    if (raw.ignored !== undefined && typeof raw.ignored !== 'boolean') return bad('INVALID_IGNORED', p + '.ignored');
    if (raw.manualEdited !== undefined && typeof raw.manualEdited !== 'boolean') return bad('INVALID_MANUAL_EDITED', p + '.manualEdited');
    if (raw.alignments !== undefined) {
      if (!Array.isArray(raw.alignments)) return bad('INVALID_ALIGNMENTS', p + '.alignments');
      if (raw.alignments.length > TEXT_BACKUP_LIMITS.maxAlignmentsPerChapter) return bad('TOO_MANY_ALIGNMENTS', p + '.alignments');
      totalAlignments += raw.alignments.length;
      if (totalAlignments > TEXT_BACKUP_LIMITS.maxAlignmentsTotal) return bad('TOO_MANY_ALIGNMENTS', 'chapters');
      const linkIds = new Set<string>();
      for (let j = 0; j < raw.alignments.length; j++) {
        const l = raw.alignments[j];
        const lp = `${p}.alignments[${j}]`;
        if (!isRec(l)) return bad('INVALID_ALIGNMENT', lp);
        if (typeof l.id !== 'string' || !l.id.trim() || l.id.length > 512 || linkIds.has(l.id)) return bad('INVALID_ALIGNMENT_ID', lp + '.id');
        linkIds.add(l.id);
        if (!isNonNegInt(l.targetStart) || !isNonNegInt(l.targetEnd) || l.targetStart > l.targetEnd || l.targetEnd > raw.targetText.length)
          return bad('ALIGNMENT_TARGET_OUT_OF_RANGE', lp);
        if (l.nativeStart === null || l.nativeEnd === null) {
          if (l.nativeStart !== null || l.nativeEnd !== null) return bad('ALIGNMENT_NATIVE_RANGE_INVALID', lp);
        } else {
          if (typeof raw.nativeText !== 'string') return bad('ALIGNMENT_NATIVE_TEXT_MISSING', lp);
          if (!isNonNegInt(l.nativeStart) || !isNonNegInt(l.nativeEnd) || l.nativeStart > l.nativeEnd || l.nativeEnd > raw.nativeText.length)
            return bad('ALIGNMENT_NATIVE_OUT_OF_RANGE', lp);
        }
        if (!['high', 'medium', 'low', 'unconfirmed'].includes(l.confidence as string)) return bad('INVALID_ALIGNMENT_CONFIDENCE', lp + '.confidence');
        if (l.status !== 'pending' && l.status !== 'confirmed') return bad('INVALID_ALIGNMENT_STATUS', lp + '.status');
        if (!['alternating-structure', 'two-files-structure', 'manual'].includes(l.source as string)) return bad('INVALID_ALIGNMENT_SOURCE', lp + '.source');
      }
    }
    const stored: StoredChapter = {
      bookId: b.id,
      index: raw.index,
      id: raw.id,
      title: raw.title,
      originalTitle: raw.originalTitle,
      targetText: raw.targetText,
      ...(raw.nativeText !== undefined ? { nativeText: raw.nativeText as string } : {}),
      ...(raw.nativeOriginalText !== undefined ? { nativeOriginalText: raw.nativeOriginalText as string } : {}),
      ...(raw.sourceSpans !== undefined ? { sourceSpans: raw.sourceSpans as NonNullable<StoredChapter['sourceSpans']> } : {}),
      ...(raw.nativeSourceSpans !== undefined ? { nativeSourceSpans: raw.nativeSourceSpans as NonNullable<StoredChapter['nativeSourceSpans']> } : {}),
      ...(raw.alignments !== undefined ? { alignments: raw.alignments as AlignmentLink[] } : {}),
      ...(raw.ignored !== undefined ? { ignored: raw.ignored as boolean } : {}),
      ...(raw.manualEdited !== undefined ? { manualEdited: raw.manualEdited as boolean } : {}),
      updatedAt: (raw.updatedAt as number | undefined) ?? (b.updatedAt as number),
    };
    chapters.push(stored);
    chapterByIndex.set(stored.index, stored);
  }
  for (let i = 0; i < chapterCount; i++) if (!indices.has(i)) return bad('MISSING_CHAPTER_INDEX', 'chapters');
  chapters.sort((a, c) => a.index - c.index);
  // Chapter titles metadata
  let chapterTitles: string[];
  if (b.chapterTitles !== undefined) {
    if (!Array.isArray(b.chapterTitles) || b.chapterTitles.length !== chapterCount || b.chapterTitles.some((x) => typeof x !== 'string' || x.length > 500))
      return bad('INVALID_CHAPTER_TITLES', 'book.chapterTitles');
    chapterTitles = (b.chapterTitles as string[]).slice();
  } else {
    legacyCompat = true;
    chapterTitles = chapters.map((c) => c.title);
  }
  // Originals / source references
  if (input.originals !== undefined && !Array.isArray(input.originals)) return bad('INVALID_ORIGINALS', 'originals');
  const originalsRaw = (input.originals as unknown[] | undefined) ?? [];
  if (input.originals === undefined) legacyCompat = true;
  if (originalsRaw.length > chapterCount) return bad('INVALID_ORIGINALS', 'originals');
  const originalIdx = new Set<number>();
  const originals: TextBackup['originals'] = [];
  for (let i = 0; i < originalsRaw.length; i++) {
    const o = originalsRaw[i];
    const p = `originals[${i}]`;
    if (!isRec(o)) return bad('INVALID_ORIGINAL', p);
    if (!isNonNegInt(o.index) || o.index >= chapterCount || originalIdx.has(o.index)) return bad('INVALID_ORIGINAL_INDEX', p + '.index');
    originalIdx.add(o.index);
    if (typeof o.targetOriginal !== 'string') return bad('INVALID_ORIGINAL_TEXT', p + '.targetOriginal');
    totalChars += o.targetOriginal.length;
    if (o.nativeOriginal !== undefined && typeof o.nativeOriginal !== 'string') return bad('INVALID_NATIVE_ORIGINAL', p + '.nativeOriginal');
    if (o.nativeOriginal !== undefined) totalChars += o.nativeOriginal.length;
    if (totalChars > TEXT_BACKUP_LIMITS.maxTotalChars) return bad('BACKUP_TOO_LARGE', 'originals');
    originals.push({
      index: o.index,
      targetOriginal: o.targetOriginal,
      ...(o.nativeOriginal !== undefined ? { nativeOriginal: o.nativeOriginal as string } : {}),
    });
  }
  originals.sort((a, c) => a.index - c.index);
  if (sourceIntegrity === 'complete') {
    for (let i = 0; i < chapterCount; i++) if (!originalIdx.has(i)) return bad('MISSING_ORIGINAL_SOURCE', 'originals');
  } else if (originalsRaw.length !== chapterCount) {
    legacyCompat = true;
  }
  // Validate spans against actual originals where present.
  for (const ch of chapters) {
    const orig = originals.find((o) => o.index === ch.index);
    if (ch.sourceSpans) {
      const sourceLen = orig ? orig.targetOriginal.length : ch.targetText.length;
      if (!isSpanArray(ch.sourceSpans, ch.targetText.length, Math.max(sourceLen, ch.targetText.length))) return bad('INVALID_SOURCE_SPANS', 'chapters');
    }
    if (ch.nativeSourceSpans) {
      const sourceLen = orig?.nativeOriginal ? orig.nativeOriginal.length : (ch.nativeText?.length ?? 0);
      if (!ch.nativeText || !isSpanArray(ch.nativeSourceSpans, ch.nativeText.length, Math.max(sourceLen, ch.nativeText.length)))
        return bad('INVALID_NATIVE_SOURCE_SPANS', 'chapters');
    }
  }
  // Reading position validation
  let position: ReadingPosition | undefined;
  if (input.position !== undefined) {
    const pos = input.position;
    if (!isRec(pos)) return bad('INVALID_POSITION', 'position');
    if (pos.bookId !== undefined && pos.bookId !== b.id) return bad('POSITION_BOOK_MISMATCH', 'position.bookId');
    if (!isNonNegInt(pos.chapterIndex) || pos.chapterIndex >= chapterCount) return bad('POSITION_CHAPTER_OUT_OF_RANGE', 'position.chapterIndex');
    const ch = chapterByIndex.get(pos.chapterIndex)!;
    if (!isNonNegInt(pos.charOffset) || pos.charOffset > ch.targetText.length) return bad('POSITION_OFFSET_OUT_OF_RANGE', 'position.charOffset');
    if (typeof pos.updatedAt !== 'number' || !Number.isFinite(pos.updatedAt)) return bad('INVALID_POSITION', 'position.updatedAt');
    position = { bookId: b.id, chapterIndex: pos.chapterIndex, charOffset: pos.charOffset, updatedAt: pos.updatedAt };
  }
  if (b.sourceIdentity === undefined || b.structureIdentity === undefined) legacyCompat = true;
  const sourceIdentity =
    typeof b.sourceIdentity === 'string' && b.sourceIdentity
      ? b.sourceIdentity
      : `src:legacy:${b.id}`;
  const structureIdentity =
    typeof b.structureIdentity === 'string' && b.structureIdentity
      ? b.structureIdentity
      : `struct:legacy:${b.id}`;
  const book: TextBookMeta = {
    schemaVersion: 1,
    id: b.id,
    title: b.title as string,
    author: b.author as string,
    sourceFormat: typeof b.sourceFormat === 'string' ? b.sourceFormat : 'txt',
    targetLanguage: b.targetLanguage as string,
    nativeLanguage: b.nativeLanguage as string,
    hasNative: b.hasNative as boolean,
    alignment: b.alignment as TextBookMeta['alignment'],
    capabilities: {
      textRead: true,
      audio: false,
      synthesizedAudio: false,
      asr: false,
      translation: false,
      alignment: caps.alignment as TextBookMeta['alignment'],
    },
    contentHash: b.contentHash as string,
    sourceIdentity,
    structureIdentity,
    sourceIntegrity,
    fileNames: rawFileNames as string[],
    targetChars: b.targetChars as number,
    nativeChars: b.nativeChars as number,
    chapterCount,
    chapterTitles,
    createdAt: b.createdAt as number,
    updatedAt: b.updatedAt as number,
    ...(typeof b.lastOpenedAt === 'number' && Number.isFinite(b.lastOpenedAt) ? { lastOpenedAt: b.lastOpenedAt } : {}),
    revision: b.revision as number,
    contentVersion: b.contentVersion as number,
    version: b.version as number,
    ...(typeof b.versionOf === 'string' ? { versionOf: b.versionOf } : {}),
    ...(typeof b.duplicateOf === 'string' ? { duplicateOf: b.duplicateOf } : {}),
    ...(cover ? { cover } : {}),
    epubToc: toc,
    warnings: rawWarnings as string[],
  };
  return {
    ok: true,
    legacyCompat,
    value: { schemaVersion: 1, exportedAt: typeof input.exportedAt === 'number' ? input.exportedAt : 0, book, chapters, originals, ...(position ? { position } : {}) },
  };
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
): Promise<{ ok: true; value: TextBookMeta; legacyCompat?: boolean } | { ok: false; error: { code: string; path?: string } }> {
  const validation = validateTextBackup(input);
  if (!validation.ok) return validation;
  try {
    const backup = validation.value;
    // Resolve any duplicate book id inside the same readwrite transaction so concurrent imports
    // from multiple tabs serialize instead of overwriting the same first record.
    const meta = await withTx(owner, ['books', 'chapters', 'originals', 'positions'], 'readwrite', async (tx) => {
      const books = tx.objectStore('books');
      const chapters = tx.objectStore('chapters');
      const originals = tx.objectStore('originals');
      const positions = tx.objectStore('positions');
      const existing = await request<TextBookMeta[]>(books.getAll());
      let id = backup.book.id;
      if (existing.some((x) => x.id === id)) id = 'text-' + crypto.randomUUID();
      const saved: TextBookMeta = { ...backup.book, id };
      await request(books.put(saved, id));
      for (const c of backup.chapters) {
        await request(chapters.put({ ...c, bookId: id }, key(id, c.index)));
      }
      for (const o of backup.originals) {
        await request(originals.put({ ...o }, key(id, o.index)));
      }
      if (backup.position) await request(positions.put({ ...backup.position, bookId: id }, id));
      return saved;
    });
    return { ok: true, value: meta, ...(validation.legacyCompat ? { legacyCompat: true } : {}) };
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
