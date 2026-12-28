import { exchange } from './sync.ts';
import express from 'express';
import session from 'express-session';
import { rateLimit } from 'express-rate-limit';
import { randomUUID, randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { transaction, migrate, requireValid as check, type DB } from './schema.ts';
import { compile } from '@glottoflux/core';
import { canonical } from '@glottoflux/contracts';

export interface MailPort {
  sendVerification(id: string): Promise<void>;
  sendReset(id: string): Promise<void>;
}
declare module 'express-session' {
  interface SessionData {
    account: string;
    handle: string;
    device: string;
    until: number;
  }
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
class Sessions extends session.Store {
  db: DB;
  constructor(db: DB) {
    super();
    this.db = db;
  }
  get(id: string, done: (e: unknown, s?: session.SessionData) => void) {
    const row = this.db
      .prepare('select data from sessions where sid=? and expires>?')
      .get(digest(id), Date.now());
    done(null, row ? JSON.parse(String(row.data)) : undefined);
  }
  set(id: string, s: session.SessionData, done: (err?: unknown) => void) {
    try {
      this.db
        .prepare('insert into sessions values(?,?,?,?,?,?) on conflict(sid) do nothing')
        .run(digest(id), s.account, s.handle, s.device, s.until, JSON.stringify(s));
      done();
    } catch (e) {
      done(e);
    }
  }
  destroy(id: string, done: (err?: unknown) => void) {
    this.db.prepare('delete from sessions where sid=?').run(digest(id));
    done();
  }
}
const derive = (pw: string, salt: string) =>
  new Promise<Buffer>((ok, no) =>
    scrypt(pw, salt, 64, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 }, (e, k) => (e ? no(e) : ok(k))),
  );
const production = process.env.NODE_ENV === 'production';
const port = Number(process.env.GF_PORT ?? 4317);
const origin = process.env.GF_ORIGIN ?? 'http://127.0.0.1:' + port;
if (production) check(new URL(origin).origin === origin, 'CONFIG');
const secret = process.env.GF_SECRET ?? (production ? '' : randomBytes(48).toString('hex'));
check(secret.length >= 32 && (!production || origin.startsWith('https://')), 'CONFIG');
process.umask(0o077);
const db = migrate(process.env.GF_DB ?? 'glottoflux.sqlite');
const app = express();
db.exec('CREATE INDEX IF NOT EXISTS expiration ON sessions(expires)');
function expire() {
  db.prepare('delete from sessions where expires<=?').run(Date.now());
}
expire();
setInterval(expire, 3600000).unref();
const cookieName = (tab: string) => (production ? '__Host-' : '') + 'gf.' + tab;

app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  );
  res.set('X-Content-Type-Options', 'nosniff');
  next();
});
app.use(express.static('apps/web/dist'));
const uuid = /^[a-f0-9-]{36}$/;
app.use(
  '/api',
  rateLimit({ windowMs: 60000, limit: 1200 }),
  (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const tab = req.get('X-Tab') ?? '';
    if (
      req.method !== 'POST' ||
      req.get('Origin') !== origin ||
      !req.is('application/json') ||
      !uuid.test(tab)
    ) {
      res.sendStatus(403);
      return;
    }
    session({
      name: cookieName(tab),
      secret,
      store: new Sessions(db),
      resave: false,
      saveUninitialized: false,
      proxy: production,
      cookie: {
        httpOnly: true,
        sameSite: 'strict',
        secure: production,
        maxAge: 86400000,
      },
    })(req, res, next);
  },
  express.json({ limit: '2mb' }),
);
let hashing = false;
app.post(['/api/login', '/api/register'], rateLimit({ windowMs: 60000, limit: 12 }), async (req, res) => {
  const { name, password, device, version } = req.body;
  check(
    version === 1 &&
      typeof name === 'string' &&
      /^[a-zA-Z0-9_-]{3,48}$/.test(name) &&
      typeof password === 'string' &&
      password.length >= 12 &&
      password.length <= 128 &&
      typeof device === 'string' &&
      uuid.test(device),
  );
  if (hashing) {
    res.sendStatus(429);
    return;
  }
  const user = name.toLowerCase(),
    reg = req.path.endsWith('register');
  const old = db.prepare('select * from accounts where name=?').get(user);
  const salt = String(old?.salt ?? randomBytes(16).toString('hex'));
  hashing = true;
  let key: Buffer;
  try {
    key = await derive(password, salt);
  } finally {
    hashing = false;
  }
  if (reg ? old : !old || !timingSafeEqual(Buffer.from(String(old.hash), 'hex'), key)) {
    res.sendStatus(401);
    return;
  }
  const account = String(old?.a ?? randomUUID());
  if (reg) db.prepare('insert into accounts values(?,?,?,?)').run(account, user, salt, key.toString('hex'));
  await new Promise<void>((ok, no) => req.session.regenerate((e) => (e ? no(e) : ok())));
  Object.assign(req.session, {
    account,
    device,
    handle: randomUUID(),
    until: Date.now() + 86400000,
  });
  await new Promise<void>((ok, no) => req.session.save((e) => (e ? no(e) : ok())));
  res.json({ account, version: 1 });
});
app.post('/api/:action', (req, res) => {
  const { account: a, handle } = req.session;
  if (
    !a ||
    !handle ||
    !req.session.until ||
    req.get('X-Account') !== a ||
    req.session.until <= Date.now() ||
    !db
      .prepare('select 1 from sessions where sid=? and a=? and expires>?')
      .get(digest(req.sessionID), a, Date.now())
  ) {
    if (!a || req.get('X-Account') === a)
      res.clearCookie(cookieName(req.get('X-Tab')!), {
        secure: production,
        sameSite: 'strict',
        httpOnly: true,
      });
    res.sendStatus(401);
    return;
  }
  const x = req.body;
  check(x.version === 1);
  const send = (data: unknown) => res.json({ version: 1, account: a, data });
  switch (req.params.action) {
    case 'profile':
      return send({
        name: db.prepare('select name from accounts where a=?').get(a)?.name,
        handle,
        devices: db
          .prepare('select handle,device,expires from sessions where a=? and expires>?')
          .all(a, Date.now()),
        books: db
          .prepare('select b,j,v,cursor,rev as n,state from books join journeys using(a,j,b) where a=?')
          .all(a)
          .map(({ state, ...row }) => ({ ...row, sessionDigest: 'sha256:' + digest(String(state)) })),
        settings: db.prepare('select scope,max(v) as v,data from settings where a=? group by scope').all(a),
      });
    case 'setting': {
      check(
        ['F-A', 'F-B', 'default', 'language', 'target', 'native'].includes(x.scope) &&
          Number.isSafeInteger(x.v) &&
          x.v >= 0,
      );
      if (x.scope === 'language') check(['zh', 'en'].includes(x.value));
      else if (['target', 'native'].includes(x.scope)) {
        check(
          typeof x.value === 'string' &&
            x.value.length <= 35 &&
            Intl.getCanonicalLocales(x.value).length === 1,
        );
      } else compile(x.value);
      const text = canonical(x.value);
      check(text.length < 65536);
      return send(
        transaction(db, () => {
          const prev = db
            .prepare('select v,data from settings where a=? and scope=? order by v desc limit 1')
            .get(a, x.scope);
          if (prev?.data === text) return prev.v;
          check((prev?.v ?? 0) === x.v, 'CONFLICT');
          db.prepare('insert into settings values(?,?,?,?)').run(a, x.scope, x.v + 1, text);
          return x.v + 1;
        }),
      );
    }
    case 'pull':
    case 'push':
      return send(exchange(db, a, req.params.action, x));
    case 'exportPage': {
      const { table, after } = x;
      check(
        ['settings', 'books', 'journeys', 'operations', 'facts'].includes(table) &&
          Number.isSafeInteger(after) &&
          after >= 0,
      );
      const rows = db
        .prepare(
          'select rowid as position,* from ' + table + ' where a=? and rowid>? order by rowid limit 48',
        )
        .all(a, after);
      return send(rows);
    }
    case 'export':
      if (db.prepare('select 1 from operations where a=? limit 1 offset 500').get(a)) {
        res.sendStatus(413);
        return;
      }
      return send(
        Object.fromEntries(
          ['settings', 'books', 'journeys', 'operations', 'facts']
            .map((k) => [k, db.prepare('select * from ' + k + ' where a=?').all(a)])
            .concat([
              ['account', db.prepare('select a,name from accounts where a=?').all(a)],
              ['devices', db.prepare('select device,expires from sessions where a=?').all(a)],
            ]),
        ),
      );
    case 'revoke':
      db.prepare('delete from sessions where a=? and handle=?').run(a, x.handle);
      return send(true);
    case 'delete':
      res.clearCookie(cookieName(req.get('X-Tab')!), {
        secure: production,
        sameSite: 'strict',
        httpOnly: true,
      });
      db.prepare('delete from accounts where a=?').run(a);
      return send(true);
    case 'logout':
      res.clearCookie(cookieName(req.get('X-Tab')!), {
        secure: production,
        sameSite: 'strict',
        httpOnly: true,
      });
      db.prepare('delete from sessions where a=? and handle=?').run(a, handle);
      return send(true);
    default:
      return res.sendStatus(404);
  }
});
const errors: express.ErrorRequestHandler = (e, _req, res, next) => {
  if (res.headersSent) return next(e);
  res.sendStatus(e.message === 'CONFLICT' ? 409 : e.code?.startsWith('ERR_SQLITE') ? 503 : 400);
};
app.use(errors);
app.listen(port, '127.0.0.1', () => console.log('Listening', port));
