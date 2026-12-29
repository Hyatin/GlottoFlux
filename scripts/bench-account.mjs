import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { migrate } from '../apps/api/schema.ts';
import { exchange } from '../apps/api/sync.ts';
import data from '../apps/web/public/F-A/book.json' with { type: 'json' };
import { initial } from '@glottoflux/core';
import { prepareTransaction } from '@glottoflux/application';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, statSync, rmSync } from 'node:fs';
import assert from 'node:assert/strict';
const dir = mkdtempSync('/tmp/gf-growth-'),
  file = dir + '/growth.sqlite';
const db = migrate(file);
const total = Number(process.env.GF_ROWS ?? 4800);
assert([4800, 10000, 25000, 50000, 100000].includes(total));
const pages = Math.ceil(total / 48);
const live = process.argv.includes('--history');
let server, browser;
const origin = 'http://127.0.0.1:4399',
  password = randomUUID();

try {
  const book = data.manifest;
  const p = {
    schemaVersion: 1,
    id: 'bench',
    revision: 1,
    grain: { kind: 'sentence' },
    steps: [{ id: 'one', selector: { role: 'target_full' }, count: 1 }],
    cycleCount: 1,
    rates: { default: 1, native: 1, target: 1 },
    repeatGapMs: 0,
    stepGapMs: 0,
    cycleGapMs: 0,
    unitGapMs: 0,
    advancement: { kind: 'auto' },
  };
  let account = 'test';
  if (live) {
    server = spawn(process.execPath, ['--experimental-transform-types', 'apps/api/server.ts'], {
      env: { ...process.env, GF_PORT: '4399', GF_DB: file },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await Promise.race([
      once(server.stdout, 'data'),
      once(server, 'exit').then(() => {
        throw Error('api');
      }),
    ]);
    const response = await fetch(origin + '/api/register', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Tab': randomUUID() },
      body: JSON.stringify({ name: 'history', password, device: randomUUID(), version: 1 }),
    });
    assert(response.ok);
    account = (await response.json()).account;
  } else db.exec("insert into accounts values('test','test','unused','unused')");
  const seed = initial(book, p, randomUUID(), randomUUID());
  let state = seed,
    v = 0;
  const device = randomUUID();
  const times = [];
  console.log(
    process.version,
    process.arch,
    db.prepare('select sqlite_version() as sqlite').get(),
    statSync(file).size,
  );
  for (let batch = 0; batch < pages; batch++) {
    const from = state.cp.revision,
      facts = [];
    for (let i = 0; i < Math.min(48, total - from); i++) {
      const row = prepareTransaction(book, state, { kind: 'continuous', enabled: i % 2 === 0 }, device).row;
      state = row.state;
      facts.push({ payload: row.payload, operation: row.operation });
    }
    const start = performance.now();
    const result = exchange(db, account, 'push', { b: 'F-A', page: { seed, from, guest: false, facts }, v });
    times.push(performance.now() - start);
    assert.equal(result.n, state.cp.revision);
    v = result.v;
    if (v % 25 === 0 || result.n === total)
      console.log('operations', result.n, 'bytes', statSync(file).size, 'rss', process.memoryUsage().rss);
  }
  console.log(
    total,
    'metadata operations, SQLite exchange ms',
    JSON.stringify({
      sum: times.reduce((x, y) => x + y),
      p50: times.sort((x, y) => x - y)[Math.ceil(0.5 * pages) - 1],
      p95: times[Math.ceil(0.95 * pages) - 1],
      p99: times[Math.ceil(0.99 * pages) - 1],
      peak: times.at(-1),
    }),
  );
  if (live && process.argv.includes('--stop-after-seed')) {
    const exited = once(server, 'exit');
    server.kill('SIGTERM');
    await exited;
    assert.equal(server.signalCode, 'SIGTERM');
  } else if (live) {
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium' });
    const pg = await browser.newPage();
    const offsets = [];
    const network = [],
      sent = new Map();
    pg.on('requestfinished', (r) => {
      if (sent.has(r)) {
        network.push(performance.now() - sent.get(r));
        sent.delete(r);
      }
    });
    await pg.addInitScript(() => {
      let prev = performance.now();
      window.maxTick = 0;
      setInterval(() => {
        const t = performance.now();
        window.maxTick = Math.max(window.maxTick, t - prev);
        prev = t;
      }, 50);
    });
    pg.on('request', (req) => {
      if (req.url().endsWith('/pull')) {
        offsets.push(req.postDataJSON().from);
        sent.set(req, performance.now());
      }
    });
    await pg.goto(origin);
    const f = (k) => pg.locator('[aria-label="' + k + '"]');
    await f('Account').click();
    await f('Username').fill('history');
    await f('Password').fill(password);
    const t = performance.now();
    await Promise.all([pg.waitForEvent('load'), f('login').click()]);
    await f('Play').waitFor({ timeout: 480000 });
    const elapsed = performance.now() - t;
    assert.equal(offsets.length, pages);
    assert(offsets.every((x, i) => x === i * 48));
    await pg.waitForFunction(() =>
      document.querySelector('[aria-label=Account]').innerText.includes('已同步'),
    );
    console.log(
      'first login ms',
      elapsed,
      'pages',
      offsets.length,
      await pg.evaluate(async () => ({
        storage: (await navigator.storage.estimate()).usage,
        heap: performance.memory.usedJSHeapSize,
      })),
    );
    network.sort((a, b) => a - b);
    console.log(
      'HTTP pull ms',
      network.length,
      ...[0.5, 0.95, 0.99].map((q) => network[Math.ceil(q * network.length) - 1]),
      'max 50ms timer interval',
      await pg.evaluate(() => window.maxTick),
    );
    const verify = async () => {
      const snapshot = await pg.evaluate(async () => {
        const db = await new Promise((ok) => {
          const r = indexedDB.open('GlottoFlux.sessions.' + sessionStorage.getItem('gf-account'));
          r.onsuccess = () => ok(r.result);
        });
        try {
          const tx = db.transaction(['operations', 'sessions']);
          const read = (r) =>
            new Promise((ok) => {
              r.onsuccess = () => ok(r.result);
            });
          const count = await read(tx.objectStore('operations').count());
          const s = (await read(tx.objectStore('sessions').getAll()))[0];
          return {
            count,
            id: s.cp.journeyId,
            cursor: s.cp.storyCursor,
            status: s.cp.status,
            rev: s.cp.revision,
          };
        } finally {
          db.close();
        }
      });
      assert.equal(snapshot.id, seed.cp.journeyId);
      assert.equal(snapshot.cursor, state.cp.storyCursor);
      assert(snapshot.rev >= total && snapshot.rev === snapshot.count && snapshot.status === 'paused');
      console.log('consistent operations', snapshot.count);
    };
    await verify();
    const start = performance.now();
    await pg.reload();
    await f('Play').waitFor();
    assert.equal(offsets.length, pages);
    console.log('warm reload ms', performance.now() - start, 'extra pages', offsets.length - pages);
    await verify();
  }
} finally {
  await browser?.close();
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
  db.close();
  rmSync(dir, { recursive: true });
  console.log('temporary database removed');
}
