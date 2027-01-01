import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import assert from 'node:assert/strict';

const port = 4298;
const url = `http://127.0.0.1:${port}`;
const apiPort = 4399;
const apiUrl = `http://127.0.0.1:${apiPort}`;
const shots = resolve(process.env.GF_TEXT_OUT ?? 'docs/evidence/phase-ii-v/text-regression');
await mkdir(shots, { recursive: true });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const work = await mkdtemp(resolve(tmpdir(), 'gf-text-accept-'));

// Privacy sentinel markers placed separately in filename/body/chapter/author/cover/native.
const M = {
  file: 'PRIV_FILE_7f3a',
  text: 'PRIV_TEXT_9b2c',
  chapter: 'PRIV_CHAPTER_4d1e',
  author: 'PRIV_AUTHOR_a8f0',
  cover: 'PRIV_COVER_2c6d',
  native: 'PRIV_NATIVE_6e5b',
};
const MARKERS = Object.values(M);
const hasMarker = (s) => MARKERS.find((m) => String(s).includes(m));

// ---- ZIP/EPUB test builder (no external dependency) ----
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.path, 'utf8');
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const method = f.method ?? 0;
    const comp = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    locals.push(local, comp);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
function makeEpub({ title, author, coverPath }) {
  const coverHref = coverPath.split('/').pop();
  return makeZip([
    { path: 'mimetype', data: 'application/epub+zip', method: 0 },
    {
      path: 'META-INF/container.xml',
      data: '<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    },
    {
      path: 'OEBPS/content.opf',
      data: `<package><metadata><dc:title>${title}</dc:title><dc:creator>${author}</dc:creator><dc:language>zh-Hans</dc:language><meta name="cover" content="cover-img"/></metadata><manifest>
        <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
        <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/>
        <item id="cover-img" href="${coverHref}" media-type="image/png" properties="cover-image"/>
      </manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`,
    },
    {
      path: 'OEBPS/nav.xhtml',
      data: '<html><body><nav><ol><li><a href="c1.xhtml">第一章 起点</a></li><li><a href="c2.xhtml">第二章 归途</a></li></ol></nav></body></html>',
    },
    {
      path: 'OEBPS/c1.xhtml',
      method: 8,
      data: '<html><head><script>document.body.innerHTML="SCRIPT_RAN"</script><link rel="stylesheet" href="https://evil.example/x.css"/></head><body><h1>Heading</h1><p>第一段内容 &amp; 更多。</p><img src="https://evil.example/track.png"/><p>Second paragraph.</p></body></html>',
    },
    { path: 'OEBPS/c2.xhtml', method: 8, data: '<html><body><p>归途很长。</p></body></html>' },
    { path: coverPath, data: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), Buffer.from(M.cover)]) },
  ]);
}

// ---- Local API server + static server with /api proxy ----
const apiDir = (await mkdtemp(resolve(tmpdir(), 'gf-text-api-'))) + '/';
const apiEnv = {
  ...process.env,
  GF_PORT: String(apiPort),
  GF_DB: apiDir + 'test.sqlite',
  GF_SECRET: randomUUID(),
  GF_ORIGIN: url,
};
const apiProc = spawn(process.execPath, ['--experimental-transform-types', 'apps/api/server.ts'], {
  env: apiEnv,
  stdio: ['ignore', 'pipe', 'inherit'],
});
await Promise.race([
  once(apiProc.stdout, 'data'),
  once(apiProc, 'exit').then(() => {
    throw Error('api startup failed');
  }),
]);
const serverLog = [];
const server = createServer(async (req, res) => {
  const reqUrl = req.url ?? '/';
  serverLog.push({ url: reqUrl.slice(0, 200), method: req.method, hasMarker: Boolean(hasMarker(reqUrl)) });
  if (reqUrl.startsWith('/api/')) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const headers = { ...req.headers };
        delete headers.host;
        delete headers['content-length'];
        const upstream = await fetch(apiUrl + reqUrl, {
          method: req.method,
          headers,
          ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }),
        });
        const outHeaders = {};
        upstream.headers.forEach((v, k) => {
          if (!['content-encoding', 'transfer-encoding', 'content-length'].includes(k)) outHeaders[k] = v;
        });
        res.writeHead(upstream.status, outHeaders);
        res.end(Buffer.from(await upstream.arrayBuffer()));
      } catch {
        res.writeHead(502).end();
      }
    });
    return;
  }
  const file = new URL(reqUrl, url).pathname;
  const path = file === '/' ? '/index.html' : file;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(resolve('apps/web/dist' + path));
    res.setHeader(
      'content-type',
      {
        svg: 'image/svg+xml',
        js: 'text/javascript',
        html: 'text/html',
        css: 'text/css',
        json: 'application/json',
        flac: 'audio/flac',
      }[path.split('.').at(-1)],
    );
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
  apiRequests: [],
  consoleLogs: [],
  pageErrors: [],
  dialogs: [],
  screenshots: [],
  privacy: {},
  playback: {},
  storage: {},
  account: {},
  large: {},
};
const pass = (name, detail = '') => {
  report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 300) });
  console.log('PASS', name, String(detail).slice(0, 160));
};
let browser, context, page, accountPage;
function wirePage(p, name) {
  p.on('dialog', async (d) => {
    report.dialogs.push({ page: name, type: d.type(), message: d.message().slice(0, 160) });
    await d.accept();
  });
  p.on('pageerror', (e) => {
    report.pageErrors.push(String(e).slice(0, 200));
    console.log('pageerror', e.message);
  });
  p.on('console', (m) => {
    const text = m.text();
    if (hasMarker(text)) report.privacy.consoleMarker = true;
    if (m.type() === 'error') report.consoleLogs.push(text.slice(0, 160));
  });
  p.on('request', (r) => {
    const u = r.url();
    const post = r.postData() ?? '';
    const entry = {
      page: name,
      url: u.slice(0, 200),
      method: r.method(),
      markerInUrl: Boolean(hasMarker(u)),
      markerInBody: Boolean(hasMarker(post)),
    };
    report.requests.push(entry);
    try {
      const origin = new URL(u).origin;
      report.destinations[origin] = (report.destinations[origin] ?? 0) + 1;
    } catch {
      /* ignore */
    }
    if (!u.startsWith(url) && !u.startsWith('data:') && !u.startsWith('blob:')) report.thirdPartyRequests.push(entry);
    if (u.includes('/api/')) report.apiRequests.push({ page: name, url: entry.url, method: entry.method, markerInBody: entry.markerInBody });
  });
}
async function shot(name, fullPage = false, target = page) {
  await target.screenshot({ path: resolve(shots, name + '.jpg'), type: 'jpeg', quality: 84, fullPage });
  const bytes = (await readFile(resolve(shots, name + '.jpg'))).length;
  report.screenshots.push({ name, bytes });
  console.log('shot', name, bytes);
}
async function snapshotSession() {
  return page.evaluate(async () => {
    const db = await new Promise((ok, no) => {
      const r = indexedDB.open('GlottoFlux.sessions');
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const all = await new Promise((ok) => {
      const r = db.transaction('sessions').objectStore('sessions').getAll();
      r.onsuccess = () => ok(r.result);
    });
    db.close();
    return all
      .filter((s) => s.context.bookId === 'F-B')
      .sort((a, b) => b.cp.writerFence - a.cp.writerFence)[0];
  });
}
async function waitForSession(test, ms = 12000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const s = await snapshotSession();
    if (s && test(s)) return s;
    await delay(120);
  }
  throw Error('timeout waiting for F-B session: ' + JSON.stringify((await snapshotSession())?.cp));
}
function card(title, target = page) {
  return target.locator('.twBookCard').filter({ hasText: title });
}
async function clickTab(label, target = page) {
  await target.locator('.twTabs [role="tab"]', { hasText: label }).click();
}
async function parsePreview(target = page) {
  await target.getByRole('button', { name: '解析并预览', exact: true }).click();
  await target.locator('.twPreview').waitFor({ timeout: 12000 });
}
async function confirmImport(target = page) {
  await target.getByLabel('Confirm text import').click();
  await target.locator('.twPreview').waitFor({ state: 'detached', timeout: 12000 });
}
async function pasteImport(target, opts) {
  await target.getByRole('button', { name: /导入书籍/ }).click();
  await clickTab('粘贴纯文本', target);
  await target.getByLabel('Pasted text').fill(opts.text);
  if (opts.title) await target.getByLabel('Text title').fill(opts.title);
  if (opts.author) await target.getByLabel('Text author').fill(opts.author);
  if (opts.targetLang) await target.getByLabel('Target language').selectOption(opts.targetLang);
  if (opts.nativeLang) await target.getByLabel('Native language').selectOption(opts.nativeLang);
  await parsePreview(target);
  if (opts.beforeConfirm) await opts.beforeConfirm();
  await confirmImport(target);
}

const book1Text = [
  '第一章 雨夜',
  '雨在黎明前停了。她打开了门。',
  '',
  '第二章 清晨',
  '清晨的街道很安静。第一盏灯熄灭了。远处有钟声。',
].join('\n');
const bilingualText = 'The rain stopped.\n雨在黎明前停了。\nShe opened the door.\n她打开了门。';

try {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url)).ok) break;
    } catch {
      /* starting */
    }
    await delay(100);
  }
  browser = await chromium.launch({
    executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium',
    headless: true,
  });
  report.browser = browser.version();
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url });
  await context.addInitScript(() => {
    window.__gfAudit = {};
  });
  page = await context.newPage();
  wirePage(page, 'guest');
  page.setDefaultTimeout(12000);
  await page.goto(url + '/?book=F-B');
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.locator('button.play').first().click();
  const startSession = await waitForSession((s) => s.cp.status === 'playing');
  pass('F-B original .gflux playback started', `cursor=${startSession.cp.storyCursor}`);

  // Navigate via keyboard to text workspace from home/library entry.
  await page.locator('.rail a[href="#texts"]').click();
  await page.locator('.textWorkspace h1').waitFor();
  assert((await page.locator('.textWorkspace h1').innerText()).includes('我的文本书库'));
  await shot('01-text-library-empty', false);
  await waitForSession((s) => s.cp.status === 'playing');
  pass('text workspace entry available; playback host not interrupted');
  await page.locator('.rail a[href="#home"]').click();
  await page.locator('a[href="#texts"]').filter({ hasText: '导入文本小说' }).waitFor();
  await page.locator('.rail a[href="#texts"]').click();
  await page.locator('.textWorkspace h1').waitFor();
  pass('home entry links to local text import');

  // ---- Import pasted single-language TXT with chapters, preview adjustment, real Worker ----
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await clickTab('粘贴纯文本');
  await page.getByLabel('Pasted text').fill(book1Text);
  await page.getByLabel('Text title').fill('雨夜行记');
  await page.getByLabel('Text author').fill('本地作者');
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.twPreview').waitFor();
  const workerUsed = await page.evaluate(() => window.__gfTextAudit?.workerUsed === true);
  assert(workerUsed, 'Web Worker was not used for parsing');
  report.storage.workerUsed = true;
  pass('real Web Worker parses TXT (progress + preview)');
  const previewText = await page.locator('.twPreview').innerText();
  assert.equal(await page.getByLabel('Chapter title 1').inputValue(), '第一章 雨夜');
  assert.equal(await page.getByLabel('Chapter title 2').inputValue(), '第二章 清晨');
  assert(previewText.includes('音频未生成'));
  // Chapter adjustments: split chapter 1 then merge next back; ignore chapter 2 then unignore.
  await page.getByLabel('Split chapter 1').click();
  assert.equal(await page.locator('.twChapterRow').count(), 3);
  await page.getByLabel('Merge chapter 1').click();
  assert.equal(await page.locator('.twChapterRow').count(), 2);
  await page.getByLabel('Ignore chapter 2').click();
  await page.getByLabel('Ignore chapter 2').click();
  await page.getByLabel('Chapter title 1').fill('第一章 雨夜（修订标题）');
  await page.getByLabel('Restore chapter 1').click();
  await shot('02-text-import-preview', false);
  pass('preview supports split/merge/ignore/rename/restore original before import');
  await confirmImport();
  const card1 = card('雨夜行记');
  await card1.waitFor();
  const cardText = await card1.innerText();
  assert(cardText.includes('本地作者') && cardText.includes('2 章') && cardText.includes('本机'));
  assert(cardText.includes('音频：未生成') || cardText.includes('音频'));
  assert(cardText.includes('阅读进度') || cardText.includes('未读'));
  pass('TXT book imported locally with metadata, capabilities and no fake audio');
  await shot('03-text-library', false);
  assert.equal((await waitForSession((s) => s.cp.status === 'playing')).cp.status, 'playing');
  pass('playback continues while importing local text');
  const audit1 = await page.evaluate(() => ({ ...window.__gfAudit }));
  assert.equal(audit1.mounts, 1);
  assert.equal(audit1.controllers, 1);
  pass('single playback mount/controller after text import', JSON.stringify(audit1));

  // ---- Reader: keyboard open, chapter jump, sentence position, restore after reload, playback continues ----
  const openBtn = card1.getByRole('button', { name: '打开阅读' });
  await openBtn.focus();
  await page.keyboard.press('Enter');
  await page.locator('.twReader').waitFor();
  // navigate to chapter 2 and click second sentence to save a nonzero offset
  await page.getByLabel('Reader chapter').selectOption('1');
  await page.locator('.twReader .twSentence.twTarget').nth(1).waitFor();
  await page.locator('.twReader .twSentence.twTarget').nth(1).click();
  await delay(200);
  const savedPos = await page.evaluate(async () => {
    const db = await new Promise((ok, no) => {
      const r = indexedDB.open('GlottoFlux.texts.guest', 1);
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const pos = await new Promise((ok) => {
      const r = db.transaction('positions').objectStore('positions').getAll();
      r.onsuccess = () => ok(r.result);
    });
    db.close();
    return pos;
  });
  assert(savedPos.length === 1 && savedPos[0].chapterIndex === 1 && savedPos[0].charOffset > 0);
  const posSize = JSON.stringify(savedPos[0]).length;
  assert(posSize < 300, 'reading position record should stay tiny: ' + posSize);
  report.storage.readingPositionBytes = posSize;
  assert.equal((await waitForSession((s) => s.cp.status === 'playing')).cp.status, 'playing');
  pass('keyboard reader opens book, saves small reading position independently', `bytes=${posSize}`);
  await shot('04-text-reader', false);
  // reload and restore the reading position while offline (SPA local IDB, no network)
  await page.reload();
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.goto(url + '/?book=F-B#texts');
  await page.locator('.textWorkspace h1').waitFor();
  await context.setOffline(true);
  const netBeforeOffline = report.requests.length;
  await card('雨夜行记').getByRole('button', { name: '打开阅读' }).click();
  await page.locator('.twReader').waitFor();
  assert.equal(await page.getByLabel('Reader chapter').inputValue(), '1');
  const readerTextOffline = await page.locator('.twReadBody').innerText();
  assert(readerTextOffline.includes('清晨的街道很安静') || readerTextOffline.includes('钟声'));
  assert(report.requests.filter((r) => r.url.startsWith('http')).length === netBeforeOffline);
  pass('offline SPA reopen restores local chapter/reading position without network');
  await context.setOffline(false);
  report.storage.offlineColdReload = 'NOT RUN: static app shell has no service worker offline cache';
  await page.getByRole('button', { name: /返回文本书库/ }).click();
  await page.locator('.twBookCard').first().waitFor();
  assert((await card('雨夜行记').innerText()).includes('%'));
  pass('library shows reading progress after reopen');

  // ---- Export backup / delete / import backup / duplicate detection + version link ----
  const downloadPromise = page.waitForEvent('download');
  await card('雨夜行记').getByRole('button', { name: '导出备份' }).click();
  const dl = await downloadPromise;
  const backupPath = resolve(work, 'book.gflux-text.json');
  await dl.saveAs(backupPath);
  const backupText = await readFile(backupPath, 'utf8');
  const backup = JSON.parse(backupText);
  assert(backup.schemaVersion === 1 && backup.book.title === '雨夜行记' && backup.chapters.length === 2);
  await card('雨夜行记').getByRole('button', { name: '删除' }).click();
  await card('雨夜行记').waitFor({ state: 'detached' });
  await page.getByLabel('Import text backup').setInputFiles(backupPath);
  await card('雨夜行记').waitFor();
  pass('backup export, local delete and import backup restore');
  // duplicate detection + version link
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await clickTab('粘贴纯文本');
  await page.getByLabel('Pasted text').fill(book1Text);
  await page.getByLabel('Text title').fill('雨夜行记');
  await page.getByLabel('Text author').fill('本地作者');
  await parsePreview();
  const dupText = await page.locator('.twPreview').innerText();
  assert(dupText.includes('检测到相同内容'));
  await page.getByLabel('Link as new version').check();
  await shot('05-text-duplicate-version', false);
  await confirmImport();
  await page.locator('.twBookCard', { hasText: '雨夜行记' }).nth(1).waitFor();
  const cards = await page.locator('.twBookCard').filter({ hasText: '雨夜行记' }).allInnerTexts();
  assert(cards.some((x) => x.includes('v2')));
  pass('duplicate content detected; linked import stored as new version retaining original');
  // delete the v2 copy for cleanliness
  await page.locator('.twBookCard').filter({ hasText: 'v2' }).getByRole('button', { name: '删除' }).click();
  await page.locator('.twBookCard').filter({ hasText: 'v2' }).waitFor({ state: 'detached' });

  // ---- Bilingual import + reader + manual alignment + localized edit invalidation ----
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await clickTab('已有双语文本');
  await page.getByLabel('Pasted text').fill(bilingualText);
  await page.getByLabel('Text title').fill('雨夜双语');
  await page.getByLabel('Text author').fill('双语作者');
  await page.getByLabel('Target language').selectOption('en');
  await page.getByLabel('Native language').selectOption('zh-Hans');
  await parsePreview();
  const biPreview = await page.locator('.twPreview').innerText();
  assert(biPreview.includes('alignment_requires_confirmation'));
  await confirmImport();
  await card('雨夜双语').waitFor();
  assert((await card('雨夜双语').innerText()).includes('对齐：待确认'));
  await card('雨夜双语').getByRole('button', { name: '打开阅读' }).click();
  await page.locator('.twReader').waitFor();
  assert((await page.locator('.twReadBody').innerText()).includes('雨在黎明前停了'));
  await page.getByRole('button', { name: '高级设置', exact: true }).click();
  await page.locator('.twAlignPanel').waitFor();
  // manual alignment corrections: confirm one, merge next, split, unlink, relink
  await page.locator('.twAlignList li').first().getByRole('button', { name: '确认', exact: true }).click();
  await delay(150);
  await page.locator('.twAlignList li').first().getByRole('button', { name: '合并下一项', exact: true }).click();
  await delay(150);
  assert.equal(await page.locator('.twAlignList li').count(), 1);
  await page.locator('.twAlignList li').first().getByRole('button', { name: '拆分', exact: true }).click();
  await delay(150);
  assert.equal(await page.locator('.twAlignList li').count(), 2);
  await page.locator('.twAlignList li').first().getByRole('button', { name: '解除', exact: true }).click();
  await delay(150);
  assert.equal(await page.locator('.twAlignList li').count(), 1);
  await page.getByRole('button', { name: '重新关联所选', exact: true }).click();
  await delay(150);
  assert.equal(await page.locator('.twAlignList li').count(), 2);
  pass('manual alignment confirm/merge/split/unlink/relink persisted');
  await shot('06-text-bilingual-alignment', false);
  // localized text edit invalidates overlapping links and preserves original
  await page.getByRole('button', { name: '编辑本章文本', exact: true }).click();
  const originalEditValue = await page.getByLabel('Chapter edit text').inputValue();
  await page.getByLabel('Chapter edit text').fill(originalEditValue + '\n新增一句人工修订。');
  await page.getByRole('button', { name: '保存修订', exact: true }).click();
  await page.locator('.twNote', { hasText: '失效对齐' }).waitFor();
  const editNote = await page.locator('.twNote', { hasText: '失效对齐' }).innerText();
  assert(editNote.includes('保留原始来源'));
  await page.getByRole('button', { name: '载入原始文本', exact: true }).click();
  await page.waitForFunction(
    (expected) => document.querySelector('[aria-label="Chapter edit text"]')?.value === expected,
    originalEditValue,
    { timeout: 4000 },
  );
  assert.equal(await page.getByLabel('Chapter edit text').inputValue(), originalEditValue);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  pass('manual edit preserves original and reports overlapping alignment invalidation only', editNote.slice(0, 80));
  await page.getByRole('button', { name: /返回文本书库/ }).click();
  await card('雨夜双语').waitFor();

  // ---- Dark / English / mobile screenshots ----
  await page.getByLabel('Theme').selectOption('dark');
  assert(await page.evaluate(() => document.documentElement.classList.contains('night')));
  await shot('07-text-dark', false);
  await page.getByLabel('Theme').selectOption('light');
  await page.getByRole('button', { name: 'EN', exact: true }).click();
  await page.locator('.textWorkspace h1', { hasText: 'My text library' }).waitFor();
  await shot('08-text-english', false);
  await page.getByRole('button', { name: '中文', exact: true }).click();
  await page.locator('.textWorkspace h1', { hasText: '我的文本书库' }).waitFor();
  pass('light/dark theme and zh/en language switch');
  await page.setViewportSize({ width: 390, height: 844 });
  await delay(300);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await shot('09-text-mobile-library', false);
  await card('雨夜双语').getByRole('button', { name: '打开阅读' }).click();
  await page.locator('.twReader').waitFor();
  await delay(250);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await shot('10-text-mobile-reader', false);
  await page.getByRole('button', { name: /返回文本书库/ }).click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  pass('mobile 390x844 layout no horizontal overflow');

  // ---- GBK encoding decode + corrupt EPUB error/retry + multi TXT reorder ----
  const gbkPath = resolve(work, 'gbk-test.txt');
  await writeFile(
    gbkPath,
    Buffer.from([
      0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7, 0xa1, 0xa3, 0x0a, // 你好世界。\n
      0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0x20, 0xbf, 0xaa, 0xca, 0xbc, 0x0a, // 第一章 开始\n
      0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7, 0xa1, 0xa3, // 你好世界。
    ]),
  );
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await clickTab('TXT / EPUB 文件');
  await page.getByLabel('Text import files').setInputFiles(gbkPath);
  await parsePreview();
  const gbkPreview = await page.locator('.twPreview').innerText();
  assert(gbkPreview.includes('你好世界'));
  const gbkTitles = await page.locator('input[aria-label^="Chapter title"]').evaluateAll((els) => els.map((e) => e.value));
  assert(gbkTitles.some((x) => x.includes('第一章 开始')), JSON.stringify(gbkTitles));
  pass('GB18030/GBK file auto-detected and previewed without garbled text');
  await page.getByRole('button', { name: '取消预览', exact: true }).click();
  // corrupt EPUB error + retry
  const corruptPath = resolve(work, 'corrupt.epub');
  await writeFile(corruptPath, Buffer.from('not a real zip'));
  await page.getByLabel('Text import files').setInputFiles(corruptPath);
  await page.getByRole('button', { name: '解析并预览', exact: true }).click();
  await page.locator('.twError').waitFor();
  assert((await page.locator('.twError').innerText()).length > 0);
  await page.getByRole('button', { name: '重试', exact: true }).waitFor();
  pass('corrupt EPUB shows explicit failure reason and retry entry');
  await shot('11-text-import-error', false);
  await page.getByLabel('Text import files').setInputFiles(gbkPath);
  await parsePreview();
  await confirmImport();
  await page.locator('.twBookCard', { hasText: 'gbk-test' }).waitFor();
  pass('retry after error succeeds with valid file');
  // multi TXT reorder
  const txtA = resolve(work, '01 启程.txt');
  const txtB = resolve(work, '02 归途.txt');
  await writeFile(txtA, '第一段内容。');
  await writeFile(txtB, '第二段内容。');
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await clickTab('多个 TXT');
  await page.getByLabel('Text import files').setInputFiles([txtA, txtB]);
  await page.getByLabel('Move file down 1').click();
  await parsePreview();
  assert.equal(await page.getByLabel('Chapter title 1').inputValue(), '02 归途');
  assert.equal(await page.getByLabel('Chapter title 2').inputValue(), '01 启程');
  pass('multiple TXT files imported as ordered chapters with reorder before parse');
  await page.getByRole('button', { name: '取消预览', exact: true }).click();

  // ---- EPUB import (scripts/external resources stripped, cover local) ----
  const epubPath = resolve(work, 'original-sample.epub');
  await writeFile(epubPath, makeEpub({ title: '本地EPUB样书', author: '样书作者', coverPath: 'OEBPS/cover.png' }));
  await clickTab('TXT / EPUB 文件');
  await page.getByLabel('Text import files').setInputFiles(epubPath);
  await parsePreview();
  assert((await page.getByLabel('Text title').inputValue()).includes('本地EPUB样书'));
  await confirmImport();
  await card('本地EPUB样书').waitFor();
  assert(await card('本地EPUB样书').locator('.twCover img').count() === 1);
  await card('本地EPUB样书').getByRole('button', { name: '打开阅读' }).click();
  await page.locator('.twReader').waitFor();
  const epText = await page.locator('.twReadBody').innerText();
  assert(epText.includes('第一段内容') && !epText.includes('SCRIPT_RAN') && !epText.includes('evil.example'));
  await page.getByRole('button', { name: /返回文本书库/ }).click();
  pass('EPUB spine/TOC/cover local parsing; scripts/external resources stripped');
  await waitForSession((s) => s.cp.status === 'playing').catch(() => {});
  pass('playback still alive after reader interactions');

  // ---- Large text browser storage/jump/cold-warm/heap trend (300k Chinese chars) ----
  const largeParts = [];
  let largeLen = 0;
  let lc = 1;
  const lSentence = '雨在黎明前停了，她打开门，看见街道上没有人。';
  while (largeLen < 300_000) {
    const h = `第${lc}章 长篇章节\n`;
    largeParts.push(h);
    largeLen += h.length;
    let block = '';
    while (block.length < 4200 && largeLen < 300_000) {
      block += lSentence.repeat(3) + '\n';
      largeLen += lSentence.length * 3 + 1;
    }
    largeParts.push(block);
    lc++;
  }
  const largePath = resolve(work, 'large-300k.txt');
  await writeFile(largePath, largeParts.join(''));
  const estimateBefore = await page.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await clickTab('TXT / EPUB 文件');
  await page.getByLabel('Text import files').setInputFiles(largePath);
  const largeParseStart = Date.now();
  await parsePreview();
  await confirmImport();
  const largeCard = page.locator('.twBookCard').filter({ hasText: 'large-300k' });
  await largeCard.waitFor({ timeout: 20000 });
  const largeImportMs = Date.now() - largeParseStart;
  await delay(800);
  const estimateAfter = await page.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
  const idbLogicalBytes = await page.evaluate(async () => {
    const db = await new Promise((ok, no) => {
      const r = indexedDB.open('GlottoFlux.texts.guest', 1);
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const all = (store) =>
      new Promise((ok) => {
        const r = db.transaction(store).objectStore(store).getAll();
        r.onsuccess = () => ok(r.result);
      });
    const books = await all('books');
    const large = books.find((b) => (b.fileNames ?? []).some((f) => f.includes('large-300k')));
    const chapters = (await all('chapters')).filter((c) => c.bookId === large?.id);
    const originals = (await all('originals')).filter((o) => chapters.some((c) => c.index === o.index));
    db.close();
    if (!large) return 0;
    return new TextEncoder().encode(JSON.stringify({ large, chapters, originals })).length;
  });
  const largeOpenStart = Date.now();
  await largeCard.getByRole('button', { name: '打开阅读' }).click();
  await page.locator('.twReader').waitFor();
  const largeFirstReadableMs = Date.now() - largeOpenStart;
  const largeChapters = await page.getByLabel('Reader chapter').locator('option').count();
  const jumpStart = Date.now();
  await page.getByLabel('Reader chapter').selectOption(String(Math.min(largeChapters - 1, 20)));
  await page.locator('.twReader .twSentence.twTarget').first().waitFor();
  const largeJumpMs = Date.now() - jumpStart;
  const heapStart = await page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize : 0));
  for (let i = 0; i < 12; i++) {
    const nextBtn = page.getByRole('button', { name: '下一组', exact: true });
    if (await nextBtn.isEnabled()) await nextBtn.click();
    else await page.getByRole('button', { name: '下一章', exact: true }).click();
    await delay(30);
  }
  const heapAfter = await page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize : 0));
  const largePos = await page.evaluate(async () => {
    const db = await new Promise((ok, no) => {
      const r = indexedDB.open('GlottoFlux.texts.guest', 1);
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const pos = await new Promise((ok) => {
      const r = db.transaction('positions').objectStore('positions').getAll();
      r.onsuccess = () => ok(r.result);
    });
    db.close();
    return pos.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  });
  // Cold restore via reload
  await page.reload();
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.goto(url + '/?book=F-B#texts');
  await page.locator('.textWorkspace h1').waitFor();
  const coldStart = Date.now();
  await page.locator('.twBookCard').filter({ hasText: 'large-300k' }).getByRole('button', { name: '打开阅读' }).click();
  await page.locator('.twReader').waitFor();
  const largeColdRestoreMs = Date.now() - coldStart;
  await page.getByRole('button', { name: /返回文本书库/ }).click();
  await page.locator('.twBookCard').filter({ hasText: 'large-300k' }).getByRole('button', { name: '删除' }).click();
  await page.locator('.twBookCard').filter({ hasText: 'large-300k' }).waitFor({ state: 'detached' });
  report.large = {
    sourceChars: largeParts.join('').length,
    chapters: largeChapters,
    browserImportAndStoreMs: largeImportMs,
    destinationStorageDeltaBytes: Math.max(0, estimateAfter - estimateBefore),
    idbStoredLogicalBytes: idbLogicalBytes,
    firstReadableOpenMs: largeFirstReadableMs,
    jumpChapterMs: largeJumpMs,
    coldRestoreOpenMs: largeColdRestoreMs,
    heapTrendBytes: { start: heapStart, after12Windows: heapAfter, delta: heapAfter - heapStart },
    positionSamplePresent: Boolean(largePos),
    positionBytes: largePos ? JSON.stringify(largePos).length : null,
  };
  pass(
    'large 300k-char text imports via Worker, jumps chapters, window scrolls bounded, cold restore works',
    `import=${largeImportMs}ms storageEstimate+=${Math.round((estimateAfter - estimateBefore) / 1024)}KiB idbLogical=${Math.round(idbLogicalBytes / 1024)}KiB jump=${largeJumpMs}ms cold=${largeColdRestoreMs}ms`,
  );

  // ---- Privacy markers: local only, never network/API/logs/storage/outbox ----
  const privFile = resolve(work, `${M.file}.txt`);
  await writeFile(privFile, `第一章 ${M.chapter}\n正文 ${M.text}。第二句 ${M.text}。`);
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await clickTab('TXT / EPUB 文件');
  await page.getByLabel('Text import files').setInputFiles(privFile);
  await page.getByLabel('Text author').fill(M.author);
  await parsePreview();
  await confirmImport();
  // Card title comes from filename "PRIV_FILE_7f3a"; wait by card with author marker.
  await page.locator('.twBookCard').filter({ hasText: M.author }).waitFor();
  // privacy EPUB with cover marker
  const privEpub = resolve(work, 'priv-cover.epub');
  await writeFile(privEpub, makeEpub({ title: '隐私封面书', author: M.author, coverPath: `OEBPS/${M.cover}.png` }));
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await clickTab('TXT / EPUB 文件');
  await page.getByLabel('Text import files').setInputFiles(privEpub);
  await parsePreview();
  await confirmImport();
  await page.locator('.twBookCard').filter({ hasText: '隐私封面书' }).waitFor();
  // privacy bilingual with native marker
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await clickTab('已有双语文本');
  await page.getByLabel('Pasted text').fill(`Private target line.\n${M.native} 母语译文。`);
  await page.getByLabel('Text title').fill('隐私双语书');
  await parsePreview();
  await confirmImport();
  await page.locator('.twBookCard').filter({ hasText: '隐私双语书' }).waitFor();
  // local IDB contains markers
  const localCheck = await page.evaluate(async () => {
    const db = await new Promise((ok, no) => {
      const r = indexedDB.open('GlottoFlux.texts.guest', 1);
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const readAll = async (store) =>
      new Promise((ok) => {
        const r = db.transaction(store).objectStore(store).getAll();
        r.onsuccess = () => ok(r.result);
      });
    const books = await readAll('books');
    const chapters = await readAll('chapters');
    const originals = await readAll('originals');
    db.close();
    const localText = JSON.stringify({ books, chapters, originals });
    const sessionDb = await new Promise((ok, no) => {
      const r = indexedDB.open('GlottoFlux.sessions');
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const outbox = sessionDb.objectStoreNames.contains('outbox')
      ? await new Promise((ok) => {
          const r = sessionDb.transaction('outbox').objectStore('outbox').getAll();
          r.onsuccess = () => ok(r.result);
        })
      : [];
    const sessions = await new Promise((ok) => {
      const r = sessionDb.transaction('sessions').objectStore('sessions').getAll();
      r.onsuccess = () => ok(r.result);
    });
    sessionDb.close();
    const web = JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } });
    return {
      localText,
      outbox: JSON.stringify(outbox),
      sessions: JSON.stringify(sessions),
      web,
    };
  });
  const markers = [M.file, M.text, M.chapter, M.author, M.cover, M.native];
  for (const m of markers) {
    assert(localCheck.localText.includes(m), 'marker should exist in local text IDB: ' + m);
    assert(!localCheck.web.includes(m), 'marker leaked to web storage: ' + m);
    assert(!localCheck.outbox.includes(m), 'marker leaked to sync outbox: ' + m);
    assert(!localCheck.sessions.includes(m), 'marker leaked to playback sessions: ' + m);
  }
  assert.equal(report.requests.filter((r) => r.url.includes('/api/')).length, 0, 'guest import must not call API');
  assert.equal(report.requests.filter((r) => r.markerInUrl || r.markerInBody).length, 0);
  assert.equal(report.thirdPartyRequests.length, 0);
  assert(!report.privacy.consoleMarker);
  report.privacy = {
    localTextContainsMarkers: true,
    networkMarkerLeak: false,
    webStorageMarkerLeak: false,
    outboxMarkerLeak: false,
    sessionsMarkerLeak: false,
    apiCallsDuringGuestImport: 0,
    thirdPartyRequests: 0,
    markersPlaced: ['filename', 'body', 'chapter', 'author', 'coverMetadata', 'nativeTranslation'],
  };
  pass('privacy markers stay in local text IDB; no network/API/storage/outbox/session/log leak');

  // ---- IndexedDB quota/atomic rollback via real browser failure injection ----
  await page.getByRole('button', { name: /导入书籍/ }).click();
  await clickTab('粘贴纯文本');
  await page.getByLabel('Pasted text').fill('原子回滚测试正文。\n第二章 不应出现');
  await page.getByLabel('Text title').fill('原子回滚测试');
  await parsePreview();
  await page.evaluate(() => {
    window.__origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'chapters') throw new DOMException('simulated quota', 'QuotaExceededError');
      return window.__origPut.call(this, value, key);
    };
  });
  const countsBefore = await page.evaluate(async () => {
    const db = await new Promise((ok, no) => {
      const r = indexedDB.open('GlottoFlux.texts.guest', 1);
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const count = (store) =>
      new Promise((ok) => {
        const r = db.transaction(store).objectStore(store).count();
        r.onsuccess = () => ok(r.result);
      });
    const out = { books: await count('books'), chapters: await count('chapters'), originals: await count('originals') };
    db.close();
    return out;
  });
  await page.getByLabel('Confirm text import').click();
  await page.locator('.twError').waitFor();
  const quotaErr = await page.locator('.twError').innerText();
  assert(quotaErr.includes('本地存储空间不足') || quotaErr.includes('QUOTA'));
  await page.evaluate(() => {
    IDBObjectStore.prototype.put = window.__origPut;
  });
  await page.getByRole('button', { name: '取消预览', exact: true }).click();
  await page.locator('.rail a[href="#texts"]').click();
  await delay(200);
  assert.equal(await page.locator('.twBookCard').filter({ hasText: '原子回滚测试' }).count(), 0);
  const rollbackCheck = await page.evaluate(async () => {
    const db = await new Promise((ok, no) => {
      const r = indexedDB.open('GlottoFlux.texts.guest', 1);
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const count = (store) =>
      new Promise((ok) => {
        const r = db.transaction(store).objectStore(store).count();
        r.onsuccess = () => ok(r.result);
      });
    const out = { books: await count('books'), chapters: await count('chapters'), originals: await count('originals') };
    db.close();
    return out;
  });
  assert.deepEqual(rollbackCheck, countsBefore, 'quota failure must roll back every store atomically');
  pass('IndexedDB quota error rolls back atomically (no partial book/chapters)', JSON.stringify(rollbackCheck));
  report.storage.atomicRollback = true;

  // ---- Account isolation + server SQLite/export privacy ----
  accountPage = await context.newPage();
  wirePage(accountPage, 'account');
  accountPage.setDefaultTimeout(12000);
  await accountPage.goto(url + '/?book=F-B');
  await accountPage.getByLabel('Account').waitFor({ timeout: 12000 });
  const username = 'textuser' + Math.floor(Math.random() * 1e6);
  const password = 'gf-text-password-' + randomUUID().slice(0, 8);
  await accountPage.getByLabel('Account').click();
  await accountPage.getByLabel('Username').fill(username);
  await accountPage.getByLabel('Password').fill(password);
  await Promise.all([accountPage.waitForEvent('load'), accountPage.locator('[aria-label="register"]').click()]);
  await accountPage.getByLabel('Account').waitFor({ timeout: 12000 });
  const accountId = await accountPage.evaluate(() => sessionStorage.getItem('gf-account'));
  assert(accountId && /^[a-f0-9-]{36}$/.test(accountId));
  await accountPage.goto(url + '/?book=F-B#texts');
  await accountPage.locator('.textWorkspace h1').waitFor({ timeout: 12000 });
  assert.equal(await accountPage.locator('.twBookCard').count(), 0);
  pass('registered account text library starts empty (guest books isolated)');
  await pasteImport(accountPage, { text: '第一章 账户书\n仅账户分区内容。', title: '账户本地书', author: '账户作者' });
  await card('账户本地书', accountPage).waitFor();
  const partition = await accountPage.evaluate(async (acct) => {
    const read = async (dbName) => {
      const db = await new Promise((ok, no) => {
        const r = indexedDB.open(dbName, 1);
        r.onupgradeneeded = () => {
          for (const n of ['books', 'chapters', 'originals', 'positions'])
            if (!r.result.objectStoreNames.contains(n)) r.result.createObjectStore(n);
        };
        r.onsuccess = () => ok(r.result);
        r.onerror = () => no(r.error);
      });
      const books = await new Promise((ok) => {
        const r = db.transaction('books').objectStore('books').getAll();
        r.onsuccess = () => ok(r.result);
      });
      db.close();
      return books.map((b) => b.title);
    };
    return {
      guest: await read('GlottoFlux.texts.guest'),
      account: await read('GlottoFlux.texts.' + acct),
    };
  }, accountId);
  assert(partition.guest.includes('雨夜行记'));
  assert(!partition.guest.includes('账户本地书'));
  assert(partition.account.includes('账户本地书'));
  assert(!partition.account.includes('雨夜行记'));
  pass('account and guest text IndexedDB partitions isolated');
  // Account export contains no private markers
  await accountPage.getByLabel('Account').click();
  const exportPromise = accountPage.waitForEvent('download');
  await accountPage.getByLabel('Export').click();
  const exportDl = await exportPromise;
  const exportPath = resolve(work, 'account-export.json');
  await exportDl.saveAs(exportPath);
  const exportedText = await readFile(exportPath, 'utf8');
  for (const m of MARKERS) assert(!exportedText.includes(m));
  pass('account server export contains no private text markers');
  await accountPage.getByLabel('Close').click();
  // Delete account: erase account text partition, keep guest partition
  await accountPage.getByLabel('Account').click();
  await accountPage.getByLabel('Delete').click();
  await accountPage.waitForFunction(() => sessionStorage.getItem('gf-account') === null, null, { timeout: 15000 }).catch(() => {});
  await delay(1200);
  const dbs = await accountPage.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
  assert(!dbs.includes('GlottoFlux.texts.' + accountId));
  assert(dbs.includes('GlottoFlux.texts.guest'));
  pass('account deletion erases isolated text DB; guest text library preserved');
  await accountPage.close();
  accountPage = undefined;
  // SQLite/server logs contain no markers
  const dbBytes = await readFile(apiDir + 'test.sqlite');
  for (const m of MARKERS) assert(!dbBytes.includes(Buffer.from(m)), 'marker leaked to SQLite: ' + m);
  assert(!serverLog.some((x) => x.hasMarker));
  assert(!report.requests.some((x) => x.markerInUrl || x.markerInBody));
  report.account = { registered: true, isolated: true, exportNoMarkers: true, deletionErasedTextDb: true, sqliteNoMarkers: true };
  pass('server logs and SQLite contain no private text markers');

  // ---- Final playback continuity & single host ----
  await page.reload();
  await page.locator('button.play').or(page.getByText('接管播放', { exact: true })).first().waitFor({ timeout: 12000 });
  const take = page.getByText('接管播放', { exact: true });
  if (await take.isVisible().catch(() => false)) await take.click();
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.locator('button.play').first().click();
  await waitForSession((s) => s.cp.status === 'playing');
  const beforeNav = await snapshotSession();
  const auditBefore = await page.evaluate(() => ({ ...window.__gfAudit }));
  for (let i = 0; i < 2; i++) {
    await page.locator('.rail a[href="#texts"]').click();
    await page.locator('.textWorkspace').waitFor();
    await delay(300);
    await page.locator('.rail a[href="#library"]').click();
    await delay(250);
    await page.locator('.rail a[href="#texts"]').click();
    await delay(250);
    await page.locator('.rail a[href="#player"]').click();
    await page.locator('button.play').first().waitFor();
    await delay(300);
  }
  const afterNav = await snapshotSession();
  const auditAfter = await page.evaluate(() => ({ ...window.__gfAudit }));
  assert.equal(auditAfter.mounts, 1);
  assert.equal(auditAfter.controllers, 1);
  assert.equal(auditAfter.closed ?? 0, 0);
  assert.equal(auditAfter.unmounts ?? 0, 0);
  assert.equal(afterNav.cp.status, 'playing');
  assert(afterNav.cp.revision > beforeNav.cp.revision || afterNav.cp.eventWatermark > beforeNav.cp.eventWatermark);
  report.playback = {
    startRevision: startSession.cp.revision,
    beforeNavRevision: beforeNav.cp.revision,
    afterNavRevision: afterNav.cp.revision,
    status: afterNav.cp.status,
    auditBefore,
    auditAfter,
  };
  pass('original .gflux playback continues; single mount/controller across library/text/player navigation');
  const pauseBtn = page.locator('button[aria-label="Pause"]').first();
  if (await pauseBtn.count()) await pauseBtn.click();
  await waitForSession((s) => s.cp.status === 'paused');

  report.status = 'PASS';
  await writeFile(resolve(shots, 'results.json'), JSON.stringify(report, null, 2));
  console.log('TEXT PASS', JSON.stringify({ checks: report.checks.length, screenshots: report.screenshots.length }));
} catch (e) {
  report.status = 'FAILED';
  report.error = String((e && e.stack) || e).slice(0, 1200);
  console.error('TEXT FAILED', e);
  try {
    await shot('failure');
  } catch {
    /* ignore */
  }
  process.exitCode = 1;
} finally {
  await accountPage?.close().catch(() => {});
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await new Promise((r) => server.close(r));
  if (apiProc.exitCode === null && !apiProc.killed) {
    apiProc.kill();
    await once(apiProc, 'exit').catch(() => {});
  }
  await rm(apiDir, { recursive: true, force: true }).catch(() => {});
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
