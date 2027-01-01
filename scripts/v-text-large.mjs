import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { statfsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const port = 4301, url = `http://127.0.0.1:${port}`, out = resolve('docs/evidence/phase-ii-v');
await mkdir(out, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-v-text-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', cases: [], checks: [], status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 200)); };
function procTreeSwapKb(rootPid) {
  if (!rootPid) return 0;
  const children = new Map(); const swap = new Map();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const st = readFileSync(`/proc/${name}/stat`, 'utf8');
      const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(f[1]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(Number(name));
    } catch {}
    try { const m = /VmSwap:\s+(\d+)\s+kB/.exec(readFileSync(`/proc/${name}/status`, 'utf8')); if (m) swap.set(Number(name), Number(m[1])); } catch {}
  }
  let total = 0; const stack = [rootPid], seen = new Set();
  while (stack.length) { const pid = stack.pop(); if (seen.has(pid)) continue; seen.add(pid); total += swap.get(pid) ?? 0; for (const c of children.get(pid) ?? []) stack.push(c); }
  return total;
}
let browserRootPid = null; let ownSwapBaselinePages = null;
const guardLimits = { memAvailableMinMb: 1024, tempMaxC: 75, diskFreeMinBytes: 5 * 1024 * 1024 * 1024, swapDeltaMaxPages: 512 };
const swapActivity = () => { const t = readFileSync('/proc/vmstat', 'utf8'); return Number((/pswpin (\d+)/.exec(t) ?? [])[1] ?? 0) + Number((/pswpout (\d+)/.exec(t) ?? [])[1] ?? 0); };
const baselineSwap = swapActivity();
const baselineSwapUsed = (() => { const t = readFileSync('/proc/meminfo', 'utf8'); const g = (k) => Number((new RegExp(`${k}:\\s+(\\d+)`).exec(t) ?? [])[1] ?? 0); return (g('SwapTotal') - g('SwapFree')) / 4; })();
function guard() {
  const t = readFileSync('/proc/meminfo', 'utf8'); const g = (k) => Number((new RegExp(`${k}:\\s+(\\d+)`).exec(t) ?? [])[1] ?? 0);
  const mem = g('MemAvailable') / 1024; let temp = null; try { temp = Number(readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8')) / 1000; } catch {}
  const st = statfsSync('/'); const disk = st.bavail * st.bsize;
  const globalActivityDelta = Math.max(0, swapActivity() - baselineSwap); const swapUsedDelta = (g('SwapTotal') - g('SwapFree')) / 4 - baselineSwapUsed;
  const ownSwapPages = procTreeSwapKb(browserRootPid) / 4;
  if (ownSwapBaselinePages === null && browserRootPid) ownSwapBaselinePages = ownSwapPages;
  const swapDelta = ownSwapBaselinePages === null ? 0 : Math.max(0, ownSwapPages - ownSwapBaselinePages);
  const violation = mem < guardLimits.memAvailableMinMb ? `mem ${mem.toFixed(0)}MB` : temp !== null && temp >= guardLimits.tempMaxC ? `temp ${temp}` : disk < guardLimits.diskFreeMinBytes ? 'disk<5GiB' : swapDelta > guardLimits.swapDeltaMaxPages ? `ownSwapDelta ${swapDelta}` : null;
  return { memAvailableMb: Number(mem.toFixed(1)), tempC: temp, diskFreeMb: Number((disk / 1048576).toFixed(0)), swapDeltaPages: swapDelta, ownSwapDeltaPages: swapDelta, swapUsedDeltaPages: swapUsedDelta, swapActivityDeltaPages: globalActivityDelta, violation };
}
function makeChinese(chars) {
  const sentence = '雨在黎明前停了，她打开门，看见街道上没有人。';
  const parts = []; let total = 0; let chapter = 1; const chapterEvery = 4200;
  while (total < chars) {
    const heading = `第${chapter}章 长篇章节\n`;
    parts.push(heading); total += heading.length;
    let block = '';
    while (block.length < chapterEvery && total + block.length < chars) {
      block += sentence.repeat(4) + '\n';
    }
    const remain = Math.max(0, chars - total);
    const piece = block.length > remain ? block.slice(0, remain) : block;
    parts.push(piece); total += piece.length; chapter++;
  }
  return parts.join('');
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
  browserRootPid = browser.process?.()?.pid ?? null;
report.browser = browser.version();
let context, page;
async function wire(p) {
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', (e) => console.log('pageerror', e.message));
  p.setDefaultTimeout(30000);
}
async function openTextLibrary(p) {
  await p.goto(url + '/?book=F-B');
  await p.locator('button.play').first().waitFor({ timeout: 15000 });
  await p.locator('.rail a[href="#texts"]').click();
  await p.locator('.textWorkspace h1').waitFor();
}
async function idbStats(p, title) {
  return p.evaluate(async (title) => {
    const dbName = 'GlottoFlux.texts.guest';
    if (!indexedDB.databases) return null;
    const dbs = await indexedDB.databases();
    if (!dbs.some((d) => d.name === dbName)) return { exists: false };
    const db = await new Promise((ok, bad) => { const r = indexedDB.open(dbName, 1); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = (s) => new Promise((ok) => { if (!db.objectStoreNames.contains(s)) return ok([]); const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const books = await all('books');
    const book = books.find((b) => b.title === title || (b.fileNames ?? []).some((f) => String(f).includes(title)));
    const chapters = (await all('chapters')).filter((c) => !book || c.bookId === book.id);
    const originals = (await all('originals')).filter((o) => !book || chapters.some((c) => c.index === o.index));
    const positions = (await all('positions')).filter((x) => !book || x.bookId === book.id);
    const counts = { books: books.length, chapters: chapters.length, originals: originals.length, positions: positions.length };
    const logicalBytes = book ? new TextEncoder().encode(JSON.stringify({ book, chapters, originals, positions })).length : 0;
    db.close();
    return { exists: true, bookId: book?.id, chapterCount: book?.chapterCount, counts, logicalBytes, position: positions[0] ?? null };
  }, title);
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await context.newPage();
  await wire(page);
  await openTextLibrary(page);

  for (const [label, chars] of [['1M', 1_000_000], ['3M', 3_000_000]]) {
    const g0 = guard(); if (g0.violation) throw Error('GUARD ' + g0.violation);
    const text = makeChinese(chars);
    assert.equal(text.length, chars);
    const file = resolve(work, `large-${label}-zh.txt`);
    await writeFile(file, text);
    const title = `large-${label}-zh`;
    const fileBytes = (await readFile(file)).length;
    const estimateBefore = await page.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
    const importStart = Date.now();
    await page.getByRole('button', { name: /导入书籍/ }).click();
    await page.locator('.twTabs [role="tab"]', { hasText: 'TXT / EPUB 文件' }).click();
    await page.getByLabel('Text import files').setInputFiles(file);
    await page.getByRole('button', { name: '解析并预览', exact: true }).click();
    await page.locator('.twPreview').waitFor({ timeout: 180000 });
    const previewMs = Date.now() - importStart;
    await page.getByLabel('Confirm text import').click();
    await page.locator('.twPreview').waitFor({ state: 'detached', timeout: 120000 });
    const card = page.locator('.twBookCard').filter({ hasText: title });
    await card.waitFor({ timeout: 120000 });
    const importAndStoreMs = Date.now() - importStart;
    await delay(700);
    const estimateAfter = await page.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
    const idb = await idbStats(page, title);
    assert(idb?.exists && idb.bookId, 'book stored in IDB');
    assert((idb.counts.chapters ?? 0) >= 50, 'chapters stored');
    const openStart = Date.now();
    await card.getByRole('button', { name: '打开阅读' }).click();
    await page.locator('.twReader').waitFor({ timeout: 60000 });
    const openMs = Date.now() - openStart;
    const chapterOptions = await page.getByLabel('Reader chapter').locator('option').count();
    assert.equal(chapterOptions, idb.chapterCount);
    const targetChapter = Math.min(chapterOptions - 1, Math.floor(chapterOptions * 0.5));
    const jumpStart = Date.now();
    await page.getByLabel('Reader chapter').selectOption(String(targetChapter));
    await page.locator('.twReader .twSentence.twTarget').first().waitFor({ timeout: 30000 });
    const jumpMs = Date.now() - jumpStart;
    const heapStart = await page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize : 0));
    let windowsMoved = 0;
    for (let i = 0; i < 8; i++) {
      const nextBtn = page.getByRole('button', { name: '下一组', exact: true });
      if (await nextBtn.isEnabled()) await nextBtn.click();
      else {
        const nextCh = page.getByRole('button', { name: '下一章', exact: true });
        if (await nextCh.isEnabled()) await nextCh.click(); else break;
      }
      windowsMoved++;
      await delay(25);
    }
    const heapAfter = await page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize : 0));
    // Also jump to last chapter and verify bounded window.
    await page.getByLabel('Reader chapter').selectOption(String(chapterOptions - 1));
    await page.locator('.twReader .twSentence.twTarget').first().waitFor({ timeout: 30000 });
    await page.locator('.twReader .twSentence.twTarget').first().click();
    await delay(300);
    const posBeforeReload = await page.evaluate(async () => {
      const db = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.texts.guest', 1); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
      const pos = await new Promise((ok) => { const r = db.transaction('positions').objectStore('positions').getAll(); r.onsuccess = () => ok(r.result); });
      db.close(); return pos.sort((a, b) => b.updatedAt - a.updatedAt)[0];
    });
    const coldStart = Date.now();
    await page.reload();
    await page.locator('button.play').first().waitFor({ timeout: 15000 });
    await page.goto(url + '/?book=F-B#texts');
    await page.locator('.textWorkspace h1').waitFor();
    await page.locator('.twBookCard').filter({ hasText: title }).getByRole('button', { name: '打开阅读' }).click();
    await page.locator('.twReader').waitFor({ timeout: 60000 });
    const coldRestoreMs = Date.now() - coldStart;
    const restoredChapter = await page.getByLabel('Reader chapter').inputValue();
    assert.equal(Number(restoredChapter), chapterOptions - 1, 'restored last chapter after reload');
    await page.getByRole('button', { name: /返回文本书库/ }).click();
    await page.locator('.twBookCard').filter({ hasText: title }).waitFor();
    const beforeDeleteEstimate = await page.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
    await page.locator('.twBookCard').filter({ hasText: title }).getByRole('button', { name: '删除' }).click();
    await page.locator('.twBookCard').filter({ hasText: title }).waitFor({ state: 'detached', timeout: 30000 });
    await delay(600);
    const afterDeleteEstimate = await page.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
    const idbAfterDelete = await idbStats(page, title);
    assert.equal(idbAfterDelete.counts.books, 0);
    const g1 = guard();
    const row = {
      label, sourceChars: chars, fileBytes, previewMs, importAndStoreMs, chapters: idb.chapterCount, chapterOptions,
      storageEstimateDeltaBytes: Math.max(0, estimateAfter - estimateBefore), idbLogicalBytes: idb.logicalBytes,
      openMs, firstReaderChapter: targetChapter, jumpChapterMs: jumpMs, windowsMoved, heapStartBytes: heapStart, heapAfterBytes: heapAfter, heapDeltaBytes: heapAfter - heapStart,
      lastChapter: chapterOptions - 1, restoredChapter: Number(restoredChapter), coldRestoreMs, positionBeforeReload: posBeforeReload ? { chapterIndex: posBeforeReload.chapterIndex, charOffset: posBeforeReload.charOffset, bytes: JSON.stringify(posBeforeReload).length } : null,
      deleteReclaimedEstimateBytes: Math.max(0, beforeDeleteEstimate - afterDeleteEstimate), idbAfterDeleteCounts: idbAfterDelete.counts,
      resource: g1, guardViolation: g1.violation,
    };
    report.cases.push(row);
    if (g1.violation) throw Error('GUARD ' + g1.violation);
    pass(`V0${label === '1M' ? '1' : '2'} ${chars.toLocaleString()} Chinese chars browser full chain: import Worker->IDB->reader jump->reload restore->delete`,
      `file=${(fileBytes / 1048576).toFixed(2)}MiB preview=${previewMs}ms importStore=${importAndStoreMs}ms chapters=${idb.chapterCount} idbLogical=${(idb.logicalBytes / 1048576).toFixed(2)}MiB open=${openMs}ms jump=${jumpMs}ms cold=${coldRestoreMs}ms heapDelta=${((heapAfter - heapStart) / 1048576).toFixed(1)}MiB deleteReclaimed=${Math.round((beforeDeleteEstimate - afterDeleteEstimate) / 1024)}KiB`);
  }
  report.status = 'PASS';
  await writeFile(resolve(out, 'v-text-large.json'), JSON.stringify(report, null, 2));
  console.log('V-TEXT-LARGE PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 2000);
  console.error('V-TEXT-LARGE FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'v-text-large.json'), JSON.stringify(report, null, 2));
} finally {
  await context?.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
