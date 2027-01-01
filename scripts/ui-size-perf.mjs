#!/usr/bin/env node
/**
 * Phase II-5 §12 build-size / lazy-loading / UI performance evidence.
 * - Static chunk raw/gzip inventory (including before/after comparison to the recorded baseline player chunk).
 * - Real Chromium (gzip static transfer + CDP encodedDataLength): initial player, first ASR, first texts,
 *   first translation workspace, navigation request deltas, audio host/controller/listener/timer counters.
 * - Verifies lazy loading does not rebuild a playing playback Controller and keeps a single audio host.
 */
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';

const outDir = resolve('docs/evidence/phase-ii-5');
await mkdir(outDir, { recursive: true });
const port = Number(process.env.GF_UI_PERF_PORT ?? 4314);
const url = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = {
  startedAt: new Date().toISOString(), browser: '',
  baseline: {
    source: 'recorded before Phase II-5 lazy-loading work (player chunk reported as ~677.60 kB raw / ~209.92 kB gzip)',
    playerChunkRawBytes: 677600, playerChunkGzipBytes: 209920,
    playerChunkRawKbDecimal: 677.60, playerChunkGzipKbDecimal: 209.92,
    unitNote: 'baseline numbers are decimal kB as printed by Vite (bytes/1000); KiBI is bytes/1024. Compare with identical method.',
  },
  chunks: [],
  phases: {},
  audioHosts: {},
  counters: {},
  initialJs: {},
  checks: [],
  status: '',
};
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail }); console.log('PASS', name, detail); };
const kib = (n) => Number((n / 1024).toFixed(2));
const kbDec = (n) => Number((n / 1000).toFixed(2));

// ---- Chunk inventory ----
const assetDir = resolve('apps/web/dist/assets');
const files = (await readdir(assetDir)).filter((f) => /\.(js|css)$/.test(f));
for (const f of files) {
  const raw = await readFile(resolve(assetDir, f));
  const gz = f.endsWith('.js') ? gzipSync(raw) : null;
  report.chunks.push({ file: f, type: f.endsWith('.js') ? 'js' : 'css', rawBytes: raw.length, rawKiB: kib(raw.length), rawKbDecimal: kbDec(raw.length), ...(gz ? { gzipBytes: gz.length, gzipKiB: kib(gz.length), gzipKbDecimal: kbDec(gz.length) } : {}) });
}
report.chunks.sort((a, b) => b.rawBytes - a.rawBytes);
const playerChunk = report.chunks.find((c) => /^player-.*\.js$/.test(c.file));
assert(playerChunk, 'player chunk missing');
report.playerChunk = playerChunk;
// Determine initial entries from index.html references + their static imports.
const indexHtml = await readFile(resolve('apps/web/dist/index.html'), 'utf8');
const entryFiles = [...indexHtml.matchAll(/\/?\.?\/?assets\/([^"']+\.js)/g)].map((m) => m[1]);
report.entryFilesFromHtml = entryFiles;
const initialChunks = report.chunks.filter((c) => c.type === 'js' && (entryFiles.includes(c.file) || /^client-/.test(c.file) || /^player-/.test(c.file)));
const rawBytesTotal = initialChunks.reduce((n, c) => n + c.rawBytes, 0);
const gzipBytesTotal = initialChunks.reduce((n, c) => n + (c.gzipBytes ?? 0), 0);
report.initialJs = {
  files: initialChunks.map((c) => c.file),
  rawBytes: rawBytesTotal, rawKiB: kib(rawBytesTotal), rawKbDecimal: kbDec(rawBytesTotal), gzipKiB: kib(gzipBytesTotal), gzipKbDecimal: kbDec(gzipBytesTotal),
  // legacy aliases kept but explicitly binary KiB
  rawKb: kib(rawBytesTotal), gzipKb: kib(gzipBytesTotal),
  playerChunkRawBytes: playerChunk.rawBytes, playerChunkGzipBytes: playerChunk.gzipBytes,
  playerChunkRawKiB: playerChunk.rawKiB, playerChunkGzipKiB: playerChunk.gzipKiB,
  playerChunkRawKbDecimal: playerChunk.rawKbDecimal, playerChunkGzipKbDecimal: playerChunk.gzipKbDecimal,
  playerChunkRawDeltaPctDecimal: Number((((playerChunk.rawBytes - 677600) / 677600) * 100).toFixed(1)),
  playerChunkGzipDeltaPctDecimal: Number(((((playerChunk.gzipBytes ?? 0) - 209920) / 209920) * 100).toFixed(1)),
  lazyChunks: report.chunks.filter((c) => c.type === 'js' && /^(asr-audio|listening|account|text-workspace|translation-workspace|alignment-workspace|translation-store|alignment-store|services|audio-workspace)-/.test(c.file)).map((c) => ({ file: c.file, rawKiB: c.rawKiB, rawKbDecimal: c.rawKbDecimal, gzipKiB: c.gzipKiB, gzipKbDecimal: c.gzipKbDecimal })),
};
pass('chunk inventory', `player=${playerChunk.rawKiB}KiB (${playerChunk.rawKbDecimal}kB decimal)/gzip ${playerChunk.gzipKiB}KiB (${playerChunk.gzipKbDecimal}kB), initial JS=${report.initialJs.rawKiB}KiB (${report.initialJs.rawKbDecimal}kB)/gzip ${report.initialJs.gzipKiB}KiB (${report.initialJs.gzipKbDecimal}kB)`);

// ---- Static server with gzip transfer ----
const server = createServer(async (req, res) => {
  const clean = new URL(req.url ?? '/', url).pathname;
  const path = clean === '/' ? '/index.html' : clean;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) { res.writeHead(404).end(); return; }
  try {
    const raw = await readFile(resolve('apps/web/dist' + path));
    const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', flac: 'audio/flac', svg: 'image/svg+xml' }[path.split('.').pop()] ?? 'application/octet-stream';
    const compressible = /\.(js|css|html|json|svg)$/.test(path) && /gzip/.test(String(req.headers['accept-encoding'] ?? ''));
    const body = compressible ? gzipSync(raw) : raw;
    res.writeHead(200, { 'content-type': type, ...(compressible ? { 'content-encoding': 'gzip', vary: 'Accept-Encoding' } : {}) });
    res.end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));

let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
  report.browser = browser.version();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(() => {
    window.__gfAudit = {};
    window.__gfCounters = { audioContextsCreated: 0, intervalsCreated: 0, intervalsActive: 0, timeoutsCreated: 0, timeoutsActive: 0, listenersAdded: 0, listenersRemoved: 0, listenersActive: 0 };
    const C = window.__gfCounters;
    try {
      const OrigAC = window.AudioContext;
      if (OrigAC) window.AudioContext = new Proxy(OrigAC, { construct(t, args, nt) { C.audioContextsCreated++; return Reflect.construct(t, args, nt); } });
      const OrigWAC = window.webkitAudioContext;
      if (OrigWAC) window.webkitAudioContext = new Proxy(OrigWAC, { construct(t, args, nt) { C.audioContextsCreated++; return Reflect.construct(t, args, nt); } });
    } catch { /* ignore */ }
    try {
      const activeIntervals = new Set();
      const origSI = window.setInterval.bind(window); const origCI = window.clearInterval.bind(window);
      window.setInterval = (fn, ms, ...a) => { const id = origSI(fn, ms, ...a); activeIntervals.add(id); C.intervalsCreated++; C.intervalsActive = activeIntervals.size; return id; };
      window.clearInterval = (id) => { if (activeIntervals.delete(id)) C.intervalsActive = activeIntervals.size; return origCI(id); };
      const activeTimeouts = new Set();
      const origST = window.setTimeout.bind(window); const origCT = window.clearTimeout.bind(window);
      window.setTimeout = (fn, ms, ...a) => {
        let id;
        const wrap = (...args) => { activeTimeouts.delete(id); C.timeoutsActive = activeTimeouts.size; if (typeof fn === 'function') return fn(...args); return undefined; };
        id = origST(wrap, ms, ...a); activeTimeouts.add(id); C.timeoutsCreated++; C.timeoutsActive = activeTimeouts.size; return id;
      };
      window.clearTimeout = (id) => { if (activeTimeouts.delete(id)) C.timeoutsActive = activeTimeouts.size; return origCT(id); };
    } catch { /* ignore */ }
    try {
      const origAdd = EventTarget.prototype.addEventListener;
      const origRemove = EventTarget.prototype.removeEventListener;
      EventTarget.prototype.addEventListener = function (type, listener, options) {
        C.listenersAdded++; C.listenersActive++;
        return origAdd.call(this, type, listener, options);
      };
      EventTarget.prototype.removeEventListener = function (type, listener, options) {
        C.listenersRemoved++; C.listenersActive = Math.max(0, C.listenersActive - 1);
        return origRemove.call(this, type, listener, options);
      };
    } catch { /* ignore */ }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  let currentPhase = 'setup';
  const phaseData = {};
  const reqUrl = new Map();
  cdp.on('Network.requestWillBeSent', (e) => {
    if (!phaseData[currentPhase]) phaseData[currentPhase] = { requests: 0, assets: [], encodedBytes: 0, jsEncodedBytes: 0, cssEncodedBytes: 0 };
    reqUrl.set(e.requestId, e.request.url);
  });
  cdp.on('Network.loadingFinished', (e) => {
    const u = reqUrl.get(e.requestId) ?? '';
    if (!phaseData[currentPhase]) phaseData[currentPhase] = { requests: 0, assets: [], encodedBytes: 0, jsEncodedBytes: 0, cssEncodedBytes: 0 };
    phaseData[currentPhase].requests++;
    phaseData[currentPhase].encodedBytes += e.encodedDataLength ?? 0;
    if (u.endsWith('.js')) phaseData[currentPhase].jsEncodedBytes += e.encodedDataLength ?? 0;
    if (u.endsWith('.css')) phaseData[currentPhase].cssEncodedBytes += e.encodedDataLength ?? 0;
    if (u.includes('/assets/') || u.endsWith('/') || u.includes('index.html')) {
      const short = u.replace(url, '') || '/';
      if (!phaseData[currentPhase].assets.includes(short)) phaseData[currentPhase].assets.push(short);
    }
  });
  const setPhase = (name) => { currentPhase = name; if (!phaseData[name]) phaseData[name] = { requests: 0, assets: [], encodedBytes: 0, jsEncodedBytes: 0, cssEncodedBytes: 0 }; };
  const counters = () => page.evaluate(() => ({ audit: { ...(window.__gfAudit ?? {}) }, counters: { ...(window.__gfCounters ?? {}) }, audioElements: document.querySelectorAll('audio').length }));
  async function sessionSnapshot() {
    return page.evaluate(async () => {
      const db = await new Promise((ok, no) => { const r = indexedDB.open('GlottoFlux.sessions'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
      const all = await new Promise((ok) => { const r = db.transaction('sessions').objectStore('sessions').getAll(); r.onsuccess = () => ok(r.result); });
      db.close();
      const s = all.filter((x) => x.context?.bookId === 'F-B').sort((a, b) => b.cp?.writerFence - a.cp?.writerFence)[0];
      return s ? { status: s.cp.status, storyCursor: s.cp.storyCursor, revision: s.cp.revision, writerFence: s.cp.writerFence } : null;
    });
  }
  // ---- Initial player load ----
  setPhase('initial-player');
  const t0 = performance.now();
  await page.goto(url + '/?book=F-B');
  await page.locator('[aria-label="Account"]').waitFor({ timeout: 20000 });
  await page.locator('button.play').first().waitFor({ timeout: 20000 });
  const firstPlayerMs = Number((performance.now() - t0).toFixed(2));
  await page.locator('button.play').first().click();
  let playing;
  for (let i = 0; i < 80; i++) {
    playing = await sessionSnapshot();
    if (playing?.status === 'playing') break;
    await delay(100);
  }
  const beforeNav = await counters();
  report.phases['initial-player'] = { firstPlayerMs, session: playing, counters: beforeNav, ...phaseData['initial-player'] };
  pass('initial player loaded', `firstPlayerMs=${firstPlayerMs}ms transfer=${phaseData['initial-player'].encodedBytes}B session=${playing?.status} controllers=${beforeNav.audit.controllers}`);

  // ---- First ASR workspace (lazy chunk) ----
  setPhase('first-asr');
  const asrT0 = performance.now();
  await page.locator('.rail a[href="#audio"]').click();
  await page.locator('.audioWorkspace h1').waitFor({ timeout: 20000 });
  const firstAsrMs = Number((performance.now() - asrT0).toFixed(2));
  await delay(300);
  const afterAsr = await counters();
  const sessionAfterAsr = await sessionSnapshot();
  report.phases['first-asr'] = { firstAsrMs, session: sessionAfterAsr, counters: afterAsr, ...phaseData['first-asr'] };
  pass('first ASR workspace lazy load', `${firstAsrMs}ms assets=${phaseData['first-asr'].assets.join(',')} controllers=${afterAsr.audit.controllers} audioContexts=${afterAsr.counters.audioContextsCreated}`);

  // ---- First texts library + tiny import + first translation workspace (two lazy chunks) ----
  setPhase('first-texts');
  const textT0 = performance.now();
  await page.locator('.rail a[href="#texts"]').click();
  await page.locator('.textWorkspace h1').waitFor({ timeout: 20000 });
  const firstTextsMs = Number((performance.now() - textT0).toFixed(2));
  report.phases['first-texts'] = { firstTextsMs, counters: await counters(), ...phaseData['first-texts'] };
  pass('first text workspace lazy load', `${firstTextsMs}ms assets=${phaseData['first-texts'].assets.join(',')}`);
  setPhase('text-import');
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await page.locator('.twTabs [role="tab"]', { hasText: '粘贴纯文本' }).click();
  await page.getByLabel('Pasted text').fill('第一章 性能\n第一句话。第二句话。\n');
  await page.getByLabel('Text title').fill('Lazy Translation Book');
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.twPreview').waitFor({ timeout: 15000 });
  await page.getByLabel('Confirm text import').click();
  await page.locator('.twPreview').waitFor({ state: 'detached', timeout: 15000 });
  const card = page.locator('.twBookCard').filter({ hasText: 'Lazy Translation Book' });
  await card.waitFor();
  const bookId = await card.getAttribute('data-text-book-id');
  setPhase('first-translation');
  const trT0 = performance.now();
  await page.getByLabel(`Translate book ${bookId}`).first().click();
  await page.locator('.trw h2').waitFor({ timeout: 20000 });
  await page.waitForFunction(() => document.querySelectorAll('[aria-label="Translation service"] option').length > 0, null, { timeout: 15000 }).catch(() => {});
  const firstTranslationMs = Number((performance.now() - trT0).toFixed(2));
  await delay(300);
  const afterTr = await counters();
  const sessionAfterTr = await sessionSnapshot();
  report.phases['first-translation'] = { firstTranslationMs, session: sessionAfterTr, counters: afterTr, ...phaseData['first-translation'] };
  pass('first translation workspace lazy load', `${firstTranslationMs}ms assets=${phaseData['first-translation'].assets.join(',')} controllers=${afterTr.audit.controllers} mounts=${afterTr.audit.mounts}`);

  // ---- Navigation cycle with lazy chunks cached; verify no controller rebuild / single audio host ----
  for (let round = 1; round <= 2; round++) {
    setPhase(`nav-round-${round}`);
    for (const [href, waitSel] of [['#audio', '.audioWorkspace h1'], ['#services', '.servicesPage h1'], ['#player', 'button.play'], ['#texts', '.textWorkspace h1']]) {
      if (href === '#services') await page.locator('.rail a[href="#services"]').click({ force: true });
      else await page.locator(`.rail a[href="${href}"]`).click();
      await page.locator(waitSel).first().waitFor({ timeout: 20000 });
    }
    await delay(250);
    const c = await counters();
    const s = await sessionSnapshot();
    report.phases[`nav-round-${round}`] = { ...phaseData[`nav-round-${round}`], counters: c, session: s };
    pass(`navigation round ${round}`, `requests=${phaseData[`nav-round-${round}`].requests} bytes=${phaseData[`nav-round-${round}`].encodedBytes} controllers=${c.audit.controllers} mounts=${c.audit.mounts} audioContexts=${c.counters.audioContextsCreated}`);
  }
  const finalCounters = await counters();
  const finalSession = await sessionSnapshot();
  report.audioHosts = {
    audioContextsCreated: finalCounters.counters.audioContextsCreated,
    audioElementsInDom: finalCounters.audioElements,
    controllersCreated: finalCounters.audit.controllers ?? 0,
    playerMounts: finalCounters.audit.mounts ?? 0,
    playerUnmounts: finalCounters.audit.unmounts ?? 0,
    subscriptions: finalCounters.audit.subscriptions ?? 0,
    unsubscribed: finalCounters.audit.unsubscribed ?? 0,
    intervalsActive: finalCounters.counters.intervalsActive,
    timeoutsActive: finalCounters.counters.timeoutsActive,
    listenersActive: finalCounters.counters.listenersActive,
    sessionAfterNavigation: finalSession,
  };
  report.counters = finalCounters;
  assert.equal(finalCounters.audit.controllers, 1, 'playback controller must not be rebuilt');
  assert.equal(finalCounters.audit.mounts, 1, 'player host must mount once');
  assert.equal(finalCounters.counters.audioContextsCreated, 1, 'single playback audio context host');
  assert.equal(finalSession?.status, 'playing', 'playback should still be active after lazy workspace navigation: ' + JSON.stringify(finalSession));
  pass('single audio host + no playback controller rebuild after lazy workspace loads/navigation', JSON.stringify(report.audioHosts));
  report.status = 'PASS';
} catch (e) {
  report.status = 'FAIL';
  report.error = String(e instanceof Error ? e.stack ?? e.message : e).slice(0, 3000);
  console.error('FAIL', report.error);
} finally {
  await writeFile(resolve(outDir, 'ui-build-perf-r5.json'), JSON.stringify(report, null, 2));
  try { await browser?.close(); } catch { /* ignore */ }
  await new Promise((ok) => server.close(ok));
  console.log('STATUS', report.status);
  if (report.status !== 'PASS') process.exitCode = 1;
}
