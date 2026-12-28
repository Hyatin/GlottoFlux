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
  for (let batch = 0; batch < 100; batch++) {
    const from = state.cp.revision,
      facts = [];
    for (let i = 0; i < 48; i++) {
      const row = prepareTransaction(book, state, { kind: 'continuous', enabled: i % 2 === 0 }, device).row;
      state = row.state;
      facts.push({ payload: row.payload, operation: row.operation });
    }
    const start = performance.now();
    const result = exchange(db, account, 'push', { b: 'F-A', page: { seed, from, guest: false, facts }, v });
    times.push(performance.now() - start);
    assert.equal(result.n, state.cp.revision);
    v = result.v;
    if (v % 25 === 0)
      console.log('operations', result.n, 'bytes', statSync(file).size, 'rss', process.memoryUsage().rss);
  }
  console.log(
    '100 x 48 metadata operations, SQLite exchange ms',
    JSON.stringify({
      sum: times.reduce((x, y) => x + y),
      p95: times.sort((x, y) => x - y)[94],
      peak: times.at(-1),
    }),
  );
  if (live) {
    browser = await chromium.launch({ executablePath: '/usr/bin/chromium' });
    const pg = await browser.newPage();
    const offsets = [];
    pg.on('request', (req) => {
      if (req.url().endsWith('/pull')) offsets.push(req.postDataJSON().from);
    });
    await pg.goto(origin);
    const f = (k) => pg.locator('[aria-label="' + k + '"]');
    await f('Account').click();
    await f('Username').fill('history');
    await f('Password').fill(password);
    const t = performance.now();
    await Promise.all([pg.waitForEvent('load'), f('login').click()]);
    await f('Play').waitFor({ timeout: 120000 });
    const elapsed = performance.now() - t;
    assert.equal(offsets.length, 100);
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
    const start = performance.now();
    await pg.reload();
    await f('Play').waitFor();
    assert.equal(offsets.length, 100);
    console.log('warm reload ms', performance.now() - start, 'extra pages', offsets.length - 100);
  }
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill();
    await once(server, 'exit');
  }
  db.close();
  rmSync(dir, { recursive: true });
}
