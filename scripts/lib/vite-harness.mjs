import { spawn } from 'node:child_process';
import { once } from 'node:events';

/** Start an isolated project Vite dev server for browser module/store acceptance tests. */
export async function startViteHarness({ port, timeoutMs = 30000 } = {}) {
  const p = Number(port ?? 4390);
  const child = spawn('npm', ['run', 'dev', '--workspace', '@glottoflux/web', '--', '--host', '127.0.0.1', '--port', String(p), '--strictPort'], {
    cwd: process.cwd(),
    env: { ...process.env, TMPDIR: process.env.TMPDIR ?? process.cwd() + '/test-results/tmp' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });
  const url = `http://127.0.0.1:${p}`;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) throw Error('VITE_DEV_EXITED ' + child.exitCode + ' ' + log.slice(-500));
    try { const r = await fetch(url + '/'); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  try { const r = await fetch(url + '/'); if (!r.ok) throw Error('not ok'); } catch { throw Error('VITE_DEV_TIMEOUT ' + log.slice(-500)); }
  return {
    url, port: p, log: () => log,
    async stop() {
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      await Promise.race([once(child, 'exit'), new Promise((r) => setTimeout(r, 3000))]);
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    },
  };
}
