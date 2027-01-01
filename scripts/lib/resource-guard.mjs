import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statfsSync, existsSync } from 'node:fs';

/** Read the real OS page size; never assume 4 KiB. */
export function readPageSizeBytes() {
  try {
    const n = Number(execFileSync('getconf', ['PAGESIZE'], { encoding: 'utf8' }).trim());
    if (Number.isFinite(n) && n > 0) return n;
  } catch {
    /* fallback below */
  }
  return 4096;
}
export const PAGE_SIZE_BYTES = readPageSizeBytes();
export const PAGE_SIZE_SOURCE = 'getconf PAGESIZE';

export const DEFAULT_SYSTEM_LIMITS = Object.freeze({
  memAvailableMinMb: 1024,
  tempMaxC: 75,
  diskFreeMinBytes: 5 * 1024 * 1024 * 1024,
  /** Project short-window swap activity threshold: <= 512 pages per 2s observation window. */
  swapActivityMaxPagesPerWindow: 512,
  swapActivityWindowMs: 2000,
});
export const DEFAULT_PROCESS_LIMITS = Object.freeze({
  chromiumRssMaxMb: 2048,
  nodeDriverRssMaxMb: 512,
  chromiumVmSwapMaxDeltaPages: 512,
  childProcessMax: 32,
  activeMediaHostMax: 1,
});

export function readMemInfo() {
  const txt = readFileSync('/proc/meminfo', 'utf8');
  const g = (k) => Number((new RegExp(`${k}:\\s+(\\d+)`).exec(txt) ?? [])[1] ?? 0);
  const swapTotalKb = g('SwapTotal'), swapFreeKb = g('SwapFree');
  const pageSizeBytes = PAGE_SIZE_BYTES;
  const swapTotalPages = Math.round((swapTotalKb * 1024) / pageSizeBytes);
  const swapFreePages = Math.round((swapFreeKb * 1024) / pageSizeBytes);
  return {
    memAvailableMb: g('MemAvailable') / 1024,
    swapTotalKb,
    swapFreeKb,
    swapTotalPages,
    swapFreePages,
    swapUsedPages: swapTotalPages - swapFreePages,
    swapTotalMb: swapTotalKb / 1024,
    pageSizeBytes,
    pageSizeSource: PAGE_SIZE_SOURCE,
  };
}
export function readSwapActivityPages() {
  try {
    const t = readFileSync('/proc/vmstat', 'utf8');
    const pin = Number((/pswpin (\d+)/.exec(t) ?? [])[1] ?? 0);
    const pout = Number((/pswpout (\d+)/.exec(t) ?? [])[1] ?? 0);
    return { pswpinPages: pin, pswpoutPages: pout, activityPages: pin + pout };
  } catch {
    return { pswpinPages: 0, pswpoutPages: 0, activityPages: 0 };
  }
}
export function readTempC() {
  for (const z of ['/sys/class/thermal/thermal_zone0/temp', '/sys/class/thermal/thermal_zone1/temp']) {
    try { return Number(readFileSync(z, 'utf8').trim()) / 1000; } catch {}
  }
  return null;
}
export function readDiskFreeBytes() {
  try { const st = statfsSync('/'); return st.bavail * st.bsize; } catch { return null; }
}

export function readProcessTree(rootPid) {
  if (!rootPid || !existsSync(`/proc/${rootPid}`)) return { rssKb: 0, swapKb: 0, cpuJiffies: 0, pids: 0, processes: [] };
  const children = new Map(); const info = new Map();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    let st;
    try { st = readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }
    const close = st.lastIndexOf(')');
    const f = st.slice(close + 2).split(' ');
    const ppid = Number(f[1]);
    const utime = Number(f[11]) || 0, stime = Number(f[12]) || 0;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(Number(name));
    info.set(Number(name), { utime, stime });
  }
  let rssKb = 0, swapKb = 0, cpu = 0, pids = 0; const processes = [];
  const stack = [rootPid], seen = new Set();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue; seen.add(pid);
    const inf = info.get(pid);
    if (inf) { cpu += inf.utime + inf.stime; pids++; }
    let rss = 0, swap = 0, comm = '';
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const mr = /VmRSS:\s+(\d+)\s+kB/.exec(status); if (mr) rss = Number(mr[1]);
      const ms = /VmSwap:\s+(\d+)\s+kB/.exec(status); if (ms) swap = Number(ms[1]);
      const mc = /^Name:\s+(.+)$/m.exec(status); if (mc) comm = mc[1].slice(0, 40);
      rssKb += rss; swapKb += swap;
      processes.push({ pid, comm, rssKb: rss, swapKb: swap });
    } catch {}
    for (const c of children.get(pid) ?? []) stack.push(c);
  }
  return { rssKb, swapKb, cpuJiffies: cpu, pids, processes };
}

export function findProcessRootByMarker(marker) {
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (cmd.includes(marker) && !cmd.includes('--type=')) return Number(name);
    } catch {}
  }
  return undefined;
}

/** Bounded diagnostics for shared-host swap bursts; records comm/pid/rss/vmswap only (no args). */
export function topProcessDiagnostics(limit = 8) {
  const out = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = readFileSync(`/proc/${name}/status`, 'utf8');
      const rss = Number((/VmRSS:\s+(\d+)\s+kB/.exec(status) ?? [])[1] ?? 0);
      const swap = Number((/VmSwap:\s+(\d+)\s+kB/.exec(status) ?? [])[1] ?? 0);
      if (!rss && !swap) continue;
      const comm = ((/^Name:\s+(.+)$/m.exec(status) ?? [])[1] ?? '').slice(0, 40);
      out.push({ pid: Number(name), comm, rssKb: rss, swapKb: swap });
    } catch {}
  }
  out.sort((a, b) => b.swapKb + b.rssKb - (a.swapKb + a.rssKb));
  return out.slice(0, limit);
}
export function readNodeProcessMetrics() {
  const m = process.memoryUsage();
  return { nodeRssMb: m.rss / 1048576, nodeHeapUsedMb: m.heapUsed / 1048576, nodeHeapTotalMb: m.heapTotal / 1048576 };
}

/**
 * Dual-layer guard:
 *  A) system level: MemAvailable, temp, disk, short-window swap activity (pswpin+pswpout pages per 2s window)
 *  B) test process group: Chromium RSS/VmSwap, Node driver RSS, child process count, active media hosts
 * Process metrics never replace system-level checks. Swap activity and swap-used net change are separate.
 */
export class ResourceGuard {
  constructor(opts = {}) {
    this.systemLimits = { ...DEFAULT_SYSTEM_LIMITS, ...(opts.systemLimits ?? {}) };
    this.processLimits = { ...DEFAULT_PROCESS_LIMITS, ...(opts.processLimits ?? {}) };
    this.samplers = {
      mem: opts.samplers?.mem ?? readMemInfo,
      swapActivity: opts.samplers?.swapActivity ?? readSwapActivityPages,
      tempC: opts.samplers?.tempC ?? readTempC,
      diskFreeBytes: opts.samplers?.diskFreeBytes ?? readDiskFreeBytes,
    };
    const sys = this.snapshotSystemBaseline();
    this.baseline = sys;
    this.lastWindow = { atMs: Date.now(), activityPages: sys.swapActivity.activityPages };
    this.lastCheck = { atMs: Date.now(), activityPages: sys.swapActivity.activityPages, swapUsedPages: sys.mem.swapUsedPages };
    this.chromiumSwapBaselinePages = null;
    this.lastSystem = null;
    this.lastProcess = null;
    this.violations = [];
    this.history = [];
  }
  snapshotSystemBaseline() {
    const mem = this.samplers.mem();
    const act = this.samplers.swapActivity();
    return {
      atMs: Date.now(),
      mem,
      swapActivity: act,
      tempC: this.samplers.tempC(),
      diskFreeBytes: this.samplers.diskFreeBytes(),
    };
  }
  /** Check system-level guard; call at least every ~2s. Normalizes activity to the 2s window rate. */
  checkSystem(nowMs = Date.now()) {
    // Avoid letting an ancillary sample call reset a 2s window; reuse very recent window result.
    if (this.lastSystem && nowMs - this.lastWindow.atMs < 750) {
      const cached = this.lastSystem;
      return { ...cached, violations: cached.violation ? [cached.violation] : [] };
    }
    const mem = this.samplers.mem();
    const act = this.samplers.swapActivity();
    const tempC = this.samplers.tempC();
    const diskFreeBytes = this.samplers.diskFreeBytes();
    const prev = this.lastWindow;
    const elapsedMs = Math.max(1, nowMs - prev.atMs);
    const deltaPages = Math.max(0, act.activityPages - prev.activityPages);
    const windowMs = this.systemLimits.swapActivityWindowMs;
    // For a short observation window, compare raw delta when elapsed is close to 2s;
    // for longer gaps normalize rate to pages per 2s so tens of minutes are never compared directly.
    const pagesPerWindow = elapsedMs <= windowMs * 1.25 ? deltaPages : (deltaPages * windowMs) / elapsedMs;
    const rawWindowPages = deltaPages;
    const violationList = [];
    if (mem.memAvailableMb <= this.systemLimits.memAvailableMinMb)
      violationList.push(`system.MemAvailable ${mem.memAvailableMb.toFixed(0)}MB <= ${this.systemLimits.memAvailableMinMb}MB`);
    if (tempC !== null && tempC >= this.systemLimits.tempMaxC)
      violationList.push(`system.temp ${tempC.toFixed(1)}C >= ${this.systemLimits.tempMaxC}C`);
    if (diskFreeBytes !== null && diskFreeBytes < this.systemLimits.diskFreeMinBytes)
      violationList.push(`system.diskFree ${(diskFreeBytes / 1073741824).toFixed(2)}GiB < 5GiB`);
    if (pagesPerWindow > this.systemLimits.swapActivityMaxPagesPerWindow)
      violationList.push(`system.swapActivity ${pagesPerWindow.toFixed(1)} pages/2s > ${this.systemLimits.swapActivityMaxPagesPerWindow} pages/2s (raw ${rawWindowPages} pages in ${Math.round(elapsedMs)}ms)`);
    const system = {
      atMs: nowMs,
      pageSizeBytes: PAGE_SIZE_BYTES,
      pageSizeSource: PAGE_SIZE_SOURCE,
      memAvailableMb: Number(mem.memAvailableMb.toFixed(1)),
      tempC,
      diskFreeBytes,
      diskFreeMb: diskFreeBytes === null ? null : Number((diskFreeBytes / 1048576).toFixed(0)),
      swapTotalPages: mem.swapTotalPages,
      swapUsedPages: mem.swapUsedPages,
      swapUsedDeltaPages: mem.swapUsedPages - this.baseline.mem.swapUsedPages,
      swapActivityPages: act.activityPages,
      swapActivityCumulativeDeltaPages: act.activityPages - this.baseline.swapActivity.activityPages,
      swapActivityWindowMs: Math.round(elapsedMs),
      swapActivityRawDeltaPages: rawWindowPages,
      swapActivityPagesPer2s: Number(pagesPerWindow.toFixed(2)),
      normalizedWindowMs: windowMs,
      violation: violationList.length > 0 ? violationList.join('; ') : null,
    };
    this.lastWindow = { atMs: nowMs, activityPages: act.activityPages };
    this.lastSystem = system;
    if (violationList.length) { const v = { layer: 'system', atMs: nowMs, reason: system.violation }; this.violations.push(v); }
    return { ...system, violations: violationList };
  }
  checkProcess(opts = {}) {
    const nowMs = opts.nowMs ?? Date.now();
    const tree = opts.chromiumTree ?? readProcessTree(opts.chromiumRootPid);
    const node = readNodeProcessMetrics();
    const ownSwapPages = (tree.swapKb * 1024) / PAGE_SIZE_BYTES;
    if (this.chromiumSwapBaselinePages === null && opts.chromiumRootPid) this.chromiumSwapBaselinePages = ownSwapPages;
    const ownSwapDeltaPages = this.chromiumSwapBaselinePages === null ? 0 : ownSwapPages - this.chromiumSwapBaselinePages;
    const chromiumRssMb = tree.rssKb / 1024;
    const activeMediaHosts = opts.activeMediaHosts ?? 0;
    const violationList = [];
    if (opts.chromiumRootPid && chromiumRssMb > this.processLimits.chromiumRssMaxMb)
      violationList.push(`process.chromiumRss ${chromiumRssMb.toFixed(0)}MB > ${this.processLimits.chromiumRssMaxMb}MB`);
    if (node.nodeRssMb > this.processLimits.nodeDriverRssMaxMb)
      violationList.push(`process.nodeRss ${node.nodeRssMb.toFixed(0)}MB > ${this.processLimits.nodeDriverRssMaxMb}MB`);
    if (ownSwapDeltaPages > this.processLimits.chromiumVmSwapMaxDeltaPages)
      violationList.push(`process.chromiumVmSwapDelta ${ownSwapDeltaPages.toFixed(0)} pages > ${this.processLimits.chromiumVmSwapMaxDeltaPages} pages`);
    if (tree.pids > this.processLimits.childProcessMax)
      violationList.push(`process.childProcesses ${tree.pids} > ${this.processLimits.childProcessMax}`);
    if (activeMediaHosts > this.processLimits.activeMediaHostMax)
      violationList.push(`process.activeMediaHosts ${activeMediaHosts} > ${this.processLimits.activeMediaHostMax}`);
    const process = {
      atMs: nowMs,
      chromiumRootPid: opts.chromiumRootPid ?? null,
      chromiumRssMb: Number(chromiumRssMb.toFixed(1)),
      chromiumSwapKb: tree.swapKb,
      chromiumSwapPages: Number(ownSwapPages.toFixed(2)),
      chromiumVmSwapDeltaPages: Number(ownSwapDeltaPages.toFixed(2)),
      chromiumCpuJiffies: tree.cpuJiffies,
      chromiumPids: tree.pids,
      nodeRssMb: Number(node.nodeRssMb.toFixed(1)),
      nodeHeapUsedMb: Number(node.nodeHeapUsedMb.toFixed(1)),
      activeMediaHosts,
      violation: violationList.length > 0 ? violationList.join('; ') : null,
    };
    this.lastProcess = process;
    if (violationList.length) { const v = { layer: 'process', atMs: nowMs, reason: process.violation }; this.violations.push(v); }
    return { ...process, violations: violationList };
  }
  checkAll(opts = {}) {
    const sys = this.checkSystem(opts.nowMs);
    const proc = this.checkProcess(opts);
    const violations = [...sys.violations, ...proc.violations];
    return { system: sys, process: proc, violations, violation: violations.length ? violations.join('; ') : null };
  }
  /** Wait until system-level checks are clean for stableWindows consecutive 2s windows. */
  async waitForSystemStable({ maxWaitMs = 180000, stableWindows = 3, pollMs = 2000, onSample } = {}) {
    const startedAt = Date.now();
    let clean = 0;
    let last = null;
    while (Date.now() - startedAt <= maxWaitMs) {
      await new Promise((r) => setTimeout(r, pollMs));
      last = this.checkSystem();
      if (last.violations.length === 0) clean++;
      else clean = 0;
      onSample?.(last);
      if (clean >= stableWindows) return { stable: true, waitedMs: Date.now() - startedAt, last, diagnostics: topProcessDiagnostics() };
    }
    return { stable: false, waitedMs: Date.now() - startedAt, last, diagnostics: topProcessDiagnostics() };
  }
}
