import { readFileSync, statfsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PAGE_SIZE_BYTES, readMemInfo, readSwapActivityPages } from './lib/resource-guard.mjs';
import {
  decodeTextBytes,
  parseEpub,
  prepareTextImport,
  segmentWindow,
  localBasicSegmenter,
} from '@glottoflux/application';

const outDir = resolve(process.env.GF_TEXT_PERF_OUT ?? 'docs/evidence/phase-ii-v/text-perf');
mkdirSync(outDir, { recursive: true });
const report = {
  startedAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  guard: {
    minMemAvailableKiB: 1048576,
    maxTempC: 75,
    minDiskFreeBytes: 5 * 2 ** 30,
    maxSwapActivityDeltaPages: 512,
    swapActivityWindow: 'per case measurement/guard interval; global pswpin+pswpout pages, page size from getconf PAGESIZE',
    pageSizeBytes: PAGE_SIZE_BYTES,
    triggered: false,
    reason: null,
  },
  cases: [],
};
let swapBaseline;
let swapUsedBaseline;
function guard(label) {
  const memInfo = readMemInfo();
  const mem = memInfo.memAvailableMb * 1024;
  const activity = readSwapActivityPages().activityPages;
  let temp = 0;
  try {
    temp = Number(readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8')) / 1000;
  } catch {
    temp = 0;
  }
  const disk = statfsSync(resolve('.'));
  const free = disk.bavail * disk.bsize;
  if (swapBaseline === undefined) { swapBaseline = activity; swapUsedBaseline = memInfo.swapUsedPages; }
  const state = { label, memKiB: mem, tempC: temp, diskFreeBytes: free, pageSizeBytes: PAGE_SIZE_BYTES, swapActivityDeltaPages: activity - swapBaseline, swapUsedNetDeltaPages: memInfo.swapUsedPages - swapUsedBaseline };
  const bad =
    mem <= 1048576 || temp >= 75 || free < 5 * 2 ** 30 || activity - swapBaseline > 512;
  if (bad) {
    report.guard.triggered = true;
    report.guard.reason = `resource guard triggered at ${label}: ${JSON.stringify(state)}`;
    throw Error(report.guard.reason);
  }
  return state;
}
function bytes(n) {
  return n;
}
function makeChinese(chars, chapterEvery) {
  const sentence = '雨在黎明前停了，她打开门，看见街道上没有人。';
  const parts = [];
  if (chapterEvery > 0) {
    let i = 1;
    let current = 0;
    while (current < chars) {
      const heading = i === 1 ? '第一章 测试章节' : `第${i}章 测试章节`;
      parts.push(heading + '\n');
      current += heading.length + 1;
      let block = '';
      while (block.length < chapterEvery && current < chars) {
        const piece = sentence.repeat(4) + '\n';
        block += piece;
        current += piece.length;
      }
      parts.push(block.slice(0, Math.max(0, chars - parts.reduce((n, x) => n + x.length, 0))));
      i++;
    }
    return parts.join('');
  }
  const repeated = [];
  let len = 0;
  while (len < chars) {
    repeated.push(sentence);
    len += sentence.length;
  }
  return repeated.join('').slice(0, chars);
}
function makeEnglish(chars) {
  const sentence = 'The rain stopped before dawn and she opened the door quietly. ';
  const parts = [];
  let len = 0;
  let chapter = 1;
  while (len < chars) {
    const heading = `Chapter ${chapter}\n`;
    parts.push(heading);
    len += heading.length;
    let block = '';
    while (block.length < 5000 && len < chars) {
      block += sentence;
      len += sentence.length;
    }
    parts.push(block + '\n');
    chapter++;
  }
  return parts.join('').slice(0, chars);
}

async function measure(name, text, opts = {}) {
  const state = guard(name);
  if (typeof global.gc === 'function') global.gc();
  const base = process.memoryUsage();
  const heapStart = base.heapUsed;
  let peakRss = base.rss;
  let peakHeap = base.heapUsed;
  const sampler = setInterval(() => {
    const m = process.memoryUsage();
    peakRss = Math.max(peakRss, m.rss);
    peakHeap = Math.max(peakHeap, m.heapUsed);
  }, 50);
  const inputChars = text.length;
  const t0 = performance.now();
  let prep;
  let prepMs;
  let windowMs;
  let windowSentences = 0;
  let firstReadableMs;
  try {
    if (opts.english) {
      // For English large text generate lazily already done by caller.
    }
    prep = await prepareTextImport({
      format: 'paste',
      files: [],
      pastedText: text,
      targetLanguage: opts.targetLanguage ?? 'zh-Hans',
      nativeLanguage: 'en',
      title: name,
      ...(opts.chapterMode ? { chapterMode: opts.chapterMode } : {}),
    });
    prepMs = Math.round(performance.now() - t0);
    if (!prep.ok) throw Error('prepare failed: ' + prep.error.code);
    const firstChapter = prep.value.chapters[0];
    const tw = performance.now();
    const win = segmentWindow(firstChapter?.text ?? '', firstChapter?.id ?? 'ch-1', 0, 2200, localBasicSegmenter);
    windowMs = Math.round((performance.now() - tw) * 100) / 100;
    windowSentences = win.result.sentences.length;
    firstReadableMs = Math.round(performance.now() - t0);
    const m = process.memoryUsage();
    peakRss = Math.max(peakRss, m.rss);
    peakHeap = Math.max(peakHeap, m.heapUsed);
    const result = {
      name,
      inputChars,
      inputBytes: bytes(Buffer.byteLength(text, 'utf8')),
      chapters: prep.value.chapters.length,
      targetChars: prep.value.targetChars,
      contentHashPrefix: prep.value.contentHash.slice(0, 20) + '…',
      importTimeMs: prepMs,
      firstWindowMs: windowMs,
      firstWindowSentences: windowSentences,
      firstReadableMs,
      rssMiB: Math.round((m.rss / 1048576) * 10) / 10,
      peakRssMiB: Math.round((peakRss / 1048576) * 10) / 10,
      rssDeltaMiB: Math.round(((peakRss - base.rss) / 1048576) * 10) / 10,
      heapUsedMiB: Math.round((m.heapUsed / 1048576) * 10) / 10,
      peakHeapMiB: Math.round((peakHeap / 1048576) * 10) / 10,
      heapDeltaMiB: Math.round(((peakHeap - heapStart) / 1048576) * 10) / 10,
      guard: state,
    };
    report.cases.push(result);
    console.log(
      JSON.stringify({
        name,
        chars: inputChars,
        chapters: result.chapters,
        importMs: prepMs,
        firstReadableMs,
        peakRssMiB: result.peakRssMiB,
        peakHeapMiB: result.peakHeapMiB,
      }),
    );
  } finally {
    clearInterval(sampler);
    prep = undefined;
    void prep;
  }
}

try {
  guard('start');
  // Isolated edge cases
  const invalid = decodeTextBytes(Uint8Array.from([0x80, 0x81, 0x82, 0x83, 0xff, 0xfe, 0x01]));
  const corrupt = await parseEpub(Uint8Array.from([1, 2, 3, 4, 5]));
  report.edgeCases = {
    invalidEncodingUncertain: invalid.ok ? invalid.uncertain : true,
    corruptEpubRejected: !corrupt.ok && corrupt.error.code === 'CORRUPT_EPUB_EOCD',
  };

  await measure('zh-100k-chapters', makeChinese(100_000, 4000));
  await measure('zh-1m-chapters', makeChinese(1_000_000, 4000));
  await measure('en-1m-chapters', makeEnglish(1_000_000), { english: true, targetLanguage: 'en' });
  await measure('zh-many-short-chapters', makeChinese(150_000, 32));
  await measure('zh-single-long-chapter-1m', makeChinese(1_000_000, 0));
  await measure('zh-5m-chapters', makeChinese(5_000_000, 5000));
  await measure('zh-10m-chapters', makeChinese(10_000_000, 5000));

  report.status = report.guard.triggered ? 'BLOCKED' : 'PASS';
  report.endedAt = new Date().toISOString();
  writeFileSync(resolve(outDir, 'perf.json'), JSON.stringify(report, null, 2));
  if (report.status === 'BLOCKED') process.exitCode = 2;
  console.log('TEXT PERF', report.status);
} catch (e) {
  report.status = report.guard.triggered ? 'BLOCKED' : 'FAILED';
  report.error = String(e && e.stack ? e.stack : e).slice(0, 800);
  report.endedAt = new Date().toISOString();
  writeFileSync(resolve(outDir, 'perf.json'), JSON.stringify(report, null, 2));
  console.log('TEXT PERF', report.status, report.guard.reason ?? report.error);
  process.exitCode = report.status === 'BLOCKED' ? 2 : 1;
}
