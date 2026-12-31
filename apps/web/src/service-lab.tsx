import { useEffect, useMemo, useRef, useState } from 'react';
import type { AdapterContext, AiServiceProfile, ServiceCapabilityResult, ServiceCenterState, ServiceError } from '@glottoflux/contracts';
import {
  BudgetLedger,
  RateLimitStore,
  createDefaultAdapterRegistry,
  createServiceExecutor,
  detectBrowserNativeCapabilities,
  type BrowserNativeCapability,
  type ServiceExecuteOutcome,
} from '@glottoflux/application';
import { credentialGet, credentialPresentSync, readServiceMeta } from './service-store.ts';
import { browserTransport } from './service-transport.ts';
import { detectBrowserEnv } from './browser-env.ts';

type T = (zh: string, en: string) => string;

const registry = createDefaultAdapterRegistry();
const rateLimitStore = new RateLimitStore();
const ledger = new BudgetLedger({
  bookLimitMinor: null,
  dayLimitMinor: null,
  monthLimitMinor: null,
  allowUnknownCost: false,
  allowPaid: false,
});

const LANGS = [
  ['en', 'English'],
  ['zh-Hans', '简体中文'],
  ['zh', '中文'],
  ['ja', '日本語'],
  ['fr', 'Français'],
  ['es', 'Español'],
] as const;

const SAMPLE_EN = 'The rain stopped before dawn.';
const SAMPLE_ZH = '雨在黎明前停了。';

function isLocal(profile: AiServiceProfile): boolean {
  return profile.connection === 'local' || profile.connection === 'browser_builtin';
}
function isPaidOrUnknown(profile: AiServiceProfile): boolean {
  return profile.cost.kind === 'metered' || profile.cost.kind === 'unknown';
}
function costText(profile: AiServiceProfile, t: T): string {
  const c = profile.cost;
  if (c.kind === 'free') return t('免费', 'Free');
  if (c.kind === 'free_quota')
    return t(
      `免费额度 ${c.freeQuota?.amount ?? '?'}/${c.freeQuota?.period ?? 'day'}`,
      `Free quota ${c.freeQuota?.amount ?? '?'}/${c.freeQuota?.period ?? 'day'}`,
    );
  if (c.kind === 'metered')
    return t(
      `收费 ${c.currency ?? ''} ${(((c.unitPriceMinor ?? 0) / 100).toFixed(2))}/${c.unit ?? 'character'}`,
      `Paid ${c.currency ?? ''} ${(((c.unitPriceMinor ?? 0) / 100).toFixed(2))}/${c.unit ?? 'character'}`,
    );
  return t('费用未知（不会自动付费）', 'Unknown cost (no auto-pay)');
}
function suggestionLabel(code: string | undefined, t: T): string {
  switch (code) {
    case 'LOCAL_ONLY_BLOCKED':
      return t('完全本地模式已阻止外部请求', 'Local-only mode blocks external requests');
    case 'EXPLICIT_CONSENT_REQUIRED':
      return t('需要勾选本次显式授权', 'Explicit consent for this request is required');
    case 'PAID_NOT_AUTHORIZED':
      return t('收费或未知费用服务不会在试验区自动发起调用', 'Paid/unknown-cost services are not called automatically in the lab');
    case 'AUTH_REQUIRED':
      return t('缺少本机凭据，请到高级设置添加', 'Missing local credential; add it in advanced settings');
    case 'CREDENTIAL_REVOKED':
      return t('本机凭据已删除或失效', 'Local credential was deleted or revoked');
    case 'SERVICE_DISABLED':
      return t('服务已禁用', 'Service is disabled');
    case 'SERVICE_VERSION_CHANGED':
      return t('服务配置版本已变化，请重新执行', 'Service config version changed; run again');
    case 'MODEL_NOT_FOUND':
      return t('所选模型不存在', 'Selected model does not exist');
    case 'HTTP_401':
    case 'HTTP_403':
      return t('凭据无效或无权限', 'Invalid credential or permission');
    case 'HTTP_429':
    case 'RATE_LIMITED':
      return t('服务限流，请稍后重试', 'Rate limited; retry later');
    case 'TIMEOUT':
      return t('请求超时', 'Request timed out');
    case 'NETWORK_ERROR':
      return t('网络错误或跨域被阻止', 'Network error or CORS blocked');
    case 'INVALID_CONTENT_TYPE':
    case 'INVALID_PROTOCOL':
    case 'INVALID_JSON':
      return t('返回不是有效协议（可能不是 API 地址）', 'Response is not the expected API protocol');
    case 'PROVIDER_ERROR':
      return t('服务返回业务错误', 'Provider returned a business error');
    case 'EMPTY_TRANSLATION':
    case 'INVALID_RESPONSE':
      return t('服务返回空或无效结果', 'Provider returned an empty/invalid result');
    case 'UNKNOWN_ADAPTER':
    case 'UNSUPPORTED_CAPABILITY':
    case 'PENDING_INTEGRATION':
      return t('该服务未接入此能力，不会伪造结果', 'This capability is not implemented for the service; no fake results');
    case 'LANGUAGE_NOT_SUPPORTED':
      return t('该语言对不受此服务支持', 'Language pair not supported by this service');
    case 'CANCELLED':
      return t('已取消', 'Cancelled');
    default:
      return code ?? t('执行失败', 'Execution failed');
  }
}
function errorText(error: ServiceError, t: T): string {
  const retry = error.retryAfterMs !== undefined ? ` · Retry-After ${Math.round(error.retryAfterMs / 1000)}s` : '';
  return `${error.code} · ${suggestionLabel(error.suggestion ?? error.code, t)}${retry}`;
}

type RunResult = {
  status: 'idle' | 'running' | 'done' | 'error' | 'cancelled';
  serviceName?: string;
  text?: string;
  error?: string;
  durationMs?: number;
  cost?: string;
  testOnly?: boolean;
};

function serviceUnavailableReason(
  profile: AiServiceProfile,
  capability: 'translation' | 'synthesis' | 'asr',
  localOnly: boolean,
  t: T,
): string | undefined {
  if (profile.enabled === false) return t('服务已禁用', 'Service is disabled');
  if (!profile.capabilities.includes(capability))
    return t('不支持该能力', 'Capability not supported');
  if (isPaidOrUnknown(profile))
    return t('收费/费用未知：试验区不会自动发起收费调用', 'Paid/unknown cost: lab never auto-starts paid calls');
  if (localOnly && !isLocal(profile))
    return t('完全本地模式禁止外部请求', 'Local-only mode blocks external calls');
  if (profile.connection === 'browser_builtin')
    return t('浏览器原生翻译当前未提供离线 API（见浏览器探测证据），不会伪造结果', 'Browser Translator API is unavailable or pending integration; no fake results');
  return undefined;
}

export function ServiceLab({
  t,
  owner,
  state,
  stateRef,
  pausePlayback,
  initialServiceId,
}: {
  t: T;
  owner: string;
  state: ServiceCenterState;
  stateRef: React.MutableRefObject<ServiceCenterState | undefined>;
  pausePlayback: () => Promise<void>;
  initialServiceId?: string;
}) {
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const browserRef = useRef<NonNullable<AdapterContext['browser']>>({ hasTranslator: false });
  const [browserEnv, setBrowserEnv] = useState<NonNullable<AdapterContext['browser']>>({ hasTranslator: false });
  const [browserCaps, setBrowserCaps] = useState<readonly BrowserNativeCapability[]>([]);
  useEffect(() => {
    let alive = true;
    void detectBrowserEnv().then((env) => {
      if (!alive) return;
      browserRef.current = env;
      setBrowserEnv(env);
      setBrowserCaps(detectBrowserNativeCapabilities(env));
    });
    return () => {
      alive = false;
    };
  }, []);

  const executorRef = useRef<ReturnType<typeof createServiceExecutor> | undefined>(undefined);
  if (!executorRef.current) {
    executorRef.current = createServiceExecutor({
      registry,
      getState: () => stateRef.current ?? state,
      getRuntime: () => {
        const o = ownerRef.current;
        const current = sessionStorage.getItem('gf-account') ?? '';
        const meta = readServiceMeta(o);
        return {
          ...(meta ? { localOnly: meta.localOnly, services: meta.services } : {}),
          identity: current,
          accountActive: o ? current === o : true,
        };
      },
      isCredentialPresent: (ref) => credentialPresentSync(ownerRef.current, ref),
      resolveCredential: (ref) => credentialGet(ownerRef.current, ref),
      transport: browserTransport(),
      browser: browserRef.current,
      ledger,
      rateLimitStore,
      maxRetryWaitMs: 30_000,
      sleepMs: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
  }
  // Keep the mutable browser env object in sync for adapter context.
  useEffect(() => {
    browserRef.current = browserEnv;
  }, [browserEnv]);

  const translationServices = useMemo(
    () => state.services.filter((s) => s.capabilities.includes('translation')),
    [state.services],
  );
  const synthesisServices = useMemo(
    () => state.services.filter((s) => s.capabilities.includes('synthesis')),
    [state.services],
  );
  const asrServices = useMemo(
    () => state.services.filter((s) => s.capabilities.includes('asr')),
    [state.services],
  );
  const firstEligible = (list: AiServiceProfile[]) =>
    list.find((p) => !serviceUnavailableReason(p, 'translation', state.localOnly, t))?.id ??
    list.find((p) => !isPaidOrUnknown(p) && !(state.localOnly && !isLocal(p)))?.id ??
    '';

  const [text, setText] = useState(SAMPLE_EN);
  const [source, setSource] = useState('en');
  const [target, setTarget] = useState('zh-Hans');
  const [serviceA, setServiceA] = useState(() => initialServiceId ?? firstEligible(translationServices));
  const [serviceB, setServiceB] = useState('');
  const [consentA, setConsentA] = useState(false);
  const [consentB, setConsentB] = useState(false);
  const [results, setResults] = useState<{ a?: RunResult; b?: RunResult }>({});
  const [copyNotice, setCopyNotice] = useState('');
  const taskSeq = useRef(0);
  const activeTasks = useRef<{ a?: string; b?: string }>({});
  const cancelledTasks = useRef<Set<string>>(new Set());

  // Keep default selections valid when services change.
  useEffect(() => {
    if (initialServiceId && translationServices.some((s) => s.id === initialServiceId))
      setServiceA(initialServiceId);
  }, [initialServiceId, translationServices]);
  useEffect(() => {
    if (!translationServices.some((s) => s.id === serviceA)) setServiceA(firstEligible(translationServices));
    if (serviceB && !translationServices.some((s) => s.id === serviceB)) setServiceB('');
  }, [translationServices, serviceA, serviceB]);

  const profileOf = (id: string) => stateRef.current?.services.find((s) => s.id === id) ?? state.services.find((s) => s.id === id);
  const localOnly = state.localOnly;

  async function copyResult(side: 'a' | 'b') {
    const textToCopy = results[side]?.text;
    if (!textToCopy) return;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopyNotice(t('已复制结果文本（仅剪贴板，不写入书库/账户）', 'Result copied (clipboard only; not saved to library/account)'));
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = textToCopy;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        setCopyNotice(t('已复制结果文本', 'Result copied'));
      } catch {
        setCopyNotice(t('复制失败，请手动选择文本', 'Copy failed; select text manually'));
      }
    }
  }

  function clearLab() {
    setText('');
    setResults({});
    setCopyNotice('');
    setTtsResult(undefined);
    setTtsError('');
    setAsrResult(undefined);
    setAsrError('');
    setAsrFile(undefined);
  }

  async function runSide(side: 'a' | 'b') {
    const serviceId = side === 'a' ? serviceA : serviceB;
    const profile = profileOf(serviceId);
    if (!profile) return;
    if (!text.trim()) {
      setResults((r) => ({ ...r, [side]: { status: 'error', serviceName: profile.instanceName, error: t('请输入原文', 'Enter source text') } }));
      return;
    }
    const reason = serviceUnavailableReason(profile, 'translation', localOnly, t);
    if (reason) {
      setResults((r) => ({ ...r, [side]: { status: 'error', serviceName: profile.instanceName, error: reason } }));
      return;
    }
    const consent = side === 'a' ? consentA : consentB;
    if (!isLocal(profile) && !consent) {
      setResults((r) => ({
        ...r,
        [side]: {
          status: 'error',
          serviceName: profile.instanceName,
          error: errorText(
            { code: 'EXPLICIT_CONSENT_REQUIRED', category: 'authorization', retryable: false, suggestion: 'EXPLICIT_CONSENT_REQUIRED' },
            t,
          ),
        },
      }));
      return;
    }
    const taskId = `lab-translation-${side}-${++taskSeq.current}`;
    activeTasks.current[side] = taskId;
    cancelledTasks.current.delete(taskId);
    setResults((r) => ({ ...r, [side]: { status: 'running', serviceName: profile.instanceName } }));
    const started = Date.now();
    let outcome: ServiceExecuteOutcome;
    try {
      outcome = await executorRef.current!.execute({
        capability: 'translation',
        serviceId: profile.id,
        taskId,
        text,
        sourceLanguage: source,
        targetLanguage: target,
        explicitConsent: isLocal(profile) ? true : consent,
        paidAuthorized: false,
      });
    } catch {
      outcome = {
        ok: false,
        error: { code: 'UNKNOWN_ERROR', category: 'unknown', retryable: false, suggestion: 'check_service_configuration' },
        durationMs: Date.now() - started,
      };
    }
    if (activeTasks.current[side] === taskId) delete activeTasks.current[side];
    if (cancelledTasks.current.has(taskId)) {
      setResults((r) => ({ ...r, [side]: { status: 'cancelled', serviceName: profile.instanceName, error: t('已取消', 'Cancelled'), durationMs: outcome.durationMs } }));
      return;
    }
    if (outcome.ok && outcome.result.capability === 'translation') {
      const translated = outcome.result.text;
      const testOnly = outcome.result.testOnly === true;
      const c = outcome.cost;
      const cost =
        c.status === 'confirmed'
          ? `${costText(profile, t)} · ${t(`已确认实际 ${c.confirmedMinor} 分（${c.basis}）`, `confirmed ${c.confirmedMinor} minor (${c.basis})`)}`
          : c.status === 'estimated_only'
            ? `${costText(profile, t)} · ${t(`仅估算 ${c.estimatedMinor} 分，未确认实际；预算已保留待核对`, `estimated only ${c.estimatedMinor} minor; actual unconfirmed; budget held for reconciliation`)}`
            : c.status === 'uncertain'
              ? `${costText(profile, t)} · ${t(`费用未知/结果不确定（估算 ${c.estimatedMinor ?? '?'}），预算已保留待核对`, `cost uncertain (estimate ${c.estimatedMinor ?? '?'}); budget held for reconciliation`)}`
              : `${costText(profile, t)} · ${t('未发送，预算已释放', 'not sent; reservation released')}`;
      setResults((r) => ({
        ...r,
        [side]: {
          status: 'done',
          serviceName: profile.instanceName,
          text: translated,
          durationMs: outcome.durationMs,
          testOnly,
          cost,
        },
      }));
    } else {
      setResults((r) => ({
        ...r,
        [side]: {
          status: 'error',
          serviceName: profile.instanceName,
          error: outcome.ok ? t('响应能力不匹配', 'Response capability mismatch') : errorText(outcome.error, t),
          durationMs: outcome.durationMs,
        },
      }));
    }
  }

  function cancelRunning() {
    for (const side of ['a', 'b'] as const) {
      const taskId = activeTasks.current[side];
      if (taskId) {
        cancelledTasks.current.add(taskId);
        executorRef.current!.cancel(taskId);
      }
    }
    if (ttsTask.current) {
      cancelledTasks.current.add(ttsTask.current);
      executorRef.current!.cancel(ttsTask.current);
      ttsTask.current = undefined;
    }
    if (asrTask.current) {
      cancelledTasks.current.add(asrTask.current);
      executorRef.current!.cancel(asrTask.current);
      asrTask.current = undefined;
    }
    setResults((r) => ({
      ...(r.a ? { a: r.a.status === 'running' ? { ...r.a, status: 'cancelled', error: t('已取消', 'Cancelled') } : r.a } : {}),
      ...(r.b ? { b: r.b.status === 'running' ? { ...r.b, status: 'cancelled', error: t('已取消', 'Cancelled') } : r.b } : {}),
    }));
    setTtsStatus((s) => (s === 'running' ? 'cancelled' : s));
    setAsrStatus((s) => (s === 'running' ? 'cancelled' : s));
  }

  // TTS audition state
  const [ttsService, setTtsService] = useState(() => synthesisServices[0]?.id ?? '');
  const [ttsText, setTtsText] = useState('Hello from the audition lab.');
  const [ttsLang, setTtsLang] = useState('en');
  const [ttsVoice, setTtsVoice] = useState('default');
  const [ttsRate, setTtsRate] = useState(1);
  const [ttsStatus, setTtsStatus] = useState<'idle' | 'running' | 'playing' | 'ended' | 'error' | 'cancelled'>('idle');
  const [ttsError, setTtsError] = useState('');
  const [ttsResult, setTtsResult] = useState<ServiceCapabilityResult | undefined>();
  const ttsTask = useRef<string | undefined>(undefined);
  const audioRef = useRef<HTMLAudioElement | undefined>(undefined);
  useEffect(() => {
    if (!synthesisServices.some((s) => s.id === ttsService)) setTtsService(synthesisServices[0]?.id ?? '');
  }, [synthesisServices, ttsService]);
  useEffect(() => () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = undefined;
    }
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
  }, []);

  function stopAudition() {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = undefined;
    }
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
    setTtsStatus((s) => (s === 'playing' ? 'ended' : s));
  }

  async function auditionService() {
    const profile = profileOf(ttsService);
    if (!profile) return;
    const reason = serviceUnavailableReason(profile, 'synthesis', localOnly, t);
    if (reason) {
      setTtsError(reason);
      setTtsStatus('error');
      return;
    }
    if (!ttsText.trim()) {
      setTtsError(t('请输入试听文本', 'Enter audition text'));
      setTtsStatus('error');
      return;
    }
    await pausePlayback();
    stopAudition();
    const taskId = `lab-tts-${++taskSeq.current}`;
    ttsTask.current = taskId;
    cancelledTasks.current.delete(taskId);
    setTtsStatus('running');
    setTtsError('');
    setTtsResult(undefined);
    const outcome = await executorRef.current!.execute({
      capability: 'synthesis',
      serviceId: profile.id,
      taskId,
      text: ttsText,
      language: ttsLang,
      ...(ttsVoice !== 'default' ? { voiceRef: ttsVoice } : {}),
      explicitConsent: isLocal(profile) ? true : true,
      paidAuthorized: false,
    });
    ttsTask.current = undefined;
    if (cancelledTasks.current.has(taskId)) {
      setTtsStatus('cancelled');
      return;
    }
    if (!outcome.ok) {
      setTtsError(errorText(outcome.error, t));
      setTtsStatus('error');
      return;
    }
    setTtsResult(outcome.result);
    if (outcome.result.capability === 'synthesis' && outcome.result.audioBase64) {
      try {
        const audio = new Audio(`data:${outcome.result.mimeType};base64,${outcome.result.audioBase64}`);
        audio.playbackRate = ttsRate;
        audioRef.current = audio;
        audio.onended = () => {
          setTtsStatus('ended');
          if (audioRef.current === audio) audioRef.current = undefined;
        };
        audio.onerror = () => {
          setTtsError(t('音频播放失败（设备无输出或格式不受支持），但已生成音频数据', 'Audio playback failed (no output device or unsupported format), but audio data was generated'));
          setTtsStatus('error');
        };
        setTtsStatus('playing');
        await audio.play();
      } catch {
        setTtsError(t('浏览器阻止或无法播放音频（已生成数据，未影响故事进度）', 'Browser blocked/unable to play audio (data generated; story progress unaffected)'));
        setTtsStatus('error');
      }
    } else {
      setTtsError(t('该服务返回了不支持试听的音频格式', 'Service did not return playable audio data'));
      setTtsStatus('error');
    }
  }

  function browserSpeechAvailable(): string | undefined {
    const cap = browserCaps.find((c) => c.id === 'browser-speech-synthesis');
    if (!cap) return t('正在检测浏览器语音能力…', 'Detecting browser speech…');
    if (cap.state === 'unsupported') return t('不可用：当前浏览器没有可用语音（不会伪造语音）', 'Unavailable: no browser voices; no fake speech');
    if (localOnly && !cap.localOnlyAllowed)
      return t('完全本地模式阻止：浏览器语音可能依赖远端', 'Blocked in local-only: browser voices may use remote service');
    return undefined;
  }

  async function auditionBrowserSpeech() {
    const blocked = browserSpeechAvailable();
    if (blocked || typeof speechSynthesis === 'undefined') {
      setTtsError(blocked ?? t('浏览器不支持 speechSynthesis', 'speechSynthesis unavailable'));
      setTtsStatus('error');
      return;
    }
    const voices = speechSynthesis.getVoices();
    const voice = voices.find((v) => v.name === ttsVoice) ?? voices.find((v) => v.lang === ttsLang) ?? voices[0];
    if (!voice) {
      setTtsError(t('没有可用语音', 'No voice available'));
      setTtsStatus('error');
      return;
    }
    if (localOnly && voice.localService !== true) {
      setTtsError(t('完全本地模式阻止：所选语音未声明 localService', 'Blocked in local-only: voice does not declare localService'));
      setTtsStatus('error');
      return;
    }
    await pausePlayback();
    stopAudition();
    const u = new SpeechSynthesisUtterance(ttsText);
    u.voice = voice;
    u.lang = ttsLang;
    u.rate = ttsRate;
    u.onend = () => setTtsStatus('ended');
    u.onerror = () => {
      setTtsError(t('浏览器语音合成失败', 'Browser speech synthesis failed'));
      setTtsStatus('error');
    };
    setTtsResult(undefined);
    setTtsError('');
    setTtsStatus('playing');
    speechSynthesis.speak(u);
  }

  // ASR state
  const [asrService, setAsrService] = useState(() => asrServices[0]?.id ?? '');
  const [asrLang, setAsrLang] = useState('en');
  const [asrFile, setAsrFile] = useState<{ name: string; size: number }>();
  const [asrStatus, setAsrStatus] = useState<'idle' | 'running' | 'done' | 'error' | 'cancelled'>('idle');
  const [asrResult, setAsrResult] = useState<string | undefined>(undefined);
  const [asrError, setAsrError] = useState('');
  const asrTask = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!asrServices.some((s) => s.id === asrService)) setAsrService(asrServices[0]?.id ?? '');
  }, [asrServices, asrService]);

  async function runAsr() {
    const profile = profileOf(asrService);
    if (!profile || !asrFile) {
      setAsrError(t('请选择短音频文件与 ASR 服务', 'Choose a short audio file and ASR service'));
      setAsrStatus('error');
      return;
    }
    const reason = serviceUnavailableReason(profile, 'asr', localOnly, t);
    if (reason) {
      setAsrError(reason);
      setAsrStatus('error');
      return;
    }
    const taskId = `lab-asr-${++taskSeq.current}`;
    asrTask.current = taskId;
    cancelledTasks.current.delete(taskId);
    setAsrStatus('running');
    setAsrError('');
    setAsrResult('');
    const outcome = await executorRef.current!.execute({
      capability: 'asr',
      serviceId: profile.id,
      taskId,
      audioRef: `lab-audio:${asrFile.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)}`,
      language: asrLang,
      explicitConsent: isLocal(profile) ? true : true,
      paidAuthorized: false,
    });
    asrTask.current = undefined;
    if (cancelledTasks.current.has(taskId)) {
      setAsrStatus('cancelled');
      return;
    }
    if (!outcome.ok) {
      setAsrError(errorText(outcome.error, t));
      setAsrStatus('error');
      return;
    }
    if (outcome.result.capability === 'asr') {
      setAsrResult(outcome.result.transcript);
      setAsrStatus('done');
    } else {
      setAsrError(t('响应能力不匹配', 'Response capability mismatch'));
      setAsrStatus('error');
    }
  }

  function serviceOptions(list: AiServiceProfile[], capability: 'translation' | 'synthesis' | 'asr') {
    return list.map((p) => {
      const reason = serviceUnavailableReason(p, capability, localOnly, t);
      return (
        <option key={p.id} value={p.id}>
          {p.instanceName} ({p.providerId} · {isLocal(p) ? t('本地', 'local') : t('外发', 'remote')} · {costText(p, t)})
          {reason ? ` — ${reason}` : ''}
        </option>
      );
    });
  }

  const profileA = profileOf(serviceA);
  const profileB = serviceB ? profileOf(serviceB) : undefined;
  const speechBlocked = browserSpeechAvailable();
  const asrSpeechCap = browserCaps.find((c) => c.id === 'browser-speech-recognition');

  return (
    <section className="labWrap" aria-label={t('AI 服务试验区', 'AI Service Lab')}>
      <div className="servicesCard labCard">
        <h2>{t('AI 服务试验区（手动、非私密内容）', 'AI Service Lab (manual, non-private text)')}</h2>
        <p className="editorHint">
          {t(
            '试验区只使用你手动输入或内置英文/中文原样短句；结果只显示在当前页面，不会写入书库、账户同步、社区或长期日志。收费/费用未知服务不会自动发起调用。',
            'Lab uses only text you enter or built-in original en/zh samples. Results stay on this page and are never saved to library, account sync, community or long-term logs. Paid/unknown-cost services are never called automatically.',
          )}
        </p>
        <div className="labSamples">
          <button
            onClick={() => {
              setText(SAMPLE_EN);
              setSource('en');
              setTarget('zh-Hans');
            }}
          >
            {t('英文原样短句 → 中文', 'Original English sample → Chinese')}
          </button>
          <button
            onClick={() => {
              setText(SAMPLE_ZH);
              setSource('zh-Hans');
              setTarget('en');
            }}
          >
            {t('中文原样短句 → 英文', 'Original Chinese sample → English')}
          </button>
        </div>
        <label>
          {t('原文（手动输入，不保存）', 'Source text (manual, not saved)')}
          <textarea aria-label="lab-text" rows={4} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        <div className="formGrid">
          <label>
            {t('源语言', 'Source language')}
            <select aria-label="lab-source" value={source} onChange={(e) => setSource(e.target.value)}>
              {LANGS.map(([code, label]) => (
                <option key={code} value={code}>
                  {label} ({code})
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('目标语言', 'Target language')}
            <select aria-label="lab-target" value={target} onChange={(e) => setTarget(e.target.value)}>
              {LANGS.map(([code, label]) => (
                <option key={code} value={code}>
                  {label} ({code})
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="labCompareGrid">
          <div className="labSide">
            <label>
              {t('翻译服务 A', 'Translation service A')}
              <select aria-label="lab-service-a" value={serviceA} onChange={(e) => setServiceA(e.target.value)}>
                {serviceOptions(translationServices, 'translation')}
              </select>
            </label>
            {profileA && !isLocal(profileA) && (
              <label className="consentCheck">
                <input
                  type="checkbox"
                  aria-label="lab-consent-a"
                  checked={consentA}
                  onChange={(e) => setConsentA(e.target.checked)}
                />
                {t(
                  '我明确授权本次将上面的原文发送给该外部服务（仅此一次）',
                  'I explicitly authorize sending the text above to this external service for this run only',
                )}
              </label>
            )}
            <button
              onClick={() => void runSide('a')}
              disabled={results.a?.status === 'running' || !profileA}
            >
              {t('执行服务 A', 'Run service A')}
            </button>
            <LabResultCard side="a" t={t} result={results.a} onCopy={() => void copyResult('a')} />
          </div>
          <div className="labSide">
            <label>
              {t('对比服务 B（可选）', 'Comparison service B (optional)')}
              <select aria-label="lab-service-b" value={serviceB} onChange={(e) => setServiceB(e.target.value)}>
                <option value="">{t('不对比', 'No comparison')}</option>
                {serviceOptions(translationServices, 'translation')}
              </select>
            </label>
            {profileB && !isLocal(profileB) && (
              <label className="consentCheck">
                <input
                  type="checkbox"
                  aria-label="lab-consent-b"
                  checked={consentB}
                  onChange={(e) => setConsentB(e.target.checked)}
                />
                {t(
                  '我明确授权本次将原文发送给该外部对比服务（独立授权，仅此一次）',
                  'I explicitly authorize sending the text to this external comparison service (separate, one run only)',
                )}
              </label>
            )}
            <button
              onClick={() => void runSide('b')}
              disabled={!profileB || results.b?.status === 'running'}
            >
              {t('执行服务 B', 'Run service B')}
            </button>
            <LabResultCard side="b" t={t} result={results.b} onCopy={() => void copyResult('b')} />
          </div>
        </div>
        <div className="labToolbar">
          <button
            onClick={() => {
              void runSide('a');
              if (serviceB) void runSide('b');
            }}
            disabled={
              !profileA ||
              results.a?.status === 'running' ||
              (serviceB ? results.b?.status === 'running' : false)
            }
          >
            {t('对比执行（分别授权，不自动付费）', 'Compare run (separate consent, no auto-pay)')}
          </button>
          <button onClick={cancelRunning}>{t('取消进行中的请求', 'Cancel running requests')}</button>
          <button
            onClick={() => {
              setResults({});
              setCopyNotice('');
            }}
          >
            {t('清除结果', 'Clear results')}
          </button>
          <button onClick={clearLab}>{t('清空试验区', 'Reset lab')}</button>
        </div>
        {copyNotice && <p role="status">{copyNotice}</p>}
        {results.a?.status === 'running' || results.b?.status === 'running' ? (
          <p className="labRunning" role="status">
            {t('执行中… 可取消；不会自动重试为收费服务', 'Running… cancellable; never auto-retries to paid service')}
          </p>
        ) : null}
      </div>

      <div className="servicesCard labCard">
        <h2>{t('语音合成试听（独立音频所有权）', 'TTS audition (independent audio ownership)')}</h2>
        <p className="editorHint">
          {t(
            '试听前会暂停故事播放；试听音频与故事音轨分离，不会改变故事进度或累计学习时长。',
            'Story playback is paused before audition; audition audio is separate from story audio and never changes progress or cumulative learning time.',
          )}
        </p>
        <div className="formGrid">
          <label>
            {t('合成服务', 'Synthesis service')}
            <select aria-label="lab-tts-service" value={ttsService} onChange={(e) => setTtsService(e.target.value)}>
              {serviceOptions(synthesisServices, 'synthesis')}
            </select>
          </label>
          <label>
            {t('语言', 'Language')}
            <select aria-label="lab-tts-lang" value={ttsLang} onChange={(e) => setTtsLang(e.target.value)}>
              {LANGS.map(([code, label]) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('音色', 'Voice')}
            <select aria-label="lab-tts-voice" value={ttsVoice} onChange={(e) => setTtsVoice(e.target.value)}>
              <option value="default">{t('默认测试音', 'Default test voice')}</option>
              {(browserEnv.voices ?? []).map((v) => (
                <option key={v.name} value={v.name}>
                  {v.name} ({v.lang}){v.localService ? ' · local' : ' · remote/unknown'}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('语速', 'Rate')}
            <select aria-label="lab-tts-rate" value={ttsRate} onChange={(e) => setTtsRate(Number(e.target.value))}>
              {[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => (
                <option key={r} value={r}>
                  {r}x
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          {t('试听文本', 'Audition text')}
          <input aria-label="lab-tts-text" value={ttsText} onChange={(e) => setTtsText(e.target.value)} />
        </label>
        <div className="labToolbar">
          <button onClick={() => void auditionService()} disabled={ttsStatus === 'running' || ttsStatus === 'playing'}>
            {t('合成并试听', 'Synthesize & audition')}
          </button>
          <button onClick={() => void auditionBrowserSpeech()} disabled={!!speechBlocked || ttsStatus === 'playing'}>
            {t('浏览器原生语音试听', 'Browser native speech audition')}
          </button>
          <button onClick={stopAudition}>{t('停止试听', 'Stop audition')}</button>
        </div>
        {speechBlocked && (
          <p className="labUnavailable" role="note">
            {t('浏览器语音合成：', 'Browser speech synthesis: ')}
            {speechBlocked}
          </p>
        )}
        {ttsStatus !== 'idle' && (
          <div className={`labResult status-${ttsStatus}`} role="status">
            <strong>
              {t('试听状态：', 'Audition status: ')}
              {ttsStatus === 'running'
                ? t('合成中', 'Synthesizing')
                : ttsStatus === 'playing'
                  ? t('试听播放中（故事已暂停）', 'Audition playing (story paused)')
                  : ttsStatus === 'ended'
                    ? t('试听结束', 'Audition ended')
                    : ttsStatus === 'cancelled'
                      ? t('已取消', 'Cancelled')
                      : t('失败', 'Failed')}
            </strong>
            {ttsError && <p role="alert">{ttsError}</p>}
            {ttsResult?.capability === 'synthesis' && (
              <small>
                {ttsResult.mimeType} · {ttsResult.bytes} bytes · {ttsResult.durationMs ?? '?'} ms
                {ttsResult.testOnly ? t(' · 仅本地测试适配器生成的测试音（非真实模型合成）', ' · test tone from local test adapter (not real model synthesis)') : ''}
              </small>
            )}
          </div>
        )}
      </div>

      <div className="servicesCard labCard">
        <h2>{t('短音频 ASR 测试入口', 'Short audio ASR test entry')}</h2>
        <p className="editorHint">
          {t(
            '仅用于短音频能力检查；音频不会上传到未实现的服务，也不会写入长期日志。未接入真实 ASR 的服务会明确显示不可用原因。',
            'For short audio capability checks only; audio is never sent to unimplemented services nor written to long-term logs. Unimplemented ASR services show an explicit unavailable reason.',
          )}
        </p>
        <div className="formGrid">
          <label>
            {t('ASR 服务', 'ASR service')}
            <select aria-label="lab-asr-service" value={asrService} onChange={(e) => setAsrService(e.target.value)}>
              {serviceOptions(asrServices, 'asr')}
            </select>
          </label>
          <label>
            {t('音频语言', 'Audio language')}
            <select aria-label="lab-asr-lang" value={asrLang} onChange={(e) => setAsrLang(e.target.value)}>
              {LANGS.map(([code, label]) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('短音频文件', 'Short audio file')}
            <input
              type="file"
              accept="audio/*"
              aria-label="lab-asr-file"
              onChange={(e) => {
                const f = e.target.files?.[0];
                setAsrFile(f ? { name: f.name, size: f.size } : undefined);
              }}
            />
          </label>
        </div>
        {asrFile && (
          <small>
            {asrFile.name} · {asrFile.size} bytes · {t('仅本地读取，不写入书库', 'read locally only; not saved to library')}
          </small>
        )}
        <div className="labToolbar">
          <button onClick={() => void runAsr()} disabled={!asrFile || asrStatus === 'running'}>
            {t('识别短音频', 'Transcribe short audio')}
          </button>
        </div>
        {asrStatus !== 'idle' && (
          <div className={`labResult status-${asrStatus}`} role="status">
            <strong>
              {t('识别状态：', 'ASR status: ')}
              {asrStatus === 'running'
                ? t('识别中', 'Transcribing')
                : asrStatus === 'done'
                  ? t('完成', 'Done')
                  : asrStatus === 'cancelled'
                    ? t('已取消', 'Cancelled')
                    : t('失败', 'Failed')}
            </strong>
            {asrResult && <p className="labOutput">{asrResult}</p>}
            {asrResult && asrService && profileOf(asrService)?.connection === 'local' && (
              <small>{t('本地测试适配器的占位结果，不代表真实语音识别质量。', 'Placeholder result from local test adapter; not real speech recognition quality.')}</small>
            )}
            {asrError && <p role="alert">{asrError}</p>}
          </div>
        )}
        <p className="labUnavailable" role="note">
          {t('浏览器 SpeechRecognition：', 'Browser SpeechRecognition: ')}
          {asrSpeechCap?.state === 'unsupported'
            ? t('不可用（平台未提供）', 'unavailable (platform missing)')
            : t(
                '平台可能依赖远端服务且未声明本地处理；不会自动启动麦克风，也不会在完全本地模式使用。',
                'Platform may depend on remote service and does not declare local processing; microphone is never auto-started and it is not used in local-only mode.',
              )}
        </p>
      </div>
    </section>
  );
}

function LabResultCard({
  side,
  t,
  result,
  onCopy,
}: {
  side: 'a' | 'b';
  t: T;
  result: RunResult | undefined;
  onCopy: () => void;
}) {
  if (!result || result.status === 'idle') {
    return (
      <div className="labResult idle" data-side={side}>
        <small>{t('尚未执行', 'Not run yet')}</small>
      </div>
    );
  }
  return (
    <div className={`labResult status-${result.status}`} data-side={side} role="status">
      <strong>
        {result.serviceName ?? side.toUpperCase()} ·{' '}
        {result.status === 'running'
          ? t('执行中…', 'Running…')
          : result.status === 'done'
            ? t('成功', 'Success')
            : result.status === 'cancelled'
              ? t('已取消', 'Cancelled')
              : t('失败', 'Failed')}
      </strong>
      {result.text && <p className="labOutput">{result.text}</p>}
      {result.error && <p role="alert">{result.error}</p>}
      <small>
        {result.durationMs !== undefined ? `${result.durationMs} ms` : ''}
        {result.testOnly ? t(' · 本地测试适配器（非真实模型结果）', ' · local test adapter (not real model output)') : ''}
        {result.cost ? ` · ${result.cost}` : ''}
      </small>
      {result.text && (
        <div className="labToolbar">
          <button onClick={onCopy}>{t('复制结果', 'Copy result')}</button>
        </div>
      )}
    </div>
  );
}
