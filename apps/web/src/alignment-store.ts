/**
 * Phase II-5A local alignment persistence: works, editions, revisions, compact undo and resumable tasks.
 * Stores anchors/metadata only (never duplicates full source text).
 */
import type {
  AlignmentEdition, AlignmentGroup, AlignmentRevision, AlignmentTask, AlignmentWork, Result, SemanticAnchor,
} from '@glottoflux/contracts';
import type { AlignmentEngineOutput } from '@glottoflux/application';

const dbName = (owner: string) => 'GlottoFlux.alignment.' + (owner || 'guest');
const DB_VERSION = 1;
const STORES = ['works', 'editions', 'heads', 'revisions', 'tasks', 'meta'] as const;
type StoreName = (typeof STORES)[number];
const undoLimit = 20;
const undoBytesLimit = 512 * 1024;
function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error ?? Error('ALIGNMENT_DB_ERROR')); });
}
function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((ok, no) => { tx.oncomplete = () => ok(); tx.onabort = () => no(tx.error ?? Error('ALIGNMENT_TX_ABORT')); tx.onerror = () => no(tx.error ?? Error('ALIGNMENT_TX_ERROR')); });
}
function fail(code: string, detail?: string): { ok: false; error: { code: string; detail?: string } } { return { ok: false, error: { code, ...(detail !== undefined ? { detail } : {}) } }; }
function openDb(owner: string): Promise<IDBDatabase> {
  if (owner.length > 512 || /[\u0000-\u001f\u007f]/.test(owner)) return Promise.reject(Error('INVALID_OWNER'));
  return new Promise((ok, no) => {
    const r = indexedDB.open(dbName(owner), DB_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('works')) db.createObjectStore('works', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('editions')) {
        const s = db.createObjectStore('editions', { keyPath: 'id' });
        s.createIndex('byWork', 'workId');
      }
      if (!db.objectStoreNames.contains('heads')) db.createObjectStore('heads');
      if (!db.objectStoreNames.contains('revisions')) {
        const s = db.createObjectStore('revisions', { keyPath: 'id' });
        s.createIndex('byPair', ['workId', 'leftEditionId', 'rightEditionId', 'revision']);
      }
      if (!db.objectStoreNames.contains('tasks')) {
        const s = db.createObjectStore('tasks', { keyPath: 'id' });
        s.createIndex('byPair', ['workId', 'leftEditionId', 'rightEditionId']);
      }
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); ok(r.result); };
    r.onblocked = () => no(Error('ALIGNMENT_DB_BLOCKED'));
    r.onerror = () => no(r.error ?? Error('ALIGNMENT_DB_ERROR'));
  });
}
async function withTx<T>(owner: string, stores: readonly StoreName[], mode: IDBTransactionMode, fn: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  const db = await openDb(owner);
  try {
    const tx = db.transaction(stores as unknown as string[], mode);
    const done = txDone(tx);
    let value: T;
    try { value = await fn(tx); } catch (e) { try { tx.abort(); } catch { /* ignore */ } await done.catch(() => {}); throw e; }
    await done; return value;
  } finally { db.close(); }
}
const pairKey = (workId: string, left: string, right: string) => `${workId}\u0000${left}\u0000${right}`;
function hash(s: string): string { let a = 0x811c9dc5, b = 0x01000193; for (let i = 0; i < s.length; i++) { const x = s.charCodeAt(i); a = Math.imul(a ^ x, 0x01000193) >>> 0; b = Math.imul(b + x, 0x85ebca6b) >>> 0; } return [a, b].map((n) => n.toString(16).padStart(8, '0')).join(''); }
function anchorKey(ids: readonly string[]): string { return ids.join(','); }
function groupKey(g: AlignmentGroup): string { return `${anchorKey(g.left.map((a) => a.id))}|${anchorKey(g.right.map((a) => a.id))}`; }
function withUndo(rev: AlignmentRevision, label: string, before: readonly AlignmentGroup[], after: readonly AlignmentGroup[], now: number): AlignmentRevision {
  const stack = [...(rev.undoStack ?? []), { label, at: now, before: before.map((g) => ({ ...g })), after: after.map((g) => ({ ...g })) }];
  const bytes = (arr: typeof stack) => new TextEncoder().encode(JSON.stringify(arr)).length;
  while (stack.length > undoLimit || bytes(stack) > undoBytesLimit) { if (stack.length === 1) break; stack.shift(); }
  return { ...rev, undoStack: stack };
}
export async function ensureAlignmentWork(owner: string, workId: string, title?: string, now = Date.now()): Promise<AlignmentWork> {
  return withTx(owner, ['works'], 'readwrite', async (tx) => {
    const store = tx.objectStore('works');
    const existing = await request(store.get(workId)) as AlignmentWork | undefined;
    if (existing) return existing;
    const work: AlignmentWork = { schemaVersion: 1, id: workId, ...(title ? { title } : {}), createdAt: now, updatedAt: now, revision: 1 };
    store.put(work); return work;
  });
}
export async function saveAlignmentEdition(owner: string, edition: AlignmentEdition): Promise<Result<AlignmentEdition>> {
  return withTx(owner, ['editions', 'works'], 'readwrite', async (tx) => {
    const work = await request(tx.objectStore('works').get(edition.workId)) as AlignmentWork | undefined;
    if (!work) return fail('ALIGNMENT_WORK_NOT_FOUND', edition.workId);
    const existing = await request(tx.objectStore('editions').get(edition.id)) as AlignmentEdition | undefined;
    const next: AlignmentEdition = { ...edition, updatedAt: edition.updatedAt || Date.now() };
    tx.objectStore('editions').put(next);
    if (!existing) tx.objectStore('works').put({ ...work, updatedAt: Date.now(), revision: work.revision + 1 });
    return { ok: true, value: next };
  });
}
export async function getAlignmentEdition(owner: string, id: string): Promise<AlignmentEdition | undefined> {
  return withTx(owner, ['editions'], 'readonly', async (tx) => request(tx.objectStore('editions').get(id)) as Promise<AlignmentEdition | undefined>);
}
export async function listAlignmentEditions(owner: string, workId: string): Promise<AlignmentEdition[]> {
  return withTx(owner, ['editions'], 'readonly', async (tx) => {
    const rows = await request(tx.objectStore('editions').index('byWork').getAll(workId)) as AlignmentEdition[];
    return rows.sort((a, b) => a.createdAt - b.createdAt);
  });
}
export async function saveAlignmentRevision(
  owner: string, revision: AlignmentRevision, opts: Readonly<{ expectedRevision?: number }> = {},
): Promise<Result<AlignmentRevision>> {
  return withTx(owner, ['heads', 'revisions', 'meta'], 'readwrite', async (tx) => {
    const key = pairKey(revision.workId, revision.leftEditionId, revision.rightEditionId);
    const head = await request(tx.objectStore('heads').get(key)) as { revisionId: string; revision: number } | undefined;
    const currentRevision = head?.revision ?? 0;
    if (opts.expectedRevision !== undefined && currentRevision !== opts.expectedRevision) return fail('ALIGNMENT_REVISION_CONFLICT', `${currentRevision}!=${opts.expectedRevision}`);
    const nextNumber = currentRevision + 1;
    const next: AlignmentRevision = { ...revision, revision: nextNumber, updatedAt: revision.updatedAt || Date.now() };
    tx.objectStore('revisions').put(next);
    tx.objectStore('heads').put({ revisionId: next.id, revision: nextNumber, updatedAt: next.updatedAt }, key);
    return { ok: true, value: next };
  });
}
export async function getCurrentAlignmentRevision(owner: string, workId: string, leftEditionId: string, rightEditionId: string): Promise<AlignmentRevision | undefined> {
  return withTx(owner, ['heads', 'revisions'], 'readonly', async (tx) => {
    const head = await request(tx.objectStore('heads').get(pairKey(workId, leftEditionId, rightEditionId))) as { revisionId: string; revision: number } | undefined;
    if (!head) return undefined;
    return request(tx.objectStore('revisions').get(head.revisionId)) as Promise<AlignmentRevision | undefined>;
  });
}
export async function getAlignmentRevision(owner: string, revisionId: string): Promise<AlignmentRevision | undefined> {
  return withTx(owner, ['revisions'], 'readonly', async (tx) => request(tx.objectStore('revisions').get(revisionId)) as Promise<AlignmentRevision | undefined>);
}
export async function listAlignmentRevisions(owner: string, workId: string, leftEditionId: string, rightEditionId: string): Promise<AlignmentRevision[]> {
  return withTx(owner, ['revisions'], 'readonly', async (tx) => {
    const rows = await request(tx.objectStore('revisions').index('byPair').getAll(IDBKeyRange.bound([workId, leftEditionId, rightEditionId, 0], [workId, leftEditionId, rightEditionId, Number.MAX_SAFE_INTEGER]))) as AlignmentRevision[];
    return rows.sort((a, b) => b.revision - a.revision);
  });
}
export function mergeProtectedAlignmentGroups(existing: AlignmentRevision | undefined, computed: readonly AlignmentGroup[], now: number): AlignmentGroup[] {
  if (!existing) return [...computed];
  const out: AlignmentGroup[] = computed.map((g) => ({ ...g, updatedAt: now }));
  const byKey = new Map(out.map((g, i) => [groupKey(g), i]));
  for (const old of existing.groups) {
    if (!old.userConfirmed && !old.protected) continue;
    const key = groupKey(old);
    const existingIdx = byKey.get(key);
    if (existingIdx !== undefined) {
      out[existingIdx] = { ...out[existingIdx]!, state: old.state, userConfirmed: true, protected: old.protected === true, ...(old.protected ? { protected: true } : {}), evidence: [...out[existingIdx]!.evidence, { kind: 'protected_confirmed', score: 1 }] };
    } else if (existing.leftSourceRevision === existing.rightSourceRevision) {
      out.push({ ...old, state: old.state, userConfirmed: true, protected: true, updatedAt: now });
    }
  }
  return out;
}
export async function createAlignmentRevisionFromEngine(
  owner: string,
  input: Readonly<{ id: string; workId: string; leftEditionId: string; rightEditionId: string; leftSourceRevision: number; rightSourceRevision: number; engine: AlignmentEngineOutput; now?: number; expectedRevision?: number; warnings?: readonly string[] }>,
): Promise<Result<AlignmentRevision>> {
  const now = input.now ?? Date.now();
  return withTx<Result<AlignmentRevision>>(owner, ['heads', 'revisions'], 'readonly', async (tx) => {
    const head = await request(tx.objectStore('heads').get(pairKey(input.workId, input.leftEditionId, input.rightEditionId))) as { revisionId: string } | undefined;
    const existing = head ? await request(tx.objectStore('revisions').get(head.revisionId)) as AlignmentRevision | undefined : undefined;
    const groups = mergeProtectedAlignmentGroups(existing, input.engine.groups as unknown as AlignmentGroup[], now);
    const revision: AlignmentRevision = {
      schemaVersion: 1, id: input.id, workId: input.workId, leftEditionId: input.leftEditionId, rightEditionId: input.rightEditionId,
      revision: 1, algorithmVersion: input.engine.algorithmVersion, leftSourceRevision: input.leftSourceRevision, rightSourceRevision: input.rightSourceRevision,
      createdAt: now, updatedAt: now, chapters: input.engine.chapters as AlignmentRevision['chapters'], groups,
      unmatchedLeftAnchors: input.engine.unmatchedLeftAnchors, unmatchedRightAnchors: input.engine.unmatchedRightAnchors,
      ...(input.engine.localRanges ? { localRanges: input.engine.localRanges } : {}),
      undoStack: [], warnings: [...input.engine.warnings, ...(input.warnings ?? [])],
      stats: {
        leftChapters: input.engine.stats.leftChapters, rightChapters: input.engine.stats.rightChapters, matchedChapters: input.engine.stats.matchedChapters,
        leftSentences: input.engine.stats.leftSentences, rightSentences: input.engine.stats.rightSentences, groups: groups.length,
        confirmedGroups: groups.filter((g) => g.userConfirmed).length,
        needsReviewGroups: groups.filter((g) => g.state === 'needs_review').length,
        inferredGroups: groups.filter((g) => g.state === 'inferred').length,
        unmatchedLeft: input.engine.unmatchedLeftAnchors.length, unmatchedRight: input.engine.unmatchedRightAnchors.length,
      },
    };
    return { ok: true as const, value: revision };
  }).then(async (r): Promise<Result<AlignmentRevision>> => {
    if (!r.ok) return r;
    return saveAlignmentRevision(owner, r.value, input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {});
  });
}
async function mutateAlignmentRevision(
  owner: string, revisionId: string, expectedRevision: number, now: number,
  mutator: (rev: AlignmentRevision) => Result<{ rev: AlignmentRevision; changed: boolean }>,
): Promise<Result<AlignmentRevision>> {
  return withTx(owner, ['heads', 'revisions'], 'readwrite', async (tx) => {
    const rev = await request(tx.objectStore('revisions').get(revisionId)) as AlignmentRevision | undefined;
    if (!rev) return fail('ALIGNMENT_REVISION_NOT_FOUND', revisionId);
    if (rev.revision !== expectedRevision) return fail('ALIGNMENT_REVISION_CONFLICT', `${rev.revision}!=${expectedRevision}`);
    const key = pairKey(rev.workId, rev.leftEditionId, rev.rightEditionId);
    const head = await request(tx.objectStore('heads').get(key)) as { revisionId: string; revision: number } | undefined;
    if (!head || head.revisionId !== revisionId) return fail('ALIGNMENT_REVISION_NOT_CURRENT');
    const r = mutator(rev);
    if (!r.ok) return r;
    const next = { ...r.value.rev, revision: rev.revision + 1, updatedAt: now };
    tx.objectStore('revisions').put(next);
    tx.objectStore('heads').put({ revisionId: next.id, revision: next.revision, updatedAt: now }, key);
    return { ok: true, value: next };
  });
}
function stateCounts(groups: readonly AlignmentGroup[]) {
  return { groups: groups.length, confirmedGroups: groups.filter((g) => g.userConfirmed).length, needsReviewGroups: groups.filter((g) => g.state === 'needs_review').length, inferredGroups: groups.filter((g) => g.state === 'inferred').length };
}
export async function confirmAlignmentGroups(owner: string, revisionId: string, groupIds: readonly string[], expectedRevision: number, now = Date.now()): Promise<Result<AlignmentRevision>> {
  return mutateAlignmentRevision(owner, revisionId, expectedRevision, now, (rev) => {
    if (!groupIds.length) return fail('EMPTY_ALIGNMENT_SELECTION');
    const wanted = new Set(groupIds);
    const found = rev.groups.filter((g) => wanted.has(g.id));
    if (found.length !== wanted.size) return fail('ALIGNMENT_GROUP_NOT_FOUND');
    if (found.some((g) => g.left.length === 0 && g.right.length === 0)) return fail('INVALID_ALIGNMENT_GROUP');
    const before = rev.groups;
    const groups = rev.groups.map((g) => wanted.has(g.id) ? { ...g, state: 'user_confirmed' as const, userConfirmed: true, updatedAt: now } : g);
    const changed = JSON.stringify(before) !== JSON.stringify(groups);
    if (!changed) return { ok: true, value: { rev, changed: false } };
    const next = { ...rev, groups, ...(rev.stats ? { stats: { ...rev.stats, ...stateCounts(groups) } } : {}) };
    return { ok: true, value: { rev: withUndo(next, 'confirm-alignment-groups', before, groups, now), changed: true } };
  });
}
export async function linkAlignmentAnchors(
  owner: string, revisionId: string, leftAnchorIds: readonly string[], rightAnchorIds: readonly string[], expectedRevision: number,
  now = Date.now(), opts: Readonly<{ confirm?: boolean; note?: string }> = {},
): Promise<Result<AlignmentRevision>> {
  if (!leftAnchorIds.length && !rightAnchorIds.length) return fail('EMPTY_ALIGNMENT_SELECTION');
  return mutateAlignmentRevision(owner, revisionId, expectedRevision, now, (rev) => {
    const leftSet = new Set(leftAnchorIds), rightSet = new Set(rightAnchorIds);
    const allLeft = [...rev.groups.flatMap((g) => g.left), ...rev.unmatchedLeftAnchors];
    const allRight = [...rev.groups.flatMap((g) => g.right), ...rev.unmatchedRightAnchors];
    const left = [...new Map(allLeft.filter((a) => leftSet.has(a.id)).map((a) => [a.id, a])).values()];
    const right = [...new Map(allRight.filter((a) => rightSet.has(a.id)).map((a) => [a.id, a])).values()];
    if (left.length !== leftSet.size || right.length !== rightSet.size) return fail('ALIGNMENT_ANCHOR_NOT_FOUND');
    const overlapping = rev.groups.filter((g) => g.protected && (g.left.some((a) => leftSet.has(a.id)) || g.right.some((a) => rightSet.has(a.id))));
    if (overlapping.length) return fail('PROTECTED_ALIGNMENT_CONFLICT', overlapping.map((g) => g.id).join(','));
    const before = rev.groups;
    const remaining = rev.groups.filter((g) => !g.left.some((a) => leftSet.has(a.id)) && !g.right.some((a) => rightSet.has(a.id)));
    const sortedLeft = [...left].sort((a, b) => a.ordinal - b.ordinal);
    const sortedRight = [...right].sort((a, b) => a.ordinal - b.ordinal);
    const confirmed = opts.confirm === true;
    const group: AlignmentGroup = {
      id: 'ag-' + hash(JSON.stringify(['manual', sortedLeft.map((a) => a.id), sortedRight.map((a) => a.id), now])),
      left: sortedLeft, right: sortedRight,
      state: confirmed ? 'user_confirmed' : 'needs_review',
      score: 1, evidence: [{ kind: 'manual_anchor', score: 1 }], userConfirmed: confirmed, manual: true,
      ...(opts.note ? { note: opts.note } : {}), updatedAt: now,
    };
    const groups = [...remaining, group];
    const next = { ...rev, groups, ...(rev.stats ? { stats: { ...rev.stats, ...stateCounts(groups) } } : {}) };
    return { ok: true, value: { rev: withUndo(next, 'link-alignment-anchors', before, groups, now), changed: true } };
  });
}
export async function unlinkAlignmentGroup(owner: string, revisionId: string, groupId: string, expectedRevision: number, now = Date.now()): Promise<Result<AlignmentRevision>> {
  return mutateAlignmentRevision(owner, revisionId, expectedRevision, now, (rev) => {
    const target = rev.groups.find((g) => g.id === groupId);
    if (!target) return fail('ALIGNMENT_GROUP_NOT_FOUND', groupId);
    const before = rev.groups;
    const groups = rev.groups.filter((g) => g.id !== groupId);
    const unmatchedLeftAnchors = [...new Map([...rev.unmatchedLeftAnchors, ...target.left].map((a) => [a.id, a])).values()];
    const unmatchedRightAnchors = [...new Map([...rev.unmatchedRightAnchors, ...target.right].map((a) => [a.id, a])).values()];
    const next = { ...rev, groups, unmatchedLeftAnchors, unmatchedRightAnchors, ...(rev.stats ? { stats: { ...rev.stats, ...stateCounts(groups), unmatchedLeft: unmatchedLeftAnchors.length, unmatchedRight: unmatchedRightAnchors.length } } : {}) };
    return { ok: true, value: { rev: withUndo(next, 'unlink-alignment-group', before, groups, now), changed: true } };
  });
}
export async function splitAlignmentGroup(owner: string, revisionId: string, groupId: string, leftSplitIndex: number, rightSplitIndex: number, expectedRevision: number, now = Date.now()): Promise<Result<AlignmentRevision>> {
  return mutateAlignmentRevision(owner, revisionId, expectedRevision, now, (rev) => {
    const target = rev.groups.find((g) => g.id === groupId);
    if (!target) return fail('ALIGNMENT_GROUP_NOT_FOUND', groupId);
    if (leftSplitIndex <= 0 || rightSplitIndex <= 0) return fail('INVALID_ALIGNMENT_SPLIT');
    if (leftSplitIndex >= target.left.length && rightSplitIndex >= target.right.length) return fail('INVALID_ALIGNMENT_SPLIT');
    const l1 = target.left.slice(0, leftSplitIndex), l2 = target.left.slice(leftSplitIndex);
    const r1 = target.right.slice(0, rightSplitIndex), r2 = target.right.slice(rightSplitIndex);
    if ((!l1.length && !r1.length) || (!l2.length && !r2.length)) return fail('INVALID_ALIGNMENT_SPLIT');
    const keepConfirmed = target.userConfirmed;
    const makeGroup = (l: readonly SemanticAnchor[], r: readonly SemanticAnchor[], suffix: string): AlignmentGroup => ({
      id: 'ag-' + hash(JSON.stringify(['split', target.id, suffix, l.map((a) => a.id), r.map((a) => a.id), now])),
      left: l, right: r, state: keepConfirmed ? 'user_confirmed' : target.state, score: target.score,
      evidence: [...target.evidence, { kind: 'manual_anchor', score: 1 }], userConfirmed: keepConfirmed,
      manual: true, ...(keepConfirmed ? { protected: true } : {}), updatedAt: now,
    });
    const before = rev.groups;
    const groups = [...rev.groups.filter((g) => g.id !== groupId), makeGroup(l1, r1, 'a'), makeGroup(l2, r2, 'b')].sort((a, b) => (a.left[0]?.ordinal ?? Number.MAX_SAFE_INTEGER) - (b.left[0]?.ordinal ?? Number.MAX_SAFE_INTEGER));
    const next = { ...rev, groups, ...(rev.stats ? { stats: { ...rev.stats, ...stateCounts(groups) } } : {}) };
    return { ok: true, value: { rev: withUndo(next, 'split-alignment-group', before, groups, now), changed: true } };
  });
}
export async function mergeAlignmentGroups(owner: string, revisionId: string, groupIds: readonly string[], expectedRevision: number, now = Date.now()): Promise<Result<AlignmentRevision>> {
  if (groupIds.length < 2) return fail('ALIGNMENT_MERGE_REQUIRES_TWO');
  return mutateAlignmentRevision(owner, revisionId, expectedRevision, now, (rev) => {
    const wanted = new Set(groupIds);
    const targets = rev.groups.filter((g) => wanted.has(g.id));
    if (targets.length !== wanted.size) return fail('ALIGNMENT_GROUP_NOT_FOUND');
    const left = [...new Map(targets.flatMap((g) => g.left).map((a) => [a.id, a])).values()].sort((a, b) => a.ordinal - b.ordinal);
    const right = [...new Map(targets.flatMap((g) => g.right).map((a) => [a.id, a])).values()].sort((a, b) => a.ordinal - b.ordinal);
    if (!left.length && !right.length) return fail('EMPTY_ALIGNMENT_SELECTION');
    const confirmed = targets.every((g) => g.userConfirmed);
    const before = rev.groups;
    const merged: AlignmentGroup = {
      id: 'ag-' + hash(JSON.stringify(['merge', groupIds, left.map((a) => a.id), right.map((a) => a.id), now])),
      left, right, state: confirmed ? 'user_confirmed' : 'needs_review', score: Math.min(...targets.map((g) => g.score)),
      evidence: [{ kind: 'manual_anchor', score: 1 }], userConfirmed: confirmed, manual: true,
      ...(confirmed ? { protected: true } : {}), updatedAt: now,
    };
    const groups = [...rev.groups.filter((g) => !wanted.has(g.id)), merged];
    const next = { ...rev, groups, ...(rev.stats ? { stats: { ...rev.stats, ...stateCounts(groups) } } : {}) };
    return { ok: true, value: { rev: withUndo(next, 'merge-alignment-groups', before, groups, now), changed: true } };
  });
}
export async function undoAlignmentEdit(owner: string, revisionId: string, expectedRevision: number, now = Date.now()): Promise<Result<AlignmentRevision>> {
  return mutateAlignmentRevision(owner, revisionId, expectedRevision, now, (rev) => {
    const stack = rev.undoStack ?? [];
    if (!stack.length) return fail('NOTHING_TO_UNDO');
    const last = stack[stack.length - 1]!;
    const groups = last.before.map((g) => ({ ...g }));
    const next: AlignmentRevision = {
      ...rev, groups, undoStack: stack.slice(0, -1),
      ...(rev.stats ? { stats: { ...rev.stats, ...stateCounts(groups) } } : {}),
    };
    return { ok: true, value: { rev: next, changed: true } };
  });
}
export async function markAlignmentRevisionsStaleForSource(owner: string, editionId: string, newSourceRevision: number, now = Date.now()): Promise<number> {
  return withTx(owner, ['heads', 'revisions'], 'readwrite', async (tx) => {
    const all = await request(tx.objectStore('revisions').getAll()) as AlignmentRevision[];
    let count = 0;
    for (const rev of all) {
      if (rev.leftEditionId !== editionId && rev.rightEditionId !== editionId) continue;
      const oldRev = rev.leftEditionId === editionId ? rev.leftSourceRevision : rev.rightSourceRevision;
      if (oldRev === newSourceRevision) continue;
      const next: AlignmentRevision = { ...rev, staleReason: 'source_changed', updatedAt: now, revision: rev.revision + 1 };
      tx.objectStore('revisions').put(next);
      const key = pairKey(next.workId, next.leftEditionId, next.rightEditionId);
      const head = await request(tx.objectStore('heads').get(key)) as { revisionId: string } | undefined;
      if (head?.revisionId === rev.id) tx.objectStore('heads').put({ revisionId: next.id, revision: next.revision, updatedAt: now }, key);
      count++;
    }
    return count;
  });
}
export async function saveAlignmentTask(owner: string, task: AlignmentTask): Promise<void> {
  await withTx(owner, ['tasks'], 'readwrite', async (tx) => { tx.objectStore('tasks').put(task); });
}
export async function getAlignmentTask(owner: string, id: string): Promise<AlignmentTask | undefined> {
  return withTx(owner, ['tasks'], 'readonly', async (tx) => request(tx.objectStore('tasks').get(id)) as Promise<AlignmentTask | undefined>);
}
export async function listAlignmentTasks(owner: string, workId: string, leftEditionId: string, rightEditionId: string): Promise<AlignmentTask[]> {
  return withTx(owner, ['tasks'], 'readonly', async (tx) => {
    const rows = await request(tx.objectStore('tasks').index('byPair').getAll([workId, leftEditionId, rightEditionId])) as AlignmentTask[];
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  });
}
export async function eraseAlignmentData(owner: string): Promise<void> {
  try {
    await withTx(owner, [...STORES], 'readwrite', async (tx) => { for (const s of STORES) tx.objectStore(s).clear(); });
  } catch { /* ignore missing db */ }
  await new Promise<void>((ok) => {
    const req = indexedDB.deleteDatabase(dbName(owner));
    const timer = setTimeout(() => ok(), 1200);
    req.onsuccess = () => { clearTimeout(timer); ok(); };
    req.onblocked = () => { clearTimeout(timer); ok(); };
    req.onerror = () => { clearTimeout(timer); ok(); };
  });
}
