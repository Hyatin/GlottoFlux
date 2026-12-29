import {
  canonical,
  pack,
  totals,
  uint,
  type Session,
  type Totals,
  type Exposure,
  type DomainEvent,
} from '@glottoflux/contracts';
import { DatabaseSync } from 'node:sqlite';
export function migrate(path: string) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000');
  const v = db.prepare('PRAGMA user_version').get()!.user_version;
  if (v !== 0 && v !== 1 && v !== 2 && v !== 3) {
    db.close();
    throw Error('DATABASE_VERSION');
  }
  if (v === 0 || v === 1)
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
        db.exec(
          `CREATE TABLE receipts(a TEXT REFERENCES accounts ON DELETE CASCADE,b TEXT,device TEXT,token TEXT,v INTEGER,settled INTEGER,PRIMARY KEY(a,b,device)) STRICT;`,
        );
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
            uint(row.v);
            uint(row.rev);
            uint(s.cp.eventWatermark);
            // v1 lost acknowledgements have no v2 batch key. Do not guess whether they were applied.
            db.prepare("insert into receipts values(?,?,'floor','',?,0)").run(row.a!, row.b!, row.v!);
            const facts = db.prepare(`select e.n,e.data events,x.data exposures from facts e
              left join facts x on x.a=e.a and x.j=e.j and x.n=e.n and x.kind='exposures'
              where e.a=? and e.j=? and e.kind='events' order by e.n`);
            let sequence = 0,
              exposures = 0;
            for (const f of facts.iterate(row.a!, row.j!)) {
              uint(f.n, s.cp.revision);
              const events = JSON.parse(String(f.events)) as DomainEvent[];
              const items = JSON.parse(String(f.exposures ?? '[]')) as Exposure[];
              requireValid(
                Array.isArray(events) && Array.isArray(items) && items.length <= 1,
                'LEGACY_EXPOSURE',
              );
              for (const event of events) {
                requireValid(
                  event.sequence === ++sequence &&
                    event.journeyId === row.j &&
                    event.contentVersionId === s.context.contentVersionId,
                  'LEGACY_WATERMARK',
                );
                if (event.kind !== 'MEDIA_PROGRESS') continue;
                const item = items.shift(),
                  proof = event.evidence;
                requireValid(
                  item &&
                    item.id === event.eventId &&
                    item.journeyId === row.j &&
                    proof?.kind === 'progress' &&
                    proof.token.attemptId === item.attemptId &&
                    proof.effectiveWallMs === item.effectiveWallMs &&
                    proof.fromMs === item.startMs &&
                    proof.toMs === item.endMs &&
                    ['target_full', 'native_full', 'native_support'].includes(item.role),
                  'LEGACY_EXPOSURE',
                );
                uint(item.effectiveWallMs);
                sum[item.role === 'target_full' ? 0 : item.role === 'native_full' ? 1 : 2] +=
                  item.effectiveWallMs;
                exposures++;
              }
              requireValid(items.length === 0, 'LEGACY_EXPOSURE');
            }
            requireValid(
              sequence === s.cp.eventWatermark &&
                db
                  .prepare("select count(*) n from facts where a=? and j=? and kind='exposures'")
                  .get(row.a!, row.j!)!.n === exposures,
              'LEGACY_WATERMARK',
            );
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
  if (v !== 3)
    try {
      transaction(db, () => {
        db.exec(`ALTER TABLE receipts ADD COLUMN base INTEGER;
        ALTER TABLE receipts ADD COLUMN amount TEXT;
        ALTER TABLE stamps ADD COLUMN floor INTEGER NOT NULL DEFAULT 0;
        UPDATE stamps SET floor=v;
        CREATE INDEX receipt_token ON receipts(a,b,token);
        PRAGMA user_version=3`);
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
