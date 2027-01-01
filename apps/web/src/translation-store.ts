import type {
  Glossary, Result, TranslationBatch, TranslationBatchResult, TranslationCandidate,
  TranslationCostState, TranslationDocument, TranslationSegment, TranslationTask, TranslationTargetSourceKind,
  TranslationUndoEntry,
} from '@glottoflux/contracts';
import {
  applyTranslationBatchToDocument, completeTranslationBatch, failTranslationBatch,
  recoverInterruptedTranslationTask, waitTranslationTask,
} from '@glottoflux/application';

const dbName = (owner: string) => 'GlottoFlux.translation.' + (owner || 'guest');
const DB_VERSION = 1;
const STORES = ['tasks', 'documents', 'segments', 'undo', 'glossaries', 'candidates', 'cache'] as const;
type StoreName = (typeof STORES)[number];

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
    };
    r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); ok(r.result); };
    r.onblocked = () => no(Error('TRANSLATION_DB_BLOCKED'));
    r.onerror = () => no(r.error ?? Error('TRANSLATION_DB_ERROR'));
  });
}
async function withTx<T>(
  owner: string,
  stores: readonly StoreName[],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const db = await openDb(owner);
  try {
    const tx = db.transaction(stores as unknown as string[], mode);
    const done = txDone(tx);
    let value: T;
    try {
      value = await fn(tx);
    } catch (e) {
      try { tx.abort(); } catch { /* closed */ }
      await done.catch(() => {});
      throw e;
    }
    await done;
    return value;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Record shapes
// ---------------------------------------------------------------------------
const segKey = (docId: string, segmentId: string) => `${docId}\u0000${segmentId}`;
const undoKey = (docId: string, seq: number) => `${docId}\u0000${String(seq).padStart(8, '0')}`;
type StoredSegment = Readonly<{ key: string; docId: string; segmentId: string; ordinal: number; segment: TranslationSegment }>;
type StoredUndo = Readonly<{ key: string; docId: string; seq: number; entry: TranslationUndoEntry }>;
type StoredDocMeta = Omit<TranslationDocument, 'segments' | 'undoStack'> & Readonly<{ undoCount: number }>;
export type TranslationCacheEntry = Readonly<{
  reuseKey: string;
  targetText: string;
  targetLayer: TranslationTargetSourceKind;
  provenance?: TranslationDocument['segments'][number]['provenance'];
  sourceHash?: string;
  bookId?: string;
  createdAt: number;
}>;
export type TranslationStoreStats = Readonly<{
  tasks: number; documents: number; segments: number; undoEntries: number; glossaries: number; candidates: number; cacheEntries: number;
  logicalBytes: number;
}>;

function stripDoc(doc: TranslationDocument, undoCount: number): StoredDocMeta {
  const { segments: _s, undoStack: _u, ...meta } = doc;
  void _s; void _u;
  return { ...meta, undoCount };
}
function restoreDoc(meta: StoredDocMeta, segments: readonly TranslationSegment[], undoStack: readonly TranslationUndoEntry[]): TranslationDocument {
  const { undoCount: _uc, ...rest } = meta; void _uc;
  return { ...rest, segments, undoStack };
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
  for (const segment of segments) {
    const row: StoredSegment = { key: segKey(docId, segment.id), docId, segmentId: segment.id, ordinal: segment.ordinal, segment };
    store.put(row);
  }
}
async function replaceUndo(tx: IDBTransaction, docId: string, stack: readonly TranslationUndoEntry[]): Promise<void> {
  const store = tx.objectStore('undo');
  const existing = await request(store.index('byDoc').getAll(docId)) as StoredUndo[];
  for (const row of existing) store.delete(row.key);
  stack.forEach((entry, seq) => {
    store.put({ key: undoKey(docId, seq), docId, seq, entry } satisfies StoredUndo);
  });
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------
/** Persist a new full translation document (initial write only; edits must use localized mutation). */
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
  return withTx(owner, ['documents', 'segments', 'undo'], 'readonly', async (tx) => {
    const parts = await readDocParts(tx, docId);
    if (!parts) return undefined;
    return restoreDoc(parts.meta, parts.segments, parts.undoStack);
  });
}
export async function listTranslationDocuments(owner: string): Promise<StoredDocMeta[]> {
  return withTx(owner, ['documents'], 'readonly', async (tx) => {
    const metas = await request(tx.objectStore('documents').getAll()) as StoredDocMeta[];
    return metas.sort((a, b) => b.updatedAt - a.updatedAt);
  });
}
export type TranslationDocumentMutation = Readonly<{ doc: TranslationDocument; changedSegmentIds: readonly string[] }>;
/**
 * Apply a document edit transactionally: only changed segments, compact undo entries and document meta are written.
 * Never copies or rewrites untouched whole-book segments.
 */
export async function mutateTranslationDocument(
  owner: string,
  docId: string,
  fn: (doc: TranslationDocument, now: number) => Result<TranslationDocument>,
  now = Date.now(),
  opts: Readonly<{ expectedRevision?: number }> = {},
): Promise<Result<TranslationDocumentMutation>> {
  return withTx(owner, ['documents', 'segments', 'undo'], 'readwrite', async (tx) => {
    const parts = await readDocParts(tx, docId);
    if (!parts) return fail('TRANSLATION_DOCUMENT_NOT_FOUND', docId);
    const oldDoc = restoreDoc(parts.meta, parts.segments, parts.undoStack);
    if (opts.expectedRevision !== undefined && oldDoc.revision !== opts.expectedRevision) {
      return fail('TRANSLATION_DOCUMENT_CONFLICT', `${oldDoc.revision}!=${opts.expectedRevision}`);
    }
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
    if (oldUndo.length !== newUndo.length || JSON.stringify(oldUndo) !== JSON.stringify(newUndo)) {
      await replaceUndo(tx, docId, newUndo);
    }
    tx.objectStore('documents').put(stripDoc(newDoc, newUndo.length));
    return { ok: true, value: { doc: newDoc, changedSegmentIds: changedIds } };
  });
}
/** Localized glossary invalidation helper: updates only affected segments and returns them. */
export async function mutateTranslationDocumentLocalized(
  owner: string,
  docId: string,
  fn: (doc: TranslationDocument, now: number) => TranslationDocument,
  now = Date.now(),
  opts: Readonly<{ expectedRevision?: number }> = {},
): Promise<Result<TranslationDocumentMutation>> {
  return mutateTranslationDocument(owner, docId, (doc, at) => ({ ok: true, value: fn(doc, at) as TranslationDocument }), now, opts);
}

// ---------------------------------------------------------------------------
// Tasks & atomic batch execution
// ---------------------------------------------------------------------------
export async function saveTranslationTask(owner: string, task: TranslationTask): Promise<void> {
  await withTx(owner, ['tasks'], 'readwrite', async (tx) => {
    tx.objectStore('tasks').put(task);
  });
}
export async function getTranslationTask(owner: string, taskId: string): Promise<TranslationTask | undefined> {
  return withTx(owner, ['tasks'], 'readonly', async (tx) => request(tx.objectStore('tasks').get(taskId)) as Promise<TranslationTask | undefined>);
}
export async function listTranslationTasks(owner: string, bookId?: string): Promise<TranslationTask[]> {
  return withTx(owner, ['tasks'], 'readonly', async (tx) => {
    const tasks = await request(tx.objectStore('tasks').getAll()) as TranslationTask[];
    return tasks.filter((t) => bookId === undefined || t.bookId === bookId).sort((a, b) => b.updatedAt - a.updatedAt);
  });
}
export async function repairTranslationTasks(owner: string, now = Date.now()): Promise<number> {
  return withTx(owner, ['tasks'], 'readwrite', async (tx) => {
    const store = tx.objectStore('tasks');
    const tasks = await request(store.getAll()) as TranslationTask[];
    let repaired = 0;
    for (const task of tasks) {
      if (task.state !== 'processing' && !task.batches.some((b) => b.state === 'processing')) continue;
      const next = recoverInterruptedTranslationTask(task, now);
      if (next.ok) {
        if (next.value.revision !== task.revision) repaired++;
        store.put(next.value);
      }
    }
    return repaired;
  });
}
export type ClaimResult = Readonly<{ task: TranslationTask; duplicate: boolean }>;
export async function claimTranslationBatch(
  owner: string, taskId: string, batchId: string, executionId: string, now = Date.now(),
): Promise<Result<ClaimResult>> {
  return withTx(owner, ['tasks'], 'readwrite', async (tx) => {
    const store = tx.objectStore('tasks');
    const task = await request(store.get(taskId)) as TranslationTask | undefined;
    if (!task) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    const batch = task.batches.find((b) => b.id === batchId);
    if (!batch) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
    if (batch.state === 'done' || batch.state === 'reused') return { ok: true, value: { task, duplicate: true } };
    if (batch.state === 'processing') return fail('TRANSLATION_BATCH_ALREADY_CLAIMED', batchId);
    const started = beginBatch(task, batchId, executionId, now);
    if (!started.ok) return started;
    store.put(started.value);
    return { ok: true, value: { task: started.value, duplicate: false } };
  });
}
function beginBatch(task: TranslationTask, batchId: string, executionId: string, now: number): Result<TranslationTask> {
  if (!executionId) return fail('EXECUTION_ID_REQUIRED');
  const idx = task.batches.findIndex((b) => b.id === batchId);
  if (idx < 0) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
  const b = task.batches[idx]!;
  if (b.state !== 'pending') return fail('TRANSLATION_BATCH_NOT_PENDING', b.state);
  if (['cancelled', 'complete', 'paused', 'waiting_authorization', 'waiting_budget', 'waiting_external', 'waiting_review'].includes(task.state)) return fail('INVALID_TRANSLATION_TASK_TRANSITION', task.state);
  const updated: TranslationBatch = { ...b, state: 'processing', attempts: b.attempts + 1, executionId, startedAt: now };
  const batches = task.batches.map((x, i) => (i === idx ? updated : x));
  const { waitReason: _w, errorCode: _e, ...rest } = task; void _w; void _e;
  return { ok: true, value: { ...rest, batches, state: 'processing', revision: task.revision + 1, updatedAt: now } };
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
  task: TranslationTask;
  doc?: TranslationDocument;
  changedSegmentIds: readonly string[];
  skippedProtectedIds: readonly string[];
  duplicate: boolean;
}>;
/** Atomically validate/apply one batch result: task progress, changed segments, document meta and scoped cache in one tx. */
export async function commitTranslationBatchAtomic(
  owner: string,
  taskId: string,
  batchId: string,
  executionId: string,
  input: CommitBatchInput,
  now = Date.now(),
): Promise<Result<CommitBatchOutcome>> {
  return withTx(owner, ['tasks', 'documents', 'segments', 'undo', 'cache'], 'readwrite', async (tx) => {
    const taskStore = tx.objectStore('tasks');
    const task = await request(taskStore.get(taskId)) as TranslationTask | undefined;
    if (!task) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    const batch = task.batches.find((b) => b.id === batchId);
    if (!batch) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
    if (batch.state === 'done' || batch.state === 'reused') {
      return { ok: true, value: { task, changedSegmentIds: [], skippedProtectedIds: [], duplicate: true } };
    }
    if (batch.state !== 'processing' || batch.executionId !== executionId) return fail('TRANSLATION_BATCH_CLAIM_CONFLICT', batchId);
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
    const completed = completeTranslationBatch(task, batchId, { result }, now);
    if (!completed.ok) return completed;
    const isCompare = task.purpose === 'compare_candidate' || task.intent === 'compare_candidate';
    const parts = await readDocParts(tx, task.documentId);
    if (!parts) return fail('TRANSLATION_DOCUMENT_NOT_FOUND', task.documentId);
    const oldDoc = restoreDoc(parts.meta, parts.segments, parts.undoStack);
    let newDoc = oldDoc;
    let changedSegmentIds: readonly string[] = [];
    let skippedProtectedIds: readonly string[] = [];
    let changedSegments: TranslationSegment[] = [];
    if (!isCompare) {
      const applied = applyTranslationBatchToDocument(oldDoc, task, batch, input.translations, input.costState, now, { recordUndo: false });
      if (!applied.ok) return applied;
      newDoc = applied.value.doc;
      changedSegmentIds = applied.value.changedSegmentIds;
      skippedProtectedIds = applied.value.skippedProtectedIds;
      const changedSet = new Set(changedSegmentIds);
      changedSegments = newDoc.segments.filter((s) => changedSet.has(s.id));
      if (changedSegments.length) putSegments(tx, task.documentId, changedSegments);
      tx.objectStore('documents').put(stripDoc(newDoc, (oldDoc.undoStack ?? []).length));
    }
    const cacheStore = tx.objectStore('cache');
    const byId = new Map(input.translations.map((t) => [t.segmentId, t.text]));
    for (const item of batch.items) {
      const text = byId.get(item.segmentId);
      if (!text || !text.trim()) continue;
      const seg = changedSegments.find((s) => s.id === item.segmentId);
      const entry: TranslationCacheEntry = {
        reuseKey: item.reuseKey, targetText: text, targetLayer: 'machine_translation',
        ...(seg?.provenance ? { provenance: seg.provenance } : {}),
        sourceHash: item.sourceHash, bookId: task.bookId, createdAt: now,
      };
      cacheStore.put(entry);
    }
    taskStore.put(completed.value);
    return { ok: true, value: {
      task: completed.value, doc: newDoc, changedSegmentIds, skippedProtectedIds, duplicate: false,
    } };
  });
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
  return withTx(owner, ['tasks'], 'readwrite', async (tx) => {
    const store = tx.objectStore('tasks');
    const task = await request(store.get(taskId)) as TranslationTask | undefined;
    if (!task) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    const batch = task.batches.find((b) => b.id === batchId);
    if (!batch) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
    if (batch.state !== 'processing' || (executionId && batch.executionId !== executionId)) return fail('TRANSLATION_BATCH_CLAIM_CONFLICT', batchId);
    const next = waitTranslationTask(task, batchId, wait, reason, now);
    if (!next.ok) return next;
    store.put(next.value);
    return { ok: true, value: next.value };
  });
}
export async function failTranslationBatchAtomic(
  owner: string, taskId: string, batchId: string, executionId: string,
  errorCode: string, now = Date.now(),
): Promise<Result<TranslationTask>> {
  return withTx(owner, ['tasks', 'documents', 'segments', 'undo'], 'readwrite', async (tx) => {
    const store = tx.objectStore('tasks');
    const task = await request(store.get(taskId)) as TranslationTask | undefined;
    if (!task) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    const batch = task.batches.find((b) => b.id === batchId);
    if (!batch) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
    if (batch.state !== 'processing' || batch.executionId !== executionId) return fail('TRANSLATION_BATCH_CLAIM_CONFLICT', batchId);
    const next = failTranslationBatch(task, batchId, errorCode, now);
    if (!next.ok) return next;
    store.put(next.value);
    const parts = await readDocParts(tx, task.documentId);
    if (parts) {
      const doc = restoreDoc(parts.meta, parts.segments, parts.undoStack);
      const targets = new Set(batch.segmentIds);
      const changed: TranslationSegment[] = [];
      const segments = doc.segments.map((seg) => {
        if (!targets.has(seg.id)) return seg;
        if (seg.userConfirmed || seg.manualEdit || seg.targetLayer === 'user_corrected_translation' || seg.targetLayer === 'user_confirmed_translation') return seg;
        if (seg.targetText && seg.targetText.trim()) return seg; // keep previous usable translation; only untranslated segments become failed
        const updated: TranslationSegment = { ...seg, status: 'failed', needsReview: true, updatedAt: now };
        changed.push(updated);
        return updated;
      });
      if (changed.length) {
        putSegments(tx, task.documentId, changed);
        tx.objectStore('documents').put(stripDoc({ ...doc, segments, revision: doc.revision + 1, updatedAt: now }, (doc.undoStack ?? []).length));
      }
    }
    return { ok: true, value: next.value };
  });
}
export async function mutateTranslationTask(
  owner: string,
  taskId: string,
  fn: (task: TranslationTask, now: number) => Result<TranslationTask>,
  now = Date.now(),
): Promise<Result<TranslationTask>> {
  return withTx(owner, ['tasks'], 'readwrite', async (tx) => {
    const store = tx.objectStore('tasks');
    const task = await request(store.get(taskId)) as TranslationTask | undefined;
    if (!task) return fail('TRANSLATION_TASK_NOT_FOUND', taskId);
    const next = fn(task, now);
    if (!next.ok) return next;
    store.put(next.value);
    return next;
  });
}
/** Persist planned task + materialize reused translations atomically without rewriting untouched segments. */
export async function commitTranslationTaskPlan(
  owner: string, task: TranslationTask, now = Date.now(),
): Promise<Result<Readonly<{ task: TranslationTask; doc?: TranslationDocument; reusedAppliedIds: readonly string[] }>>> {
  return withTx(owner, ['tasks', 'documents', 'segments', 'undo'], 'readwrite', async (tx) => {
    const taskStore = tx.objectStore('tasks');
    taskStore.put(task);
    if (!task.reusedSegments?.length) return { ok: true, value: { task, reusedAppliedIds: [] } };
    const parts = await readDocParts(tx, task.documentId);
    if (!parts) return fail('TRANSLATION_DOCUMENT_NOT_FOUND', task.documentId);
    const doc = restoreDoc(parts.meta, parts.segments, parts.undoStack);
    const bySeg = new Map(task.reusedSegments.map((r) => [r.segmentId, r]));
    const appliedIds: string[] = [];
    const changed: TranslationSegment[] = [];
    const segments = doc.segments.map((seg) => {
      const r = bySeg.get(seg.id);
      if (!r) return seg;
      if (seg.userConfirmed || seg.manualEdit || seg.targetLayer === 'user_corrected_translation' || seg.targetLayer === 'user_confirmed_translation') return seg;
      appliedIds.push(seg.id);
      const updated: TranslationSegment = {
        ...seg, targetText: r.targetText, originalTargetText: seg.originalTargetText ?? r.targetText,
        targetLayer: r.targetLayer, status: 'translated', reuseKey: r.reuseKey,
        ...(r.provenance ? { provenance: { ...r.provenance, sourceLayer: seg.sourceLayer, targetLayer: r.targetLayer, sourceLanguage: doc.sourceLanguage, targetLanguage: doc.targetLanguage } } : {}),
        updatedAt: now,
      };
      changed.push(updated);
      return updated;
    });
    if (!changed.length) return { ok: true, value: { task, doc, reusedAppliedIds: [] } };
    putSegments(tx, task.documentId, changed);
    const newDoc: TranslationDocument = { ...doc, segments, revision: doc.revision + 1, updatedAt: now };
    tx.objectStore('documents').put(stripDoc(newDoc, (doc.undoStack ?? []).length));
    return { ok: true, value: { task, doc: newDoc, reusedAppliedIds: appliedIds } };
  });
}

// ---------------------------------------------------------------------------
// Scoped reuse cache
// ---------------------------------------------------------------------------
export async function loadTranslationCache(owner: string): Promise<Record<string, Readonly<{ targetText: string; targetLayer: TranslationTargetSourceKind; provenance?: NonNullable<TranslationSegment['provenance']> }>>> {
  return withTx(owner, ['cache'], 'readonly', async (tx) => {
    const rows = await request(tx.objectStore('cache').getAll()) as TranslationCacheEntry[];
    const out: Record<string, Readonly<{ targetText: string; targetLayer: TranslationTargetSourceKind; provenance?: NonNullable<TranslationSegment['provenance']> }>> = {};
    for (const row of rows) {
      if (!row.targetText.trim()) continue;
      out[row.reuseKey] = {
        targetText: row.targetText, targetLayer: row.targetLayer,
        ...(row.provenance ? { provenance: row.provenance } : {}),
      };
    }
    return out;
  });
}
export async function clearTranslationCache(owner: string): Promise<void> {
  await withTx(owner, ['cache'], 'readwrite', async (tx) => { tx.objectStore('cache').clear(); });
}

// ---------------------------------------------------------------------------
// Glossaries & candidates
// ---------------------------------------------------------------------------
export async function saveTranslationGlossary(owner: string, glossary: Glossary): Promise<void> {
  await withTx(owner, ['glossaries'], 'readwrite', async (tx) => { tx.objectStore('glossaries').put(glossary); });
}
export async function getTranslationGlossary(owner: string, id: string): Promise<Glossary | undefined> {
  return withTx(owner, ['glossaries'], 'readonly', async (tx) => request(tx.objectStore('glossaries').get(id)) as Promise<Glossary | undefined>);
}
export async function listTranslationGlossaries(owner: string): Promise<Glossary[]> {
  return withTx(owner, ['glossaries'], 'readonly', async (tx) => {
    const rows = await request(tx.objectStore('glossaries').getAll()) as Glossary[];
    return rows.sort((a, b) => (a.scope === b.scope ? a.id.localeCompare(b.id) : a.scope === 'book' ? -1 : 1));
  });
}
export async function deleteTranslationGlossary(owner: string, id: string): Promise<void> {
  await withTx(owner, ['glossaries'], 'readwrite', async (tx) => { tx.objectStore('glossaries').delete(id); });
}
export async function saveTranslationCandidate(owner: string, candidate: TranslationCandidate): Promise<void> {
  await withTx(owner, ['candidates'], 'readwrite', async (tx) => { tx.objectStore('candidates').put(candidate); });
}
export async function getTranslationCandidate(owner: string, id: string): Promise<TranslationCandidate | undefined> {
  return withTx(owner, ['candidates'], 'readonly', async (tx) => request(tx.objectStore('candidates').get(id)) as Promise<TranslationCandidate | undefined>);
}
export async function listTranslationCandidates(owner: string, documentId?: string): Promise<TranslationCandidate[]> {
  return withTx(owner, ['candidates'], 'readonly', async (tx) => {
    const rows = documentId
      ? await request(tx.objectStore('candidates').index('byDocument').getAll(documentId)) as TranslationCandidate[]
      : await request(tx.objectStore('candidates').getAll()) as TranslationCandidate[];
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  });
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
export async function eraseTranslationData(owner: string): Promise<void> {
  await withTx(owner, [...STORES], 'readwrite', async (tx) => {
    for (const s of STORES) tx.objectStore(s).clear();
  });
}
export async function translationStoreStats(owner: string): Promise<TranslationStoreStats> {
  return withTx(owner, [...STORES], 'readonly', async (tx) => {
    const counts: Record<string, number> = {};
    let logicalBytes = 0;
    for (const s of STORES) {
      const rows = await request(tx.objectStore(s).getAll()) as unknown[];
      counts[s] = rows.length;
      try { logicalBytes += new Blob([JSON.stringify(rows)]).size; } catch { logicalBytes += JSON.stringify(rows).length * 2; }
    }
    return {
      tasks: counts.tasks ?? 0, documents: counts.documents ?? 0, segments: counts.segments ?? 0,
      undoEntries: counts.undo ?? 0, glossaries: counts.glossaries ?? 0, candidates: counts.candidates ?? 0,
      cacheEntries: counts.cache ?? 0, logicalBytes,
    };
  });
}
