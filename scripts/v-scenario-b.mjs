import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const port = 4309, url = `http://127.0.0.1:${port}`;
const apiPort = 4402, apiUrl = `http://127.0.0.1:${apiPort}`;
const out = resolve('docs/evidence/phase-ii-v'); await mkdir(out, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-v-scenB-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 240)); };
const apiDir = (await mkdtemp(resolve(tmpdir(), 'gf-v-scenB-api-'))) + '/';
const apiProc = spawn(process.execPath, ['--experimental-transform-types', 'apps/api/server.ts'], { env: { ...process.env, GF_PORT: String(apiPort), GF_DB: apiDir + 'test.sqlite', GF_SECRET: randomUUID(), GF_ORIGIN: url }, stdio: ['ignore', 'pipe', 'inherit'] });
await Promise.race([once(apiProc.stdout, 'data'), once(apiProc, 'exit').then(() => { throw Error('api startup failed'); })]);
const server = createServer(async (req, res) => {
  const reqUrl = req.url ?? '/';
  if (reqUrl.startsWith('/api/')) {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const headers = { ...req.headers }; delete headers.host; delete headers['content-length'];
        const upstream = await fetch(apiUrl + reqUrl, { method: req.method, headers, ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }) });
        const oh = {}; upstream.headers.forEach((v, k) => { if (!['content-encoding', 'transfer-encoding', 'content-length'].includes(k)) oh[k] = v; });
        res.writeHead(upstream.status, oh); res.end(Buffer.from(await upstream.arrayBuffer()));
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
  const take = page.getByText('接管播放', { exact: true }); const play = page.locator('[aria-label="Play"]');
  await play.or(take).first().waitFor({ timeout: 15000 });
  if (await take.isVisible().catch(() => false)) await take.click();
}
async function openAudio() { if (!page.url().startsWith(url)) await page.goto(url + '/?book=F-B'); await page.locator('.rail a[href="#audio"], a[href="#audio"]').first().click().catch(async () => { await page.goto(url + '/?book=F-B#audio'); }); await page.locator('.audioWorkspace h1').waitFor({ timeout: 15000 }); await delay(200); }
async function openTexts() { if (!page.url().startsWith(url)) await page.goto(url + '/?book=F-B'); await page.locator('.rail a[href="#texts"], a[href="#texts"]').first().click().catch(async () => { await page.goto(url + '/?book=F-B#texts'); }); await page.locator('.textWorkspace h1').waitFor({ timeout: 15000 }); await delay(200); }
async function accountDb(owner) {
  const id = owner ?? await page.evaluate(() => sessionStorage.getItem('gf-account'));
  return page.evaluate(async (id) => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.' + id); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = async (s) => new Promise((ok) => { if (!d.objectStoreNames.contains(s)) return ok([]); const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const o = { books: await all('books'), assets: await all('assets'), subtitles: await all('subtitles'), progress: await all('progress') };
    d.close(); return o;
  }, id);
}
async function textBooks(owner) {
  const id = owner ?? await page.evaluate(() => sessionStorage.getItem('gf-account'));
  return page.evaluate(async (id) => {
    const db = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.texts.' + id); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const books = await new Promise((ok) => { const r = db.transaction('books').objectStore('books').getAll(); r.onsuccess = () => ok(r.result); });
    const chapters = await new Promise((ok) => { const r = db.transaction('chapters').objectStore('chapters').getAll(); r.onsuccess = () => ok(r.result); });
    db.close(); return { books: books.map((b) => ({ id: b.id, title: b.title, hasNative: b.hasNative })), chapters: chapters.map((c) => ({ id: c.id, bookId: c.bookId })) };
  }, id);
}
async function enterAccount(user, pass, mode) {
  await page.goto(url + '/?book=F-B'); await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 }); await ready();
  await page.locator('[aria-label="Account"]').click();
  await page.getByLabel('Username').fill(user); await page.getByLabel('Password').fill(pass);
  await Promise.all([page.waitForEvent('load', { timeout: 20000 }), page.locator(`[aria-label="${mode}"]`).click()]);
  await page.goto(url + '/?book=F-B'); await ready();
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  await page.goto(url + '/?book=F-B'); await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 }); await ready();
  const username = 'vb' + Math.floor(Math.random() * 1e6), password = 'gf-v-scenario-b-' + randomUUID().slice(0, 8);
  await enterAccount(username, password, 'register');
  const accountId = await page.evaluate(() => sessionStorage.getItem('gf-account')); assert(accountId);
  await delay(300);
  // Import bilingual text, audio, subtitle and link them.
  const srt = resolve(work, 'account.srt');
  await writeFile(srt, '1\n00:00:00,000 --> 00:00:04,000\nFirst sentence.\n\n2\n00:00:04,000 --> 00:00:08,000\nSecond sentence.\n');
  const audio = resolve(work, 'account-20s.wav'); await writeFile(audio, wav(20));
  await openTexts();
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await page.locator('.twTabs [role="tab"]', { hasText: '已有双语文本' }).click();
  await page.getByLabel('Pasted text').fill('The rain stopped.\n雨停了。\nShe opened the door.\n她打开了门。');
  await page.getByLabel('Text title').fill('Account Bilingual');
  await page.getByLabel('Target language').selectOption('en');
  await page.getByLabel('Native language').selectOption('zh-Hans');
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.twPreview').waitFor({ timeout: 20000 });
  await page.getByLabel('Confirm text import').click();
  await page.locator('.twPreview').waitFor({ state: 'detached', timeout: 20000 });
  await page.locator('.twBookCard').filter({ hasText: 'Account Bilingual' }).waitFor();
  await openAudio();
  await page.getByRole('button', { name: /导入音频/ }).click();
  await page.getByLabel('Audio import files').setInputFiles(audio);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.awPreview').waitFor({ timeout: 20000 });
  await page.getByLabel('Audio title').fill('Account Audio');
  await page.getByLabel('Confirm audio import').click();
  await page.locator('.awBookCard').filter({ hasText: 'Account Audio' }).waitFor({ timeout: 20000 });
  await page.locator('.awBookCard').filter({ hasText: 'Account Audio' }).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 12000 });
  await delay(200);
  await page.getByLabel('Import subtitle file').setInputFiles(srt);
  await page.locator('.awNote', { hasText: '字幕已导入' }).waitFor({ timeout: 8000 });
  await page.getByLabel('Subtitle offset ms').fill('250');
  await delay(250);
  let adb = await accountDb(accountId);
  const abook = adb.books.find((b) => b.title === 'Account Audio'); assert(abook);
  let sub = adb.subtitles.find((s) => s.bookId === abook.id); assert(sub && sub.cues.length === 2 && sub.offsetMs === 250, JSON.stringify(sub));
  await page.getByRole('button', { name: '高级设置', exact: true }).click(); await page.locator('.awAdvanced').waitFor();
  const textBefore = await textBooks(accountId);
  const bil = textBefore.books.find((b) => b.title === 'Account Bilingual'); assert(bil && bil.hasNative);
  const opts = await page.getByLabel('Link text book').locator('option').evaluateAll((els) => els.map((e) => ({ value: e.value, text: e.textContent })));
  const opt = opts.find((o) => o.text?.includes('Account Bilingual')); assert(opt, JSON.stringify(opts));
  await page.getByLabel('Link text book').selectOption(opt.value);
  await page.getByRole('button', { name: '应用文本关联', exact: true }).click();
  await page.locator('.awNote', { hasText: /已按顺序关联本地文本/ }).waitFor({ timeout: 8000 });
  await page.getByLabel('Audio seek').evaluate((el) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '3000'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await delay(300);
  await page.getByLabel('Play local audio').click(); await delay(300); await page.getByLabel('Pause local audio').click(); await delay(350);
  adb = await accountDb(accountId);
  const progBefore = adb.progress.find((p) => p.bookId === abook.id);
  const bookAfter = adb.books.find((b) => b.id === abook.id);
  assert(bookAfter.linkedTextBookId === bil.id && bookAfter.capabilities.textRead === true, JSON.stringify(bookAfter));
  assert(sub && adb.subtitles[0].offsetMs === 250);
  assert(progBefore && progBefore.offsetInRangeMs >= 3000);
  pass('V10-B account audio + subtitle (+250ms offset) + bilingual text link persisted', `linked=${bookAfter.linkedTextBookId} cues=${adb.subtitles[0].cues.length} offsetMs=${adb.subtitles[0].offsetMs} mediaOffset=${progBefore.offsetInRangeMs}`);
  await page.getByRole('button', { name: /返回音频书库/ }).click(); await page.locator('.awBookCard').filter({ hasText: 'Account Audio' }).waitFor();
  await page.reload(); await page.locator('.audioWorkspace h1').waitFor(); await page.locator('.rail a[href="#audio"]').click().catch(() => {}); await page.locator('.audioWorkspace h1').waitFor();
  await page.locator('.awBookCard').filter({ hasText: 'Account Audio' }).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor(); await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 12000 }); await delay(200);
  const restoredMedia = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  const adb2 = await accountDb(accountId);
  const progRestored = adb2.progress.find((p) => p.bookId === abook.id);
  assert(Math.abs(restoredMedia - (progRestored.rangeStartMs + progRestored.offsetInRangeMs)) < 300, JSON.stringify({ restoredMedia, progRestored }));
  await page.getByRole('button', { name: '高级设置', exact: true }).click(); await page.locator('.awAdvanced').waitFor();
  assert((await page.locator('.awAdvanced').innerText()).includes('Account Bilingual'));
  assert.equal(await page.getByLabel('Subtitle offset ms').inputValue(), '250');
  assert.equal(await page.getByLabel('Subtitle track').locator('option').count(), 2);
  assert.equal(await page.getByLabel('Subtitle track').inputValue(), adb2.subtitles[0].id);
  pass('V10-B account refresh/reload restores audio media progress, subtitle offset, linked bilingual text', `mediaMs=${restoredMedia} persistedAbs=${progRestored.rangeStartMs + progRestored.offsetInRangeMs} linked=${bookAfter.linkedTextBookId}`);
  // Logout -> guest isolated -> login again -> data returns.
  await page.goto(url + '/?book=F-B'); await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 }); await ready();
  await page.locator('[aria-label="Account"]').click();
  await Promise.all([page.waitForEvent('load', { timeout: 20000 }), page.locator('[aria-label="Logout"]').click()]);
  await page.goto(url + '/?book=F-B'); await ready(); await delay(300);
  await openAudio();
  assert.equal(await page.locator('.awBookCard').filter({ hasText: 'Account Audio' }).count(), 0, 'account audio hidden after logout');
  await openTexts();
  assert.equal(await page.locator('.twBookCard').filter({ hasText: 'Account Bilingual' }).count(), 0, 'account text hidden after logout');
  pass('V10-B logout returns to isolated guest partition without account audio/subtitle/text visibility', 'guest library excludes account partition');
  await enterAccount(username, password, 'login');
  await delay(300);
  const adb3 = await accountDb(accountId);
  assert(adb3.books.some((b) => b.title === 'Account Audio'));
  assert(adb3.subtitles.some((s) => s.offsetMs === 250));
  const tb3 = await textBooks(accountId);
  assert(tb3.books.some((b) => b.title === 'Account Bilingual'));
  await openAudio();
  await page.locator('.awBookCard').filter({ hasText: 'Account Audio' }).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor(); await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 12000 }); await delay(200);
  const reloginMedia = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  const adb4 = await accountDb(accountId);
  const progRelogin = adb4.progress.find((p) => p.bookId === abook.id);
  assert(Math.abs(reloginMedia - (progRelogin.rangeStartMs + progRelogin.offsetInRangeMs)) < 300);
  await page.getByRole('button', { name: '高级设置', exact: true }).click(); await page.locator('.awAdvanced').waitFor();
  assert((await page.locator('.awAdvanced').innerText()).includes('Account Bilingual'));
  assert.equal(await page.getByLabel('Subtitle offset ms').inputValue(), '250');
  pass('V10-B login again restores account audio, subtitle and bilingual link; progress preserved', `mediaMs=${reloginMedia} linked=${adb4.books.find((b) => b.id === abook.id).linkedTextBookId}`);
  report.measurements = { accountId, audioBookId: abook.id, linkedTextBookId: bil.id, subtitleCues: adb4.subtitles[0].cues.length, subtitleOffsetMs: adb4.subtitles[0].offsetMs, progressBeforeMs: progBefore.offsetInRangeMs, progressRestoredMs: progRestored.offsetInRangeMs, reloginMediaMs: reloginMedia };
  report.status = 'PASS';
  await writeFile(resolve(out, 'v-scenario-b.json'), JSON.stringify(report, null, 2));
  console.log('V-SCENARIO-B PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 2000);
  console.error('V-SCENARIO-B FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'v-scenario-b.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  apiProc.kill();
  await rm(work, { recursive: true, force: true }).catch(() => {});
  await rm(apiDir, { recursive: true, force: true }).catch(() => {});
}
