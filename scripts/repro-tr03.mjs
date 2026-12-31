import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
const port = 4295;
const url = `http://127.0.0.1:${port}`;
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
const work = await mkdtemp(resolve(tmpdir(), 'gf-tr03-'));
const backupPath = resolve(work, 'bad.gflux-text.json');
const backup = {
  schemaVersion: 1,
  exportedAt: Date.now(),
  book: {
    schemaVersion: 1, id: 'bad-book', title: 'Corrupt Backup Repro', author: '', sourceFormat: 'paste',
    targetLanguage: 'en', nativeLanguage: 'zh-Hans', hasNative: false, alignment: 'none',
    capabilities: { textRead: true, audio: false, synthesizedAudio: false, asr: false, translation: false, alignment: 'none' },
    contentHash: 'sha256:x', fileNames: [], targetChars: 6, nativeChars: 0, chapterCount: 2,
    chapterTitles: ['One', 'Two'], createdAt: 1, updatedAt: 1, revision: 1, contentVersion: 1, version: 1, epubToc: [], warnings: [],
  },
  chapters: [
    { bookId: 'bad-book', index: 0, id: 'c1', title: 'One', originalTitle: 'One', targetText: 'one', updatedAt: 1 },
    { bookId: 'bad-book', index: 0, id: 'c2', title: 'Two', originalTitle: 'Two', targetText: 'two', updatedAt: 1 },
  ],
  originals: [{ index: 0, targetOriginal: 'one' }, { index: 0, targetOriginal: 'two' }],
};
await writeFile(backupPath, JSON.stringify(backup));
const browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
const context = await browser.newContext();
const page = await context.newPage();
page.on('dialog', (d) => d.accept());
try {
  await page.goto(url + '/?book=F-B');
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.goto(url + '/?book=F-B#texts');
  await page.locator('.textWorkspace h1').waitFor();
  await page.getByLabel('Import text backup').setInputFiles(backupPath);
  await page.waitForTimeout(800);
  const cards = await page.locator('.twBookCard').allInnerTexts();
  const alert = await page.locator('.twError, [role="alert"]').allInnerTexts();
  const db = await page.evaluate(async () => {
    const d = await new Promise((ok) => { const r = indexedDB.open('GlottoFlux.texts.guest', 1); r.onsuccess = () => ok(r.result); });
    const books = await new Promise((ok) => { const r = d.transaction('books').objectStore('books').getAll(); r.onsuccess = () => ok(r.result); });
    const chapters = await new Promise((ok) => { const r = d.transaction('chapters').objectStore('chapters').getAllKeys(); r.onsuccess = () => ok(r.result); });
    d.close();
    return { books: books.map((b) => ({ id: b.id, title: b.title, chapterCount: b.chapterCount })), chapterKeys: chapters };
  });
  console.log(JSON.stringify({ cards: cards.map((x) => x.slice(0, 80)), alerts: alert, db }, null, 2));
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true });
}
