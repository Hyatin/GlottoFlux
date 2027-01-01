import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp');
await mkdir(tmpRoot, { recursive: true });
process.env.TMPDIR = tmpRoot;
const work = await mkdtemp(resolve(tmpRoot, 'r3-accept-'));
const profile = await mkdtemp(resolve(tmpRoot, 'r3-profile-'));
const out = resolve(process.env.GF_R3_OUT ?? 'docs/evidence/r3'); await mkdir(out, { recursive: true });
const port = 4321, url = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], cases: {}, status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 260)); };
function wav(seconds) {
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
report.browser = browser.version();
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.on('dialog', (d) => d.accept()); page.on('pageerror', (e) => console.log('pageerror', e.message)); page.setDefaultTimeout(30000);
async function db() {
  return page.evaluate(async () => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = async (s) => new Promise((ok) => { const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const o = { books: await all('books'), assets: await all('assets'), chapters: await all('chapters'), progress: await all('progress') };
    d.close(); return o;
  });
}
async function setState(chaptersRanges, progressPatch) {
  await page.evaluate(async ({ ranges, progressPatch }) => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = (s) => new Promise((ok) => { const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const books = await all('books'); const chs = await all('chapters'); const progs = await all('progress'); const assets = await all('assets');
    const b = books.find((x) => x.title === 'R3 Same Asset'); const asset = assets.find((a) => a.bookId === b.id);
    const ch = chs.find((c) => c.bookId === b.id && c.index === 0);
    const updated = { ...ch, ranges: typeof ranges === 'function' ? ranges(asset.id) : ranges.map((r) => ({ ...r, assetId: r.assetId === 'A' ? asset.id : r.assetId })) };
    const oldProg = progs.find((p) => p.bookId === b.id);
    const prog = { ...oldProg, ...progressPatch, ...(progressPatch.assetId === 'A' ? { assetId: asset.id } : {}) };
    await new Promise((ok, bad) => {
      const tx = d.transaction(['chapters', 'progress', 'books'], 'readwrite');
      tx.objectStore('chapters').put(updated, `${b.id}|${ch.index}`);
      tx.objectStore('progress').put(prog, b.id);
      tx.objectStore('books').put({ ...b, structureRevision: (b.structureRevision ?? 1) + 1 }, b.id);
      tx.oncomplete = () => ok(); tx.onerror = () => bad(tx.error);
    });
    d.close();
  }, { ranges: chaptersRanges, progressPatch });
  await delay(250);
}
async function openR3() {
  await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor({ timeout: 15000 }); await delay(400);
  await page.locator('.awBookCard').filter({ hasText: 'R3 Same Asset' }).waitFor({ timeout: 15000 });
  await page.locator('.awBookCard').filter({ hasText: 'R3 Same Asset' }).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 15000 });
  await delay(300);
  return page.evaluate(() => {
    const ws = document.querySelector('.audioWorkspace.awPlayer');
    const a = document.querySelector('.awPlayer audio');
    return { rangeIndex: Number(ws?.getAttribute('data-range-index')), currentTimeMs: Math.round((a?.currentTime ?? 0) * 1000), warn: [...document.querySelectorAll('.awWarn')].map((x) => x.textContent ?? '').join(' | '), note: [...document.querySelectorAll('.awNote')].map((x) => x.textContent ?? '').join(' | ') };
  });
}
const baseProgress = { rangeId: 'old', chapterIndex: 0, rangeIndex: 0, rangeStartMs: 30000, rangeEndMs: 60000, offsetInRangeMs: 15000, absoluteMediaMs: 45000, playbackRate: 1, needsReview: false };
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  const file = resolve(work, 'r3-60s.wav'); await writeFile(file, wav(60));
  await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor(); await delay(400);
  await page.getByRole('button', { name: /导入音频/ }).click(); await page.getByLabel('Audio import files').setInputFiles(file);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click(); await page.locator('.awPreview').waitFor();
  await page.getByLabel('Audio title').fill('R3 Same Asset'); await page.getByLabel('Confirm audio import').click();
  await page.locator('.awBookCard').filter({ hasText: 'R3 Same Asset' }).waitFor({ timeout: 30000 });
  const m = await db(); const book = m.books.find((b) => b.title === 'R3 Same Asset'); const asset = m.assets.find((a) => a.bookId === book.id); assert(book && asset);
  // Repro 1: split old [30000,60000) into new0 [0,30000) + new1 [30000,60000) same asset.
  await setState([{ id: 'new0', assetId: 'A', startMs: 0, endMs: 30000 }, { id: 'new1', assetId: 'A', startMs: 30000, endMs: 60000 }], baseProgress);
  let ui = await openR3();
  assert.equal(ui.rangeIndex, 1, JSON.stringify(ui));
  assert(Math.abs(ui.currentTimeMs - 45000) < 50, 'repro1 media ' + ui.currentTimeMs);
  await page.getByLabel('Play local audio').click(); await delay(220); await page.getByLabel('Pause local audio').click(); await delay(350);
  let prog = (await db()).progress[0];
  assert.equal(prog.rangeId, 'new1'); assert(Math.abs(prog.offsetInRangeMs - 15220) < 400 && prog.absoluteMediaMs >= 45000, JSON.stringify(prog));
  pass('R3-01 Chromium repro1: same asset resegmentation [30000,60000) restores absolute 45000 into new1 and persists correct range', `rangeIndex=${ui.rangeIndex} media=${ui.currentTimeMs} persistedOffset=${prog.offsetInRangeMs} abs=${prog.absoluteMediaMs}`);
  report.cases.repro1 = { rangeIndex: ui.rangeIndex, mediaMs: ui.currentTimeMs, persistedOffsetMs: prog.offsetInRangeMs, absoluteMediaMs: prog.absoluteMediaMs, rangeId: prog.rangeId };

  // Repro 2: shifted range [40000,60000) -> media 45000, offset 5000.
  await page.getByRole('button', { name: /返回音频书库/ }).click().catch(() => {});
  await page.locator('.awBookCard').first().waitFor({ timeout: 10000 });
  await setState([{ id: 'shifted', assetId: 'A', startMs: 40000, endMs: 60000 }], baseProgress);
  ui = await openR3();
  assert.equal(ui.rangeIndex, 0); assert(Math.abs(ui.currentTimeMs - 45000) < 50, 'repro2 media ' + ui.currentTimeMs);
  await page.getByLabel('Play local audio').click(); await delay(150); await page.getByLabel('Pause local audio').click(); await delay(350);
  prog = (await db()).progress[0];
  assert.equal(prog.rangeId, 'shifted'); assert(Math.abs(prog.offsetInRangeMs - 5150) < 400, JSON.stringify(prog));
  pass('R3-01 Chromium repro2: shifted range [40000,60000) maps absolute 45000 to offset ~5000, not 55000', `media=${ui.currentTimeMs} offset=${prog.offsetInRangeMs} abs=${prog.absoluteMediaMs}`);
  report.cases.repro2 = { mediaMs: ui.currentTimeMs, persistedOffsetMs: prog.offsetInRangeMs, absoluteMediaMs: prog.absoluteMediaMs };

  // Repro 3: identical duplicate ranges without discriminating identity -> multi-candidate review.
  await page.getByRole('button', { name: /返回音频书库/ }).click().catch(() => {});
  await page.locator('.awBookCard').first().waitFor({ timeout: 10000 });
  await setState([{ id: 'dupA', assetId: 'A', startMs: 30000, endMs: 60000 }, { id: 'dupB', assetId: 'A', startMs: 30000, endMs: 60000 }], baseProgress);
  ui = await openR3();
  assert(ui.warn.includes('待复核') || ui.note.includes('待复核') || ui.note.includes('复核'), 'repro3 review warning missing: ' + JSON.stringify(ui));
  assert(Math.abs(ui.currentTimeMs - 45000) < 50);
  const beforePlay = (await db()).progress[0];
  pass('R3-01 Chromium repro3: duplicate identical ranges require explicit needsReview and preserve absolute time', `rangeIndex=${ui.rangeIndex} media=${ui.currentTimeMs} warn=${ui.warn.slice(0, 80)}`);
  report.cases.repro3 = { rangeIndex: ui.rangeIndex, mediaMs: ui.currentTimeMs, warn: ui.warn.slice(0, 120), needsReview: Boolean(beforePlay.needsReview) };

  // Gap/missing asset: unresolved progress must not be overwritten by playback hint until explicit seek.
  await page.getByRole('button', { name: /返回音频书库/ }).click().catch(() => {});
  await page.locator('.awBookCard').first().waitFor({ timeout: 10000 });
  await setState([{ id: 'gap0', assetId: 'A', startMs: 10000, endMs: 20000 }, { id: 'gap1', assetId: 'A', startMs: 50000, endMs: 60000 }], baseProgress);
  ui = await openR3();
  assert(ui.warn.includes('待复核') || ui.note.includes('复核') || ui.note.includes('间隙'), 'gap review warning missing: ' + JSON.stringify(ui));
  const savedBefore = (await db()).progress[0];
  await page.getByLabel('Play local audio').click(); await delay(300); await page.getByLabel('Pause local audio').click().catch(() => {}); await delay(400);
  const savedAfter = (await db()).progress[0];
  assert.equal(savedAfter.rangeId, 'old'); assert.equal(savedAfter.offsetInRangeMs, 15000); assert.equal(savedAfter.absoluteMediaMs, 45000); assert.equal(savedAfter.assetId, savedBefore.assetId);
  assert.equal(savedAfter.needsReview, savedBefore.needsReview, 'unresolved hint must not overwrite trusted saved progress');
  pass('R3-01 Chromium unresolved gap/missing mapping preserves last trusted saved progress after playback/pause', `saved offset=${savedAfter.offsetInRangeMs} abs=${savedAfter.absoluteMediaMs} rangeId=${savedAfter.rangeId}`);
  report.cases.gapPreserve = { savedBefore: { offset: savedBefore.offsetInRangeMs, abs: savedBefore.absoluteMediaMs, rangeId: savedBefore.rangeId }, savedAfter: { offset: savedAfter.offsetInRangeMs, abs: savedAfter.absoluteMediaMs, rangeId: savedAfter.rangeId }, mediaHintMs: ui.currentTimeMs, warn: ui.warn.slice(0, 120) };
  report.status = 'PASS';
  await writeFile(resolve(out, 'results.json'), JSON.stringify(report, null, 2));
  console.log('R3 ACCEPT PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 2000); console.error('R3 ACCEPT FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'results.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await context.close().catch(() => {}); await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {}); await rm(profile, { recursive: true, force: true }).catch(() => {});
}
