/**
 * Independent resource guard worker: monitors system-level limits on its own event loop so
 * synchronous CPU test loops cannot starve guard polling. Writes bounded numeric status into
 * a SharedArrayBuffer; it never kills or modifies other processes and never lowers thresholds.
 */
import { parentPort, workerData } from 'node:worker_threads';
import {
  DEFAULT_SYSTEM_LIMITS, readMemInfo, readSwapActivityPages, readTempC, readDiskFreeBytes,
} from './resource-guard.mjs';

const shared = new Int32Array(workerData.shared);
const limits = { ...DEFAULT_SYSTEM_LIMITS, ...(workerData.limits ?? {}) };
const intervalMs = Math.max(100, Number(workerData.intervalMs ?? 500));
const state = { lastAt: Date.now(), lastActivity: readSwapActivityPages().activityPages, lastUsed: readMemInfo().swapUsedPages };
function set(i, v) { Atomics.store(shared, i, Math.trunc(v)); }
set(0, 1); // ready
parentPort?.postMessage({ type: 'ready' });
const timer = setInterval(() => {
  const now = Date.now();
  const elapsed = now - state.lastAt;
  if (elapsed < 750) return; // avoid noisy tiny-window normalization; normalized to 2s below
  const mem = readMemInfo();
  const act = readSwapActivityPages();
  const rawDelta = Math.max(0, act.activityPages - state.lastActivity);
  const pagesPer2s = rawDelta * (limits.swapActivityWindowMs / elapsed);
  const swapUsedDelta = mem.swapUsedPages - state.lastUsed;
  state.lastAt = now; state.lastActivity = act.activityPages; state.lastUsed = mem.swapUsedPages;
  let mask = 0;
  if (mem.memAvailableMb <= limits.memAvailableMinMb) mask |= 1;
  const temp = readTempC();
  if (temp !== null && temp >= limits.tempMaxC) mask |= 2;
  const disk = readDiskFreeBytes();
  if (disk !== null && disk <= limits.diskFreeMinBytes) mask |= 4;
  if (pagesPer2s > limits.swapActivityMaxPagesPerWindow) mask |= 8;
  set(1, mask);
  set(2, Math.round(mem.memAvailableMb * 10));
  set(3, temp === null ? -1 : Math.round(temp * 100));
  set(4, disk === null ? -1 : Math.round(disk / 1048576));
  set(5, Math.min(2_000_000_000, Math.round(pagesPer2s * 100)));
  set(6, Math.min(2_000_000_000, rawDelta));
  set(7, Math.min(2_000_000_000, Math.round(elapsed)));
  set(8, swapUsedDelta);
  if (mask !== 0) {
    set(0, 2); // latch violation until main stops/records it
    parentPort?.postMessage({ type: 'violation', mask, pagesPer2s, memAvailableMb: mem.memAvailableMb, tempC: temp, diskFreeMb: disk === null ? null : disk / 1048576 });
  }
}, intervalMs);
workerData.port?.on?.('message', () => {});
process.on('message', (msg) => { if (msg === 'stop') { clearInterval(timer); process.exit(0); } });
