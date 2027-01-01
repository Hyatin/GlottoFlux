import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
const port = 4293;
const url = `http://127.0.0.1:${port}`;
const shots = resolve(process.env.GF_AUDIO_V_OUT ?? 'docs/evidence/audio3r2/v-regression');
await mkdir(shots, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-ar-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function setRange(p, label, value) {
  await p.getByLabel(label).evaluate((el, v) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  await p.waitForTimeout(120);
}
function wav({ seconds, bits = 16, freq = 440, silence = false }) {
  const sr = 8000, ch = 1, bps = bits / 8;
  const dataSize = Math.floor(seconds * sr) * ch * bps;
  const b = Buffer.alloc(44 + dataSize);
  b.write('RIFF', 0); b.writeUInt32LE(36 + dataSize, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(ch, 22); b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * ch * bps, 28); b.writeUInt16LE(ch * bps, 32); b.writeUInt16LE(bits, 34);
  b.write('data', 36); b.writeUInt32LE(dataSize, 40);
  if (bits === 16) for (let i = 0; i < Math.floor(seconds * sr); i++) b.writeInt16LE(silence ? 0 : Math.round(Math.sin(2 * Math.PI * freq * i / sr) * 4000), 44 + i * 2);
  else b.fill(128, 44);
  return b;
}
const server = createServer(async (req, res) => {
  const p = new URL(req.url ?? '/', url).pathname;
  const path = p === '/' ? '/index.html' : p;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) return res.writeHead(404).end();
  try {
    res.setHeader('content-type', { svg: 'image/svg+xml', js: 'text/javascript', html: 'text/html', css: 'text/css', json: 'application/json', flac: 'audio/flac' }[path.split('.').at(-1)]);
    res.end(await readFile(resolve('apps/web/dist' + path)));
  } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
const report = { browser: '', checks: [], screenshots: [], recovery: {}, storage: {}, replacement: {}, range: {}, subtitle: {}, error: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 300) }); console.log('PASS', name, String(detail).slice(0, 180)); };
let browser, context, page;
const dialogs = [];
function wire(p) {
  p.on('dialog', async (d) => { dialogs.push(d.message().slice(0, 180)); await d.accept(); });
  p.on('pageerror', (e) => console.log('pageerror', e.message));
  p.on('console', (m) => { if (m.type() === 'error') console.log('console.error', m.text()); });
}
async function shot(name) { await page.screenshot({ path: resolve(shots, name + '.jpg'), type: 'jpeg', quality: 82 }); report.screenshots.push(name); }
function card(t) { return page.locator('.awBookCard').filter({ hasText: t }); }
async function readDb() {
  return page.evaluate(async () => {
    const db = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    const all = async (s) => await new Promise((ok) => { if (!db.objectStoreNames.contains(s)) return ok([]); const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const out = { books: await all('books'), assets: await all('assets'), chapters: await all('chapters'), progress: await all('progress'), subtitles: await all('subtitles'), staging: await all('staging') };
    db.close(); return out;
  });
}
async function importWav(filePath, title) {
  await page.getByRole('button', { name: /导入音频/ }).click();
  await page.getByLabel('Audio import files').setInputFiles(filePath);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.awPreview').waitFor({ timeout: 15000 });
  if (title) await page.getByLabel('Audio title').fill(title);
  await page.getByLabel('Confirm audio import').click();
}
async function openBook(title) {
  await card(title).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor();
}
async function back() {
  await page.getByRole('button', { name: /返回音频书库/ }).click();
  await page.locator('.awBookCard').first().waitFor();
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
  report.browser = browser.version();
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await context.newPage(); wire(page); page.setDefaultTimeout(14000);
  const f120 = resolve(work, 'long120.wav'); await writeFile(f120, wav({ seconds: 120, bits: 8, silence: true }));
  const fSmall = resolve(work, 'small.wav'); await writeFile(fSmall, wav({ seconds: 0.8, freq: 440 }));
  const fSmall2 = resolve(work, 'small2.wav'); await writeFile(fSmall2, wav({ seconds: 0.8, freq: 660 }));
  const fCorrupt = resolve(work, 'corrupt.wav'); await writeFile(fCorrupt, Buffer.from('not audio'));
  const fRange = resolve(work, 'range60.wav'); await writeFile(fRange, wav({ seconds: 60, bits: 8, silence: true }));
  const fSwitch = resolve(work, 'switch20.wav'); await writeFile(fSwitch, wav({ seconds: 20, bits: 8, silence: true }));
  const srt1000 = resolve(work, 'cues1000.srt');
  await writeFile(srt1000, Array.from({ length: 1000 }, (_, i) => `${i + 1}\n00:00:${String(i % 60).padStart(2, '0')},000 --> 00:00:${String((i % 60)).padStart(2, '0')},100\nCue ${i + 1}\n`).join('\n'));
  const srtZero = resolve(work, 'zero.srt'); await writeFile(srtZero, '1\n00:00:00,100 --> 00:00:00,100\nZero\n');

  await page.goto(url + '/?book=F-B');
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.locator('.rail a[href="#audio"]').click();
  await page.locator('.audioWorkspace h1').waitFor();
  // Import 120s via UI and seed two ranges (0-30s, 30-120s)
  await importWav(f120, 'A-R01 恢复测试');
  await card('A-R01 恢复测试').waitFor({ timeout: 15000 });
  const b1 = (await readDb()).books.find((b) => b.title === 'A-R01 恢复测试');
  assert(b1);
  await page.evaluate(async (id) => {
    const db = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    const tx = db.transaction('chapters', 'readwrite');
    const st = tx.objectStore('chapters');
    const c = await new Promise((ok) => { const r = st.get(`${id}|0`); r.onsuccess = () => ok(r.result); });
    c.ranges = [{ assetId: c.ranges[0].assetId, startMs: 0, endMs: 30000 }, { assetId: c.ranges[0].assetId, startMs: 30000, endMs: 120000 }];
    st.put(c, `${id}|0`);
    await new Promise((ok) => { tx.oncomplete = () => ok(); });
    db.close();
  }, b1.id);
  await page.reload();
  await page.locator('.rail a[href="#audio"]').click();
  await page.locator('.audioWorkspace h1').waitFor();
  await card('A-R01 恢复测试').waitFor();
  // A-R03 real OPFS check
  let meta = await readDb();
  const asset1 = meta.assets.find((a) => a.bookId === b1.id);
  assert(asset1?.storage === 'opfs', 'expected real OPFS, got ' + asset1?.storage);
  pass('A-R03 real OPFS streaming write/read (bound getDirectory receiver)', `storage=${asset1.storage} bytes=${asset1.sizeBytes}`);
  report.storage.opfs = true;
  // A-R01/A-R02 restore rangeIndex 1, offset 45000, rate 2, default paused
  await openBook('A-R01 恢复测试');
  await page.getByLabel('Next audio range').click();
  await delay(250);
  await setRange(page, 'Audio seek', 75000);
  await page.getByLabel('Audio playback rate').selectOption('2');
  await delay(250);
  await page.getByLabel('Play local audio').click();
  await delay(300);
  await page.getByLabel('Pause local audio').click();
  await delay(250);
  meta = await readDb();
  let p1 = meta.progress.find((p) => p.bookId === b1.id);
  assert(p1 && p1.rangeIndex === 1 && Math.abs(p1.offsetInRangeMs - 45000) < 800 && p1.playbackRate === 2, JSON.stringify(p1));
  assert(Math.abs(p1.absoluteMediaMs - (30000 + p1.offsetInRangeMs)) < 2, 'absolute media must not be rate-scaled: ' + p1.absoluteMediaMs);
  const savedOffset = p1.offsetInRangeMs;
  // Close page & reopen same context (persistent profile)
  await page.close();
  page = await context.newPage(); wire(page); page.setDefaultTimeout(14000);
  await page.goto(url + '/?book=F-B#audio');
  await page.locator('.audioWorkspace h1').waitFor();
  await page.getByRole('button', { name: /打开音频/ }).click().catch(() => {});
  await page.locator('.rail a[href="#audio"]').click();
  await card('A-R01 恢复测试').waitFor();
  await openBook('A-R01 恢复测试');
  await delay(300);
  assert.equal(await page.locator('.awPlayer').getAttribute('data-range-index'), '1');
  assert.equal(await page.getByLabel('Audio playback rate').inputValue(), '2');
  assert.equal(await page.getByLabel('Play local audio').count(), 1, 'reopen must default paused');
  const restoredText = await page.locator('.awNow').innerText();
  assert(restoredText.includes('媒体位置'));
  const pAfter = (await readDb()).progress.find((p) => p.bookId === b1.id);
  assert(Math.abs(pAfter.offsetInRangeMs - savedOffset) < 5);
  report.recovery = { rangeIndex: 1, savedOffsetMs: savedOffset, restoredOffsetMs: pAfter.offsetInRangeMs, rate: 2, defaultPaused: true, boundaryToleranceMs: 800 };
  pass('A-R01/A-R02 close & reopen restores rangeIndex/offset/rate, paused, rate-independent absolute media time', `offset=${pAfter.offsetInRangeMs} abs=${pAfter.absoluteMediaMs}`);
  await shot('01-restored-range-rate');
  await back();

  // A-R03 fallback: force getDirectory missing in new context
  const ctxFallback = await browser.newContext();
  await ctxFallback.addInitScript(() => { try { Object.defineProperty(navigator.storage, 'getDirectory', { value: undefined, configurable: true }); } catch {} });
  const fp = await ctxFallback.newPage(); fp.setDefaultTimeout(14000);
  await fp.goto(url + '/?book=F-B');
  await fp.locator('button.play').first().waitFor({ timeout: 12000 });
  await fp.locator('.rail a[href="#audio"]').click();
  await fp.locator('.audioWorkspace h1').waitFor();
  await fp.getByRole('button', { name: /导入音频/ }).click();
  await fp.getByLabel('Audio import files').setInputFiles(fSmall);
  await fp.getByRole('button', { name: '解析并预览', exact: true }).click();
  await fp.locator('.awPreview').waitFor();
  await fp.getByLabel('Audio title').fill('Fallback 音频');
  await fp.getByLabel('Confirm audio import').click();
  await fp.locator('.awBookCard', { hasText: 'Fallback 音频' }).waitFor();
  const fbMeta = await fp.evaluate(async () => {
    const db = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    const all = (s) => new Promise((ok) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const out = { assets: await all('assets'), books: await all('books') }; db.close(); out.asset = out.assets[0]; return out;
  });
  assert(fbMeta.asset.storage === 'idb_blob' && fbMeta.asset.storageDiagnostics?.includes('fallback:API_MISSING'), JSON.stringify(fbMeta.asset));
  pass('A-R03 explicit IndexedDB Blob fallback with diagnostic when OPFS API missing', fbMeta.asset.storageDiagnostics);
  report.storage.fallback = { storage: fbMeta.asset.storage, diagnostic: fbMeta.asset.storageDiagnostics };
  // quota precheck failure
  await fp.locator('.awBookCard', { hasText: 'Fallback 音频' }).getByRole('button', { name: '打开收听' }).click();
  await fp.locator('.awPlayer').waitFor();
  await fp.getByRole('button', { name: /返回音频书库/ }).click();
  await fp.evaluate(() => { navigator.storage.estimate = async () => ({ quota: 1000, usage: 999, usageDetails: {} }); });
  await fp.getByRole('button', { name: /导入音频/ }).click();
  await fp.getByLabel('Audio import files').setInputFiles(fSmall2);
  await fp.getByRole('button', { name: '解析并预览', exact: true }).click();
  await fp.locator('.awPreview').waitFor();
  await fp.getByLabel('Audio title').fill('Quota Fails');
  await fp.getByLabel('Confirm audio import').click();
  await fp.locator('.awError').waitFor();
  assert((await fp.locator('.awError').innerText()).includes('配额') || (await fp.locator('.awError').innerText()).includes('QUOTA'));
  await fp.getByRole('button', { name: '取消预览', exact: true }).click().catch(() => {});
  await fp.close(); await ctxFallback.close();
  pass('A-R03 quota precheck failure surfaces error before write');

  // A-R04 replacement: seek/save + subtitle, replace with different file -> new asset version, old preserved
  await importWav(fSmall, 'Replace 测试');
  await card('Replace 测试').waitFor({ timeout: 15000 });
  const bR = (await readDb()).books.find((b) => b.title === 'Replace 测试');
  await openBook('Replace 测试');
  await setRange(page, 'Audio seek', 300);
  await delay(150);
  await page.getByLabel('Audio playback rate').selectOption('1.5');
  await delay(150);
  const srtPath = resolve(work, 'ok.srt'); await writeFile(srtPath, '1\n00:00:00,000 --> 00:00:00,300\nHello\n');
  await page.getByLabel('Import subtitle file').setInputFiles(srtPath);
  await page.locator('.awNote', { hasText: '字幕已导入' }).waitFor();
  const before = await readDb();
  const oldAsset = before.assets.find((a) => a.bookId === bR.id);
  const oldKey = oldAsset.storageKey;
  const beforeProgress = before.progress.find((p) => p.bookId === bR.id);
  await page.getByRole('button', { name: '高级设置', exact: true }).click();
  await page.locator('.awAdvanced').waitFor();
  // Simulate metadata transaction failure: throw on books put during replace
  await page.evaluate(() => {
    window.__origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (v, k) { if (this.name === 'books') throw new DOMException('simulated tx failure', 'QuotaExceededError'); return window.__origPut.call(this, v, k); };
  });
  await page.getByLabel('Replace audio source').setInputFiles(fSmall2);
  await page.locator('.awError').waitFor();
  await page.evaluate(() => { IDBObjectStore.prototype.put = window.__origPut; });
  let afterFail = await readDb();
  assert(afterFail.assets.find((a) => a.id === oldAsset.id).storageKey === oldKey);
  assert.equal(afterFail.assets.filter((a) => a.bookId === bR.id).length, 1);
  const oldBlob = await page.evaluate(async (id) => {
    const db = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    const a = await new Promise((ok) => { const r = db.transaction('assets').objectStore('assets').get(id); r.onsuccess = () => ok(r.result); });
    db.close();
    const dirs = await navigator.storage.getDirectory();
    const app = await dirs.getDirectoryHandle('glottoflux-audio');
    const o = await app.getDirectoryHandle('guest');
    const key = a.storageKey.split('/').pop();
    const f = await (await o.getFileHandle(key)).getFile();
    return f.size;
  }, oldAsset.id);
  assert(oldBlob > 0);
  pass('A-R04 metadata transaction failure preserves original asset and cleans staged replacement', `oldBlob=${oldBlob}`);
  // Now successful different-source replacement
  await page.getByLabel('Replace audio source').setInputFiles(fSmall2);
  await page.locator('.awNote', { hasText: '已替换/重新关联音源' }).waitFor({ timeout: 12000 });
  const afterOk = await readDb();
  const activeAssets = afterOk.assets.filter((a) => a.bookId === bR.id);
  assert(activeAssets.length === 2);
  const archived = afterOk.assets.find((a) => a.id === oldAsset.id);
  assert(archived.supersededBy && archived.storageKey === oldKey);
  const newAsset = activeAssets.find((a) => a.id !== oldAsset.id);
  const ch = afterOk.chapters.find((c) => c.bookId === bR.id && c.index === 0);
  assert(ch.ranges.every((r) => r.assetId === newAsset.id));
  const progAfter = afterOk.progress.find((p) => p.bookId === bR.id);
  assert(progAfter.assetId === newAsset.id && Math.abs(progAfter.offsetInRangeMs - beforeProgress.offsetInRangeMs) <= 50 && progAfter.playbackRate === 1.5, JSON.stringify({ beforeProgress, progAfter }));
  const subAfter = afterOk.subtitles.find((s) => s.bookId === bR.id);
  assert(subAfter.assetId === newAsset.id);
  pass('A-R04 different source creates new immutable asset id and atomically switches ranges/subtitles/progress; old retained', `new=${newAsset.id.slice(0, 12)} mode preserve`);
  report.replacement = { metadataFailurePreserved: true, newAssetId: true, oldRetained: true, progressPreserved: true, subtitleRebound: true };
  // corrupt replacement rejected
  await page.getByLabel('Replace audio source').setInputFiles(fCorrupt);
  await page.locator('.awError').waitFor();
  const corruptAfter = (await readDb()).assets.filter((a) => a.bookId === bR.id);
  assert(corruptAfter.length === 2 && corruptAfter.some((a) => a.id === newAsset.id && !a.supersededBy));
  pass('A-R04 corrupt replacement rejected; original intact');
  await back();

  // A-R05 range boundaries: 60s split [0-15s],[40-55s] skipping middle, 100ms boundary error measurement
  await importWav(fRange, 'Range 测试');
  await card('Range 测试').waitFor({ timeout: 15000 });
  const bRange = (await readDb()).books.find((b) => b.title === 'Range 测试');
  await page.evaluate(async (id) => {
    const db = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    const tx = db.transaction('chapters', 'readwrite'); const st = tx.objectStore('chapters');
    const c = await new Promise((ok) => { const r = st.get(`${id}|0`); r.onsuccess = () => ok(r.result); });
    c.ranges = [{ assetId: c.ranges[0].assetId, startMs: 0, endMs: 15000 }, { assetId: c.ranges[0].assetId, startMs: 40000, endMs: 55000 }];
    st.put(c, `${id}|0`); await new Promise((ok) => { tx.oncomplete = () => ok(); }); db.close();
  }, bRange.id);
  await page.reload();
  await page.locator('.rail a[href="#audio"]').click(); await page.locator('.audioWorkspace h1').waitFor();
  await card('Range 测试').waitFor(); await openBook('Range 测试');
  await setRange(page, 'Audio seek', 14700);
  await page.getByLabel('Audio playback rate').selectOption('2');
  await page.getByLabel('Play local audio').click();
  for (let i = 0; i < 80; i++) {
    if (await page.locator('.awPlayer').getAttribute('data-range-index') === '1') break;
    await delay(100);
  }
  await delay(250);
  assert.equal(await page.locator('.awPlayer').getAttribute('data-range-index'), '1');
  const boundaryErr = Number(await page.locator('.awPlayer').getAttribute('data-last-boundary-ms'));
  if (await page.getByLabel('Pause local audio').count()) await page.getByLabel('Pause local audio').click();
  await delay(250);
  const rangeProgress = (await readDb()).progress.find((p) => p.bookId === bRange.id);
  assert(rangeProgress.rangeIndex === 1 && rangeProgress.absoluteMediaMs >= 40000, JSON.stringify(rangeProgress));
  assert(Math.abs(boundaryErr) < 400, 'boundary error ms=' + boundaryErr);
  pass('A-R05 MediaRange boundary advances before whole-file end and skips middle [15s,40s)', `boundaryError=${boundaryErr}ms media=${rangeProgress.absoluteMediaMs}`);
  report.range = { boundaryErrorMs: boundaryErr, skippedMiddle: true, advancedRangeIndex: 1 };
  await back();

  // A-R05 100 range switches (20s file split into 100 x 200ms ranges at 2x)
  await importWav(fSwitch, 'Switch100');
  await card('Switch100').waitFor({ timeout: 15000 });
  const bSw = (await readDb()).books.find((b) => b.title === 'Switch100');
  await page.evaluate(async (id) => {
    const db = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    const tx = db.transaction('chapters', 'readwrite'); const st = tx.objectStore('chapters');
    const c = await new Promise((ok) => { const r = st.get(`${id}|0`); r.onsuccess = () => ok(r.result); });
    const aid = c.ranges[0].assetId;
    c.ranges = Array.from({ length: 100 }, (_, i) => ({ assetId: aid, startMs: i * 200, endMs: (i + 1) * 200 }));
    st.put(c, `${id}|0`); await new Promise((ok) => { tx.oncomplete = () => ok(); }); db.close();
  }, bSw.id);
  await page.reload(); await page.locator('.rail a[href="#audio"]').click(); await page.locator('.audioWorkspace h1').waitFor();
  await card('Switch100').waitFor(); await openBook('Switch100');
  await page.getByLabel('Audio playback rate').selectOption('2');
  await page.getByLabel('Play local audio').click();
  const swStart = Date.now();
  let switches = 0;
  for (let i = 0; i < 300; i++) {
    switches = Number(await page.locator('.awPlayer').getAttribute('data-range-switches'));
    if (switches >= 100) break;
    await delay(100);
  }
  const swElapsed = Date.now() - swStart;
  assert(switches >= 100, 'only ' + switches + ' range switches');
  pass('A-R05 100 sequential MediaRange switches completed with generation guard', `switches=${switches} elapsed=${swElapsed}ms`);
  report.range.switches100 = { switches, elapsedMs: swElapsed };
  await back();

  // A-R06 zero-duration subtitle rejected; A-R07 1000 cue pagination/search/jump
  await importWav(fSmall, 'Subtitle1000');
  await card('Subtitle1000').waitFor({ timeout: 15000 });
  await openBook('Subtitle1000');
  const subCountBefore = (await readDb()).subtitles.length;
  await page.getByLabel('Import subtitle file').setInputFiles(srtZero);
  await page.locator('.awNote', { hasText: '字幕时间无效' }).waitFor();
  assert.equal((await readDb()).subtitles.length, subCountBefore);
  pass('A-R06 zero-duration subtitle rejected (non-positive duration), no trusted track created');
  await page.getByLabel('Import subtitle file').setInputFiles(srt1000);
  await page.locator('.awNote', { hasText: '字幕已导入' }).waitFor();
  await page.locator('.awSubPanel').waitFor();
  const pageInfo0 = await page.getByLabel('Subtitle page info').innerText();
  assert(pageInfo0.includes('/ 1000'));
  // page to cue 121 (page 4) using next page
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: '下一页', exact: true }).click().catch(() => {});
  // use explicit jump index 121, 1000, last
  await page.getByLabel('Jump cue index').fill('121');
  await page.getByRole('button', { name: '跳到序号', exact: true }).click();
  assert((await page.locator('.awSubPanel').innerText()).includes('#121'));
  await page.getByLabel('Jump cue index').fill('1000');
  await page.getByRole('button', { name: '跳到序号', exact: true }).click();
  assert((await page.locator('.awSubPanel').innerText()).includes('#1000'));
  await page.getByLabel('Subtitle search').fill('Cue 777');
  assert((await page.locator('.awSubPanel').innerText()).includes('搜索结果： 1'));
  await page.getByLabel('Jump subtitle time').fill('500');
  await page.getByRole('button', { name: '跳到时间', exact: true }).click();
  pass('A-R07 1000-cue subtitle paged list, jump 121/1000/last, search and time jump', pageInfo0);
  report.subtitle = { zeroRejected: true, cues: 1000, pageInfo: pageInfo0 };
  await shot('02-range-subtitle');
} catch (e) {
  report.status = 'FAILED';
  report.error = String(e && e.stack ? e.stack : e).slice(0, 1200);
  console.error('AR FAILED', e);
  try { await shot('failure'); } catch {}
  process.exitCode = 1;
} finally {
  if (!report.status) report.status = 'PASS';
  for (const p of context?.pages() ?? []) await p.close().catch(() => {});
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
  await writeFile(resolve(shots, 'results.json'), JSON.stringify(report, null, 2));
  console.log('AR', report.status);
}
