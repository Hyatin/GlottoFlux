#!/usr/bin/env node
/**
 * Local-only private EPUB analysis (Phase II-5A / II-5).
 * Reads private-fixtures/text/*.epub locally. NEVER prints filenames, titles, author, TOC labels or body text.
 * Detailed private output stays in private-fixtures/reports/; stdout/evidence receives only anonymous aggregates.
 * No network calls, no model calls, no DRM bypass.
 */
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { createHash } from 'node:crypto';
import {
  parseEpub, buildEditionStructure, summarizeEditionStructure, alignEditions,
} from '@glottoflux/application';
import { ResourceGuard, PAGE_SIZE_BYTES } from './lib/resource-guard.mjs';

const root = process.cwd();
const textDir = resolve(root, 'private-fixtures/text');
const reportDir = resolve(root, 'private-fixtures/reports');
const generatedDir = resolve(root, 'private-fixtures/generated');
await mkdir(reportDir, { recursive: true });
await mkdir(generatedDir, { recursive: true });
const guard = new ResourceGuard();
const startedAt = Date.now();
const report = { startedAt: new Date(startedAt).toISOString(), pageSizeBytes: PAGE_SIZE_BYTES, status: 'running', files: [], comparison: {}, representativeChapters: [], fullAlignment: {}, resources: {}, privacy: { contentPrinted: false, networkCalls: 0, externalProviders: 0 } };
const logPath = resolve(reportDir, 'private-epub-analysis-progress.json');
async function checkpoint(stage, extra = {}) {
  const chk = guard.checkSystem(Date.now());
  report.resources[stage] = { memAvailableMb: chk.memAvailableMb, tempC: chk.tempC, swapActivityPagesPer2s: chk.swapActivityPagesPer2s, violation: chk.violation ?? null };
  await writeFile(logPath, JSON.stringify({ stage, at: Date.now(), violation: chk.violation ?? null, ...(extra.anon ? { anon: extra.anon } : {}) }));
  if (chk.violation) throw Error('RESOURCE_GUARD:' + stage + ':' + chk.violation.replace(/\d+/g, '#'));
}
function safeWarnings(w) {
  return (w ?? []).map((x) => {
    const s = String(x);
    if (/^[A-Z0-9_]+$/.test(s)) return s;
    if (/SCRIPT|REMOTE|EXTERNAL|RESOURCE|IMAGE|COVER|MISSING|STRIP/i.test(s)) return s.replace(/[^A-Z0-9_]/gi, '_').slice(0, 60);
    return 'warning';
  });
}
try {
  await checkpoint('start');
  const all = (await readdir(textDir)).filter((f) => extname(f).toLowerCase() === '.epub');
  if (all.length < 2) throw Error('NEED_TWO_EPUB_FILES');
  const parsedEditions = [];
  for (let i = 0; i < all.length; i++) {
    const file = resolve(textDir, all[i]);
    const bytes = new Uint8Array(await readFile(file));
    const fileSizeBytes = bytes.length;
    const parsed = await parseEpub(bytes);
    if (!parsed.ok) {
      // Only error code; never file name or contents.
      report.files.push({ anonymousId: `Private-${i + 1}`, fileSizeBytes, parsed: false, blocked: parsed.error.code === 'DRM_PROTECTED', errorCode: /^[A-Z0-9_]+$/.test(parsed.error.code) ? parsed.error.code : 'PARSE_ERROR' });
      continue;
    }
    const book = parsed.value;
    const language = String(book.language || 'und').toLowerCase().startsWith('zh') ? 'zh' : String(book.language || 'und').toLowerCase().startsWith('en') ? 'en' : 'other';
    const anonId = language === 'zh' ? 'Private-ZH' : language === 'en' ? 'Private-EN' : `Private-${i + 1}`;
    const chapters = book.chapters.map((c, idx) => ({ id: c.id ?? `ch-${idx}`, index: idx, title: c.title ?? '', text: c.text }));
    const built = buildEditionStructure({ editionId: `private-${anonId}`, bookId: `private-${anonId}`, language: book.language || language, chapters });
    const summary = summarizeEditionStructure(built, { tocCount: book.toc.length, warnings: [] });
    const row = {
      anonymousId: anonId, fileSizeBytes, parsed: true, drmProtected: false, language,
      warnings: [...new Set(safeWarnings(book.warnings))],
      summary,
      tocCount: book.toc.length, chapterCount: book.chapters.length,
      chapterTitleDuplicates: (() => { const seen = new Map(); let dup = 0; for (const c of chapters) { const h = createHash('sha256').update(c.title.trim()).digest('hex').slice(0, 16); const n = (seen.get(h) ?? 0) + 1; seen.set(h, n); if (n > 1) dup++; } return dup; })(),
      maxChapterPreview: built.chapters.reduce((m, c) => ({ chars: Math.max(m.chars, c.textLength), paragraphs: Math.max(m.paragraphs, c.paragraphCount), sentences: Math.max(m.sentences, c.sentenceCount) }), { chars: 0, paragraphs: 0, sentences: 0 }),
      emptyChapters: built.chapters.filter((c) => c.anchors.length === 0).length,
      largeParagraphsOver4000Chars: built.chapters.reduce((n, c) => n + (c.anchors.reduce((mx, a) => Math.max(mx, a.charCount), 0) > 4000 ? 1 : 0), 0),
      unknownMarkerChapters: built.chapters.filter((c) => c.marker.kind === 'unknown').length,
    };
    report.files.push(row);
    parsedEditions.push({ anonId, language, chapters, built, summary, fileSizeBytes });
    await checkpoint(`parsed-${anonId}`, { anon: { chapters: summary.chapterCount, sentences: summary.sentenceCount } });
  }
  const zh = parsedEditions.find((e) => e.language === 'zh') ?? parsedEditions[0];
  const en = parsedEditions.find((e) => e.language === 'en' && e !== zh) ?? parsedEditions[1];
  if (!zh || !en) throw Error('TWO_EDITIONS_REQUIRED');
  report.comparison = {
    left: zh.anonId, right: en.anonId,
    leftFileBytes: zh.fileSizeBytes, rightFileBytes: en.fileSizeBytes,
    chapterCountDiff: zh.summary.chapterCount - en.summary.chapterCount,
    sentenceCountDiff: zh.summary.sentenceCount - en.summary.sentenceCount,
    chapterCountRatio: Number((zh.summary.chapterCount / Math.max(1, en.summary.chapterCount)).toFixed(3)),
    sentenceCountRatio: Number((zh.summary.sentenceCount / Math.max(1, en.summary.sentenceCount)).toFixed(3)),
    leftDuplicateParagraphs: zh.summary.duplicateParagraphs, rightDuplicateParagraphs: en.summary.duplicateParagraphs,
    leftSuspectFront: zh.summary.suspiciousFrontMatterChapters, leftSuspectBack: zh.summary.suspiciousBackMatterChapters,
    rightSuspectFront: en.summary.suspiciousFrontMatterChapters, rightSuspectBack: en.summary.suspiciousBackMatterChapters,
    charsetNote: 'synthetic summary only; no title/text/hash of private content exported',
  };
  // Representative chapter alignment (first/middle/last matched via structural chapter aligner)
  const tPlan0 = performance.now();
  // Use engine chapter alignment without full sentence alignment first for representative selection.
  const tmpResult = alignEditions(
    { editionId: zh.anonId, bookId: zh.anonId, language: zh.built.language, chapters: zh.chapters.slice(0, 0) },
    { editionId: en.anonId, bookId: en.anonId, language: en.built.language, chapters: en.chapters.slice(0, 0) },
  );
  void tmpResult;
  const chapterRes = alignEditions(
    { editionId: zh.anonId, bookId: zh.anonId, language: zh.built.language, chapters: zh.chapters },
    { editionId: en.anonId, bookId: en.anonId, language: en.built.language, chapters: en.chapters },
    { workId: 'private-local' },
  );
  report.fullAlignment = {
    elapsedMs: Number((performance.now() - tPlan0).toFixed(1)),
    matchedChapters: chapterRes.stats.matchedChapters,
    leftChapters: chapterRes.stats.leftChapters, rightChapters: chapterRes.stats.rightChapters,
    leftSentences: chapterRes.stats.leftSentences, rightSentences: chapterRes.stats.rightSentences,
    groups: chapterRes.stats.groups, inferredGroups: chapterRes.stats.inferredGroups,
    needsReviewGroups: chapterRes.stats.needsReviewGroups, confirmedGroups: chapterRes.stats.confirmedGroups,
    unmatchedLeft: chapterRes.stats.unmatchedLeft, unmatchedRight: chapterRes.stats.unmatchedRight,
    leftCoverage: zh.built.anchors.length ? Number(((zh.built.anchors.length - chapterRes.unmatchedLeftAnchors.length) / zh.built.anchors.length).toFixed(4)) : 0,
    rightCoverage: en.built.anchors.length ? Number(((en.built.anchors.length - chapterRes.unmatchedRightAnchors.length) / en.built.anchors.length).toFixed(4)) : 0,
    orderAnomalyChapters: chapterRes.chapters.filter((c) => c.orderAnomaly).length,
    warnings: chapterRes.warnings.map((w) => /^[a-z_]+(:\d+)?$/.test(w) ? w.replace(/:\d+/, ':#') : 'warning'),
    note: 'No human semantic truth for private novel; these are structural/candidate coverage metrics only, NOT semantic accuracy.',
  };
  await checkpoint('full-alignment', { anon: { matchedChapters: chapterRes.stats.matchedChapters, groups: chapterRes.stats.groups } });
  // Detailed private derived report stays ignored.
  await writeFile(resolve(reportDir, 'private-epub-analysis-detailed.json'), JSON.stringify({ ...report, fullAlignmentWithSafeGroups: chapterRes.groups.map((g) => ({ id: g.id, state: g.state, score: g.score, leftCount: g.left.length, rightCount: g.right.length, evidenceKinds: g.evidence.map((e) => e.kind) })) }, null, 2));
  await writeFile(resolve(generatedDir, 'private-alignment-candidates-latest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), algorithm: 'local-align-l3-v1', chapters: chapterRes.chapters, groups: chapterRes.groups }, null, 2));
  report.status = 'PASS';
  report.completedAt = new Date().toISOString();
  report.totalElapsedMs = Date.now() - startedAt;
} catch (e) {
  report.status = 'FAILED';
  report.errorCode = String(e instanceof Error ? e.message : e).replace(/[^A-Za-z0-9_:.#-]/g, '_').slice(0, 120);
  report.errorFrames = (e?.stack ?? '').split('\n').slice(1, 8).map((line) => {
    const m = /(?:at\s+)?(?:([A-Za-z0-9_.$]+)\s+\()?([^()\s]+):(\d+):(\d+)\)?$/.exec(line.trim());
    return m ? `${m[1] ?? '?'}@${m[2].split('/').pop()}:${m[3]}:${m[4]}` : 'frame';
  });
  report.completedAt = new Date().toISOString();
  report.totalElapsedMs = Date.now() - startedAt;
  process.exitCode = 1;
}
// remove any unsafe fields from public summary (strict allowlist)
const publicSummary = {
  startedAt: report.startedAt, completedAt: report.completedAt, status: report.status, errorCode: report.errorCode ?? null,
  pageSizeBytes: report.pageSizeBytes, totalElapsedMs: report.totalElapsedMs, ...(report.errorFrames ? { errorFrames: report.errorFrames } : {}),
  files: report.files, comparison: report.comparison, fullAlignment: report.fullAlignment, resources: report.resources,
  privacy: report.privacy,
};
await writeFile(resolve(reportDir, 'private-epub-analysis-public-summary.json'), JSON.stringify(publicSummary, null, 2));
await writeFile(resolve(root, 'docs/evidence/phase-ii-5/private-epub-anonymous-summary.json'), JSON.stringify(publicSummary, null, 2));
process.stdout.write(JSON.stringify(publicSummary) + '\n');
