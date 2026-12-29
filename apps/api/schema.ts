import {
  canonical,
  pack,
  totals,
  uint,
  type Session,
  type Totals,
  type Exposure,
} from '@glottoflux/contracts';
import { DatabaseSync } from 'node:sqlite';
export function migrate(path: string) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000');
  const v = db.prepare('PRAGMA user_version').get()!.user_version;
  if (v !== 0 && v !== 1 && v !== 2) {
    db.close();
    throw Error('DATABASE_VERSION');
  }
  if (v !== 2)
    try {
      transaction(db, () => {
        if (v === 0)
          db.exec(`
 CREATE TABLE accounts(a TEXT PRIMARY KEY,name TEXT UNIQUE NOT NULL,salt TEXT NOT NULL,hash TEXT NOT NULL) STRICT;
 CREATE TABLE sessions(sid TEXT PRIMARY KEY,a TEXT REFERENCES accounts ON DELETE CASCADE,handle TEXT UNIQUE,device TEXT,expires INTEGER,data TEXT) STRICT;
 CREATE INDEX active ON sessions(a,expires);
 CREATE TABLE settings(a TEXT REFERENCES accounts ON DELETE CASCADE,scope TEXT,v INTEGER,data TEXT,PRIMARY KEY(a,scope,v)) STRICT;
 `);
        if (v === 1)
          db.exec(`ALTER TABLE settings RENAME TO legacy_settings;
 CREATE TABLE settings(a TEXT REFERENCES accounts ON DELETE CASCADE,scope TEXT,v INTEGER,data TEXT,PRIMARY KEY(a,scope,v)) STRICT;
 INSERT INTO settings SELECT a,scope,v,data FROM legacy_settings t WHERE v=(SELECT max(x.v) FROM legacy_settings x WHERE x.a=t.a AND x.scope=t.scope);`);
        db.exec(`CREATE TABLE stamps(a TEXT REFERENCES accounts ON DELETE CASCADE,b TEXT,v INTEGER,data TEXT,token TEXT,delta TEXT,counters TEXT,updated INTEGER,PRIMARY KEY(a,b)) STRICT;

    CREATE UNIQUE INDEX latest_setting ON settings(a,scope);`);
        if (v === 1) {
          for (const row of db
            .prepare('select books.*,state,rev from books left join journeys using(a,b,j)')
            .all()) {
            const s = JSON.parse(String(row.state)) as Session;
            requireValid(
              s.schemaVersion === 2 &&
                s.cp.storyCursor === row.cursor &&
                s.cp.revision === row.rev &&
                s.cp.journeyId === row.j &&
                s.context.bookId === row.b,
              'LEGACY_STATE',
            );
            const sum: Totals = [0, 0, 0];
            const facts = db.prepare(
              "select data from facts where a=? and j=? and kind='exposures' order by n",
            );
            for (const rowFact of facts.iterate(row.a!, row.j!)) {
              const items = JSON.parse(String(rowFact.data)) as Exposure[];
              requireValid(Array.isArray(items) && items.length <= 1, 'LEGACY_EXPOSURE');
              for (const item of items) {
                uint(item.effectiveWallMs);
                requireValid(
                  item.journeyId === row.j &&
                    ['target_full', 'native_full', 'native_support'].includes(item.role),
                  'LEGACY_EXPOSURE',
                );
                sum[item.role === 'target_full' ? 0 : item.role === 'native_full' ? 1 : 2] +=
                  item.effectiveWallMs;
              }
            }
            totals(sum);
            const stamp = pack(s, s.context.bookId, s.context.contentVersionId, s.context.contentVersionId);
            db.prepare('insert into stamps values(?,?,?,?,?,?,?,?)').run(
              row.a!,
              row.b!,
              row.v!,
              canonical(stamp),
              null,
              '[0,0,0]',
              canonical(sum),
              Date.now(),
            );
          }
          for (const table of ['books', 'operations', 'facts', 'journeys'])
            db.exec('ALTER TABLE ' + table + ' RENAME TO legacy_' + table);
        }
        db.exec('PRAGMA user_version=2');
      });
    } catch (e) {
      db.close();
      throw e;
    }
  db.exec(
    `CREATE TABLE IF NOT EXISTS receipts(a TEXT REFERENCES accounts ON DELETE CASCADE,b TEXT,device TEXT,token TEXT,v INTEGER,settled INTEGER,PRIMARY KEY(a,b,device)) STRICT;`,
  );
  return db;
}
export type DB = DatabaseSync;
export function transaction<T>(db: DB, fn: () => T) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const x = fn();
    db.exec('COMMIT');
    return x;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
export function requireValid(x: unknown, message = 'INVALID'): asserts x {
  if (!x) throw Error(message);
}
