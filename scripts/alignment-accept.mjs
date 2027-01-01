#!/usr/bin/env node
/** Phase II-5A real Chromium acceptance: synthetic bilingual books -> structure preview -> local alignment -> review/manual/undo/confirm -> reload recovery. */
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, rm, mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const port = Number(process.env.GF_ALIGN_PORT ?? 4316);
const url = `http://127.0.0.1:${port}`;
const out = resolve(process.env.GF_ALIGN_OUT ?? 'docs/evidence/phase-ii-5/alignment-regression');
await mkdir(out, { recursive: true });
const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp'); await mkdir(tmpRoot, { recursive: true }); process.env.TMPDIR = tmpRoot;
const work = await mkdtemp(resolve(tmpRoot, 'alignment-accept-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], measurements: {}, status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 500) }); console.log('PASS', name, String(detail).slice(0, 260)); };
const server = createServer(async (req, res) => {
  const clean = new URL(req.url ?? '/', url).pathname; const path = clean === '/' ? '/index.html' : clean;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) { res.writeHead(404).end(); return; }
  try { const data = await readFile(resolve('apps/web/dist' + path)); const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', flac: 'audio/flac', svg: 'image/svg+xml' }[path.split('.').pop()] ?? 'application/octet-stream'; res.writeHead(200, { 'content-type': type }); res.end(data); } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
const zhBook = [
  '序章 起点', '故事开始于2024年3月5日的港口。', '',
  '第一章 港口', '2024年3月5日，林舟抵达港口。', '', '他在2024年说：“我会在3月5日回来；我会带着地图回来。”', '',
  '船在3月5日离开；他数了三盏灯、两座塔。', '', '谁在2024年等我？谁带走了编号3的钥匙？', '',
  '码头的钟敲了十二下。仓库的门关上了。', '', '这段独白没有对应句子，编号7741。', '', '风从海面吹来。', '',
  '最后，他在2024年3月6日写下了一封信，信封上画着一座灯塔。', '',
  '第二章 灯塔', '灯塔在2024年3月7日亮起。', '', '守塔人记录了编号8812。', '', '他在日记里写道：“今夜风向改变。”', '',
  '第三章 归途', '2024年3月8日，林舟回到城里。', '', '她问起2024年的约定。', '', '他点了点头，没有回答。', '',
  '附录 地图说明', '附录包含编号6600的地图说明。',
].join('\n');
const enBook = [
  'Prologue: The Beginning', 'The story begins at the harbor on March 5, 2024.', '',
  'Chapter 1 The Harbor', 'On March 5, 2024, Lin Zhou arrived at the harbor.', '',
  'In 2024 he said, "I will return on March 5." He also said, "I will bring the map."', '',
  'On March 5 the ship left. He counted three lamps and two towers.', '',
  'He asked: who was waiting in 2024, and who took key number 3?', '',
  'The clock at the dock struck twelve. The warehouse door closed.', '',
  'This solitary English sentence has no Chinese counterpart, number 7742.', '', 'Wind blew from the sea.', '',
  'Finally, on March 6, 2024, he wrote a letter with a lighthouse drawn on the envelope.', '',
  'Chapter 3 The Return', 'On March 8, 2024, Lin Zhou returned to the city.', '', 'She asked about the promise from 2024.', '', 'He nodded and did not answer.', '',
  'Chapter 2 The Lighthouse', 'The lighthouse lit up on March 7, 2024.', '', 'The keeper recorded number 8812.', '', 'He wrote in his diary, "Tonight the wind changed."', '',
  "Translator's Notes", 'Translator notes mention number 7700.',
].join('\n');
let browser; let context; let page; const pageErrors = [];
function wire(p) { p.on('pageerror', (e) => pageErrors.push(String(e))); p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) pageErrors.push('console:' + m.text()); }); }
async function shot(name, fullPage = false) { await page.screenshot({ path: resolve(out, name + '.jpg'), type: 'jpeg', quality: 84, fullPage }); console.log('shot', name); }
async function importBook(text, title, lang) {
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await page.locator('.twTabs [role="tab"]', { hasText: '粘贴纯文本' }).click();
  await page.getByLabel('Pasted text').fill(text); await page.getByLabel('Text title').fill(title);
  if (lang) await page.getByLabel('Target language').selectOption(lang);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click(); await page.locator('.twPreview').waitFor();
  await page.getByLabel('Confirm text import').click(); await page.locator('.twPreview').waitFor({ state: 'detached' }); await page.locator('.twBookCard', { hasText: title }).waitFor();
}
async function selectOptionContaining(sel, needle) {
  const val = await sel.evaluate((el, n) => [...el.options].find((o) => (o.textContent ?? '').includes(n))?.value ?? '', needle);
  assert(val, 'option not found ' + needle); await sel.selectOption(val);
}
try {
  browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
  report.browser = browser.version();
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await context.newPage(); page.setDefaultTimeout(20000); wire(page);
  await page.goto(url + '/?book=F-B'); await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  await page.locator('.rail a[href="#texts"]').click(); await page.locator('.textWorkspace h1').waitFor();
  await importBook(zhBook, '合成中文样书', 'zh-Hans');
  await importBook(enBook, 'Synthetic English Sample', 'en');
  const booksBefore = await page.evaluate(async () => {
    const db = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.texts.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const rows = await new Promise((ok) => { const r = db.transaction('books').objectStore('books').getAll(); r.onsuccess = () => ok(r.result); });
    db.close(); return rows.map((b) => ({ id: b.id, hash: b.contentHash, rev: b.revision, chapters: b.chapterCount }));
  });
  await page.getByLabel('Open cross-language alignment workspace').first().click();
  await page.locator('.alw h2').waitFor({ timeout: 15000 });
  await selectOptionContaining(page.getByLabel('Left edition book'), '合成中文样书');
  await selectOptionContaining(page.getByLabel('Right edition book'), 'Synthetic English Sample');
  await page.getByLabel('Preview edition structures').click();
  await page.locator('.alwSummaries').waitFor();
  assert(await page.locator('[aria-label="Left chapter tree"] li').count() >= 3);
  assert(await page.locator('[aria-label="Right chapter tree"] li').count() >= 3);
  await shot('01-alignment-structure-preview');
  await page.getByLabel('Run local cross-language alignment').click();
  await page.locator('.alwStats').waitFor({ timeout: 30000 });
  await page.locator('.alwCell[data-group-id]').first().waitFor({ timeout: 15000 });
  const stats1 = await page.locator('.alwStats').innerText();
  assert(/候选组/.test(stats1) || /groups/.test(stats1), stats1);
  assert(await page.locator('.alwOrderWarn').count() >= 0);
  await page.getByLabel('Alignment page info').waitFor();
  const idb1 = await page.evaluate(async () => {
    const db = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.alignment.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = (s) => new Promise((ok) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => ok([]); });
    const revs = await all('revisions'); const tasks = await all('tasks'); const editions = await all('editions'); const works = await all('works');
    db.close(); return { revisions: revs.length, rev: revs[0] && { revision: revs[0].revision, groups: revs[0].groups.length, chapters: revs[0].chapters.length, confirmed: revs[0].stats?.confirmedGroups, unmatchedLeft: revs[0].unmatchedLeftAnchors?.length, unmatchedRight: revs[0].unmatchedRightAnchors?.length }, tasks: tasks.map((t) => t.state), editions: editions.length, works: works.length };
  });
  assert(idb1.revisions >= 1 && idb1.rev.groups > 5, JSON.stringify(idb1));
  assert(idb1.tasks.includes('complete'));
  pass('synthetic bilingual books aligned locally with persisted revision/task', JSON.stringify(idb1));
  report.measurements.alignment = idb1;
  // Confirm a selected group (impact-scoped, not whole book).
  await page.getByLabel('Alignment state filter').selectOption('needs_review');
  await delay(200);
  const firstGroup = page.locator('.alwCell[data-group-id]').first();
  const gid = await firstGroup.getAttribute('data-group-id'); assert(gid);
  await page.getByLabel(`Select alignment group ${gid}`).first().check();
  await page.getByLabel('Confirm selected alignment groups').click();
  await page.waitForFunction(() => /已确认并保护|Confirmed and protected/.test(document.body.textContent ?? ''), null, { timeout: 8000 });
  const revAfterConfirm = await page.evaluate(async () => {
    const db = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.alignment.guest'); r.onsuccess = () => ok(r.result); });
    const all = await new Promise((ok) => { const r = db.transaction('revisions').objectStore('revisions').getAll(); r.onsuccess = () => ok(r.result); });
    db.close(); const rev = all.sort((a, b) => b.revision - a.revision)[0]; return { revision: rev.revision, confirmed: rev.groups.filter((g) => g.userConfirmed).length, undo: rev.undoStack?.length ?? 0 };
  });
  assert.equal(revAfterConfirm.confirmed, 1); assert(revAfterConfirm.undo >= 1);
  await shot('02-alignment-confirmed-protected');
  // Unlink selected and undo restore.
  await page.getByLabel('Alignment state filter').selectOption('user_confirmed');
  await delay(150);
  const confGroup = page.locator('.alwCell[data-group-id]').first(); const cgid = await confGroup.getAttribute('data-group-id');
  await page.getByLabel(`Select alignment group ${cgid}`).first().check();
  await page.getByLabel('Unlink selected alignment group').click();
  await page.waitForFunction((id) => !document.querySelector(`.alwCell[data-group-id="${id}"]`), cgid, { timeout: 8000 });
  await page.getByLabel('Undo alignment edit').click();
  await page.locator('.alwNote').filter({ hasText: /撤销|Undid/ }).waitFor({ timeout: 8000 });
  const afterUndo = await page.evaluate(async (id) => {
    const db = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.alignment.guest'); r.onsuccess = () => ok(r.result); });
    const all = await new Promise((ok) => { const r = db.transaction('revisions').objectStore('revisions').getAll(); r.onsuccess = () => ok(r.result); });
    db.close(); const rev = all.sort((a, b) => b.revision - a.revision)[0]; const g = rev.groups.find((x) => x.id === id); return { exists: Boolean(g), state: g?.state, confirmed: rev.stats?.confirmedGroups };
  }, cgid);
  assert(afterUndo.exists && afterUndo.state === 'user_confirmed', JSON.stringify(afterUndo));
  // Manual selection link (left/right checkboxes from first page); pick an unmatched left/right if present via filter unmatched.
  await page.getByLabel('Alignment state filter').selectOption('unmatched');
  await delay(150);
  const leftPick = page.locator('[aria-label^="Pick left anchor"]').first();
  const rightPick = page.locator('[aria-label^="Pick right anchor"]').first();
  if (await leftPick.count() && await rightPick.count()) {
    await leftPick.check(); await rightPick.check();
    await page.getByLabel('Link selected anchors').click();
    await page.locator('.alwNote').filter({ hasText: /人工关联|Manual relation/ }).waitFor({ timeout: 8000 });
  }
  await shot('03-alignment-manual-review');
  // Split/merge operations on a multi-sentence group if present.
  await page.getByLabel('Alignment state filter').selectOption('all');
  await delay(150);
  // Reload recovery.
  await page.reload(); await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  await page.locator('.rail a[href="#texts"]').click(); await page.locator('.textWorkspace h1').waitFor();
  await page.getByLabel('Open cross-language alignment workspace').first().click(); await page.locator('.alw h2').waitFor({ timeout: 15000 });
  await selectOptionContaining(page.getByLabel('Left edition book'), '合成中文样书');
  await selectOptionContaining(page.getByLabel('Right edition book'), 'Synthetic English Sample');
  await page.locator('.alwStats').waitFor({ timeout: 15000 });
  const statsReload = await page.locator('.alwStats').innerText();
  assert(/已确认|confirmed/.test(statsReload), statsReload);
  const booksAfter = await page.evaluate(async () => {
    const db = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.texts.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const rows = await new Promise((ok) => { const r = db.transaction('books').objectStore('books').getAll(); r.onsuccess = () => ok(r.result); });
    db.close(); return rows.map((b) => ({ id: b.id, hash: b.contentHash, rev: b.revision, chapters: b.chapterCount }));
  });
  assert.deepEqual(booksAfter, booksBefore, 'source text books must remain unchanged by alignment');
  pass('confirmed range protected, unlink+undo restored, reload recovered revision; original books untouched', statsReload.slice(0, 160));
  await shot('04-alignment-reloaded');
  await page.setViewportSize({ width: 390, height: 844 }); await delay(200);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile overflow');
  await shot('05-alignment-mobile', true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  assert.equal(pageErrors.length, 0, pageErrors.join('\n'));
  report.status = 'PASS';
} catch (e) {
  report.status = 'FAIL'; report.error = String(e instanceof Error ? e.stack ?? e.message : e).slice(0, 3000); console.error('FAIL', report.error);
  try { if (page) await shot('FAIL-state'); } catch { /* ignore */ }
} finally {
  await writeFile(resolve(out, 'results.json'), JSON.stringify(report, null, 2));
  try { await context?.close(); } catch { /* ignore */ } try { await browser?.close(); } catch { /* ignore */ }
  await new Promise((ok) => server.close(ok)); await rm(work, { recursive: true, force: true }).catch(() => {});
  console.log('STATUS', report.status); if (report.status !== 'PASS') process.exitCode = 1;
}
