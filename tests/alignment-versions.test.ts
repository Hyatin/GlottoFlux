import { describe, expect, it } from 'vitest';
import {
  alignChapterSentences, alignEditions, buildEditionStructure,
  evaluateAlignmentAgainstTruth, extractChapterMarker, summarizeEditionStructure,
  type AlignmentEditionInput, type AlignmentEvaluationTruth,
} from '@glottoflux/application';
import { isTrustedAlignmentState } from '@glottoflux/contracts';

const zhChapters = [
  { id: 'zh-pro', index: 0, title: '序章 起点', text: '故事开始于2024年3月5日的港口。' },
  { id: 'zh-1', index: 1, title: '第一章 港口', text: [
    '2024年3月5日，林舟抵达港口。',
    '他在2024年说：“我会在3月5日回来；我会带着地图回来。”',
    '船在3月5日离开；他数了三盏灯、两座塔。',
    '谁在2024年等我？谁带走了编号3的钥匙？',
    '码头的钟敲了十二下。仓库的门关上了。',
    '这段独白没有对应句子，编号7741。',
    '风从海面吹来。',
    '最后，他在2024年3月6日写下了一封信，信封上画着一座灯塔。',
  ].join('\n\n') },
  { id: 'zh-2', index: 2, title: '第二章 灯塔', text: '灯塔在2024年3月7日亮起。\n\n守塔人记录了编号8812。\n\n他在日记里写道：“今夜风向改变。”' },
  { id: 'zh-3', index: 3, title: '第三章 归途', text: '2024年3月8日，林舟回到城里。\n\n她问起2024年的约定。\n\n他点了点头，没有回答。' },
  { id: 'zh-4', index: 4, title: '第四章 重复', text: '重复的句子在2024年3月9日出现。\n\n重复的句子在2024年3月9日出现。\n\n最后一句提到编号9900。' },
  { id: 'zh-app', index: 5, title: '附录 地图说明', text: '附录包含编号6600的地图说明。' },
];
const enChapters = [
  { id: 'en-pro', index: 0, title: 'Prologue: The Beginning', text: 'The story begins at the harbor on March 5, 2024.' },
  { id: 'en-1', index: 1, title: 'Chapter 1 The Harbor', text: [
    'On March 5, 2024, Lin Zhou arrived at the harbor.',
    'In 2024 he said, "I will return on March 5." He also said, "I will bring the map."',
    'On March 5 the ship left. He counted three lamps and two towers.',
    'He asked: who was waiting in 2024, and who took key number 3?',
    'The clock at the dock struck twelve. The warehouse door closed.',
    'This solitary English sentence has no Chinese counterpart, number 7742.',
    'Wind blew from the sea.',
    'Finally, on March 6, 2024, he wrote a letter with a lighthouse drawn on the envelope.',
  ].join('\n\n') },
  { id: 'en-3', index: 2, title: 'Chapter 3 The Return', text: 'On March 8, 2024, Lin Zhou returned to the city.\n\nShe asked about the promise from 2024.\n\nHe nodded and did not answer.' },
  { id: 'en-2', index: 3, title: 'Chapter 2 The Lighthouse', text: 'The lighthouse lit up on March 7, 2024.\n\nThe keeper recorded number 8812.\n\nHe wrote in his diary, "Tonight the wind changed."' },
  { id: 'en-4', index: 4, title: 'Chapter 4 Repetition', text: 'A repeated sentence appeared on March 9, 2024.\n\nA repeated sentence appeared on March 9, 2024.\n\nThe final sentence mentions number 9900.' },
  { id: 'en-note', index: 5, title: "Translator's Notes", text: 'Translator notes mention number 7700.' },
];
const leftEdition: AlignmentEditionInput = { editionId: 'ed-zh', bookId: 'book-zh', language: 'zh-Hans', chapters: zhChapters };
const rightEdition: AlignmentEditionInput = { editionId: 'ed-en', bookId: 'book-en', language: 'en', chapters: enChapters };
function makeTruth(): AlignmentEvaluationTruth {
  const left = buildEditionStructure(leftEdition), right = buildEditionStructure(rightEdition);
  const byChap = (built: ReturnType<typeof buildEditionStructure>, chapId: string) => built.chapters.find((c) => c.id === chapId)!.anchors;
  const pairs: Array<{ l: string; r: string; li: number[]; ri: number[] }> = [
    { l: 'zh-pro', r: 'en-pro', li: [0], ri: [0] },
    { l: 'zh-1', r: 'en-1', li: [0], ri: [0] },
    { l: 'zh-1', r: 'en-1', li: [1], ri: [1, 2] },
    { l: 'zh-1', r: 'en-1', li: [2], ri: [3, 4] },
    { l: 'zh-1', r: 'en-1', li: [3, 4], ri: [5] },
    { l: 'zh-1', r: 'en-1', li: [5], ri: [6] },
    { l: 'zh-1', r: 'en-1', li: [6], ri: [7] },
    { l: 'zh-1', r: 'en-1', li: [8], ri: [9] },
    { l: 'zh-1', r: 'en-1', li: [9], ri: [10] },
    { l: 'zh-3', r: 'en-3', li: [0], ri: [0] },
    { l: 'zh-3', r: 'en-3', li: [1], ri: [1] },
    { l: 'zh-3', r: 'en-3', li: [2], ri: [2] },
    { l: 'zh-2', r: 'en-2', li: [0], ri: [0] },
    { l: 'zh-2', r: 'en-2', li: [1], ri: [1] },
    { l: 'zh-2', r: 'en-2', li: [2], ri: [2] },
    { l: 'zh-4', r: 'en-4', li: [0], ri: [0] },
    { l: 'zh-4', r: 'en-4', li: [1], ri: [1] },
    { l: 'zh-4', r: 'en-4', li: [2], ri: [2] },
  ];
  return {
    groups: pairs.map((p) => ({
      leftOrdinals: p.li.map((i) => byChap(left, p.l)[i]!.ordinal),
      rightOrdinals: p.ri.map((i) => byChap(right, p.r)[i]!.ordinal),
    })),
  };
}
describe('Phase II-5A cross-language alignment engine (L0-L3)', () => {
  it('parses multilingual chapter/volume markers and structural kinds without hardcoded novel titles', () => {
    expect(extractChapterMarker('第十二章 风起')).toMatchObject({ kind: 'chapter', number: 12 });
    expect(extractChapterMarker('Chapter XII: The Harbor')).toMatchObject({ kind: 'chapter', number: 12 });
    expect(extractChapterMarker('第3卷 远行')).toMatchObject({ kind: 'volume', number: 3 });
    expect(extractChapterMarker('Volume IV')).toMatchObject({ kind: 'volume', number: 4 });
    expect(extractChapterMarker('Prologue')).toMatchObject({ kind: 'prologue' });
    expect(extractChapterMarker('附录 地图')).toMatchObject({ kind: 'appendix' });
    expect(extractChapterMarker('译者注')).toMatchObject({ kind: 'notes' });
    expect(extractChapterMarker('Some Untitled Heading')).toMatchObject({ kind: 'unknown' });
  });
  it('aligns chapters with missing/reordered/appendix differences and matches synthetic sentence truth accurately', () => {
    const result = alignEditions(leftEdition, rightEdition, { workId: 'w-test' });
    expect(result.stats.matchedChapters).toBe(5); // pro + ch1..4; left appendix and right notes unmatched
    const chapterByLeft = new Map(result.chapters.map((c) => [c.leftChapterId, c]));
    expect(chapterByLeft.get('zh-1')?.rightChapterId).toBe('en-1');
    expect(chapterByLeft.get('zh-2')?.rightChapterId).toBe('en-2');
    expect(chapterByLeft.get('zh-3')?.rightChapterId).toBe('en-3');
    expect(chapterByLeft.get('zh-2')?.orderDelta).not.toBe(0);
    expect(result.warnings).toContain('chapter_order_diff_detected');
    expect(result.unmatchedLeftAnchors.some((a) => a.chapterId === 'zh-app')).toBe(true);
    expect(result.unmatchedRightAnchors.some((a) => a.chapterId === 'en-note')).toBe(true);
    // Automatic states must never be verified/user_confirmed.
    expect(result.groups.every((g) => g.state === 'inferred' || g.state === 'needs_review')).toBe(true);
    expect(result.groups.every((g) => !isTrustedAlignmentState(g.state))).toBe(true);
    const truth = makeTruth();
    const ev = evaluateAlignmentAgainstTruth(result, truth);
    console.log('ALIGN_METRICS', JSON.stringify(ev), JSON.stringify(result.groups.map((g) => ({ l: g.left.map((a) => `${a.chapterId}:${a.sentenceIndex}`), r: g.right.map((a) => `${a.chapterId}:${a.sentenceIndex}`), s: g.state, sc: g.score }))));
    expect(ev.recall).toBeGreaterThanOrEqual(0.9);
    expect(ev.precision).toBeGreaterThanOrEqual(0.9);
    expect(ev.f1).toBeGreaterThanOrEqual(0.9);
    expect(ev.wrongForcedRate).toBeLessThanOrEqual(0.05);
    expect(ev.unmatchedLeftRate).toBeGreaterThan(0);
    expect(ev.unmatchedRightRate).toBeGreaterThan(0);
    // 1:2, 2:1, 2:2 group shapes exist.
    expect(result.groups.some((g) => g.left.length === 1 && g.right.length === 2)).toBe(true);
    expect(result.groups.some((g) => g.left.length === 2)).toBe(true);
  });
  it('supports manual anchors, local recomputation ranges, protected confirmed groups and never auto-confirms', () => {
    const left = buildEditionStructure(leftEdition), right = buildEditionStructure(rightEdition);
    const lc = left.chapters.find((c) => c.id === 'zh-1')!, rc = right.chapters.find((c) => c.id === 'en-1')!;
    const anchor = { leftIndex: 0, rightIndex: 0, leftAnchorId: lc.anchors[0]!.id, rightAnchorId: rc.anchors[0]!.id };
    const res = alignChapterSentences(lc, rc, { manualAnchors: [anchor], now: 100 });
    expect(res.groups.some((g) => g.state === 'user_confirmed' && g.manual === true && g.userConfirmed)).toBe(true);
    expect(res.localRanges.length).toBeGreaterThan(0);
    expect(res.localRanges.every((r) => r.leftSentenceEnd <= lc.anchors.length && r.rightSentenceEnd <= rc.anchors.length)).toBe(true);
    // Protected group survives local recompute even if DP could differ.
    const protectedId = res.groups.find((g) => g.manual)!.id;
    const prot = [{ id: protectedId, leftAnchorIds: [lc.anchors[0]!.id], rightAnchorIds: [rc.anchors[0]!.id] }];
    const res2 = alignChapterSentences(lc, rc, { protectedGroups: prot, now: 200 });
    const kept = res2.groups.find((g) => g.id === protectedId);
    expect(kept).toBeTruthy();
    expect(kept!.state).toBe('user_confirmed');
    expect(kept!.protected).toBe(true);
  });
  it('summarizes structure anonymously and keeps bounded window work for large chapters', () => {
    const sum = summarizeEditionStructure(buildEditionStructure(leftEdition));
    expect(sum.chapterCount).toBe(zhChapters.length);
    expect(sum.sentenceCount).toBeGreaterThan(10);
    expect(sum.cjkChars).toBeGreaterThan(50);
    expect(sum.duplicateSentences).toBeGreaterThan(0);
    // Large bounded-work sanity: 1200 vs 1200 sentences in one chapter must not construct full N×M matrix.
    const manyZh = Array.from({ length: 1200 }, (_, i) => `第${i + 1}句，编号${1000 + i}。`).join('\n');
    const manyEn = Array.from({ length: 1200 }, (_, i) => `Sentence ${i + 1} with number ${1000 + i}.`).join(' ');
    const t0 = performance.now();
    const out = alignEditions(
      { editionId: 'big-zh', bookId: 'b1', language: 'zh', chapters: [{ id: 'c', index: 0, title: '第一章', text: manyZh }] },
      { editionId: 'big-en', bookId: 'b2', language: 'en', chapters: [{ id: 'c', index: 0, title: 'Chapter 1', text: manyEn }] },
    );
    const elapsedMs = performance.now() - t0;
    expect(out.groups.length).toBeGreaterThan(900);
    expect(elapsedMs).toBeLessThan(20000);
    console.log('ALIGN_LARGE', JSON.stringify({ elapsedMs: Number(elapsedMs.toFixed(1)), groups: out.groups.length, stats: out.stats }));
  }, 30000);
});
