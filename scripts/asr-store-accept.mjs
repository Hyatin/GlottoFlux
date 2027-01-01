/**
 * Phase II-4-R ASR-R06/R07 browser acceptance:
 * - atomic task+transcript completion, fault injection/quota/abort rollback, stale execution,
 *   cancel-vs-late-callback, manual-edit preservation/CAS, local repair recovery, account isolation,
 *   refresh/full browser restart persistence.
 * - actual IndexedDB write performance/logical size/physical estimate/cumulative serialized writes
 *   for 100 and 1000 windows, early-vs-late, cold/warm recovery, compact undo size.
 */
import { chromium } from '@playwright/test';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { startViteHarness } from './lib/vite-harness.mjs';
import { ResourceGuard, DEFAULT_SYSTEM_LIMITS } from './lib/resource-guard.mjs';
import { GuardStopError, evaluatePerfGuard, startIndependentGuardMonitor, guardFailureReport } from './lib/perf-guard.mjs';

const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp');
await mkdir(tmpRoot, { recursive: true });
process.env.TMPDIR = tmpRoot;
const work = await mkdtemp(resolve(tmpRoot, 'asr-store-'));
const profile = await mkdtemp(resolve(tmpRoot, 'asr-store-profile-'));
const out = resolve('docs/evidence/asr/phase-ii-4r'); await mkdir(out, { recursive: true });
const report = { startedAt: new Date().toISOString(), exitCode: null, browser: '', checks: [], faultInjection: {}, concurrency: {}, isolation: {}, persistence: {}, perf: {}, status: '', resourceGuard: { limits: DEFAULT_SYSTEM_LIMITS, checks: [], violations: [] } };
const guard = new ResourceGuard();
const guardChecks = [];
let independentGuard;
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 600) }); console.log('PASS', name, String(detail).slice(0, 300)); };
function guardCheckpoint(label, withDirect = true) {
  const mv = independentGuard?.violation() ?? null;
  if (mv) {
    report.resourceGuard.checks.push({ label, violation: mv, source: 'independent-worker' });
    guardChecks.push({ phase: label, violation: mv });
    throw new GuardStopError(mv, label);
  }
  if (withDirect) {
    const chk = guard.checkSystem(Date.now());
    report.resourceGuard.checks.push({ label, violation: chk.violation, memAvailableMb: chk.memAvailableMb, tempC: chk.tempC, diskFreeMb: chk.diskFreeMb, swapActivityPagesPer2s: chk.swapActivityPagesPer2s, swapActivityWindowMs: chk.swapActivityWindowMs, pageSizeBytes: chk.pageSizeBytes });
    guardChecks.push({ phase: label, violation: chk.violation });
    if (chk.violation) throw new GuardStopError(chk.violation, label);
  } else guardChecks.push({ phase: label, violation: null });
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const vite = await startViteHarness({ port: 4393 });
let context, page;
async function boot() {
  context = await chromium.launchPersistentContext(profile, { executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true, viewport: { width: 1280, height: 900 } });
  page = context.pages()[0] ?? await context.newPage();
  page.on('pageerror', (e) => console.log('pageerror', e.message));
  page.setDefaultTimeout(30000);
  await page.goto(vite.url + '/');
}
// Shared browser-side helpers injected into each evaluate via dynamic module import.
const storeHelpers = `
  const store = await import('/src/asr-store.ts');
  const service = { serviceId: 'svc-local', serviceVersion: 'v1', providerId: 'glottoflux-local-asr', connection: 'local', environment: 'user_local_service', modelId: 'tiny', modelVersion: '1', cost: { kind: 'free' } };
  const mkTask = (id, bookId, count, opts = {}) => ({
    schemaVersion: 1, id, bookId, language: 'en', selection: { kind: 'whole_book' },
    policy: { maxChunkMs: 1000, overlapMs: 0 }, service,
    state: 'queued',
    chunks: Array.from({ length: count }, (_, i) => ({
      id: \`\${id}-c\${i}\`, index: i, assetId: opts.assetId ?? \`asset-\${i % 7}\`, assetVersion: 'v1',
      bookId, chapterId: \`ch-\${i}\`, chapterOrder: i, rangeId: \`r-\${i}\`, rangeOccurrence: i, chunkOrder: 0,
      mediaStartMs: i * 1000, mediaEndMs: i * 1000 + 1000, coreStartMs: i * 1000, coreEndMs: i * 1000 + 1000,
      overlapMs: 0, chunkFingerprint: \`fp-\${i}\`, reuseKey: \`rk-\${id}-\${i}\`, state: 'pending', attempts: 0,
    })),
    createdAt: 1, updatedAt: 1, revision: 1, originalAssetIntact: true, semanticProgressEffect: 'none', purpose: 'transcribe', intent: 'reuse_existing', operationId: id,
  });
  const result = (i) => ({ transcript: \`窗口\${i}正文\`, segments: [{ startMs: 0, endMs: 900, text: \`窗口\${i}正文\` }], language: 'en', serviceId: 'svc-local', modelId: 'tiny' });
`;
async function evalInPage(fnBody, arg, pg = page) {
  return pg.evaluate(async ({ body, arg, helpers }) => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction('arg', helpers + '\nreturn (' + body + '\n);');
    return fn(arg);
  }, { body: fnBody, arg, helpers: storeHelpers });
}
try {
  independentGuard = await startIndependentGuardMonitor({ intervalMs: 500 });
  guardCheckpoint('start');
  await boot();
  report.browser = await page.evaluate(() => navigator.userAgent);

  // 0. Legacy v1 storage migration preserves existing tasks/transcripts.
  const legacy = await evalInPage(`(async () => {
    const openR = indexedDB.open('GlottoFlux.asr.legacy-owner', 1);
    await new Promise((ok, bad) => {
      openR.onupgradeneeded = () => { const db = openR.result; db.createObjectStore('tasks'); db.createObjectStore('transcripts'); };
      openR.onsuccess = () => ok(); openR.onerror = () => bad(openR.error);
    });
    const db = openR.result;
    const task = mkTask('legacy-task', 'legacy-book', 1);
    task.state = 'complete';
    task.chunks[0] = { ...task.chunks[0], state: 'done', attempts: 1, result: { transcript: '历史识别正文', segments: [{ startMs: 0, endMs: 900, text: '历史识别正文' }] }, completedRange: { assetId: task.chunks[0].assetId, startMs: 0, endMs: 1000 }, completedAt: 5 };
    const doc = { schemaVersion: 1, id: 'legacy-doc', bookId: 'legacy-book', language: 'zh', createdAt: 1, updatedAt: 2, revision: 2, sourceKind: 'asr_revision', segments: [{ id: 'old-seg', text: '历史识别正文（已校订）', media: [{ assetId: task.chunks[0].assetId, startMs: 0, endMs: 900 }], source: 'user_correction', provenance: { origin: 'user_correction', createdAt: 2 }, timingTrust: 'asr_inferred', timingGranularity: 'segment', reviewStatus: 'pending', userConfirmed: false, manualEdit: true }], originalSegments: [{ id: 'old-seg', text: '历史识别正文', media: [{ assetId: task.chunks[0].assetId, startMs: 0, endMs: 900 }], source: 'asr', provenance: { origin: 'asr', createdAt: 1 }, timingTrust: 'asr_inferred', timingGranularity: 'segment', reviewStatus: 'pending', userConfirmed: false, manualEdit: false }], undoStack: [{ label: 'legacy-snapshot', at: 2, segments: [] }], trustedAlignment: false, eligibleForSemanticProgress: false };
    await new Promise((ok, bad) => {
      const tx = db.transaction(['tasks', 'transcripts'], 'readwrite');
      tx.objectStore('tasks').put(task, task.id);
      tx.objectStore('transcripts').put(doc, doc.id);
      tx.oncomplete = () => ok(); tx.onerror = () => bad(tx.error);
    });
    db.close();
    const migratedTask = await store.getAsrTask('legacy-owner', 'legacy-task');
    const migratedDoc = await store.getTranscript('legacy-owner', 'legacy-doc');
    return { taskState: migratedTask.state, chunkText: migratedTask.chunks[0].result.transcript, segments: migratedDoc.segments.map((s) => s.text), originals: migratedDoc.originalSegments.map((s) => s.text), undo: migratedDoc.undoStack.length };
  })()`);
  assert.equal(legacy.taskState, 'complete');
  assert.equal(legacy.chunkText, '历史识别正文');
  assert.deepEqual(legacy.segments, ['历史识别正文（已校订）']);
  assert.deepEqual(legacy.originals, ['历史识别正文']);
  assert.equal(legacy.undo, 1);
  pass('R06/R07 legacy v1 tasks/transcripts DB migrates to normalized v2 storage without data loss', JSON.stringify(legacy));
  report.faultInjection.legacyMigration = legacy;

  // 1. Atomic task + transcript commit.
  const atomic = await evalInPage(`(async () => {
    const task = mkTask('atomic', 'book-atomic', 1);
    await store.saveAsrTask('guest', task);
    const claimed = await store.claimAsrChunk('guest', { taskId: task.id, chunkId: task.chunks[0].id, executionId: 'exec-atomic', now: 10 });
    if (!claimed.ok) throw Error('claim ' + JSON.stringify(claimed));
    const committed = await store.commitAsrChunkResult('guest', { taskId: task.id, chunkId: task.chunks[0].id, executionId: 'exec-atomic', result: result(0), now: 11, applyToTranscript: true });
    if (!committed.ok) throw Error('commit ' + JSON.stringify(committed));
    const t = await store.getAsrTask('guest', task.id);
    const doc = await store.getTranscript('guest', 'transcript-book-atomic');
    return { taskState: t.state, chunkState: t.chunks[0].state, chunkResult: t.chunks[0].result.transcript, docSegments: doc.segments.map((s) => s.text), originals: doc.originalSegments.length, revision: doc.revision, committed: committed.value.transcript };
  })()`);
  assert.equal(atomic.taskState, 'complete');
  assert.equal(atomic.chunkState, 'done');
  assert.deepEqual(atomic.docSegments, ['窗口0正文']);
  assert.equal(atomic.originals, 1);
  pass('R06 atomic completion commits window result, task state and transcript in one IndexedDB transaction', JSON.stringify(atomic));
  report.faultInjection.atomic = atomic;

  // 2. QuotaExceededError / AbortError injection inside transcript write rolls back entire transaction.
  const faults = await evalInPage(`(async () => {
    const out = {};
    for (const errName of ['QuotaExceededError', 'AbortError']) {
      const task = mkTask('fault-' + errName, 'book-fault-' + errName, 1);
      await store.saveAsrTask('guest', task);
      const ch = await store.claimAsrChunk('guest', { taskId: task.id, chunkId: task.chunks[0].id, executionId: 'exec-' + errName, now: 20 });
      if (!ch.ok) throw Error('claim');
      const origPut = IDBObjectStore.prototype.put;
      let blocked = 0;
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.name === 'transcriptSegments') { blocked++; throw new DOMException('injected ' + errName, errName); }
        return origPut.call(this, value, key);
      };
      let resultOutcome;
      try {
        resultOutcome = await store.commitAsrChunkResult('guest', { taskId: task.id, chunkId: task.chunks[0].id, executionId: 'exec-' + errName, result: result(0), now: 21, applyToTranscript: true });
      } finally { IDBObjectStore.prototype.put = origPut; }
      const afterFail = await store.getAsrTask('guest', task.id);
      const docAfterFail = await store.getTranscript('guest', 'transcript-book-fault-' + errName);
      // Retry after restoring IDB succeeds atomically.
      const retry = await store.commitAsrChunkResult('guest', { taskId: task.id, chunkId: task.chunks[0].id, executionId: 'exec-' + errName, result: result(0), now: 22, applyToTranscript: true });
      const afterRetry = await store.getAsrTask('guest', task.id);
      const docAfterRetry = await store.getTranscript('guest', 'transcript-book-fault-' + errName);
      out[errName] = {
        blocked, commitOk: resultOutcome.ok, commitError: resultOutcome.ok ? null : resultOutcome.error.code,
        chunkStateAfterFail: afterFail.chunks[0].state, taskStateAfterFail: afterFail.state, transcriptAfterFail: docAfterFail ? docAfterFail.segments.length : null,
        retryOk: retry.ok, chunkStateAfterRetry: afterRetry.chunks[0].state, taskStateAfterRetry: afterRetry.state, transcriptAfterRetry: docAfterRetry ? docAfterRetry.segments.map((s) => s.text) : [],
      };
    }
    return out;
  })()`);
  for (const name of ['QuotaExceededError', 'AbortError']) {
    const f = faults[name];
    assert(f.blocked >= 1 && f.commitOk === false);
    assert.equal(f.chunkStateAfterFail, 'processing');
    assert.equal(f.taskStateAfterFail, 'processing');
    assert.equal(f.transcriptAfterFail, null);
    assert.equal(f.retryOk, true);
    assert.equal(f.chunkStateAfterRetry, 'done');
    assert.deepEqual(f.transcriptAfterRetry, ['窗口0正文']);
  }
  pass('R06 injected QuotaExceededError/AbortError rolls back task+transcript atomically; retry commits both', JSON.stringify(faults));
  report.faultInjection.rollback = faults;

  // 3. Crash/window-saved-but-transcript-missing local repair reconstructs from saved result with no model call (store has no transport).
  const repair = await evalInPage(`(async () => {
    const task = mkTask('repair', 'book-repair', 2);
    await store.saveAsrTask('guest', task);
    for (let i = 0; i < 2; i++) {
      const ch = await store.claimAsrChunk('guest', { taskId: task.id, chunkId: task.chunks[i].id, executionId: 'exec-repair-' + i, now: 30 + i });
      if (!ch.ok) throw Error('claim ' + i);
      const c = await store.commitAsrChunkResult('guest', { taskId: task.id, chunkId: task.chunks[i].id, executionId: 'exec-repair-' + i, result: result(i), now: 40 + i, applyToTranscript: true });
      if (!c.ok) throw Error('commit ' + i);
    }
    const before = await store.getTranscript('guest', 'transcript-book-repair');
    // Simulate a legacy/corrupted state where task chunk results exist but transcript stores are missing.
    const db = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.asr.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    await new Promise((ok, bad) => {
      const tx = db.transaction(['transcriptMetas', 'transcriptSegments', 'transcriptOriginal', 'transcriptUndo'], 'readwrite');
      for (const s of ['transcriptMetas', 'transcriptSegments', 'transcriptOriginal', 'transcriptUndo']) tx.objectStore(s).clear();
      tx.oncomplete = () => ok(); tx.onerror = () => bad(tx.error);
    });
    // Mark chunks transcriptApplied=false like a legacy partial crash state.
    const chunks = await new Promise((ok) => { const r = db.transaction('taskChunks').objectStore('taskChunks').getAll(); r.onsuccess = () => ok(r.result.filter((x) => x.taskId === task.id)); });
    await new Promise((ok, bad) => {
      const tx = db.transaction('taskChunks', 'readwrite');
      for (const w of chunks) tx.objectStore('taskChunks').put({ ...w, transcriptApplied: false }, w.taskId + '\\u0000' + w.chunkId);
      tx.oncomplete = () => ok(); tx.onerror = () => bad(tx.error);
    });
    db.close();
    const missing = await store.getTranscript('guest', 'transcript-book-repair');
    const repaired1 = await store.repairTranscriptsForTask('guest', task.id);
    const after = await store.getTranscript('guest', 'transcript-book-repair');
    const repaired2 = await store.repairTranscriptsForTask('guest', task.id);
    return { beforeCount: before.segments.length, missing: missing ?? null, repaired1, afterSegments: after.segments.map((s) => s.text), afterOriginal: after.originalSegments.length, repaired2 };
  })()`);
  assert.equal(repair.beforeCount, 2);
  assert.equal(repair.missing, null);
  assert.equal(repair.repaired1.repairedChunks, 2);
  assert.deepEqual(repair.afterSegments, ['窗口0正文', '窗口1正文']);
  assert.equal(repair.afterOriginal, 2);
  assert.equal(repair.repaired2.repairedChunks, 0);
  pass('R06 missing transcript is deterministically rebuilt from locally retained done chunk results (no model call, idempotent)', JSON.stringify(repair));
  report.faultInjection.repair = repair;

  // 4. Concurrent claim/CAS: second execution cannot claim same window; stale/late results rejected; cancel wins over late callback.
  const concurrency = await evalInPage(`(async () => {
    const out = {};
    const task = mkTask('race', 'book-race', 1);
    await store.saveAsrTask('guest', task);
    const c1 = await store.claimAsrChunk('guest', { taskId: task.id, chunkId: task.chunks[0].id, executionId: 'tab-A', now: 50 });
    const c2 = await store.claimAsrChunk('guest', { taskId: task.id, chunkId: task.chunks[0].id, executionId: 'tab-B', now: 51 });
    const wrong = await store.commitAsrChunkResult('guest', { taskId: task.id, chunkId: task.chunks[0].id, executionId: 'tab-B', result: result(0), now: 52, applyToTranscript: true });
    out.secondClaim = c2.ok ? 'ok' : c2.error.code;
    out.wrongExecCommit = wrong.ok ? 'ok' : wrong.error.code;
    const good = await store.commitAsrChunkResult('guest', { taskId: task.id, chunkId: task.chunks[0].id, executionId: 'tab-A', result: result(0), now: 53, applyToTranscript: true });
    const repeat = await store.commitAsrChunkResult('guest', { taskId: task.id, chunkId: task.chunks[0].id, executionId: 'tab-A', result: result(0), now: 54, applyToTranscript: true });
    out.goodCommit = good.ok; out.repeatCommit = repeat.ok ? 'ok' : repeat.error.code;
    const doc1 = await store.getTranscript('guest', 'transcript-book-race');
    out.segmentsOnce = doc1.segments.length;

    // Cancel task while chunk processing; late result callback must not commit.
    const t2 = mkTask('cancel-race', 'book-cancel-race', 1);
    await store.saveAsrTask('guest', t2);
    await store.claimAsrChunk('guest', { taskId: t2.id, chunkId: t2.chunks[0].id, executionId: 'late', now: 60 });
    const latest = await store.getAsrTask('guest', t2.id);
    const cancelled = { ...latest, state: 'cancelled', cancelledAt: 61, revision: latest.revision + 1, updatedAt: 61, chunks: latest.chunks.map((c) => ({ ...c, state: 'cancelled' })) };
    await store.saveAsrTask('guest', cancelled);
    const late = await store.commitAsrChunkResult('guest', { taskId: t2.id, chunkId: t2.chunks[0].id, executionId: 'late', result: result(0), now: 62, applyToTranscript: true });
    const afterCancel = await store.getAsrTask('guest', t2.id);
    const docCancel = await store.getTranscript('guest', 'transcript-book-cancel-race');
    out.lateAfterCancel = late.ok ? 'ok' : late.error.code;
    out.cancelTaskState = afterCancel.state;
    out.cancelChunkState = afterCancel.chunks[0].state;
    out.cancelTranscript = docCancel ? docCancel.segments.length : null;
    return out;
  })()`);
  assert.equal(concurrency.secondClaim, 'CHUNK_NOT_PENDING');
  assert.equal(concurrency.wrongExecCommit, 'STALE_EXECUTION');
  assert.equal(concurrency.goodCommit, true);
  assert.equal(concurrency.repeatCommit, 'STALE_EXECUTION');
  assert.equal(concurrency.segmentsOnce, 1);
  assert.equal(concurrency.lateAfterCancel, 'STALE_EXECUTION');
  assert.equal(concurrency.cancelTaskState, 'cancelled');
  assert.equal(concurrency.cancelChunkState, 'cancelled');
  assert.equal(concurrency.cancelTranscript, null);
  pass('R06 concurrent claim CAS prevents duplicate execution; stale/late result after completion/cancel rejected', JSON.stringify(concurrency));
  report.concurrency = concurrency;

  // 5. Manual edit + ASR append concurrency: manual edit preserved; stale transcript save rejected.
  const manual = await evalInPage(`(async () => {
    const task = mkTask('manual-race', 'book-manual', 2);
    await store.saveAsrTask('guest', task);
    await store.claimAsrChunk('guest', { taskId: task.id, chunkId: task.chunks[0].id, executionId: 'm0', now: 70 });
    await store.commitAsrChunkResult('guest', { taskId: task.id, chunkId: task.chunks[0].id, executionId: 'm0', result: result(0), now: 71, applyToTranscript: true });
    const doc = await store.getTranscript('guest', 'transcript-book-manual');
    const staleCopy = doc;
    const editedSeg = { ...doc.segments[0], text: '人工修订保护正文', manualEdit: true, userConfirmed: true, reviewStatus: 'confirmed', source: 'user_correction', provenance: { ...doc.segments[0].provenance, origin: 'user_correction', createdAt: 72 } };
    const editedDoc = { ...doc, segments: [editedSeg, ...doc.segments.slice(1)], revision: doc.revision + 1, updatedAt: 72, undoStack: [{ label: 'edit-text', at: 72, index: 0, before: [doc.segments[0]], afterIds: [editedSeg.id] }] };
    await store.saveTranscript('guest', editedDoc);
    // ASR chunk 1 completion concurrently auto-appends; must apply against latest transcript and preserve manual edit.
    await store.claimAsrChunk('guest', { taskId: task.id, chunkId: task.chunks[1].id, executionId: 'm1', now: 73 });
    const c1 = await store.commitAsrChunkResult('guest', { taskId: task.id, chunkId: task.chunks[1].id, executionId: 'm1', result: result(1), now: 74, applyToTranscript: true });
    const after = await store.getTranscript('guest', 'transcript-book-manual');
    let staleSaveError = null;
    try { await store.saveTranscript('guest', { ...staleCopy, segments: [{ ...staleCopy.segments[0], text: 'stale overwrite' }], revision: staleCopy.revision + 1 }); } catch (e) { staleSaveError = String(e.message ?? e); }
    const finalDoc = await store.getTranscript('guest', 'transcript-book-manual');
    return { c1Ok: c1.ok, texts: after.segments.map((s) => s.text), manualPreserved: after.segments.some((s) => s.text === '人工修订保护正文' && s.userConfirmed && s.manualEdit), undoCount: after.undoStack.length, staleSaveError, finalTexts: finalDoc.segments.map((s) => s.text), revisions: [doc.revision, editedDoc.revision, after.revision] };
  })()`);
  assert.equal(manual.c1Ok, true);
  assert(manual.manualPreserved, JSON.stringify(manual));
  assert(manual.texts.includes('窗口1正文'));
  assert.equal(manual.undoCount, 1);
  assert.equal(manual.staleSaveError, 'TRANSCRIPT_CONFLICT');
  assert(manual.finalTexts.includes('人工修订保护正文'));
  pass('R06 manual edit + concurrent ASR append preserves protected edit; stale transcript CAS save rejected', JSON.stringify(manual));
  report.concurrency.manualAsr = manual;

  // 6. Account isolation/delete and summaries don't load bodies/chunks.
  const isolation = await evalInPage(`(async () => {
    const tGuest = mkTask('iso-guest', 'book-iso', 1);
    const tAcct = mkTask('iso-acct', 'book-iso', 1);
    await store.saveAsrTask('guest', tGuest);
    await store.saveAsrTask('acct-xyz', tAcct);
    await store.claimAsrChunk('acct-xyz', { taskId: tAcct.id, chunkId: tAcct.chunks[0].id, executionId: 'e-acct', now: 80 });
    await store.commitAsrChunkResult('acct-xyz', { taskId: tAcct.id, chunkId: tAcct.chunks[0].id, executionId: 'e-acct', result: result(0), now: 81, applyToTranscript: true });
    const guestTasks = await store.listAsrTaskSummaries('guest');
    const acctTasks = await store.listAsrTaskSummaries('acct-xyz');
    const guestHasChunksProp = guestTasks.some((t) => 'chunks' in t);
    const acctMetas = await store.listTranscriptMetas('acct-xyz');
    const acctMetaHasSegments = acctMetas.some((m) => 'segments' in m || 'originalSegments' in m);
    const guestDoc = await store.getTranscript('guest', 'transcript-book-iso');
    const acctDoc = await store.getTranscript('acct-xyz', 'transcript-book-iso');
    await store.eraseAsrData('acct-xyz');
    const afterDeleteAcct = await store.getTranscript('acct-xyz', 'transcript-book-iso');
    const afterDeleteGuest = await store.getTranscript('guest', 'transcript-book-manual');
    return { guestIds: guestTasks.map((t) => t.id), acctIds: acctTasks.map((t) => t.id), guestHasChunksProp, acctMetas: acctMetas.length, acctMetaHasSegments, guestDocSegs: guestDoc ? guestDoc.segments.length : null, acctDocSegs: acctDoc ? acctDoc.segments.length : null, afterDeleteAcct: afterDeleteAcct ?? null, afterDeleteGuestSegs: afterDeleteGuest ? afterDeleteGuest.segments.length : null };
  })()`);
  assert(isolation.guestIds.includes('iso-guest'));
  assert(!isolation.guestIds.includes('iso-acct'));
  assert.deepEqual(isolation.acctIds, ['iso-acct']);
  assert.equal(isolation.guestHasChunksProp, false);
  assert.equal(isolation.acctMetaHasSegments, false);
  assert.equal(isolation.acctDocSegs, 1);
  assert.equal(isolation.afterDeleteAcct, null);
  assert(isolation.afterDeleteGuestSegs >= 1);
  pass('R06/R07 account owner partitions isolated; account delete erases only its ASR DB; task/transcript list APIs omit chunks/bodies', JSON.stringify(isolation));
  report.isolation = isolation;

  // 6b. Real two-tab concurrent execution of the same window: only one claim/commit succeeds.
  const page2 = await context.newPage();
  page2.on('pageerror', (e) => console.log('page2error', e.message));
  await page2.goto(vite.url + '/');
  await evalInPage(`(async () => { const t = mkTask('two-tab', 'book-two-tab', 1); await store.saveAsrTask('guest', t); return true; })()`);
  const claimBodies = (tag) => `(async () => { const r = await store.claimAsrChunk('guest', { taskId: 'two-tab', chunkId: 'two-tab-c0', executionId: '${tag}', now: 90 }); return r.ok ? { ok: true, exec: '${tag}' } : { ok: false, code: r.error.code }; })()`;
  const [tabA, tabB] = await Promise.all([evalInPage(claimBodies('tab-A'), undefined, page), evalInPage(claimBodies('tab-B'), undefined, page2)]);
  const winner = tabA.ok ? 'tab-A' : tabB.ok ? 'tab-B' : null;
  assert(winner && ((tabA.ok && !tabB.ok) || (tabB.ok && !tabA.ok)), JSON.stringify({ tabA, tabB }));
  const loser = winner === 'tab-A' ? tabB : tabA;
  assert.equal(loser.code, 'CHUNK_NOT_PENDING');
  const commitRes = await evalInPage(`(async () => { const r = await store.commitAsrChunkResult('guest', { taskId: 'two-tab', chunkId: 'two-tab-c0', executionId: '${winner}', result: result(0), now: 91, applyToTranscript: true }); return { ok: r.ok, code: r.ok ? null : r.error.code }; })()`, undefined, page);
  assert.equal(commitRes.ok, true);
  const bothViews = await Promise.all([
    evalInPage(`(async () => { const t = await store.getAsrTask('guest', 'two-tab'); const d = await store.getTranscript('guest', 'transcript-book-two-tab'); return { state: t.state, chunk: t.chunks[0].state, segs: d.segments.length }; })()`, undefined, page),
    evalInPage(`(async () => { const t = await store.getAsrTask('guest', 'two-tab'); const d = await store.getTranscript('guest', 'transcript-book-two-tab'); return { state: t.state, chunk: t.chunks[0].state, segs: d.segments.length }; })()`, undefined, page2),
  ]);
  assert(bothViews.every((v) => v.state === 'complete' && v.chunk === 'done' && v.segs === 1), JSON.stringify(bothViews));
  await page2.close();
  pass('R06 real two-tab concurrent claim/commit: exactly one tab executes the window; duplicate claim rejected and both views observe atomic result', JSON.stringify({ tabA, tabB, winner, bothViews: bothViews[0] }));
  report.concurrency.twoTab = { tabA, tabB, winner, bothViews };

  // 7. Browser refresh + full browser restart persistence.
  await page.reload(); await page.waitForLoadState('domcontentloaded');
  const afterReload = await evalInPage(`(async () => { const d = await store.getTranscript('guest', 'transcript-book-manual'); const t = await store.getAsrTask('guest', 'manual-race'); return { texts: d.segments.map((s) => s.text), state: t.state, undo: d.undoStack.length }; })()`);
  assert(afterReload.texts.includes('人工修订保护正文'));
  assert.equal(afterReload.state, 'complete');
  await context.close(); context = undefined;
  await boot();
  const afterRestart = await evalInPage(`(async () => { const t0 = performance.now(); const d = await store.getTranscript('guest', 'transcript-book-manual'); const t1 = performance.now(); const task = await store.getAsrTask('guest', 'manual-race'); const t2 = performance.now(); return { texts: d.segments.map((s) => s.text), state: task.state, undo: d.undoStack.length, coldTranscriptMs: Number((t1 - t0).toFixed(2)), coldTaskMs: Number((t2 - t1).toFixed(2)) }; })()`);
  assert(afterRestart.texts.includes('人工修订保护正文'));
  assert.equal(afterRestart.state, 'complete');
  pass('R06/R07 refresh and full Chromium restart recover persisted task/transcript/edit/undo state', JSON.stringify({ afterReload, afterRestart }));
  report.persistence.refreshRestart = { afterReload, afterRestart };

  // 8. R07 browser performance for 100 and 1000 windows with actual IndexedDB writes.
  guardCheckpoint('before-perf', true);
  const perf = await evalInPage(`(async () => {
    const out = {};
    const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return Number(s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))].toFixed(3)); };
    const origPut = IDBObjectStore.prototype.put;
    let writeStats = { calls: 0, bytes: 0, byStore: {} };
    const resetStats = () => { writeStats = { calls: 0, bytes: 0, byStore: {} }; };
    IDBObjectStore.prototype.put = function (value, key) {
      try {
        const json = typeof value === 'string' ? value : JSON.stringify(value);
        const bytes = json ? new TextEncoder().encode(json).length : 0;
        writeStats.calls++; writeStats.bytes += bytes;
        const st = this.name; const rec = writeStats.byStore[st] ?? (writeStats.byStore[st] = { calls: 0, bytes: 0 });
        rec.calls++; rec.bytes += bytes;
      } catch { /* ignore */ }
      return origPut.call(this, value, key);
    };
    const logicalSize = async (owner, taskId, transcriptId) => {
      const db = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.asr.' + owner); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
      const all = (s) => new Promise((ok) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => ok([]); });
      const tmeta = await all('taskSummaries'); const tchunks = await all('taskChunks'); const tmetas = await all('transcriptMetas'); const segs = await all('transcriptSegments'); const origs = await all('transcriptOriginal'); const undos = await all('transcriptUndo');
      db.close();
      const taskChunks = tchunks.filter((x) => x.taskId === taskId); const metas = tmetas.filter((x) => x.meta.id === transcriptId);
      const segRows = segs.filter((x) => x.docId === transcriptId); const orgRows = origs.filter((x) => x.docId === transcriptId); const undoRows = undos.filter((x) => x.docId === transcriptId);
      const bytesOf = (v) => new TextEncoder().encode(JSON.stringify(v)).length;
      return {
        taskChunkCount: taskChunks.length,
        taskSummaryBytes: bytesOf(tmeta.filter((x) => x.task.id === taskId)),
        taskChunkBytes: taskChunks.reduce((n, x) => n + bytesOf(x), 0),
        transcriptMetaBytes: metas.reduce((n, x) => n + bytesOf(x), 0),
        transcriptSegmentCount: segRows.length,
        transcriptSegmentBytes: segRows.reduce((n, x) => n + bytesOf(x), 0),
        transcriptOriginalCount: orgRows.length,
        transcriptOriginalBytes: orgRows.reduce((n, x) => n + bytesOf(x), 0),
        transcriptUndoCount: undoRows.length,
        transcriptUndoBytes: undoRows.reduce((n, x) => n + bytesOf(x), 0),
      };
    };
    const est = async () => (await navigator.storage.estimate()).usage ?? 0;
    try {
      for (const count of [100, 1000]) {
        const owner = 'perf-' + count;
        const task = mkTask('perf-task-' + count, 'perf-book-' + count, count);
        await store.listAsrTaskSummaries(owner); // initialize normalized stores for fresh owner DB
        const logicalBefore = await logicalSize(owner, task.id, 'transcript-perf-book-' + count);
        const usageBefore = await est();
        resetStats();
        const t0 = performance.now();
        await store.saveAsrTask(owner, task);
        const createAndSaveMs = Number((performance.now() - t0).toFixed(2));
        const initialWrite = { ...writeStats, byStore: Object.fromEntries(Object.entries(writeStats.byStore).map(([k, v]) => [k, { ...v }])) };
        resetStats();
        const times = [];
        const phaseStart = performance.now();
        let taskFinished;
        for (let i = 0; i < count; i++) {
          const w0 = performance.now();
          const c = await store.claimAsrChunk(owner, { taskId: task.id, chunkId: task.chunks[i].id, executionId: 'perf-exec-' + i, now: 1000 + i * 2 });
          if (!c.ok) throw Error('claim ' + i + ' ' + JSON.stringify(c));
          const r = await store.commitAsrChunkResult(owner, { taskId: task.id, chunkId: task.chunks[i].id, executionId: 'perf-exec-' + i, result: result(i), now: 1001 + i * 2, applyToTranscript: true });
          if (!r.ok) throw Error('commit ' + i + ' ' + JSON.stringify(r));
          times.push(Number((performance.now() - w0).toFixed(3)));
          if (i === count - 1) taskFinished = r.value.task.state;
        }
        const updatesTotalMs = Number((performance.now() - phaseStart).toFixed(2));
        const updateWrites = { ...writeStats, byStore: Object.fromEntries(Object.entries(writeStats.byStore).map(([k, v]) => [k, { ...v }])) };
        const logicalAfter = await logicalSize(owner, task.id, 'transcript-perf-book-' + count);
        const usageAfter = await est();
        const doc = await store.getTranscript(owner, 'transcript-perf-book-' + count);
        const metaSummaries = await store.listAsrTaskSummaries(owner);
        const reusable = await store.listReusableAsrChunks(owner, 'perf-book-' + count);
        const early = times.slice(0, Math.max(1, Math.floor(count * 0.1)));
        const late = times.slice(-Math.max(1, Math.floor(count * 0.1)));
        const avg = (a) => Number((a.reduce((x, y) => x + y, 0) / Math.max(1, a.length)).toFixed(3));
        const warmT0 = performance.now(); const warmDoc = await store.getTranscript(owner, 'transcript-perf-book-' + count); const warmTranscriptMs = Number((performance.now() - warmT0).toFixed(2));
        const warmT1 = performance.now(); const warmTask = await store.getAsrTask(owner, task.id); const warmTaskMs = Number((performance.now() - warmT1).toFixed(2));
        out[count] = {
          windows: count, createAndSaveMs, initialWrite, updatesTotalMs,
          perWindowUpdateMs: { p50: pct(times, 0.5), p95: pct(times, 0.95), max: Math.max(...times), avg: avg(times) },
          earlyAvgMs: avg(early), lateAvgMs: avg(late),
          updateWrites, cumulativeSerializedWriteBytes: initialWrite.bytes + updateWrites.bytes,
          logicalBefore, logicalAfter,
          physicalStorageEstimateBefore: usageBefore, physicalStorageEstimateAfter: usageAfter, physicalDeltaBytes: usageAfter - usageBefore,
          finalTaskState: taskFinished, transcriptSegments: doc.segments.length, transcriptRevision: doc.revision,
          undoStackEntries: doc.undoStack ? doc.undoStack.length : 0,
          summaryCount: metaSummaries.length, summariesHaveChunks: metaSummaries.some((x) => 'chunks' in x),
          reusableChunksForBook: reusable.length,
          warmTranscriptMs, warmTaskMs,
          warmSegmentCount: warmDoc.segments.length, warmTaskChunks: warmTask.chunks.length,
        };
        if (taskFinished !== 'complete' || doc.segments.length !== count) throw Error('perf correctness ' + count + ' ' + taskFinished + ' ' + doc.segments.length);
        if (out[count].undoStackEntries !== 0) throw Error('auto append must not add undo entries');
      }
      // Undo history after 20 human edits on the 1000-window transcript must be compact/bounded.
      const doc = await store.getTranscript('perf-1000', 'transcript-perf-book-1000');
      let cur = doc;
      for (let i = 0; i < 25; i++) {
        const idx = i % Math.min(20, cur.segments.length);
        const old = cur.segments[idx];
        const updated = { ...old, text: '人工修订' + i, manualEdit: true, source: 'user_correction', reviewStatus: 'pending' };
        const entry = { label: 'edit-text', at: 5000 + i, index: idx, before: [old], afterIds: [updated.id] };
        const undoStack = [...(cur.undoStack ?? []), entry].slice(-20);
        cur = { ...cur, segments: cur.segments.map((s, j) => j === idx ? updated : s), revision: cur.revision + 1, updatedAt: 5000 + i, undoStack };
        await store.saveTranscript('perf-1000', cur);
      }
      const undoSize = await logicalSize('perf-1000', 'perf-task-1000', 'transcript-perf-book-1000');
      const loaded = await store.getTranscript('perf-1000', 'transcript-perf-book-1000');
      out.undoHistory = { entries: loaded.undoStack ? loaded.undoStack.length : 0, bytes: undoSize.transcriptUndoBytes, entryHasFullSnapshot: (loaded.undoStack ?? []).some((e) => Array.isArray(e.segments) && e.segments.length > 1), afterHumanEditsSegmentCount: loaded.segments.length, transcriptRevision: loaded.revision };
      return out;
    } finally {
      IDBObjectStore.prototype.put = origPut;
    }
  })()`);
  report.perf = perf;
  guardCheckpoint('after-perf', false);
  for (const count of ['100', '1000']) {
    const p = perf[count];
    assert.equal(p.finalTaskState, 'complete');
    assert.equal(p.transcriptSegments, Number(count));
    assert.equal(p.undoStackEntries, 0);
    assert.equal(p.summariesHaveChunks, false);
    assert.equal(p.reusableChunksForBook, Number(count));
    // Each window should write only bounded records, not rewrite the full 1000-chunk task/transcript.
    assert(p.updateWrites.calls <= Number(count) * 10, JSON.stringify(p.updateWrites.byStore));
    assert(p.updateWrites.bytes / Number(count) < 12000, `avg write bytes/window too high: ${p.updateWrites.bytes / Number(count)}`);
    assert(p.updateWrites.bytes < 30000 * Number(count), `cumulative window writes look like full-task rewriting: ${p.updateWrites.bytes}`);
    assert(p.perWindowUpdateMs.p95 < 500, JSON.stringify(p.perWindowUpdateMs));
    pass(`R07 ${count}-window actual IndexedDB update perf/storage measured`, `p50=${p.perWindowUpdateMs.p50}ms p95=${p.perWindowUpdateMs.p95}ms early=${p.earlyAvgMs}ms late=${p.lateAvgMs}ms logical=${JSON.stringify(p.logicalAfter)} writeBytes/window=${(p.updateWrites.bytes / Number(count)).toFixed(1)} physicalDelta=${p.physicalDeltaBytes}B`);
  }
  assert.equal(perf.undoHistory.entries, 20);
  assert.equal(perf.undoHistory.entryHasFullSnapshot, false);
  assert(perf.undoHistory.bytes <= 512 * 1024, String(perf.undoHistory.bytes));
  pass('R07 20 human-edit undo history stays compact/bounded and auto ASR append uses zero undo entries', JSON.stringify(perf.undoHistory));

  // 9. Cold and warm recovery measurements after full browser restart for the 1000-window transcript.
  await context.close(); context = undefined;
  await boot();
  const recovery = await evalInPage(`(async () => {
    const t0 = performance.now(); const doc = await store.getTranscript('perf-1000', 'transcript-perf-book-1000'); const t1 = performance.now();
    const task = await store.getAsrTask('perf-1000', 'perf-task-1000'); const t2 = performance.now();
    const warmDoc = await store.getTranscript('perf-1000', 'transcript-perf-book-1000'); const t3 = performance.now();
    const warmTask = await store.getAsrTask('perf-1000', 'perf-task-1000'); const t4 = performance.now();
    const summaries = await store.listAsrTaskSummaries('perf-1000', 'perf-book-1000'); const t5 = performance.now();
    return { coldTranscriptMs: Number((t1 - t0).toFixed(2)), coldTaskMs: Number((t2 - t1).toFixed(2)), warmTranscriptMs: Number((t3 - t2).toFixed(2)), warmTaskMs: Number((t4 - t3).toFixed(2)), summariesMs: Number((t5 - t4).toFixed(2)), segments: doc.segments.length, taskChunks: task.chunks.length, summaryChunkCount: summaries[0]?.chunkCount };
  })()`);
  report.persistence.recovery = recovery;
  assert.equal(recovery.segments, 1000);
  assert.equal(recovery.taskChunks, 1000);
  assert.equal(recovery.summaryChunkCount, 1000);
  pass('R07 cold/warm recovery from IndexedDB after full browser restart (1000 windows) measured', JSON.stringify(recovery));

  // Node and browser memory summary.
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const heap = await cdp.send('Runtime.getHeapUsage');
  report.memory = { nodeRssMb: Number((process.memoryUsage().rss / 1048576).toFixed(1)), browserJsHeapUsedMb: Number((heap.usedSize / 1048576).toFixed(2)), browserJsHeapTotalMb: Number((heap.totalSize / 1048576).toFixed(2)) };
  await sleepMs(800);
  guardCheckpoint('final', true);
  const guardOutcome = evaluatePerfGuard(guardChecks);
  report.resourceGuard.violations = guardOutcome.violations;
  report.exitCode = guardOutcome.exitCode;
  if (guardOutcome.exitCode !== 0) throw new GuardStopError(guardOutcome.violations[0].violation, guardOutcome.violations[0].phase);
  report.status = 'PASS';
  await writeFile(resolve(out, 'store-consistency-results.json'), JSON.stringify(report, null, 2));
  console.log('ASR STORE ACCEPT PASS', JSON.stringify({ checks: report.checks.length, memory: report.memory }));
} catch (e) {
  const guardStop = e instanceof GuardStopError;
  report.status = guardStop ? 'guard_stopped' : 'FAILED'; report.exitCode = guardStop ? 2 : 1;
  report.error = String(e?.stack ?? e).slice(0, 3000);
  if (guardStop) { report.resourceGuard.violations = evaluatePerfGuard(guardChecks).violations; report.resourceGuard.failure = guardFailureReport(e.phase, e.violation); }
  console.error('ASR STORE ACCEPT', report.status, e);
  process.exitCode = report.exitCode;
  await writeFile(resolve(out, 'store-consistency-results.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await independentGuard?.stop().catch(() => {});
  await context?.close().catch(() => {});
  await vite.stop().catch(() => {});
  await rm(profile, { recursive: true, force: true }).catch(() => {});
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
