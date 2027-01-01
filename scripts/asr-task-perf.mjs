import { writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createAsrTask, nextRunnableAsrChunks, beginAsrChunk, completeAsrChunk, cancelAsrTask, pauseAsrTask, estimateAsrTaskCost } from '@glottoflux/application';
import { ResourceGuard } from './lib/resource-guard.mjs';

const out = resolve('docs/evidence/asr'); await mkdir(out, { recursive: true });
const guard = new ResourceGuard();
const report = { startedAt: new Date().toISOString(), node: process.version, guard: {}, cases: [], status: '' };
const service = { serviceId: 'svc-local', serviceVersion: 'v1', providerId: 'glottoflux-local-asr', connection: 'local', environment: 'user_local_service', modelId: 'whisper-tiny', modelVersion: '1', cost: { kind: 'free' } };
try {
  for (const count of [100, 1000, 10000]) {
    const chapters = Array.from({ length: count }, (_, i) => ({ id: `ch-${i}`, index: i, ranges: [{ assetId: `asset-${i}`, assetVersion: 'sha256:' + 'a'.repeat(64), startMs: 0, endMs: 10_000 }] }));
    const before = process.memoryUsage();
    const t0 = performance.now();
    const created = createAsrTask({ id: `perf-${count}`, bookId: 'book', selection: { kind: 'whole_book' }, chapters, service, language: 'en', policy: { maxChunkMs: 60_000, overlapMs: 0 }, now: 1 });
    if (!created.ok) throw Error('create failed ' + created.error.code);
    const createMs = Number((performance.now() - t0).toFixed(2));
    const g = guard.checkSystem(Date.now());
    if (g.violation) throw Error('RESOURCE_GUARD ' + g.violation);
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
      }
    }
    const queueMs = Number((performance.now() - queueStart).toFixed(2));
    if (task.state !== 'complete' || task.chunks.length !== count || processed !== count) throw Error('completion mismatch ' + task.state + ' ' + processed);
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
    report.cases.push({
      windows: count, createMs, queueMs, processed, finalState: task.state, boundedQueueLimit: 4,
      rssBeforeMb: Number((before.rss / 1048576).toFixed(1)), rssAfterMb: Number((after.rss / 1048576).toFixed(1)),
      heapBeforeMb: Number((before.heapUsed / 1048576).toFixed(1)), heapAfterMb: Number((after.heapUsed / 1048576).toFixed(1)),
      cost, control: { pausedState: p0.value.state, afterPauseChunk0: p0.value.chunks[0].state, cancelledState: ctl.state, cancelledChunk0: ctl.chunks[0].state },
    });
    console.log('ASR PERF', count, { createMs, queueMs, rssMb: report.cases.at(-1).rssAfterMb, heapMb: report.cases.at(-1).heapAfterMb });
  }
  report.guard = guard.checkSystem(Date.now());
  report.status = 'PASS';
  await writeFile(resolve(out, 'task-perf.json'), JSON.stringify(report, null, 2));
  console.log('ASR TASK PERF PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 1500); console.error('ASR TASK PERF FAILED', e); process.exitCode = 1;
  await writeFile(resolve(out, 'task-perf.json'), JSON.stringify(report, null, 2));
}
