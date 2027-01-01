import type {
  Glossary, Result, TranslationAuthorizationBinding, TranslationBatch, TranslationBatchItem,
  TranslationBatchResult, TranslationBatchSummary, TranslationCandidate, TranslationCostState, TranslationDispatchState,
  TranslationDocument, TranslationOperationIdentity, TranslationSegment, TranslationServiceBinding, TranslationTask,
  TranslationTargetSourceKind, TranslationUndoEntry,
} from '@glottoflux/contracts';
import {
  applyTranslationBatchToDocument, isProtectedTranslationSegment, replanTranslationTask, revokeTranslationAuthorization,
  type TranslationReplanOptions,
} from '@glottoflux/application';

const dbName = (owner: string) => 'GlottoFlux.translation.' + (owner || 'guest');
const DB_VERSION = 2;
const STORES = [
  'tasks', 'taskHeaders', 'batches', 'batchItems', 'documents', 'segments', 'undo',
  'glossaries', 'candidates', 'cache', 'meta', 'authorizations',
] as const;
export type TranslationStoreName = (typeof STORES)[number];
const tombstoneKey = (owner: string) => 'gf-private-erased:' + (owner || 'guest');
export function isTranslationOwnerErased(owner: string): boolean {
  try { return localStorage.getItem(tombstoneKey(owner)) !== null; } catch { return false; }
}
export function resetTranslationErasureTombstone(owner: string): void {
  try { localStorage.removeItem(tombstoneKey(owner)); } catch { /* ignore */ }
}
function markOwnerErased(owner: string): void {
  try { localStorage.setItem(tombstoneKey(owner), String(Date.now())); } catch { /* ignore */ }
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error ?? Error('TRANSLATION_DB_ERROR'));
  });
}
function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((ok, no) => {
    tx.oncomplete = () => ok();
    tx.onabort = () => no(tx.error ?? Error('TRANSLATION_TX_ABORT'));
    tx.onerror = () => no(tx.error ?? Error('TRANSLATION_TX_ERROR'));
  });
}
function fail(code: string, detail?: string): { ok: false; error: { code: string; detail?: string } } {
  return { ok: false, error: { code, ...(detail !== undefined ? { detail } : {}) } };
}
function openDb(owner: string): Promise<IDBDatabase> {
  if (owner.length > 512 || /[\u0000-\u001f\u007f]/.test(owner)) return Promise.reject(Error('INVALID_OWNER'));
  return new Promise((ok, no) => {
    const r = indexedDB.open(dbName(owner), DB_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('tasks')) db.createObjectStore('tasks', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('taskHeaders')) db.createObjectStore('taskHeaders', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('batches')) {
        const s = db.createObjectStore('batches', { keyPath: 'id' });
        s.createIndex('byTask', 'taskId');
        s.createIndex('byTaskState', ['taskId', 'state']);
      }
      if (!db.objectStoreNames.contains('batchItems')) {
        const s = db.createObjectStore('batchItems', { keyPath: 'key' });
        s.createIndex('byBatch', ['taskId', 'batchId', 'index']);
        s.createIndex('byTask', 'taskId');
      }
      if (!db.objectStoreNames.contains('documents')) db.createObjectStore('documents', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('segments')) {
        const s = db.createObjectStore('segments', { keyPath: 'key' });
        s.createIndex('byDoc', 'docId');
        s.createIndex('byDocOrdinal', ['docId', 'ordinal']);
      }
      if (!db.objectStoreNames.contains('undo')) {
        const s = db.createObjectStore('undo', { keyPath: 'key' });
        s.createIndex('byDoc', 'docId');
      }
      if (!db.objectStoreNames.contains('glossaries')) db.createObjectStore('glossaries', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('candidates')) {
        const s = db.createObjectStore('candidates', { keyPath: 'id' });
        s.createIndex('byDocument', 'documentId');
      }
      if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache', { keyPath: 'reuseKey' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      if (!db.objectStoreNames.contains('authorizations')) db.createObjectStore('authorizations', { keyPath: 'taskId' });
    };
    r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); ok(r.result); };
    r.onblocked = () => no(Error('TRANSLATION_DB_BLOCKED'));
    r.onerror = () => no(r.error ?? Error('TRANSLATION_DB_ERROR'));
  });
}
const migratedOwners = new Set<string>();
const migrating = new Map<string, Promise<void>>();
async function ensureMigrated(owner: string): Promise<void> {
  if (migratedOwners.has(owner)) return;
  const existing = migrating.get(owner);
  if (existing) { await existing; return; }
  const p = migrateLegacy(owner).then(() => { migratedOwners.add(owner); }).finally(() => { migrating.delete(owner); });
  migrating.set(owner, p);
  await p;
}
async function migrateLegacy(owner: string): Promise<void> {
  const db = await openDb(owner);
  try {
    const tx = db.transaction(['meta', 'tasks', 'taskHeaders', 'batches', 'batchItems', 'authorizations'], 'readwrite');
    const done = txDone(tx);
    try {
      const meta = await request(tx.objectStore('meta').get('migrationV2')) as { status?: string } | undefined;
      if (meta?.status === 'done') { await done; return; }
      const legacy = await request(tx.objectStore('tasks').getAll()) as TranslationTask[];
      for (const task of legacy) {
        if (!task || typeof task.id !== 'string' || !Array.isArray(task.batches)) continue;
        const existingHeader = await request(tx.objectStore('taskHeaders').get(task.id));
        if (existingHeader) continue;
        // Preserve legacy data until new normalized records are fully written in this same transaction.
        await writeTaskFullInTx(tx, task, false);
      }
      tx.objectStore('meta').put({ status: 'done', migratedAt: Date.now(), legacyCount: legacy.length }, 'migrationV2');
      await done;
    } catch (e) {
      try { tx.abort(); } catch { /* closed */ }
      await done.catch(() => {});
      throw e;
    }
  } finally { db.close(); }
}
async function withTx<T>(
  owner: string,
  stores: readonly TranslationStoreName[],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => Promise<T>,
  opts: Readonly<{ ignoreTombstone?: boolean }> = {},
): Promise<T> {
  if (!opts.ignoreTombstone && isTranslationOwnerErased(owner)) throw Error('OWNER_ERASED');
  if (!opts.ignoreTombstone) await ensureMigrated(owner);
  const db = await openDb(owner);
  try {
    const tx = db.transaction(stores as unknown as string[], mode);
    const done = txDone(tx);
    let value: T;
    try { value = await fn(tx); }
    catch (e) {
      try { tx.abort(); } catch { /* closed */ }
      await done.catch(() => {});
      throw e;
    }
    await done;
    return value;
  } finally { db.close(); }
}

// ---------------------------------------------------------------------------
// Record shapes
// ---------------------------------------------------------------------------
const segKey = (docId: string, segmentId: string) => `${docId}\u0000${segmentId}`;
const undoKey = (docId: string, seq: number) => `${docId}\u0000${String(seq).padStart(8, '0')}`;
const itemKey = (taskId: string, batchId: string, index: number) => `${taskId}\u0000${batchId}\u0000${String(index).padStart(6, '0')}`;
type StoredSegment = Readonly<{ key: string; docId: string; segmentId: string; ordinal: number; segment: TranslationSegment }>;
type StoredUndo = Readonly<{ key: string; docId: string; seq: number; entry: TranslationUndoEntry }>;
type StoredDocMeta = Omit<TranslationDocument, 'segments' | 'undoStack'> & Readonly<{ undoCount: number }>;
type BatchSummary = Required<Pick<TranslationBatchSummary, 'totalBatches' | 'doneBatches' | 'failedBatches' | 'pendingBatches' | 'processingBatches'>> & Omit<TranslationBatchSummary, 'totalBatches' | 'doneBatches' | 'failedBatches' | 'pendingBatches' | 'processingBatches'>;
type StoredHeader = Omit<TranslationTask, 'batches' | 'batchSummary'> & Readonly<{ batchSummary: BatchSummary }>;
type StoredBatch = Omit<TranslationBatch, 'items'>;
type StoredBatchItem = Readonly<{ key: string; taskId: string; batchId: string; segmentId: string; index: number; item: TranslationBatchItem }>;
export type TranslationCacheEntry = Readonly<{
  reuseKey: string; targetText: string; targetLayer: TranslationTargetSourceKind;
  provenance?: TranslationDocument['segments'][number]['provenance'];
  sourceHash?: string; bookId?: string; createdAt: number; protected?: boolean;
}>;
export type TranslationStoreStats = Readonly<{
  tasks: number; taskHeaders: number; batches: number; batchItems: number; documents: number; segments: number;
  undoEntries: number; glossaries: number; candidates: number; cacheEntries: number; authorizations: number; legacyTasks: number;
  logicalBytes: number;
  categoryBytes: Readonly<Record<string, number>>;
  byCategory: Readonly<Record<string, { count: number; bytes: number }>>;
}>;
const CACHE_MAX_ENTRIES = 2000;

function stripDoc(doc: TranslationDocument, undoCount: number): StoredDocMeta {
  const { segments: _s, undoStack: _u, ...meta } = doc;
  void _s; void _u;
  return { ...meta, undoCount };
}
function restoreDoc(meta: StoredDocMeta, segments: readonly TranslationSegment[], undoStack: readonly TranslationUndoEntry[]): TranslationDocument {
  const { undoCount: _uc, ...rest } = meta; void _uc;
  return { ...rest, segments, undoStack };
}
function summarizeStoredBatches(batches: readonly StoredBatch[], header?: Pick<StoredHeader, 'reusedSegments'>): BatchSummary {
  let done = 0, failed = 0, pending = 0, processing = 0, reused = 0, serviceCalls = 0, totalSegments = 0, translatedSegments = 0;
  for (const b of batches) {
    totalSegments += b.segmentIds.length;
    serviceCalls += b.attempts;
    if (b.state === 'done' || b.state === 'reused') {
      done++;
      translatedSegments += b.segmentIds.length;
      if (b.state === 'reused' || b.attempts === 0) reused++;
    } else if (b.state === 'failed') failed++;
    else if (b.state === 'processing') processing++;
    else if (b.state === 'pending') pending++;
  }
  return {
    totalBatches: batches.length, doneBatches: done, failedBatches: failed, pendingBatches: pending,
    processingBatches: processing, reusedBatches: reused,
    serviceCalls, totalSegments, translatedSegments, reusedSegments: header?.reusedSegments?.length ?? 0,
  };
}
function adjustSummary(summary: BatchSummary, from: TranslationBatch['state'], to: TranslationBatch['state'], attemptsDelta = 0): BatchSummary {
  const next = { ...summary };
  const dec = (s: TranslationBatch['state'], n: number) => {
    if (s === 'done' || s === 'reused') next.doneBatches = Math.max(0, next.doneBatches - n);
    else if (s === 'failed') next.failedBatches = Math.max(0, next.failedBatches - n);
    else if (s === 'processing') next.processingBatches = Math.max(0, next.processingBatches - n);
    else if (s === 'pending') next.pendingBatches = Math.max(0, next.pendingBatches - n);
  };
  const inc = (s: TranslationBatch['state'], n: number) => {
    if (s === 'done' || s === 'reused') next.doneBatches += n;
    else if (s === 'failed') next.failedBatches += n;
    else if (s === 'processing') next.processingBatches += n;
    else if (s === 'pending') next.pendingBatches += n;
  };
  dec(from, 1); inc(to, 1);
  next.serviceCalls = (next.serviceCalls ?? 0) + attemptsDelta;
  return next;
}
function storedHeaderFromTask(task: TranslationTask, summary?: BatchSummary): StoredHeader {
  const { batches: _b, batchSummary: _s, ...rest } = task; void _b; void _s;
  return { ...rest, batchSummary: summary ?? (task.batchSummary ? { ...task.batchSummary, totalBatches: task.batchSummary.totalBatches, doneBatches: task.batchSummary.doneBatches, failedBatches: task.batchSummary.failedBatches, pendingBatches: task.batchSummary.pendingBatches, processingBatches: task.batchSummary.processingBatches } : summarizeStoredBatches(task.batches.map(batchMeta), task)) };
}
function batchMeta(batch: TranslationBatch): StoredBatch {
  const { items: _items, ...rest } = batch; void _items;
  return rest;
}
function batchItemsOf(taskId: string, batch: TranslationBatch): StoredBatchItem[] {
  return batch.items.map((item, index) => ({ key: itemKey(taskId, batch.id, index), taskId, batchId: batch.id, segmentId: item.segmentId, index, item }));
}
async function putBatchFull(tx: IDBTransaction, taskId: string, batch: TranslationBatch): Promise<void> {
  tx.objectStore('batches').put({ ...batchMeta(batch), taskId: batch.taskId || taskId });
  const itemStore = tx.objectStore('batchItems');
  const old = await request(itemStore.index('byBatch').getAll(IDBKeyRange.bound([taskId, batch.id], [taskId, batch.id, []]))) as StoredBatchItem[];
  for (const row of old) itemStore.delete(row.key);
  for (const row of batchItemsOf(taskId, batch)) itemStore.put(row);
}
async function loadBatchWithItems(tx: IDBTransaction, taskId: string, batchId: string): Promise<TranslationBatch | undefined> {
  const rec = await request(tx.objectStore('batches').get(batchId)) as (StoredBatch & { itemCount?: number }) | undefined;
  if (!rec || rec.taskId !== taskId) return undefined;
  const rows = await request(tx.objectStore('batchItems').index('byBatch').getAll(IDBKeyRange.bound([taskId, batchId], [taskId, batchId, []]))) as StoredBatchItem[];
  rows.sort((a, b) => a.index - b.index);
  return { ...rec, items: rows.map((r) => r.item) };
}
async function loadBatchesMeta(tx: IDBTransaction, taskId: string): Promise<StoredBatch[]> {
  const rows = await request(tx.objectStore('batches').index('byTask').getAll(taskId)) as StoredBatch[];
  rows.sort((a, b) => a.index - b.index);
  return rows;
}
async function loadAllItemsForTask(tx: IDBTransaction, taskId: string): Promise<Map<string, TranslationBatchItem[]>> {
  const rows = await request(tx.objectStore('batchItems').index('byTask').getAll(taskId)) as StoredBatchItem[];
  rows.sort((a, b) => a.batchId.localeCompare(b.batchId) || a.index - b.index);
  const map = new Map<string, TranslationBatchItem[]>();
  for (const r of rows) { const arr = map.get(r.batchId) ?? []; arr.push(r.item); map.set(r.batchId, arr); }
  return map;
}
async function readDocParts(tx: IDBTransaction, docId: string): Promise<{ meta: StoredDocMeta; segments: TranslationSegment[]; undoStack: TranslationUndoEntry[] } | undefined> {
  const meta = await request(tx.objectStore('documents').get(docId)) as StoredDocMeta | undefined;
  if (!meta) return undefined;
  const segRows = await request(tx.objectStore('segments').index('byDoc').getAll(docId)) as StoredSegment[];
  segRows.sort((a, b) => a.ordinal - b.ordinal || a.segmentId.localeCompare(b.segmentId));
  const undoRows = await request(tx.objectStore('undo').index('byDoc').getAll(docId)) as StoredUndo[];
  undoRows.sort((a, b) => a.seq - b.seq);
  return { meta, segments: segRows.map((r) => r.segment), undoStack: undoRows.map((r) => r.entry) };
}
function putSegments(tx: IDBTransaction, docId: string, segments: readonly TranslationSegment[]): void {
  const store = tx.objectStore('segments');
  for (const segment of segments) store.put({ key: segKey(docId, segment.id), docId, segmentId: segment.id, ordinal: segment.ordinal, segment } satisfies StoredSegment);
}
async function replaceUndo(tx: IDBTransaction, docId: string, stack: readonly TranslationUndoEntry[]): Promise<void> {
  const store = tx.objectStore('undo');
  const existing = await request(store.index('byDoc').getAll(docId)) as StoredUndo[];
  for (const row of existing) store.delete(row.key);
  stack.forEach((entry, seq) => store.put({ key: undoKey(docId, seq), docId, seq, entry } satisfies StoredUndo));
}
async function writeTaskFullInTx(tx: IDBTransaction, task: TranslationTask, replaceExisting = true): Promise<void> {
  const summary = summarizeStoredBatches(task.batches.map(batchMeta), task);
  const header = storedHeaderFromTask(task, summary);
  tx.objectStore('taskHeaders').put(header);
  const oldBatches = replaceExisting ? await request(tx.objectStore('batches').index('byTask').getAll(task.id)) as StoredBatch[] : [];
  const keep = new Set(task.batches.map((b) => b.id));
  for (const old of oldBatches) if (!keep.has(old.id)) {
    tx.objectStore('batches').delete(old.id);
    const oldItems = await request(tx.objectStore('batchItems').index('byBatch').getAll(IDBKeyRange.bound([task.id, old.id], [task.id, old.id, []]))) as StoredBatchItem[];
    for (const row of oldItems) tx.objectStore('batchItems').delete(row.key);
  }
  for (const b of task.batches) await putBatchFull(tx, task.id, { ...b, taskId: task.id });
  if (task.authorization) tx.objectStore('authorizations').put({ taskId: task.id, binding: task.authorization });
}
async function loadHeader(tx: IDBTransaction, taskId: string): Promise<StoredHeader | undefined> {
  const header = await request(tx.objectStore('taskHeaders').get(taskId)) as StoredHeader | undefined;
  if (header) return header;
  // Legacy fallback (migration usually already normalized; keeps old data readable if migration failed).
  const legacy = await request(tx.objectStore('tasks').get(taskId)) as TranslationTask | undefined;
  if (!legacy) return undefined;
  return storedHeaderFromTask(legacy);
}
function lightTask(header: StoredHeader): TranslationTask {
  return { ...header, batches: [] };
}
async function fullTaskFromTx(tx: IDBTransaction, taskId: string, opts: Readonly<{ includeItems?: boolean }> = {}): Promise<TranslationTask | undefined> {
  const header = await loadHeader(tx, taskId);
  if (!header) return undefined;
  const metas = await loadBatchesMeta(tx, taskId);
  const includeItems = opts.includeItems !== false;
  const items = includeItems ? await loadAllItemsForTask(tx, taskId) : new Map<string, TranslationBatchItem[]>();
  const batches: TranslationBatch[] = metas.map((m) => ({ ...m, items: items.get(m.id) ?? [] }));
  if (!batches.length) {
    const legacy = await request(tx.objectStore('tasks').get(taskId)) as TranslationTask | undefined;
    if (legacy && Array.isArray(legacy.batches) && legacy.batches.length) return legacy;
  }
  const { batchSummary: _s, ...rest } = header; void _s;
  return { ...rest, batches };
}
function deriveTaskStateFromSummary(summary: BatchSummary, previous?: TranslationTask['state']): TranslationTask['state'] {
  if (previous === 'cancelled') return 'cancelled';
  if (summary.totalBatches === 0) return 'complete';
  if (summary.doneBatches === summary.totalBatches) return 'complete';
  if (summary.processingBatches > 0) return 'processing';
  if (summary.doneBatches > 0) return 'partially_complete';
  if (summary.failedBatches === summary.totalBatches) return 'failed';
  if (summary.failedBatches > 0 && summary.pendingBatches === 0) return 'failed';
  return 'queued';
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------
export async function saveTranslationDocument(owner: string, doc: TranslationDocument): Promise<void> {
  await withTx(owner, ['documents', 'segments', 'undo'], 'readwrite', async (tx) => {
    const existing = await request(tx.objectStore('segments').index('byDoc').getAll(doc.id)) as StoredSegment[];
    for (const row of existing) tx.objectStore('segments').delete(row.key);
    putSegments(tx, doc.id, doc.segments);
    await replaceUndo(tx, doc.id, doc.undoStack ?? []);
    tx.objectStore('documents').put(stripDoc(doc, (doc.undoStack ?? []).length));
  });
}
export async function getTranslationDocument(owner: string, docId: string): Promise<TranslationDocument | undefined> {
  try {
    return await withTx(owner, ['documents', 'segments', 'undo'], 'readonly', async (tx) => {
      const parts = await readDocParts(tx, docId);
      if (!parts) return undefined;
      return restoreDoc(parts.meta, parts.segments, parts.undoStack);
    });
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return undefined; throw e; }
}
export async function listTranslationDocuments(owner: string): Promise<StoredDocMeta[]> {
  try {
    return await withTx(owner, ['documents'], 'readonly', async (tx) => {
      const metas = await request(tx.objectStore('documents').getAll()) as StoredDocMeta[];
      return metas.sort((a, b) => b.updatedAt - a.updatedAt);
    });
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return []; throw e; }
}
export async function markTranslationDocumentSourceUnavailable(owner: string, bookId: string, now = Date.now()): Promise<number> {
  return withTx(owner, ['documents'], 'readwrite', async (tx) => {
    const metas = await request(tx.objectStore('documents').getAll()) as StoredDocMeta[];
    let count = 0;
    for (const meta of metas) {
      if (meta.bookId !== bookId) continue;
      tx.objectStore('documents').put({ ...meta, sourceUnavailableAt: now });
      count++;
    }
    return count;
  });
}
export type TranslationDocumentMutation = Readonly<{ doc: TranslationDocument; changedSegmentIds: readonly string[] }>;
export async function mutateTranslationDocument(
  owner: string,
  docId: string,
  fn: (doc: TranslationDocument, now: number) => Result<TranslationDocument>,
  now = Date.now(),
  opts: Readonly<{ expectedRevision?: number }> = {},
): Promise<Result<TranslationDocumentMutation>> {
  try {
    return await withTx(owner, ['documents', 'segments', 'undo'], 'readwrite', async (tx) => {
      const parts = await readDocParts(tx, docId);
      if (!parts) return fail('TRANSLATION_DOCUMENT_NOT_FOUND', docId);
      const oldDoc = restoreDoc(parts.meta, parts.segments, parts.undoStack);
      if (opts.expectedRevision !== undefined && oldDoc.revision !== opts.expectedRevision) return fail('TRANSLATION_DOCUMENT_CONFLICT', `${oldDoc.revision}!=${opts.expectedRevision}`);
      const result = fn(oldDoc, now);
      if (!result.ok) return result;
      const newDoc = result.value;
      const oldById = new Map(oldDoc.segments.map((s) => [s.id, s]));
      const newById = new Map(newDoc.segments.map((s) => [s.id, s]));
      const changed: TranslationSegment[] = [];
      const changedIds: string[] = [];
      for (const seg of newDoc.segments) {
        const prev = oldById.get(seg.id);
        if (!prev || JSON.stringify(prev) !== JSON.stringify(seg)) { changed.push(seg); changedIds.push(seg.id); }
      }
      if (changed.length) putSegments(tx, docId, changed);
      const segStore = tx.objectStore('segments');
      for (const old of oldDoc.segments) if (!newById.has(old.id)) segStore.delete(segKey(docId, old.id));
      const oldUndo = oldDoc.undoStack ?? [];
      const newUndo = newDoc.undoStack ?? [];
      if (oldUndo.length !== newUndo.length || JSON.stringify(oldUndo) !== JSON.stringify(newUndo)) await replaceUndo(tx, docId, newUndo);
      tx.objectStore('documents').put(stripDoc(newDoc, newUndo.length));
      return { ok: true, value: { doc: newDoc, changedSegmentIds: changedIds } };
    });
  } catch (e) {
    if (e instanceof Error && e.message === 'OWNER_ERASED') return fail('OWNER_ERASED');
    throw e;
  }
}
/** Localized single-segment mutation: reads/writes only target segment + compact undo when possible. */
export async function mutateTranslationDocumentLocalized(
  owner: string, docId: string, fn: (doc: TranslationDocument, now: number) => TranslationDocument,
  now = Date.now(), opts: Readonly<{ expectedRevision?: number }> = {},
): Promise<Result<TranslationDocumentMutation>> {
  return mutateTranslationDocument(owner, docId, (doc, at) => ({ ok: true, value: fn(doc, at) as TranslationDocument }), now, opts);
}

// ---------------------------------------------------------------------------
// Tasks & normalized batch storage
// ---------------------------------------------------------------------------
export async function saveTranslationTask(owner: string, task: TranslationTask): Promise<void> {
  await withTx(owner, ['taskHeaders', 'batches', 'batchItems', 'authorizations'], 'readwrite', async (tx) => {
    await writeTaskFullInTx(tx, task, true);
  });
}
export async function getTranslationTask(owner: string, taskId: string): Promise<TranslationTask | undefined> {
  try {
    return await withTx(owner, ['tasks', 'taskHeaders', 'batches', 'batchItems'], 'readonly', (tx) => fullTaskFromTx(tx, taskId));
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return undefined; throw e; }
}
export async function getTranslationTaskHeader(owner: string, taskId: string): Promise<TranslationTask | undefined> {
  try {
    return await withTx(owner, ['tasks', 'taskHeaders', 'batches'], 'readonly', async (tx) => {
      const header = await loadHeader(tx, taskId);
      return header ? lightTask(header) : undefined;
    });
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return undefined; throw e; }
}
export async function getTranslationBatch(owner: string, taskId: string, batchId: string): Promise<TranslationBatch | undefined> {
  return withTx(owner, ['batches', 'batchItems'], 'readonly', (tx) => loadBatchWithItems(tx, taskId, batchId));
}
export async function listTranslationTasks(owner: string, bookId?: string): Promise<TranslationTask[]> {
  try {
    return await withTx(owner, ['tasks', 'taskHeaders', 'batches'], 'readonly', async (tx) => {
      const headers = await request(tx.objectStore('taskHeaders').getAll()) as StoredHeader[];
      const out: TranslationTask[] = [];
      for (const header of headers) {
        if (bookId !== undefined && header.bookId !== bookId) continue;
        const metas = await loadBatchesMeta(tx, header.id);
        const batches = metas.map((m) => ({ ...m, items: [] as TranslationBatchItem[] }));
        const { batchSummary: _s, ...rest } = header; void _s;
        out.push({ ...rest, batches });
      }
      if (!headers.length) {
        const legacy = await request(tx.objectStore('tasks').getAll()) as TranslationTask[];
        for (const t of legacy) if (bookId === undefined || t.bookId === bookId) out.push({ ...t, batches: t.batches.map((b) => ({ ...b, items: [] })) });
      }
      return out.sort((a, b) => b.updatedAt - a.updatedAt);
    });
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return []; throw e; }
}
export async function listTranslationTaskSummaries(owner: string, bookId?: string, limit = 100, offset = 0): Promise<Readonly<{ items: TranslationTask[]; total: number; limit: number; offset: number }>> {
  try {
    const all = await withTx(owner, ['taskHeaders'], 'readonly', async (tx) => {
      const headers = await request(tx.objectStore('taskHeaders').getAll()) as StoredHeader[];
      return headers.filter((h) => bookId === undefined || h.bookId === bookId).sort((a, b) => b.updatedAt - a.updatedAt).map(lightTask);
    });
    const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
    const safeOffset = Math.max(0, Math.round(offset));
    return { items: all.slice(safeOffset, safeOffset + safeLimit), total: all.length, limit: safeLimit, offset: safeOffset };
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return { items: [], total: 0, limit, offset }; throw e; }
}
export async function nextPendingTranslationBatchId(owner: string, taskId: string): Promise<string | undefined> {
  return withTx(owner, ['batches'], 'readonly', async (tx) => {
    const row = await request(tx.objectStore('batches').index('byTaskState').get(IDBKeyRange.only([taskId, 'pending']))) as StoredBatch | undefined;
    return row?.id;
  });
}
export async function deleteTranslationTask(owner: string, taskId: string): Promise<void> {
  await withTx(owner, ['taskHeaders', 'batches', 'batchItems', 'authorizations'], 'readwrite', async (tx) => {
    const metas = await request(tx.objectStore('batches').index('byTask').getAll(taskId)) as StoredBatch[];
    for (const b of metas) {
      tx.objectStore('batches').delete(b.id);
      const rows = await request(tx.objectStore('batchItems').index('byBatch').getAll(IDBKeyRange.bound([taskId, b.id], [taskId, b.id, []]))) as StoredBatchItem[];
      for (const r of rows) tx.objectStore('batchItems').delete(r.key);
    }
    tx.objectStore('taskHeaders').delete(taskId);
    tx.objectStore('authorizations').delete(taskId);
  });
}
/** Remove terminal abandoned/cancelled/failed task artifacts while preserving completed translations and protected candidates. */
export async function cleanupTranslationTasks(owner: string, opts: Readonly<{ keepTaskIds?: readonly string[]; onlyTerminal?: boolean }> = {}): Promise<{ removedTasks: number; removedBatches: number; removedItems: number }> {
  return withTx(owner, ['taskHeaders', 'batches', 'batchItems', 'authorizations'], 'readwrite', async (tx) => {
    const headers = await request(tx.objectStore('taskHeaders').getAll()) as StoredHeader[];
    const keep = new Set(opts.keepTaskIds ?? []);
    let removedTasks = 0, removedBatches = 0, removedItems = 0;
    for (const h of headers) {
      if (keep.has(h.id)) continue;
      const terminal = ['complete', 'cancelled', 'failed', 'waiting_review'].includes(h.state);
      if (opts.onlyTerminal !== false && !terminal) continue;
      if (h.state === 'complete') {
        // Keep completed task summary/result references; reclaim only duplicate item metadata.
        const metas = await request(tx.objectStore('batches').index('byTask').getAll(h.id)) as StoredBatch[];
        for (const b of metas) {
          const rows = await request(tx.objectStore('batchItems').index('byBatch').getAll(IDBKeyRange.bound([h.id, b.id], [h.id, b.id, []]))) as StoredBatchItem[];
          for (const r of rows) { tx.objectStore('batchItems').delete(r.key); removedItems++; }
        }
        continue;
      }
      const metas = await request(tx.objectStore('batches').index('byTask').getAll(h.id)) as StoredBatch[];
      for (const b of metas) {
        tx.objectStore('batches').delete(b.id); removedBatches++;
        const rows = await request(tx.objectStore('batchItems').index('byBatch').getAll(IDBKeyRange.bound([h.id, b.id], [h.id, b.id, []]))) as StoredBatchItem[];
        for (const r of rows) { tx.objectStore('batchItems').delete(r.key); removedItems++; }
      }
      tx.objectStore('taskHeaders').delete(h.id); tx.objectStore('authorizations').delete(h.id); removedTasks++;
    }
    return { removedTasks, removedBatches, removedItems };
  });
}
export async function compactCompletedTranslationTask(owner: string, taskId: string): Promise<number> {
  return withTx(owner, ['taskHeaders', 'batches', 'batchItems'], 'readwrite', async (tx) => {
    const header = await loadHeader(tx, taskId);
    if (!header) return 0;
    const metas = await request(tx.objectStore('batches').index('byTask').getAll(taskId)) as StoredBatch[];
    let removed = 0;
    for (const b of metas) {
      const rows = await request(tx.objectStore('batchItems').index('byBatch').getAll(IDBKeyRange.bound([taskId, b.id], [taskId, b.id, []]))) as StoredBatchItem[];
      for (const r of rows) { tx.objectStore('batchItems').delete(r.key); removed++; }
    }
    return removed;
  });
}
export async function repairTranslationTasks(owner: string, now = Date.now(), opts: Readonly<{ force?: boolean; ownerId?: string }> = {}): Promise<number> {
  return withTx(owner, ['taskHeaders', 'batches'], 'readwrite', async (tx) => {
    const headers = await request(tx.objectStore('taskHeaders').getAll()) as StoredHeader[];
    let repaired = 0;
    for (const header of headers) {
      if (header.state !== 'processing' && header.batchSummary.processingBatches === 0) continue;
      if (!opts.force && header.executionOwner && header.executionOwner !== opts.ownerId && header.leaseExpiresAt !== undefined && header.leaseExpiresAt > now) continue;
      const processing = await request(tx.objectStore('batches').index('byTaskState').getAll(IDBKeyRange.only([header.id, 'processing']))) as StoredBatch[];
      if (!processing.length) continue;
      const paid = header.service.cost?.kind === 'metered' || header.service.cost?.kind === 'unknown';
      let uncertain = false;
      let summary = { ...header.batchSummary };
      for (const b of processing) {
        const { executionId: _e, executionOwner: _o, executionFence: _f, startedAt: _s, ...restB } = b; void _e; void _o; void _f; void _s;
        if (paid && (b.dispatchState === 'sent' || b.dispatchState === 'response_received' || b.dispatchState === 'outcome_uncertain')) {
          uncertain = true;
          const updated: StoredBatch = { ...restB, state: 'failed', errorCode: 'OUTCOME_UNCERTAIN', dispatchState: 'outcome_uncertain' };
          tx.objectStore('batches').put(updated);
          summary = adjustSummary(summary, b.state, updated.state);
        } else {
          const updated: StoredBatch = { ...restB, state: 'pending', dispatchState: 'not_sent' };
          tx.objectStore('batches').put(updated);
          summary = adjustSummary(summary, b.state, updated.state);
        }
      }
      const { executionOwner: _eo, executionFence: _ef, leaseExpiresAt: _le, heartbeatAt: _hb, waitReason: _wr, errorCode: _ec, ...restH } = header;
      void _eo; void _ef; void _le; void _hb; void _wr; void _ec;
      const state = uncertain ? 'waiting_review' : deriveTaskStateFromSummary(summary);
      const nextHeader: StoredHeader = {
        ...restH, batchSummary: summary, state,
        ...(uncertain ? { waitReason: 'OUTCOME_UNCERTAIN' } : state === 'complete' ? { completedAt: now } : {}),
        revision: header.revision + 1, updatedAt: now,
      };
      tx.objectStore('taskHeaders').put(nextHeader);
      repaired++;
    }
    return repaired;
  });
}
export type ClaimResult = Readonly<{ task: TranslationTask; batch?: TranslationBatch; duplicate: boolean; fence: number }>;
export async function claimTranslationBatch(
  owner: string, taskId: string, batchId: string, executionId: string, now = Date.now(),
  opts: Readonly<{ ownerId?: string; leaseMs?: number; allowTakeover?: boolean }> = {},
): Promise<Result<ClaimResult>> {
  try {
    return await withTx(owner, ['taskHeaders', 'batches', 'batchItems'], 'readwrite', async (tx) => {
      const header = await loadHeader(tx, taskId);
      if (!header) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
      const rec = await request(tx.objectStore('batches').get(batchId)) as StoredBatch | undefined;
      if (!rec || rec.taskId !== taskId) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
      const ownerId = opts.ownerId ?? executionId;
      const leaseMs = Math.max(1000, opts.leaseMs ?? 30_000);
      if (!ownerId) return fail('EXECUTION_ID_REQUIRED');
      if (rec.state === 'done' || rec.state === 'reused') return { ok: true, value: { task: lightTask(header), duplicate: true, fence: header.executionFence ?? 0 } };
      const paid = header.service.cost?.kind === 'metered' || header.service.cost?.kind === 'unknown';
      if (rec.state === 'processing') {
        if (rec.dispatchState === 'outcome_uncertain' || (paid && (rec.dispatchState === 'sent' || rec.dispatchState === 'response_received'))) return fail('BATCH_OUTCOME_UNCERTAIN', batchId);
        if (header.executionOwner && header.executionOwner !== ownerId && header.leaseExpiresAt !== undefined && header.leaseExpiresAt > now) return fail('TASK_LEASED_BY_OTHER', header.executionOwner);
        if (!opts.allowTakeover) return fail('TRANSLATION_BATCH_ALREADY_CLAIMED', batchId);
      }
      if (rec.state !== 'pending') return fail('TRANSLATION_BATCH_NOT_PENDING', rec.state);
      if (['cancelled', 'complete', 'paused', 'waiting_authorization', 'waiting_budget', 'waiting_external', 'waiting_review'].includes(header.state)) return fail('INVALID_TRANSLATION_TASK_TRANSITION', header.state);
      if (header.state === 'processing' && header.executionOwner && header.executionOwner !== ownerId && header.leaseExpiresAt !== undefined && header.leaseExpiresAt > now) return fail('TASK_LEASED_BY_OTHER', header.executionOwner);
      const sameOwnerLease = header.executionOwner === ownerId && header.executionFence !== undefined && header.leaseExpiresAt !== undefined && header.leaseExpiresAt > now;
      const fence = sameOwnerLease ? header.executionFence! : (header.executionFence ?? 0) + 1;
      const issuer = header.operationIssuer ?? header.id;
      const scope = header.operationScope ?? `${header.bookId}:${header.id}:${header.purpose ?? 'translate'}`;
      let nextSeq = header.nextOperationSequence ?? 1;
      let operation: TranslationOperationIdentity;
      if (rec.operation) operation = rec.operation;
      else { operation = { issuer, scope, sequence: nextSeq }; nextSeq += 1; }
      const updatedBatch: StoredBatch = {
        ...rec, state: 'processing', attempts: rec.attempts + 1, executionId,
        executionOwner: ownerId, executionFence: fence, dispatchState: 'not_sent', operation, startedAt: now,
      };
      tx.objectStore('batches').put(updatedBatch);
      const summary = adjustSummary(header.batchSummary, rec.state, 'processing', 1);
      const { waitReason: _w, errorCode: _e, completedAt: _c, ...restH } = header; void _w; void _e; void _c;
      const nextHeader: StoredHeader = {
        ...restH, batchSummary: summary, state: 'processing', revision: header.revision + 1, updatedAt: now,
        executionOwner: ownerId, executionFence: fence, leaseExpiresAt: now + leaseMs, heartbeatAt: now,
        operationIssuer: issuer, operationScope: scope, nextOperationSequence: nextSeq,
      };
      tx.objectStore('taskHeaders').put(nextHeader);
      const items = await loadBatchWithItems(tx, taskId, batchId);
      const claimedTask = { ...lightTask(nextHeader), batches: items ? [{ ...items, items: [] }] : [] };
      return { ok: true, value: { task: claimedTask, ...(items ? { batch: items } : {}), duplicate: false, fence } };
    });
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return fail('OWNER_ERASED'); throw e; }
}
export async function heartbeatTranslationBatchLease(
  owner: string, taskId: string, ownerId: string, fence: number, now = Date.now(), leaseMs = 30_000,
): Promise<Result<TranslationTask>> {
  return withTx(owner, ['taskHeaders'], 'readwrite', async (tx) => {
    const header = await loadHeader(tx, taskId);
    if (!header) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    if (header.executionOwner !== ownerId || header.executionFence !== fence) return fail('TASK_OWNERSHIP_LOST', `${header.executionOwner ?? ''}:${header.executionFence ?? 0}`);
    if (header.leaseExpiresAt !== undefined && now >= header.leaseExpiresAt) return fail('TASK_LEASE_EXPIRED');
    const next: StoredHeader = { ...header, heartbeatAt: now, leaseExpiresAt: now + Math.max(1000, leaseMs), revision: header.revision + 1, updatedAt: now };
    tx.objectStore('taskHeaders').put(next);
    return { ok: true, value: lightTask(next) };
  });
}
export async function validateTranslationBatchOwnership(
  owner: string, taskId: string, batchId: string, ownerId: string, fence: number, now = Date.now(),
): Promise<Result<{ task: TranslationTask; batch: TranslationBatch }>> {
  return withTx(owner, ['taskHeaders', 'batches', 'batchItems'], 'readonly', async (tx) => {
    const header = await loadHeader(tx, taskId);
    if (!header) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    if (header.executionOwner !== ownerId || header.executionFence !== fence) return fail('TASK_OWNERSHIP_LOST');
    if (header.leaseExpiresAt !== undefined && now >= header.leaseExpiresAt) return fail('TASK_LEASE_EXPIRED');
    const rec = await request(tx.objectStore('batches').get(batchId)) as StoredBatch | undefined;
    if (!rec || rec.taskId !== taskId) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
    if (rec.state !== 'processing' || rec.executionOwner !== ownerId || rec.executionFence !== fence) return fail('TRANSLATION_BATCH_CLAIM_CONFLICT', batchId);
    if (rec.dispatchState === 'outcome_uncertain' || rec.dispatchState === 'committed') return fail('BATCH_OUTCOME_UNCERTAIN', batchId);
    const withItems = await loadBatchWithItems(tx, taskId, batchId);
    return { ok: true, value: { task: lightTask(header), batch: withItems ?? { ...rec, items: [] } } };
  });
}
export async function markTranslationBatchDispatched(
  owner: string, taskId: string, batchId: string, ownerId: string, fence: number,
  dispatchState: TranslationDispatchState, now = Date.now(), leaseMs = 30_000,
): Promise<Result<TranslationTask>> {
  return withTx(owner, ['taskHeaders', 'batches'], 'readwrite', async (tx) => {
    const header = await loadHeader(tx, taskId);
    if (!header) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    if (header.executionOwner !== ownerId || header.executionFence !== fence) return fail('TASK_OWNERSHIP_LOST');
    if (header.leaseExpiresAt !== undefined && now >= header.leaseExpiresAt) return fail('TASK_LEASE_EXPIRED');
    const rec = await request(tx.objectStore('batches').get(batchId)) as StoredBatch | undefined;
    if (!rec || rec.taskId !== taskId) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
    if (rec.state !== 'processing' || rec.executionOwner !== ownerId || rec.executionFence !== fence) return fail('TRANSLATION_BATCH_CLAIM_CONFLICT', batchId);
    const prev = rec.dispatchState ?? 'not_sent';
    const allowed: Record<TranslationDispatchState, readonly TranslationDispatchState[]> = {
      not_sent: ['sent', 'outcome_uncertain'], sent: ['response_received', 'committed', 'outcome_uncertain'],
      response_received: ['committed', 'outcome_uncertain'], committed: [], outcome_uncertain: [],
    };
    if (dispatchState !== prev && !allowed[prev].includes(dispatchState)) return fail('INVALID_DISPATCH_TRANSITION', `${prev}->${dispatchState}`);
    tx.objectStore('batches').put({ ...rec, dispatchState });
    const nextHeader: StoredHeader = { ...header, heartbeatAt: now, leaseExpiresAt: now + Math.max(1000, leaseMs), revision: header.revision + 1, updatedAt: now };
    tx.objectStore('taskHeaders').put(nextHeader);
    return { ok: true, value: lightTask(nextHeader) };
  });
}
export type CommitBatchInput = Readonly<{
  translations: readonly Readonly<{ segmentId: string; text: string }>[];
  costState: TranslationCostState;
  costAmountMinor?: number;
  currency?: string;
  usage?: Readonly<{ characters?: number; tokens?: number; requests?: number }>;
  requestId?: string;
  providerReceipt?: string;
}>;
export type CommitBatchOutcome = Readonly<{
  task: TranslationTask; doc?: TranslationDocument; changedSegmentIds: readonly string[];
  skippedProtectedIds: readonly string[]; duplicate: boolean;
}>;
/** Atomically commit one batch by loading only this batch, batch segment rows, doc meta and bounded cache. */
export async function commitTranslationBatchAtomic(
  owner: string, taskId: string, batchId: string, executionId: string, input: CommitBatchInput, now = Date.now(),
  opts: Readonly<{ ownerId?: string; fence?: number }> = {},
): Promise<Result<CommitBatchOutcome>> {
  try {
    return await withTx(owner, ['taskHeaders', 'batches', 'batchItems', 'documents', 'segments', 'cache', 'authorizations'], 'readwrite', async (tx) => {
      const header = await loadHeader(tx, taskId);
      if (!header) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
      const batch = await loadBatchWithItems(tx, taskId, batchId);
      if (!batch) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
      if (batch.state === 'done' || batch.state === 'reused') return { ok: true, value: { task: lightTask(header), changedSegmentIds: [], skippedProtectedIds: [], duplicate: true } };
      if (batch.state !== 'processing' || batch.executionId !== executionId) return fail('TRANSLATION_BATCH_CLAIM_CONFLICT', batchId);
      if (batch.executionOwner && opts.ownerId && batch.executionOwner !== opts.ownerId) return fail('TASK_OWNERSHIP_LOST');
      if (header.executionOwner && batch.executionOwner && header.executionOwner !== batch.executionOwner) return fail('TASK_OWNERSHIP_LOST');
      if (header.executionFence !== undefined && batch.executionFence !== undefined && header.executionFence !== batch.executionFence) return fail('TASK_FENCE_MISMATCH');
      if (opts.fence !== undefined && batch.executionFence !== opts.fence) return fail('TASK_FENCE_MISMATCH');
      if (header.leaseExpiresAt !== undefined && now >= header.leaseExpiresAt) return fail('TASK_LEASE_EXPIRED');
      if (textListInvalid(batch, input.translations)) return fail('INVALID_TRANSLATION_RESPONSE', batchId);
      const result: TranslationBatchResult = {
        translations: input.translations.map((t) => ({ segmentId: t.segmentId, text: t.text })),
        costState: input.costState,
        ...(input.costAmountMinor !== undefined ? { costAmountMinor: input.costAmountMinor } : {}),
        ...(input.currency !== undefined ? { currency: input.currency } : {}),
        ...(input.usage !== undefined ? { usage: input.usage } : {}),
        ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
        ...(input.providerReceipt !== undefined ? { providerReceipt: input.providerReceipt } : {}),
      };
      const isCompare = header.purpose === 'compare_candidate' || header.intent === 'compare_candidate';
      const { executionId: _ex, executionOwner: _oo, executionFence: _ff, errorCode: _er, ...cleanBatchMeta } = batch; void _ex; void _oo; void _ff; void _er;
      const completedBatch: TranslationBatch = {
        ...cleanBatchMeta, state: 'done', result, completedAt: now, dispatchState: 'committed', items: batch.items,
      };
      const docMeta = await request(tx.objectStore('documents').get(header.documentId)) as StoredDocMeta | undefined;
      if (!docMeta) return fail('TRANSLATION_DOCUMENT_NOT_FOUND', header.documentId);
      let changedSegments: TranslationSegment[] = [];
      let changedSegmentIds: readonly string[] = [];
      let skippedProtectedIds: readonly string[] = [];
      let newDocForReturn: TranslationDocument | undefined;
      if (!isCompare) {
        const segStore = tx.objectStore('segments');
        const batchSegs: TranslationSegment[] = [];
        for (const id of batch.segmentIds) {
          const row = await request(segStore.get(segKey(header.documentId, id))) as StoredSegment | undefined;
          if (row) batchSegs.push(row.segment);
        }
        const oldUndo: TranslationUndoEntry[] = []; // automatic batch append never records undo
        const oldDoc: TranslationDocument = { ...restoreDoc(docMeta, batchSegs, oldUndo), undoStack: [] };
        const taskForApply: TranslationTask = { ...lightTask(header), batches: [] };
        const applied = applyTranslationBatchToDocument(oldDoc, taskForApply, batch, input.translations, input.costState, now, { recordUndo: false });
        if (!applied.ok) return applied;
        const newDoc = applied.value.doc;
        changedSegmentIds = applied.value.changedSegmentIds;
        skippedProtectedIds = applied.value.skippedProtectedIds;
        const changedSet = new Set(changedSegmentIds);
        changedSegments = newDoc.segments.filter((s) => changedSet.has(s.id));
        if (changedSegments.length) putSegments(tx, header.documentId, changedSegments);
        const nextMeta: StoredDocMeta = { ...docMeta, revision: docMeta.revision + 1, updatedAt: now };
        tx.objectStore('documents').put(nextMeta);
        newDocForReturn = { ...newDoc, revision: nextMeta.revision, updatedAt: now };
      }
      const cacheStore = tx.objectStore('cache');
      const byId = new Map(input.translations.map((t) => [t.segmentId, t.text]));
      for (const item of batch.items) {
        const text = byId.get(item.segmentId);
        if (!text || !text.trim()) continue;
        const seg = changedSegments.find((s) => s.id === item.segmentId);
        const entry: TranslationCacheEntry = {
          reuseKey: item.reuseKey, targetText: text, targetLayer: 'machine_translation',
          ...(seg?.provenance ? { provenance: seg.provenance } : {}), sourceHash: item.sourceHash, bookId: header.bookId, createdAt: now,
        };
        cacheStore.put(entry);
      }
      const cacheCount = await request(cacheStore.count());
      if (cacheCount > CACHE_MAX_ENTRIES) {
        const keys = await request(cacheStore.getAllKeys()) as IDBValidKey[];
        for (const k of keys.slice(0, cacheCount - CACHE_MAX_ENTRIES)) cacheStore.delete(k);
      }
      tx.objectStore('batches').put(batchMeta(completedBatch));
      const summary = adjustSummary(header.batchSummary, 'processing', 'done');
      const state = deriveTaskStateFromSummary(summary, header.state === 'cancelled' ? 'cancelled' : undefined);
      const { waitReason: _w, errorCode: _e0, completedAt: _c, ...restH } = header; void _w; void _e0; void _c;
      const complete = state === 'complete';
      const nextHeader: StoredHeader = {
        ...restH, batchSummary: summary, state, revision: header.revision + 1, updatedAt: now,
        ...(isCompare ? {} : { costSummary: mergeCostSummary(header.costSummary, result) }),
        ...(state === 'complete' ? { completedAt: now } : {}),
        ...(complete ? {} : { executionOwner: header.executionOwner, executionFence: header.executionFence, leaseExpiresAt: header.leaseExpiresAt, heartbeatAt: header.heartbeatAt }),
      };
      // Compact completed task: drop duplicate batch item metadata once all batches are terminal; compare tasks compact after candidate save.
      if (complete && !isCompare) {
        for (const b of batch.items) tx.objectStore('batchItems').delete(itemKey(taskId, batchId, batch.items.indexOf(b)));
      }
      tx.objectStore('taskHeaders').put(nextHeader);
      return {
        ok: true,
        value: {
          task: lightTask(nextHeader), ...(newDocForReturn ? { doc: newDocForReturn } : {}),
          changedSegmentIds, skippedProtectedIds, duplicate: false,
        },
      };
    });
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return fail('OWNER_ERASED'); throw e; }
}
function mergeCostSummary(summary: TranslationTask['costSummary'], result: TranslationBatchResult): TranslationTask['costSummary'] {
  if (result.costState === 'uncertain') return { ...summary, state: 'uncertain', unknownNotFree: true };
  if (result.costState === 'estimated_only') return { ...summary, state: 'estimated_only', unknownNotFree: true };
  if (result.costState === 'free') return summary.state === 'free' ? summary : { ...summary, state: 'free', confirmedMinor: summary.confirmedMinor ?? 0, unknownNotFree: true };
  if (result.costState === 'confirmed') {
    const prev = summary.state === 'confirmed' || summary.state === 'free' ? summary : { ...summary, state: 'confirmed' as const };
    return { ...prev, state: 'confirmed', confirmedMinor: (prev.confirmedMinor ?? 0) + (result.costAmountMinor ?? 0), ...(result.currency ? { currency: result.currency } : {}), unknownNotFree: true };
  }
  return summary;
}
function textListInvalid(batch: TranslationBatch, translations: readonly Readonly<{ segmentId: string; text: string }>[]): boolean {
  if (batch.mode === 'structured') {
    if (translations.length !== batch.segmentIds.length) return true;
    const ids = new Set(translations.map((t) => t.segmentId));
    if (ids.size !== translations.length) return true;
    if (translations.some((t) => typeof t.text !== 'string')) return true;
    return batch.segmentIds.some((id) => !ids.has(id));
  }
  if (batch.segmentIds.length !== 1) return true;
  const only = batch.segmentIds[0]!;
  return translations.length !== 1 || translations[0]!.segmentId !== only || typeof translations[0]!.text !== 'string';
}
export async function waitTranslationBatchAtomic(
  owner: string, taskId: string, batchId: string, executionId: string | undefined,
  wait: 'authorization' | 'budget' | 'external', reason: string, now = Date.now(),
): Promise<Result<TranslationTask>> {
  return withTx(owner, ['taskHeaders', 'batches'], 'readwrite', async (tx) => {
    const header = await loadHeader(tx, taskId);
    if (!header) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    const rec = await request(tx.objectStore('batches').get(batchId)) as StoredBatch | undefined;
    if (!rec || rec.taskId !== taskId) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
    if (rec.state !== 'processing' || (executionId && rec.executionId !== executionId)) return fail('TRANSLATION_BATCH_CLAIM_CONFLICT', batchId);
    const { executionId: _ex, executionOwner: _oo, executionFence: _ff, startedAt: _st, errorCode: _er, operation: _op, ...restB } = rec; void _ex; void _oo; void _ff; void _st; void _er; void _op;
    // A new attempt after a known/retryable failure gets a fresh structured operation sequence.
    tx.objectStore('batches').put({ ...restB, state: 'pending', dispatchState: 'not_sent' });
    const summary = adjustSummary(header.batchSummary, 'processing', 'pending');
    const { executionOwner: _eo, executionFence: _ef, leaseExpiresAt: _le, heartbeatAt: _hb, ...restH } = header; void _eo; void _ef; void _le; void _hb;
    const next: StoredHeader = { ...restH, batchSummary: summary, state: `waiting_${wait}`, waitReason: reason, revision: header.revision + 1, updatedAt: now };
    tx.objectStore('taskHeaders').put(next);
    return { ok: true, value: lightTask(next) };
  });
}
/** Sent request with unknown outcome for paid/unknown-cost service: never auto-resend; hold for explicit reconciliation. */
export async function markTranslationBatchOutcomeUncertainAtomic(
  owner: string, taskId: string, batchId: string, executionId: string, reason: string, now = Date.now(),
): Promise<Result<TranslationTask>> {
  return withTx(owner, ['taskHeaders', 'batches'], 'readwrite', async (tx) => {
    const header = await loadHeader(tx, taskId);
    if (!header) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    const rec = await request(tx.objectStore('batches').get(batchId)) as StoredBatch | undefined;
    if (!rec || rec.taskId !== taskId) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
    if (rec.state !== 'processing' || rec.executionId !== executionId) return fail('TRANSLATION_BATCH_CLAIM_CONFLICT', batchId);
    const { executionId: _ex, executionOwner: _oo, executionFence: _ff, ...restB } = rec; void _ex; void _oo; void _ff;
    const failed: StoredBatch = { ...restB, state: 'failed', errorCode: 'OUTCOME_UNCERTAIN', dispatchState: 'outcome_uncertain' };
    tx.objectStore('batches').put(failed);
    const summary = adjustSummary(header.batchSummary, 'processing', 'failed');
    const { executionOwner: _eo, executionFence: _ef, leaseExpiresAt: _le, heartbeatAt: _hb, ...restH } = header; void _eo; void _ef; void _le; void _hb;
    const next: StoredHeader = { ...restH, batchSummary: summary, state: 'waiting_review', waitReason: `OUTCOME_UNCERTAIN:${reason}`, errorCode: 'OUTCOME_UNCERTAIN', revision: header.revision + 1, updatedAt: now };
    tx.objectStore('taskHeaders').put(next);
    return { ok: true, value: lightTask(next) };
  });
}
export async function failTranslationBatchAtomic(
  owner: string, taskId: string, batchId: string, executionId: string, errorCode: string, now = Date.now(),
): Promise<Result<TranslationTask>> {
  return withTx(owner, ['taskHeaders', 'batches', 'documents', 'segments'], 'readwrite', async (tx) => {
    const header = await loadHeader(tx, taskId);
    if (!header) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    const rec = await request(tx.objectStore('batches').get(batchId)) as StoredBatch | undefined;
    if (!rec || rec.taskId !== taskId) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
    if (rec.state !== 'processing' || rec.executionId !== executionId) return fail('TRANSLATION_BATCH_CLAIM_CONFLICT', batchId);
    const { executionId: _ex, executionOwner: _oo, executionFence: _ff, ...restB } = rec; void _ex; void _oo; void _ff;
    const failed: StoredBatch = { ...restB, state: 'failed', errorCode };
    tx.objectStore('batches').put(failed);
    const docMeta = await request(tx.objectStore('documents').get(header.documentId)) as StoredDocMeta | undefined;
    if (docMeta) {
      const targets = new Set(rec.segmentIds);
      const segStore = tx.objectStore('segments');
      const changed: TranslationSegment[] = [];
      for (const id of targets) {
        const row = await request(segStore.get(segKey(header.documentId, id))) as StoredSegment | undefined;
        if (!row) continue;
        const seg = row.segment;
        if (isProtectedTranslationSegment(seg)) continue;
        if (seg.targetText && seg.targetText.trim()) continue;
        changed.push({ ...seg, status: 'failed', needsReview: true, updatedAt: now });
      }
      if (changed.length) {
        putSegments(tx, header.documentId, changed);
        tx.objectStore('documents').put({ ...docMeta, revision: docMeta.revision + 1, updatedAt: now });
      }
    }
    const summary = adjustSummary(header.batchSummary, 'processing', 'failed');
    const state = deriveTaskStateFromSummary(summary);
    const { waitReason: _w, errorCode: _e0, completedAt: _c, ...restH } = header; void _w; void _e0; void _c;
    const next: StoredHeader = { ...restH, batchSummary: summary, state, errorCode, revision: header.revision + 1, updatedAt: now };
    tx.objectStore('taskHeaders').put(next);
    return { ok: true, value: lightTask(next) };
  });
}
export async function mutateTranslationTask(
  owner: string,
  taskId: string,
  fn: (task: TranslationTask, now: number) => Result<TranslationTask>,
  now = Date.now(),
  opts: Readonly<{ includeItems?: boolean }> = {},
): Promise<Result<TranslationTask>> {
  try {
    return await withTx(owner, ['taskHeaders', 'batches', 'batchItems', 'authorizations'], 'readwrite', async (tx) => {
      const current = await fullTaskFromTx(tx, taskId, { includeItems: opts.includeItems === true });
      if (!current) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
      const next = fn(current, now);
      if (!next.ok) return next;
      const newTask = { ...next.value, id: taskId };
      const { batches: _b, batchSummary: _s, ...rest } = newTask; void _b; void _s;
      const oldBatches = await loadBatchesMeta(tx, taskId);
      const newBatches = newTask.batches.map((b) => ({ ...b, taskId }));
      tx.objectStore('taskHeaders').put(storedHeaderFromTask({ ...rest, id: taskId, batches: newBatches } as TranslationTask, summarizeStoredBatches(newBatches.map(batchMeta), newTask)));
      const newIds = new Set(newBatches.map((b) => b.id));
      for (const old of oldBatches) if (!newIds.has(old.id)) {
        tx.objectStore('batches').delete(old.id);
        const rows = await request(tx.objectStore('batchItems').index('byBatch').getAll(IDBKeyRange.bound([taskId, old.id], [taskId, old.id, []]))) as StoredBatchItem[];
        for (const r of rows) tx.objectStore('batchItems').delete(r.key);
      }
      const oldById = new Map(oldBatches.map((b) => [b.id, b]));
      for (const b of newBatches) {
        const old = oldById.get(b.id);
        const needsItems = opts.includeItems === true || !old;
        if (!old || needsItems) await putBatchFull(tx, taskId, b);
        else {
          // Metadata-only change; preserve stored items.
          tx.objectStore('batches').put({ ...batchMeta(b), taskId });
        }
      }
      if (newTask.authorization) tx.objectStore('authorizations').put({ taskId, binding: newTask.authorization });
      else if (!newTask.authorization && current.authorization) tx.objectStore('authorizations').delete(taskId);
      return { ok: true, value: { ...newTask, batches: [] as TranslationBatch[], batchSummary: summarizeStoredBatches(newBatches.map(batchMeta), newTask) } };
    });
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return fail('OWNER_ERASED'); throw e; }
}
export async function replanTranslationTaskAtomic(
  owner: string, taskId: string, service: TranslationServiceBinding, opts: Omit<TranslationReplanOptions, 'now'> & { now?: number } = {},
): Promise<Result<TranslationTask>> {
  return mutateTranslationTask(owner, taskId, (task, at) => replanTranslationTask(task, service, { ...opts, now: opts.now ?? at }), opts.now ?? Date.now(), { includeItems: true });
}
export async function saveTranslationAuthorization(owner: string, taskId: string, binding: TranslationAuthorizationBinding): Promise<Result<true>> {
  return withTx(owner, ['taskHeaders', 'authorizations'], 'readwrite', async (tx) => {
    const header = await loadHeader(tx, taskId);
    if (!header) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    const next: StoredHeader = { ...header, authorization: binding, revision: header.revision + 1, updatedAt: Date.now() };
    tx.objectStore('taskHeaders').put(next);
    tx.objectStore('authorizations').put({ taskId, binding });
    return { ok: true, value: true };
  });
}
export async function getTranslationAuthorization(owner: string, taskId: string): Promise<TranslationAuthorizationBinding | undefined> {
  return withTx(owner, ['authorizations', 'taskHeaders'], 'readonly', async (tx) => {
    const row = await request(tx.objectStore('authorizations').get(taskId)) as { taskId: string; binding: TranslationAuthorizationBinding } | undefined;
    if (row?.binding) return row.binding;
    const header = await request(tx.objectStore('taskHeaders').get(taskId)) as StoredHeader | undefined;
    return header?.authorization;
  });
}
export async function revokeTranslationTaskAuthorization(owner: string, taskId: string, reason: string, now = Date.now()): Promise<Result<TranslationAuthorizationBinding>> {
  return withTx(owner, ['taskHeaders', 'authorizations'], 'readwrite', async (tx) => {
    const header = await loadHeader(tx, taskId);
    if (!header) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    const saved = await request(tx.objectStore('authorizations').get(taskId)) as { taskId: string; binding: TranslationAuthorizationBinding } | undefined;
    const current = saved?.binding ?? header.authorization;
    if (!current) return fail('TRANSLATION_AUTHORIZATION_REQUIRED');
    const binding = revokeTranslationAuthorization(current, reason, now);
    tx.objectStore('authorizations').put({ taskId, binding });
    tx.objectStore('taskHeaders').put({ ...header, authorization: binding, revision: header.revision + 1, updatedAt: now });
    return { ok: true, value: binding };
  });
}
export async function commitTranslationTaskPlan(
  owner: string, task: TranslationTask, now = Date.now(),
): Promise<Result<Readonly<{ task: TranslationTask; doc?: TranslationDocument; reusedAppliedIds: readonly string[] }>>> {
  try {
    return await withTx(owner, ['taskHeaders', 'batches', 'batchItems', 'documents', 'segments', 'undo', 'authorizations'], 'readwrite', async (tx) => {
      await writeTaskFullInTx(tx, task, true);
      if (!task.reusedSegments?.length) return { ok: true, value: { task: lightTask(storedHeaderFromTask(task)), reusedAppliedIds: [] } };
      const meta = await request(tx.objectStore('documents').get(task.documentId)) as StoredDocMeta | undefined;
      if (!meta) return fail('TRANSLATION_DOCUMENT_NOT_FOUND', task.documentId);
      const bySeg = new Map(task.reusedSegments.map((r) => [r.segmentId, r]));
      const appliedIds: string[] = [];
      const changed: TranslationSegment[] = [];
      for (const [segmentId, r] of bySeg) {
        const row = await request(tx.objectStore('segments').get(segKey(task.documentId, segmentId))) as StoredSegment | undefined;
        if (!row) continue;
        const seg = row.segment;
        if (isProtectedTranslationSegment(seg)) continue;
        appliedIds.push(seg.id);
        changed.push({
          ...seg, targetText: r.targetText, originalTargetText: seg.originalTargetText ?? r.targetText,
          targetLayer: r.targetLayer, status: 'translated', reuseKey: r.reuseKey,
          ...(r.provenance ? { provenance: { ...r.provenance, sourceLayer: seg.sourceLayer, targetLayer: r.targetLayer, sourceLanguage: meta.sourceLanguage, targetLanguage: meta.targetLanguage } } : {}),
          updatedAt: now,
        });
      }
      if (changed.length) {
        putSegments(tx, task.documentId, changed);
        tx.objectStore('documents').put({ ...meta, revision: meta.revision + 1, updatedAt: now });
        const docForReturn: TranslationDocument = {
          ...restoreDoc(meta, changed, []), segments: changed, revision: meta.revision + 1, updatedAt: now,
        };
        return { ok: true, value: { task: lightTask(storedHeaderFromTask(task)), doc: docForReturn, reusedAppliedIds: appliedIds } };
      }
      return { ok: true, value: { task: lightTask(storedHeaderFromTask(task)), reusedAppliedIds: [] } };
    });
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return fail('OWNER_ERASED'); throw e; }
}

// ---------------------------------------------------------------------------
// Scoped reuse cache
// ---------------------------------------------------------------------------
export async function loadTranslationCache(owner: string): Promise<Record<string, Readonly<{ targetText: string; targetLayer: TranslationTargetSourceKind; provenance?: NonNullable<TranslationSegment['provenance']> }>>> {
  try {
    return await withTx(owner, ['cache'], 'readonly', async (tx) => {
      const rows = await request(tx.objectStore('cache').getAll()) as TranslationCacheEntry[];
      const out: Record<string, Readonly<{ targetText: string; targetLayer: TranslationTargetSourceKind; provenance?: NonNullable<TranslationSegment['provenance']> }>> = {};
      for (const row of rows) {
        if (!row.targetText.trim()) continue;
        out[row.reuseKey] = { targetText: row.targetText, targetLayer: row.targetLayer, ...(row.provenance ? { provenance: row.provenance } : {}) };
      }
      return out;
    });
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return {}; throw e; }
}
export async function clearTranslationCache(owner: string): Promise<void> {
  await withTx(owner, ['cache'], 'readwrite', async (tx) => { tx.objectStore('cache').clear(); });
}
export async function evictTranslationCache(owner: string, maxEntries = CACHE_MAX_ENTRIES): Promise<number> {
  return withTx(owner, ['cache'], 'readwrite', async (tx) => {
    const store = tx.objectStore('cache');
    const count = await request(store.count());
    if (count <= maxEntries) return 0;
    const rows = await request(store.getAll()) as TranslationCacheEntry[];
    rows.sort((a, b) => a.createdAt - b.createdAt);
    let removed = 0;
    for (const row of rows.slice(0, count - maxEntries)) { store.delete(row.reuseKey); removed++; }
    return removed;
  });
}

// ---------------------------------------------------------------------------
// Glossaries, candidates & lifecycle
// ---------------------------------------------------------------------------
export async function saveTranslationGlossary(owner: string, glossary: Glossary): Promise<void> {
  await withTx(owner, ['glossaries'], 'readwrite', async (tx) => { tx.objectStore('glossaries').put(glossary); });
}
export async function getTranslationGlossary(owner: string, id: string): Promise<Glossary | undefined> {
  try {
    return await withTx(owner, ['glossaries'], 'readonly', async (tx) => request(tx.objectStore('glossaries').get(id)) as Promise<Glossary | undefined>);
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return undefined; throw e; }
}
export async function listTranslationGlossaries(owner: string): Promise<Glossary[]> {
  try {
    return await withTx(owner, ['glossaries'], 'readonly', async (tx) => {
      const rows = await request(tx.objectStore('glossaries').getAll()) as Glossary[];
      return rows.sort((a, b) => (a.scope === b.scope ? a.id.localeCompare(b.id) : a.scope === 'book' ? -1 : 1));
    });
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return []; throw e; }
}
export async function deleteTranslationGlossary(owner: string, id: string): Promise<void> {
  await withTx(owner, ['glossaries'], 'readwrite', async (tx) => { tx.objectStore('glossaries').delete(id); });
}
export async function saveTranslationCandidate(owner: string, candidate: TranslationCandidate): Promise<void> {
  await withTx(owner, ['candidates', 'batchItems'], 'readwrite', async (tx) => { tx.objectStore('candidates').put(candidate); });
}
export async function getTranslationCandidate(owner: string, id: string): Promise<TranslationCandidate | undefined> {
  try {
    return await withTx(owner, ['candidates'], 'readonly', async (tx) => request(tx.objectStore('candidates').get(id)) as Promise<TranslationCandidate | undefined>);
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return undefined; throw e; }
}
export async function listTranslationCandidates(owner: string, documentId?: string): Promise<TranslationCandidate[]> {
  try {
    return await withTx(owner, ['candidates'], 'readonly', async (tx) => {
      const rows = documentId
        ? await request(tx.objectStore('candidates').index('byDocument').getAll(documentId)) as TranslationCandidate[]
        : await request(tx.objectStore('candidates').getAll()) as TranslationCandidate[];
      return rows.sort((a, b) => b.createdAt - a.createdAt);
    });
  } catch (e) { if (e instanceof Error && e.message === 'OWNER_ERASED') return []; throw e; }
}
export async function reclaimTranslationCandidates(owner: string, documentId: string, keepIds: readonly string[]): Promise<number> {
  return withTx(owner, ['candidates'], 'readwrite', async (tx) => {
    const store = tx.objectStore('candidates');
    const rows = await request(store.index('byDocument').getAll(documentId)) as TranslationCandidate[];
    const keep = new Set(keepIds);
    let removed = 0;
    for (const row of rows) if (!keep.has(row.id)) { store.delete(row.id); removed++; }
    return removed;
  });
}
/** Delete all translation databases/records for an owner; sets tombstone first so late responses cannot recreate data. */
export async function eraseTranslationData(owner: string, opts: Readonly<{ timeoutMs?: number; keepTombstone?: boolean }> = {}): Promise<void> {
  markOwnerErased(owner);
  migratedOwners.delete(owner);
  let cleared = false;
  try {
    await withTx(owner, [...STORES], 'readwrite', async (tx) => {
      for (const s of STORES) tx.objectStore(s).clear();
      cleared = true;
    }, { ignoreTombstone: true });
  } catch (e) {
    throw Error('TRANSLATION_ERASE_FAILED:' + String(e instanceof Error ? e.message : e));
  }
  if (!cleared) throw Error('TRANSLATION_ERASE_FAILED');
  // Attempt full database deletion; a blocked open connection in another tab must be reported so caller can retry.
  await new Promise<void>((ok, no) => {
    const req = indexedDB.deleteDatabase(dbName(owner));
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; no(Error('TRANSLATION_DB_BLOCKED')); } }, Math.max(200, opts.timeoutMs ?? 1500));
    req.onsuccess = () => { if (!settled) { settled = true; clearTimeout(timer); ok(); } };
    req.onblocked = () => { if (!settled) { settled = true; clearTimeout(timer); no(Error('TRANSLATION_DB_BLOCKED')); } };
    req.onerror = () => { if (!settled) { settled = true; clearTimeout(timer); no(Error('TRANSLATION_ERASE_FAILED:' + (req.error?.message ?? 'db'))); } };
  }).catch((e) => { throw e; });
}
export async function translationStoreStats(owner: string): Promise<TranslationStoreStats> {
  try {
    return await withTx(owner, [...STORES], 'readonly', async (tx) => {
      const counts: Record<string, number> = {};
      const byCategory: Record<string, { count: number; bytes: number }> = {};
      let logicalBytes = 0;
      for (const s of STORES) {
        const rows = await request(tx.objectStore(s).getAll()) as unknown[];
        counts[s] = rows.length;
        let bytes = 0;
        try { bytes = new TextEncoder().encode(JSON.stringify(rows)).length; } catch { bytes = JSON.stringify(rows).length * 2; }
        byCategory[s] = { count: rows.length, bytes };
        logicalBytes += bytes;
      }
      return {
        tasks: counts.tasks ?? 0, taskHeaders: counts.taskHeaders ?? 0, batches: counts.batches ?? 0, batchItems: counts.batchItems ?? 0,
        documents: counts.documents ?? 0, segments: counts.segments ?? 0, undoEntries: counts.undo ?? 0,
        glossaries: counts.glossaries ?? 0, candidates: counts.candidates ?? 0, cacheEntries: counts.cache ?? 0,
        authorizations: counts.authorizations ?? 0, legacyTasks: counts.tasks ?? 0, logicalBytes, categoryBytes: Object.fromEntries(Object.entries(byCategory).map(([k, v]) => [k, v.bytes])), byCategory,
      };
    });
  } catch (e) {
    if (e instanceof Error && e.message === 'OWNER_ERASED') {
      return { tasks: 0, taskHeaders: 0, batches: 0, batchItems: 0, documents: 0, segments: 0, undoEntries: 0, glossaries: 0, candidates: 0, cacheEntries: 0, authorizations: 0, legacyTasks: 0, logicalBytes: 0, categoryBytes: {}, byCategory: {} };
    }
    throw e;
  }
}
