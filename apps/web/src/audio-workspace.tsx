import { useEffect, useMemo, useRef, useState } from 'react';
import {
  buildSubtitleCueIndex,
  clampMediaProgress,
  confirmSubtitleCues,
  correctSubtitleCue,
  naturalCompare,
  restoreMediaProgress,
  sleepTimerExpired,
  subtitleCueAtIndex,
  subtitleCuePage,
  subtitleCueSearch,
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
  claimAudioProgressOwnership,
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
import { AudioTranscriptionPanel } from './audio-transcription.tsx';

type T = (zh: string, en: string) => string;
const AUDIO_WRITER_ID = typeof crypto !== 'undefined' && crypto.randomUUID ? 'tab-' + crypto.randomUUID() : 'tab-local';
function assetVersionsMap(list: readonly AudioAsset[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const a of list) out[a.id] = a.contentSha256 ?? a.storageKey;
  return out;
}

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
  if (code.startsWith('END_BEFORE_START') || code.startsWith('NON_POSITIVE_DURATION') || code.startsWith('NEGATIVE_TIME') || code.startsWith('NON_FINITE_TIME') || code.startsWith('INVALID_CUE_INDEX'))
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
  const [cuePageOffset, setCuePageOffset] = useState(0);
  const [cueQuery, setCueQuery] = useState('');
  const [cueSearchOffset, setCueSearchOffset] = useState(0);
  const [followCue, setFollowCue] = useState(true);
  const [jumpCue, setJumpCue] = useState('');
  const [jumpTime, setJumpTime] = useState('');
  const [lastBoundaryMs, setLastBoundaryMs] = useState<number | null>(null);
  const [lastPersistAt, setLastPersistAt] = useState<number | null>(null);
  const [rangeSwitches, setRangeSwitches] = useState(0);
  const [needsReview, setNeedsReview] = useState(false);
  const [pendingReplace, setPendingReplace] = useState<{ file: File; detail?: string } | undefined>(undefined);
  const [replaceAssetId, setReplaceAssetId] = useState('');
  const [rangeLabel, setRangeLabel] = useState('');
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | undefined>(undefined);
  const clipEndRef = useRef<number | null>(null);
  const audioGenRef = useRef(0);
  const persistChainRef = useRef<Promise<void>>(Promise.resolve());
  const lastPersistRef = useRef(0);
  const mountedRef = useRef(true);
  const unresolvedProgressRef = useRef(false);
  type PlaybackRuntime = {
    book?: AudioBookMeta;
    chapters: StoredAudioChapter[];
    assets: AudioAsset[];
    chapterIndex: number;
    rangeIndex: number;
    assetId?: string | undefined;
    rangeStartMs: number;
    rangeEndMs: number;
    offsetInRangeMs: number;
    rate: number;
    generation: number;
    playing: boolean;
    audio?: HTMLAudioElement | undefined;
    objectUrl?: string | undefined;
    ready: boolean;
    owned: boolean;
    writerFence?: number | undefined;
    progressRevision?: number | undefined;
    rangeId?: string | undefined;
    assetVersion?: string | undefined;
  };
  const runtimeRef = useRef<PlaybackRuntime>({
    chapters: [], assets: [], chapterIndex: 0, rangeIndex: 0,
    rangeStartMs: 0, rangeEndMs: 0, offsetInRangeMs: 0, rate: 1, generation: 0, playing: false, ready: false, owned: false,
  });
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

  // ---------------- Player (runtime identity + MediaRange boundary controlled) ----------------
  function currentRuntimeOffsetMs(): number {
    const rt = runtimeRef.current;
    const audio = rt.audio;
    if (audio && audio.readyState >= 1 && Number.isFinite(audio.currentTime)) {
      const mediaMs = Math.round(audio.currentTime * 1000);
      return Math.max(0, Math.min(Math.max(0, rt.rangeEndMs - rt.rangeStartMs), mediaMs - rt.rangeStartMs));
    }
    return rt.offsetInRangeMs;
  }
  function snapshotProgress(rt: PlaybackRuntime): AudioMediaProgress | undefined {
    if (!rt.book) return undefined;
    const chapter = rt.chapters[rt.chapterIndex];
    if (!chapter) return undefined;
    const clamped = clampMediaProgress(chapter, rt.rangeIndex, currentRuntimeOffsetMs(), rt.rate);
    const ts = Math.max(Date.now(), lastPersistRef.current + 1);
    lastPersistRef.current = ts;
    const currentRange = chapter.ranges[clamped.rangeIndex];
    return {
      bookId: rt.book.id,
      chapterIndex: rt.chapterIndex,
      chapterId: chapter.id,
      rangeIndex: clamped.rangeIndex,
      rangeStartMs: currentRange?.startMs ?? rt.rangeStartMs,
      rangeEndMs: currentRange?.endMs ?? rt.rangeEndMs,
      ...(currentRange?.id ? { rangeId: currentRange.id } : {}),
      offsetInRangeMs: clamped.offsetInRangeMs,
      absoluteMediaMs: clamped.absoluteMediaMs,
      ...(clamped.assetId ? { assetId: clamped.assetId } : {}),
      ...(rt.assetVersion ? { assetVersion: rt.assetVersion } : {}),
      structureRevision: rt.book.structureRevision ?? 1,
      playbackRate: clamped.playbackRate,
      ...(needsReview ? { needsReview: true } : {}),
      ...(rt.progressRevision !== undefined ? { revision: rt.progressRevision } : {}),
      ...(rt.writerFence !== undefined ? { writerFence: rt.writerFence, writerId: AUDIO_WRITER_ID } : {}),
      updatedAt: ts,
    };
  }
  async function claimOwnership(): Promise<boolean> {
    const rt = runtimeRef.current;
    if (!rt.book) return false;
    if (rt.owned && rt.writerFence !== undefined) return true;
    const res = await claimAudioProgressOwnership(owner, rt.book.id, AUDIO_WRITER_ID);
    if (!res.ok) {
      if (mountedRef.current) setError(t('无法取得播放进度所有权：', 'Failed to claim progress ownership: ') + errLabel(res.error.code, t));
      return false;
    }
    rt.owned = true;
    rt.writerFence = res.writerFence;
    rt.progressRevision = res.revision;
    return true;
  }
  function persistProgressNow(sync = false): Promise<void> {
    const rt = runtimeRef.current;
    if (!rt.book || !rt.owned) return Promise.resolve();
    // R3-01: while saved progress is unresolved (no unique trusted mapping), never overwrite the
    // last trusted saved position with a temporary hint until the user explicitly seeks/jumps.
    if (unresolvedProgressRef.current) return Promise.resolve();
    const snap = snapshotProgress(rt);
    if (!snap) return Promise.resolve();
    if (sync) setLastPersistAt(snap.updatedAt);
    const ownerCapture = owner;
    persistChainRef.current = persistChainRef.current
      .catch(() => {})
      .then(async () => {
        try {
          const res = await saveAudioProgress(ownerCapture, snap);
          if (!res.ok) {
            if (res.error.code === 'STALE_WRITER' || res.error.code === 'PROGRESS_CONFLICT') {
              // Another tab took ownership or advanced the same progress; never overwrite it.
              runtimeRef.current.owned = false;
              runtimeRef.current.writerFence = undefined;
              stopAudioForSwitch();
              if (mountedRef.current) {
                setNotice(t('另一标签页已更新播放进度；本标签页已停止以免覆盖。', 'Another tab updated media progress; this tab stopped to avoid overwriting it.'));
                setError('');
              }
              return;
            }
            if (mountedRef.current) setError(t('保存媒体进度失败：', 'Failed to save media progress: ') + errLabel(res.error.code, t));
            return;
          }
          const current = runtimeRef.current;
          if (current.book?.id === snap.bookId) {
            current.progressRevision = res.revision;
            current.writerFence = res.writerFence;
          }
        } catch (e) {
          if (mountedRef.current) setError(t('保存媒体进度失败：', 'Failed to save media progress: ') + errLabel(audioErrorCode(e), t));
        }
      });
    return persistChainRef.current;
  }
  function stopAudioForSwitch() {
    clipEndRef.current = null;
    audioGenRef.current++;
    runtimeRef.current.generation = audioGenRef.current;
    runtimeRef.current.playing = false;
    runtimeRef.current.ready = false;
    const audio = runtimeRef.current.audio;
    if (audio) {
      audio.onloadedmetadata = null;
      audio.ontimeupdate = null;
      audio.onended = null;
      audio.onerror = null;
      audio.oncanplay = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    const url = runtimeRef.current.objectUrl ?? objectUrlRef.current;
    if (url) URL.revokeObjectURL(url);
    runtimeRef.current.objectUrl = undefined;
    objectUrlRef.current = undefined;
    playStateSet(false);
  }

  async function openBook(bookId: string) {
    // Persist previous book before switching (rapid book switch safe).
    if (runtimeRef.current.book && runtimeRef.current.book.id !== bookId) await persistProgressNow(true);
    stopAudioForSwitch();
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
    setCuePageOffset(0);
    setCueQuery('');
    setCueSearchOffset(0);
    setFollowCue(true);
    setAdvanced(false);
    setMissing(false);
    setSubtitleMessage('');
    setError('');
    setView('player');
    void touchAudioBook(owner, bookId);
    const restored = restoreMediaProgress(prog, chs, { assetVersions: assetVersionsMap(as) });
    const ci = Math.max(0, Math.min(chs.length - 1, restored.chapterIndex));
    const chapter = chs[ci];
    if (!chapter) return;
    runtimeRef.current.owned = false;
    runtimeRef.current.writerFence = undefined;
    runtimeRef.current.progressRevision = prog?.revision;
    unresolvedProgressRef.current = restored.unresolved === true;
    setNeedsReview(restored.needsReview || restored.unresolved === true);
    if (restored.unresolved || restored.needsReview) {
      setNotice(
        restored.unresolved
          ? t('原媒体进度指向的音源已不在当前结构中，进度待复核，未静默切换到其他音源。', 'Saved progress asset no longer exists in this structure; progress requires review and was not silently mapped to another asset.')
          : t('媒体进度已按稳定音源身份迁移，部分结构变化需要复核。', 'Media progress migrated by stable media identity; some structural changes require review.'),
      );
    }
    setChapterIndex(ci);
    setRangeIndex(restored.rangeIndex);
    setRate(restored.playbackRate);
    setCurrentMs(restored.absoluteMediaMs);
    setReaderOffsetForPlayback(restored.offsetInRangeMs);
    await loadRange(book, chs, as, ci, restored.rangeIndex, restored.offsetInRangeMs, false, restored.playbackRate);
  }
  const readerOffsetRef = useRef(0);
  function setReaderOffsetForPlayback(v: number) {
    readerOffsetRef.current = v;
  }
  function playStateSet(v: boolean) {
    setPlaying(v);
    runtimeRef.current.playing = v;
  }

  async function loadRange(
    book: AudioBookMeta,
    chapterList: StoredAudioChapter[],
    assetList: AudioAsset[],
    ci: number,
    ri: number,
    offsetMs: number,
    autoplay: boolean,
    rateOverride?: number,
  ) {
    stopAudioForSwitch();
    const gen = audioGenRef.current;
    const chapter = chapterList[ci];
    const range = chapter?.ranges[ri];
    const asset = range ? assetList.find((a) => a.id === range.assetId) : undefined;
    const rt = runtimeRef.current;
    rt.book = book;
    rt.chapters = chapterList;
    rt.assets = assetList;
    rt.chapterIndex = ci;
    rt.rangeIndex = ri;
    rt.rate = rateOverride ?? rt.rate ?? 1;
    rt.offsetInRangeMs = Math.max(0, offsetMs);
    rt.ready = false;
    if (!chapter || !range || !asset) {
      setMissing(true);
      setError(t('缺少音源文件，请重新关联音源', 'Missing audio source; relink audio source'));
      return;
    }
    rt.assetId = asset.id;
    rt.assetVersion = asset.contentSha256 ?? asset.storageKey;
    rt.rangeId = range.id;
    rt.rangeStartMs = range.startMs;
    rt.rangeEndMs = range.endMs;
    setCurrentAsset(asset);
    setCurrentRange(range);
    setRangeIndex(ri);
    setRangeDurationMs(Math.max(0, range.endMs - range.startMs));
    setRangeLabel(`第 ${chapter.index + 1} 章 · 范围 ${ri + 1}/${chapter.ranges.length}`);
    setCurrentMs(range.startMs + rt.offsetInRangeMs);
    const blob = await getMediaBlob(owner, asset);
    if (gen !== audioGenRef.current) return;
    if (!blob) {
      rt.ready = false;
      setMissing(true);
      setError(t('缺少原始音频文件（可能被浏览器清理），可在高级设置中重新关联音源，章节/字幕/进度将保留。', 'Original audio file missing; relink in advanced settings; chapters/subtitles/progress are preserved.'));
      return;
    }
    setMissing(false);
    const url = URL.createObjectURL(blob);
    rt.objectUrl = url;
    objectUrlRef.current = url;
    const audio = audioRef.current ?? new Audio();
    rt.audio = audio;
    audioRef.current = audio;
    audio.preload = 'metadata';
    audio.src = url;
    audio.playbackRate = rt.rate;
    audio.onloadedmetadata = () => {
      if (gen !== audioGenRef.current || !runtimeRef.current.audio) return;
      const mediaDurMs = Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : rt.rangeEndMs;
      const endMs = Math.min(rt.rangeEndMs, mediaDurMs > 0 ? mediaDurMs : rt.rangeEndMs);
      runtimeRef.current.rangeEndMs = endMs;
      setRangeDurationMs(Math.max(0, endMs - rt.rangeStartMs));
      const off = Math.max(0, Math.min(Math.max(0, endMs - rt.rangeStartMs - (autoplay && rt.offsetInRangeMs >= endMs - rt.rangeStartMs ? 0 : 0)), rt.offsetInRangeMs));
      try {
        audio.currentTime = (rt.rangeStartMs + off) / 1000;
      } catch {
        /* ignore seek errors */
      }
      rt.ready = true;
      if (autoplay) void startPlaybackInternal(gen);
    };
    audio.ontimeupdate = () => {
      if (gen !== audioGenRef.current || !runtimeRef.current.audio) return;
      const mediaMs = Math.round(audio.currentTime * 1000);
      const off = Math.max(0, Math.min(Math.max(0, rt.rangeEndMs - rt.rangeStartMs), mediaMs - rt.rangeStartMs));
      rt.offsetInRangeMs = off;
      setCurrentMs(rt.rangeStartMs + off);
      // Transcript segment playback stops at the selected media range end without advancing story.
      if (clipEndRef.current !== null && mediaMs >= clipEndRef.current - 10) {
        clipEndRef.current = null;
        stopAudioForSwitch();
        playStateSet(false);
        void persistProgressNow(true);
        return;
      }
      // MediaRange boundary control (half-open [start,end)): advance before whole-file ended.
      if (rt.ready && mediaMs >= rt.rangeEndMs - 5) {
        void handleRangeEnded(gen);
        return;
      }
      const now = Date.now();
      if (rt.playing && now - lastPersistRef.current >= 1000) void persistProgressNow();
    };
    audio.onended = () => {
      if (gen !== audioGenRef.current) return;
      void handleRangeEnded(gen);
    };
    audio.onerror = () => {
      if (gen !== audioGenRef.current) return;
      setError(t('音频解码/播放错误，可能格式不受支持或文件损坏', 'Audio decode/playback error (unsupported or corrupt file)'));
      playStateSet(false);
      runtimeRef.current.ready = false;
    };
    if (audio.readyState >= 1) audio.onloadedmetadata(new Event('loadedmetadata'));
  }
  async function startPlaybackInternal(gen: number) {
    const rt = runtimeRef.current;
    if (gen !== audioGenRef.current || !rt.audio || !rt.book) return;
    if (!(await claimOwnership())) return;
    if (gen !== audioGenRef.current) return;
    await pausePlayback();
    if (gen !== audioGenRef.current || !rt.audio) return;
    rt.audio.playbackRate = rt.rate;
    try {
      await rt.audio.play();
      if (gen !== audioGenRef.current) {
        rt.audio.pause();
        return;
      }
      playStateSet(true);
    } catch {
      if (gen === audioGenRef.current) setError(t('浏览器阻止或无法播放音频', 'Browser blocked or could not play audio'));
    }
  }
  async function handleRangeEnded(gen: number) {
    const rt = runtimeRef.current;
    if (gen !== audioGenRef.current || !rt.book) return;
    const boundaryErr = rt.audio && Number.isFinite(rt.audio.currentTime)
      ? Math.round(rt.audio.currentTime * 1000) - rt.rangeEndMs
      : 0;
    setLastBoundaryMs(boundaryErr);
    setRangeSwitches((n) => n + 1);
    const book = rt.book;
    const chaptersList = rt.chapters;
    const assetsList = rt.assets;
    const ci = rt.chapterIndex;
    const ri = rt.rangeIndex;
    const chapter = chaptersList[ci];
    if (!chapter) return;
    const wasPlaying = rt.playing;
    if (ri + 1 < chapter.ranges.length) {
      await loadRange(book, chaptersList, assetsList, ci, ri + 1, 0, wasPlaying, rt.rate);
      await persistProgressNow(true);
      return;
    }
    if (ci + 1 < chaptersList.length) {
      const next = ci + 1;
      setChapterIndex(next);
      await loadRange(book, chaptersList, assetsList, next, 0, 0, wasPlaying, rt.rate);
      await persistProgressNow(true);
      return;
    }
    // Final range/chapter: persist exact end then stop/release resources.
    rt.offsetInRangeMs = Math.max(0, rt.rangeEndMs - rt.rangeStartMs);
    rt.rangeEndMs = rt.rangeStartMs + rt.offsetInRangeMs;
    await persistProgressNow(true);
    stopAudioForSwitch();
    setCurrentMs(rt.rangeStartMs + rt.offsetInRangeMs);
  }
  async function startPlayback() {
    const rt = runtimeRef.current;
    if (!rt.book || !rt.assets.length) return;
    const chapter = rt.chapters[rt.chapterIndex];
    if (!chapter) return;
    const range = chapter.ranges[rt.rangeIndex];
    if (!range) return;
    if (!rt.audio || !rt.objectUrl) {
      const offset = rt.offsetInRangeMs >= range.endMs - range.startMs ? 0 : rt.offsetInRangeMs;
      await loadRange(rt.book, rt.chapters, rt.assets, rt.chapterIndex, rt.rangeIndex, offset, true, rt.rate);
      return;
    }
    await startPlaybackInternal(audioGenRef.current);
  }
  async function pausePlaybackLocal() {
    const rt = runtimeRef.current;
    if (!rt.book) {
      stopAudioForSwitch();
      return;
    }
    rt.offsetInRangeMs = currentRuntimeOffsetMs();
    if (rt.owned) await persistProgressNow(true);
    const media = rt.rangeStartMs + rt.offsetInRangeMs;
    stopAudioForSwitch();
    rt.offsetInRangeMs = currentRuntimeOffsetMs();
    setCurrentMs(media);
    void saveProgressLastTime(media);
  }
  function saveProgressLastTime(ms: number) {
    setCurrentMs(ms);
  }
  async function seekToMediaMs(ms: number, assetId?: string) {
    const rt = runtimeRef.current;
    const book = rt.book;
    const chapter = rt.chapters[rt.chapterIndex];
    if (!book || !chapter) return;
    if (!(await claimOwnership())) return;
    unresolvedProgressRef.current = false;
    setNeedsReview(false);
    // Locate by asset identity and range, not ambiguous global milliseconds.
    for (let ci = 0; ci < rt.chapters.length; ci++) {
      const c = rt.chapters[ci]!;
      const ri = c.ranges.findIndex((r) => (assetId ? r.assetId === assetId : r.assetId === rt.assetId) && ms >= r.startMs && ms <= r.endMs);
      if (ri >= 0) {
        const r = c.ranges[ri]!;
        const targetOffset = Math.max(0, Math.min(r.endMs - r.startMs, ms - r.startMs));
        if (ci === rt.chapterIndex && ri === rt.rangeIndex && rt.audio && rt.audio.hasAttribute('src')) {
          rt.offsetInRangeMs = targetOffset;
          rt.audio.currentTime = (r.startMs + targetOffset) / 1000;
          setCurrentMs(r.startMs + targetOffset);
          await persistProgressNow(true);
        } else {
          rt.offsetInRangeMs = currentRuntimeOffsetMs();
          await persistProgressNow(true);
          const wasPlaying = rt.playing;
          setChapterIndex(ci);
          await loadRange(book, rt.chapters, rt.assets, ci, ri, targetOffset, wasPlaying, rt.rate);
        }
        return;
      }
    }
    // Clamp within current range if outside range coordinates.
    const r = chapter.ranges[rt.rangeIndex];
    if (!r) return;
    const clamped = Math.max(r.startMs, Math.min(r.endMs, ms));
    await seekToMediaMs(clamped, r.assetId);
  }
  async function seekToAbsolute(ms: number) {
    await seekToMediaMs(ms, runtimeRef.current.assetId);
  }
  async function jumpRange(delta: number) {
    const rt = runtimeRef.current;
    const book = rt.book;
    const chapter = rt.chapters[rt.chapterIndex];
    if (!book || !chapter) return;
    const next = rt.rangeIndex + delta;
    if (next < 0 || next >= chapter.ranges.length) return;
    if (!(await claimOwnership())) return;
    await persistProgressNow(true);
    const wasPlaying = rt.playing;
    await loadRange(book, rt.chapters, rt.assets, rt.chapterIndex, next, 0, wasPlaying, rt.rate);
    unresolvedProgressRef.current = false;
    await persistProgressNow(true);
  }
  async function jumpChapter(index: number) {
    const rt = runtimeRef.current;
    const book = rt.book;
    const chapter = rt.chapters[index];
    if (!book || !chapter) return;
    if (!(await claimOwnership())) return;
    await persistProgressNow(true);
    const wasPlaying = rt.playing;
    stopAudioForSwitch();
    setChapterIndex(index);
    await loadRange(book, rt.chapters, rt.assets, index, 0, 0, wasPlaying, rt.rate);
    unresolvedProgressRef.current = false;
    await persistProgressNow(true);
  }
  async function changeRate(v: number) {
    const rt = runtimeRef.current;
    if (!(await claimOwnership())) return;
    rt.rate = v;
    setRate(v);
    if (rt.audio) rt.audio.playbackRate = v;
    await persistProgressNow(true);
  }
  // 50ms MediaRange boundary watchdog (timeupdate alone is too coarse for range ends).
  useEffect(() => {
    const id = setInterval(() => {
      const rt = runtimeRef.current;
      if (!rt.playing || !rt.audio || !rt.ready) return;
      const mediaMs = Math.round(rt.audio.currentTime * 1000);
      if (mediaMs >= rt.rangeEndMs - 2) void handleRangeEnded(rt.generation);
    }, 50);
    return () => clearInterval(id);
  }, []);
  // Playback throttled persistence while playing + lifecycle persistence.
  useEffect(() => {
    const timer = setInterval(() => {
      const rt = runtimeRef.current;
      if (rt.playing && rt.book) void persistProgressNow();
    }, 1000);
    return () => clearInterval(timer);
  }, [owner]);
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') void persistProgressNow(true);
    };
    const onPageHide = () => { void persistProgressNow(true); };
    const onBeforeUnload = () => { void persistProgressNow(true); };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [owner]);
  // Sleep timer runs on wall clock; expiry pauses even across chapters/rate/pause.
  useEffect(() => {
    if (!sleepMinutes || !sleepStartedAt) return;
    const tick = () => {
      const remaining = sleepTimerRemainingMs(sleepStartedAt, sleepMinutes, Date.now());
      setSleepRemaining(remaining);
      if (sleepTimerExpired(sleepStartedAt, sleepMinutes, Date.now())) {
        setSleepMinutes(0);
        setSleepStartedAt(0);
        void pausePlaybackLocal();
      }
    };
    const id = setInterval(tick, 500);
    tick();
    return () => clearInterval(id);
  }, [sleepMinutes, sleepStartedAt]);
  // Unmount / book switch cleanup: save synchronously initiated + release audio ownership.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void persistProgressNow(true);
      stopAudioForSwitch();
    };
  }, [owner]);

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
      ...(currentAsset ? { assetId: currentAsset.id, assetVersion: currentAsset.contentSha256 ?? currentAsset.storageKey } : {}),
      coordinate: 'asset_media_ms',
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
    setCuePageOffset(0);
    setSubtitleMessage(
      `字幕已导入（${parsed.format.toUpperCase()}，${parsed.cues.length} 条）` +
        (saved.validation.warnings.length ? `；注意：${saved.validation.warnings.join('、')}；仅显示，可信切片=${saved.validation.trustedSlices}，语义进度授权=否` : ''),
    );
  }
  async function updateSubtitleTrack(next: SubtitleTrack, message?: string) {
    const saved = await saveSubtitleTrack(owner, next.bookId, next);
    if (!saved.ok) {
      setSubtitleMessage(errLabel(saved.error.code, t));
      return;
    }
    setSubtitleTracks((list) => list.map((x) => (x.id === next.id ? saved.value : x)));
    setSubtitleMessage(message ?? `字幕已更新；可信切片=${saved.validation.trustedSlices}，语义进度授权=否`);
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
  async function applyReplaceOutcome(result: Extract<Awaited<ReturnType<typeof replaceAudioAssetFile>>, { ok: true }>) {
    const currentBook = runtimeRef.current.book ?? playerBook;
    if (!currentBook) return;
    const updatedAssets = await getAudioAssets(owner, currentBook.id);
    const updatedChapters = await getAudioChapters(owner, currentBook.id);
    const updatedBook = (await getAudioBook(owner, currentBook.id)) ?? currentBook;
    const prog = await getAudioProgress(owner, currentBook.id);
    setAssets(updatedAssets);
    setChapters(updatedChapters);
    setPlayerBook(updatedBook);
    setCurrentAsset(updatedAssets.find((a) => a.id === result.value.id) ?? result.value);
    setNotice(
      t(
        `已替换/重新关联音源（${result.mode} · ${result.identityEvidence ?? 'unknown'}）；新版本保留旧原版，章节范围/字幕/进度按兼容性迁移`,
        `Audio source replaced/relinked (${result.mode} · ${result.identityEvidence ?? 'unknown'}); new version preserves original; ranges/subtitles/progress migrated by compatibility`,
      ),
    );
    const restored = restoreMediaProgress(prog, updatedChapters, { assetVersions: assetVersionsMap(updatedAssets) });
    runtimeRef.current.owned = false;
    runtimeRef.current.writerFence = undefined;
    runtimeRef.current.progressRevision = prog?.revision;
    unresolvedProgressRef.current = restored.unresolved === true;
    setNeedsReview(restored.needsReview || restored.unresolved === true);
    setChapterIndex(Math.max(0, Math.min(updatedChapters.length - 1, restored.chapterIndex)));
    setRangeIndex(restored.rangeIndex);
    setRate(restored.playbackRate);
    await loadRange(updatedBook, updatedChapters, updatedAssets, restored.chapterIndex, restored.rangeIndex, restored.offsetInRangeMs, false, restored.playbackRate);
  }
  async function replaceAssetFile(file: File) {
    if (!playerBook) return;
    const assetId = replaceAssetId || assets[0]?.id;
    if (!assetId) return;
    if (!(await claimOwnership())) return;
    await persistProgressNow(true);
    setPendingReplace(undefined);
    setError('');
    let r = await replaceAudioAssetFile(owner, playerBook.id, assetId, file, {});
    if (!r.ok && (r.error.code === 'IDENTITY_CHOICE_REQUIRED' || r.error.code === 'IDENTITY_UNVERIFIED_OLD_EXISTS_KEEP_NEW_VERSION')) {
      // Distinct identity operations: relink original vs replace different vs keep old + new version vs cancel.
      // Never collapse same-file assertion and replacement into one confirmation.
      setPendingReplace({ file, ...(r.error.detail ? { detail: r.error.detail } : {}) });
      setNotice(t('源文件身份无法完整验证或与现有音源不同，请明确选择操作；不会自动删除旧音源。', 'Source identity is unverified or different; choose an explicit action. Old source is never auto-deleted.'));
      return;
    }
    if (!r.ok && r.error.code === 'INCOMPATIBLE_REPLACEMENT_REQUIRES_CONFIRM') {
      if (
        confirm(
          t(
            '新音源时长/范围与现有内容不兼容。将作为新音源版本并缩放章节范围、字幕/进度标记待复核；原音源保留。继续？',
            'New audio duration/ranges are incompatible. It will be added as a new asset version with rescaled ranges and subtitles/progress flagged for review; original preserved. Continue?',
          ),
        )
      )
        r = await replaceAudioAssetFile(owner, playerBook.id, assetId, file, { action: 'confirm_incompatible' });
    }
    if (!r.ok) {
      setError(errLabel(r.error.code, t) + (r.error.detail ? ' · ' + r.error.detail : ''));
      return;
    }
    await applyReplaceOutcome(r);
  }
  async function resolvePendingReplace(action: 'relink_original' | 'replace_different' | 'keep_old_new_version' | 'cancel') {
    const pending = pendingReplace;
    if (!pending || !playerBook) return;
    setPendingReplace(undefined);
    if (action === 'cancel') {
      setNotice(t('已取消音源变更；旧音源与进度保持不变。', 'Audio source change cancelled; old source and progress unchanged.'));
      return;
    }
    const assetId = replaceAssetId || assets[0]?.id;
    if (!assetId) return;
    if (!(await claimOwnership())) return;
    await persistProgressNow(true);
    let r = await replaceAudioAssetFile(owner, playerBook.id, assetId, pending.file, { action });
    if (!r.ok && r.error.code === 'INCOMPATIBLE_REPLACEMENT_REQUIRES_CONFIRM') {
      if (confirm(t('新音源与现有范围不兼容，确认作为不兼容新版本继续？', 'New audio is range-incompatible; continue as incompatible new version?')))
        r = await replaceAudioAssetFile(owner, playerBook.id, assetId, pending.file, { action: 'confirm_incompatible' });
    }
    if (!r.ok) {
      setError(errLabel(r.error.code, t) + (r.error.detail ? ' · ' + r.error.detail : ''));
      return;
    }
    await applyReplaceOutcome(r);
  }
  async function mergeNextChapter() {
    if (!playerBook) return;
    if (!(await claimOwnership())) return;
    await persistProgressNow(true);
    const ok = await mergeStoredAudioChapters(owner, playerBook.id, chapterIndex);
    if (!ok) return;
    const [chs, updated, prog] = await Promise.all([
      getAudioChapters(owner, playerBook.id),
      getAudioBook(owner, playerBook.id),
      getAudioProgress(owner, playerBook.id),
    ]);
    setChapters(chs);
    if (updated) setPlayerBook(updated);
    setSubtitleTracks(await listSubtitleTracks(owner, playerBook.id));
    setNotice(t('已合并下一音频章节的范围引用（未复制音频）', 'Merged next audio chapter range references (no audio duplicated)'));
    const restored = restoreMediaProgress(prog, chs, { assetVersions: assetVersionsMap(assets) });
    const ci = Math.max(0, Math.min(chs.length - 1, restored.chapterIndex));
    const chapter = chs[ci];
    if (chapter) {
      runtimeRef.current.owned = false;
      runtimeRef.current.writerFence = undefined;
      runtimeRef.current.progressRevision = prog?.revision;
      unresolvedProgressRef.current = restored.unresolved === true;
      setNeedsReview(restored.needsReview || restored.unresolved === true);
      setChapterIndex(ci);
      setRangeIndex(restored.rangeIndex);
      await loadRange(updated ?? playerBook, chs, assets, ci, restored.rangeIndex, restored.offsetInRangeMs, false, restored.playbackRate);
    }
  }
  async function mergePreviousChapter() {
    if (!playerBook || runtimeRef.current.chapterIndex <= 0) return;
    if (!(await claimOwnership())) return;
    await persistProgressNow(true);
    const ok = await mergeStoredAudioChapters(owner, playerBook.id, runtimeRef.current.chapterIndex - 1);
    if (!ok) return;
    const [chs, updated, prog] = await Promise.all([
      getAudioChapters(owner, playerBook.id),
      getAudioBook(owner, playerBook.id),
      getAudioProgress(owner, playerBook.id),
    ]);
    setChapters(chs);
    if (updated) setPlayerBook(updated);
    setSubtitleTracks(await listSubtitleTracks(owner, playerBook.id));
    setNotice(t('已合并上一音频章节（保留稳定范围/进度身份）', 'Merged previous audio chapter (stable range/progress identity preserved)'));
    const restored = restoreMediaProgress(prog, chs, { assetVersions: assetVersionsMap(assets) });
    runtimeRef.current.owned = false;
    runtimeRef.current.writerFence = undefined;
    runtimeRef.current.progressRevision = prog?.revision;
    unresolvedProgressRef.current = restored.unresolved === true;
    setNeedsReview(restored.needsReview || restored.unresolved === true);
    setChapterIndex(restored.chapterIndex);
    setRangeIndex(restored.rangeIndex);
    await loadRange(updated ?? playerBook, chs, assets, restored.chapterIndex, restored.rangeIndex, restored.offsetInRangeMs, false, restored.playbackRate);
  }

  async function playTranscriptRange(assetId: string, startMs: number, endMs: number) {
    if (!playerBook) return;
    await seekToMediaMs(Math.max(0, startMs), assetId);
    await new Promise<void>((resolve) => {
      const started = Date.now();
      const check = () => {
        const a = runtimeRef.current.audio;
        if (!a || a.readyState >= 1 || Date.now() - started > 1500) return resolve();
        setTimeout(check, 30);
      };
      check();
    });
    const rt = runtimeRef.current;
    clipEndRef.current = Math.max(startMs + 50, endMs);
    try {
      await startPlaybackInternal(audioGenRef.current);
    } catch {
      clipEndRef.current = null;
    }
    void rt;
  }

  async function backToLibrary() {
    await pausePlaybackLocal();
    await refreshLists();
    setView('library');
  }
  async function removeBook(book: AudioBookMeta) {
    if (!confirm(t(`删除本机音频书《${book.title}》？原始音频、字幕与媒体进度将删除，无法恢复。`, `Delete local audio book "${book.title}"? Original audio, subtitles and media progress will be removed.`))) return;
    if (runtimeRef.current.book?.id === book.id) {
      await persistProgressNow(true);
      stopAudioForSwitch();
    }
    await deleteAudioBook(owner, book.id);
    if (playerBook?.id === book.id) {
      setPlayerBook(undefined);
      setView('library');
    }
    await refreshLists();
    setNotice(t('已删除本机音频书与原始文件', 'Local audio book and original files deleted'));
  }

  const activeTrack = subtitleTracks.find((s) => s.id === activeSubtitleId && (s.chapterIndex === undefined || s.chapterIndex === chapterIndex));
  const cueIndex = useMemo(() => (activeTrack ? buildSubtitleCueIndex(activeTrack.cues) : undefined), [activeTrack]);
  const activeCue = activeTrack && cueIndex ? subtitleCueAtIndex(cueIndex, activeTrack.cues, currentMs, activeTrack.offsetMs) : undefined;
  useEffect(() => {
    if (followCue && activeCue) setCuePageOffset(Math.floor(activeCue.index / 40) * 40);
  }, [activeCue?.index, followCue]);

  // ---------------- Render ----------------
  if (view === 'player' && playerBook) {
    const chapter = chapters[chapterIndex];
    const rangeErrors = validateMediaRanges(chapters, assets);
    return (
      <section
        className="audioWorkspace awPlayer"
        aria-label={t('原声音频播放', 'Original audio playback')}
        data-last-boundary-ms={lastBoundaryMs ?? ''}
        data-last-persist-at={lastPersistAt ?? ''}
        data-range-index={rangeIndex}
        data-range-switches={rangeSwitches}
      >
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
        {needsReview && <p className="awWarn" role="status">{t('媒体进度待复核（结构或音源身份发生变化）；不会作为可信语义进度自动迁移。', 'Media progress requires review after structural/source identity change; it is never auto-migrated as trusted semantic progress.')}</p>}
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
            <button aria-label="Previous audio range" disabled={runtimeRef.current.rangeIndex <= 0} onClick={() => void jumpRange(-1)}>
              {t('上一范围', 'Prev range')}
            </button>
            <button aria-label="Next audio range" disabled={runtimeRef.current.rangeIndex >= (chapters[chapterIndex]?.ranges.length ?? 1) - 1} onClick={() => void jumpRange(1)}>
              {t('下一范围', 'Next range')}
            </button>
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
                {[0.5, 0.75, 1, 1.25, 1.5, 2, 2.5].map((r) => (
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
            <button aria-label="Merge previous audio chapter" onClick={() => void mergePreviousChapter()} disabled={chapterIndex <= 0}>{t('合并上一章（范围引用）', 'Merge previous chapter (range refs)')}</button>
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
              <div className="awActions">
                <label className="awInline">
                  <input type="checkbox" aria-label="Follow active cue" checked={followCue} onChange={(e) => setFollowCue(e.target.checked)} />
                  {t('跟随当前字幕', 'Follow active cue')}
                </label>
                <label className="awInline">
                  {t('搜索字幕', 'Search cues')}
                  <input aria-label="Subtitle search" value={cueQuery} onChange={(e) => { setCueQuery(e.target.value); setCueSearchOffset(0); }} />
                </label>
                <label className="awInline">
                  {t('跳转序号', 'Jump index')}
                  <input aria-label="Jump cue index" type="number" min={1} max={activeTrack.cues.length} value={jumpCue} onChange={(e) => setJumpCue(e.target.value)} style={{ width: 76 }} />
                </label>
                <button onClick={() => { const n = Math.max(1, Math.min(activeTrack.cues.length, Math.floor(Number(jumpCue) || 1))); setFollowCue(false); setCuePageOffset(Math.floor((n - 1) / 40) * 40); }}>{t('跳到序号', 'Go to index')}</button>
                <label className="awInline">
                  {t('跳转时间(ms)', 'Jump time (ms)')}
                  <input aria-label="Jump subtitle time" type="number" min={0} value={jumpTime} onChange={(e) => setJumpTime(e.target.value)} style={{ width: 90 }} />
                </label>
                <button onClick={() => { const ms = Number(jumpTime) || 0; setFollowCue(false); void seekToMediaMs(ms, activeTrack.assetId ?? currentAsset?.id); const idx = buildSubtitleCueIndex(activeTrack.cues).queryIndex(ms, activeTrack.offsetMs); if (idx >= 0) setCuePageOffset(Math.floor(idx / 40) * 40); }}>{t('跳到时间', 'Go to time')}</button>
              </div>
              {activeTrack.needsReview && <p className="awWarn">{t('字幕关联在换源/章节变更后需要重新核对；不会进入可信语义进度。', 'Subtitle association requires review after source/chapter changes; never trusted semantic progress.')}</p>}
              {cueQuery.trim() ? (() => {
                const res = subtitleCueSearch(activeTrack.cues, cueQuery, cueSearchOffset, 40);
                return (
                  <div className="awCueList">
                    <small>{t('搜索结果：', 'Matches: ')} {res.total}</small>
                    {res.items.map(({ cue: c, index }) => (
                      <button key={`${c.index}-${index}`} className={activeCue?.index === c.index ? 'active' : ''} onClick={() => void seekToMediaMs(c.startMs + activeTrack.offsetMs, activeTrack.assetId ?? currentAsset?.id)}>
                        #{index + 1} {fmtTime(c.startMs + activeTrack.offsetMs)}–{fmtTime(c.endMs + activeTrack.offsetMs)} · [{c.status}] {c.text}
                      </button>
                    ))}
                    <div className="awActions">
                      <button disabled={res.offset <= 0} onClick={() => setCueSearchOffset(Math.max(0, res.offset - 40))}>{t('上一组结果', 'Prev matches')}</button>
                      <button disabled={!res.hasMore} onClick={() => setCueSearchOffset(res.offset + 40)}>{t('下一组结果', 'Next matches')}</button>
                    </div>
                  </div>
                );
              })() : (() => {
                const page = subtitleCuePage(activeTrack.cues, cuePageOffset, 40);
                return (
                  <>
                    <div className="awActions">
                      <button disabled={!page.hasPrev} onClick={() => { setFollowCue(false); setCuePageOffset(Math.max(0, page.offset - 40)); }}>{t('上一页', 'Prev page')}</button>
                      <small aria-label="Subtitle page info">{page.total ? `${page.offset + 1}–${Math.min(page.total, page.offset + page.limit)} / ${page.total}` : '0 / 0'}</small>
                      <button disabled={!page.hasNext} onClick={() => { setFollowCue(false); setCuePageOffset(page.offset + 40); }}>{t('下一页', 'Next page')}</button>
                    </div>
                    <div className="awCueList">
                      {page.items.map(({ cue: c, index }) => (
                        <button key={`${c.index}-${index}`} className={activeCue?.index === c.index ? 'active' : ''} onClick={() => void seekToMediaMs(c.startMs + activeTrack.offsetMs, activeTrack.assetId ?? currentAsset?.id)}>
                          #{index + 1} {fmtTime(c.startMs + activeTrack.offsetMs)}–{fmtTime(c.endMs + activeTrack.offsetMs)} · [{c.status}] {c.text}
                        </button>
                      ))}
                    </div>
                  </>
                );
              })()}
            </div>
          )}
        </div>
        <AudioTranscriptionPanel
          t={t}
          owner={owner}
          bookId={playerBook.id}
          bookTitle={playerBook.title}
          structureRevision={playerBook.structureRevision ?? 1}
          chapters={chapters}
          assets={assets}
          currentChapterIndex={chapterIndex}
          currentRangeIndex={rangeIndex}
          onPlayRange={(assetId, startMs, endMs) => playTranscriptRange(assetId, startMs, endMs)}
          onPauseRange={() => pausePlaybackLocal()}
        />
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
              <small>{t('替换保留兼容范围/字幕/媒体进度；原始文件不可变，不同音源保留旧版；不兼容内容需明确确认。', 'Replacement preserves compatible ranges/subtitles/media progress; originals immutable and old version preserved; incompatible content requires explicit confirmation.')}</small>
            </div>
            {pendingReplace && (
              <div className="awWarn" role="group" aria-label={t('音源身份选择', 'Source identity choice')}>
                <p>
                  {t('待处理文件：', 'Pending file: ')} {pendingReplace.file.name} ({pendingReplace.file.size} bytes)
                  {pendingReplace.detail ? ` · ${pendingReplace.detail}` : ''}
                </p>
                <p>{t('请选择明确操作（四选一）；取消不会改动旧音源。', 'Choose an explicit operation (one of four); cancel leaves the old source untouched.')}</p>
                <div className="awActions">
                  <button onClick={() => void resolvePendingReplace('relink_original')}>{t('重新关联原文件（仅源缺失时）', 'Relink original file (missing source only)')}</button>
                  <button onClick={() => void resolvePendingReplace('replace_different')}>{t('替换为不同音源（新版本）', 'Replace with different source (new version)')}</button>
                  <button onClick={() => void resolvePendingReplace('keep_old_new_version')}>{t('保留旧音源并增加新版本', 'Keep old source and add new version')}</button>
                  <button onClick={() => void resolvePendingReplace('cancel')}>{t('取消', 'Cancel')}</button>
                </div>
              </div>
            )}
            <ul className="awAssets">
              {assets.map((a) => (
                <li key={a.id}>
                  {a.fileName} · {fmtBytes(a.sizeBytes)} · {a.format} · {fmtTime(a.durationMs)} · {a.storage}{a.storageDiagnostics ? ` (${a.storageDiagnostics})` : ''} · {a.contentSha256 ? `sha256:${a.contentSha256.slice(7, 15)}…` : 'sampled-fp'} · {a.supersededBy ? t('历史原版保留', 'archived original') : t('原始不可变', 'immutable original')}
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
