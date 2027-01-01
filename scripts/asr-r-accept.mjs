/**
 * Phase II-4-R real Chromium UI acceptance for ASR-R01/R03/R04:
 * - 12 imported audio sources with random asset IDs: transcript order matches book chapter order.
 * - Manual selected-range re-recognition partial overlap blocks destructive replacement, keeps old segment
 *   and shows candidate; expanded aligned range applies while preserving out-of-scope content.
 * - Explicit re-recognition with same model/range/service does not reuse prior result; isolated local mock
 *   provider call count proves new model calls; discard/apply candidate flows and intent notice.
 */
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { ResourceGuard, DEFAULT_SYSTEM_LIMITS } from './lib/resource-guard.mjs';
import { GuardStopError, evaluatePerfGuard, startIndependentGuardMonitor, guardFailureReport } from './lib/perf-guard.mjs';

const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp');
await mkdir(tmpRoot, { recursive: true });
process.env.TMPDIR = tmpRoot;
const work = await mkdtemp(resolve(tmpRoot, 'asr-r-accept-'));
const profile = await mkdtemp(resolve(tmpRoot, 'asr-r-profile-'));
const out = resolve('docs/evidence/asr/phase-ii-4r'); await mkdir(out, { recursive: true });
const port = 4322, url = `http://127.0.0.1:${port}`;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), exitCode: null, browser: '', mockCalls: [], checks: [], measurements: {}, status: '', resourceGuard: { limits: DEFAULT_SYSTEM_LIMITS, checks: [], violations: [] } };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 600) }); console.log('PASS', name, String(detail).slice(0, 300)); };
const guard = new ResourceGuard();
const guardChecks = [];
let independentGuard;
function guardCheckpoint(label, withDirect = true) {
  const mv = independentGuard?.violation() ?? null;
  if (mv) {
    report.resourceGuard.checks.push({ label, violation: mv, source: 'independent-worker' });
    guardChecks.push({ phase: label, violation: mv });
    throw new GuardStopError(mv, label);
  }
  if (withDirect) {
    const chk = guard.checkSystem(Date.now());
    report.resourceGuard.checks.push({ label, violation: chk.violation, memAvailableMb: chk.memAvailableMb, tempC: chk.tempC, diskFreeMb: chk.diskFreeMb, swapActivityPagesPer2s: chk.swapActivityPagesPer2s, swapActivityWindowMs: chk.swapActivityWindowMs, pageSizeBytes: chk.pageSizeBytes });
    guardChecks.push({ phase: label, violation: chk.violation });
    if (chk.violation) throw new GuardStopError(chk.violation, label);
  } else guardChecks.push({ phase: label, violation: null });
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

function wav16k(seconds) {
  const sr = 16000, samples = Math.round(seconds * sr), dataSize = samples * 2;
  const b = Buffer.alloc(44 + dataSize);
  b.write('RIFF', 0); b.writeUInt32LE(36 + dataSize, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / sr) * 8000), 44 + i * 2);
  return b;
}
function decodeWavInfo(b64) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return { durationMs: 0, sr: 16000, samples: 0 };
  const sr = buf.readUInt32LE(24), dataSize = buf.readUInt32LE(40), samples = Math.floor(dataSize / 2);
  return { durationMs: Math.round(samples * 1000 / sr), sr, samples };
}

// Isolated local mock ASR provider (glottoflux-local-asr loopback protocol); counts every real call.
const mockServer = createServer((req, res) => {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type,accept', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'cache-control': 'no-store' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, engine: 'mock-local-asr', capabilities: ['asr'], models: ['whisper-tiny'], languages: ['en', 'zh'], modelName: 'whisper-tiny', localOnly: true }));
  }
  if (req.method === 'POST' && req.url === '/transcribe') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const info = decodeWavInfo(body.audioBase64 || '');
        const range = body.range || { startMs: 0, endMs: info.durationMs };
        const callIndex = report.mockCalls.length + 1;
        report.mockCalls.push({ callIndex, durationMs: info.durationMs, requestedRange: range, rangeMs: Math.round(range.endMs - range.startMs), language: body.language ?? null });
        let segments, transcript;
        const total = info.durationMs;
        const span = Math.round(range.endMs - range.startMs);
        const sameSpanCalls = report.mockCalls.filter((c) => c.rangeMs === span).length;
        if (span === 10000 || span === 1500 || span === 5000) {
          // R03 10s fixture: mock distinguishes by requested range span (extracted chunk audio duration is the span).
          if (span === 10000) { segments = [{ startMs: 0, endMs: 5000, text: '第一段完整原文' }, { startMs: 5000, endMs: 10000, text: '第二段原文' }]; }
          else if (span === 1500) { segments = [{ startMs: 0, endMs: 1500, text: '局部新候选不应破坏范围外' }]; }
          else if (span === 5000) { segments = [{ startMs: 0, endMs: 5000, text: `扩范围确认候选-${callIndex}` }]; }
          else { segments = [{ startMs: 0, endMs: Math.max(100, span - 50), text: `范围候选-${span}` }]; }
        } else if (span === 12000) {
          // R04 12s fixture: first call is baseline, every explicit re-recognition makes a fresh call/text.
          segments = [{ startMs: 0, endMs: Math.max(100, span - 50), text: sameSpanCalls === 1 ? '主动重新识别前原文' : `主动重新识别新结果-${callIndex}` }];
        } else {
          // R01 12 chapter fixtures: duration encodes chapter number (1000 + 200*i ms).
          const idx = Math.max(0, Math.min(11, Math.round((total - 1000) / 200)));
          segments = [{ startMs: 0, endMs: Math.max(100, total - 20), text: `第${idx + 1}章正文` }];
        }
        transcript = segments.map((s) => s.text).join(' ');
        res.writeHead(200, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, engine: 'mock-local-asr', transcript, segments, language: body.language || 'zh', durationMs: total, noSpeech: false }));
      } catch (e) {
        res.writeHead(500, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'MOCK_ERROR', message: String(e?.message ?? e) } }));
      }
    });
    return;
  }
  res.writeHead(404, cors); res.end();
});
await new Promise((ok) => mockServer.listen(18765, '127.0.0.1', ok));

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
page.on('dialog', (d) => d.accept()); page.on('pageerror', (e) => console.log('pageerror', e.message)); page.setDefaultTimeout(30000);

async function ready() { await page.waitForFunction(() => Boolean(document.querySelector('[aria-label="Account"]')), null, { timeout: 20000 }); }
async function openAudioWorkspace() {
  if (!page.url().startsWith(url)) await page.goto(url + '/?book=F-B');
  await page.locator('.rail a[href="#audio"]').click().catch(async () => { await page.goto(url + '/?book=F-B#audio'); });
  await page.locator('.audioWorkspace h1').waitFor({ timeout: 15000 });
  await delay(250);
}
async function openLibrary() {
  if (!(await page.getByRole('button', { name: /导入音频|Import audio/ }).count())) {
    await page.getByRole('button', { name: /返回音频书库|Back to audio library/ }).click().catch(() => {});
    await page.locator('.audioWorkspace h1').waitFor({ timeout: 10000 });
    await delay(200);
  }
}
async function importFiles(files, title) {
  await openLibrary();
  await page.getByRole('button', { name: /导入音频|Import audio/ }).click();
  await page.getByLabel('Audio import files').setInputFiles(files);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.awPreview').waitFor({ timeout: 30000 });
  await page.getByLabel('Audio title').fill(title);
  await page.getByLabel('Confirm audio import').click();
  await page.locator('.awBookCard').filter({ hasText: title }).waitFor({ timeout: 60000 });
}
async function openBook(title) {
  if (!(await page.locator('.awBookCard').filter({ hasText: title }).count())) {
    await page.getByRole('button', { name: /返回音频书库|Back to audio library/ }).click().catch(() => {});
    await delay(250);
  }
  const card = page.locator('.awBookCard').filter({ hasText: title });
  await card.waitFor({ timeout: 15000 });
  await card.getByRole('button', { name: /打开收听|Open/ }).click();
  await page.locator('.awPlayer').waitFor({ timeout: 15000 }); await page.locator('.awTranscription').waitFor({ timeout: 15000 }); await delay(250);
}
async function selectAsrService() {
  const sel = page.getByLabel('ASR service select');
  await page.waitForFunction(() => document.querySelectorAll('[aria-label="ASR service select"] option').length > 1, null, { timeout: 15000 });
  const val = await sel.locator('option').evaluateAll((opts) => opts.find((o) => o.value)?.value ?? '');
  await sel.selectOption(val); await delay(150);
}
async function asrDb(owner = 'guest') {
  return page.evaluate(async (owner) => {
    const name = 'GlottoFlux.asr.' + (owner || 'guest');
    const dbs = indexedDB.databases ? await indexedDB.databases() : [];
    if (!dbs.some((d) => d.name === name)) return { exists: false, tasks: [], transcripts: [] };
    const db = await new Promise((ok, bad) => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = (s) => new Promise((ok) => { if (!db.objectStoreNames.contains(s)) return ok([]); const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => ok([]); });
    const metas = await all('taskSummaries'); const chunkRows = await all('taskChunks');
    const tasks = metas.map((rec) => ({ ...rec.task, chunks: chunkRows.filter((r) => r.taskId === rec.task.id).map((r) => r.chunk) }));
    const tmetas = await all('transcriptMetas'); const segRows = await all('transcriptSegments'); const origRows = await all('transcriptOriginal'); const undoRows = await all('transcriptUndo');
    const anchor = (s) => [...(s.media ?? [])].sort((x, y) => (x.chapterOrder ?? -1) - (y.chapterOrder ?? -1) || (x.rangeOccurrence ?? -1) - (y.rangeOccurrence ?? -1) || x.startMs - y.startMs || x.endMs - y.endMs)[0];
    const cmp = (a, b) => { const aa = anchor(a), ba = anchor(b); const av = [a.chapterOrder ?? aa?.chapterOrder ?? -1, a.rangeOccurrence ?? aa?.rangeOccurrence ?? -1, aa?.startMs ?? -1, aa?.endMs ?? -1]; const bv = [b.chapterOrder ?? ba?.chapterOrder ?? -1, b.rangeOccurrence ?? ba?.rangeOccurrence ?? -1, ba?.startMs ?? -1, ba?.endMs ?? -1]; for (let i = 0; i < 4; i++) if (av[i] !== bv[i]) return av[i] - bv[i]; return 0; };
    const transcripts = tmetas.map((rec) => {
      const docId = rec.meta.id;
      return { ...rec.meta,
        segments: segRows.filter((w) => w.docId === docId).sort((a, b) => cmp(a.segment, b.segment) || a.index - b.index).map((w) => w.segment),
        originalSegments: origRows.filter((w) => w.docId === docId).sort((a, b) => cmp(a.segment, b.segment) || a.index - b.index).map((w) => w.segment),
        undoStack: undoRows.filter((w) => w.docId === docId).sort((a, b) => a.seq - b.seq).map((w) => w.entry) };
    });
    db.close();
    return { exists: true, tasks, transcripts };
  }, owner);
}
async function waitAsr(bookId, pred, timeout = 60000) {
  const start = Date.now(); let last;
  while (Date.now() - start < timeout) {
    const d = await asrDb();
    const tasks = d.tasks.filter((t) => t.bookId === bookId).sort((a, b) => b.updatedAt - a.updatedAt);
    last = { state: d, task: tasks[0] };
    if (tasks[0] && pred(tasks[0], d)) return last;
    guardCheckpoint('waitAsr', false);
    await delay(150);
  }
  throw Error('ASR_WAIT_TIMEOUT ' + last?.task?.state + ' err=' + last?.task?.errorCode + ' ui=' + JSON.stringify(await page.locator('.awError').allInnerTexts().catch(() => [])));
}
async function audioBookId(title) {
  return page.evaluate(async (title) => {
    const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    const all = await new Promise((ok) => { const r = d.transaction('books').objectStore('books').getAll(); r.onsuccess = () => ok(r.result); });
    d.close(); return all.find((b) => b.title === title)?.id;
  }, title);
}

try {
  independentGuard = await startIndependentGuardMonitor({ intervalMs: 500 });
  guardCheckpoint('start');
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  await page.goto(url + '/?book=F-B'); await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 }); await ready();
  // Configure local ASR preset pointing to isolated local mock on default loopback endpoint.
  await page.locator('.rail a[href="#services"]').click(); await page.locator('.servicesPage').waitFor();
  await page.getByRole('button', { name: /添加服务|Add service/ }).click(); await page.locator('.catalogItem').first().waitFor();
  const presetCard = page.locator('.catalogItem').filter({ hasText: /本机 ASR|Local ASR/ }).first();
  await presetCard.waitFor({ timeout: 8000 }); await presetCard.getByRole('button').click();
  await page.getByRole('button', { name: /保存服务|Save service/ }).click();
  await page.locator('.serviceCard').first().waitFor({ timeout: 10000 });

  // -------------------------------------------------------------------------
  // R01: 12 imported audio sources with random asset IDs; transcript order = chapter order.
  // -------------------------------------------------------------------------
  const files = [];
  for (let i = 0; i < 12; i++) {
    const p = resolve(work, `Chapter_${String(i + 1).padStart(2, '0')}.wav`);
    await writeFile(p, wav16k(1 + i * 0.2)); // 1000..3200ms encodes chapter i+1
    files.push(p);
  }
  await openAudioWorkspace();
  await importFiles(files, 'R01 Order Book');
  await openBook('R01 Order Book');
  const bookId = await audioBookId('R01 Order Book');
  const structural = await page.evaluate(async (bookId) => {
    const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    const get = (s) => new Promise((ok) => { const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const chs = (await get('chapters')).filter((c) => c.bookId === bookId).sort((a, b) => a.index - b.index);
    const assets = (await get('assets')).filter((a) => a.bookId === bookId);
    d.close();
    const orderedAssetIds = chs.flatMap((c) => c.ranges.map((r) => r.assetId));
    const lexSorted = [...orderedAssetIds].sort((a, b) => a.localeCompare(b));
    return { chapterCount: chs.length, orderedAssetIds, distinctIds: new Set(orderedAssetIds).size, lexicalOrderMatches: JSON.stringify(orderedAssetIds) === JSON.stringify(lexSorted), assetCount: assets.length };
  }, bookId);
  assert.equal(structural.chapterCount, 12);
  assert.equal(structural.distinctIds, 12);
  assert.equal(structural.lexicalOrderMatches, false, 'random asset IDs should not happen to be in lexical chapter order');
  await selectAsrService();
  await page.getByLabel('ASR scope').selectOption('whole_book');
  await page.getByLabel('ASR language').selectOption('en');
  await page.getByLabel('Start transcription').click();
  await waitAsr(bookId, (t) => t.state === 'complete', 90000);
  let state = await asrDb();
  let doc = state.transcripts.find((x) => x.bookId === bookId);
  const expectedTexts = Array.from({ length: 12 }, (_, i) => `第${i + 1}章正文`);
  assert.deepEqual(doc.segments.map((s) => s.text), expectedTexts);
  assert.equal(doc.segments.every((s) => s.chapterOrder !== undefined && s.rangeOccurrence !== undefined && s.segmentOrder !== undefined), true);
  pass('R01 real Chromium: 12 random-ID audio sources transcript order exactly matches book chapter order', `chapters=${structural.chapterCount} distinctIds=${structural.distinctIds} lexicalMatch=${structural.lexicalOrderMatches} order=${doc.segments.map((s) => s.text).slice(0, 4).join(',')}...`);
  report.measurements.r01 = { ...structural, transcriptTexts: doc.segments.map((s) => s.text), mockCalls: report.mockCalls.length };
  // Desktop/mobile screenshots of actual transcript workspace.
  await page.setViewportSize({ width: 1440, height: 1000 }); await page.locator('.awTranscription').scrollIntoViewIfNeeded(); await delay(200);
  await page.screenshot({ path: resolve(out, 'desktop-r01-transcript.jpg'), type: 'jpeg', quality: 82 });
  await page.setViewportSize({ width: 390, height: 844 }); await delay(250);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile horizontal overflow');
  await page.screenshot({ path: resolve(out, 'mobile-r01-transcript.jpg'), type: 'jpeg', quality: 82 });
  await page.setViewportSize({ width: 1440, height: 1000 });

  // -------------------------------------------------------------------------
  // R03: manual selected partial-range re-recognition blocks destructive replace, keeps old and candidate; expanded aligned range applies.
  // -------------------------------------------------------------------------
  await openAudioWorkspace();
  const r03File = resolve(work, 'R03_10s.wav'); await writeFile(r03File, wav16k(10));
  await importFiles([r03File], 'R03 Range Book');
  await openBook('R03 Range Book');
  const r03BookId = await audioBookId('R03 Range Book');
  await selectAsrService();
  await page.getByLabel('ASR scope').selectOption('current_chapter');
  await page.getByLabel('ASR language').selectOption('zh-Hans');
  await page.getByLabel('Start transcription').click();
  await waitAsr(r03BookId, (t) => t.state === 'complete', 60000);
  state = await asrDb(); doc = state.transcripts.find((x) => x.bookId === r03BookId);
  assert.deepEqual(doc.segments.map((s) => s.text), ['第一段完整原文', '第二段原文']);
  // Select range manually inside the first old segment [0,5000): [3000,4500].
  await page.getByLabel('ASR scope').selectOption('range');
  await page.getByLabel('ASR range start ms').fill('3000');
  await page.getByLabel('ASR range end ms').fill('4500');
  await page.getByLabel('Re-recognize mode').check();
  const notice = await page.locator('[aria-label="ASR re-recognition intent notice"]').innerText();
  assert(notice.includes('不复用') || notice.includes('no reuse') || notice.includes('no reuse of prior'), notice);
  assert(notice.includes('3000') && notice.includes('4500'), notice);
  const callsBeforePartial = report.mockCalls.length;
  await page.getByLabel('Start re-recognition').click();
  await waitAsr(r03BookId, (t) => t.state === 'complete' && t.purpose === 'rerecognize', 60000);
  const callsAfterPartial = report.mockCalls.length;
  assert.equal(callsAfterPartial, callsBeforePartial + 1);
  await page.locator('.awTrCandidate').waitFor({ timeout: 10000 });
  const candText = await page.locator('.awTrCandidate').innerText();
  assert(candText.includes('部分重叠') || candText.includes('Partial'), candText);
  await page.getByLabel('Apply re-recognition replacing unconfirmed').click(); await delay(250);
  const errText = (await page.locator('.awError').allInnerTexts()).join(' | ');
  assert(errText.includes('部分重叠') && errText.includes('0–5000ms'), errText);
  state = await asrDb(); doc = state.transcripts.find((x) => x.bookId === r03BookId);
  assert.deepEqual(doc.segments.map((s) => s.text), ['第一段完整原文', '第二段原文']);
  await page.locator('.awTranscription').scrollIntoViewIfNeeded(); await delay(150);
  await page.screenshot({ path: resolve(out, 'desktop-r03-partial-blocked.jpg'), type: 'jpeg', quality: 82 });
  pass('R03 real Chromium: manual partial selected range [3000,4500] blocks destructive replacement, preserves full old segments and shows candidate/expanded range hint', `err=${errText} oldSegments=${doc.segments.map((s) => s.text).join('|')} mockDelta=${callsAfterPartial - callsBeforePartial}`);
  // Discard candidate, expand selection to full segment [0,5000] and re-recognize; apply replaces first only.
  await page.getByLabel('Discard re-recognition candidate').click();
  await page.getByLabel('ASR range start ms').fill('0');
  await page.getByLabel('ASR range end ms').fill('5000');
  const callsBeforeExpanded = report.mockCalls.length;
  await page.getByLabel('Start re-recognition').click();
  await waitAsr(r03BookId, (t) => t.state === 'complete' && t.purpose === 'rerecognize', 60000);
  assert.equal(report.mockCalls.length, callsBeforeExpanded + 1, 'forced re-recognition must call provider again');
  await page.locator('.awTrCandidate').waitFor({ timeout: 10000 });
  await page.getByLabel('Apply re-recognition replacing unconfirmed').click(); await delay(350);
  state = await asrDb(); doc = state.transcripts.find((x) => x.bookId === r03BookId);
  assert.equal(doc.segments.length, 2);
  assert(doc.segments[1].text === '第二段原文');
  const uiErrAfterExpand = (await page.locator('.awError').allInnerTexts()).join(' | ');
  assert(/扩范围确认候选/.test(doc.segments[0].text), JSON.stringify({ texts: doc.segments.map((s) => s.text), orig: doc.originalSegments.map((s) => s.text), uiErr: uiErrAfterExpand, calls: report.mockCalls.slice(-4) }));
  assert(doc.originalSegments.some((s) => s.text === '第一段完整原文'), 'original recognized snapshot must be retained');
  pass('R03 real Chromium: expanded aligned range [0,5000] applies candidate, preserves out-of-scope [5000,10000] and original ASR snapshot', `texts=${doc.segments.map((s) => s.text).join('|')} originals=${doc.originalSegments.map((s) => s.text).join('|')}`);
  report.measurements.r03 = { partialBlockedError: errText, finalTexts: doc.segments.map((s) => s.text), originalTexts: doc.originalSegments.map((s) => s.text) };

  // -------------------------------------------------------------------------
  // R04: explicit re-recognition same source/language/service/model/range makes new provider calls (no cache reuse).
  // -------------------------------------------------------------------------
  await openAudioWorkspace();
  const r04File = resolve(work, 'R04_12s.wav'); await writeFile(r04File, wav16k(12));
  await importFiles([r04File], 'R04 Force Book');
  await openBook('R04 Force Book');
  const r04BookId = await audioBookId('R04 Force Book');
  await selectAsrService();
  await page.getByLabel('ASR scope').selectOption('current_chapter');
  await page.getByLabel('ASR language').selectOption('zh-Hans');
  const callsBeforeFirst = report.mockCalls.length;
  await page.getByLabel('Start transcription').click();
  await waitAsr(r04BookId, (t) => t.state === 'complete', 60000);
  assert.equal(report.mockCalls.length, callsBeforeFirst + 1);
  state = await asrDb(); doc = state.transcripts.find((x) => x.bookId === r04BookId);
  const initialText = doc.segments[0].text;
  assert.equal(initialText, '主动重新识别前原文');
  // Same range/language/service/model explicit re-recognition.
  await page.getByLabel('ASR scope').selectOption('range');
  await page.getByLabel('ASR range start ms').fill('0');
  await page.getByLabel('ASR range end ms').fill('12000');
  await page.getByLabel('Re-recognize mode').check();
  const notice2 = await page.locator('[aria-label="ASR re-recognition intent notice"]').innerText();
  assert((notice2.includes('不复用') || notice2.includes('no reuse')) && notice2.includes('12000'), notice2);
  const callsBeforeRe1 = report.mockCalls.length;
  await page.getByLabel('Start re-recognition').click();
  await waitAsr(r04BookId, (t) => t.state === 'complete' && t.purpose === 'rerecognize', 60000);
  const callsAfterRe1 = report.mockCalls.length;
  assert.equal(callsAfterRe1, callsBeforeRe1 + 1, 'forced re-recognition must not reuse cached chunk');
  await page.locator('.awTrCandidate').waitFor({ timeout: 10000 });
  const candidateText = await page.locator('.awTrCandidate').innerText();
  assert(candidateText.includes('主动重新识别新结果'), candidateText);
  // Old transcript unchanged until user applies; discard candidate keeps original.
  state = await asrDb(); doc = state.transcripts.find((x) => x.bookId === r04BookId);
  assert.equal(doc.segments[0].text, initialText);
  await page.getByLabel('Discard re-recognition candidate').click();
  await delay(150);
  state = await asrDb(); doc = state.transcripts.find((x) => x.bookId === r04BookId);
  assert.equal(doc.segments[0].text, initialText);
  // Re-run and apply candidate; old version retained in originalSegments.
  const callsBeforeRe2 = report.mockCalls.length;
  await page.getByLabel('Start re-recognition').click();
  await waitAsr(r04BookId, (t) => t.state === 'complete' && t.purpose === 'rerecognize', 60000);
  assert.equal(report.mockCalls.length, callsBeforeRe2 + 1, 'second forced re-recognition also makes a new call');
  await page.locator('.awTrCandidate').waitFor({ timeout: 10000 });
  await page.getByLabel('Apply re-recognition replacing unconfirmed').click(); await delay(350);
  state = await asrDb(); doc = state.transcripts.find((x) => x.bookId === r04BookId);
  assert(/主动重新识别新结果/.test(doc.segments[0].text));
  assert(doc.originalSegments.some((s) => s.text === initialText), 'old original version retained');
  // Normal resume/continue on a paused/partially complete task must not re-call done windows (existing runner).
  pass('R04 real Chromium: explicit re-recognition same model/service/range makes new isolated-mock provider calls; compare/discard/apply/old-version retained', `initial=${initialText} final=${doc.segments[0].text} calls=${callsBeforeFirst}->${callsAfterRe1}->${report.mockCalls.length} originals=${doc.originalSegments.length}`);
  report.measurements.r04 = { initialText, candidatePreview: candidateText.slice(0, 150), finalText: doc.segments[0].text, mockCallCount: report.mockCalls.length, reRecognizeCalls: [callsAfterRe1 - callsBeforeRe1, report.mockCalls.length - callsBeforeRe2] };

  await sleepMs(800);
  guardCheckpoint('final', true);
  const guardOutcome = evaluatePerfGuard(guardChecks);
  report.resourceGuard.violations = guardOutcome.violations; report.exitCode = guardOutcome.exitCode;
  if (guardOutcome.exitCode !== 0) throw new GuardStopError(guardOutcome.violations[0].violation, guardOutcome.violations[0].phase);
  report.status = 'PASS';
  await writeFile(resolve(out, 'r-fixes-ui-results.json'), JSON.stringify(report, null, 2));
  console.log('ASR R UI ACCEPT PASS', JSON.stringify({ checks: report.checks.length, mockCalls: report.mockCalls.length }));
} catch (e) {
  const guardStop = e instanceof GuardStopError;
  report.status = guardStop ? 'guard_stopped' : 'FAILED'; report.exitCode = guardStop ? 2 : 1; report.error = String(e?.stack ?? e).slice(0, 3000);
  if (guardStop) { report.resourceGuard.violations = evaluatePerfGuard(guardChecks).violations; report.resourceGuard.failure = guardFailureReport(e.phase, e.violation); }
  console.error('ASR R UI ACCEPT', report.status, e);
  process.exitCode = report.exitCode;
  await writeFile(resolve(out, 'r-fixes-ui-results.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await independentGuard?.stop().catch(() => {});
  await context?.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await new Promise((r) => mockServer.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
