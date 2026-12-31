import { useEffect, useRef, useState } from 'react';
import {
  activeCueAt,
  confirmSubtitleCues,
  correctSubtitleCue,
  naturalCompare,
  sleepTimerExpired,
  sleepTimerRemainingMs,
  validateMediaRanges,
  type AudioAsset,
  type AudioBookMeta,
  type AudioImportCandidate,
  type AudioImportPreview,
  type AudioMediaProgress,
  type MediaRange,
  type SubtitleTrack,
} from '@glottoflux/application';
import { listTextBooks, type TextBookMeta } from './text-store.ts';
import {
  audioErrorCode,
  deleteAudioBook,
  getAudioAssets,
  getAudioBook,
  getAudioChapters,
  getAudioProgress,
  getMediaBlob,
  linkAudioToTextBook,
  listAudioBooks,
  listSubtitleTracks,
  mergeStoredAudioChapters,
  parseSubtitleFile,
  prepareAudioImport,
  replaceAudioAssetFile,
  saveAudioBook,
  saveAudioProgress,
  saveSubtitleTrack,
  storagePrecheck,
  touchAudioBook,
  type StoredAudioChapter,
} from './audio-store.ts';
import './audio-workspace.css';

type T = (zh: string, en: string) => string;

const LANG_OPTIONS = [
  ['zh-Hans', '简体中文'], ['zh-Hant', '繁體中文'], ['en', 'English'], ['ja', '日本語'], ['ko', '한국어'], ['fr', 'Français'], ['de', 'Deutsch'], ['es', 'Español'],
] as const;

function errLabel(code: string, t: T): string {
  const map: Record<string, [string, string]> = {
    NO_PLAYABLE_AUDIO: ['没有可播放的音频文件', 'No playable audio file'],
    QUOTA_PRECHECK_FAILED: ['本地存储空间不足（配额预检未通过），未写入音频', 'Local storage quota precheck failed; nothing written'],
    QUOTA_EXCEEDED: ['本地存储配额已满，导入已回滚', 'Local storage quota exceeded; import rolled back'],
    UNKNOWN_AUDIO_FORMAT: ['未知音频格式，无法处理', 'Unknown audio format'],
    EMPTY_AUDIO_FILE: ['空音频文件', 'Empty audio file'],
    ASSET_NOT_FOUND: ['音源不存在', 'Audio source not found'],
    INVALID_SUBTITLE: ['字幕时间无效（负时间或结束早于开始）', 'Invalid subtitle timing'],
    UNKNOWN_SUBTITLE_FORMAT: ['无法识别字幕格式（支持 SRT/WebVTT/LRC）', 'Unsupported subtitle format (SRT/WebVTT/LRC)'],
    SRT_FORMAT_ERROR: ['SRT 格式错误', 'SRT format error'],
    VTT_HEADER_MISSING: ['WebVTT 缺少 WEBVTT 头', 'WebVTT header missing'],
    EMPTY_SUBTITLE: ['字幕为空', 'Subtitle is empty'],
    SUBTITLE_FILE_TOO_LARGE: ['字幕文件过大', 'Subtitle file too large'],
  };
  const m = map[code];
  if (m) return t(m[0], m[1]);
  if (code.startsWith('END_BEFORE_START') || code.startsWith('NEGATIVE_TIME'))
    return t('字幕时间无效（负时间或结束早于开始）', 'Invalid subtitle timing (negative or end before start)');
  if (code.startsWith('UNSUPPORTED_FORMAT:')) return t(`当前浏览器无法播放该格式（${code.split(':')[1]}），不会伪造支持`, `This browser cannot play this format (${code.split(':')[1]}); no fake support`);
  return code;
}

function fmtTime(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function fmtBytes(n: number): string {
  if (n > 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GiB';
  if (n > 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MiB';
  if (n > 1024) return (n / 1024).toFixed(0) + ' KiB';
  return n + ' B';
}

export function AudioWorkspace({ t, owner, pausePlayback }: { t: T; owner: string; pausePlayback: () => Promise<void> }) {
  const [view, setView] = useState<'library' | 'import' | 'player'>('library');
  const [books, setBooks] = useState<AudioBookMeta[]>([]);
  const [bookAssets, setBookAssets] = useState<Record<string, AudioAsset[]>>({});
  const [textBooks, setTextBooks] = useState<TextBookMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);

  // Import state
  const [files, setFiles] = useState<File[]>([]);
  const [preview, setPreview] = useState<AudioImportPreview>();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number }>({ done: 0, total: 0 });
  const [importError, setImportError] = useState('');
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [language, setLanguage] = useState('zh-Hans');
  const [previewAudioUrl, setPreviewAudioUrl] = useState<string>();
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewUrlRef = useRef<string | undefined>(undefined);

  // Player state
  const [playerBook, setPlayerBook] = useState<AudioBookMeta>();
  const [chapters, setChapters] = useState<StoredAudioChapter[]>([]);
  const [chapterIndex, setChapterIndex] = useState(0);
  const [rangeIndex, setRangeIndex] = useState(0);
  const [assets, setAssets] = useState<AudioAsset[]>([]);
  const [currentAsset, setCurrentAsset] = useState<AudioAsset>();
  const [currentRange, setCurrentRange] = useState<MediaRange>();
  const [playing, setPlaying] = useState(false);
  const [currentMs, setCurrentMs] = useState(0);
  const [rangeDurationMs, setRangeDurationMs] = useState(0);
  const [rate, setRate] = useState(1);
  const [missing, setMissing] = useState(false);
  const [subtitleTracks, setSubtitleTracks] = useState<SubtitleTrack[]>([]);
  const [activeSubtitleId, setActiveSubtitleId] = useState<string>('');
  const [subtitleMessage, setSubtitleMessage] = useState('');
  const [linkedText, setLinkedText] = useState<TextBookMeta>();
  const [linkTextId, setLinkTextId] = useState('');
  const [sleepMinutes, setSleepMinutes] = useState(0);
  const [sleepStartedAt, setSleepStartedAt] = useState(0);
  const [sleepRemaining, setSleepRemaining] = useState(0);
  const [advanced, setAdvanced] = useState(false);
  const [replaceAssetId, setReplaceAssetId] = useState('');
  const [rangeLabel, setRangeLabel] = useState('');
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | undefined>(undefined);
  const playingRef = useRef(false);
  playingRef.current = playing;
  const currentMsRef = useRef(0);
  currentMsRef.current = currentMs;

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setView('library');
    setPlayerBook(undefined);
    setError('');
    setNotice('');
    void (async () => {
      const list = await listAudioBooks(owner);
      const map: Record<string, AudioAsset[]> = {};
      for (const b of list) map[b.id] = await getAudioAssets(owner, b.id);
      const texts = await listTextBooks(owner);
      if (!alive) return;
      setBooks(list);
      setBookAssets(map);
      setTextBooks(texts);
      setLoading(false);
    })();
    return () => {
      alive = false;
      releaseObjectUrl();
      stopPreview();
    };
  }, [owner, refresh]);

  function releaseObjectUrl() {
    const a = audioRef.current;
    if (a) {
      a.onended = null;
      a.ontimeupdate = null;
      a.onloadedmetadata = null;
      a.onerror = null;
      a.pause();
      a.removeAttribute('src');
      a.load();
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = undefined;
    }
  }
  function stopPreview() {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
    }
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = undefined;
    }
    setPreviewAudioUrl(undefined);
  }
  useEffect(() => () => {
    releaseObjectUrl();
    stopPreview();
  }, []);
  // Separate effect release on unmount cleanup only (functions stable enough via refs)

  async function refreshLists() {
    setRefresh((x) => x + 1);
  }

  // ---------------- Import ----------------
  function pickFiles(list: FileList | File[] | null) {
    if (!list) return;
    const arr = Array.from(list);
    setFiles(arr);
    setPreview(undefined);
    setImportError('');
    setProgress({ done: 0, total: 0 });
  }
  async function runPrepare() {
    if (!files.length) {
      setImportError(t('请选择音频文件', 'Choose audio files'));
      return;
    }
    setBusy(true);
    setImportError('');
    setPreview(undefined);
    setProgress({ done: 0, total: files.length });
    try {
      const p = await prepareAudioImport(owner, files, language, (done, total) => setProgress({ done, total }));
      setPreview(p);
      setTitle(p.title);
      setAuthor(p.author);
    } catch (e) {
      setImportError(errLabel(audioErrorCode(e), t));
    } finally {
      setBusy(false);
    }
  }
  function moveCandidate(id: string, dir: -1 | 1) {
    setPreview((p) => {
      if (!p) return p;
      const arr = [...p.candidates];
      const i = arr.findIndex((c) => c.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= arr.length) return p;
      [arr[i], arr[j]] = [arr[j]!, arr[i]!];
      return { ...p, candidates: arr };
    });
  }
  function removeCandidate(id: string) {
    setPreview((p) => (p ? { ...p, candidates: p.candidates.filter((c) => c.id !== id) } : p));
  }
  function previewCandidateAudio(c: AudioImportCandidate) {
    stopPreview();
    const url = URL.createObjectURL(c.file);
    previewUrlRef.current = url;
    setPreviewAudioUrl(url);
    const audio = new Audio(url);
    previewAudioRef.current = audio;
    void audio.play().catch(() => setImportError(t('浏览器无法播放此预览（格式可能不受支持）', 'Browser could not preview this file')));
  }
  async function confirmAudioImport() {
    if (!preview) return;
    setBusy(true);
    setImportError('');
    try {
      const preImages = preview.candidates.filter((c) => c.playable);
      for (const c of preImages) {
        const pre = await storagePrecheck(c.sizeBytes);
        if (!pre.ok) {
          setImportError(errLabel(pre.reason ?? 'QUOTA_PRECHECK_FAILED', t));
          return;
        }
      }
      setProgress({ done: 0, total: preImages.reduce((n, c) => n + c.sizeBytes, 0) || 1 });
      const effective: AudioImportPreview = { ...preview, title, author, language };
      const saved = await saveAudioBook(owner, effective, { title, author, language }, (written, total) =>
        setProgress({ done: written, total }),
      );
      if (!saved.ok) {
        setImportError(errLabel(saved.error.code, t));
        return;
      }
      stopPreview();
      setFiles([]);
      setPreview(undefined);
      await refreshLists();
      setView('library');
      setNotice(t('原声音频已保存在本机（原始文件不可变、未重编码、未上传）', 'Original audio saved locally (immutable source, not re-encoded, never uploaded)'));
    } catch (e) {
      setImportError(errLabel(audioErrorCode(e), t));
    } finally {
      setBusy(false);
    }
  }

  // ---------------- Player ----------------
  async function openBook(bookId: string) {
    releaseObjectUrl();
    playStateSet(false);
    const book = await getAudioBook(owner, bookId);
    if (!book) {
      setError(t('音频书不存在', 'Audio book not found'));
      return;
    }
    const [chs, as, tracks, prog] = await Promise.all([
      getAudioChapters(owner, bookId),
      getAudioAssets(owner, bookId),
      listSubtitleTracks(owner, bookId),
      getAudioProgress(owner, bookId),
    ]);
    const linked = book.linkedTextBookId ? await listTextBooks(owner).then((xs) => xs.find((x) => x.id === book.linkedTextBookId)) : undefined;
    setPlayerBook(book);
    setChapters(chs);
    setAssets(as);
    setSubtitleTracks(tracks);
    setActiveSubtitleId(tracks[0]?.id ?? book.subtitleTrackIds[0] ?? '');
    setLinkedText(linked);
    setLinkTextId(book.linkedTextBookId ?? '');
    const ci = Math.max(0, Math.min(chs.length - 1, prog?.chapterIndex ?? 0));
    setChapterIndex(ci);
    setRangeIndex(0);
    setAdvanced(false);
    setMissing(false);
    setView('player');
    await touchAudioBook(owner, bookId);
    const chapter = chs[ci];
    if (chapter) await loadChapterRange(book, chapter, 0, 0, false);
  }
  function playStateSet(v: boolean) {
    setPlaying(v);
  }
  async function saveProgressNow(book: AudioBookMeta, ci: number, ri: number, offsetMs: number) {
    const chapter = (await getAudioChapters(owner, book.id)).find((c) => c.index === ci);
    const r = chapter?.ranges[ri];
    const prog: AudioMediaProgress = {
      bookId: book.id,
      chapterIndex: ci,
      rangeIndex: ri,
      offsetInRangeMs: Math.max(0, offsetMs),
      absoluteMediaMs: (r?.startMs ?? 0) + Math.max(0, offsetMs) * rate,
      playbackRate: rate,
      updatedAt: Date.now(),
    };
    await saveAudioProgress(owner, prog);
  }
  async function loadChapterRange(
    book: AudioBookMeta,
    chapter: StoredAudioChapter,
    ri: number,
    offsetMs: number,
    autoplay: boolean,
  ) {
    releaseObjectUrl();
    playStateSet(false);
    const range = chapter.ranges[ri];
    if (!range) return;
    const asset = assets.find((a) => a.id === range.assetId);
    if (!asset) {
      setMissing(true);
      setError(t('缺少音源文件，请重新关联音源', 'Missing audio source; relink audio source'));
      return;
    }
    setCurrentAsset(asset);
    setCurrentRange(range);
    setRangeIndex(ri);
    setRangeDurationMs(Math.max(0, range.endMs - range.startMs));
    setRangeLabel(`第 ${chapter.index + 1} 章 · 范围 ${ri + 1}/${chapter.ranges.length}`);
    const blob = await getMediaBlob(owner, asset);
    if (!blob) {
      setMissing(true);
      setError(t('缺少原始音频文件（可能被浏览器清理），可在高级设置中重新关联音源，章节/字幕/进度将保留。', 'Original audio file missing; relink in advanced settings; chapters/subtitles/progress are preserved.'));
      return;
    }
    setMissing(false);
    const url = URL.createObjectURL(blob);
    objectUrlRef.current = url;
    const audio = audioRef.current ?? new Audio();
    audioRef.current = audio;
    audio.src = url;
    audio.playbackRate = rate;
    audio.onloadedmetadata = () => {
      const off = Math.max(0, Math.min(offsetMs, Math.max(0, (audio.duration || 0) * 1000 - 50)));
      try {
        audio.currentTime = (range.startMs + off) / 1000;
      } catch {
        /* ignore seek errors */
      }
      setRangeDurationMs(Math.max(0, Math.min(range.endMs, (audio.duration || 0) * 1000) - range.startMs));
      if (autoplay) void startPlayback();
    };
    audio.ontimeupdate = () => {
      const abs = Math.round(audio.currentTime * 1000);
      setCurrentMs(Math.max(0, abs));
    };
    audio.onended = () => {
      void handleRangeEnded(book, chapter, ri);
    };
    audio.onerror = () => {
      setError(t('音频解码/播放错误，可能格式不受支持或文件损坏', 'Audio decode/playback error (unsupported or corrupt)'));
      playStateSet(false);
    };
    // Pause position set after metadata; if already cached, try setting now.
    if (audio.readyState >= 1) audio.onloadedmetadata?.(new Event('loadedmetadata'));
  }
  async function handleRangeEnded(book: AudioBookMeta, chapter: StoredAudioChapter, ri: number) {
    if (ri + 1 < chapter.ranges.length) {
      await loadChapterRange(book, chapter, ri + 1, 0, true);
      return;
    }
    if (chapter.index + 1 < chapters.length) {
      const next = chapters[chapter.index + 1]!;
      setChapterIndex(next.index);
      await loadChapterRange(book, next, 0, 0, true);
      return;
    }
    playStateSet(false);
    await saveProgressNow(book, chapter.index, ri, rangeDurationMs);
  }
  async function startPlayback() {
    const book = playerBook;
    const chapter = chapters[chapterIndex];
    if (!book || !chapter) return;
    await pausePlayback();
    const audio = audioRef.current;
    if (!audio) return;
    if (!audio.src) {
      const range = chapter.ranges[rangeIndex];
      if (!range) return;
      await loadChapterRange(book, chapter, rangeIndex, currentMsRef.current - range.startMs, true);
      return;
    }
    audio.playbackRate = rate;
    try {
      await audio.play();
      playStateSet(true);
      if (sleepMinutes > 0 && !sleepStartedAt) setSleepStartedAt(Date.now());
    } catch {
      setError(t('浏览器阻止或无法播放音频', 'Browser blocked or could not play audio'));
    }
  }
  async function pausePlaybackLocal() {
    const book = playerBook;
    const chapter = chapters[chapterIndex];
    const range = chapter?.ranges[rangeIndex];
    const audio = audioRef.current;
    if (audio) {
      const absMs = Math.round(audio.currentTime * 1000);
      const offset = Math.max(0, absMs - (range?.startMs ?? 0));
      if (book && chapter) await saveProgressNow(book, chapter.index, rangeIndex, offset);
      audio.pause();
      // Release decoded/streaming resources; resume reloads from bounded storage.
      releaseObjectUrl();
    }
    playStateSet(false);
    setSleepStartedAt(0);
    setSleepRemaining(0);
  }
  async function seekToAbsolute(ms: number) {
    const book = playerBook;
    const chapter = chapters[chapterIndex];
    if (!book || !chapter) return;
    const range = chapter.ranges[rangeIndex];
    if (!range) return;
    if (ms < range.startMs || ms > range.endMs) {
      // find chapter/range containing absolute media time
      for (const c of chapters) {
        const ri = c.ranges.findIndex((r) => ms >= r.startMs && ms <= r.endMs);
        if (ri >= 0) {
          setChapterIndex(c.index);
          await loadChapterRange(book, c, ri, Math.max(0, ms - c.ranges[ri]!.startMs), playingRef.current);
          return;
        }
      }
    }
    const offset = Math.max(0, Math.min(range.endMs - range.startMs, ms - range.startMs));
    const audio = audioRef.current;
    if (audio) audio.currentTime = (range.startMs + offset) / 1000;
    setCurrentMs(range.startMs + offset);
    await saveProgressNow(book, chapter.index, rangeIndex, offset);
  }
  async function jumpChapter(index: number) {
    const book = playerBook;
    const chapter = chapters[index];
    if (!book || !chapter) return;
    const wasPlaying = playingRef.current;
    await pausePlaybackLocal();
    setChapterIndex(index);
    await loadChapterRange(book, chapter, 0, 0, wasPlaying);
  }
  async function changeRate(v: number) {
    setRate(v);
    if (audioRef.current) audioRef.current.playbackRate = v;
    if (playerBook) await saveProgressNow(playerBook, chapterIndex, rangeIndex, Math.max(0, currentMs - (currentRange?.startMs ?? 0)));
  }
  // Sleep timer tick
  useEffect(() => {
    if (!sleepMinutes || !sleepStartedAt) return;
    const tick = () => {
      const remaining = sleepTimerRemainingMs(sleepStartedAt, sleepMinutes, Date.now());
      setSleepRemaining(remaining);
      if (sleepTimerExpired(sleepStartedAt, sleepMinutes, Date.now())) {
        setSleepMinutes(0);
        void pausePlaybackLocal();
      }
    };
    const id = setInterval(tick, 1000);
    tick();
    return () => clearInterval(id);
  }, [sleepMinutes, sleepStartedAt]);

  async function importSubtitleFile(file: File) {
    if (!playerBook) return;
    setSubtitleMessage('');
    const parsed = await parseSubtitleFile(file);
    if (!parsed.ok) {
      setSubtitleMessage(errLabel(parsed.error, t));
      return;
    }
    const track: SubtitleTrack = {
      id: 'sub-' + crypto.randomUUID(),
      bookId: playerBook.id,
      chapterIndex,
      ...(currentAsset ? { assetId: currentAsset.id } : {}),
      language: playerBook.language,
      format: parsed.format,
      cues: parsed.cues,
      offsetMs: 0,
      source: 'original_subtitle',
      provenance: file.name,
    };
    const saved = await saveSubtitleTrack(owner, playerBook.id, track);
    if (!saved.ok) {
      setSubtitleMessage(errLabel(saved.error.code, t));
      return;
    }
    const updated = await getAudioBook(owner, playerBook.id);
    if (updated) setPlayerBook(updated);
    setSubtitleTracks([...subtitleTracks, saved.value]);
    setActiveSubtitleId(saved.value.id);
    setSubtitleMessage(
      `字幕已导入（${parsed.format.toUpperCase()}，${parsed.cues.length} 条）` +
        (saved.validation.warnings.length ? `；注意：${saved.validation.warnings.join('、')}；仅显示，可信切片=${saved.validation.trustedSlices}` : ''),
    );
  }
  async function updateSubtitleTrack(next: SubtitleTrack, message?: string) {
    const saved = await saveSubtitleTrack(owner, next.bookId, next);
    if (!saved.ok) {
      setSubtitleMessage(errLabel(saved.error.code, t));
      return;
    }
    setSubtitleTracks((list) => list.map((x) => (x.id === next.id ? saved.value : x)));
    setSubtitleMessage(message ?? `字幕已更新；可信切片=${saved.validation.trustedSlices}`);
  }
  async function linkTextBook() {
    if (!playerBook) return;
    if (!linkTextId) {
      await linkAudioToTextBook(owner, playerBook.id, undefined);
      const updated = await getAudioBook(owner, playerBook.id);
      if (updated) setPlayerBook(updated);
      setLinkedText(undefined);
      setNotice(t('已解除文本关联（原音频与文本均保留）', 'Text link removed (audio and text preserved)'));
      return;
    }
    const textBook = textBooks.find((x) => x.id === linkTextId);
    const ok = await linkAudioToTextBook(owner, playerBook.id, linkTextId, undefined, Boolean(textBook?.hasNative));
    if (!ok) {
      setError(t('关联文本失败', 'Failed to link text'));
      return;
    }
    const updated = await getAudioBook(owner, playerBook.id);
    if (updated) setPlayerBook(updated);
    setLinkedText(textBook);
    setNotice(
      t(
        '已按顺序关联本地文本（未验证语义对齐，不伪造双语/可信对齐能力）',
        'Linked local text in order (semantic alignment unverified; no fake bilingual/trusted alignment)',
      ),
    );
  }
  async function replaceAssetFile(file: File) {
    if (!playerBook) return;
    const assetId = replaceAssetId || assets[0]?.id;
    if (!assetId) return;
    const r = await replaceAudioAssetFile(owner, playerBook.id, assetId, file);
    if (!r.ok) {
      setError(errLabel(r.error.code, t));
      return;
    }
    const updatedAssets = await getAudioAssets(owner, playerBook.id);
    setAssets(updatedAssets);
    const updatedBook = await getAudioBook(owner, playerBook.id);
    if (updatedBook) setPlayerBook(updatedBook);
    setNotice(t('已替换/重新关联音源；章节范围、字幕与媒体进度保留', 'Audio source replaced/relinked; chapter ranges, subtitles and media progress preserved'));
    const chapter = chapters[chapterIndex];
    if (chapter) await loadChapterRange(updatedBook ?? playerBook, chapter, rangeIndex, Math.max(0, currentMs - (currentRange?.startMs ?? 0)), false);
  }
  async function mergeNextChapter() {
    if (!playerBook) return;
    const ok = await mergeStoredAudioChapters(owner, playerBook.id, chapterIndex);
    if (!ok) return;
    const [chs, updated] = await Promise.all([getAudioChapters(owner, playerBook.id), getAudioBook(owner, playerBook.id)]);
    setChapters(chs);
    if (updated) setPlayerBook(updated);
    setNotice(t('已合并下一音频章节的范围引用（未复制音频）', 'Merged next audio chapter range references (no audio duplicated)'));
  }
  async function backToLibrary() {
    await pausePlaybackLocal();
    await refreshLists();
    setView('library');
  }

  async function removeBook(book: AudioBookMeta) {
    if (!confirm(t(`删除本机音频书《${book.title}》？原始音频、字幕与媒体进度将删除，无法恢复。`, `Delete local audio book "${book.title}"? Original audio, subtitles and media progress will be removed.`))) return;
    releaseObjectUrl();
    await deleteAudioBook(owner, book.id);
    if (playerBook?.id === book.id) {
      setPlayerBook(undefined);
      setView('library');
    }
    await refreshLists();
    setNotice(t('已删除本机音频书与原始文件', 'Local audio book and original files deleted'));
  }

  const activeTrack = subtitleTracks.find((s) => s.id === activeSubtitleId && (s.chapterIndex === undefined || s.chapterIndex === chapterIndex));
  const activeCue = activeTrack ? activeCueAt(activeTrack.cues, currentMs, activeTrack.offsetMs) : undefined;

  // ---------------- Render ----------------
  if (view === 'player' && playerBook) {
    const chapter = chapters[chapterIndex];
    const rangeErrors = validateMediaRanges(chapters, assets);
    return (
      <section className="audioWorkspace awPlayer" aria-label={t('原声音频播放', 'Original audio playback')}>
        <div className="awHeader">
          <div>
            <button className="link" onClick={() => void backToLibrary()}>
              ← {t('返回音频书库', 'Back to audio library')}
            </button>
            <h1>{playerBook.title}</h1>
            <small>
              {playerBook.author || t('未知作者', 'Unknown author')} · {playerBook.language} · {t('原声', 'Original audio')} · {playerBook.assetCount} {t('个独立资产', 'assets')}
            </small>
          </div>
          <div className="awActions">
            <button onClick={() => setAdvanced((v) => !v)}>{advanced ? t('收起高级设置', 'Hide advanced') : t('高级设置', 'Advanced')}</button>
            <a className="awLinkButton" href="#texts">{t('文本工作区', 'Text workspace')}</a>
          </div>
        </div>
        {notice && <p className="awNote" role="status">{notice}</p>}
        <p className="awNote" role="note">
          {t('原声默认仅保存在本机；未识别/未对齐时只记录独立媒体进度，不伪造句级语义锚点、双语对齐或可信学习进度。', 'Original audio stays local; without ASR/alignment only independent media progress is recorded; no fake sentence anchors, bilingual alignment or trusted learning progress.')}
        </p>
        {error && <p className="awError" role="alert">{error}</p>}
        {rangeErrors.length > 0 && <p className="awWarn" role="alert">{rangeErrors.join(', ')}</p>}
        {missing && (
          <div className="awWarn">
            {t('音源文件缺失：', 'Audio source missing: ')}
            <label className="awLinkButton">
              {t('重新关联音源文件', 'Relink audio file')}
              <input type="file" accept="audio/*,.mp3,.wav,.flac,.m4a,.aac,.ogg,.opus,.m4b" aria-label="Relink audio source" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void replaceAssetFile(f); }} />
            </label>
          </div>
        )}
        <div className="awPlayerBox">
          <audio ref={audioRef} preload="metadata" />
          <div className="awNow">
            <strong>{chapter?.title ?? '—'}</strong>
            <small>{rangeLabel} · {t('资产', 'Asset')}: {currentAsset?.fileName ?? '—'}</small>
            <small>
              {t('媒体位置', 'Media position')} {fmtTime(currentMs - (currentRange?.startMs ?? 0))} / {fmtTime(rangeDurationMs)}
              {currentRange ? ` · ${t('范围', 'range')} ${fmtTime(currentRange.startMs)}–${fmtTime(currentRange.endMs)}` : ''}
            </small>
          </div>
          {activeCue && (
            <div className="awSubtitle" aria-live="polite">
              {activeCue.text}
            </div>
          )}
          <input
            type="range"
            aria-label="Audio seek"
            min={currentRange?.startMs ?? 0}
            max={Math.max((currentRange?.startMs ?? 0) + 1, currentRange?.endMs ?? 1)}
            step={100}
            value={Math.max(currentRange?.startMs ?? 0, Math.min(currentRange?.endMs ?? 1, currentMs))}
            onChange={(e) => void seekToAbsolute(Number(e.target.value))}
          />
          <div className="awControls">
            <button aria-label="Previous audio chapter" disabled={chapterIndex <= 0} onClick={() => void jumpChapter(Math.max(0, chapterIndex - 1))}>
              {t('上一章', 'Prev chapter')}
            </button>
            {playing ? (
              <button className="awPrimary" aria-label="Pause local audio" onClick={() => void pausePlaybackLocal()}>
                {t('暂停（释放资源）', 'Pause (release)')}
              </button>
            ) : (
              <button className="awPrimary" aria-label="Play local audio" onClick={() => void startPlayback()}>
                {t('播放 / 继续', 'Play / resume')}
              </button>
            )}
            <button aria-label="Next audio chapter" disabled={chapterIndex >= chapters.length - 1} onClick={() => void jumpChapter(Math.min(chapters.length - 1, chapterIndex + 1))}>
              {t('下一章', 'Next chapter')}
            </button>
            <button aria-label="Seek back 15s" onClick={() => void seekToAbsolute(Math.max(currentRange?.startMs ?? 0, currentMs - 15000))}>-15s</button>
            <button aria-label="Seek forward 15s" onClick={() => void seekToAbsolute(Math.min(currentRange?.endMs ?? currentMs + 15000, currentMs + 15000))}>+15s</button>
            <label>
              {t('变速', 'Rate')}
              <select aria-label="Audio playback rate" value={rate} onChange={(e) => void changeRate(Number(e.target.value))}>
                {[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => (
                  <option key={r} value={r}>{r}x</option>
                ))}
              </select>
            </label>
            <label>
              {t('睡眠定时', 'Sleep timer')}
              <select aria-label="Audio sleep timer" value={sleepMinutes} onChange={(e) => { const m = Number(e.target.value); setSleepMinutes(m); setSleepStartedAt(m ? Date.now() : 0); }}>
                <option value={0}>{t('关闭', 'Off')}</option>
                {[5, 15, 30, 60].map((m) => (
                  <option key={m} value={m}>{m} {t('分钟', 'min')}</option>
                ))}
              </select>
            </label>
            {sleepMinutes > 0 && <small aria-label="Sleep timer remaining">{fmtTime(sleepRemaining)}</small>}
          </div>
          <label>
            {t('章节导航', 'Chapter navigation')}
            <select aria-label="Audio chapter select" value={chapterIndex} onChange={(e) => void jumpChapter(Number(e.target.value))}>
              {chapters.map((c) => (
                <option key={c.index} value={c.index}>
                  {c.index + 1}. {c.title}
                </option>
              ))}
            </select>
          </label>
          <div className="awActions">
            <button onClick={() => void mergeNextChapter()} disabled={chapterIndex >= chapters.length - 1}>{t('合并下一章（范围引用）', 'Merge next chapter (range refs)')}</button>
          </div>
          <div className="awActions">
            <label className="awInline">
              {t('字幕轨道', 'Subtitle track')}
              <select aria-label="Subtitle track" value={activeSubtitleId} onChange={(e) => setActiveSubtitleId(e.target.value)}>
                <option value="">{t('无', 'None')}</option>
                {subtitleTracks.filter((s) => s.chapterIndex === undefined || s.chapterIndex === chapterIndex).map((s) => (
                  <option key={s.id} value={s.id}>{s.format.toUpperCase()} · {s.cues.length} {t('条', 'cues')} ({s.source})</option>
                ))}
              </select>
            </label>
            <label className="awLinkButton">
              {t('导入字幕 (SRT/VTT/LRC)', 'Import subtitle (SRT/VTT/LRC)')}
              <input type="file" accept=".srt,.vtt,.lrc,text/plain" aria-label="Import subtitle file" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void importSubtitleFile(f); }} />
            </label>
          </div>
          {subtitleMessage && <p className="awNote" role="status">{subtitleMessage}</p>}
          {activeTrack && (
            <div className="awSubPanel">
              <div className="awActions">
                <label className="awInline">
                  {t('整体时间偏移(ms)', 'Global offset (ms)')}
                  <input type="number" aria-label="Subtitle offset ms" value={activeTrack.offsetMs} onChange={(e) => void updateSubtitleTrack({ ...activeTrack, offsetMs: Number(e.target.value) || 0, source: 'user_corrected' })} />
                </label>
                <button onClick={() => void updateSubtitleTrack(confirmSubtitleCuesTrack(activeTrack))}>{t('确认字幕时间', 'Confirm subtitle times')}</button>
                {activeCue && (
                  <>
                    <button onClick={() => void updateSubtitleTrack(correctSubtitleCue(activeTrack, activeCue.index, { startMs: activeCue.startMs - 100, endMs: activeCue.endMs - 100 }), '当前字幕时间 -100ms（用户校正）')}>{t('当前字幕 -100ms', 'Current -100ms')}</button>
                    <button onClick={() => void updateSubtitleTrack(correctSubtitleCue(activeTrack, activeCue.index, { startMs: activeCue.startMs + 100, endMs: activeCue.endMs + 100 }), '当前字幕时间 +100ms（用户校正）')}>{t('当前字幕 +100ms', 'Current +100ms')}</button>
                  </>
                )}
              </div>
              <small>{t('状态：原始字幕时间 vs 用户确认；重叠合法但仅用于显示，不提供可信切片。', 'States: original subtitle time vs user confirmed; overlaps allowed for display only, not trusted slices.')}</small>
              <div className="awCueList">
                {activeTrack.cues.slice(0, 120).map((c) => (
                  <button key={c.index} className={activeCue?.index === c.index ? 'active' : ''} onClick={() => void seekToAbsolute((currentRange?.startMs ?? 0) + c.startMs + activeTrack.offsetMs)}>
                    {fmtTime(c.startMs + activeTrack.offsetMs)}–{fmtTime(c.endMs + activeTrack.offsetMs)} · [{c.status}] {c.text}
                  </button>
                ))}
                {activeTrack.cues.length > 120 && <small>{t(`仅显示前 120 条（共 ${activeTrack.cues.length} 条）`, `Showing first 120 of ${activeTrack.cues.length}`)}</small>}
              </div>
            </div>
          )}
        </div>
        {advanced && (
          <div className="awAdvanced">
            <h3>{t('关联文本、音源替换与状态', 'Text link, source replacement & status')}</h3>
            <div className="awActions">
              <label className="awInline">
                {t('关联本地文本', 'Link local text')}
                <select aria-label="Link text book" value={linkTextId} onChange={(e) => setLinkTextId(e.target.value)}>
                  <option value="">{t('不关联', 'None')}</option>
                  {textBooks.map((tb) => (
                    <option key={tb.id} value={tb.id}>{tb.title} ({tb.chapterCount} {t('章', 'ch')})</option>
                  ))}
                </select>
              </label>
              <button onClick={() => void linkTextBook()}>{t('应用文本关联', 'Apply text link')}</button>
              {linkedText && (
                <small>
                  {t('已关联：', 'Linked: ')} {linkedText.title} · {t('可阅读', 'readable')}
                  {linkedText.hasNative ? t(' · 文本有双语（未验证与音频的语义对齐）', ' · text bilingual (audio semantic alignment unverified)') : ''}
                </small>
              )}
            </div>
            <div className="awActions">
              <label className="awInline">
                {t('替换/重新关联音源', 'Replace/relink audio source')}
                <select aria-label="Replace asset select" value={replaceAssetId || assets[0]?.id || ''} onChange={(e) => setReplaceAssetId(e.target.value)}>
                  {assets.map((a) => (
                    <option key={a.id} value={a.id}>{a.fileName} · {fmtBytes(a.sizeBytes)} · {fmtTime(a.durationMs)}</option>
                  ))}
                </select>
              </label>
              <label className="awLinkButton">
                {t('选择音频文件', 'Choose audio file')}
                <input type="file" accept="audio/*,.mp3,.wav,.flac,.m4a,.aac,.ogg,.opus,.m4b" aria-label="Replace audio source" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void replaceAssetFile(f); }} />
              </label>
              <small>{t('替换保留章节范围/字幕/媒体进度；原始新文件不可变。', 'Replacement preserves chapter ranges/subtitles/media progress; new original remains immutable.')}</small>
            </div>
            <ul className="awAssets">
              {assets.map((a) => (
                <li key={a.id}>
                  {a.fileName} · {fmtBytes(a.sizeBytes)} · {a.format} · {fmtTime(a.durationMs)} · {a.storage} · {t('原始不可变', 'immutable original')}
                </li>
              ))}
            </ul>
            <p className="awNote">
              {t('能力状态：待识别（ASR 未运行） · 待翻译（未运行） · 可信语义对齐：否；仅在对应资源齐备与用户授权/确认后才会开放多语言播放策略。', 'Capabilities: ASR pending (not run) · translation pending (not run) · trusted semantic alignment: no; only when resources exist and user authorizes/confirms.')}
            </p>
            <p className="awNote">
              {t('未来迁移路径：原声→语音活动检测→语音识别→校订→切句→对齐→翻译→母语辅助→TTS→人工确认；各环节可独立跳过/复用/局部重做，统一走服务中心执行器，当前不自动调用。', 'Future path: original → VAD → ASR → transcript edit → segmentation → alignment → translation → support → TTS → user confirmation; steps skip/reuse/redo independently via service executor; nothing auto-called now.')}
            </p>
          </div>
        )}
      </section>
    );
  }

  if (view === 'import') {
    return (
      <section className="audioWorkspace awImport" aria-label={t('导入音频', 'Import audio')}>
        <div className="awHeader">
          <div>
            <button className="link" onClick={() => { setView('library'); stopPreview(); }}>← {t('返回音频书库', 'Back to audio library')}</button>
            <h1>{t('导入本地原声音频', 'Import local original audio')}</h1>
            <small>{t('支持 MP3/WAV/FLAC/M4A/AAC/OGG/OPUS/M4B（取决于浏览器实际解码能力）；原声仅存本机、不重编码、不自动上传。可先导入音频立即收听，之后再到文本工作区补充原文或在此导入字幕。', 'Supports MP3/WAV/FLAC/M4A/AAC/OGG/OPUS/M4B as supported by this browser; audio stays local, is not re-encoded or auto-uploaded. Import audio first and listen, add text later or subtitles here.')}</small>
          </div>
        </div>
        {notice && <p className="awNote" role="status">{notice}</p>}
        {importError && <p className="awError" role="alert">{importError}</p>}
        <div
          className="awDrop"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); pickFiles(e.dataTransfer.files); }}
        >
          <label>
            {t('选择音频文件（可多选）或拖放到此处', 'Choose audio files (multiple) or drop here')}
            <input
              type="file"
              multiple
              accept="audio/*,.mp3,.wav,.flac,.m4a,.aac,.ogg,.opus,.m4b"
              aria-label="Audio import files"
              onChange={(e) => { const f = e.target.files; pickFiles(f); e.target.value = ''; }}
            />
          </label>
          {files.length > 0 && (
            <ul className="awFileList">
              {[...files].sort((a, b) => naturalCompare(a.name, b.name)).map((f, i) => (
                <li key={`${f.name}-${f.size}-${i}`}>{i + 1}. {f.name} · {fmtBytes(f.size)}</li>
              ))}
            </ul>
          )}
        </div>
        <div className="awFormGrid">
          <label>{t('书名（可改）', 'Title')}<input aria-label="Audio title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('解析后自动填入，可修改', 'Auto-filled after parse')} /></label>
          <label>{t('作者（可改）', 'Author')}<input aria-label="Audio author" value={author} onChange={(e) => setAuthor(e.target.value)} /></label>
          <label>{t('语言', 'Language')}<select aria-label="Audio language" value={language} onChange={(e) => setLanguage(e.target.value)}>{LANG_OPTIONS.map(([c, l]) => <option key={c} value={c}>{l} ({c})</option>)}</select></label>
        </div>
        <div className="awActions">
          <button className="awPrimary" onClick={() => void runPrepare()} disabled={busy || !files.length}>{busy && !preview ? t('解析中…', 'Preparing…') : t('解析并预览', 'Parse & preview')}</button>
          {busy && progress.total > 0 && (
            <span className="awProgress"><progress value={progress.done} max={progress.total} aria-label="Audio import progress" /> {Math.min(100, Math.round((progress.done / Math.max(1, progress.total)) * 100))}%</span>
          )}
          <button onClick={() => { stopPreview(); setFiles([]); setPreview(undefined); setImportError(''); setView('library'); }}>{t('取消导入', 'Cancel import')}</button>
        </div>
        {preview && (
          <div className="awPreview">
            <h2>{t('导入前预览与排序', 'Preview & ordering')}</h2>
            {preview.warnings.length > 0 && <ul className="awWarnings">{preview.warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
            <div className="awCandidateList">
              {preview.candidates.map((c, i) => (
                <div key={c.id} className={`awCandidate ${c.error ? 'bad' : ''}`}>
                  <div>
                    <b>{i + 1}. {c.fileName}</b>
                    <small>{fmtBytes(c.sizeBytes)} · {c.format.toUpperCase()} · {c.durationMs !== null ? fmtTime(c.durationMs) : t('时长不可读', 'duration unavailable')} · {c.playable ? t('可播放', 'playable') : t('不可播放', 'unplayable')}{c.error ? ` · ${errLabel(c.error, t)}` : ''}{c.duplicateOf ? ` · ${t('重复文件', 'duplicate')}` : ''}</small>
                    {c.metadata?.title && <small>{t('标签：', 'Tag: ')} {c.metadata.title}{c.metadata.artist ? ' · ' + c.metadata.artist : ''}</small>}
                    {c.metadata?.coverDataUrl && <img className="awCover" src={c.metadata.coverDataUrl} alt="" />}
                  </div>
                  <div className="awActions">
                    {c.playable && <button onClick={() => previewCandidateAudio(c)}>{t('播放预览', 'Preview')}</button>}
                    {previewAudioUrl && <button onClick={stopPreview}>{t('停止预览', 'Stop preview')}</button>}
                    <button aria-label={`Move audio up ${i + 1}`} disabled={i === 0} onClick={() => moveCandidate(c.id, -1)}>↑</button>
                    <button aria-label={`Move audio down ${i + 1}`} disabled={i === preview.candidates.length - 1} onClick={() => moveCandidate(c.id, 1)}>↓</button>
                    <button aria-label={`Remove audio ${i + 1}`} onClick={() => removeCandidate(c.id)}>×</button>
                  </div>
                </div>
              ))}
            </div>
            <div className="awActions">
              <button className="awPrimary" aria-label="Confirm audio import" disabled={busy || !preview.candidates.some((c) => c.playable)} onClick={() => void confirmAudioImport()}>
                {busy ? t('正在写入本机…', 'Writing locally…') : t('确认导入到本机', 'Confirm local import')}
              </button>
              <button onClick={() => setPreview(undefined)}>{t('取消预览', 'Cancel preview')}</button>
            </div>
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="audioWorkspace" aria-label={t('音频工作区', 'Audio workspace')}>
      <div className="awHeader">
        <div>
          <span className="awKicker">{t('原声资产 · 本地优先 · 不重编码', 'Original audio · local-first · no re-encode')}</span>
          <h1>{t('我的音频书库', 'My audio library')}</h1>
          <p>{t('导入你自己的原声音频并本地收听；支持先音频后文本、后字幕。原声只保存在本机，不自动上传或调用任何 AI 服务。', 'Import your own original audio and listen locally; add text/subtitles later. Audio stays local; no uploads or AI calls.')}</p>
        </div>
        <div className="awActions">
          <a className="awLinkButton" href="#texts">{t('导入文字', 'Import text')}</a>
          <button className="awPrimary" onClick={() => { setView('import'); setImportError(''); setPreview(undefined); }}>+ {t('导入音频', 'Import audio')}</button>
          <a className="awLinkButton" href="#texts">{t('导入文字与音频', 'Import text & audio')}</a>
          <a className="awLinkButton" href="#library">{t('导入已有内容包', 'Import existing package')}</a>
        </div>
      </div>
      {notice && <p className="awNote" role="status">{notice}</p>}
      {error && <p className="awError" role="alert">{error}</p>}
      {loading ? (
        <p>{t('正在读取本地音频书库…', 'Loading local audio library…')}</p>
      ) : books.length === 0 ? (
        <div className="awEmpty">
          <h2>{t('还没有本地音频书', 'No local audio books yet')}</h2>
          <p>{t('点击“导入音频”选择 MP3/WAV/FLAC/M4A 等本地文件即可收听；无需注册或 API Key。', 'Click Import audio to choose local MP3/WAV/FLAC/M4A etc.; no signup or API key needed.')}</p>
          <button className="awPrimary" onClick={() => setView('import')}>{t('导入第一本音频书', 'Import your first audio book')}</button>
        </div>
      ) : (
        <div className="awBookGrid">
          {books.map((b) => {
            const as = bookAssets[b.id] ?? [];
            const cover = as.find((a) => a.metadata?.coverDataUrl)?.metadata?.coverDataUrl;
            const linked = textBooks.find((x) => x.id === b.linkedTextBookId);
            return (
              <article key={b.id} className="awBookCard" data-audio-book-id={b.id}>
                <div className="awCoverBox">{cover ? <img src={cover} alt="" /> : <span>{b.title.slice(0, 1)}</span>}</div>
                <div className="awBookInfo">
                  <h2>{b.title}</h2>
                  <small>{b.author || t('未知作者', 'Unknown author')} · {b.language}</small>
                  <div className="awBadges">
                    <span className="awBadge ok">{t('可收听', 'Listenable')}</span>
                    <span className="awBadge">{b.chapterCount} {t('章', 'ch')}</span>
                    <span className="awBadge">{b.assetCount} {t('个独立资产', 'assets')}</span>
                    <span className="awBadge">{t('有效播放时长', 'Effective play')} {fmtTime(b.totalChapterDurationMs)}</span>
                    <span className="awBadge">{t('独立内容时长', 'Distinct content')} {fmtTime(b.distinctAssetDurationMs)}</span>
                    <span className="awBadge">{b.capabilities.subtitles ? t('有字幕', 'Subtitles') : t('无字幕', 'No subtitles')}</span>
                    <span className="awBadge">{linked ? t('可阅读（文本已关联）', 'Readable (linked text)') : t('未关联文本', 'No text linked')}</span>
                    {linked?.hasNative && <span className="awBadge">{t('文本有双语', 'Text bilingual')}</span>}
                    <span className="awBadge warn">{t('待识别 / 待翻译', 'ASR / translation pending')}</span>
                    <span className="awBadge">{t('可信对齐：否', 'Trusted alignment: no')}</span>
                  </div>
                  <small className="awCap">{t('原始音频不可变（OPFS 流式 / IDB Blob 回退）；不按句复制音频；仅媒体进度独立保存。', 'Original audio immutable (OPFS streaming / IDB Blob fallback); no per-sentence copies; media progress separate.')}</small>
                  <div className="awActions">
                    <button className="awPrimary" onClick={() => void openBook(b.id)}>{t('打开收听', 'Open & listen')}</button>
                    <button className="danger" onClick={() => void removeBook(b)}>{t('删除', 'Delete')}</button>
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

function confirmSubtitleCuesTrack(track: SubtitleTrack): SubtitleTrack {
  return { ...track, cues: confirmSubtitleCues(track.cues), source: 'user_corrected' };
}
