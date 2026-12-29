import { readFileSync, statSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
export function idbProbe() {
  const m = (window.idbMeter = {
    ro: 0,
    rw: 0,
    saves: 0,
    aborts: 0,
    local: 0,
    trigger: 0,
    confirmed: 0,
    ack: 0,
  });
  const transaction = IDBDatabase.prototype.transaction,
    put = IDBObjectStore.prototype.put;
  IDBDatabase.prototype.transaction = function (...args) {
    const tx = transaction.apply(this, args);
    if (this.name.startsWith('GlottoFlux.')) {
      tx.addEventListener('complete', () => m[tx.mode === 'readonly' ? 'ro' : 'rw']++);
      tx.addEventListener('abort', () => m.aborts++);
    }
    return tx;
  };
  const now = () => Math.round(performance.now() * 10) / 10;
  IDBObjectStore.prototype.put = function (value, ...keys) {
    const req = put.call(this, value, ...keys);
    if (this.name === 'sessions')
      this.transaction.addEventListener('complete', () => {
        m.saves++;
        if (value.cp.revision !== m.revision || m.j !== value.cp.journeyId) {
          m.revision = value.cp.revision;
          m.j = value.cp.journeyId;
          m.local = now();
        }
      });
    if (this.name === 'heads' && value.v && !value.sending)
      this.transaction.addEventListener('complete', () => {
        if (value.v > m.ack) {
          m.ack = value.v;
          m.confirmed = now();
        }
      });
    return req;
  };
  const fetch = window.fetch;
  window.fetch = async (input, init) => {
    if (String(input).endsWith('/api/push')) m.trigger = now();
    return fetch(input, init);
  };
}
export function io(tree, api, file, dir) {
  const totals = { driver: 0, api: 0, browser: 0, unreadable: 0 };
  for (const pid of tree) {
    try {
      const x = Number(readFileSync('/proc/' + pid + '/io', 'utf8').match(/^write_bytes:\s+(\d+)/m)[1]);
      totals[pid === api ? 'api' : pid === process.pid ? 'driver' : 'browser'] += x;
    } catch {
      totals.unreadable++;
    }
  }
  const path = dir + '/profile/Default/IndexedDB';
  return {
    writeBytes: totals,
    sqliteAllocated: statSync(file).blocks * 512,
    idbAllocated: existsSync(path)
      ? Number(execFileSync('du', ['-s', '-B1', path], { encoding: 'utf8' }).split(/\s/)[0])
      : null,
  };
}
