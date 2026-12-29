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
export type Push = {
  version: 2;
  b: string;
  v: number;
  key: string;
  stamp: Stamp;
  delta: Totals;
};
export function exchange<T extends { version: number; b: string }>(
  db: DB,
  a: string,
  action: 'pull' | 'push',
  x: T,
  device?: string,
) {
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
    const q = x as unknown as Push;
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
    check(!db.prepare('select 1 from receipts where a=? and b=? and token=?').get(a, q.b, q.key), 'CONFLICT');
    check(q.v === (row?.v ?? 0) && (!prev || prev.edition === stamp.edition), 'CONFLICT');
    const sum = counters.map((n, i) => n + q.delta[i]!);
    totals(sum);
    db.prepare(
      'insert into stamps(a,b,v,data,token,delta,counters,updated) values(?,?,?,?,?,?,?,?) on conflict(a,b) do update set v=excluded.v,data=excluded.data,token=excluded.token,delta=excluded.delta,counters=excluded.counters,updated=excluded.updated',
    ).run(a, x.b, q.v + 1, data, q.key, delta, canonical(sum), Date.now());
    if (device) receipt(db, a, x.b, device, q.key, q.v + 1, 0, q.v, delta);
    return { v: q.v + 1, counters: sum };
  });
}

// At most 32 installations per title, plus the retirement watermark.
// Older ambiguous deltas must remain local, never guessed or double counted.
function receipt(
  db: DB,
  a: string,
  b: string,
  device: string,
  key: string,
  v: number,
  settled: number,
  base: number,
  amount: string,
) {
  check(opaque(device));
  // Losing any old receipt must also close its stale settlement window.
  const retire = (id: string) => {
    const prior = db.prepare('select v from receipts where a=? and b=? and device=?').get(a, b, id);
    if (prior) db.prepare('update stamps set floor=max(floor,?) where a=? and b=?').run(prior.v!, a, b);
  };
  retire(device);
  db.prepare(
    'insert into receipts values(?,?,?,?,?,?,?,?) on conflict(a,b,device) do update set token=excluded.token,v=excluded.v,settled=excluded.settled,base=excluded.base,amount=excluded.amount',
  ).run(a, b, device, key, v, settled, base, amount);
  const retired = db
    .prepare(
      "select device from receipts where a=? and b=? and device!='floor' order by v desc,rowid desc limit 1 offset 32",
    )
    .get(a, b);
  if (retired) {
    retire(String(retired.device));
    db.prepare('delete from receipts where a=? and b=? and device=?').run(a, b, retired.device!);
  }
}
export function settle(
  db: DB,
  a: string,
  device: string,
  q: { version: number; b: string; v: number; key: string; delta: Totals },
) {
  only(q, 'version b v key delta');
  check(q.version === 2 && identity(q.b) && opaque(q.key) && opaque(device));
  totals(q.delta);
  uint(q.v);
  return transaction(db, () => {
    const row = db.prepare('select v,counters,floor,token,delta from stamps where a=? and b=?').get(a, q.b);
    check(row && Number(row.v) > q.v, 'CONFLICT');
    const amount = canonical(q.delta);
    if (row.token === q.key) {
      check(row.v === q.v + 1 && row.delta === amount, 'CONFLICT');
      return true;
    }
    const match = db
      .prepare('select base,amount from receipts where a=? and b=? and token=?')
      .get(a, q.b, q.key);
    if (match) {
      check(match.base === q.v && match.amount === amount, 'CONFLICT');
      return true;
    }
    check(q.v >= Number(row.floor), 'CONFLICT');
    const old: Totals = JSON.parse(String(row.counters));
    totals(old);
    const sum = old.map((n, i) => n + q.delta[i]!);
    totals(sum);
    db.prepare('update stamps set counters=? where a=? and b=?').run(canonical(sum), a, q.b);
    receipt(db, a, q.b, device, q.key, Number(row.v), 1, q.v, amount);
    return true;
  });
}
