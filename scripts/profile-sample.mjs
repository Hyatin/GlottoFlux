// Linux only. Read allocation and RSS for this checkout's live test descendants.
// No database contents, environment variables or command lines go in the evidence.
import { readFileSync, readlinkSync, existsSync, readdirSync, statSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
const [log] = process.argv.slice(2);
function evidence() {
  return readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
}
const rows = evidence(),
  root = rows[0].pid,
  api = rows.find((x) => x.api)?.api;
assert(rows[0].mode === 'audio' && Number.isSafeInteger(root) && Number.isSafeInteger(api));
const read = (pid, key) => readFileSync('/proc/' + pid + '/' + key, 'utf8');
function inspect() {
  const rss = {},
    pids = [root];
  let profile, sql;
  for (const pid of pids) {
    try {
      const args = read(pid, 'cmdline').split('\0');
      if (pid === root)
        assert(
          readlinkSync('/proc/' + pid + '/cwd') === process.cwd() &&
            args.includes('scripts/night.mjs') &&
            args.includes('audio'),
        );
      const status = read(pid, 'status');
      const kind =
        pid === root
          ? 'driver'
          : pid === api
            ? 'api'
            : (args.join(' ').match(/(?:^|\s)--type=([a-z-]+)/)?.[1] ??
              (args.some((x) => x.startsWith('--user-data-dir=')) ? 'browser' : 'unclassified'));
      assert(/^[a-z-]+$/.test(kind));
      rss[kind] = (rss[kind] ?? 0) + Number(status.match(/VmRSS:\s+(\d+)/)?.[1] ?? 0);
      for (const tid of readdirSync('/proc/' + pid + '/task')) {
        const children = read(pid, 'task/' + tid + '/children')
          .trim()
          .split(/\s+/)
          .map(Number);
        for (const id of children) if (id && !pids.includes(id)) pids.push(id);
      }
      const path = args.find((x) => x.startsWith('--user-data-dir='))?.slice(16);
      if (path && /^\/tmp\/playwright_chromiumdev_profile-[\w-]+$/.test(path)) profile = path;
      if (pid === api)
        for (const fd of readdirSync('/proc/' + api + '/fd')) {
          const link = readlinkSync('/proc/' + api + '/fd/' + fd);
          if (/^\/tmp\/gf-endurance-[\w-]+\/test.sqlite$/.test(link)) sql = link;
        }
    } catch (e) {
      if (!['ENOENT', 'ESRCH'].includes(e.code)) throw e;
    }
  }
  if (!rss.driver) return false;
  assert(profile && sql && rss.api, JSON.stringify({ profile: !!profile, sql: !!sql, rss }));
  function allocated(path) {
    return existsSync(path)
      ? Number(execFileSync('du', ['-s', '-B1', path], { encoding: 'utf8' }).split(/\s/)[0])
      : 0;
  }
  const cachedKiB = Number(readFileSync('/proc/meminfo', 'utf8').match(/^Cached:\s+(\d+)/m)[1]);
  console.log(
    JSON.stringify({
      utc: new Date().toISOString(),
      rssKiB: rss,
      cachedKiB,
      profile: allocated(profile),
      idb: allocated(profile + '/Default/IndexedDB'),
      httpCache: allocated(profile + '/Default/Cache'),
      sqlite: statSync(sql).blocks * 512,
    }),
  );
  return true;
}
for (let n = 0; n < 13; n++) {
  if (evidence().at(-1).pass || !inspect() || n === 12) break;
  await sleep(300000);
}
