import {
  buildAudioBookStructure,
  classifyAudioReplacement,
  detectAudioFormat,
  formatPlayability,
  mergeAudioChapters,
  naturalCompare,
  parseId3v2,
  parseSubtitle,
  restoreMediaProgress,
  Sha256Stream,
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

const STORES = ['books', 'assets', 'chapters', 'subtitles', 'progress', 'blobs', 'staging'] as const;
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
    const r = indexedDB.open(dbName(owner), 2);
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
// Media is written under an independent mediaKey; assets reference it only in metadata.
// ---------------------------------------------------------------------------
export type OpfsDiagnostic = Readonly<{ available: boolean; reason?: string; detail?: string }>;
type OpfsDir = {
  getDirectoryHandle?(name: string, opts?: { create?: boolean }): Promise<OpfsDir>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<{
    createWritable?(): Promise<{ write(data: Blob | BufferSource | string): Promise<void>; close(): Promise<void>; abort?(): Promise<void> }>;
    getFile(): Promise<File>;
  }>;
  removeEntry?(name: string, options?: { recursive?: boolean }): Promise<void>;
};

export function storageErrorCode(e: unknown): string {
  if (e && typeof e === 'object') {
    const name = String((e as { name?: string }).name ?? '');
    if (name === 'QuotaExceededError') return 'QUOTA_EXCEEDED';
    if (name === 'AbortError') return 'STORAGE_ABORTED';
    if (name === 'SecurityError' || name === 'NotAllowedError') return 'PERMISSION_DENIED';
    if (name === 'NotFoundError') return 'STORAGE_NOT_FOUND';
    const msg = String((e as { message?: string }).message ?? '');
    if (/quota/i.test(msg)) return 'QUOTA_EXCEEDED';
    if (/^[A-Z_]+/.test(msg)) return msg.split(':')[0]!;
  }
  return 'STORAGE_IMPLEMENTATION_ERROR';
}

/** Native StorageManager.getDirectory must be invoked with its receiver bound. */
export async function probeOpfs(owner: string): Promise<Readonly<{ dir?: OpfsDir; diagnostic: OpfsDiagnostic }>> {
  const sm = typeof navigator !== 'undefined' ? (navigator.storage as unknown as { getDirectory?: () => Promise<OpfsDir> }) : undefined;
  if (!sm || typeof sm.getDirectory !== 'function')
    return { diagnostic: { available: false, reason: 'API_MISSING' } };
  if (typeof isSecureContext !== 'undefined' && isSecureContext === false)
    return { diagnostic: { available: false, reason: 'INSECURE_CONTEXT' } };
  try {
    // Preserve receiver: calling an extracted function would throw Illegal invocation.
    const root = await sm.getDirectory.call(sm);
    if (!root || typeof root.getDirectoryHandle !== 'function')
      return { diagnostic: { available: false, reason: 'OPFS_NOT_SUPPORTED', detail: 'getDirectoryHandle_missing' } };
    const app = await root.getDirectoryHandle!('glottoflux-audio', { create: true });
    const dir = await app.getDirectoryHandle!(OWNER_SEG(owner), { create: true });
    return { dir, diagnostic: { available: true } };
  } catch (e) {
    const code = storageErrorCode(e);
    return {
      diagnostic: {
        available: false,
        reason:
          code === 'QUOTA_EXCEEDED' || code === 'PERMISSION_DENIED' || code === 'STORAGE_ABORTED'
            ? code
            : 'OPFS_DIRECTORY_FAILED',
        detail: code,
      },
    };
  }
}

export async function storagePrecheck(fileSize: number): Promise<{ ok: boolean; availableBytes?: number; reason?: string }> {
  try {
    if (!navigator.storage?.estimate) return { ok: true };
    const est = await navigator.storage.estimate.call(navigator.storage);
    const available = (est.quota ?? 0) - (est.usage ?? 0);
    if (est.quota && available < fileSize * 1.1 + 32 * 1024 * 1024)
      return { ok: false, availableBytes: available, reason: 'QUOTA_PRECHECK_FAILED' };
    return { ok: true, availableBytes: available };
  } catch (e) {
    const code = storageErrorCode(e);
    if (code === 'QUOTA_EXCEEDED') return { ok: false, reason: 'QUOTA_PRECHECK_FAILED' };
    return { ok: true };
  }
}

async function writeOpfsFile(dir: OpfsDir, mediaKey: string, file: Blob, onProgress?: (written: number, total: number) => void): Promise<void> {
  const handle = await dir.getFileHandle(mediaKey, { create: true });
  if (typeof handle.createWritable !== 'function') throw Error('OPFS_WRITABLE_UNSUPPORTED');
  const writable = await handle.createWritable();
  const chunkSize = 1024 * 1024;
  let written = 0;
  try {
    for (let pos = 0; pos < file.size; pos += chunkSize) {
      const chunk = file.slice(pos, Math.min(file.size, pos + chunkSize));
      await writable.write(chunk);
      written += chunk.size;
      onProgress?.(written, file.size);
    }
    await writable.close();
  } catch (e) {
    try {
      if (writable.abort) await writable.abort();
    } catch {
      /* ignore */
    }
    try {
      await dir.removeEntry?.(mediaKey);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

async function deleteMediaKey(owner: string, storage: AudioStorageKind, mediaKey: string): Promise<void> {
  if (storage === 'opfs') {
    const probe = await probeOpfs(owner);
    if (!probe.dir) throw Error('OPFS_UNAVAILABLE');
    try {
      await probe.dir.removeEntry?.(mediaKey);
    } catch (e) {
      const name = e && typeof e === 'object' ? String((e as { name?: string }).name ?? '') : '';
      if (name !== 'NotFoundError') throw e;
    }
  }
  await withTx(owner, ['blobs'], 'readwrite', async (tx) => {
    await request(tx.objectStore('blobs').delete(mediaKey));
  });
}
async function safeDeleteMediaKey(owner: string, storage: AudioStorageKind, mediaKey: string): Promise<void> {
  try {
    await deleteMediaKey(owner, storage, mediaKey);
  } catch {
    /* best-effort cleanup; staging markers keep failed cleanup retryable */
  }
}

type StagingState = 'writing' | 'verifying' | 'committing' | 'committed' | 'cancelled' | 'failed' | 'abandoned';
type StagingMarker = {
  mediaKey: string;
  storage: AudioStorageKind;
  createdAt: number;
  updatedAt?: number;
  operation: string;
  state?: StagingState;
  ownerId?: string;
  leaseUntil?: number;
  fence?: number;
};
const STAGE_OWNER_ID = 'writer-' + crypto.randomUUID();
const STAGE_LEASE_MS = 30_000;
const STAGE_HEARTBEAT_MS = 10_000;
const LEGACY_STAGE_GRACE_MS = 5 * 60_000;
const MAX_STAGE_SCAN = 64;

async function markStaging(owner: string, marker: StagingMarker): Promise<void> {
  await withTx(owner, ['staging'], 'readwrite', async (tx) => {
    await request(tx.objectStore('staging').put(marker, marker.mediaKey));
  });
}
async function renewStaging(owner: string, mediaKey: string, ownerId: string, fence: number, state: StagingState): Promise<void> {
  await withTx(owner, ['staging'], 'readwrite', async (tx) => {
    const store = tx.objectStore('staging');
    const cur = await request<StagingMarker | undefined>(store.get(mediaKey));
    if (!cur || cur.ownerId !== ownerId || (cur.fence ?? 0) !== fence) throw Error('STAGING_OWNERSHIP_LOST');
    const now = Date.now();
    const next: StagingMarker = { ...cur, state, updatedAt: now, leaseUntil: now + STAGE_LEASE_MS };
    await request(store.put(next, mediaKey));
  });
}
async function clearStagingIfFence(owner: string, mediaKey: string, ownerId: string, fence: number): Promise<void> {
  try {
    await withTx(owner, ['staging'], 'readwrite', async (tx) => {
      const store = tx.objectStore('staging');
      const cur = await request<StagingMarker | undefined>(store.get(mediaKey));
      if (cur && cur.ownerId === ownerId && (cur.fence ?? 0) === fence) await request(store.delete(mediaKey));
    });
  } catch {
    /* retry later via cleanup */
  }
}

/** Verify staging ownership/fence inside an atomic metadata transaction; aborts on lost ownership. */
async function verifyStagingInTx(tx: IDBTransaction, staged: Pick<StagedMedia, 'mediaKey' | 'ownerId' | 'fence'>): Promise<void> {
  const store = tx.objectStore('staging');
  const cur = await request<StagingMarker | undefined>(store.get(staged.mediaKey));
  if (!cur || cur.ownerId !== staged.ownerId || (cur.fence ?? 0) !== staged.fence)
    throw Error('STAGING_OWNERSHIP_LOST');
  // Committed marker is removed in the same metadata transaction; residual committed markers
  // (from a crash window) would only be removed by cleanup without touching referenced media.
  await request(store.delete(staged.mediaKey));
}

export type StagedMedia = Readonly<{
  mediaKey: string;
  storage: AudioStorageKind;
  storageKey: string;
  diagnostic?: string;
  ownerId: string;
  fence: number;
}>;

function assetMediaKeys(assets: readonly AudioAsset[]): Set<string> {
  const out = new Set<string>();
  for (const a of assets) out.add(mediaKeyOf(a));
  return out;
}

/** Bounded ownership-aware recovery: never deletes active/owned/referenced staging media. */
export async function cleanupStagedMedia(owner: string): Promise<number> {
  const now = Date.now();
  const claimed: Array<{ mediaKey: string; storage: AudioStorageKind; fence: number; ownerId: string }> = [];
  let markerOnly = 0;
  try {
    await withTx(owner, ['staging', 'assets'], 'readwrite', async (tx) => {
      const staging = tx.objectStore('staging');
      const referenced = assetMediaKeys(await request<AudioAsset[]>(tx.objectStore('assets').getAll()));
      const rows = await new Promise<StagingMarker[]>((ok, no) => {
        const out: StagingMarker[] = [];
        const r = staging.openCursor();
        r.onsuccess = () => {
          const c = r.result;
          if (!c) return ok(out);
          out.push(c.value as StagingMarker);
          if (out.length >= MAX_STAGE_SCAN) return ok(out);
          c.continue();
        };
        r.onerror = () => no(r.error);
      });
      for (const m of rows) {
        const storage = m.storage ?? 'opfs';
        const key = m.mediaKey;
        if (referenced.has(key)) {
          // Committed asset media must never be deleted; remove only the residual marker.
          await request(staging.delete(key));
          markerOnly++;
          continue;
        }
        const state = m.state;
        const fence = m.fence ?? 0;
        if (state === 'committed') {
          await request(staging.delete(key));
          markerOnly++;
          continue;
        }
        const activeState = state === 'writing' || state === 'verifying' || state === 'committing';
        if (activeState) {
          const lease = typeof m.leaseUntil === 'number' && Number.isFinite(m.leaseUntil) ? m.leaseUntil : (m.createdAt ?? now) + LEGACY_STAGE_GRACE_MS;
          if (lease > now) continue; // active writer or legacy fresh marker: never clean
        } else if (state === undefined) {
          // Legacy marker without state: retain during grace window.
          if ((m.createdAt ?? now) + LEGACY_STAGE_GRACE_MS > now) continue;
        } else if (state !== 'cancelled' && state !== 'failed' && state !== 'abandoned') {
          continue;
        }
        // Claim ownership atomically with a new fence; old writer's renew/commit will fail.
        const claimOwner = STAGE_OWNER_ID;
        const claimFence = fence + 1;
        await request(
          staging.put(
            {
              ...m,
              storage,
              state: 'abandoned',
              ownerId: claimOwner,
              fence: claimFence,
              updatedAt: now,
              leaseUntil: now + STAGE_LEASE_MS,
            },
            key,
          ),
        );
        claimed.push({ mediaKey: key, storage, fence: claimFence, ownerId: claimOwner });
      }
    });
  } catch {
    return 0;
  }
  let cleaned = 0;
  for (const c of claimed) {
    try {
      await deleteMediaKey(owner, c.storage, c.mediaKey);
      await clearStagingIfFence(owner, c.mediaKey, c.ownerId, c.fence);
      cleaned++;
    } catch {
      // Keep abandoned marker for safe retry on next recovery scan.
    }
  }
  void markerOnly;
  return cleaned;
}

/**
 * Stage media under a new independent key with bounded-memory streaming and lease ownership.
 * Fallback to IDB Blob happens only for unsupported/unavailable OPFS; quota/abort/implementation
 * errors are surfaced instead of swallowed.
 */
export async function stageMedia(
  owner: string,
  file: Blob,
  operation: string,
  onProgress?: (written: number, total: number) => void,
): Promise<{ ok: true; value: StagedMedia } | { ok: false; error: { code: string; detail?: string } }> {
  const pre = await storagePrecheck(file.size);
  if (!pre.ok) return { ok: false, error: { code: pre.reason ?? 'QUOTA_PRECHECK_FAILED' } };
  const mediaKey = 'media-' + crypto.randomUUID();
  const probe = await probeOpfs(owner);
  let storage: AudioStorageKind = 'opfs';
  let storageKey = `${OWNER_SEG(owner)}/${mediaKey}`;
  let diagnostic: string | undefined;
  const fallbackReasons = new Set(['API_MISSING', 'INSECURE_CONTEXT', 'OPFS_NOT_SUPPORTED']);
  if (!probe.dir) {
    if (probe.diagnostic.reason && !fallbackReasons.has(probe.diagnostic.reason) && probe.diagnostic.reason !== 'QUOTA_EXCEEDED' && probe.diagnostic.reason !== 'PERMISSION_DENIED') {
      return { ok: false, error: { code: probe.diagnostic.reason, ...(probe.diagnostic.detail ? { detail: probe.diagnostic.detail } : {}) } };
    }
    if (probe.diagnostic.reason === 'QUOTA_EXCEEDED') return { ok: false, error: { code: 'QUOTA_EXCEEDED' } };
    storage = 'idb_blob';
    storageKey = mediaKey;
    diagnostic = `fallback:${probe.diagnostic.reason ?? 'OPFS_UNAVAILABLE'}`;
  }
  const ownerId = STAGE_OWNER_ID;
  const fence = 1;
  const now = Date.now();
  await markStaging(owner, { mediaKey, storage, createdAt: now, updatedAt: now, operation, state: 'writing', ownerId, leaseUntil: now + STAGE_LEASE_MS, fence });
  const heartbeat = setInterval(() => {
    void renewStaging(owner, mediaKey, ownerId, fence, 'writing').catch(() => {});
  }, STAGE_HEARTBEAT_MS);
  try {
    if (storage === 'opfs') {
      try {
        await writeOpfsFile(probe.dir!, mediaKey, file, onProgress);
      } catch (e) {
        const code = storageErrorCode(e);
        if (String(e instanceof Error ? e.message : e) === 'OPFS_WRITABLE_UNSUPPORTED') {
          await safeDeleteMediaKey(owner, 'opfs', mediaKey);
          storage = 'idb_blob';
          storageKey = mediaKey;
          diagnostic = 'fallback:OPFS_WRITABLE_UNSUPPORTED';
          await withTx(owner, ['staging'], 'readwrite', async (tx) => {
            const st = tx.objectStore('staging');
            const cur = await request<StagingMarker | undefined>(st.get(mediaKey));
            if (cur) await request(st.put({ ...cur, storage, updatedAt: Date.now(), leaseUntil: Date.now() + STAGE_LEASE_MS }, mediaKey));
          });
        } else {
          await safeDeleteMediaKey(owner, 'opfs', mediaKey);
          await clearStagingIfFence(owner, mediaKey, ownerId, fence);
          return { ok: false, error: { code: code === 'QUOTA_EXCEEDED' ? 'QUOTA_EXCEEDED' : code === 'STORAGE_ABORTED' ? 'STORAGE_ABORTED' : code } };
        }
      }
    }
    if (storage === 'idb_blob') {
      try {
        await withTx(owner, ['blobs'], 'readwrite', async (tx) => {
          await request(tx.objectStore('blobs').put(file, mediaKey));
        });
        onProgress?.(file.size, file.size);
      } catch (e) {
        await clearStagingIfFence(owner, mediaKey, ownerId, fence);
        const code = storageErrorCode(e);
        return { ok: false, error: { code: code === 'QUOTA_EXCEEDED' ? 'QUOTA_EXCEEDED' : code } };
      }
    }
    await renewStaging(owner, mediaKey, ownerId, fence, 'verifying');
    return { ok: true, value: { mediaKey, storage, storageKey, ...(diagnostic ? { diagnostic } : {}), ownerId, fence } };
  } catch (e) {
    await safeDeleteMediaKey(owner, storage, mediaKey);
    await clearStagingIfFence(owner, mediaKey, ownerId, fence);
    return { ok: false, error: { code: storageErrorCode(e) } };
  } finally {
    clearInterval(heartbeat);
  }
}

export async function discardStagedMedia(owner: string, staged: Pick<StagedMedia, 'mediaKey' | 'storage' | 'ownerId' | 'fence'>): Promise<void> {
  let claim: { ownerId: string; fence: number } | undefined;
  try {
    await withTx(owner, ['staging'], 'readwrite', async (tx) => {
      const store = tx.objectStore('staging');
      const cur = await request<StagingMarker | undefined>(store.get(staged.mediaKey));
      if (!cur || cur.ownerId !== staged.ownerId || (cur.fence ?? 0) !== staged.fence) return;
      const fence = (cur.fence ?? 0) + 1;
      await request(
        store.put({ ...cur, state: 'failed', ownerId: staged.ownerId, fence, updatedAt: Date.now(), leaseUntil: Date.now() + STAGE_LEASE_MS }, staged.mediaKey),
      );
      claim = { ownerId: staged.ownerId, fence };
    });
  } catch {
    return;
  }
  if (!claim) return;
  try {
    await deleteMediaKey(owner, staged.storage, staged.mediaKey);
    await clearStagingIfFence(owner, staged.mediaKey, claim.ownerId, claim.fence);
  } catch {
    /* failed marker remains for bounded cleanup retry */
  }
}

export async function commitStagedMedia(owner: string, staged: Pick<StagedMedia, 'mediaKey' | 'ownerId' | 'fence'>): Promise<void> {
  await clearStagingIfFence(owner, staged.mediaKey, staged.ownerId, staged.fence);
}

function mediaKeyOf(asset: Pick<AudioAsset, 'id' | 'storageKey'>): string {
  const k = asset.storageKey.includes('/') ? asset.storageKey.slice(asset.storageKey.lastIndexOf('/') + 1) : asset.storageKey;
  return k || asset.id;
}

export async function getMediaBlob(owner: string, asset: Pick<AudioAsset, 'storage' | 'storageKey' | 'id'>): Promise<Blob | undefined> {
  const key = mediaKeyOf(asset);
  if (asset.storage === 'opfs') {
    const probe = await probeOpfs(owner);
    if (probe.dir) {
      try {
        const handle = await probe.dir.getFileHandle(key);
        return await handle.getFile();
      } catch {
        /* missing */
      }
    }
  }
  try {
    return await withTx(owner, ['blobs'], 'readonly', (tx) => request<Blob | undefined>(tx.objectStore('blobs').get(key)));
  } catch {
    return undefined;
  }
}

export async function mediaMissing(owner: string, asset: AudioAsset): Promise<boolean> {
  return (await getMediaBlob(owner, asset)) === undefined;
}

export async function contentSha256Stream(
  file: Blob,
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  const h = new Sha256Stream();
  const chunk = 1024 * 1024;
  for (let pos = 0; pos < file.size; pos += chunk) {
    if (signal?.aborted) throw Error('HASH_ABORTED');
    const slice = file.slice(pos, Math.min(file.size, pos + chunk));
    h.update(new Uint8Array(await slice.arrayBuffer()));
    if (signal?.aborted) throw Error('HASH_ABORTED');
    onProgress?.(Math.min(file.size, pos + chunk), file.size);
  }
  return 'sha256:' + h.hex();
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
  const stagedList: StagedMedia[] = [];
  try {
    const assets: AudioAsset[] = [];
    const now = Date.now();
    for (const c of playable) {
      const stagedRes = await stageMedia(owner, c.file, 'import', onProgress);
      if (!stagedRes.ok) throw Error(stagedRes.error.code);
      const staged = stagedRes.value;
      stagedList.push(staged);
      // Full content identity for <=64MiB; larger files keep sampled fingerprint and require explicit
      // user confirmation for relink/replacement identity paths.
      const contentSha256 = c.sizeBytes <= 64 * 1024 * 1024 ? await contentSha256Stream(c.file) : undefined;
      assets.push({
        id: c.id,
        bookId,
        fileName: c.fileName,
        sizeBytes: c.sizeBytes,
        mimeType: c.mimeType || c.format,
        format: c.format,
        fingerprint: c.fingerprint,
        ...(contentSha256 ? { contentSha256 } : {}),
        durationMs: c.durationMs,
        storage: staged.storage,
        storageKey: staged.storageKey,
        ...(staged.diagnostic ? { storageDiagnostics: staged.diagnostic } : {}),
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
    const firstAssetId = assets[0]?.id;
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
      structureRevision: 1,
    };
    await withTx(owner, ['books', 'assets', 'chapters', 'subtitles', 'progress', 'staging'], 'readwrite', async (tx) => {
      const books = tx.objectStore('books');
      const assetStore = tx.objectStore('assets');
      const chapterStore = tx.objectStore('chapters');
      const progress = tx.objectStore('progress');
      await request(books.put(meta, bookId));
      for (const s of stagedList) await verifyStagingInTx(tx, s);
      for (const a of assets) await request(assetStore.put(a, a.id));
      for (const c of chapters) await request(chapterStore.put(c, `${bookId}|${c.index}`));
      await request(
        progress.put(
          {
            bookId,
            chapterIndex: 0,
            rangeIndex: 0,
            offsetInRangeMs: 0,
            absoluteMediaMs: 0,
            assetId: firstAssetId,
            chapterId: chapters[0]?.id,
            playbackRate: 1,
            updatedAt: now,
          },
          bookId,
        ),
      );
    });
    return { ok: true, value: meta };
  } catch (e) {
    for (const s of stagedList) await discardStagedMedia(owner, s);
    return { ok: false, error: { code: audioErrorCode(e) } };
  }
}

export async function listAudioBooks(owner: string): Promise<AudioBookMeta[]> {
  await cleanupStagedMedia(owner);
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
const PROGRESS_LEASE_MS = 5000;

export type ProgressWriteResult =
  | Readonly<{ ok: true; revision: number; writerFence: number }>
  | Readonly<{ ok: false; error: Readonly<{ code: 'STALE_WRITER' | 'PROGRESS_CONFLICT' | 'PROGRESS_NOT_FOUND' | string }> }>;

/** Claim explicit progress ownership with a monotonic writer fence (bounded, no history rows). */
export async function claimAudioProgressOwnership(
  owner: string,
  bookId: string,
  writerId: string,
): Promise<ProgressWriteResult> {
  try {
    return await withTx(owner, ['progress'], 'readwrite', async (tx) => {
      const store = tx.objectStore('progress');
      const cur = await request<AudioMediaProgress | undefined>(store.get(bookId));
      if (!cur) return { ok: true, revision: 0, writerFence: 1 };
      const now = Date.now();
      const same = cur.writerId === writerId;
      const writerFence = same ? (cur.writerFence ?? 1) : (cur.writerFence ?? 0) + 1;
      const revision = (cur.revision ?? 0) + 1;
      const next: AudioMediaProgress = {
        ...cur,
        revision,
        writerId,
        writerFence,
        leaseUntil: now + PROGRESS_LEASE_MS,
        updatedAt: now,
      };
      await request(store.put(next, bookId));
      return { ok: true, revision, writerFence };
    });
  } catch (e) {
    return { ok: false, error: { code: audioErrorCode(e) } };
  }
}

/** Independent media progress write; never writes semantic listening state. */
export async function saveAudioProgress(owner: string, progress: AudioMediaProgress): Promise<ProgressWriteResult> {
  try {
    return await withTx(owner, ['progress'], 'readwrite', async (tx) => {
      const store = tx.objectStore('progress');
      const existing = await request<AudioMediaProgress | undefined>(store.get(progress.bookId));
      const now = Date.now();
      const hasCas = typeof progress.revision === 'number' && typeof progress.writerFence === 'number';
      if (existing && hasCas && existing.writerId !== undefined) {
        if ((existing.writerFence ?? 0) !== progress.writerFence)
          return { ok: false, error: { code: 'STALE_WRITER' } };
        if ((existing.revision ?? 0) !== progress.revision)
          return { ok: false, error: { code: 'PROGRESS_CONFLICT' } };
      } else if (existing && typeof existing.updatedAt === 'number' && existing.updatedAt > progress.updatedAt && !hasCas) {
        // legacy timestamp guard only when no writer CAS metadata exists
        return { ok: false, error: { code: 'PROGRESS_CONFLICT' } };
      }
      const revision = (existing?.revision ?? 0) + 1;
      const writerFence = progress.writerFence ?? existing?.writerFence ?? 1;
      const writer = progress.writerId ?? existing?.writerId;
      const next: AudioMediaProgress = {
        ...progress,
        revision,
        ...(writer !== undefined ? { writerId: writer } : {}),
        writerFence,
        leaseUntil: now + PROGRESS_LEASE_MS,
      };
      await request(store.put(next, progress.bookId));
      return { ok: true, revision, writerFence };
    });
  } catch (e) {
    return { ok: false, error: { code: audioErrorCode(e) } };
  }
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

function migrateProgressForChapters(
  progress: AudioMediaProgress | undefined,
  chapters: readonly StoredAudioChapter[],
  structureRevision: number,
  now: number,
  assetVersions?: Readonly<Record<string, string | undefined>>,
): AudioMediaProgress | undefined {
  if (!progress) return undefined;
  const restored = restoreMediaProgress(progress, chapters, assetVersions ? { assetVersions } : undefined);
  // R3-01: when no unique trusted mapping exists, never overwrite the last trusted saved media
  // progress with a guessed temporary hint. Keep the original fields and mark needsReview.
  if (restored.unresolved) {
    return {
      ...progress,
      needsReview: true,
      structureRevision,
      revision: (progress.revision ?? 0) + 1,
      updatedAt: now,
    };
  }
  return {
    ...progress,
    chapterIndex: restored.chapterIndex,
    ...(restored.chapterId ? { chapterId: restored.chapterId } : {}),
    rangeIndex: restored.rangeIndex,
    ...(restored.rangeId ? { rangeId: restored.rangeId } : {}),
    ...(restored.assetId ? { assetId: restored.assetId } : {}),
    rangeStartMs: restored.rangeStartMs,
    rangeEndMs: restored.rangeEndMs,
    offsetInRangeMs: restored.offsetInRangeMs,
    absoluteMediaMs: restored.absoluteMediaMs,
    playbackRate: restored.playbackRate,
    structureRevision,
    ...(restored.needsReview ? { needsReview: true } : {}),
    revision: (progress.revision ?? 0) + 1,
    updatedAt: now,
  };
}

export async function saveAudioChapters(owner: string, bookId: string, chapters: readonly StoredAudioChapter[]): Promise<void> {
  await withTx(owner, ['books', 'chapters', 'subtitles', 'progress', 'assets'], 'readwrite', async (tx) => {
    const store = tx.objectStore('chapters');
    const existing = await request<StoredAudioChapter[]>(store.getAll());
    for (const c of existing) if (c.bookId === bookId) store.delete(`${bookId}|${c.index}`);
    for (let i = 0; i < chapters.length; i++) await request(store.put({ ...chapters[i]!, bookId, index: i }, `${bookId}|${i}`));
    const books = tx.objectStore('books');
    const b = await request<AudioBookMeta | undefined>(books.get(bookId));
    const now = Date.now();
    const structureRevision = (b?.structureRevision ?? 1) + 1;
    if (b)
      await request(
        books.put(
          {
            ...b,
            chapterCount: chapters.length,
            chapterTitles: chapters.map((c) => c.title),
            totalChapterDurationMs: chapters.reduce((n, c) => n + c.ranges.reduce((m, r) => m + Math.max(0, r.endMs - r.startMs), 0), 0),
            structureRevision,
            updatedAt: now,
            revision: b.revision + 1,
          },
          bookId,
        ),
      );
    const progressStore = tx.objectStore('progress');
    const prog = await request<AudioMediaProgress | undefined>(progressStore.get(bookId));
    const assetVersions: Record<string, string | undefined> = {};
    for (const a of await request<AudioAsset[]>(tx.objectStore('assets').getAll()))
      assetVersions[a.id] = a.contentSha256 ?? a.storageKey;
    const migrated = migrateProgressForChapters(prog, chapters, structureRevision, now, assetVersions);
    if (migrated) await request(progressStore.put(migrated, bookId));
    const subStore = tx.objectStore('subtitles');
    const tracks = (await request<SubtitleTrack[]>(subStore.getAll())).filter((t) => t.bookId === bookId);
    for (const t of tracks) {
      const chapterChanged =
        t.chapterIndex !== undefined &&
        (t.chapterIndex >= chapters.length || chapters[t.chapterIndex]?.ranges.some((r) => t.assetId && r.assetId !== t.assetId) === true);
      if (chapterChanged && t.needsReview !== true) {
        await request(subStore.put({ ...t, needsReview: true }, t.id));
      }
    }
  });
}

export async function mergeStoredAudioChapters(owner: string, bookId: string, index: number): Promise<boolean> {
  const before = await getAudioChapters(owner, bookId);
  const merged = mergeAudioChapters(before, index);
  if (merged.length === before.length) return false;
  // Ensure ranges preserve stable ids through merges where legacy fixtures lacked them.
  const withIds: StoredAudioChapter[] = merged.map((c, i) => ({
    ...(c as StoredAudioChapter),
    bookId,
    index: i,
    ranges: c.ranges.map((r, ri) => ({ ...r, id: r.id ?? `${c.id}-r${ri}` })),
  }));
  await saveAudioChapters(owner, bookId, withIds);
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
  for (const a of assets) await deleteMediaKey(owner, a.storage, mediaKeyOf(a));
  void book;
}

export type ReplaceAudioResult = Readonly<{
  ok: true;
  value: AudioAsset;
  mode: 'relink_same_asset' | 'relink_user_asserted' | 'replace_compatible_asset' | 'replace_new_recording' | 'replace_incompatible_content';
  identityEvidence?: 'verified_same_content' | 'user_asserted_same_content' | 'different_content' | 'unknown_identity';
  notice?: string;
}> | Readonly<{ ok: false; error: { code: string; detail?: string } }>;

/**
 * Safely relink or replace an audio source.
 * - Same full content identity (or explicit same-file confirmation): relink missing/changed backend.
 * - Different content: write NEW immutable asset version/mediaKey, then atomically switch ranges,
 *   subtitles and progress; old original remains untouched/recoverable on failure.
 */
export async function replaceAudioAssetFile(
  owner: string,
  bookId: string,
  oldAssetId: string,
  file: File,
  options: Readonly<{
    confirmIncompatible?: boolean;
    userConfirmedSameFile?: boolean;
    action?: 'relink_original' | 'relink_asserted_same' | 'replace_different' | 'keep_old_new_version' | 'confirm_incompatible' | 'cancel';
    signal?: AbortSignal;
    onHashProgress?: (done: number, total: number) => void;
  }> = {},
): Promise<ReplaceAudioResult> {
  let staged: StagedMedia | undefined;
  try {
    const book = await getAudioBook(owner, bookId);
    if (!book) return { ok: false, error: { code: 'BOOK_NOT_FOUND' } };
    const assets = await getAudioAssets(owner, bookId);
    const old = assets.find((a) => a.id === oldAssetId);
    if (!old) return { ok: false, error: { code: 'ASSET_NOT_FOUND' } };
    if (file.size === 0) return { ok: false, error: { code: 'INVALID_REPLACEMENT_MEDIA', detail: 'EMPTY_FILE' } };
    const format = detectAudioFormat(file.name, file.type);
    const duration = await probeAudioDuration(file);
    if (!duration.ok || duration.durationMs <= 0)
      return { ok: false, error: { code: 'INVALID_REPLACEMENT_MEDIA', detail: duration.ok ? 'ZERO_DURATION' : duration.error } };
    const chapters = await getAudioChapters(owner, bookId);
    const maxRangeEnd = chapters.reduce((m, c) => {
      for (const r of c.ranges) if (r.assetId === oldAssetId) m = Math.max(m, r.endMs);
      return m;
    }, 0);
    const fingerprint = await fingerprintAudioFile(file);
    if (options.signal?.aborted) return { ok: false, error: { code: 'CANCELLED' } };
    // Full streaming content identity for ALL sizes (bounded 1MiB chunks); no 64MiB correctness cutoff.
    let newHash: string | undefined;
    try {
      newHash = await contentSha256Stream(file, options.onHashProgress, options.signal);
    } catch (e) {
      const code = String(e instanceof Error ? e.message : e);
      if (code === 'HASH_ABORTED' || options.signal?.aborted) return { ok: false, error: { code: 'CANCELLED' } };
      return { ok: false, error: { code: 'CONTENT_IDENTITY_FAILED', detail: code } };
    }
    if (options.signal?.aborted) return { ok: false, error: { code: 'CANCELLED' } };
    const oldBlobForHash = await getMediaBlob(owner, old);
    const oldMediaMissing = oldBlobForHash === undefined;
    let oldHash = old.contentSha256;
    if (oldBlobForHash) {
      try {
        oldHash = await contentSha256Stream(oldBlobForHash, undefined, options.signal);
      } catch {
        if (options.signal?.aborted) return { ok: false, error: { code: 'CANCELLED' } };
        oldHash = old.contentSha256;
      }
    }
    if (options.action === 'cancel') return { ok: false, error: { code: 'CANCELLED' } };
    const classification = classifyAudioReplacement({
      oldDurationMs: old.durationMs,
      newDurationMs: duration.durationMs,
      maxRangeEndMs: maxRangeEnd,
      ...(oldHash ? { oldContentSha256: oldHash } : {}),
      ...(newHash ? { newContentSha256: newHash } : {}),
      oldFormat: old.format,
      newFormat: format,
      ...(old.language ? { oldLanguage: old.language } : {}),
      newLanguage: book.language,
      ...(old.metadata ? { oldMetadata: old.metadata } : {}),
      ...(options.userConfirmedSameFile || options.action === 'relink_asserted_same' || options.action === 'relink_original' ? { userConfirmedSameFile: true } : {}),
      oldMediaMissing,
    });
    // Identity choice semantics: unknown/asserted identity with existing old media must never
    // silently relink or delete old; require explicit user operation.
    const identityKnown = classification.identityEvidence === 'verified_same_content' || classification.identityEvidence === 'different_content';
    if (!identityKnown && classification.mode !== 'relink_user_asserted') {
      if (!options.action) {
        return {
          ok: false,
          error: { code: 'IDENTITY_CHOICE_REQUIRED', detail: `${classification.identityEvidence}:${classification.reason}` },
        };
      }
      if (options.action === 'relink_original' || options.action === 'relink_asserted_same') {
        if (!oldMediaMissing)
          return { ok: false, error: { code: 'IDENTITY_UNVERIFIED_OLD_EXISTS_KEEP_NEW_VERSION', detail: classification.reason } };
      }
    }
    if (classification.mode === 'relink_user_asserted' && options.action !== 'relink_asserted_same' && options.action !== 'relink_original' && !options.userConfirmedSameFile)
      return { ok: false, error: { code: 'IDENTITY_CHOICE_REQUIRED', detail: classification.reason } };
    if (classification.requiresConfirm && options.confirmIncompatible !== true && options.action !== 'confirm_incompatible')
      return { ok: false, error: { code: 'INCOMPATIBLE_REPLACEMENT_REQUIRES_CONFIRM', detail: classification.reason } };
    const stagedRes = await stageMedia(owner, file, classification.mode);
    if (!stagedRes.ok) return { ok: false, error: { code: stagedRes.error.code } };
    staged = stagedRes.value;
    const now = Date.now();
    const isRelink = classification.mode === 'relink_same_asset' || classification.mode === 'relink_user_asserted';
    const newAssetId = isRelink ? old.id : 'aud-' + crypto.randomUUID();
    const scale =
      classification.mode === 'replace_incompatible_content' && old.durationMs && old.durationMs > 0
        ? duration.durationMs / old.durationMs
        : 1;
    let resultAsset: AudioAsset = old;
    const notice = classification.mode;
    await withTx(owner, ['books', 'assets', 'chapters', 'subtitles', 'progress', 'staging'], 'readwrite', async (tx) => {
      const books = tx.objectStore('books');
      const assetStore = tx.objectStore('assets');
      const chapterStore = tx.objectStore('chapters');
      const subtitleStore = tx.objectStore('subtitles');
      const progressStore = tx.objectStore('progress');
      await verifyStagingInTx(tx, staged!);
      const currentOld = await request<AudioAsset | undefined>(assetStore.get(oldAssetId));
      if (!currentOld || currentOld.storageKey !== old.storageKey || currentOld.fingerprint !== old.fingerprint)
        throw Error('CONCURRENT_ASSET_CHANGE');
      const currentBook = await request<AudioBookMeta | undefined>(books.get(bookId));
      if (!currentBook || currentBook.revision !== book.revision) throw Error('CONCURRENT_BOOK_CHANGE');
      if (isRelink) {
        const updated: AudioAsset = {
          ...currentOld,
          fileName: file.name,
          sizeBytes: file.size,
          mimeType: file.type || format,
          format,
          fingerprint,
          ...(newHash ? { contentSha256: newHash } : {}),
          durationMs: currentOld.durationMs ?? duration.durationMs,
          storage: staged!.storage,
          storageKey: staged!.storageKey,
          ...(staged!.diagnostic ? { storageDiagnostics: staged!.diagnostic } : {}),
        };
        resultAsset = updated;
        await request(assetStore.put(updated, oldAssetId));
        // Progress offset preserved; recompute absolute canonical coordinates.
        const existingProgress = await request<AudioMediaProgress | undefined>(progressStore.get(bookId));
        if (existingProgress) {
          const freshChapters = (await request<StoredAudioChapter[]>(chapterStore.getAll())).filter((c) => c.bookId === bookId).sort((a, b) => a.index - b.index);
          const ch = freshChapters[existingProgress.chapterIndex] ?? freshChapters[0];
          if (ch) {
            const range = ch.ranges[existingProgress.rangeIndex] ?? ch.ranges[0];
            if (range) {
              const offset = Math.max(0, Math.min(range.endMs - range.startMs, existingProgress.offsetInRangeMs));
              await request(
                progressStore.put(
                  {
                    ...existingProgress,
                    rangeIndex: ch.ranges.indexOf(range),
                    offsetInRangeMs: offset,
                    absoluteMediaMs: range.startMs + offset,
                    assetId: range.assetId,
                    chapterId: ch.id,
                    updatedAt: now,
                  },
                  bookId,
                ),
              );
            }
          }
        }
        await request(books.put({ ...currentBook, revision: currentBook.revision + 1, updatedAt: now }, bookId));
      } else {
        const newAsset: AudioAsset = {
          ...currentOld,
          id: newAssetId,
          fileName: file.name,
          sizeBytes: file.size,
          mimeType: file.type || format,
          format,
          fingerprint,
          ...(newHash ? { contentSha256: newHash } : {}),
          durationMs: duration.durationMs,
          storage: staged!.storage,
          storageKey: staged!.storageKey,
          ...(staged!.diagnostic ? { storageDiagnostics: staged!.diagnostic } : {}),
          original: true,
          immutable: true,
          supersedes: oldAssetId,
          importedAt: now,
        };
        delete (newAsset as unknown as Record<string, unknown>).supersededBy;
        resultAsset = newAsset;
        const archivedOld: AudioAsset = { ...currentOld, ...(oldHash ? { contentSha256: oldHash } : {}), supersededBy: newAssetId };
        await request(assetStore.put(archivedOld, oldAssetId));
        await request(assetStore.put(newAsset, newAssetId));
        const allChapters = (await request<StoredAudioChapter[]>(chapterStore.getAll())).filter((c) => c.bookId === bookId).sort((a, b) => a.index - b.index);
        const nextChapters: StoredAudioChapter[] = allChapters.map((c) => ({
          ...c,
          ranges: c.ranges.map((r) => {
            if (r.assetId !== oldAssetId) return r;
            if (scale === 1) return { ...r, assetId: newAssetId };
            const start = Math.max(0, Math.min(duration.durationMs - 1, Math.round(r.startMs * scale)));
            const end = Math.max(start + 1, Math.min(duration.durationMs, Math.round(r.endMs * scale)));
            return { assetId: newAssetId, startMs: start, endMs: end };
          }),
        }));
        for (const c of nextChapters) await request(chapterStore.put(c, `${bookId}|${c.index}`));
        const activeAssetIds = [...currentBook.assetIds.filter((x) => x !== oldAssetId), newAssetId];
        const activeAssets = [...assets.filter((a) => a.id !== oldAssetId), newAsset];
        const totalChapterDurationMs = nextChapters.reduce((n, c) => n + c.ranges.reduce((m, r) => m + Math.max(0, r.endMs - r.startMs), 0), 0);
        const distinctAssetDurationMs = activeAssets.reduce((n, a) => n + (a.durationMs ?? 0), 0);
        const nextBook: AudioBookMeta = {
          ...currentBook,
          assetIds: activeAssetIds,
          assetCount: activeAssetIds.length,
          assetDurationsMs: { ...currentBook.assetDurationsMs, [newAssetId]: duration.durationMs },
          totalChapterDurationMs,
          distinctAssetDurationMs,
          tracks: currentBook.tracks.map((t) => ({
            ...t,
            assetIds: t.assetIds.map((x) => (x === oldAssetId ? newAssetId : x)),
          })),
          updatedAt: now,
          revision: currentBook.revision + 1,
          ...(scale !== 1 ? { structureRevision: (currentBook.structureRevision ?? 1) + 1 } : {}),
        };
        await request(books.put(nextBook, bookId));
        // Subtitles: compatible replacements keep cues with new asset identity; incompatible mark review.
        const tracks = (await request<SubtitleTrack[]>(subtitleStore.getAll())).filter((t) => t.bookId === bookId);
        for (const t of tracks) {
          if (t.assetId !== oldAssetId) continue;
          const nextTrack: SubtitleTrack = {
            ...t,
            assetId: newAssetId,
            assetVersion: newHash ?? newAsset.storageKey,
            ...(classification.mode === 'replace_incompatible_content' ? { needsReview: true } : {}),
          };
          await request(subtitleStore.put(nextTrack, t.id));
        }
        // Progress: compatible keeps offset; incompatible rescales offset and flags review. Never inherits blindly.
        const existingProgress = await request<AudioMediaProgress | undefined>(progressStore.get(bookId));
        if (existingProgress) {
          const progressForNew = {
            ...existingProgress,
            ...(existingProgress.assetId !== undefined
              ? { assetId: existingProgress.assetId === oldAssetId ? newAssetId : existingProgress.assetId }
              : {}),
            ...(scale !== 1 ? { offsetInRangeMs: Math.round(existingProgress.offsetInRangeMs * scale) } : {}),
          };
          const assetVersions: Record<string, string | undefined> = {};
          for (const a of await request<AudioAsset[]>(assetStore.getAll())) assetVersions[a.id] = a.contentSha256 ?? a.storageKey;
          const restored = restoreMediaProgress(progressForNew, nextChapters, { assetVersions });
          const ch = nextChapters[restored.chapterIndex] ?? nextChapters[0];
          if (ch) {
            if (restored.unresolved) {
              await request(
                progressStore.put(
                  {
                    ...existingProgress,
                    needsReview: true,
                    structureRevision: (currentBook.structureRevision ?? 1) + (scale !== 1 ? 1 : 0),
                    revision: (existingProgress.revision ?? 0) + 1,
                    updatedAt: now,
                  },
                  bookId,
                ),
              );
            } else {
              await request(
                progressStore.put(
                  {
                    ...existingProgress,
                    chapterIndex: restored.chapterIndex,
                    chapterId: restored.chapterId,
                    rangeIndex: restored.rangeIndex,
                    rangeStartMs: restored.rangeStartMs,
                    rangeEndMs: restored.rangeEndMs,
                    ...(restored.rangeId ? { rangeId: restored.rangeId } : {}),
                    assetId: restored.assetId,
                    assetVersion: newHash,
                    offsetInRangeMs: restored.offsetInRangeMs,
                    absoluteMediaMs: restored.absoluteMediaMs,
                    playbackRate: restored.playbackRate,
                    structureRevision: (currentBook.structureRevision ?? 1) + (scale !== 1 ? 1 : 0),
                    ...(classification.mode === 'replace_incompatible_content' || scale !== 1 || restored.needsReview ? { needsReview: true } : {}),
                    revision: (existingProgress.revision ?? 0) + 1,
                    updatedAt: now,
                  },
                  bookId,
                ),
              );
            }
          }
        }
      }
    });
    // Relink identical asset: old media copy can be removed after successful metadata commit.
    if (isRelink && mediaKeyOf(old) !== staged.mediaKey) {
      await safeDeleteMediaKey(owner, old.storage, mediaKeyOf(old));
    }
    return { ok: true, value: resultAsset, mode: classification.mode as Exclude<typeof classification.mode, 'delete_source_asset'>, identityEvidence: classification.identityEvidence, ...(notice ? { notice } : {}) };
  } catch (e) {
    if (staged) await discardStagedMedia(owner, staged);
    return { ok: false, error: { code: storageErrorCode(e) } };
  }
}

/** Delete an unreferenced source asset explicitly; referenced assets are protected. */
export async function deleteSourceAsset(
  owner: string,
  bookId: string,
  assetId: string,
): Promise<{ ok: true } | { ok: false; error: { code: string } }> {
  const book = await getAudioBook(owner, bookId);
  if (!book) return { ok: false, error: { code: 'BOOK_NOT_FOUND' } };
  const chapters = await getAudioChapters(owner, bookId);
  const referenced = chapters.some((c) => c.ranges.some((r) => r.assetId === assetId)) || book.assetIds.includes(assetId);
  if (referenced) return { ok: false, error: { code: 'ASSET_IN_USE' } };
  const asset = (await getAudioAssets(owner, bookId)).find((a) => a.id === assetId);
  if (!asset) return { ok: false, error: { code: 'ASSET_NOT_FOUND' } };
  await deleteMediaKey(owner, asset.storage, mediaKeyOf(asset));
  await withTx(owner, ['assets'], 'readwrite', async (tx) => {
    tx.objectStore('assets').delete(assetId);
  });
  return { ok: true };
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
  const chapters = await getAudioChapters(owner, bookId);
  const chapter = track.chapterIndex !== undefined ? chapters[track.chapterIndex] : undefined;
  const rangeAssetId = chapter?.ranges.find((r) => !track.assetId || r.assetId === track.assetId)?.assetId;
  const asset = assets.find((a) => a.id === (track.assetId ?? rangeAssetId)) ?? assets[0];
  if (!asset) return { ok: false, error: { code: 'ASSET_NOT_FOUND' } };
  const duration = asset.durationMs;
  const normalized: SubtitleTrack = {
    ...track,
    coordinate: 'asset_media_ms',
    assetId: asset.id,
    assetVersion: track.assetVersion ?? asset.contentSha256 ?? asset.storageKey,
  };
  const validation = validateSubtitleTrack(normalized, {
    mediaDurationMs: duration,
    assetId: asset.id,
    ...(normalized.assetVersion ? { assetVersion: normalized.assetVersion } : {}),
    allowedRange: duration != null ? { startMs: 0, endMs: duration } : null,
  });
  if (!validation.ok) return { ok: false, error: { code: validation.errors[0] ?? 'INVALID_SUBTITLE' } };
  track = normalized;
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
  try {
    const sm = navigator.storage as unknown as { getDirectory?: () => Promise<OpfsDir> };
    if (sm && typeof sm.getDirectory === 'function') {
      const root = await sm.getDirectory.call(sm);
      const app = await root.getDirectoryHandle?.('glottoflux-audio', { create: false });
      await app?.removeEntry?.(OWNER_SEG(owner), { recursive: true });
    }
  } catch {
    /* OPFS may be unavailable; DB deletion below still applies */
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
