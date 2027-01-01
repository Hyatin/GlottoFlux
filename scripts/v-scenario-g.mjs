import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { view } from './route.mjs';

const port = 4311, url = `http://127.0.0.1:${port}`, out = resolve('docs/evidence/phase-ii-v');
await mkdir(out, { recursive: true });
const work = await mkdtemp(resolve(tmpdir(), 'gf-v-scenG-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), browser: '', checks: [], grains: [], status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 240)); };
function wav(seconds) {
  const sr = 8000, size = seconds * sr, b = Buffer.alloc(44 + size);
  b.write('RIFF', 0); b.writeUInt32LE(36 + size, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34);
  b.write('data', 36); b.writeUInt32LE(size, 40); b.fill(128, 44); return b;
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
await context.addInitScript(() => { window.__gfAudit = {}; });
const page = await context.newPage();
page.on('dialog', (d) => d.accept());
page.on('pageerror', (e) => console.log('pageerror', e.message));
page.setDefaultTimeout(30000);
const field = (k) => page.locator('[aria-label="' + k + '"]');
const click = (k) => field(k).click();
const grain = (k) => page.locator('[data-grain="' + k + '"]').click();
const ready = async () => {
  const take = page.getByText('接管播放', { exact: true });
  await field('Play').or(take).first().waitFor({ timeout: 12000 });
  if (await take.isVisible().catch(() => false)) await take.click();
};
async function snapshot() {
  return page.evaluate(async () => {
    const db = await new Promise((ok, bad) => { const r = indexedDB.open('GlottoFlux.sessions'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = await new Promise((ok) => { const r = db.transaction('sessions').objectStore('sessions').getAll(); r.onsuccess = () => ok(r.result); });
    db.close();
    return all.filter((s) => s.context.bookId === 'F-B').sort((a, b) => b.cp.writerFence - a.cp.writerFence)[0];
  });
}
async function waitFor(test, ms = 15000) {
  const start = Date.now(); let last;
  while (Date.now() - start < ms) {
    last = await snapshot();
    if (last && test(last)) return last;
    await delay(120);
  }
  throw Error('timeout session: ' + JSON.stringify(last?.cp));
}
async function setField(k, v) { await field(k).fill(String(k.endsWith('GapMs') || k.endsWith('override') ? v / 1000 : v)); }
async function audioGuestProgress() {
  return page.evaluate(async () => {
    const dbs = indexedDB.databases ? await indexedDB.databases() : [];
    if (!dbs.some((d) => d.name === 'GlottoFlux.audio.guest')) return null;
    const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    const all = await new Promise((ok) => { const r = d.transaction('progress').objectStore('progress').getAll(); r.onsuccess = () => ok(r.result); });
    const assets = await new Promise((ok) => { const r = d.transaction('assets').objectStore('assets').getAll(); r.onsuccess = () => ok(r.result); });
    d.close(); return { progress: all, assets };
  });
}
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(100); }
  await page.goto(url + '/?book=F-B'); await ready();
  await click('Play'); await waitFor((s) => s.cp.storyCursor > 0, 20000); await click('Pause'); await waitFor((s) => s.cp.status === 'paused');
  const baseline = await snapshot();
  pass('V10-G F-B .gflux bilingual player starts, advances story cursor, pauses', `cursor=${baseline.cp.storyCursor} revision=${baseline.cp.revision}`);
  // Helper to apply editor policy now.
  async function openEditor() { await view(page, 'editor'); }
  async function ensureSimplePolicy() {
    await openEditor();
    for (const label of ['Remove 3', 'Remove 2']) { const b = field(label); if (await b.count()) await b.click().catch(() => {}); }
    const det = page.locator('aside > details').first();
    if (await det.count()) { const open = await det.evaluate((d) => d.open); if (!open) await det.locator('summary').click().catch(() => {}); }
    await setField('target', 2.5); await setField('unitGapMs', 0); await setField('stepGapMs', 0).catch(() => {});
    await field('When').selectOption('now');
    await page.locator('aside .apply').click();
    await waitFor((s) => s.cp.activePolicy.steps.length === 1);
  }
  // Seven grains via real UI controls.
  await ensureSimplePolicy();
  const rolesAvailable = await page.getByLabel('Step 1').locator('option').evaluateAll((els) => els.map((e) => e.value)).catch(() => []);
  if ((await snapshot()).cp.status !== 'playing') { await click('Play'); await waitFor((s) => s.started, 12000); }
  for (const k of ['chapter', 'phrase', 'count', 'paragraph', 'semantic', 'duration', 'sentence']) {
    await openEditor();
    await grain(k);
    await page.locator('aside .apply').click();
    const s = await waitFor((s) => s.cp.activePolicy.grain.kind === k && s.started, 15000);
    report.grains.push({ grain: k, storyCursor: s.cp.storyCursor, revision: s.cp.revision });
  }
  assert.equal(report.grains.length, 7);
  pass('V10-G seven grains applied and restarted via real UI controls', report.grains.map((g) => `${g.grain}@${g.storyCursor}`).join(' '));
  // Four-level nested hierarchy UI (max 3 nested group frames => 4 levels total) via Layers controls.
  await click('Pause'); await waitFor((s) => s.cp.status === 'paused');
  await openEditor();
  const advDetails = page.locator('details.advanced').first();
  await advDetails.waitFor({ timeout: 8000 });
  if (!(await advDetails.evaluate((d) => d.open))) await advDetails.locator('summary').click().catch(() => {});
  await page.locator('.layers').waitFor({ timeout: 8000 });
  // Select deepest leaf row and wrap it three times.
  for (let depth = 0; depth < 3; depth++) {
    const rows = page.locator('.layers .branchRow');
    const n = await rows.count();
    // Find leaf row (contains role/rate text, not "Each/每" branch heading).
    let leaf = null;
    for (let i = n - 1; i >= 0; i--) { const t = await rows.nth(i).innerText(); if (!/Each|每/.test(t) && !/items|项/.test(t)) { leaf = rows.nth(i); break; } }
    if (!leaf) leaf = rows.last();
    await leaf.click();
    const nestBtn = page.locator('.layers').getByRole('button', { name: /^嵌套$|^Group$/ }).first();
    await nestBtn.waitFor({ timeout: 5000 });
    await nestBtn.click();
    await delay(250);
  }
  await field('When').selectOption('now');
  await page.locator('aside .apply').click();
  const layered = await waitFor((s) => (s.cp.activePolicy.hierarchy?.layers?.length ?? 0) >= 3 || s.started, 15000);
  const layerCount = layered.cp.activePolicy.hierarchy?.layers?.length ?? 0;
  assert(layerCount === 3, 'expected 3 nested group frames (4 levels total), got ' + layerCount + ' policy=' + JSON.stringify(layered.cp.activePolicy).slice(0, 300));
  pass('V10-G four-level nested policy frames via Layers UI apply and persist', `hierarchyLayers=${layerCount} levels=${layerCount + 1}`);
  // Restore simple policy for focus/isolation checks.
  await click('Pause').catch(() => {});
  await ensureSimplePolicy();
  if ((await snapshot()).cp.status !== 'playing') { await click('Play'); }
  const beforePlay = await snapshot();
  await waitFor((s) => s.cp.storyCursor > beforePlay.cp.storyCursor, 25000);
  await click('Pause'); await waitFor((s) => s.cp.status === 'paused');
  // Temporary focus: replay last heard sentence without advancing story progress.
  let focusInfo = null;
  const reviewBtn = page.getByLabel('Review sentence');
  await reviewBtn.waitFor({ timeout: 8000 });
  const cursorBeforeFocus = (await snapshot()).cp.storyCursor;
  await reviewBtn.click();
  await delay(1200);
  const focusStatus = await page.locator('[data-testid="status"]').innerText();
  const cursorDuringFocus = (await snapshot()).cp.storyCursor;
  const press = await reviewBtn.getAttribute('aria-pressed');
  assert(press === 'true' || /Focus|精听/.test(focusStatus), 'focus active: ' + focusStatus + ' pressed=' + press);
  assert.equal(cursorDuringFocus, cursorBeforeFocus, 'temporary focus must not advance story cursor');
  if (await reviewBtn.count()) await reviewBtn.click().catch(() => {});
  await delay(400);
  focusInfo = { status: focusStatus, pressed: press, cursorBeforeFocus, cursorDuringFocus, cursorAfterFocus: (await snapshot()).cp.storyCursor };
  pass('V10-G temporary focus/重听 plays separately without advancing story progress', JSON.stringify(focusInfo));
  // Story vs original local audio alternation and progress isolation.
  const fBeforeAudio = await snapshot();
  const srt = null; void srt;
  const audioFile = resolve(work, 'g-original.wav'); await writeFile(audioFile, wav(12));
  await page.locator('.rail a[href="#audio"]').click(); await page.locator('.audioWorkspace h1').waitFor({ timeout: 15000 }); await delay(250);
  await page.getByRole('button', { name: /导入音频/ }).click();
  await page.getByLabel('Audio import files').setInputFiles(audioFile);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.awPreview').waitFor({ timeout: 20000 });
  await page.getByLabel('Audio title').fill('Scenario G Audio');
  await page.getByLabel('Confirm audio import').click();
  await page.locator('.awBookCard').filter({ hasText: 'Scenario G Audio' }).waitFor({ timeout: 20000 });
  await page.locator('.awBookCard').filter({ hasText: 'Scenario G Audio' }).getByRole('button', { name: '打开收听' }).click();
  await page.locator('.awPlayer').waitFor();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && a.readyState >= 1 && !a.seeking; }, null, { timeout: 12000 });
  await delay(200);
  await page.getByLabel('Audio seek').evaluate((el) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '3000'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await delay(250);
  await page.getByLabel('Play local audio').click();
  await page.waitForFunction(() => { const a = document.querySelector('.awPlayer audio'); return a && !a.paused && a.readyState >= 2 && a.currentTime > 3; }, null, { timeout: 8000 });
  await delay(300);
  const hostDuringLocal = await page.evaluate(() => { const as = [...document.querySelectorAll('audio')]; return { audioElements: as.length, playingAudioElements: as.filter((a) => !a.paused && !a.ended).length, storyButtonPlayVisible: Boolean(document.querySelector('[aria-label="Play"]')), storyStatus: document.querySelector('[data-testid="status"]')?.textContent ?? null }; });
  assert(hostDuringLocal.playingAudioElements <= 1, 'single active audio host: ' + JSON.stringify(hostDuringLocal));
  await page.getByLabel('Pause local audio').click(); await delay(350);
  const fDuringAudio = await snapshot();
  const audioProg1 = await audioGuestProgress();
  const prog1 = audioProg1.progress[0];
  assert(prog1 && prog1.offsetInRangeMs >= 3000, JSON.stringify(prog1));
  assert.equal(fDuringAudio.cp.storyCursor, fBeforeAudio.cp.storyCursor, 'local original audio playback must not move .gflux story cursor');
  pass('V10-G alternate .gflux story player -> original audio workspace: local media progress separate; single active host', JSON.stringify({ host: hostDuringLocal, storyCursorBefore: fBeforeAudio.cp.storyCursor, during: fDuringAudio.cp.storyCursor, mediaOffset: prog1.offsetInRangeMs }));
  // Return to .gflux player, resume story, verify story advances while audio media progress stays independent.
  await page.locator('.rail a[href="#player"]').click();
  await page.locator('.awPlayer').waitFor({ state: 'detached', timeout: 8000 }).catch(() => {});
  await ready();
  const fAfterReturn = await snapshot();
  assert.equal(fAfterReturn.cp.storyCursor, fBeforeAudio.cp.storyCursor, 'story cursor preserved across alternation');
  if (fAfterReturn.cp.status !== 'playing') await click('Play');
  const advanced = await waitFor((s) => s.cp.storyCursor > fBeforeAudio.cp.storyCursor, 25000);
  await click('Pause'); await waitFor((s) => s.cp.status === 'paused');
  await delay(300);
  const audioProg2 = await audioGuestProgress();
  const prog2 = audioProg2.progress[0];
  assert.equal(prog2.offsetInRangeMs, prog1.offsetInRangeMs, 'story playback must not alter local audio media progress');
  assert.equal(prog2.assetId, prog1.assetId);
  pass('V10-G return to .gflux player resumes preserved story cursor; story advancement leaves audio media progress isolated', `story ${fBeforeAudio.cp.storyCursor}->${advanced.cp.storyCursor} mediaOffset=${prog2.offsetInRangeMs}`);
  report.measurements = { grains: report.grains, fourLayerFrames: layerCount, focus: focusInfo, alternation: { storyBefore: fBeforeAudio.cp.storyCursor, storyDuringAudio: fDuringAudio.cp.storyCursor, storyAfterResume: advanced.cp.storyCursor, audioOffsetBefore: prog1.offsetInRangeMs, audioOffsetAfterStory: prog2.offsetInRangeMs, audioAssetId: prog2.assetId, hostDuringLocal }, rolesAvailable };
  report.status = 'PASS';
  await writeFile(resolve(out, 'v-scenario-g.json'), JSON.stringify(report, null, 2));
  console.log('V-SCENARIO-G PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 2000);
  console.error('V-SCENARIO-G FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'v-scenario-g.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
