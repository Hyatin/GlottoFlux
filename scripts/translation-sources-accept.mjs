#!/usr/bin/env node
/**
 * Phase II-5.4 real Chromium source-bridge acceptance:
 * - EPUB -> translation workspace -> bilingual output
 * - real local whisper.cpp ASR corrected transcript -> translation workspace
 * - remote/unknown-cost service consent + cross-tab local-only revocation + budget gate (no real external call)
 * Loopback-only; real external outbound authorization is zero.
 */
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import assert from 'node:assert/strict';

const port = Number(process.env.GF_TRANSLATION_SOURCES_PORT ?? 4311);
const url = `http://127.0.0.1:${port}`;
const out = resolve(process.env.GF_TRANSLATION_SOURCES_OUT ?? 'docs/evidence/phase-ii-5/translation-sources-r5');
await mkdir(out, { recursive: true });
const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp');
await mkdir(tmpRoot, { recursive: true });
process.env.TMPDIR = tmpRoot;
const work = await mkdtemp(resolve(tmpRoot, 'translation-sources-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], measurements: {}, status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 500) }); console.log('PASS', name, String(detail).slice(0, 260)); };

function crc32(buf) { let c = ~0; for (let i = 0; i < buf.length; i++) { c ^= buf[i]; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; }
function makeZip(files) {
  const locals = []; const centrals = []; let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.path, 'utf8');
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const method = f.method ?? 0;
    const comp = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(name.length, 26);
    name.copy(local, 30); locals.push(local, comp);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42); name.copy(central, 46); centrals.push(central); offset += local.length + comp.length;
  }
  const cd = Buffer.concat(centrals); const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(centrals.length, 8); eocd.writeUInt16LE(centrals.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
function makeEpub() {
  return makeZip([
    { path: 'mimetype', data: 'application/epub+zip', method: 0 },
    { path: 'META-INF/container.xml', data: '<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>' },
    { path: 'OEBPS/content.opf', data: '<package><metadata><dc:title>本地EPUB翻译样书</dc:title><dc:creator>本机作者</dc:creator><dc:language>zh-Hans</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>' },
    { path: 'OEBPS/nav.xhtml', data: '<html><body><nav><ol><li><a href="c1.xhtml">第一章 雨夜</a></li><li><a href="c2.xhtml">第二章 清晨</a></li></ol></nav></body></html>' },
    { path: 'OEBPS/c1.xhtml', method: 8, data: '<html><body><h1>第一章 雨夜</h1><p>雨在黎明前停了。她打开了门。</p></body></html>' },
    { path: 'OEBPS/c2.xhtml', method: 8, data: '<html><body><h1>第二章 清晨</h1><p>阳光照进房间。她准备出发。</p></body></html>' },
  ]);
}
function wavPath(file) {
  execFileSync('espeak-ng', ['-v', 'en-us', '-s', '145', '-w', file, 'The rain stopped before dawn, and she opened the door quietly.'], { stdio: 'ignore' });
  return file;
}

// Static dist server.
const server = createServer(async (req, res) => {
  const clean = new URL(req.url ?? '/', url).pathname;
  const path = clean === '/' ? '/index.html' : clean;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) { res.writeHead(404).end(); return; }
  try {
    const data = await readFile(resolve('apps/web/dist' + path));
    const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', flac: 'audio/flac', svg: 'image/svg+xml' }[path.split('.').pop()] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type }); res.end(data);
  } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));

// Translation mock.
const mock = spawn(process.execPath, ['scripts/translation-mock-server.mjs', '--port', '0'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
let mockUrl = ''; let mockBuf = '';
mock.stdout.on('data', (c) => { mockBuf += c.toString(); const m = mockBuf.match(/READY port=(\d+)/); if (m) mockUrl = `http://127.0.0.1:${m[1]}`; });
mock.stderr.on('data', (c) => { mockBuf += c.toString(); });
for (let i = 0; i < 100 && !mockUrl; i++) await delay(100);
assert(mockUrl, 'mock translation not ready ' + mockBuf.slice(0, 200));
async function mockState() { return (await fetch(mockUrl + '/__state')).json(); }

// Real local ASR helper (whisper.cpp) for corrected transcript production.
const asr = spawn(process.execPath, ['scripts/asr-local-server.mjs'], { cwd: process.cwd(), env: { ...process.env, GF_ASR_PORT: '18765', TMPDIR: tmpRoot }, stdio: ['ignore', 'pipe', 'pipe'] });
let asrBuf = ''; asr.stdout.on('data', (c) => { asrBuf += c.toString(); }); asr.stderr.on('data', (c) => { asrBuf += c.toString(); });
let asrReady = false;
for (let i = 0; i < 150; i++) {
  try { const r = await fetch('http://127.0.0.1:18765/health'); if (r.ok) { asrReady = true; break; } } catch { /* wait */ }
  await delay(100);
}
assert(asrReady, 'local ASR helper not ready: ' + asrBuf.slice(0, 300));

let browser; let context; let page; const pageErrors = [];
function wire(p) {
  p.on('pageerror', (e) => pageErrors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|net::ERR/.test(m.text())) pageErrors.push('console:' + m.text()); });
}
async function shot(name, target = page, fullPage = false) {
  await target.screenshot({ path: resolve(out, name + '.jpg'), type: 'jpeg', quality: 84, fullPage });
  console.log('shot', name);
}
async function selectContaining(sel, needle) {
  const val = await sel.evaluate((el, n) => [...el.options].find((o) => (o.textContent ?? '').includes(n))?.value ?? '', needle);
  assert(val, `option not found: ${needle}`);
  await sel.selectOption(val);
}
async function addPreset(presetRe, name, endpoint) {
  await page.getByRole('button', { name: /添加服务|Add service/ }).click();
  await page.locator('.catalogItem').first().waitFor();
  await page.locator('.catalogItem').filter({ hasText: presetRe }).first().getByRole('button').click();
  await page.locator('.serviceEditor').waitFor();
  if (name) await page.getByLabel('服务名称').fill(name);
  if (endpoint) {
    if (await page.locator('.modeSwitch button', { hasText: '高级设置' }).count()) await page.locator('.modeSwitch button', { hasText: '高级设置' }).click();
    await page.getByLabel('Endpoint 地址').fill(endpoint);
  }
  await page.locator('.serviceEditor button.apply').click();
  await page.locator('.serviceCard').filter({ hasText: name ?? '' }).first().waitFor({ timeout: 10000 }).catch(() => {});
}
async function translationDb() {
  return page.evaluate(async () => {
    const dbName = 'GlottoFlux.translation.guest';
    const dbs = indexedDB.databases ? await indexedDB.databases() : [];
    if (!dbs.some((d) => d.name === dbName)) return { exists: false, tasks: [], documents: [], segmentsByDoc: {} };
    const db = await new Promise((ok, bad) => { const r = indexedDB.open(dbName); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const names = ['segments', 'taskHeaders', 'batches', 'tasks', 'documents'].filter((n) => db.objectStoreNames.contains(n));
    const tx = db.transaction(names, 'readonly'); const reqs = {};
    for (const n of names) reqs[n] = tx.objectStore(n).getAll();
    await new Promise((ok) => { tx.oncomplete = ok; tx.onabort = ok; });
    db.close();
    const byDoc = {};
    for (const w of reqs.segments?.result ?? []) (byDoc[w.docId] ??= []).push(w.segment);
    for (const k of Object.keys(byDoc)) byDoc[k].sort((a, b) => a.ordinal - b.ordinal);
    const headers = reqs.taskHeaders?.result ?? []; const batchRows = reqs.batches?.result ?? [];
    const tasks = headers.length ? headers.map((h) => ({ ...h, batches: batchRows.filter((b) => b.taskId === h.id) })) : (reqs.tasks?.result ?? []);
    return { exists: true, tasks, documents: reqs.documents?.result ?? [], segmentsByDoc: byDoc };
  });
}
async function waitTranslation(pred, timeout = 20000) {
  const start = Date.now(); let last;
  while (Date.now() - start < timeout) {
    last = await translationDb();
    const task = [...last.tasks].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (task && pred(task, last)) return { task, db: last };
    await delay(150);
  }
  throw Error('TRANSLATION_WAIT_TIMEOUT ' + JSON.stringify((last?.tasks ?? []).map((t) => ({ id: t.id, state: t.state, waitReason: t.waitReason, intent: t.intent, purpose: t.purpose, updatedAt: t.updatedAt })).slice(0, 10)) + ' ui=' + JSON.stringify(await page.locator('.trwError').allInnerTexts().catch(() => [])));
}
async function asrDb() {
  return page.evaluate(async () => {
    const dbName = 'GlottoFlux.asr.guest';
    const db = await new Promise((ok, bad) => { const r = indexedDB.open(dbName); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = (s) => new Promise((ok) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => ok([]); });
    const metas = await all('taskSummaries'); const segRows = await all('transcriptSegments'); const tmeta = await all('transcriptMetas');
    db.close();
    const transcripts = tmeta.map((rec) => ({ ...rec.meta, segments: segRows.filter((w) => w.docId === rec.meta.id).map((w) => w.segment) }));
    return { tasks: metas.map((r) => r.task), transcripts };
  });
}

try {
  browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
  report.browser = browser.version();
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  wire(page);
  await page.goto(url + '/?book=F-B');
  await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  await page.locator('.rail a[href="#services"]').click();
  await page.locator('.servicesPage h1').waitFor();
  await addPreset(/本机 ASR|Local ASR/, 'Local ASR Mock', null);
  await addPreset(/本地翻译服务|Local translation service/, 'Mock Translation A', `${mockUrl}/s/ok`);
  await addPreset(/自定义 Endpoint|Custom endpoint/, 'Loopback Chat Mock', `${mockUrl}/s/ok/v1/chat/completions`);
  pass('services configured via AI Service Center (local ASR, loopback translation, loopback remote-cost mock)');

  // ---- EPUB -> translation workspace -> bilingual ----
  await page.locator('.rail a[href="#texts"]').click();
  await page.locator('.textWorkspace h1').waitFor();
  const epubPath = resolve(work, 'sample.epub');
  await writeFile(epubPath, makeEpub());
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await page.locator('.twTabs [role="tab"]', { hasText: 'TXT / EPUB 文件' }).click();
  await page.getByLabel('Text import files').setInputFiles(epubPath);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.twPreview').waitFor({ timeout: 12000 });
  await page.getByLabel('Confirm text import').click();
  await page.locator('.twPreview').waitFor({ state: 'detached', timeout: 12000 });
  const card = page.locator('.twBookCard').filter({ hasText: '本地EPUB翻译样书' });
  await card.waitFor();
  const epubBookId = await card.getAttribute('data-text-book-id');
  assert(epubBookId);
  await page.getByLabel(`Translate book ${epubBookId}`).first().click();
  await page.locator('.trw h2').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('[aria-label="Translation service"] option').length > 1);
  await selectContaining(page.getByLabel('Translation service', { exact: true }), 'Mock Translation A');
  await page.getByLabel('Preview translation plan').click();
  await page.locator('.trwPreview').waitFor();
  await page.getByLabel('Confirm translation data flow and consent').check();
  await page.getByLabel('Start translation').click();
  const epubDone = await waitTranslation((t) => t.state === 'complete');
  const epubDocId = Object.keys(epubDone.db.segmentsByDoc).find((k) => k.includes(epubBookId));
  assert(epubDocId, 'epub doc');
  const epubSegs = epubDone.db.segmentsByDoc[epubDocId];
  assert(epubSegs.length >= 4 && epubSegs.every((s) => s.targetText?.includes('[MOCK zh-Hans->en]')));
  assert(epubSegs.every((s) => s.sourceText !== s.targetText));
  await page.waitForFunction(() => document.querySelector('.trwTaskBox strong')?.textContent === 'complete', null, { timeout: 10000 });
  await shot('01-epub-bilingual');
  pass('EPUB imported -> translation workspace -> bilingual segments persisted', `${epubSegs.length} segments`);
  // Remote/unknown-cost service is clearly not shown as free, requires separate consent + paid authorization,
  // and still obeys the persistent owner budget policy (TR-R06 default allowPaid/allowUnknownCost=false)
  // plus cross-tab local-only revocation. Nothing is sent externally; loopback mock calls remain unchanged.
  const callsBeforeRemote = (await mockState()).calls;
  await selectContaining(page.getByLabel('Translation service', { exact: true }), 'Loopback Chat Mock');
  await page.getByLabel('Force retranslate').uncheck();
  await page.getByLabel('Translation selection kind').selectOption('missing_only');
  // All segments translated; switch selection to whole_book force retranslate to preview remote cost.
  await page.getByLabel('Translation selection kind').selectOption('whole_book');
  await page.getByLabel('Force retranslate').check();
  await page.getByLabel('Preview translation plan').click();
  await page.locator('.trwPreview').waitFor();
  const remotePreview = await page.locator('.trwPreview').innerText();
  assert(remotePreview.includes('费用未知'), remotePreview);
  assert(await page.getByLabel('Authorize paid translation').count() === 1);
  assert(await page.getByLabel('Start translation').isDisabled(), 'start must be disabled without paid auth');
  await page.getByLabel('Confirm translation data flow and consent').check();
  await page.getByLabel('Authorize paid translation').check();
  assert(!(await page.getByLabel('Start translation').isDisabled()));
  // Cross-tab local-only toggle ON in second tab.
  const pageB = await context.newPage();
  pageB.setDefaultTimeout(15000);
  await pageB.goto(url + '/?book=F-B#services');
  await pageB.locator('.servicesPage h1').waitFor();
  await pageB.locator('.servicesTabs [role="tab"]', { hasText: '服务管理' }).click().catch(() => {});
  await pageB.getByLabel('完全本地模式').check();
  await pageB.waitForFunction(() => { try { return JSON.parse(localStorage.getItem('gf-services-meta:guest') || 'null')?.localOnly === true; } catch { return false; } });
  await delay(200);
  await page.getByLabel('Start translation').click();
  const localBlocked = await waitTranslation((t) => t.state === 'waiting_authorization', 15000).catch(async () => {
    // Allow preview/planning latency; retry predicate with same task list.
    return waitTranslation((t) => t.state === 'waiting_authorization', 10000);
  });
  assert.equal(localBlocked.task.waitReason, 'LOCAL_ONLY_BLOCKED', JSON.stringify(localBlocked.task));
  await pageB.getByLabel('完全本地模式').uncheck();
  await pageB.waitForFunction(() => { try { return JSON.parse(localStorage.getItem('gf-services-meta:guest') || 'null')?.localOnly === false; } catch { return false; } });
  await delay(200);
  await page.getByLabel('Resume translation').click();
  const budgetWait = await waitTranslation((t) => t.id === localBlocked.task.id && t.state === 'waiting_budget', 15000);
  // TR-R06: structured operation identity is now attached, so the remaining pre-transport hold is the
  // persistent budget owner policy (allowPaid defaults false); no provider request may be sent.
  assert.equal(budgetWait.task.waitReason, 'PAID_NOT_AUTHORIZED', JSON.stringify(budgetWait.task));
  const callsAfterRemote = (await mockState()).calls;
  assert.equal(callsAfterRemote, callsBeforeRemote, 'no provider request before explicit paid operation identity');
  await shot('02-remote-cost-and-localonly-gate');
  pass('unknown-cost remote preview never free; consent+paid gate; cross-tab local-only revocation and persistent budget hold before transport', `task=${budgetWait.task.state}/${budgetWait.task.waitReason} callsUnchanged=${callsAfterRemote === callsBeforeRemote}`);
  await pageB.close();

  // ---- Real local ASR corrected transcript -> translation workspace ----
  const wav = wavPath(resolve(work, 'english-original.wav'));
  await page.locator('.rail a[href="#audio"]').click();
  await page.locator('.audioWorkspace h1').waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: /导入音频|Import audio/ }).click();
  await page.getByLabel('Audio import files').setInputFiles(wav);
  await page.getByRole('button', { name: /解析并预览|Parse/ }).click();
  await page.locator('.awPreview').waitFor({ timeout: 30000 });
  await page.getByLabel('Audio title').fill('翻译用ASR原始音频');
  await page.getByLabel('Confirm audio import').click();
  const awCard = page.locator('.awBookCard').filter({ hasText: '翻译用ASR原始音频' });
  await awCard.waitFor({ timeout: 60000 });
  await awCard.getByRole('button', { name: /打开收听|Open/ }).click();
  await page.locator('.awPlayer').waitFor({ timeout: 15000 });
  await page.locator('.awTranscription').waitFor({ timeout: 15000 });
  const asrSel = page.getByLabel('ASR service select');
  await page.waitForFunction(() => document.querySelectorAll('[aria-label="ASR service select"] option').length > 1, null, { timeout: 15000 });
  await selectContaining(asrSel, 'Local ASR Mock');
  await page.getByLabel('ASR language').selectOption('en');
  await page.getByLabel('Start transcription').click();
  let asrDone;
  for (let i = 0; i < 200; i++) {
    const db = await asrDb();
    const task = [...db.tasks].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (task && task.state === 'complete') { asrDone = { task, db }; break; }
    if (task && task.state === 'failed') throw Error('ASR failed ' + task.errorCode);
    await delay(250);
  }
  assert(asrDone, 'ASR not complete');
  const tr = asrDone.db.transcripts[0];
  assert(tr && tr.segments.length >= 1, 'transcript exists');
  assert(tr.segments[0].text.length > 5 && tr.segments.some((s) => /rain|door|dawn/i.test(s.text)), tr.segments.map((s) => s.text).join(' '));
  await page.getByLabel('Open transcript translation workspace').waitFor({ state: 'visible', timeout: 15000 });
  await page.getByLabel('Open transcript translation workspace').click();
  await page.locator('.trw h2').waitFor({ timeout: 15000 });
  await page.waitForFunction(() => document.querySelectorAll('[aria-label="Translation service"] option').length > 0, null, { timeout: 12000 });
  await selectContaining(page.getByLabel('Translation service', { exact: true }), 'Mock Translation A');
  const srcLangSel = page.getByLabel('Translation source language');
  assert((await srcLangSel.inputValue()).startsWith('en'), 'transcript source language en: ' + await srcLangSel.inputValue());
  await page.getByLabel('Translation target language').selectOption('zh-Hans');
  await page.getByLabel('Preview translation plan').click();
  await page.locator('.trwPreview').waitFor();
  await page.getByLabel('Confirm translation data flow and consent').check();
  await page.getByLabel('Start translation').click();
  const trDone = await waitTranslation((t) => t.state === 'complete' && t.sourceKind === 'corrected_transcript', 20000);
  const trDocId = Object.keys(trDone.db.segmentsByDoc).find((k) => k.includes(':tr:'));
  assert(trDocId, 'transcript translation doc');
  const trSegs = trDone.db.segmentsByDoc[trDocId];
  assert(trSegs.length >= 1 && trSegs.every((s) => s.targetText && s.targetText.includes('模拟译文')));
  assert(trDone.db.documents.find((d) => d.id === trDocId)?.transcriptId === tr.id);
  // Original transcript remains untouched by translation.
  const asrAfter = await asrDb();
  const trAfter = asrAfter.transcripts.find((x) => x.id === tr.id);
  assert.deepEqual(trAfter.segments.map((s) => [s.id, s.text]), tr.segments.map((s) => [s.id, s.text]));
  assert.equal(trAfter.revision, tr.revision);
  await page.waitForFunction(() => document.querySelector('.trwTaskBox strong')?.textContent === 'complete', null, { timeout: 10000 });
  await shot('03-asr-transcript-translation', page, true);
  pass('real local whisper.cpp corrected transcript -> translation workspace -> bilingual preserved source transcript', `asrSegments=${tr.segments.length} translated=${trSegs.length} text="${tr.segments[0].text.slice(0, 70)}"`);
  await page.setViewportSize({ width: 390, height: 844 });
  await delay(200);
  await shot('04-asr-translation-mobile', page, true);
  await page.setViewportSize({ width: 1440, height: 1000 });

  // Privacy: local storage must not hold private source/translation text; mock is loopback only.
  const leak = await page.evaluate(() => {
    const needles = ['翻译用ASR原始音频', '雨在黎明前停了', '模拟译文'];
    const hits = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i); const v = localStorage.getItem(k) ?? '';
      if (needles.some((n) => v.includes(n) || String(k).includes(n))) hits.push(k);
    }
    return hits;
  });
  assert.deepEqual(leak, [], 'private text in localStorage: ' + JSON.stringify(leak));
  report.measurements.privacy = { localStoragePrivateTextHits: leak.length, mockCalls: (await mockState()).calls };
  pass('private translation/transcript text not present in localStorage; only loopback provider used');

  assert.equal(pageErrors.length, 0, pageErrors.join('\n'));
  report.status = 'PASS';
} catch (e) {
  report.status = 'FAIL';
  report.error = String(e instanceof Error ? e.stack ?? e.message : e).slice(0, 3000);
  console.error('FAIL', report.error);
  try { if (page) await shot('FAIL-state'); } catch { /* ignore */ }
} finally {
  await writeFile(resolve(out, 'results.json'), JSON.stringify(report, null, 2));
  try { await context?.close(); } catch { /* ignore */ }
  try { await browser?.close(); } catch { /* ignore */ }
  try { mock.kill('SIGTERM'); } catch { /* ignore */ }
  try { asr.kill('SIGTERM'); } catch { /* ignore */ }
  await new Promise((ok) => server.close(ok));
  await rm(work, { recursive: true, force: true }).catch(() => {});
  console.log('STATUS', report.status);
  if (report.status !== 'PASS') process.exitCode = 1;
}
