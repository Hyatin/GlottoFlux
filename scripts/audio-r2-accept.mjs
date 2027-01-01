import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
const port = 4291, url = `http://127.0.0.1:${port}`;
const shots = resolve(process.env.GF_AUDIO_R2_OUT ?? 'docs/evidence/audio3r2'); await mkdir(shots, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-ar2-')); const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function wav(seconds, bits = 8, value = 128) {
  const sr = 8000, bps = bits / 8, size = Math.floor(seconds * sr) * bps, b = Buffer.alloc(44 + size);
  b.write('RIFF', 0); b.writeUInt32LE(36 + size, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * bps, 28); b.writeUInt16LE(bps, 32); b.writeUInt16LE(bits, 34); b.write('data', 36); b.writeUInt32LE(size, 40);
  if (bits === 8) b.fill(value, 44);
  return b;
}
async function setRange(p, label, value) { await p.getByLabel(label).evaluate((el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v)); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }, value); await p.waitForTimeout(150); }
const server = createServer(async (req, res) => { const p = new URL(req.url ?? '/', url).pathname, path = p === '/' ? '/index.html' : p; if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) return res.writeHead(404).end(); try { res.setHeader('content-type', { svg: 'image/svg+xml', js: 'text/javascript', html: 'text/html', css: 'text/css', json: 'application/json', flac: 'audio/flac' }[path.split('.').at(-1)]); res.end(await readFile(resolve('apps/web/dist' + path))); } catch { res.writeHead(404).end(); } });
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
const browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const report = { checks: [], merge: {}, multiTab: {}, largeReplacement: {} };
const pass = (n, d = '') => { report.checks.push({ name: n, status: 'PASS', detail: String(d).slice(0, 250) }); console.log('PASS', n, String(d).slice(0, 160)); };
let page;
async function wire(p) { p.on('dialog', (d) => d.accept()); p.on('pageerror', (e) => console.log('pageerror', e.message)); }
async function db() { return page.evaluate(async () => { const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); }); const all = async (s) => new Promise((ok) => { if (!d.objectStoreNames.contains(s)) return ok([]); const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); }); const o = { books: await all('books'), assets: await all('assets'), chapters: await all('chapters'), progress: await all('progress'), staging: await all('staging') }; d.close(); return o; }); }
async function importFiles(files, title) { await page.getByRole('button', { name: /导入音频/ }).click(); await page.getByLabel('Audio import files').setInputFiles(files); await page.getByRole('button', { name: '解析并预览', exact: true }).click(); await page.locator('.awPreview').waitFor({ timeout: 20000 }); if (title) await page.getByLabel('Audio title').fill(title); await page.getByLabel('Confirm audio import').click(); await page.locator('.awBookCard').filter({ hasText: title ?? '' }).first().waitFor({ timeout: 30000 }); }
async function open(title) { await page.locator('.awBookCard').filter({ hasText: title }).getByRole('button', { name: '打开收听' }).click(); await page.locator('.awPlayer').waitFor(); }
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  page = await context.newPage(); wire(page); page.setDefaultTimeout(20000);
  const fileA = resolve(work, 'A.wav'), fileB = resolve(work, 'B.wav'), fileC = resolve(work, 'C.wav');
  await writeFile(fileA, wav(2, 16)); await writeFile(fileB, wav(2, 16)); await writeFile(fileC, wav(2, 16));
  await page.goto(url + '/?book=F-B'); await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.locator('.rail a[href="#audio"]').click(); await page.locator('.audioWorkspace h1').waitFor();
  await importFiles([fileA, fileB, fileC], 'ABC Progress');
  const book = (await db()).books.find((b) => b.title === 'ABC Progress'); assert(book && book.chapterCount === 3);
  // Seed distinct assets A/B/C with ranges and progress assetId B at chapter1 (B) offset 12345ms requires long audio; use 15s wav? regenerate 20s 8-bit for ranges to allow 12345ms.
  // Use 20s files for progress test instead of 2s.
  const fs = await import('node:fs/promises');
  await fs.rm(fileA, { force: true }); await fs.rm(fileB, { force: true }); await fs.rm(fileC, { force: true });
  await writeFile(fileA, wav(20, 8, 128)); await writeFile(fileB, wav(20, 8, 130)); await writeFile(fileC, wav(20, 8, 132));
  await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor();
  // Delete previous book and reimport 20s trio
  await page.locator('.awBookCard').filter({ hasText: 'ABC Progress' }).getByRole('button', { name: '删除' }).click();
  await page.locator('.awBookCard').filter({ hasText: 'ABC Progress' }).waitFor({ state: 'detached' });
  await importFiles([fileA, fileB, fileC], 'ABC Progress');
  await open('ABC Progress');
  await page.getByLabel('Audio chapter select').selectOption('1');
  await delay(250);
  await setRange(page, 'Audio seek', 12345);
  await page.getByLabel('Audio playback rate').selectOption('1.25');
  await page.getByLabel('Play local audio').click(); await delay(200); await page.getByLabel('Pause local audio').click(); await delay(250);
  let m = await db();
  const progB = m.progress.find((p) => p.bookId === (m.books.find((b) => b.title === 'ABC Progress')).id);
  assert(progB.assetId && Math.abs(progB.offsetInRangeMs - 12345) < 500, JSON.stringify(progB));
  const assetB = m.assets.find((a) => a.id === progB.assetId);
  await page.getByLabel('Merge previous audio chapter').click();
  await delay(500);
  m = await db();
  const bAfter = m.books.find((b) => b.title === 'ABC Progress');
  assert.equal(bAfter.chapterCount, 2);
  const progAfter = m.progress.find((p) => p.bookId === bAfter.id);
  assert.equal(progAfter.assetId, assetB.id, 'progress must follow original asset B, not C: ' + JSON.stringify(progAfter));
  assert.equal(progAfter.chapterIndex, 0);
  assert.equal(progAfter.rangeIndex, 1);
  assert(Math.abs(progAfter.offsetInRangeMs - progB.offsetInRangeMs) < 500, JSON.stringify({ progB, progAfter, chapters: m.chapters }));
  assert(!progAfter.needsReview);
  pass('AR-R02 merge A+B migrates progress by asset identity to B range, not positional C', `asset=${progAfter.assetId.slice(0,10)} ch=${progAfter.chapterIndex} ri=${progAfter.rangeIndex} off=${progAfter.offsetInRangeMs}`);
  report.merge = { chapterCount: bAfter.chapterCount, assetB: assetB.id, progressAsset: progAfter.assetId, rangeIndex: progAfter.rangeIndex, offset: progAfter.offsetInRangeMs };
  // Multi-tab progress ownership: tab A playing, tab B takes over fence and writes newer, tab A pauses stale save rejected.
  const pageB = await context.newPage(); pageB.on('dialog', (d) => d.accept());
  pageB.setDefaultTimeout(20000);
  await pageB.goto(url + '/?book=F-B#audio'); await pageB.locator('.audioWorkspace h1').waitFor();
  const openOn = async (p) => { await p.locator('.awBookCard').filter({ hasText: 'ABC Progress' }).getByRole('button', { name: '打开收听' }).click(); await p.locator('.awPlayer').waitFor(); };
  // Tab A resume playback (already owned fence); then tab B opens and seeks/plays => claim new fence + newer progress.
  await page.getByLabel('Play local audio').click(); await delay(300);
  await openOn(pageB);
  await pageB.getByLabel('Audio chapter select').selectOption('1'); await delay(250);
  await setRange(pageB, 'Audio seek', 3100); await pageB.getByLabel('Play local audio').click(); await delay(250); await pageB.getByLabel('Pause local audio').click(); await delay(250);
  const bProg = (await pageB.evaluate(async () => { const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); }); const all = await new Promise((ok) => { const r = d.transaction('progress').objectStore('progress').getAll(); r.onsuccess = () => ok(r.result); }); d.close(); return all; })).find((p) => p.bookId === bAfter.id);
  assert(bProg.writerFence > 1);
  // Tab A pauses now (stale fence) -> must not overwrite B's progress.
  await page.bringToFront();
  if (await page.getByLabel('Pause local audio').count()) await page.getByLabel('Pause local audio').click();
  await delay(500);
  const finalProg = (await db()).progress.find((p) => p.bookId === bAfter.id);
  assert.equal(finalProg.writerFence, bProg.writerFence);
  assert(Math.abs(finalProg.offsetInRangeMs - bProg.offsetInRangeMs) < 5, JSON.stringify({ bProg, finalProg }));
  assert((await page.locator('.awNote, .awError').allInnerTexts()).some((t) => t.includes('另一标签页') || t.includes('another tab')), 'stale tab should show conflict notice');
  pass('Multi-tab progress fence: old tab stale save rejected, new tab progress preserved', `fence=${bProg.writerFence} offset=${bProg.offsetInRangeMs}`);
  report.multiTab = { fence: bProg.writerFence, offset: bProg.offsetInRangeMs, ignoredOldSave: true };
  await pageB.close();
  // AR-R03 >64MiB same duration different content + same content different filename
  const big1 = resolve(work, 'big1.wav'), big2 = resolve(work, 'big2.wav'), big2copy = resolve(work, 'big2-copy.wav');
  const bigBytes = 66 * 1024 * 1024;
  // Generate valid 8-bit WAV with 66MiB data (~8800s). Different middle: silent vs non-silent middle block.
  async function writeBig(path, midVal) {
    const fh = await fs.open(path, 'w');
    const hdr = wav(0, 8, 128).subarray(0, 44);
    hdr.writeUInt32LE(36 + bigBytes, 4); hdr.writeUInt32LE(bigBytes, 40);
    await fh.write(hdr);
    const chunk = Buffer.alloc(1024 * 1024, 128);
    let left = bigBytes; let pos = 0;
    while (left > 0) {
      const n = Math.min(left, chunk.length);
      if (midVal !== 128 && pos >= 30 * 1024 * 1024 && pos < 32 * 1024 * 1024) chunk.fill(midVal, 0, n);
      else chunk.fill(128, 0, n);
      await fh.write(chunk, 0, n); left -= n; pos += n;
    }
    await fh.close();
  }
  await writeBig(big1, 128); await writeBig(big2, 200); await fs.copyFile(big2, big2copy);
  await page.bringToFront();
  await page.getByRole('button', { name: /返回音频书库/ }).click().catch(() => {});
  await page.locator('.awBookCard').first().waitFor();
  await importFiles([big1], 'Big 66MiB');
  const bigBook = (await db()).books.find((b) => b.title === 'Big 66MiB'); assert(bigBook);
  await open('Big 66MiB');
  await page.getByRole('button', { name: '高级设置', exact: true }).click(); await page.locator('.awAdvanced').waitFor();
  const bigOld = (await db()).assets.find((a) => a.bookId === bigBook.id);
  await page.getByLabel('Replace audio source').setInputFiles(big2);
  await page.locator('.awNote', { hasText: '已替换/重新关联音源' }).waitFor({ timeout: 60000 });
  const m2 = await db();
  const oldArchived = m2.assets.find((a) => a.id === bigOld.id);
  const newBig = m2.assets.find((a) => a.id !== bigOld.id && a.bookId === bigBook.id);
  assert(oldArchived.supersededBy === newBig.id && oldArchived.storageKey === bigOld.storageKey);
  assert(oldArchived.contentSha256 && newBig.contentSha256 && oldArchived.contentSha256 !== newBig.contentSha256);
  assert(m2.chapters.find((c) => c.bookId === bigBook.id && c.index === 0).ranges[0].assetId === newBig.id);
  // same content different filename -> verified relink, same asset id, no new version
  const beforeRelinkCount = m2.assets.filter((a) => a.bookId === bigBook.id).length;
  await page.getByLabel('Replace asset select').selectOption(newBig.id);
  await page.getByLabel('Replace audio source').setInputFiles(big2copy);
  await page.waitForFunction(() => document.querySelector('.awNote')?.textContent?.includes('relink_same_asset'), null, { timeout: 60000 }).catch(async () => {
    const ns = await page.locator('.awNote').allInnerTexts();
    if (!ns.some((x) => x.includes('relink_same_asset'))) throw Error('relink notice missing: ' + ns.join(' | '));
  });
  const m3 = await db();
  assert.equal(m3.assets.filter((a) => a.bookId === bigBook.id).length, beforeRelinkCount);
  const relinked = m3.assets.find((a) => a.id === newBig.id);
  assert(relinked.storageKey !== newBig.storageKey && m3.assets.find((a) => a.id === oldArchived.id).storageKey === bigOld.storageKey);
  pass('AR-R03 >64MiB streaming full hash: different content -> new version & old preserved; same content diff filename -> verified relink', `old=${oldArchived.contentSha256.slice(0,18)} new=${newBig.contentSha256.slice(0,18)}`);
  report.largeReplacement = { bytes: bigBytes, differentContentNewVersion: true, oldPreserved: true, verifiedRelinkSameAsset: true };
  report.status = 'PASS';
  await writeFile(resolve(shots, 'results.json'), JSON.stringify(report, null, 2));
  console.log('AR2 PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e && e.stack ? e.stack : e).slice(0, 1500); console.error('AR2 FAILED', e); process.exitCode = 1;
  await writeFile(resolve(shots, 'results.json'), JSON.stringify(report, null, 2));
} finally { await context.close().catch(() => {}); await browser.close().catch(() => {}); await new Promise((r) => server.close(r)); await rm(work, { recursive: true, force: true }).catch(() => {}); }
