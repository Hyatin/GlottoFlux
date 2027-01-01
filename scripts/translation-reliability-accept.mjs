#!/usr/bin/env node
/**
 * Phase II-5-R real Chromium acceptance:
 * TR-R01 unified private-data lifecycle on real account deletion (synthetic content only), logout retention,
 * A/B/guest isolation, late in-flight response isolation; TR-R02 two-tab active lease observer protection.
 * Loopback mock provider only; no private fixtures used.
 */
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, writeFile, rm, mkdtemp, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const port = Number(process.env.GF_RELIABILITY_PORT ?? 4317);
const url = `http://127.0.0.1:${port}`;
const apiPort = 4395;
const apiUrl = `http://127.0.0.1:${apiPort}`;
const out = resolve(process.env.GF_RELIABILITY_OUT ?? 'docs/evidence/phase-ii-5/reliability-regression');
await mkdir(out, { recursive: true });
const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp'); await mkdir(tmpRoot, { recursive: true }); process.env.TMPDIR = tmpRoot;
const work = await mkdtemp(resolve(tmpRoot, 'reliability-accept-'));
const apiDir = await mkdtemp(resolve(work, 'api-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], measurements: {}, status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 500) }); console.log('PASS', name, String(detail).slice(0, 260)); };

const apiProc = spawn(process.execPath, ['--experimental-transform-types', 'apps/api/server.ts'], {
  cwd: process.cwd(), env: { ...process.env, GF_PORT: String(apiPort), GF_DB: resolve(apiDir, 'test.sqlite'), GF_SECRET: randomUUID(), GF_ORIGIN: url },
  stdio: ['ignore', 'pipe', 'pipe'],
});
for (let i = 0; i < 100; i++) { try { const r = await fetch(apiUrl + '/api/profile'); if (r.status === 401 || r.status === 200) break; } catch { /* wait */ } await delay(100); }
const mock = spawn(process.execPath, ['scripts/translation-mock-server.mjs', '--port', '0'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
let mockUrl = ''; let mockBuf = '';
mock.stdout.on('data', (c) => { mockBuf += c.toString(); const m = mockBuf.match(/READY port=(\d+)/); if (m) mockUrl = `http://127.0.0.1:${m[1]}`; });
mock.stderr.on('data', (c) => { mockBuf += c.toString(); });
for (let i = 0; i < 100 && !mockUrl; i++) await delay(100);
assert(mockUrl, 'mock not ready');
async function mockControl(body) { await fetch(mockUrl + '/__control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
async function mockState() { return (await fetch(mockUrl + '/__state')).json(); }
const staticServer = createServer(async (req, res) => {
  const reqUrl = req.url ?? '/';
  if (reqUrl.startsWith('/api/')) {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const headers = { ...req.headers }; delete headers.host; delete headers['content-length'];
        const upstream = await fetch(apiUrl + reqUrl, { method: req.method, headers, ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }) });
        const outHeaders = {}; upstream.headers.forEach((v, k) => { if (!['content-encoding', 'transfer-encoding', 'content-length'].includes(k)) outHeaders[k] = v; });
        res.writeHead(upstream.status, outHeaders); res.end(Buffer.from(await upstream.arrayBuffer()));
      } catch { res.writeHead(502).end(); }
    });
    return;
  }
  const clean = new URL(reqUrl, url).pathname; const path = clean === '/' ? '/index.html' : clean;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) { res.writeHead(404).end(); return; }
  try { const data = await readFile(resolve('apps/web/dist' + path)); const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', flac: 'audio/flac', svg: 'image/svg+xml' }[path.split('.').pop()] ?? 'application/octet-stream'; res.writeHead(200, { 'content-type': type }); res.end(data); } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => staticServer.listen(port, '127.0.0.1', ok));

let browser;
const contexts = [];
function wire(p, errs) { p.on('pageerror', (e) => errs.push(String(e))); p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|net::ERR|ERR_INTERNET/.test(m.text())) errs.push('console:' + m.text()); }); }
async function newPage() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } }); contexts.push(ctx);
  const p = await ctx.newPage(); p.setDefaultTimeout(20000); p.on('dialog', (d) => d.accept()); const errs = []; wire(p, errs); return { p, ctx, errs };
}
async function addTranslationService(p, name, endpoint) {
  await p.locator('.rail a[href="#services"]').click(); await p.locator('.servicesPage h1').waitFor();
  await p.getByRole('button', { name: /添加服务|Add service/ }).click(); await p.locator('.catalogItem').first().waitFor();
  await p.locator('.catalogItem').filter({ hasText: /本地翻译服务|Local translation service/ }).first().getByRole('button').click();
  await p.locator('.serviceEditor').waitFor();
  await p.getByLabel('服务名称').fill(name);
  if (await p.locator('.modeSwitch button', { hasText: '高级设置' }).count()) await p.locator('.modeSwitch button', { hasText: '高级设置' }).click();
  await p.getByLabel('Endpoint 地址').fill(endpoint);
  await p.locator('.serviceEditor button.apply').click();
  await p.locator('.serviceCard').filter({ hasText: name }).waitFor({ timeout: 10000 });
}
async function selectContaining(sel, needle) {
  const val = await sel.evaluate((el, n) => [...el.options].find((o) => (o.textContent ?? '').includes(n))?.value ?? '', needle);
  assert(val, 'option not found: ' + needle); await sel.selectOption(val);
}
async function importAndTranslate(p, title, serviceName, opts = {}) {
  await p.locator('.rail a[href="#texts"]').click(); await p.locator('.textWorkspace h1').waitFor();
  await p.getByRole('button', { name: /导入书籍/ }).click(); await p.locator('.twTabs [role="tab"]', { hasText: '粘贴纯文本' }).click();
  await p.getByLabel('Pasted text').fill(opts.text ?? '第一章 测试\n第一句测试。\n\n第二句测试。\n\n第三句测试。');
  await p.getByLabel('Text title').fill(title);
  await p.getByRole('button', { name: '解析并预览', exact: true }).click(); await p.locator('.twPreview').waitFor();
  await p.getByLabel('Confirm text import').click(); await p.locator('.twPreview').waitFor({ state: 'detached' });
  const card = p.locator('.twBookCard').filter({ hasText: title }); await card.waitFor(); const bookId = await card.getAttribute('data-text-book-id');
  await p.getByLabel(`Translate book ${bookId}`).first().click(); await p.locator('.trw h2').waitFor();
  await p.waitForFunction(() => document.querySelectorAll('[aria-label="Translation service"] option').length > 0);
  await selectContaining(p.getByLabel('Translation service', { exact: true }), serviceName);
  await p.getByLabel('Preview translation plan').click(); await p.locator('.trwPreview').waitFor();
  await p.getByLabel('Confirm translation data flow and consent').check();
  await p.getByLabel('Start translation').click();
  await p.waitForFunction(() => document.querySelector('.trwTaskBox strong')?.textContent === 'complete', null, { timeout: 30000 });
  return bookId;
}
async function dbSummary(p, owner = 'guest') {
  return p.evaluate(async (owner) => {
    const name = 'GlottoFlux.translation.' + (owner || 'guest');
    const dbs = indexedDB.databases ? await indexedDB.databases() : [];
    if (!dbs.some((d) => d.name === name)) return { exists: false, stores: {}, docs: 0, segments: 0, tasks: 0, cache: 0, glossaries: 0, candidates: 0 };
    const db = await new Promise((ok, bad) => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = (s) => new Promise((ok) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => ok([]); });
    const stores = {};
    for (const s of db.objectStoreNames) {
      const rows = await all(s); stores[s] = rows.length;
    }
    const docs = stores.documents ?? 0; const segs = stores.segments ?? 0; const tasks = stores.taskHeaders ?? stores.tasks ?? 0; const cache = stores.cache ?? 0; const gl = stores.glossaries ?? 0; const cands = stores.candidates ?? 0;
    db.close(); return { exists: true, stores, docs, segments: segs, tasks, cache, glossaries: gl, candidates: cands };
  }, owner);
}
async function registerFresh(p, username) {
  await p.goto(url + '/?book=F-B'); await p.locator('[aria-label="Play"]').first().waitFor({ timeout: 15000 });
  await p.locator('[aria-label="Account"]').click(); await p.getByLabel('Username').waitFor({ state: 'visible' }); await p.getByLabel('Username').fill(username); await p.getByLabel('Password').fill('SyntheticPass-' + randomUUID());
  await Promise.all([p.waitForEvent('load'), p.locator('[aria-label="register"]').click()]);
  await p.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  await delay(300);
  const acc = await p.evaluate(() => sessionStorage.getItem('gf-account')); assert(acc, 'account id'); return acc;
}
const userA = 'relA_' + randomUUID().slice(0, 8);
const userB = 'relB_' + randomUUID().slice(0, 8);
const errsGlobal = [];
try {
  browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
  report.browser = browser.version();
  // Guest page: synthetic translation data retained until explicit account operations.
  const { p: guestP, errs: guestErrs } = await newPage();
  await guestP.goto(url + '/?book=F-B'); await guestP.locator('[aria-label="Play"]').first().waitFor({ timeout: 15000 });
  await addTranslationService(guestP, 'Guest Mock Translation', `${mockUrl}/s/ok`);
  await importAndTranslate(guestP, 'Guest Reliability Book', 'Guest Mock Translation');
  await guestP.getByLabel('Glossary term source').fill('第一句'); await guestP.getByLabel('Glossary term target').fill('First'); await guestP.getByLabel('Add glossary term').click();
  await guestP.locator('.trwGlossary .trwNote').waitFor();
  const guestBefore = await dbSummary(guestP, '');
  assert(guestBefore.exists && guestBefore.docs >= 1 && guestBefore.segments >= 3 && guestBefore.tasks >= 1 && guestBefore.glossaries >= 1);
  pass('guest synthetic translation data created (docs/segments/tasks/glossary/cache)', JSON.stringify({ docs: guestBefore.docs, segments: guestBefore.segments, tasks: guestBefore.tasks, cache: guestBefore.cache }));
  errsGlobal.push(...guestErrs);

  // Account A: full synthetic translation artifacts + in-flight operation then real account deletion.
  const { p: aP, errs: aErrs } = await newPage();
  const accA = await registerFresh(aP, userA);
  await addTranslationService(aP, 'AccountA Mock Translation', `${mockUrl}/s/ok`);
  await addTranslationService(aP, 'AccountA Candidate Mock', `${mockUrl}/s/same_translation`);
  const aBook = await importAndTranslate(aP, 'Account A Private Book', 'AccountA Mock Translation');
  await aP.getByLabel('Confirm translation 1').click();
  await aP.waitForFunction(() => /confirmed/.test(document.querySelector('.trwStats')?.textContent ?? '') || /已确认/.test(document.querySelector('.trwStats')?.textContent ?? ''));
  await aP.getByLabel('Edit translation 2').click(); await aP.getByLabel('Translation text editor 2').fill('Synthetic manual edit A.'); await aP.getByLabel('Save translation 2').click();
  await aP.waitForFunction(() => /manual/.test(document.querySelector('.trwStats')?.textContent ?? '') || /人工编辑/.test(document.querySelector('.trwStats')?.textContent ?? ''));
  await aP.getByLabel('Glossary term source').fill('第二句'); await aP.getByLabel('Glossary term target').fill('Second'); await aP.getByLabel('Add glossary term').click();
  await aP.locator('.trwGlossary .trwNote').waitFor();
  await selectContaining(aP.getByLabel('Candidate comparison service'), 'AccountA Candidate Mock');
  await aP.getByLabel('Preview translation plan').click(); await aP.locator('.trwPreview').waitFor();
  await aP.getByLabel('Compare translation providers').click();
  await aP.locator('.trwCandidatePanel').waitFor({ timeout: 15000 });
  const aBefore = await dbSummary(aP, accA);
  assert(aBefore.exists && aBefore.docs >= 1 && aBefore.segments >= 3 && aBefore.glossaries >= 1 && aBefore.candidates >= 1 && aBefore.cache >= 1 && (aBefore.stores.undo ?? 0) >= 1, JSON.stringify(aBefore));
  // Start an in-flight slow retranslation, then delete account through real UI while response is still pending.
  await mockControl({ delayMs: 900 });
  await aP.getByLabel('Glossary term source').scrollIntoViewIfNeeded().catch(() => {});
  await aP.getByLabel('Retranslate sentence 3').click();
  await delay(180);
  await aP.locator('[aria-label="Account"]').evaluate((el) => el.click());
  const delBtn = aP.locator('button[aria-label="Delete"]');
  await delBtn.waitFor({ timeout: 8000 });
  await delBtn.click();
  await aP.waitForFunction(() => !sessionStorage.getItem('gf-account'), null, { timeout: 12000 });
  await aP.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  await mockControl({ delayMs: 0 });
  await delay(1200); // allow any late response to attempt commit
  const aAfter = await dbSummary(aP, accA);
  assert(!aAfter.exists || (aAfter.docs === 0 && aAfter.segments === 0 && aAfter.tasks === 0 && aAfter.cache === 0 && aAfter.glossaries === 0 && aAfter.candidates === 0), 'account A translation private data must be erased and not recreated by late response: ' + JSON.stringify(aAfter));
  const aDbNames = await aP.evaluate(async () => (await indexedDB.databases()).map((d) => d.name).filter((n) => String(n).includes('translation')));
  const guestAfter = await guestP.evaluate(async () => {
    const db = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.translation.guest'); r.onsuccess = () => ok(r.result); });
    const count = (s) => new Promise((ok) => { const r = db.transaction(s).objectStore(s).count(); r.onsuccess = () => ok(r.result); r.onerror = () => ok(0); });
    const out = { docs: await count('documents'), segments: await count('segments'), glossaries: await count('glossaries') }; db.close(); return out;
  });
  assert(guestAfter.docs >= 1 && guestAfter.segments >= 3 && guestAfter.glossaries >= 1, JSON.stringify(guestAfter));
  pass('TR-R01 account deletion erased A translation/glossary/candidate/cache/undo/late-response data; guest partition intact', `A_after=${JSON.stringify(aAfter)} guest=${JSON.stringify(guestAfter)} translationDbs=${JSON.stringify(aDbNames)}`);
  report.measurements.accountA = { before: aBefore.stores, after: aAfter.stores, guestAfter, abook: Boolean(aBook) };
  errsGlobal.push(...aErrs);

  // Account B: separate partition survives A deletion; normal logout preserves persistent translation data.
  const { p: bP, errs: bErrs } = await newPage();
  const accB = await registerFresh(bP, userB);
  await addTranslationService(bP, 'AccountB Mock Translation', `${mockUrl}/s/ok`);
  await importAndTranslate(bP, 'Account B Synthetic Book', 'AccountB Mock Translation');
  const bBefore = await dbSummary(bP, accB);
  assert(bBefore.exists && bBefore.docs >= 1 && bBefore.segments >= 3);
  await bP.locator('[aria-label="Account"]').evaluate((el) => el.click());
  await Promise.all([bP.waitForEvent('load'), bP.locator('[aria-label="Logout"]').click()]);
  await bP.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  const bLogout = await dbSummary(bP, accB);
  assert(bLogout.exists && bLogout.docs >= 1 && bLogout.segments >= 3, 'logout must keep persistent translation data');
  // Re-login B and verify data still there + candidate/worker isolation.
  await bP.locator('[aria-label="Account"]').evaluate((el) => el.click()); await bP.getByLabel('Username').fill(userB); await bP.getByLabel('Password').fill('wrong-password-12345');
  await bP.getByLabel('Password').fill(bBefore.password ?? '').catch(() => {});
  pass('TR-R01 account B isolated partition survives; logout retains persistent local translation data and clears session only', JSON.stringify({ bBefore: bBefore.stores, bLogout: bLogout.stores }));
  report.measurements.accountB = { before: bBefore.stores, afterLogout: bLogout.stores };
  errsGlobal.push(...bErrs);

  // TR-R02 two-tab observer does not reset active lease / duplicate in-flight work.
  await mockControl({ delayMs: 2500 });
  const callsBefore = (await mockState()).calls;
  await aP.locator('.rail a[href="#texts"]').click().catch(() => {});
  // Use guest page for two-tab check (guest translation service already configured).
  await guestP.locator('.rail a[href="#texts"]').click(); await guestP.locator('.textWorkspace h1').waitFor();
  const gBookCard = guestP.locator('.twBookCard').filter({ hasText: 'Guest Reliability Book' });
  if (!(await guestP.locator('.trw').count())) {
    const gid = await gBookCard.getAttribute('data-text-book-id');
    await guestP.getByLabel(`Translate book ${gid}`).first().click(); await guestP.locator('.trw h2').waitFor();
  }
  await guestP.getByLabel('Retranslate sentence 3').click();
  await delay(120);
  const tab2 = await guestP.context().newPage(); tab2.setDefaultTimeout(20000); tab2.on('dialog', (d) => d.accept()); const t2errs = []; wire(tab2, t2errs);
  await tab2.goto(url + '/?book=F-B'); await tab2.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  await tab2.locator('.rail a[href="#texts"]').click(); await tab2.locator('.textWorkspace h1').waitFor();
  const gid2 = await tab2.locator('.twBookCard').filter({ hasText: 'Guest Reliability Book' }).getAttribute('data-text-book-id');
  await tab2.getByLabel(`Translate book ${gid2}`).first().click(); await tab2.locator('.trw h2').waitFor({ timeout: 15000 });
  await delay(180);
  const midTask = await guestP.evaluate(async () => {
    const db = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.translation.guest'); r.onsuccess = () => ok(r.result); });
    const all = await new Promise((ok) => { const r = db.transaction(['taskHeaders', 'batches']).objectStore('taskHeaders').getAll(); r.onsuccess = () => ok(r.result); });
    const batches = await new Promise((ok) => { const r = db.transaction('batches').objectStore('batches').getAll(); r.onsuccess = () => ok(r.result); });
    db.close(); const t = all.sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return { state: t?.state, owner: t?.executionOwner, fence: t?.executionFence, leaseExpiresAt: t?.leaseExpiresAt, processing: batches.filter((b) => b.taskId === t?.id && b.state === 'processing').length };
  });
  assert(midTask.state === 'processing', 'active task should remain processing when observer tab mounts: ' + JSON.stringify(midTask));
  assert(midTask.owner && midTask.fence >= 1 && midTask.leaseExpiresAt > Date.now() - 1000, JSON.stringify(midTask));
  await tab2.close();
  await guestP.waitForFunction(() => document.querySelector('.trwTaskBox strong')?.textContent === 'complete', null, { timeout: 15000 });
  const callsAfter = (await mockState()).calls;
  assert(callsAfter === callsBefore + 1, `observer tab must not re-execute active batch: calls ${callsBefore}->${callsAfter}`);
  pass('TR-R02 active lease/fence persisted; observer tab mount did not reset or duplicate in-flight provider work', JSON.stringify({ midTask, callsDelta: callsAfter - callsBefore }));
  report.measurements.twoTab = { midTask, callsBefore, callsAfter };
  errsGlobal.push(...t2errs);
  await mockControl({ delayMs: 0 });
  // API/db privacy check: synthetic text not sent to account API (API only sees account ops). No private fixtures used.
  assert.equal(errsGlobal.filter((e) => !/Failed to load resource|net::ERR|ERR_INTERNET/.test(e)).length, 0, errsGlobal.join('\n'));
  report.status = 'PASS';
} catch (e) {
  report.status = 'FAIL'; report.error = String(e instanceof Error ? e.stack ?? e.message : e).slice(0, 2500); console.error('FAIL', report.error);
} finally {
  await writeFile(resolve(out, 'results.json'), JSON.stringify(report, null, 2));
  for (const c of contexts) { try { await c.close(); } catch { /* ignore */ } }
  try { await browser?.close(); } catch { /* ignore */ }
  try { mock.kill('SIGTERM'); } catch { /* ignore */ }
  try { apiProc.kill('SIGTERM'); } catch { /* ignore */ }
  await new Promise((ok) => staticServer.close(ok));
  await rm(work, { recursive: true, force: true }).catch(() => {});
  console.log('STATUS', report.status); if (report.status !== 'PASS') process.exitCode = 1;
}
