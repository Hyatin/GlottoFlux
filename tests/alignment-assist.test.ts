import { describe, expect, it } from 'vitest';
import {
  acceptAlignmentCandidate, buildAlignmentCandidate, buildNormalizedTextView, foldTraditionalChar,
  rejectAlignmentCandidate,
} from '@glottoflux/application';

const candidate = (originalText: string, texts: string[], extra: Record<string, unknown> = {}) => buildAlignmentCandidate({
  id: 'align-1', bookId: 'book-1', language: 'zh', originalText,
  transcriptSegments: texts.map((text, i) => ({ id: `seg-${i + 1}`, text })),
  createdAt: 100, ...extra,
});

describe('II-4B.2 original-text assisted alignment (lexical candidates)', () => {
  it('normalizes text with reversible original offset mapping and punctuation/case rules', () => {
    const view = buildNormalizedTextView('雨在黎明前停了，她轻轻地打开了门！The Rain Stopped.');
    expect(view.normalized).toBe('雨在黎明前停了她轻轻地打开了门therainstopped');
    const comma = view.originalToNormalized[7];
    expect(comma).toBe(-1);
    for (let i = 0; i < view.normalized.length; i++) {
      const orig = view.normalizedToOriginal[i]!;
      expect(view.originalToNormalized[orig]).toBe(i);
    }
    expect(view.units.some((u) => u.text === 'the')).toBe(true);
    expect(foldTraditionalChar('門')).toBe('门');
    const noDigits = buildNormalizedTextView('第12章 开始', { keepDigits: false });
    expect(noDigits.normalized).toBe('第章开始');
  });

  it('matches noisy Chinese ASR segments to original spans with punctuation and high confidence', () => {
    const original = '雨在黎明前停了，她轻轻地打开了门。街道很安静，远处传来钟声。';
    const c = candidate(original, ['雨在黎明前停了 她轻轻打开了门', '街道很安静 远处传来钟声']);
    expect(c.sourceLayer).toBe('alignment_candidate');
    expect(c.status).toBe('candidate');
    expect(c.forcedCompletion).toBe(false);
    expect(c.trustedAlignmentAuto).toBe(false);
    expect(c.originalTextUnchanged).toBe(true);
    expect(c.segments).toHaveLength(2);
    expect(c.segments[0]!.originalText).toBe('雨在黎明前停了，她轻轻地打开了门');
    expect(c.segments[0]!.confidence).toBeGreaterThan(0.8);
    expect(c.segments[1]!.originalText).toBe('街道很安静，远处传来钟声');
    expect(c.metrics.matchedTranscriptUnits).toBeGreaterThan(15);
  });

  it('matches English case-insensitively and reports digits filtering option', () => {
    const c = candidate('The Rain Stopped Before Dawn. Chapter 12.', ['the rain stopped before dawn', 'chapter 12']);
    expect(c.segments).toHaveLength(2);
    expect(c.segments[0]!.originalText).toBe('The Rain Stopped Before Dawn');
    expect(c.metrics.punctuationRules).toContain('latin_case_folded');
    const filtered = candidate('Chapter 12 begins.', ['chapter begins'], { options: { keepDigits: false } });
    expect(filtered.metrics.numbersFiltered).toBe(true);
    expect(filtered.metrics.punctuationRules).toContain('digits_filtered');
    expect(filtered.segments[0]!.originalText).toContain('Chapter');
  });

  it('evaluates traditional/simplified differences separately (raw vs simplified-normalized)', () => {
    const c = candidate('雨在黎明前停了，她輕輕地打開了門。', ['雨在黎明前停了，她轻轻地打开了门']);
    expect(c.segments).toHaveLength(1);
    expect(c.metrics.traditionalFoldChangedOriginal).toBeGreaterThanOrEqual(4);
    expect(c.metrics.simplifiedNormalizedSimilarity).toBeGreaterThan(0.95);
    expect(c.metrics.rawNormalizedSimilarity).toBeLessThan(c.metrics.simplifiedNormalizedSimilarity);
    expect(c.metrics.scriptDifferenceEvaluatedSeparately).toBe(true);
    expect(c.segments[0]!.notes).toContain('traditional_simplified_fold_used_for_match');
  });

  it('handles repeated dialogue monotonically and keeps all repeated occurrences', () => {
    const c = candidate('好。好。不，不，不。', ['好', '好', '不', '不', '不']);
    expect(c.segments).toHaveLength(5);
    expect(c.segments.map((s) => s.originalText)).toEqual(['好', '好', '不', '不', '不']);
    const starts = c.segments.map((s) => s.originalStart);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    const c2 = candidate('Yes. Yes. No. No. No.', ['yes', 'yes', 'no', 'no', 'no']);
    expect(c2.segments).toHaveLength(5);
  });

  it('preserves names/places with one missing character and partial confidence', () => {
    const c = candidate('张三去了北京市。', ['张三去了北京']);
    expect(c.segments).toHaveLength(1);
    expect(c.segments[0]!.confidence).toBeGreaterThan(0.6);
    expect(c.segments[0]!.originalText).toContain('张三');
    expect(c.segments[0]!.originalText).toContain('北京');
  });

  it('reports transcript extras (intro ads/narration/adaptation) as gaps without mapping them', () => {
    const c = candidate('正文第一句。第二句。', ['欢迎收听本节目', '正文第一句', '旁白说明文字', '第二句']);
    expect(c.segments.map((s) => s.originalText)).toEqual(['正文第一句', '第二句']);
    const extras = c.gaps.filter((g) => g.kind === 'transcript_extra');
    expect(extras.length).toBeGreaterThanOrEqual(2);
    expect(extras.some((g) => g.transcriptText === '欢迎收听本节目')).toBe(true);
    expect(extras.some((g) => g.transcriptText === '旁白说明文字')).toBe(true);
  });

  it('reports missing original text / audio skips as explicit original gaps', () => {
    const c = candidate('第一句。第二句被跳过了。第三句。', ['第一句', '第三句']);
    expect(c.segments).toHaveLength(2);
    const missing = c.gaps.filter((g) => g.kind === 'original_missing');
    expect(missing.some((g) => (g.originalText ?? '').includes('第二句被跳过了'))).toBe(true);
  });

  it('reports extra original headings/addition outside matched transcript as original_addition gaps', () => {
    const c = candidate('序言标题。正文第一句。', ['正文第一句']);
    expect(c.segments).toHaveLength(1);
    expect(c.segments[0]!.originalText).toBe('正文第一句');
    expect(c.gaps.some((g) => g.kind === 'original_addition' && (g.originalText ?? '').includes('序言标题'))).toBe(true);
  });

  it('supports one-to-many and many-to-one mappings', () => {
    const split = candidate('她轻轻打开了门。', ['她轻轻', '打开了门']);
    expect(split.segments).toHaveLength(2);
    expect(split.segments.every((s) => s.kind === 'one_to_many')).toBe(true);
    const merged = candidate('她打开门。街道很安静。', ['她打开门街道很安静']);
    expect(merged.segments).toHaveLength(1);
    expect(merged.segments[0]!.kind).toBe('many_to_one');
  });

  it('user accept/reject changes only the alignment layer and never overwrites original text', () => {
    const original = '雨在黎明前停了。';
    const c = candidate(original, ['雨在黎明前停了']);
    const accepted = acceptAlignmentCandidate(c, 200, 'user reviewed');
    expect(accepted.originalTextUnchanged).toBe(true);
    expect(accepted.candidate.sourceLayer).toBe('user_confirmed_alignment');
    expect(accepted.candidate.status).toBe('accepted');
    expect(accepted.candidate.acceptedByUser).toBe(true);
    expect(accepted.candidate.forcedCompletion).toBe(false);
    expect(accepted.candidate.trustedAlignmentAuto).toBe(false);
    expect(accepted.candidate.segments).toEqual(c.segments);
    const rejected = rejectAlignmentCandidate(accepted.candidate, 300, 'not aligned');
    expect(rejected.candidate.status).toBe('rejected');
    expect(rejected.candidate.acceptedByUser).toBe(false);
    expect(rejected.candidate.sourceLayer).toBe('alignment_candidate');
    expect(original).toBe('雨在黎明前停了。');
    expect(c.sourceLayer).toBe('alignment_candidate');
  });
});
