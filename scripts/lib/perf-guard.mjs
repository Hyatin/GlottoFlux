/**
 * Shared finalization/independent-monitor helpers for performance/acceptance scripts.
 * A guard violation at ANY phase (start, during, scale switch, final) must make the overall
 * status guard_stopped/BLOCKED with non-zero exit code; never PASS.
 */
import { Worker } from 'node:worker_threads';
import { DEFAULT_SYSTEM_LIMITS, topProcessDiagnostics } from './resource-guard.mjs';

export class GuardStopError extends Error {
  constructor(violation, phase) {
    super('RESOURCE_GUARD_STOP ' + phase + ': ' + violation);
    this.name = 'GuardStopError';
    this.violation = violation;
    this.phase = phase;
  }
}

/** Evaluate ordered guard checks; final check violation must override function-only PASS. */
export function evaluatePerfGuard(checks) {
  const violations = [];
  for (const c of checks) {
    if (c && c.violation) violations.push({ phase: c.phase ?? 'unknown', violation: String(c.violation) });
  }
  if (violations.length) {
    return { status: 'guard_stopped', exitCode: 2, violations };
  }
  return { status: 'PASS', exitCode: 0, violations: [] };
}

function reasonFromShared(shared, limits = DEFAULT_SYSTEM_LIMITS) {
  const mask = Atomics.load(shared, 1);
  if (!mask) return null;
  const memMb = Atomics.load(shared, 2) / 10;
  const tempRaw = Atomics.load(shared, 3);
  const diskMb = Atomics.load(shared, 4);
  const pagesPer2s = Atomics.load(shared, 5) / 100;
  const raw = Atomics.load(shared, 6);
  const windowMs = Atomics.load(shared, 7);
  const parts = [];
  if (mask & 1) parts.push(`system.MemAvailable ${memMb}MB <= ${limits.memAvailableMinMb}MB`);
  if (mask & 2) parts.push(`system.tempC ${tempRaw / 100}C >= ${limits.tempMaxC}C`);
  if (mask & 4) parts.push(`system.diskFree ${diskMb}MB <= ${Math.round(limits.diskFreeMinBytes / 1048576)}MB`);
  if (mask & 8) parts.push(`system.swapActivity ${pagesPer2s} pages/2s > ${limits.swapActivityMaxPagesPerWindow} pages/2s (raw ${raw} pages in ${windowMs}ms)`);
  return parts.join('; ');
}

/** Start an independent worker-thread guard monitor that keeps sampling during synchronous CPU loops. */
export async function startIndependentGuardMonitor(options = {}) {
  const shared = new SharedArrayBuffer(16 * 4);
  const ints = new Int32Array(shared);
  const limits = { ...DEFAULT_SYSTEM_LIMITS, ...(options.limits ?? {}) };
  const worker = new Worker(new URL('./resource-guard-worker.mjs', import.meta.url), {
    workerData: {
      shared,
      intervalMs: options.intervalMs ?? 500,
      ...(options.limits ? { limits: options.limits } : {}),
    },
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('GUARD_WORKER_NOT_READY')), 5000);
    const check = () => {
      if (Atomics.load(ints, 0) === 1) { clearTimeout(timer); resolve(); }
      else setTimeout(check, 20);
    };
    worker.on('error', (e) => { clearTimeout(timer); reject(e); });
    check();
  });
  let stopped = false;
  return {
    shared,
    int32: ints,
    /** Read the latched worker violation (null when clean). Never blocks the main event loop. */
    violation() {
      if (Atomics.load(ints, 0) === 2) return reasonFromShared(ints, limits);
      return null;
    },
    snapshot() {
      return {
        ready: Atomics.load(ints, 0) >= 1,
        violation: Atomics.load(ints, 0) === 2 ? reasonFromShared(ints, limits) : null,
        memAvailableMb: Atomics.load(ints, 2) / 10,
        tempC: Atomics.load(ints, 3) < 0 ? null : Atomics.load(ints, 3) / 100,
        diskFreeMb: Atomics.load(ints, 4) < 0 ? null : Atomics.load(ints, 4),
        swapActivityPagesPer2s: Atomics.load(ints, 5) / 100,
        swapActivityRawDeltaPages: Atomics.load(ints, 6),
        swapActivityWindowMs: Atomics.load(ints, 7),
        swapUsedDeltaPages: Atomics.load(ints, 8),
      };
    },
    reset() { Atomics.store(ints, 0, 1); Atomics.store(ints, 1, 0); },
    async stop() {
      if (stopped) return;
      stopped = true;
      try { worker.postMessage('stop'); } catch {}
      await worker.terminate().catch(() => {});
    },
  };
}

export function guardFailureReport(phase, violation, extra = {}) {
  return {
    phase,
    at: new Date().toISOString(),
    violation,
    topProcesses: topProcessDiagnostics(5),
    ...extra,
  };
}
