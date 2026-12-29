import { test, expect } from 'vitest';
import { readFileSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pack, checkStamp, validateSession, type Policy, type Book } from '@glottoflux/contracts';
import { initial, reduce, token } from '@glottoflux/core';
import { resumeStamp } from '@glottoflux/application';
import { migrate } from '../apps/api/schema.ts';
import { exchange, settle } from '../apps/api/sync.ts';
import data from '../apps/web/public/F-A/book.json';
const book = data.manifest as Book;
const policy: Policy = {
  schemaVersion: 1,
  id: 'custom',
  revision: 1,
  grain: { kind: 'phrase' },
  steps: [{ id: 's0', selector: { role: 'target_full' }, count: 1 }],
  cycleCount: 1,
  rates: { default: 1, target: 1, native: 1 },
  repeatGapMs: 0,
  stepGapMs: 0,
  cycleGapMs: 0,
  unitGapMs: 0,
  advancement: { kind: 'auto' },
};
const b = randomUUID(),
  edition = randomUUID(),
  media = randomUUID();
const project = (s: ReturnType<typeof initial>) => pack(s, b, edition, media);
const start = () => initial(book, policy, randomUUID(), randomUUID());
test('R-S01 boundary: API has no engine, content, web, fixture or adapter imports', () => {
  const pkg = JSON.parse(readFileSync('apps/api/package.json', 'utf8'));
  expect(Object.keys(pkg.dependencies).filter((k) => k.startsWith('@glottoflux/'))).toEqual([
    '@glottoflux/contracts',
  ]);
  for (const f of readdirSync('apps/api').filter((f) => f.endsWith('.ts'))) {
    const src = readFileSync('apps/api/' + f, 'utf8');
    expect(src).not.toMatch(
      /@glottoflux\/(?:adapters|core|application)|\.\.\/web|F-[AB]\b|readFile|book\.json/,
    );
  }
  for (const d of ['contracts', 'core'])
    for (const f of readdirSync('packages/' + d + '/src').filter((f) => f.endsWith('.ts'))) {
      expect(
        readFileSync('packages/' + d + '/src/' + f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''),
      ).not.toMatch(
        /from ['"](?:node:|@glottoflux\/(?:application|adapters))|\b(?:fetch|indexedDB|document|Date\.now)\b/,
      );
    }
});
test('R-S03 strict sync schema rejects private fields, malformed ids, counts and nested text', () => {
  const x = project(start());
  for (const obj of [
    { ...x, manifest: {} },
    { ...x, media: 'sha256:' + media },
    { ...x, cursor: Infinity },
    { ...x, active: { ...x.active, id: 'novel.txt' } },
    {
      ...x,
      active: { ...x.active, steps: [{ ...policy.steps[0], text: 'hidden' }] },
    },
    { ...x, group: [] },
    { ...x, continuous: 1 },
    { ...x, schema: 2 },
  ])
    expect(() => checkStamp(obj as typeof x)).toThrow();
});
test('R-S05/06/07 cumulative offset and remaining steps only for a matching version', () => {
  let s = reduce(book, start(), { kind: 'play' }).state;
  const t = token(s.cp.focus!.job);
  s = reduce(book, s, {
    kind: 'media',
    event: { kind: 'started', token: t, sequence: 1, mediaMs: 0 },
  }).state;
  s = reduce(book, s, {
    kind: 'media',
    event: {
      kind: 'progress',
      token: t,
      sequence: 2,
      fromMs: 0,
      toMs: 400,
      effectiveWallMs: 401,
    },
  }).state;
  const x = project(s);
  const resume = (m: string, e: string = edition) => resumeStamp(book, x, b, e, m, randomUUID());
  expect(resume(media).cp.focus!.confirmedMediaMs).toBe(400);
  expect(resume(randomUUID()).cp.focus!.confirmedMediaMs).toBe(0);
  expect(() => resume(media, randomUUID())).toThrow('EDITION_MISMATCH');
  const next = resume(media);
  expect(validateSession(next, book)).toBe(true);
  expect(() =>
    reduce(book, next, {
      kind: 'media',
      event: {
        kind: 'progress',
        token: t,
        sequence: 3,
        fromMs: 400,
        toMs: 800,
        effectiveWallMs: 400,
      },
    }),
  ).toThrow();
  next.prefix!.wall = 1;
  expect(validateSession(next, book)).toBe(false);
});
test('R-S14/15 conflicting edits, lost response, repeat and sequential devices accumulate once', () => {
  const db = migrate(':memory:');
  try {
    db.exec("insert into accounts values('a','reader','unused','unused')");
    const x = {
      version: 2,
      b,
      v: 0,
      key: randomUUID(),
      stamp: project(start()),
      delta: [100, 200, 300],
    };
    const commit = () => exchange(db, 'a', 'push', x);
    const y = { ...x, key: randomUUID(), delta: [200, 0, 50] };
    expect(commit()).toEqual(commit());
    expect(() => exchange(db, 'a', 'push', y)).toThrow('CONFLICT');
    y.v = 1;
    expect(exchange(db, 'a', 'push', y).counters).toEqual([300, 200, 350]);
    expect(() => commit()).toThrow('CONFLICT');
    expect(exchange(db, 'a', 'pull', { version: 2, b }).counters).toEqual([300, 200, 350]);
    expect(exchange(db, 'other', 'pull', { version: 2, b }).stamp).toBeUndefined();
  } finally {
    db.close();
  }
});
test('R-S22 v1 snapshot migration rollback and retry; only reliable counters', () => {
  const dir = mkdtempSync('/tmp/gf-migrate-'),
    path = dir + '/old.sqlite';
  try {
    const play = reduce(book, start(), { kind: 'play' });
    const t = token(play.state.cp.focus!.job);
    const begin = reduce(book, play.state, {
      kind: 'media',
      event: { kind: 'started', token: t, sequence: 1, mediaMs: 0 },
    });
    const progress = reduce(book, begin.state, {
      kind: 'media',
      event: { kind: 'progress', token: t, sequence: 2, fromMs: 0, toMs: 400, effectiveWallMs: 401 },
    });
    const s = progress.state;
    const db = new DatabaseSync(path);
    db.exec(`create table accounts(a text primary key);insert into accounts values('a');
 create table settings(a,scope,v,data);insert into settings values('a','language',1,'"en"'),('a','language',2,'"zh"');
 create table books(a,b,j,v,cursor);create table journeys(a,b,j,state,rev);
 create table facts(a,j,n,kind,data);create table operations(n);
 pragma user_version=1`);
    db.prepare("insert into books values('a','F-A',?,4,1)").run(s.cp.journeyId);
    db.prepare("insert into journeys values('a','F-A',?,?,?)").run(
      s.cp.journeyId,
      JSON.stringify(s),
      s.cp.revision,
    );
    for (const delta of [play, begin, progress])
      db.prepare("insert into facts values('a',?,?,'events',?)").run(
        s.cp.journeyId,
        delta.state.cp.revision,
        JSON.stringify(delta.events),
      );
    db.close();
    expect(() => migrate(path)).toThrow('LEGACY_STATE');
    const retry = new DatabaseSync(path);
    expect(retry.prepare('pragma user_version').get()!.user_version).toBe(1);
    retry.exec('update books set cursor=0');
    retry.close();
    expect(() => migrate(path)).toThrow('LEGACY_EXPOSURE');
    const repaired = new DatabaseSync(path);
    repaired
      .prepare("insert into facts values('a',?,?,'exposures',?)")
      .run(s.cp.journeyId, s.cp.revision, JSON.stringify(progress.exposures));
    repaired.close();
    const current = migrate(path);
    expect(current.prepare('select v from settings').all()).toEqual([{ v: 2 }]);
    expect(current.prepare('select count(*) n from legacy_settings').get()!.n).toBe(2);
    const r = exchange(current, 'a', 'pull', { version: 2, b: 'F-A' });
    expect(r.counters).toEqual([401, 0, 0]);
    expect(r.stamp!.group!.offset).toBe(400);
    expect(() =>
      settle(current, 'a', randomUUID(), {
        version: 2,
        b: 'F-A',
        v: 3,
        key: randomUUID(),
        delta: [401, 0, 0],
      }),
    ).toThrow('CONFLICT');
    expect(r.v).toBe(4);
    expect(r.stamp!.j).toBe(s.cp.journeyId);
    expect(current.prepare('select count(*) n from legacy_journeys').get()!.n).toBe(1);
    current.close();
    const again = migrate(path);
    expect(again.prepare('select count(*) n from stamps').get()!.n).toBe(1);
    again.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('R-S15 conflict resolution reconciles an unacknowledged installation exactly once', () => {
  const db = migrate(':memory:');
  try {
    db.exec("insert into accounts values('a','reader','unused','unused')");
    const d = randomUUID(),
      other = randomUUID(),
      third = randomUUID();
    const send = (v: number, device: string, key: string) => {
      const x = {
        version: 2,
        b,
        v,
        key,
        stamp: project(start()),
        delta: [10, 0, 0],
      };
      return exchange(db, 'a', 'push', x, device);
    };
    const key = randomUUID();
    send(0, d, key);
    send(1, other, randomUUID());
    const q = {
      version: 2,
      b,
      key,
      v: 0,
      delta: [10, 0, 0] as [number, number, number],
    };
    settle(db, 'a', d, q);
    q.key = randomUUID();
    settle(db, 'a', third, q);
    settle(db, 'a', third, q);
    const snapshot = exchange(db, 'a', 'pull', { version: 2, b });
    expect(snapshot.v).toBe(2);
    expect(snapshot.counters).toEqual([30, 0, 0]);
    for (let i = 2; i < 40; i++) send(i, randomUUID(), randomUUID());
    expect(db.prepare('select count(*) n from receipts').get()!.n).toBeLessThanOrEqual(33);
    expect(() => settle(db, 'a', third, q)).toThrow('CONFLICT');
  } finally {
    db.close();
  }
});

test('R1-05/06/07 changed installation after lost acknowledgement', () => {
  const db = migrate(':memory:');
  try {
    db.exec("insert into accounts values('a','reader','unused','unused')");
    const key = randomUUID(),
      device = randomUUID();
    const q = { version: 2, b, key, v: 0, delta: [10000, 0, 0] as [number, number, number] };
    const x = { ...q, stamp: project(start()) };
    exchange(db, 'a', 'push', x, device);
    exchange(db, 'a', 'push', { ...x, v: 1, key: randomUUID() }, randomUUID());
    settle(db, 'a', randomUUID(), q);
    expect(exchange(db, 'a', 'pull', { version: 2, b }).counters).toEqual([20000, 0, 0]);
  } finally {
    db.close();
  }
});
test('R1-01..15 receipt replay mismatch, rollback, retirement, restart and isolation', () => {
  const dir = mkdtempSync('/tmp/gfr1-db-'),
    path = dir + '/db';
  let db = migrate(path);
  try {
    db.exec("insert into accounts values('a','a','unused','unused'),('b','b','unused','unused')");
    const d = randomUUID(),
      key = randomUUID();
    const q = { version: 2, b, key, v: 0, delta: [10000, 0, 0] as [number, number, number] },
      x = { ...q, stamp: project(start()) };
    const count = () => exchange(db, 'a', 'pull', { version: 2, b }).counters[0];
    exchange(db, 'a', 'push', x, d);
    db.close();
    db = migrate(path);
    exchange(db, 'a', 'push', x, d);
    exchange(db, 'b', 'push', x, randomUUID());
    expect(count()).toBe(10000);
    const other = randomUUID();
    exchange(db, 'a', 'push', { ...x, v: 1, key: randomUUID() }, other);
    expect(() => settle(db, 'a', randomUUID(), { ...q, delta: [5, 0, 0] })).toThrow('CONFLICT');
    expect(() => exchange(db, 'a', 'push', { ...x, v: 2 }, other)).toThrow('CONFLICT');
    settle(db, 'a', randomUUID(), q);
    expect(count()).toBe(20000);
    const missing = { ...q, key: randomUUID() };
    db.exec("create trigger fail before insert on receipts begin select raise(abort,'abort');end");
    expect(() => settle(db, 'a', d, missing)).toThrow();
    expect(count()).toBe(20000);
    db.exec('drop trigger fail');
    settle(db, 'a', d, missing);
    settle(db, 'a', randomUUID(), missing);
    expect(count()).toBe(30000);
    expect(() => settle(db, 'a', randomUUID(), q)).toThrow('CONFLICT');
    for (let v = 2; v < 46; v++) exchange(db, 'a', 'push', { ...x, v, key: randomUUID() }, randomUUID());
    expect(() => settle(db, 'a', randomUUID(), missing)).toThrow('CONFLICT');
    expect(count()).toBe(470000);
    expect(db.prepare("select count(*) n from receipts where a='a'").get()!.n).toBe(32);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test('R1-08/12/14 v2 migration rollback, retry and ambiguous receipts after upgrade', () => {
  const dir = mkdtempSync('/tmp/gfr1-upgrade-'),
    path = dir + '/old.sqlite';
  let db = migrate(path);
  try {
    db.exec("insert into accounts values('a','reader','unused','unused')");
    const q = { version: 2, b, key: randomUUID(), v: 0, delta: [10, 0, 0] as [number, number, number] };
    const stamp = project(start());
    exchange(db, 'a', 'push', { ...q, stamp }, randomUUID());
    const last = { ...q, v: 1, key: randomUUID() };
    exchange(db, 'a', 'push', { ...last, stamp }, randomUUID());
    // Isolated fixture: reconstruct the prior table layout and force a late DDL failure.
    db.exec(`ALTER TABLE receipts DROP COLUMN base;
     ALTER TABLE receipts DROP COLUMN amount;
     ALTER TABLE stamps DROP COLUMN floor;
     PRAGMA user_version=2`);
    db.close();
    expect(() => migrate(path)).toThrow(/receipt_token/);
    db = new DatabaseSync(path);
    expect(db.prepare('pragma user_version').get()!.user_version).toBe(2);
    expect(
      db
        .prepare("pragma table_info('stamps')")
        .all()
        .some((x) => x.name === 'floor'),
    ).toBe(false);
    db.exec('DROP INDEX receipt_token');
    db.close();
    db = migrate(path);
    expect(db.prepare('pragma user_version').get()!.user_version).toBe(3);
    expect(() => settle(db, 'a', randomUUID(), q)).toThrow('CONFLICT');
    expect(() => settle(db, 'a', randomUUID(), { ...q, key: randomUUID() })).toThrow('CONFLICT');
    settle(db, 'a', randomUUID(), last);
    expect(exchange(db, 'a', 'pull', { version: 2, b })).toEqual({ stamp, v: 2, counters: [20, 0, 0] });
  } finally {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true });
  }
});
