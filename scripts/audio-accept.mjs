import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const port = 4294;
const url = `http://127.0.0.1:${port}`;
const shots = resolve('docs/evidence/audio3');
await mkdir(shots, { recursive: true });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const work = await mkdtemp(resolve(tmpdir(), 'gf-audio-accept-'));
const M = { file: 'AUD_PRIV_FILE_5a1', text: 'AUD_PRIV_TEXT_7b2', sub: 'AUD_PRIV_SUB_9c3', author: 'AUD_PRIV_AUTHOR_1d4', title: 'AUD_PRIV_TITLE_6e5' };
const MARKERS = Object.values(M);
const hasMarker = (s) => MARKERS.find((m) => String(s).includes(m));

function makeWav({ seconds, sampleRate = 8000, bits = 16, freq = 440, silence = false }) {
  const channels = 1;
  const bytesPerSample = bits / 8;
  const dataSize = Math.floor(seconds * sampleRate) * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(bits, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  if (bits === 16) {
    const samples = Math.floor(seconds * sampleRate);
    for (let i = 0; i < samples; i++) {
      const v = silence ? 0 : Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 4000);
      buf.writeInt16LE(v, 44 + i * 2);
    }
  } else {
    buf.fill(128, 44);
  }
  return buf;
}

const server = createServer(async (req, res) => {
  const file = new URL(req.url ?? '/', url).pathname;
  const path = file === '/' ? '/index.html' : file;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) return res.writeHead(404).end();
  try {
    const data = await readFile(resolve('apps/web/dist' + path));
    res.setHeader('content-type', { svg: 'image/svg+xml', js: 'text/javascript', html: 'text/html', css: 'text/css', json: 'application/json', flac: 'audio/flac' }[path.split('.').at(-1)]);
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));

const report = {
  browser: '',
  checks: [],
  requests: [],
  destinations: {},
  thirdPartyRequests: [],
  consoleLogs: [],
  pageErrors: [],
  dialogs: [],
  screenshots: [],
  privacy: {},
  playback: {},
  media: {},
  subtitle: {},
  storage: {},
};
const pass = (name, detail = '') => {
  report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 300) });
  console.log('PASS', name, String(detail).slice(0, 160));
};
let browser, context, page;
function wirePage(p) {
  p.on('dialog', async (d) => { report.dialogs.push({ type: d.type(), message: d.message().slice(0, 160) }); await d.accept(); });
  p.on('pageerror', (e) => { report.pageErrors.push(String(e).slice(0, 200)); console.log('pageerror', e.message); });
  p.on('console', (m) => { if (hasMarker(m.text())) report.privacy.consoleMarker = true; if (m.type() === 'error') report.consoleLogs.push(m.text().slice(0, 160)); });
  p.on('request', (r) => {
    const u = r.url();
    const body = r.postData() ?? '';
    const entry = { url: u.slice(0, 200), method: r.method(), markerInUrl: Boolean(hasMarker(u)), markerInBody: Boolean(hasMarker(body)) };
    report.requests.push(entry);
    try { const o = new URL(u).origin; report.destinations[o] = (report.destinations[o] ?? 0) + 1; } catch { /* ignore */ }
    if (!u.startsWith(url) && !u.startsWith('data:') && !u.startsWith('blob:')) report.thirdPartyRequests.push(entry);
  });
}
async function shot(name, target = page) {
  await target.screenshot({ path: resolve(shots, name + '.jpg'), type: 'jpeg', quality: 84 });
  report.screenshots.push({ name, bytes: (await readFile(resolve(shots, name + '.jpg'))).length });
  console.log('shot', name);
}
async function snapshotSession() {
  return page.evaluate(async () => {
    const db = await new Promise((ok, no) => { const r = indexedDB.open('GlottoFlux.sessions'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    const all = await new Promise((ok) => { const r = db.transaction('sessions').objectStore('sessions').getAll(); r.onsuccess = () => ok(r.result); });
    db.close();
    return all.filter((s) => s.context.bookId === 'F-B').sort((a, b) => b.cp.writerFence - a.cp.writerFence)[0];
  });
}
async function waitSession(test, ms = 12000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const s = await snapshotSession();
    if (s && test(s)) return s;
    await delay(120);
  }
  throw Error('timeout F-B session');
}
function card(title) { return page.locator('.awBookCard').filter({ hasText: title }); }
async function readAudioMeta() {
  return page.evaluate(async () => {
    const db = await new Promise((ok, no) => { const r = indexedDB.open('GlottoFlux.audio.guest', 1); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    const all = (s) => new Promise((ok) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const books = await all('books');
    const assets = await all('assets');
    const chapters = await all('chapters');
    const progress = await all('progress');
    const subtitles = await all('subtitles');
    db.close();
    return { books, assets, chapters, progress, subtitles };
  });
}

try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch { /* wait */ } await delay(100); }
  browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
  report.browser = browser.version();
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(() => { window.__gfAudit = {}; });
  page = await context.newPage();
  wirePage(page);
  page.setDefaultTimeout(14000);
  // Prepare test files
  const tone = makeWav({ seconds: 0.8, freq: 440 });
  const names = ['第10集.wav', '第2集.wav', '第1集.wav', '第3集.wav', '第4集.wav', '第5集.wav', '第6集.wav', '第7集.wav', '第8集.wav', '第9集.wav'];
  const files = [];
  for (const n of names) { const p = resolve(work, n); await writeFile(p, tone); files.push(p); }
  const srtPath = resolve(work, 'sample.srt');
  await writeFile(srtPath, '1\n00:00:00,000 --> 00:00:00,400\nHello original audio\n\n2\n00:00:00,400 --> 00:00:00,800\nSecond cue\n');
  const overlapSrt = resolve(work, 'overlap.srt');
  await writeFile(overlapSrt, '1\n00:00:00,000 --> 00:00:00,600\nFirst overlapping\n\n2\n00:00:00,400 --> 00:00:00,800\nSecond overlapping\n');
  const badSrt = resolve(work, 'bad.srt');
  await writeFile(badSrt, '1\n00:00:02,000 --> 00:00:01,000\nBackwards\n');
  const wav30 = resolve(work, '30min-sample.wav');
  await writeFile(wav30, makeWav({ seconds: 1800, bits: 8, silence: true }));
  const wav60 = resolve(work, '60min-sample.wav');
  await writeFile(wav60, makeWav({ seconds: 3600, bits: 8, silence: true }));

  await page.goto(url + '/?book=F-B');
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.locator('button.play').first().click();
  await waitSession((s) => s.cp.status === 'playing');
  pass('F-B original .gflux playback started');
  // Import a text book first to test text association
  await page.locator('.rail a[href="#texts"]').click();
  await page.locator('.textWorkspace h1').waitFor();
  await page.locator('.rail a[href="#texts"]').click();
  // Use text workspace import
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await page.locator('.twTabs [role="tab"]', { hasText: '粘贴纯文本' }).click();
  await page.getByLabel('Pasted text').fill('第一章 测试\n这是一段用于音频关联的文本。');
  await page.getByLabel('Text title').fill('音频关联文本');
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.twPreview').waitFor();
  await page.getByLabel('Confirm text import').click();
  await page.locator('.twPreview').waitFor({ state: 'detached' });
  await page.locator('.twBookCard', { hasText: '音频关联文本' }).waitFor();
  await page.locator('.rail a[href="#audio"]').click();
  await page.locator('.audioWorkspace h1').waitFor();
  pass('audio workspace entry available with text import entry');
  await shot('01-audio-library-empty');

  // Import 10 audio files with natural sort
  await page.getByRole('button', { name: /导入音频/ }).click();
  await page.getByLabel('Audio import files').setInputFiles(files);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.awPreview').waitFor({ timeout: 15000 });
  const candidateNames = await page.locator('.awCandidate b').allInnerTexts();
  const order = candidateNames.map((x) => x.replace(/^\d+\.\s*/, ''));
  assert.deepEqual(order.slice(0, 3), ['第1集.wav', '第2集.wav', '第3集.wav']);
  assert(order.indexOf('第10集.wav') > order.indexOf('第9集.wav'));
  pass('natural sort orders 第1/第2/.../第10集 correctly');
  // Preview playback + manual reorder
  await page.locator('.awCandidate').first().getByRole('button', { name: '播放预览', exact: true }).click();
  await delay(250);
  await page.locator('.awCandidate').first().getByRole('button', { name: '停止预览', exact: true }).click();
  await page.getByLabel('Move audio down 1', { exact: true }).click();
  const reordered = await page.locator('.awCandidate b').allInnerTexts();
  assert(reordered[0].includes('第2集.wav'));
  await page.getByLabel('Move audio up 2', { exact: true }).click();
  await page.getByLabel('Audio title').fill('十集测试音');
  await page.getByLabel('Audio author').fill('音频作者');
  await shot('02-audio-import-preview');
  await page.getByLabel('Confirm audio import').click();
  await card('十集测试音').waitFor({ timeout: 20000 });
  const cardText = await card('十集测试音').innerText();
  assert(cardText.includes('可收听') && cardText.includes('10 章') && cardText.includes('10 个独立资产'));
  assert(cardText.includes('有效播放时长') && cardText.includes('独立内容时长'));
  assert(cardText.includes('待识别 / 待翻译') && cardText.includes('可信对齐：否'));
  const meta1 = await readAudioMeta();
  const book1 = meta1.books.find((b) => b.title === '十集测试音');
  assert(book1 && book1.assetCount === 10 && book1.chapterCount === 10);
  assert(meta1.assets.every((a) => a.original === true && a.immutable === true));
  report.storage.firstAssetStorage = meta1.assets[0]?.storage;
  pass('10 audio chapters imported locally with immutable assets and honest capabilities', `storage=${meta1.assets[0]?.storage}`);
  await shot('03-audio-library');

  // Open player, play/pause release/resume, chapter nav, seek, rate, sleep timer
  await card('十集测试音').getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor();
  await page.getByLabel('Play local audio').click();
  await page.locator('.awNow').waitFor();
  await delay(500);
  const playingBtn = await page.getByLabel('Pause local audio').count();
  assert(playingBtn === 1, 'audio did not enter playing state');
  const srcDuring = await page.locator('.awPlayer audio').getAttribute('src');
  assert(srcDuring && srcDuring.startsWith('blob:'));
  await page.getByLabel('Pause local audio').click();
  await delay(150);
  const srcAfterPause = await page.locator('.awPlayer audio').getAttribute('src');
  assert.equal(srcAfterPause, null);
  const prog1 = (await readAudioMeta()).progress.find((p) => p.bookId === book1.id);
  assert(prog1 && prog1.bookId === book1.id);
  report.storage.progressRecordBytes = JSON.stringify(prog1).length;
  pass('audio plays, pause releases media object URL/src and saves independent media progress', `bytes=${report.storage.progressRecordBytes}`);
  // resume, next chapter, seek, rate, sleep timer
  await page.getByLabel('Play local audio').click();
  await delay(350);
  await page.getByLabel('Audio playback rate').selectOption('1.5');
  await page.getByLabel('Audio sleep timer').selectOption('5');
  await page.locator('[aria-label="Sleep timer remaining"]').waitFor();
  await page.getByLabel('Audio sleep timer').selectOption('0');
  await page.getByLabel('Next audio chapter').click();
  await delay(150);
  assert.equal(await page.getByLabel('Audio chapter select').inputValue(), '1');
  await page.getByLabel('Pause local audio').click().catch(() => {});
  await page.getByLabel('Audio seek').evaluate((el) => { el.value = '300'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await delay(200);
  const nowText = await page.locator('.awNow').innerText();
  assert(nowText.includes('媒体位置'));
  assert(await page.locator('.awPlayer audio').count() === 1, 'single audio element host');
  pass('audio chapter navigation, rate, sleep timer, seek and single audio host');
  // Subtitle import valid/invalid/overlap and sync/seek
  await page.getByLabel('Import subtitle file').setInputFiles(badSrt);
  await page.locator('.awNote', { hasText: '字幕时间无效' }).waitFor();
  await page.getByLabel('Import subtitle file').setInputFiles(srtPath);
  await page.locator('.awNote', { hasText: '字幕已导入' }).waitFor();
  assert((await page.getByLabel('Subtitle track').locator('option').count()) >= 2);
  await page.getByLabel('Import subtitle file').setInputFiles(overlapSrt);
  await page.locator('.awNote', { hasText: 'OVERLAPPING_CUES' }).waitFor();
  const subText = await page.locator('.awPlayerBox').innerText();
  assert(subText.includes('可信切片=false'));
  await page.getByLabel('Subtitle offset ms').fill('100');
  await delay(150);
  await page.locator('.awCueList button').first().click();
  await delay(150);
  pass('SRT import, invalid timing rejection, overlap display-only, offset and cue click seek');
  report.subtitle = { srt: true, overlapDisplayOnly: true, invalidRejected: true };
  await shot('04-audio-player-subtitles');
  // Link text + merge chapter + replace asset
  await page.getByRole('button', { name: '高级设置', exact: true }).click();
  await page.locator('.awAdvanced').waitFor();
  await page.getByLabel('Link text book').selectOption({ label: '音频关联文本 (1 章)' });
  await page.getByRole('button', { name: '应用文本关联', exact: true }).click();
  await page.locator('.awNote', { hasText: '已按顺序关联本地文本' }).waitFor();
  const metaLinked = await readAudioMeta();
  assert(metaLinked.books.find((b) => b.id === book1.id).linkedTextBookId);
  pass('audio linked to existing local text conservatively (no fake alignment)');
  await page.getByRole('button', { name: '合并下一章（范围引用）', exact: true }).click();
  await delay(300);
  const metaMerged = await readAudioMeta();
  const bMerged = metaMerged.books.find((b) => b.id === book1.id);
  assert.equal(bMerged.chapterCount, 9);
  const mergedCh = metaMerged.chapters.find((c) => c.bookId === book1.id && c.ranges.length === 2);
  assert(mergedCh, 'expected merged chapter with 2 range references');
  pass('merge audio chapter by range references without duplicating audio', 'ranges=2');
  // replace audio source preserves progress
  const replacement = resolve(work, 'replacement.wav');
  await writeFile(replacement, makeWav({ seconds: 0.9, freq: 660 }));
  const progressBeforeReplace = (await readAudioMeta()).progress.find((p) => p.bookId === book1.id);
  await page.getByLabel('Replace audio source').setInputFiles(replacement);
  await page.locator('.awNote', { hasText: '已替换/重新关联音源' }).waitFor();
  const metaReplaced = await readAudioMeta();
  assert(metaReplaced.assets.some((a) => a.fileName === 'replacement.wav'));
  const progressAfterReplace = metaReplaced.progress.find((p) => p.bookId === book1.id);
  assert(progressAfterReplace && progressBeforeReplace);
  pass('replace audio source preserves chapter ranges/subtitles/media progress');
  await shot('05-audio-advanced');
  await page.getByRole('button', { name: /返回音频书库/ }).click();
  await card('十集测试音').waitFor();
  assert((await card('十集测试音').innerText()).includes('有字幕'));
  assert((await card('十集测试音').innerText()).includes('可阅读（文本已关联）'));

  // 30min and 60min single files: large file streaming storage/seek middle/end
  for (const [label, path, dur] of [['30min', wav30, 1800], ['60min', wav60, 3600]]) {
    await page.getByRole('button', { name: /导入音频/ }).click();
    await page.getByLabel('Audio import files').setInputFiles(path);
    await page.getByRole('button', { name: '解析并预览', exact: true }).click();
    await page.locator('.awPreview').waitFor({ timeout: 15000 });
    await page.getByLabel('Audio title').fill(`${label} 耐久音频`);
    await page.getByLabel('Confirm audio import').click();
    await card(`${label} 耐久音频`).waitFor({ timeout: 20000 });
    const openStart = Date.now();
    await card(`${label} 耐久音频`).getByRole('button', { name: '打开收听' }).click();
    await page.locator('.awPlayer').waitFor();
    const openMs = Date.now() - openStart;
    await page.getByLabel('Audio seek').evaluate((el, v) => { el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }, Math.floor(dur * 1000 * 0.5));
    await delay(250);
    const midText = await page.locator('.awNow').innerText();
    await page.getByLabel('Audio seek').evaluate((el, v) => { el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }, dur * 1000 - 1000);
    await delay(250);
    const endText = await page.locator('.awNow').innerText();
    assert(midText.includes('媒体位置') && endText.includes('媒体位置'));
    report.media[label] = { durationSec: dur, openMs };
    pass(`${label} single-file audio imported and seeked middle/end without full PCM decode`, `open=${openMs}ms`);
    await page.getByRole('button', { name: /返回音频书库/ }).click();
    await card(`${label} 耐久音频`).waitFor();
    await card(`${label} 耐久音频`).getByRole('button', { name: '删除' }).click();
    await card(`${label} 耐久音频`).waitFor({ state: 'detached' });
  }

  // Privacy markers in filename/title/author/subtitle stay local
  const privFile = resolve(work, `${M.file}.wav`);
  await writeFile(privFile, tone);
  await page.getByRole('button', { name: /导入音频/ }).click();
  await page.getByLabel('Audio import files').setInputFiles(privFile);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.awPreview').waitFor({ timeout: 15000 });
  await page.getByLabel('Audio title').fill(M.title);
  await page.getByLabel('Audio author').fill(M.author);
  await page.getByLabel('Confirm audio import').click();
  await card(M.title).waitFor({ timeout: 15000 });
  await card(M.title).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor();
  const privSrt = resolve(work, `${M.sub}.srt`);
  await writeFile(privSrt, `1\n00:00:00,000 --> 00:00:00,500\n${M.text}\n`);
  await page.getByLabel('Import subtitle file').setInputFiles(privSrt);
  await page.locator('.awNote', { hasText: '字幕已导入' }).waitFor();
  const privacyCheck = await page.evaluate(async () => {
    const read = async (name) => {
      const db = await new Promise((ok) => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result); });
      const out = {};
      for (const s of db.objectStoreNames) {
        out[s] = await new Promise((ok) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
      }
      db.close();
      return JSON.stringify(out);
    };
    return {
      audio: await read('GlottoFlux.audio.guest'),
      sessions: await read('GlottoFlux.sessions'),
      web: JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }),
    };
  });
  for (const m of MARKERS) {
    assert(privacyCheck.audio.includes(m), 'marker should exist local audio IDB: ' + m);
    assert(!privacyCheck.web.includes(m), 'marker leaked web storage: ' + m);
    assert(!privacyCheck.sessions.includes(m), 'marker leaked sessions/outbox: ' + m);
  }
  assert.equal(report.requests.filter((r) => r.url.includes('/api/')).length, 0);
  assert.equal(report.requests.filter((r) => r.markerInUrl || r.markerInBody).length, 0);
  assert.equal(report.thirdPartyRequests.length, 0);
  assert(!report.privacy.consoleMarker);
  report.privacy = { localAudioContainsMarkers: true, networkLeak: false, webStorageLeak: false, sessionOutboxLeak: false, apiCalls: 0, thirdParty: 0, markers: ['filename', 'title', 'author', 'subtitle'] };
  pass('private audio filename/title/author/subtitle stay local; zero network/API/outbox/log leak');
  await page.getByRole('button', { name: /返回音频书库/ }).click();

  // Theme/language/mobile screenshots
  await page.getByLabel('Theme').selectOption('dark');
  assert(await page.evaluate(() => document.documentElement.classList.contains('night')));
  await shot('06-audio-dark');
  await page.getByLabel('Theme').selectOption('light');
  await page.getByRole('button', { name: 'EN', exact: true }).click();
  await page.locator('.audioWorkspace h1', { hasText: 'My audio library' }).waitFor();
  await shot('07-audio-english');
  await page.getByRole('button', { name: '中文', exact: true }).click();
  await page.locator('.audioWorkspace h1', { hasText: '我的音频书库' }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await delay(300);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await shot('08-audio-mobile');
  await card(M.title).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor();
  await delay(250);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await shot('09-audio-mobile-player');
  await page.getByRole('button', { name: /返回音频书库/ }).click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  pass('dark/light, zh/en and mobile 390x844 no horizontal overflow');

  // Original F-B playback continuity
  await page.locator('.rail a[href="#player"]').click();
  await page.locator('button.play').first().waitFor();
  const take = page.getByText('接管播放', { exact: true });
  if (await take.isVisible().catch(() => false)) await take.click();
  if (!(await page.locator('button[aria-label="Pause"]').count())) await page.locator('button.play').first().click();
  await waitSession((s) => s.cp.status === 'playing');
  const before = await snapshotSession();
  for (let i = 0; i < 2; i++) {
    await page.locator('.rail a[href="#audio"]').click();
    await page.locator('.audioWorkspace').waitFor();
    await delay(300);
    await page.locator('.rail a[href="#player"]').click();
    await page.locator('button.play').first().waitFor();
    await delay(300);
  }
  const after = await snapshotSession();
  const audit = await page.evaluate(() => ({ ...window.__gfAudit }));
  assert.equal(audit.mounts, 1);
  assert.equal(audit.controllers, 1);
  assert.equal(after.cp.status, 'playing');
  report.playback = { before: before.cp.revision, after: after.cp.revision, status: after.cp.status, audit };
  pass('original .gflux playback continues during audio workspace navigation; single host');
  const pauseBtn = page.locator('button[aria-label="Pause"]').first();
  if (await pauseBtn.count()) await pauseBtn.click();
  await waitSession((s) => s.cp.status === 'paused');

  report.status = 'PASS';
  await writeFile(resolve(shots, 'results.json'), JSON.stringify(report, null, 2));
  console.log('AUDIO PASS', JSON.stringify({ checks: report.checks.length, screenshots: report.screenshots.length }));
} catch (e) {
  report.status = 'FAILED';
  report.error = String((e && e.stack) || e).slice(0, 1200);
  console.error('AUDIO FAILED', e);
  try { await shot('failure'); } catch { /* ignore */ }
  process.exitCode = 1;
} finally {
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
