import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
const port = 4290, url = `http://127.0.0.1:${port}`, out = resolve(process.env.GF_AUDIO_RECOVERY_OUT ?? 'docs/evidence/audio3v');
await mkdir(out, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-rec-')); const profile = await mkdtemp(resolve(tmpdir(), 'gf-rec-profile-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function wav(seconds, bits = 8) { const sr = 8000, bps = bits / 8, size = Math.floor(seconds * sr) * bps, b = Buffer.alloc(44 + size); b.write('RIFF', 0); b.writeUInt32LE(36 + size, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * bps, 28); b.writeUInt16LE(bps, 32); b.writeUInt16LE(bits, 34); b.write('data', 36); b.writeUInt32LE(size, 40); if (bits === 8) b.fill(128, 44); else for (let i = 0; i < Math.floor(seconds * sr); i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / sr) * 3000), 44 + i * 2); return b; }
const server = createServer(async (req, res) => { const p = new URL(req.url ?? '/', url).pathname, path = p === '/' ? '/index.html' : p; if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) return res.writeHead(404).end(); try { res.setHeader('content-type', { svg: 'image/svg+xml', js: 'text/javascript', html: 'text/html', css: 'text/css', json: 'application/json', flac: 'audio/flac' }[path.split('.').at(-1)]); res.end(await readFile(resolve('apps/web/dist' + path))); } catch { res.writeHead(404).end(); } });
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
const report = { startedAt: new Date().toISOString(), browser: '', rates: [], restart: {}, abnormalExit: {}, nonzeroRange: {}, status: '' };
let context, page;
async function launch() { context = await chromium.launchPersistentContext(profile, { executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true, viewport: { width: 1440, height: 1000 } }); page = context.pages()[0] ?? (await context.newPage()); page.on('dialog', (d) => d.accept()); page.setDefaultTimeout(20000); return page; }
async function dbProgress() { return page.evaluate(async () => { const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); }); const all = await new Promise((ok) => { const r = d.transaction('progress').objectStore('progress').getAll(); r.onsuccess = () => ok(r.result); }); d.close(); return all; }); }
async function setRange(label, value) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.getByLabel(label).evaluate((el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v)); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }, value);
    await delay(150);
    const ok = await page.evaluate((v) => { const a = document.querySelector('.awPlayer audio'); return a && Math.abs(Math.round(a.currentTime * 1000) - v) < 100; }, value);
    if (ok) { await delay(150); const stable = await page.evaluate((v) => { const a = document.querySelector('.awPlayer audio'); return a && Math.abs(Math.round(a.currentTime * 1000) - v) < 100; }, value); if (stable) return; }
  }
  console.log('setRange failed', label, value, await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio')?.currentTime * 1000 ?? -1)));
}
async function openBook(title) { await page.locator('.awBookCard').filter({ hasText: title }).getByRole('button', { name: '打开收听' }).click(); await page.locator('.awPlayer').waitFor(); await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 10000 }); await delay(200); await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 5000 }); }
async function measureRelaunch(label) {
  // Close tab (not browser) and reopen; measure saved DB vs actual media seek vs continuation
  const bookId = await page.evaluate(async () => { const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); }); const all = await new Promise((ok) => { const r = d.transaction('books').objectStore('books').getAll(); r.onsuccess = () => ok(r.result); }); d.close(); return all[0]?.id; });
  const progBefore = (await dbProgress()).find((p) => p.bookId === bookId);
  await page.close();
  page = await context.newPage(); page.on('dialog', (d) => d.accept()); page.setDefaultTimeout(20000);
  await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor();
  await openBook('Recovery Audio');
  const progDb = (await dbProgress()).find((p) => p.bookId === bookId);
  const mediaState = await page.evaluate(() => { const a = document.querySelector('.awPlayer audio'); return { currentTimeMs: Math.round(a.currentTime * 1000), readyState: a.readyState, seeking: a.seeking, paused: a.paused }; });
  const restoredOffset = progDb.offsetInRangeMs;
  const relSeekError = mediaState.currentTimeMs - (progDb.rangeStartMs + restoredOffset);
  const persistError = progDb.offsetInRangeMs - progBefore.offsetInRangeMs;
  const rate = progDb.playbackRate;
  await page.getByLabel('Play local audio').click();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && !a.paused && a.currentTime > 0; }, null, { timeout: 5000 });
  const first = await page.evaluate(() => { const a = document.querySelector('.awPlayer audio'); return { timeMs: Math.round(a.currentTime * 1000), offset: Math.round(a.currentTime * 1000) - 0 }; });
  await delay(500);
  const stable = await page.evaluate(() => { const a = document.querySelector('.awPlayer audio'); return { timeMs: Math.round(a.currentTime * 1000), paused: a.paused }; });
  if (await page.getByLabel('Pause local audio').count()) await page.getByLabel('Pause local audio').click();
  await delay(200);
  // Compare first play position to restored seek; allows rate-scaled small advance.
  const firstContinuationError = first.timeMs - mediaState.currentTimeMs;
  return { label, rate, progBeforeOffsetMs: progBefore.offsetInRangeMs, progDbOffsetMs: progDb.offsetInRangeMs, persistErrorMs: persistError, mediaAfterSeekMs: mediaState.currentTimeMs, rangeStartMs: progDb.rangeStartMs, seekErrorMs: relSeekError, firstPlayMs: first.timeMs, firstContinuationErrorMs: firstContinuationError, stablePlayMs: stable.timeMs, assetId: progDb.assetId, rangeId: progDb.rangeId, pausedAfterOpen: mediaState.paused };
}
async function measureReload(label) {
  const bookId = await page.evaluate(async () => { const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); }); const all = await new Promise((ok) => { const r = d.transaction('books').objectStore('books').getAll(); r.onsuccess = () => ok(r.result); }); d.close(); return all[0]?.id; });
  const progBefore = (await dbProgress()).find((p) => p.bookId === bookId);
  await page.reload();
  await page.locator('.audioWorkspace h1').waitFor();
  await openBook('Recovery Audio');
  const progDb = (await dbProgress()).find((p) => p.bookId === bookId);
  const mediaState = await page.evaluate(() => { const a = document.querySelector('.awPlayer audio'); return { currentTimeMs: Math.round(a.currentTime * 1000), readyState: a.readyState, seeking: a.seeking, paused: a.paused }; });
  const restoredOffset = progDb.offsetInRangeMs;
  const relSeekError = mediaState.currentTimeMs - (progDb.rangeStartMs + restoredOffset);
  const persistError = progDb.offsetInRangeMs - progBefore.offsetInRangeMs;
  await page.getByLabel('Play local audio').click();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && !a.paused && a.currentTime > 0; }, null, { timeout: 5000 });
  const first = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  await delay(500);
  const stable = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  if (await page.getByLabel('Pause local audio').count()) await page.getByLabel('Pause local audio').click();
  await delay(200);
  return { label, rate: progDb.playbackRate, progBeforeOffsetMs: progBefore.offsetInRangeMs, progDbOffsetMs: progDb.offsetInRangeMs, persistErrorMs: persistError, mediaAfterSeekMs: mediaState.currentTimeMs, rangeStartMs: progDb.rangeStartMs, seekErrorMs: relSeekError, firstPlayMs: first, firstContinuationErrorMs: first - mediaState.currentTimeMs, stablePlayMs: stable, assetId: progDb.assetId, rangeId: progDb.rangeId, pausedAfterOpen: mediaState.paused };
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  await launch(); report.browser = context.browser()?.version() ?? '';
  const file = resolve(work, 'recovery30.wav'); await writeFile(file, wav(30, 8));
  await page.goto(url + '/?book=F-B'); await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.locator('.rail a[href="#audio"]').click(); await page.locator('.audioWorkspace h1').waitFor();
  await page.getByRole('button', { name: /导入音频/ }).click(); await page.getByLabel('Audio import files').setInputFiles(file);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click(); await page.locator('.awPreview').waitFor();
  await page.getByLabel('Audio title').fill('Recovery Audio'); await page.getByLabel('Confirm audio import').click();
  await page.locator('.awBookCard').filter({ hasText: 'Recovery Audio' }).waitFor({ timeout: 15000 });
  for (const rate of [0.5, 1, 1.25, 1.5, 2, 2.5]) {
    await openBook('Recovery Audio');
    await setRange('Audio seek', 5000);
    await page.getByLabel('Audio playback rate').selectOption(String(rate));
    await page.getByLabel('Play local audio').click(); await delay(250);
    const beforePauseMs = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
    await page.getByLabel('Pause local audio').click(); await delay(300);
    const afterPauseMs = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
    const pausedProg = (await dbProgress())[0];
    // Pre-pause media currentTime vs persisted DB offset after pause (includes pause click handler latency).
    const pausePersistErrorMs = pausedProg ? pausedProg.offsetInRangeMs - (beforePauseMs - (pausedProg.rangeStartMs ?? 0)) : null;
    const closeReopen = await measureRelaunch('rate-' + rate);
    const reload = await measureReload('rate-' + rate);
    report.rates.push({ ...closeReopen, beforePauseMediaMs: beforePauseMs, afterPauseMediaMs: afterPauseMs, persistedAfterPauseOffsetMs: pausedProg?.offsetInRangeMs ?? null, persistedAfterPauseAbsoluteMs: pausedProg?.absoluteMediaMs ?? null, pausePersistErrorMs, reload });
    await page.getByRole('button', { name: /返回音频书库/ }).click().catch(() => {});
    await page.locator('.awBookCard').first().waitFor();
  }
  // Full browser restart with same persistent profile
  await openBook('Recovery Audio'); await setRange('Audio seek', 7500); await page.getByLabel('Audio playback rate').selectOption('1.5');
  await page.getByLabel('Play local audio').click(); await delay(200); await page.getByLabel('Pause local audio').click(); await delay(250);
  await context.close();
  await launch(); await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor();
  await openBook('Recovery Audio');
  const restartProg = (await dbProgress()).find((p) => p.offsetInRangeMs > 0 && p.playbackRate === 1.5);
  const restartMedia = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  report.restart = { dbOffsetMs: restartProg?.offsetInRangeMs, mediaMs: restartMedia, rate: restartProg?.playbackRate, paused: await page.getByLabel('Play local audio').count() === 1, errorMs: (restartMedia ?? 0) - ((restartProg?.rangeStartMs ?? 0) + (restartProg?.offsetInRangeMs ?? 0)) };
  // Abnormal exit: play, then kill browser process without graceful close; relaunch same profile
  await page.getByLabel('Play local audio').click(); await delay(1200);
  const beforeKill = (await dbProgress()).find((p) => p.offsetInRangeMs > 0);
  try { execFileSync('pkill', ['-9', '-f', profile]); } catch {}
  await delay(1500);
  for (const n of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) await rm(resolve(profile, n), { force: true }).catch(() => {});
  await launch(); await page.goto(url + '/?book=F-B#audio'); await page.locator('.audioWorkspace h1').waitFor();
  try { await openBook('Recovery Audio'); } catch (err) {
    const diag = await page.evaluate(async () => { const d = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); setTimeout(() => bad(new Error('IDB_OPEN_TIMEOUT')), 3000); }); const all = await new Promise((ok) => { const r = d.transaction('books').objectStore('books').getAll(); r.onsuccess = () => ok(r.result); }); d.close(); return { books: all.length, cards: document.querySelectorAll('.awBookCard').length, text: document.body.innerText.slice(0, 400) }; }).catch((e) => ({ evalError: String(e) }));
    console.error('POST_KILL_DIAG', JSON.stringify(diag)); throw err;
  }
  const afterKill = (await dbProgress()).find((p) => p.bookId === beforeKill?.bookId);
  const afterMedia = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  report.abnormalExit = { lastPersistedOffsetMs: beforeKill?.offsetInRangeMs, restoredDbOffsetMs: afterKill?.offsetInRangeMs, mediaMs: afterMedia, paused: await page.getByLabel('Play local audio').count() === 1, mediaErrorMs: afterMedia - ((afterKill?.rangeStartMs ?? 0) + (afterKill?.offsetInRangeMs ?? 0)) };
  // Non-zero range identity restore: same asset split into [0,15000] and [15000,30000],
  // seeded progress on range-1-1 offset 5000 -> absolute media 20000ms.
  const nzSeed = await page.evaluate(async () => {
    const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    const all = (s) => new Promise((ok) => { const r = d.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); });
    const books = await all('books'), assets = await all('assets'), chapters = await all('chapters'), progs = await all('progress');
    const book = books.find((b) => b.title === 'Recovery Audio');
    const asset = assets.find((a) => a.bookId === book.id && !a.supersededBy);
    const ch = chapters.find((c) => c.bookId === book.id && c.index === 0);
    const updated = { ...ch, ranges: [{ id: 'range-1-0', assetId: asset.id, startMs: 0, endMs: 15000 }, { id: 'range-1-1', assetId: asset.id, startMs: 15000, endMs: 30000 }] };
    const oldProg = progs.find((p) => p.bookId === book.id);
    const prog = {
      ...oldProg, bookId: book.id, chapterIndex: 0, chapterId: ch.id, rangeIndex: 1, rangeId: 'range-1-1',
      rangeStartMs: 15000, rangeEndMs: 30000, offsetInRangeMs: 5000, absoluteMediaMs: 20000,
      assetId: asset.id, assetVersion: asset.contentSha256 ? asset.contentSha256.slice(0, 16) : undefined,
      playbackRate: 1.25, updatedAt: Date.now(), structureRevision: (book.structureRevision ?? 1) + 1,
    };
    await new Promise((ok, bad) => {
      const tx = d.transaction(['chapters', 'progress', 'books'], 'readwrite');
      tx.objectStore('chapters').put(updated, `${book.id}|${ch.index}`);
      tx.objectStore('progress').put(prog, book.id);
      tx.objectStore('books').put({ ...book, structureRevision: (book.structureRevision ?? 1) + 1 }, book.id);
      tx.oncomplete = () => ok(); tx.onerror = () => bad(tx.error);
    });
    d.close();
    return { bookId: book.id, assetId: asset.id, chapterId: ch.id, rangeId: 'range-1-1' };
  });
  await page.reload(); await page.locator('.audioWorkspace h1').waitFor();
  await openBook('Recovery Audio');
  const nzOpenMedia = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  const nzOpenProg = (await dbProgress()).find((p) => p.bookId === nzSeed.bookId);
  await page.getByLabel('Play local audio').click(); await delay(350);
  const nzPrePause = await page.evaluate(() => Math.round(document.querySelector('.awPlayer audio').currentTime * 1000));
  await page.getByLabel('Pause local audio').click(); await delay(300);
  const nzProg = (await dbProgress()).find((p) => p.bookId === nzSeed.bookId);
  const nzExpectedAfterPause = nzProg.rangeStartMs + nzProg.offsetInRangeMs;
  report.nonzeroRange = {
    seededRangeId: nzSeed.rangeId, seededOffsetMs: 5000, seededAbsoluteMs: 20000,
    openMediaMs: nzOpenMedia, openSeekErrorMs: nzOpenMedia - 20000,
    openRangeId: nzOpenProg?.rangeId, openRangeIndex: nzOpenProg?.rangeIndex, openAssetId: nzOpenProg?.assetId,
    prePauseMediaMs: nzPrePause, persistedOffsetMs: nzProg?.offsetInRangeMs, persistedRangeId: nzProg?.rangeId,
    persistedRangeIndex: nzProg?.rangeIndex, persistedRangeStartMs: nzProg?.rangeStartMs, persistedAbsoluteMs: nzProg?.absoluteMediaMs,
    persistedRate: nzProg?.playbackRate, persistContinuationErrorMs: nzPrePause - nzExpectedAfterPause,
    assetMatch: nzProg?.assetId === nzSeed.assetId, needsReview: Boolean(nzProg?.needsReview),
  };
  if (nzOpenMedia !== 20000) throw Error('NONZERO_RANGE_SEEK_ERROR ' + nzOpenMedia);
  if (nzProg?.rangeId !== 'range-1-1' || nzProg?.rangeIndex !== 1 || nzProg?.assetId !== nzSeed.assetId) throw Error('NONZERO_RANGE_ID_LOST ' + JSON.stringify(nzProg));
  if (Math.abs(nzPrePause - nzExpectedAfterPause) > 250) throw Error('NONZERO_RANGE_PERSIST_ERROR ' + JSON.stringify({ nzPrePause, nzExpectedAfterPause, nzProg }));
  report.status = 'PASS';
  await writeFile(resolve(out, 'recovery-metrics.json'), JSON.stringify(report, null, 2));
  console.log('RECOVERY PASS', JSON.stringify({ rates: report.rates.map((r) => ({ rate: r.rate, start: r.beforePauseMediaMs, pausePersist: r.pausePersistErrorMs, persist: r.persistErrorMs, seek: r.seekErrorMs, cont: r.firstContinuationErrorMs, reloadSeek: r.reload.seekErrorMs, reloadCont: r.reload.firstContinuationErrorMs })), restart: report.restart, kill: report.abnormalExit, nonzeroRange: report.nonzeroRange }));
} catch (e) { report.status = 'FAILED'; report.error = String(e && e.stack ? e.stack : e).slice(0, 1200); console.error('RECOVERY FAILED', e); process.exitCode = 1; await writeFile(resolve(out, 'recovery-metrics.json'), JSON.stringify(report, null, 2)); }
finally { await context?.close().catch(() => {}); await new Promise((r) => server.close(r)); await rm(work, { recursive: true, force: true }).catch(() => {}); await rm(profile, { recursive: true, force: true }).catch(() => {}); }
