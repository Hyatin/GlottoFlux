import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const port = 4305, url = `http://127.0.0.1:${port}`, out = resolve('docs/evidence/phase-ii-v');
await mkdir(out, { recursive: true });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', pairs: 1100, checks: [], status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 240)); };
const targetBlocks = [], nativeBlocks = [];
for (let i = 0; i < 1100; i++) {
  targetBlocks.push(`Target sentence ${i + 1}: the quiet river moves past the old stone bridge.`);
  nativeBlocks.push(`母语句子${i + 1}：安静的河水经过古老的石桥。`);
}
const bilingualLines = [];
for (let i = 0; i < 1100; i++) { bilingualLines.push(targetBlocks[i], nativeBlocks[i]); }
const bilingualText = bilingualLines.join('\n');
const targetText = targetBlocks.join('\n\n');
const targetOffset = (idx) => {
  let off = 0;
  for (let i = 0; i < idx; i++) off += targetBlocks[i].length + 2;
  return off;
};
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
const page = await context.newPage();
page.on('dialog', (d) => d.accept());
page.on('pageerror', (e) => console.log('pageerror', e.message));
page.setDefaultTimeout(30000);
async function linkStats() {
  return page.evaluate(async () => {
    const db = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.texts.guest', 1); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = (s) => new Promise((ok) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const books = await all('books'), chapters = await all('chapters');
    const book = books.find((b) => b.title === '1100 Pairs Bilingual');
    const ch = chapters.find((c) => c.bookId === book?.id);
    db.close();
    if (!book || !ch) return null;
    const links = ch.alignments ?? [];
    return { bookAlignment: book.alignment, revision: book.revision, chapterCount: book.chapterCount, linkCount: links.length, confirmed: links.filter((l) => l.status === 'confirmed').length, pending: links.filter((l) => l.status === 'pending').length, manual: links.filter((l) => l.source === 'manual').length, targetLen: ch.targetText.length, lastLink: links[links.length - 1] ?? null, IDsConfirmed: links.filter((l) => l.status === 'confirmed').map((l) => l.id).slice(0, 10) };
  });
}
async function locateOffset(offset) {
  await page.getByLabel('Alignment locate offset').fill(String(offset));
  await page.getByRole('button', { name: '定位页', exact: true }).click();
  await delay(250);
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  assert.equal(targetText.length, targetOffset(1099) + targetBlocks[1099].length);
  await page.goto(url + '/?book=F-B');
  await page.locator('button.play').first().waitFor({ timeout: 15000 });
  await page.locator('.rail a[href="#texts"]').click(); await page.locator('.textWorkspace h1').waitFor();
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await page.locator('.twTabs [role="tab"]', { hasText: '已有双语文本' }).click();
  await page.getByLabel('Pasted text').evaluate((el, v) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, bilingualText);
  await delay(200);
  await page.getByLabel('Text title').fill('1100 Pairs Bilingual');
  await page.getByLabel('Target language').selectOption('en');
  await page.getByLabel('Native language').selectOption('zh-Hans');
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.twPreview').waitFor({ timeout: 60000 });
  await page.getByLabel('Confirm text import').click();
  await page.locator('.twPreview').waitFor({ state: 'detached', timeout: 60000 });
  await page.locator('.twBookCard').filter({ hasText: '1100 Pairs Bilingual' }).waitFor({ timeout: 60000 });
  await page.locator('.twBookCard').filter({ hasText: '1100 Pairs Bilingual' }).getByRole('button', { name: '打开阅读' }).click();
  await page.locator('.twReader').waitFor();
  await page.getByRole('button', { name: '高级设置', exact: true }).click();
  await page.locator('.twAlignPanel').waitFor();
  const initial = await linkStats();
  assert(initial && initial.linkCount === 1100, JSON.stringify(initial));
  assert.equal(initial.bookAlignment, 'unconfirmed');
  assert.match(await page.getByLabel('Alignment page info').innerText(), /1–20 \/ 1100/);
  pass('V06 bilingual UI imports 1100 structural alignment pairs with bounded pagination', `links=${initial.linkCount} pageInfo=${await page.getByLabel('Alignment page info').innerText()} chapterCount=${initial.chapterCount}`);
  // Locate & confirm 101st (index 100), 1000th (index 999), last (index 1099).
  const targets = [
    { name: '101st', index: 100, offset: targetOffset(100) },
    { name: '1000th', index: 999, offset: targetOffset(999) },
    { name: 'last', index: 1099, offset: targetOffset(1099) },
  ];
  for (const t of targets) {
    await locateOffset(t.offset);
    const li = page.locator(`.twAlignList li[data-alignment-index="${t.index}"]`);
    await li.waitFor({ timeout: 8000 });
    await li.getByRole('button', { name: '确认', exact: true }).click();
    await delay(220);
  }
  let stats = await linkStats();
  assert.equal(stats.confirmed, 3, JSON.stringify(stats));
  assert.equal(stats.pending, 1097);
  pass('V06 confirm operations at 101st, 1000th and last (1100th) alignments persist via UI', `confirmed=${stats.confirmed} pending=${stats.pending} revision=${stats.revision}`);
  // Relink targeted item around index 500 using bounded sentence windows.
  await locateOffset(targetOffset(500));
  await page.locator('.twAlignList li[data-alignment-index="500"]').waitFor();
  const beforeRelink = await linkStats();
  await page.getByRole('button', { name: '重新关联所选', exact: true }).click();
  await delay(300);
  stats = await linkStats();
  assert(stats.manual >= 1, 'manual relink persisted: ' + JSON.stringify(stats));
  assert(stats.linkCount === 1100, 'relink replaced overlapping target link: ' + JSON.stringify(stats));
  pass('V06 relink selected bounded-window sentences persists manual alignment', `before=${beforeRelink.linkCount} after=${stats.linkCount} manual=${stats.manual} confirmed=${stats.confirmed}`);
  // Localized chapter edit append (does not overlap existing alignments) preserves confirmed links.
  await page.getByRole('button', { name: '编辑本章文本', exact: true }).click();
  const original = await page.getByLabel('Chapter edit text').inputValue();
  const edited = original + '\nAppended manual edit line.';
  await page.getByLabel('Chapter edit text').evaluate((el, v) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, edited);
  await delay(250);
  await page.getByRole('button', { name: '保存修订', exact: true }).click();
  await delay(700);
  const afterEdit = await linkStats();
  assert(afterEdit.confirmed === 3, 'confirmed links preserved after non-overlapping edit: ' + JSON.stringify(afterEdit));
  assert(afterEdit.targetLen === original.length + '\nAppended manual edit line.'.length);
  pass('V06 localized edit/save preserves original and non-overlapping confirmations', `links=${afterEdit.linkCount} confirmed=${afterEdit.confirmed} targetLen=${afterEdit.targetLen}`);
  // Refresh/reload and restore alignment UI state.
  await page.reload();
  await page.locator('button.play').first().waitFor({ timeout: 15000 });
  await page.goto(url + '/?book=F-B#texts');
  await page.locator('.textWorkspace h1').waitFor();
  await page.locator('.twBookCard').filter({ hasText: '1100 Pairs Bilingual' }).getByRole('button', { name: '打开阅读' }).click();
  await page.locator('.twReader').waitFor();
  await page.getByRole('button', { name: '高级设置', exact: true }).click();
  await page.locator('.twAlignPanel').waitFor();
  const afterRefresh = await linkStats();
  assert.equal(afterRefresh.confirmed, 3);
  await locateOffset(targetOffset(100));
  await page.locator('.twAlignList li[data-alignment-index="100"]').waitFor();
  const firstText = await page.locator('.twAlignList li[data-alignment-index="100"]').innerText();
  assert(firstText.includes('confirmed'), '101st restored confirmed: ' + firstText.slice(0, 120));
  await locateOffset(targetOffset(1099));
  const lastText = await page.locator('.twAlignList li[data-alignment-index="1099"]').innerText();
  assert(lastText.includes('confirmed'), 'last restored confirmed: ' + lastText.slice(0, 120));
  pass('V06 refresh/reload restores 1100 alignments with targeted confirmations intact', `confirmed=${afterRefresh.confirmed} manual=${afterRefresh.manual} revision=${afterRefresh.revision}`);
  // Bulk confirm all 1100 via UI, then refresh and verify all confirmed.
  await page.getByRole('button', { name: '确认全部对齐', exact: true }).click();
  await delay(700);
  const allConfirmed = await linkStats();
  assert.equal(allConfirmed.confirmed, 1100, JSON.stringify(allConfirmed));
  assert.equal(allConfirmed.bookAlignment, 'confirmed');
  await page.reload();
  await page.locator('button.play').first().waitFor({ timeout: 15000 });
  await page.goto(url + '/?book=F-B#texts');
  await page.locator('.textWorkspace h1').waitFor();
  await page.locator('.twBookCard').filter({ hasText: '1100 Pairs Bilingual' }).getByRole('button', { name: '打开阅读' }).click();
  await page.locator('.twReader').waitFor();
  await page.getByRole('button', { name: '高级设置', exact: true }).click();
  await page.locator('.twAlignPanel').waitFor();
  const finalStats = await linkStats();
  assert.equal(finalStats.confirmed, 1100);
  assert.equal(finalStats.bookAlignment, 'confirmed');
  const finalCard = await page.getByRole('button', { name: /返回文本书库/ }).click().then(() => page.locator('.twBookCard').filter({ hasText: '1100 Pairs Bilingual' }).innerText());
  assert(finalCard.includes('已确认') || finalCard.includes('confirmed'));
  pass('V06 confirm-all over 1100 alignments persists across refresh and restores confirmed state', `confirmed=${finalStats.confirmed} alignment=${finalStats.bookAlignment} links=${finalStats.linkCount}`);
  report.measurements = { pairs: 1100, initialLinks: initial.linkCount, targetedConfirmations: 3, relinkManual: afterRefresh.manual, finalLinks: finalStats.linkCount, finalConfirmed: finalStats.confirmed, finalBookAlignment: finalStats.bookAlignment, revision: finalStats.revision, targetTextChars: finalStats.targetLen, cardText: finalCard.slice(0, 120) };
  report.status = 'PASS';
  await writeFile(resolve(out, 'v-text-align-1100.json'), JSON.stringify(report, null, 2));
  console.log('V-TEXT-ALIGN PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 2000);
  console.error('V-TEXT-ALIGN FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'v-text-align-1100.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
}
