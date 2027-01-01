import type {
  AlignmentAssistInput, AlignmentCandidate, AlignmentCandidateSegment, AlignmentGap,
  AlignmentMappingKind, NormalizedTextView, NormalizedTextUnit,
} from '@glottoflux/contracts';

// Small traditional->simplified table used ONLY for separate simplified-normalized evaluation of fixtures.
// This is not a general script converter; full OpenCC-style conversion is out of scope for this phase.
const T2S: Readonly<Record<string, string>> = Object.freeze({
  '輕': '轻', '開': '开', '門': '门', '這': '这', '個': '个', '說': '说', '話': '话', '裡': '里', '裏': '里',
  '臺': '台', '灣': '湾', '嗎': '吗', '麼': '么', '時': '时', '間': '间', '後': '后', '來': '来', '對': '对',
  '聽': '听', '見': '见', '書': '书', '讀': '读', '學': '学', '習': '习', '國': '国', '語': '语', '樣': '样',
  '遠': '远', '鐘': '钟', '聲': '声', '靜': '静', '歡': '欢', '迎': '迎', '節': '节', '張': '张', '發': '发',
  '處': '处', '傳': '传', '著': '着', '與': '与', '們': '们', '為': '为', '無': '无', '東': '东', '車': '车',
  '馬': '马', '長': '长', '高': '高', '還': '还', '進': '进', '過': '过', '讓': '让', '從': '从',
  '給': '给', '問': '问', '題': '题', '實': '实', '現': '现', '認': '认', '識': '识', '選': '选', '擇': '择',
  '陰': '阴', '陽': '阳', '風': '风', '雲': '云', '電': '电', '腦': '脑', '機': '机', '關': '关', '係': '系',
});
const PUNCT_RE = /[\s\p{P}\p{S}]/u;
const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u;

export function hasTraditionalCharacters(text: string): boolean {
  for (const ch of text) if (T2S[ch] && T2S[ch] !== ch) return true;
  return false;
}
export function countTraditionalFoldChanges(text: string): number {
  let n = 0;
  for (const ch of text) if (T2S[ch] && T2S[ch] !== ch) n++;
  return n;
}
export function foldTraditionalChar(ch: string): string {
  return T2S[ch] ?? ch;
}

export type NormalizeOptions = Readonly<{
  foldCase?: boolean;
  stripPunctuation?: boolean;
  foldTraditional?: boolean;
  keepDigits?: boolean;
}>;

/** Build a normalized view with reversible original offset mapping and lexical units. */
export function buildNormalizedTextView(text: string, options: NormalizeOptions = {}): NormalizedTextView {
  const foldCase = options.foldCase ?? true;
  const stripPunctuation = options.stripPunctuation ?? true;
  const foldTraditional = options.foldTraditional ?? false;
  const keepDigits = options.keepDigits ?? true;
  const chars: string[] = [];
  const normalizedToOriginal: number[] = [];
  const originalToNormalized = new Array<number>(text.length).fill(-1);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (stripPunctuation && PUNCT_RE.test(ch)) continue;
    if (!keepDigits && /\d/.test(ch)) continue;
    let out = ch;
    if (foldTraditional) out = foldTraditionalChar(out);
    if (foldCase) out = out.toLowerCase();
    if (!out) continue;
    for (let k = 0; k < out.length; k++) {
      originalToNormalized[i] = chars.length;
      normalizedToOriginal.push(i);
      chars.push(out[k]!);
    }
  }
  const normalized = chars.join('');
  // Build units: CJK characters are individual units; runs of Latin/digits form one word unit.
  const units: NormalizedTextUnit[] = [];
  let ni = 0;
  while (ni < chars.length) {
    const ch = chars[ni]!;
    const origStart = normalizedToOriginal[ni]!;
    if (CJK_RE.test(ch)) {
      units.push({ text: ch, originalStart: origStart, originalEnd: origStart + 1, normalizedStart: ni, normalizedEnd: ni + 1 });
      ni++;
    } else {
      let nj = ni;
      while (nj < chars.length && !CJK_RE.test(chars[nj]!)) {
        // Split contiguous Latin/digit words at original script boundaries only when original gap indicates space/punctuation.
        if (nj > ni && origStart >= 0) {
          const prevOrig = normalizedToOriginal[nj - 1]!;
          const curOrig = normalizedToOriginal[nj]!;
          if (curOrig !== prevOrig + 1) break;
        }
        nj++;
      }
      const startOrig = normalizedToOriginal[ni]!;
      const endOrig = normalizedToOriginal[nj - 1]! + 1;
      units.push({ text: chars.slice(ni, nj).join(''), originalStart: startOrig, originalEnd: endOrig, normalizedStart: ni, normalizedEnd: nj });
      ni = nj;
    }
  }
  return {
    originalText: text, normalized, normalizedToOriginal, originalToNormalized, units,
    normalization: { caseFold: foldCase, punctuationStripped: stripPunctuation, traditionalFolded: foldTraditional, digitsKept: keepDigits },
  };
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  // Bounded strings in fixtures; guard very long input to avoid pathological memory.
  if (a.length * b.length > 4_000_000) return Math.max(a.length, b.length);
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}
function similarity(a: string, b: string): number {
  const max = Math.max(a.length, b.length);
  if (max === 0) return 1;
  return Number(Math.max(0, 1 - levenshtein(a, b) / max).toFixed(4));
}

type LocalAlignment = Readonly<{
  matchedUnits: number;
  firstOrigUnit: number;
  lastOrigUnit: number;
  firstSegUnit: number;
  lastSegUnit: number;
  score: number;
}>;
/** Smith-Waterman local token alignment over original[from..] vs segment tokens (bounded O(n*m)). */
function localTokenAlign(origUnits: readonly NormalizedTextUnit[], segUnits: readonly NormalizedTextUnit[], from: number): LocalAlignment | undefined {
  const n = origUnits.length - from;
  const m = segUnits.length;
  if (n <= 0 || m <= 0) return undefined;
  const MATCH = 3, MISMATCH = -1, GAP = -2;
  const rows = n + 1;
  const cols = m + 1;
  const score = new Int32Array(rows * cols);
  let best = 0, bestI = 0, bestJ = 0;
  for (let i = 1; i <= n; i++) {
    const ot = origUnits[from + i - 1]!.text;
    for (let j = 1; j <= m; j++) {
      const st = segUnits[j - 1]!.text;
      const diag = score[(i - 1) * cols + (j - 1)]! + (ot === st ? MATCH : MISMATCH);
      const up = score[(i - 1) * cols + j]! + GAP;
      const left = score[i * cols + (j - 1)]! + GAP;
      const v = Math.max(0, diag, up, left);
      score[i * cols + j] = v;
      if (v > best) { best = v; bestI = i; bestJ = j; }
    }
  }
  if (best <= 0) return undefined;
  let i = bestI, j = bestJ;
  let firstOrig = -1, lastOrig = -1, firstSeg = -1, lastSeg = -1, matched = 0;
  while (i > 0 && j > 0 && score[i * cols + j]! > 0) {
    const cur = score[i * cols + j]!;
    const diag = score[(i - 1) * cols + (j - 1)]!;
    const ot = origUnits[from + i - 1]!.text;
    const st = segUnits[j - 1]!.text;
    if (cur === diag + (ot === st ? MATCH : MISMATCH)) {
      if (ot === st) {
        matched++;
        if (lastOrig < 0) { lastOrig = from + i - 1; lastSeg = j - 1; }
        firstOrig = from + i - 1; firstSeg = j - 1;
      }
      i--; j--;
    } else if (cur === score[(i - 1) * cols + j]! + GAP) i--;
    else if (cur === score[i * cols + (j - 1)]! + GAP) j--;
    else break;
  }
  if (matched === 0 || firstOrig < 0 || lastOrig < 0) return undefined;
  return { matchedUnits: matched, firstOrigUnit: firstOrig, lastOrigUnit: lastOrig, firstSegUnit: firstSeg, lastSegUnit: lastSeg, score: best };
}

function sentenceSpans(originalText: string, originalToNormalized: readonly number[]): readonly [number, number][] {
  const spans: Array<[number, number]> = [];
  let start = 0;
  for (let i = 0; i < originalText.length; i++) {
    if (/[。！？.!?；;\n]/u.test(originalText[i]!)) {
      const end = i + 1;
      if (end > start) spans.push([start, end]);
      start = end;
    }
  }
  if (start < originalText.length) spans.push([start, originalText.length]);
  void originalToNormalized;
  return spans;
}

/** Lexical original-text-assisted alignment candidate over a small fixture/range. Never marks forced completion. */
export function buildAlignmentCandidate(input: AlignmentAssistInput): AlignmentCandidate {
  const opts = input.options ?? {};
  const baseOpts: NormalizeOptions = {
    foldCase: opts.foldCase ?? true,
    stripPunctuation: opts.stripPunctuation ?? true,
    foldTraditional: false,
    keepDigits: opts.keepDigits ?? true,
  };
  const rawView = buildNormalizedTextView(input.originalText, { ...baseOpts, foldTraditional: false });
  const simpView = buildNormalizedTextView(input.originalText, { ...baseOpts, foldTraditional: true });
  const rawTranscript = input.transcriptSegments.map((s) => buildNormalizedTextView(s.text, { ...baseOpts, foldTraditional: false }));
  const simpTranscript = input.transcriptSegments.map((s) => buildNormalizedTextView(s.text, { ...baseOpts, foldTraditional: true }));
  const minConfidence = opts.minConfidence ?? 0.45;
  const segments: AlignmentCandidateSegment[] = [];
  const unmatchedGaps: AlignmentGap[] = [];
  const matchedOriginalUnits = new Set<number>();
  let cursor = 0;
  for (let si = 0; si < input.transcriptSegments.length; si++) {
    const src = input.transcriptSegments[si]!;
    const segView = simpTranscript[si]!;
    if (!segView.units.length) continue;
    const align = localTokenAlign(simpView.units, segView.units, cursor);
    if (!align) {
      unmatchedGaps.push({
        id: `${input.id}:gap:t-${si + 1}`, kind: 'transcript_extra',
        transcriptSegmentId: src.id ?? `seg-${si + 1}`, transcriptText: src.text, reason: 'no_lexical_match',
      });
      continue;
    }
    const spanUnits = align.lastOrigUnit - align.firstOrigUnit + 1;
    const segmentUnits = segView.units.length;
    const confidence = Number(Math.min(1, align.matchedUnits / Math.max(1, Math.max(spanUnits, segmentUnits))).toFixed(4));
    if (align.matchedUnits < 1 || confidence < minConfidence) {
      unmatchedGaps.push({
        id: `${input.id}:gap:t-${si + 1}`, kind: 'transcript_extra',
        transcriptSegmentId: src.id ?? `seg-${si + 1}`, transcriptText: src.text,
        reason: `low_confidence_match:${confidence}`,
      });
      continue;
    }
    const firstUnit = simpView.units[align.firstOrigUnit]!;
    const lastUnit = simpView.units[align.lastOrigUnit]!;
    const originalStart = firstUnit.originalStart;
    const originalEnd = lastUnit.originalEnd;
    const originalText = input.originalText.slice(originalStart, originalEnd);
    const notes: string[] = [];
    if (countTraditionalFoldChanges(originalText) > 0 || countTraditionalFoldChanges(src.text) > 0) notes.push('traditional_simplified_fold_used_for_match');
    if (confidence < 0.65) notes.push('partial_match_requires_review');
    segments.push({
      id: `${input.id}:map-${segments.length + 1}`,
      transcriptSegmentId: src.id ?? `seg-${si + 1}`,
      transcriptText: src.text,
      originalStart, originalEnd, originalText,
      normalizedStart: firstUnit.normalizedStart, normalizedEnd: lastUnit.normalizedEnd,
      confidence,
      kind: confidence < 0.65 ? 'partial' : 'one_to_one',
      matchedUnits: align.matchedUnits,
      originalUnits: spanUnits,
      transcriptUnits: segmentUnits,
      ...(notes.length ? { notes } : {}),
    });
    for (let u = align.firstOrigUnit; u <= align.lastOrigUnit; u++) matchedOriginalUnits.add(u);
    cursor = Math.max(cursor, align.lastOrigUnit + 1);
  }
  // Classify one-to-many / many-to-one using original sentence spans.
  const sentences = sentenceSpans(input.originalText, simpView.originalToNormalized);
  const sentenceHits = new Map<number, number>();
  for (const seg of segments) {
    const spans = sentences.map((sp, idx) => ({ idx, sp })).filter(({ sp }) => seg.originalStart < sp[1] && seg.originalEnd > sp[0]);
    if (spans.length > 1 && seg.kind !== 'partial') {
      const i = segments.findIndex((x) => x.id === seg.id);
      segments[i] = { ...seg, kind: 'many_to_one', ...(seg.notes ? { notes: seg.notes } : {}) };
    }
    for (const { idx } of spans) {
      if (seg.kind === 'many_to_one') continue;
      sentenceHits.set(idx, (sentenceHits.get(idx) ?? 0) + 1);
    }
  }
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.kind !== 'one_to_one') continue;
    const spans = sentences.map((sp, idx) => ({ idx, sp })).filter(({ sp }) => seg.originalStart < sp[1] && seg.originalEnd > sp[0]);
    if (spans.some(({ idx }) => (sentenceHits.get(idx) ?? 0) > 1)) {
      segments[i] = { ...seg, kind: 'one_to_many' };
    }
  }
  // Original unmatched regions (gaps): missing narration/audio skips or extra original text.
  const gaps: AlignmentGap[] = [...unmatchedGaps];
  {
    const ranges: Array<[number, number]> = [];
    for (const seg of segments) {
      const startUnit = simpView.units.findIndex((u) => u.originalStart >= seg.originalStart);
      let endUnit = -1;
      for (let u = simpView.units.length - 1; u >= 0; u--) if (simpView.units[u]!.originalEnd <= seg.originalEnd) { endUnit = u; break; }
      if (startUnit >= 0 && endUnit >= startUnit) ranges.push([startUnit, endUnit]);
    }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const r of ranges) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
      else merged.push([r[0], r[1]]);
    }
    const pushGap = (startUnit: number, endUnit: number, beforeFirst: boolean, afterLast: boolean) => {
      if (startUnit > endUnit) return;
      const startOrig = simpView.units[startUnit]!.originalStart;
      const endOrig = simpView.units[endUnit]!.originalEnd;
      const kind = beforeFirst || afterLast ? 'original_addition' : 'original_missing';
      gaps.push({
        id: `${input.id}:gap:o-${gaps.length + 1}`, kind,
        originalStart: startOrig, originalEnd: endOrig, originalText: input.originalText.slice(startOrig, endOrig),
        reason: kind === 'original_addition' ? 'outside_matched_range' : 'between_matched_segments',
      });
    };
    let pos = 0;
    const firstStart = merged[0]?.[0];
    const lastEnd = merged.at(-1)?.[1];
    for (const [s, e] of merged) {
      if (pos < s) pushGap(pos, s - 1, firstStart !== undefined && s <= firstStart, false);
      pos = e + 1;
    }
    if (pos < simpView.units.length) pushGap(pos, simpView.units.length - 1, false, lastEnd !== undefined && pos > lastEnd);
    gaps.sort((a, b) => (a.originalStart ?? 0) - (b.originalStart ?? 0));
  }
  const matchedTranscriptUnits = segments.reduce((n, s) => n + s.matchedUnits, 0);
  const totalTranscriptUnits = simpTranscript.reduce((n, v) => n + v.units.length, 0);
  const simpTranscriptJoined = simpTranscript.map((v) => v.normalized).join('');
  const rawTranscriptJoined = rawTranscript.map((v) => v.normalized).join('');
  const rawSimilarity = similarity(rawView.normalized, rawTranscriptJoined);
  const simplifiedSimilarity = similarity(simpView.normalized, simpTranscriptJoined);
  const confidence = segments.length
    ? Number((segments.reduce((n, s) => n + s.confidence * Math.max(1, s.transcriptUnits), 0) / Math.max(1, segments.reduce((n, s) => n + Math.max(1, s.transcriptUnits), 0))).toFixed(4))
    : 0;
  return {
    schemaVersion: 1,
    id: input.id,
    bookId: input.bookId,
    ...(input.language !== undefined ? { language: input.language } : {}),
    sourceLayer: 'alignment_candidate',
    status: 'candidate',
    acceptedByUser: false,
    forcedCompletion: false,
    trustedAlignmentAuto: false,
    originalTextUnchanged: true,
    segments, gaps,
    metrics: {
      method: 'lexical_local_alignment_v1',
      rawNormalizedSimilarity: rawSimilarity,
      simplifiedNormalizedSimilarity: simplifiedSimilarity,
      traditionalFoldChangedOriginal: countTraditionalFoldChanges(input.originalText),
      traditionalFoldChangedTranscript: input.transcriptSegments.reduce((n, s) => n + countTraditionalFoldChanges(s.text), 0),
      scriptDifferenceEvaluatedSeparately: true,
      matchedOriginalUnits: matchedOriginalUnits.size,
      totalOriginalUnits: simpView.units.length,
      matchedTranscriptUnits,
      totalTranscriptUnits,
      confidence,
      numbersFiltered: opts.keepDigits === false,
      punctuationRules: [
        opts.stripPunctuation === false ? 'punctuation_kept' : 'unicode_punctuation_and_symbols_stripped',
        'whitespace_stripped',
        (opts.foldCase ?? true) ? 'latin_case_folded' : 'case_preserved',
        'traditional_simplified_fold_used_for_candidate_matching_and_reported_separately',
        (opts.keepDigits ?? true) ? 'digits_kept' : 'digits_filtered',
      ],
    },
    createdAt: input.createdAt,
  };
}

/** User accepts candidate mappings; this creates a user-confirmed alignment layer, never auto trust. */
export function acceptAlignmentCandidate(candidate: AlignmentCandidate, now: number, note?: string): Readonly<{ candidate: AlignmentCandidate; originalTextUnchanged: true }> {
  return {
    originalTextUnchanged: true,
    candidate: {
      ...candidate,
      sourceLayer: 'user_confirmed_alignment',
      status: 'accepted',
      acceptedByUser: true,
      forcedCompletion: false,
      trustedAlignmentAuto: false,
      originalTextUnchanged: true,
      decidedAt: now,
      ...(note !== undefined ? { decisionNote: note } : {}),
    },
  };
}
export function rejectAlignmentCandidate(candidate: AlignmentCandidate, now: number, note?: string): Readonly<{ candidate: AlignmentCandidate; originalTextUnchanged: true }> {
  return {
    originalTextUnchanged: true,
    candidate: {
      ...candidate,
      sourceLayer: 'alignment_candidate',
      status: 'rejected',
      acceptedByUser: false,
      forcedCompletion: false,
      trustedAlignmentAuto: false,
      originalTextUnchanged: true,
      decidedAt: now,
      ...(note !== undefined ? { decisionNote: note } : {}),
    },
  };
}
export type { AlignmentMappingKind };
