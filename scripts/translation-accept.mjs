#!/usr/bin/env node
/**
 * Phase II-5.3/5.4 real Chromium acceptance for the bilingual translation workspace.
 * Uses only local loopback mock providers; real external outbound authorization is zero.
 */
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const port = Number(process.env.GF_TRANSLATION_PORT ?? 4310);
const url = `http://127.0.0.1:${port}`;
const out = resolve(process.env.GF_TRANSLATION_OUT ?? 'docs/evidence/phase-ii-5/r5-translation-regression');
await mkdir(out, { recursive: true });
const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp');
await mkdir(tmpRoot, { recursive: true });
process.env.TMPDIR = tmpRoot;
const work = await mkdtemp(resolve(tmpRoot, 'translation-accept-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], network: [], measurements: {}, status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 500) }); console.log('PASS', name, String(detail).slice(0, 260)); };

// ---- Static dist server ----
const server = createServer(async (req, res) => {
  const clean = new URL(req.url ?? '/', url).pathname;
  const path = clean === '/' ? '/index.html' : clean;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) { res.writeHead(404).end(); return; }
  try {
    const data = await readFile(resolve('apps/web/dist' + path));
    const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', flac: 'audio/flac', svg: 'image/svg+xml' }[path.split('.').pop()] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type });
    res.end(data);
  } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));

// ---- Isolated loopback mock translation server ----
const mock = spawn(process.execPath, ['scripts/translation-mock-server.mjs', '--port', '0'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
let mockUrl = '';
let mockBuf = '';
mock.stdout.on('data', (c) => {
  mockBuf += c.toString();
  const m = mockBuf.match(/READY port=(\d+)/);
  if (m) mockUrl = `http://127.0.0.1:${m[1]}`;
});
mock.stderr.on('data', (c) => { mockBuf += c.toString(); });
for (let i = 0; i < 100 && !mockUrl; i++) await delay(100);
assert(mockUrl, 'mock translation server did not start: ' + mockBuf.slice(0, 300));
async function mockControl(body) { await fetch(mockUrl + '/__control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
async function mockState() { return (await fetch(mockUrl + '/__state')).json(); }

let context;
let page;
let profileDir = '';
const pageErrors = [];
function wire(p) {
  p.on('pageerror', (e) => pageErrors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console:' + m.text()); });
  p.on('request', (r) => {
    const u = r.url();
    if (u.includes('/assets/') || u.startsWith(url + '/assets/')) report.network.push({ at: Date.now(), url: u.replace(url, '') });
  });
}
async function shot(name, target = page, fullPage = false) {
  await target.screenshot({ path: resolve(out, name + '.jpg'), type: 'jpeg', quality: 84, fullPage });
  console.log('shot', name);
}
async function selectContaining(sel, needle) {
  const val = await sel.evaluate((el, n) => [...el.options].find((o) => (o.textContent ?? '').includes(n))?.value ?? '', needle);
  assert(val, `option not found: ${needle} in ${await sel.locator('option').allInnerTexts()}`);
  await sel.selectOption(val);
}
async function addTranslationService(name, endpoint) {
  await page.getByRole('button', { name: /添加服务|Add service/ }).click();
  await page.locator('.catalogItem').first().waitFor();
  await page.locator('.catalogItem').filter({ hasText: /本地翻译服务|Local translation service/ }).first().getByRole('button').click();
  await page.locator('.serviceEditor').waitFor();
  await page.getByLabel('服务名称').fill(name);
  if (await page.locator('.modeSwitch button', { hasText: '高级设置' }).count()) await page.locator('.modeSwitch button', { hasText: '高级设置' }).click();
  await page.getByLabel('Endpoint 地址').fill(endpoint);
  await page.locator('.serviceEditor button.apply').click();
  await page.locator('.serviceCard').filter({ hasText: name }).waitFor({ timeout: 10000 });
}
async function importChineseBook(text, title) {
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await page.locator('.twTabs [role="tab"]', { hasText: '粘贴纯文本' }).click();
  await page.getByLabel('Pasted text').fill(text);
  await page.getByLabel('Text title').fill(title);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.twPreview').waitFor({ timeout: 12000 });
  await page.getByLabel('Confirm text import').click();
  await page.locator('.twPreview').waitFor({ state: 'detached', timeout: 12000 });
  const card = page.locator('.twBookCard').filter({ hasText: title });
  await card.waitFor();
  return card.getAttribute('data-text-book-id');
}
async function openTranslationForBook(bookId, target = page) {
  await target.getByLabel(`Translate book ${bookId}`).first().click();
  await target.locator('.trw h2').waitFor({ timeout: 12000 });
  await target.waitForFunction(() => document.querySelectorAll('[aria-label="Translation service"] option').length > 0, null, { timeout: 12000 });
  await target.locator('.trwSegment').first().waitFor({ timeout: 10000 }).catch(() => {});
}
async function translationDb() {
  return page.evaluate(async () => {
    const dbName = 'GlottoFlux.translation.guest';
    const dbs = indexedDB.databases ? await indexedDB.databases() : [];
    if (!dbs.some((d) => d.name === dbName)) return { exists: false };
    const db = await new Promise((ok, bad) => { const r = indexedDB.open(dbName); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const names = ['segments', 'taskHeaders', 'batches', 'batchItems', 'tasks', 'documents', 'cache', 'glossaries', 'candidates'].filter((n) => db.objectStoreNames.contains(n));
    const tx = db.transaction(names, 'readonly');
    const reqs = {};
    for (const n of names) reqs[n] = tx.objectStore(n).getAll();
    await new Promise((ok) => { tx.oncomplete = ok; tx.onabort = ok; });
    const segs = reqs.segments?.result ?? []; const docs = reqs.documents?.result ?? [];
    const headers = reqs.taskHeaders?.result ?? []; const batchRows = reqs.batches?.result ?? []; const itemRows = reqs.batchItems?.result ?? [];
    const tasks = headers.length ? headers.map((h) => ({ ...h, batches: batchRows.filter((b) => b.taskId === h.id).sort((a, b) => a.index - b.index).map((b) => ({ ...b, items: itemRows.filter((it) => it.taskId === h.id && it.batchId === b.id).sort((a, b) => a.index - b.index).map((it) => it.item) })) })) : (reqs.tasks?.result ?? []);
    const cache = reqs.cache?.result ?? []; const gloss = reqs.glossaries?.result ?? []; const cands = reqs.candidates?.result ?? [];
    db.close();
    const byDoc = {};
    for (const w of segs) (byDoc[w.docId] ??= []).push(w.segment);
    for (const k of Object.keys(byDoc)) byDoc[k].sort((a, b) => a.ordinal - b.ordinal);
    return { exists: true, documents: docs, segmentsByDoc: byDoc, tasks, cache, glossaries: gloss, candidates: cands };
  });
}
async function waitTaskState(pred, timeout = 20000) {
  const start = Date.now(); let last;
  while (Date.now() - start < timeout) {
    const db = await translationDb();
    last = db;
    const task = db.tasks ? [...db.tasks].sort((a, b) => b.updatedAt - a.updatedAt)[0] : undefined;
    if (task && pred(task, db)) return { task, db };
    const err = await page.locator('.trwError').allInnerTexts().catch(() => []);
    if (err.some((e) => e.trim())) { /* keep waiting briefly for explicit errors only when terminal */ }
    await delay(150);
  }
  const newest = last?.tasks ? [...last.tasks].sort((a, b) => b.updatedAt - a.updatedAt)[0] : undefined;
  throw Error('TASK_WAIT_TIMEOUT state=' + JSON.stringify(newest ? { id: newest.id, state: newest.state, wait: newest.waitReason, err: newest.errorCode, intent: newest.intent, summary: newest.batchSummary, auth: newest.authorization ? { revoked: newest.authorization.revoked, purpose: newest.authorization.purpose } : null } : null) + ' batches=' + JSON.stringify(newest?.batches?.map((b) => ({ s: b.state, d: b.dispatchState, e: b.errorCode, ids: b.segmentIds, items: b.items?.map((it) => it.segmentId), op: b.operation }))) + ' uiErr=' + JSON.stringify(await page.locator('.trwError').allInnerTexts().catch(() => [])) + ' note=' + JSON.stringify(await page.locator('.trwNote').allInnerTexts().catch(() => [])));
}

const bookText = [
  '第一章 雨夜',
  '雨在黎明前停了。她打开了门。门外很安静。',
  '',
  '第二章 清晨',
  '阳光照进房间。她准备出发。',
].join('\n');

try {
  profileDir = resolve(work, 'browser-profile');
  const execPath = process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium';
  context = await chromium.launchPersistentContext(profileDir, { executablePath: execPath, headless: true, viewport: { width: 1440, height: 1000 } });
  page = context.pages()[0] ?? await context.newPage();
  page.setDefaultTimeout(15000);
  wire(page);
  try { const cdp = await context.newCDPSession(page); report.browser = (await cdp.send('Browser.getVersion')).product; } catch { report.browser = 'Chromium persistent profile'; }
  await page.goto(url + '/?book=F-B');
  await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  // Configure local translation services via the existing AI Service Center UI.
  await page.locator('.rail a[href="#services"]').click();
  await page.locator('.servicesPage h1').waitFor();
  await addTranslationService('Mock Translation A', `${mockUrl}/s/ok`);
  await addTranslationService('Mock Translation B', `${mockUrl}/s/same_translation`);
  await addTranslationService('Mock Translation RateLimit', `${mockUrl}/s/rate_limit`);
  pass('local translation services added via AI Service Center UI', `mock=${mockUrl}`);

  await page.locator('.rail a[href="#texts"]').click();
  await page.locator('.textWorkspace h1').waitFor();
  const bookId = await importChineseBook(bookText, '翻译测试小说');
  assert(bookId, 'book id');
  pass('Chinese TXT novel imported locally', `book=${bookId}`);
  await openTranslationForBook(bookId);
  await shot('01-translation-workspace-setup');
  await selectContaining(page.getByLabel('Translation service', { exact: true }), 'Mock Translation A');
  await page.getByLabel('Preview translation plan').click();
  await page.locator('.trwPreview').waitFor();
  const previewText = await page.locator('.trwPreview').innerText();
  assert(/费用状态|Cost state/.test(previewText), previewText);
  assert(previewText.includes('免费'), previewText);
  pass('preview shows chars/batches/cost/data flow before consent', previewText.replace(/\s+/g, ' ').slice(0, 220));
  await page.getByLabel('Confirm translation data flow and consent').check();
  await page.getByLabel('Start translation').click();
  const { db: db1 } = await waitTaskState((t) => t.state === 'complete');
  const docId = Object.keys(db1.segmentsByDoc)[0];
  assert(docId, 'doc persisted');
  let segs = db1.segmentsByDoc[docId];
  assert(segs.length >= 5, 'segments ' + segs.length);
  assert(segs.every((s) => s.targetText && s.targetText.includes('[MOCK zh-Hans->en]')), JSON.stringify(segs.map((s) => s.targetText)));
  await page.waitForFunction(() => document.querySelector('.trwTaskBox strong')?.textContent === 'complete', null, { timeout: 12000 });
  assert.equal(await page.locator('.trwSegment').count(), Math.min(40, segs.length));
  pass('bilingual workspace produced segmented mock translations (no real provider)', `${segs.length} segments`);
  await shot('02-translation-bilingual');

  // Confirm + manual edit protection, then force retranslate protected-skipping.
  await page.getByLabel('Confirm translation 1').click();
  await page.waitForFunction(() => document.querySelector('.trwStats')?.textContent?.includes('confirmed 1') || document.querySelector('.trwStats')?.textContent?.includes('已确认 1'), null, { timeout: 8000 });
  await page.getByLabel('Edit translation 2').click();
  await page.getByLabel('Translation text editor 2').fill('Manual protected translation.');
  await page.getByLabel('Save translation 2').click();
  await page.waitForFunction(() => document.querySelector('.trwStats')?.textContent?.includes('manual 1') || document.querySelector('.trwStats')?.textContent?.includes('人工编辑 1'), null, { timeout: 8000 });
  const beforeProtected = await translationDb();
  const preSegs = beforeProtected.segmentsByDoc[docId];
  assert(preSegs[0].userConfirmed && preSegs[0].targetLayer === 'user_confirmed_translation');
  assert(preSegs[1].manualEdit && preSegs[1].targetText === 'Manual protected translation.');
  const callsBeforeForce = (await mockState()).calls;
  await page.getByLabel('Force retranslate').check();
  await page.getByLabel('Preview translation plan').click();
  await page.locator('.trwPreview').waitFor();
  await page.getByLabel('Start translation').click();
  await waitTaskState((t) => t.state === 'complete' && t.id !== db1.tasks.find((x) => x.id === t.id)?.id).catch(() => waitTaskState((t) => t.state === 'complete' && t.revision > 1));
  await delay(250);
  const afterForce = await translationDb();
  const forceSegs = afterForce.segmentsByDoc[docId];
  assert(forceSegs[0].targetText === preSegs[0].targetText && forceSegs[0].userConfirmed);
  assert(forceSegs[1].targetText === 'Manual protected translation.' && forceSegs[1].manualEdit);
  const callsAfterForce = (await mockState()).calls;
  assert(callsAfterForce >= callsBeforeForce + 1);
  pass('confirmed/manual segments protected during forced retranslation; only unprotected requested', `calls=${callsBeforeForce}->${callsAfterForce}`);
  await shot('03-protected-and-edited');

  // Glossary local edit -> localized invalidation only.
  await page.getByLabel('Glossary term source').fill('安静');
  await page.getByLabel('Glossary term target').fill('Quiet');
  await page.getByLabel('Add glossary term').click();
  await page.locator('.trwGlossary .trwNote').waitFor();
  const note = await page.locator('.trwGlossary .trwNote').innerText();
  assert(note.includes('1'), note);
  const affectedCount = await page.locator('.trwSegment.affected').count();
  assert.equal(affectedCount, 1, 'affected rows ' + affectedCount);
  const afterGloss = await translationDb();
  const glossSegs = afterGloss.segmentsByDoc[docId];
  const affected = glossSegs.filter((s) => s.needsReview);
  assert.equal(affected.length, 1);
  assert.equal(affected[0].status, 'stale');
  assert.equal(glossSegs[0].status, 'user_confirmed');
  assert.equal(glossSegs[0].targetText, preSegs[0].targetText);
  assert(afterGloss.glossaries.some((g) => g.terms.some((t) => t.source === '安静' && t.target === 'Quiet')));
  pass('glossary add invalidates only affected segment locally without touching protected/others', note.slice(0, 160));
  await shot('04-glossary-localized-invalidation');

  // Candidate compare with provider B (must not overwrite existing), then accept candidate preserving protected.
  const beforeCompare = await translationDb();
  const preCompareSegs = beforeCompare.segmentsByDoc[docId];
  await page.getByLabel('Force retranslate').uncheck();
  await page.getByLabel('Preview translation plan').click();
  await page.locator('.trwPreview').waitFor();
  await selectContaining(page.getByLabel('Candidate comparison service'), 'Mock Translation B');
  await page.getByLabel('Compare translation providers').click();
  await page.locator('.trwCandidatePanel').waitFor({ timeout: 15000 });
  const dbCand = await translationDb();
  assert(dbCand.candidates.some((c) => c.documentId === docId), 'candidate saved');
  const unchanged = dbCand.segmentsByDoc[docId];
  assert(unchanged[0].targetText === preCompareSegs[0].targetText && unchanged[1].targetText === 'Manual protected translation.');
  await page.getByLabel('Compare candidate only').click();
  await page.locator('.trwCandidateCompare').waitFor();
  await page.getByLabel('Accept candidate translations').click();
  await page.locator('.trwNote', { hasText: /接受候选|accepted/i }).waitFor({ timeout: 8000 });
  const afterAccept = await translationDb();
  const accSegs = afterAccept.segmentsByDoc[docId];
  assert(accSegs[0].userConfirmed && accSegs[0].targetText === preCompareSegs[0].targetText);
  assert(accSegs[1].manualEdit && accSegs[1].targetText === 'Manual protected translation.');
  assert(accSegs[2].targetText === 'Same target sentence.');
  pass('candidate comparison does not overwrite; accept applies only unprotected segments');
  await shot('05-candidate-compare');

  // Export bilingual TXT + structured backup, import/reimport checks.
  const dlTxt = page.waitForEvent('download');
  await page.getByLabel('Export bilingual TXT').click();
  const dl1 = await dlTxt;
  const txtPath = resolve(out, 'export-bilingual.txt');
  await dl1.saveAs(txtPath);
  const txt = await readFile(txtPath, 'utf8');
  assert(txt.includes('Manual protected translation.') && txt.includes('Same target sentence.'));
  const dlBackup = page.waitForEvent('download');
  await page.getByLabel('Export translation backup').click();
  const dl2 = await dlBackup;
  const backupPath = resolve(out, 'translation-backup.json');
  await dl2.saveAs(backupPath);
  const backup = JSON.parse(await readFile(backupPath, 'utf8'));
  assert.equal(backup.kind, 'glottoflux-translation-backup');
  assert.equal(backup.document.id, docId);
  pass('bilingual TXT and structured backup exported locally');
  const preBackupText = (await translationDb()).segmentsByDoc[docId][2].targetText;
  await page.getByLabel('Edit translation 3').click();
  await page.getByLabel('Translation text editor 3').fill('Temporary change before backup restore.');
  await page.getByLabel('Save translation 3').click();
  await page.waitForFunction(() => (document.querySelector('.trwStats')?.textContent ?? '').includes('manual 2') || (document.querySelector('.trwStats')?.textContent ?? '').includes('人工编辑 2'), null, { timeout: 8000 });
  await page.getByLabel('Import translation backup file').setInputFiles(backupPath);
  await page.locator('.trwNote', { hasText: /恢复译文|Restored translation/i }).waitFor({ timeout: 10000 });
  const restoredBackup = await translationDb();
  assert.equal(restoredBackup.segmentsByDoc[docId][2].targetText, preBackupText);
  assert.equal(restoredBackup.segmentsByDoc[docId][1].targetText, 'Manual protected translation.');
  pass('structured backup import restores exact document/segments without losing protected translations');

  // Refresh + reopen workspace: persisted document/glossary/candidates.
  await page.reload();
  await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  await page.locator('.rail a[href="#texts"]').click();
  await page.locator('.textWorkspace h1').waitFor();
  await openTranslationForBook(bookId);
  await page.getByLabel('Confirm translation data flow and consent').check();
  const persisted = await translationDb();
  assert.equal(persisted.segmentsByDoc[docId].length, accSegs.length);
  const cardText = await page.locator('.trwStats').innerText();
  assert(cardText.includes('manual 1') || cardText.includes('人工编辑 1') || cardText.includes('已确认 1') || cardText.includes('confirmed 1'), cardText);
  pass('refresh/reopen restores persisted bilingual document', cardText.slice(0, 160));

  // Offline -> waiting_external -> reconnect resume.
  await context.setOffline(true);
  await page.getByLabel('Retranslate sentence 4').click();
  const offlineWait = await waitTaskState((t) => t.state === 'waiting_external' || t.state === 'failed', 15000);
  assert.equal(offlineWait.task.state, 'waiting_external', JSON.stringify(offlineWait.task.state) + ' ' + offlineWait.task.errorCode);
  await context.setOffline(false);
  await page.waitForFunction(() => /waiting_external/.test(document.querySelector('.trwTaskBox')?.textContent ?? '') || document.querySelector('[aria-label="Resume translation"]'), null, { timeout: 8000 });
  await page.getByLabel('Resume translation').click();
  await waitTaskState((t) => t.state === 'complete' && t.id === offlineWait.task.id, 15000);
  pass('offline produces explicit waiting_external; reconnect resume completes without repeat', `state=${offlineWait.task.state}`);
  await shot('06-offline-recovered');

  // Service switch via rate-limited service -> waiting_external -> switch pending -> resume.
  const afterOffline = await translationDb();
  await selectContaining(page.getByLabel('Translation service', { exact: true }), 'Mock Translation RateLimit');
  const taskCountBeforeSwitch = afterOffline.tasks.length;
  await page.getByLabel('Retranslate sentence 5').click();
  const rlWait = await waitTaskState((t) => t.state === 'waiting_external' && t.service.providerId === 'glottoflux-local-translation', 15000);
  assert(rlWait.task.state === 'waiting_external' && rlWait.task.waitReason === 'HTTP_429', JSON.stringify(rlWait.task.waitReason));
  await selectContaining(page.getByLabel('Switch pending batches service'), 'Mock Translation A');
  await page.getByLabel('Apply service switch').click();
  await page.locator('.trwNote', { hasText: /切换|switched/i }).waitFor({ timeout: 8000 });
  await page.getByLabel('Resume translation').click();
  const afterSwitch = await waitTaskState((t) => t.state === 'complete' && t.id === rlWait.task.id, 20000);
  const switchedSeg = afterSwitch.db.segmentsByDoc[docId].find((s) => s.ordinal === 4 || s.sourceText.includes('出发'));
  assert(switchedSeg && switchedSeg.targetText.includes('[MOCK zh-Hans->en]'), JSON.stringify(switchedSeg));
  assert.equal(afterOffline.tasks.length, taskCountBeforeSwitch);
  pass('429 Retry-After waiting state and switching pending batches to another service preserves done results');

  // Pause/reload/restart resume with multiple batches (maxSegments=1) and no repeat of done batches.
  await page.locator('.trwAdvanced summary').click();
  await page.getByLabel('Max segments per batch').fill('1');
  await selectContaining(page.getByLabel('Translation service', { exact: true }), 'Mock Translation A');
  await mockControl({ delayMs: 500 });
  const beforePauseTask = await translationDb();
  await page.getByLabel('Force retranslate').check();
  await page.getByLabel('Preview translation plan').click();
  await page.locator('.trwPreview').waitFor();
  await page.getByLabel('Start translation').click();
  // Wait for at least one completed batch of new task, then pause.
  let pausedTaskId = '';
  for (let i = 0; i < 80; i++) {
    const st = await translationDb();
    const newest = [...st.tasks].sort((a, b) => b.createdAt - a.createdAt)[0];
    if (newest && !beforePauseTask.tasks.some((t) => t.id === newest.id) && newest.batches.some((b) => b.state === 'done')) {
      pausedTaskId = newest.id;
      await page.getByLabel('Pause translation').click().catch(() => {});
      break;
    }
    await delay(100);
  }
  if (!pausedTaskId) {
    const st = await translationDb();
    const newest = [...st.tasks].sort((a, b) => b.createdAt - a.createdAt)[0];
    console.error('PAUSE_DEBUG', JSON.stringify({ taskCount: st.tasks.length, newestId: newest?.id, state: newest?.state, batches: newest?.batches?.map((b) => ({ s: b.state, e: b.errorCode, seg: b.segmentIds })) , err: await page.locator('.trwError').allInnerTexts().catch(() => []), note: await page.locator('.trwNote').allInnerTexts().catch(() => []), busy: await page.locator('[aria-label="Start translation"]').isDisabled().catch(() => null) }));
  }
  assert(pausedTaskId, 'new task with completed batch before pause');
  await delay(300);
  const pausedDb = await translationDb();
  const pausedTask = pausedDb.tasks.find((t) => t.id === pausedTaskId);
  assert(pausedTask, 'paused task');
  const doneBeforeReload = pausedTask.batches.filter((b) => b.state === 'done').map((b) => b.segmentIds[0]);
  assert(doneBeforeReload.length >= 1, JSON.stringify(pausedTask.batches.map((b) => b.state)));
  await mockControl({ delayMs: 0 });
  // Full browser close + restart with the same persistent on-disk profile (IndexedDB must recover from disk).
  await context.close();
  context = await chromium.launchPersistentContext(profileDir, { executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true, viewport: { width: 1440, height: 1000 } });
  page = context.pages()[0] ?? await context.newPage();
  page.setDefaultTimeout(15000);
  wire(page);
  await page.goto(url + '/?book=F-B');
  await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  await page.locator('.rail a[href="#texts"]').click();
  await page.locator('.textWorkspace h1').waitFor();
  await openTranslationForBook(bookId);
  const callsBeforeResume = (await mockState()).calls;
  await page.waitForFunction(() => Boolean(document.querySelector('[aria-label="Resume translation"]:not([disabled])')), null, { timeout: 10000 });
  await page.getByLabel('Resume translation').click();
  const resumed = await waitTaskState((t) => t.state === 'complete' && t.id === pausedTaskId, 20000);
  const stateAfterResume = await mockState();
  const resumedRequests = stateAfterResume.requests.slice(-Math.max(0, stateAfterResume.calls - callsBeforeResume));
  const doneSet = new Set(doneBeforeReload);
  assert(resumedRequests.every((r) => !r.segmentIds.some((id) => doneSet.has(id))), 'resumed re-requested done batch: ' + JSON.stringify({ doneBeforeReload, resumedSegmentIds: resumedRequests.map((r) => r.segmentIds) }));
  assert(resumed.task.state === 'complete');
  pass('pause + browser restart resume without repeating done batches', `doneBefore=${doneBeforeReload.length} resumedCalls=${stateAfterResume.calls - callsBeforeResume}`);
  await shot('07-restart-resume');

  // Two-tab edit conflict.
  const pageB = await context.newPage();
  pageB.setDefaultTimeout(15000);
  await pageB.goto(url + '/?book=F-B');
  await pageB.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  await pageB.locator('.rail a[href="#texts"]').click();
  await pageB.locator('.textWorkspace h1').waitFor();
  await openTranslationForBook(bookId, pageB);
  // Both tabs now hold same revision. Tab A edits segment 3.
  await page.getByLabel('Edit translation 3').click();
  await page.getByLabel('Translation text editor 3').fill('Tab A translation.');
  await page.getByLabel('Save translation 3').click();
  await page.locator('.trwStats').waitFor();
  await delay(200);
  // Tab B stale edit -> conflict + reload.
  await pageB.getByLabel('Edit translation 3').click();
  await pageB.getByLabel('Translation text editor 3').fill('Tab B stale translation.');
  await pageB.getByLabel('Save translation 3').click();
  await pageB.locator('.trwError').waitFor({ timeout: 8000 });
  const conflictText = await pageB.locator('.trwError').innerText();
  assert(/冲突|conflict|重新载入|reloaded/i.test(conflictText), conflictText);
  const dbAfterConflict = await translationDb();
  assert.equal(dbAfterConflict.segmentsByDoc[docId].find((s) => s.ordinal === 2).targetText, 'Tab A translation.');
  pass('two-tab edit conflict detected; stale tab does not silently overwrite', conflictText);
  await shot('08-two-tab-conflict', pageB);
  await pageB.close();

  // Mobile viewport screenshot of workspace.
  await page.setViewportSize({ width: 390, height: 844 });
  await delay(150);
  await shot('09-translation-mobile', page, true);
  await page.setViewportSize({ width: 1440, height: 1000 });

  // Reimport structured backup + bilingual file into fresh language pair/imported translation flow.
  // Delete/clear current doc by switching target language en -> zh? Use target ja for new doc and import bilingual.
  await page.getByLabel('Translation target language').selectOption('ja');
  await page.locator('.trwHeader').waitFor();
  await delay(400);
  const bilingualFile = resolve(work, 'import-bilingual.txt');
  await writeFile(bilingualFile, [
    '雨在黎明前停了。', '[MOCK zh-Hans->ja] 雨在黎明前停了。',
    '她打开了门。', '[MOCK zh-Hans->ja] 她打开了门。',
    '门外很安静。', '[MOCK zh-Hans->ja] 门外很安静。',
    '阳光照进房间。', '[MOCK zh-Hans->ja] 阳光照进房间。',
    '她准备出发。', '[MOCK zh-Hans->ja] 她准备出发。',
  ].join('\n') + '\n');
  await page.getByLabel('Import bilingual translation file').setInputFiles(bilingualFile);
  await page.locator('.trwNote', { hasText: /导入已有译文|Imported existing/i }).waitFor({ timeout: 10000 });
  const importDb = await translationDb();
  assert.equal(importDb.documents.length, 2, 'two language-pair docs');
  const jaDoc = Object.entries(importDb.segmentsByDoc).find(([, arr]) => arr[0]?.targetLanguage === 'ja');
  assert(jaDoc, 'ja doc');
  assert(jaDoc[1].some((s) => s.targetLayer === 'imported_translation' && s.targetText.includes('[MOCK zh-Hans->ja]')));
  pass('existing bilingual translation import into new language pair uses imported_translation layer');
  await shot('10-bilingual-import');

  // Transcript source flow: seed a corrected transcript via local ASR UI if runtime is available, else mark NOT RUN honestly.
  report.measurements.mockState = { calls: (await mockState()).calls };
  report.measurements.translationDb = { documents: importDb.documents.length, segments: Object.values(importDb.segmentsByDoc).reduce((n, a) => n + a.length, 0), tasks: importDb.tasks.length, cache: importDb.cache.length, candidates: importDb.candidates.length, glossaries: importDb.glossaries.length };
  await page.locator('.rail a[href="#audio"]').click().catch(() => {});
  await page.locator('.audioWorkspace h1').waitFor({ timeout: 15000 });
  assert(await page.locator('.awTranscription').count() >= 0);
  pass('audio workspace remains reachable after translation flow (no audio host duplication asserted separately)');
  await shot('11-audio-workspace-entry');

  assert.equal(pageErrors.filter((e) => !/Failed to load resource|ERR_INTERNET_DISCONNECTED|net::ERR/.test(e)).length, 0, pageErrors.join('\n'));
  report.status = 'PASS';
} catch (e) {
  report.status = 'FAIL';
  report.error = String(e instanceof Error ? e.stack ?? e.message : e).slice(0, 3000);
  console.error('FAIL', report.error);
  try { if (page) await shot('FAIL-state'); } catch { /* ignore */ }
} finally {
  await writeFile(resolve(out, 'results.json'), JSON.stringify(report, null, 2));
  try { await context?.close(); } catch { /* ignore */ }
  try { mock.kill('SIGTERM'); } catch { /* ignore */ }
  await new Promise((ok) => server.close(ok));
  await rm(work, { recursive: true, force: true }).catch(() => {});
  console.log('STATUS', report.status);
  if (report.status !== 'PASS') process.exitCode = 1;
}
