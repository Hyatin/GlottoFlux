import assert from 'node:assert/strict';
export async function tour(p, url) {
  p.setDefaultTimeout(7500);
  const cdp = await p.context().newCDPSession(p);
  await cdp.send('Performance.enable');
  await p.addInitScript(() => {
    const m = (window.measure = { contexts: 0, nodes: 0, frames: 0, errors: 0, intervals: 0, saves: 0 });
    const open = new Set();
    const si = window.setInterval,
      ci = window.clearInterval;
    window.setInterval = (...a) => {
      const id = si(...a);
      open.add(id);
      m.intervals = open.size;
      return id;
    };
    window.clearInterval = (id) => {
      open.delete(id);
      m.intervals = open.size;
      ci(id);
    };
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...a) {
      if (this.name === 'sessions') m.saves++;
      return put.apply(this, a);
    };
    window.AudioContext = class extends AudioContext {
      constructor(...a) {
        super(...a);
        m.contexts++;
        m.rate = this.sampleRate;
      }
    };
    window.AudioWorkletNode = class extends AudioWorkletNode {
      constructor(...a) {
        super(...a);
        m.nodes++;
        this.port.addEventListener('message', ({ data: d }) => {
          m.frames += d.frames || 0;
          if (d.kind === 'failed') m.errors++;
        });
      }
    };
  });
  await p.goto(url + '/?book=F-B#editor');
  const field = (k) => p.locator('[aria-label="' + k + '"]');
  await field('Remove 3').click();
  await field('Remove 2').click();
  await p.locator('[data-grain=chapter]').click();
  await field('Repeat 1').fill('12');
  await field('When').selectOption('now');
  await p.locator('aside .apply').click();
  await p.waitForTimeout(500);
  await p.locator('a[href="#player"]').first().click();
  await p.locator('.play').click();
  await p.waitForFunction(() => window.measure.frames > 0);
  const start = Date.now(),
    times = [];
  async function sample() {
    const metrics = (await cdp.send('Performance.getMetrics')).metrics;
    const m = await p.evaluate(() => ({
      ...window.measure,
      progress: document.querySelector('[data-testid=frontier]').textContent,
    }));
    console.log(
      JSON.stringify({
        sec: (Date.now() - start) / 1000,
        ...m,
        ...Object.fromEntries(
          metrics
            .filter((x) => ['JSHeapUsedSize', 'TaskDuration', 'JSEventListeners', 'Nodes'].includes(x.name))
            .map((x) => [x.name, x.value]),
        ),
      }),
    );
    assert.equal(m.contexts, 1);
    assert.equal(m.nodes, 1);
    assert.equal(m.errors, 0);
    return m;
  }
  await sample();
  for (let i = 0; i < 100; i++) {
    const next = ['library', 'lyrics', 'settings', 'editor', 'modes', 'player', 'wide', 'player'][i % 8];
    const ms = await p.evaluate(async (next) => {
      const t = performance.now();
      location.hash = next;
      while (document.querySelector('.studio').dataset.view !== next) {
        await new Promise((r) => requestAnimationFrame(r));
        if (performance.now() - t > 2500) throw Error('navigation timeout');
      }
      return performance.now() - t;
    }, next);
    times.push(ms);
    await p.waitForTimeout(145);
  }
  await p.goBack();
  await p.goForward();
  await field('Theme').selectOption('dark');
  await p.locator('.tools button').click();
  await field('Account').click();
  await p.keyboard.press('Escape');
  await cdp.send('HeapProfiler.collectGarbage');
  console.log('navigation', times.sort((a, b) => a - b)[49], times[94], times[99]);
  let m = await sample();
  for (let j = 0; j < 20 && m.frames / m.rate < 900; j++) {
    await p.evaluate((i) => (location.hash = i % 2 ? 'lyrics' : 'player'), j);
    await p.waitForTimeout(60000);
    const n = await sample();
    assert(n.frames > m.frames);
    m = n;
  }
  assert(m.frames / m.rate >= 900);
  await p.locator('.play').click();
  await p.waitForTimeout(800);
  await field('Play').waitFor();
  console.log('PASS tour');
}
