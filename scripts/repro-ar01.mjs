import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const port = 4292, url = `http://127.0.0.1:${port}`;
const server = createServer(async (req, res) => {
  const p = new URL(req.url ?? '/', url).pathname, path = p === '/' ? '/index.html' : p;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) return res.writeHead(404).end();
  try { res.setHeader('content-type', { svg: 'image/svg+xml', js: 'text/javascript', html: 'text/html', css: 'text/css', json: 'application/json', flac: 'audio/flac' }[path.split('.').at(-1)]); res.end(await readFile(resolve('apps/web/dist' + path))); } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
const browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
const page = await browser.newPage();
page.on('dialog', (d) => d.accept());
try {
  await page.goto(url + '/?book=F-B');
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.locator('.rail a[href="#audio"]').click();
  await page.locator('.audioWorkspace h1').waitFor();
  // Create DB and insert a fresh active staging marker, then open library (triggers cleanupStagedMedia).
  const before = await page.evaluate(async () => {
    const db = await new Promise((ok, no) => { const r = indexedDB.open('GlottoFlux.audio.guest', 2); r.onupgradeneeded = () => { for (const s of ['books','assets','chapters','subtitles','progress','blobs','staging']) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s); }; r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    await new Promise((ok) => { const tx = db.transaction('staging', 'readwrite'); tx.objectStore('staging').put({ mediaKey: 'active', operation: 'import', storage: 'opfs', createdAt: Date.now() }, 'active'); tx.oncomplete = () => ok(); });
    const count = await new Promise((ok) => { const r = db.transaction('staging').objectStore('staging').count(); r.onsuccess = () => ok(r.result); });
    db.close(); return count;
  });
  await page.reload();
  await page.locator('.rail a[href="#audio"]').click();
  await page.locator('.audioWorkspace h1').waitFor();
  await page.waitForTimeout(600);
  const after = await page.evaluate(async () => {
    const db = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.audio.guest'); r.onsuccess = () => ok(r.result); });
    const count = await new Promise((ok) => { const r = db.transaction('staging').objectStore('staging').count(); r.onsuccess = () => ok(r.result); });
    db.close(); return count;
  });
  console.log(JSON.stringify({ beforeStagingMarkers: before, afterLibraryOpen: after, activeMarkerDeleted: before - after }));
} finally { await browser.close(); await new Promise((r) => server.close(r)); }
