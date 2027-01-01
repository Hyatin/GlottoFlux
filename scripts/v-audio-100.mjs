import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const port = 4303, url = `http://127.0.0.1:${port}`, out = resolve('docs/evidence/phase-ii-v');
await mkdir(out, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-v-audio100-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], files: 100, mp3: 0, wav: 0, status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 220)); };
function wav(seconds, freq = 440, sr = 8000) {
  const samples = Math.floor(seconds * sr), size = samples * 2, b = Buffer.alloc(44 + size);
  b.write('RIFF', 0); b.writeUInt32LE(36 + size, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(size, 40);
  for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / sr) * 3000), 44 + i * 2);
  return b;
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
report.browser = browser.version();
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.on('dialog', (d) => d.accept());
page.on('pageerror', (e) => console.log('pageerror', e.message));
page.setDefaultTimeout(120000);
async function db() {
  return page.evaluate(async () => {
    const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = async (s) => new Promise((ok) => { const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const o = { books: await all('books'), assets: await all('assets'), chapters: await all('chapters'), progress: await all('progress'), staging: await all('staging') };
    d.close(); return o;
  });
}
async function setSeek(value) {
  for (let i = 0; i < 3; i++) {
    await page.getByLabel('Audio seek').evaluate((el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v));
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    await delay(150);
    const ok = await page.evaluate((v) => { const a = document.querySelector('.awPlayer audio'); return a && !a.seeking && Math.abs(Math.round(a.currentTime * 1000) - v) < 120; }, value);
    if (ok) return true;
  }
  return false;
}
async function openBook() {
  await page.locator('.awBookCard').filter({ hasText: '100 Episodes' }).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor({ timeout: 30000 });
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 20000 });
  await delay(250);
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  const ffmpeg = process.env.GF_FFMPEG ?? '/usr/bin/ffmpeg';
  const files = [];
  for (let n = 1; n <= 100; n++) {
    if (n % 10 === 0) {
      const p = resolve(work, `第${n}集.mp3`);
      execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${300 + n}:duration=1.2`, '-ar', '22050', '-ac', '1', '-b:a', '64k', p], { stdio: 'ignore' });
      files.push({ n, p, ext: 'mp3' }); report.mp3++;
    } else {
      const p = resolve(work, `第${n}集.wav`);
      await writeFile(p, wav(1.2, 300 + n));
      files.push({ n, p, ext: 'wav' }); report.wav++;
    }
  }
  assert.equal(files.length, 100);
  report.mp3SampleBytes = (await readFile(files[9].p)).length;
  await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor();
  const t0 = Date.now();
  await page.getByRole('button', { name: /导入音频/ }).click();
  // Provide reversed order to prove natural sort in UI.
  await page.getByLabel('Audio import files').setInputFiles(files.map((f) => f.p).reverse());
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.awPreview').waitFor({ timeout: 120000 });
  const previewMs = Date.now() - t0;
  const candidateNames = (await page.locator('.awCandidate b').allInnerTexts()).map((x) => x.replace(/^\d+\.\s*/, ''));
  assert.equal(candidateNames.length, 100, '100 candidates previewed');
  const nums = candidateNames.map((x) => Number((/第(\d+)集/.exec(x) ?? [])[1]));
  assert.deepEqual(nums, Array.from({ length: 100 }, (_, i) => i + 1), 'natural numeric order 1..100: ' + JSON.stringify(nums.slice(0, 12)));
  const mp3Candidates = candidateNames.filter((x) => x.endsWith('.mp3')).length;
  assert.equal(mp3Candidates, 10);
  assert(candidateNames[9].includes('第10集.mp3'), '10th is real MP3');
  assert(candidateNames[99].includes('第100集.mp3'), '100th is MP3');
  pass('V04 100 independent audio files (90 WAV + 10 real MP3) natural-sorted 1..100 in preview UI', `preview=${previewMs}ms mp3FirstBytes=${report.mp3SampleBytes} order0=${candidateNames[0]} order9=${candidateNames[9]} order99=${candidateNames[99]}`);
  await page.locator('.awCandidate').first().getByRole('button', { name: '播放预览', exact: true }).click();
  await delay(250);
  const previewPlaying = await page.locator('.awCandidate').first().getByRole('button', { name: '停止预览', exact: true }).count();
  assert.equal(previewPlaying, 1);
  await page.locator('.awCandidate').first().getByRole('button', { name: '停止预览', exact: true }).click();
  await page.getByLabel('Audio title').fill('100 Episodes');
  await page.getByLabel('Confirm audio import').click();
  await page.locator('.awBookCard').filter({ hasText: '100 Episodes' }).waitFor({ timeout: 180000 });
  const importMs = Date.now() - t0;
  const m = await db();
  const book = m.books.find((b) => b.title === '100 Episodes'); assert(book);
  assert.equal(book.chapterCount, 100); assert.equal(book.assetCount, 100);
  const assets = m.assets.filter((a) => a.bookId === book.id);
  assert.equal(assets.length, 100);
  assert.equal(assets.filter((a) => a.format === 'mp3').length, 10);
  assert.equal(assets.filter((a) => a.format === 'wav').length, 90);
  assert(assets.every((a) => a.storage === 'opfs' && a.original && a.immutable));
  assert.equal(m.staging.length, 0);
  pass('V04 batch imported 100 chapters/assets locally incl real MP3', `importMs=${importMs} assets=${assets.length} mp3=${assets.filter((a) => a.format === 'mp3').length} storage=opfs staging=0`);
  await openBook();
  const chapterOptions = await page.getByLabel('Audio chapter select').locator('option').count();
  assert.equal(chapterOptions, 100);
  await page.getByLabel('Audio chapter select').selectOption('49'); await delay(300);
  let prog = (await db()).progress.find((p) => p.bookId === book.id);
  assert.equal(prog.chapterIndex, 49);
  await page.getByLabel('Audio chapter select').selectOption('99'); await delay(300);
  prog = (await db()).progress.find((p) => p.bookId === book.id);
  assert.equal(prog.chapterIndex, 99);
  await page.getByLabel('Next audio chapter').isDisabled().then((d) => assert.equal(d, true, 'last chapter has no next'));
  // Auto cross-chapter from chapter 0 near end.
  await page.getByLabel('Audio chapter select').selectOption('0'); await delay(350);
  const dur0 = assets.find((a) => a.fileName.includes('第1集'))?.durationMs ?? 1200;
  await setSeek(Math.max(0, dur0 - 350));
  await page.getByLabel('Play local audio').click();
  await page.waitForFunction(() => {
    const sel = document.querySelector('[aria-label="Audio chapter select"]');
    return sel && Number(sel.value) >= 1;
  }, null, { timeout: 8000 });
  await page.getByLabel('Pause local audio').click().catch(() => {});
  await delay(350);
  prog = (await db()).progress.find((p) => p.bookId === book.id);
  assert(prog.chapterIndex >= 1, 'auto crossed chapter: ' + JSON.stringify(prog));
  const expectedAsset = m.chapters.find((c) => c.bookId === book.id && c.index === prog.chapterIndex)?.ranges[0]?.assetId;
  assert.equal(prog.assetId, expectedAsset, 'progress follows current chapter asset identity');
  await delay(200);
  pass('V04 chapter nav 0/49/99 and automatic cross-chapter boundary via real playback', `autoChapter=${prog.chapterIndex} asset=${prog.assetId.slice(0, 12)}`);
  // Restore at chapter 50 after pause + reload.
  await page.getByLabel('Audio chapter select').selectOption('50'); await delay(350);
  await setSeek(500);
  await page.getByLabel('Play local audio').click(); await delay(350);
  await page.getByLabel('Pause local audio').click(); await delay(350);
  const before = (await db()).progress.find((p) => p.bookId === book.id);
  assert.equal(before.chapterIndex, 50);
  await page.getByRole('button', { name: /返回音频书库/ }).click();
  await page.locator('.awBookCard').filter({ hasText: '100 Episodes' }).waitFor();
  await page.reload(); await page.locator('.audioWorkspace h1').waitFor();
  await openBook();
  const restored = (await db()).progress.find((p) => p.bookId === book.id);
  const selAfter = Number(await page.getByLabel('Audio chapter select').inputValue());
  assert.equal(selAfter, 50);
  assert.equal(restored.assetId, before.assetId);
  assert(Math.abs(restored.offsetInRangeMs - before.offsetInRangeMs) < 400, JSON.stringify({ before: before.offsetInRangeMs, restored: restored.offsetInRangeMs }));
  pass('V04 reload restores chapter 50 offset/asset identity', `offset=${restored.offsetInRangeMs} asset=${restored.assetId.slice(0, 12)}`);
  report.measurements = { previewMs, importMs, chapterOptions, dur0, autoChapter: prog.chapterIndex, restoredChapter: selAfter, restoredOffsetMs: restored.offsetInRangeMs, assetsByFormat: { mp3: 10, wav: 90 }, storage: 'opfs' };
  report.status = 'PASS';
  await writeFile(resolve(out, 'v-audio-100.json'), JSON.stringify(report, null, 2));
  console.log('V-AUDIO-100 PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 2000);
  console.error('V-AUDIO-100 FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'v-audio-100.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
