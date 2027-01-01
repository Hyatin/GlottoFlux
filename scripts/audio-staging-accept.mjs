import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const port = 4292, url = `http://127.0.0.1:${port}`, out = resolve(process.env.GF_AUDIO_STAGING_OUT ?? 'docs/evidence/audio3r2');
await mkdir(out, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-stg-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], status: '' };
const pass = (name, detail = '') => {
  report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 300) });
  console.log('PASS', name, String(detail).slice(0, 160));
};

function wav(seconds, bits = 8, value = 128) {
  const sr = 8000, bps = bits / 8, size = Math.floor(seconds * sr) * bps, b = Buffer.alloc(44 + size);
  b.write('RIFF', 0); b.writeUInt32LE(36 + size, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * bps, 28); b.writeUInt16LE(bps, 32); b.writeUInt16LE(bits, 34); b.write('data', 36);
  b.writeUInt32LE(size, 40);
  if (bits === 8) b.fill(value, 44);
  return b;
}
async function writeHugeWav(path, dataBytes) {
  const fs = await import('node:fs/promises');
  const fh = await fs.open(path, 'w');
  const hdr = wav(0, 8, 128).subarray(0, 44);
  hdr.writeUInt32LE(36 + dataBytes, 4); hdr.writeUInt32LE(dataBytes, 40);
  await fh.write(hdr);
  const chunk = Buffer.alloc(1024 * 1024, 128);
  let left = dataBytes;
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
let context, page;

async function newPage(ctx = context) {
  const p = await ctx.newPage();
  p.on('dialog', (d) => d.accept());
  p.setDefaultTimeout(25000);
  return p;
}
async function openAudio(p) {
  await p.goto(url + '/?book=F-B#audio');
  await p.locator('.audioWorkspace h1').waitFor();
  await delay(300);
}
async function dbAll(p) {
  return p.evaluate(async () => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = async (s) => new Promise((ok, bad) => { if (!d.objectStoreNames.contains(s)) return ok([]); const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const blobs = await new Promise((ok, bad) => { if (!d.objectStoreNames.contains('blobs')) return ok([]); const tx = d.transaction('blobs'); const st = tx.objectStore('blobs'); const kr = st.getAllKeys(); const vr = st.getAll(); tx.oncomplete = () => ok(kr.result.map((k, i) => ({ key: k, size: vr.result[i]?.size ?? 0 }))); tx.onerror = () => bad(tx.error); });
    const o = { books: await all('books'), assets: await all('assets'), chapters: await all('chapters'), progress: await all('progress'), blobs, staging: await all('staging') };
    d.close(); return o;
  });
}
async function dbPut(p, store, key, value) {
  await p.evaluate(async ({ store, key, value }) => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    await new Promise((ok, bad) => { const tx = d.transaction(store, 'readwrite'); tx.objectStore(store).put(value, key); tx.oncomplete = () => ok(); tx.onerror = () => bad(tx.error); });
    d.close();
  }, { store, key, value });
}
async function dbDelete(p, store, key) {
  await p.evaluate(async ({ store, key }) => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    await new Promise((ok, bad) => { const tx = d.transaction(store, 'readwrite'); tx.objectStore(store).delete(key); tx.oncomplete = () => ok(); tx.onerror = () => bad(tx.error); });
    d.close();
  }, { store, key });
}
async function opfsWrite(p, key, content = 'staging-bytes') {
  return p.evaluate(async ({ key, content }) => {
    const root = await navigator.storage.getDirectory();
    const app = await root.getDirectoryHandle('glottoflux-audio', { create: true });
    const owner = await app.getDirectoryHandle('guest', { create: true });
    const handle = await owner.getFileHandle(key, { create: true });
    const w = await handle.createWritable(); await w.write(content); await w.close();
  }, { key, content });
}
async function opfsStat(p, key) {
  return p.evaluate(async (key) => {
    const root = await navigator.storage.getDirectory();
    const app = await root.getDirectoryHandle('glottoflux-audio', { create: true });
    const owner = await app.getDirectoryHandle('guest', { create: true });
    try {
      const h = await owner.getFileHandle(key);
      const f = await h.getFile();
      return { exists: true, size: f.size, content: (await f.text()).slice(0, 80) };
    } catch (e) { return { exists: false, error: String(e?.name ?? e) }; }
  }, key);
}
async function opfsMakeBlockingDir(p, key) {
  await p.evaluate(async (key) => {
    const root = await navigator.storage.getDirectory();
    const app = await root.getDirectoryHandle('glottoflux-audio', { create: true });
    const owner = await app.getDirectoryHandle('guest', { create: true });
    const dir = await owner.getDirectoryHandle(key, { create: true });
    const fh = await dir.getFileHandle('blocker', { create: true });
    const w = await fh.createWritable(); await w.write('x'); await w.close();
  }, key);
}
async function opfsRemoveDir(p, key) {
  await p.evaluate(async (key) => {
    const root = await navigator.storage.getDirectory();
    const app = await root.getDirectoryHandle('glottoflux-audio', { create: true });
    const owner = await app.getDirectoryHandle('guest', { create: true });
    await owner.removeEntry(key, { recursive: true });
  }, key);
}
async function seedMarker(p, marker) {
  await dbPut(p, 'staging', marker.mediaKey, marker);
}
function markerOf(mediaKey, over = {}) {
  const now = Date.now();
  return { mediaKey, storage: 'opfs', createdAt: now, updatedAt: now, operation: 'import', state: 'writing', ownerId: 'writer-other-tab', fence: 1, leaseUntil: now + 30000, ...over };
}
async function refreshAudio(p = page) {
  if (!p.url().startsWith(url)) { await openAudio(p); return; }
  await p.reload();
  await p.locator('.audioWorkspace h1').waitFor();
  await delay(500);
}
async function importFiles(p, files, title) {
  await p.getByRole('button', { name: /导入音频/ }).click();
  await p.getByLabel('Audio import files').setInputFiles(files);
  await p.getByRole('button', { name: '解析并预览', exact: true }).click();
  await p.locator('.awPreview').waitFor({ timeout: 30000 });
  if (title) await p.getByLabel('Audio title').fill(title);
  await p.getByLabel('Confirm audio import').click();
  await p.locator('.awBookCard').filter({ hasText: title ?? '' }).first().waitFor({ timeout: 60000 });
}

try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await newPage();
  await openAudio(page);

  // 1. Active staging marker (future lease) survives another tab's list/cleanup; media stays.
  await opfsWrite(page, 'media-active-test', 'active-bytes');
  await seedMarker(page, markerOf('media-active-test', { state: 'writing', leaseUntil: Date.now() + 30000 }));
  const tabB = await newPage();
  await refreshAudio(tabB);
  let m = await dbAll(tabB); let fs = await opfsStat(tabB, 'media-active-test');
  assert(m.staging.some((x) => x.mediaKey === 'media-active-test' && x.state === 'writing'), 'active marker preserved by other tab');
  assert(fs.exists && fs.content === 'active-bytes', 'active media preserved by other tab');
  pass('AR-R01 active writing staging preserved across tabs (list/cleanup does not delete)', JSON.stringify({ markers: m.staging.length, activeBytes: fs.size }));
  await dbDelete(tabB, 'staging', 'media-active-test'); await tabB.evaluate(async () => { const r = await navigator.storage.getDirectory(); const a = await r.getDirectoryHandle('glottoflux-audio'); const o = await a.getDirectoryHandle('guest'); await o.removeEntry('media-active-test'); });
  await tabB.close();

  // 2. Expired writing marker is reclaimed and partial media deleted.
  await opfsWrite(page, 'media-expired-test', 'expired-bytes');
  await seedMarker(page, markerOf('media-expired-test', { state: 'writing', leaseUntil: Date.now() - 5000 }));
  await refreshAudio();
  m = await dbAll(page); fs = await opfsStat(page, 'media-expired-test');
  assert(!m.staging.some((x) => x.mediaKey === 'media-expired-test'), 'expired marker reclaimed');
  assert(!fs.exists, 'expired partial media deleted');
  pass('AR-R01 expired writing staging reclaimed with media deletion', 'marker cleared & opfs file removed');

  // 3. Terminal markers cancelled/failed/abandoned cleaned even with future lease.
  for (const state of ['cancelled', 'failed', 'abandoned']) {
    const key = 'media-' + state + '-test';
    await opfsWrite(page, key, state);
    await seedMarker(page, markerOf(key, { state, leaseUntil: Date.now() + 30000 }));
  }
  await refreshAudio();
  m = await dbAll(page);
  for (const state of ['cancelled', 'failed', 'abandoned']) {
    const key = 'media-' + state + '-test';
    assert(!m.staging.some((x) => x.mediaKey === key), state + ' marker cleaned: ' + JSON.stringify(m.staging));
    assert(!(await opfsStat(page, key)).exists, state + ' media cleaned');
  }
  pass('AR-R01 terminal staging states cancelled/failed/abandoned cleaned', '3 markers & 3 media removed');

  // 4. Real import then residual committed marker removes marker only, keeps committed media readable.
  const small = resolve(work, 'small.wav'); await writeFile(small, wav(4, 8, 128));
  await importFiles(page, [small], 'Staging Committed');
  m = await dbAll(page);
  const book = m.books.find((b) => b.title === 'Staging Committed'); assert(book, 'book imported');
  const asset = m.assets.find((a) => a.bookId === book.id); assert(asset && asset.storage === 'opfs', 'asset stored opfs');
  const committedKey = asset.storageKey.split('/').at(-1);
  const committedBefore = await opfsStat(page, committedKey);
  await seedMarker(page, { mediaKey: committedKey, storage: 'opfs', createdAt: Date.now(), updatedAt: Date.now(), operation: 'import', state: 'committed', ownerId: 'writer-dead', fence: 1 });
  await refreshAudio();
  m = await dbAll(page);
  fs = await opfsStat(page, committedKey);
  assert(!m.staging.some((x) => x.mediaKey === committedKey), 'residual committed marker removed');
  assert(fs.exists && fs.size === committedBefore.size, 'committed media retained');
  // Unreferenced committed residual marker: marker only, media retained per contract.
  await opfsWrite(page, 'media-committed-orphan', 'orphan-committed');
  await seedMarker(page, { mediaKey: 'media-committed-orphan', storage: 'opfs', createdAt: Date.now(), updatedAt: Date.now(), operation: 'import', state: 'committed', ownerId: 'writer-dead', fence: 1 });
  await refreshAudio();
  m = await dbAll(page);
  fs = await opfsStat(page, 'media-committed-orphan');
  assert(!m.staging.some((x) => x.mediaKey === 'media-committed-orphan'), 'unreferenced committed marker removed');
  assert(fs.exists, 'residual committed cleanup deletes marker only');
  pass('AR-R01 residual committed marker removes marker only, committed media retained', `assetSize=${fs.size}`);
  await page.evaluate(async () => { const r = await navigator.storage.getDirectory(); const a = await r.getDirectoryHandle('glottoflux-audio'); const o = await a.getDirectoryHandle('guest'); await o.removeEntry('media-committed-orphan').catch(() => {}); });

  // 5. Failed deletion remains retryable via marker/fence; after blocker removed and lease expired, retry succeeds.
  await opfsMakeBlockingDir(page, 'media-retry-test');
  await seedMarker(page, markerOf('media-retry-test', { state: 'failed', leaseUntil: Date.now() + 30000 }));
  await refreshAudio();
  m = await dbAll(page);
  let retryMarker = m.staging.find((x) => x.mediaKey === 'media-retry-test');
  assert(retryMarker, 'marker kept after deletion failure');
  assert.equal(retryMarker.state, 'abandoned');
  assert(retryMarker.fence >= 2, 'claimed with new fence');
  const firstFence = retryMarker.fence;
  assert((await opfsStat(page, 'media-retry-test')).exists === false, 'blocking dir is not a file');
  // Replace blocking dir with a real file and expire claim lease to simulate next recovery attempt.
  await opfsRemoveDir(page, 'media-retry-test');
  await opfsWrite(page, 'media-retry-test', 'retry-bytes');
  await dbPut(page, 'staging', 'media-retry-test', { ...retryMarker, leaseUntil: Date.now() - 1000 });
  await refreshAudio();
  m = await dbAll(page);
  assert(!m.staging.some((x) => x.mediaKey === 'media-retry-test'), 'retry cleanup cleared marker');
  assert(!(await opfsStat(page, 'media-retry-test')).exists, 'retry cleanup deleted media');
  pass('AR-R01 failed deletion stays retryable with claimed fence', `firstClaimFence=${firstFence} retried=true`);

  // 6. Batch import + actual concurrent other-tab library refresh during staging; active marker survives and commit succeeds.
  const bigA = resolve(work, 'batch-a.wav'), bigB = resolve(work, 'batch-b.wav');
  await writeHugeWav(bigA, 70 * 1024 * 1024); await writeHugeWav(bigB, 70 * 1024 * 1024);
  await page.bringToFront();
  await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor();
  await page.getByRole('button', { name: /导入音频/ }).click();
  await page.getByLabel('Audio import files').setInputFiles([bigA, bigB]);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.awPreview').waitFor({ timeout: 60000 });
  await page.getByLabel('Audio title').fill('Concurrent Batch');
  const saveClick = page.getByLabel('Confirm audio import').click();
  const tabC = await newPage();
  await tabC.goto(url + '/?book=F-B#audio');
  await tabC.locator('.audioWorkspace h1').waitFor();
  let seenDuring = [];
  for (let i = 0; i < 40; i++) {
    const d = await dbAll(tabC);
    if (d.staging.length) { seenDuring = d.staging.map((x) => ({ key: x.mediaKey, state: x.state, leaseFuture: x.leaseUntil > Date.now() })); break; }
    await delay(15);
  }
  await saveClick;
  await page.locator('.awBookCard').filter({ hasText: 'Concurrent Batch' }).waitFor({ timeout: 60000 });
  await tabC.close();
  m = await dbAll(page);
  const cbook = m.books.find((b) => b.title === 'Concurrent Batch'); assert(cbook && cbook.chapterCount === 2);
  assert(!m.staging.length, 'no staging markers after concurrent batch commit: ' + JSON.stringify(m.staging));
  const cassets = m.assets.filter((a) => a.bookId === cbook.id);
  assert.equal(cassets.length, 2);
  for (const a of cassets) assert((await opfsStat(page, a.storageKey.split('/').at(-1))).exists, 'committed media exists');
  pass('AR-R01 batch import concurrent with other-tab library refresh succeeds; active staging not deleted', JSON.stringify({ observedMarkers: seenDuring.length, observed: seenDuring[0] ?? null, assets: cassets.length }));

  // 7. Crash mid-import (tab closed during writing): partial staging is preserved until lease expiry, then reclaimed.
  const crashFile = resolve(work, 'crash-mid.wav');
  await writeHugeWav(crashFile, 120 * 1024 * 1024);
  async function crashDuringWrite(title) {
    const crashTab = await newPage();
    await openAudio(crashTab);
    await crashTab.getByRole('button', { name: /导入音频/ }).click();
    await crashTab.getByLabel('Audio import files').setInputFiles(crashFile);
    await crashTab.getByRole('button', { name: '解析并预览', exact: true }).click();
    await crashTab.locator('.awPreview').waitFor({ timeout: 60000 });
    await crashTab.getByLabel('Audio title').fill(title);
    const cdp = await context.newCDPSession(crashTab);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 8 });
    const crashClick = crashTab.getByLabel('Confirm audio import').click().catch(() => {});
    let seen;
    for (let i = 0; i < 300; i++) {
      const d = await dbAll(page);
      seen = d.staging.find((x) => x.state === 'writing' || x.state === 'verifying');
      if (seen) break;
      await delay(3);
    }
    await crashTab.close().catch(() => {});
    await crashClick.catch(() => {});
    await delay(400);
    return seen;
  }
  let crashMarker = await crashDuringWrite('Crash Mid Import');
  let crashKey = crashMarker?.mediaKey;
  if (!crashMarker) {
    crashMarker = await crashDuringWrite('Crash Mid Import 2');
    crashKey = crashMarker?.mediaKey;
  }
  m = await dbAll(page);
  crashMarker = m.staging.find((x) => x.mediaKey === crashKey && (x.state === 'writing' || x.state === 'verifying')) ?? crashMarker;
  crashKey = crashMarker?.mediaKey;
  assert(crashMarker && crashKey, 'crash-before-commit marker observed: ' + JSON.stringify(m.staging.map((x) => [x.mediaKey, x.state])));
  const crashLeaseActive = crashMarker.leaseUntil > Date.now();
  assert(crashLeaseActive, 'crashed active marker lease still active immediately');
  await refreshAudio();
  m = await dbAll(page);
  const preserved = m.staging.find((x) => x.mediaKey === crashKey);
  assert(preserved, 'active lease preserved after reopen (no premature cleanup)');
  // Expire the dead writer lease; next recovery scan must reclaim.
  await dbPut(page, 'staging', crashKey, { ...preserved, leaseUntil: Date.now() - 1000 });
  await refreshAudio();
  m = await dbAll(page);
  assert(!m.staging.some((x) => x.mediaKey === crashKey), 'crashed staging marker reclaimed after lease expiry');
  assert(!(await opfsStat(page, crashKey)).exists, 'crashed partial media deleted after lease expiry');
  assert(!m.books.some((b) => b.title.startsWith('Crash Mid Import')), 'no partial book committed');
  pass('AR-R01 crash mid-import: active lease preserved, expired marker/media reclaimed, no partial commit', `key=${crashKey}`);

  // 8. Replacement staging is atomic: new media committed and old archived, no residual marker.
  await page.bringToFront();
  await page.locator('.awBookCard').filter({ hasText: 'Staging Committed' }).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor();
  await page.getByRole('button', { name: '高级设置', exact: true }).click();
  await page.locator('.awAdvanced').waitFor();
  const beforeReplace = await dbAll(page);
  const replOld = beforeReplace.assets.find((a) => a.id === asset.id);
  const replNewFile = resolve(work, 'replace-small.wav'); await writeFile(replNewFile, wav(4, 8, 180));
  await page.getByLabel('Replace audio source').setInputFiles(replNewFile);
  await page.locator('.awNote', { hasText: '已替换/重新关联音源' }).waitFor({ timeout: 30000 });
  const afterReplace = await dbAll(page);
  assert(!afterReplace.staging.length, 'no residual staging marker after replacement');
  const newActive = afterReplace.assets.find((a) => a.bookId === book.id && a.id !== asset.id);
  assert(newActive, 'replacement created new immutable asset version');
  assert.equal(newActive.supersedes, asset.id, 'new version supersedes old asset');
  assert(afterReplace.assets.find((a) => a.id === asset.id).supersededBy === newActive.id, 'old archived preserved');
  assert(newActive.storageKey !== replOld.storageKey, 'new asset storage key differs');
  assert((await opfsStat(page, newActive.storageKey.split('/').at(-1))).exists, 'replacement media committed');
  assert((await opfsStat(page, replOld.storageKey.split('/').at(-1))).exists, 'old archived media preserved');
  assert.equal(afterReplace.chapters.find((c) => c.bookId === book.id).ranges[0].assetId, newActive.id, 'chapter points to new version');
  pass('AR-R01 replacement staging atomically committed with marker removed, old archived preserved', `oldKey=${replOld.storageKey.split('/').at(-1).slice(0,16)} newKey=${newActive.storageKey.split('/').at(-1).slice(0,16)}`);

  // 9. IDB blob fallback backend: multi-file import, active marker preserved, expired marker+blob reclaimed, residual committed marker-only.
  const idbContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await idbContext.addInitScript(() => {
    try { Object.defineProperty(navigator.storage, 'getDirectory', { value: undefined, configurable: true }); } catch {}
  });
  const ip = await newPage(idbContext);
  await openAudio(ip);
  const sm = await ip.evaluate(() => typeof navigator.storage.getDirectory);
  assert.equal(sm, 'undefined', 'OPFS disabled in fallback context');
  const f1 = resolve(work, 'idb1.wav'), f2 = resolve(work, 'idb2.wav');
  await writeFile(f1, wav(3, 8, 140)); await writeFile(f2, wav(3, 8, 160));
  await importFiles(ip, [f1, f2], 'IDB Fallback');
  let im = await dbAll(ip);
  const ibook = im.books.find((b) => b.title === 'IDB Fallback'); assert(ibook && ibook.chapterCount === 2);
  const iassets = im.assets.filter((a) => a.bookId === ibook.id);
  assert.equal(iassets.length, 2);
  for (const a of iassets) {
    assert.equal(a.storage, 'idb_blob', 'fallback storage idb_blob');
    assert(String(a.storageDiagnostics).startsWith('fallback:'), 'fallback diagnostic retained');
    const k = a.storageKey.includes('/') ? a.storageKey.split('/').at(-1) : a.storageKey;
    assert(im.blobs.some((b) => b.key === k), 'blob stored in IDB');
  }
  assert(!im.staging.length, 'no residual markers after IDB import');
  // Seed active IDB marker+blob with future lease -> preserved by other tab.
  await ip.evaluate(async () => {
    const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    await new Promise((ok, bad) => { const tx = d.transaction('blobs', 'readwrite'); tx.objectStore('blobs').put(new Blob(['idb-active-bytes']), 'media-idb-active'); tx.oncomplete = ok; tx.onerror = () => bad(tx.error); });
    d.close();
  });
  await seedMarker(ip, { mediaKey: 'media-idb-active', storage: 'idb_blob', createdAt: Date.now(), updatedAt: Date.now(), operation: 'import', state: 'writing', ownerId: 'writer-other', fence: 1, leaseUntil: Date.now() + 30000 });
  await refreshAudio(ip);
  im = await dbAll(ip);
  assert(im.staging.some((x) => x.mediaKey === 'media-idb-active' && x.state === 'writing'), 'idb active marker preserved');
  assert(im.blobs.some((b) => b.key === 'media-idb-active'), 'idb active blob preserved');
  // Expire -> cleanup should break marker/lease then delete IDB blob on retry path (cleanup deletes marker after media).
  await dbPut(ip, 'staging', 'media-idb-active', { ...(im.staging.find((x) => x.mediaKey === 'media-idb-active')), leaseUntil: Date.now() - 1000 });
  await refreshAudio(ip);
  im = await dbAll(ip);
  assert(!im.staging.some((x) => x.mediaKey === 'media-idb-active'), 'idb expired marker reclaimed');
  assert(!im.blobs.some((b) => b.key === 'media-idb-active'), 'idb expired blob deleted');
  // Residual committed marker on referenced IDB asset: marker removed, blob retained.
  const refKey = iassets[0].storageKey.includes('/') ? iassets[0].storageKey.split('/').at(-1) : iassets[0].storageKey;
  await seedMarker(ip, { mediaKey: refKey, storage: 'idb_blob', createdAt: Date.now(), updatedAt: Date.now(), operation: 'import', state: 'committed', ownerId: 'writer-dead', fence: 1 });
  await refreshAudio(ip);
  im = await dbAll(ip);
  assert(!im.staging.some((x) => x.mediaKey === refKey), 'idb residual committed marker removed');
  assert(im.blobs.some((b) => b.key === refKey), 'idb committed blob retained');
  pass('AR-R01 IDB blob fallback: batch import, active preserved, expired reclaimed, residual committed marker-only', JSON.stringify({ assets: iassets.length, diagnostic: iassets[0].storageDiagnostics }));
  await idbContext.close();

  report.status = 'PASS';
  await writeFile(resolve(out, 'staging-results.json'), JSON.stringify(report, null, 2));
  console.log('STAGING PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e && e.stack ? e.stack : e).slice(0, 2000);
  console.error('STAGING FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'staging-results.json'), JSON.stringify(report, null, 2));
} finally {
  await context?.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
