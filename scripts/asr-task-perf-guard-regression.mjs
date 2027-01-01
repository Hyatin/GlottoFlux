/**
 * Simulated resource-violation regression for ASR task perf guard finalization.
 * Verifies a violation that appears only at the final check cannot leave overall PASS,
 * and that the independent worker guard keeps sampling while the main thread is CPU-blocked.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { evaluatePerfGuard, startIndependentGuardMonitor } from './lib/perf-guard.mjs';

const out = resolve('docs/evidence/asr/phase-ii-4r');
await mkdir(out, { recursive: true });
const report = { startedAt: new Date().toISOString(), checks: [], status: '' };
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail }); console.log('PASS', name, detail); };
try {
  // Final check only violation must override all previous clean checks.
  const finalOnly = evaluatePerfGuard([
    { phase: 'start', violation: null },
    { phase: 'during-100', violation: null },
    { phase: 'before-scale-1000', violation: null },
    { phase: 'final', violation: 'system.MemAvailable 870MB <= 1024MB; system.swapActivity 3721.8 pages/2s > 512 pages/2s' },
  ]);
  assert.equal(finalOnly.status, 'guard_stopped');
  assert.equal(finalOnly.exitCode, 2);
  assert.equal(finalOnly.violations.length, 1);
  assert.equal(finalOnly.violations[0].phase, 'final');
  pass('simulated final-check-only violation returns guard_stopped with non-zero exit code (never PASS)', JSON.stringify({ status: finalOnly.status, exitCode: finalOnly.exitCode }));

  // Start / scale-switch violations must also stop, with all violations recorded.
  for (const phase of ['start', 'before-scale-100', 'after-scale-1000', 'final']) {
    const r = evaluatePerfGuard([{ phase: 'start', violation: null }, { phase, violation: 'system.tempC 76C >= 75C' }]);
    assert.equal(r.status, 'guard_stopped');
    assert.equal(r.exitCode, 2);
    assert.equal(r.violations[0].phase, phase);
  }
  pass('simulated violations at start/during/scale/final phases all produce guard_stopped exitCode=2', '4 phases');

  const clean = evaluatePerfGuard([{ phase: 'start', violation: null }, { phase: 'final', violation: null }]);
  assert.deepEqual(clean, { status: 'PASS', exitCode: 0, violations: [] });
  pass('clean start+final checks produce PASS exitCode=0', 'clean');

  // Independent worker-thread guard continues sampling while main thread runs a synchronous CPU loop.
  const monitor = await startIndependentGuardMonitor({ intervalMs: 200, limits: { memAvailableMinMb: 1_000_000 } });
  try {
    const until = Date.now() + 1300;
    let spins = 0;
    while (Date.now() < until) spins++; // deliberately block main event loop
    const violation = monitor.violation();
    assert(violation && violation.includes('system.MemAvailable'), 'independent worker should latch violation during blocked main thread: ' + String(violation));
    pass('independent guard worker latches simulated final/runtime violation while main thread is synchronously CPU-blocked', `spins=${spins} violation=${violation}`);
    report.workerSnapshot = monitor.snapshot();
  } finally {
    await monitor.stop();
  }
  report.status = 'PASS';
  await writeFile(resolve(out, 'guard-final-violation-regression.json'), JSON.stringify(report, null, 2));
  console.log('ASR TASK PERF GUARD REGRESSION PASS');
} catch (e) {
  report.status = 'FAILED'; report.error = String(e?.stack ?? e).slice(0, 1500);
  console.error('ASR TASK PERF GUARD REGRESSION FAILED', e);
  process.exitCode = 1;
  await writeFile(resolve(out, 'guard-final-violation-regression.json'), JSON.stringify(report, null, 2));
}
