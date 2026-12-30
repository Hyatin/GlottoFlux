import { exchange, settle } from './sync.ts';
import express from 'express';
import session from 'express-session';
import { rateLimit } from 'express-rate-limit';
import { randomUUID, randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { transaction, migrate, requireValid as check, type DB } from './schema.ts';
import { displaySettings, checkModes, only, safePolicy, identity } from '@glottoflux/contracts';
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
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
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
  only(req.body, 'name password device version');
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
    !req.session.device ||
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
  check(x.version === 2);
  const send = (data: unknown) => res.json({ version: 2, account: a, data });
  const action = req.params.action;
  if (action === 'setting') only(x, 'version scope v value');
  else if (action === 'revoke') {
    only(x, 'version handle');
    check(typeof x.handle === 'string' && uuid.test(x.handle));
  } else if (action === 'exportPage') only(x, 'version table after');
  else if (!['push', 'pull', 'settle'].includes(action)) only(x, 'version');
  switch (action) {
    case 'profile':
      return send({
        name: db.prepare('select name from accounts where a=?').get(a)?.name,
        handle,
        devices: db
          .prepare('select handle,device,expires from sessions where a=? and expires>?')
          .all(a, Date.now()),
        books: db
          .prepare(
            "select b,v,json_extract(data,'$.cursor') cursor,json_extract(data,'$.edition') edition,counters from stamps where a=?",
          )
          .all(a),
        settings: db.prepare('select scope,max(v) as v,data from settings where a=? group by scope').all(a),
      });
    case 'setting': {
      check(
        (identity(x.scope) || ['default', 'language', 'target', 'native', 'modes','display'].includes(x.scope)) &&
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
      } else if (x.scope === 'modes') checkModes(x.value);
      else if(x.scope==='display') displaySettings(x.value);
      else safePolicy(x.value);
      const text = canonical(x.value);
      check(text.length < 65536);
      return send(
        transaction(db, () => {
          const prev = db
            .prepare('select v,data from settings where a=? and scope=? order by v desc limit 1')
            .get(a, x.scope);
          if (prev?.data === text) return prev.v;
          check((prev?.v ?? 0) === x.v, 'CONFLICT');
          db.prepare(
            'insert into settings values(?,?,?,?) on conflict(a,scope) do update set v=excluded.v,data=excluded.data',
          ).run(a, x.scope, x.v + 1, text);
          return x.v + 1;
        }),
      );
    }
    case 'pull':
    case 'push':
      return send(exchange(db, a, action, x, req.session.device));
    case 'settle':
      return send(settle(db, a, req.session.device, x));
    case 'exportPage': {
      const { table, after } = x;
      check(['settings', 'stamps'].includes(table) && Number.isSafeInteger(after) && after >= 0);
      const rows = db
        .prepare(
          'select rowid as position,* from ' + table + ' where a=? and rowid>? order by rowid limit 48',
        )
        .all(a, after);
      return send(rows);
    }
    case 'export':
      return send(
        Object.fromEntries(
          ['settings', 'stamps']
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
