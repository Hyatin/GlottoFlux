import {
  canonical,
  checkStamp,
  only,
  opaque,
  identity,
  uint,
  totals,
  type Stamp,
  type Totals,
} from '@glottoflux/contracts';
import { transaction, requireValid as check, type DB } from './schema.ts';
export type Push = { version: 2; b: string; v: number; key: string; stamp: Stamp; delta: Totals };
export function exchange(db: DB, a: string, action: 'pull' | 'push', x: { version: number; b: string }) {
  check(x.version === 2 && identity(x.b));
  return transaction(db, () => {
    const row = db.prepare('select v,data,token,delta,counters from stamps where a=? and b=?').get(a, x.b);
    const prev = row ? checkStamp(JSON.parse(String(row.data))) : undefined;
    const counters: Totals = row ? JSON.parse(String(row.counters)) : [0, 0, 0];
    totals(counters);
    check(!prev || prev.b === x.b);
    if (action === 'pull') {
      only(x, 'version b');
      return { v: row?.v ?? 0, stamp: prev, counters };
    }
    const q = x as Push;
    only(q, 'version b v key stamp delta');
    uint(q.v);
    totals(q.delta);
    check(opaque(q.key));
    const stamp = checkStamp(q.stamp),
      data = canonical(stamp),
      delta = canonical(q.delta);
    check(stamp.b === q.b);
    if (row?.token === q.key) {
      check(row.data === data && row.delta === delta && q.v + 1 === row.v, 'CONFLICT');
      return { v: row.v, counters };
    }
    check(q.v === (row?.v ?? 0) && (!prev || prev.edition === stamp.edition), 'CONFLICT');
    const sum = counters.map((n, i) => n + q.delta[i]!);
    totals(sum);
    db.prepare(
      'insert into stamps values(?,?,?,?,?,?,?,?) on conflict(a,b) do update set v=excluded.v,data=excluded.data,token=excluded.token,delta=excluded.delta,counters=excluded.counters,updated=excluded.updated',
    ).run(a, x.b, q.v + 1, data, q.key, delta, canonical(sum), Date.now());
    return { v: q.v + 1, counters: sum };
  });
}
