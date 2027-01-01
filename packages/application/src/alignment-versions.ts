/**
 * Phase II-5A locally deterministic cross-language edition alignment (L0–L3).
 * Memory-bounded banded dynamic programming; no O(N×M) full-novel similarity matrices,
 * no external model/service calls, and automatic candidates never become "verified"/"user_confirmed".
 */
import type {
  AlignmentEditionInput, AlignmentLocalRange, AlignmentProvider,
  AlignmentReviewState, ChapterStructureKind, SemanticAnchor,
} from './alignment-types.ts';
import {
  extractChapterMarker, normalizeNumberTokens, splitParagraphs, splitSentences, textShapeFeatures,
  type ChapterMarker,
} from './alignment-features.ts';

export const ALIGNMENT_ALGORITHM_VERSION = 'local-align-l3-v1';

function hash(input: string): string {
  let a = 0x811c9dc5, b = 0x01000193, c = 0x9e3779b9, d = 0x85ebca6b;
  for (let i = 0; i < input.length; i++) {
    const x = input.charCodeAt(i);
    a = Math.imul(a ^ x, 0x01000193) >>> 0;
    b = Math.imul(b + x, 0x85ebca6b) >>> 0;
    c = Math.imul(c ^ x, 0xc2b2ae35) >>> 0;
    d = Math.imul(d ^ x, 0x27d4eb2f) >>> 0;
  }
  return [a, b, c, d].map((n) => n.toString(16).padStart(8, '0')).join('');
}

export type AlignmentChapterInput = Readonly<{
  id: string;
  index: number;
  title?: string;
  text: string;
}>;
export type BuiltAnchor = SemanticAnchor & Readonly<{ text: string; chapterTitle: string; paragraphKey: string }>;
export function toPublicAnchor(a: BuiltAnchor): SemanticAnchor {
  const { text, chapterTitle, paragraphKey, ...rest } = a; void text; void chapterTitle; void paragraphKey; return rest;
}

export type BuiltChapter = Readonly<{
  id: string;
  index: number;
  title: string;
  marker: ChapterMarker;
  textLength: number;
  lengthUnits: number;
  paragraphCount: number;
  sentenceCount: number;
  anchors: readonly BuiltAnchor[];
  syntaxCounts: Readonly<{ questions: number; exclamations: number; ellipses: number; dashes: number; colons: number; quotes: number }>;
  numericTokens: readonly string[];
  textHash: string;
}>;
export type BuiltEdition = Readonly<{
  editionId: string; bookId: string; language: string; chapters: readonly BuiltChapter[];
  anchors: readonly BuiltAnchor[];
}>;
export type AlignmentSentenceGroup = Readonly<{
  id: string; left: readonly SemanticAnchor[]; right: readonly SemanticAnchor[];
  state: AlignmentReviewState; score: number; evidence: readonly { kind: string; score: number; detail?: string }[];
  userConfirmed: boolean; manual?: true; protected?: boolean; updatedAt: number;
  leftText?: string; rightText?: string;
}>;
export type AlignmentChapterPair = Readonly<{
  id: string; leftChapterId: string; leftChapterIndex: number;
  rightChapterId?: string; rightChapterIndex?: number;
  state: AlignmentReviewState; score: number; evidence: readonly { kind: string; score: number; detail?: string }[];
  orderDelta?: number; orderAnomaly?: boolean;
  sentenceGroups: number; unmatchedLeft: number; unmatchedRight: number;
}>;
export type AlignmentEngineOutput = Readonly<{
  workId?: string; algorithmVersion: string;
  leftEditionId: string; rightEditionId: string;
  leftSourceRevision: number; rightSourceRevision: number;
  chapters: readonly AlignmentChapterPair[];
  groups: readonly AlignmentSentenceGroup[];
  unmatchedLeftAnchors: readonly SemanticAnchor[];
  unmatchedRightAnchors: readonly SemanticAnchor[];
  localRanges?: readonly AlignmentLocalRange[];
  warnings: readonly string[];
  stats: Readonly<{
    leftChapters: number; rightChapters: number; matchedChapters: number;
    leftSentences: number; rightSentences: number; groups: number;
    confirmedGroups: number; needsReviewGroups: number; inferredGroups: number;
    unmatchedLeft: number; unmatchedRight: number;
  }>;
}>;
export type AlignOptions = Readonly<{
  workId?: string;
  leftSourceRevision?: number; rightSourceRevision?: number;
  leftLanguage?: string; rightLanguage?: string;
  /** Manual anchors constrain DP locally; each pair is [leftSentenceIndex, rightSentenceIndex] within a chapter. */
  manualAnchors?: Readonly<Record<string, readonly Readonly<{ leftIndex: number; rightIndex: number; leftAnchorId?: string; rightAnchorId?: string }>[]>>;
  /** Sentence DP band half-width; bounded automatically for long chapters. */
  bandHalfWidth?: number;
  minSentenceScore?: number;
  /** Optional L4/L5 providers are interfaces only; disabled by default and never called unless explicitly enabled local provider. */
  semanticProvider?: AlignmentProvider;
  modelProvider?: AlignmentProvider;
  maxWindowUnits?: number;
}>;
export type ChapterPairCandidate = Readonly<{
  leftChapter: BuiltChapter; rightChapter: BuiltChapter;
  state: AlignmentReviewState; score: number; evidence: readonly { kind: string; score: number; detail?: string }[];
  orderDelta?: number; orderAnomaly?: boolean;
}>;

const QUOTE_CHARS = new Set(['"', '\'', '“', '”', '‘', '’', '「', '」', '『', '』', '«', '»']);
function countSyntax(text: string) {
  let questions = 0, exclamations = 0, ellipses = 0, dashes = 0, colons = 0, quotes = 0;
  for (const ch of text) {
    if (ch === '?' || ch === '？') questions++;
    else if (ch === '!' || ch === '！') exclamations++;
    else if (ch === '…' || ch === '.') { if (ch === '…') ellipses++; }
    else if (ch === '—' || ch === '–' || ch === '-') dashes++;
    else if (ch === ':' || ch === '：') colons++;
    if (QUOTE_CHARS.has(ch)) quotes++;
  }
  return { questions, exclamations, ellipses, dashes, colons, quotes };
}
export function buildEditionStructure(input: AlignmentEditionInput): BuiltEdition {
  const anchors: BuiltAnchor[] = [];
  const chapters: BuiltChapter[] = [];
  let ordinal = 0;
  const sorted = [...input.chapters].sort((a, b) => a.index - b.index);
  for (const ch of sorted) {
    const title = (ch.title ?? '').trim();
    const marker = extractChapterMarker(title, ch.text);
    const chapterAnchor: BuiltAnchor[] = [];
    const paras = splitParagraphs(ch.text);
    let sentenceInChapter = 0;
    for (const p of paras) {
      const sentences = splitSentences(p.text);
      for (const s of sentences) {
        const text = s.text;
        if (!text.trim()) continue;
        const charStart = p.start + s.start;
        const charEnd = p.start + s.end;
        const chapterId = ch.id;
        const sentenceIndex = sentenceInChapter++;
        const anchor: BuiltAnchor = {
          id: `anc:${input.editionId}:${chapterId}:${sentenceIndex}`,
          editionId: input.editionId, bookId: input.bookId, chapterId, chapterIndex: ch.index,
          ...(marker.volumeNumber !== undefined ? { volumeIndex: marker.volumeNumber } : {}),
          chapterKind: marker.kind,
          paragraphIndex: p.index, sentenceIndex, ordinal: ordinal++,
          charStart, charEnd, textHash: 'th-' + hash(text), charCount: text.length,
          text, chapterTitle: title, paragraphKey: `${chapterId}:${p.index}`,
        };
        chapterAnchor.push(anchor);
        anchors.push(anchor);
      }
    }
    const numericTokens = normalizeNumberTokens(ch.text);
    const bodyNumeric = normalizeNumberTokens(`${title} ${ch.text}`);
    chapters.push({
      id: ch.id, index: ch.index, title, marker, textLength: ch.text.length, lengthUnits: textLengthUnits(ch.text),
      paragraphCount: paras.length, sentenceCount: chapterAnchor.length, anchors: chapterAnchor,
      syntaxCounts: countSyntax(ch.text), numericTokens: bodyNumeric.length ? bodyNumeric : numericTokens,
      textHash: 'ch-' + hash(ch.text),
    });
  }
  return { editionId: input.editionId, bookId: input.bookId, language: input.language, chapters, anchors };
}
export type EditionAnalysisSummary = Readonly<{
  fileCount: number; structureValid: boolean; titleCount: number; chapterCount: number; volumeCount: number;
  paragraphCount: number; sentenceCount: number;
  chars: number; nonWhitespaceChars: number; cjkChars: number; latinWords: number;
  duplicateParagraphs: number; duplicateSentences: number;
  suspiciousFrontMatterChapters: number; suspiciousBackMatterChapters: number; notesOrAppendixChapters: number;
  minChapterChars: number; maxChapterChars: number; medianChapterChars: number;
  maxSentenceChars: number; meanSentenceChars: number;
  tocCount: number; warnings: readonly string[];
}>;
export function summarizeEditionStructure(built: BuiltEdition, extras: Readonly<{ chapterTexts?: readonly string[]; tocCount?: number; warnings?: readonly string[] }> = {}): EditionAnalysisSummary {
  const texts = extras.chapterTexts ?? built.chapters.map((c) => c.anchors.map((a) => a.text).join(''));
  const allText = texts.join('\n');
  const cjkChars = (allText.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/gu) ?? []).length;
  const latinWords = (allText.match(/[A-Za-z][A-Za-z'’-]*/gu) ?? []).length;
  const nonWhitespaceChars = allText.replace(/\s/gu, '').length;
  const paragraphHashes = new Map<string, number>();
  const sentenceHashes = new Map<string, number>();
  for (const a of built.anchors) sentenceHashes.set(a.textHash, (sentenceHashes.get(a.textHash) ?? 0) + 1);
  for (const ch of built.chapters) {
    const paras = splitParagraphs(ch.anchors.map((a) => a.text).join(''));
    for (const p of paras) { const h = hash(p.text.trim()); if (p.text.trim()) paragraphHashes.set(h, (paragraphHashes.get(h) ?? 0) + 1); }
  }
  const dupParas = [...paragraphHashes.values()].filter((n) => n > 1).reduce((s, n) => s + n - 1, 0);
  const dupSent = [...sentenceHashes.values()].filter((n) => n > 1).reduce((s, n) => s + n - 1, 0);
  const lengths = built.chapters.map((c) => c.textLength).sort((a, b) => a - b);
  const median = lengths.length ? lengths[Math.floor(lengths.length / 2)]! : 0;
  const sentLengths = built.anchors.map((a) => a.charCount);
  const totalSentLen = sentLengths.reduce((s, n) => s + n, 0);
  const countKind = (pred: (k: ChapterStructureKind) => boolean) => built.chapters.filter((c) => pred(c.marker.kind)).length;
  return {
    fileCount: 1, structureValid: built.chapters.length > 0, titleCount: built.chapters.length,
    chapterCount: built.chapters.length,
    volumeCount: built.chapters.filter((c) => c.marker.kind === 'volume').length,
    paragraphCount: built.chapters.reduce((n, c) => n + c.paragraphCount, 0),
    sentenceCount: built.anchors.length,
    chars: allText.length, nonWhitespaceChars, cjkChars, latinWords,
    duplicateParagraphs: dupParas, duplicateSentences: dupSent,
    suspiciousFrontMatterChapters: countKind((k) => k === 'front_matter' || k === 'prologue'),
    suspiciousBackMatterChapters: countKind((k) => k === 'epilogue' || k === 'notes' || k === 'appendix'),
    notesOrAppendixChapters: countKind((k) => k === 'notes' || k === 'appendix'),
    minChapterChars: lengths[0] ?? 0, maxChapterChars: lengths.at(-1) ?? 0, medianChapterChars: median,
    maxSentenceChars: sentLengths.length ? Math.max(...sentLengths) : 0,
    meanSentenceChars: sentLengths.length ? Number((totalSentLen / sentLengths.length).toFixed(2)) : 0,
    tocCount: extras.tocCount ?? 0,
    warnings: extras.warnings ?? [],
  };
}

function ratioSimilarity(a: number, b: number, scale = 8): number {
  const x = Math.log((a + 6) / (b + 6));
  return Math.max(0, Math.min(1, 1 - Math.abs(x) / Math.log(scale)));
}
function jaccard(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0;
  const sa = new Set(a), sb = new Set(b);
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  const uni = sa.size + sb.size - inter;
  return uni ? inter / uni : 0;
}
function tokenSet(text: string): string[] {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  const re = /[a-z0-9]+(?:['’-][a-z0-9]+)*/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(lower))) if (m[0].length >= 2) out.add(m[0]);
  for (const n of normalizeNumberTokens(text)) out.add('#' + n);
  return [...out];
}
export function scoreChapterPair(left: BuiltChapter, right: BuiltChapter): { score: number; evidence: { kind: string; score: number; detail?: string }[] } {
  const evidence: { kind: string; score: number; detail?: string }[] = [];
  let score = 0;
  const lm = left.marker, rm = right.marker;
  if (lm.kind === rm.kind && lm.kind !== 'unknown' && lm.number !== undefined && rm.number !== undefined && lm.number === rm.number) {
    score += 0.42; evidence.push({ kind: 'structural_marker', score: 0.42, detail: `${lm.kind}:${lm.number}` });
  } else if (lm.kind === rm.kind && ['front_matter', 'prologue', 'epilogue', 'appendix', 'notes'].includes(lm.kind)) {
    score += 0.34; evidence.push({ kind: 'structural_marker', score: 0.34, detail: lm.kind });
  } else if (lm.kind !== rm.kind && lm.kind !== 'unknown' && rm.kind !== 'unknown') {
    score -= 0.12; evidence.push({ kind: 'structural_marker', score: -0.12, detail: `${lm.kind}!=${rm.kind}` });
  }
  const titleShape = textShapeFeatures(left.title);
  const rTitleShape = textShapeFeatures(right.title);
  const titleSim = ratioSimilarity(titleShape.nonSpaceChars, rTitleShape.nonSpaceChars, 6) * 0.5 +
    ratioSimilarity(titleShape.punctuationCount, rTitleShape.punctuationCount, 4) * 0.25 +
    ratioSimilarity(titleShape.digitCount, rTitleShape.digitCount, 4) * 0.25;
  score += titleSim * 0.07;
  if (lm.volumeNumber !== undefined && rm.volumeNumber !== undefined && lm.volumeNumber === rm.volumeNumber) {
    score += 0.06; evidence.push({ kind: 'structural_marker', score: 0.06, detail: `volume:${lm.volumeNumber}` });
  }
  const lenSim = ratioSimilarity(left.lengthUnits, right.lengthUnits, 8);
  score += lenSim * 0.24; evidence.push({ kind: 'length', score: Number((lenSim * 0.24).toFixed(3)) });
  const numTokensL = left.numericTokens.filter((x) => x.length >= 1).slice(0, 80);
  const numTokensR = right.numericTokens.filter((x) => x.length >= 1).slice(0, 80);
  const numJacc = jaccard(numTokensL, numTokensR);
  if (numTokensL.length && numTokensR.length) { score += numJacc * 0.24; if (numJacc > 0) evidence.push({ kind: 'numeric_marker', score: Number((numJacc * 0.24).toFixed(3)), detail: `${Math.round(numJacc * 100)}%` }); }
  const tokL = tokenSet(left.title + ' ' + left.anchors.slice(0, 12).map((a) => a.text).join(' ')).filter((x) => !x.startsWith('#')), tokR = tokenSet(right.title + ' ' + right.anchors.slice(0, 12).map((a) => a.text).join(' ')).filter((x) => !x.startsWith('#'));
  // Ignore book-title-like repeated tokens: only use tokens appearing in both first sentences/headings.
  const tokJacc = jaccard(tokL.filter((x) => x.length >= 3).slice(0, 30), tokR.filter((x) => x.length >= 3).slice(0, 30));
  if (tokJacc > 0) { score += Math.min(0.14, tokJacc * 0.14); evidence.push({ kind: 'shared_token', score: Number((Math.min(0.14, tokJacc * 0.14)).toFixed(3)) }); }
  const paraSim = ratioSimilarity(left.paragraphCount, right.paragraphCount, 5);
  const sentSim = ratioSimilarity(left.sentenceCount, right.sentenceCount, 5);
  score += paraSim * 0.06 + sentSim * 0.09;
  evidence.push({ kind: 'sequence_dp', score: Number((paraSim * 0.06 + sentSim * 0.09).toFixed(3)) });
  return { score: Math.max(0, Number(score.toFixed(4))), evidence };
}

function bandedChapterDP(left: readonly BuiltChapter[], right: readonly BuiltChapter[], band: number, minScore: number): { pairs: Array<{ li: number; rj: number; score: number; evidence: readonly { kind: string; score: number; detail?: string }[] }> } {
  const n = left.length, m = right.length;
  if (!n || !m) return { pairs: [] };
  const W = Math.max(2, Math.min(band, Math.max(n, m)));
  const width = 2 * W + 1;
  const scoreCache = new Map<string, { score: number; evidence: { kind: string; score: number; detail?: string }[] }>();
  const getScore = (i: number, j: number) => {
    const k = `${i}:${j}`;
    let v = scoreCache.get(k);
    if (!v) { v = scoreChapterPair(left[i]!, right[j]!); scoreCache.set(k, v); }
    return v;
  };
  const center = (i: number) => Math.round((i * m) / Math.max(1, n));
  const GAP = -0.22;
  const NEG = -1e9;
  let prev1 = new Float32Array(width).fill(NEG);
  // traceback directions for all rows; scores only need previous row
  const back = new Uint8Array((n + 1) * width);
  let endScore = NEG;
  for (let i = 0; i <= n; i++) {
    const row = new Float32Array(width).fill(NEG);
    const ci = center(i);
    if (i === 0) {
      for (let j = Math.max(0, ci - W); j <= Math.min(m, ci + W); j++) {
        if (j === 0) row[j - ci + W] = 0;
        else row[j - ci + W] = j * GAP;
        back[0 * width + (j - ci + W)] = j === 0 ? 0 : 3; // 3 = gap right
      }
      if (i === n) endScore = row[m - ci + W] ?? NEG;
      prev1 = row; continue;
    }
    for (let j = Math.max(0, ci - W); j <= Math.min(m, ci + W); j++) {
      let best = NEG, dir = 0;
      const idx = j - ci + W;
      if (j >= 1) {
        const diag = getScore(i - 1, j - 1);
        const pv = i === 1 ? (j - 1 === 0 ? 0 : (j - 1) * GAP) : prev1[j - 1 - center(i - 1) + W];
        if (pv !== undefined && pv > NEG / 2 && diag.score >= minScore) {
          const v = pv + diag.score;
          if (v > best) { best = v; dir = 1; }
        }
      }
      // vertical gap (left chapter unmatched)
      if (i >= 1) {
        const pv = prev1[j - center(i - 1) + W];
        if (pv !== undefined && pv > NEG / 2) { const v = pv + GAP; if (v > best) { best = v; dir = 2; } }
      }
      // horizontal gap (right chapter unmatched)
      if (j >= 1) {
        const pv = row[j - 1 - ci + W];
        if (pv !== undefined && pv > NEG / 2) { const v = pv + GAP; if (v > best) { best = v; dir = 3; } }
      }
      row[idx] = best;
      back[i * width + idx] = dir;
    }
    if (i === n) endScore = row[m - ci + W] ?? NEG;
    prev1 = row;
  }
  // Traceback from best end cell
  let bi = n, bj = m;
  let bestEnd = endScore;
  if (!Number.isFinite(bestEnd) || bestEnd <= NEG / 2) { bi = n; bj = m; bestEnd = NEG; }
  const pairs: Array<{ li: number; rj: number; score: number; evidence: readonly { kind: string; score: number; detail?: string }[] }> = [];
  let guard = 0;
  while ((bi > 0 || bj > 0) && guard++ < n + m + 10) {
    const ci = center(bi);
    const idx = bj - ci + W;
    if (idx < 0 || idx >= width) break;
    const dir = back[bi * width + idx];
    if (dir === 1) {
      const sc = getScore(bi - 1, bj - 1);
      pairs.push({ li: bi - 1, rj: bj - 1, score: sc.score, evidence: sc.evidence });
      bi--; bj--;
    } else if (dir === 2) bi--;
    else if (dir === 3) bj--;
    else break;
  }
  pairs.reverse();
  return { pairs };
}

export type ChapterAlignmentResult = Readonly<{
  pairs: readonly ChapterPairCandidate[];
  unmatchedLeftChapters: readonly BuiltChapter[];
  unmatchedRightChapters: readonly BuiltChapter[];
  warnings: readonly string[];
}>;
export function alignChapterStructures(left: BuiltEdition, right: BuiltEdition, opts: AlignOptions = {}): ChapterAlignmentResult {
  const minScore = opts.minSentenceScore ?? 0.36;
  const leftChapters = left.chapters, rightChapters = right.chapters;
  const usedL = new Set<number>(), usedR = new Set<number>();
  const pairs: ChapterPairCandidate[] = [];
  const warnings: string[] = [];
  // Pass 1: strong unique structural marker matches (supports chapter reorder).
  const leftByKey = new Map<string, number[]>();
  const rightByKey = new Map<string, number[]>();
  const keyOf = (c: BuiltChapter): string | undefined => {
    if (c.marker.kind === 'unknown') return undefined;
    if (c.marker.number !== undefined) return `${c.marker.kind}:${c.marker.number}`;
    if (['front_matter', 'prologue', 'epilogue', 'appendix', 'notes'].includes(c.marker.kind)) return c.marker.kind;
    return undefined;
  };
  leftChapters.forEach((c, i) => { const k = keyOf(c); if (k) leftByKey.set(k, [...(leftByKey.get(k) ?? []), i]); });
  rightChapters.forEach((c, j) => { const k = keyOf(c); if (k) rightByKey.set(k, [...(rightByKey.get(k) ?? []), j]); });
  for (const [k, li] of leftByKey) {
    const rj = rightByKey.get(k);
    if (!rj) continue;
    if (li.length === 1 && rj.length === 1) {
      const i = li[0]!, j = rj[0]!;
      if (usedL.has(i) || usedR.has(j)) continue;
      const scored = scoreChapterPair(leftChapters[i]!, rightChapters[j]!);
      // Even if body differs, strong structural marker pairs chapter with needs_review when score low.
      const state: AlignmentReviewState = scored.score >= 0.45 ? 'structurally_aligned' : 'needs_review';
      usedL.add(i); usedR.add(j);
      pairs.push({
        leftChapter: leftChapters[i]!, rightChapter: rightChapters[j]!, state, score: scored.score, evidence: scored.evidence,
        ...(i !== j ? { orderDelta: j - i, orderAnomaly: true } : {}),
      });
    }
  }
  // Pass 2: sequential banded DP for remaining chapters (unmatched allowed).
  const remL = leftChapters.map((c, i) => ({ c, i })).filter((x) => !usedL.has(x.i));
  const remR = rightChapters.map((c, j) => ({ c, j })).filter((x) => !usedR.has(x.j));
  if (remL.length && remR.length) {
    const ln = remL.map((x) => x.c), rn = remR.map((x) => x.c);
    const maxLen = Math.max(ln.length, rn.length);
    const band = opts.bandHalfWidth ?? Math.max(6, Math.min(48, Math.ceil(maxLen * 0.2) + Math.max(0, Math.abs(ln.length - rn.length)) + 2));
    const dp = bandedChapterDP(ln, rn, band, minScore);
    for (const p of dp.pairs) {
      const li = remL[p.li]!.i, rj = remR[p.rj]!.j;
      if (usedL.has(li) || usedR.has(rj)) continue;
      // Additional order anomaly check relative to strong pairs is done below.
      usedL.add(li); usedR.add(rj);
      pairs.push({
        leftChapter: leftChapters[li]!, rightChapter: rightChapters[rj]!, state: p.score >= 0.5 ? 'structurally_aligned' : 'needs_review',
        score: p.score, evidence: p.evidence, ...(li !== rj ? { orderDelta: rj - li } : {}),
      });
    }
  }
  // Order anomaly detection among sequential pairs (non-monotonic right indices).
  pairs.sort((a, b) => a.leftChapter.index - b.leftChapter.index);
  let lastRight = -1;
  for (const p of pairs) {
    const ri = p.rightChapter.index;
    if (ri < lastRight) {
      (p as { orderAnomaly?: boolean; state: AlignmentReviewState }).orderAnomaly = true;
      (p as { state: AlignmentReviewState }).state = 'needs_review';
      warnings.push(`chapter_order_anomaly:${p.leftChapter.index}`);
    } else lastRight = ri;
  }
  if (pairs.some((p) => p.orderAnomaly)) warnings.push('chapter_order_diff_detected');
  return {
    pairs,
    unmatchedLeftChapters: leftChapters.filter((_, i) => !usedL.has(i)),
    unmatchedRightChapters: rightChapters.filter((_, j) => !usedR.has(j)),
    warnings,
  };
}

type AnchorFeature = Readonly<{
  length: number; lengthUnits: number; numbers: readonly string[]; tokens: readonly string[];
  numberSet: ReadonlySet<string>; tokenSet: ReadonlySet<string>;
  questions: number; exclamations: number; ellipses: number; dashes: number; quotes: number;
}>;
function textLengthUnits(text: string): number {
  const cjk = (text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/gu) ?? []).length;
  const latinWords = (text.match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/gu) ?? []).length;
  const digitGroups = (text.match(/\d+/gu) ?? []).length;
  const other = Math.max(0, text.replace(/\s/gu, '').length - cjk - (text.match(/[A-Za-z0-9]/gu) ?? []).length);
  return cjk + latinWords * 2.4 + digitGroups * 1.2 + other * 0.45;
}
function makeFeature(anchor: SemanticAnchor & { text: string }): AnchorFeature {
  const syntax = countSyntax(anchor.text);
  const numbers = normalizeNumberTokens(anchor.text);
  const tokens = tokenSet(anchor.text).filter((x) => !x.startsWith('#'));
  return {
    length: anchor.text.length, lengthUnits: textLengthUnits(anchor.text), numbers, tokens, numberSet: new Set(numbers), tokenSet: new Set(tokens),
    questions: syntax.questions, exclamations: syntax.exclamations, ellipses: syntax.ellipses,
    dashes: syntax.dashes, quotes: syntax.quotes,
  };
}
function combineFeaturesPair(a: AnchorFeature, b: AnchorFeature): AnchorFeature {
  const nums = new Set<string>(), toks = new Set<string>();
  for (const n of a.numbers) nums.add(n); for (const n of b.numbers) nums.add(n);
  for (const t of a.tokens) toks.add(t); for (const t of b.tokens) toks.add(t);
  return {
    length: a.length + b.length + 1, lengthUnits: a.lengthUnits + b.lengthUnits, numbers: [...nums], tokens: [...toks], numberSet: nums, tokenSet: toks,
    questions: a.questions + b.questions, exclamations: a.exclamations + b.exclamations,
    ellipses: a.ellipses + b.ellipses, dashes: a.dashes + b.dashes, quotes: a.quotes + b.quotes,
  };
}
function setJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (!a.size || !b.size) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const x of small) if (large.has(x)) inter++;
  const uni = a.size + b.size - inter;
  return uni ? inter / uni : 0;
}
const chapterNumCache = new WeakMap<object, ReadonlySet<string>>();
function chapterNumericSet(ch: BuiltChapter): ReadonlySet<string> {
  let set = chapterNumCache.get(ch);
  if (!set) { set = new Set(ch.numericTokens); chapterNumCache.set(ch, set); }
  return set;
}
function sentenceScoreFeatures(l: AnchorFeature, r: AnchorFeature, rightChapter: BuiltChapter): { score: number; evidence: { kind: string; score: number; detail?: string }[] } {
  const evidence: { kind: string; score: number; detail?: string }[] = [];
  let score = 0;
  const lenSim = ratioSimilarity(l.lengthUnits, r.lengthUnits, 8);
  score += lenSim * 0.32; evidence.push({ kind: 'length', score: Number((lenSim * 0.32).toFixed(3)) });
  if (l.numbers.length || r.numbers.length) {
    if (l.numbers.length && r.numbers.length) {
      const j = setJaccard(l.numberSet, r.numberSet);
      if (j > 0) { score += j * 0.3; evidence.push({ kind: 'numeric_marker', score: Number((j * 0.3).toFixed(3)) }); }
      else score -= 0.35;
    } else {
      // One side carries numeric/date markers while the other has none: weak contradictory evidence.
      score -= 0.14;
    }
  }
  if (l.tokens.length && r.tokens.length) {
    const j = setJaccard(l.tokenSet, r.tokenSet);
    if (j > 0) { score += Math.min(0.18, j * 0.18); evidence.push({ kind: 'shared_token', score: Number((Math.min(0.18, j * 0.18)).toFixed(3)) }); }
  }
  const punctSim = 1 - Math.min(1, Math.abs(l.questions - r.questions) * 0.15 + Math.abs(l.exclamations - r.exclamations) * 0.15 + Math.abs(l.ellipses - r.ellipses) * 0.1 + Math.abs(l.dashes - r.dashes) * 0.08);
  score += Math.max(0, punctSim) * 0.1; evidence.push({ kind: 'punctuation', score: Number((Math.max(0, punctSim) * 0.1).toFixed(3)) });
  const quoteSim = 1 - Math.min(1, Math.abs(l.quotes - r.quotes) * 0.12);
  score += Math.max(0, quoteSim) * 0.08; evidence.push({ kind: 'quotes_dialogue', score: Number((Math.max(0, quoteSim) * 0.08).toFixed(3)) });
  const rightNum = chapterNumericSet(rightChapter);
  const overlapL = l.numbers.some((x) => rightNum.has(x));
  if (overlapL && l.numbers.length) score += 0.04;
  return { score: Math.max(0, Number(score.toFixed(4))), evidence };
}
function sentenceScore(leftText: string, rightText: string, _leftChapter: BuiltChapter, rightChapter: BuiltChapter): { score: number; evidence: { kind: string; score: number; detail?: string }[] } {
  const lf = makeFeature({ text: leftText } as unknown as SemanticAnchor & { text: string });
  const rf = makeFeature({ text: rightText } as unknown as SemanticAnchor & { text: string });
  return sentenceScoreFeatures(lf, rf, rightChapter);
}
type DPTransition = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7; // 1=1:1,2=1:2,3=2:1,4=2:2,5=gapL,6=gapR
export type SentenceAlignOptions = Readonly<{
  leftOffset?: number; rightOffset?: number;
  bandHalfWidth?: number; minScore?: number;
  manualAnchors?: readonly Readonly<{ leftIndex: number; rightIndex: number; leftAnchorId?: string; rightAnchorId?: string }>[];
  protectedGroups?: readonly Readonly<{ leftAnchorIds: readonly string[]; rightAnchorIds: readonly string[]; id?: string }>[];
  algorithmVersion?: string;
  now?: number;
}>;
export type SentenceAlignOutput = Readonly<{
  groups: AlignmentSentenceGroup[];
  unmatchedLeft: SemanticAnchor[];
  unmatchedRight: SemanticAnchor[];
  localRanges: AlignmentLocalRange[];
}>;
function alignSentenceSegment(leftAnchors: readonly BuiltAnchor[], rightAnchors: readonly BuiltAnchor[], leftChapter: BuiltChapter, rightChapter: BuiltChapter, minScore: number, bandOpt?: number, anchorForce?: { li: number; rj: number; leftId?: string; rightId?: string }, now = 0, algorithmVersion = ALIGNMENT_ALGORITHM_VERSION): { groups: AlignmentSentenceGroup[]; gapsL: number[]; gapsR: number[] } {
  void leftChapter;
  const n = leftAnchors.length, m = rightAnchors.length;
  if (!n && !m) return { groups: [], gapsL: [], gapsR: [] };
  if (!n) return { groups: [], gapsL: [], gapsR: rightAnchors.map((_, i) => i) };
  if (!m) return { groups: [], gapsL: leftAnchors.map((_, i) => i), gapsR: [] };
  const defaultBand = Math.max(24, Math.min(96, Math.max(24, Math.ceil(Math.max(n, m) * 0.08) + Math.abs(n - m) + 8)));
  const W = Math.max(4, Math.min(bandOpt ?? defaultBand, Math.max(n, m)));
  const width = 2 * W + 1;
  const center = (i: number) => Math.round((i * m) / Math.max(1, n));
  const getIdx = (i: number, j: number) => j - center(i) + W;
  const NEG = -1e9;
  const scores: Float32Array[] = [];
  const back = new Uint8Array((n + 1) * width);
  const lf1 = leftAnchors.map(makeFeature);
  const rf1 = rightAnchors.map(makeFeature);
  const lf2 = leftAnchors.map((_, i) => i + 1 < leftAnchors.length ? combineFeaturesPair(lf1[i]!, lf1[i + 1]!) : lf1[i]!);
  const rf2 = rightAnchors.map((_, j) => j + 1 < rightAnchors.length ? combineFeaturesPair(rf1[j]!, rf1[j + 1]!) : rf1[j]!);
  const simScore = (li: number, rj: number, lCount: number, rCount: number): number => {
    const lf = lCount === 2 ? lf2[li]! : lf1[li]!;
    const rf = rCount === 2 ? rf2[rj]! : rf1[rj]!;
    const base = sentenceScoreFeatures(lf, rf, rightChapter);
    const sizePenalty = lCount * rCount > 2 ? 0.02 : 0;
    let paragraphPenalty = 0;
    if (lCount > 1 && leftAnchors[li]!.paragraphIndex !== leftAnchors[li + 1]!.paragraphIndex) paragraphPenalty += 0.24;
    if (rCount > 1 && rightAnchors[rj]!.paragraphIndex !== rightAnchors[rj + 1]!.paragraphIndex) paragraphPenalty += 0.24;
    return Math.max(0, base.score - sizePenalty - paragraphPenalty);
  };
  const simEvidence = (li: number, rj: number, lCount: number, rCount: number) => { const lf = lCount === 2 ? lf2[li]! : lf1[li]!; const rf = rCount === 2 ? rf2[rj]! : rf1[rj]!; return sentenceScoreFeatures(lf, rf, rightChapter); };
  const sim = (li: number, rj: number, lCount: number, rCount: number) => ({ score: simScore(li, rj, lCount, rCount) });
  const GAP = -0.55;
  for (let i = 0; i <= n; i++) {
    const row = new Float32Array(width).fill(NEG);
    const ci = center(i);
    const jMin = Math.max(0, ci - W), jMax = Math.min(m, ci + W);
    for (let j = jMin; j <= jMax; j++) {
      const idx = getIdx(i, j);
      let best = NEG, dir: DPTransition = 0;
      if (i === 0) {
        row[idx] = j === 0 ? 0 : j * GAP;
        back[i * width + idx] = j === 0 ? 0 : 6;
        continue;
      }
      const prev1 = scores[i - 1];
      // gap right (advance j only)
      if (j > 0) {
        const pv = row[getIdx(i, j - 1)];
        if (pv !== undefined && pv > NEG / 2) { const v = pv + GAP; if (v > best) { best = v; dir = 6; } }
      }
      // gap left (advance i only)
      {
        const pv = prev1?.[getIdx(i - 1, j)];
        if (pv !== undefined && pv > NEG / 2) { const v = pv + GAP; if (v > best) { best = v; dir = 5; } }
      }
      // 1:1
      if (j >= 1) {
        const sc = sim(i - 1, j - 1, 1, 1);
        const pv = prev1?.[getIdx(i - 1, j - 1)];
        if (sc.score >= minScore && pv !== undefined && pv > NEG / 2) {
          const v = pv + sc.score * 2.4 + 0.28;
          if (v > best) { best = v; dir = 1; }
        }
      }
      // 1:2
      if (j >= 2) {
        const sc = sim(i - 1, j - 2, 1, 2);
        const pv = prev1?.[getIdx(i - 1, j - 2)];
        if (sc.score >= minScore && pv !== undefined && pv > NEG / 2) {
          const v = pv + sc.score * 3.0 + 0.36;
          if (v > best) { best = v; dir = 2; }
        }
      }
      // 2:1
      if (i >= 2 && j >= 1) {
        const sc = sim(i - 2, j - 1, 2, 1);
        const pv = scores[i - 2]?.[getIdx(i - 2, j - 1)];
        if (sc.score >= minScore && pv !== undefined && pv > NEG / 2) {
          const v = pv + sc.score * 3.0 + 0.36;
          if (v > best) { best = v; dir = 3; }
        }
      }
      // 2:2 (bounded multi-to-multi)
      if (i >= 2 && j >= 2) {
        const sc = sim(i - 2, j - 2, 2, 2);
        const pv = scores[i - 2]?.[getIdx(i - 2, j - 2)];
        if (sc.score >= minScore && pv !== undefined && pv > NEG / 2) {
          const v = pv + sc.score * 3.5 + 0.44;
          if (v > best) { best = v; dir = 4; }
        }
      }
      row[idx] = best;
      back[i * width + idx] = dir;
    }
    scores.push(row);
  }
  // Traceback
  let i = n, j = m;
  const ops: Array<{ type: 'g1' | 'g2' | 'g3' | 'g4' | 'gl' | 'gr'; li: number; rj: number }> = [];
  let guard = 0;
  while ((i > 0 || j > 0) && guard++ < n + m + 10) {
    const idx = getIdx(i, j);
    if (idx < 0 || idx >= width) break;
    const dir = back[i * width + idx];
    if (dir === 1) { ops.push({ type: 'g1', li: i - 1, rj: j - 1 }); i--; j--; }
    else if (dir === 2) { ops.push({ type: 'g2', li: i - 1, rj: j - 2 }); i--; j -= 2; }
    else if (dir === 3) { ops.push({ type: 'g3', li: i - 2, rj: j - 1 }); i -= 2; j--; }
    else if (dir === 4) { ops.push({ type: 'g4', li: i - 2, rj: j - 2 }); i -= 2; j -= 2; }
    else if (dir === 5) { ops.push({ type: 'gl', li: i - 1, rj: j }); i--; }
    else if (dir === 6) { ops.push({ type: 'gr', li: i, rj: j - 1 }); j--; }
    else break;
  }
  ops.reverse();
  const groups: AlignmentSentenceGroup[] = [];
  const gapsL: number[] = [], gapsR: number[] = [];
  const anchorOverride = anchorForce;
  for (const op of ops) {
    if (op.type === 'gl') { gapsL.push(op.li); continue; }
    if (op.type === 'gr') { gapsR.push(op.rj); continue; }
    const lCount = op.type === 'g3' || op.type === 'g4' ? 2 : 1;
    const rCount = op.type === 'g2' || op.type === 'g4' ? 2 : 1;
    const leftAnc = leftAnchors.slice(op.li, op.li + lCount);
    const rightAnc = rightAnchors.slice(op.rj, op.rj + rCount);
    const sc = { score: simScore(op.li, op.rj, lCount, rCount), evidence: simEvidence(op.li, op.rj, lCount, rCount).evidence };
    const isManual = Boolean(anchorOverride && leftAnc.some((a) => a.id === anchorOverride.leftId) && rightAnc.some((b) => b.id === anchorOverride.rightId));
    const state: AlignmentReviewState = isManual ? 'user_confirmed' : sc.score >= 0.62 ? 'inferred' : 'needs_review';
    const evidence = [...sc.evidence, { kind: 'sequence_dp' as const, score: Number(sc.score.toFixed(3)) }, ...(isManual ? [{ kind: 'manual_anchor' as const, score: 1 }] : [])];
    const id = 'ag-' + hash(JSON.stringify([algorithmVersion, leftAnc.map((a) => a.id), rightAnc.map((a) => a.id)]));
    groups.push({
      id, left: leftAnc.map(toPublicAnchor),
      right: rightAnc.map(toPublicAnchor),
      state, score: sc.score, evidence, userConfirmed: isManual, ...(isManual ? { manual: true as const } : {}), updatedAt: now,
    });
  }
  return { groups, gapsL, gapsR };
}
export function alignChapterSentences(leftChapter: BuiltChapter, rightChapter: BuiltChapter, opts: SentenceAlignOptions = {}): SentenceAlignOutput {
  const now = opts.now ?? 0;
  const algorithmVersion = opts.algorithmVersion ?? ALIGNMENT_ALGORITHM_VERSION;
  const minScore = opts.minScore ?? 0.42;
  const leftAnchors = leftChapter.anchors, rightAnchors = rightChapter.anchors;
  const manual = [...(opts.manualAnchors ?? [])].filter((a) => a.leftIndex >= 0 && a.leftIndex < leftAnchors.length && a.rightIndex >= 0 && a.rightIndex < rightAnchors.length).sort((a, b) => a.leftIndex - b.leftIndex || a.rightIndex - b.rightIndex);
  const localRanges: AlignmentLocalRange[] = [];
  const groups: AlignmentSentenceGroup[] = [];
  const gapsL: number[] = [], gapsR: number[] = [];
  // Split into monotonic segments around manual anchors (each segment locally recomputed).
  let lStart = 0, rStart = 0;
  const windows: Array<{ l0: number; l1: number; r0: number; r1: number; anchor?: { li: number; rj: number; leftId?: string; rightId?: string } }> = [];
  for (const m of manual) {
    const li = m.leftIndex, rj = m.rightIndex;
    if (li < lStart || rj < rStart) continue;
    if (li > lStart || rj > rStart) windows.push({ l0: lStart, l1: li, r0: rStart, r1: rj });
    windows.push({ l0: li, l1: li + 1, r0: rj, r1: rj + 1, anchor: { li, rj, ...(m.leftAnchorId ? { leftId: m.leftAnchorId } : {}), ...(m.rightAnchorId ? { rightId: m.rightAnchorId } : {}) } });
    lStart = li + 1; rStart = rj + 1;
  }
  if (lStart < leftAnchors.length || rStart < rightAnchors.length) windows.push({ l0: lStart, l1: leftAnchors.length, r0: rStart, r1: rightAnchors.length });
  for (const w of windows) {
    if (w.l1 <= w.l0 && w.r1 <= w.r0) continue;
    const lSlice = leftAnchors.slice(w.l0, w.l1), rSlice = rightAnchors.slice(w.r0, w.r1);
    if (w.anchor) {
      const li = w.anchor.li, rj = w.anchor.rj;
      const la = leftAnchors.slice(li, li + 1), ra = rightAnchors.slice(rj, rj + 1);
      const sc = sentenceScore(la[0]!.text, ra[0]!.text, leftChapter, rightChapter);
      groups.push({
        id: 'ag-' + hash(JSON.stringify([algorithmVersion, la.map((a) => a.id), ra.map((a) => a.id)])),
        left: la.map(toPublicAnchor),
        right: ra.map(toPublicAnchor),
        state: 'user_confirmed', score: sc.score, userConfirmed: true, manual: true, updatedAt: now,
        evidence: [...sc.evidence, { kind: 'manual_anchor', score: 1 }, { kind: 'sequence_dp', score: Number(sc.score.toFixed(3)) }],
      });
      continue;
    }
    const res = alignSentenceSegment(lSlice, rSlice, leftChapter, rightChapter, minScore, opts.bandHalfWidth, undefined, now, algorithmVersion);
    for (const g of res.groups) groups.push(g);
    for (const g of res.gapsL) gapsL.push(w.l0 + g);
    for (const g of res.gapsR) gapsR.push(w.r0 + g);
    if (w.l1 > w.l0 || w.r1 > w.r0) {
      localRanges.push({
        leftChapterId: leftChapter.id, rightChapterId: rightChapter.id,
        leftSentenceStart: w.l0, leftSentenceEnd: w.l1, rightSentenceStart: w.r0, rightSentenceEnd: w.r1,
      });
    }
  }
  // Restore protected confirmed groups not overridden by new alignment (same anchors still valid).
  const existingProtected = opts.protectedGroups ?? [];
  if (existingProtected.length) {
    for (const pg of existingProtected) {
      const lAnc = pg.leftAnchorIds.map((id) => leftAnchors.find((a) => a.id === id)).filter((x): x is BuiltAnchor => Boolean(x));
      const rAnc = pg.rightAnchorIds.map((id) => rightAnchors.find((a) => a.id === id)).filter((x): x is BuiltAnchor => Boolean(x));
      if (!lAnc.length && !rAnc.length) continue;
      const lIds = new Set(lAnc.map((a) => a.id)), rIds = new Set(rAnc.map((a) => a.id));
      // Remove automatic groups overlapping protected anchors so protected range is preserved exactly.
      for (let gi = groups.length - 1; gi >= 0; gi--) {
        const g = groups[gi]!;
        if (g.left.some((a) => lIds.has(a.id)) || g.right.some((a) => rIds.has(a.id))) {
          if (g.state === 'user_confirmed' && g.protected) continue;
          if (groups[gi] === g) groups.splice(gi, 1);
        }
      }
      const already = groups.some((g) => g.left.length === lAnc.length && g.right.length === rAnc.length && g.left.every((a, i) => a.id === lAnc[i]!.id) && g.right.every((a, i) => a.id === rAnc[i]!.id));
      if (already) continue;
      const lText = lAnc.map((a) => a.text).join(' ');
      const rText = rAnc.map((a) => a.text).join(' ');
      const sc = lText && rText ? sentenceScore(lText, rText, leftChapter, rightChapter) : { score: 0.5, evidence: [] as { kind: string; score: number; detail?: string }[] };
      groups.push({
        id: pg.id ?? 'ag-' + hash(JSON.stringify([algorithmVersion, pg.leftAnchorIds, pg.rightAnchorIds])),
        left: lAnc.map(toPublicAnchor),
        right: rAnc.map(toPublicAnchor),
        state: 'user_confirmed', score: sc.score, userConfirmed: true, protected: true, manual: true, updatedAt: now,
        evidence: [...sc.evidence, { kind: 'protected_confirmed', score: 1 }, { kind: 'manual_anchor', score: 1 }],
      });
    }
    // Sort groups by left ordinal/right ordinal.
  }
  groups.sort((a, b) => (a.left[0]?.sentenceIndex ?? Number.MAX_SAFE_INTEGER) - (b.left[0]?.sentenceIndex ?? Number.MAX_SAFE_INTEGER) || (a.right[0]?.sentenceIndex ?? Number.MAX_SAFE_INTEGER) - (b.right[0]?.sentenceIndex ?? Number.MAX_SAFE_INTEGER));
  const gapLSet = new Set(gapsL), gapRSet = new Set(gapsR);
  return {
    groups,
    unmatchedLeft: [...gapLSet].sort((a, b) => a - b).map((i) => toPublicAnchor(leftAnchors[i]!)),
    unmatchedRight: [...gapRSet].sort((a, b) => a - b).map((i) => toPublicAnchor(rightAnchors[i]!)),
    localRanges,
  };
}

export function alignEditions(leftEdition: AlignmentEditionInput, rightEdition: AlignmentEditionInput, opts: AlignOptions = {}): AlignmentEngineOutput {
  const left = buildEditionStructure(leftEdition);
  const right = buildEditionStructure(rightEdition);
  const chapterResult = alignChapterStructures(left, right, opts);
  const warnings = [...chapterResult.warnings];
  const groups: AlignmentEngineGroup[] = [];
  const unmatchedLeftAnchors: SemanticAnchor[] = [];
  const unmatchedRightAnchors: SemanticAnchor[] = [];
  const chapters: AlignmentChapterPair[] = [];
  const localRanges: AlignmentLocalRange[] = [];
  for (const pair of chapterResult.pairs) {
    const res = alignChapterSentences(pair.leftChapter, pair.rightChapter, {
      ...(opts.bandHalfWidth !== undefined ? { bandHalfWidth: opts.bandHalfWidth } : {}),
      ...(opts.minSentenceScore !== undefined ? { minScore: opts.minSentenceScore } : {}),
      ...(opts.manualAnchors?.[pair.leftChapter.id] ? { manualAnchors: opts.manualAnchors[pair.leftChapter.id]! } : {}),
      now: 0, algorithmVersion: ALIGNMENT_ALGORITHM_VERSION,
    });
    for (const g of res.groups) groups.push(g as AlignmentEngineGroup);
    unmatchedLeftAnchors.push(...res.unmatchedLeft);
    unmatchedRightAnchors.push(...res.unmatchedRight);
    localRanges.push(...res.localRanges);
    chapters.push({
      id: 'ac-' + hash(JSON.stringify([ALIGNMENT_ALGORITHM_VERSION, pair.leftChapter.id, pair.rightChapter.id])),
      leftChapterId: pair.leftChapter.id, leftChapterIndex: pair.leftChapter.index,
      rightChapterId: pair.rightChapter.id, rightChapterIndex: pair.rightChapter.index,
      state: pair.state, score: pair.score, evidence: pair.evidence,
      ...(pair.orderDelta !== undefined ? { orderDelta: pair.orderDelta } : {}),
      ...(pair.orderAnomaly ? { orderAnomaly: true } : {}),
      sentenceGroups: res.groups.length, unmatchedLeft: res.unmatchedLeft.length, unmatchedRight: res.unmatchedRight.length,
    });
    // Optionally annotate L4/L5 evidence only when explicitly enabled local provider is supplied (never called by default).
    if (opts.semanticProvider?.enabled && opts.semanticProvider.localOnly) warnings.push('semantic_provider_defined_but_not_invoked_this_round');
    if (opts.modelProvider?.enabled) warnings.push('model_provider_not_invoked_this_round');
  }
  // Unmatched chapters contribute anchors as unmatched.
  for (const ch of chapterResult.unmatchedLeftChapters) for (const a of ch.anchors) unmatchedLeftAnchors.push(toPublicAnchor(a));
  for (const ch of chapterResult.unmatchedRightChapters) for (const a of ch.anchors) unmatchedRightAnchors.push(toPublicAnchor(a));
  chapters.sort((a, b) => a.leftChapterIndex - b.leftChapterIndex);
  const stats = {
    leftChapters: left.chapters.length, rightChapters: right.chapters.length, matchedChapters: chapterResult.pairs.length,
    leftSentences: left.anchors.length, rightSentences: right.anchors.length, groups: groups.length,
    confirmedGroups: groups.filter((g) => g.state === 'user_confirmed').length,
    needsReviewGroups: groups.filter((g) => g.state === 'needs_review').length,
    inferredGroups: groups.filter((g) => g.state === 'inferred').length,
    unmatchedLeft: unmatchedLeftAnchors.length, unmatchedRight: unmatchedRightAnchors.length,
  };
  return {
    ...(opts.workId !== undefined ? { workId: opts.workId } : {}), algorithmVersion: ALIGNMENT_ALGORITHM_VERSION,
    leftEditionId: leftEdition.editionId, rightEditionId: rightEdition.editionId,
    leftSourceRevision: opts.leftSourceRevision ?? 1, rightSourceRevision: opts.rightSourceRevision ?? 1,
    chapters, groups: groups.map((g) => ({ ...g, updatedAt: 0 })), unmatchedLeftAnchors, unmatchedRightAnchors,
    ...(localRanges.length ? { localRanges } : {}), warnings, stats,
  };
}
type AlignmentEngineGroup = AlignmentSentenceGroup;

/** Quality metrics helper for fixed human-labeled synthetic truth (precision/recall/F1/coverage/wrong forced rate). */
export type AlignmentEvaluationTruth = Readonly<{ groups: readonly Readonly<{ leftOrdinals: readonly number[]; rightOrdinals: readonly number[] }>[] }>;
export function evaluateAlignmentAgainstTruth(result: AlignmentEngineOutput, truth: AlignmentEvaluationTruth): Readonly<{
  truePositives: number; falsePositives: number; falseNegatives: number;
  precision: number; recall: number; f1: number;
  coverageLeft: number; coverageRight: number; unmatchedLeftRate: number; unmatchedRightRate: number;
  wrongForcedRate: number; stateBreakdown: Readonly<Record<string, Readonly<{ count: number; correct: number; precision: number }>>>;
}> {
  const key = (l: readonly number[], r: readonly number[]) => `${[...l].sort((a, b) => a - b).join(',')}|${[...r].sort((a, b) => a - b).join(',')}`;
  const truthKeys = new Set(truth.groups.map((g) => key(g.leftOrdinals, g.rightOrdinals)));
  const predKeys = new Set(result.groups.map((g) => key(g.left.map((a) => a.ordinal), g.right.map((a) => a.ordinal))));
  let tp = 0;
  for (const k of predKeys) if (truthKeys.has(k)) tp++;
  const fp = predKeys.size - tp;
  const fn = [...truthKeys].filter((k) => !predKeys.has(k)).length;
  const precision = predKeys.size ? tp / predKeys.size : 0;
  const recall = truthKeys.size ? tp / truthKeys.size : 0;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  const matchedLeftOrd = new Set<number>(), matchedRightOrd = new Set<number>();
  for (const g of result.groups) { for (const a of g.left) matchedLeftOrd.add(a.ordinal); for (const a of g.right) matchedRightOrd.add(a.ordinal); }
  const stateCounts: Record<string, { count: number; correct: number }> = {};
  let wrongForced = 0;
  for (const g of result.groups) {
    const k = key(g.left.map((a) => a.ordinal), g.right.map((a) => a.ordinal));
    const correct = truthKeys.has(k);
    const st = g.state;
    const entry = stateCounts[st] ?? (stateCounts[st] = { count: 0, correct: 0 });
    entry.count++; if (correct) entry.correct++;
    if (!correct && (st === 'inferred' || st === 'user_confirmed' || st === 'verified')) wrongForced++;
  }
  const breakdown: Record<string, { count: number; correct: number; precision: number }> = {};
  for (const [st, v] of Object.entries(stateCounts)) breakdown[st] = { ...v, precision: v.count ? v.correct / v.count : 0 };
  const leftTotal = result.stats.leftSentences, rightTotal = result.stats.rightSentences;
  return {
    truePositives: tp, falsePositives: fp, falseNegatives: fn,
    precision: Number(precision.toFixed(4)), recall: Number(recall.toFixed(4)), f1: Number(f1.toFixed(4)),
    coverageLeft: leftTotal ? Number((matchedLeftOrd.size / leftTotal).toFixed(4)) : 0,
    coverageRight: rightTotal ? Number((matchedRightOrd.size / rightTotal).toFixed(4)) : 0,
    unmatchedLeftRate: leftTotal ? Number((result.unmatchedLeftAnchors.length / leftTotal).toFixed(4)) : 0,
    unmatchedRightRate: rightTotal ? Number((result.unmatchedRightAnchors.length / rightTotal).toFixed(4)) : 0,
    wrongForcedRate: predKeys.size ? Number((wrongForced / predKeys.size).toFixed(4)) : 0,
    stateBreakdown: breakdown,
  };
}
export type { AlignmentEditionInput } from './alignment-types.ts';
