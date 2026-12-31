import { useEffect, useMemo, useState } from 'react';
import type { AdapterContext, AdapterHttpRequest, AiServiceProfile, Capability, ServiceCenterState, ServiceError } from '@glottoflux/contracts';
import { CAPABILITIES } from '@glottoflux/contracts';
import {
  PROVIDER_CATALOG,
  addService,
  clearDefaultService,
  createDefaultAdapterRegistry,
  deleteService,
  duplicateService,
  exportServiceConfig,
  importServiceConfig,
  newCredentialRef,
  presetFor,
  recordServiceHealth,
  serviceDeleteImpact,
  setDefaultService,
  setLocalOnly,
  setServiceEnabled,
  updateService,
  type CredentialMode,
  type CredentialSummary,
  type ProviderPreset,
} from '@glottoflux/application';
import { validateAiServiceProfile } from '@glottoflux/contracts';
import {
  credentialDelete,
  credentialGet,
  credentialList,
  credentialSet,
  loadServiceCenter,
  saveServiceCenter,
} from './service-store.ts';
import { Glyph } from './blue.tsx';
import './services.css';

type T = (zh: string, en: string) => string;

const registry = createDefaultAdapterRegistry();

const CAP_LABELS: Record<Capability, { zh: string; en: string }> = {
  translation: { zh: '翻译', en: 'Translation' },
  asr: { zh: '语音识别', en: 'ASR' },
  synthesis: { zh: '语音合成', en: 'TTS' },
  segmentation: { zh: '切分', en: 'Segmentation' },
  alignment: { zh: '对齐', en: 'Alignment' },
  simplification: { zh: '简化', en: 'Simplification' },
  summary: { zh: '概括', en: 'Summarization' },
  explanation: { zh: '讲解', en: 'Explanation' },
  proofreading: { zh: '校对', en: 'Proofreading' },
};

const CONNECTION_LABELS: Record<string, { zh: string; en: string; hintZh: string; hintEn: string }> = {
  client_direct: {
    zh: '授权免费直连',
    en: 'Free direct',
    hintZh: '浏览器直接请求第三方；仅限授权片段',
    hintEn: 'Browser calls third party; authorized snippets only',
  },
  browser_builtin: {
    zh: '浏览器原生',
    en: 'Browser native',
    hintZh: '内置能力，可能需语言包与用户激活',
    hintEn: 'Built-in capability; language pack may be needed',
  },
  local: {
    zh: '本地模型',
    en: 'Local model',
    hintZh: '仅本机运行，不发送数据',
    hintEn: 'Runs on this device; no data sent',
  },
  self_hosted: {
    zh: '自托管服务',
    en: 'Self-hosted',
    hintZh: '连接你控制的本机/私有服务',
    hintEn: 'Connects to a server you control',
  },
  byok: {
    zh: '自带 API Key',
    en: 'BYOK API key',
    hintZh: '第三方收费/自有密钥；外发所选文本',
    hintEn: 'Third-party paid/key service; sends selected text',
  },
  official_free_tier: {
    zh: '官方免费额度',
    en: 'Official free tier',
    hintZh: '官方开发者额度，需配置密钥',
    hintEn: 'Developer quota; key required',
  },
  official_hosted: {
    zh: '平台托管（预留）',
    en: 'Hosted (reserved)',
    hintZh: '预留接入，当前不可用',
    hintEn: 'Reserved integration; not available yet',
  },
};

const SUGGESTION_LABELS: Record<string, { zh: string; en: string }> = {
  check_config: { zh: '检查服务名称、语言、模型与费用配置', en: 'Check name, languages, model and cost' },
  check_credential: { zh: '检查 API Key 是否正确或已过期', en: 'Check whether the API key is valid' },
  check_credential_and_permissions: { zh: '检查密钥与账号权限', en: 'Check key and account permissions' },
  add_credential: { zh: '为服务保存本机凭据', en: 'Save a local credential for this service' },
  grant_permission: { zh: '先授权本次外发范围', en: 'Grant scope before sending' },
  confirm_before_probe: { zh: '需要用户确认后才能探测', en: 'Explicit user confirmation required to probe' },
  reauthorize: { zh: '重新授权或更新授权版本', en: 'Reauthorize or refresh grant' },
  check_endpoint: { zh: '检查 Endpoint 地址', en: 'Check the endpoint URL' },
  check_endpoint_and_model: { zh: '检查 Endpoint 与模型名称', en: 'Check endpoint and model name' },
  select_model: { zh: '选择一个可用模型', en: 'Select an available model' },
  check_request: { zh: '检查输入长度、语言与参数', en: 'Check input size, language and parameters' },
  wait_retry_after: { zh: '服务限流，请等待后重试', en: 'Rate limited; wait before retrying' },
  wait_quota_or_review: { zh: '额度可能耗尽；请等待或查看用量，不会自动付费', en: 'Quota may be exhausted; wait/review, no auto-pay' },
  quota_or_wait: { zh: '额度受限，请稍后或更换授权免费服务', en: 'Quota limited; wait or choose a free service' },
  check_quota_do_not_autopay: { zh: '可能产生费用；不会自动升级付费', en: 'May require payment; never auto-upgrades' },
  retry_later: { zh: '服务暂时不可用，可稍后重试', en: 'Service temporarily unavailable; retry later' },
  check_network: { zh: '检查网络连接，或确认服务是否支持浏览器跨域', en: 'Check network/CORS; local companion may help' },
  increase_timeout_or_retry: { zh: '请求超时，可增大超时或重试', en: 'Request timed out; increase timeout or retry' },
  check_provider_response: { zh: '服务返回了异常/空白结果', en: 'Provider returned an invalid or empty result' },
  choose_supported_service: { zh: '选择支持该能力的服务', en: 'Choose a service supporting this capability' },
  configure_languages: { zh: '配置服务支持的语言', en: 'Configure supported languages' },
  disable_local_only: { zh: '关闭完全本地模式后才能连接外部服务', en: 'Disable local-only mode to use external services' },
  enable_service: { zh: '启用该服务', en: 'Enable this service' },
  set_default_service: { zh: '为能力设置默认服务', en: 'Set a default service for the capability' },
  pending_integration: { zh: '该能力待后续接入，当前不会伪造结果', en: 'Integration pending; no fake results' },
  check_service_configuration: { zh: '检查服务配置与授权', en: 'Check service configuration and authorization' },
  explicit_paid_authorization: { zh: '收费服务需要明确授权', en: 'Paid use requires explicit authorization' },
  review_budget: { zh: '检查预算上限', en: 'Review budget limits' },
  restart_task: { zh: '重新开始任务', en: 'Restart the task' },
};

const HEALTH_LABELS: Record<string, { zh: string; en: string }> = {
  not_tested: { zh: '尚未测试', en: 'Not tested' },
  available: { zh: '可用', en: 'Available' },
  degraded: { zh: '受限/降级', en: 'Degraded / restricted' },
  unconfigured: { zh: '未配置', en: 'Unconfigured' },
  unavailable: { zh: '不可用', en: 'Unavailable' },
  unsupported: { zh: '不支持', en: 'Unsupported' },
  authorization_required: { zh: '需授权/凭据', en: 'Authorization required' },
  pending_integration: { zh: '待接入', en: 'Pending integration' },
  disabled: { zh: '已禁用', en: 'Disabled' },
  blocked: { zh: '已阻止', en: 'Blocked' },
};

function capLabel(cap: Capability, t: T) {
  return t(CAP_LABELS[cap].zh, CAP_LABELS[cap].en);
}
function connectionLabel(connection: string, t: T) {
  const c = CONNECTION_LABELS[connection] ?? { zh: connection, en: connection };
  return t(c.zh, c.en);
}
function connectionHint(connection: string, t: T) {
  const c = CONNECTION_LABELS[connection];
  return c ? t(c.hintZh, c.hintEn) : connection;
}
function isLocalConnection(connection: string) {
  return connection === 'local' || connection === 'browser_builtin';
}
function costLabel(profile: AiServiceProfile, t: T): string {
  const c = profile.cost;
  if (c.kind === 'free') return t('免费', 'Free');
  if (c.kind === 'free_quota') {
    const period = c.freeQuota?.period ?? 'day';
    const periodText =
      period === 'day' ? t('每日', 'per day') : period === 'month' ? t('每月', 'per month') : t('总量', 'total');
    return t(
      `免费额度 ${c.freeQuota?.amount ?? '?'} ${periodText}`,
      `Free quota ${c.freeQuota?.amount ?? '?'} ${period}`,
    );
  }
  if (c.kind === 'metered') {
    const unit = c.unit ?? 'character';
    const price = ((c.unitPriceMinor ?? 0) / 100).toFixed(2);
    return t(`收费 ${c.currency ?? ''} ${price}/${unit}`, `Paid ${c.currency ?? ''} ${price}/${unit}`);
  }
  return t('费用未知（不会自动付费）', 'Cost unknown (no auto-pay)');
}
function costBadge(profile: AiServiceProfile, t: T): { text: string; kind: 'free' | 'paid' | 'unknown' } {
  if (profile.cost.kind === 'free' || profile.cost.kind === 'free_quota')
    return { text: costLabel(profile, t), kind: 'free' };
  if (profile.cost.kind === 'metered') return { text: costLabel(profile, t), kind: 'paid' };
  return { text: costLabel(profile, t), kind: 'unknown' };
}
function healthLabel(status: string, t: T) {
  const h = HEALTH_LABELS[status] ?? { zh: status, en: status };
  return t(h.zh, h.en);
}
function errorSuggestion(error: ServiceError | undefined, t: T): string {
  if (!error) return '';
  const s = SUGGESTION_LABELS[error.suggestion ?? ''] ?? SUGGESTION_LABELS.check_service_configuration!;
  return t(s.zh, s.en);
}
function errorSummary(error: ServiceError | undefined, t: T): string {
  if (!error) return '';
  return `${error.code} · ${errorSuggestion(error, t)}`;
}
function newId() {
  return 'svc-' + globalThis.crypto.randomUUID();
}
function profileFromPreset(preset: ProviderPreset, t: T): AiServiceProfile {
  const id = newId();
  const label = preset.labelKey;
  const zh = preset.providerId === 'glottoflux-local-test' ? t('本地测试适配器', 'Local test adapter') : t(
    ({
      'provider.myMemory': 'MyMemory（受限测试）',
      'provider.browserNative': '浏览器原生翻译',
      'provider.openaiCompatible': 'OpenAI 兼容接口',
      'provider.customEndpoint': '自定义 Endpoint',
      'provider.libreTranslate': 'LibreTranslate 自托管',
      'provider.officialHosted': '官方托管（预留）',
      'provider.localTest': '本地测试适配器',
    } as Record<string, string>)[label] ?? label,
    ({
      'provider.myMemory': 'MyMemory (restricted test)',
      'provider.browserNative': 'Browser native translation',
      'provider.openaiCompatible': 'OpenAI-compatible',
      'provider.customEndpoint': 'Custom endpoint',
      'provider.libreTranslate': 'LibreTranslate self-hosted',
      'provider.officialHosted': 'Official hosted (reserved)',
      'provider.localTest': 'Local test adapter',
    } as Record<string, string>)[label] ?? label,
  );
  return {
    schemaVersion: 1,
    id,
    version: `${id}-r1`,
    revision: 1,
    providerId: preset.providerId,
    instanceName: zh,
    connection: preset.connection,
    capabilities: [...preset.capabilities],
    models: [
      {
        id: preset.modelId,
        version: preset.modelVersion,
        capabilities: [...preset.capabilities],
        languages: ['en', 'zh-Hans'],
      },
    ],
    languages: ['en', 'zh-Hans'],
    cost: structuredClone(preset.defaultCost),
    limits: { maxInputBytes: 5000, ratePerMinute: 60, concurrency: 1 },
    licenseRef: preset.licenseRef,
    enabled: true,
    selectedModelId: preset.modelId,
    timeoutMs: 30_000,
    maxRetries: 1,
    ...(preset.defaultEndpointHost ? { endpointHost: preset.defaultEndpointHost } : {}),
    ...(preset.defaultEndpointUrl ? { endpointUrl: preset.defaultEndpointUrl } : {}),
  };
}

function setOptional<K extends keyof AiServiceProfile>(
  profile: AiServiceProfile,
  key: K,
  value: AiServiceProfile[K] | undefined,
): AiServiceProfile {
  const copy = { ...profile } as Record<string, unknown>;
  if (value === undefined) delete copy[key as string];
  else copy[key as string] = value;
  return copy as unknown as AiServiceProfile;
}

function nextVersionProfile(existing: AiServiceProfile, desired: AiServiceProfile): AiServiceProfile {
  return {
    ...desired,
    schemaVersion: 1,
    id: existing.id,
    revision: existing.revision + 1,
    version: `${existing.id}-r${existing.revision + 1}`,
  };
}

function browserTransport(): NonNullable<AdapterContext['transport']> {
  return async (req: AdapterHttpRequest) => {
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
      credentials: 'omit',
      mode: 'cors',
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k] = v;
    });
    return { status: res.status, headers, body: await res.text() };
  };
}

async function detectBrowserTranslator(): Promise<{ hasTranslator: boolean; availability?: string }> {
  const translator = (window as unknown as {
    Translator?: {
      availability?: (o: { sourceLanguage: string; targetLanguage: string }) => Promise<string>;
    };
  }).Translator;
  if (!translator) return { hasTranslator: false };
  if (typeof translator.availability === 'function') {
    try {
      const availability = await translator.availability({ sourceLanguage: 'en', targetLanguage: 'zh' });
      return { hasTranslator: true, availability };
    } catch {
      return { hasTranslator: true };
    }
  }
  return { hasTranslator: true };
}

export function ServiceCenter({ t, owner }: { t: T; owner: string }) {
  const [state, setState] = useState<ServiceCenterState>();
  const [selectedId, setSelectedId] = useState<string>();
  const [draft, setDraft] = useState<AiServiceProfile>();
  const [isNew, setIsNew] = useState(false);
  const [paramsText, setParamsText] = useState('');
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [capFilter, setCapFilter] = useState<Capability | 'all'>('all');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'local' | 'remote' | 'free' | 'paid' | 'unknown'>('all');
  const [busy, setBusy] = useState(false);
  const [credSecret, setCredSecret] = useState('');
  const [credMode, setCredMode] = useState<CredentialMode>('session');
  const [credList, setCredList] = useState<CredentialSummary[]>([]);
  const [showCatalog, setShowCatalog] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const loaded = await loadServiceCenter(owner);
      if (!alive) return;
      setState(loaded);
      const creds = await credentialList(owner);
      if (alive) setCredList(creds);
    })();
    return () => {
      alive = false;
    };
  }, [owner]);

  const selected = state?.services.find((s) => s.id === selectedId);
  const selectedHealth = state?.health.find((h) => h.serviceId === selectedId);
  const draftHealth = state?.health.find((h) => h.serviceId === draft?.id);
  const hasStoredCredential = useMemo(
    () => !!draft?.credentialRef && credList.some((c) => c.ref === draft.credentialRef),
    [draft?.credentialRef, credList],
  );

  async function commit(
    next: { ok: true; value: ServiceCenterState } | { ok: false; error: { code: string } },
    message: string,
    select?: AiServiceProfile,
  ): Promise<boolean> {
    if (!next.ok) {
      setActionError(next.error.code);
      setNotice('');
      return false;
    }
    const previous = state;
    setState(next.value);
    setActionError('');
    setNotice(message);
    try {
      await saveServiceCenter(owner, next.value);
    } catch (e) {
      setState(previous);
      setActionError(String(e));
      setNotice('');
      return false;
    }
    if (select) {
      setSelectedId(select.id);
      setDraft(structuredClone(select));
      setParamsText(select.customParams ? JSON.stringify(select.customParams, null, 2) : '');
      setIsNew(false);
      setCredSecret('');
    }
    return true;
  }

  function beginAdd(preset: ProviderPreset) {
    const profile = profileFromPreset(preset, t);
    setSelectedId(undefined);
    setDraft(profile);
    setIsNew(true);
    setShowCatalog(false);
    setParamsText('');
    setActionError('');
    setNotice(t('填写后保存新服务', 'Fill in details and save the new service'));
  }

  function selectService(service: AiServiceProfile) {
    setSelectedId(service.id);
    setDraft(structuredClone(service));
    setIsNew(false);
    setParamsText(service.customParams ? JSON.stringify(service.customParams, null, 2) : '');
    setCredSecret('');
    setActionError('');
    setNotice('');
  }

  async function refreshCredentials() {
    setCredList(await credentialList(owner));
  }

  async function saveDraft() {
    if (!draft || !state) return;
    let customParams: Record<string, string | number | boolean> | undefined;
    if (paramsText.trim()) {
      try {
        const parsed = JSON.parse(paramsText) as unknown;
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
          throw Error('INVALID_CUSTOM_PARAMS');
        customParams = parsed as Record<string, string | number | boolean>;
      } catch {
        setActionError(t('自定义参数必须是合法 JSON 对象', 'Custom parameters must be a JSON object'));
        return;
      }
    }
    const toSave = setOptional(draft, 'customParams', customParams);
    if (isNew) {
      const valid = validateAiServiceProfile(toSave);
      if (!valid.ok) {
        setActionError(valid.error.code + (valid.error.path ? ' · ' + valid.error.path : ''));
        return;
      }
      const done = await commit(addService(state, toSave), t('服务已保存', 'Service saved'), toSave);
      if (done) setShowCatalog(false);
      return;
    }
    const existing = state.services.find((s) => s.id === draft.id);
    if (!existing) return;
    const nextProfile = nextVersionProfile(existing, toSave);
    const valid = validateAiServiceProfile(nextProfile);
    if (!valid.ok) {
      setActionError(valid.error.code + (valid.error.path ? ' · ' + valid.error.path : ''));
      return;
    }
    const result = updateService(state, nextProfile);
    const done = await commit(result, t('服务已更新（新版本）', 'Service updated (new version)'), nextProfile);
    if (done) {
      const saved = result.ok ? result.value.services.find((s) => s.id === nextProfile.id) : undefined;
      if (saved) setDraft(structuredClone(saved));
    }
  }

  async function saveCredential() {
    if (!draft || !state || isNew) return;
    const ref = draft.credentialRef ?? newCredentialRef();
    const saved = await credentialSet(owner, ref, credSecret, credMode);
    if (!saved.ok) {
      setActionError(saved.error.code);
      return;
    }
    if (!draft.credentialRef) {
      const existing = state.services.find((s) => s.id === draft.id);
      if (!existing) return;
      const nextProfile = nextVersionProfile(existing, { ...existing, credentialRef: ref });
      const result = updateService(state, nextProfile);
      const done = await commit(result, t('凭据已保存到本机', 'Credential saved locally'), nextProfile);
      if (done) await refreshCredentials();
    } else {
      await refreshCredentials();
      setCredSecret('');
      setActionError('');
      setNotice(t('凭据已保存到本机', 'Credential saved locally'));
    }
  }

  async function removeCredential() {
    if (!draft?.credentialRef || !state || isNew) return;
    await credentialDelete(owner, draft.credentialRef);
    const existing = state.services.find((s) => s.id === draft.id);
    if (existing) {
      const desired = { ...existing } as Record<string, unknown>;
      delete desired.credentialRef;
      const nextProfile = nextVersionProfile(existing, desired as unknown as AiServiceProfile);
      const result = updateService(state, nextProfile);
      await commit(result, t('凭据已删除', 'Credential deleted'), nextProfile);
    }
    await refreshCredentials();
  }

  async function testService(service: AiServiceProfile) {
    if (!state) return;
    const resolved = registry.resolve(service);
    const checkedAt = Date.now();
    if (!resolved.ok) {
      await commit(
        recordServiceHealth(state, {
          serviceId: service.id,
          serviceVersion: service.version,
          providerId: service.providerId,
          status: 'unconfigured',
          checkedAt,
          error: { code: 'UNKNOWN_ADAPTER', category: 'config', retryable: false, suggestion: 'check_config' },
        }),
        t('未找到对应适配器', 'No matching adapter'),
      );
      return;
    }
    const adapter = resolved.value;
    const remote = !isLocalConnection(service.connection);
    if (state.localOnly && remote) {
      setActionError(t('完全本地模式已开启，禁止外部连接探测', 'Local-only mode blocks external probes'));
      return;
    }
    if (remote) {
      const paid = service.cost.kind === 'metered' || service.cost.kind === 'unknown';
      if (
        !confirm(
          paid
            ? t(
                '测试将向第三方发送最小探测请求，可能产生少量费用。是否继续？',
                'This test sends a minimal probe to a third party and may incur cost. Continue?',
              )
            : t(
                '测试将向第三方发送最小探测请求。是否继续？',
                'This test sends a minimal probe to a third party. Continue?',
              ),
        )
      )
        return;
    }
    setBusy(true);
    try {
      const credential = service.credentialRef
        ? await credentialGet(owner, service.credentialRef)
        : undefined;
      const context: AdapterContext = {
        nowMs: () => Date.now(),
        localOnly: state.localOnly,
        explicitConsent: true,
        ...(credential !== undefined ? { credential } : {}),
        ...(remote ? { transport: browserTransport() } : {}),
        ...(service.connection === 'browser_builtin' ? { browser: await detectBrowserTranslator() } : {}),
        sleepMs: (ms) => new Promise((r) => setTimeout(r, ms)),
      };
      const result = await adapter.testConnection(service, context);
      const health = {
        serviceId: service.id,
        serviceVersion: service.version,
        providerId: service.providerId,
        status: result.status,
        checkedAt: result.checkedAt,
        ...(result.latencyMs !== undefined ? { latencyMs: result.latencyMs } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.capabilities ? { capabilities: result.capabilities } : {}),
        ...(result.languages ? { languages: result.languages } : {}),
        ...(result.note ? { note: result.note } : {}),
      };
      const latest = await loadServiceCenter(owner);
      const next = recordServiceHealth(latest.revision >= state.revision ? latest : state, health);
      await commit(next, t('连接测试完成', 'Connection test finished'));
    } catch (e) {
      setActionError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function copyService(service: AiServiceProfile) {
    if (!state) return;
    const id = newId();
    const result = duplicateService(state, service.id, {
      id,
      instanceName: `${service.instanceName} ${t('副本', 'copy')}`,
    });
    if (!result.ok) {
      setActionError(result.error.code);
      return;
    }
    const created = result.value.services.find((s) => s.id === id);
    await commit(result, t('服务已复制（未复制凭据）', 'Service copied (credential not copied)'), created);
  }

  async function removeService(service: AiServiceProfile) {
    if (!state) return;
    const impact = serviceDeleteImpact(state, service.id);
    const refs =
      impact.defaultCapabilities.length > 0
        ? t(
            `该服务是默认服务：${impact.defaultCapabilities.map((c) => capLabel(c, t)).join('、')}。删除后将清除这些默认选择，不会自动替换为其他服务。`,
            `This service is the default for: ${impact.defaultCapabilities.map((c) => capLabel(c, t)).join(', ')}. Defaults will be cleared without automatic replacement.`,
          )
        : '';
    if (
      !confirm(
        t(
          `删除服务「${service.instanceName}」？${refs} 已生成的译文和音频不会删除；已有制作任务仍保留原服务版本引用。`,
          `Delete "${service.instanceName}"? ${refs} Generated translations and audio are not deleted; existing tasks retain their original service version reference.`,
        ),
      )
    )
      return;
    const result = deleteService(state, service.id, {
      ...(impact.defaultCapabilities.length ? { clearDefaults: true } : {}),
    });
    const ok = await commit(result, t('服务已删除', 'Service deleted'));
    if (ok) {
      setSelectedId(undefined);
      setDraft(undefined);
      setIsNew(false);
    }
  }

  async function setDefault(capability: Capability, serviceId: string) {
    if (!state) return;
    const result = serviceId
      ? setDefaultService(state, capability, serviceId)
      : clearDefaultService(state, capability);
    await commit(result, t('默认服务已更新（仅影响新制作任务）', 'Default updated (new tasks only)'));
  }

  async function toggleService(service: AiServiceProfile, enabled: boolean) {
    if (!state) return;
    const result = setServiceEnabled(state, service.id, enabled);
    const done = await commit(result, enabled ? t('服务已启用', 'Service enabled') : t('服务已禁用', 'Service disabled'));
    if (done && draft?.id === service.id) {
      const updated = result.ok ? result.value.services.find((s) => s.id === service.id) : undefined;
      if (updated) setDraft(structuredClone(updated));
    }
  }

  async function toggleLocalOnly(enabled: boolean) {
    if (!state) return;
    await commit(setLocalOnly(state, enabled), enabled ? t('已开启完全本地模式', 'Local-only mode on') : t('已关闭完全本地模式', 'Local-only mode off'));
  }

  function downloadExport() {
    if (!state) return;
    const exported = exportServiceConfig(state);
    if (!exported.ok) {
      setActionError(exported.error.code);
      return;
    }
    const text = JSON.stringify(exported.value, null, 2);
    if (text.includes('credentialRef')) {
      setActionError('EXPORT_PRIVACY_GUARD');
      return;
    }
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'glottoflux-services.json';
    a.click();
    URL.revokeObjectURL(url);
    setNotice(t('已导出配置（不含凭据）', 'Configuration exported (no credentials)'));
  }

  async function importFile(file: File) {
    if (!state) return;
    try {
      const parsed: unknown = JSON.parse(await file.text());
      const imported = importServiceConfig(parsed);
      if (!imported.ok) {
        setActionError(imported.error.code);
        return;
      }
      await commit(imported, t('已导入配置；远端连接默认禁用，未导入凭据', 'Imported; remote connections disabled and no credentials imported'));
    } catch {
      setActionError('INVALID_JSON');
    }
  }

  const visibleServices = useMemo(() => {
    if (!state) return [];
    return state.services.filter((s) => {
      if (capFilter !== 'all' && !s.capabilities.includes(capFilter)) return false;
      if (sourceFilter === 'local') return isLocalConnection(s.connection);
      if (sourceFilter === 'remote') return !isLocalConnection(s.connection);
      if (sourceFilter === 'free') return s.cost.kind === 'free' || s.cost.kind === 'free_quota';
      if (sourceFilter === 'paid') return s.cost.kind === 'metered';
      if (sourceFilter === 'unknown') return s.cost.kind === 'unknown';
      return true;
    });
  }, [state, capFilter, sourceFilter]);

  if (!state) {
    return (
      <section className="servicesPage">
        <div className="servicesCard">
          <h1>{t('AI 服务中心', 'AI Service Center')}</h1>
          <p>{t('正在读取本机服务配置…', 'Loading local service configuration…')}</p>
        </div>
      </section>
    );
  }

  const defaults = Object.fromEntries(state.defaults.map((d) => [d.capability, d]));
  const freeCount = state.services.filter((s) => s.cost.kind === 'free' || s.cost.kind === 'free_quota').length;
  const paidCount = state.services.filter((s) => s.cost.kind === 'metered').length;
  const localCount = state.services.filter((s) => isLocalConnection(s.connection)).length;
  const remoteCount = state.services.length - localCount;
  const selectedPreset = draft ? presetFor(draft.providerId) : undefined;

  function updateDraft(patch: Partial<AiServiceProfile>) {
    setDraft((d) => (d ? ({ ...d, ...patch } as AiServiceProfile) : d));
  }
  function toggleCapability(cap: Capability) {
    setDraft((d) => {
      if (!d) return d;
      const has = d.capabilities.includes(cap);
      const capabilities = has ? d.capabilities.filter((c) => c !== cap) : [...d.capabilities, cap];
      if (!capabilities.length) return d;
      const models = d.models.map((m) => ({ ...m, capabilities: [...capabilities] }));
      return { ...d, capabilities, models };
    });
  }
  function updateEndpointUrl(url: string) {
    setDraft((d) => {
      if (!d) return d;
      let host: string | undefined;
      try {
        if (url.trim()) host = new URL(url).hostname;
      } catch {
        host = d.endpointHost;
      }
      let next = setOptional(d, 'endpointUrl', url.trim() ? url.trim() : undefined);
      if (host) next = { ...next, endpointHost: host };
      else next = setOptional(next, 'endpointHost', undefined);
      return next;
    });
  }
  function updateCost(patch: Partial<AiServiceProfile['cost']>) {
    setDraft((d) =>
      d ? ({ ...d, cost: { ...d.cost, ...patch } as AiServiceProfile['cost'] } as AiServiceProfile) : d,
    );
  }

  return (
    <section className="servicesPage" aria-label={t('AI 服务中心', 'AI Service Center')}>
      <div className="servicesHero">
        <div>
          <span className="servicesKicker">
            <Glyph k="services" /> {t('AI 服务中心', 'AI Service Center')}
          </span>
          <h1>{t('选择怎样制作你的内容', 'Choose how your content is prepared')}</h1>
          <p>
            {t(
              '服务配置与凭据只保存在本机，不进入账户同步或公开内容包。免费服务失败不会自动切换到收费服务。',
              'Service configuration and credentials stay on this device. They never enter account sync or public packages. Free failures never auto-switch to paid services.',
            )}
          </p>
        </div>
        <div className="servicesSummary" aria-label={t('概览', 'Overview')}>
          <span className="pill free">{t('免费', 'Free')} {freeCount}</span>
          <span className="pill paid">{t('收费', 'Paid')} {paidCount}</span>
          <span className="pill local">{t('本地', 'Local')} {localCount}</span>
          <span className="pill remote">{t('外发第三方', 'Third-party')} {remoteCount}</span>
        </div>
      </div>

      <div className={`localBanner ${state.localOnly ? 'on' : ''}`}>
        <label>
          <input
            type="checkbox"
            aria-label={t('完全本地模式', 'Local-only mode')}
            checked={state.localOnly}
            onChange={(e) => void toggleLocalOnly(e.target.checked)}
          />
          <strong>{t('完全本地模式', 'Local-only mode')}</strong>
          <small>
            {t(
              '开启后禁止所有外部模型调用和连接探测；仅本地/浏览器原生服务可运行。',
              'Blocks external model calls and probes; only local/browser-native services may run.',
            )}
          </small>
        </label>
        <div className="servicesTools">
          <button onClick={() => setShowCatalog((v) => !v)} aria-expanded={showCatalog}>
            + {t('添加服务', 'Add service')}
          </button>
          <button onClick={downloadExport}>{t('导出配置', 'Export config')}</button>
          <label className="fileButton">
            {t('导入配置', 'Import config')}
            <input
              type="file"
              accept="application/json"
              aria-label={t('导入配置', 'Import config')}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void importFile(file);
                e.target.value = '';
              }}
            />
          </label>
        </div>
      </div>
      {notice && (
        <p className="servicesNotice" role="status">
          {notice}
        </p>
      )}
      {actionError && (
        <p className="servicesError" role="alert">
          {actionError}{' '}
          <button onClick={() => setActionError('')} aria-label={t('关闭错误', 'Dismiss error')}>
            ×
          </button>
        </p>
      )}

      {showCatalog && (
        <div className="servicesCard catalog">
          <h2>{t('选择服务来源', 'Choose a provider')}</h2>
          <p>
            {t(
              '标注“需配置/待接入/受限”的服务不会伪造连接成功。所有凭据只保存在本机。',
              'Providers marked restricted/pending/needs-config never fabricate success. Credentials stay local.',
            )}
          </p>
          <div className="catalogGrid">
            {PROVIDER_CATALOG.map((preset) => (
              <article key={preset.providerId} className="catalogItem">
                <strong>{t(({
                  'provider.myMemory': 'MyMemory（受限测试）',
                  'provider.browserNative': '浏览器原生翻译',
                  'provider.openaiCompatible': 'OpenAI 兼容接口',
                  'provider.customEndpoint': '自定义 Endpoint',
                  'provider.libreTranslate': 'LibreTranslate 自托管',
                  'provider.officialHosted': '官方托管（预留）',
                  'provider.localTest': '本地测试适配器',
                } as Record<string, string>)[preset.labelKey] ?? preset.labelKey,
                  ({
                    'provider.myMemory': 'MyMemory (restricted test)',
                    'provider.browserNative': 'Browser native translation',
                    'provider.openaiCompatible': 'OpenAI-compatible',
                    'provider.customEndpoint': 'Custom endpoint',
                    'provider.libreTranslate': 'LibreTranslate self-hosted',
                    'provider.officialHosted': 'Official hosted (reserved)',
                    'provider.localTest': 'Local test adapter',
                  } as Record<string, string>)[preset.labelKey] ?? preset.labelKey)}</strong>
                <div className="tags">
                  <span className={`pill ${isLocalConnection(preset.connection) ? 'local' : 'remote'}`}>
                    {connectionLabel(preset.connection, t)}
                  </span>
                  <span className={`pill ${preset.status === 'available' ? 'free' : 'warn'}`}>
                    {preset.status === 'available'
                      ? t('可用于本地测试', 'Available for local test')
                      : preset.status === 'restricted'
                        ? t('受限/单句', 'Restricted / sentences')
                        : preset.status === 'detect_only'
                          ? t('仅能力检测', 'Detection only')
                          : preset.status === 'pending_integration'
                            ? t('待接入', 'Pending integration')
                            : t('需配置', 'Needs config')}
                  </span>
                </div>
                <p>{preset.capabilities.map((c) => capLabel(c, t)).join(' · ')}</p>
                <button onClick={() => beginAdd(preset)}>{t('添加此来源', 'Add this provider')}</button>
              </article>
            ))}
          </div>
        </div>
      )}

      <div className="servicesLayout">
        <div className="servicesListWrap">
          <div className="servicesFilters">
            <label>
              {t('按功能', 'Capability')}
              <select
                aria-label={t('按功能筛选', 'Filter by capability')}
                value={capFilter}
                onChange={(e) => setCapFilter(e.target.value as Capability | 'all')}
              >
                <option value="all">{t('全部功能', 'All capabilities')}</option>
                {CAPABILITIES.map((c) => (
                  <option key={c} value={c}>
                    {capLabel(c, t)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('按来源', 'Source')}
              <select
                aria-label={t('按来源筛选', 'Filter by source')}
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value as typeof sourceFilter)}
              >
                <option value="all">{t('全部来源', 'All sources')}</option>
                <option value="local">{t('本地/浏览器', 'Local / browser')}</option>
                <option value="remote">{t('会发送数据到第三方', 'Sends data to third party')}</option>
                <option value="free">{t('免费', 'Free')}</option>
                <option value="paid">{t('收费', 'Paid')}</option>
                <option value="unknown">{t('费用未知', 'Cost unknown')}</option>
              </select>
            </label>
          </div>
          {visibleServices.length === 0 ? (
            <div className="servicesEmpty servicesCard">
              <p>
                {t(
                  '还没有符合条件的服务。点击“添加服务”选择免费直连、浏览器原生、本地测试或自有密钥服务。',
                  'No matching services yet. Add a free direct, browser-native, local test or BYOK service.',
                )}
              </p>
            </div>
          ) : (
            <div className="serviceGrid">
              {visibleServices.map((service) => {
                const badge = costBadge(service, t);
                const health = state.health.find((h) => h.serviceId === service.id);
                const defaultFor = state.defaults
                  .filter((d) => d.serviceId === service.id)
                  .map((d) => capLabel(d.capability, t));
                return (
                  <article
                    key={service.id}
                    className={`serviceCard ${selectedId === service.id ? 'selected' : ''} ${service.enabled === false ? 'off' : ''}`}
                    data-service-id={service.id}
                  >
                    <button className="serviceSelect" onClick={() => selectService(service)}>
                      <span className="serviceTitle">
                        <strong>{service.instanceName}</strong>
                        <small>{service.providerId} · v{service.revision}</small>
                      </span>
                      <span className="tags">
                        <span className={`pill ${isLocalConnection(service.connection) ? 'local' : 'remote'}`}>
                          {connectionLabel(service.connection, t)}
                        </span>
                        <span className={`pill ${badge.kind}`}>{badge.text}</span>
                        {service.enabled === false && <span className="pill warn">{t('已禁用', 'Disabled')}</span>}
                      </span>
                    </button>
                    <div className="tags">
                      {service.capabilities.map((c) => (
                        <span key={c} className="capTag">
                          {capLabel(c, t)}
                        </span>
                      ))}
                    </div>
                    {defaultFor.length > 0 && (
                      <small className="defaultLine">
                        {t('默认：', 'Default: ')} {defaultFor.join('、')}
                      </small>
                    )}
                    <small className={`healthLine status-${health?.status ?? 'not_tested'}`}>
                      {healthLabel(health?.status ?? 'not_tested', t)}
                      {health?.error ? ` · ${errorSummary(health.error, t)}` : ''}
                    </small>
                    <div className="serviceCardActions">
                      <button
                        onClick={() => void testService(service)}
                        disabled={busy || (state.localOnly && !isLocalConnection(service.connection))}
                      >
                        {t('测试连接', 'Test')}
                      </button>
                      <button onClick={() => void toggleService(service, service.enabled === false)}>
                        {service.enabled === false ? t('启用', 'Enable') : t('禁用', 'Disable')}
                      </button>
                      <button onClick={() => void copyService(service)}>{t('复制', 'Copy')}</button>
                      <button onClick={() => void removeService(service)}>{t('删除', 'Delete')}</button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          <div className="servicesCard defaultsCard">
            <h2>{t('各功能默认服务', 'Default service per capability')}</h2>
            <p>
              {t(
                '默认选择只影响符合条件的新制作任务；已开始任务保留原服务版本，不会静默替换提供商。',
                'Defaults apply to new tasks only. Existing tasks keep their original service version; providers are never silently replaced.',
              )}
            </p>
            <div className="defaultsGrid">
              {CAPABILITIES.map((cap) => {
                const current = defaults[cap];
                const options = state.services.filter(
                  (s) => s.enabled !== false && s.capabilities.includes(cap),
                );
                return (
                  <label key={cap} className="defaultRow">
                    <span>{capLabel(cap, t)}</span>
                    <select
                      aria-label={t(cap + ' 默认服务', cap + ' default service')}
                      value={current?.serviceId ?? ''}
                      onChange={(e) => void setDefault(cap, e.target.value)}
                    >
                      <option value="">{t('未设置', 'Not set')}</option>
                      {options.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.instanceName} · {connectionLabel(s.connection, t)}
                        </option>
                      ))}
                    </select>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="servicesCard safetyCard">
            <h2>{t('费用、数据与安全边界', 'Cost, data and safety boundaries')}</h2>
            <ul>
              <li>
                {t(
                  '本地/浏览器原生：不会把所选文本发送到第三方；浏览器原生可能需要语言包。',
                  'Local/browser-native: selected text is not sent to a third party; browser-native may need a language pack.',
                )}
              </li>
              <li>
                {t(
                  '免费直连/自托管/BYOK：可能把所选文本发送到对应第三方或你的服务器；请先确认授权与隐私条款。',
                  'Free direct/self-hosted/BYOK: selected text may be sent to that third party or your server; verify authorization and privacy terms.',
                )}
              </li>
              <li>
                {t(
                  '凭据仅保存在本机浏览器，不做加密承诺：同源脚本可以读取；Base64 不是加密。凭据不会进入同步、导出、日志或截图。',
                  'Credentials are local browser storage, not encryption: same-origin scripts can read them; Base64 is not encryption. Credentials never enter sync, export, logs or screenshots.',
                )}
              </li>
              <li>
                {t(
                  '连接测试只有在你点击并确认后才会发出最小探测请求；不会自动探测，也不会自动从免费切换到收费。',
                  'Probes run only after your explicit click and confirmation; no automatic probes and no automatic free-to-paid fallback.',
                )}
              </li>
            </ul>
          </div>
        </div>

        <div className="servicesEditorWrap">
          {!draft ? (
            <div className="servicesCard editorPlaceholder">
              <h2>{t('服务配置', 'Service configuration')}</h2>
              <p>
                {t(
                  '选择左侧服务查看配置，或点击“添加服务”。普通用户可直接查看每个服务的免费/收费、本地/第三方标签。',
                  'Select a service to inspect its configuration, or add a new service. Free/paid and local/third-party labels are shown directly.',
                )}
              </p>
            </div>
          ) : (
            <div className="servicesCard serviceEditor">
              <div className="editorHead">
                <div>
                  <small>{isNew ? t('新服务', 'New service') : `${draft.providerId} · ${connectionLabel(draft.connection, t)}`}</small>
                  <h2>{draft.instanceName || t('未命名服务', 'Unnamed service')}</h2>
                </div>
                <label className="switchRow">
                  <input
                    type="checkbox"
                    aria-label={t('启用服务', 'Service enabled')}
                    checked={draft.enabled !== false}
                    onChange={(e) => updateDraft({ enabled: e.target.checked })}
                  />
                  {t('启用', 'Enabled')}
                </label>
              </div>
              <p className="editorHint">{connectionHint(draft.connection, t)}</p>
              {selectedPreset && (
                <p className="editorHint">
                  {t(
                    '来源状态：',
                    'Provider status: ',
                  )}
                  {selectedPreset.status === 'available'
                    ? t('本地测试可用', 'Available for local test')
                    : selectedPreset.status === 'restricted'
                      ? t('受限（短句/额度），长文未通过', 'Restricted (short text/quota); long-form blocked')
                      : selectedPreset.status === 'detect_only'
                        ? t('仅能力检测，真实翻译待接入', 'Detection only; execution pending')
                        : selectedPreset.status === 'pending_integration'
                          ? t('待接入，不会伪造响应', 'Pending integration; no fake responses')
                          : t('需配置 Endpoint/密钥/模型', 'Needs endpoint/key/model configuration')}
                </p>
              )}
              <div className="formGrid">
                <label>
                  {t('名称', 'Name')}
                  <input
                    aria-label={t('服务名称', 'Service name')}
                    value={draft.instanceName}
                    onChange={(e) => updateDraft({ instanceName: e.target.value })}
                    maxLength={120}
                  />
                </label>
                <label>
                  {t('模型', 'Model')}
                  <select
                    aria-label={t('模型', 'Model')}
                    value={draft.selectedModelId ?? draft.models[0]?.id ?? ''}
                    onChange={(e) => {
                      const modelId = e.target.value;
                      updateDraft({ selectedModelId: modelId });
                    }}
                  >
                    {draft.models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.id} ({m.version})
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t('支持语言（逗号分隔）', 'Languages (comma separated)')}
                  <input
                    aria-label={t('支持语言', 'Supported languages')}
                    value={draft.languages.join(', ')}
                    onChange={(e) => {
                      const languages = e.target.value
                        .split(',')
                        .map((x) => x.trim())
                        .filter(Boolean);
                      setDraft((d) =>
                        d
                          ? {
                              ...d,
                              languages,
                              models: d.models.map((m) => ({ ...m, languages })),
                            }
                          : d,
                      );
                    }}
                  />
                </label>
              </div>

              <fieldset className="capFieldset">
                <legend>{t('服务能力', 'Capabilities')}</legend>
                <div className="capChoices">
                  {CAPABILITIES.map((cap) => (
                    <label key={cap} className="capChoice">
                      <input
                        type="checkbox"
                        checked={draft.capabilities.includes(cap)}
                        onChange={() => toggleCapability(cap)}
                      />
                      {capLabel(cap, t)}
                    </label>
                  ))}
                </div>
              </fieldset>

              {!isLocalConnection(draft.connection) && (
                <label>
                  {t('Endpoint 地址', 'Endpoint URL')}
                  <input
                    aria-label={t('Endpoint 地址', 'Endpoint URL')}
                    value={draft.endpointUrl ?? ''}
                    placeholder="https://api.example.com/v1"
                    onChange={(e) => updateEndpointUrl(e.target.value)}
                  />
                </label>
              )}

              <div className="formGrid">
                <label>
                  {t('费用类型', 'Cost type')}
                  <select
                    aria-label={t('费用类型', 'Cost type')}
                    value={draft.cost.kind}
                    onChange={(e) => {
                      const kind = e.target.value as AiServiceProfile['cost']['kind'];
                      const nextCost: AiServiceProfile['cost'] =
                        kind === 'free'
                          ? { kind: 'free' }
                          : kind === 'free_quota'
                            ? { kind: 'free_quota', freeQuota: { amount: 5000, period: 'day' } }
                            : kind === 'metered'
                              ? { kind: 'metered', currency: 'USD', unit: 'character', unitPriceMinor: 1 }
                              : { kind: 'unknown' };
                      setDraft((d) => (d ? { ...d, cost: nextCost } : d));
                    }}
                  >
                    <option value="free">{t('免费', 'Free')}</option>
                    <option value="free_quota">{t('有限免费额度', 'Free quota')}</option>
                    <option value="metered">{t('按量收费', 'Metered')}</option>
                    <option value="unknown">{t('费用未知', 'Unknown')}</option>
                  </select>
                </label>
                {draft.cost.kind === 'free_quota' && (
                  <>
                    <label>
                      {t('免费额度数量', 'Free quota amount')}
                      <input
                        type="number"
                        min={1}
                        value={draft.cost.freeQuota?.amount ?? 5000}
                        onChange={(e) =>
                          updateCost({
                            freeQuota: {
                              amount: Math.max(1, Number(e.target.value) || 1),
                              period: draft.cost.freeQuota?.period ?? 'day',
                            },
                          })
                        }
                      />
                    </label>
                    <label>
                      {t('额度周期', 'Quota period')}
                      <select
                        value={draft.cost.freeQuota?.period ?? 'day'}
                        onChange={(e) =>
                          updateCost({
                            freeQuota: {
                              amount: draft.cost.freeQuota?.amount ?? 5000,
                              period: e.target.value as 'day' | 'month' | 'total',
                            },
                          })
                        }
                      >
                        <option value="day">{t('每日', 'Day')}</option>
                        <option value="month">{t('每月', 'Month')}</option>
                        <option value="total">{t('总量', 'Total')}</option>
                      </select>
                    </label>
                  </>
                )}
                {draft.cost.kind === 'metered' && (
                  <>
                    <label>
                      {t('货币', 'Currency')}
                      <input
                        value={draft.cost.currency ?? 'USD'}
                        onChange={(e) => updateCost({ currency: e.target.value.trim() || 'USD' })}
                      />
                    </label>
                    <label>
                      {t('计量单位', 'Unit')}
                      <select
                        value={draft.cost.unit ?? 'character'}
                        onChange={(e) =>
                          updateCost({ unit: e.target.value as NonNullable<AiServiceProfile['cost']['unit']> })
                        }
                      >
                        <option value="character">{t('字符', 'Character')}</option>
                        <option value="byte">{t('字节', 'Byte')}</option>
                        <option value="token">{t('Token', 'Token')}</option>
                        <option value="audio_ms">{t('音频毫秒', 'Audio ms')}</option>
                        <option value="request">{t('请求', 'Request')}</option>
                      </select>
                    </label>
                    <label>
                      {t('单价（最小货币单位/单位）', 'Unit price (minor units)')}
                      <input
                        type="number"
                        min={0}
                        value={draft.cost.unitPriceMinor ?? 1}
                        onChange={(e) => updateCost({ unitPriceMinor: Math.max(0, Number(e.target.value) || 0) })}
                      />
                    </label>
                  </>
                )}
              </div>
              <p className={`costExplain ${costBadge(draft, t).kind}`}>{costLabel(draft, t)}</p>

              <details className="advanced">
                <summary>{t('高级参数（并发、超时、重试、自定义参数）', 'Advanced (concurrency, timeout, retries, params)')}</summary>
                <div className="formGrid">
                  <label>
                    {t('并发', 'Concurrency')}
                    <input
                      type="number"
                      min={1}
                      max={16}
                      value={draft.limits.concurrency ?? 1}
                      onChange={(e) =>
                        setDraft((d) =>
                          d
                            ? {
                                ...d,
                                limits: {
                                  ...d.limits,
                                  concurrency: Math.max(1, Math.min(16, Number(e.target.value) || 1)),
                                },
                              }
                            : d,
                        )
                      }
                    />
                  </label>
                  <label>
                    {t('超时（毫秒）', 'Timeout (ms)')}
                    <input
                      type="number"
                      min={1000}
                      max={120000}
                      value={draft.timeoutMs ?? 30000}
                      onChange={(e) =>
                        updateDraft({
                          timeoutMs: Math.max(1000, Math.min(120000, Number(e.target.value) || 30000)),
                        })
                      }
                    />
                  </label>
                  <label>
                    {t('重试次数', 'Retries')}
                    <input
                      type="number"
                      min={0}
                      max={5}
                      value={draft.maxRetries ?? 1}
                      onChange={(e) => updateDraft({ maxRetries: Math.max(0, Math.min(5, Number(e.target.value) || 0)) })}
                    />
                  </label>
                  <label>
                    {t('每分钟速率', 'Rate / minute')}
                    <input
                      type="number"
                      min={0}
                      value={draft.limits.ratePerMinute ?? 60}
                      onChange={(e) =>
                        setDraft((d) =>
                          d
                            ? {
                                ...d,
                                limits: {
                                  ...d.limits,
                                  ratePerMinute: Math.max(0, Number(e.target.value) || 0),
                                },
                              }
                            : d,
                        )
                      }
                    />
                  </label>
                </div>
                <label>
                  {t('自定义提示词（仅保存在本机配置）', 'Custom prompt (local config only)')}
                  <textarea
                    aria-label={t('自定义提示词', 'Custom prompt')}
                    rows={3}
                    value={draft.customPrompt ?? ''}
                    onChange={(e) =>
                      setDraft((d) =>
                        d ? setOptional(d, 'customPrompt', e.target.value.trim() ? e.target.value : undefined) : d,
                      )
                    }
                  />
                </label>
                <label>
                  {t('自定义参数（JSON 对象）', 'Custom parameters (JSON object)')}
                  <textarea
                    aria-label={t('自定义参数', 'Custom parameters')}
                    rows={2}
                    value={paramsText}
                    placeholder='{"temperature": 0.2}'
                    onChange={(e) => setParamsText(e.target.value)}
                  />
                </label>
              </details>

              <div className="credentialBox">
                <h3>{t('本机凭据', 'Local credential')}</h3>
                <p>
                  {draft.credentialRef
                    ? hasStoredCredential
                      ? t('已在本机保存该凭据引用（内容不显示）。', 'A credential is stored locally for this reference (value hidden).')
                      : t('已配置凭据引用，但本机尚未保存密钥。', 'Credential reference set, but no secret is stored on this device yet.')
                    : t('尚未设置凭据。保存服务后可添加本机凭据。', 'No credential yet. Save the service, then add a local credential.')}
                </p>
                {!isNew && draft.enabled !== undefined ? (
                  <>
                    <div className="formGrid">
                      <label>
                        {t('API Key / Token', 'API key / token')}
                        <input
                          type="password"
                          aria-label={t('凭据密钥', 'Credential secret')}
                          autoComplete="off"
                          value={credSecret}
                          onChange={(e) => setCredSecret(e.target.value)}
                        />
                      </label>
                      <label>
                        {t('保存方式', 'Storage')}
                        <select
                          aria-label={t('凭据保存方式', 'Credential storage')}
                          value={credMode}
                          onChange={(e) => setCredMode(e.target.value as CredentialMode)}
                        >
                          <option value="session">{t('仅本次会话', 'This session only')}</option>
                          <option value="persistent">{t('本机持久保存', 'Persist on this device')}</option>
                        </select>
                      </label>
                    </div>
                    <div className="credentialActions">
                      <button onClick={() => void saveCredential()} disabled={!credSecret.trim()}>
                        {draft.credentialRef ? t('替换/保存凭据', 'Replace / save') : t('保存凭据', 'Save credential')}
                      </button>
                      <button onClick={() => void removeCredential()} disabled={!draft.credentialRef}>
                        {t('删除凭据', 'Delete credential')}
                      </button>
                    </div>
                    <small>
                      {t(
                        '凭据只保存在本机浏览器，不加密承诺；不会进入同步、导出、错误或日志。',
                        'Credentials stay in local browser storage, not encryption; never in sync, exports, errors or logs.',
                      )}
                    </small>
                  </>
                ) : (
                  <small>
                    {t('新服务保存后即可管理凭据。', 'Save the new service first to manage its credential.')}
                  </small>
                )}
              </div>

              {draftHealth && (
                <div className={`healthBox status-${draftHealth.status}`}>
                  <strong>
                    {t('最近检测', 'Last check')}: {healthLabel(draftHealth.status, t)}
                  </strong>
                  {draftHealth.checkedAt !== undefined && (
                    <small>{new Date(draftHealth.checkedAt).toLocaleString()}</small>
                  )}
                  {draftHealth.latencyMs !== undefined && <small>{draftHealth.latencyMs} ms</small>}
                  {draftHealth.error && <p>{errorSummary(draftHealth.error, t)}</p>}
                  {draftHealth.note && <small>{draftHealth.note}</small>}
                </div>
              )}

              <div className="editorActions">
                <button className="apply" onClick={() => void saveDraft()}>
                  {isNew ? t('保存服务', 'Save service') : t('保存新版本', 'Save new version')}
                </button>
                {!isNew && selected && (
                  <>
                    <button onClick={() => void testService(selected)} disabled={busy}>
                      {t('测试连接', 'Test connection')}
                    </button>
                    <button onClick={() => void copyService(selected)}>{t('复制', 'Copy')}</button>
                    <button onClick={() => void removeService(selected)}>{t('删除', 'Delete')}</button>
                  </>
                )}
                <button
                  className="link"
                  onClick={() => {
                    setDraft(undefined);
                    setSelectedId(undefined);
                    setIsNew(false);
                  }}
                >
                  {t('关闭编辑', 'Close editor')}
                </button>
              </div>
              {selected && selected.version !== draft.version && !isNew && (
                <small>
                  {t(
                    '已保存新版本；新任务使用新版本，旧任务保留原版本引用。',
                    'New version saved; new tasks use it while old tasks keep their version reference.',
                  )}
                </small>
              )}
              {selectedHealth && (
                <small>
                  {t('列表状态：', 'List status: ')}
                  {healthLabel(selectedHealth.status, t)}
                </small>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

