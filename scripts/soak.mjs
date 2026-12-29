import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
function usage() {
  const rows = execFileSync('ps', ['-eo', 'pid=,ppid=,rss=,times='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((l) => l.trim().split(/\s+/).map(Number));
  const ids = new Set([process.pid]);
  let size;
  do {
    size = ids.size;
    for (const [pid, parent] of rows) if (ids.has(parent)) ids.add(pid);
  } while (ids.size > size);
  return rows
    .filter((r) => ids.has(r[0]))
    .reduce((a, r) => ({ rssKiB: a.rssKiB + r[2], cpuSeconds: a.cpuSeconds + r[3] }), {
      rssKiB: 0,
      cpuSeconds: 0,
    });
}
export async function soak(page, api) {
  const { ready, click, set, apply, grain, waitFor } = api;
  await page.addInitScript(() => {
    window.stats = { frames: 0, starts: 0, seconds: 0, errors: 0, peak: 0 };
    const connect = AudioWorkletNode.prototype.connect;
    AudioWorkletNode.prototype.connect = function (node, ...args) {
      const meter = this.context.createAnalyser(),
        buf = new Float32Array(512);
      connect.call(this, meter);
      this.port.addEventListener('message', ({ data: d }) => {
        if (d.kind === 'started') window.stats.starts++;
        if (d.kind === 'failed') window.stats.errors++;
        if (d.kind === 'progress') {
          meter.getFloatTimeDomainData(buf);
          window.stats.peak = Math.max(...buf, window.stats.peak);
          window.stats.frames += d.frames;
          window.stats.seconds += d.frames / this.context.sampleRate;
        }
      });
      return connect.call(this, node, ...args);
    };
  });
  await page.reload();
  await ready();
  await click('Remove 3');
  await click('Remove 2');
  await grain('chapter');
  await set('Repeat 1', 100);
  await set('Cycles', 3);
  await page.locator('aside details summary').first().click();
  await set('target', 1.25);
  await set('repeatGapMs', 0);
  await apply();
  await waitFor((s) => s.cp.activePolicy.steps[0].count === 100);
  const start = performance.now(),
    duration = Number(process.env.GF_SECONDS ?? 7200);
  console.log('F-B real-time speech 1.25x', new Date().toISOString(), duration);
  await click('Play');
  let last = 0;
  do {
    await delay(last ? 30000 : 5000);
    const stats = await page.evaluate(async () => ({
      ...window.stats,
      storage: (await navigator.storage.estimate()).usage,
      heap: performance.memory?.usedJSHeapSize,
    }));
    const elapsed = (performance.now() - start) / 1000;
    console.log(JSON.stringify({ elapsed, ...stats, ...usage() }));
    assert(stats.seconds > last && stats.errors === 0 && stats.peak > 0);
    last = stats.seconds;
  } while (last < duration);
  await click('Pause');
  await waitFor((s) => s.cp.status === 'paused');
}
