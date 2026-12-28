import { test, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { migrate } from '../apps/api/schema.ts';
import { exchange } from '../apps/api/sync.ts';
import { prepareTransaction, reproduce, type Page } from '@glottoflux/application';
import { initial } from '@glottoflux/core';
import type { Book, Policy } from '@glottoflux/contracts';
import data from '../apps/web/public/F-A/book.json';
const book = data.manifest as Book;
const p: Policy = {
  schemaVersion: 1,
  id: 'bench',
  revision: 1,
  grain: { kind: 'chapter' },
  steps: [{ id: 'one', selector: { role: 'target_full' }, count: 1 }],
  cycleCount: 1,
  rates: { default: 1, native: 1, target: 1 },
  repeatGapMs: 0,
  stepGapMs: 0,
  cycleGapMs: 0,
  unitGapMs: 0,
  advancement: { kind: 'auto' },
};
function example() {
  const seed = initial(book, p, randomUUID(), randomUUID());
  const first = prepareTransaction(book, seed, { kind: 'play' }, 'first').row;
  const next = prepareTransaction(
    book,
    first.state,
    { kind: 'restore', runId: randomUUID(), freshAttempt: true },
    'second',
  ).row;
  const facts = [first, next].map(({ operation, payload }) => ({ operation, payload }));
  const page: Page = { seed, facts, guest: true, from: 0 };
  return { first, next, page };
}
test('A10 A15 preserve original producer and regenerate suspended attempt', () => {
  const { first, next, page } = example();
  expect(next.state.cp.focus!.job.attemptId).not.toEqual(first.state.cp.focus!.job.attemptId);
  expect(reproduce(book, first.state, page.facts[1]!)).toEqual(next);
  expect(reproduce(book, page.seed, page.facts[0]!)).toEqual(first);
});
test('A05 A12 A13 A19 unpublished import retries atomically after damaged second page', () => {
  const db = migrate(':memory:');
  db.exec("insert into accounts values('a','u','s','h')");
  const { page } = example();
  const x = { b: 'F-A', v: 0, from: 0, total: 2, page: { ...page, facts: page.facts.slice(0, 1) } };
  const push = () => exchange(db, 'a', 'push', x);
  expect(push()).toEqual(push());
  x.page.from = 1;
  x.page.facts = structuredClone(page.facts.slice(1));
  x.page.facts[0]!.operation = { ...x.page.facts[0]!.operation, deviceId: 'tampered' };
  expect(push).toThrow();
  expect(db.prepare('select * from books').all()).toHaveLength(0);
  x.page.facts = page.facts.slice(1);
  expect(push()).toEqual(push());
  expect(db.prepare('select * from operations').all()).toHaveLength(2);
  db.exec("update journeys set state='{}'");
  expect(() => exchange(db, 'a', 'pull', { ...x, v: 1 })).toThrow();
  db.close();
});
test('A19 schema migration reopens and rejects unknown versions', () => {
  const dir = mkdtempSync('/tmp/gf-schema-'),
    path = dir + '/test.sqlite';
  try {
    migrate(path).close();
    const db = migrate(path);
    db.exec('pragma user_version=11');
    db.close();
    expect(() => migrate(path)).toThrow('DATABASE_VERSION');
  } finally {
    rmSync(dir, { recursive: true });
  }
});
