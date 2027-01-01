import { writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createAsrTask, nextRunnableAsrChunks, beginAsrChunk, completeAsrChunk, cancelAsrTask, pauseAsrTask, estimateAsrTaskCost } from '@glottoflux/application';
import { ResourceGuard, PAGE_SIZE_BYTES, DEFAULT_SYSTEM_LIMITS, topProcessDiagnostics } from './lib/resource-guard.mjs';
import { GuardStopError, evaluatePerfGuard, startIndependentGuardMonitor, guardFailureReport } from './lib/perf-guard.mjs';

const out = resolve('docs/evidence/asr'); await mkdir(out, { recursive: true });
const guard = new ResourceGuard();
const independent = await startIndependentGuardMonitor({ intervalMs: 500 });
const startedAtMs = Date.now();
const report = {
  startedAt: new Date().toISOString(), node: process.version,
  status: 'running', exitCode: null,
  functionalResults: { cases: [], allCompleted: false },
  resourceGuard: {
    pageSizeBytes: PAGE_SIZE_BYTES,
    limits: { ...DEFAULT_SYSTEM_LIMITS, processGuard: 'node driver RSS included in resource-guard module' },
    checks: [], violations: [], independentWorker: true,
    topProcessesAtFailure: null,
  },
};
const checks = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function recordCheck(label, chk, monitorViolation) {
  const violation = monitorViolation ?? chk?.violation ?? null;
  const row = {
    label, at: new Date().toISOString(),
    violation,
    ...(chk ? {
      memAvailableMb: Number(chk.memAvailableMb.toFixed(1)), tempC: chk.tempC,
      diskFreeMb: chk.diskFreeMb, swapUsedPages: chk.swapUsedPages,
      swapUsedDeltaPages: chk.swapUsedDeltaPages,
      swapActivityPagesPer2s: chk.swapActivityPagesPer2s,
      swapActivityRawDeltaPages: chk.swapActivityRawDeltaPages,
      swapActivityWindowMs: chk.swapActivityWindowMs,
    } : { source: 'independent-worker' }),
  };
  checks.push(row); report.resourceGuard.checks.push(row);
  if (violation) throw new GuardStopError(violation, label);
}
function guardCheckpoint(label, withDirect = true) {
  const mv = independent.violation();
  if (mv) recordCheck(label, null, mv);
  else if (withDirect) recordCheck(label, guard.checkSystem(Date.now()), null);
}
const service = { serviceId: 'svc-local', serviceVersion: 'v1', providerId: 'glottoflux-local-asr', connection: 'local', environment: 'user_local_service', modelId: 'whisper-tiny', modelVersion: '1', cost: { kind: 'free' } };
try {
  guardCheckpoint('start');
  for (const count of [100, 1000, 10000]) {
    guardCheckpoint(`before-scale-${count}`);
    const chapters = Array.from({ length: count }, (_, i) => ({ id: `ch-${i}`, index: i, ranges: [{ id: `r-${i}`, assetId: `asset-${i}`, assetVersion: 'sha256:' + 'a'.repeat(64), startMs: 0, endMs: 10_000 }] }));
    const before = process.memoryUsage();
    const t0 = performance.now();
    const created = createAsrTask({ id: `perf-${count}`, bookId: 'book', selection: { kind: 'whole_book' }, chapters, service, language: 'en', policy: { maxChunkMs: 60_000, overlapMs: 0 }, now: 1 });
    if (!created.ok) throw Error('create failed ' + created.error.code);
    const createMs = Number((performance.now() - t0).toFixed(2));
    guardCheckpoint(`after-create-${count}`);
    // Bounded queue simulation: process with window limit 4 (step through all windows with empty valid result).
    let task = created.value;
    const queueStart = performance.now();
    let processed = 0;
    while (true) {
      const batch = nextRunnableAsrChunks(task, 4);
      if (!batch.length) break;
      for (const c of batch) {
        const b = beginAsrChunk(task, c.id, 2 + processed); if (!b.ok) throw Error(b.error.code); task = b.value;
        const done = completeAsrChunk(task, c.id, { transcript: '', segments: [] }, 2 + processed); if (!done.ok) throw Error(done.error.code); task = done.value;
        processed++;
        if (processed % 100 === 0) {
          guardCheckpoint(`during-${count}-${processed}`, processed % 1000 === 0);
        }
      }
    }
    const queueMs = Number((performance.now() - queueStart).toFixed(2));
    if (task.state !== 'complete' || task.chunks.length !== count || processed !== count) throw Error('completion mismatch ' + task.state + ' ' + processed);
    guardCheckpoint(`after-queue-${count}`);
    // Control transitions on small slice of task (pause/cancel/retry semantics).
    const fresh = createAsrTask({ id: `ctl-${count}`, bookId: 'book', selection: { kind: 'whole_book' }, chapters, service, policy: { maxChunkMs: 60_000, overlapMs: 0 }, now: 1 });
    if (!fresh.ok) throw Error('ctl');
    let ctl = fresh.value;
    const b0 = beginAsrChunk(ctl, ctl.chunks[0].id, 10); if (!b0.ok) throw Error('b0'); ctl = b0.value;
    const p0 = pauseAsrTask(ctl, 11); if (!p0.ok) throw Error('p0'); ctl = p0.value;
    if (ctl.chunks[0].state !== 'pending') throw Error('pause should requeue in-flight chunk');
    const c0 = cancelAsrTask(ctl, 12); if (!c0.ok) throw Error('c0'); ctl = c0.value;
    if (ctl.state !== 'cancelled') throw Error('cancel state');
    const after = process.memoryUsage();
    const cost = estimateAsrTaskCost(service, { audioMs: count * 10_000, requestCount: count });
    report.functionalResults.cases.push({
      windows: count, createMs, queueMs, processed, finalState: task.state, boundedQueueLimit: 4,
      rssBeforeMb: Number((before.rss / 1048576).toFixed(1)), rssAfterMb: Number((after.rss / 1048576).toFixed(1)),
      heapBeforeMb: Number((before.heapUsed / 1048576).toFixed(1)), heapAfterMb: Number((after.heapUsed / 1048576).toFixed(1)),
      cost, control: { pausedState: p0.value.state, afterPauseChunk0: p0.value.chunks[0].state, cancelledState: ctl.state, cancelledChunk0: ctl.chunks[0].state },
    });
    console.log('ASR PERF', count, { createMs, queueMs, rssMb: report.functionalResults.cases.at(-1).rssAfterMb, heapMb: report.functionalResults.cases.at(-1).heapAfterMb });
    guardCheckpoint(`after-scale-${count}`);
  }
  report.functionalResults.allCompleted = true;
  await sleep(800); // ensure final guard sample uses a fresh observation window
  guardCheckpoint('final', true);
  report.resourceGuard.independentWorkerSnapshot = independent.snapshot();
  const outcome = evaluatePerfGuard(checks);
  report.status = outcome.status;
  report.exitCode = outcome.exitCode;
  report.resourceGuard.violations = outcome.violations;
  await writeFile(resolve(out, 'task-perf.json'), JSON.stringify(report, null, 2));
  if (outcome.exitCode !== 0) {
    console.error('ASR TASK PERF', report.status, JSON.stringify(outcome.violations));
    process.exitCode = outcome.exitCode;
  } else {
    console.log('ASR TASK PERF PASS');
  }
} catch (e) {
  const isGuard = e instanceof GuardStopError;
  const outcome = isGuard ? evaluatePerfGuard([...checks, { phase: e.phase, violation: e.violation }]) : null;
  report.status = isGuard ? outcome.status : 'FAILED';
  report.exitCode = isGuard ? outcome.exitCode : 1;
  report.error = String(e?.stack ?? e).slice(0, 1500);
  if (isGuard) {
    report.resourceGuard.violations = outcome.violations;
    report.resourceGuard.topProcessesAtFailure = topProcessDiagnostics(5);
    report.resourceGuard.failure = guardFailureReport(e.phase, e.violation);
    console.error('ASR TASK PERF GUARD_STOPPED', JSON.stringify(outcome.violations));
  } else {
    console.error('ASR TASK PERF FAILED', e);
  }
  process.exitCode = report.exitCode;
  await writeFile(resolve(out, 'task-perf.json'), JSON.stringify(report, null, 2));
} finally {
  await independent.stop().catch(() => {});
  report.elapsedMs = Date.now() - startedAtMs;
}
