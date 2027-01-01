import type {
  AsrChunk, AsrChunkResult, AsrChunkState, AsrMediaRange, AsrServiceBinding, AsrTask, AsrTaskState,
  Result, TranscriptDocument, TranscriptSegment, TranscriptUndoEntry,
} from '@glottoflux/contracts';
import {
  applyReRecognizedTranscript, compareAsrChunksForReading, compareTranscriptSegmentsForDocument,
  createTranscriptFromAsr,
} from '@glottoflux/application';

const dbName = (owner: string) => 'GlottoFlux.asr.' + (owner || 'guest');
const DB_VERSION = 2;
const LEGACY_STORES = ['tasks', 'transcripts'] as const;
const TASK_META = 'taskSummaries';
const TASK_CHUNKS = 'taskChunks';
const TRANSCRIPT_METAS = 'transcriptMetas';
const TRANSCRIPT_SEGMENTS = 'transcriptSegments';
const TRANSCRIPT_ORIGINAL = 'transcriptOriginal';
const TRANSCRIPT_UNDO = 'transcriptUndo';
const NEW_STORES = [TASK_META, TASK_CHUNKS, TRANSCRIPT_METAS, TRANSCRIPT_SEGMENTS, TRANSCRIPT_ORIGINAL, TRANSCRIPT_UNDO] as const;
type NewStoreName = (typeof NEW_STORES)[number];

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error ?? Error('ASR_DB_ERROR'));
  });
}
function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((ok, no) => {
    tx.oncomplete = () => ok();
    tx.onabort = () => no(tx.error ?? Error('ASR_TX_ABORT'));
    tx.onerror = () => no(tx.error ?? Error('ASR_TX_ERROR'));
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
      if (!db.objectStoreNames.contains(TASK_META)) db.createObjectStore(TASK_META);
      if (!db.objectStoreNames.contains(TASK_CHUNKS)) {
        const s = db.createObjectStore(TASK_CHUNKS);
        s.createIndex('byTask', 'taskId');
        s.createIndex('byReuseKey', 'reuseKey');
        s.createIndex('byBook', 'bookId');
        s.createIndex('byTaskStateIndex', ['taskId', 'state', 'index']);
      }
      if (!db.objectStoreNames.contains(TRANSCRIPT_METAS)) db.createObjectStore(TRANSCRIPT_METAS);
      if (!db.objectStoreNames.contains(TRANSCRIPT_SEGMENTS)) {
        const s = db.createObjectStore(TRANSCRIPT_SEGMENTS);
        s.createIndex('byDoc', 'docId');
        s.createIndex('byDocRange', ['docId', 'rangeOccurrence']);
      }
      if (!db.objectStoreNames.contains(TRANSCRIPT_ORIGINAL)) {
        const s = db.createObjectStore(TRANSCRIPT_ORIGINAL);
        s.createIndex('byDoc', 'docId');
      }
      if (!db.objectStoreNames.contains(TRANSCRIPT_UNDO)) {
        const s = db.createObjectStore(TRANSCRIPT_UNDO);
        s.createIndex('byDoc', 'docId');
      }
    };
    r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); ok(r.result); };
    r.onblocked = () => no(Error('ASR_DB_BLOCKED'));
    r.onerror = () => no(r.error ?? Error('ASR_DB_ERROR'));
  });
}

// ---------------------------------------------------------------------------
// Stored record types
// ---------------------------------------------------------------------------
export type AsrTaskCounts = Readonly<{
  chunkCount: number; pendingChunks: number; processingChunks: number;
  doneChunks: number; failedChunks: number; cancelledChunks: number; cachedChunks: number;
}>;
export type AsrTaskSummary = Omit<AsrTask, 'chunks'> & AsrTaskCounts;
type TaskMetaRecord = Readonly<{ schemaVersion: 2; task: Omit<AsrTask, 'chunks'>; counts: AsrTaskCounts }>;
type ChunkRecord = Readonly<{
  taskId: string; chunkId: string; bookId: string; index: number; reuseKey: string;
  state: AsrChunkState; transcriptApplied: boolean; chunk: AsrChunk;
}>;
type StoredSegmentWrapper = Readonly<{ docId: string; segmentId: string; index: number; rangeOccurrence: number; segment: TranscriptSegment }>;
type StoredOriginalWrapper = Readonly<{ docId: string; segmentId: string; index: number; segment: TranscriptSegment }>;
type StoredUndoWrapper = Readonly<{ docId: string; seq: number; entry: TranscriptUndoEntry }>;
type TranscriptCoreMeta = Omit<TranscriptDocument, 'segments' | 'originalSegments' | 'undoStack'>;
type TranscriptMetaRecord = Readonly<{
  schemaVersion: 2;
  meta: TranscriptCoreMeta;
  counts: Readonly<{ segmentCount: number; originalCount: number; undoCount: number }>;
}>;
export type TranscriptMetaSummary = TranscriptCoreMeta & Readonly<{ segmentCount: number; originalCount: number; undoCount: number }>;

const segKey = (docId: string, segmentId: string) => `${docId}\u0000${segmentId}`;
const origKey = segKey;
const undoKey = (docId: string, seq: number) => `${docId}\u0000${String(seq).padStart(6, '0')}`;
const chunkKey = (taskId: string, chunkId: string) => `${taskId}\u0000${chunkId}`;

function stripChunks(task: AsrTask): Omit<AsrTask, 'chunks'> {
  const { chunks: _chunks, ...rest } = task;
  void _chunks;
  return rest;
}
function countsOfChunks(chunks: readonly AsrChunk[]): AsrTaskCounts {
  let pending = 0, processing = 0, done = 0, failed = 0, cancelled = 0, cached = 0;
  for (const c of chunks) {
    if (c.state === 'done') { done++; if (c.attempts === 0) cached++; }
    else if (c.state === 'failed') failed++;
    else if (c.state === 'cancelled') cancelled++;
    else if (c.state === 'processing') processing++;
    else pending++;
  }
  return { chunkCount: chunks.length, pendingChunks: pending, processingChunks: processing, doneChunks: done, failedChunks: failed, cancelledChunks: cancelled, cachedChunks: cached };
}
function summaryFromRecord(rec: TaskMetaRecord): AsrTaskSummary {
  return { ...rec.task, ...rec.counts };
}
function deriveTaskState(rec: TaskMetaRecord, counts: AsrTaskCounts, previousState: AsrTaskState): AsrTaskState {
  if (rec.task.cancelledAt !== undefined) return 'cancelled';
  if (counts.chunkCount === 0) return 'failed';
  if (counts.doneChunks === counts.chunkCount) return 'complete';
  if (previousState === 'paused' || previousState === 'waiting_authorization' || previousState === 'waiting_budget' || previousState === 'waiting_external' || previousState === 'waiting_review') {
    if (counts.processingChunks === 0) return previousState; // preserve user/waiting state unless complete
  }
  if (counts.processingChunks > 0) return 'processing';
  if (counts.doneChunks > 0) return 'partially_complete';
  if (counts.failedChunks === counts.chunkCount) return 'failed';
  if (counts.cancelledChunks === counts.chunkCount) return 'cancelled';
  if (counts.failedChunks > 0 && counts.pendingChunks === 0) return 'failed';
  return 'queued';
}
function chunkRecord(taskId: string, bookId: string, chunk: AsrChunk, transcriptApplied: boolean): ChunkRecord {
  return {
    taskId, chunkId: chunk.id, bookId: chunk.bookId ?? bookId, index: chunk.index,
    reuseKey: chunk.reuseKey, state: chunk.state, transcriptApplied, chunk,
  };
}
function replaceTaskMeta(task: Omit<AsrTask, 'chunks'>, patch: Partial<Omit<AsrTask, 'chunks'>>): Omit<AsrTask, 'chunks'> {
  return { ...task, ...patch };
}

// ---------------------------------------------------------------------------
// Legacy v1 migration (one-time per owner; preserves existing data)
// ---------------------------------------------------------------------------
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
    const hasLegacy = db.objectStoreNames.contains('tasks') || db.objectStoreNames.contains('transcripts');
    if (!hasLegacy) { migratedOwners.add(owner); return; }
    const names = [...NEW_STORES, ...LEGACY_STORES];
    const tx = db.transaction(names, 'readwrite');
    const done = txDone(tx);
    try {
      const oldTasks = db.objectStoreNames.contains('tasks') ? await request<AsrTask[]>(tx.objectStore('tasks').getAll()) : [];
      const oldDocs = db.objectStoreNames.contains('transcripts') ? await request<TranscriptDocument[]>(tx.objectStore('transcripts').getAll()) : [];
      for (const task of oldTasks) await writeTaskFullInTx(tx, task, true);
      for (const doc of oldDocs) await writeTranscriptFullInTx(tx, doc);
      if (db.objectStoreNames.contains('tasks')) await request(tx.objectStore('tasks').clear());
      if (db.objectStoreNames.contains('transcripts')) await request(tx.objectStore('transcripts').clear());
      await done;
    } catch (e) {
      try { tx.abort(); } catch { /* closed */ }
      await done.catch(() => {});
      throw e;
    }
  } finally { db.close(); }
}

async function withTx<T>(owner: string, stores: readonly NewStoreName[], mode: IDBTransactionMode, fn: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  await ensureMigrated(owner);
  const db = await openDb(owner);
  try {
    const tx = db.transaction(stores as string[], mode);
    const done = txDone(tx);
    try {
      const value = await fn(tx);
      await done;
      return value;
    } catch (e) {
      try { tx.abort(); } catch { /* closed */ }
      await done.catch(() => {});
      throw e;
    }
  } finally { db.close(); }
}

// ---------------------------------------------------------------------------
// Task storage
// ---------------------------------------------------------------------------
async function writeTaskFullInTx(tx: IDBTransaction, task: AsrTask, legacyTranscriptApplied = false): Promise<void> {
  const existing = await getChunkRecordsForTaskInTx(tx, task.id);
  const existingById = new Map(existing.map((r) => [r.chunkId, r]));
  const rec: TaskMetaRecord = { schemaVersion: 2, task: stripChunks(task), counts: countsOfChunks(task.chunks) };
  await request(tx.objectStore(TASK_META).put(rec, task.id));
  const seen = new Set<string>();
  for (const c of task.chunks) {
    seen.add(c.id);
    const old = existingById.get(c.id);
    const applied = old?.transcriptApplied ?? legacyTranscriptApplied;
    await request(tx.objectStore(TASK_CHUNKS).put(chunkRecord(task.id, task.bookId, c, applied), chunkKey(task.id, c.id)));
  }
  for (const old of existing) if (!seen.has(old.chunkId)) await request(tx.objectStore(TASK_CHUNKS).delete(chunkKey(task.id, old.chunkId)));
}
async function getChunkRecordsForTaskInTx(tx: IDBTransaction, taskId: string): Promise<ChunkRecord[]> {
  const idx = tx.objectStore(TASK_CHUNKS).index('byTask');
  return request<ChunkRecord[]>(idx.getAll(IDBKeyRange.only(taskId)));
}
export async function listAsrTaskSummaries(owner: string, bookId?: string): Promise<AsrTaskSummary[]> {
  try {
    return await withTx(owner, [TASK_META], 'readonly', async (tx) => {
      const rows = await request<TaskMetaRecord[]>(tx.objectStore(TASK_META).getAll());
      return rows.map(summaryFromRecord)
        .filter((t) => !bookId || t.bookId === bookId)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    });
  } catch { return []; }
}
export async function listAsrTasks(owner: string, bookId?: string): Promise<AsrTask[]> {
  const summaries = await listAsrTaskSummaries(owner, bookId);
  const out: AsrTask[] = [];
  for (const s of summaries) {
    const task = await getAsrTask(owner, s.id);
    if (task) out.push(task);
  }
  return out;
}
export async function getAsrTaskSummary(owner: string, id: string): Promise<AsrTaskSummary | undefined> {
  try {
    return await withTx(owner, [TASK_META], 'readonly', async (tx) => {
      const rec = await request<TaskMetaRecord | undefined>(tx.objectStore(TASK_META).get(id));
      return rec ? summaryFromRecord(rec) : undefined;
    });
  } catch { return undefined; }
}
export async function getAsrTask(owner: string, id: string): Promise<AsrTask | undefined> {
  try {
    return await withTx(owner, [TASK_META, TASK_CHUNKS], 'readonly', async (tx) => {
      const rec = await request<TaskMetaRecord | undefined>(tx.objectStore(TASK_META).get(id));
      if (!rec) return undefined;
      const wrappers = await getChunkRecordsForTaskInTx(tx, id);
      const chunks = wrappers.map((w) => w.chunk).sort(compareAsrChunksForReading);
      return { ...rec.task, chunks };
    });
  } catch { return undefined; }
}
export async function saveAsrTask(owner: string, task: AsrTask, opts: Readonly<{ expectedRevision?: number; changedChunkIds?: readonly string[] }> = {}): Promise<void> {
  await withTx(owner, [TASK_META, TASK_CHUNKS], 'readwrite', async (tx) => {
    const existing = await request<TaskMetaRecord | undefined>(tx.objectStore(TASK_META).get(task.id));
    if (opts.expectedRevision !== undefined && existing?.task.revision !== opts.expectedRevision) throw Error('TASK_CONFLICT');
    if (existing && task.revision < existing.task.revision) throw Error('TASK_CONFLICT');
    const rec: TaskMetaRecord = { schemaVersion: 2, task: stripChunks(task), counts: countsOfChunks(task.chunks) };
    await request(tx.objectStore(TASK_META).put(rec, task.id));
    if (opts.changedChunkIds) {
      const wanted = new Set(opts.changedChunkIds);
      for (const c of task.chunks) {
        if (!wanted.has(c.id)) continue;
        const old = await request<ChunkRecord | undefined>(tx.objectStore(TASK_CHUNKS).get(chunkKey(task.id, c.id)));
        await request(tx.objectStore(TASK_CHUNKS).put(chunkRecord(task.id, task.bookId, c, old?.transcriptApplied ?? false), chunkKey(task.id, c.id)));
      }
      return;
    }
    const old = await getChunkRecordsForTaskInTx(tx, task.id);
    const oldById = new Map(old.map((r) => [r.chunkId, r]));
    const seen = new Set<string>();
    for (const c of task.chunks) {
      seen.add(c.id);
      await request(tx.objectStore(TASK_CHUNKS).put(chunkRecord(task.id, task.bookId, c, oldById.get(c.id)?.transcriptApplied ?? false), chunkKey(task.id, c.id)));
    }
    for (const r of old) if (!seen.has(r.chunkId)) await request(tx.objectStore(TASK_CHUNKS).delete(chunkKey(task.id, r.chunkId)));
  });
}
export async function deleteAsrTask(owner: string, id: string): Promise<void> {
  await withTx(owner, [TASK_META, TASK_CHUNKS], 'readwrite', async (tx) => {
    const old = await getChunkRecordsForTaskInTx(tx, id);
    await request(tx.objectStore(TASK_META).delete(id));
    for (const r of old) await request(tx.objectStore(TASK_CHUNKS).delete(chunkKey(id, r.chunkId)));
  });
}
/** Load only completed chunks of the requested book for cache/reuse checks (never other books). */
export async function listReusableAsrChunks(owner: string, bookId?: string): Promise<AsrChunk[]> {
  try {
    return await withTx(owner, [TASK_CHUNKS], 'readonly', async (tx) => {
      const store = tx.objectStore(TASK_CHUNKS);
      const rows: ChunkRecord[] = bookId
        ? await request<ChunkRecord[]>(store.index('byBook').getAll(IDBKeyRange.only(bookId)))
        : await request<ChunkRecord[]>(store.getAll());
      return rows.filter((r) => r.chunk.state === 'done' && Boolean(r.chunk.result)).map((r) => r.chunk).sort(compareAsrChunksForReading);
    });
  } catch { return []; }
}
export async function nextPendingAsrChunk(owner: string, taskId: string): Promise<AsrChunk | undefined> {
  try {
    return await withTx(owner, [TASK_CHUNKS], 'readonly', async (tx) => {
      const idx = tx.objectStore(TASK_CHUNKS).index('byTaskStateIndex');
      const rows = await request<ChunkRecord[]>(idx.getAll(IDBKeyRange.bound([taskId, 'pending', 0], [taskId, 'pending', Number.MAX_SAFE_INTEGER]), 1));
      return rows[0]?.chunk;
    });
  } catch { return undefined; }
}

/** Atomically claim one pending window for execution (CAS on pending state + execution token). */
export async function claimAsrChunk(
  owner: string,
  input: Readonly<{ taskId: string; chunkId: string; executionId: string; now: number }>,
): Promise<Result<Readonly<{ task: AsrTaskSummary; chunk: AsrChunk }>>> {
  if (!input.executionId) return fail('EXECUTION_ID_REQUIRED');
  try {
    return await withTx(owner, [TASK_META, TASK_CHUNKS], 'readwrite', async (tx) => {
      const meta = await request<TaskMetaRecord | undefined>(tx.objectStore(TASK_META).get(input.taskId));
      if (!meta) return fail('TASK_NOT_FOUND');
      if (['cancelled', 'complete', 'paused', 'waiting_authorization', 'waiting_budget', 'waiting_external', 'waiting_review'].includes(meta.task.state)) {
        return fail('INVALID_TASK_TRANSITION', meta.task.state);
      }
      const wrapper = await request<ChunkRecord | undefined>(tx.objectStore(TASK_CHUNKS).get(chunkKey(input.taskId, input.chunkId)));
      if (!wrapper) return fail('CHUNK_NOT_FOUND');
      const chunk = wrapper.chunk;
      if (chunk.state !== 'pending') return fail('CHUNK_NOT_PENDING', chunk.state);
      const newChunk: AsrChunk = {
        ...chunk, state: 'processing', attempts: chunk.attempts + 1, startedAt: input.now, executionId: input.executionId,
      };
      const counts: AsrTaskCounts = { ...meta.counts, pendingChunks: meta.counts.pendingChunks - 1, processingChunks: meta.counts.processingChunks + 1 };
      const { waitReason: _wait, errorCode: _err, ...baseTask } = meta.task;
      void _wait; void _err;
      const cleaned: Omit<AsrTask, 'chunks'> = {
        ...baseTask, state: 'processing', revision: meta.task.revision + 1, updatedAt: input.now,
      };
      const newMeta: TaskMetaRecord = { schemaVersion: 2, task: cleaned, counts };
      await request(tx.objectStore(TASK_CHUNKS).put({ ...wrapper, state: newChunk.state, chunk: newChunk }, chunkKey(input.taskId, newChunk.id)));
      await request(tx.objectStore(TASK_META).put(newMeta, input.taskId));
      return { ok: true, value: { task: summaryFromRecord(newMeta), chunk: newChunk } };
    });
  } catch (e) {
    return fail('ASR_STORE_ERROR', String(e instanceof Error ? e.message : e));
  }
}
export async function failAsrChunkAtomic(
  owner: string,
  input: Readonly<{ taskId: string; chunkId: string; executionId?: string; code: string; now: number }>,
): Promise<Result<Readonly<{ task: AsrTaskSummary; chunk: AsrChunk }>>> {
  try {
    return await withTx(owner, [TASK_META, TASK_CHUNKS], 'readwrite', async (tx) => {
      const meta = await request<TaskMetaRecord | undefined>(tx.objectStore(TASK_META).get(input.taskId));
      if (!meta) return fail('TASK_NOT_FOUND');
      const wrapper = await request<ChunkRecord | undefined>(tx.objectStore(TASK_CHUNKS).get(chunkKey(input.taskId, input.chunkId)));
      if (!wrapper) return fail('CHUNK_NOT_FOUND');
      const chunk = wrapper.chunk;
      if (input.executionId !== undefined && chunk.executionId !== input.executionId) return fail('STALE_EXECUTION');
      if (chunk.state !== 'processing' && chunk.state !== 'pending') return fail('CHUNK_STATE_INVALID', chunk.state);
      const { executionId: _ex, ...restChunk } = chunk; void _ex;
      const newChunk: AsrChunk = { ...restChunk, state: 'failed', errorCode: input.code };
      const counts: AsrTaskCounts = {
        ...meta.counts,
        processingChunks: meta.counts.processingChunks - (chunk.state === 'processing' ? 1 : 0),
        pendingChunks: meta.counts.pendingChunks - (chunk.state === 'pending' ? 1 : 0),
        failedChunks: meta.counts.failedChunks + 1,
      };
      const prev = meta.task.state;
      const state = deriveTaskState(meta, counts, prev);
      const newTask = replaceTaskMeta(meta.task, { state, errorCode: input.code, revision: meta.task.revision + 1, updatedAt: input.now });
      const newMeta: TaskMetaRecord = { schemaVersion: 2, task: newTask, counts };
      await request(tx.objectStore(TASK_CHUNKS).put({ ...wrapper, state: newChunk.state, chunk: newChunk }, chunkKey(input.taskId, newChunk.id)));
      await request(tx.objectStore(TASK_META).put(newMeta, input.taskId));
      return { ok: true, value: { task: summaryFromRecord(newMeta), chunk: newChunk } };
    });
  } catch (e) { return fail('ASR_STORE_ERROR', String(e instanceof Error ? e.message : e)); }
}
export async function requeueAsrChunkAtomic(
  owner: string,
  input: Readonly<{ taskId: string; chunkId: string; now: number; executionId?: string }>,
): Promise<Result<Readonly<{ task: AsrTaskSummary; chunk: AsrChunk }>>> {
  try {
    return await withTx(owner, [TASK_META, TASK_CHUNKS], 'readwrite', async (tx) => {
      const meta = await request<TaskMetaRecord | undefined>(tx.objectStore(TASK_META).get(input.taskId));
      if (!meta) return fail('TASK_NOT_FOUND');
      const wrapper = await request<ChunkRecord | undefined>(tx.objectStore(TASK_CHUNKS).get(chunkKey(input.taskId, input.chunkId)));
      if (!wrapper) return fail('CHUNK_NOT_FOUND');
      const chunk = wrapper.chunk;
      if (meta.task.state === 'cancelled' || chunk.state === 'cancelled') {
        return { ok: true, value: { task: summaryFromRecord(meta), chunk } };
      }
      if (input.executionId !== undefined && chunk.executionId !== undefined && chunk.executionId !== input.executionId) return fail('STALE_EXECUTION');
      if (chunk.state === 'done') return fail('CHUNK_STATE_INVALID', chunk.state);
      const { executionId: _ex, startedAt: _st, errorCode: _er, ...restChunk } = chunk; void _ex; void _st; void _er;
      const newChunk: AsrChunk = { ...restChunk, state: 'pending' };
      const wasProcessing = chunk.state === 'processing';
      const wasFailed = chunk.state === 'failed';
      const counts: AsrTaskCounts = {
        ...meta.counts,
        processingChunks: meta.counts.processingChunks - (wasProcessing ? 1 : 0),
        pendingChunks: meta.counts.pendingChunks + (chunk.state === 'pending' ? 0 : 1),
        failedChunks: meta.counts.failedChunks - (wasFailed ? 1 : 0),
      };
      const prev = meta.task.state;
      const preserved = ['cancelled', 'paused', 'waiting_authorization', 'waiting_budget', 'waiting_external', 'waiting_review'].includes(prev) ? prev : deriveTaskState(meta, counts, prev);
      const newTask = replaceTaskMeta(meta.task, { state: preserved, revision: meta.task.revision + 1, updatedAt: input.now });
      const newMeta: TaskMetaRecord = { schemaVersion: 2, task: newTask, counts };
      await request(tx.objectStore(TASK_CHUNKS).put({ ...wrapper, state: newChunk.state, chunk: newChunk }, chunkKey(input.taskId, newChunk.id)));
      await request(tx.objectStore(TASK_META).put(newMeta, input.taskId));
      return { ok: true, value: { task: summaryFromRecord(newMeta), chunk: newChunk } };
    });
  } catch (e) { return fail('ASR_STORE_ERROR', String(e instanceof Error ? e.message : e)); }
}
export async function setAsrTaskWaitingAtomic(
  owner: string,
  input: Readonly<{ taskId: string; reason: 'authorization' | 'budget' | 'external'; errorCode: string; now: number }>,
): Promise<Result<AsrTaskSummary>> {
  try {
    return await withTx(owner, [TASK_META], 'readwrite', async (tx) => {
      const meta = await request<TaskMetaRecord | undefined>(tx.objectStore(TASK_META).get(input.taskId));
      if (!meta) return fail('TASK_NOT_FOUND');
      const state: AsrTaskState = input.reason === 'authorization' ? 'waiting_authorization' : input.reason === 'budget' ? 'waiting_budget' : 'waiting_external';
      const newTask = replaceTaskMeta(meta.task, { state, waitReason: input.reason, errorCode: input.errorCode, revision: meta.task.revision + 1, updatedAt: input.now });
      const newMeta: TaskMetaRecord = { schemaVersion: 2, task: newTask, counts: meta.counts };
      await request(tx.objectStore(TASK_META).put(newMeta, input.taskId));
      return { ok: true, value: summaryFromRecord(newMeta) };
    });
  } catch (e) { return fail('ASR_STORE_ERROR', String(e instanceof Error ? e.message : e)); }
}

// ---------------------------------------------------------------------------
// Transcript storage (normalized segments + compact bounded undo)
// ---------------------------------------------------------------------------
function stripTranscript(doc: TranscriptDocument): { meta: TranscriptCoreMeta; segments: readonly TranscriptSegment[]; originalSegments: readonly TranscriptSegment[]; undoStack: readonly TranscriptUndoEntry[] } {
  const { segments, originalSegments, undoStack, ...meta } = doc;
  return { meta, segments, originalSegments, undoStack: undoStack ?? [] };
}
function transcriptMetaRecord(doc: TranscriptDocument): TranscriptMetaRecord {
  const s = stripTranscript(doc);
  return {
    schemaVersion: 2, meta: s.meta,
    counts: { segmentCount: s.segments.length, originalCount: s.originalSegments.length, undoCount: s.undoStack.length },
  };
}
function segmentWrapper(docId: string, seg: TranscriptSegment, index: number): StoredSegmentWrapper {
  return {
    docId, segmentId: seg.id, index,
    rangeOccurrence: seg.rangeOccurrence ?? seg.media[0]?.rangeOccurrence ?? -1,
    segment: seg,
  };
}
function originalWrapper(docId: string, seg: TranscriptSegment, index: number): StoredOriginalWrapper {
  return { docId, segmentId: seg.id, index, segment: seg };
}
async function writeTranscriptFullInTx(tx: IDBTransaction, doc: TranscriptDocument): Promise<void> {
  const s = stripTranscript(doc);
  await request(tx.objectStore(TRANSCRIPT_METAS).put(transcriptMetaRecord(doc), doc.id));
  const segStore = tx.objectStore(TRANSCRIPT_SEGMENTS);
  const oldSegs = await request<StoredSegmentWrapper[]>(segStore.index('byDoc').getAll(IDBKeyRange.only(doc.id)));
  for (const w of oldSegs) await request(segStore.delete(segKey(doc.id, w.segmentId)));
  s.segments.forEach((seg, i) => { void request(segStore.put(segmentWrapper(doc.id, seg, i), segKey(doc.id, seg.id))); });
  const origStore = tx.objectStore(TRANSCRIPT_ORIGINAL);
  const oldOrig = await request<StoredOriginalWrapper[]>(origStore.index('byDoc').getAll(IDBKeyRange.only(doc.id)));
  for (const w of oldOrig) await request(origStore.delete(origKey(doc.id, w.segmentId)));
  s.originalSegments.forEach((seg, i) => { void request(origStore.put(originalWrapper(doc.id, seg, i), origKey(doc.id, seg.id))); });
  const undoStore = tx.objectStore(TRANSCRIPT_UNDO);
  const oldUndo = await request<StoredUndoWrapper[]>(undoStore.index('byDoc').getAll(IDBKeyRange.only(doc.id)));
  for (const w of oldUndo) await request(undoStore.delete(undoKey(doc.id, w.seq)));
  s.undoStack.forEach((entry, seq) => { void request(undoStore.put({ docId: doc.id, seq, entry }, undoKey(doc.id, seq))); });
  // Ensure writes are queued before returning; callers await transaction completion.
  await request(segStore.count());
}
async function writeTranscriptMetaAndDiffInTx(tx: IDBTransaction, doc: TranscriptDocument): Promise<void> {
  const s = stripTranscript(doc);
  const segStore = tx.objectStore(TRANSCRIPT_SEGMENTS);
  const oldWrappers = await request<StoredSegmentWrapper[]>(segStore.index('byDoc').getAll(IDBKeyRange.only(doc.id)));
  const oldById = new Map(oldWrappers.map((w) => [w.segmentId, w]));
  const desiredIds = new Set<string>();
  for (let i = 0; i < s.segments.length; i++) {
    const seg = s.segments[i]!;
    desiredIds.add(seg.id);
    const w = segmentWrapper(doc.id, seg, i);
    const old = oldById.get(seg.id);
    if (!old || old.index !== i || old.rangeOccurrence !== w.rangeOccurrence || JSON.stringify(old.segment) !== JSON.stringify(seg)) {
      await request(segStore.put(w, segKey(doc.id, seg.id)));
    }
  }
  for (const old of oldWrappers) if (!desiredIds.has(old.segmentId)) await request(segStore.delete(segKey(doc.id, old.segmentId)));

  const origStore = tx.objectStore(TRANSCRIPT_ORIGINAL);
  const oldOrig = await request<StoredOriginalWrapper[]>(origStore.index('byDoc').getAll(IDBKeyRange.only(doc.id)));
  const oldOrigById = new Map(oldOrig.map((w) => [w.segmentId, w]));
  const desiredOrigIds = new Set<string>();
  for (let i = 0; i < s.originalSegments.length; i++) {
    const seg = s.originalSegments[i]!;
    desiredOrigIds.add(seg.id);
    const w = originalWrapper(doc.id, seg, i);
    const old = oldOrigById.get(seg.id);
    if (!old || old.index !== i || JSON.stringify(old.segment) !== JSON.stringify(seg)) {
      await request(origStore.put(w, origKey(doc.id, seg.id)));
    }
  }
  for (const old of oldOrig) if (!desiredOrigIds.has(old.segmentId)) await request(origStore.delete(origKey(doc.id, old.segmentId)));

  const undoStore = tx.objectStore(TRANSCRIPT_UNDO);
  const oldUndo = await request<StoredUndoWrapper[]>(undoStore.index('byDoc').getAll(IDBKeyRange.only(doc.id)));
  oldUndo.sort((a, b) => a.seq - b.seq);
  const existingEntries = oldUndo.map((w) => w.entry);
  const sameUndo = JSON.stringify(existingEntries) === JSON.stringify(s.undoStack);
  if (!sameUndo) {
    for (const w of oldUndo) await request(undoStore.delete(undoKey(doc.id, w.seq)));
    s.undoStack.forEach((entry, seq) => { void request(undoStore.put({ docId: doc.id, seq, entry }, undoKey(doc.id, seq))); });
    await request(undoStore.count());
  }
  await request(tx.objectStore(TRANSCRIPT_METAS).put(transcriptMetaRecord(doc), doc.id));
}

/** Append completed chunk segments atomically inside an existing transaction without full doc rewrite. */
async function appendCompletedChunkToTranscriptInTx(
  tx: IDBTransaction,
  taskMeta: TaskMetaRecord,
  chunk: AsrChunk,
  now: number,
): Promise<Readonly<{ changed: boolean; transcriptId: string; revision: number; segmentCount: number; originalCount: number }>> {
  const transcriptId = taskMeta.task.targetTranscriptId ?? transcriptIdForBook(taskMeta.task.bookId);
  const existing = await request<TranscriptMetaRecord | undefined>(tx.objectStore(TRANSCRIPT_METAS).get(transcriptId));
  const draft = createTranscriptFromAsr({
    id: `${transcriptId}:chunk:${chunk.id}`, bookId: taskMeta.task.bookId,
    ...(taskMeta.task.language !== undefined ? { language: taskMeta.task.language } : {}),
    chunks: [chunk], createdAt: now, service: taskMeta.task.service as AsrServiceBinding,
  });
  if (!existing) {
    const doc: TranscriptDocument = { ...draft, id: transcriptId, originalSegments: draft.segments.map((s) => ({ ...s })) };
    await writeTranscriptFullInTx(tx, doc);
    return { changed: true, transcriptId, revision: doc.revision, segmentCount: doc.segments.length, originalCount: doc.originalSegments.length };
  }
  const segStore = tx.objectStore(TRANSCRIPT_SEGMENTS);
  let wrappers: StoredSegmentWrapper[];
  if (chunk.rangeOccurrence !== undefined) {
    wrappers = await request<StoredSegmentWrapper[]>(segStore.index('byDocRange').getAll(IDBKeyRange.only([transcriptId, chunk.rangeOccurrence])));
  } else {
    wrappers = await request<StoredSegmentWrapper[]>(segStore.index('byDoc').getAll(IDBKeyRange.only(transcriptId)));
  }
  wrappers.sort((a, b) => a.index - b.index);
  const existingSegments = wrappers.map((w) => w.segment);
  const existingWrapperById = new Map(wrappers.map((w) => [w.segmentId, w]));
  const tempDoc: TranscriptDocument = {
    ...existing.meta,
    segments: existingSegments,
    originalSegments: [],
    undoStack: [],
  };
  const scope: AsrMediaRange = {
    assetId: chunk.assetId,
    ...(chunk.assetVersion !== undefined ? { assetVersion: chunk.assetVersion } : {}),
    startMs: chunk.coreStartMs, endMs: chunk.coreEndMs,
    ...(chunk.bookId !== undefined ? { bookId: chunk.bookId } : {}),
    ...(chunk.structureRevision !== undefined ? { structureRevision: chunk.structureRevision } : {}),
    ...(chunk.chapterId !== undefined ? { chapterId: chunk.chapterId } : {}),
    ...(chunk.chapterOrder !== undefined ? { chapterOrder: chunk.chapterOrder } : {}),
    ...(chunk.rangeId !== undefined ? { rangeId: chunk.rangeId } : {}),
    ...(chunk.rangeOccurrence !== undefined ? { rangeOccurrence: chunk.rangeOccurrence } : {}),
  };
  const applied = applyReRecognizedTranscript(tempDoc, draft.segments, scope, 'replace_pending_unconfirmed', now, { recordUndo: false });
  let nextSegments: readonly TranscriptSegment[];
  let nextSourceKind = existing.meta.sourceKind;
  if (applied.ok) {
    nextSegments = applied.value.segments;
    nextSourceKind = applied.value.sourceKind;
  } else {
    // Auto append must not lose an existing partial/cross segment: preserve old segments and keep candidates for review.
    const existingIds = new Set(existingSegments.map((s) => s.id));
    const safeCandidates = draft.segments.map((s) => {
      const id = existingIds.has(s.id) ? `${s.id}:auto-${chunk.id}` : s.id;
      return { ...s, id, reviewStatus: 'needs_review' as const, needsReview: true };
    });
    nextSegments = [...existingSegments, ...safeCandidates];
    nextSourceKind = 'mixed';
  }
  const nextById = new Map(nextSegments.map((s) => [s.id, s]));
  const removedIds = existingSegments.filter((s) => !nextById.has(s.id)).map((s) => s.id);
  let writeIndex = existing.counts.segmentCount;
  const changedSegments: TranscriptSegment[] = [];
  for (const seg of nextSegments) {
    const old = existingWrapperById.get(seg.id);
    if (!old) {
      const w = segmentWrapper(transcriptId, seg, writeIndex++);
      await request(segStore.put(w, segKey(transcriptId, seg.id)));
      changedSegments.push(seg);
    } else if (JSON.stringify(old.segment) !== JSON.stringify(seg)) {
      await request(segStore.put(segmentWrapper(transcriptId, seg, old.index), segKey(transcriptId, seg.id)));
      changedSegments.push(seg);
    }
  }
  for (const id of removedIds) await request(segStore.delete(segKey(transcriptId, id)));

  // Original recognized segments are append-only per chunk; never overwrite existing originals.
  const origStore = tx.objectStore(TRANSCRIPT_ORIGINAL);
  let appendedOriginal = 0;
  for (const seg of draft.originalSegments) {
    const k = origKey(transcriptId, seg.id);
    const has = await request<StoredOriginalWrapper | undefined>(origStore.get(k));
    if (!has) {
      await request(origStore.put(originalWrapper(transcriptId, seg, existing.counts.originalCount + appendedOriginal), k));
      appendedOriginal++;
    }
  }
  const segmentCount = existing.counts.segmentCount + nextSegments.filter((s) => !existingWrapperById.has(s.id)).length - removedIds.length;
  const meta: TranscriptCoreMeta = {
    ...existing.meta,
    revision: existing.meta.revision + 1,
    updatedAt: now,
    sourceKind: nextSourceKind,
  };
  const newRecord: TranscriptMetaRecord = {
    schemaVersion: 2, meta,
    counts: { segmentCount, originalCount: existing.counts.originalCount + appendedOriginal, undoCount: existing.counts.undoCount },
  };
  await request(tx.objectStore(TRANSCRIPT_METAS).put(newRecord, transcriptId));
  void changedSegments;
  return { changed: changedSegments.length > 0 || removedIds.length > 0 || appendedOriginal > 0, transcriptId, revision: meta.revision, segmentCount, originalCount: newRecord.counts.originalCount };
}

/** Atomically commit one completed window result + task state + transcript update in one IndexedDB transaction. */
export async function commitAsrChunkResult(
  owner: string,
  input: Readonly<{
    taskId: string; chunkId: string; executionId: string; result: AsrChunkResult; now: number;
    applyToTranscript?: boolean;
  }>,
): Promise<Result<Readonly<{ task: AsrTaskSummary; chunk: AsrChunk; transcript?: Readonly<{ id: string; revision: number; segmentCount: number; changed: boolean }> }>>> {
  try {
    return await withTx(owner, [TASK_META, TASK_CHUNKS, TRANSCRIPT_METAS, TRANSCRIPT_SEGMENTS, TRANSCRIPT_ORIGINAL, TRANSCRIPT_UNDO], 'readwrite', async (tx) => {
      const meta = await request<TaskMetaRecord | undefined>(tx.objectStore(TASK_META).get(input.taskId));
      if (!meta) return fail('TASK_NOT_FOUND');
      const wrapper = await request<ChunkRecord | undefined>(tx.objectStore(TASK_CHUNKS).get(chunkKey(input.taskId, input.chunkId)));
      if (!wrapper) return fail('CHUNK_NOT_FOUND');
      const chunk = wrapper.chunk;
      if (chunk.state !== 'processing' || chunk.executionId !== input.executionId) return fail('STALE_EXECUTION', `${chunk.state}:${String(chunk.executionId ?? '').slice(0, 12)}`);
      const { errorCode: _e, ...restChunk } = chunk; void _e;
      const newChunk: AsrChunk = {
        ...restChunk, state: 'done', result: input.result, completedAt: input.now,
        completedRange: { assetId: chunk.assetId, ...(chunk.assetVersion !== undefined ? { assetVersion: chunk.assetVersion } : {}), startMs: chunk.coreStartMs, endMs: chunk.coreEndMs },
      };
      const counts: AsrTaskCounts = {
        ...meta.counts,
        processingChunks: meta.counts.processingChunks - 1,
        doneChunks: meta.counts.doneChunks + 1,
      };
      const prevState = meta.task.state;
      const state = deriveTaskState(meta, counts, prevState);
      const { waitReason: _wait, errorCode: _err, completedAt: _comp, ...baseTask } = meta.task;
      void _wait; void _err; void _comp;
      const cleanedTask: Omit<AsrTask, 'chunks'> = {
        ...baseTask, state, revision: meta.task.revision + 1, updatedAt: input.now,
        ...(state === 'complete' ? { completedAt: input.now } : {}),
      };
      const newMeta: TaskMetaRecord = { schemaVersion: 2, task: cleanedTask, counts };
      let transcriptInfo: Readonly<{ id: string; revision: number; segmentCount: number; changed: boolean }> | undefined;
      let transcriptApplied = wrapper.transcriptApplied;
      const applyTranscript = input.applyToTranscript ?? (meta.task.purpose !== 'rerecognize');
      if (applyTranscript) {
        const appended = await appendCompletedChunkToTranscriptInTx(tx, newMeta, newChunk, input.now);
        transcriptInfo = { id: appended.transcriptId, revision: appended.revision, segmentCount: appended.segmentCount, changed: appended.changed };
        transcriptApplied = true;
      }
      await request(tx.objectStore(TASK_CHUNKS).put({ ...wrapper, state: newChunk.state, reuseKey: newChunk.reuseKey, transcriptApplied, chunk: newChunk }, chunkKey(input.taskId, newChunk.id)));
      await request(tx.objectStore(TASK_META).put(newMeta, input.taskId));
      return { ok: true, value: { task: summaryFromRecord(newMeta), chunk: newChunk, ...(transcriptInfo ? { transcript: transcriptInfo } : {}) } };
    });
  } catch (e) {
    return fail('ASR_STORE_ERROR', String(e instanceof Error ? e.message : e));
  }
}

/** Deterministic local recovery: rebuild missing transcript segments from already-saved chunk results (no model calls). */
export async function repairTranscriptsForTask(owner: string, taskId: string): Promise<Readonly<{ repairedChunks: number; transcriptRevisions: readonly number[] }>> {
  try {
    return await withTx(owner, [TASK_META, TASK_CHUNKS, TRANSCRIPT_METAS, TRANSCRIPT_SEGMENTS, TRANSCRIPT_ORIGINAL, TRANSCRIPT_UNDO], 'readwrite', async (tx) => {
      const meta = await request<TaskMetaRecord | undefined>(tx.objectStore(TASK_META).get(taskId));
      if (!meta || meta.task.purpose === 'rerecognize') return { repairedChunks: 0, transcriptRevisions: [] };
      const wrappers = await getChunkRecordsForTaskInTx(tx, taskId);
      const pendingRepair = wrappers.filter((w) => w.chunk.state === 'done' && w.chunk.result && !w.transcriptApplied)
        .map((w) => w.chunk).sort(compareAsrChunksForReading);
      const revisions: number[] = [];
      let repaired = 0;
      for (const chunk of pendingRepair) {
        const res = await appendCompletedChunkToTranscriptInTx(tx, meta, chunk, chunk.completedAt ?? Date.now());
        const w = await request<ChunkRecord | undefined>(tx.objectStore(TASK_CHUNKS).get(chunkKey(taskId, chunk.id)));
        if (w) await request(tx.objectStore(TASK_CHUNKS).put({ ...w, transcriptApplied: true }, chunkKey(taskId, chunk.id)));
        revisions.push(res.revision);
        if (res.changed) repaired++;
      }
      return { repairedChunks: repaired, transcriptRevisions: revisions };
    });
  } catch { return { repairedChunks: 0, transcriptRevisions: [] }; }
}

export async function listTranscriptMetas(owner: string, bookId?: string): Promise<TranscriptMetaSummary[]> {
  try {
    return await withTx(owner, [TRANSCRIPT_METAS], 'readonly', async (tx) => {
      const rows = await request<TranscriptMetaRecord[]>(tx.objectStore(TRANSCRIPT_METAS).getAll());
      return rows.map((r) => ({ ...r.meta, ...r.counts }))
        .filter((m) => !bookId || m.bookId === bookId)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    });
  } catch { return []; }
}
function mergeTranscriptMeta(r: TranscriptMetaRecord): TranscriptDocument {
  const { meta, counts: _c } = r; void _c;
  return { ...meta, segments: [], originalSegments: [], undoStack: [] };
}
export async function getTranscript(owner: string, id: string): Promise<TranscriptDocument | undefined> {
  try {
    return await withTx(owner, [TRANSCRIPT_METAS, TRANSCRIPT_SEGMENTS, TRANSCRIPT_ORIGINAL, TRANSCRIPT_UNDO], 'readonly', async (tx) => {
      const rec = await request<TranscriptMetaRecord | undefined>(tx.objectStore(TRANSCRIPT_METAS).get(id));
      if (!rec) return undefined;
      const segWrappers = await request<StoredSegmentWrapper[]>(tx.objectStore(TRANSCRIPT_SEGMENTS).index('byDoc').getAll(IDBKeyRange.only(id)));
      segWrappers.sort((a, b) => {
        const c = compareTranscriptSegmentsForDocument(a.segment, b.segment);
        return c !== 0 ? c : a.index - b.index;
      });
      const origWrappers = await request<StoredOriginalWrapper[]>(tx.objectStore(TRANSCRIPT_ORIGINAL).index('byDoc').getAll(IDBKeyRange.only(id)));
      origWrappers.sort((a, b) => {
        const c = compareTranscriptSegmentsForDocument(a.segment, b.segment);
        return c !== 0 ? c : a.index - b.index;
      });
      const undoWrappers = await request<StoredUndoWrapper[]>(tx.objectStore(TRANSCRIPT_UNDO).index('byDoc').getAll(IDBKeyRange.only(id)));
      undoWrappers.sort((a, b) => a.seq - b.seq);
      return {
        ...mergeTranscriptMeta(rec),
        segments: segWrappers.map((w) => w.segment),
        originalSegments: origWrappers.map((w) => w.segment),
        undoStack: undoWrappers.map((w) => w.entry),
      };
    });
  } catch { return undefined; }
}
export async function listTranscripts(owner: string, bookId?: string): Promise<TranscriptDocument[]> {
  const metas = await listTranscriptMetas(owner, bookId);
  const out: TranscriptDocument[] = [];
  for (const m of metas) {
    const doc = await getTranscript(owner, m.id);
    if (doc) out.push(doc);
  }
  return out;
}
/** CAS-protected transcript save: revisions must strictly increase, preventing stale UI overwrites of ASR commits. */
export async function saveTranscript(owner: string, doc: TranscriptDocument, opts: Readonly<{ expectedRevision?: number }> = {}): Promise<void> {
  await withTx(owner, [TRANSCRIPT_METAS, TRANSCRIPT_SEGMENTS, TRANSCRIPT_ORIGINAL, TRANSCRIPT_UNDO], 'readwrite', async (tx) => {
    const existing = await request<TranscriptMetaRecord | undefined>(tx.objectStore(TRANSCRIPT_METAS).get(doc.id));
    if (opts.expectedRevision !== undefined) {
      if ((existing?.meta.revision ?? 0) !== opts.expectedRevision) throw Error('TRANSCRIPT_CONFLICT');
    } else if (existing && doc.revision <= existing.meta.revision) {
      throw Error('TRANSCRIPT_CONFLICT');
    }
    await writeTranscriptMetaAndDiffInTx(tx, doc);
  });
}
export async function deleteTranscript(owner: string, id: string): Promise<void> {
  await withTx(owner, [TRANSCRIPT_METAS, TRANSCRIPT_SEGMENTS, TRANSCRIPT_ORIGINAL, TRANSCRIPT_UNDO], 'readwrite', async (tx) => {
    const segs = await request<StoredSegmentWrapper[]>(tx.objectStore(TRANSCRIPT_SEGMENTS).index('byDoc').getAll(IDBKeyRange.only(id)));
    for (const w of segs) await request(tx.objectStore(TRANSCRIPT_SEGMENTS).delete(segKey(id, w.segmentId)));
    const origs = await request<StoredOriginalWrapper[]>(tx.objectStore(TRANSCRIPT_ORIGINAL).index('byDoc').getAll(IDBKeyRange.only(id)));
    for (const w of origs) await request(tx.objectStore(TRANSCRIPT_ORIGINAL).delete(origKey(id, w.segmentId)));
    const undos = await request<StoredUndoWrapper[]>(tx.objectStore(TRANSCRIPT_UNDO).index('byDoc').getAll(IDBKeyRange.only(id)));
    for (const w of undos) await request(tx.objectStore(TRANSCRIPT_UNDO).delete(undoKey(id, w.seq)));
    await request(tx.objectStore(TRANSCRIPT_METAS).delete(id));
  });
}
/** Account deletion removes the isolated ASR task/transcript partition. */
export async function eraseAsrData(owner: string): Promise<void> {
  await new Promise<void>((ok, no) => {
    const r = indexedDB.deleteDatabase(dbName(owner));
    r.onsuccess = () => { migratedOwners.delete(owner); ok(); };
    r.onerror = () => no(r.error ?? Error('ASR_DB_DELETE_FAILED'));
    r.onblocked = () => no(Error('CLOSE_OTHER_TABS'));
  });
}
export function transcriptIdForBook(bookId: string): string {
  return `transcript-${bookId}`;
}
