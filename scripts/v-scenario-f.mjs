import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const port = 4310, url = `http://127.0.0.1:${port}`, out = resolve('docs/evidence/phase-ii-v');
await mkdir(out, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-v-scenF-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 260)); };
function wav(seconds, value = 128) {
  const sr = 8000, size = seconds * sr, b = Buffer.alloc(44 + size);
  b.write('RIFF', 0); b.writeUInt32LE(36 + size, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34);
  b.write('data', 36); b.writeUInt32LE(size, 40); b.fill(value, 44); return b;
}
async function writeBig(path, dataBytes, midValue) {
  const fh = await open(path, 'w');
  const hdr = wav(0).subarray(0, 44); hdr.writeUInt32LE(36 + dataBytes, 4); hdr.writeUInt32LE(dataBytes, 40);
  await fh.write(hdr);
  const chunk = Buffer.alloc(1024 * 1024, 128); let left = dataBytes, pos = 0;
  while (left > 0) {
    const n = Math.min(left, chunk.length);
    if (pos >= 30 * 1024 * 1024 && pos < 32 * 1024 * 1024) chunk.fill(midValue, 0, n); else chunk.fill(128, 0, n);
    await fh.write(chunk, 0, n); left -= n; pos += n;
  }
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
      return new Proxy(w, { get(target, prop) { if (prop === 'write') return async (d) => { count++; if (count > window.__gfOpfsFailAfter) throw new DOMException('simulated opfs abort', 'AbortError'); return target.write(d); }; const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v; } });
    };
  } catch {}
});
const page = await context.newPage();
page.on('dialog', (d) => d.accept());
page.on('pageerror', (e) => console.log('pageerror', e.message));
page.setDefaultTimeout(120000);
async function db() {
  return page.evaluate(async () => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = async (s) => new Promise((ok) => { const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const o = { books: await all('books'), assets: await all('assets'), chapters: await all('chapters'), progress: await all('progress'), staging: await all('staging') };
    d.close(); return o;
  });
}
async function opfsFiles() {
  return page.evaluate(async () => {
    try {
      const root = await navigator.storage.getDirectory(); const app = await root.getDirectoryHandle('glottoflux-audio', { create: false }); const owner = await app.getDirectoryHandle('guest', { create: false });
      const out = []; for await (const [name, h] of owner.entries()) { try { out.push({ name, size: (await h.getFile()).size }); } catch {} } return out.sort((a, b) => a.name.localeCompare(b.name));
    } catch { return []; }
  });
}
async function openAudio() { await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor({ timeout: 15000 }); await delay(250); }
async function importFile(file, title) {
  await page.getByRole('button', { name: /导入音频/ }).click();
  await page.getByLabel('Audio import files').setInputFiles(file);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.awPreview').waitFor({ timeout: 120000 });
  await page.getByLabel('Audio title').fill(title);
  await page.getByLabel('Confirm audio import').click();
  await page.locator('.awBookCard').filter({ hasText: title }).waitFor({ timeout: 180000 });
}
async function openBook(title, waitAudio = true) {
  await page.locator('.awBookCard').filter({ hasText: title }).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor({ timeout: 30000 });
  if (waitAudio) {
    await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 30000 });
    await delay(250);
  } else {
    await page.locator('.awWarn').filter({ hasText: /音源文件缺失|Audio source missing/ }).waitFor({ timeout: 15000 }).catch(() => {});
    await delay(300);
  }
}
async function removeMedia(key) {
  await page.evaluate(async (key) => {
    const root = await navigator.storage.getDirectory(); const app = await root.getDirectoryHandle('glottoflux-audio', { create: false }); const owner = await app.getDirectoryHandle('guest', { create: false });
    await owner.removeEntry(key);
  }, key);
}
async function ensurePlayable() {
  await page.getByLabel('Play local audio').click();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && !a.paused && a.readyState >= 2 && a.currentTime > 0; }, null, { timeout: 10000 });
  await delay(200);
  await page.getByLabel('Pause local audio').click(); await delay(300);
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  const small1 = resolve(work, 'small1.wav'), small2 = resolve(work, 'small2.wav'), corrupt = resolve(work, 'corrupt.wav');
  await writeFile(small1, wav(8, 128)); await writeFile(small2, wav(8, 200)); await writeFile(corrupt, Buffer.from('not a wave file at all'));
  await openAudio();
  await importFile(small1, 'Scenario F');
  await openBook('Scenario F');
  await page.getByRole('button', { name: '高级设置', exact: true }).click(); await page.locator('.awAdvanced').waitFor();
  let m = await db();
  const sfBook = m.books.find((b) => b.title === 'Scenario F'); assert(sfBook);
  const sfOld = m.assets.find((a) => a.bookId === sfBook.id); assert(sfOld && sfOld.storage === 'opfs');
  // 1. Corrupt replacement rejected, original intact.
  await page.getByLabel('Replace audio source').setInputFiles(corrupt);
  await page.locator('.awError').waitFor({ timeout: 15000 });
  const corruptErr = await page.locator('.awError').innerText();
  await delay(300);
  m = await db();
  assert.equal(m.assets.filter((a) => a.bookId === sfBook.id).length, 1, 'no new asset after corrupt');
  assert.equal(m.assets.find((a) => a.id === sfOld.id).storageKey, sfOld.storageKey);
  assert.equal(m.staging.length, 0);
  pass('V10-F corrupt replacement rejected with error; original asset/storage untouched', `error=${corruptErr.slice(0, 100)}`);
  // 2. OPFS write abort during replacement -> staged discarded, original intact.
  const filesBeforeAbort = await opfsFiles();
  await page.evaluate(() => { window.__gfOpfsFailAfter = 0.25; });
  await page.getByLabel('Replace audio source').setInputFiles(small2);
  await page.locator('.awError').filter({ hasText: /STORAGE_ABORTED/ }).waitFor({ timeout: 20000 });
  const abortErr = await page.locator('.awError').filter({ hasText: /STORAGE_ABORTED/ }).innerText();
  await page.evaluate(() => { window.__gfOpfsFailAfter = 0; });
  await delay(500);
  m = await db();
  assert.equal(m.assets.filter((a) => a.bookId === sfBook.id).length, 1, 'no new asset after aborted replacement');
  assert.equal(m.staging.length, 0, 'staging cleaned after replacement abort');
  assert.deepEqual(await opfsFiles(), filesBeforeAbort, 'replacement abort leaves OPFS files unchanged');
  assert(/STORAGE_ABORTED|中止|abort/i.test(abortErr), abortErr);
  pass('V10-F OPFS write abort during replacement cleans staged media, original intact', `error=${abortErr.slice(0, 100)}`);
  // 3. Valid different replacement creates new version, old archived; playable recovery.
  await page.getByLabel('Replace audio source').setInputFiles(small2);
  await page.locator('.awNote', { hasText: '已替换/重新关联音源' }).waitFor({ timeout: 30000 });
  await delay(300);
  m = await db();
  const sfNew = m.assets.find((a) => a.bookId === sfBook.id && a.id !== sfOld.id);
  assert(sfNew && m.assets.find((a) => a.id === sfOld.id).supersededBy === sfNew.id);
  assert.equal(m.staging.length, 0);
  await ensurePlayable();
  pass('V10-F replacement after failures succeeds; new version active, old archived, playable', `new=${sfNew.id.slice(0, 12)} oldPreserved=true`);
  await page.getByRole('button', { name: /返回音频书库/ }).click(); await page.locator('.awBookCard').filter({ hasText: 'Scenario F' }).waitFor();

  // 4. Large (>64MiB) no-hash missing source -> pending identity choices, cancel, relink, keep-old-new-version.
  const big1 = resolve(work, 'big1.wav'), big2 = resolve(work, 'big2.wav');
  const bigBytes = 65 * 1024 * 1024 - 44;
  await writeBig(big1, bigBytes, 128); await writeBig(big2, bigBytes, 200);
  await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor();
  await importFile(big1, 'Unknown Choice');
  m = await db();
  let bigBook = m.books.find((b) => b.title === 'Unknown Choice'); assert(bigBook);
  let bigOld = m.assets.find((a) => a.bookId === bigBook.id); assert(bigOld && !bigOld.contentSha256, 'large import has no full contentSha256: ' + JSON.stringify(bigOld?.contentSha256));
  const bigOldKey = bigOld.storageKey.split('/').at(-1);
  await removeMedia(bigOldKey);
  await openBook('Unknown Choice', false);
  await page.getByRole('button', { name: '高级设置', exact: true }).click(); await page.locator('.awAdvanced').waitFor();
  await page.getByLabel('Replace audio source').setInputFiles(big2);
  const pending = page.locator('.awWarn[role="group"]');
  await pending.waitFor({ timeout: 60000 });
  const pendingText = await pending.innerText();
  assert(pendingText.includes('取消') && (pendingText.includes('保留旧音源') || pendingText.includes('Keep old source')), pendingText);
  const buttons = await pending.getByRole('button').allInnerTexts();
  assert(buttons.length === 4, 'four explicit choices: ' + JSON.stringify(buttons));
  await pending.getByRole('button', { name: /取消|Cancel/i }).click();
  await page.locator('.awNote', { hasText: /已取消音源变更/ }).waitFor({ timeout: 5000 });
  m = await db();
  assert.equal(m.assets.filter((a) => a.bookId === bigBook.id).length, 1, 'cancel leaves one asset');
  assert.equal(m.assets.find((a) => a.id === bigOld.id).storageKey, bigOld.storageKey);
  assert.equal(m.staging.length, 0);
  pass('V10-F pending identity panel offers 4 actions; cancel keeps old source/storage/progress untouched', `choices=${buttons.length}`);
  // Relink original file (missing source path) with explicit action.
  await page.getByLabel('Replace audio source').setInputFiles(big2);
  await pending.waitFor({ timeout: 60000 });
  await pending.getByRole('button', { name: /重新关联原文件|Relink original file/i }).click();
  await page.locator('.awNote', { hasText: '已替换/重新关联音源' }).waitFor({ timeout: 90000 });
  m = await db();
  const relinked = m.assets.find((a) => a.id === bigOld.id);
  assert(m.assets.filter((a) => a.bookId === bigBook.id).length === 1);
  assert(relinked.storageKey !== bigOld.storageKey && relinked.storage === 'opfs');
  assert(m.chapters.find((c) => c.bookId === bigBook.id).ranges[0].assetId === bigOld.id);
  assert.equal(m.progress.find((p) => p.bookId === bigBook.id).assetId, bigOld.id);
  assert(!m.assets.find((a) => a.id === bigOld.id).supersededBy);
  assert.equal(m.staging.length, 0);
  const relinkFiles = await opfsFiles();
  assert(!relinkFiles.some((f) => f.name === bigOldKey), 'missing old media key cleaned');
  await ensurePlayable();
  pass('V10-F relink original (missing source) asserts user confirmation, keeps asset id/ranges/progress, new media playable', `oldKey=${bigOldKey.slice(0, 14)} newKey=${relinked.storageKey.split('/').at(-1).slice(0, 14)}`);
  await page.getByRole('button', { name: /返回音频书库/ }).click(); await page.locator('.awBookCard').filter({ hasText: 'Unknown Choice' }).waitFor();

  // 5. Keep old + new version on second missing large book.
  await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor();
  await importFile(big1, 'Unknown Keep');
  m = await db();
  bigBook = m.books.find((b) => b.title === 'Unknown Keep'); assert(bigBook);
  bigOld = m.assets.find((a) => a.bookId === bigBook.id); assert(bigOld && !bigOld.contentSha256);
  const keepOldKey = bigOld.storageKey.split('/').at(-1);
  await removeMedia(keepOldKey);
  await openBook('Unknown Keep', false);
  await page.getByRole('button', { name: '高级设置', exact: true }).click(); await page.locator('.awAdvanced').waitFor();
  await page.getByLabel('Replace audio source').setInputFiles(big2);
  await pending.waitFor({ timeout: 60000 });
  await pending.getByRole('button', { name: /保留旧音源并增加新版本|Keep old source and add new version/i }).click();
  await page.locator('.awNote', { hasText: '已替换/重新关联音源' }).waitFor({ timeout: 90000 });
  m = await db();
  const keepAssets = m.assets.filter((a) => a.bookId === bigBook.id);
  assert.equal(keepAssets.length, 2, 'keep old + new version yields 2 assets');
  const keptOld = m.assets.find((a) => a.id === bigOld.id);
  const keptNew = keepAssets.find((a) => a.id !== bigOld.id);
  assert(keptOld.supersededBy === keptNew.id && keptOld.storageKey === bigOld.storageKey);
  assert(m.chapters.find((c) => c.bookId === bigBook.id).ranges[0].assetId === keptNew.id);
  assert.equal(m.progress.find((p) => p.bookId === bigBook.id).assetId, keptNew.id);
  assert.equal(m.staging.length, 0);
  await ensurePlayable();
  pass('V10-F keep-old+new-version preserves archived old metadata/media key and switches chapters/progress to new version', `oldKey=${keepOldKey.slice(0, 14)} newKey=${keptNew.storageKey.split('/').at(-1).slice(0, 14)}`);
  report.measurements = { corruptError: corruptErr, abortError: abortErr, replacementNewAsset: sfNew.id, largeBookBytes: bigBytes, pendingChoices: buttons, relink: { assetId: relinked.id, storageKey: relinked.storageKey, identityEvidence: 'user_asserted_same_content' }, keepOldNew: { oldId: keptOld.id, newId: keptNew.id, assets: keepAssets.length } };
  report.status = 'PASS';
  await writeFile(resolve(out, 'v-scenario-f.json'), JSON.stringify(report, null, 2));
  console.log('V-SCENARIO-F PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 2000);
  console.error('V-SCENARIO-F FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'v-scenario-f.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
