#!/usr/bin/env node
/**
 * Phase II-4-R2 real Chromium acceptance:
 * R4-01 repeated logical references over the same physical media range (missing_only must not treat second reference covered)
 * R4-02 document order stable across local re-recognition + reload (not task-local chunk/segment order)
 * R4-03 protected confirmed segments keep positions, conflicting candidates excluded/blocked, multi-segment apply + undo restore exact order
 * Uses the isolated loopback mock ASR provider (simulated provider; not real speech recognition).
 */
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const port = Number(process.env.GF_R4_PORT ?? 4312);
const url = `http://127.0.0.1:${port}`;
const out = resolve(process.env.GF_R4_OUT ?? 'docs/evidence/phase-ii-5/r4-browser');
await mkdir(out, { recursive: true });
const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp');
await mkdir(tmpRoot, { recursive: true });
process.env.TMPDIR = tmpRoot;
const work = await mkdtemp(resolve(tmpRoot, 'r4-accept-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', mockCalls: [], checks: [], measurements: {}, status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 600) }); console.log('PASS', name, String(detail).slice(0, 280)); };

function wav16k(seconds) {
  const sr = 16000, samples = Math.round(seconds * sr), dataSize = samples * 2;
  const b = Buffer.alloc(44 + dataSize);
  b.write('RIFF', 0); b.writeUInt32LE(36 + dataSize, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / sr) * 8000), 44 + i * 2);
  return b;
}

// Isolated loopback mock ASR provider; deterministic by duration/span; counts each real call.
const mock = createServer((req, res) => {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type,accept', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'cache-control': 'no-store' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, engine: 'r4-mock-asr', capabilities: ['asr'], models: ['whisper-tiny'], languages: ['en', 'zh-Hans'], modelName: 'whisper-tiny', localOnly: true }));
  }
  if (req.method === 'POST' && req.url === '/transcribe') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const range = body.range || { startMs: 0, endMs: 0 };
        const span = Math.max(0, Math.round(range.endMs - range.startMs));
        const callIndex = report.mockCalls.length + 1;
        report.mockCalls.push({ callIndex, span, startMs: range.startMs, endMs: range.endMs });
        let segments;
        if (span === 3000) {
          segments = [{ startMs: 0, endMs: 3000, text: callIndex === 1 ? '第一逻辑引用原文' : `本地重识别新文本-${callIndex}` }];
        } else if (span === 9000) {
          const re = report.mockCalls.filter((c) => c.span === 9000).length >= 2;
          segments = [
            { startMs: 0, endMs: 3000, text: re ? `新候选一-${callIndex}` : '保护段一' },
            { startMs: 3000, endMs: 6000, text: re ? `新候选二-${callIndex}` : '待替换段二' },
            { startMs: 6000, endMs: 9000, text: re ? `新候选三-${callIndex}` : '保护段三' },
          ];
        } else {
          segments = [{ startMs: 0, endMs: Math.max(100, span - 20), text: `范围文本-${callIndex}` }];
        }
        const transcript = segments.map((s) => s.text).join(' ');
        res.writeHead(200, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, engine: 'r4-mock-asr', transcript, segments, language: body.language || 'zh-Hans', durationMs: span, noSpeech: false }));
      } catch (e) {
        res.writeHead(500, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'MOCK_ERROR', message: String(e?.message ?? e) } }));
      }
    });
    return;
  }
  res.writeHead(404, cors); res.end();
});
await new Promise((ok) => mock.listen(18765, '127.0.0.1', ok));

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

let browser; let context; let page; const pageErrors = [];
function wire(p) {
  p.on('pageerror', (e) => pageErrors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) pageErrors.push('console:' + m.text()); });
}
async function shot(name, fullPage = false) {
  await page.screenshot({ path: resolve(out, name + '.jpg'), type: 'jpeg', quality: 84, fullPage });
  console.log('shot', name);
}
async function openAudioWorkspace(p = page) {
  if (!p.url().startsWith(url)) await p.goto(url + '/?book=F-B');
  await p.locator('.rail a[href="#audio"]').click().catch(async () => { await p.goto(url + '/?book=F-B#audio'); });
  await p.locator('.audioWorkspace h1').waitFor({ timeout: 15000 });
  await delay(200);
}
async function importAudio(file, title, p = page) {
  if (!(await p.getByRole('button', { name: /导入音频|Import audio/ }).count())) {
    await p.getByRole('button', { name: /返回音频书库|Back to audio library/ }).click().catch(() => {});
    await p.locator('.audioWorkspace h1').waitFor({ timeout: 10000 }); await delay(200);
  }
  await p.getByRole('button', { name: /导入音频|Import audio/ }).click();
  await p.getByLabel('Audio import files').setInputFiles(file);
  await p.getByRole('button', { name: /解析并预览|Parse/ }).click();
  await p.locator('.awPreview').waitFor({ timeout: 30000 });
  await p.getByLabel('Audio title').fill(title);
  await p.getByLabel('Confirm audio import').click();
  await p.locator('.awBookCard').filter({ hasText: title }).waitFor({ timeout: 60000 });
}
async function openBook(title, p = page) {
  if (!(await p.locator('.awBookCard').filter({ hasText: title }).count())) {
    await p.getByRole('button', { name: /返回音频书库|Back to audio library/ }).click().catch(() => {});
    await delay(250);
  }
  const card = p.locator('.awBookCard').filter({ hasText: title });
  await card.waitFor({ timeout: 15000 });
  await card.getByRole('button', { name: /打开收听|Open/ }).click();
  await p.locator('.awPlayer').waitFor({ timeout: 15000 });
  await p.locator('.awTranscription').waitFor({ timeout: 15000 });
  await delay(300);
}
async function selectAsrService(p = page) {
  const sel = p.getByLabel('ASR service select');
  await p.waitForFunction(() => document.querySelectorAll('[aria-label="ASR service select"] option').length > 1, null, { timeout: 15000 });
  const val = await sel.locator('option').evaluateAll((opts) => opts.find((o) => o.value)?.value ?? '');
  assert(val, 'no ASR service option');
  await sel.selectOption(val);
  await delay(150);
}
async function asrDb(p = page) {
  return p.evaluate(async () => {
    const name = 'GlottoFlux.asr.guest';
    const db = await new Promise((ok, bad) => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = (s) => new Promise((ok) => { if (!db.objectStoreNames.contains(s)) return ok([]); const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => ok([]); });
    const metas = await all('taskSummaries'); const chunkRows = await all('taskChunks');
    const tasks = metas.map((rec) => ({ ...rec.task, chunks: chunkRows.filter((r) => r.taskId === rec.task.id).map((r) => r.chunk) }));
    const tmetas = await all('transcriptMetas'); const segRows = await all('transcriptSegments'); const origRows = await all('transcriptOriginal'); const undoRows = await all('transcriptUndo');
    const anchor = (s) => [...(s.media ?? [])].sort((x, y) => (x.chapterOrder ?? -1) - (y.chapterOrder ?? -1) || (x.rangeOccurrence ?? -1) - (y.rangeOccurrence ?? -1) || x.startMs - y.startMs || x.endMs - y.endMs)[0];
    const cmp = (a, b) => { const aa = anchor(a), ba = anchor(b); const av = [a.chapterOrder ?? aa?.chapterOrder ?? -1, a.rangeOccurrence ?? aa?.rangeOccurrence ?? -1, aa?.startMs ?? -1, aa?.endMs ?? -1]; const bv = [b.chapterOrder ?? ba?.chapterOrder ?? -1, b.rangeOccurrence ?? ba?.rangeOccurrence ?? -1, ba?.startMs ?? -1, ba?.endMs ?? -1]; for (let i = 0; i < 4; i++) if (av[i] !== bv[i]) return av[i] - bv[i]; return 0; };
    const transcripts = tmetas.map((rec) => {
      const docId = rec.meta.id;
      return {
        ...rec.meta,
        segments: segRows.filter((w) => w.docId === docId).sort((a, b) => cmp(a.segment, b.segment) || a.index - b.index).map((w) => w.segment),
        originalSegments: origRows.filter((w) => w.docId === docId).sort((a, b) => cmp(a.segment, b.segment) || a.index - b.index).map((w) => w.segment),
        undoStack: undoRows.filter((w) => w.docId === docId).sort((a, b) => a.seq - b.seq).map((w) => w.entry),
      };
    });
    db.close();
    return { tasks, transcripts };
  });
}
async function audioBookId(title, p = page) {
  return p.evaluate(async (title) => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = await new Promise((ok) => { const r = d.transaction('books').objectStore('books').getAll(); r.onsuccess = () => ok(r.result); });
    d.close(); return all.find((b) => b.title === title)?.id;
  }, title);
}
async function waitAsr(bookId, pred, timeout = 60000) {
  const start = Date.now(); let last;
  while (Date.now() - start < timeout) {
    const d = await asrDb();
    const tasks = d.tasks.filter((t) => t.bookId === bookId).sort((a, b) => b.updatedAt - a.updatedAt);
    last = { d, task: tasks[0] };
    if (tasks[0] && pred(tasks[0], d)) return last;
    await delay(200);
  }
  throw Error('ASR_WAIT_TIMEOUT state=' + last?.task?.state + ' err=' + last?.task?.errorCode + ' uiErr=' + JSON.stringify(await page.locator('.awError').allInnerTexts().catch(() => [])));
}
async function confirmSegmentRow(index) {
  const row = page.locator('.awTrList li').nth(index);
  await row.getByLabel('Confirm segment').click();
  await delay(300);
}

try {
  browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
  report.browser = browser.version();
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  wire(page);
  await page.goto(url + '/?book=F-B');
  await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  await page.locator('.rail a[href="#services"]').click();
  await page.locator('.servicesPage h1').waitFor();
  await page.getByRole('button', { name: /添加服务|Add service/ }).click();
  await page.locator('.catalogItem').first().waitFor();
  await page.locator('.catalogItem').filter({ hasText: /本机 ASR|Local ASR/ }).first().getByRole('button').click();
  await page.getByRole('button', { name: /保存服务|Save service/ }).click();
  await page.locator('.serviceCard').first().waitFor();

  // ---- R4-01: one physical asset range referenced by two logical chapters ----
  const wav3 = resolve(work, 'three-seconds.wav');
  await writeFile(wav3, wav16k(3));
  await openAudioWorkspace();
  await importAudio(wav3, 'R4 Repeated Reference Book');
  const repeatBookId = await audioBookId('R4 Repeated Reference Book');
  assert(repeatBookId);
  // Duplicate the imported chapter as a second logical chapter referencing the same asset/range.
  const seeded = await page.evaluate(async (bookId) => {
    const db = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const get = (store, key) => new Promise((ok) => { const r = db.transaction(store).objectStore(store).get(key); r.onsuccess = () => ok(r.result); });
    const ch0 = await get('chapters', bookId + '|0');
    const book = await get('books', bookId);
    const ch1 = { ...ch0, id: ch0.id + '-dup', index: 1, title: '第二章（重复引用）', ranges: ch0.ranges.map((r) => ({ ...r, id: (r.id ?? 'r0') + '-dup' })) };
    await new Promise((ok, bad) => {
      const tx = db.transaction(['chapters', 'books'], 'readwrite');
      tx.objectStore('chapters').put(ch1, bookId + '|1');
      tx.objectStore('books').put({ ...book, chapterCount: 2, chapterTitles: [ch0.title, ch1.title], revision: (book.revision ?? 1) + 1, updatedAt: Date.now() }, bookId);
      tx.oncomplete = ok; tx.onerror = () => bad(tx.error);
    });
    db.close();
    return { ch0Id: ch0.id, ch1Id: ch1.id, assets: [ch0.ranges[0].assetId], ranges: [ch0.ranges[0], ch1.ranges[0]] };
  }, repeatBookId);
  assert.equal(seeded.ranges[0].assetId, seeded.ranges[1].assetId);
  await page.reload();
  await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  await openAudioWorkspace();
  await openBook('R4 Repeated Reference Book');
  await selectAsrService();
  await page.getByLabel('ASR scope').selectOption('current_chapter');
  await page.getByLabel('ASR chapter').selectOption('0');
  await page.getByLabel('ASR language').selectOption('zh-Hans');
  await page.getByLabel('Start transcription').click();
  await waitAsr(repeatBookId, (t) => t.state === 'complete');
  let st = await asrDb();
  let tr = st.transcripts.find((x) => x.bookId === repeatBookId);
  assert.deepEqual(tr.segments.map((s) => s.text), ['第一逻辑引用原文']);
  const callsBeforeMissing = report.mockCalls.length;
  const tasksBeforeMissing = st.tasks.length;
  await page.getByLabel('ASR scope').selectOption('missing_only');
  await page.getByLabel('Start transcription').click();
  await waitAsr(repeatBookId, (t, d) => d.tasks.length > tasksBeforeMissing && t.state === 'complete', 30000);
  await delay(300);
  st = await asrDb();
  tr = st.transcripts.find((x) => x.bookId === repeatBookId);
  const missingTask = st.tasks.find((t) => t.selection?.kind === 'missing_only');
  assert(missingTask && missingTask.chunks.length === 1, 'missing_only task must schedule the second logical reference: ' + JSON.stringify(missingTask?.selection));
  assert.equal(report.mockCalls.length, callsBeforeMissing, 'same physical inference may be reused without duplicate provider cost');
  assert.equal(missingTask.chunks[0].attempts, 0);
  assert.equal(tr.segments.length, 2, 'both logical references must exist as distinct transcript segments: ' + JSON.stringify(tr.segments.map((s) => ({ t: s.text, co: s.chapterOrder, ro: s.rangeOccurrence, ch: s.chapterId }))));
  assert.deepEqual(tr.segments.map((s) => s.text), ['第一逻辑引用原文', '第一逻辑引用原文']);
  assert(tr.segments[0].chapterOrder === 0 && tr.segments[1].chapterOrder === 1);
  assert.equal(tr.segments[0].chapterId, seeded.ch0Id);
  assert.equal(tr.segments[1].chapterId, seeded.ch1Id);
  assert.notEqual(tr.segments[0].id, tr.segments[1].id);
  assert(tr.segments[0].rangeOccurrence !== tr.segments[1].rangeOccurrence || tr.segments[0].chapterId !== tr.segments[1].chapterId);
  pass('R4-01 real Chromium: missing_only schedules second logical reference of same physical range with distinct segment/occurrence, reusing inference without duplicate provider call', `segments=${tr.segments.length} chapters=${tr.segments[0].chapterOrder},${tr.segments[1].chapterOrder} occurrences=${tr.segments[0].rangeOccurrence},${tr.segments[1].rangeOccurrence} calls=${callsBeforeMissing}->${report.mockCalls.length} attempts=${missingTask.chunks[0].attempts}`);
  report.measurements.r401 = { assetId: seeded.assets[0], segments: tr.segments.map((s) => ({ id: s.id, text: s.text, chapterOrder: s.chapterOrder, rangeOccurrence: s.rangeOccurrence, chapterId: s.chapterId })), calls: report.mockCalls.length, missingChunkAttempts: missingTask.chunks[0].attempts };

  // ---- R4-02: local re-recognition keeps document order after reload ----
  const beforeRe = report.mockCalls.length;
  await page.getByLabel('ASR scope').selectOption('range');
  await page.getByLabel('ASR chapter').selectOption('1');
  await page.getByLabel('ASR range select').selectOption('0');
  await page.getByLabel('ASR range start ms').fill('0');
  await page.getByLabel('ASR range end ms').fill('3000');
  await page.getByLabel('Re-recognize mode').check();
  await page.getByLabel('Start re-recognition').click();
  await waitAsr(repeatBookId, (t) => t.state === 'complete' && t.purpose === 'rerecognize');
  await page.locator('.awTrCandidate').waitFor({ timeout: 10000 });
  await page.getByLabel('Apply re-recognition replacing unconfirmed').click();
  await delay(400);
  const uiErrAfter = (await page.locator('.awError').allInnerTexts()).join(' | ');
  st = await asrDb(); tr = st.transcripts.find((x) => x.bookId === repeatBookId);
  const newText = `本地重识别新文本-${beforeRe + 1}`;
  assert.deepEqual(tr.segments.map((s) => s.text), ['第一逻辑引用原文', newText], `uiErr=${uiErrAfter}`);
  assert(tr.originalSegments.some((s) => s.text === '第一逻辑引用原文'), 'original snapshot retained');
  await page.reload();
  await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 });
  await openAudioWorkspace();
  await openBook('R4 Repeated Reference Book');
  st = await asrDb(); tr = st.transcripts.find((x) => x.bookId === repeatBookId);
  assert.deepEqual(tr.segments.map((s) => s.text), ['第一逻辑引用原文', newText]);
  const visibleTexts = await page.locator('.awTrList li .awTrText, .awTrList li .awTrTextButton').allInnerTexts();
  assert(visibleTexts[0]?.includes('第一逻辑引用原文') && visibleTexts[1]?.includes(newText), JSON.stringify(visibleTexts));
  pass('R4-02 real Chromium: local re-recognition of repeated physical range preserves long-term document order before/after reload', `order=${tr.segments.map((s) => s.text).join('|')}`);
  report.measurements.r402 = { order: tr.segments.map((s) => ({ text: s.text, chapterOrder: s.chapterOrder, rangeOccurrence: s.rangeOccurrence })), reloadOrderStable: true };

  // ---- R4-03: protected segments, conflict exclusion, non-contiguous apply and exact undo positions ----
  const wav9 = resolve(work, 'nine-seconds.wav');
  await writeFile(wav9, wav16k(9));
  await openAudioWorkspace();
  await importAudio(wav9, 'R4 Protected Book');
  await openBook('R4 Protected Book');
  const protBookId = await audioBookId('R4 Protected Book');
  await selectAsrService();
  await page.getByLabel('ASR scope').selectOption('whole_book');
  await page.getByLabel('ASR language').selectOption('zh-Hans');
  await page.getByLabel('Start transcription').click();
  await waitAsr(protBookId, (t) => t.state === 'complete');
  st = await asrDb(); tr = st.transcripts.find((x) => x.bookId === protBookId);
  assert.deepEqual(tr.segments.map((s) => s.text), ['保护段一', '待替换段二', '保护段三']);
  // Confirm first and last (non-contiguous protected).
  await confirmSegmentRow(0);
  await confirmSegmentRow(2);
  st = await asrDb(); tr = st.transcripts.find((x) => x.bookId === protBookId);
  assert.equal(tr.segments.length, 3);
  const protectedA = tr.segments[0].id, protectedC = tr.segments[2].id;
  assert(tr.segments[0].userConfirmed && tr.segments[2].userConfirmed && !tr.segments[1].userConfirmed, JSON.stringify(tr.segments.map((s) => ({ t: s.text, c: s.userConfirmed }))));
  // Re-recognize full chapter; candidates span protected segments.
  await page.getByLabel('ASR scope').selectOption('range');
  await page.getByLabel('ASR chapter').selectOption('0');
  await page.getByLabel('ASR range select').selectOption('0');
  await page.getByLabel('ASR range start ms').fill('0');
  await page.getByLabel('ASR range end ms').fill('9000');
  await page.getByLabel('Re-recognize mode').check();
  const beforeProtCall = report.mockCalls.length;
  await page.getByLabel('Start re-recognition').click();
  await waitAsr(protBookId, (t) => t.state === 'complete' && t.purpose === 'rerecognize');
  await page.locator('.awTrCandidate').waitFor({ timeout: 10000 });
  const candidateInfo = await page.locator('.awTrCandidate').innerText();
  await page.getByLabel('Apply re-recognition replacing unconfirmed').click();
  await delay(450);
  const protErr = (await page.locator('.awError').allInnerTexts()).join(' | ');
  st = await asrDb(); tr = st.transcripts.find((x) => x.bookId === protBookId);
  const textsAfter = tr.segments.map((s) => s.text);
  const callNo = beforeProtCall + 1;
  assert.equal(tr.segments.length, 3, 'no duplicate added: ' + JSON.stringify(textsAfter) + ' err=' + protErr);
  assert.equal(tr.segments[0].text, '保护段一');
  assert.equal(tr.segments[2].text, '保护段三');
  assert.equal(tr.segments[0].userConfirmed, true);
  assert.equal(tr.segments[2].userConfirmed, true);
  assert.equal(tr.segments[0].id, protectedA);
  assert.equal(tr.segments[2].id, protectedC);
  assert.equal(textsAfter[1], `新候选二-${callNo}`, JSON.stringify({ textsAfter, protErr, candidateInfo }));
  const anchorStarts = tr.segments.map((s) => s.media?.[0]?.startMs ?? -1);
  assert(anchorStarts[0] < anchorStarts[1] && anchorStarts[1] < anchorStarts[2], 'order preserved around protected anchors: ' + JSON.stringify(anchorStarts));
  await page.locator('.awTranscription').scrollIntoViewIfNeeded(); await delay(150);
  await shot('r4-protected-apply');
  // Undo should restore exact original middle segment and positions.
  await page.getByLabel('Undo transcript edit').click();
  await delay(400);
  st = await asrDb(); tr = st.transcripts.find((x) => x.bookId === protBookId);
  assert.deepEqual(tr.segments.map((s) => s.text), ['保护段一', '待替换段二', '保护段三'], JSON.stringify(tr.segments.map((s) => s.text)));
  assert(tr.segments[0].id === protectedA && tr.segments[2].id === protectedC);
  assert(tr.segments[0].userConfirmed && tr.segments[2].userConfirmed);
  await page.setViewportSize({ width: 390, height: 844 }); await delay(200);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile overflow');
  await shot('r4-protected-mobile', true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  pass('R4-03 real Chromium: non-contiguous confirmed segments protected, candidate contains protected skipped, middle applied in place, undo restores exact order', `after=${textsAfter.join('|')} undo=${tr.segments.map((s) => s.text).join('|')}`);
  report.measurements.r403 = { candidateInfo: candidateInfo.slice(0, 300), afterApply: textsAfter, afterUndo: tr.segments.map((s) => s.text), appliedError: protErr };

  // Protected-only candidate conflict blocked without duplication (re-recognize only protected range conflict check via full chapter while middle now unconfirmed? confirm middle too).
  await confirmSegmentRow(1);
  await page.getByLabel('Re-recognize mode').check();
  await page.getByLabel('Start re-recognition').click();
  await waitAsr(protBookId, (t) => t.state === 'complete' && t.purpose === 'rerecognize' && t.updatedAt > (tr.updatedAt ?? 0));
  await page.locator('.awTrCandidate').waitFor({ timeout: 10000 });
  await page.getByLabel('Apply re-recognition replacing unconfirmed').click();
  await delay(400);
  const allProtectedErr = (await page.locator('.awError').allInnerTexts()).join(' | ');
  st = await asrDb(); tr = st.transcripts.find((x) => x.bookId === protBookId);
  assert(tr.segments.length === 3 && tr.segments.every((s) => s.userConfirmed));
  assert.deepEqual(tr.segments.map((s) => s.text), ['保护段一', '待替换段二', '保护段三']);
  pass('R4-03 all-protected candidate blocked without duplicate text or overwrite', `error=${allProtectedErr.slice(0, 120)}`);
  assert.equal(tr.segments.length, 3);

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
  await new Promise((ok) => mock.close(ok));
  await new Promise((ok) => server.close(ok));
  await rm(work, { recursive: true, force: true }).catch(() => {});
  console.log('STATUS', report.status);
  if (report.status !== 'PASS') process.exitCode = 1;
}
