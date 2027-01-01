import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const port = 4307, url = `http://127.0.0.1:${port}`;
const apiPort = 4401, apiUrl = `http://127.0.0.1:${apiPort}`;
const out = resolve('docs/evidence/phase-ii-v'); await mkdir(out, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-v-account-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 240)); };
const apiDir = (await mkdtemp(resolve(tmpdir(), 'gf-v-account-api-'))) + '/';
const apiEnv = { ...process.env, GF_PORT: String(apiPort), GF_DB: apiDir + 'test.sqlite', GF_SECRET: randomUUID(), GF_ORIGIN: url };
const apiProc = spawn(process.execPath, ['--experimental-transform-types', 'apps/api/server.ts'], { env: apiEnv, stdio: ['ignore', 'pipe', 'inherit'] });
await Promise.race([once(apiProc.stdout, 'data'), once(apiProc, 'exit').then(() => { throw Error('api startup failed'); })]);
const server = createServer(async (req, res) => {
  const reqUrl = req.url ?? '/';
  if (reqUrl.startsWith('/api/')) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const headers = { ...req.headers }; delete headers.host; delete headers['content-length'];
        const upstream = await fetch(apiUrl + reqUrl, { method: req.method, headers, ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }) });
        const outHeaders = {};
        upstream.headers.forEach((v, k) => { if (!['content-encoding', 'transfer-encoding', 'content-length'].includes(k)) outHeaders[k] = v; });
        res.writeHead(upstream.status, outHeaders); res.end(Buffer.from(await upstream.arrayBuffer()));
      } catch { res.writeHead(502).end(); }
    });
    return;
  }
  const p = new URL(reqUrl, url).pathname, path = p === '/' ? '/index.html' : p;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) return res.writeHead(404).end();
  try {
    res.setHeader('content-type', { svg: 'image/svg+xml', js: 'text/javascript', html: 'text/html', css: 'text/css', json: 'application/json', flac: 'audio/flac' }[path.split('.').at(-1)]);
    res.end(await readFile(resolve('apps/web/dist' + path)));
  } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
function wav(seconds) {
  const sr = 8000, size = seconds * sr, b = Buffer.alloc(44 + size);
  b.write('RIFF', 0); b.writeUInt32LE(36 + size, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34);
  b.write('data', 36); b.writeUInt32LE(size, 40); b.fill(128, 44); return b;
}
const browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
report.browser = browser.version();
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.on('dialog', (d) => d.accept());
page.on('pageerror', (e) => console.log('pageerror', e.message));
page.setDefaultTimeout(30000);
async function ready() {
  const take = page.getByText('接管播放', { exact: true });
  const play = page.locator('[aria-label="Play"]');
  await play.or(take).first().waitFor({ timeout: 15000 });
  if (await take.isVisible().catch(() => false)) await take.click();
}
async function openAudio() { await page.locator('.rail a[href="#audio"], a[href="#audio"]').first().click().catch(async () => { await page.goto(url + '/?book=F-B#audio'); }); await page.locator('.audioWorkspace h1').waitFor({ timeout: 15000 }); }
async function openTexts() { await page.locator('.rail a[href="#texts"], a[href="#texts"]').first().click().catch(async () => { await page.goto(url + '/?book=F-B#texts'); }); await page.locator('.textWorkspace h1').waitFor({ timeout: 15000 }); }
async function importAudio(file, title) {
  await openAudio();
  await page.getByRole('button', { name: /导入音频/ }).click();
  await page.getByLabel('Audio import files').setInputFiles(file);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.awPreview').waitFor({ timeout: 30000 });
  await page.getByLabel('Audio title').fill(title);
  await page.getByLabel('Confirm audio import').click();
  await page.locator('.awBookCard').filter({ hasText: title }).waitFor({ timeout: 30000 });
}
async function importText(title, body) {
  await openTexts();
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await page.locator('.twTabs [role="tab"]', { hasText: '粘贴纯文本' }).click();
  await page.getByLabel('Pasted text').fill(body);
  await page.getByLabel('Text title').fill(title);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.twPreview').waitFor({ timeout: 20000 });
  await page.getByLabel('Confirm text import').click();
  await page.locator('.twPreview').waitFor({ state: 'detached', timeout: 20000 });
  await page.locator('.twBookCard').filter({ hasText: title }).waitFor({ timeout: 20000 });
}
async function inspectStorage(owner) {
  return page.evaluate(async (owner) => {
    const dbName = 'GlottoFlux.audio.' + owner;
    const dbs = indexedDB.databases ? await indexedDB.databases() : [];
    const out = { databaseNames: dbs.map((d) => d.name).filter(Boolean).sort(), audioOpfsDir: null, audioMediaFiles: [], audioBooks: null, textBooks: null };
    try {
      const root = await navigator.storage.getDirectory();
      const app = await root.getDirectoryHandle('glottoflux-audio', { create: false });
      out.audioOpfsDirExists = true;
      const owners = [];
      for await (const [name] of app.entries()) owners.push(name);
      out.audioOpfsOwners = owners.sort();
      try {
        const dir = await app.getDirectoryHandle(owner, { create: false });
        const files = [];
        for await (const [name, handle] of dir.entries()) {
          const f = await handle.getFile();
          files.push({ name, size: f.size });
        }
        out.audioMediaFiles = files;
      } catch (e) { out.audioOpfsDir = 'missing:' + (e?.name ?? e); }
    } catch (e) { out.audioOpfsDirExists = false; out.error = String(e?.name ?? e); }
    if (dbs.some((d) => d.name === dbName)) {
      const db = await new Promise((ok, bad) => { const r = indexedDB.open(dbName); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
      const all = (s) => new Promise((ok) => { if (!db.objectStoreNames.contains(s)) return ok([]); const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
      const books = await all('books'), assets = await all('assets');
      out.audioBooks = books.map((b) => b.title);
      out.audioAssets = assets.map((a) => ({ id: a.id, storage: a.storage, storageKey: a.storageKey }));
      db.close();
    }
    const tDb = 'GlottoFlux.texts.' + owner;
    if (dbs.some((d) => d.name === tDb)) {
      const db = await new Promise((ok, bad) => { const r = indexedDB.open(tDb); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
      const books = await new Promise((ok) => { const r = db.transaction('books').objectStore('books').getAll(); r.onsuccess = () => ok(r.result); });
      out.textBooks = books.map((b) => b.title); db.close();
    }
    return out;
  }, owner);
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  const guestWav = resolve(work, 'guest.wav'), accountWav = resolve(work, 'account.wav');
  await writeFile(guestWav, wav(3)); await writeFile(accountWav, wav(4));
  await page.goto(url + '/?book=F-B'); await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 }); await ready();
  await importAudio(guestWav, 'Guest Audio');
  await importText('Guest Text', '第一章 游客\n游客本地文本保持独立。\n第二章 隔离\n不会被账户删除影响。');
  const guestBefore = await inspectStorage('guest');
  assert(guestBefore.audioBooks?.includes('Guest Audio'));
  assert(guestBefore.textBooks?.includes('Guest Text'));
  assert(guestBefore.audioMediaFiles.length >= 1, 'guest OPFS media exists');
  pass('V08 guest baseline audio/text stored in guest OPFS and IDB partitions', JSON.stringify({ books: guestBefore.audioBooks, text: guestBefore.textBooks, files: guestBefore.audioMediaFiles.length }));
  // Register account from main shell so reload lands on a player route.
  await page.goto(url + '/?book=F-B'); await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 }); await ready();
  const username = 'vuser' + Math.floor(Math.random() * 1e6);
  const password = 'gf-v-account-' + randomUUID().slice(0, 8);
  await page.locator('[aria-label="Account"]').click();
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await Promise.all([page.waitForEvent('load', { timeout: 20000 }), page.locator('[aria-label="register"]').click()]);
  await page.goto(url + '/?book=F-B'); await ready();
  const accountId = await page.evaluate(() => sessionStorage.getItem('gf-account'));
  assert(accountId && /^[a-f0-9-]{36}$/.test(accountId), 'account id ' + accountId);
  await delay(500);
  // Account partition is isolated: no guest books visible.
  await openAudio();
  const accountAudioVisibleBefore = await page.locator('.awBookCard').filter({ hasText: 'Guest Audio' }).count();
  assert.equal(accountAudioVisibleBefore, 0, 'guest audio hidden in account workspace');
  await openTexts();
  const accountTextGuestVisible = await page.locator('.twBookCard').filter({ hasText: 'Guest Text' }).count();
  assert.equal(accountTextGuestVisible, 0, 'guest text hidden in account workspace');
  await importAudio(accountWav, 'Account Audio');
  await importText('Account Text', '第一章 账户\n账户自己的本地文本。\n第二章 删除\n应随账户删除清理。');
  await delay(800);
  const accountBefore = await inspectStorage(accountId);
  assert(accountBefore.audioBooks?.includes('Account Audio'));
  assert(accountBefore.textBooks?.includes('Account Text'));
  assert(accountBefore.audioMediaFiles.length >= 1, 'account OPFS media exists');
  const guestMid = await inspectStorage('guest');
  assert.deepEqual(guestMid.audioBooks, guestBefore.audioBooks);
  assert.deepEqual(guestMid.textBooks, guestBefore.textBooks);
  assert.deepEqual(guestMid.audioMediaFiles, guestBefore.audioMediaFiles, 'guest media untouched by account import');
  assert(accountBefore.audioOpfsOwners.includes('guest') && accountBefore.audioOpfsOwners.includes(accountId));
  pass('V08 account partition isolated from guest; account audio/text stored in own OPFS dir and IDB', JSON.stringify({ accountId, accountBooks: accountBefore.audioBooks, accountText: accountBefore.textBooks, owners: accountBefore.audioOpfsOwners, accountFiles: accountBefore.audioMediaFiles.length }));
  // Delete account and local account library (erase mode). If no legacy .gflux vault books
  // exist, the deletion panel proceeds through the empty path and still erases workspace partitions.
  await page.goto(url + '/?book=F-B'); await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 }); await ready();
  await page.locator('[aria-label="Account"]').click();
  const loadAfterDelete = page.waitForEvent('load', { timeout: 30000 }).catch(() => null);
  await page.locator('[aria-label="Delete"]').click();
  await delay(700);
  const eraseBtn = page.locator('[aria-label="Erase local"]');
  let deleteMode = 'empty-path';
  if (await eraseBtn.count()) {
    deleteMode = 'erase-local';
    await eraseBtn.click();
  }
  await loadAfterDelete;
  await page.goto(url + '/?book=F-B');
  await page.locator('[aria-label="Account"]').waitFor({ timeout: 20000 });
  await ready();
  await delay(1000);
  const sessionAccount = await page.evaluate(() => sessionStorage.getItem('gf-account'));
  assert.equal(sessionAccount, null, 'session no longer account');
  const accountAfter = await inspectStorage(accountId);
  assert(!accountAfter.audioMediaFiles?.length, 'account media removed: ' + JSON.stringify(accountAfter.audioMediaFiles));
  assert(!accountAfter.audioOpfsOwners?.includes(accountId), 'account OPFS directory removed: ' + JSON.stringify(accountAfter.audioOpfsOwners));
  assert(!accountAfter.databaseNames?.includes('GlottoFlux.audio.' + accountId), 'account audio DB removed');
  assert(!accountAfter.databaseNames?.includes('GlottoFlux.texts.' + accountId), 'account text DB removed');
  let privateVaultAfter = null;
  if (accountAfter.databaseNames?.includes('GlottoFlux.private.' + accountId)) {
    privateVaultAfter = await page.evaluate(async (id) => {
      const db = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.private.' + id); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
      const count = (s) => new Promise((ok) => { if (!db.objectStoreNames.contains(s)) return ok(0); const r = db.transaction(s).objectStore(s).count(); r.onsuccess = () => ok(r.result); });
      const out = { books: await count('books'), list: await count('list') };
      db.close(); return out;
    }, accountId);
    assert(privateVaultAfter.books === 0 && privateVaultAfter.list === 0, 'private vault shell has no records: ' + JSON.stringify(privateVaultAfter));
  }
  pass('V08 account deletion removes real OPFS directory/media, account audio/text DBs', JSON.stringify({ owners: accountAfter.audioOpfsOwners, remainingDbs: accountAfter.databaseNames.filter((n) => n.includes(accountId)), privateVaultAfter }));
  const guestAfter = await inspectStorage('guest');
  assert.deepEqual(guestAfter.audioBooks, guestBefore.audioBooks, 'guest books preserved after account deletion');
  assert.deepEqual(guestAfter.textBooks, guestBefore.textBooks, 'guest text preserved after account deletion');
  assert.deepEqual(guestAfter.audioMediaFiles, guestBefore.audioMediaFiles, 'guest OPFS media preserved');
  assert(guestAfter.databaseNames.includes('GlottoFlux.audio.guest') && guestAfter.databaseNames.includes('GlottoFlux.texts.guest'));
  // Open guest books after deletion.
  await openAudio();
  await page.locator('.awBookCard').filter({ hasText: 'Guest Audio' }).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor();
  await page.getByLabel('Play local audio').click();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && !a.paused && a.readyState >= 2; }, null, { timeout: 8000 });
  await delay(200);
  await page.getByLabel('Pause local audio').click().catch(() => {});
  await openTexts();
  await page.locator('.twBookCard').filter({ hasText: 'Guest Text' }).getByRole('button', { name: '打开阅读' }).click();
  await page.locator('.twReader').waitFor();
  const guestReaderText = await page.locator('.twReadBody').innerText();
  assert(guestReaderText.includes('游客本地文本保持独立') || guestReaderText.includes('不会被账户删除影响'), 'guest text readable');
  pass('V08 guest audio/text remain readable and isolated after account deletion', `guestFiles=${guestAfter.audioMediaFiles.length} guestBooks=${guestAfter.audioBooks.join(',')}`);
  const serverLogin = await page.evaluate(async ([name, password]) => {
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tab': 'v-acct-check' }, body: JSON.stringify({ version: 1, name, password, device: 'v-acct-check' }), signal: AbortSignal.timeout(5000) }).catch(() => null);
    return r ? r.status : 0;
  }, [username, password]);
  assert(serverLogin !== 200 && serverLogin !== 201, 'account login should fail after deletion, got ' + serverLogin);
  report.measurements = {
    accountId, guestBefore: { books: guestBefore.audioBooks, text: guestBefore.textBooks, files: guestBefore.audioMediaFiles.length },
    accountBefore: { books: accountBefore.audioBooks, text: accountBefore.textBooks, files: accountBefore.audioMediaFiles.length },
    accountAfter: { audioOpfsOwners: accountAfter.audioOpfsOwners, remainingAccountDbs: accountAfter.databaseNames.filter((n) => n.includes(accountId)), mediaFiles: accountAfter.audioMediaFiles.length },
    guestAfter: { books: guestAfter.audioBooks, text: guestAfter.textBooks, files: guestAfter.audioMediaFiles.length },
    serverLoginAfterDeleteStatus: serverLogin, deletionMode: deleteMode, privateVaultAfterDelete: privateVaultAfter,
  };
  report.status = 'PASS';
  await writeFile(resolve(out, 'v-account-cleanup.json'), JSON.stringify(report, null, 2));
  console.log('V-ACCOUNT PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 2000);
  console.error('V-ACCOUNT FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'v-account-cleanup.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  apiProc.kill();
  await rm(work, { recursive: true, force: true }).catch(() => {});
  await rm(apiDir, { recursive: true, force: true }).catch(() => {});
}
