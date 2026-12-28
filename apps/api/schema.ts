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
 CREATE TABLE books(a TEXT REFERENCES accounts ON DELETE CASCADE,b TEXT,j TEXT,v INTEGER,cursor INTEGER,PRIMARY KEY(a,b)) STRICT;
 CREATE TABLE journeys(a TEXT REFERENCES accounts ON DELETE CASCADE,j TEXT,b TEXT,seed TEXT,state TEXT,rev INTEGER,guest INTEGER,PRIMARY KEY(a,j)) STRICT;
 CREATE TABLE operations(a TEXT,j TEXT,n INTEGER,device TEXT,op TEXT,data TEXT,PRIMARY KEY(a,j,n),UNIQUE(a,op),FOREIGN KEY(a,j) REFERENCES journeys ON DELETE CASCADE) STRICT;
 CREATE TABLE facts(a TEXT,j TEXT,n INTEGER,kind TEXT,data TEXT,PRIMARY KEY(a,j,n,kind),FOREIGN KEY(a,j,n) REFERENCES operations ON DELETE CASCADE) STRICT;
 PRAGMA user_version=1; COMMIT;`);
  else if (v !== 1) {
    db.close();
    throw Error('DATABASE_VERSION');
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
