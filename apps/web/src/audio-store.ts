import {
  buildAudioBookStructure,
  detectAudioFormat,
  formatPlayability,
  mergeAudioChapters,
  naturalCompare,
  parseId3v2,
  parseSubtitle,
  sortAudioFiles,
  validateSubtitleTrack,
  type AudioAsset,
  type AudioBookMeta,
  type AudioChapter,
  type AudioImportCandidate,
  type AudioImportPreview,
  type AudioMediaProgress,
  type AudioStorageKind,
  type AudioTrack,
  type MediaRange,
  type SubtitleTrack,
} from '@glottoflux/application';

export type StoredAudioChapter = AudioChapter & { bookId: string };
export type AudioSubtitleRecord = SubtitleTrack & { id: string };

const STORES = ['books', 'assets', 'chapters', 'subtitles', 'progress', 'blobs'] as const;
type StoreName = (typeof STORES)[number];
const dbName = (owner: string) => 'GlottoFlux.audio.' + (owner || 'guest');
const OWNER_SEG = (owner: string) => (owner || 'guest').replace(/[^a-zA-Z0-9_-]/g, '_');

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error ?? Error('AUDIO_DB_ERROR'));
  });
}
function open(owner: string): Promise<IDBDatabase> {
  if (owner.length > 512 || /[\u0000-\u001f\u007f]/.test(owner)) return Promise.reject(Error('INVALID_OWNER'));
  return new Promise((ok, no) => {
    const r = indexedDB.open(dbName(owner), 1);
    r.onupgradeneeded = () => {
      for (const n of STORES) if (!r.result.objectStoreNames.contains(n)) r.result.createObjectStore(n);
    };
    r.onsuccess = () => {
      r.result.onversionchange = () => r.result.close();
      ok(r.result);
    };
    r.onblocked = () => no(Error('AUDIO_DB_BLOCKED'));
    r.onerror = () => no(r.error ?? Error('AUDIO_DB_ERROR'));
  });
}
async function withTx<T>(
  owner: string,
  stores: readonly StoreName[],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const db = await open(owner);
  try {
    const tx = db.transaction(stores as string[], mode);
    const done = new Promise<void>((ok, no) => {
      tx.oncomplete = () => ok();
      tx.onabort = () => no(tx.error ?? Error('AUDIO_TX_ABORT'));
      tx.onerror = () => no(tx.error ?? Error('AUDIO_TX_ERROR'));
    });
    try {
      const value = await fn(tx);
      await done;
      return value;
    } catch (e) {
      try {
        tx.abort();
      } catch {
        /* closed */
      }
      await done.catch(() => {});
      throw e;
    }
  } finally {
    db.close();
  }
}
export function audioErrorCode(e: unknown): string {
  if (e && typeof e === 'object') {
    const name = (e as { name?: string }).name;
    if (name === 'QuotaExceededError') return 'QUOTA_EXCEEDED';
    const msg = String((e as { message?: string }).message ?? '');
    if (/quota/i.test(msg)) return 'QUOTA_EXCEEDED';
    if (/^[A-Z_]+/.test(msg)) return msg.split(':')[0]!;
  }
  return 'AUDIO_STORAGE_ERROR';
}

// ---------------------------------------------------------------------------
// Bounded media storage: OPFS streaming preferred; IndexedDB Blob fallback.
// Never reads the whole large audio file into an ArrayBuffer.
// ---------------------------------------------------------------------------
type OpfsDir = {
  getDirectoryHandle?(name: string, opts?: { create?: boolean }): Promise<OpfsDir>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<{ createWritable(): Promise<{ write(data: Blob | BufferSource | string): Promise<void>; close(): Promise<void>; abort?(): Promise<void> }>; getFile(): Promise<File> }>;
  removeEntry?(name: string): Promise<void>;
};
async function opfsDir(owner: string): Promise<OpfsDir | undefined> {
  try {
    const storage = (navigator.storage as unknown as { getDirectory?: () => Promise<{ getDirectoryHandle(n: string, o?: { create?: boolean }): Promise<OpfsDir> }> })?.getDirectory;
    if (!storage) return undefined;
    const root = await storage();
    const app = await root.getDirectoryHandle('glottoflux-audio', { create: true });
    return await app.getDirectoryHandle!(OWNER_SEG(owner), { create: true });
  } catch {
    return undefined;
  }
}

export async function storagePrecheck(fileSize: number): Promise<{ ok: boolean; availableBytes?: number; reason?: string }> {
  try {
    if (!navigator.storage?.estimate) return { ok: true };
    const est = await navigator.storage.estimate();
    const available = (est.quota ?? 0) - (est.usage ?? 0);
    if (est.quota && available < fileSize * 1.1 + 32 * 1024 * 1024)
      return { ok: false, availableBytes: available, reason: 'QUOTA_PRECHECK_FAILED' };
    return { ok: true, availableBytes: available };
  } catch {
    return { ok: true };
  }
}

async function writeMedia(
  owner: string,
  assetId: string,
  file: File | Blob,
  onProgress?: (written: number, total: number) => void,
): Promise<Readonly<{ storage: AudioStorageKind; storageKey: string }>> {
  const dir = await opfsDir(owner);
  if (dir) {
    try {
      const handle = await dir.getFileHandle(assetId, { create: true });
      const writable = await handle.createWritable();
      const chunkSize = 1024 * 1024;
      let written = 0;
      for (let pos = 0; pos < file.size; pos += chunkSize) {
        const chunk = file.slice(pos, Math.min(file.size, pos + chunkSize));
        await writable.write(chunk);
        written += chunk.size;
        onProgress?.(written, file.size);
      }
      await writable.close();
      return { storage: 'opfs', storageKey: `${OWNER_SEG(owner)}/${assetId}` };
    } catch {
      /* fall through to IDB blob fallback */
    }
  }
  await withTx(owner, ['blobs'], 'readwrite', async (tx) => {
    await request(tx.objectStore('blobs').put(file, assetId));
  });
  onProgress?.(file.size, file.size);
  return { storage: 'idb_blob', storageKey: assetId };
}

export async function getMediaBlob(owner: string, asset: Pick<AudioAsset, 'storage' | 'storageKey' | 'id'>): Promise<Blob | undefined> {
  if (asset.storage === 'opfs') {
    const dir = await opfsDir(owner);
    if (dir) {
      try {
        const handle = await dir.getFileHandle(asset.id);
        return await handle.getFile();
      } catch {
        /* missing -> fallback check IDB */
      }
    }
  }
  try {
    return await withTx(owner, ['blobs'], 'readonly', (tx) => request<Blob | undefined>(tx.objectStore('blobs').get(asset.id)));
  } catch {
    return undefined;
  }
}

async function deleteMedia(owner: string, asset: Pick<AudioAsset, 'storage' | 'storageKey' | 'id'>): Promise<void> {
  const dir = await opfsDir(owner);
  if (dir) {
    try {
      await dir.removeEntry?.(asset.id);
    } catch {
      /* ignore */
    }
  }
  try {
    await withTx(owner, ['blobs'], 'readwrite', async (tx) => {
      await request(tx.objectStore('blobs').delete(asset.id));
    });
  } catch {
    /* ignore */
  }
}

export async function mediaMissing(owner: string, asset: AudioAsset): Promise<boolean> {
  return (await getMediaBlob(owner, asset)) === undefined;
}

// ---------------------------------------------------------------------------
// Probing/metadata/fingerprint/import preview
// ---------------------------------------------------------------------------
export async function fingerprintAudioFile(file: File): Promise<string> {
  const first = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
  const tailStart = Math.max(0, file.size - 64 * 1024);
  const tail = new Uint8Array(await file.slice(tailStart, file.size).arrayBuffer());
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (const x of first) {
    a = Math.imul(a ^ x, 0x01000193) >>> 0;
    b = Math.imul(b + x, 0x85ebca6b) >>> 0;
  }
  for (const x of tail) {
    a = Math.imul(a ^ x, 0x01000193) >>> 0;
    b = Math.imul(b + x, 0x85ebca6b) >>> 0;
  }
  return `audio-fp:${file.size}:${a.toString(16)}${b.toString(16)}:${file.name}`;
}

function canPlayType(mime: string): string {
  try {
    return typeof Audio !== 'undefined' ? document.createElement('audio').canPlayType(mime) : '';
  } catch {
    return '';
  }
}

export async function probeAudioDuration(file: File): Promise<{ ok: true; durationMs: number } | { ok: false; error: string }> {
  if (typeof Audio === 'undefined' || typeof URL.createObjectURL !== 'function') return { ok: false, error: 'AUDIO_ENV_UNAVAILABLE' };
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((resolve) => {
      const audio = new Audio();
      let settled = false;
      const finish = (r: { ok: true; durationMs: number } | { ok: false; error: string }) => {
        if (settled) return;
        settled = true;
        audio.removeAttribute('src');
        audio.load();
        resolve(r);
      };
      const timer = setTimeout(() => finish({ ok: false, error: 'METADATA_TIMEOUT' }), 8000);
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => {
        clearTimeout(timer);
        if (Number.isFinite(audio.duration) && audio.duration > 0) finish({ ok: true, durationMs: Math.round(audio.duration * 1000) });
        else finish({ ok: false, error: 'INVALID_DURATION' });
      };
      audio.onerror = () => {
        clearTimeout(timer);
        finish({ ok: false, error: 'UNSUPPORTED_OR_CORRUPT_AUDIO' });
      };
      audio.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function prepareAudioImport(
  owner: string,
  files: readonly File[],
  language: string,
  onProgress?: (done: number, total: number) => void,
): Promise<AudioImportPreview> {
  const existing = await listAudioBooks(owner);
  const existingAssets: AudioAsset[] = [];
  for (const b of existing) existingAssets.push(...(await getAudioAssets(owner, b.id)));
  const sorted = sortAudioFiles(files.map((file) => ({ file, fileName: file.name })));
  const candidates: AudioImportCandidate[] = [];
  let i = 0;
  for (const { file, fileName } of sorted) {
    if (!fileName || file.size === 0) {
      candidates.push({
        id: `aud-${crypto.randomUUID()}`,
        file,
        fileName,
        sizeBytes: file.size,
        format: 'unknown',
        mimeType: file.type,
        playable: false,
        unsupportedReason: 'EMPTY_AUDIO_FILE',
        durationMs: null,
        fingerprint: await fingerprintAudioFile(file),
        error: 'EMPTY_AUDIO_FILE',
      });
      onProgress?.(++i, sorted.length);
      continue;
    }
    const format = detectAudioFormat(fileName, file.type);
    const play = formatPlayability(format, canPlayType);
    const duration = play.playable ? await probeAudioDuration(file) : undefined;
    let metadata: AudioAsset['metadata'];
    let embeddedChapters: AudioAsset['embeddedChapters'];
    try {
      const head = new Uint8Array(await file.slice(0, Math.min(file.size, 2 * 1024 * 1024)).arrayBuffer());
      const id3 = parseId3v2(head);
      if (id3.title || id3.artist || id3.album || id3.coverDataUrl)
        metadata = {
          ...(id3.title ? { title: id3.title } : {}),
          ...(id3.artist ? { artist: id3.artist } : {}),
          ...(id3.album ? { album: id3.album } : {}),
          ...(id3.coverDataUrl ? { coverDataUrl: id3.coverDataUrl } : {}),
          ...(id3.coverMediaType ? { coverMediaType: id3.coverMediaType } : {}),
        };
    } catch {
      /* metadata optional */
    }
    const fingerprint = await fingerprintAudioFile(file);
    const duplicateOf = existingAssets.find((a) => a.fingerprint === fingerprint)?.id;
    candidates.push({
      id: `aud-${crypto.randomUUID()}`,
      file,
      fileName,
      sizeBytes: file.size,
      format,
      mimeType: file.type || '',
      playable: play.playable && Boolean(duration?.ok),
      ...(play.playable && duration && !duration.ok ? { unsupportedReason: duration.error } : {}),
      ...(!play.playable && play.reason ? { unsupportedReason: play.reason } : {}),
      durationMs: duration && duration.ok ? duration.durationMs : null,
      ...(metadata ? { metadata } : {}),
      ...(embeddedChapters ? { embeddedChapters } : {}),
      fingerprint,
      ...(duplicateOf ? { duplicateOf } : {}),
      ...(!play.playable || (duration && !duration.ok) ? { error: play.reason ?? (duration && !duration.ok ? duration.error : 'UNSUPPORTED_AUDIO') } : {}),
    });
    onProgress?.(++i, sorted.length);
  }
  const warnings: string[] = [];
  if (candidates.some((c) => !c.playable)) warnings.push('some_files_unplayable_or_unreadable_will_not_be_imported');
  if (candidates.some((c) => c.duplicateOf)) warnings.push('duplicate_audio_detected');
  if (candidates.some((c) => c.sizeBytes > 256 * 1024 * 1024)) warnings.push('large_audio_over_256mib_streaming_storage');
  return {
    candidates,
    title: candidates[0]?.metadata?.title ?? (candidates[0]?.fileName.replace(/\.[^.]+$/, '') || 'Audio book'),
    author: candidates[0]?.metadata?.artist ?? '',
    language,
    warnings,
  };
}

export type SaveAudioOptions = Readonly<{
  title?: string;
  author?: string;
  language?: string;
  chapterTitles?: readonly string[];
  linkedTextBookId?: string;
}>;

export async function saveAudioBook(
  owner: string,
  preview: AudioImportPreview,
  options: SaveAudioOptions = {},
  onProgress?: (written: number, total: number) => void,
): Promise<{ ok: true; value: AudioBookMeta } | { ok: false; error: { code: string } }> {
  const playable = preview.candidates.filter((c) => c.playable && c.durationMs !== null && !c.error);
  if (!playable.length) return { ok: false, error: { code: 'NO_PLAYABLE_AUDIO' } };
  const bookId = 'audiobook-' + crypto.randomUUID();
  const written: Array<{ storage: AudioStorageKind; storageKey: string; id: string }> = [];
  try {
    const assets: AudioAsset[] = [];
    const now = Date.now();
    for (const c of playable) {
      const pre = await storagePrecheck(c.sizeBytes);
      if (!pre.ok) throw Error(pre.reason ?? 'QUOTA_PRECHECK_FAILED');
      const stored = await writeMedia(owner, c.id, c.file, onProgress);
      written.push({ ...stored, id: c.id });
      assets.push({
        id: c.id,
        bookId,
        fileName: c.fileName,
        sizeBytes: c.sizeBytes,
        mimeType: c.mimeType || c.format,
        format: c.format,
        fingerprint: c.fingerprint,
        durationMs: c.durationMs,
        storage: stored.storage,
        storageKey: stored.storageKey,
        original: true,
        immutable: true,
        language: options.language ?? preview.language,
        ...(c.metadata ? { metadata: c.metadata } : {}),
        ...(c.embeddedChapters ? { embeddedChapters: c.embeddedChapters } : {}),
        importedAt: now,
      });
    }
    const structure = buildAudioBookStructure(assets, { language: options.language ?? preview.language });
    const chapters: StoredAudioChapter[] = structure.chapters.map((c, i) => ({
      ...c,
      bookId,
      title: options.chapterTitles?.[i] ?? c.title,
    }));
    const assetDurations: Record<string, number | null> = {};
    for (const a of assets) assetDurations[a.id] = a.durationMs;
    const meta: AudioBookMeta = {
      schemaVersion: 1,
      id: bookId,
      title: (options.title ?? preview.title).trim().slice(0, 160) || 'Audio book',
      author: (options.author ?? preview.author).trim().slice(0, 160),
      language: options.language ?? preview.language,
      sourceFormat: 'audio',
      assetIds: assets.map((a) => a.id),
      assetCount: assets.length,
      chapterCount: chapters.length,
      chapterTitles: chapters.map((c) => c.title),
      assetDurationsMs: assetDurations,
      totalChapterDurationMs: structure.totalChapterDurationMs,
      distinctAssetDurationMs: structure.distinctAssetDurationMs,
      tracks: structure.tracks,
      subtitleTrackIds: [],
      ...(options.linkedTextBookId ? { linkedTextBookId: options.linkedTextBookId } : {}),
      capabilities: {
        listen: true,
        textRead: Boolean(options.linkedTextBookId),
        subtitles: false,
        bilingualText: false,
        trustedAlignment: false,
        asrPending: true,
        translationPending: true,
      },
      mediaProgress: { chapterIndex: 0, rangeIndex: 0, positionMs: 0 },
      sourceIntegrity: 'complete',
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now,
      revision: 1,
    };
    await withTx(owner, ['books', 'assets', 'chapters', 'subtitles', 'progress'], 'readwrite', async (tx) => {
      const books = tx.objectStore('books');
      const assetStore = tx.objectStore('assets');
      const chapterStore = tx.objectStore('chapters');
      const progress = tx.objectStore('progress');
      await request(books.put(meta, bookId));
      for (const a of assets) await request(assetStore.put(a, a.id));
      for (const c of chapters) await request(chapterStore.put(c, `${bookId}|${c.index}`));
      await request(progress.put({ bookId, chapterIndex: 0, rangeIndex: 0, offsetInRangeMs: 0, absoluteMediaMs: 0, playbackRate: 1, updatedAt: now }, bookId));
    });
    return { ok: true, value: meta };
  } catch (e) {
    for (const w of written) await deleteMedia(owner, { storage: w.storage, storageKey: w.storageKey, id: w.id });
    return { ok: false, error: { code: audioErrorCode(e) } };
  }
}

export async function listAudioBooks(owner: string): Promise<AudioBookMeta[]> {
  try {
    const all = await withTx(owner, ['books'], 'readonly', (tx) => request<AudioBookMeta[]>(tx.objectStore('books').getAll()));
    return all.sort((a, b) => (b.lastOpenedAt ?? b.updatedAt) - (a.lastOpenedAt ?? a.updatedAt));
  } catch {
    return [];
  }
}
export async function getAudioBook(owner: string, id: string): Promise<AudioBookMeta | undefined> {
  try {
    return await withTx(owner, ['books'], 'readonly', (tx) => request<AudioBookMeta | undefined>(tx.objectStore('books').get(id)));
  } catch {
    return undefined;
  }
}
export async function getAudioAssets(owner: string, bookId: string): Promise<AudioAsset[]> {
  try {
    const all = await withTx(owner, ['assets'], 'readonly', (tx) => request<AudioAsset[]>(tx.objectStore('assets').getAll()));
    return all.filter((a) => a.bookId === bookId);
  } catch {
    return [];
  }
}
export async function getAudioChapter(owner: string, bookId: string, index: number): Promise<StoredAudioChapter | undefined> {
  try {
    return await withTx(owner, ['chapters'], 'readonly', (tx) => request<StoredAudioChapter | undefined>(tx.objectStore('chapters').get(`${bookId}|${index}`)));
  } catch {
    return undefined;
  }
}
export async function getAudioChapters(owner: string, bookId: string): Promise<StoredAudioChapter[]> {
  try {
    const all = await withTx(owner, ['chapters'], 'readonly', (tx) => request<StoredAudioChapter[]>(tx.objectStore('chapters').getAll()));
    return all.filter((c) => c.bookId === bookId).sort((a, b) => a.index - b.index);
  } catch {
    return [];
  }
}
export async function getAudioProgress(owner: string, bookId: string): Promise<AudioMediaProgress | undefined> {
  try {
    return await withTx(owner, ['progress'], 'readonly', (tx) => request<AudioMediaProgress | undefined>(tx.objectStore('progress').get(bookId)));
  } catch {
    return undefined;
  }
}
/** Independent media progress record; never writes semantic listening/session state. */
export async function saveAudioProgress(owner: string, progress: AudioMediaProgress): Promise<void> {
  await withTx(owner, ['progress'], 'readwrite', async (tx) => {
    await request(tx.objectStore('progress').put(progress, progress.bookId));
  });
}
export async function touchAudioBook(owner: string, bookId: string): Promise<void> {
  try {
    await withTx(owner, ['books'], 'readwrite', async (tx) => {
      const store = tx.objectStore('books');
      const b = await request<AudioBookMeta | undefined>(store.get(bookId));
      if (b) await request(store.put({ ...b, lastOpenedAt: Date.now() }, bookId));
    });
  } catch {
    /* ignore */
  }
}

export async function saveAudioChapters(owner: string, bookId: string, chapters: readonly StoredAudioChapter[]): Promise<void> {
  await withTx(owner, ['books', 'chapters'], 'readwrite', async (tx) => {
    const store = tx.objectStore('chapters');
    const existing = await request<StoredAudioChapter[]>(store.getAll());
    for (const c of existing) if (c.bookId === bookId) store.delete(`${bookId}|${c.index}`);
    for (let i = 0; i < chapters.length; i++) await request(store.put({ ...chapters[i]!, bookId, index: i }, `${bookId}|${i}`));
    const books = tx.objectStore('books');
    const b = await request<AudioBookMeta | undefined>(books.get(bookId));
    if (b)
      await request(
        books.put(
          {
            ...b,
            chapterCount: chapters.length,
            chapterTitles: chapters.map((c) => c.title),
            totalChapterDurationMs: chapters.reduce((n, c) => n + c.ranges.reduce((m, r) => m + Math.max(0, r.endMs - r.startMs), 0), 0),
            updatedAt: Date.now(),
            revision: b.revision + 1,
          },
          bookId,
        ),
      );
  });
}

export async function mergeStoredAudioChapters(owner: string, bookId: string, index: number): Promise<boolean> {
  const chapters = await getAudioChapters(owner, bookId);
  const merged = mergeAudioChapters(chapters, index);
  if (merged.length === chapters.length) return false;
  await saveAudioChapters(owner, bookId, merged as StoredAudioChapter[]);
  return true;
}

export async function deleteAudioBook(owner: string, bookId: string): Promise<void> {
  const book = await getAudioBook(owner, bookId);
  const assets = await getAudioAssets(owner, bookId);
  const chapters = await getAudioChapters(owner, bookId);
  const subs = await listSubtitleTracks(owner, bookId);
  await withTx(owner, ['books', 'assets', 'chapters', 'subtitles', 'progress'], 'readwrite', async (tx) => {
    tx.objectStore('books').delete(bookId);
    tx.objectStore('progress').delete(bookId);
    for (const a of assets) tx.objectStore('assets').delete(a.id);
    for (const c of chapters) tx.objectStore('chapters').delete(`${bookId}|${c.index}`);
    for (const s of subs) tx.objectStore('subtitles').delete(s.id);
  });
  for (const a of assets) await deleteMedia(owner, a);
  void book;
}

/** Replace an audio source while preserving chapter ranges, subtitles and media progress. */
export async function replaceAudioAssetFile(
  owner: string,
  bookId: string,
  assetId: string,
  file: File,
): Promise<{ ok: true; value: AudioAsset } | { ok: false; error: { code: string } }> {
  try {
    const assets = await getAudioAssets(owner, bookId);
    const old = assets.find((a) => a.id === assetId);
    if (!old) return { ok: false, error: { code: 'ASSET_NOT_FOUND' } };
    const pre = await storagePrecheck(file.size);
    if (!pre.ok) return { ok: false, error: { code: pre.reason ?? 'QUOTA_PRECHECK_FAILED' } };
    const format = detectAudioFormat(file.name, file.type);
    const duration = await probeAudioDuration(file);
    const fingerprint = await fingerprintAudioFile(file);
    const stored = await writeMedia(owner, assetId, file);
    const nextAsset: AudioAsset = {
      ...old,
      fileName: file.name,
      sizeBytes: file.size,
      mimeType: file.type || format,
      format,
      fingerprint,
      durationMs: duration.ok ? duration.durationMs : old.durationMs,
      storage: stored.storage,
      storageKey: stored.storageKey,
    };
    await withTx(owner, ['books', 'assets'], 'readwrite', async (tx) => {
      const assetStore = tx.objectStore('assets');
      await request(assetStore.put(nextAsset, assetId));
      const books = tx.objectStore('books');
      const b = await request<AudioBookMeta | undefined>(books.get(bookId));
      if (b) {
        const warnings = duration.ok ? [] : ['replacement_duration_unverified'];
        await request(
          books.put(
            {
              ...b,
              assetDurationsMs: { ...b.assetDurationsMs, [assetId]: nextAsset.durationMs },
              warnings,
              updatedAt: Date.now(),
              revision: b.revision + 1,
            } as AudioBookMeta,
            bookId,
          ),
        );
      }
    });
    return { ok: true, value: nextAsset };
  } catch (e) {
    return { ok: false, error: { code: audioErrorCode(e) } };
  }
}

// ---------------------------------------------------------------------------
// Subtitles and text association
// ---------------------------------------------------------------------------
export async function saveSubtitleTrack(
  owner: string,
  bookId: string,
  track: SubtitleTrack,
): Promise<{ ok: true; value: SubtitleTrack; validation: ReturnType<typeof validateSubtitleTrack> } | { ok: false; error: { code: string } }> {
  const assets = await getAudioAssets(owner, bookId);
  const duration = assets.reduce((max, a) => Math.max(max, a.durationMs ?? 0), 0) || null;
  const validation = validateSubtitleTrack(track, { mediaDurationMs: duration });
  if (!validation.ok) return { ok: false, error: { code: validation.errors[0] ?? 'INVALID_SUBTITLE' } };
  await withTx(owner, ['books', 'subtitles'], 'readwrite', async (tx) => {
    await request(tx.objectStore('subtitles').put(track, track.id));
    const books = tx.objectStore('books');
    const b = await request<AudioBookMeta | undefined>(books.get(bookId));
    if (b)
      await request(
        books.put(
          {
            ...b,
            subtitleTrackIds: [...new Set([...b.subtitleTrackIds, track.id])],
            capabilities: { ...b.capabilities, subtitles: true },
            updatedAt: Date.now(),
            revision: b.revision + 1,
          },
          bookId,
        ),
      );
  });
  return { ok: true, value: track, validation };
}

export async function listSubtitleTracks(owner: string, bookId: string): Promise<SubtitleTrack[]> {
  try {
    const all = await withTx(owner, ['subtitles'], 'readonly', (tx) => request<SubtitleTrack[]>(tx.objectStore('subtitles').getAll()));
    return all.filter((s) => s.bookId === bookId);
  } catch {
    return [];
  }
}

export async function parseSubtitleFile(file: File): Promise<{ ok: true; format: 'srt' | 'vtt' | 'lrc'; cues: SubtitleTrack['cues'] } | { ok: false; error: string }> {
  if (file.size > 8 * 1024 * 1024) return { ok: false, error: 'SUBTITLE_FILE_TOO_LARGE' };
  const text = await file.text();
  return parseSubtitle(text);
}

export async function linkAudioToTextBook(
  owner: string,
  bookId: string,
  textBookId: string | undefined,
  mapping?: Readonly<{ textChapterIndex: number; title?: string }>[],
  bilingual = false,
): Promise<boolean> {
  try {
    await withTx(owner, ['books', 'chapters'], 'readwrite', async (tx) => {
      const books = tx.objectStore('books');
      const b = await request<AudioBookMeta | undefined>(books.get(bookId));
      if (!b) return;
      const chapters = (await request<StoredAudioChapter[]>(tx.objectStore('chapters').getAll())).filter((c) => c.bookId === bookId);
      for (let i = 0; i < chapters.length; i++) {
        const c = chapters[i]!;
        const m = mapping?.[i];
        const next: StoredAudioChapter = {
          ...c,
          ...(textBookId
            ? {
                textChapterIndex: m?.textChapterIndex ?? c.textChapterIndex ?? i,
                ...(m?.title ? { title: m.title } : {}),
              }
            : {}),
        };
        if (!textBookId) {
          delete (next as unknown as Record<string, unknown>).textChapterIndex;
        }
        await request(tx.objectStore('chapters').put(next, `${bookId}|${c.index}`));
      }
      const nextBook: AudioBookMeta = {
        ...b,
        ...(textBookId ? { linkedTextBookId: textBookId, textLinkedChapterCount: chapters.length } : {}),
        capabilities: {
          ...b.capabilities,
          textRead: Boolean(textBookId),
          bilingualText: Boolean(textBookId) && bilingual,
          trustedAlignment: false,
        },
        updatedAt: Date.now(),
        revision: b.revision + 1,
      };
      if (!textBookId) {
        delete (nextBook as unknown as Record<string, unknown>).linkedTextBookId;
        delete (nextBook as unknown as Record<string, unknown>).textLinkedChapterCount;
      }
      await request(books.put(nextBook, bookId));
    });
    return true;
  } catch {
    return false;
  }
}

export async function audioBookByTextBook(owner: string, textBookId: string): Promise<AudioBookMeta | undefined> {
  return (await listAudioBooks(owner)).find((b) => b.linkedTextBookId === textBookId);
}

export async function eraseAudioData(owner: string): Promise<void> {
  const dir = await opfsDir(owner);
  if (dir) {
    try {
      await dir.removeEntry?.(''); // best-effort; individual assets also deleted by DB removal
    } catch {
      /* ignore */
    }
  }
  await new Promise<void>((ok, no) => {
    const r = indexedDB.deleteDatabase(dbName(owner));
    r.onsuccess = () => ok();
    r.onerror = () => no(r.error ?? Error('AUDIO_DB_DELETE_FAILED'));
    r.onblocked = () => no(Error('CLOSE_OTHER_TABS'));
  });
}

export { naturalCompare };
export type { AudioAsset, AudioBookMeta, AudioChapter, AudioImportPreview, AudioMediaProgress, AudioTrack, MediaRange, SubtitleTrack };
