import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { appendFile, mkdir, mkdtemp, readFile, writeFile, rm, readdir, stat } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync, statfsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const port = Number(process.env.GF_ENDURANCE_PORT ?? 4293);
const url = `http://127.0.0.1:${port}`;
const durationMin = Number(process.env.GF_ENDURANCE_MINUTES ?? 35);
const durationSec = Math.max(20, durationMin * 60);
const sampleMs = Number(process.env.GF_ENDURANCE_SAMPLE_MS ?? 45000);
const outDir = resolve(process.env.GF_ENDURANCE_OUT ?? 'docs/evidence/audio-endurance');
const resume = process.env.GF_ENDURANCE_RESUME === '1';
const runId = process.env.GF_ENDURANCE_RUN_ID ?? new Date().toISOString().replace(/[:.]/g, '-');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

await mkdir(outDir, { recursive: true });
if (!resume) { for (const f of ['samples.jsonl', 'events.jsonl', 'state.json', 'meta.json', 'summary.json']) await rm(resolve(outDir, f), { force: true }).catch(() => {}); }
const samplesPath = resolve(outDir, 'samples.jsonl');
const statePath = resolve(outDir, 'state.json');
const metaPath = resolve(outDir, 'meta.json');
const summaryPath = resolve(outDir, 'summary.json');
const eventsPath = resolve(outDir, 'events.jsonl');

function gitCommit() { try { return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return 'unknown'; } }
function toolVersion(cmd, args) { try { return execFileSync(cmd, args, { encoding: 'utf8' }).trim(); } catch { return 'unknown'; } }
const version = { commit: gitCommit(), node: process.version, chromiumExecutable: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', npm: toolVersion('npm', ['--version']) };

let state = { runId, startedAt: new Date().toISOString(), startedAtMs: Date.now(), plannedEndMs: Date.now() + durationSec * 1000, durationSec, sampleMs, status: 'starting', pid: process.pid, version, lastSampleIndex: -1, totalAccumulated: { playedMediaMs: 0, playedWallMs: 0, rangeSwitches: 0 } };
if (resume && existsSync(statePath)) {
  try {
    const prev = JSON.parse(await readFile(statePath, 'utf8'));
    if (prev && prev.status !== 'completed') {
      state = { ...prev, status: 'resuming', pid: process.pid, version };
      state.plannedEndMs = state.startedAtMs + state.durationSec * 1000;
    }
  } catch {}
}
const startedAtMs = state.startedAtMs;
const plannedEndMs = state.plannedEndMs;
await writeFile(metaPath, JSON.stringify({ ...state, samplesPath, eventsPath, status: 'running', exitCode: null }, null, 2));
async function saveState(patch = {}) {
  state = { ...state, ...patch, pid: process.pid, version };
  await writeFile(statePath, JSON.stringify(state, null, 2));
}

const work = await mkdtemp(resolve(tmpdir(), 'gf-endurance-'));
const profile = resume && state.profilePath && existsSync(state.profilePath) ? state.profilePath : (resume && process.env.GF_ENDURANCE_PROFILE && existsSync(process.env.GF_ENDURANCE_PROFILE) ? process.env.GF_ENDURANCE_PROFILE : await mkdtemp(resolve(tmpdir(), 'gf-endurance-profile-')));
state.profilePath = profile;
await writeFile(metaPath, JSON.stringify({ ...state, samplesPath, eventsPath, status: 'running', exitCode: null }, null, 2));
const server = createServer(async (req, res) => {
  const p = new URL(req.url ?? '/', url).pathname, path = p === '/' ? '/index.html' : p;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) return res.writeHead(404).end();
  try {
    res.setHeader('content-type', { svg: 'image/svg+xml', js: 'text/javascript', html: 'text/html', css: 'text/css', json: 'application/json', flac: 'audio/flac' }[path.split('.').at(-1)]);
    res.end(await readFile(resolve('apps/web/dist' + path)));
  } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));

function wavTone(seconds, sr = 8000, freq = 220, bits = 16) {
  const samples = Math.floor(seconds * sr), bps = bits / 8, size = samples * bps, b = Buffer.alloc(44 + size);
  b.write('RIFF', 0); b.writeUInt32LE(36 + size, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * bps, 28); b.writeUInt16LE(bps, 32); b.writeUInt16LE(bits, 34); b.write('data', 36);
  b.writeUInt32LE(size, 40);
  for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / sr) * 1500), 44 + i * 2);
  return b;
}

// System / process / storage metrics
function readProcTree(rootPid) {
  if (!rootPid || !existsSync(`/proc/${rootPid}`)) return { rssKb: 0, swapKb: 0, cpuJiffies: 0, pids: 0 };
  const children = new Map();
  const info = new Map();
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
  let rssKb = 0, swapKb = 0, cpu = 0, pids = 0;
  const stack = [rootPid], seen = new Set();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue; seen.add(pid);
    const inf = info.get(pid);
    if (inf) { cpu += inf.utime + inf.stime; pids++; }
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = /VmRSS:\s+(\d+)\s+kB/.exec(status);
      if (m) rssKb += Number(m[1]);
      const sm = /VmSwap:\s+(\d+)\s+kB/.exec(status);
      if (sm) swapKb += Number(sm[1]);
    } catch {}
    for (const c of children.get(pid) ?? []) stack.push(c);
  }
  return { rssKb, swapKb, cpuJiffies: cpu, pids };
}
function findChromiumRoot() {
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (cmd.includes(`--user-data-dir=${profile}`) && !cmd.includes('--type=')) return Number(name);
    } catch {}
  }
  return undefined;
}
function readMemInfo() {
  const txt = readFileSync('/proc/meminfo', 'utf8');
  const g = (k) => Number((new RegExp(`${k}:\\s+(\\d+)`).exec(txt) ?? [])[1] ?? 0);
  const swapTotal = g('SwapTotal'), swapFree = g('SwapFree');
  return { memAvailableMb: g('MemAvailable') / 1024, swapUsedPages: (swapTotal - swapFree) / 4, swapTotalMb: swapTotal / 1024 };
}
function readTempC() {
  for (const z of ['/sys/class/thermal/thermal_zone0/temp', '/sys/class/thermal/thermal_zone1/temp']) {
    try { return Number(readFileSync(z, 'utf8').trim()) / 1000; } catch {}
  }
  return null;
}
function diskFreeBytes() { try { const st = statfsSync('/'); return st.bavail * st.bsize; } catch { return null; } }
async function dirBytes(dir) {
  let total = 0;
  async function walk(d) {
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) { try { total += (await stat(p)).size; } catch {} }
    }
  }
  await walk(dir);
  return total;
}
function readSwapActivityPages() {
  try { const t = readFileSync('/proc/vmstat', 'utf8'); const a = Number((/pswpin (\d+)/.exec(t) ?? [])[1] ?? 0); const b = Number((/pswpout (\d+)/.exec(t) ?? [])[1] ?? 0); return a + b; } catch { return null; }
}
const baselineMem = readMemInfo();
const baselineSwapActivity = readSwapActivityPages();
const baselineDisk = diskFreeBytes();
let baselineOwnSwapPages = null;
const guard = { limits: { memAvailableMinMb: 1024, tempMaxC: 75, diskFreeMinBytes: 5 * 1024 * 1024 * 1024, swapDeltaMaxPages: 512 }, baseline: { ...baselineMem, swapActivityPages: baselineSwapActivity, ownChromiumSwapPages: null, diskFreeBytes: baselineDisk }, triggered: null };

// Page instrumentation: listener/timer counts + playback accumulator
function statsInit() {
  try {
    const origAdd = EventTarget.prototype.addEventListener;
    const origRemove = EventTarget.prototype.removeEventListener;
    const listenerMap = new WeakMap();
    const countFor = (target) => { const m = listenerMap.get(target); if (!m) return 0; let n = 0; for (const s of m.values()) n += s.size; return n; };
    EventTarget.prototype.addEventListener = function (type, fn, opts) {
      try {
        let m = listenerMap.get(this); if (!m) { m = new Map(); listenerMap.set(this, m); }
        let s = m.get(type); if (!s) { s = new Set(); m.set(type, s); }
        s.add(fn);
      } catch {}
      return origAdd.call(this, type, fn, opts);
    };
    EventTarget.prototype.removeEventListener = function (type, fn, opts) {
      try { listenerMap.get(this)?.get(type)?.delete(fn); } catch {}
      return origRemove.call(this, type, fn, opts);
    };
    const origSetInterval = window.setInterval.bind(window), origClearInterval = window.clearInterval.bind(window);
    const origSetTimeout = window.setTimeout.bind(window), origClearTimeout = window.clearTimeout.bind(window);
    const activeIntervals = new Set(), activeTimeouts = new Set();
    window.setInterval = (fn, ms, ...args) => { const id = origSetInterval(fn, ms, ...args); activeIntervals.add(id); return id; };
    window.clearInterval = (id) => { activeIntervals.delete(id); return origClearInterval(id); };
    window.setTimeout = (fn, ms, ...args) => { const id = origSetTimeout((...a) => { activeTimeouts.delete(id); if (typeof fn === 'function') fn(...a); }, ms, ...args); activeTimeouts.add(id); return id; };
    window.clearTimeout = (id) => { activeTimeouts.delete(id); return origClearTimeout(id); };
    const st = window.__gfStats = { playedMediaMs: 0, playedWallMs: 0, lastTime: null, lastWall: performance.now(), createdListeners: 0, createdIntervals: 0, createdTimeouts: 0, listenerMap };
    const origAddWrap = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, fn, opts) { try { st.createdListeners++; } catch {} return origAddWrap.call(this, type, fn, opts); };
    const origCreateInt = window.setInterval;
    window.setInterval = (fn, ms, ...args) => { st.createdIntervals++; return origCreateInt(fn, ms, ...args); };
    const origCreateTo = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => { st.createdTimeouts++; return origCreateTo(fn, ms, ...args); };
    window.__gfStatsSnapshot = () => {
      const media = [...document.querySelectorAll('audio')];
      return {
        playedMediaMs: st.playedMediaMs, playedWallMs: st.playedWallMs,
        listeners: countFor(window) + countFor(document) + media.reduce((n, el) => n + countFor(el), 0),
        windowListeners: countFor(window), documentListeners: countFor(document), mediaListeners: media.reduce((n, el) => n + countFor(el), 0),
        activeIntervals: activeIntervals.size, activeTimeouts: activeTimeouts.size, createdIntervals: st.createdIntervals, createdTimeouts: st.createdTimeouts,
      };
    };
    // 200ms sampled real playback accumulator
    origSetInterval(() => {
      const now = performance.now();
      const audios = [...document.querySelectorAll('audio')];
      const a = audios.find((x) => !x.paused && !x.ended && x.readyState >= 2 && Number.isFinite(x.currentTime) && x.currentTime > 0);
      if (a) {
        const t = a.currentTime;
        if (st.lastTime !== null && t >= st.lastTime && t - st.lastTime <= 0.8) st.playedMediaMs += (t - st.lastTime) * 1000;
        st.lastTime = t;
        const wallDelta = now - st.lastWall;
        if (wallDelta > 0 && wallDelta < 1000) st.playedWallMs += wallDelta;
        st.lastWall = now;
      } else {
        st.lastTime = null;
        st.lastWall = now;
      }
    }, 200);
  } catch {}
}

// Runtime state
let context, primary;
const openPages = new Map(); // page -> {id, cdp, prevStats:{playedMediaMs,playedWallMs}, prevSwitches, errors:[]}
let nextPageId = 1;
const totals = { playedMediaMs: state.totalAccumulated?.playedMediaMs ?? 0, playedWallMs: state.totalAccumulated?.playedWallMs ?? 0, rangeSwitches: state.totalAccumulated?.rangeSwitches ?? 0 };
const events = [];
let expectedPlaying = false;
let abnormalPauses = 0, errorsTotal = 0, notPlayingSince = 0;
let bookId = null;
let sampleIndex = state.lastSampleIndex + 1;
let guardTriggered = null;
let exitCode = 0;
let stopping = false;
let restartMetrics = null;
let ownershipTransfers = 0;
let autoTransitions = { rangeSwitches: 0, chapterCrossings: 0 };
let finalSave = null;
let lastSampleMetrics = { chromiumRssKb: 0, chromiumCpuJiffies: 0, chromiumCpuPct: null, chromiumPids: 0, lastCpuAt: 0, lastCpuJiffies: 0 };
let opIndex = 0;
let lastOpAt = 0;

async function recordEvent(ev) {
  const row = { ts: new Date().toISOString(), elapsedSec: Math.round((Date.now() - startedAtMs) / 1000), ...ev };
  events.push(row);
  await appendFile(eventsPath, JSON.stringify(row) + '\n').catch(() => {});
}
async function sampleLine(row) { await appendFile(samplesPath, JSON.stringify(row) + '\n'); }

async function wirePage(p) {
  const id = nextPageId++;
  const rec = { id, cdp: null, prevStats: { playedMediaMs: 0, playedWallMs: 0 }, prevSwitches: 0, errors: [] };
  openPages.set(p, rec);
  p.setDefaultTimeout(30000);
  p.on('dialog', (d) => d.accept().catch(() => {}));
  p.on('pageerror', (e) => { rec.errors.push(String(e?.message ?? e).slice(0, 200)); errorsTotal++; });
  p.on('console', (m) => { if (m.type() === 'error') { rec.errors.push(m.text().slice(0, 200)); errorsTotal++; } });
  try { rec.cdp = await context.newCDPSession(p); await rec.cdp.send('Performance.enable'); } catch {}
  return rec;
}
async function rawPageStats(p) {
  const rec = openPages.get(p);
  if (!rec) return null;
  try {
    return await p.evaluate(() => {
      const snap = window.__gfStatsSnapshot ? window.__gfStatsSnapshot() : null;
      const ws = document.querySelector('.audioWorkspace.awPlayer');
      const audios = [...document.querySelectorAll('audio')];
      const playing = audios.filter((a) => !a.paused && !a.ended && a.readyState >= 2);
      const errEl = document.querySelector('.awError');
      const warnEl = document.querySelector('.awWarn');
      const noteEls = [...document.querySelectorAll('.awNote')].map((e) => e.textContent ?? '');
      const nowEl = document.querySelector('.awNow')?.textContent ?? '';
      return {
        snap,
        pageUrl: location.href,
        hasPlayer: Boolean(ws),
        dataRangeIndex: ws ? Number(ws.getAttribute('data-range-index')) : null,
        dataRangeSwitches: ws ? Number(ws.getAttribute('data-range-switches') ?? '0') : null,
        dataLastBoundaryMs: ws ? ws.getAttribute('data-last-boundary-ms') : null,
        dataLastPersistAt: ws ? ws.getAttribute('data-last-persist-at') : null,
        audioCount: audios.length,
        playingCount: playing.length,
        audio: audios[0] ? { paused: audios[0].paused, ended: audios[0].ended, readyState: audios[0].readyState, currentTimeMs: Math.round(audios[0].currentTime * 1000), durationMs: Number.isFinite(audios[0].duration) ? Math.round(audios[0].duration * 1000) : null, rate: audios[0].playbackRate, srcPrefix: String(audios[0].src || '').slice(0, 24) } : null,
        error: errEl ? (errEl.textContent ?? '').slice(0, 200) : '',
        warn: warnEl ? (warnEl.textContent ?? '').slice(0, 200) : '',
        note: noteEls.join(' | ').slice(0, 300),
        nowText: nowEl.slice(0, 240),
        bodyView: ws ? 'audio-player' : (document.querySelector('.audioWorkspace') ? 'audio-library' : (location.hash === '#texts' ? 'text' : 'other')),
        activeHost: ws ? 'audio-workspace' : (audios.length ? 'other-audio' : 'none'),
      };
    });
  } catch { return null; }
}
async function flushPage(p) {
  const rec = openPages.get(p);
  if (!rec) return;
  const raw = await rawPageStats(p);
  if (!raw) return;
  if (raw.snap) {
    const dMedia = raw.snap.playedMediaMs >= rec.prevStats.playedMediaMs ? raw.snap.playedMediaMs - rec.prevStats.playedMediaMs : raw.snap.playedMediaMs;
    const dWall = raw.snap.playedWallMs >= rec.prevStats.playedWallMs ? raw.snap.playedWallMs - rec.prevStats.playedWallMs : raw.snap.playedWallMs;
    totals.playedMediaMs += Math.max(0, dMedia);
    totals.playedWallMs += Math.max(0, dWall);
    rec.prevStats = { playedMediaMs: raw.snap.playedMediaMs, playedWallMs: raw.snap.playedWallMs };
  }
  if (raw.dataRangeSwitches !== null) {
    const cur = raw.dataRangeSwitches;
    const delta = cur >= rec.prevSwitches ? cur - rec.prevSwitches : cur;
    totals.rangeSwitches += Math.max(0, delta);
    rec.prevSwitches = cur;
  }
}
async function flushAllPages() { for (const p of [...openPages.keys()]) await flushPage(p); }

async function readAudioDb(p) {
  try {
    return await p.evaluate(async () => {
      const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
      const gets = async (s) => new Promise((ok) => { if (!d.objectStoreNames.contains(s)) return ok([]); const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => ok([]); });
      const counts = {};
      for (const s of ['books', 'assets', 'chapters', 'subtitles', 'progress', 'staging', 'blobs']) {
        if (!d.objectStoreNames.contains(s)) { counts[s] = 0; continue; }
        counts[s] = await new Promise((ok) => { const r = d.transaction(s).objectStore(s).count(); r.onsuccess = () => ok(r.result); r.onerror = () => ok(0); });
      }
      const books = await gets('books'), assets = await gets('assets'), progress = await gets('progress');
      const book = books.find((b) => b.title === 'Endurance Audio') ?? books[0];
      const prog = progress.find((x) => x.bookId === book?.id);
      const asset = prog ? assets.find((a) => a.id === prog.assetId) : undefined;
      let estimate = { usage: null, quota: null };
      try { const e = await navigator.storage.estimate(); estimate = { usage: e.usage ?? null, quota: e.quota ?? null }; } catch {}
      d.close();
      return {
        counts, books: books.map((b) => ({ id: b.id, title: b.title, chapterCount: b.chapterCount, structureRevision: b.structureRevision, revision: b.revision })),
        progress: prog ? { bookId: prog.bookId, chapterIndex: prog.chapterIndex, chapterId: prog.chapterId, rangeIndex: prog.rangeIndex, rangeId: prog.rangeId, rangeStartMs: prog.rangeStartMs, rangeEndMs: prog.rangeEndMs, offsetInRangeMs: prog.offsetInRangeMs, absoluteMediaMs: prog.absoluteMediaMs, assetId: prog.assetId, assetVersion: prog.assetVersion, playbackRate: prog.playbackRate, revision: prog.revision, writerFence: prog.writerFence, writerId: prog.writerId, structureRevision: prog.structureRevision, needsReview: prog.needsReview, updatedAt: prog.updatedAt } : null,
        asset: asset ? { id: asset.id, fileName: asset.fileName, sizeBytes: asset.sizeBytes, durationMs: asset.durationMs, storage: asset.storage, contentSha256: asset.contentSha256 } : null,
        estimate,
      };
    });
  } catch { return null; }
}
async function readCdpMetrics(p) {
  const rec = openPages.get(p);
  if (!rec?.cdp) return null;
  try {
    const { metrics } = await rec.cdp.send('Performance.getMetrics');
    const o = {};
    for (const m of metrics) o[m.name] = m.value;
    return { jsHeapUsedMB: (o.JSHeapUsedSize ?? 0) / (1024 * 1024), jsHeapTotalMB: (o.JSHeapTotalSize ?? 0) / (1024 * 1024), nodes: o.Nodes ?? null, documents: o.Documents ?? null, layoutCount: o.LayoutCount ?? null };
  } catch { return null; }
}

function resourceSample() {
  const mem = readMemInfo();
  const tempC = readTempC();
  const diskFreeB = diskFreeBytes();
  const root = findChromiumRoot();
  const tree = readProcTree(root);
  const now = Date.now();
  let cpuPct = null;
  if (lastSampleMetrics.lastCpuAt && tree.cpuJiffies >= lastSampleMetrics.lastCpuJiffies) {
    const tickHz = 100;
    const dt = (now - lastSampleMetrics.lastCpuAt) / 1000;
    if (dt > 0) cpuPct = ((tree.cpuJiffies - lastSampleMetrics.lastCpuJiffies) / tickHz / dt) * 100;
  }
  lastSampleMetrics = { ...lastSampleMetrics, chromiumRssKb: tree.rssKb, chromiumCpuJiffies: tree.cpuJiffies, chromiumCpuPct: cpuPct, chromiumPids: tree.pids, lastCpuAt: now, lastCpuJiffies: tree.cpuJiffies, chromiumRootPid: root };
  const swapActivityNow = readSwapActivityPages();
  const swapActivityDeltaPages = swapActivityNow === null || baselineSwapActivity === null ? 0 : Math.max(0, swapActivityNow - baselineSwapActivity);
  const swapUsedDeltaPages = mem.swapUsedPages - baselineMem.swapUsedPages;
  const ownSwapPages = tree.swapKb / 4;
  if (baselineOwnSwapPages === null && root) { baselineOwnSwapPages = ownSwapPages; guard.baseline.ownChromiumSwapPages = ownSwapPages; }
  const ownSwapDeltaPages = baselineOwnSwapPages === null ? 0 : ownSwapPages - baselineOwnSwapPages;
  let guardViolation = null;
  if (mem.memAvailableMb < guard.limits.memAvailableMinMb) guardViolation = `MemAvailable ${mem.memAvailableMb.toFixed(0)}MB < ${guard.limits.memAvailableMinMb}MB`;
  if (tempC !== null && tempC >= guard.limits.tempMaxC) guardViolation = `temp ${tempC.toFixed(1)}C >= ${guard.limits.tempMaxC}C`;
  if (diskFreeB !== null && diskFreeB < guard.limits.diskFreeMinBytes) guardViolation = `diskFree ${(diskFreeB / 1048576).toFixed(0)}MB < 5GiB`;
  // Own Chromium process-group swap delta is the actionable test resource guard on this shared host;
  // global swap activity from unrelated services is retained separately as a diagnostic field.
  const swapDeltaPages = ownSwapDeltaPages;
  if (ownSwapDeltaPages > guard.limits.swapDeltaMaxPages) guardViolation = `chromiumSwapDelta ${ownSwapDeltaPages.toFixed(0)} pages > ${guard.limits.swapDeltaMaxPages}`;
  return { mem, tempC, diskFreeBytes: diskFreeB, swapDeltaPages, ownSwapDeltaPages, swapActivityDeltaPages, swapUsedDeltaPages, guardViolation, chromiumRssKb: tree.rssKb, chromiumSwapKb: tree.swapKb, chromiumCpuPct: cpuPct, chromiumPids: tree.pids, chromiumRootPid: root };
}

async function launchBrowser() {
  context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium',
    headless: true,
    viewport: { width: 1280, height: 900 },
    args: ['--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  });
  await context.addInitScript(statsInit);
  const pages = context.pages();
  primary = pages[0] ?? await context.newPage();
  await wirePage(primary);
  return primary;
}
async function openAudioWorkspace(p) {
  await p.goto(url + '/?book=F-B#audio');
  await p.locator('.audioWorkspace h1').waitFor({ timeout: 20000 });
  await delay(250);
}
async function openBook(p, title = 'Endurance Audio') {
  await p.locator('.awBookCard').filter({ hasText: title }).getByRole('button', { name: '打开收听' }).click();
  await p.locator('.awPlayer').waitFor({ timeout: 15000 });
  await p.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 12000 });
  await delay(220);
  await p.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 5000 });
}
async function importFixture(p, files) {
  await p.getByRole('button', { name: /导入音频/ }).click();
  await p.getByLabel('Audio import files').setInputFiles(files);
  await p.getByRole('button', { name: '解析并预览', exact: true }).click();
  await p.locator('.awPreview').waitFor({ timeout: 60000 });
  await p.getByLabel('Audio title').fill('Endurance Audio');
  await p.getByLabel('Confirm audio import').click();
  await p.locator('.awBookCard').filter({ hasText: 'Endurance Audio' }).waitFor({ timeout: 60000 });
}
async function setSeek(p, value) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await p.getByLabel('Audio seek').evaluate((el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    await delay(180);
    const ok = await p.evaluate((v) => { const a = document.querySelector('.awPlayer audio'); return a && Math.abs(Math.round(a.currentTime * 1000) - v) < 150; }, value);
    if (ok) { await delay(120); return true; }
  }
  return false;
}
async function startPlay(p) {
  if (await p.getByLabel('Play local audio').count()) await p.getByLabel('Play local audio').click();
  await p.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && !a.paused && !a.ended && a.readyState >= 2; }, null, { timeout: 8000 });
}
async function pausePlay(p) {
  if (await p.getByLabel('Pause local audio').count()) await p.getByLabel('Pause local audio').click();
  await delay(350);
}
async function audioState(p) {
  try {
    return await p.evaluate(() => {
      const ws = document.querySelector('.audioWorkspace.awPlayer');
      const a = document.querySelector('.awPlayer audio');
      if (!ws || !a) return { present: false };
      return { present: true, paused: a.paused, ended: a.ended, readyState: a.readyState, currentTimeMs: Math.round(a.currentTime * 1000), rate: a.playbackRate, rangeIndex: Number(ws.getAttribute('data-range-index')), switches: Number(ws.getAttribute('data-range-switches') ?? '0'), note: [...document.querySelectorAll('.awNote')].map((e) => e.textContent ?? '').join(' | '), error: document.querySelector('.awError')?.textContent ?? '' };
    });
  } catch { return { present: false }; }
}
async function ensurePlaying() {
  if (!primary || stopping) return;
  const st = await audioState(primary);
  if (!st.present) return;
  if (!st.paused && !st.ended) return;
  // If at end of final chapter, cycle to chapter 0 before restarting.
  const prog = await readAudioDb(primary);
  const chCount = prog?.books?.[0]?.chapterCount ?? 1;
  if (st.ended && prog?.progress && prog.progress.chapterIndex >= chCount - 1) {
    await primary.getByLabel('Audio chapter select').selectOption('0');
    await delay(300);
    await setSeek(primary, 0);
  } else if (prog?.progress && st.currentTimeMs >= 290000) {
    await primary.getByLabel('Audio chapter select').selectOption('0');
    await delay(300);
    await setSeek(primary, 0);
  }
  if (await primary.getByLabel('Play local audio').count()) {
    await primary.getByLabel('Play local audio').click().catch(() => {});
    await delay(300);
  }
}

// Operations
async function opRate(p, rate) {
  await p.getByLabel('Audio playback rate').selectOption(String(rate));
  await delay(250);
  await recordEvent({ type: 'rate', rate });
}
async function opPauseResume(p) {
  expectedPlaying = false;
  const before = await audioState(p);
  await pausePlay(p);
  await delay(1800);
  const prog = await readAudioDb(p);
  const after = await audioState(p);
  expectedPlaying = true;
  await startPlay(p);
  await recordEvent({ type: 'pause_resume', mediaBeforeMs: before.currentTimeMs, pausedMediaMs: after.currentTimeMs, persistedOffsetMs: prog?.progress?.offsetInRangeMs ?? null, resumed: true });
}
async function opBoundary(p, mode) {
  // mode 'range': chapter 0 range 0 -> auto switch to range 1; 'chapter': chapter 0 range 1 -> auto cross to chapter 1.
  await p.getByLabel('Audio chapter select').selectOption('0');
  await delay(350);
  if (mode === 'chapter') {
    const label = await p.locator('[aria-label="Next audio range"]').count();
    if (label) {
      const disabled = await p.getByLabel('Next audio range').isDisabled().catch(() => true);
      if (!disabled) await p.getByLabel('Next audio range').click();
      await delay(350);
    }
  }
  const ok = await setSeek(p, 298400);
  if (!ok) { await recordEvent({ type: 'boundary_error', mode, reason: 'seek_failed' }); return; }
  expectedPlaying = true;
  if ((await audioState(p)).paused) await startPlay(p);
  const before = await audioState(p);
  const deadline = Date.now() + Math.max(12000, Math.round(9000 / Math.max(0.5, before.rate ?? 1)));
  let after = before;
  while (Date.now() < deadline) {
    await delay(350);
    after = await audioState(p);
    if (mode === 'range' && after.rangeIndex >= 1) break;
    if (mode === 'chapter') {
      const dbg = await readAudioDb(p);
      if (dbg?.progress?.chapterIndex >= 1) break;
    }
  }
  const dbg = await readAudioDb(p);
  const passed = mode === 'range' ? after.rangeIndex >= 1 : (dbg?.progress?.chapterIndex ?? 0) >= 1;
  if (passed) {
    if (mode === 'range') autoTransitions.rangeSwitches++; else autoTransitions.chapterCrossings++;
    await recordEvent({ type: 'auto_boundary', mode, passed, beforeRangeIndex: before.rangeIndex, afterRangeIndex: after.rangeIndex, afterChapterIndex: dbg?.progress?.chapterIndex ?? null, switches: after.switches, assetId: dbg?.progress?.assetId ?? null, rangeId: dbg?.progress?.rangeId ?? null });
  } else {
    await recordEvent({ type: 'auto_boundary', mode, passed: false, beforeRangeIndex: before.rangeIndex, afterRangeIndex: after.rangeIndex, afterChapterIndex: dbg?.progress?.chapterIndex ?? null, switches: after.switches });
    // recover to a playable state
    await p.getByLabel('Audio chapter select').selectOption('0'); await delay(300); await setSeek(p, 0); await startPlay(p).catch(() => {});
  }
  if (passed) {
    // Continue from the newly entered range/chapter for a little then ensure playing.
    await delay(500);
    if ((await audioState(p)).paused) await startPlay(p).catch(() => {});
  }
}
async function opLibraryRefresh(p) {
  expectedPlaying = false;
  await pausePlay(p);
  await p.getByRole('button', { name: /返回音频书库/ }).click();
  await p.locator('.awBookCard').filter({ hasText: 'Endurance Audio' }).waitFor({ timeout: 12000 });
  await delay(500);
  await flushPage(p);
  await openBook(p, 'Endurance Audio');
  const dbg = await readAudioDb(p);
  const st = await audioState(p);
  expectedPlaying = true;
  await startPlay(p);
  await recordEvent({ type: 'library_refresh', restoredOffsetMs: dbg?.progress?.offsetInRangeMs ?? null, mediaMs: st.currentTimeMs, pausedBeforeResume: st.paused, rangeId: dbg?.progress?.rangeId ?? null, assetId: dbg?.progress?.assetId ?? null });
}
async function opJumpChapter(p, target) {
  await p.getByLabel('Audio chapter select').selectOption(String(target));
  await delay(350);
  await setSeek(p, 0);
  if ((await audioState(p)).paused) await startPlay(p);
  await recordEvent({ type: 'jump_chapter', target });
}
async function opOwnershipTransfer(reason) {
  expectedPlaying = true;
  const oldP = primary;
  const fenceBefore = (await readAudioDb(oldP))?.progress?.writerFence ?? null;
  const beforeState = await audioState(oldP);
  await flushPage(oldP);
  const newP = await context.newPage();
  await wirePage(newP);
  await openAudioWorkspace(newP);
  await openBook(newP, 'Endurance Audio');
  await newP.getByLabel('Audio chapter select').selectOption('0');
  await delay(300);
  await newP.getByLabel('Audio playback rate').selectOption('1');
  await setSeek(newP, 12000);
  await startPlay(newP);
  await delay(2200); // old tab's next persist hits stale fence and stops
  const oldAfter = await audioState(oldP);
  const oldProg = await readAudioDb(newP);
  const staleNotice = /另一标签页|another tab/i.test(oldAfter.note ?? '');
  ownershipTransfers++;
  await flushPage(oldP);
  openPages.delete(oldP);
  await oldP.close().catch(() => {});
  primary = newP;
  await startPlay(primary).catch(() => {});
  await recordEvent({ type: 'ownership_transfer', reason, newPageId: openPages.get(primary)?.id ?? null, fenceBefore, fenceAfter: oldProg?.progress?.writerFence ?? null, oldTabStopped: Boolean(oldAfter.paused), oldTabStaleNotice: staleNotice, oldTabMediaBeforeMs: beforeState.currentTimeMs, oldTabMediaAfterMs: oldAfter.currentTimeMs, newTabMediaMs: (await audioState(primary)).currentTimeMs, assetId: oldProg?.progress?.assetId, rangeId: oldProg?.progress?.rangeId });
  expectedPlaying = true;
}
async function pauseAndSaveFinal(p, label) {
  expectedPlaying = false;
  const before = await audioState(p);
  const mediaBeforePauseMs = before.currentTimeMs;
  if (before.present && !before.paused) await pausePlay(p);
  await delay(450);
  await flushPage(p);
  const dbg = await readAudioDb(p);
  const st = await audioState(p);
  const prog = dbg?.progress;
  const persistedAbsolute = (prog?.rangeStartMs ?? 0) + (prog?.offsetInRangeMs ?? 0);
  const result = {
    label, mediaBeforePauseMs, mediaMs: mediaBeforePauseMs, mediaAfterPauseMs: st.currentTimeMs, paused: st.paused, offsetInRangeMs: prog?.offsetInRangeMs ?? null,
    rangeStartMs: prog?.rangeStartMs ?? null, rangeEndMs: prog?.rangeEndMs ?? null, absoluteMediaMs: prog?.absoluteMediaMs ?? null,
    assetId: prog?.assetId ?? null, rangeId: prog?.rangeId ?? null, chapterIndex: prog?.chapterIndex ?? null, rangeIndex: prog?.rangeIndex ?? null,
    playbackRate: prog?.playbackRate ?? null, revision: prog?.revision ?? null, updatedAt: prog?.updatedAt ?? null,
    mediaErrorMs: mediaBeforePauseMs - persistedAbsolute,
  };
  return result;
}

async function sample(tag = 'periodic') {
  const now = Date.now();
  const elapsedSec = Math.round((now - startedAtMs) / 1000);
  const remainingSec = Math.round((plannedEndMs - now) / 1000);
  await flushAllPages();
  const p = primary;
  const raw = p ? await rawPageStats(p) : null;
  const dbg = p ? await readAudioDb(p) : null;
  const cdp = p ? await readCdpMetrics(p) : null;
  const res = resourceSample();
  // combine listener/timer stats across open pages
  let listenerTotals = { listeners: 0, windowListeners: 0, documentListeners: 0, mediaListeners: 0, activeIntervals: 0, activeTimeouts: 0 };
  for (const pg of openPages.keys()) {
    const r = await rawPageStats(pg);
    if (r?.snap) for (const k of Object.keys(listenerTotals)) listenerTotals[k] += r.snap[k] ?? 0;
  }
  const physicalProfileBytes = await dirBytes(profile);
  const progress = dbg?.progress ?? null;
  const asset = dbg?.asset ?? null;
  const audio = raw?.audio ?? null;
  const playing = Boolean(audio && !audio.paused && !audio.ended && audio.readyState >= 2);
  const status = raw?.error ? 'error' : (raw?.hasPlayer ? (playing ? 'playing' : (audio?.paused ? 'paused' : 'buffering_or_ended')) : (raw?.bodyView === 'audio-library' ? 'library' : 'no-player'));
  if (expectedPlaying && !playing) {
    if (!notPlayingSince) notPlayingSince = now;
    if (now - notPlayingSince > 2500) { abnormalPauses++; notPlayingSince = 0; }
  } else notPlayingSince = 0;
  const row = {
    tag, sampleIndex, ts: new Date(now).toISOString(), wallElapsedSec: elapsedSec, remainingSec, pid: process.pid,
    effectivePlaybackSec: Number((totals.playedMediaMs / 1000).toFixed(3)), effectivePlayingWallSec: Number((totals.playedWallMs / 1000).toFixed(3)),
    currentTimeMs: audio?.currentTimeMs ?? null, audioDurationMs: audio?.durationMs ?? null, playbackRate: audio?.rate ?? progress?.playbackRate ?? null,
    chapterIndex: progress?.chapterIndex ?? null, rangeIndex: progress?.rangeIndex ?? raw?.dataRangeIndex ?? null,
    rangeId: progress?.rangeId ?? null, rangeStartMs: progress?.rangeStartMs ?? null, rangeEndMs: progress?.rangeEndMs ?? null,
    offsetInRangeMs: progress?.offsetInRangeMs ?? null, absoluteMediaMs: progress?.absoluteMediaMs ?? null,
    assetId: progress?.assetId ?? null, assetFileName: asset?.fileName ?? null, assetVersion: progress?.assetVersion ?? null,
    structureRevision: progress?.structureRevision ?? null, progressRevision: progress?.revision ?? null, writerFence: progress?.writerFence ?? null,
    domRangeSwitches: raw?.dataRangeSwitches ?? null, lastBoundaryMs: raw?.dataLastBoundaryMs ?? null,
    status, expectedPlaying, abnormalPauses, errorsTotal, pageErrors: [...openPages.values()].reduce((n, r) => n + r.errors.length, 0),
    listenerTotals, activeHost: raw?.activeHost ?? 'none', audioCount: raw?.audioCount ?? 0, playingCount: raw?.playingCount ?? 0,
    audioSrcPrefix: audio?.srcPrefix ?? '', lastPersistAt: raw?.dataLastPersistAt ?? null, dbProgressUpdatedAt: progress?.updatedAt ?? null,
    needsReview: Boolean(progress?.needsReview), warning: raw?.warn ?? '', error: raw?.error ?? '',
    chromiumRssMb: Number((res.chromiumRssKb / 1024).toFixed(1)), chromiumCpuPct: res.chromiumCpuPct === null ? null : Number(res.chromiumCpuPct.toFixed(1)),
    chromiumPids: res.chromiumPids, chromiumRootPid: res.chromiumRootPid ?? null,
    jsHeapUsedMb: cdp ? Number(cdp.jsHeapUsedMB.toFixed(2)) : null, jsHeapTotalMb: cdp ? Number(cdp.jsHeapTotalMB.toFixed(2)) : null,
    jsNodes: cdp?.nodes ?? null, jsDocuments: cdp?.documents ?? null,
    tempC: res.tempC, memAvailableMb: Number(res.mem.memAvailableMb.toFixed(1)), swapUsedPages: res.mem.swapUsedPages, swapDeltaPages: res.swapDeltaPages, ownSwapDeltaPages: res.ownSwapDeltaPages, chromiumSwapKb: res.chromiumSwapKb, swapActivityDeltaPages: res.swapActivityDeltaPages, swapUsedDeltaPages: res.swapUsedDeltaPages,
    diskFreeMb: res.diskFreeBytes === null ? null : Number((res.diskFreeBytes / 1048576).toFixed(0)),
    physicalStorage: { originUsageBytes: dbg?.estimate?.usage ?? null, originQuotaBytes: dbg?.estimate?.quota ?? null, profileBytes: physicalProfileBytes },
    logicalRecords: dbg?.counts ?? null, bookStructure: dbg?.books?.[0] ?? null,
    ownershipTransfers, autoTransitions: { ...autoTransitions }, guardTriggered: res.guardViolation ?? null,
  };
  if (res.guardViolation && !guardTriggered) { guardTriggered = { at: new Date().toISOString(), elapsedSec, reason: res.guardViolation }; guard.triggered = guardTriggered; }
  row.switchCount = totals.rangeSwitches;
  await sampleLine(row);
  lastSampleMetrics.lastChromium = { rssKb: res.chromiumRssKb, cpuPct: res.chromiumCpuPct };
  await saveState({ status: 'running', lastSampleIndex: sampleIndex, totalAccumulated: { ...totals }, guardTriggered, elapsedSec, plannedEndMs });
  sampleIndex++;
  return row;
}

async function fullRestartRecovery() {
  const p = primary;
  const before = await pauseAndSaveFinal(p, 'pre-restart');
  await flushAllPages();
  await recordEvent({ type: 'restart_begin', summary: before });
  await context.close().catch(() => {});
  context = null; primary = null; openPages.clear();
  await delay(1200);
  await launchBrowser();
  await openAudioWorkspace(primary);
  await openBook(primary, 'Endurance Audio');
  const st = await audioState(primary);
  const dbg = await readAudioDb(primary);
  const progAfter = dbg?.progress ?? null;
  const seekError = st.currentTimeMs - ((progAfter?.rangeStartMs ?? 0) + (progAfter?.offsetInRangeMs ?? 0));
  restartMetrics = {
    atSeconds: Math.round((Date.now() - startedAtMs) / 1000),
    before: { mediaMs: before.mediaMs, offsetInRangeMs: before.offsetInRangeMs, absoluteMediaMs: before.absoluteMediaMs, assetId: before.assetId, rangeId: before.rangeId, rate: before.playbackRate, revision: before.revision, paused: before.paused },
    after: { restoredOffsetMs: progAfter?.offsetInRangeMs ?? null, restoredMediaMs: st.currentTimeMs, assetId: progAfter?.assetId ?? null, rangeId: progAfter?.rangeId ?? null, rate: progAfter?.playbackRate ?? null, paused: st.paused, revision: progAfter?.revision ?? null, writerFence: progAfter?.writerFence ?? null },
    seekErrorMs: seekError, offsetDeltaMs: (progAfter?.offsetInRangeMs ?? 0) - before.offsetInRangeMs,
    identityPreserved: progAfter?.assetId === before.assetId && progAfter?.rangeId === before.rangeId,
    paused: st.paused, notes: st.note, error: st.error,
  };
  await recordEvent({ type: 'restart_complete', ...restartMetrics });
  expectedPlaying = true;
  await startPlay(primary);
}

async function runOperation() {
  const p = primary;
  const cycle = [
    { type: 'rate', rate: 1.25 }, { type: 'boundary', mode: 'range' }, { type: 'rate', rate: 2 }, { type: 'boundary', mode: 'chapter' },
    { type: 'pause_resume' }, { type: 'rate', rate: 0.5 }, { type: 'library_refresh' }, { type: 'rate', rate: 1.5 },
    { type: 'jump_chapter', target: 1 }, { type: 'rate', rate: 2.5 }, { type: 'boundary', mode: 'range' }, { type: 'rate', rate: 1 },
  ];
  const item = cycle[opIndex % cycle.length];
  opIndex++;
  try {
    if (item.type === 'rate') await opRate(p, item.rate);
    else if (item.type === 'boundary') await opBoundary(p, item.mode);
    else if (item.type === 'pause_resume') await opPauseResume(p);
    else if (item.type === 'library_refresh') await opLibraryRefresh(p);
    else if (item.type === 'jump_chapter') await opJumpChapter(p, item.target);
  } catch (e) {
    errorsTotal++;
    await recordEvent({ type: 'operation_error', operation: item, error: String(e?.stack ?? e).slice(0, 800) });
    expectedPlaying = true;
    await ensurePlaying().catch(() => {});
  }
}

let sigStop = null;
process.on('SIGINT', () => { sigStop = 'SIGINT'; });
process.on('SIGTERM', () => { sigStop = 'SIGTERM'; });

try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  const needSetup = !(resume && existsSync(samplesPath));
  await launchBrowser();
  if (needSetup) {
    await openAudioWorkspace(primary);
    const fixtures = [];
    for (let i = 0; i < 4; i++) {
      const f = resolve(work, `endurance-ch${i + 1}.wav`);
      await writeFile(f, wavTone(300, 8000, 196 + i * 55, 16));
      fixtures.push(f);
    }
    await importFixture(primary, fixtures);
    await openBook(primary, 'Endurance Audio');
    // Merge chapter 0+1 -> multi-range chapter for range switching; keeps total chapters 3.
    await primary.getByLabel('Audio chapter select').selectOption('1');
    await delay(300);
    await primary.getByLabel('Merge previous audio chapter').click();
    await delay(900);
    let dbg = await readAudioDb(primary);
    if (!dbg?.books?.[0] || dbg.books[0].chapterCount !== 3) throw Error('SETUP_MERGE_FAILED ' + JSON.stringify(dbg?.books));
    // Reopen to settle merged structure and restore progress.
    if (await primary.getByRole('button', { name: /返回音频书库/ }).count()) { await primary.getByRole('button', { name: /返回音频书库/ }).click(); await primary.locator('.awBookCard').filter({ hasText: 'Endurance Audio' }).waitFor(); }
    await openBook(primary, 'Endurance Audio');
    await primary.getByLabel('Audio chapter select').selectOption('0');
    await delay(300);
    await primary.getByLabel('Audio playback rate').selectOption('1');
    await setSeek(primary, 0);
    expectedPlaying = true;
    await startPlay(primary);
    bookId = dbg.books[0].id;
    await recordEvent({ type: 'setup_complete', bookId, fixtures: 4, chapterCount: 3, sampleMs, durationSec, plannedEndMs: new Date(plannedEndMs).toISOString() });
  } else {
    await context.close().catch(() => {});
    context = await chromium.launchPersistentContext(profile, { executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true, viewport: { width: 1280, height: 900 } });
    await context.addInitScript(statsInit);
    primary = context.pages()[0] ?? await context.newPage();
    await wirePage(primary);
    await openAudioWorkspace(primary);
    await openBook(primary, 'Endurance Audio');
    expectedPlaying = true;
    await startPlay(primary);
    await recordEvent({ type: 'resume_after_restart', note: 'resumed same run from persisted state/profile' });
  }
  await saveState({ status: 'running' });
  // Initial sample
  await sample('initial');

  const opIntervalMs = Math.max(15000, Math.min(120000, Number(process.env.GF_ENDURANCE_OP_MS ?? 75000)));
  const restartAtMs = plannedEndMs - Math.max(15000, Math.min(100000, durationSec * 1000 * 0.05));
  const transfer1AtMs = startedAtMs + Math.max(8000, durationSec * 1000 * 0.22);
  const transfer2AtMs = startedAtMs + Math.max(16000, durationSec * 1000 * 0.52);
  let transfersDone = 0, restarted = false, lastGuardCheck = 0, lastEnsure = 0, lastSampleAt = Date.now();
  while (Date.now() < plannedEndMs && !guardTriggered && !sigStop) {
    const now = Date.now();
    if (now - lastGuardCheck >= 5000) {
      lastGuardCheck = now;
      const res = resourceSample();
      if (res.guardViolation) { guardTriggered = { at: new Date().toISOString(), elapsedSec: Math.round((now - startedAtMs) / 1000), reason: res.guardViolation }; guard.triggered = guardTriggered; break; }
    }
    if (!restarted && now >= restartAtMs && now < plannedEndMs - 5000) {
      restarted = true;
      expectedPlaying = false;
      await fullRestartRecovery().catch(async (e) => { errorsTotal++; await recordEvent({ type: 'restart_error', error: String(e?.stack ?? e).slice(0, 1000) }); expectedPlaying = true; });
      lastSampleAt = Date.now();
      await sample('post-restart');
      continue;
    }
    if (transfersDone === 0 && now >= transfer1AtMs && now >= lastOpAt + 8000) {
      transfersDone = 1; lastOpAt = now;
      await opOwnershipTransfer('scheduled-1').catch(async (e) => { errorsTotal++; await recordEvent({ type: 'ownership_transfer_error', error: String(e?.stack ?? e).slice(0, 800) }); });
      continue;
    }
    if (transfersDone === 1 && now >= transfer2AtMs && now >= lastOpAt + 8000) {
      transfersDone = 2; lastOpAt = now;
      await opOwnershipTransfer('scheduled-2').catch(async (e) => { errorsTotal++; await recordEvent({ type: 'ownership_transfer_error', error: String(e?.stack ?? e).slice(0, 800) }); });
      continue;
    }
    if (now >= plannedEndMs - 3500) break;
    if (now - lastOpAt >= opIntervalMs && now < plannedEndMs - 3000) {
      lastOpAt = now;
      await runOperation();
      continue;
    }
    if (expectedPlaying && now - lastEnsure >= 1000) {
      lastEnsure = now;
      const st = await audioState(primary);
      if (st.present && (st.paused || st.ended)) await ensurePlaying().catch(() => {});
    }
    if (now - lastSampleAt >= sampleMs) {
      lastSampleAt = now;
      await sample('periodic');
    }
    await delay(200);
  }
  if (guardTriggered) {
    await recordEvent({ type: 'guard_stopped', ...guardTriggered });
    exitCode = 2;
  } else if (sigStop) {
    await recordEvent({ type: 'signal_stop', signal: sigStop });
    exitCode = 3;
  } else exitCode = 0;
  // Final save and final sample
  expectedPlaying = false;
  try {
    finalSave = await pauseAndSaveFinal(primary, 'final');
    await recordEvent({ type: 'final_save', ...finalSave });
  } catch (e) { await recordEvent({ type: 'final_save_error', error: String(e?.stack ?? e).slice(0, 800) }); }
  await sample('final').catch(() => {});
  await context?.close().catch(() => {});
  context = null;
  const finishedAt = new Date().toISOString();
  const summary = {
    status: guardTriggered ? 'guard_stopped' : sigStop ? 'interrupted' : 'completed',
    exitCode, startedAt: state.startedAt, finishedAt, plannedDurationSec: durationSec, actualElapsedSec: Math.round((Date.now() - startedAtMs) / 1000),
    sampleIntervalMs: sampleMs, samplesPath, eventsPath, sampleCount: sampleIndex, pid: process.pid, version,
    browser: 'chromium ' + (await (async () => { try { return execFileSync(process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', ['--version'], { encoding: 'utf8' }).trim(); } catch { return 'unknown'; } })()),
    totals: { playedMediaSec: Number((totals.playedMediaMs / 1000).toFixed(3)), playedWallSec: Number((totals.playedWallMs / 1000).toFixed(3)), rangeSwitches: totals.rangeSwitches },
    autoTransitions: { ...autoTransitions }, ownershipTransfers, restartMetrics, finalSave,
    abnormalPauses, errorsTotal, guardTriggered, guard, eventsFile: eventsPath, resumableStatePath: statePath, profilePath: profile, profileRetained: state.status === 'interrupted',
    lastResource: (() => { const r = resourceSample(); return { tempC: r.tempC, memAvailableMb: Number(r.mem.memAvailableMb.toFixed(1)), swapDeltaPages: r.swapDeltaPages, swapActivityDeltaPages: r.swapActivityDeltaPages, swapUsedDeltaPages: r.swapUsedDeltaPages, diskFreeMb: r.diskFreeBytes === null ? null : Number((r.diskFreeBytes / 1048576).toFixed(0)), chromiumRssMb: Number((r.chromiumRssKb / 1024).toFixed(1)), chromiumCpuPct: r.chromiumCpuPct, rootPid: r.chromiumRootPid }; })(),
  };
  await writeFile(summaryPath, JSON.stringify(summary, null, 2));
  await writeFile(metaPath, JSON.stringify({ ...state, status: summary.status, exitCode, finishedAt, samplesPath, eventsPath, actualElapsedSec: summary.actualElapsedSec, pid: process.pid }, null, 2));
  await saveState({ status: summary.status, exitCode, finishedAt, totalAccumulated: { ...totals }, lastSampleIndex: sampleIndex - 1 });
  console.log('ENDURANCE', JSON.stringify({ status: summary.status, exitCode, actualElapsedSec: summary.actualElapsedSec, samples: sampleIndex, totals: summary.totals, autoTransitions, ownershipTransfers, restart: restartMetrics ? { seekErrorMs: restartMetrics.seekErrorMs, identityPreserved: restartMetrics.identityPreserved, paused: restartMetrics.paused } : null, finalSave, abnormalPauses, errorsTotal, guardTriggered }));
} catch (e) {
  exitCode = 1;
  await recordEvent({ type: 'fatal_error', error: String(e?.stack ?? e).slice(0, 2000) }).catch(() => {});
  await writeFile(summaryPath, JSON.stringify({ status: 'failed', exitCode, error: String(e?.stack ?? e).slice(0, 2000), startedAt: state.startedAt, finishedAt: new Date().toISOString(), samplesPath, eventsPath, sampleCount: sampleIndex }, null, 2)).catch(() => {});
  await writeFile(metaPath, JSON.stringify({ ...state, status: 'failed', exitCode, samplesPath, eventsPath }, null, 2)).catch(() => {});
  await saveState({ status: 'failed', exitCode }).catch(() => {});
  console.error('ENDURANCE FAILED', e);
  process.exitCode = 1;
} finally {
  await context?.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
  if (state.status === 'completed' || state.status === 'guard_stopped' || state.status === 'failed') await rm(profile, { recursive: true, force: true }).catch(() => {});
}
process.exitCode = exitCode;
