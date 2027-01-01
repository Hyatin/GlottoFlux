import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  ResourceGuard, PAGE_SIZE_BYTES, readProcessTree,
  DEFAULT_SYSTEM_LIMITS, DEFAULT_PROCESS_LIMITS, topProcessDiagnostics,
} from './lib/resource-guard.mjs';

const out = resolve(process.env.GF_GUARD_OUT ?? 'docs/evidence/r3');
await mkdir(out, { recursive: true });
const report = { startedAt: new Date().toISOString(), checks: [], status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 240)); };
try {
  const conf = Number(execFileSync('getconf', ['PAGESIZE'], { encoding: 'utf8' }).trim());
  assert.equal(PAGE_SIZE_BYTES, conf);
  assert.notEqual(PAGE_SIZE_BYTES, 0);
  pass('R3-02 page size read from getconf PAGESIZE (not hardcoded 4KiB)', `pagesize=${PAGE_SIZE_BYTES} bytes`);
  assert.equal(DEFAULT_SYSTEM_LIMITS.memAvailableMinMb, 1024);
  assert.equal(DEFAULT_SYSTEM_LIMITS.tempMaxC, 75);
  assert.equal(DEFAULT_SYSTEM_LIMITS.diskFreeMinBytes, 5 * 1024 * 1024 * 1024);
  assert.equal(DEFAULT_SYSTEM_LIMITS.swapActivityMaxPagesPerWindow, 512);
  assert.equal(DEFAULT_SYSTEM_LIMITS.swapActivityWindowMs, 2000);
  pass('R3-02 original safety thresholds unchanged and units/window explicit', JSON.stringify(DEFAULT_SYSTEM_LIMITS));

  // Deterministic synthetic system samples for guard logic (live host may be under other-project load).
  let fakeActivity = 1000, fakeUsed = 2000;
  const memInfo = (avail) => () => ({ memAvailableMb: avail, swapTotalKb: 1, swapFreeKb: 1, swapTotalPages: 1310718, swapFreePages: 1310718 - fakeUsed, swapUsedPages: fakeUsed, swapTotalMb: 20480, pageSizeBytes: conf, pageSizeSource: 'getconf PAGESIZE' });
  const g = new ResourceGuard({
    samplers: {
      mem: memInfo(2048), swapActivity: () => ({ pswpinPages: fakeActivity, pswpoutPages: 0, activityPages: fakeActivity }),
      tempC: () => 50, diskFreeBytes: () => 100 * 1024 ** 3,
    },
  });
  const live = g.checkSystem(Date.now());
  assert.equal(live.pageSizeBytes, conf);
  assert(live.memAvailableMb > 1024 && live.diskFreeMb > 5120 && live.tempC < 75);
  pass('R3-02 system layer checks memory/temp/disk + short-window swap activity', JSON.stringify({ memMB: live.memAvailableMb, tempC: live.tempC, diskFreeMB: live.diskFreeMb, pageSizeBytes: live.pageSizeBytes }));

  // A cumulative tens-of-minutes delta must not be compared directly with the 2s 512-page window threshold.
  const now = Date.now();
  fakeActivity += 2400; fakeUsed += 3000;
  g.lastWindow = { atMs: now - 600_000, activityPages: fakeActivity - 2400 };
  const longGap = g.checkSystem(now);
  assert.equal(longGap.swapActivityRawDeltaPages, 2400);
  assert.equal(longGap.swapActivityWindowMs, 600_000);
  assert(longGap.swapActivityPagesPer2s < 20 && !longGap.violation, JSON.stringify(longGap));
  assert.equal(longGap.swapUsedDeltaPages, 3000);
  pass('R3-02 long-gap global swap activity normalized to pages/2s, not compared directly to short window threshold', `raw=${longGap.swapActivityRawDeltaPages} pages/${longGap.swapActivityWindowMs}ms => ${longGap.swapActivityPagesPer2s} pages/2s; swapUsedDelta=${longGap.swapUsedDeltaPages}`);

  // Short-window burst above 512 pages/2s must trigger the original system-level guard.
  const now2 = now + 10;
  fakeActivity += 600;
  g.lastWindow = { atMs: now2 - 2000, activityPages: fakeActivity - 600 };
  const burst = g.checkSystem(now2);
  assert(burst.violation && burst.violation.includes('system.swapActivity'));
  assert(burst.swapUsedDeltaPages !== undefined && burst.swapActivityRawDeltaPages === 600);
  pass('R3-02 system short-window swap activity burst (>512 pages/2s) triggers guard; swap activity and swap-used net change recorded separately', burst.violation);
  // Live host observation is recorded honestly without altering guard thresholds.
  const liveActual = new ResourceGuard().checkSystem(Date.now());
  report.liveEnvironmentObservation = { memAvailableMb: liveActual.memAvailableMb, tempC: liveActual.tempC, diskFreeMb: liveActual.diskFreeMb, violation: liveActual.violation };

  // Process layer: metrics are additive, never a replacement for system checks.
  const normalTree = { rssKb: 200 * 1024, swapKb: 0, cpuJiffies: 1, pids: 4, processes: [] };
  const baseProc = g.checkProcess({ nowMs: now2, chromiumRootPid: 12345, chromiumTree: normalTree, activeMediaHosts: 1 });
  assert.equal(baseProc.violation, null);
  const heavyTree = { rssKb: 2200 * 1024, swapKb: (513 * conf) / 1024, cpuJiffies: 2, pids: 40, processes: [] };
  const heavy = g.checkProcess({ nowMs: now2 + 1, chromiumRootPid: 12345, chromiumTree: heavyTree, activeMediaHosts: 2 });
  assert(heavy.violations.some((v) => v.includes('chromiumRss')));
  assert(heavy.violations.some((v) => v.includes('chromiumVmSwapDelta')));
  assert(heavy.violations.some((v) => v.includes('childProcesses')));
  assert(heavy.violations.some((v) => v.includes('activeMediaHosts')));
  const all = g.checkAll({ nowMs: Date.now() + 3000, chromiumRootPid: 12345, chromiumTree: heavyTree, activeMediaHosts: 2 });
  assert(all.system && all.system.memAvailableMb > 0, 'system metrics are still present alongside process metrics');
  assert(all.violations.length >= 4);
  pass('R3-02 process layer monitors Chromium RSS/VmSwap, Node RSS, child processes and active media hosts; system layer remains authoritative', `processViolations=${heavy.violations.length} allViolations=${all.violations.length}`);
  const diag = topProcessDiagnostics(5);
  assert(Array.isArray(diag) && diag.length > 0 && diag.every((x) => typeof x.comm === 'string'));
  pass('R3-02 shared-host diagnostics contain bounded comm/pid/rss/swap only (no command args/private payload)', `entries=${diag.length}`);
  const realTree = readProcessTree(undefined);
  assert.equal(realTree.pids, 0);
  pass('R3-02 missing Chromium root is safe (zero process metrics, no fake host usage)');
  report.config = { pageSizeBytes: PAGE_SIZE_BYTES, systemLimits: DEFAULT_SYSTEM_LIMITS, processLimits: DEFAULT_PROCESS_LIMITS };
  report.status = 'PASS';
  await writeFile(resolve(out, 'resource-guard-regression.json'), JSON.stringify(report, null, 2));
  console.log('RESOURCE GUARD REGRESSION PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 1500); console.error('RESOURCE GUARD REGRESSION FAILED', e); process.exitCode = 1;
  await writeFile(resolve(out, 'resource-guard-regression.json'), JSON.stringify(report, null, 2));
}
