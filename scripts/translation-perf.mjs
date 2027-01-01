#!/usr/bin/env node
/**
 * Phase II-5 scale/performance evidence:
 * - Pure logic planning at 100 / 1,000 / 10,000 / 100,000 fragments (Node, no browser/provider).
 * - Real Chromium + IndexedDB at 100 / 1,000 fragments using the isolated loopback mock provider:
 *   planning time, batch count, chars, estimated tokens, actual mock calls, duplicate calls,
 *   storage growth, batch commit cycle P50/P95, cold/warm reopen, RSS/heap/system guard samples.
 * Mock translations are protocol/performance fixtures only, never real translation quality evidence.
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { chromium } from '@playwright/test';
import {
  estimateTranslationTokens, planTranslationTask, translationTextHash,
} from '@glottoflux/application';
import { ResourceGuard, PAGE_SIZE_BYTES, DEFAULT_SYSTEM_LIMITS, topProcessDiagnostics } from './lib/resource-guard.mjs';
import { evaluatePerfGuard, startIndependentGuardMonitor } from './lib/perf-guard.mjs';

const outDir = resolve('docs/evidence/phase-ii-5');
await mkdir(outDir, { recursive: true });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const guard = new ResourceGuard();
const independent = await startIndependentGuardMonitor({ intervalMs: 500 });
const checks = [];
const sleep = (ms) => delay(ms);
const report = {
  startedAt: new Date().toISOString(), node: process.version,
  status: 'running', exitCode: null,
  note: 'Mock provider results are performance/protocol evidence only; they are NOT proof of real translation quality.',
  pureLogic: [],
  browser: [],
  resourceGuard: {
    pageSizeBytes: PAGE_SIZE_BYTES, pageSizeSource: 'getconf PAGESIZE',
    limits: { ...DEFAULT_SYSTEM_LIMITS },
    checks: [], violations: [], independentWorker: true,
  },
  buildSize: {},
};
function recordCheck(label, chk, monitorViolation) {
  const violation = monitorViolation ?? chk?.violation ?? null;
  const row = {
    label, at: new Date().toISOString(), violation,
    ...(chk ? {
      memAvailableMb: Number(chk.memAvailableMb.toFixed(1)), tempC: chk.tempC, diskFreeMb: chk.diskFreeMb,
      swapUsedPages: chk.swapUsedPages, swapUsedDeltaPages: chk.swapUsedDeltaPages,
      swapActivityPagesPer2s: chk.swapActivityPagesPer2s, swapActivityWindowMs: chk.swapActivityWindowMs,
      pageSizeBytes: chk.pageSizeBytes,
    } : { source: 'independent-worker' }),
  };
  checks.push(row); report.resourceGuard.checks.push(row);
  if (violation) throw Error('RESOURCE_GUARD_VIOLATION ' + label + ': ' + violation);
}
function guardCheckpoint(label, withDirect = true) {
  const mv = independent.violation();
  if (mv) recordCheck(label, null, mv);
  else if (withDirect) recordCheck(label, guard.checkSystem(Date.now()), null);
}
function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}
function makeSegments(count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const text = `第${i + 1}句测试文本。`;
    out.push({
      id: `perf-${i}`, bookId: 'book-perf', chapterIndex: Math.floor(i / 1000), paragraphIndex: Math.floor((i % 1000) / 10),
      sentenceIndex: i, ordinal: i, sourceKind: 'original_text', sourceText: text, sourceHash: translationTextHash(text),
      sourceRevision: 1, charCount: text.length, tokenEstimate: estimateTranslationTokens(text),
      startOffset: 0, endOffset: text.length, paragraphKey: `${Math.floor(i / 1000)}:${Math.floor((i % 1000) / 10)}`,
      language: 'zh-Hans',
    });
  }
  return out;
}
function findChromiumPid() {
  try {
    const pids = execFileSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean).map(Number);
    for (const pid of pids) {
      try { const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8'); if (cmd.includes('chromium')) return pid; } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return undefined;
}
let perfBrowser; let perfContext; let perfMock; let perfStaticServer;
const service = {
  serviceId: 'svc-perf', serviceVersion: 'v1', providerId: 'glottoflux-local-translation', connection: 'local',
  environment: 'user_local_service', modelId: 'mock-mt', modelVersion: '1', paramsVersion: 'p1', promptVersion: 'prompt-1',
  cost: { kind: 'free' }, protocol: 'structured',
};

try {
  guardCheckpoint('start');
  // ---- Pure logic planning scale ----
  for (const count of [100, 1000, 10000, 100000]) {
    guardCheckpoint(`pure-before-${count}`);
    const sources = makeSegments(count);
    if (global.gc) global.gc();
    const before = process.memoryUsage();
    const t0 = performance.now();
    const planned = planTranslationTask({
      id: `perf-task-${count}`, bookId: 'book-perf', documentId: 'doc-perf', sourceKind: 'original_text',
      sourceSegments: sources, selection: { kind: 'whole_book' }, service, sourceLanguage: 'zh-Hans', targetLanguage: 'en',
      sourceRevision: 1, now: 1, contextPolicy: { mode: 'previous_sentences', maxPreviousSentences: 2, maxContextChars: 1200, includeGlossaryTerms: true },
    });
    const planMs = Number((performance.now() - t0).toFixed(2));
    if (!planned.ok) throw Error('PURE_PLAN_FAILED ' + count + ' ' + planned.error.code);
    const task = planned.value;
    const after = process.memoryUsage();
    const row = {
      fragments: count, planMs,
      batches: task.batches.length,
      chars: task.batches.reduce((n, b) => n + b.estimatedChars, 0),
      sourceChars: sources.reduce((n, s) => n + s.charCount, 0),
      estimatedTokens: task.batches.reduce((n, b) => n + b.estimatedTokens, 0),
      costSummary: task.costSummary,
      rssBeforeMb: Number((before.rss / 1048576).toFixed(1)), rssAfterMb: Number((after.rss / 1048576).toFixed(1)),
      heapBeforeMb: Number((before.heapUsed / 1048576).toFixed(1)), heapAfterMb: Number((after.heapUsed / 1048576).toFixed(1)),
      maxSegmentsPerBatch: task.policy.maxSegmentsPerBatch,
    };
    report.pureLogic.push(row);
    console.log('PURE', count, JSON.stringify({ planMs, batches: row.batches, chars: row.chars, tokens: row.estimatedTokens, rssAfterMb: row.rssAfterMb, heapAfterMb: row.heapAfterMb }));
    guardCheckpoint(`pure-after-${count}`, count <= 10000);
  }
  if (global.gc) global.gc();

  // ---- Browser + IndexedDB 100 / 1,000 ----
  const port = Number(process.env.GF_TRANSLATION_PERF_PORT ?? 4313);
  const url = `http://127.0.0.1:${port}`;
  const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp');
  await mkdir(tmpRoot, { recursive: true });
  process.env.TMPDIR = tmpRoot;
  const staticServer = createServer(async (req, res) => {
    const clean = new URL(req.url ?? '/', url).pathname;
    const path = clean === '/' ? '/index.html' : clean;
    if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) { res.writeHead(404).end(); return; }
    try {
      const { readFile } = await import('node:fs/promises');
      const data = await readFile(resolve('apps/web/dist' + path));
      const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', flac: 'audio/flac', svg: 'image/svg+xml' }[path.split('.').pop()] ?? 'application/octet-stream';
      res.writeHead(200, { 'content-type': type }); res.end(data);
    } catch { res.writeHead(404).end(); }
  });
  perfStaticServer = staticServer;
  await new Promise((ok) => staticServer.listen(port, '127.0.0.1', ok));
  const mock = spawn(process.execPath, ['scripts/translation-mock-server.mjs', '--port', '0'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  perfMock = mock;
  let mockUrl = ''; let mockBuf = '';
  mock.stdout.on('data', (c) => { mockBuf += c.toString(); const m = mockBuf.match(/READY port=(\d+)/); if (m) mockUrl = `http://127.0.0.1:${m[1]}`; });
  mock.stderr.on('data', (c) => { mockBuf += c.toString(); });
  for (let i = 0; i < 100 && !mockUrl; i++) await delay(100);
  if (!mockUrl) throw Error('MOCK_NOT_READY ' + mockBuf.slice(0, 200));
  async function mockState() { return (await fetch(mockUrl + '/__state')).json(); }
  async function mockReset() { await fetch(mockUrl + '/__reset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); }

  const browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true, args: ['--enable-precise-memory-info'] });
  perfBrowser = browser;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  perfContext = context;
  await context.addInitScript(() => {
    const C = () => (window.__gfIdb ??= { reads: 0, writes: 0, getAllReads: 0, puts: 0, deletes: 0 });
    try {
      const sp = IDBObjectStore.prototype;
      const wrapR = (name) => { const o = sp[name]; if (!o || o.__gf) return; const w = function (...a) { const c = C(); c.reads++; if (name === 'getAll' || name === 'getAllKeys') c.getAllReads++; return o.apply(this, a); }; w.__gf = true; sp[name] = w; };
      const wrapW = (name) => { const o = sp[name]; if (!o || o.__gf) return; const w = function (...a) { const c = C(); c.writes++; if (name === 'put') c.puts++; if (name === 'delete') c.deletes++; return o.apply(this, a); }; w.__gf = true; sp[name] = w; };
      for (const n of ['get', 'getAll', 'getAllKeys', 'getKey', 'openCursor']) if (sp[n]) wrapR(n);
      for (const n of ['put', 'delete', 'add', 'clear']) if (sp[n]) wrapW(n);
      const ip = IDBIndex.prototype;
      for (const n of ['get', 'getAll', 'getAllKeys', 'getKey', 'openCursor']) { const o = ip[n]; if (!o || o.__gf) continue; const w = function (...a) { const c = C(); c.reads++; if (n === 'getAll' || n === 'getAllKeys') c.getAllReads++; return o.apply(this, a); }; w.__gf = true; ip[n] = w; }
    } catch { /* ignore */ }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  await delay(200);
  const browserPid = findChromiumPid();
  const procSample = (label) => {
    const sys = guard.checkSystem(Date.now());
    const proc = guard.checkProcess({ chromiumRootPid: browserPid, activeMediaHosts: 1 });
    recordCheck(label, { ...sys, ...proc, violation: [sys.violation, proc.violation].filter(Boolean).join('; ') || null }, independent.violation());
  };
  procSample('browser-start');
  await page.goto(url + '/?book=F-B');
  await page.locator('[aria-label="Account"]').waitFor({ timeout: 20000 });
  // Configure loopback mock service through UI.
  await page.locator('.rail a[href="#services"]').click();
  await page.locator('.servicesPage h1').waitFor();
  await page.getByRole('button', { name: /添加服务|Add service/ }).click();
  await page.locator('.catalogItem').first().waitFor();
  await page.locator('.catalogItem').filter({ hasText: /本地翻译服务|Local translation service/ }).first().getByRole('button').click();
  await page.locator('.serviceEditor').waitFor();
  await page.getByLabel('服务名称').fill('Perf Mock Translation');
  await page.locator('.modeSwitch button', { hasText: '高级设置' }).click().catch(() => {});
  await page.getByLabel('Endpoint 地址').fill(`${mockUrl}/s/ok`);
  await page.locator('.serviceEditor button.apply').click();
  await page.locator('.serviceCard').filter({ hasText: 'Perf Mock Translation' }).waitFor();

  async function browserRow(fragments) {
    procSample(`browser-${fragments}-before`);
    await mockReset();
    const chapters = 10;
    const perChapter = Math.ceil(fragments / chapters);
    const lines = [];
    let n = 0;
    for (let ci = 0; ci < chapters; ci++) {
      lines.push(`第${ci + 1}章 性能测试`);
      for (let s = 0; s < perChapter && n < fragments; s++, n++) lines.push(`第${n + 1}句测试文本。`);
      lines.push('');
    }
    const text = lines.join('\n');
    await page.locator('.rail a[href="#texts"]').click();
    await page.locator('.textWorkspace h1').waitFor();
    if (await page.locator('.trw').count()) await page.getByLabel('Close translation workspace').click().catch(() => {});
    const title = `Perf Scale Book ${fragments}`;
    const textFile = resolve(tmpRoot, `${title}.txt`);
    await writeFile(textFile, text, 'utf8');
    await page.getByRole('button', { name: /导入书籍/ }).click();
    await page.locator('.twTabs [role="tab"]', { hasText: 'TXT / EPUB 文件' }).click();
    const importT0 = performance.now();
    await page.getByLabel('Text import files').setInputFiles(textFile);
    await page.getByRole('button', { name: '解析并预览', exact: true }).click();
    await page.locator('.twPreview').waitFor({ timeout: 30000 });
    await page.getByLabel('Confirm text import').click();
    await page.locator('.twPreview').waitFor({ state: 'detached', timeout: 30000 });
    const importMs = Number((performance.now() - importT0).toFixed(2));
    const card = page.locator('.twBookCard').filter({ hasText: title });
    await card.waitFor();
    const bookId = await card.getAttribute('data-text-book-id');
    const openT0 = performance.now();
    await page.getByLabel(`Translate book ${bookId}`).first().click();
    await page.locator('.trw h2').waitFor({ timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll('[aria-label="Translation service"] option').length > 0, null, { timeout: 20000 });
    const selectVal = await page.getByLabel('Translation service', { exact: true }).evaluate((el) => [...el.options].find((o) => (o.textContent ?? '').includes('Perf Mock Translation'))?.value ?? '');
    if (!selectVal) throw Error('perf service option not found');
    await page.getByLabel('Translation service', { exact: true }).selectOption(selectVal);
    const firstOpenMs = Number((performance.now() - openT0).toFixed(2));
    // Storage before
    const storageBefore = await page.evaluate(async () => {
      const est = await navigator.storage.estimate();
      return { usage: est.usage ?? 0, quota: est.quota ?? 0, heap: performance.memory?.usedJSHeapSize ?? null };
    });
    const planT0 = performance.now();
    await page.getByLabel('Preview translation plan').click();
    await page.locator('.trwPreview').waitFor({ timeout: 30000 });
    const planMs = Number((performance.now() - planT0).toFixed(2));
    const previewText = await page.locator('.trwPreview').innerText();
    await page.getByLabel('Confirm translation data flow and consent').check();
    await page.evaluate(() => { window.__gfIdb = { reads: 0, writes: 0, getAllReads: 0, puts: 0, deletes: 0 }; });
    const runT0 = performance.now();
    await page.getByLabel('Start translation').click();
    await page.waitForFunction(() => document.querySelector('.trwTaskBox strong')?.textContent === 'complete', null, { timeout: 120000 });
    const runMs = Number((performance.now() - runT0).toFixed(2));
    const idbOps = await page.evaluate(() => ({ ...(window.__gfIdb ?? {}) }));
    await delay(250);
    const dbInfo = await page.evaluate(async (docNeedle) => {
      const dbName = 'GlottoFlux.translation.guest';
      const db = await new Promise((ok, bad) => { const r = indexedDB.open(dbName); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
      const names = ['taskHeaders', 'batches', 'batchItems', 'tasks', 'documents', 'segments', 'undo', 'cache', 'glossaries', 'candidates'];
      const tx = db.transaction(names, 'readonly'); const reqs = {};
      for (const n of names) reqs[n] = tx.objectStore(n).getAll();
      await new Promise((ok) => { tx.oncomplete = ok; tx.onabort = ok; });
      db.close();
      const headers = reqs.taskHeaders?.result ?? []; const batchRows = reqs.batches?.result ?? [];
      const docs = reqs.documents?.result ?? [];
      const segs = reqs.segments?.result ?? [];
      const doc = [...docs].sort((a, b) => b.updatedAt - a.updatedAt).find((d) => d.id.includes(docNeedle));
      const task = [...headers].sort((a, b) => b.updatedAt - a.updatedAt)[0];
      const taskBatches = batchRows.filter((b) => task && b.taskId === task.id).sort((a, b) => a.index - b.index);
      const docSegs = segs.filter((w) => doc && w.docId === doc.id);
      const enc = new TextEncoder();
      const catBytes = {};
      for (const [k, v] of Object.entries({ taskHeaders: headers, batches: batchRows, batchItems: reqs.batchItems?.result ?? [], documents: docs, segments: segs, undo: reqs.undo?.result ?? [], cache: reqs.cache?.result ?? [], glossaries: reqs.glossaries?.result ?? [], candidates: reqs.candidates?.result ?? [] })) catBytes[k] = enc.encode(JSON.stringify(v)).length;
      const logicalBytes = Object.values(catBytes).reduce((a, b) => a + b, 0);
      return {
        categoryBytes: catBytes,
        docId: doc?.id, documents: docs.length, taskId: task?.id, taskState: task?.state,
        segmentsInDoc: docSegs.length, translated: docSegs.filter((w) => w.segment?.targetText?.trim()).length,
        batches: taskBatches.map((b) => ({ state: b.state, attempts: b.attempts, startedAt: b.startedAt, completedAt: b.completedAt, segmentCount: b.segmentIds.length, chars: b.estimatedChars, tokens: b.estimatedTokens })),
        logicalBytes,
      };
    }, bookId);
    const storageAfter = await page.evaluate(async () => {
      const est = await navigator.storage.estimate();
      return { usage: est.usage ?? 0, quota: est.quota ?? 0, heap: performance.memory?.usedJSHeapSize ?? null };
    });
    const mockSt = await mockState();
    const requests = mockSt.requests.filter((r) => r.path.endsWith('/translate'));
    const batchDurations = dbInfo.batches.filter((b) => b.state === 'done' && b.startedAt && b.completedAt).map((b) => b.completedAt - b.startedAt).sort((a, b) => a - b);
    const seen = new Set();
    let duplicateCalls = 0;
    for (const r of requests) {
      const key = [...r.segmentIds].sort().join('|');
      if (seen.has(key)) duplicateCalls++;
      seen.add(key);
    }
    // Cold reopen after reload.
    const coldT0 = performance.now();
    await page.reload();
    await page.locator('[aria-label="Account"]').waitFor({ timeout: 20000 });
    await page.locator('.rail a[href="#texts"]').click();
    await page.locator('.textWorkspace h1').waitFor();
    await page.getByLabel(`Translate book ${bookId}`).first().click();
    await page.locator('.trwSegment').first().waitFor({ timeout: 30000 });
    const coldReopenMs = Number((performance.now() - coldT0).toFixed(2));
    // Warm reopen via close/open.
    await page.getByLabel('Close translation workspace').click({ force: true });
    await page.locator('.trw').waitFor({ state: 'detached' }).catch(() => {});
    await page.evaluate(() => window.scrollTo(0, 0));
    const warmT0 = performance.now();
    await page.getByLabel(`Translate book ${bookId}`).first().click({ force: true });
    await page.locator('.trwSegment').first().waitFor({ timeout: 30000 });
    const warmReopenMs = Number((performance.now() - warmT0).toFixed(2));
    procSample(`browser-${fragments}-after`);
    const sys = guard.lastSystem ?? guard.checkSystem(Date.now());
    const proc = guard.lastProcess ?? guard.checkProcess({ chromiumRootPid: browserPid, activeMediaHosts: 1 });
    return {
      fragments,
      importMs, firstOpenMs, planMs, runMs, coldReopenMs, warmReopenMs,
      previewText: previewText.replace(/\s+/g, ' ').slice(0, 240),
      plan: { batches: dbInfo.batches.length, chars: dbInfo.batches.reduce((n, b) => n + b.chars, 0), estimatedTokens: dbInfo.batches.reduce((n, b) => n + b.tokens, 0) },
      actualMockCalls: requests.length, duplicateCalls,
      idbOperations: idbOps,
      idbOpsPerBatch: { reads: Number((idbOps.reads / Math.max(1, dbInfo.batches.length)).toFixed(2)), writes: Number((idbOps.writes / Math.max(1, dbInfo.batches.length)).toFixed(2)), getAllReads: Number((idbOps.getAllReads / Math.max(1, dbInfo.batches.length)).toFixed(2)) },
      storageGrowth: { navigatorUsageDeltaBytes: storageAfter.usage - storageBefore.usage, navigatorQuota: storageAfter.quota, logicalBytes: dbInfo.logicalBytes, categoryBytes: dbInfo.categoryBytes, heapBefore: storageBefore.heap, heapAfter: storageAfter.heap },
      batchCommitCycleMs: { count: batchDurations.length, p50: percentile(batchDurations, 50), p95: percentile(batchDurations, 95), max: batchDurations.length ? Number(batchDurations[batchDurations.length - 1].toFixed(2)) : null },
      document: { docId: dbInfo.docId, segments: dbInfo.segmentsInDoc, translated: dbInfo.translated, taskState: dbInfo.taskState },
      resource: {
        memAvailableMb: sys.memAvailableMb, tempC: sys.tempC, swapUsedDeltaPages: sys.swapUsedDeltaPages,
        swapActivityPagesPer2s: sys.swapActivityPagesPer2s, pageSizeBytes: sys.pageSizeBytes,
        chromiumRssMb: proc.chromiumRssMb, chromiumPids: proc.chromiumPids, nodeRssMb: proc.nodeRssMb, nodeHeapUsedMb: proc.nodeHeapUsedMb,
      },
    };
  }

  for (const fragments of [100, 1000, 10000]) {
    guardCheckpoint(`browser-before-scale-${fragments}`);
    const row = await browserRow(fragments);
    report.browser.push(row);
    console.log('BROWSER', fragments, JSON.stringify({ planMs: row.planMs, runMs: row.runMs, batches: row.plan.batches, actualMockCalls: row.actualMockCalls, duplicateCalls: row.duplicateCalls, logicalBytes: row.storageGrowth.logicalBytes, commitP50: row.batchCommitCycleMs.p50, commitP95: row.batchCommitCycleMs.p95, coldReopenMs: row.coldReopenMs, warmReopenMs: row.warmReopenMs, idbPerBatch: row.idbOpsPerBatch, heapAfterMb: row.storageGrowth.heapAfter ? Number((row.storageGrowth.heapAfter / 1048576).toFixed(1)) : null }));
    guardCheckpoint(`browser-after-scale-${fragments}`);
  }
  await context.close();
  await browser.close();
  mock.kill('SIGTERM');
  await new Promise((ok) => staticServer.close(ok));
  await sleep(800);
  procSample('final');
  report.resourceGuard.independentWorkerSnapshot = independent.snapshot();
  const outcome = evaluatePerfGuard(checks);
  report.status = outcome.status;
  report.exitCode = outcome.exitCode;
  report.resourceGuard.violations = outcome.violations;
  report.topProcessesAtEnd = topProcessDiagnostics();
  await writeFile(resolve(outDir, 'translation-perf-r5.json'), JSON.stringify(report, null, 2));
  if (outcome.exitCode !== 0) {
    console.error('TRANSLATION PERF', report.status, JSON.stringify(outcome.violations));
    process.exitCode = outcome.exitCode;
  } else {
    console.log('TRANSLATION PERF PASS');
  }
} catch (e) {
  report.status = 'FAILED'; report.exitCode = 1;
  report.error = String(e?.stack ?? e).slice(0, 3000);
  report.resourceGuard.violations = evaluatePerfGuard(checks).violations;
  console.error('TRANSLATION PERF FAILED', report.error);
  await writeFile(resolve(outDir, 'translation-perf-r5.json'), JSON.stringify(report, null, 2)).catch(() => {});
  process.exitCode = 1;
} finally {
  try { await perfContext?.close(); } catch { /* ignore */ }
  try { await perfBrowser?.close(); } catch { /* ignore */ }
  try { perfMock?.kill('SIGTERM'); } catch { /* ignore */ }
  try { await new Promise((ok) => perfStaticServer?.close(ok)); } catch { /* ignore */ }
  await independent?.stop().catch(() => {});
}
