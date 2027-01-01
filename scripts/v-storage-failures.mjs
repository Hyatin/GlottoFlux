import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const port = 4308, url = `http://127.0.0.1:${port}`, out = resolve('docs/evidence/phase-ii-v');
await mkdir(out, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-v-storage-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 240)); };
function wav(seconds, value = 128) {
  const sr = 8000, size = seconds * sr, b = Buffer.alloc(44 + size);
  b.write('RIFF', 0); b.writeUInt32LE(36 + size, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34);
  b.write('data', 36); b.writeUInt32LE(size, 40); b.fill(value, 44); return b;
}
async function writeHugeWav(path, dataBytes) {
  const fh = await open(path, 'w');
  const hdr = wav(0).subarray(0, 44); hdr.writeUInt32LE(36 + dataBytes, 4); hdr.writeUInt32LE(dataBytes, 40);
  await fh.write(hdr); const chunk = Buffer.alloc(1024 * 1024, 128); let left = dataBytes;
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
report.browser = browser.version();
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
await context.addInitScript(() => {
  try {
    const origCreate = FileSystemFileHandle.prototype.createWritable;
    FileSystemFileHandle.prototype.createWritable = async function (...args) {
      const w = await origCreate.apply(this, args);
      if (!window.__gfOpfsFailAfter) return w;
      let count = 0;
      return new Proxy(w, {
        get(target, prop) {
          if (prop === 'write') return async (data) => { count++; if (count > window.__gfOpfsFailAfter) throw new DOMException('simulated opfs abort', 'AbortError'); return target.write(data); };
          const v = target[prop];
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    };
  } catch {}
});
let page;
async function wire(p) {
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', (e) => console.log('pageerror', e.message));
  p.setDefaultTimeout(30000);
  return p;
}
async function db(p = page) {
  return p.evaluate(async () => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = async (s) => new Promise((ok) => { if (!d.objectStoreNames.contains(s)) return ok([]); const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const o = { books: await all('books'), assets: await all('assets'), chapters: await all('chapters'), progress: await all('progress'), blobs: (await all('blobs')).map((b) => b.size), staging: await all('staging') };
    d.close(); return o;
  });
}
async function opfsFiles(p = page) {
  return p.evaluate(async () => {
    try {
      const root = await navigator.storage.getDirectory();
      const app = await root.getDirectoryHandle('glottoflux-audio', { create: false });
      const owner = await app.getDirectoryHandle('guest', { create: false });
      const out = [];
      for await (const [name, h] of owner.entries()) { try { const f = await h.getFile(); out.push({ name, size: f.size }); } catch { out.push({ name, size: -1 }); } }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    } catch { return []; }
  });
}
async function openAudio(p = page) { await p.goto(url + '/?book=F-B#audio'); await p.locator('.audioWorkspace h1').waitFor({ timeout: 15000 }); await p.reload(); await p.locator('.audioWorkspace h1').waitFor({ timeout: 15000 }); await delay(250); }
async function importFile(p, file, title) {
  await p.getByRole('button', { name: /导入音频/ }).click();
  await p.getByLabel('Audio import files').setInputFiles(file);
  await p.getByRole('button', { name: '解析并预览', exact: true }).click();
  await p.locator('.awPreview').waitFor({ timeout: 60000 });
  await p.getByLabel('Audio title').fill(title);
  await p.getByLabel('Confirm audio import').click();
}
async function openBook(p, title) {
  await p.locator('.awBookCard').filter({ hasText: title }).getByRole('button', { name: '打开收听' }).click();
  await p.locator('.awPlayer').waitFor({ timeout: 20000 });
  await p.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 12000 });
  await delay(220);
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  page = await wire(await context.newPage());
  await openAudio();
  const smallA = resolve(work, 'small-a.wav'), smallB = resolve(work, 'small-b.wav'), smallC = resolve(work, 'small-c.wav');
  await writeFile(smallA, wav(4, 128)); await writeFile(smallB, wav(4, 180)); await writeFile(smallC, wav(4, 220));
  const big = resolve(work, 'abort-6mib.wav'); await writeFile(big, wav(800, 128));

  // 1. OPFS write abort after first chunk -> import rolls back, no partial book/staging/media.
  const beforeAbort = await db(); const filesBeforeAbort = await opfsFiles();
  await page.evaluate(() => { window.__gfOpfsFailAfter = 1; });
  await importFile(page, big, 'OPFS Abort Import');
  await page.locator('.awError').waitFor({ timeout: 20000 });
  const abortError = await page.locator('.awError').innerText();
  await page.evaluate(() => { window.__gfOpfsFailAfter = 0; });
  await delay(500);
  const afterAbort = await db(); const filesAfterAbort = await opfsFiles();
  assert(/STORAGE_ABORTED|中止|abort/i.test(abortError), abortError);
  assert.equal(afterAbort.books.length, beforeAbort.books.length, 'no partial book');
  assert.equal(afterAbort.assets.length, beforeAbort.assets.length, 'no partial asset');
  assert.equal(afterAbort.chapters.length, beforeAbort.chapters.length);
  assert.equal(afterAbort.staging.length, 0, 'staging marker cleaned after abort: ' + JSON.stringify(afterAbort.staging));
  assert.deepEqual(filesAfterAbort, filesBeforeAbort, 'partial OPFS media removed after abort');
  pass('V09 OPFS write abort mid-import rolls back and removes partial media/marker', `error=${abortError.slice(0, 100)} files=${filesAfterAbort.length}`);
  await openAudio();
  assert.equal((await page.locator('.awBookCard').filter({ hasText: 'OPFS Abort Import' }).count()), 0);

  // 2. IDB write failure (assets put QuotaExceededError) after staging -> staged media discarded, no partial book.
  const beforeIdbFail = await db(); const filesBeforeIdbFail = await opfsFiles();
  await page.evaluate(() => {
    window.__origPutV = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'assets') throw new DOMException('simulated idb quota', 'QuotaExceededError');
      return window.__origPutV.call(this, value, key);
    };
  });
  await importFile(page, smallA, 'IDB Fail Import');
  await page.locator('.awError').waitFor({ timeout: 20000 });
  const idbError = await page.locator('.awError').innerText();
  await page.evaluate(() => { IDBObjectStore.prototype.put = window.__origPutV; });
  await delay(600);
  const afterIdbFail = await db(); const filesAfterIdbFail = await opfsFiles();
  assert.equal(afterIdbFail.books.length, beforeIdbFail.books.length);
  assert.equal(afterIdbFail.assets.length, beforeIdbFail.assets.length);
  assert.equal(afterIdbFail.staging.length, 0, 'staging cleaned after metadata tx failure: ' + JSON.stringify(afterIdbFail.staging));
  assert.deepEqual(filesAfterIdbFail, filesBeforeIdbFail, 'staged OPFS media discarded on metadata failure');
  pass('V09 IDB metadata write failure after staging rolls back and discards staged media', `error=${idbError.slice(0, 100)}`);
  // 3. Cross-backend replacement OPFS -> IDB fallback -> OPFS.
  await openAudio();
  await importFile(page, smallA, 'Cross Backend');
  await page.locator('.awBookCard').filter({ hasText: 'Cross Backend' }).waitFor({ timeout: 30000 });
  await openBook(page, 'Cross Backend');
  let m = await db();
  const book = m.books.find((b) => b.title === 'Cross Backend'); assert(book);
  const oldAsset = m.assets.find((a) => a.id === book.assetIds[0]); assert(oldAsset && oldAsset.storage === 'opfs');
  await page.getByRole('button', { name: '高级设置', exact: true }).click(); await page.locator('.awAdvanced').waitFor();
  // Disable OPFS at runtime to force fallback backend.
  await page.evaluate(() => { Object.defineProperty(navigator.storage, 'getDirectory', { value: undefined, configurable: true }); });
  await page.getByLabel('Replace audio source').setInputFiles(smallB);
  await page.locator('.awNote', { hasText: '已替换/重新关联音源' }).waitFor({ timeout: 30000 });
  m = await db();
  const fallbackAsset = m.assets.find((a) => a.bookId === book.id && a.id !== oldAsset.id);
  assert(fallbackAsset && fallbackAsset.storage === 'idb_blob', 'fallback replacement storage idb_blob: ' + JSON.stringify(fallbackAsset));
  assert(String(fallbackAsset.storageDiagnostics).startsWith('fallback:'), 'fallback diagnostic');
  assert(m.assets.find((a) => a.id === oldAsset.id).supersededBy === fallbackAsset.id);
  assert(m.chapters.find((c) => c.bookId === book.id).ranges[0].assetId === fallbackAsset.id);
  let pr = m.progress.find((p) => p.bookId === book.id); assert.equal(pr.assetId, fallbackAsset.id);
  // Playback from IDB blob backend.
  await page.getByLabel('Play local audio').click();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && !a.paused && a.readyState >= 2 && a.currentTime > 0; }, null, { timeout: 8000 });
  await delay(200);
  await page.getByLabel('Pause local audio').click(); await delay(300);
  // Restore OPFS and replace again -> OPFS backend, previous IDB archived preserved.
  await page.evaluate(() => { delete navigator.storage.getDirectory; });
  const restoreProbe = await page.evaluate(() => typeof navigator.storage.getDirectory);
  assert.equal(restoreProbe, 'function', 'OPFS restored');
  await page.getByLabel('Replace asset select').selectOption(fallbackAsset.id);
  await delay(150);
  await page.getByLabel('Replace audio source').setInputFiles(smallC);
  for (let i = 0; i < 100; i++) {
    await delay(100);
    const cur = await db();
    if (cur.assets.filter((a) => a.bookId === book.id).some((a) => a.id !== oldAsset.id && a.id !== fallbackAsset.id)) break;
  }
  m = await db();
  if (!m.assets.filter((a) => a.bookId === book.id).some((a) => a.id !== oldAsset.id && a.id !== fallbackAsset.id)) {
    const errText = await page.locator('.awError').allInnerTexts().catch(() => []);
    throw Error('second replacement did not commit; errors=' + JSON.stringify(errText) + ' assets=' + JSON.stringify(m.assets.filter((a) => a.bookId === book.id).map((a) => ({ id: a.id, storage: a.storage, storageKey: a.storageKey }))));
  }
  const backAsset = m.assets.find((a) => a.bookId === book.id && a.id !== oldAsset.id && a.id !== fallbackAsset.id);
  assert(backAsset && backAsset.storage === 'opfs', 'replacement back to OPFS: ' + JSON.stringify(backAsset));
  assert(m.assets.find((a) => a.id === fallbackAsset.id).supersededBy === backAsset.id, 'IDB fallback asset archived preserved');
  assert(m.assets.find((a) => a.id === oldAsset.id).supersededBy !== undefined, 'original archived preserved');
  assert(m.chapters.find((c) => c.bookId === book.id).ranges[0].assetId === backAsset.id);
  pr = m.progress.find((p) => p.bookId === book.id); assert.equal(pr.assetId, backAsset.id);
  pass('V09 cross-backend replacements OPFS -> IDB fallback -> OPFS preserve identity/chapters/progress and archives', `old=${oldAsset.storage} fallback=${fallbackAsset.storage}(${fallbackAsset.storageDiagnostics}) back=${backAsset.storage}`);
  // 4. Startup cleanup: active preserved, expired removed, residual committed marker-only.
  await page.getByRole('button', { name: /返回音频书库/ }).click().catch(() => {});
  await page.locator('.awBookCard').filter({ hasText: 'Cross Backend' }).waitFor();
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const app = await root.getDirectoryHandle('glottoflux-audio', { create: true });
    const owner = await app.getDirectoryHandle('guest', { create: true });
    for (const k of ['media-v-active', 'media-v-expired']) { const h = await owner.getFileHandle(k, { create: true }); const w = await h.createWritable(); await w.write(k); await w.close(); }
  });
  const now = Date.now();
  const seed = async (marker) => page.evaluate(async (marker) => {
    const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    await new Promise((ok, bad) => { const t = d.transaction('staging', 'readwrite'); t.objectStore('staging').put(marker, marker.mediaKey); t.oncomplete = ok; t.onerror = () => bad(t.error); });
    d.close();
  }, marker);
  await seed({ mediaKey: 'media-v-active', storage: 'opfs', createdAt: now, updatedAt: now, operation: 'import', state: 'writing', ownerId: 'other-tab', fence: 1, leaseUntil: now + 30000 });
  await seed({ mediaKey: 'media-v-expired', storage: 'opfs', createdAt: now, updatedAt: now, operation: 'import', state: 'writing', ownerId: 'dead-tab', fence: 1, leaseUntil: now - 5000 });
  await page.reload(); await page.locator('.audioWorkspace h1').waitFor(); await delay(600);
  m = await db();
  const filesCleanup = await opfsFiles();
  assert(m.staging.some((x) => x.mediaKey === 'media-v-active'), 'active marker preserved at startup');
  assert(filesCleanup.some((f) => f.name === 'media-v-active'), 'active media preserved at startup');
  assert(!m.staging.some((x) => x.mediaKey === 'media-v-expired'), 'expired marker cleaned at startup');
  assert(!filesCleanup.some((f) => f.name === 'media-v-expired'), 'expired media cleaned at startup');
  pass('V09 startup cleanup preserves active staging and reclaims expired media', `markers=${m.staging.length} files=${filesCleanup.length}`);
  // 5. Incomplete import crash/reopen.
  const crashFile = resolve(work, 'crash-v09.wav'); await writeHugeWav(crashFile, 70 * 1024 * 1024);
  const crashTab = await wire(await context.newPage());
  await openAudio(crashTab);
  await crashTab.getByRole('button', { name: /导入音频/ }).click();
  await crashTab.getByLabel('Audio import files').setInputFiles(crashFile);
  await crashTab.getByRole('button', { name: '解析并预览', exact: true }).click();
  await crashTab.locator('.awPreview').waitFor({ timeout: 60000 });
  await crashTab.getByLabel('Audio title').fill('Incomplete Import');
  const cdp = await context.newCDPSession(crashTab); await cdp.send('Emulation.setCPUThrottlingRate', { rate: 8 });
  const clickP = crashTab.getByLabel('Confirm audio import').click().catch(() => {});
  let marker = null;
  for (let i = 0; i < 300; i++) {
    const d = await db(page);
    marker = d.staging.find((x) => (x.state === 'writing' || x.state === 'verifying') && x.mediaKey !== 'media-v-active');
    if (marker) break;
    await delay(5);
  }
  await crashTab.close().catch(() => {});
  await clickP.catch(() => {});
  await delay(500);
  assert(marker, 'incomplete import marker observed before crash');
  const inspect = await wire(await context.newPage());
  await openAudio(inspect);
  let mCrash = await db(inspect);
  assert(mCrash.staging.some((x) => x.mediaKey === marker.mediaKey), 'active lease marker preserved immediately on reopen');
  assert(!mCrash.books.some((b) => b.title === 'Incomplete Import'), 'no partial book committed');
  const filesCrash = await opfsFiles(inspect);
  assert(filesCrash.some((f) => f.name === marker.mediaKey), 'partial media preserved before lease expiry');
  await inspect.evaluate(async (key) => {
    const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    const cur = await new Promise((ok) => { const r = d.transaction('staging').objectStore('staging').get(key); r.onsuccess = () => ok(r.result); });
    await new Promise((ok, bad) => { const t = d.transaction('staging', 'readwrite'); t.objectStore('staging').put({ ...cur, leaseUntil: Date.now() - 1000 }, key); t.oncomplete = ok; t.onerror = () => bad(t.error); });
    d.close();
  }, marker.mediaKey);
  await inspect.reload(); await inspect.locator('.audioWorkspace h1').waitFor(); await delay(600);
  mCrash = await db(inspect);
  const filesCrashAfter = await opfsFiles(inspect);
  assert(!mCrash.staging.some((x) => x.mediaKey === marker.mediaKey), 'expired incomplete marker cleaned after reopen');
  assert(!filesCrashAfter.some((f) => f.name === marker.mediaKey), 'expired incomplete media cleaned after reopen');
  assert(!mCrash.books.some((b) => b.title === 'Incomplete Import'));
  pass('V09 incomplete import crash/reopen: active lease preserved, expired marker/media reclaimed, no partial commit', `key=${marker.mediaKey}`);
  report.measurements = { opfsAbortError: abortError, idbFailureError: idbError, crossBackend: { original: oldAsset.storage, fallback: fallbackAsset.storage, fallbackDiagnostic: fallbackAsset.storageDiagnostics, restored: backAsset.storage }, startupMarkers: (await db(inspect)).staging.length, crashMediaKey: marker.mediaKey };
  report.status = 'PASS';
  await writeFile(resolve(out, 'v-storage-failures.json'), JSON.stringify(report, null, 2));
  console.log('V-STORAGE-FAILURES PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 2000);
  console.error('V-STORAGE-FAILURES FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'v-storage-failures.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
