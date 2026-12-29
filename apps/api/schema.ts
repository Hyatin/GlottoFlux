import { canonical, pack, type Session } from '@glottoflux/contracts';
import { DatabaseSync } from 'node:sqlite';
export function migrate(path: string) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000');
  const v = db.prepare('PRAGMA user_version').get()!.user_version;
  if (v === 0)
    db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE accounts(a TEXT PRIMARY KEY,name TEXT UNIQUE NOT NULL,salt TEXT NOT NULL,hash TEXT NOT NULL) STRICT;
 CREATE TABLE sessions(sid TEXT PRIMARY KEY,a TEXT REFERENCES accounts ON DELETE CASCADE,handle TEXT UNIQUE,device TEXT,expires INTEGER,data TEXT) STRICT;
 CREATE INDEX active ON sessions(a,expires);
 CREATE TABLE settings(a TEXT REFERENCES accounts ON DELETE CASCADE,scope TEXT,v INTEGER,data TEXT,PRIMARY KEY(a,scope,v)) STRICT;
 PRAGMA user_version=1; COMMIT;`);
  else if (v !== 1 && v !== 2) {
    db.close();
    throw Error('DATABASE_VERSION');
  }
  if (v !== 2)
    try {
      transaction(db, () => {
        db.exec(`CREATE TABLE stamps(a TEXT REFERENCES accounts ON DELETE CASCADE,b TEXT,v INTEGER,data TEXT,token TEXT,delta TEXT,counters TEXT,updated INTEGER,PRIMARY KEY(a,b)) STRICT;
    DELETE FROM settings WHERE EXISTS (SELECT 1 FROM settings x WHERE x.a=settings.a AND x.scope=settings.scope AND x.v>settings.v);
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
            const stamp = pack(s, s.context.bookId, s.context.contentVersionId, s.context.contentVersionId);
            db.prepare('insert into stamps values(?,?,?,?,?,?,?,?)').run(
              row.a!,
              row.b!,
              row.v!,
              canonical(stamp),
              null,
              '[0,0,0]',
              '[0,0,0]',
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
