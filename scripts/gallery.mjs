import { chromium } from '@playwright/test';
import { writeFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const dir = resolve('docs/evidence/if');
const files = await readdir(dir);
const titles = {
  home: '首页',
  library: '书库',
  empty: '本地搜索 · 空结果',
  import: '私人内容导入',
  player: '标准播放器',
  wide: '沉浸播放',
  lyrics: '同步跟读',
  reading: '连续阅读',
  modes: '收听模式',
  editor: '快速编排',
  tree: '四层分组',
  preview: '播放顺序预览',
  focus: '临时精听',
  quick: '快速调整',
  sleep: '睡眠定时',
  account: '游客账户',
  settings: '播放设置',
  dark: '深色中文',
  english: '浅色英文',
  'english-dark': '深色英文',
  missing: '音频获取失败',
  offline: '离线',
  conflict: '模式版本冲突',
};
const frame = (file, title) =>
  '<a href="' + file + '"><img alt="' + title + '" src="' + file + '"><span>' + title + '</span></a>';
const groups = ['d', 'm'].map((prefix, i) => {
  const width = i ? 390 : 1440;
  return (
    '<section id="' +
    prefix +
    '"><h2>' +
    (i ? '移动视口 · 390 × 844' : '桌面 · 1440 × 900') +
    '</h2><div>' +
    frame('before' + width + '.jpg', 'I-E · 改版前') +
    frame('round1' + width + '.jpg', 'I-F · 初稿') +
    Object.entries(titles)
      .map(([k, name]) => {
        const file = prefix + '-' + k + '.jpg';
        return files.includes(file) ? frame(file, name) : '';
      })
      .join('') +
    '</div></section>'
  );
});
const html =
  '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>GlottoFlux · I-F 视觉验收</title><style>body{font:16px system-ui;background:#ecf4ff;color:#12294b;margin:auto;max-width:1800px;padding:24px}section{padding:18px;background:#ecf4ff}h2{font-size:26px;margin:0 0 20px}div{display:grid;grid-template-columns:repeat(3,1fr);gap:22px}#m div{grid-template-columns:repeat(6,1fr)}a{text-decoration:none;color:#164f92;display:block}img{border-radius:12px;width:100%;display:block}span{display:block;padding:9px 0}@media(max-width:980px){div{grid-template-columns:1fr}#m div{grid-template-columns:repeat(2,1fr)}}</style><h1>GlottoFlux · 语漾</h1><p>Phase I-F · Chromium 实机渲染。选择缩略图查看原始截图。移动视口不代表真机。</p>' +
  (files.includes('conflict-notice.jpg') ? '<a href="conflict-notice.jpg">模式冲突提示（局部）</a>' : '') +
  groups.join('') +
  '</html>';
await writeFile(dir + '/gallery.html', html);
const b = await chromium.launch({ executablePath: '/usr/bin/chromium' });
try {
  const page = await b.newPage({ viewport: { width: 1700, height: 940 } });
  await page.goto(pathToFileURL(dir + '/gallery.html').href);
  await page.evaluate(() => Promise.all(Array.from(document.images, (x) => x.decode())));
  for (const k of ['m', 'd'])
    await page.locator('#' + k).screenshot({ path: dir + '/' + k + '-sheet.jpg', quality: 84 });
} finally {
  await b.close();
}
