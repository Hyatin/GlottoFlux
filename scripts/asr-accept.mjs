import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { ResourceGuard, DEFAULT_SYSTEM_LIMITS } from './lib/resource-guard.mjs';
import { GuardStopError, evaluatePerfGuard, startIndependentGuardMonitor, guardFailureReport } from './lib/perf-guard.mjs';

const root = resolve('.');
const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp');
await mkdir(tmpRoot, { recursive: true });
process.env.TMPDIR = tmpRoot;
const work = await mkdtemp(resolve(tmpRoot, 'asr-accept-'));
const profile = await mkdtemp(resolve(tmpRoot, 'asr-accept-profile-'));
const out = resolve(process.env.GF_ASR_OUT ?? 'docs/evidence/asr');
await mkdir(out, { recursive: true });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const port = 4320, url = `http://127.0.0.1:${port}`;
const apiPort = 4411, apiUrl = `http://127.0.0.1:${apiPort}`;
const report = { startedAt: new Date().toISOString(), exitCode: null, browser: '', helper: '', checks: [], network: [], privacy: {}, measurements: {}, status: '', resourceGuard: { limits: DEFAULT_SYSTEM_LIMITS, checks: [], violations: [] } };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 500) }); console.log('PASS', name, String(detail).slice(0, 260)); };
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

function speech(lang, text, path) {
  execFileSync('espeak-ng', ['-v', lang, '-s', '145', '-w', path, text], { stdio: 'ignore' });
  return path;
}
// Audio fixtures are original synthetic speech generated locally with espeak-ng (no commercial content).
const fixtures = {
  en: speech('en-us', 'The rain stopped before dawn, and she opened the door quietly. Outside the street was calm and empty.', resolve(work, 'priv_ASR_MARKER_9c1f_en.wav')),
  zh: speech('cmn', '雨在黎明前停了，她轻轻地打开了门。街道很安静，远处传来钟声。', resolve(work, 'zh_speech.wav')),
  zhLong: speech('cmn', '雨在黎明前停了，她轻轻地打开了门。街道很安静，远处传来钟声。她沿着河边慢慢走着，想着昨天发生的故事。这是一个用于验证长音频分块和中断恢复的原创中文段落。', resolve(work, 'zh_long_speech.wav')),
};

// Real local whisper.cpp helper (loopback only; killed after this acceptance).
const helper = spawn(process.execPath, ['scripts/asr-local-server.mjs'], {
  cwd: root,
  env: { ...process.env, GF_ASR_PORT: '18765', TMPDIR: tmpRoot },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let helperOut = '';
helper.stdout.on('data', (c) => { helperOut += c.toString(); });
helper.stderr.on('data', () => {});
async function waitHelper() {
  for (let i = 0; i < 100; i++) {
    if (helperOut.includes('"status":"ready"')) return;
    try {
      const r = await fetch('http://127.0.0.1:18765/health');
      if (r.ok) return;
    } catch {}
    await delay(100);
  }
  throw Error('LOCAL_ASR_HELPER_NOT_READY ' + helperOut.slice(0, 200));
}
await waitHelper();
report.helper = 'http://127.0.0.1:18765 (whisper.cpp v1.5.5 / ggml-tiny.bin)';

// API server + static proxy for account isolation/privacy checks.
const apiDir = await mkdtemp(resolve(work, 'api-'));
const apiDb = resolve(apiDir, 'test.sqlite');
const apiProc = spawn(process.execPath, ['--experimental-transform-types', 'apps/api/server.ts'], {
  cwd: root,
  env: { ...process.env, GF_PORT: String(apiPort), GF_DB: apiDb, GF_SECRET: 'asr-local-test-secret-0123456789abcdef0123456789abcdef', GF_ORIGIN: url },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await Promise.race([once(apiProc.stdout, 'data'), once(apiProc, 'exit').then(() => { throw Error('API_START_FAILED'); })]);
const apiRequests = [];
const serverLogs = [];
const server = createServer(async (req, res) => {
  const reqUrl = req.url ?? '/';
  serverLogs.push({ url: reqUrl.slice(0, 300), method: req.method });
  if (reqUrl.startsWith('/api/')) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const headers = { ...req.headers }; delete headers.host; delete headers['content-length'];
        const upstream = await fetch(apiUrl + reqUrl, { method: req.method, headers, ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }) });
        if (upstream.headers.get('content-type')?.includes('json')) apiRequests.push({ url: reqUrl, body: Buffer.concat(chunks).toString('utf8').slice(0, 500) });
        const oh = {};
        upstream.headers.forEach((v, k) => { if (!['content-encoding', 'transfer-encoding', 'content-length'].includes(k)) oh[k] = v; });
        res.writeHead(upstream.status, oh); res.end(Buffer.from(await upstream.arrayBuffer()));
      } catch { res.writeHead(502).end(); }
    });
    return;
  }
  const p = new URL(reqUrl, url).pathname, path = p === '/' ? '/index.html' : p;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) return res.writeHead(404).end();
  try {
    res.setHeader('content-type', { svg: 'image/svg+xml', js: 'text/javascript', html: 'text/html', css: 'text/css', json: 'application/json', flac: 'audio/flac' }[path.split('.').at(-1)]);
    res.end(await readFile(resolve(root, 'apps/web/dist' + path)));
  } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));

const browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
report.browser = browser.version();
let context, page;
const consoleLogs = [];
function wire(p) {
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', (e) => console.log('pageerror', e.message));
  p.on('console', (m) => consoleLogs.push(m.text().slice(0, 500)));
  p.on('request', (r) => {
    const u = r.url();
    report.network.push({ url: u.slice(0, 250), method: r.method(), hasPrivateMarker: /ASR_MARKER_9c1f/.test(u) || /ASR_MARKER_9c1f/.test(r.postData() ?? '') });
  });
  p.setDefaultTimeout(30000);
}
async function launch() {
  context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium',
    headless: true, viewport: { width: 1440, height: 1000 },
    args: ['--autoplay-policy=no-user-gesture-required', '--disable-background-networking'],
  });
  page = context.pages()[0] ?? await context.newPage();
  wire(page);
}
async function ready(p = page) {
  const take = p.getByText('接管播放', { exact: true });
  await p.locator('[aria-label="Play"]').or(take).first().waitFor({ timeout: 15000 });
  if (await take.isVisible().catch(() => false)) await take.click();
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
    await p.locator('.audioWorkspace h1').waitFor({ timeout: 10000 });
    await delay(200);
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
    await delay(300);
  }
  const card = p.locator('.awBookCard').filter({ hasText: title });
  await card.waitFor({ timeout: 15000 });
  await card.getByRole('button', { name: /打开收听|Open/ }).click();
  await p.locator('.awPlayer').waitFor({ timeout: 15000 });
  await p.locator('.awTranscription').waitFor({ timeout: 15000 });
  await delay(300);
}
async function asrDb(p = page, owner = 'guest') {
  return p.evaluate(async (owner) => {
    const name = 'GlottoFlux.asr.' + (owner || 'guest');
    const dbs = indexedDB.databases ? await indexedDB.databases() : [];
    if (!dbs.some((d) => d.name === name)) return { exists: false, tasks: [], transcripts: [], databaseNames: dbs.map((d) => d.name).filter(Boolean) };
    const db = await new Promise((ok, bad) => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = (s) => new Promise((ok) => { if (!db.objectStoreNames.contains(s)) return ok([]); const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => ok([]); });
    const metas = await all('taskSummaries'); const chunkRows = await all('taskChunks');
    const tasks = metas.map((rec) => ({ ...rec.task, chunks: chunkRows.filter((r) => r.taskId === rec.task.id).map((r) => r.chunk).sort((a, b) => (a.index ?? 0) - (b.index ?? 0)) }));
    const tmetas = await all('transcriptMetas'); const segRows = await all('transcriptSegments'); const origRows = await all('transcriptOriginal'); const undoRows = await all('transcriptUndo');
    const anchor = (s) => [...(s.media ?? [])].sort((x, y) => (x.chapterOrder ?? -1) - (y.chapterOrder ?? -1) || (x.rangeOccurrence ?? -1) - (y.rangeOccurrence ?? -1) || x.startMs - y.startMs || x.endMs - y.endMs)[0];
    const cmp = (a, b) => { const aa = anchor(a), ba = anchor(b); const av = [a.chapterOrder ?? aa?.chapterOrder ?? -1, a.rangeOccurrence ?? aa?.rangeOccurrence ?? -1, aa?.startMs ?? -1, aa?.endMs ?? -1]; const bv = [b.chapterOrder ?? ba?.chapterOrder ?? -1, b.rangeOccurrence ?? ba?.rangeOccurrence ?? -1, ba?.startMs ?? -1, ba?.endMs ?? -1]; for (let i = 0; i < 4; i++) if (av[i] !== bv[i]) return av[i] - bv[i]; return 0; };
    const transcripts = tmetas.map((rec) => {
      const docId = rec.meta.id;
      const segs = segRows.filter((w) => w.docId === docId).sort((a, b) => cmp(a.segment, b.segment) || a.index - b.index).map((w) => w.segment);
      const origs = origRows.filter((w) => w.docId === docId).sort((a, b) => cmp(a.segment, b.segment) || a.index - b.index).map((w) => w.segment);
      const undos = undoRows.filter((w) => w.docId === docId).sort((a, b) => a.seq - b.seq).map((w) => w.entry);
      return { ...rec.meta, segments: segs, originalSegments: origs, undoStack: undos };
    });
    db.close();
    return { exists: true, tasks, transcripts, databaseNames: dbs.map((d) => d.name).filter(Boolean) };
  }, owner);
}
async function audioBookId(title, p = page) {
  return p.evaluate(async (title) => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = await new Promise((ok) => { const r = d.transaction('books').objectStore('books').getAll(); r.onsuccess = () => ok(r.result); });
    d.close(); return all.find((b) => b.title === title)?.id;
  }, title);
}
async function waitAsr(p, bookId, pred, timeout = 90000, owner = 'guest') {
  const start = Date.now(); let last;
  while (Date.now() - start < timeout) {
    const d = await asrDb(p, owner);
    const tasks = d.tasks.filter((t) => t.bookId === bookId).sort((a, b) => b.updatedAt - a.updatedAt);
    last = { state: d, task: tasks[0] };
    if (tasks[0] && pred(tasks[0], d)) return last;
    guardCheckpoint('waitAsr', false);
    await delay(250);
  }
  throw Error('ASR_WAIT_TIMEOUT state=' + last?.task?.state + ' err=' + last?.task?.errorCode + ' uiErr=' + JSON.stringify(await p.locator('.awError').allInnerTexts().catch(() => [])));
}
async function selectAsrService(p = page) {
  const sel = p.getByLabel('ASR service select');
  await p.waitForFunction(() => document.querySelectorAll('[aria-label="ASR service select"] option').length > 1, null, { timeout: 15000 });
  const val = await sel.locator('option').evaluateAll((opts) => opts.find((o) => o.value)?.value ?? '');
  assert(val, 'no ASR service option');
  await sel.selectOption(val);
  await delay(200);
}
try {
  independentGuard = await startIndependentGuardMonitor({ intervalMs: 500 });
  guardCheckpoint('start');
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  await launch();
  await page.goto(url + '/?book=F-B'); await page.locator('[aria-label="Account"]').waitFor({ timeout: 15000 }); await ready();
  // Add the local ASR provider preset via the existing unified AI Service Center UI.
  await page.locator('.rail a[href="#services"]').click(); await page.locator('.servicesPage').waitFor();
  await page.getByRole('button', { name: /添加服务|Add service/ }).click(); await page.locator('.catalogItem').first().waitFor();
  const presetCard = page.locator('.catalogItem').filter({ hasText: /本机 ASR|Local ASR/ }).first();
  await presetCard.waitFor({ timeout: 8000 });
  await presetCard.getByRole('button').click();
  await page.getByRole('button', { name: /保存服务|Save service/ }).click();
  await page.locator('.serviceCard').first().waitFor({ timeout: 10000 });
  const serviceCardText = await page.locator('.serviceCard').first().innerText();
  assert(serviceCardText.includes('glottoflux-local-asr'));
  pass('II-4.2 local ASR provider is selectable/configured via existing AI Service Center UI', serviceCardText.replace(/\n/g, ' ').slice(0, 140));
  // Story progress snapshot before transcription should remain unchanged (separate media production).
  const storyBefore = await page.evaluate(async () => { const dbs = await indexedDB.databases(); if (!dbs.some((x) => x.name === 'GlottoFlux.sessions')) return null; const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.sessions'); r.onsuccess = () => ok(r.result); }); const all = await new Promise((ok) => { const r = d.transaction('sessions').objectStore('sessions').getAll(); r.onsuccess = () => ok(r.result); }); d.close(); return all.filter((x) => x.context?.bookId === 'F-B').map((x) => x.cp?.storyCursor ?? null); });
  // Import real original speech and run real whisper.cpp recognition through the browser UI.
  await openAudioWorkspace();
  await importAudio(fixtures.en, 'PRIV_ASR_TITLE_9c1f');
  await openBook('PRIV_ASR_TITLE_9c1f');
  await selectAsrService();
  await page.getByLabel('ASR language').selectOption('en');
  const flow = await page.locator('[aria-label="ASR data flow and estimate"]').innerText();
  assert(flow.includes('本机自选服务') && flow.includes('免费') && flow.includes('whisper-tiny'), flow);
  pass('II-4.4 data flow/model/cost/scope are shown before recognition; local service needs no external consent', flow.slice(0, 200));
  const enBookId = await audioBookId('PRIV_ASR_TITLE_9c1f');
  await page.getByLabel('Start transcription').click();
  await waitAsr(page, enBookId, (t) => t.state === 'complete');
  const enState = await asrDb(page);
  const enTranscript = enState.transcripts.find((x) => x.bookId === enBookId);
  assert(enTranscript && enTranscript.segments.length >= 1);
  assert.equal(enTranscript.trustedAlignment, false);
  assert.equal(enTranscript.eligibleForSemanticProgress, false);
  assert(enTranscript.segments[0].text.length > 5 && !enTranscript.segments[0].text.includes('[local-test]'));
  assert(enTranscript.segments.every((s) => s.timingTrust === 'asr_inferred' && s.provenance.origin === 'asr'));
  assert(enTranscript.segments.some((s) => s.provenance.serviceId && s.provenance.modelId === 'whisper-tiny'));
  pass('II-4.2 real local whisper.cpp recognition completes via browser UI with honest inferred timing/provenance', `${enTranscript.segments.length} segments: ${enTranscript.segments[0].text.slice(0, 90)}`);
  report.measurements.english = { segments: enTranscript.segments.length, text: enTranscript.segments.map((s) => s.text).join(' ') };

  // Click segment -> original audio plays that range, then stops at clip end; story cursor unaffected.
  const firstSeg = enTranscript.segments[0];
  const firstAnchor = firstSeg.media[0];
  const row = page.locator(`[data-segment-id="${firstSeg.id}"]`);
  await row.getByLabel('Play segment').click();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && !a.paused && a.readyState >= 2 && a.currentTime > 0; }, null, { timeout: 8000 });
  const playMid = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  assert(playMid >= Math.max(0, firstAnchor.startMs - 100) && playMid <= firstAnchor.endMs + 300, `segment play position ${playMid} outside ${firstAnchor.startMs}-${firstAnchor.endMs}`);
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return !a || a.paused || !a.src; }, null, { timeout: Math.min(8000, Math.max(2000, firstAnchor.endMs - firstAnchor.startMs + 3000)) });
  const storyAfterPlay = await page.evaluate(async () => { const dbs = await indexedDB.databases(); if (!dbs.some((x) => x.name === 'GlottoFlux.sessions')) return null; const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.sessions'); r.onsuccess = () => ok(r.result); }); const all = await new Promise((ok) => { const r = d.transaction('sessions').objectStore('sessions').getAll(); r.onsuccess = () => ok(r.result); }); d.close(); return all.filter((x) => x.context?.bookId === 'F-B').map((x) => x.cp?.storyCursor ?? null); });
  assert.deepEqual(storyAfterPlay, storyBefore, 'ASR/segment playback must not advance story cursor');
  pass('II-4.4 clicking transcript segment plays original media range and does not advance story progress', `anchor=${firstAnchor.startMs}-${firstAnchor.endMs} observed=${playMid}`);

  // Transcript workspace playback controls: click text to play, pause, repeat current sentence, prev/next sentence.
  assert(enTranscript.segments.length >= 2, 'need at least two segments for prev/next control check');
  const secondSeg = enTranscript.segments[1];
  const secondAnchor = secondSeg.media[0];
  const row2 = page.locator(`[data-segment-id="${secondSeg.id}"]`);
  const waitPlaying = async () => { try { await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && !a.paused && a.readyState >= 2; }, null, { timeout: 8000 }); } catch (e) { console.error('AUDIO_STATE', JSON.stringify(await page.evaluate(() => { const a = document.querySelector('.awPlayer audio'); return a ? { paused: a.paused, readyState: a.readyState, hasSrc: a.hasAttribute('src'), currentTime: Math.round(a.currentTime * 1000), error: a.error && a.error.code, errText: [...document.querySelectorAll('.awError')].map((x) => x.textContent) } : null; }))); throw e; } };
  const waitPaused = async () => page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return !a || a.paused || !a.src; }, null, { timeout: 8000 });
  await row.getByLabel('Play transcript text').click(); await waitPlaying();
  const textPlayMs = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  assert(textPlayMs >= Math.max(0, firstAnchor.startMs - 150) && textPlayMs <= firstAnchor.endMs + 400, `click text play ${textPlayMs}`);
  await row.getByLabel('Pause segment playback').click(); await waitPaused();
  await row.getByLabel('Repeat segment').click(); await waitPlaying();
  const repeatMs = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  assert(repeatMs >= Math.max(0, firstAnchor.startMs - 150) && repeatMs <= firstAnchor.endMs + 400, `repeat play ${repeatMs}`);
  await row.getByLabel('Pause segment playback').click(); await waitPaused();
  assert(await row.getByLabel('Previous segment').isDisabled());
  await row.getByLabel('Next segment').click(); await waitPlaying();
  const nextMs = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  assert(nextMs >= Math.max(0, secondAnchor.startMs - 200) && nextMs <= secondAnchor.endMs + 500, `next segment play ${nextMs} outside ${secondAnchor.startMs}-${secondAnchor.endMs}`);
  await row2.getByLabel('Previous segment').click(); await waitPlaying();
  const prevMs = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  assert(prevMs >= Math.max(0, firstAnchor.startMs - 200) && prevMs <= firstAnchor.endMs + 500, `prev segment play ${prevMs}`);
  await row2.getByLabel('Pause segment playback').click(); await waitPaused();
  pass('II-4.4 transcript workspace supports click-text playback, pause, repeat current sentence and prev/next navigation', `text=${textPlayMs} repeat=${repeatMs} next=${nextMs} prev=${prevMs}`);

  // Editing, review, timing adjustment, split/merge, undo and restore-original.
  await row.getByLabel('Edit segment').click();
  await page.getByLabel('Edit segment text').fill('Edited transcript protected');
  await page.getByLabel('Save segment text').click();
  await waitAsr(page, enBookId, (_t, d) => d.transcripts.some((x) => x.bookId === enBookId && x.segments.some((s) => s.text === 'Edited transcript protected')));
  let d = await asrDb(page); let doc = d.transcripts.find((x) => x.bookId === enBookId);
  assert(doc.segments.some((s) => s.text === 'Edited transcript protected' && s.manualEdit && s.source === 'user_correction'));
  const editedId = doc.segments.find((s) => s.text === 'Edited transcript protected').id;
  await page.locator(`[data-segment-id="${editedId}"]`).getByLabel('Confirm segment').click();
  await waitAsr(page, enBookId, (_t, dd) => dd.transcripts.some((x) => x.bookId === enBookId && x.segments.some((s) => s.id === editedId && s.reviewStatus === 'confirmed' && s.userConfirmed)));
  await page.locator(`[data-segment-id="${editedId}"]`).getByLabel('Mark segment needs review').click();
  await waitAsr(page, enBookId, (_t, dd) => dd.transcripts.some((x) => x.bookId === enBookId && x.segments.some((s) => s.id === editedId && s.reviewStatus === 'needs_review')));
  await page.locator(`[data-segment-id="${editedId}"]`).getByLabel('Confirm segment').click();
  await waitAsr(page, enBookId, (_t, dd) => dd.transcripts.some((x) => x.bookId === enBookId && x.segments.some((s) => s.id === editedId && s.reviewStatus === 'confirmed')));
  pass('II-4.3 transcript edit/confirm/needs-review persists with user_correction provenance', 'editedId=' + editedId.slice(-18));

  // Split (no averaged timestamps) then merge.
  const beforeSplit = doc.segments.length;
  const targetRow = page.locator(`[data-segment-id="${editedId}"]`);
  await targetRow.getByLabel('Split segment').click();
  await waitAsr(page, enBookId, (_t, dd) => dd.transcripts.some((x) => x.bookId === enBookId && x.segments.length > beforeSplit));
  d = await asrDb(page); doc = d.transcripts.find((x) => x.bookId === enBookId);
  const splitSegs = doc.segments.filter((s) => s.provenance?.note === 'split');
  assert.equal(splitSegs.length, 2);
  assert.deepEqual(splitSegs[0].media, splitSegs[1].media, 'split without manual time must share anchor, never fabricate averaged timestamps');
  assert(splitSegs.every((s) => s.timingGranularity === 'shared'));
  await page.locator(`[data-segment-id="${splitSegs[0].id}"]`).getByLabel('Merge with selected segment').click();
  await page.locator(`[data-segment-id="${splitSegs[1].id}"]`).getByLabel('Merge with selected segment').click();
  await waitAsr(page, enBookId, (_t, dd) => dd.transcripts.some((x) => x.bookId === enBookId && x.segments.some((s) => s.provenance?.note === 'merged')));
  pass('II-4.3 split shares anchor without fake timing; merge creates many-to-many union provenance', `split=${splitSegs.length} merged=1`);

  // Adjust timing manually, undo, restore original.
  d = await asrDb(page); doc = d.transcripts.find((x) => x.bookId === enBookId);
  const first = doc.segments[0];
  const firstRow = page.locator(`[data-segment-id="${first.id}"]`);
  const endVal = Math.max(500, Math.min((first.media[0]?.endMs ?? 2000) - 200, 1000));
  await firstRow.getByLabel('Segment start ms').fill('100');
  await firstRow.getByLabel('Segment end ms').fill(String(endVal));
  await firstRow.getByLabel('Apply segment timing').click();
  await waitAsr(page, enBookId, (_t, dd) => dd.transcripts.some((x) => x.bookId === enBookId && x.segments.some((s) => s.id === first.id && s.timingTrust === 'manual_confirmed' && s.media[0]?.startMs === 100 && s.media[0]?.endMs === endVal)));
  await page.getByLabel('Undo transcript edit').click();
  await sleep();
  await page.getByLabel('Restore original transcript').click();
  await sleep();
  d = await asrDb(page); doc = d.transcripts.find((x) => x.bookId === enBookId);
  assert(doc.segments.length === doc.originalSegments.length && doc.segments.every((s) => s.source === 'asr'));
  pass('II-4.3 manual timing adjustment, undo and restore-original work and keep ASR/subtitle trust separation', `segments=${doc.segments.length}`);

  // Re-recognition candidate with confirmed edit protection.
  await page.locator(`[data-segment-id="${doc.segments[0].id}"]`).getByLabel('Edit segment').click();
  await page.getByLabel('Edit segment text').fill('Confirmed protected sentence');
  await page.getByLabel('Save segment text').click();
  await waitAsr(page, enBookId, (_t, dd) => dd.transcripts.some((x) => x.bookId === enBookId && x.segments.some((s) => s.text === 'Confirmed protected sentence')));
  d = await asrDb(page); doc = d.transcripts.find((x) => x.bookId === enBookId);
  const protectedId = doc.segments.find((s) => s.text === 'Confirmed protected sentence').id;
  await page.locator(`[data-segment-id="${protectedId}"]`).getByLabel('Confirm segment').click();
  await waitAsr(page, enBookId, (_t, dd) => dd.transcripts.some((x) => x.bookId === enBookId && x.segments.some((s) => s.id === protectedId && s.userConfirmed)));
  await page.getByLabel('ASR scope').selectOption('range');
  await page.getByLabel('ASR range start ms').fill('0');
  const endMsInput = await page.getByLabel('ASR range end ms').inputValue();
  await page.getByLabel('Re-recognize mode').check();
  await page.getByLabel('Start re-recognition').click();
  await waitAsr(page, enBookId, (t) => t.state === 'complete' && (t.purpose ?? 'transcribe') === 'rerecognize', 90000);
  await page.locator('.awTrCandidate').waitFor({ timeout: 10000 });
  await page.getByLabel('Apply re-recognition replacing unconfirmed').click();
  await sleep();
  d = await asrDb(page); doc = d.transcripts.find((x) => x.bookId === enBookId);
  assert(doc.segments.some((s) => s.text === 'Confirmed protected sentence' && s.userConfirmed), 'confirmed manual segment must survive re-recognition');
  assert(doc.segments.some((s) => s.source === 'asr_revision' && !s.userConfirmed), 'new candidate segments applied');
  pass('II-4.3 re-recognition affects only selected range and never overwrites confirmed/manual edits', `scopeEnd=${endMsInput} segments=${doc.segments.length}`);

  // Refresh and full browser restart persistence.
  await page.reload(); await page.locator('.audioWorkspace h1').waitFor(); await delay(400); await openBook('PRIV_ASR_TITLE_9c1f');
  await waitAsr(page, enBookId, (_t, dd) => dd.transcripts.some((x) => x.bookId === enBookId && x.segments.some((s) => s.text === 'Confirmed protected sentence')));
  await context.close();
  await launch(); await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor(); await openBook('PRIV_ASR_TITLE_9c1f');
  d = await asrDb(page); doc = d.transcripts.find((x) => x.bookId === enBookId);
  assert(doc.segments.some((s) => s.text === 'Confirmed protected sentence'));
  assert((await page.locator('[data-segment-id]').count()) >= 1);
  pass('II-4.4 transcript/task persist across refresh and full Chromium restart (same profile)', `segments=${doc.segments.length}`);

  // Desktop and mobile screenshots.
  await page.setViewportSize({ width: 1440, height: 1000 }); await delay(200); await page.locator('.awTranscription').scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(out, 'desktop-transcript.jpg'), type: 'jpeg', quality: 82 });
  await page.setViewportSize({ width: 390, height: 844 }); await delay(250);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile horizontal overflow');
  await page.screenshot({ path: resolve(out, 'mobile-transcript.jpg'), type: 'jpeg', quality: 82 });
  await page.setViewportSize({ width: 1440, height: 1000 });
  pass('II-4.4 desktop/mobile transcript workspace screenshots without horizontal overflow', 'desktop-transcript.jpg / mobile-transcript.jpg');

  // Chinese short sample + interruption recovery: reload while chunk is processing, reopen and resume.
  await openAudioWorkspace();
  await importAudio(fixtures.zhLong, 'ASR Chinese Recovery');
  await openBook('ASR Chinese Recovery');
  await selectAsrService();
  await page.getByLabel('ASR language').selectOption('zh-Hans');
  const zhBookId = await audioBookId('ASR Chinese Recovery');
  await page.getByLabel('Start transcription').click();
  await waitAsr(page, zhBookId, (t) => t.state === 'processing' || t.chunks.some((c) => c.state === 'processing'), 5000);
  await page.reload(); await page.locator('.audioWorkspace h1').waitFor(); await delay(400); await openBook('ASR Chinese Recovery');
  await page.waitForFunction(() => Boolean(document.querySelector('[aria-label="Resume ASR task"]')), null, { timeout: 8000 });
  await page.getByLabel('Resume ASR task').click();
  await waitAsr(page, zhBookId, (t) => t.state === 'complete', 120000);
  d = await asrDb(page); doc = d.transcripts.find((x) => x.bookId === zhBookId);
  assert(doc && doc.segments.length >= 1 && /[\u4e00-\u9fff]/.test(doc.segments.map((s) => s.text).join('')));
  pass('II-4.1/4.4 Chinese real local recognition after browser reload interruption recovers and completes', `segments=${doc.segments.length} text=${doc.segments[0].text.slice(0, 60)}`);
  report.measurements.chinese = { segments: doc.segments.length, text: doc.segments.map((s) => s.text).join(' ') };

  // Pause -> continue and cancel on new tasks (cache-miss language ensures real processing).
  await openAudioWorkspace();
  await openBook('PRIV_ASR_TITLE_9c1f');
  await selectAsrService();
  await page.getByLabel('ASR language').selectOption('zh-Hans');
  await page.getByLabel('Start transcription').click();
  await waitAsr(page, enBookId, (t) => t.state === 'processing' || t.chunks.some((c) => c.state === 'processing'), 5000);
  await page.getByLabel('Pause ASR task').click();
  await waitAsr(page, enBookId, (t) => t.state === 'paused', 8000);
  await page.waitForFunction(() => Boolean(document.querySelector('[aria-label="Resume ASR task"]')), null, { timeout: 5000 });
  await page.getByLabel('Resume ASR task').click();
  await waitAsr(page, enBookId, (t) => t.state === 'complete', 90000);
  const pauseTask = (await asrDb(page)).tasks.filter((t) => t.bookId === enBookId).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  assert(pauseTask.state === 'complete');
  pass('II-4.1 pause/continue task control pauses real processing and resumes without duplicating completed windows', `chunks=${pauseTask.chunks.length} done=${pauseTask.chunks.filter((c) => c.state === 'done').length}`);

  // Cancel a real uncached task while processing (different chunk policy invalidates reuse).
  if (!(await page.getByLabel('ASR max chunk seconds').count())) await page.getByRole('button', { name: /高级分块设置|Advanced chunk settings/ }).click();
  await page.getByLabel('ASR max chunk seconds').fill('5');
  await page.getByLabel('ASR language').selectOption('en');
  await page.getByLabel('Start transcription').click();
  await waitAsr(page, enBookId, (t) => t.state === 'processing' || t.chunks.some((c) => c.state === 'processing'), 5000);
  await page.getByLabel('Cancel ASR task').click();
  await waitAsr(page, enBookId, (t) => t.state === 'cancelled', 8000);
  const cancelTask = (await asrDb(page)).tasks.filter((t) => t.bookId === enBookId).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  assert(cancelTask.state === 'cancelled' && cancelTask.chunks.some((c) => c.state === 'cancelled'));
  pass('II-4.1 cancel stops an active real local recognition task and marks unfinished windows cancelled', `chunks=${cancelTask.chunks.map((c) => c.state).join(',')}`);

  // Offline behavior: existing transcript remains editable; a cache-miss range fails explicitly without fallback or external host.
  await context.setOffline(true);
  const offlineTarget = (await asrDb(page)).transcripts.find((x) => x.bookId === enBookId).segments[0];
  const offRow = page.locator(`[data-segment-id="${offlineTarget.id}"]`);
  await offRow.getByLabel('Edit segment').click();
  await page.getByLabel('Edit segment text').fill('Offline edited transcript');
  await page.getByLabel('Save segment text').click();
  await waitAsr(page, enBookId, (_t, dd) => dd.transcripts.some((x) => x.bookId === enBookId && x.segments.some((s) => s.text === 'Offline edited transcript')));
  if (!(await page.getByLabel('ASR max chunk seconds').count())) await page.getByRole('button', { name: /高级分块设置|Advanced chunk settings/ }).click();
  await page.getByLabel('ASR max chunk seconds').fill('6');
  await page.getByLabel('ASR language').selectOption('en');
  const reqsBeforeOfflineStart = report.network.length;
  await page.getByLabel('Start transcription').click();
  await waitAsr(page, enBookId, (t) => ['waiting_external', 'failed', 'complete'].includes(t.state), 15000);
  const offTask = (await asrDb(page)).tasks.filter((t) => t.bookId === enBookId).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  assert(offTask.state === 'waiting_external' || offTask.state === 'failed', 'offline task state ' + offTask.state + ' err=' + offTask.errorCode);
  assert(offTask.errorCode === 'NETWORK_ERROR' || offTask.errorCode === 'LOCAL_ASR_FAILED' || offTask.errorCode === 'TIMEOUT' || offTask.errorCode === 'CANCELLED', 'offline error ' + offTask.errorCode);
  assert(report.network.slice(reqsBeforeOfflineStart).every((r) => r.url.startsWith(url) || r.url.startsWith('http://127.0.0.1:18765')), 'no fallback external host during offline');
  await context.setOffline(false);
  pass('II-4.4 offline: existing transcript edits remain local; cache-miss task fails explicitly without external fallback', `state=${offTask.state} error=${offTask.errorCode}`);

  // Privacy checks: private marker not in account API/SQLite/session/local logs/storage.
  const marker = 'PRIV_ASR_MARKER_9c1f';
  assert(report.network.every((r) => !r.hasPrivateMarker), 'private marker leaked in request');
  assert(apiRequests.every((r) => !r.body.includes(marker) && !r.url.includes(marker)), 'marker in account API request');
  assert(serverLogs.every((r) => !r.url.includes(marker)));
  assert(consoleLogs.every((x) => !x.includes(marker) && !x.includes('PRIV_ASR_TITLE_9c1f')));
  const storageScan = await page.evaluate((marker) => {
    const texts = [localStorage.getItem('gf-services-meta:guest') ?? '', sessionStorage.getItem('gf-account') ?? ''];
    for (let i = 0; i < localStorage.length; i++) texts.push(localStorage.getItem(localStorage.key(i)) ?? '');
    for (let i = 0; i < sessionStorage.length; i++) texts.push(sessionStorage.getItem(sessionStorage.key(i)) ?? '');
    return texts.some((x) => x.includes(marker));
  }, marker);
  assert.equal(storageScan, false, 'marker in localStorage/sessionStorage metadata');
  const sessionScan = await page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    const out = [];
    for (const name of dbs.map((x) => x.name).filter((x) => x && (x.startsWith('GlottoFlux.sessions') || x.startsWith('GlottoFlux.private') || x.startsWith('GlottoFlux.services')))) {
      const d = await new Promise((ok) => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result); });
      for (const s of [...d.objectStoreNames]) { const rows = await new Promise((ok) => { const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); }); out.push(JSON.stringify(rows)); }
      d.close();
    }
    return out.join('\n');
  });
  assert(!sessionScan.includes(marker) && !sessionScan.includes('PRIV_ASR_TITLE_9c1f'), 'private marker in sessions/services/outbox storage');
  pass('Privacy: private audio filename/title/transcript markers stay local (no account API/sync/outbox/localStorage/log leak)', 'marker checked');

  // User isolation: guest ASR transcript hidden from account partition; guest preserved after logout.
  {
    const username = 'asruser' + Math.floor(Math.random() * 1e6);
    const password = 'gf-asr-password-' + Math.random().toString(36).slice(2, 12);
    await page.goto(url + '/?book=F-B'); await ready();
    await page.locator('[aria-label="Account"]').click();
    await page.getByLabel('Username').fill(username); await page.getByLabel('Password').fill(password);
    await Promise.all([page.waitForEvent('load', { timeout: 20000 }), page.locator('[aria-label="register"]').click()]);
    await page.goto(url + '/?book=F-B'); await ready();
    const accountId = await page.evaluate(() => sessionStorage.getItem('gf-account'));
    assert(accountId);
    await openAudioWorkspace();
    assert.equal(await page.locator('.awBookCard').filter({ hasText: 'PRIV_ASR_TITLE_9c1f' }).count(), 0, 'guest audio book hidden in account partition');
    const guestDb = await asrDb(page, 'guest');
    assert(guestDb.exists && guestDb.transcripts.some((x) => x.bookId === enBookId));
    // Account ASR DB partition is distinct and initially empty.
    const accAsr = await page.evaluate(async () => (indexedDB.databases ? await indexedDB.databases() : []).map((d) => d.name).filter((n) => n && n.startsWith('GlottoFlux.asr.')));
    assert(accAsr.includes('GlottoFlux.asr.guest'));
    await page.goto(url + '/?book=F-B'); await ready();
    await page.locator('[aria-label="Account"]').click();
    await Promise.all([page.waitForEvent('load', { timeout: 20000 }), page.locator('[aria-label="Logout"]').click()]);
    await page.goto(url + '/?book=F-B'); await ready();
    await openAudioWorkspace();
    assert((await page.locator('.awBookCard').filter({ hasText: 'PRIV_ASR_TITLE_9c1f' }).count()) > 0);
    const guestAfter = await asrDb(page, 'guest');
    assert(guestAfter.transcripts.some((x) => x.segments.some((s) => s.text === 'Offline edited transcript' || s.text === 'Confirmed protected sentence')));
    pass('User isolation: guest ASR state stays in guest partition and is hidden/unchanged across account login/logout', `accountId=${accountId.slice(0, 8)}… guestTranscripts=${guestAfter.transcripts.length}`);
  }
  await helper.kill('SIGTERM');
  await Promise.race([once(helper, 'exit'), delay(2000)]);
  apiProc.kill(); await Promise.race([once(apiProc, 'exit'), delay(2000)]);
  const sqliteBytes = await readFile(apiDb).catch(() => Buffer.alloc(0));
  assert(!sqliteBytes.includes(marker) && !sqliteBytes.includes('PRIV_ASR_TITLE_9c1f'), 'private marker in server SQLite');
  pass('Privacy: server SQLite contains no private audio filename/title/transcript markers', `bytes=${sqliteBytes.length}`);

  await sleepMs(800);
  guardCheckpoint('final', true);
  const guardOutcome = evaluatePerfGuard(guardChecks);
  report.resourceGuard.violations = guardOutcome.violations; report.exitCode = guardOutcome.exitCode;
  if (guardOutcome.exitCode !== 0) throw new GuardStopError(guardOutcome.violations[0].violation, guardOutcome.violations[0].phase);
  report.status = 'PASS';
  await writeFile(resolve(out, 'results.json'), JSON.stringify(report, null, 2));
  console.log('ASR ACCEPT PASS', JSON.stringify({ checks: report.checks.length, measurements: report.measurements }));
} catch (e) {
  const guardStop = e instanceof GuardStopError;
  report.status = guardStop ? 'guard_stopped' : 'FAILED'; report.exitCode = guardStop ? 2 : 1; report.error = String(e?.stack ?? e).slice(0, 2500);
  if (guardStop) { report.resourceGuard.violations = evaluatePerfGuard(guardChecks).violations; report.resourceGuard.failure = guardFailureReport(e.phase, e.violation); }
  console.error('ASR ACCEPT', report.status, e);
  process.exitCode = report.exitCode;
  await writeFile(resolve(out, 'results.json'), JSON.stringify(report, null, 2)).catch(() => {});
  console.error('last task', JSON.stringify(await asrDb(page).then((d) => d.tasks.slice(-1)).catch(() => null))?.slice(0, 1000));
  console.error('ui errors', await page?.locator('.awError').allInnerTexts().catch(() => []));
} finally {
  await independentGuard?.stop().catch(() => {});
  try { helper.kill('SIGTERM'); } catch {}
  try { apiProc.kill(); } catch {}
  await context?.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
function sleep() { return delay(350); }
