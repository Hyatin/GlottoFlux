import { readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const dir = resolve('docs/evidence/phase-ii-v');
const files = (await readdir(dir)).filter((f) => f.endsWith('.json') && f !== 'combined-summary.json').sort();
const items = [];
for (const f of files) {
  try {
    const j = JSON.parse(await readFile(resolve(dir, f), 'utf8'));
    const checks = (j.checks ?? []).map((c) => ({ name: c.name, status: c.status, detail: c.detail }));
    items.push({ file: f, status: j.status ?? 'NO_STATUS', error: j.error ?? null, checks: checks.length, passChecks: checks.filter((c) => c.status === 'PASS').length, failedChecks: checks.filter((c) => c.status !== 'PASS').map((c) => c.name), measurementsKeys: Object.keys(j.measurements ?? {}), checksList: checks });
  } catch (e) { items.push({ file: f, status: 'PARSE_ERROR', error: String(e) }); }
}
const overall = items.every((x) => x.status === 'PASS') && items.length > 0 ? 'PASS' : 'PARTIAL';
const out = { generatedAt: new Date().toISOString(), overall, files: items.map((x) => ({ file: x.file, status: x.status, error: x.error, checks: x.checks, passChecks: x.passChecks, failedChecks: x.failedChecks, measurementsKeys: x.measurementsKeys })), items };
await writeFile(resolve(dir, 'combined-summary.json'), JSON.stringify(out, null, 2));
for (const x of items) console.log(x.status, x.file, x.checks ? `${x.passChecks}/${x.checks} checks` : '', x.error ? String(x.error).slice(0, 160) : '');
console.log('OVERALL', overall);
