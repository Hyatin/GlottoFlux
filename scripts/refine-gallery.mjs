import { chromium } from '@playwright/test';
import { writeFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const dir = resolve('docs/evidence/if1');
const files = await readdir(dir);
const titles = {
  text: '可信位置文本',
  conflict: '模式版本冲突',
  player: '章节原速时间轴',
  wide: '沉浸播放',
  dark: '夜间播放',
  english: 'English',
  library: '书库与迷你播放',
  lyrics: '单句专注',
  focus: '单句专注',
  settings: '播放偏好',
  tree: '四层播放顺序',
  drag: '触摸预览',
  seek: '定位预览',
  hidden: '隐藏母语',
  reveal: '揭示母语',
  native: '播放母语时',
  gap: '分组间隔 · 秒',
  step: '步骤字幕与语速',
  prefs: '学习偏好',
  short: '小屏手机',
  landscape: '横屏',
  light: 'English · light',
  practice: '句内意群',
  support: '母语辅助',
};
const img = (path, title) =>
  '<a href="' +
  path +
  '"><img loading="eager" src="' +
  path +
  '" alt="' +
  title +
  '"><span>' +
  title +
  '</span></a>';
const groups = ['d', 'm', 'learn'];
const html =
  '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>语漾 · I-F.1</title><style>body{background:#edf5ff;color:#112745;font:16px system-ui;margin:auto;max-width:1700px;padding:2vw}section{padding:24px;background:#edf5ff}a{text-decoration:none;color:#155fc4}img{display:block;width:100%;border-radius:14px}span{display:block;margin:10px 0}div{display:grid;grid-template-columns:repeat(2,1fr);gap:22px}#m div{grid-template-columns:repeat(4,1fr)}@media(max-width:780px){div{grid-template-columns:1fr}#m div{grid-template-columns:repeat(2,1fr)}}</style><h1>GlottoFlux · 语漾</h1><p>Chromium 实际截图 · 点击放大 · 手机为模拟视口</p>' +
  groups
    .map(
      (k, i) =>
        '<section id="' +
        k +
        '"><h2>' +
        ['桌面播放器', '移动视口', '学习与显示'][i] +
        '</h2><div>' +
        (i < 2
          ? img('../if/' + k + '-player.jpg', '上版 I-F · 同视口，不同示例') +
            img(k + '-player.jpg', 'I-F.1 · 夜渡')
          : '') +
        files
          .filter(
            (x) =>
              x.startsWith(k + '-') && x.endsWith('.jpg') && !x.includes('sheet') && !x.includes('player'),
          )
          .sort()
          .map((x) => img(x, titles[x.split('-')[1].split('.')[0]] ?? x))
          .join('') +
        '</div></section>',
    )
    .join('') +
  '</html>';
await writeFile(dir + '/gallery.html', html);
const b = await chromium.launch({ executablePath: '/usr/bin/chromium' });
try {
  const page = await b.newPage({ viewport: { width: 1500, height: 900 } });
  await page.goto(pathToFileURL(dir + '/gallery.html').href);
  await page.evaluate(() => Promise.all(Array.from(document.images, (x) => x.decode())));
  for (const k of groups)
    await page.locator('#' + k).screenshot({ path: dir + '/' + k + '-sheet.jpg', quality: 86 });
} finally {
  await b.close();
}
