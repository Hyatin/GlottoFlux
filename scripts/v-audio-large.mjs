import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm, open, stat } from 'node:fs/promises';
import { statfsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const port = 4302, url = `http://127.0.0.1:${port}`, out = resolve('docs/evidence/phase-ii-v');
await mkdir(out, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-v-audio-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', targetMiB: 270, checks: [], status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 220)); };
function procTreeSwapKb(rootPid) {
  if (!rootPid) return 0;
  const children = new Map(); const swap = new Map();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const st = readFileSync(`/proc/${name}/stat`, 'utf8');
      const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(f[1]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(Number(name));
    } catch {}
    try { const m = /VmSwap:\s+(\d+)\s+kB/.exec(readFileSync(`/proc/${name}/status`, 'utf8')); if (m) swap.set(Number(name), Number(m[1])); } catch {}
  }
  let total = 0; const stack = [rootPid], seen = new Set();
  while (stack.length) { const pid = stack.pop(); if (seen.has(pid)) continue; seen.add(pid); total += swap.get(pid) ?? 0; for (const c of children.get(pid) ?? []) stack.push(c); }
  return total;
}
let browserRootPid = null; let ownSwapBaselinePages = null;
const guardLimits = { memAvailableMinMb: 1024, tempMaxC: 75, diskFreeMinBytes: 5 * 1024 * 1024 * 1024, swapDeltaMaxPages: 512 };
const swapActivity = () => { const t = readFileSync('/proc/vmstat', 'utf8'); return Number((/pswpin (\d+)/.exec(t) ?? [])[1] ?? 0) + Number((/pswpout (\d+)/.exec(t) ?? [])[1] ?? 0); };
const baselineSwap = swapActivity();
const baselineSwapUsed = (() => { const t = readFileSync('/proc/meminfo', 'utf8'); const g = (k) => Number((new RegExp(`${k}:\\s+(\\d+)`).exec(t) ?? [])[1] ?? 0); return (g('SwapTotal') - g('SwapFree')) / 4; })();
function guard() {
  const t = readFileSync('/proc/meminfo', 'utf8'); const g = (k) => Number((new RegExp(`${k}:\\s+(\\d+)`).exec(t) ?? [])[1] ?? 0);
  const mem = g('MemAvailable') / 1024; let temp = null; try { temp = Number(readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8')) / 1000; } catch {}
  const st = statfsSync('/'); const disk = st.bavail * st.bsize;
  const globalActivityDelta = Math.max(0, swapActivity() - baselineSwap); const swapUsedDelta = (g('SwapTotal') - g('SwapFree')) / 4 - baselineSwapUsed;
  const ownSwapPages = procTreeSwapKb(browserRootPid) / 4;
  if (ownSwapBaselinePages === null && browserRootPid) ownSwapBaselinePages = ownSwapPages;
  const swapDelta = ownSwapBaselinePages === null ? 0 : Math.max(0, ownSwapPages - ownSwapBaselinePages);
  const violation = mem < guardLimits.memAvailableMinMb ? `mem ${mem.toFixed(0)}MB` : temp !== null && temp >= guardLimits.tempMaxC ? `temp ${temp}` : disk < guardLimits.diskFreeMinBytes ? 'disk<5GiB' : swapDelta > guardLimits.swapDeltaMaxPages ? `ownSwapDelta ${swapDelta}` : null;
  return { memAvailableMb: Number(mem.toFixed(1)), tempC: temp, diskFreeMb: Number((disk / 1048576).toFixed(0)), swapDeltaPages: swapDelta, ownSwapDeltaPages: swapDelta, swapUsedDeltaPages: swapUsedDelta, swapActivityDeltaPages: globalActivityDelta, violation };
}
async function writeHugeWav(path, dataBytes) {
  const sr = 8000, fh = await open(path, 'w');
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + dataBytes, 4); hdr.write('WAVE', 8); hdr.write('fmt ', 12);
  hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(sr, 24);
  hdr.writeUInt32LE(sr, 28); hdr.writeUInt16LE(1, 32); hdr.writeUInt16LE(8, 34); hdr.write('data', 36); hdr.writeUInt32LE(dataBytes, 40);
  await fh.write(hdr);
  const chunk = Buffer.alloc(1024 * 1024, 128); let left = dataBytes;
  while (left > 0) { const n = Math.min(left, chunk.length); await fh.write(chunk, 0, n); left -= n; }
  await fh.close();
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
page.setDefaultTimeout(120000);
async function db() {
  return page.evaluate(async () => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = async (s) => new Promise((ok) => { if (!d.objectStoreNames.contains(s)) return ok([]); const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const o = { books: await all('books'), assets: await all('assets'), chapters: await all('chapters'), progress: await all('progress'), staging: await all('staging') };
    d.close(); return o;
  });
}
async function opfsSize(key) {
  return page.evaluate(async (key) => {
    try {
      const root = await navigator.storage.getDirectory();
      const app = await root.getDirectoryHandle('glottoflux-audio', { create: false });
      const owner = await app.getDirectoryHandle('guest', { create: false });
      const fh = await owner.getFileHandle(key);
      const f = await fh.getFile(); return { exists: true, size: f.size };
    } catch (e) { return { exists: false, error: String(e?.name ?? e) }; }
  }, key);
}
async function setSeek(value) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const t0 = Date.now();
    await page.getByLabel('Audio seek').evaluate((el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v));
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    await delay(180);
    const ok = await page.evaluate((v) => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking && Math.abs(Math.round(a.currentTime * 1000) - v) < 500; }, value);
    if (ok) return Date.now() - t0;
  }
  return null;
}
async function openBook() {
  await page.locator('.awBookCard').filter({ hasText: 'Large 270MiB Audio' }).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor({ timeout: 30000 });
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 30000 });
  await delay(250);
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  const g0 = guard(); if (g0.violation) throw Error('GUARD ' + g0.violation);
  report.resourceStart = g0;
  const targetBytes = 270 * 1024 * 1024;
  const dataBytes = targetBytes - 44;
  const file = resolve(work, 'large-270mib.wav');
  await writeHugeWav(file, dataBytes);
  const fileStat = (await stat(file)).size;
  assert.equal(fileStat, targetBytes);
  report.fixture = { pathName: 'large-270mib.wav', bytes: fileStat, mib: Number((fileStat / 1048576).toFixed(2)), durationMs: Math.round(dataBytes / 8000 * 1000) };
  await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor();
  const estimateBefore = await page.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
  const tImport = Date.now();
  await page.getByRole('button', { name: /导入音频/ }).click();
  await page.getByLabel('Audio import files').setInputFiles(file);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.awPreview').waitFor({ timeout: 120000 });
  report.previewMs = Date.now() - tImport;
  await page.getByLabel('Audio title').fill('Large 270MiB Audio');
  await page.getByLabel('Confirm audio import').click();
  await page.locator('.awBookCard').filter({ hasText: 'Large 270MiB Audio' }).waitFor({ timeout: 180000 });
  const importMs = Date.now() - tImport;
  await delay(800);
  const m = await db();
  const book = m.books.find((b) => b.title === 'Large 270MiB Audio'); assert(book);
  const asset = m.assets.find((a) => a.bookId === book.id); assert(asset && asset.storage === 'opfs');
  assert(asset.sizeBytes === targetBytes);
  const mediaKey = asset.storageKey.split('/').at(-1);
  const opfs = await opfsSize(mediaKey);
  assert(opfs.exists && opfs.size === targetBytes, JSON.stringify(opfs));
  assert.equal(m.staging.length, 0, 'staging cleaned after import');
  const estimateAfterImport = await page.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
  pass('V03 270MiB valid WAV imported via real UI to OPFS', `bytes=${asset.sizeBytes} mediaKey=${mediaKey.slice(0, 20)} preview=${report.previewMs}ms import=${importMs}ms opfs=${opfs.size} staging=0`);
  const g1 = guard(); if (g1.violation) throw Error('GUARD ' + g1.violation);

  const openStart = Date.now();
  await openBook();
  const openMs = Date.now() - openStart;
  const durMs = await page.evaluate(() => { const a = document.querySelector('.awPlayer audio'); return Number.isFinite(a.duration) ? Math.round(a.duration * 1000) : null; });
  const mid = 17_000_000, late = 35_000_000;
  const seekMidMs = await setSeek(mid);
  const seekLateMs = await setSeek(late);
  assert(seekMidMs !== null && seekLateMs !== null, `seek failed mid=${seekMidMs} late=${seekLateMs}`);
  await page.getByLabel('Play local audio').click(); await delay(450);
  const playTimeMs = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  await page.getByLabel('Pause local audio').click(); await delay(350);
  const prog = (await db()).progress.find((p) => p.bookId === book.id);
  assert(prog && prog.assetId === asset.id && Math.abs(prog.absoluteMediaMs - playTimeMs) < 400, JSON.stringify({ prog, playTimeMs }));
  pass('V03 seek middle/end, play/pause and persisted progress on 270MiB source', `durationMs=${durMs} seekMid=${seekMidMs}ms seekEnd=${seekLateMs}ms playAt=${playTimeMs} persistedAbs=${prog.absoluteMediaMs}`);
  const beforeReloadOffset = prog.offsetInRangeMs;
  await page.getByRole('button', { name: /返回音频书库/ }).click();
  await page.locator('.awBookCard').filter({ hasText: 'Large 270MiB Audio' }).waitFor();
  await page.reload(); await page.locator('.audioWorkspace h1').waitFor();
  await openBook();
  const restored = (await db()).progress.find((p) => p.bookId === book.id);
  const restoredMedia = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  assert(Math.abs(restoredMedia - (restored.rangeStartMs + restored.offsetInRangeMs)) < 300, JSON.stringify({ restoredMedia, restored }));
  assert.equal(restored.assetId, asset.id);
  assert(Math.abs(restored.offsetInRangeMs - beforeReloadOffset) < 400);
  pass('V03 reopen/restore 270MiB media identity and absolute position', `beforeOffset=${beforeReloadOffset} restoredOffset=${restored.offsetInRangeMs} media=${restoredMedia} asset=${restored.assetId.slice(0, 12)}`);
  const beforeDeleteEstimate = await page.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
  await page.getByRole('button', { name: /返回音频书库/ }).click();
  await page.locator('.awBookCard').filter({ hasText: 'Large 270MiB Audio' }).waitFor();
  await page.locator('.awBookCard').filter({ hasText: 'Large 270MiB Audio' }).getByRole('button', { name: '删除' }).click();
  await page.locator('.awBookCard').filter({ hasText: 'Large 270MiB Audio' }).waitFor({ state: 'detached', timeout: 60000 });
  await delay(900);
  const opfsAfter = await opfsSize(mediaKey);
  assert(!opfsAfter.exists, 'OPFS media removed after delete');
  const mAfter = await db(); assert.equal(mAfter.books.length, 0); assert.equal(mAfter.assets.length, 0);
  const estimateAfterDelete = await page.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
  assert(estimateAfterDelete < estimateAfterImport - targetBytes * 0.5, `storage estimate did not drop enough: before=${estimateAfterImport} after=${estimateAfterDelete}`);
  const g2 = guard(); if (g2.violation) throw Error('GUARD ' + g2.violation);
  report.measurements = {
    importMs, previewMs: report.previewMs, openMs, durationMs: durMs, seekMidMs, seekLateMs, playTimeMs, persistedAbsoluteMs: prog.absoluteMediaMs,
    restoredOffsetMs: restored.offsetInRangeMs, restoredMediaMs: restoredMedia, opfsSize: opfs.size,
    estimateBeforeImportBytes: estimateBefore, estimateAfterImportBytes: estimateAfterImport, storageGrowthBytes: estimateAfterImport - estimateBefore,
    estimateBeforeDeleteBytes: beforeDeleteEstimate, estimateAfterDeleteBytes: estimateAfterDelete, storageReclaimedBytes: beforeDeleteEstimate - estimateAfterDelete,
    opfsRemovedAfterDelete: !opfsAfter.exists, idbRecordsAfterDelete: { books: mAfter.books.length, assets: mAfter.assets.length },
    resourceStart: g0, resourceEnd: g2,
  };
  pass('V03 delete releases 270MiB OPFS media and storage', `reclaimed=${Math.round((beforeDeleteEstimate - estimateAfterDelete) / 1048576)}MiB opfsExists=${opfsAfter.exists}`);
  report.status = 'PASS';
  await writeFile(resolve(out, 'v-audio-large.json'), JSON.stringify(report, null, 2));
  console.log('V-AUDIO-LARGE PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 2000);
  console.error('V-AUDIO-LARGE FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'v-audio-large.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
