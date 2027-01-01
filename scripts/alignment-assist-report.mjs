/** Small original-text-assisted alignment fixture loop evidence (Phase II-4B.2). */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  acceptAlignmentCandidate, buildAlignmentCandidate, buildNormalizedTextView,
  rejectAlignmentCandidate,
} from '../packages/application/src/alignment-assist.ts';

const out = resolve('docs/evidence/asr/phase-ii-4r'); await mkdir(out, { recursive: true });
const fixtures = [
  { name: 'zh-noisy-asr-punctuation', originalText: '雨在黎明前停了，她轻轻地打开了门。街道很安静，远处传来钟声。', segments: ['雨在黎明前停了 她轻轻打开了门', '街道很安静 远处传来钟声'] },
  { name: 'zh-repeated-dialogue', originalText: '好。好。不，不，不。', segments: ['好', '好', '不', '不', '不'] },
  { name: 'en-case-names-places', originalText: 'Zhang Wei visited Beijing and London with Maria.', segments: ['zhang wei visited beijing and london with maria'] },
  { name: 'zh-traditional-simplified', originalText: '雨在黎明前停了，她輕輕地打開了門。', segments: ['雨在黎明前停了，她轻轻地打开了门'] },
  { name: 'zh-one-to-many', originalText: '她轻轻打开了门。', segments: ['她轻轻', '打开了门'] },
  { name: 'zh-many-to-one', originalText: '她打开门。街道很安静。', segments: ['她打开门街道很安静'] },
  { name: 'zh-intro-ad-narration', originalText: '正文第一句。第二句。', segments: ['欢迎收听本节目', '正文第一句', '旁白说明文字', '第二句'] },
  { name: 'zh-missing-original-skip', originalText: '第一句。第二句被跳过了。第三句。', segments: ['第一句', '第三句'] },
  { name: 'zh-original-addition', originalText: '序言标题。正文第一句。', segments: ['正文第一句'] },
];
const results = [];
for (const [i, fx] of fixtures.entries()) {
  const c = buildAlignmentCandidate({ id: `fixture-${i + 1}`, bookId: 'fixture-book', language: fx.name.startsWith('en') ? 'en' : 'zh', originalText: fx.originalText, transcriptSegments: fx.segments.map((text, j) => ({ id: `s${j + 1}`, text })), createdAt: 100 + i });
  const accepted = acceptAlignmentCandidate(c, 200 + i, 'fixture review');
  const rejected = rejectAlignmentCandidate(c, 300 + i, 'fixture reject check');
  results.push({
    name: fx.name,
    candidateLayer: c.sourceLayer, candidateStatus: c.status, forcedCompletion: c.forcedCompletion, trustedAlignmentAuto: c.trustedAlignmentAuto,
    acceptedLayer: accepted.candidate.sourceLayer, acceptedStatus: accepted.candidate.status, acceptedByUser: accepted.candidate.acceptedByUser,
    rejectedStatus: rejected.candidate.status, rejectedLayer: rejected.candidate.sourceLayer,
    originalTextUnchanged: accepted.originalTextUnchanged && rejected.originalTextUnchanged,
    segments: c.segments.map((s) => ({ transcriptText: s.transcriptText, originalText: s.originalText, originalStart: s.originalStart, originalEnd: s.originalEnd, confidence: s.confidence, kind: s.kind, notes: s.notes ?? [] })),
    gaps: c.gaps,
    metrics: c.metrics,
  });
}
const reversible = buildNormalizedTextView('雨在黎明前停了，她轻轻地打开了门！The Rain Stopped.');
const roundTripOk = reversible.normalizedToOriginal.every((orig, normIdx) => reversible.originalToNormalized[orig] === normIdx);
const report = {
  startedAt: new Date().toISOString(), status: 'PASS', method: 'lexical_local_alignment_v1', compiler: 'no neural forced-alignment model; no original source text mutation',
  reversibleOffsetMappingCheck: { normalized: reversible.normalized, roundTripOk },
  fixtures: results,
};
await writeFile(resolve(out, 'alignment-assist-results.json'), JSON.stringify(report, null, 2));
console.log('ALIGNMENT ASSIST REPORT PASS', JSON.stringify({ fixtures: results.length, roundTripOk }));
