import type { AsrTask, TranscriptDocument } from '@glottoflux/contracts';

const dbName = (owner: string) => 'GlottoFlux.asr.' + (owner || 'guest');
const STORES = ['tasks', 'transcripts'] as const;
type StoreName = (typeof STORES)[number];

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error ?? Error('ASR_DB_ERROR'));
  });
}
function open(owner: string): Promise<IDBDatabase> {
  if (owner.length > 512 || /[\u0000-\u001f\u007f]/.test(owner)) return Promise.reject(Error('INVALID_OWNER'));
  return new Promise((ok, no) => {
    const r = indexedDB.open(dbName(owner), 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      for (const n of STORES) if (!db.objectStoreNames.contains(n)) db.createObjectStore(n);
    };
    r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); ok(r.result); };
    r.onblocked = () => no(Error('ASR_DB_BLOCKED'));
    r.onerror = () => no(r.error ?? Error('ASR_DB_ERROR'));
  });
}
async function withTx<T>(owner: string, stores: readonly StoreName[], mode: IDBTransactionMode, fn: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  const db = await open(owner);
  try {
    const tx = db.transaction(stores as string[], mode);
    const done = new Promise<void>((ok, no) => {
      tx.oncomplete = () => ok();
      tx.onabort = () => no(tx.error ?? Error('ASR_TX_ABORT'));
      tx.onerror = () => no(tx.error ?? Error('ASR_TX_ERROR'));
    });
    try {
      const value = await fn(tx);
      await done;
      return value;
    } catch (e) {
      try { tx.abort(); } catch { /* closed */ }
      await done.catch(() => {});
      throw e;
    }
  } finally {
    db.close();
  }
}
export async function listAsrTasks(owner: string): Promise<AsrTask[]> {
  try {
    return await withTx(owner, ['tasks'], 'readonly', async (tx) => {
      const all = await request<AsrTask[]>(tx.objectStore('tasks').getAll());
      return all.sort((a, b) => b.updatedAt - a.updatedAt);
    });
  } catch { return []; }
}
export async function getAsrTask(owner: string, id: string): Promise<AsrTask | undefined> {
  try {
    return await withTx(owner, ['tasks'], 'readonly', (tx) => request<AsrTask | undefined>(tx.objectStore('tasks').get(id)));
  } catch { return undefined; }
}
export async function saveAsrTask(owner: string, task: AsrTask): Promise<void> {
  await withTx(owner, ['tasks'], 'readwrite', async (tx) => { await request(tx.objectStore('tasks').put(task, task.id)); });
}
export async function deleteAsrTask(owner: string, id: string): Promise<void> {
  await withTx(owner, ['tasks'], 'readwrite', async (tx) => { await request(tx.objectStore('tasks').delete(id)); });
}
export async function listTranscripts(owner: string, bookId?: string): Promise<TranscriptDocument[]> {
  try {
    return await withTx(owner, ['transcripts'], 'readonly', async (tx) => {
      const all = await request<TranscriptDocument[]>(tx.objectStore('transcripts').getAll());
      return all.filter((d) => !bookId || d.bookId === bookId).sort((a, b) => b.updatedAt - a.updatedAt);
    });
  } catch { return []; }
}
export async function getTranscript(owner: string, id: string): Promise<TranscriptDocument | undefined> {
  try {
    return await withTx(owner, ['transcripts'], 'readonly', (tx) => request<TranscriptDocument | undefined>(tx.objectStore('transcripts').get(id)));
  } catch { return undefined; }
}
export async function saveTranscript(owner: string, doc: TranscriptDocument): Promise<void> {
  await withTx(owner, ['transcripts'], 'readwrite', async (tx) => { await request(tx.objectStore('transcripts').put(doc, doc.id)); });
}
export async function deleteTranscript(owner: string, id: string): Promise<void> {
  await withTx(owner, ['transcripts'], 'readwrite', async (tx) => { await request(tx.objectStore('transcripts').delete(id)); });
}
/** Account deletion removes the isolated ASR task/transcript partition. */
export async function eraseAsrData(owner: string): Promise<void> {
  await new Promise<void>((ok, no) => {
    const r = indexedDB.deleteDatabase(dbName(owner));
    r.onsuccess = () => ok();
    r.onerror = () => no(r.error ?? Error('ASR_DB_DELETE_FAILED'));
    r.onblocked = () => no(Error('CLOSE_OTHER_TABS'));
  });
}
export function transcriptIdForBook(bookId: string): string {
  return `transcript-${bookId}`;
}
