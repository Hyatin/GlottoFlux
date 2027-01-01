import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { TextImportPreview, TextEncodingChoice, ChapterDetectionMode, CleanupOptions, ChapterItem, AlignmentLink, TextImportInput } from '@glottoflux/application';
import {
  alignmentPage,
  alignmentPageForTargetOffset,
  boundedSentenceWindow,
  confirmAlignmentLinks,
  ignoreChapter,
  mergeAlignmentLinks,
  mergeChaptersOperation,
  prepareTextImport,
  recomputeImportDerived,
  relinkAlignment,
  reorderChapters,
  restoreOriginalChapter,
  searchAlignmentLinks,
  segmentWindow,
  splitAlignmentLink,
  splitChapterOperation,
  unlinkAlignment,
} from '@glottoflux/application';
import {
  deleteTextBook,
  exportTextBook,
  findDuplicateTextBook,
  getOriginalChapter,
  getReadingPosition,
  getTextBook,
  getTextChapter,
  importTextBackup,
  listTextBooks,
  saveChapterAlignments,
  saveImportedTextBook,
  saveReadingPosition,
  touchTextBook,
  updateChapterText,
  type ReadingPosition,
  type StoredChapter,
  type TextBookMeta,
} from './text-store.ts';
import './text-workspace.css';

const LazyTranslationWorkspace = lazy(() => import('./translation-workspace.tsx').then((m) => ({ default: m.TranslationWorkspace })));
const LazyAlignmentWorkspace = lazy(() => import('./alignment-workspace.tsx').then((m) => ({ default: m.AlignmentWorkspace })));
type TranslationTarget = Readonly<{
  bookId: string; title: string; sourceLanguage: string; sourceRevision: number;
  chapters: readonly Readonly<{ id: string; index: number; text: string }>[];
}>;


type T = (zh: string, en: string) => string;

const LANG_OPTIONS = [
  ['zh-Hans', '简体中文'],
  ['zh-Hant', '繁體中文'],
  ['zh', '中文'],
  ['en', 'English'],
  ['ja', '日本語'],
  ['ko', '한국어'],
  ['fr', 'Français'],
  ['de', 'Deutsch'],
  ['es', 'Español'],
] as const;

const ENCODINGS: ReadonlyArray<readonly [TextEncodingChoice, string]> = [
  ['auto', '自动检测 / Auto'],
  ['utf-8', 'UTF-8'],
  ['utf-16le', 'UTF-16 LE'],
  ['utf-16be', 'UTF-16 BE'],
  ['gb18030', 'GBK / GB18030'],
  ['big5', 'Big5'],
];

type ImportMode = 'file' | 'paste' | 'multi-txt' | 'bilingual' | 'two-files';

type PreviewState = {
  preview: TextImportPreview;
  sourceMode: ImportMode;
  fileName?: string;
};

function errLabel(code: string, t: T): string {
  const map: Record<string, [string, string]> = {
    EMPTY_FILE: ['文件为空', 'Empty file'],
    EMPTY_TEXT: ['请输入文本', 'Enter text'],
    EMPTY_CONTENT: ['没有可用内容', 'No readable content'],
    DECODE_FAILED: ['解码失败，请尝试手动选择编码', 'Decode failed; try a manual encoding'],
    QUOTA_EXCEEDED: ['本地存储空间不足，导入已回滚，未写入任何章节', 'Local storage quota exceeded; import rolled back atomically'],
    TEXT_STORAGE_ERROR: ['本地存储写入失败', 'Local storage write failed'],
    DRM_PROTECTED: ['检测到受 DRM 保护的 EPUB；本应用不绕过 DRM', 'DRM-protected EPUB detected; DRM is not bypassed'],
    CORRUPT_EPUB: ['EPUB 文件损坏或无法读取', 'Corrupt or unreadable EPUB'],
    CORRUPT_EPUB_EOCD: ['EPUB 压缩包损坏', 'Corrupt EPUB archive'],
    EPUB_UNSAFE_PATH: ['EPUB 包含不安全路径，已拒绝', 'EPUB contains an unsafe path; rejected'],
    EPUB_TOO_LARGE: ['EPUB 展开体积超过安全限制', 'EPUB expanded size exceeds the safety limit'],
    EPUB_ENTRY_TOO_LARGE: ['EPUB 单个文件超过安全限制', 'EPUB entry exceeds the safety limit'],
    EPUB_TOO_MANY_ENTRIES: ['EPUB 文件数量超过安全限制', 'EPUB entry count exceeds the safety limit'],
    EPUB_UNSUPPORTED_COMPRESSION: ['EPUB 使用了不支持的压缩方式', 'Unsupported EPUB compression'],
    LANGUAGE_REQUIRED: ['请选择目标语言与母语', 'Choose target and native languages'],
    SINGLE_EPUB_REQUIRED: ['请选择一个 EPUB 文件', 'Choose one EPUB file'],
    TWO_FILES_REQUIRED: ['请选择两份语言文件', 'Choose two language files'],
    INVALID_BACKUP: ['备份文件格式无效', 'Invalid backup file'],
    CANCELLED: ['解析已取消', 'Parsing cancelled'],
    IMPORT_FAILED: ['导入解析失败', 'Import parsing failed'],
    BOOK_NOT_FOUND: ['书籍不存在', 'Book not found'],
    VERSION_TARGET_NOT_FOUND: ['目标版本关联书籍不存在', 'Version target book not found'],
  };
  const m = map[code];
  return m ? t(m[0], m[1]) : code;
}

function capabilityLabel(_meta: TextBookMeta, t: T): string {
  return t(
    `可阅读：是 · 音频：未生成（不可播放） · 翻译/语音：未自动执行`,
    `Readable: yes · Audio: none (not playable) · Translation/speech: not auto-run`,
  );
}

function formatDate(ms: number | undefined, t: T): string {
  if (!ms) return t('尚未打开', 'Not opened yet');
  return new Date(ms).toLocaleString();
}

function readFilesFromList(list: FileList | File[]): File[] {
  return Array.from(list);
}

export function TextWorkspace({ t, owner }: { t: T; owner: string }) {
  const [view, setView] = useState<'library' | 'import' | 'reader'>('library');
  const [books, setBooks] = useState<TextBookMeta[]>([]);
  const [positions, setPositions] = useState<Record<string, ReadingPosition>>({});
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [translationTarget, setTranslationTarget] = useState<TranslationTarget>();
  const [translationLoading, setTranslationLoading] = useState(false);
  const [alignmentOpen, setAlignmentOpen] = useState(false);

  // Import state
  const [mode, setMode] = useState<ImportMode>('file');
  const [files, setFiles] = useState<File[]>([]);
  const [pasteText, setPasteText] = useState('');
  const [titleInput, setTitleInput] = useState('');
  const [authorInput, setAuthorInput] = useState('');
  const [targetLanguage, setTargetLanguage] = useState('zh-Hans');
  const [nativeLanguage, setNativeLanguage] = useState('en');
  const [bilingualOrder, setBilingualOrder] = useState<'target-first' | 'native-first'>('target-first');
  const [encoding, setEncoding] = useState<TextEncodingChoice>('auto');
  const [chapterMode, setChapterMode] = useState<ChapterDetectionMode>('auto');
  const [manualBoundariesText, setManualBoundariesText] = useState('');
  const [cleanup, setCleanup] = useState<Required<Pick<CleanupOptions, 'trimTrailingSpaces' | 'collapseBlankLines' | 'removeBlankLines' | 'removePageHeadersFooters'>> & { removeFixedLinesText: string }>({
    trimTrailingSpaces: false,
    collapseBlankLines: false,
    removeBlankLines: false,
    removePageHeadersFooters: false,
    removeFixedLinesText: '',
  });
  const [previewState, setPreviewState] = useState<PreviewState>();
  const [parsing, setParsing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [parseStage, setParseStage] = useState('');
  const [importError, setImportError] = useState('');
  const [duplicate, setDuplicate] = useState<TextBookMeta>();
  const [linkVersion, setLinkVersion] = useState(false);
  const [splitTargets, setSplitTargets] = useState<Record<number, string>>({});
  const [splitNatives, setSplitNatives] = useState<Record<number, string>>({});
  const previewSeq = useRef(0);
  const [saving, setSaving] = useState(false);
  const workerRef = useRef<Worker | null>(null);
  const workerJob = useRef(0);
  const workerCancelled = useRef(false);
  const previewRef = useRef<PreviewState | undefined>(undefined);
  previewRef.current = previewState;

  // Reader state
  const [readerBook, setReaderBook] = useState<TextBookMeta>();
  const [readerChapter, setReaderChapter] = useState<StoredChapter>();
  const [readerIndex, setReaderIndex] = useState(0);
  const [readerOffset, setReaderOffset] = useState(0);
  const [readerWindow, setReaderWindow] = useState<ReturnType<typeof segmentWindow>>();
  const [bilingualView, setBilingualView] = useState(true);
  const [editMode, setEditMode] = useState(false);
  const [editText, setEditText] = useState('');
  const [editNotice, setEditNotice] = useState('');
  const [selTarget, setSelTarget] = useState(0);
  const [selNative, setSelNative] = useState(0);
  const [alignPageOffset, setAlignPageOffset] = useState(0);
  const [alignQuery, setAlignQuery] = useState('');
  const [alignSearchOffset, setAlignSearchOffset] = useState(0);
  const [targetWinOffset, setTargetWinOffset] = useState(0);
  const [nativeWinOffset, setNativeWinOffset] = useState(0);
  const [backupError, setBackupError] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setView('library');
    setPreviewState(undefined);
    setReaderBook(undefined);
    setNotice('');
    setError('');
    void (async () => {
      const list = await listTextBooks(owner);
      const pos: Record<string, ReadingPosition> = {};
      for (const b of list) {
        const p = await getReadingPosition(owner, b.id);
        if (p) pos[b.id] = p;
      }
      if (alive) {
        setBooks(list);
        setPositions(pos);
        setLoading(false);
      }
    })();
    return () => {
      alive = false;
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, [owner]);

  async function refreshLibrary() {
    const list = await listTextBooks(owner);
    const pos: Record<string, ReadingPosition> = {};
    for (const b of list) {
      const p = await getReadingPosition(owner, b.id);
      if (p) pos[b.id] = p;
    }
    setBooks(list);
    setPositions(pos);
  }

  function buildCleanup(): CleanupOptions {
    const fixed = cleanup.removeFixedLinesText
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean);
    return {
      trimTrailingSpaces: cleanup.trimTrailingSpaces,
      collapseBlankLines: cleanup.collapseBlankLines,
      removeBlankLines: cleanup.removeBlankLines,
      removePageHeadersFooters: cleanup.removePageHeadersFooters,
      ...(fixed.length ? { removeFixedLines: fixed } : {}),
    };
  }

  function manualBoundaries(): number[] | undefined {
    if (chapterMode !== 'manual') return undefined;
    const nums = manualBoundariesText
      .split(/[,，\s]+/)
      .map((x) => Number(x.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0)
      .map((n) => Math.floor(n));
    return nums.length ? nums : undefined;
  }

  function terminateWorker() {
    workerCancelled.current = true;
    workerJob.current++;
    workerRef.current?.terminate();
    workerRef.current = null;
    setParsing(false);
  }

  async function runParse(overrides: Partial<{ files: File[]; mode: ImportMode; encoding: TextEncodingChoice }> = {}) {
    const m = overrides.mode ?? mode;
    const fs = overrides.files ?? files;
    const enc = overrides.encoding ?? encoding;
    const activePreview = previewRef.current;
    setImportError('');
    setDuplicate(undefined);
    setLinkVersion(false);
    if (m !== 'paste' && m !== 'bilingual' && fs.length === 0) {
      setImportError(t('请先选择文件', 'Choose files first'));
      return;
    }
    if (m === 'two-files' && fs.length !== 2) {
      setImportError(t('请选择恰好两份语言文件', 'Choose exactly two language files'));
      return;
    }
    const format: TextImportInput['format'] =
      m === 'file'
        ? fs.length === 1 && /\.epub$/i.test(fs[0]!.name)
          ? 'epub'
          : 'txt'
        : m === 'paste'
          ? 'paste'
          : m === 'multi-txt'
            ? 'txt'
            : m === 'bilingual'
              ? 'bilingual'
              : 'two-files';
    const cleanupOpts = buildCleanup();
    terminateWorker();
    workerCancelled.current = false;
    const job = ++workerJob.current;
    setParsing(true);
    setProgress(5);
    setParseStage(t('读取文件', 'Reading files'));
    setPreviewState(undefined);
    try {
      const buffers = await Promise.all(
        fs.map(async (f) => ({ name: f.name, buffer: await f.arrayBuffer() })),
      );
      if (workerCancelled.current || job !== workerJob.current) return;
      const mb = manualBoundaries();
      const input: Omit<TextImportInput, 'files'> = {
        format,
        pastedText: pasteText,
        encoding: enc,
        cleanup: cleanupOpts,
        chapterMode,
        ...(mb ? { manualBoundaries: mb } : {}),
        title: titleInput,
        author: authorInput,
        targetLanguage,
        nativeLanguage,
        bilingualOrder,
      };
      let result: TextImportPreview | undefined;
      let failure: string | undefined;
      if (typeof Worker === 'undefined') {
        const fileObjs = buffers.map((b) => ({ name: b.name, bytes: new Uint8Array(b.buffer) }));
        const direct = await prepareTextImport({ ...input, files: fileObjs });
        if (direct.ok) result = direct.value;
        else failure = direct.error.code;
        (window as unknown as { __gfTextAudit?: Record<string, unknown> }).__gfTextAudit = {
          ...((window as unknown as { __gfTextAudit?: Record<string, unknown> }).__gfTextAudit ?? {}),
          workerUsed: false,
        };
      } else {
        const worker = new Worker(new URL('./text-worker.ts', import.meta.url), { type: 'module' });
        workerRef.current = worker;
        const outcome = await new Promise<{ ok: true; value: TextImportPreview } | { ok: false; error: string }>((resolve) => {
          worker.onmessage = (ev: MessageEvent) => {
            const msg = ev.data as {
              id: number;
              done?: boolean;
              progress?: number;
              stage?: string;
              result?: TextImportPreview;
              error?: string;
            };
            if (msg.id !== job) return;
            if (typeof msg.progress === 'number') setProgress(msg.progress);
            if (msg.stage) {
              const stages: Record<string, [string, string]> = {
                decode: ['识别编码', 'Detecting encoding'],
                'epub-parse': ['解析 EPUB', 'Parsing EPUB'],
                chapters: ['识别章节', 'Detecting chapters'],
              };
              const s = stages[msg.stage];
              if (s) setParseStage(t(s[0], s[1]));
            }
            if (msg.done) {
              if (msg.result) resolve({ ok: true, value: msg.result });
              else resolve({ ok: false, error: msg.error ?? 'IMPORT_FAILED' });
            }
          };
          worker.onerror = () => resolve({ ok: false, error: 'IMPORT_FAILED' });
          worker.postMessage({ id: job, input: { ...input, files: buffers } }, buffers.map((b) => b.buffer));
        });
        worker.terminate();
        workerRef.current = null;
        (window as unknown as { __gfTextAudit?: Record<string, unknown> }).__gfTextAudit = {
          ...((window as unknown as { __gfTextAudit?: Record<string, unknown> }).__gfTextAudit ?? {}),
          workerUsed: true,
        };
        if (outcome.ok) result = outcome.value;
        else failure = outcome.error;
      }
      if (workerCancelled.current || job !== workerJob.current) return;
      setParsing(false);
      setProgress(100);
      if (!result) {
        setImportError(errLabel(failure ?? 'IMPORT_FAILED', t));
        return;
      }
      const dup = await findDuplicateTextBook(owner, result.contentHash);
      setTitleInput(result.title);
      setAuthorInput(result.author);
      setDuplicate(dup);
      if (!dup) setLinkVersion(false);
      setPreviewState({ preview: result, sourceMode: m, ...(fs[0] ? { fileName: fs[0].name } : {}) });
      void activePreview;
    } catch (e) {
      if (workerCancelled.current) return;
      setParsing(false);
      setImportError(errLabel(e instanceof Error && /^[A-Z_]+$/.test(e.message) ? e.message : 'IMPORT_FAILED', t));
    }
  }

  function updatePreviewChapters(chapters: ChapterItem[]) {
    const ps = previewRef.current;
    if (!ps) return;
    const seq = ++previewSeq.current;
    setPreviewState({ ...ps, preview: { ...ps.preview, chapters } });
    void recomputeImportDerived(ps.preview, chapters).then((derived) => {
      if (seq !== previewSeq.current) return;
      setPreviewState((prev) => (prev ? { ...prev, preview: derived } : prev));
    });
  }

  // Recompute duplicate/content detection whenever derived content identity changes.
  useEffect(() => {
    const p = previewState?.preview;
    if (!p) {
      setDuplicate(undefined);
      return;
    }
    let alive = true;
    void findDuplicateTextBook(owner, p.contentHash).then((dup) => {
      if (!alive) return;
      setDuplicate(dup);
      if (!dup) setLinkVersion(false);
    });
    return () => {
      alive = false;
    };
  }, [owner, previewState?.preview.contentHash]);

  async function confirmImport() {
    const ps = previewState;
    if (!ps) return;
    const p0 = ps.preview;
    if (p0.encodingUncertain && encoding === 'auto') {
      setImportError(t('编码无法可靠识别：请预览并手动选择正确的编码后再导入，禁止生成乱码书籍。', 'Encoding is uncertain: preview and choose the correct encoding manually before importing.'));
      return;
    }
    const activeChapters = p0.chapters.filter((c) => !c.ignored);
    if (!activeChapters.length) {
      setImportError(t('所有章节均被忽略，没有可导入内容', 'All chapters are ignored; nothing to import'));
      return;
    }
    const p = await recomputeImportDerived(p0, activeChapters);
    setSaving(true);
    setImportError('');
    try {
      const saved = await saveImportedTextBook(owner, p, {
        titleOverride: titleInput,
        authorOverride: authorInput,
        ...(linkVersion && duplicate ? { versionOf: duplicate.id } : {}),
        ...(duplicate && !linkVersion ? { duplicateOf: duplicate.id } : {}),
      });
      if (!saved.ok) {
        setImportError(errLabel(saved.error.code, t));
        return;
      }
      setNotice(t('已保存到本机文本工作区（未上传、未调用任何 AI 服务）', 'Saved to local text workspace (nothing uploaded, no AI service called)'));
      setPreviewState(undefined);
      setFiles([]);
      setPasteText('');
      await refreshLibrary();
      setView('library');
    } catch (e) {
      setImportError(errLabel(e instanceof Error ? e.message : 'TEXT_STORAGE_ERROR', t));
    } finally {
      setSaving(false);
    }
  }

  function resetImport() {
    terminateWorker();
    setPreviewState(undefined);
    setFiles([]);
    setPasteText('');
    setImportError('');
    setProgress(0);
    setDuplicate(undefined);
    setLinkVersion(false);
    setNotice(t('已取消导入', 'Import cancelled'));
  }

  async function openBook(bookId: string) {
    const book = await getTextBook(owner, bookId);
    if (!book) {
      setError(t('书籍不存在', 'Book not found'));
      return;
    }
    const pos = (await getReadingPosition(owner, bookId)) ?? { bookId, chapterIndex: 0, charOffset: 0, updatedAt: Date.now() };
    const chapterIndex = Math.max(0, Math.min(book.chapterCount - 1, pos.chapterIndex));
    const chapter = await getTextChapter(owner, bookId, chapterIndex);
    if (!chapter) {
      setError(t('章节读取失败', 'Chapter read failed'));
      return;
    }
    setReaderBook(book);
    setReaderIndex(chapterIndex);
    setReaderOffset(pos.charOffset);
    setReaderChapter(chapter);
    setReaderWindow(segmentWindow(chapter.targetText, chapter.id, pos.charOffset, 2200));
    setEditMode(false);
    setEditNotice('');
    setView('reader');
    await touchTextBook(owner, bookId);
  }

  function renderAlignmentWorkspace() {
    if (!alignmentOpen) return null;
    return (
      <Suspense fallback={<p className="twNote">{t('正在加载跨语言版本对齐工作区…', 'Loading cross-language alignment workspace…')}</p>}>
        <LazyAlignmentWorkspace t={t} owner={owner} onClose={() => setAlignmentOpen(false)} />
      </Suspense>
    );
  }
  async function openTranslation(book: TextBookMeta) {
    setError('');
    setTranslationLoading(true);
    try {
      const chapters: Array<{ id: string; index: number; text: string }> = [];
      for (let i = 0; i < book.chapterCount; i++) {
        const ch = await getTextChapter(owner, book.id, i);
        if (ch) chapters.push({ id: ch.id, index: ch.index, text: ch.targetText });
      }
      setTranslationTarget({ bookId: book.id, title: book.title, sourceLanguage: book.targetLanguage, sourceRevision: book.revision, chapters });
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setTranslationLoading(false);
    }
  }
  function renderTranslationWorkspace() {
    if (!translationTarget) return null;
    return (
      <Suspense fallback={<p className="twNote">{t('正在加载双语翻译工作区…', 'Loading bilingual translation workspace…')}</p>}>
        <LazyTranslationWorkspace
          t={t}
          owner={owner}
          source={{
            kind: 'original_text', bookId: translationTarget.bookId, title: translationTarget.title,
            sourceLanguage: translationTarget.sourceLanguage, sourceRevision: translationTarget.sourceRevision,
            chapters: translationTarget.chapters,
          }}
          onClose={() => setTranslationTarget(undefined)}
        />
      </Suspense>
    );
  }

  async function loadReaderChapter(book: TextBookMeta, index: number, offset: number, save = true) {
    if (index < 0 || index >= book.chapterCount) return;
    const chapter = await getTextChapter(owner, book.id, index);
    if (!chapter) {
      setError(t('章节读取失败', 'Chapter read failed'));
      return;
    }
    const clamped = Math.max(0, Math.min(chapter.targetText.length, offset));
    setReaderIndex(index);
    setReaderOffset(clamped);
    setReaderChapter(chapter);
    setReaderWindow(segmentWindow(chapter.targetText, chapter.id, clamped, 2200));
    setEditMode(false);
    setEditNotice('');
    setAlignPageOffset(0);
    setAlignQuery('');
    setAlignSearchOffset(0);
    setTargetWinOffset(0);
    setNativeWinOffset(0);
    if (save) {
      const position: ReadingPosition = { bookId: book.id, chapterIndex: index, charOffset: clamped, updatedAt: Date.now() };
      await saveReadingPosition(owner, position);
      setPositions((p) => ({ ...p, [book.id]: position }));
    }
  }

  async function moveWindow(direction: 'prev' | 'next') {
    if (!readerBook || !readerChapter || !readerWindow) return;
    const offset = direction === 'next' ? readerWindow.end : Math.max(0, readerWindow.start - 2200);
    if (offset === readerWindow.start) return;
    setReaderOffset(offset);
    setReaderWindow(segmentWindow(readerChapter.targetText, readerChapter.id, offset, 2200));
    const position: ReadingPosition = { bookId: readerBook.id, chapterIndex: readerIndex, charOffset: offset, updatedAt: Date.now() };
    await saveReadingPosition(owner, position);
    setPositions((p) => ({ ...p, [readerBook.id]: position }));
  }

  async function jumpToSentence(start: number) {
    if (!readerBook || !readerChapter) return;
    const offset = Math.max(0, Math.min(readerChapter.targetText.length, start));
    setReaderOffset(offset);
    setReaderWindow(segmentWindow(readerChapter.targetText, readerChapter.id, offset, 2200));
    const position: ReadingPosition = { bookId: readerBook.id, chapterIndex: readerIndex, charOffset: offset, updatedAt: Date.now() };
    await saveReadingPosition(owner, position);
    setPositions((p) => ({ ...p, [readerBook.id]: position }));
  }

  async function saveEdit() {
    if (!readerBook || !readerChapter) return;
    const res = await updateChapterText(owner, readerBook.id, readerIndex, editText);
    if (!res.ok) {
      setError(errLabel(res.error.code, t));
      return;
    }
    setReaderBook(res.value.book);
    setReaderChapter(res.value.chapter);
    setReaderWindow(segmentWindow(res.value.chapter.targetText, res.value.chapter.id, Math.min(readerOffset, res.value.chapter.targetText.length), 2200));
    setEditMode(false);
    setEditNotice(
      t(
        `已保存人工修订；保留原始来源；失效对齐 ${res.value.invalidatedAlignments} 条（未影响其他章节）。`,
        `Manual edit saved; original source preserved; ${res.value.invalidatedAlignments} overlapping alignment(s) invalidated (other chapters untouched).`,
      ),
    );
  }

  async function restoreOriginalInEditor() {
    if (!readerBook || !readerChapter) return;
    const orig = await getOriginalChapter(owner, readerBook.id, readerIndex);
    if (!orig) {
      setEditNotice(t('未找到原始文本', 'Original text not found'));
      return;
    }
    setEditText(orig.targetOriginal);
    setEditMode(true);
    setEditNotice(t('已载入原始文本到编辑器；点击保存后生效（原始来源仍保留）。', 'Original text loaded into editor; click Save to apply (original source remains preserved).'));
  }

  async function persistAlignments(links: AlignmentLink[]) {
    if (!readerBook || !readerChapter) return;
    const r = await saveChapterAlignments(owner, readerBook.id, readerIndex, links);
    if (!r.ok) {
      setError(errLabel(r.error.code, t));
      return;
    }
    setReaderBook(r.value.book);
    setReaderChapter(r.value.chapter);
  }

  const targetWindowSentences = readerWindow?.result.sentences ?? [];
  const alignTargetWindow = useMemo(
    () =>
      readerChapter
        ? boundedSentenceWindow(readerChapter.targetText, `${readerChapter.id}:align-t`, targetWinOffset, 2200)
        : { start: 0, end: 0, hasMore: false, sentences: [] },
    [readerChapter, targetWinOffset],
  );
  const alignNativeWindow = useMemo(
    () =>
      readerChapter?.nativeText
        ? boundedSentenceWindow(readerChapter.nativeText, `${readerChapter.id}:align-n`, nativeWinOffset, 2200)
        : { start: 0, end: 0, hasMore: false, sentences: [] },
    [readerChapter, nativeWinOffset],
  );

  async function deleteBook(book: TextBookMeta) {
    if (!confirm(t(`删除本机文本《${book.title}》？章节与阅读位置将删除，无法恢复；请先导出备份。`, `Delete local text "${book.title}"? Chapters and reading position will be removed; export a backup first.`)))
      return;
    await deleteTextBook(owner, book.id);
    if (readerBook?.id === book.id) {
      setReaderBook(undefined);
      setView('library');
    }
    await refreshLibrary();
    setNotice(t('已删除本机文本；已生成内容（如有）不受影响', 'Local text deleted; generated content (if any) is untouched'));
  }

  async function downloadBackup(book: TextBookMeta) {
    const backup = await exportTextBook(owner, book.id);
    if (!backup) {
      setBackupError(t('导出失败', 'Export failed'));
      return;
    }
    const blob = new Blob([JSON.stringify(backup)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${book.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'book'}.gflux-text.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice(t('已导出本地文本备份（仅下载到本机）', 'Local text backup exported (downloaded locally only)'));
  }

  async function importBackupFile(file: File) {
    setBackupError('');
    try {
      const parsed: unknown = JSON.parse(await file.text());
      const r = await importTextBackup(owner, parsed);
      if (!r.ok) {
        setBackupError(errLabel(r.error.code, t) + (r.error.path ? ' · ' + r.error.path : ''));
        return;
      }
      await refreshLibrary();
      setNotice(
        r.legacyCompat
          ? t(
              '已从旧版备份恢复本地文本；来源完整性标记为“旧版本未验证”，不会伪造已丢失的原稿。',
              'Legacy backup restored; source integrity marked "legacy unverified" and lost originals are not fabricated.',
            )
          : t('已从备份恢复本地文本（新记录保留原版本）', 'Local text restored from backup'),
      );
    } catch {
      setBackupError(t('备份文件不是有效 JSON', 'Backup file is not valid JSON'));
    }
  }

  function probeOf(pos: ReadingPosition | undefined, book: TextBookMeta): string {
    if (!pos) return `${book.chapterCount} 章 · ${t('未读', 'Unread')}`;
    const chapterPart = Math.min(book.chapterCount, pos.chapterIndex + 1);
    const chapterTextLen = Math.max(1, Math.round(book.targetChars / Math.max(1, book.chapterCount)));
    const frac = Math.min(1, pos.charOffset / Math.max(1, chapterTextLen));
    const pct = Math.round((((pos.chapterIndex + frac) / Math.max(1, book.chapterCount)) * 100));
    return `${t(`第 ${chapterPart}/${book.chapterCount} 章`, `Ch. ${chapterPart}/${book.chapterCount}`)} · ${pct}%`;
  }

  // ------------------------ Render ------------------------
  if (view === 'reader' && readerBook && readerChapter && readerWindow) {
    const book = readerBook;
    const chapter = readerChapter;
    const hasNative = Boolean(chapter.nativeText);
    const links = chapter.alignments ?? [];
    const windowSentences = targetWindowSentences;
    return (
      <section className="textWorkspace twReader" aria-label={t('文本阅读', 'Text reading')}>
        {renderAlignmentWorkspace()}
        {renderTranslationWorkspace()}
        <div className="twHeader">
          <div>
            <button className="link" onClick={() => setView('library')}>
              ← {t('返回文本书库', 'Back to text library')}
            </button>
            <h1>{book.title}</h1>
            <small>
              {book.author || t('未知作者', 'Unknown author')} · {book.targetLanguage}
              {book.hasNative ? ` / ${book.nativeLanguage}` : ''} · {t('本地文本', 'Local text')}
            </small>
          </div>
          <div className="twActions">
            <button type="button" aria-label="Open cross-language alignment workspace" onClick={() => setAlignmentOpen(true)}>
              {t('跨语言版本对齐', 'Cross-language alignment')}
            </button>
            <button aria-label={`Translate book ${book.id}`} disabled={translationLoading} onClick={() => void openTranslation(book)}>
              {t('双语翻译', 'Translate')}
            </button>
            <button onClick={() => void downloadBackup(book)}>{t('导出备份', 'Export backup')}</button>
            <a className="twLinkButton" href="#services">
              {t('前往 AI 服务中心（手动制作，不会自动发送原文）', 'AI Service Center (manual, never auto-sends text)')}
            </a>
          </div>
        </div>
        <p className="twNote" role="note">
          {t('纯文本阅读可用。音频尚未生成，不可播放；翻页与阅读不会增加有效收听时间。', 'Text reading available. Audio is not generated and not playable; reading does not add listening time.')}
          {book.sourceIntegrity !== 'complete' && (
            <strong> {t('来源完整性：旧版本未验证（可能仅保留清理后文本，不会伪造恢复已丢失原稿）。', 'Source integrity: legacy unverified (lost originals are not fabricated).')}</strong>
          )}
        </p>
        {error && <p role="alert" className="twError">{error}</p>}
        <div className="twReaderToolbar">
          <label>
            {t('章节', 'Chapter')}
            <select
              aria-label="Reader chapter"
              value={readerIndex}
              onChange={(e) => void loadReaderChapter(book, Number(e.target.value), 0)}
            >
              {(book.chapterTitles?.length ? book.chapterTitles : Array.from({ length: book.chapterCount }, (_, i) => `Chapter ${i + 1}`)).map((title, i) => (
                <option key={i} value={i}>
                  {i + 1}. {title}
                </option>
              ))}
            </select>
          </label>
          <button disabled={readerIndex <= 0} onClick={() => void loadReaderChapter(book, readerIndex - 1, 0)}>
            {t('上一章', 'Previous chapter')}
          </button>
          <button disabled={readerIndex >= book.chapterCount - 1} onClick={() => void loadReaderChapter(book, readerIndex + 1, 0)}>
            {t('下一章', 'Next chapter')}
          </button>
          <button onClick={() => setShowAdvanced((v) => !v)}>
            {showAdvanced ? t('收起高级设置', 'Hide advanced') : t('高级设置', 'Advanced')}
          </button>
          {hasNative && (
            <label className="twInlineCheck">
              <input type="checkbox" checked={bilingualView} onChange={(e) => setBilingualView(e.target.checked)} />
              {t('双语对照', 'Bilingual')}
            </label>
          )}
        </div>
        <h2 className="twChapterTitle">{chapter.title}</h2>
        <div className="twWindowNav">
          <span>
            {t('当前显示范围', 'Showing')} {readerWindow.start}–{readerWindow.end} / {chapter.targetText.length}
            {readerChapter.nativeText ? ` · ${t('母语', 'Native')} ${readerChapter.nativeText.length}` : ''}
          </span>
          <button onClick={() => void moveWindow('prev')} disabled={readerWindow.start <= 0}>
            {t('上一组', 'Previous window')}
          </button>
          <button onClick={() => void moveWindow('next')} disabled={!readerWindow.hasMore && readerWindow.end >= chapter.targetText.length}>
            {t('下一组', 'Next window')}
          </button>
        </div>
        {readerWindow.result.paragraphs.length === 0 && <p>{t('本章没有可显示文本。', 'No displayable text in this chapter.')}</p>}
        <div className={`twReadBody ${hasNative && bilingualView ? 'bilingual' : ''}`}>
          {bilingualView && hasNative ? (
            windowSentences.map((s) => {
              const link = links.find((l) => l.targetStart < s.end && l.targetEnd > s.start);
              const nativeSlice =
                link && link.nativeStart !== null && link.nativeEnd !== null && chapter.nativeText
                  ? chapter.nativeText.slice(link.nativeStart, link.nativeEnd)
                  : null;
              return (
                <div key={s.id} className="twPair">
                  <button className="twSentence twTarget" onClick={() => void jumpToSentence(s.start)} title={t('从此处继续', 'Continue here')}>
                    {s.text}
                  </button>
                  <div className={`twSentence twNative ${link ? '' : 'unaligned'}`}>
                    {nativeSlice ?? (hasNative ? t('未对齐 / 待确认（可切换为高级对齐管理）', 'Unlinked / pending (open advanced alignment)') : '')}
                    {link && (
                      <small>
                        {' '}
                        [{link.status} · {link.confidence}]
                      </small>
                    )}
                  </div>
                </div>
              );
            })
          ) : (
            windowSentences.map((s) => (
              <button key={s.id} className="twSentence twTarget twFull" onClick={() => void jumpToSentence(s.start)}>
                {s.text}
              </button>
            ))
          )}
        </div>
        {editNotice && (
          <p className="twNote" role="status">
            {editNotice}
          </p>
        )}
        {showAdvanced && (
          <div className="twAdvanced">
            <h3>{t('章节文本与对齐管理（高级）', 'Chapter text & alignment (advanced)')}</h3>
            {!editMode ? (
              <div className="twActions">
                <button
                  onClick={() => {
                    setEditText(chapter.targetText);
                    setEditMode(true);
                    setEditNotice('');
                  }}
                >
                  {t('编辑本章文本', 'Edit chapter text')}
                </button>
                <button onClick={() => void restoreOriginalInEditor()}>
                  {t('载入原始文本', 'Load original text')}
                </button>
                <span className="twMuted">
                  {t('原始来源保留；修改只失效重叠范围的对齐，不会重做整本书。', 'Original source is preserved; edits invalidate only overlapping alignments, not the whole book.')}
                </span>
              </div>
            ) : (
              <div className="twEditBox">
                <label>
                  {t('本章目标文本（人工修订）', 'Chapter target text (manual edit)')}
                  <textarea aria-label="Chapter edit text" rows={10} value={editText} onChange={(e) => setEditText(e.target.value)} />
                </label>
                <div className="twActions">
                  <button className="twPrimary" onClick={() => void saveEdit()}>
                    {t('保存修订', 'Save edit')}
                  </button>
                  <button onClick={() => setEditMode(false)}>{t('取消', 'Cancel')}</button>
                  <button onClick={() => void restoreOriginalInEditor()}>{t('载入原始文本', 'Load original')}</button>
                </div>
              </div>
            )}
            {hasNative && (() => {
              const page = alignmentPage(links, alignPageOffset, 20);
              const search = alignQuery.trim()
                ? searchAlignmentLinks(links, chapter.targetText, chapter.nativeText, alignQuery, {
                    offset: alignSearchOffset,
                    limit: 20,
                  })
                : undefined;
              return (
                <div className="twAlignPanel">
                  <h4>
                    {t('双语对齐', 'Bilingual alignment')} · {book.alignment} · {links.length}
                  </h4>
                  <p className="twMuted">
                    {t(
                      '按行/段结构得到的配对默认“待确认”，不代表可信语义对齐。可逐条确认、解除、合并、拆分或重新关联；长章对齐分页、检索并只读取局部句子窗口。',
                      'Structural line/block pairing is pending by default and is not trusted semantic alignment. Confirm, unlink, merge, split or relink; long chapters paginate/search and load bounded sentence windows only.',
                    )}
                  </p>
                  <div className="twActions">
                    <button onClick={() => void persistAlignments(confirmAlignmentLinks(links))}>{t('确认全部对齐', 'Confirm all')}</button>
                    <button disabled={!page.hasPrev} onClick={() => { setAlignPageOffset(Math.max(0, page.offset - page.limit)); setTargetWinOffset(links[Math.max(0, page.offset - page.limit)]?.targetStart ?? 0); const n = links[Math.max(0, page.offset - page.limit)]?.nativeStart; setNativeWinOffset(n ?? 0); }}>
                      {t('上一页', 'Prev page')}
                    </button>
                    <span className="twMuted" aria-label="Alignment page info">
                      {page.total ? `${page.offset + 1}–${Math.min(page.total, page.offset + page.limit)} / ${page.total}` : '0 / 0'}
                    </span>
                    <button disabled={!page.hasNext} onClick={() => { setAlignPageOffset(page.offset + page.limit); setTargetWinOffset(links[page.offset + page.limit]?.targetStart ?? 0); const n = links[page.offset + page.limit]?.nativeStart; setNativeWinOffset(n ?? 0); }}>
                      {t('下一页', 'Next page')}
                    </button>
                  </div>
                  <div className="twRelink">
                    <label>
                      {t('按目标字符位置定位页', 'Locate page by target offset')}
                      <input
                        aria-label="Alignment locate offset"
                        type="number"
                        min={0}
                        max={chapter.targetText.length}
                        value={targetWinOffset}
                        onChange={(e) => setTargetWinOffset(Math.max(0, Number(e.target.value) || 0))}
                      />
                    </label>
                    <button
                      onClick={() => {
                        const loc = alignmentPageForTargetOffset(links, targetWinOffset, page.limit);
                        setAlignPageOffset(loc.pageOffset);
                        const l = links[loc.linkIndex];
                        if (l) {
                          setTargetWinOffset(l.targetStart);
                          setNativeWinOffset(l.nativeStart ?? 0);
                        }
                      }}
                    >
                      {t('定位页', 'Locate page')}
                    </button>
                    <label>
                      {t('搜索对齐（目标/母语）', 'Search alignment (target/native)')}
                      <input aria-label="Alignment search" value={alignQuery} onChange={(e) => { setAlignQuery(e.target.value); setAlignSearchOffset(0); }} placeholder={t('输入关键词', 'keyword')} />
                    </label>
                  </div>
                  {search && (
                    <div className="twSearchResults">
                      <small>
                        {t('搜索结果：', 'Matches: ')} {search.total}
                      </small>
                      {search.hits.map((hit) => (
                        <button
                          key={hit.linkId}
                          onClick={() => {
                            const loc = alignmentPageForTargetOffset(links, links[hit.index]!.targetStart, page.limit);
                            setAlignPageOffset(loc.pageOffset);
                            setTargetWinOffset(links[hit.index]!.targetStart);
                            setNativeWinOffset(links[hit.index]!.nativeStart ?? 0);
                            setSelTarget(0);
                            setSelNative(0);
                          }}
                        >
                          #{hit.index + 1} T: {hit.targetSnippet.slice(0, 24)} · N: {hit.nativeSnippet.slice(0, 24)}
                        </button>
                      ))}
                      <div className="twActions">
                        <button disabled={search.offset <= 0} onClick={() => setAlignSearchOffset(Math.max(0, search.offset - search.limit))}>{t('上一组结果', 'Prev matches')}</button>
                        <button disabled={!search.hasMore} onClick={() => setAlignSearchOffset(search.offset + search.limit)}>{t('下一组结果', 'Next matches')}</button>
                      </div>
                    </div>
                  )}
                  <ul className="twAlignList">
                    {page.items.map(({ link: l, index: idx }) => (
                      <li key={l.id} data-alignment-index={idx}>
                        <div>
                          <b>
                            #{idx + 1} · {l.status} · {l.confidence}
                          </b>
                          <div>
                            <small>T: {chapter.targetText.slice(l.targetStart, l.targetEnd).slice(0, 60)}</small>
                            <br />
                            <small>
                              N:{' '}
                              {l.nativeStart !== null && l.nativeEnd !== null && chapter.nativeText
                                ? chapter.nativeText.slice(l.nativeStart, l.nativeEnd).slice(0, 60)
                                : '—'}
                            </small>
                          </div>
                        </div>
                        <div className="twActions">
                          <button onClick={() => void persistAlignments(confirmAlignmentLinks(links, l.id))}>{t('确认', 'Confirm')}</button>
                          <button onClick={() => void persistAlignments(unlinkAlignment(links, l.id))}>{t('解除', 'Unlink')}</button>
                          {idx + 1 < links.length && (
                            <button onClick={() => void persistAlignments(mergeAlignmentLinks(links, l.id, links[idx + 1]!.id, chapter.id))}>
                              {t('合并下一项', 'Merge next')}
                            </button>
                          )}
                          <button
                            onClick={() => {
                              const mid = Math.floor((l.targetStart + l.targetEnd) / 2);
                              if (mid > l.targetStart && mid < l.targetEnd)
                                void persistAlignments(splitAlignmentLink(links, l.id, mid, chapter.id));
                            }}
                          >
                            {t('拆分', 'Split')}
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                  {alignTargetWindow.sentences.length > 0 && alignNativeWindow.sentences.length > 0 && (
                    <div className="twRelink">
                      <div className="twActions">
                        <button disabled={alignTargetWindow.start <= 0} onClick={() => { setTargetWinOffset(Math.max(0, alignTargetWindow.start - 2200)); setSelTarget(0); }}>
                          {t('目标句窗口前移', 'Target window prev')}
                        </button>
                        <small>
                          T {alignTargetWindow.start}–{alignTargetWindow.end} / {chapter.targetText.length}
                        </small>
                        <button disabled={!alignTargetWindow.hasMore} onClick={() => { setTargetWinOffset(alignTargetWindow.end); setSelTarget(0); }}>
                          {t('目标句窗口后移', 'Target window next')}
                        </button>
                        <button disabled={alignNativeWindow.start <= 0} onClick={() => { setNativeWinOffset(Math.max(0, alignNativeWindow.start - 2200)); setSelNative(0); }}>
                          {t('母语句窗口前移', 'Native window prev')}
                        </button>
                        <small>
                          N {alignNativeWindow.start}–{alignNativeWindow.end} / {chapter.nativeText?.length ?? 0}
                        </small>
                        <button disabled={!alignNativeWindow.hasMore} onClick={() => { setNativeWinOffset(alignNativeWindow.end); setSelNative(0); }}>
                          {t('母语句窗口后移', 'Native window next')}
                        </button>
                      </div>
                      <label>
                        {t('目标句', 'Target sentence')}
                        <select aria-label="Relink target" value={selTarget} onChange={(e) => setSelTarget(Number(e.target.value))}>
                          {alignTargetWindow.sentences.slice(0, 80).map((s, i) => (
                            <option key={s.id} value={i}>
                              {i}: {s.text.slice(0, 40)}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        {t('母语句', 'Native sentence')}
                        <select aria-label="Relink native" value={selNative} onChange={(e) => setSelNative(Number(e.target.value))}>
                          {alignNativeWindow.sentences.slice(0, 80).map((s, i) => (
                            <option key={s.id} value={i}>
                              {i}: {s.text.slice(0, 40)}
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        onClick={() => {
                          const ts = alignTargetWindow.sentences[Math.min(alignTargetWindow.sentences.length - 1, selTarget)]!;
                          const ns = alignNativeWindow.sentences[Math.min(alignNativeWindow.sentences.length - 1, selNative)]!;
                          void persistAlignments(
                            relinkAlignment(links, { start: ts.start, end: ts.end }, { start: ns.start, end: ns.end }, chapter.id),
                          );
                        }}
                      >
                        {t('重新关联所选', 'Relink selected')}
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        )}
      </section>
    );
  }

  if (view === 'import') {
    const preview = previewState?.preview;
    const encodingBlocked = Boolean(preview && preview.encodingUncertain && encoding === 'auto');
    const modeLabel: Record<ImportMode, [string, string]> = {
      file: ['TXT / EPUB 文件', 'TXT / EPUB file'],
      paste: ['粘贴纯文本', 'Paste text'],
      'multi-txt': ['多个 TXT（按章节）', 'Multiple TXT as chapters'],
      bilingual: ['已有双语文本', 'Existing bilingual text'],
      'two-files': ['两份独立语言文件', 'Two language files'],
    };
    return (
      <section className="textWorkspace twImport" aria-label={t('导入文本', 'Import text')}>
        <div className="twHeader">
          <div>
            <button className="link" onClick={() => setView('library')}>
              ← {t('返回文本书库', 'Back to text library')}
            </button>
            <h1>{t('导入本地文本', 'Import local text')}</h1>
            <small>
              {t(
                '文件只在浏览器本地解析与保存，不联网、不调用 AI、不上传账户；请只导入你拥有权利的内容。',
                'Files are parsed and stored locally in the browser only: no network, no AI calls, no account upload. Import only content you have rights to use.',
              )}
            </small>
          </div>
        </div>
        {notice && <p role="status" className="twNote">{notice}</p>}
        {error && <p role="alert" className="twError">{error}</p>}
        <div className="twTabs" role="tablist" aria-label={t('导入方式', 'Import modes')}>
          {(Object.keys(modeLabel) as ImportMode[]).map((m) => (
            <button
              key={m}
              role="tab"
              aria-selected={mode === m}
              onClick={() => {
                setMode(m);
                setFiles([]);
                setPreviewState(undefined);
                setImportError('');
                setTitleInput('');
                setAuthorInput('');
                setDuplicate(undefined);
              }}
            >
              {t(modeLabel[m][0], modeLabel[m][1])}
            </button>
          ))}
        </div>
        {mode !== 'paste' && mode !== 'bilingual' && (
          <div
            className="twDrop"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const dropped = readFilesFromList(e.dataTransfer.files);
              if (!dropped.length) return;
              const accept = mode === 'two-files' ? dropped.slice(0, 2) : mode === 'file' ? dropped.slice(0, 1) : dropped;
              setFiles(accept);
              setPreviewState(undefined);
              setImportError('');
              setTitleInput('');
              setAuthorInput('');
              setDuplicate(undefined);
            }}
          >
            <label>
              {mode === 'file'
                ? t('选择 TXT 或 EPUB 文件，或拖放到此处', 'Choose a TXT/EPUB file, or drop it here')
                : mode === 'multi-txt'
                  ? t('选择多个 TXT 文件（每份为一个章节），或拖放', 'Choose multiple TXT files (one chapter each), or drop')
                  : t('选择两份语言文件（目标语 + 母语），或拖放', 'Choose two language files (target + native), or drop')}
              <input
                type="file"
                aria-label="Text import files"
                multiple={mode === 'multi-txt' || mode === 'two-files'}
                accept={mode === 'file' ? '.txt,.text,.epub,text/plain,application/epub+zip' : '.txt,.text,text/plain'}
                onChange={(e) => {
                  const picked = readFilesFromList(e.target.files ?? []);
                  e.target.value = '';
                  const accept = mode === 'two-files' ? picked.slice(0, 2) : mode === 'file' ? picked.slice(0, 1) : picked;
                  setFiles(accept);
                  setPreviewState(undefined);
                  setImportError('');
                  setTitleInput('');
                  setAuthorInput('');
                  setDuplicate(undefined);
                }}
              />
            </label>
            {files.length > 0 && (
              <ul className="twFileList">
                {files.map((f, i) => (
                  <li key={`${f.name}-${f.size}-${i}`}>
                    <span>
                      {i + 1}. {f.name} · {f.size} bytes
                    </span>
                    {(mode === 'multi-txt' || mode === 'two-files') && (
                      <span className="twActions">
                        <button
                          disabled={i === 0}
                          aria-label={`Move file up ${i + 1}`}
                          onClick={() => {
                            const next = [...files];
                            [next[i - 1], next[i]] = [next[i]!, next[i - 1]!];
                            setFiles(next);
                            setPreviewState(undefined);
                          }}
                        >
                          ↑
                        </button>
                        <button
                          disabled={i === files.length - 1}
                          aria-label={`Move file down ${i + 1}`}
                          onClick={() => {
                            const next = [...files];
                            [next[i + 1], next[i]] = [next[i]!, next[i + 1]!];
                            setFiles(next);
                            setPreviewState(undefined);
                          }}
                        >
                          ↓
                        </button>
                        <button
                          aria-label={`Remove file ${i + 1}`}
                          onClick={() => {
                            setFiles(files.filter((_, j) => j !== i));
                            setPreviewState(undefined);
                          }}
                        >
                          ×
                        </button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {(mode === 'paste' || mode === 'bilingual') && (
          <label>
            {mode === 'paste'
              ? t('粘贴纯文本', 'Paste plain text')
              : t('粘贴双语文本（中英交替，每行或每段一句）', 'Paste bilingual text (alternating target/native lines or paragraphs)')}
            <textarea aria-label="Pasted text" rows={8} value={pasteText} onChange={(e) => { setPasteText(e.target.value); setPreviewState(undefined); }} />
          </label>
        )}
        {mode === 'bilingual' && (
          <label>
            {t('双语类型（两行/两段的结构交替）', 'Bilingual type')}
            <select aria-label="Bilingual order" value={bilingualOrder} onChange={(e) => setBilingualOrder(e.target.value as 'target-first' | 'native-first')}>
              <option value="target-first">{t('目标语言在前（中文一句英文一句 / 英文一句中文一句 按下面顺序）', 'Target language first')}</option>
              <option value="native-first">{t('母语在前', 'Native language first')}</option>
            </select>
          </label>
        )}
        <div className="twFormGrid">
          <label>
            {t('书名（可改）', 'Title (editable)')}
            <input aria-label="Text title" value={titleInput} onChange={(e) => setTitleInput(e.target.value)} placeholder={t('解析后可修改', 'Editable after parse')} />
          </label>
          <label>
            {t('作者（可改）', 'Author (editable)')}
            <input aria-label="Text author" value={authorInput} onChange={(e) => setAuthorInput(e.target.value)} placeholder={t('可留空', 'Optional')} />
          </label>
          <label>
            {t('目标/内容语言', 'Target/content language')}
            <select aria-label="Target language" value={targetLanguage} onChange={(e) => setTargetLanguage(e.target.value)}>
              {LANG_OPTIONS.map(([code, label]) => (
                <option key={code} value={code}>
                  {label} ({code})
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('母语/辅助语言', 'Native/support language')}
            <select aria-label="Native language" value={nativeLanguage} onChange={(e) => setNativeLanguage(e.target.value)}>
              {LANG_OPTIONS.map(([code, label]) => (
                <option key={code} value={code}>
                  {label} ({code})
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('文本编码', 'Text encoding')}
            <select aria-label="Text encoding" value={encoding} onChange={(e) => setEncoding(e.target.value as TextEncodingChoice)}>
              {ENCODINGS.map(([code, label]) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('章节识别方式', 'Chapter detection')}
            <select aria-label="Chapter mode" value={chapterMode} onChange={(e) => setChapterMode(e.target.value as ChapterDetectionMode)}>
              <option value="auto">{t('自动（常见中英文章节标题）', 'Auto (common Chinese/English headings)')}</option>
              <option value="line">{t('每个非空行作为章节', 'Each non-empty line is a chapter')}</option>
              <option value="blank">{t('每个空行段落作为章节', 'Each blank-line block is a chapter')}</option>
              <option value="manual">{t('手动字符边界', 'Manual character offsets')}</option>
            </select>
          </label>
          {chapterMode === 'manual' && (
            <label>
              {t('手动章节边界（字符偏移，逗号分隔）', 'Manual chapter boundaries (char offsets)')}
              <input aria-label="Manual boundaries" value={manualBoundariesText} onChange={(e) => setManualBoundariesText(e.target.value)} placeholder="0, 1000, 2500" />
            </label>
          )}
        </div>
        <button onClick={() => setShowAdvanced((v) => !v)} aria-expanded={showAdvanced}>
          {showAdvanced ? t('收起文本清理与高级选项', 'Hide cleanup & advanced') : t('文本清理与高级选项', 'Cleanup & advanced')}
        </button>
        {showAdvanced && (
          <fieldset className="twCleanup">
            <legend>{t('清理选项（默认关闭；可预览、可恢复原始文本）', 'Cleanup options (off by default; previewable and restorable)')}</legend>
            {(
              [
                ['trimTrailingSpaces', '移除行尾空格', 'Trim trailing spaces'],
                ['collapseBlankLines', '合并多余空行', 'Collapse repeated blank lines'],
                ['removeBlankLines', '移除空行', 'Remove blank lines'],
                ['removePageHeadersFooters', '移除明确识别的页眉页脚（第 N 页 / Page N）', 'Remove explicitly recognized page headers/footers'],
              ] as const
            ).map(([key, zh, en]) => (
              <label key={key} className="twInlineCheck">
                <input
                  type="checkbox"
                  checked={cleanup[key]}
                  onChange={(e) => {
                    setCleanup({ ...cleanup, [key]: e.target.checked });
                    setPreviewState(undefined);
                  }}
                />
                {t(zh, en)}
              </label>
            ))}
            <label>
              {t('用户指定移除的固定内容（每行一条，精确匹配）', 'Fixed lines to remove (one per line, exact match)')}
              <textarea
                aria-label="Remove fixed lines"
                rows={3}
                value={cleanup.removeFixedLinesText}
                onChange={(e) => {
                  setCleanup({ ...cleanup, removeFixedLinesText: e.target.value });
                  setPreviewState(undefined);
                }}
              />
            </label>
          </fieldset>
        )}
        <div className="twActions">
          <button className="twPrimary" onClick={() => void runParse()} disabled={parsing || saving}>
            {parsing ? t('解析中…', 'Parsing…') : t('解析并预览', 'Parse & preview')}
          </button>
          {parsing && (
            <button onClick={() => { terminateWorker(); setImportError(t('解析已取消', 'Parsing cancelled')); }}>
              {t('取消解析', 'Cancel parsing')}
            </button>
          )}
          {importError && !parsing && (
            <button onClick={() => void runParse()}>{t('重试', 'Retry')}</button>
          )}
          <button onClick={resetImport}>{t('取消导入', 'Cancel import')}</button>
        </div>
        {parsing && (
          <div className="twProgress">
            <progress value={progress} max={100} aria-label="Import progress" />
            <small>
              {parseStage} · {progress}%
            </small>
          </div>
        )}
        {importError && (
          <p className="twError" role="alert">
            {importError}
          </p>
        )}
        {preview && (
          <div className="twPreview">
            <h2>{t('导入前预览', 'Import preview')}</h2>
            <div className="twSummary">
              <span>
                {t('来源：', 'Source: ')} {(previewState?.fileName ?? preview.fileNames.join('、')) || t('粘贴文本', 'Pasted')}
              </span>
              <span>
                {t('编码：', 'Encoding: ')} {preview.encoding} ({preview.encodingConfidence})
              </span>
              <span>
                {t('章节：', 'Chapters: ')} {preview.chapters.filter((c) => !c.ignored).length}
                {preview.chapters.some((c) => c.ignored) ? ` (${t('忽略', 'ignored')} ${preview.chapters.filter((c) => c.ignored).length})` : ''}
              </span>
              <span>
                {t('对齐：', 'Alignment: ')} {preview.alignment}
              </span>
              <span>
                {t('来源完整性：', 'Source integrity: ')} {preview.sourceIntegrity === 'complete' ? t('完整（原始来源已保留）', 'complete (original source preserved)') : t('旧版本未验证', 'legacy unverified')}
              </span>
              <span>
                {t('目标字符：', 'Target chars: ')} {preview.targetChars}
              </span>
              <span>
                {t('母语字符：', 'Native chars: ')} {preview.nativeChars}
              </span>
              <span>
                {t('能力：', 'Capabilities: ')} {t('可阅读', 'Readable')} · {t('音频未生成', 'No audio')} · {t('未调用翻译/语音', 'No translation/speech')}
              </span>
            </div>
            {preview.encodingUncertain && (
              <p className="twWarn" role="alert">
                {t(
                  '编码无法可靠识别（GB18030/Big5 可能混淆）。请检查预览；确认导入前请手动选择正确编码并重新解析，禁止静默生成乱码书籍。',
                  'Encoding could not be reliably detected (GB18030/Big5 may be ambiguous). Inspect preview; choose the encoding manually and re-parse before importing.',
                )}
              </p>
            )}
            {preview.warnings.length > 0 && (
              <ul className="twWarnings">
                {preview.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            )}
            {duplicate && (
              <div className="twWarn">
                {t(
                  `检测到相同内容已在本地书库《${duplicate.title}》。可打开已有书，或作为新导入；勾选后关联为已有书的新版本（保留旧版）。`,
                  `Same content exists locally as "${duplicate.title}". Open existing, import separately, or link as a new version (old version preserved).`,
                )}
                <div className="twActions">
                  <button onClick={() => void openBook(duplicate.id)}>{t('打开已有书', 'Open existing')}</button>
                  <label className="twInlineCheck">
                    <input type="checkbox" aria-label="Link as new version" checked={linkVersion} onChange={(e) => setLinkVersion(e.target.checked)} />
                    {t('关联为已有书的新版本', 'Link as new version')}
                  </label>
                </div>
              </div>
            )}
            <div className="twChapterEdit">
              <h3>{t('章节预览与人工调整', 'Chapter preview & adjustment')}</h3>
              {preview.chapters.map((c, i) => (
                <div key={`${c.id}-${i}`} className={`twChapterRow ${c.ignored ? 'ignored' : ''}`}>
                  <div className="twChapterRowHead">
                    <b>
                      {i + 1}.{' '}
                      <input
                        aria-label={`Chapter title ${i + 1}`}
                        value={c.title}
                        onChange={(e) => {
                          const next = preview.chapters.map((x, j) => (j === i ? { ...x, title: e.target.value } : x));
                          updatePreviewChapters(next);
                        }}
                      />
                    </b>
                    <small>
                      {c.text.length} {t('字符', 'chars')}
                      {c.ignored ? ` · ${t('已忽略', 'ignored')}` : ''}
                    </small>
                  </div>
                  <div className="twChapterSnippet">{c.text.slice(0, 120).replace(/\s+/g, ' ')}{c.text.length > 120 ? '…' : ''}</div>
                  <div className="twActions">
                    <button
                      disabled={i === 0}
                      aria-label={`Move chapter up ${i + 1}`}
                      onClick={() => updatePreviewChapters(reorderChapters(preview.chapters, i, i - 1))}
                    >
                      ↑
                    </button>
                    <button
                      disabled={i === preview.chapters.length - 1}
                      aria-label={`Move chapter down ${i + 1}`}
                      onClick={() => updatePreviewChapters(reorderChapters(preview.chapters, i, i + 1))}
                    >
                      ↓
                    </button>
                    {!c.ignored && (
                      <>
                        <label className="twInlineCheck">
                          {t('拆分目标位置', 'Split target')}
                          <input
                            aria-label={`Split target ${i + 1}`}
                            type="number"
                            min={1}
                            max={Math.max(1, c.text.length - 1)}
                            style={{ width: 82 }}
                            value={splitTargets[i] ?? ''}
                            placeholder={String(Math.floor(c.text.length / 2))}
                            onChange={(e) => setSplitTargets({ ...splitTargets, [i]: e.target.value })}
                          />
                        </label>
                        {c.nativeText !== undefined && (
                          <label className="twInlineCheck">
                            {t('母语切点', 'Native cut')}
                            <input
                              aria-label={`Split native ${i + 1}`}
                              type="number"
                              min={1}
                              max={Math.max(1, c.nativeText.length - 1)}
                              style={{ width: 82 }}
                              value={splitNatives[i] ?? ''}
                              placeholder={t('需可信对齐或手填', 'trusted or manual')}
                              onChange={(e) => setSplitNatives({ ...splitNatives, [i]: e.target.value })}
                            />
                          </label>
                        )}
                        <button
                          aria-label={`Split chapter ${i + 1}`}
                          disabled={c.text.length < 2}
                          onClick={() => {
                            const rawCut = splitTargets[i];
                            const cut = rawCut !== undefined && rawCut !== '' ? Math.floor(Number(rawCut)) : Math.floor(c.text.length / 2);
                            const rawNative = splitNatives[i];
                            const nativeCut = rawNative !== undefined && rawNative !== '' ? Math.floor(Number(rawNative)) : undefined;
                            const res = splitChapterOperation(preview.chapters, i, cut, nativeCut !== undefined ? { nativeCut } : {});
                            if (!res.ok) {
                              setImportError(
                                res.error.code === 'BILINGUAL_SPLIT_REQUIRES_NATIVE_CUT'
                                  ? t('该双语切点没有可信对齐边界：请人工填写母语切点后再拆分，避免丢失或重复母语内容。', 'No trusted alignment boundary at this cut: enter a manual native cut to split without losing or duplicating native text.')
                                  : res.error.code === 'ALIGNMENT_CROSSES_SPLIT'
                                    ? t('对齐范围跨越拆分点：请调整切点或填写母语切点（跨越对齐将转为待重新关联）。', 'An alignment crosses the split: adjust the cut or provide a native cut (crossing links become pending relink).')
                                    : res.error.code,
                              );
                              return;
                            }
                            setImportError('');
                            setSplitTargets({});
                            setSplitNatives({});
                            updatePreviewChapters(res.chapters);
                            if (res.pendingRelink)
                              setNotice(t('拆分完成；跨越切点的对齐已移除，需要重新关联，其余确认结果保留。', 'Split applied; crossed alignments were removed for relinking while unaffected confirmations remain.'));
                          }}
                        >
                          {t('拆分', 'Split')}
                        </button>
                      </>
                    )}
                    <button
                      aria-label={`Merge chapter ${i + 1}`}
                      disabled={i === preview.chapters.length - 1}
                      onClick={() => {
                        const res = mergeChaptersOperation(preview.chapters, i);
                        if (!res.ok) {
                          setImportError(
                            res.error.code === 'BILINGUAL_NATIVE_MISMATCH'
                              ? t('双语与单语章节不能直接合并，请先统一母语内容。', 'Bilingual and single-language chapters cannot be merged directly.')
                              : res.error.code,
                          );
                          return;
                        }
                        setImportError('');
                        updatePreviewChapters(res.chapters);
                      }}
                    >
                      {t('合并下一章', 'Merge next')}
                    </button>
                    <button
                      aria-label={`Ignore chapter ${i + 1}`}
                      onClick={() => updatePreviewChapters(ignoreChapter(preview.chapters, i, !c.ignored))}
                    >
                      {c.ignored ? t('取消忽略', 'Unignore') : t('忽略', 'Ignore')}
                    </button>
                    <button
                      aria-label={`Restore chapter ${i + 1}`}
                      onClick={() => {
                        const restored = restoreOriginalChapter(preview.chapters, i);
                        setImportError('');
                        updatePreviewChapters(restored);
                      }}
                    >
                      {t('恢复原始文本', 'Restore original')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <div className="twActions">
              <button
                className="twPrimary"
                aria-label="Confirm text import"
                disabled={saving || parsing || encodingBlocked}
                onClick={() => void confirmImport()}
              >
                {saving ? t('正在保存…', 'Saving…') : t('确认导入到本机', 'Confirm local import')}
              </button>
              <button onClick={() => setPreviewState(undefined)}>{t('取消预览', 'Cancel preview')}</button>
              {encodingBlocked && (
                <small className="twWarn">{t('请先手动选择编码并重新解析', 'Choose encoding manually and re-parse')}</small>
              )}
            </div>
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="textWorkspace" aria-label={t('文本工作区', 'Text workspace')}>
      {renderAlignmentWorkspace()}
      {renderTranslationWorkspace()}
      <div className="twHeader">
        <div>
          <span className="twKicker">{t('本地文本 · 无需联网/AI', 'Local text · no network/AI required')}</span>
          <h1>{t('我的文本书库', 'My text library')}</h1>
          <p>
            {t(
              '导入你自己的 TXT/EPUB 小说，在浏览器本地整理章节、阅读与双语对照。正文、文件名与阅读位置只保存在本机设备；不会上传账户或发送给任何 AI 服务。',
              'Import your own TXT/EPUB novels and manage chapters, reading and bilingual text locally in the browser. Text, file names and reading positions stay on this device; never uploaded or sent to any AI service.',
            )}
          </p>
        </div>
        <div className="twActions">
          <button className="twPrimary" onClick={() => { setNotice(''); setImportError(''); setPreviewState(undefined); setView('import'); }}>
            + {t('导入书籍', 'Import book')}
          </button>
          <a className="twLinkButton" href="#audio">{t('导入音频', 'Import audio')}</a>
          <label className="twLinkButton">
            {t('导入备份', 'Import backup')}
            <input
              type="file"
              accept=".json,application/json"
              aria-label="Import text backup"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void importBackupFile(f);
              }}
            />
          </label>
          <button type="button" aria-label="Open cross-language alignment workspace" onClick={() => setAlignmentOpen(true)}>
            {t('跨语言版本对齐', 'Cross-language alignment')}
          </button>
        </div>
      </div>
      {notice && <p role="status" className="twNote">{notice}</p>}
      {error && <p role="alert" className="twError">{error}</p>}
      {backupError && <p role="alert" className="twError">{backupError}</p>}
      {loading ? (
        <p>{t('正在读取本地文本书库…', 'Loading local text library…')}</p>
      ) : books.length === 0 ? (
        <div className="twEmpty">
          <h2>{t('还没有本地文本书籍', 'No local text books yet')}</h2>
          <p>
            {t(
              '无需注册、无需 API Key：点击“导入书籍”选择 TXT/EPUB、粘贴文本或导入双语文本即可开始阅读。没有音频也可纯文本阅读。',
              'No signup or API key needed: click Import to choose TXT/EPUB, paste text or import bilingual text. Text reading works without audio.',
            )}
          </p>
          <button className="twPrimary" onClick={() => setView('import')}>
            {t('导入第一本书', 'Import your first book')}
          </button>
        </div>
      ) : (
        <div className="twBookGrid">
          {books.map((book) => {
            const pos = positions[book.id];
            return (
              <article key={book.id} className="twBookCard" data-text-book-id={book.id}>
                <div className="twCover">
                  {book.cover?.dataUrl ? (
                    <img src={book.cover.dataUrl} alt="" />
                  ) : (
                    <span>{book.title.slice(0, 1)}</span>
                  )}
                </div>
                <div className="twBookInfo">
                  <h2>{book.title}</h2>
                  <small>
                    {book.author || t('未知作者', 'Unknown author')} · {book.targetLanguage}
                    {book.hasNative ? ` / ${book.nativeLanguage}` : ''}
                  </small>
                  <div className="twBadges">
                    <span className="twBadge local">{t('本机', 'Local')}</span>
                    <span className="twBadge">{book.chapterCount} {t('章', 'ch.')}</span>
                    <span className="twBadge">{book.targetChars} {t('字符', 'chars')}</span>
                    {book.version > 1 || book.versionOf ? (
                      <span className="twBadge warn">v{book.version}</span>
                    ) : null}
                    {book.hasNative ? (
                      <span className={`twBadge ${book.alignment === 'confirmed' ? 'ok' : 'warn'}`}>
                        {t('对齐：', 'Alignment: ')}
                        {book.alignment === 'confirmed' ? t('已确认', 'confirmed') : book.alignment === 'partial' ? t('部分/待确认', 'partial/pending') : t('待确认', 'pending')}
                      </span>
                    ) : null}
                    <span className={`twBadge ${book.sourceIntegrity === 'complete' ? 'ok' : 'warn'}`}>
                      {book.sourceIntegrity === 'complete' ? t('来源完整', 'source preserved') : t('来源旧版未验证', 'legacy source unverified')}
                    </span>
                  </div>
                  <small className="twCap">{capabilityLabel(book, t)}</small>
                  <small>
                    {t('阅读进度：', 'Progress: ')} {probeOf(pos, book)}
                  </small>
                  <small>
                    {t('最近打开：', 'Last opened: ')} {formatDate(book.lastOpenedAt, t)}
                  </small>
                  <div className="twActions">
                    <button className="twPrimary" onClick={() => void openBook(book.id)}>
                      {t('打开阅读', 'Open & read')}
                    </button>
                    <button aria-label={`Translate book ${book.id}`} disabled={translationLoading} onClick={() => void openTranslation(book)}>
                      {t('双语翻译', 'Translate')}
                    </button>
                    <button onClick={() => void downloadBackup(book)}>{t('导出备份', 'Export backup')}</button>
                    <button className="danger" onClick={() => void deleteBook(book)}>
                      {t('删除', 'Delete')}
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
