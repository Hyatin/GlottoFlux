import { readFile } from 'node:fs/promises';
import { loadSpeechBook } from '@glottoflux/adapters';
import { canonical, validateSession, type Session, type Book } from '@glottoflux/contracts';
import { seedFor, reproduce, type Page } from '@glottoflux/application';
import { requireValid as check, transaction, type DB } from './schema.ts';

const catalog = new Map<string, Book>();
for (const b of ['F-A', 'F-B']) {
  const book = await loadSpeechBook(
    JSON.parse(await readFile('apps/web/public/' + b + '/book.json', 'utf8')),
  );
  check(book.ok);
  catalog.set(b, book.value.manifest);
}
type Request = {
  b: string;
  v: number;
  page: Page;
  from: number;
  parent?: string;
  parentV?: number;
  total?: number;
};
export function exchange(db: DB, a: string, action: string, x: Request) {
  const { b, v, page, from } = x,
    book = catalog.get(b);
  check(book);
  return transaction(db, () => {
    const head = db.prepare('select j,v from books where a=? and b=?').get(a, b);
    if (action === 'pull') {
      if (!head) return null;
      const j = String(head.j);
      const r = db.prepare('select * from journeys where a=? and j=?').get(a, j)!;
      check(Number.isSafeInteger(from) && from >= 0 && from <= Number(r.rev));
      const snapshot = JSON.parse(String(r.state));
      check(validateSession(snapshot, book) && snapshot.cp.revision === r.rev && snapshot.cp.journeyId === j);
      check(v === head.v, 'CONFLICT');
      const facts = db
        .prepare('select data from operations where a=? and j=? and n>? order by n limit 48')
        .all(a, j, from)
        .map((t) => JSON.parse(String(t.data)));
      return { page: { seed: JSON.parse(String(r.seed)), from, facts, guest: false }, n: r.rev, v };
    }
    check(
      Number.isSafeInteger(v) &&
        v >= 0 &&
        Array.isArray(page.facts) &&
        page.facts.length <= 48 &&
        Number.isSafeInteger(page.from) &&
        page.from >= 0 &&
        typeof page.guest === 'boolean',
    );
    const seed = seedFor(book, page.seed),
      j = seed.cp.journeyId;
    check(/^[a-f0-9-]{36}$/.test(j));
    const saved = db.prepare('select * from journeys where a=? and j=?').get(a, j);
    let state: Session = seed;
    const end = page.from + page.facts.length;
    const staging = page.guest && !head;
    if (staging) check(Number.isSafeInteger(x.total) && x.total! >= end && v === 0);
    if (page.guest && head) check(saved?.guest === 1 && end <= Number(saved.rev), 'CONFLICT');
    const version = Number(head?.v ?? 0);

    if (saved) {
      check(
        (head?.j === j || (staging && saved.guest === 1)) && saved.b === b && saved.seed === canonical(seed),
        'CONFLICT',
      );
      if (page.from < Number(saved.rev) || !page.facts.length) {
        check(page.from + page.facts.length <= Number(saved.rev), 'CONFLICT');
        page.facts.forEach((f, i) =>
          check(
            db.prepare('select data from operations where a=? and j=? and n=?').get(a, j, page.from + i + 1)
              ?.data === canonical(f),
            'CONFLICT',
          ),
        );
        return { v: version, n: end, tip: saved.rev };
      }
      check(page.from === saved.rev && v === version, 'CONFLICT');
      state = JSON.parse(String(saved.state));
      check(validateSession(state, book) && state.cp.revision === saved.rev && state.cp.journeyId === j);
    } else {
      check(
        page.from === 0 && v === 0 && (!head || (!page.guest && head.j === x.parent && head.v === x.parentV)),
        'CONFLICT',
      );
      db.prepare('insert into journeys values(?,?,?,?,?,?,?)').run(
        a,
        j,
        b,
        canonical(seed),
        canonical(seed),
        0,
        Number(page.guest),
      );
    }
    for (const f of page.facts) {
      const row = reproduce(book, state, f);
      state = row.state;
      const n = state.cp.revision;
      db.prepare('insert into operations values(?,?,?,?,?,?)').run(
        a,
        j,
        n,
        f.operation.deviceId,
        f.operation.operationId,
        canonical(f),
      );
      for (const k of ['events', 'exposures', 'ledger'] as const)
        if (row[k].length)
          db.prepare('insert into facts values(?,?,?,?,?)').run(a, j, n, k, canonical(row[k]));
    }
    const next = Number(head?.v ?? 0) + 1;
    db.prepare('update journeys set state=?,rev=? where a=? and j=?').run(
      canonical(state),
      state.cp.revision,
      a,
      j,
    );
    if (staging && end !== x.total) return { v: 0, n: end, tip: end };
    db.prepare(
      'insert into books values(?,?,?,?,?) on conflict(a,b) do update set j=excluded.j,v=excluded.v,cursor=excluded.cursor',
    ).run(a, b, j, next, state.cp.storyCursor);
    return { n: state.cp.revision, tip: state.cp.revision, v: next };
  });
}
