import { useEffect, useMemo, useRef, useState } from 'react';
import type { AlignmentEdition, AlignmentGroup, AlignmentRevision, AlignmentTask, Result, SemanticAnchor } from '@glottoflux/contracts';
import {
  alignChapterSentences, alignChapterStructures, buildEditionStructure, summarizeEditionStructure,
  type AlignmentEngineOutput, type BuiltChapter, type BuiltEdition,
} from '@glottoflux/application';
import { getTextChapter, listTextBooks, type TextBookMeta } from './text-store.ts';
import {
  confirmAlignmentGroups, createAlignmentRevisionFromEngine, ensureAlignmentWork, getCurrentAlignmentRevision,
  linkAlignmentAnchors, listAlignmentTasks, markAlignmentRevisionsStaleForSource,
  mergeAlignmentGroups, saveAlignmentEdition, saveAlignmentTask, splitAlignmentGroup, undoAlignmentEdit,
  unlinkAlignmentGroup,
} from './alignment-store.ts';
import './alignment-workspace.css';

type T = (zh: string, en: string) => string;
export type AlignmentWorkspaceProps = Readonly<{ t: T; owner: string; onClose?: () => void }>;
const STATE_LABEL: Record<string, [string, string]> = {
  unmatched: ['未匹配', 'Unmatched'], structurally_aligned: ['结构对齐', 'Structural'], inferred: ['推断候选', 'Inferred'],
  needs_review: ['待复核', 'Needs review'], user_confirmed: ['用户确认', 'User confirmed'], verified: ['已验证', 'Verified'],
};
function stateLabel(s: string, t: T): string { const x = STATE_LABEL[s]; return x ? t(x[0], x[1]) : s; }
function pairWorkId(leftId: string, rightId: string) { return `work:${leftId}:${rightId}`; }
function editionId(bookId: string, role: string) { return `ed:${bookId}:${role}`; }
function anchorText(anchor: SemanticAnchor, chapters: ReadonlyMap<string, string>): string {
  const text = chapters.get(anchor.chapterId);
  if (!text) return `[${anchor.chapterId}#${anchor.sentenceIndex}]`;
  return text.slice(anchor.charStart, anchor.charEnd) || text.slice(anchor.charStart, Math.min(text.length, anchor.charEnd));
}

export function AlignmentWorkspace({ t, owner, onClose }: AlignmentWorkspaceProps) {
  const [books, setBooks] = useState<TextBookMeta[]>([]);
  const [leftBookId, setLeftBookId] = useState('');
  const [rightBookId, setRightBookId] = useState('');
  const [leftRole, setLeftRole] = useState<'original' | 'translation'>('original');
  const [rightRole, setRightRole] = useState<'translation' | 'original'>('translation');
  const [leftChapters, setLeftChapters] = useState<readonly { id: string; index: number; title: string; text: string }[]>([]);
  const [rightChapters, setRightChapters] = useState<readonly { id: string; index: number; title: string; text: string }[]>([]);
  const [leftBuilt, setLeftBuilt] = useState<BuiltEdition>();
  const [rightBuilt, setRightBuilt] = useState<BuiltEdition>();
  const [leftSummary, setLeftSummary] = useState<ReturnType<typeof summarizeEditionStructure>>();
  const [rightSummary, setRightSummary] = useState<ReturnType<typeof summarizeEditionStructure>>();
  const [revision, setRevision] = useState<AlignmentRevision>();
  const [task, setTask] = useState<AlignmentTask>();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<'all' | 'needs_review' | 'inferred' | 'user_confirmed' | 'unmatched'>('all');
  const [selectedGroupIds, setSelectedGroupIds] = useState<readonly string[]>([]);
  const [pickedLeft, setPickedLeft] = useState<readonly string[]>([]);
  const [pickedRight, setPickedRight] = useState<readonly string[]>([]);
  const [viewMode, setViewMode] = useState<'sentence' | 'paragraph'>('sentence');
  const [syncScroll, setSyncScroll] = useState(true);
  const [page, setPage] = useState(0);
  const [sourceStale, setSourceStale] = useState(false);
  const [localRangesNote, setLocalRangesNote] = useState('');
  const leftScrollRef = useRef<HTMLDivElement | null>(null);
  const rightScrollRef = useRef<HTMLDivElement | null>(null);
  const taskControl = useRef<{ pause: boolean; cancel: boolean; active: boolean }>({ pause: false, cancel: false, active: false });
  const partialRef = useRef<{ pairs: ReturnType<typeof alignChapterStructures>; groups: AlignmentGroup[]; unmatchedL: SemanticAnchor[]; unmatchedR: SemanticAnchor[] } | undefined>(undefined);
  const pageSize = 25;

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const list = await listTextBooks(owner);
        if (!alive) return;
        setBooks(list);
        if (list[0]) setLeftBookId(list[0].id);
        if (list[1]) setRightBookId(list[1].id);
        else if (list[0]) setRightBookId(list[0].id);
      } catch (e) { if (alive) setError(String(e instanceof Error ? e.message : e)); }
    })();
    return () => { alive = false; };
  }, [owner]);

  const leftBook = books.find((b) => b.id === leftBookId);
  const rightBook = books.find((b) => b.id === rightBookId);

  useEffect(() => {
    let alive = true;
    setRevision(undefined); setSourceStale(false); setSelectedGroupIds([]); setTask(undefined); setNotice(''); setError(''); setPage(0);
    if (!leftBook || !rightBook) return;
    void (async () => {
      const wId = pairWorkId(leftBook.id, rightBook.id);
      const lEd = editionId(leftBook.id, leftRole), rEd = editionId(rightBook.id, rightRole);
      const [rev, latestTasks] = await Promise.all([
        getCurrentAlignmentRevision(owner, wId, lEd, rEd),
        listAlignmentTasks(owner, wId, lEd, rEd),
      ]);
      if (!alive) return;
      if (latestTasks[0]) setTask(latestTasks[0]);
      if (rev) {
        setRevision(rev);
        if (rev.leftSourceRevision !== leftBook.revision || rev.rightSourceRevision !== rightBook.revision) {
          setSourceStale(true);
          setNotice(t('检测到源版本已变化：现有对齐已标记为过期，请检查或局部重新计算（不会自动覆盖已确认关系）。', 'Source revision changed: existing alignment marked stale; review or locally recompute (confirmed relations are not auto-overwritten).'));
          await markAlignmentRevisionsStaleForSource(owner, lEd, leftBook.revision, Date.now());
          await markAlignmentRevisionsStaleForSource(owner, rEd, rightBook.revision, Date.now());
        }
      }
    })();
    return () => { alive = false; };
  }, [owner, leftBookId, rightBookId, leftRole, rightRole, leftBook?.revision, rightBook?.revision]);

  async function loadChapters(book: TextBookMeta): Promise<{ id: string; index: number; title: string; text: string }[]> {
    const out: { id: string; index: number; title: string; text: string }[] = [];
    for (let i = 0; i < book.chapterCount; i++) {
      const ch = await getTextChapter(owner, book.id, i);
      if (!ch) continue;
      out.push({ id: ch.id, index: i, title: ch.title || `${book.title} ${i + 1}`, text: ch.targetText });
    }
    return out;
  }
  function bookLanguage(book: TextBookMeta): string { return book.targetLanguage || 'und'; }

  async function handlePreview() {
    if (!leftBook || !rightBook) { setError(t('请先选择左右两个本地版本。', 'Select two local editions first.')); return; }
    setBusy(true); setError(''); setNotice('');
    try {
      const [lCh, rCh] = await Promise.all([loadChapters(leftBook), loadChapters(rightBook)]);
      setLeftChapters(lCh); setRightChapters(rCh);
      const lBuilt = buildEditionStructure({ editionId: 'preview-l', bookId: leftBook.id, language: bookLanguage(leftBook), chapters: lCh });
      const rBuilt = buildEditionStructure({ editionId: 'preview-r', bookId: rightBook.id, language: bookLanguage(rightBook), chapters: rCh });
      setLeftBuilt(lBuilt); setRightBuilt(rBuilt);
      setLeftSummary(summarizeEditionStructure(lBuilt, { tocCount: leftBook.epubToc?.length ?? 0 }));
      setRightSummary(summarizeEditionStructure(rBuilt, { tocCount: rightBook.epubToc?.length ?? 0 }));
      setNotice(t('结构预览完成（本地解析，未上传任何正文）。可检查章节冲突后开始自动分析。', 'Structure preview complete (local only, no text uploaded). Review chapter conflicts then start auto analysis.'));
      const wId = pairWorkId(leftBook.id, rightBook.id);
      await ensureAlignmentWork(owner, wId, undefined, Date.now());
      const mkEdition = (book: TextBookMeta, role: 'original' | 'translation'): AlignmentEdition => ({
        schemaVersion: 1, id: editionId(book.id, role), workId: wId, bookId: book.id, label: `${book.title} (${role})`,
        language: bookLanguage(book), role, sourceRevision: book.revision,
        ...(book.structureIdentity !== undefined ? { structureIdentity: book.structureIdentity } : {}),
        createdAt: Date.now(), updatedAt: Date.now(),
      });
      await saveAlignmentEdition(owner, mkEdition(leftBook, leftRole));
      await saveAlignmentEdition(owner, mkEdition(rightBook, rightRole));
    } catch (e) { setError(String(e instanceof Error ? e.message : e)); }
    finally { setBusy(false); }
  }

  async function ensureEditionsAndWork() {
    if (!leftBook || !rightBook) throw Error('BOOKS_REQUIRED');
    const wId = pairWorkId(leftBook.id, rightBook.id);
    await ensureAlignmentWork(owner, wId, undefined, Date.now());
    const mk = (book: TextBookMeta, role: 'original' | 'translation'): AlignmentEdition => ({
      schemaVersion: 1, id: editionId(book.id, role), workId: wId, bookId: book.id, label: `${book.title} (${role})`,
      language: bookLanguage(book), role, sourceRevision: book.revision,
      ...(book.structureIdentity !== undefined ? { structureIdentity: book.structureIdentity } : {}),
      createdAt: Date.now(), updatedAt: Date.now(),
    });
    await saveAlignmentEdition(owner, mk(leftBook, leftRole));
    await saveAlignmentEdition(owner, mk(rightBook, rightRole));
    return { wId, lEd: editionId(leftBook.id, leftRole), rEd: editionId(rightBook.id, rightRole) };
  }
  async function structuresForRun(): Promise<{ lCh: typeof leftChapters; rCh: typeof rightChapters; lBuilt: BuiltEdition; rBuilt: BuiltEdition }> {
    if (!leftBook || !rightBook) throw Error('BOOKS_REQUIRED');
    let lCh = leftChapters, rCh = rightChapters;
    if (!lCh.length) { lCh = await loadChapters(leftBook); setLeftChapters(lCh); }
    if (!rCh.length) { rCh = await loadChapters(rightBook); setRightChapters(rCh); }
    const lBuilt = buildEditionStructure({ editionId: editionId(leftBook.id, leftRole), bookId: leftBook.id, language: bookLanguage(leftBook), chapters: lCh });
    const rBuilt = buildEditionStructure({ editionId: editionId(rightBook.id, rightRole), bookId: rightBook.id, language: bookLanguage(rightBook), chapters: rCh });
    setLeftBuilt(lBuilt); setRightBuilt(rBuilt);
    if (!leftSummary) setLeftSummary(summarizeEditionStructure(lBuilt));
    if (!rightSummary) setRightSummary(summarizeEditionStructure(rBuilt));
    return { lCh, rCh, lBuilt, rBuilt };
  }
  function existingManualFor(lBuilt: BuiltEdition, rBuilt: BuiltEdition): { manual: Record<string, { leftIndex: number; rightIndex: number; leftAnchorId?: string; rightAnchorId?: string }[]>; protectedGroups: Record<string, { leftAnchorIds: readonly string[]; rightAnchorIds: readonly string[]; id?: string }[]> } {
    const manual: Record<string, { leftIndex: number; rightIndex: number; leftAnchorId?: string; rightAnchorId?: string }[]> = {};
    const protectedGroups: Record<string, { leftAnchorIds: readonly string[]; rightAnchorIds: readonly string[]; id?: string }[]> = {};
    if (!revision) return { manual, protectedGroups };
    for (const g of revision.groups) {
      if (!g.userConfirmed && !g.protected) continue;
      const lc = lBuilt.chapters.find((c) => c.id === g.left[0]?.chapterId);
      const rc = rBuilt.chapters.find((c) => c.id === g.right[0]?.chapterId);
      if (!lc || !rc) continue;
      if (g.left.length === 1 && g.right.length === 1 && g.left[0]!.chapterId === lc.id && g.right[0]!.chapterId === rc.id) {
        const list = manual[lc.id] ?? (manual[lc.id] = []);
        list.push({ leftIndex: g.left[0]!.sentenceIndex, rightIndex: g.right[0]!.sentenceIndex, leftAnchorId: g.left[0]!.id, rightAnchorId: g.right[0]!.id });
      }
      const pg = protectedGroups[lc.id] ?? (protectedGroups[lc.id] = []);
      pg.push({ leftAnchorIds: g.left.map((a) => a.id), rightAnchorIds: g.right.map((a) => a.id), id: g.id });
    }
    return { manual, protectedGroups };
  }

  async function startOrResumeAlignment(opts: Readonly<{ resume?: boolean; cancel?: boolean }> = {}) {
    if (opts.cancel) {
      taskControl.current.cancel = true; taskControl.current.pause = false;
      if (task) await saveAlignmentTask(owner, { ...task, state: 'cancelled', updatedAt: Date.now() });
      setNotice(t('对齐任务已取消；已保存的对齐版本不受影响。', 'Alignment task cancelled; saved revision unaffected.'));
      return;
    }
    if (opts.resume) {
      taskControl.current.pause = false; taskControl.current.cancel = false;
      if (task && task.state === 'paused') {
        const next: AlignmentTask = { ...task, state: 'processing' as const, updatedAt: Date.now() };
        setTask(next); await saveAlignmentTask(owner, next);
        await runAnalysisTask(next, true);
      }
      return;
    }
    if (busy || taskControl.current.active) return;
    if (!leftBook || !rightBook) { setError(t('请先选择两个版本。', 'Select two editions first.')); return; }
    if (leftBook.id === rightBook.id) { setError(t('左右版本必须是两本不同的本地书籍。', 'Choose two distinct local books.')); return; }
    setBusy(true); setError(''); setNotice(''); setLocalRangesNote('');
    try {
      const { lBuilt } = await structuresForRun();
      const { wId } = await ensureEditionsAndWork();
      const tId = `altask-${crypto.randomUUID()}`;
      const newTask: AlignmentTask = {
        schemaVersion: 1, id: tId, workId: wId, leftEditionId: editionId(leftBook.id, leftRole), rightEditionId: editionId(rightBook.id, rightRole),
        kind: 'full', state: 'processing', totalUnits: Math.max(1, lBuilt.chapters.length), completedUnits: 0,
        windowStart: 0, windowEnd: Math.min(4, lBuilt.chapters.length), revision: 1, createdAt: Date.now(), updatedAt: Date.now(),
      };
      partialRef.current = undefined;
      setTask(newTask); await saveAlignmentTask(owner, newTask);
      await runAnalysisTask(newTask, false);
    } catch (e) { setError(String(e instanceof Error ? e.message : e)); }
    finally { setBusy(false); }
  }

  async function runAnalysisTask(startTask: AlignmentTask, resuming: boolean) {
    taskControl.current = { pause: false, cancel: false, active: true };
    setBusy(true);
    try {
      const { lBuilt, rBuilt } = await structuresForRun();
      if (!resuming || !partialRef.current) {
        const chapterRes = alignChapterStructures(lBuilt, rBuilt, {});
        const stripAnchor = (a: SemanticAnchor & { text?: string; chapterTitle?: string; paragraphKey?: string }): SemanticAnchor => {
          const { text: _t, chapterTitle: _ct, paragraphKey: _pk, ...rest } = a; void _t; void _ct; void _pk; return rest;
        };
        partialRef.current = {
          pairs: chapterRes, groups: [],
          unmatchedL: chapterRes.unmatchedLeftChapters.flatMap((c) => c.anchors).map(stripAnchor),
          unmatchedR: chapterRes.unmatchedRightChapters.flatMap((c) => c.anchors).map(stripAnchor),
        };
        if (resuming) {
          const restarted: AlignmentTask = { ...startTask, completedUnits: 0, windowStart: 0, windowEnd: Math.min(4, chapterRes.pairs.length), revision: startTask.revision + 1, updatedAt: Date.now() };
          setTask(restarted); await saveAlignmentTask(owner, restarted);
          startTask = restarted;
        }
      }
      const partial = partialRef.current!;
      const existing = existingManualFor(lBuilt, rBuilt);
      let currentTask = startTask;
      for (let pi = currentTask.completedUnits; pi < partial.pairs.pairs.length; pi++) {
        if (taskControl.current.cancel) {
          const cancelled: AlignmentTask = { ...currentTask, state: 'cancelled' as const, updatedAt: Date.now() };
          setTask(cancelled); await saveAlignmentTask(owner, cancelled);
          setProgress(t('已取消', 'Cancelled')); return;
        }
        if (taskControl.current.pause) {
          const paused: AlignmentTask = { ...currentTask, state: 'paused' as const, updatedAt: Date.now() };
          setTask(paused); await saveAlignmentTask(owner, paused);
          setProgress(t('已暂停；可继续恢复', 'Paused; resume to continue')); return;
        }
        const pair = partial.pairs.pairs[pi]!;
        const lc = pair.leftChapter, rc = pair.rightChapter;
        const manual = existing.manual[lc.id]; const protectedGroups = existing.protectedGroups[lc.id];
        const res = alignChapterSentences(lc, rc, {
          ...(manual?.length ? { manualAnchors: manual } : {}),
          ...(protectedGroups?.length ? { protectedGroups } : {}),
          now: Date.now(),
        });
        partial.groups.push(...(res.groups as unknown as AlignmentGroup[]));
        partial.unmatchedL.push(...res.unmatchedLeft);
        partial.unmatchedR.push(...res.unmatchedRight);
        currentTask = { ...currentTask, completedUnits: pi + 1, windowStart: pi + 1, windowEnd: Math.min(partial.pairs.pairs.length, pi + 4), revision: currentTask.revision + 1, updatedAt: Date.now() };
        setTask(currentTask);
        if ((pi + 1) % 2 === 0 || pi + 1 === partial.pairs.pairs.length) await saveAlignmentTask(owner, currentTask);
        setProgress(t(`正在对齐 ${pi + 1}/${partial.pairs.pairs.length} 对齐章节（已生成 ${partial.groups.length} 组候选；本地算法）`, `Aligning ${pi + 1}/${partial.pairs.pairs.length} matched chapters (${partial.groups.length} candidate groups; local only)`));
        await new Promise((r) => setTimeout(r, 0));
      }
      const chapters = partial.pairs.pairs.map((p) => {
        const lc = p.leftChapter, rc = p.rightChapter;
        const gr = partial.groups.filter((g) => g.left[0]?.chapterId === lc.id && g.right[0]?.chapterId === rc.id);
        const unmatchedLeft = partial.unmatchedL.filter((a) => a.chapterId === lc.id).length;
        const unmatchedRight = partial.unmatchedR.filter((a) => a.chapterId === rc.id).length;
        return {
          id: 'ac-' + lc.id + '-' + rc.id, leftChapterId: lc.id, leftChapterIndex: lc.index, rightChapterId: rc.id, rightChapterIndex: rc.index,
          state: p.state, score: p.score, evidence: p.evidence,
          ...(p.orderDelta !== undefined ? { orderDelta: p.orderDelta } : {}), ...(p.orderAnomaly ? { orderAnomaly: true } : {}),
          sentenceGroups: gr.length, unmatchedLeft, unmatchedRight,
        };
      });
      const engine: AlignmentEngineOutput = {
        algorithmVersion: 'local-align-l3-v1', leftEditionId: startTask.leftEditionId, rightEditionId: startTask.rightEditionId,
        leftSourceRevision: leftBook!.revision, rightSourceRevision: rightBook!.revision,
        chapters, groups: partial.groups as unknown as AlignmentEngineOutput['groups'],
        unmatchedLeftAnchors: partial.unmatchedL, unmatchedRightAnchors: partial.unmatchedR,
        warnings: partial.pairs.warnings.slice(),
        stats: {
          leftChapters: lBuilt.chapters.length, rightChapters: rBuilt.chapters.length, matchedChapters: partial.pairs.pairs.length,
          leftSentences: lBuilt.anchors.length, rightSentences: rBuilt.anchors.length, groups: partial.groups.length,
          confirmedGroups: partial.groups.filter((g) => g.userConfirmed).length,
          needsReviewGroups: partial.groups.filter((g) => g.state === 'needs_review').length,
          inferredGroups: partial.groups.filter((g) => g.state === 'inferred').length,
          unmatchedLeft: partial.unmatchedL.length, unmatchedRight: partial.unmatchedR.length,
        },
      };
      const existingRev = revision && !sourceStale ? revision : await getCurrentAlignmentRevision(owner, startTask.workId, startTask.leftEditionId, startTask.rightEditionId);
      const created = await createAlignmentRevisionFromEngine(owner, {
        id: `alrev-${crypto.randomUUID()}`, workId: startTask.workId,
        leftEditionId: startTask.leftEditionId, rightEditionId: startTask.rightEditionId,
        leftSourceRevision: leftBook!.revision, rightSourceRevision: rightBook!.revision,
        engine, now: Date.now(), ...(existingRev ? { expectedRevision: existingRev.revision } : {}),
      });
      if (!created.ok) { setError(created.error.code); return; }
      const finalTask: AlignmentTask = { ...currentTask, state: 'complete' as const, resultRevisionId: created.value.id, updatedAt: Date.now() };
      setTask(finalTask); await saveAlignmentTask(owner, finalTask);
      setRevision(created.value); setSourceStale(false); setSelectedGroupIds([]); setPage(0);
      setNotice(t(`本地对齐完成：${partial.pairs.pairs.length} 对章节，${created.value.groups.length} 组候选（${created.value.stats?.confirmedGroups ?? 0} 组确认）。自动结果仅作候选，未自动标记为已验证。`, `Local alignment complete: ${partial.pairs.pairs.length} chapter pairs, ${created.value.groups.length} candidate groups (${created.value.stats?.confirmedGroups ?? 0} confirmed). Automatic results are candidates only, never auto-verified.`));
      setProgress('');
    } catch (e) { setError(String(e instanceof Error ? e.message : e)); }
    finally { taskControl.current.active = false; setBusy(false); }
  }
  async function runLocalRecompute() {
    if (!revision || !leftBook || !rightBook) return;
    setBusy(true); setError(''); setNotice(''); setLocalRangesNote('');
    try {
      const { lBuilt, rBuilt } = await structuresForRun();
      const leftTextMap = new Map(leftChapters.map((c) => [c.id, c.text]));
      const rightTextMap = new Map(rightChapters.map((c) => [c.id, c.text]));
      // Preserve existing groups outside recompute and recompute only chapter pairs present in revision.
      const existingManual = existingManualFor(lBuilt, rBuilt);
      const nextGroups: AlignmentGroup[] = [];
      const ranges = [];
      for (const chap of revision.chapters) {
        const lc = lBuilt.chapters.find((c) => c.id === chap.leftChapterId);
        const rc = chap.rightChapterId ? rBuilt.chapters.find((c) => c.id === chap.rightChapterId) : undefined;
        if (!lc || !rc) continue;
        const res = alignChapterSentences(lc, rc, {
          ...(existingManual.manual[lc.id]?.length ? { manualAnchors: existingManual.manual[lc.id]! } : {}),
          ...(existingManual.protectedGroups[lc.id]?.length ? { protectedGroups: existingManual.protectedGroups[lc.id]! } : {}),
          now: Date.now(),
        });
        const existingConfirmed = revision.groups.filter((g) => g.userConfirmed && g.left.some((a) => a.chapterId === lc.id) && g.right.every((a) => a.chapterId === rc.id));
        const matched = res.groups.map((g) => {
          const asGroup = g as unknown as AlignmentGroup;
          const old = existingConfirmed.find((eg) => eg.id === asGroup.id);
          return old ?? asGroup;
        });
        for (const eg of existingConfirmed) if (!matched.some((g) => g.id === eg.id)) matched.push({ ...eg, protected: true });
        nextGroups.push(...matched);
        ranges.push(...res.localRanges);
      }
      // keep chapters/groups from chapters not in revision? preserved via revision.chapters loop; unmatched anchors recomputed approx.
      const updated: AlignmentRevision = {
        ...revision, groups: nextGroups, localRanges: ranges, updatedAt: Date.now(),
        leftSourceRevision: leftBook.revision, rightSourceRevision: rightBook.revision,
        ...(revision.stats ? { stats: { ...revision.stats, groups: nextGroups.length, confirmedGroups: nextGroups.filter((g) => g.userConfirmed).length, needsReviewGroups: nextGroups.filter((g) => g.state === 'needs_review').length, inferredGroups: nextGroups.filter((g) => g.state === 'inferred').length } } : {}),
      };
      const clean = (() => { const { staleReason: _s, ...rest } = updated; void _s; return rest; })();
      const { saveAlignmentRevision } = await import('./alignment-store.ts');
      const saved = await saveAlignmentRevision(owner, { ...clean, id: `alrev-${crypto.randomUUID()}` } as AlignmentRevision, { expectedRevision: revision.revision });
      if (!saved.ok) { setError(saved.error.code); return; }
      setRevision(saved.value); setSourceStale(false);
      setLocalRangesNote(t(`局部重新计算完成：${ranges.length} 个句子窗口，${ranges.reduce((n, r) => n + (r.leftSentenceEnd - r.leftSentenceStart) + (r.rightSentenceEnd - r.rightSentenceStart), 0)} 句参与；已确认组保持保护。`, `Local recompute complete: ${ranges.length} sentence windows, ${ranges.reduce((n, r) => n + (r.leftSentenceEnd - r.leftSentenceStart) + (r.rightSentenceEnd - r.rightSentenceStart), 0)} sentences touched; confirmed groups preserved.`));
      void leftTextMap; void rightTextMap;
    } catch (e) { setError(String(e instanceof Error ? e.message : e)); }
    finally { setBusy(false); }
  }

  async function applyMutation(fn: (rev: AlignmentRevision) => Promise<Result<AlignmentRevision>> | Result<AlignmentRevision>) {
    if (!revision) return;
    setError(''); setNotice('');
    const res = await fn(revision);
    if (!res.ok) { setError(res.error.code); return; }
    setRevision(res.value);
    setNotice(t('已保存新的对齐版本。', 'Saved new alignment revision.'));
  }
  async function handleConfirmSelected() {
    if (!revision || !selectedGroupIds.length) return;
    const impact = revision.groups.filter((g) => selectedGroupIds.includes(g.id));
    const risk = t(`确认范围：${impact.length} 组，左 ${impact.reduce((n, g) => n + g.left.length, 0)} 句 / 右 ${impact.reduce((n, g) => n + g.right.length, 0)} 句。仅将所选组标记为可信，不确认全书。`, `Confirm range: ${impact.length} groups, ${impact.reduce((n, g) => n + g.left.length, 0)} left / ${impact.reduce((n, g) => n + g.right.length, 0)} right sentences. Only selected groups become trusted; whole book is not confirmed.`);
    await applyMutation((rev) => confirmAlignmentGroups(owner, rev.id, selectedGroupIds, rev.revision, Date.now()));
    setNotice(risk + ' ' + t('已确认并保护。', 'Confirmed and protected.'));
    setSelectedGroupIds([]);
  }
  async function handleLinkPicked() {
    if (!revision || (!pickedLeft.length && !pickedRight.length)) return;
    await applyMutation((rev) => linkAlignmentAnchors(owner, rev.id, pickedLeft, pickedRight, rev.revision, Date.now(), { confirm: true }));
    setPickedLeft([]); setPickedRight([]);
    setNotice(t('已按所选左右片段建立人工关联（用户确认，受保护）。', 'Manual relation created from selected left/right anchors (user confirmed, protected).'));
  }
  async function handleUnlink(groupId: string) {
    if (!revision) return;
    await applyMutation((rev) => unlinkAlignmentGroup(owner, rev.id, groupId, rev.revision, Date.now()));
    setSelectedGroupIds([]);
  }
  async function handleMergeSelected() {
    if (!revision || selectedGroupIds.length < 2) return;
    await applyMutation((rev) => mergeAlignmentGroups(owner, rev.id, selectedGroupIds, rev.revision, Date.now()));
    setSelectedGroupIds([]); setNotice(t('已合并所选组（人工关联；非确认组需再次确认）。', 'Merged selected groups (manual; unconfirmed unless all were confirmed).'));
  }
  async function handleSplitSelected(groupId: string) {
    if (!revision) return;
    const g = revision.groups.find((x) => x.id === groupId);
    if (!g) return;
    const ls = Math.max(1, Math.floor(g.left.length / 2));
    const rs = Math.max(1, Math.floor(g.right.length / 2));
    if ((ls >= g.left.length && rs >= g.right.length) || (!g.left.length && !g.right.length)) { setError(t('该组不可拆分', 'Group cannot be split')); return; }
    await applyMutation((rev) => splitAlignmentGroup(owner, rev.id, groupId, Math.min(ls, g.left.length), Math.min(rs, g.right.length), rev.revision, Date.now()));
    setSelectedGroupIds([]); setNotice(t('已拆分所选组并保存。', 'Split group and saved.'));
  }
  async function handleUndo() {
    if (!revision) return;
    await applyMutation((rev) => undoAlignmentEdit(owner, rev.id, rev.revision, Date.now()));
    setNotice(t('已撤销上一步对齐编辑并恢复。', 'Undid last alignment edit.'));
  }
  async function linkChapterPair(leftChapter: BuiltChapter) {
    if (!revision || !leftBook || !rightBook) return;
    const target = rightBuilt?.chapters.find((c) => c.id === rightChapterPick);
    if (!target) return;
    const n = Math.min(leftChapter.anchors.length, target.anchors.length);
    let rev = revision;
    for (let i = 0; i < n; i++) {
      const res = await linkAlignmentAnchors(owner, rev.id, [leftChapter.anchors[i]!.id], [target.anchors[i]!.id], rev.revision, Date.now(), { confirm: true });
      if (!res.ok) { setError(res.error.code); return; }
      rev = res.value;
    }
    setRevision(rev); setNotice(t(`已将左侧章节 ${leftChapter.title} 与右侧章节手动关联（${n} 组）。`, `Manually linked left chapter with ${n} right sentences.`));
  }
  const [rightChapterPick, setRightChapterPick] = useState('');
  const leftTextByChapter = useMemo(() => new Map(leftChapters.map((c) => [c.id, c.text])), [leftChapters]);
  const rightTextByChapter = useMemo(() => new Map(rightChapters.map((c) => [c.id, c.text])), [rightChapters]);
  const filteredGroups = useMemo(() => {
    if (!revision) return [];
    return [...revision.groups].filter((g) => filter === 'all' || g.state === filter).sort((a, b) => (a.left[0]?.ordinal ?? a.right[0]?.ordinal ?? 0) - (b.left[0]?.ordinal ?? b.right[0]?.ordinal ?? 0));
  }, [revision, filter]);
  const totalPages = Math.max(1, Math.ceil(filteredGroups.length / pageSize));
  const safePage = Math.min(page, totalPages - 1);
  const pageGroups = filteredGroups.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const filteredUnmatchedLeft = useMemo(() => (revision?.unmatchedLeftAnchors ?? []).filter(() => filter === 'all' || filter === 'unmatched' || filter === 'needs_review'), [revision, filter]);
  const filteredUnmatchedRight = useMemo(() => (revision?.unmatchedRightAnchors ?? []).filter(() => filter === 'all' || filter === 'unmatched' || filter === 'needs_review'), [revision, filter]);
  function nextNeedsReview() {
    if (!revision) return;
    const idx = filteredGroups.findIndex((g) => g.state === 'needs_review' || g.state === 'inferred');
    if (idx < 0) return;
    setFilter('needs_review'); setPage(Math.floor(idx / pageSize)); setSelectedGroupIds([filteredGroups[idx]!.id]);
    setNotice(t('已跳转到下一个待复核区域。', 'Jumped to next review area.'));
  }
  function handleScroll(which: 'left' | 'right') {
    if (!syncScroll) return;
    const from = which === 'left' ? leftScrollRef.current : rightScrollRef.current;
    const to = which === 'left' ? rightScrollRef.current : leftScrollRef.current;
    if (from && to) to.scrollTop = from.scrollTop;
  }

  return (
    <section className="alw" aria-label={t('跨语言版本对齐工作区', 'Cross-language edition alignment workspace')}>
      <header className="alwHeader">
        <div>
          <span className="alwKicker">{t('本地确定性对齐 · 不修改原始 EPUB · 不复制整本正文 · 自动结果仅为候选', 'Local deterministic alignment · original EPUB untouched · no full-text duplication · automatic candidates only')}</span>
          <h2>{t('跨语言版本对齐', 'Cross-language edition alignment')}</h2>
        </div>
        {onClose && <button type="button" aria-label="Close alignment workspace" onClick={onClose}>{t('关闭', 'Close')}</button>}
      </header>
      {error && <p role="alert" className="alwError">{error}</p>}
      {notice && <p role="status" className="alwNote">{notice}</p>}
      {sourceStale && <p role="alert" className="alwWarn">{t('源版本已变化：当前对齐已过期，需检查或局部重新计算。', 'Source changed: alignment is stale; review or locally recompute.')}</p>}
      {localRangesNote && <p className="alwNote">{localRangesNote}</p>}

      <section className="alwPanel" aria-label="Edition selection and structure preview">
        <h3>{t('1 · 选择已有本地版本并预览结构', '1 · Choose existing local editions & preview structure')}</h3>
        <div className="alwFields">
          <label>{t('左侧书籍', 'Left book')}
            <select aria-label="Left edition book" value={leftBookId} onChange={(e) => setLeftBookId(e.target.value)}>
              {books.map((b) => <option key={b.id} value={b.id}>{b.title} · {b.targetLanguage} · r{b.revision}</option>)}
            </select>
          </label>
          <label>{t('左侧角色', 'Left role')}
            <select aria-label="Left edition role" value={leftRole} onChange={(e) => setLeftRole(e.target.value as 'original' | 'translation')}>
              <option value="original">{t('原著/原稿', 'Original')}</option><option value="translation">{t('译本', 'Translation')}</option>
            </select>
          </label>
          <label>{t('右侧书籍', 'Right book')}
            <select aria-label="Right edition book" value={rightBookId} onChange={(e) => setRightBookId(e.target.value)}>
              {books.map((b) => <option key={b.id} value={b.id}>{b.title} · {b.targetLanguage} · r{b.revision}</option>)}
            </select>
          </label>
          <label>{t('右侧角色', 'Right role')}
            <select aria-label="Right edition role" value={rightRole} onChange={(e) => setRightRole(e.target.value as 'translation' | 'original')}>
              <option value="translation">{t('译本', 'Translation')}</option><option value="original">{t('原著/原稿', 'Original')}</option>
            </select>
          </label>
        </div>
        <div className="alwActions">
          <button type="button" aria-label="Preview edition structures" disabled={busy || !leftBook || !rightBook} onClick={() => void handlePreview()}>{t('预览两侧结构', 'Preview structures')}</button>
          <button type="button" className="alwPrimary" aria-label="Run local cross-language alignment" disabled={busy || !leftBook || !rightBook || task?.state === 'paused'} onClick={() => void startOrResumeAlignment()}>{t('自动分析章节关系并对齐', 'Analyze chapters & align')}</button>
          <button type="button" aria-label="Pause alignment task" disabled={!busy || !task} onClick={() => { taskControl.current.pause = true; }}>{t('暂停', 'Pause')}</button>
          <button type="button" aria-label="Resume alignment task" disabled={busy || task?.state !== 'paused'} onClick={() => void startOrResumeAlignment({ resume: true })}>{t('继续', 'Resume')}</button>
          <button type="button" aria-label="Cancel alignment task" disabled={!busy && !task} onClick={() => void startOrResumeAlignment({ cancel: true })}>{t('取消', 'Cancel')}</button>
          <button type="button" aria-label="Locally recompute alignment" disabled={busy || !revision} onClick={() => void runLocalRecompute()}>{t('局部重新计算（保留已确认）', 'Local recompute (keep confirmed)')}</button>
        </div>
        {task && <p className="alwTask" role="status">{t('对齐任务：', 'Alignment task: ')}{task.state} · {task.completedUnits}/{task.totalUnits} · {progress}</p>}
        {leftSummary && rightSummary && (
          <div className="alwSummaries">
            <div><strong>{t('左侧：', 'Left: ')}</strong>{leftSummary.chapterCount} {t('章', 'ch')} · {leftSummary.paragraphCount} {t('段', 'par')} · {leftSummary.sentenceCount} {t('句', 'sent')} · {leftSummary.nonWhitespaceChars} {t('非空字符', 'non-space chars')} · {leftSummary.cjkChars} CJK / {leftSummary.latinWords} Latin words · {t('疑似前置', 'front matter')} {leftSummary.suspiciousFrontMatterChapters} · {t('后置/注释/附录', 'back/notes/appendix')} {leftSummary.suspiciousBackMatterChapters}</div>
            <div><strong>{t('右侧：', 'Right: ')}</strong>{rightSummary.chapterCount} {t('章', 'ch')} · {rightSummary.paragraphCount} {t('段', 'par')} · {rightSummary.sentenceCount} {t('句', 'sent')} · {rightSummary.nonWhitespaceChars} {t('非空字符', 'non-space chars')} · {rightSummary.cjkChars} CJK / {rightSummary.latinWords} Latin words · {t('疑似前置', 'front matter')} {rightSummary.suspiciousFrontMatterChapters} · {t('后置/注释/附录', 'back/notes/appendix')} {rightSummary.suspiciousBackMatterChapters}</div>
          </div>
        )}
        {leftBuilt && rightBuilt && (
          <div className="alwChapterBuilder">
            <div>
              <h4>{t('左侧章节树', 'Left chapter tree')}</h4>
              <ul className="alwChapterList" aria-label="Left chapter tree">
                {leftBuilt.chapters.map((c) => <li key={c.id}><span>{c.index + 1}. {c.title || t('未命名', 'Untitled')}</span><small> {c.marker.kind}{c.marker.number !== undefined ? ` #${c.marker.number}` : ''} · {c.anchors.length} {t('句', 'sent')}</small></li>)}
              </ul>
            </div>
            <div>
              <h4>{t('右侧章节树', 'Right chapter tree')}</h4>
              <ul className="alwChapterList" aria-label="Right chapter tree">
                {rightBuilt.chapters.map((c) => <li key={c.id}><span>{c.index + 1}. {c.title || t('未命名', 'Untitled')}</span><small> {c.marker.kind}{c.marker.number !== undefined ? ` #${c.marker.number}` : ''} · {c.anchors.length} {t('句', 'sent')}</small></li>)}
              </ul>
            </div>
          </div>
        )}
      </section>

      {revision && (
        <section className="alwPanel" aria-label="Alignment review workspace">
          <h3>{t('2 · 双语对照与人工审校', '2 · Bilingual review')}</h3>
          {revision.staleReason && <p className="alwWarn">{t('对齐版本已过期：', 'Stale revision: ')}{revision.staleReason}</p>}
          <p className="alwStats" role="status">
            {t('章节对', 'Chapter pairs')} {revision.chapters.length} · {t('候选组', 'groups')} {revision.groups.length} · {t('待复核', 'needs review')} {revision.stats?.needsReviewGroups ?? 0} · {t('推断', 'inferred')} {revision.stats?.inferredGroups ?? 0} · {t('已确认', 'confirmed')} {revision.stats?.confirmedGroups ?? 0} · {t('未匹配左/右', 'unmatched L/R')} {revision.unmatchedLeftAnchors.length}/{revision.unmatchedRightAnchors.length} · {t('算法版本', 'algorithm')} {revision.algorithmVersion}
          </p>
          {(revision.warnings?.length ?? 0) > 0 && <p className="alwWarn">{t('警告：', 'Warnings: ')}{revision.warnings!.join(' · ')}</p>}
          {revision.chapters.some((c) => c.orderAnomaly || c.orderDelta) && (
            <div className="alwOrderWarn" aria-label="Chapter order difference warning">
              {t('章节次序差异提示：', 'Chapter order difference: ')}
              {revision.chapters.filter((c) => c.orderAnomaly || c.orderDelta).map((c) => `${leftBuilt?.chapters.find((x) => x.id === c.leftChapterId)?.title ?? c.leftChapterId} ↔ ${rightBuilt?.chapters.find((x) => x.id === c.rightChapterId)?.title ?? c.rightChapterId} (Δ${c.orderDelta ?? 0})`).join('; ')}
            </div>
          )}
          <div className="alwToolbar">
            <label>{t('筛选状态', 'Filter state')}
              <select aria-label="Alignment state filter" value={filter} onChange={(e) => { setFilter(e.target.value as typeof filter); setPage(0); }}>
                <option value="all">{t('全部', 'All')}</option>
                <option value="needs_review">{t('待复核', 'Needs review')}</option>
                <option value="inferred">{t('推断候选', 'Inferred')}</option>
                <option value="user_confirmed">{t('用户确认', 'User confirmed')}</option>
                <option value="unmatched">{t('未匹配', 'Unmatched')}</option>
              </select>
            </label>
            <label>{t('视图', 'View')}
              <select aria-label="Alignment display mode" value={viewMode} onChange={(e) => setViewMode(e.target.value as 'sentence' | 'paragraph')}>
                <option value="sentence">{t('句子', 'Sentence')}</option><option value="paragraph">{t('段落', 'Paragraph')}</option>
              </select>
            </label>
            <label className="alwCheck"><input type="checkbox" aria-label="Sync scroll alignment columns" checked={syncScroll} onChange={(e) => setSyncScroll(e.target.checked)} />{t('同步滚动', 'Sync scroll')}</label>
            <button type="button" aria-label="Next review area" onClick={nextNeedsReview}>{t('下一个待复核区域', 'Next review')}</button>
            <button type="button" aria-label="Confirm selected alignment groups" disabled={!selectedGroupIds.length || busy} onClick={() => void handleConfirmSelected()}>{t('确认所选组', 'Confirm selected')}{selectedGroupIds.length ? ` (${selectedGroupIds.length})` : ''}</button>
            <button type="button" aria-label="Undo alignment edit" disabled={!revision.undoStack?.length || busy} onClick={() => void handleUndo()}>{t('撤销/恢复', 'Undo / restore')}</button>
          </div>
          <div className="alwToolbar">
            <button type="button" aria-label="Link selected anchors" disabled={(!pickedLeft.length && !pickedRight.length) || busy} onClick={() => void handleLinkPicked()}>{t('关联所选左右片段', 'Link selected left/right')}{pickedLeft.length || pickedRight.length ? ` (${pickedLeft.length}/${pickedRight.length})` : ''}</button>
            <button type="button" aria-label="Merge selected alignment groups" disabled={selectedGroupIds.length < 2 || busy} onClick={() => void handleMergeSelected()}>{t('合并所选组', 'Merge selected')}</button>
            <button type="button" aria-label="Split selected alignment group" disabled={selectedGroupIds.length !== 1 || busy} onClick={() => { const id = selectedGroupIds[0]; if (id) void handleSplitSelected(id); }}>{t('拆分所选组', 'Split selected')}</button>
            <button type="button" aria-label="Unlink selected alignment group" disabled={selectedGroupIds.length !== 1 || busy} onClick={() => { const id = selectedGroupIds[0]; if (id) void handleUnlink(id); }}>{t('解除所选关联', 'Unlink selected')}</button>
            <label>{t('手动关联章节到右侧：', 'Link chapter to right: ')}
              <select aria-label="Manual right chapter link" value={rightChapterPick} onChange={(e) => setRightChapterPick(e.target.value)}>
                <option value="">{t('选择右侧章节', 'Choose right chapter')}</option>
                {(rightBuilt?.chapters ?? []).map((c) => <option key={c.id} value={c.id}>{c.index + 1}. {c.title}</option>)}
              </select>
            </label>
            {leftBuilt?.chapters.map((c) => (
              <button key={c.id} type="button" aria-label={`Link left chapter ${c.index + 1}`} disabled={!rightChapterPick || busy} onClick={() => void linkChapterPair(c)}>
                {t('关联左章', 'Link L')} {c.index + 1}
              </button>
            ))}
          </div>
          <div className="alwColumns">
            <div className="alwColumn" ref={leftScrollRef} onScroll={() => handleScroll('left')} aria-label="Left edition content">
              {pageGroups.map((g) => (
                <div key={'L' + g.id} className={`alwCell state-${g.state}`} data-group-id={g.id} data-state={g.state}>
                  <label className="alwCheck"><input type="checkbox" aria-label={`Select alignment group ${g.id}`} checked={selectedGroupIds.includes(g.id)} onChange={(e) => setSelectedGroupIds((prev) => e.target.checked ? [...prev, g.id] : prev.filter((x) => x !== g.id))} /><span className="alwBadge">{stateLabel(g.state, t)}</span></label>
                  {g.left.map((a) => (
                    <p key={a.id} className="alwText" data-anchor-id={a.id}>
                      <input type="checkbox" aria-label={`Pick left anchor ${a.chapterId}:${a.sentenceIndex}`} checked={pickedLeft.includes(a.id)} onChange={(e) => setPickedLeft((prev) => e.target.checked ? [...prev, a.id] : prev.filter((x) => x !== a.id))} />
                      {anchorText(a, leftTextByChapter)}
                    </p>
                  ))}
                  {!g.left.length && <p className="alwMissing">{t('（左侧无对应）', '(no left match)')}</p>}
                </div>
              ))}
              {filteredUnmatchedLeft.map((a) => (
                <div key={'UL' + a.id} className="alwCell state-unmatched" data-state="unmatched">
                  <span className="alwBadge">{stateLabel('unmatched', t)}</span>
                  <p className="alwText"><input type="checkbox" aria-label={`Pick left anchor ${a.chapterId}:${a.sentenceIndex}`} checked={pickedLeft.includes(a.id)} onChange={(e) => setPickedLeft((prev) => e.target.checked ? [...prev, a.id] : prev.filter((x) => x !== a.id))} />{anchorText(a, leftTextByChapter)}</p>
                </div>
              ))}
            </div>
            <div className="alwColumn" ref={rightScrollRef} onScroll={() => handleScroll('right')} aria-label="Right edition content">
              {pageGroups.map((g) => (
                <div key={'R' + g.id} className={`alwCell state-${g.state}`} data-group-id={g.id} data-state={g.state}>
                  <span className="alwBadge">{stateLabel(g.state, t)}</span>
                  {g.right.map((a) => (
                    <p key={a.id} className="alwText" data-anchor-id={a.id}>
                      <input type="checkbox" aria-label={`Pick right anchor ${a.chapterId}:${a.sentenceIndex}`} checked={pickedRight.includes(a.id)} onChange={(e) => setPickedRight((prev) => e.target.checked ? [...prev, a.id] : prev.filter((x) => x !== a.id))} />
                      {anchorText(a, rightTextByChapter)}
                    </p>
                  ))}
                  {!g.right.length && <p className="alwMissing">{t('（右侧无对应）', '(no right match)')}</p>}
                </div>
              ))}
              {filteredUnmatchedRight.map((a) => (
                <div key={'UR' + a.id} className="alwCell state-unmatched" data-state="unmatched">
                  <span className="alwBadge">{stateLabel('unmatched', t)}</span>
                  <p className="alwText"><input type="checkbox" aria-label={`Pick right anchor ${a.chapterId}:${a.sentenceIndex}`} checked={pickedRight.includes(a.id)} onChange={(e) => setPickedRight((prev) => e.target.checked ? [...prev, a.id] : prev.filter((x) => x !== a.id))} />{anchorText(a, rightTextByChapter)}</p>
                </div>
              ))}
            </div>
          </div>
          <div className="alwPager">
            <button type="button" aria-label="Alignment prev page" disabled={safePage <= 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>{t('上一页', 'Prev')}</button>
            <small aria-label="Alignment page info">{filteredGroups.length ? `${safePage * pageSize + 1}–${Math.min(filteredGroups.length, (safePage + 1) * pageSize)} / ${filteredGroups.length}` : '0 / 0'}</small>
            <button type="button" aria-label="Alignment next page" disabled={safePage + 1 >= totalPages} onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}>{t('下一页', 'Next')}</button>
          </div>
          <p className="alwPolicy">{t('可信边界：自动结构/长度/动态规划候选仅作参考，不自动成为已验证关系；仅 user_confirmed/verified 关系可开放细粒度双语播放；未匹配或低置信区域仅可独立阅读/单语收听，不推进统一语义进度。', 'Trust boundary: automatic structural/length/DP candidates are reference only; never auto-verified. Only user_confirmed/verified relations enable fine-grained bilingual playback; unmatched/low-confidence areas remain independently readable/single-language and never advance unified semantic progress.')}</p>
        </section>
      )}
    </section>
  );
}
