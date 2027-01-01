import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

import { ResourceGuard } from './lib/resource-guard.mjs';
const port = 4304, url = `http://127.0.0.1:${port}`, out = resolve('docs/evidence/phase-ii-v');
await mkdir(out, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-v-sleep-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], samples: [], status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 220)); };
const resourceGuard = new ResourceGuard();
function guard() {
  const root = browserRootPid ?? null;
  const chk = resourceGuard.checkAll({ chromiumRootPid: root, activeMediaHosts: 0 });
  const sys = chk.system, proc = chk.process;
  return {
    pageSizeBytes: sys.pageSizeBytes, pageSizeSource: sys.pageSizeSource,
    memAvailableMb: sys.memAvailableMb, tempC: sys.tempC, diskFreeMb: sys.diskFreeMb,
    swapDeltaPages: proc.chromiumVmSwapDeltaPages, ownSwapDeltaPages: proc.chromiumVmSwapDeltaPages,
    chromiumVmSwapPages: proc.chromiumSwapPages, chromiumRssMb: proc.chromiumRssMb,
    nodeRssMb: proc.nodeRssMb, activeMediaHosts: 0,
    swapUsedDeltaPages: sys.swapUsedDeltaPages, swapActivityDeltaPages: sys.swapActivityCumulativeDeltaPages,
    systemSwapActivityPagesPer2s: sys.swapActivityPagesPer2s, systemSwapActivityRawDeltaPages: sys.swapActivityRawDeltaPages,
    systemSwapActivityWindowMs: sys.swapActivityWindowMs,
    violation: chk.violation,
  };
}
function wavLong(seconds) {
  const sr = 8000, size = seconds * sr, b = Buffer.alloc(44 + size);
  b.write('RIFF', 0); b.writeUInt32LE(36 + size, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34);
  b.write('data', 36); b.writeUInt32LE(size, 40); b.fill(128, 44); return b;
}
const server = createServer(async (req, res) => {
  const p = new URL(req.url ?? '/', url).pathname, path = p === '/' ? '/index.html' : p;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) return res.writeHead(404).end();
  try {
    res.setHeader('content-type', { svg: 'image/svg+xml', js: 'text/javascript', html: 'text/html', css: 'text/css', json: 'application/json', flac: 'audio/flac' }[path.split('.').at(-1)]);
    res.end(await readFile(resolve('apps/web/dist' + path)));
  } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
const browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
  browserRootPid = browser.process?.()?.pid ?? null;
report.browser = browser.version();
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.on('dialog', (d) => d.accept());
page.on('pageerror', (e) => console.log('pageerror', e.message));
page.setDefaultTimeout(60000);
async function db() {
  return page.evaluate(async () => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = async (s) => new Promise((ok) => { const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const o = { books: await all('books'), assets: await all('assets'), chapters: await all('chapters'), progress: await all('progress') };
    d.close(); return o;
  });
}
async function state() {
  return page.evaluate(() => {
    const a = document.querySelector('.awPlayer audio');
    const ws = document.querySelector('.audioWorkspace.awPlayer');
    return {
      playing: Boolean(a && !a.paused && !a.ended && a.readyState >= 2),
      paused: a ? a.paused : null, ended: a ? a.ended : null,
      currentTimeMs: a ? Math.round(a.currentTime * 1000) : null,
      rate: a ? a.playbackRate : null,
      chapterIndex: Number(document.querySelector('[aria-label="Audio chapter select"]')?.value ?? -1),
      sleepSelect: document.querySelector('[aria-label="Audio sleep timer"]')?.value ?? null,
      sleepRemainingText: document.querySelector('[aria-label="Sleep timer remaining"]')?.textContent ?? null,
      switches: ws ? Number(ws.getAttribute('data-range-switches') ?? 0) : null,
      notice: document.querySelector('.awNote')?.textContent ?? '',
      error: document.querySelector('.awError')?.textContent ?? '',
    };
  });
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  const fixtures = [];
  for (let i = 1; i <= 4; i++) { const f = resolve(work, `sleep-${i}.wav`); await writeFile(f, wavLong(300)); fixtures.push(f); }
  await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor();
  await page.getByRole('button', { name: /导入音频/ }).click();
  await page.getByLabel('Audio import files').setInputFiles(fixtures);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.awPreview').waitFor({ timeout: 60000 });
  await page.getByLabel('Audio title').fill('Sleep Timer Real');
  await page.getByLabel('Confirm audio import').click();
  await page.locator('.awBookCard').filter({ hasText: 'Sleep Timer Real' }).waitFor({ timeout: 60000 });
  await page.locator('.awBookCard').filter({ hasText: 'Sleep Timer Real' }).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 15000 });
  await delay(200);
  await page.getByLabel('Audio sleep timer').selectOption('5');
  const timerStartedAt = Date.now();
  await page.getByLabel('Play local audio').click();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && !a.paused && a.readyState >= 2; }, null, { timeout: 8000 });
  const ratesAt = [[0, 1], [60, 1.5], [120, 2], [180, 1.25], [240, 1]];
  let rateIndex = 0;
  let chapterCrossings = 0, prevChapter = 0;
  let expiredAt = null;
  const maxWaitMs = 330000;
  let lastSampleAt = 0;
  while (Date.now() - timerStartedAt < maxWaitMs) {
    const elapsedMs = Date.now() - timerStartedAt;
    if (rateIndex + 1 < ratesAt.length && elapsedMs >= ratesAt[rateIndex + 1][0] * 1000) {
      rateIndex++;
      const r = ratesAt[rateIndex][1];
      await page.getByLabel('Audio playback rate').selectOption(String(r));
      report.changes = [...(report.changes ?? []), { wallMs: elapsedMs, rate: r }];
    }
    const st = await state();
    if (st.chapterIndex > prevChapter) { chapterCrossings += st.chapterIndex - prevChapter; prevChapter = st.chapterIndex; }
    if (Date.now() - lastSampleAt >= 15000) {
      lastSampleAt = Date.now();
      const g = guard(); if (g.violation) throw Error('GUARD ' + g.violation);
      const row = { wallMs: elapsedMs, ...st, chapterCrossings, resource: g };
      report.samples.push(row);
      console.log('sleep sample', Math.round(elapsedMs / 1000) + 's', st.playing ? 'playing' : 'paused', 'ch', st.chapterIndex, 'rate', st.rate, 'remaining', st.sleepRemainingText);
    }
    if (!st.playing && (st.sleepSelect === '0' || st.sleepRemainingText === null) && elapsedMs > 290000) { expiredAt = Date.now(); break; }
    await delay(500);
  }
  assert(expiredAt !== null, 'sleep timer did not expire within wait window; last=' + JSON.stringify(await state()));
  const wallExpiryMs = expiredAt - timerStartedAt;
  assert(wallExpiryMs >= 300000 && wallExpiryMs <= 325000, 'expiry wall time outside expected 5min window: ' + wallExpiryMs);
  await delay(400);
  const after = await state();
  assert.equal(after.playing, false, 'playback paused on expiry');
  assert.equal(after.paused, true);
  assert.equal(after.sleepSelect, '0');
  assert.equal(after.sleepRemainingText, null);
  const prog = (await db()).progress[0];
  assert(prog && prog.chapterIndex >= 1, 'chapter crossing occurred: ' + JSON.stringify(prog));
  assert(chapterCrossings >= 1, 'observed chapter crossing');
  const persistedMedia = prog.rangeStartMs + prog.offsetInRangeMs;
  pass('V05 real 5-minute sleep timer expiry pauses playback (wall clock, no shortening)', `wallExpiryMs=${wallExpiryMs} chapter=${prog.chapterIndex} crossings=${chapterCrossings} rates=${JSON.stringify((report.changes ?? []).map((c) => c.rate))}`);
  pass('V05 chapter crossing + rate changes during sleep window persist independent media progress', `persistedAbs=${prog.absoluteMediaMs} mediaRange=${prog.rangeStartMs}+${prog.offsetInRangeMs} rate=${prog.playbackRate} asset=${prog.assetId?.slice(0, 12)}`);
  // Manual resume after expiry must work and timer stays off.
  await page.getByLabel('Play local audio').click();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && !a.paused && !a.ended; }, null, { timeout: 8000 });
  await delay(700);
  const resumed = await state();
  assert.equal(resumed.playing, true);
  assert.equal(resumed.sleepSelect, '0');
  await page.getByLabel('Pause local audio').click(); await delay(350);
  report.measurements = {
    timerMinutes: 5, wallExpiryMs, wallExpirySec: Number((wallExpiryMs / 1000).toFixed(2)), chapterCrossings, chaptersVisited: prevChapter + 1,
    rateChanges: report.changes ?? [], finalChapterIndex: prog.chapterIndex, finalRangeId: prog.rangeId, finalAssetId: prog.assetId,
    persistedOffsetMs: prog.offsetInRangeMs, persistedAbsoluteMs: prog.absoluteMediaMs, persistedRate: prog.playbackRate,
    persistedMediaDeltaMs: Math.abs(prog.absoluteMediaMs - persistedMedia), expiredPaused: !after.playing, resumedAfterExpiry: resumed.playing,
    resumeMediaMs: resumed.currentTimeMs, sampleCount: report.samples.length,
  };
  const finalGuard = guard(); report.finalGuard = finalGuard; if (finalGuard.violation) throw Error('GUARD ' + finalGuard.violation);
  report.status = 'PASS';
  await writeFile(resolve(out, 'v-sleep-timer.json'), JSON.stringify(report, null, 2));
  console.log('V-SLEEP-TIMER PASS');
} catch (e) {
  const guardStop = String(e?.message ?? e).startsWith('GUARD ');
  report.status = guardStop ? 'guard_stopped' : 'FAILED'; report.exitCode = guardStop ? 2 : 1; report.error = String(e?.stack ?? e).slice(0, 2000);
  console.error('V-SLEEP-TIMER FAILED', e);
  process.exitCode = guardStop ? 2 : 1;
  await writeFile(resolve(out, 'v-sleep-timer.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
