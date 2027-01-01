import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const port = 4306, url = `http://127.0.0.1:${port}`, out = resolve('docs/evidence/phase-ii-v');
await mkdir(out, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-v-backup-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], corruptCases: [], status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 240)); };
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
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
const page = await context.newPage();
page.on('dialog', (d) => d.accept());
page.on('pageerror', (e) => console.log('pageerror', e.message));
page.setDefaultTimeout(30000);
async function wire(p) { p.on('dialog', (d) => d.accept()); p.on('pageerror', (e) => console.log('pageerror', e.message)); p.setDefaultTimeout(30000); }
async function openLibrary(p = page) {
  if (!p.url().startsWith(url)) await p.goto(url + '/?book=F-B');
  await p.locator('button.play').first().waitFor({ timeout: 15000 });
  if (!(await p.locator('.textWorkspace h1').count())) { await p.locator('.rail a[href="#texts"]').click(); await p.locator('.textWorkspace h1').waitFor(); }
}
async function closePreview(p = page) {
  const cancel = p.getByRole('button', { name: '取消预览', exact: true });
  if (await cancel.count()) { await cancel.click(); await p.locator('.twPreview').waitFor({ state: 'detached' }).catch(() => {}); }
}
async function pasteBook(title, text, p = page) {
  await p.getByRole('button', { name: /导入书籍/ }).click();
  await p.locator('.twTabs [role="tab"]', { hasText: '粘贴纯文本' }).click();
  await p.getByLabel('Pasted text').fill(text);
  await p.getByLabel('Text title').fill(title);
  await p.getByRole('button', { name: '解析并预览', exact: true }).click();
  await p.locator('.twPreview').waitFor({ timeout: 20000 });
  await p.getByLabel('Confirm text import').click();
  await p.locator('.twPreview').waitFor({ state: 'detached', timeout: 20000 });
  await p.locator('.twBookCard').filter({ hasText: title }).waitFor({ timeout: 20000 });
}
async function readIdb(p = page) {
  return p.evaluate(async () => {
    const db = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.texts.guest', 1); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = (s) => new Promise((ok) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const books = await all('books'), chapters = await all('chapters'), originals = await all('originals'), positions = await all('positions');
    const origKeys = await new Promise((ok) => { const r = db.transaction('originals').objectStore('originals').getAllKeys(); r.onsuccess = () => ok(r.result); });
    db.close();
    const intactId = books.find((b) => b.title === 'Intact Existing')?.id;
    const intactOriginals = origKeys.map((k, i) => ({ key: String(k), value: originals[i] })).filter((x) => intactId && x.key.startsWith(intactId + '|')).map((x) => x.value);
    return {
      bookCount: books.length, chapterCount: chapters.length, originalCount: originals.length, positionCount: positions.length,
      books: books.map((b) => ({ id: b.id, title: b.title, revision: b.revision, contentHash: b.contentHash, sourceIntegrity: b.sourceIntegrity, alignment: b.alignment, chapterCount: b.chapterCount })),
      intactHash: JSON.stringify({ chapters: chapters.filter((c) => c.bookId === intactId), originals: intactOriginals }),
    };
  });
}
async function importBackupFile(path, p = page) {
  await p.getByLabel('Import text backup').setInputFiles(path);
  await delay(700);
}
async function waitBackupError(p = page) {
  await p.locator('.twError').waitFor({ timeout: 8000 });
  return await p.locator('.twError').innerText();
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  await openLibrary();
  await pasteBook('Intact Existing', '第一章 保持完好\n这是不能被并发导入或损坏备份破坏的原有书籍。\n第二章 继续\n原有内容保持不变。');
  const intactBefore = await readIdb();
  assert.equal(intactBefore.bookCount, 1);
  // Create a valid backup source book and export it.
  await pasteBook('Backup Source', '第一章 备份源\n用于导出和重复导入的本地书籍。\n第二章 结束\n备份内容完整。');
  const sourceCard = page.locator('.twBookCard').filter({ hasText: 'Backup Source' });
  const dlPromise = page.waitForEvent('download');
  await sourceCard.getByRole('button', { name: '导出备份' }).click();
  const dl = await dlPromise;
  const validPath = resolve(work, 'valid-backup.json');
  await dl.saveAs(validPath);
  const valid = JSON.parse(await readFile(validPath, 'utf8'));
  assert.equal(valid.schemaVersion, 1);
  report.validBackup = { bookId: valid.book.id, chapters: valid.chapters.length, originals: valid.originals.length };

  const corrupt = [
    { name: 'invalid-json', file: 'corrupt-invalid.json', content: '{not valid json', expect: /不是有效 JSON|Invalid JSON/i },
    { name: 'unknown-field', file: 'corrupt-field.json', content: JSON.stringify({ ...valid, evilField: true }), expect: /INVALID|无效|Unknown|未知/i },
    { name: 'duplicate-chapter-id', file: 'corrupt-dup-ch-id.json', content: JSON.stringify({ ...valid, book: { ...valid.book, chapterCount: 2, chapterTitles: [...valid.book.chapterTitles, 'dup'] }, chapters: [valid.chapters[0], { ...valid.chapters[0], index: 1 }] }), expect: /DUPLICATE_CHAPTER_ID|重复|Duplicate/i },
    { name: 'duplicate-chapter-index', file: 'corrupt-dup-ch-index.json', content: JSON.stringify({ ...valid, book: { ...valid.book, chapterCount: 2, chapterTitles: [...valid.book.chapterTitles, 'dup'] }, chapters: [valid.chapters[0], { ...valid.chapters[0], id: 'other-id', index: 0 }] }), expect: /DUPLICATE_CHAPTER_INDEX|重复|Duplicate/i },
    { name: 'missing-original-source', file: 'corrupt-missing-original.json', content: JSON.stringify({ ...valid, originals: valid.originals.slice(0, 1) }), expect: /MISSING_ORIGINAL_SOURCE|缺失|missing/i },
    { name: 'chapter-count-mismatch', file: 'corrupt-count.json', content: JSON.stringify({ ...valid, book: { ...valid.book, chapterCount: 3 } }), expect: /CHAPTER_COUNT_MISMATCH|章节|Count/i },
    { name: 'duplicate-alignment-id', file: 'corrupt-dup-align.json', content: (() => { const v = structuredClone(valid); const ch = v.chapters[0]; const c = ch.targetText.length; ch.alignments = [{ id: 'same', targetStart: 0, targetEnd: c, nativeStart: null, nativeEnd: null, confidence: 'unconfirmed', status: 'pending', source: 'manual' }, { id: 'same', targetStart: 0, targetEnd: c, nativeStart: null, nativeEnd: null, confidence: 'unconfirmed', status: 'pending', source: 'manual' }]; return JSON.stringify(v); })(), expect: /INVALID_ALIGNMENT_ID|对齐|invalid/i },
  ];
  for (const c of corrupt) {
    const p = resolve(work, c.file);
    await writeFile(p, c.content);
    const before = await readIdb();
    await importBackupFile(p);
    let err = '';
    try { err = await waitBackupError(); } catch { err = '(no error text)'; }
    const after = await readIdb();
    assert(c.expect.test(err), `${c.name}: unexpected error "${err}"`);
    assert.equal(after.bookCount, before.bookCount, c.name + ' book count unchanged');
    assert.equal(after.intactHash, before.intactHash, c.name + ' intact existing unchanged');
    report.corruptCases.push({ name: c.name, error: err.slice(0, 180), rejected: true, booksUnchanged: true });
    pass(`V07 corrupt backup rejected: ${c.name}`, `error=${err.slice(0, 120)}`);
    // Clear backup error UI by reloading library state? Error remains until next import; fine.
  }
  // Valid backup reimport twice (duplicate IDs) -> distinct records, original preserved.
  const beforeReimport = await readIdb();
  await importBackupFile(validPath);
  await page.locator('.twNote', { hasText: /备份|backup/i }).waitFor({ timeout: 8000 }).catch(() => {});
  await delay(400);
  await importBackupFile(validPath);
  await delay(600);
  const afterReimport = await readIdb();
  assert.equal(afterReimport.bookCount, beforeReimport.bookCount + 2, 'two reimports create two records');
  const newOnes = afterReimport.books.filter((b) => b.title === 'Backup Source');
  assert(newOnes.length >= 3, 'existing + 2 reimported Backup Source records');
  assert.equal(new Set(newOnes.map((b) => b.id)).size, newOnes.length, 'IDs unique');
  assert.equal(afterReimport.intactHash, beforeReimport.intactHash, 'intact existing preserved');
  pass('V07 duplicate IDs/reimport: valid backup imported twice yields distinct local records without overwrite', `records=${newOnes.length} uniqueIds=${new Set(newOnes.map((b) => b.id)).size}`);
  // Concurrent import from two tabs of the same valid backup.
  const page2 = await context.newPage(); await wire(page2);
  await page2.goto(url + '/?book=F-B#texts'); await page2.locator('.textWorkspace h1').waitFor({ timeout: 15000 });
  const beforeConcurrent = await readIdb();
  await page.getByLabel('Import text backup').setInputFiles(validPath);
  await page2.getByLabel('Import text backup').setInputFiles(validPath);
  await delay(1500);
  const afterConcurrent = await readIdb();
  assert(afterConcurrent.bookCount >= beforeConcurrent.bookCount + 2, `expected +2 books from concurrent import; before=${beforeConcurrent.bookCount} after=${afterConcurrent.bookCount}`);
  assert.equal(afterConcurrent.intactHash, beforeConcurrent.intactHash, 'intact existing unchanged during concurrent import');
  const ids = afterConcurrent.books.map((b) => b.id);
  assert.equal(new Set(ids).size, ids.length, 'all book ids unique after concurrent import');
  report.concurrent = { beforeBooks: beforeConcurrent.bookCount, afterBooks: afterConcurrent.bookCount, uniqueIds: new Set(ids).size, intactPreserved: afterConcurrent.intactHash === beforeConcurrent.intactHash };
  pass('V07 concurrent backup import in two tabs creates distinct records; existing book intact', JSON.stringify(report.concurrent));
  await page2.close();
  // Transaction quota failure during normal text import rolls back atomically; existing intact.
  await closePreview();
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await page.locator('.twTabs [role="tab"]', { hasText: '粘贴纯文本' }).click();
  await page.getByLabel('Pasted text').fill('原子配额测试正文。\n第二章 不应出现');
  await page.getByLabel('Text title').fill('Quota Atomic');
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.twPreview').waitFor();
  const beforeQuota = await readIdb();
  await page.evaluate(() => {
    window.__origPutVF = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'chapters') throw new DOMException('simulated quota', 'QuotaExceededError');
      return window.__origPutVF.call(this, value, key);
    };
  });
  await page.getByLabel('Confirm text import').click();
  await page.locator('.twError').waitFor({ timeout: 8000 });
  const quotaErr = await page.locator('.twError').innerText();
  assert(/存储|QUOTA|space/i.test(quotaErr), quotaErr);
  await page.evaluate(() => { IDBObjectStore.prototype.put = window.__origPutVF; });
  await closePreview();
  const backBtn = page.getByRole('button', { name: /返回文本书库/ });
  if (await backBtn.count()) { await backBtn.first().click(); await page.locator('.twBookCard').first().waitFor({ timeout: 10000 }); }
  const afterQuota = await readIdb();
  assert.equal(afterQuota.bookCount, beforeQuota.bookCount, 'quota rollback book count');
  assert.equal(afterQuota.chapterCount, beforeQuota.chapterCount, 'quota rollback chapter count');
  assert.equal(afterQuota.intactHash, beforeQuota.intactHash, 'quota failure preserves intact existing');
  pass('V07 IndexedDB quota failure during import rolls back atomically; existing intact', `error=${quotaErr.slice(0, 100)} books=${afterQuota.bookCount}`);
  // Explicit transaction AbortError during backup import: no partial records, existing intact.
  const beforeAbort = await readIdb();
  await page.evaluate(() => {
    window.__origPutBA = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'chapters') throw new DOMException('simulated abort', 'AbortError');
      return window.__origPutBA.call(this, value, key);
    };
  });
  await importBackupFile(validPath);
  let abortErr = ''; try { abortErr = await waitBackupError(); } catch { abortErr = '(no error text)'; }
  await page.evaluate(() => { IDBObjectStore.prototype.put = window.__origPutBA; });
  const afterAbort = await readIdb();
  assert.equal(afterAbort.bookCount, beforeAbort.bookCount, 'abort rollback book count');
  assert.equal(afterAbort.chapterCount, beforeAbort.chapterCount, 'abort rollback chapter count');
  assert.equal(afterAbort.originalCount, beforeAbort.originalCount, 'abort rollback original count');
  assert.equal(afterAbort.intactHash, beforeAbort.intactHash, 'abort failure preserves intact existing');
  pass('V07 IndexedDB AbortError during backup import rolls back transaction; existing intact', `error=${String(abortErr).slice(0, 100)}`);
  // Recovery reimport after tx failures succeeds.
  await importBackupFile(validPath);
  await delay(600);
  const afterRecover = await readIdb();
  assert(afterRecover.bookCount === afterAbort.bookCount + 1, 'reimport succeeded after failures');
  assert.equal(afterRecover.intactHash, beforeAbort.intactHash, 'intact existing still unchanged');
  pass('V07 reimport succeeds after quota/abort failures; existing book intact throughout', `books=${afterRecover.bookCount} intactRevision=${afterRecover.books.find((b) => b.title === 'Intact Existing')?.revision}`);
  report.measurements = { corruptCases: report.corruptCases.length, concurrent: report.concurrent, quotaError: quotaErr, abortError: String(abortErr), finalBookCount: afterRecover.bookCount, intactPreserved: afterRecover.intactHash === intactBefore.intactHash };
  report.status = 'PASS';
  await writeFile(resolve(out, 'v-backup-integrity.json'), JSON.stringify(report, null, 2));
  console.log('V-BACKUP PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 2000);
  console.error('V-BACKUP FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'v-backup-integrity.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
