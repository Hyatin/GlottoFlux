import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const dir = resolve(process.env.GF_ENDURANCE_OUT ?? 'docs/evidence/audio-endurance');
const summary = JSON.parse(await readFile(resolve(dir, 'summary.json'), 'utf8'));
const meta = JSON.parse(await readFile(resolve(dir, 'meta.json'), 'utf8'));
const samples = (await readFile(resolve(dir, 'samples.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const events = (await readFile(resolve(dir, 'events.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const nums = (arr, f) => arr.map((x) => f(x)).filter((x) => typeof x === 'number' && Number.isFinite(x));
const min = (a) => (a.length ? Math.min(...a) : null);
const max = (a) => (a.length ? Math.max(...a) : null);
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const round = (x, d = 2) => (x === null ? null : Number(x.toFixed(d)));
const intervals = [];
for (let i = 1; i < samples.length; i++) intervals.push((new Date(samples[i].ts).getTime() - new Date(samples[i - 1].ts).getTime()) / 1000);
const byTag = {};
const statuses = {};
for (const s of samples) { byTag[s.tag] = (byTag[s.tag] ?? 0) + 1; statuses[s.status] = (statuses[s.status] ?? 0) + 1; }
const eventTypes = {};
for (const e of events) eventTypes[e.type] = (eventTypes[e.type] ?? 0) + 1;
const reqFields = ['ts', 'wallElapsedSec', 'effectivePlaybackSec', 'effectivePlayingWallSec', 'currentTimeMs', 'chapterIndex', 'rangeIndex', 'rangeId', 'rangeStartMs', 'rangeEndMs', 'offsetInRangeMs', 'absoluteMediaMs', 'assetId', 'assetFileName', 'assetVersion', 'structureRevision', 'switchCount', 'status', 'abnormalPauses', 'errorsTotal', 'listenerTotals', 'activeHost', 'audioCount', 'chromiumRssMb', 'chromiumCpuPct', 'chromiumPids', 'jsHeapUsedMb', 'jsHeapTotalMb', 'tempC', 'memAvailableMb', 'swapDeltaPages', 'ownSwapDeltaPages', 'swapActivityDeltaPages', 'systemSwapActivityRawDeltaPages', 'systemSwapActivityPagesPer2s', 'nodeRssMb', 'activeMediaHosts', 'pageSizeBytes', 'swapUsedDeltaPages', 'diskFreeMb', 'physicalStorage', 'logicalRecords', 'lastPersistAt', 'dbProgressUpdatedAt'];
const fieldCoverage = Object.fromEntries(reqFields.map((f) => [f, samples.filter((x) => x[f] !== undefined && x[f] !== null).length]));
const restarts = events.filter((e) => e.type === 'restart_complete');
const ownership = events.filter((e) => e.type === 'ownership_transfer');
const auto = events.filter((e) => e.type === 'auto_boundary');
const rates = events.filter((e) => e.type === 'rate');
const pauses = events.filter((e) => e.type === 'pause_resume');
const refreshes = events.filter((e) => e.type === 'library_refresh');
const stats = {
  generatedAt: new Date().toISOString(),
  runId: meta.runId, startedAt: summary.startedAt, finishedAt: summary.finishedAt, pid: summary.pid ?? meta.pid, version: summary.version,
  commit: summary.version?.commit, exitCode: summary.exitCode, status: summary.status, plannedDurationSec: summary.plannedDurationSec, actualElapsedSec: summary.actualElapsedSec,
  samplesPath: summary.samplesPath, eventsPath: summary.eventsPath, sampleCount: samples.length, sampleIntervalTargetMs: summary.sampleIntervalMs,
  sampleIntervalActualSec: { min: round(min(intervals)), avg: round(avg(intervals)), max: round(max(intervals)) },
  sampleTags: byTag, statusCounts: statuses,
  totals: summary.totals, autoTransitions: summary.autoTransitions,
  eventCounts: eventTypes,
  coverage: { autoBoundaryPassed: auto.filter((e) => e.passed).length, autoBoundaryFailed: auto.filter((e) => e.passed === false).length, autoRange: auto.filter((e) => e.passed && e.mode === 'range').length, autoChapter: auto.filter((e) => e.passed && e.mode === 'chapter').length, rateChanges: rates.length, pauseResume: pauses.length, libraryRefresh: refreshes.length, ownershipTransfers: ownership.length, ownershipOldTabStaleNotice: ownership.filter((e) => e.oldTabStaleNotice).length, restartCompleted: restarts.length },
  abnormalPauses: summary.abnormalPauses, errorsTotal: summary.errorsTotal,
  resource: {
    guard: summary.guard, guardTriggered: summary.guardTriggered,
    chromiumRssMb: { min: round(min(nums(samples, (s) => s.chromiumRssMb)), 1), avg: round(avg(nums(samples, (s) => s.chromiumRssMb)), 1), max: round(max(nums(samples, (s) => s.chromiumRssMb)), 1) },
    chromiumCpuPct: { min: round(min(nums(samples, (s) => s.chromiumCpuPct)), 1), avg: round(avg(nums(samples, (s) => s.chromiumCpuPct)), 1), max: round(max(nums(samples, (s) => s.chromiumCpuPct)), 1) },
    chromiumPidsMax: max(nums(samples, (s) => s.chromiumPids)),
    jsHeapUsedMb: { first: samples[0]?.jsHeapUsedMb ?? null, min: round(min(nums(samples, (s) => s.jsHeapUsedMb)), 2), after1Min: samples[1]?.jsHeapUsedMb ?? null, avg: round(avg(nums(samples, (s) => s.jsHeapUsedMb)), 2), max: round(max(nums(samples, (s) => s.jsHeapUsedMb)), 2), last: samples.at(-1)?.jsHeapUsedMb ?? null, deltaFirstToLast: round((samples.at(-1)?.jsHeapUsedMb ?? 0) - (samples[0]?.jsHeapUsedMb ?? 0), 2) },
    jsHeapTotalMbMax: round(max(nums(samples, (s) => s.jsHeapTotalMb)), 2),
    tempC: { min: round(min(nums(samples, (s) => s.tempC)), 1), max: round(max(nums(samples, (s) => s.tempC)), 1) },
    memAvailableMb: { min: round(min(nums(samples, (s) => s.memAvailableMb)), 1), max: round(max(nums(samples, (s) => s.memAvailableMb)), 1), last: round(samples.at(-1)?.memAvailableMb ?? null, 1) },
    swapDeltaPages: { min: min(nums(samples, (s) => s.swapDeltaPages)), max: max(nums(samples, (s) => s.swapDeltaPages)), first: samples[0]?.swapDeltaPages ?? null, last: samples.at(-1)?.swapDeltaPages ?? null }, swapUsedDeltaPages: { min: min(nums(samples, (s) => s.swapUsedDeltaPages)), max: max(nums(samples, (s) => s.swapUsedDeltaPages)), first: samples[0]?.swapUsedDeltaPages ?? null, last: samples.at(-1)?.swapUsedDeltaPages ?? null },
    diskFreeMb: { min: round(min(nums(samples, (s) => s.diskFreeMb)), 0), first: samples[0]?.diskFreeMb ?? null, last: samples.at(-1)?.diskFreeMb ?? null },
    listeners: { max: max(nums(samples, (s) => s.listenerTotals?.listeners)), first: samples[0]?.listenerTotals?.listeners ?? null, last: samples.at(-1)?.listenerTotals?.listeners ?? null },
    nodeRssMb: { min: round(min(nums(samples, (s) => s.nodeRssMb)), 1), max: round(max(nums(samples, (s) => s.nodeRssMb)), 1), last: round(samples.at(-1)?.nodeRssMb ?? null, 1) },
    chromiumVmSwapPages: { max: max(nums(samples, (s) => s.chromiumVmSwapPages)) },
    activeMediaHostsMax: max(nums(samples, (s) => s.activeMediaHosts)),
    systemSwapActivityRawDeltaPagesMax: max(nums(samples, (s) => s.systemSwapActivityRawDeltaPages)),
    systemSwapActivityPagesPer2sMax: round(max(nums(samples, (s) => s.systemSwapActivityPagesPer2s)), 2),
    pageSizeBytes: samples[0]?.pageSizeBytes ?? null,
    guardEvents: summary.guard?.events?.length ?? 0, guardPausedTotalMs: summary.guard?.pausedTotalMs ?? 0, guardResumeCount: summary.guard?.resumeCount ?? 0,
    guardSystemLimits: summary.guard?.limits ?? null, guardBaseline: summary.guard?.baseline ?? null,
    activeIntervalsMax: max(nums(samples, (s) => s.listenerTotals?.activeIntervals)), activeTimeoutsMax: max(nums(samples, (s) => s.listenerTotals?.activeTimeouts)),
    originUsageBytes: { first: samples[0]?.physicalStorage?.originUsageBytes ?? null, max: max(nums(samples, (s) => s.physicalStorage?.originUsageBytes)), last: samples.at(-1)?.physicalStorage?.originUsageBytes ?? null },
    profileBytes: { first: samples[0]?.physicalStorage?.profileBytes ?? null, max: max(nums(samples, (s) => s.physicalStorage?.profileBytes)), last: samples.at(-1)?.physicalStorage?.profileBytes ?? null },
    logicalRecordsFirst: samples[0]?.logicalRecords ?? null, logicalRecordsLast: samples.at(-1)?.logicalRecords ?? null,
    lastPersistAtLast: samples.at(-1)?.lastPersistAt ?? null, dbProgressUpdatedAtLast: samples.at(-1)?.dbProgressUpdatedAt ?? null,
  },
  restartMetrics: summary.restartMetrics, finalSave: summary.finalSave,
  fieldCoverage, requiredFields: reqFields,
};
await writeFile(resolve(dir, 'stats.json'), JSON.stringify(stats, null, 2));
console.log(JSON.stringify(stats, null, 2));
