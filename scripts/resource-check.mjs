// Isolated control: same network workload with and without Playwright request listeners.
// Separate database mode measures real leveldb directory allocation under a temporary profile.
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { strict as assert } from 'node:assert';
import { setTimeout as sleep } from 'node:timers/promises';
import { PAGE_SIZE_BYTES, readMemInfo, readSwapActivityPages } from './lib/resource-guard.mjs';
const mode = process.argv[2];
assert(['baseline', 'listeners', 'database'].includes(mode));
const root = resolve('test-results');
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(root + '/isolate-');
let ctx, monitor, stop, sw;
function health() {
  const memInfo = readMemInfo();
  const mem = memInfo.memAvailableMb * 1024;
  const pages = readSwapActivityPages().activityPages;
  const disk = statfsSync(root);
  const temp = Number(readFileSync('/sys/class/thermal/thermal_zone0/temp')) / 1000;
  const data = { mem, pages, pageSizeBytes: PAGE_SIZE_BYTES, swapUsedPages: memInfo.swapUsedPages, swapActivityWindow: '2s', swapActivityDeltaPages: sw === undefined ? 0 : pages - sw, temp, free: disk.bavail * disk.bsize };
  if (mem <= 1048576 || temp >= 75 || data.free < 5 * 2 ** 30 || (sw !== undefined && pages - sw > 512))
    throw Error('resource guard ' + JSON.stringify(data));
  sw = pages;
  return data;
}

let code = '';
const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.url === '/')
    return res.setHeader('Content-Type', 'text/html').end('<!doctype html><title>Local probe</title>');
  if (req.url === '/probe.js') return res.setHeader('Content-Type', 'text/javascript').end(code);
  if (req.url === '/F-A/book.json') return res.end(readFileSync('apps/web/public/F-A/book.json'));
  res.end('1');
});
try {
  health();
  if (mode === 'database') {
    const { build } = await import('vite');
    const result = await build({
      configFile: false,
      logLevel: 'error',
      build: { write: false, lib: { entry: resolve('tests/browser-latest.ts'), formats: ['es'] } },
    });
    code = (Array.isArray(result) ? result[0] : result).output[0].code;
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  ctx = await chromium.launchPersistentContext(dir, {
    executablePath: '/usr/bin/chromium',
    args: ['--disable-background-networking'],
  });
  const p = ctx.pages()[0],
    cdp = await ctx.newCDPSession(p);
  await p.goto('http://127.0.0.1:' + server.address().port);
  let request = 0,
    response = 0;
  if (mode === 'listeners') {
    p.on('request', (r) => {
      if (r.url().includes('sample')) request++;
    });
    p.on('response', (r) => {
      if (r.ok() && r.url().includes('sample')) response++;
    });
  }
  monitor = setInterval(() => {
    try {
      health();
    } catch (e) {
      stop = e;
      clearInterval(monitor);
      void ctx.close();
    }
  }, 2000);
  const directory = dir + '/Default/IndexedDB';
  async function record(metrics) {
    const before = process.memoryUsage().heapUsed;
    global.gc();
    await cdp.send('HeapProfiler.collectGarbage');
    const { rss, heapUsed } = process.memoryUsage();
    const { usedSize } = await cdp.send('Runtime.getHeapUsage');
    const dom = await cdp.send('Memory.getDOMCounters');
    const allocated = existsSync(directory)
      ? Number(execFileSync('du', ['-s', '-B1', directory], { encoding: 'utf8' }).split(/\s/)[0])
      : 0;
    console.log(
      JSON.stringify({
        mode,
        ...metrics,
        request,
        response,
        allocated,
        rss,
        before,
        heapUsed,
        usedSize,
        ...dom,
      }),
    );
  }
  if (mode === 'database') {
    await p.exposeFunction('resourceReport', record);
    await p.evaluate(async () => {
      const { persistence } = await import('/probe.js');
      await persistence([100, 1000, 10000, 50000, 100000]);
    });
  } else {
    for (let n = 0; n <= 3000; n += 500) {
      if (n)
        await p.evaluate(async () => {
          for (let i = 0; i < 500; i++) await (await fetch('/sample')).text();
        });
      await sleep(250);
      await record({ requests: n });
    }
    if (mode === 'listeners') assert(request === 3000 && response === 3000);
  }
  console.log(JSON.stringify({ mode, pass: true }));
} finally {
  clearInterval(monitor);
  await ctx?.close();
  server.close();
  rmSync(dir, { recursive: true });
  if (stop) throw stop;
}
