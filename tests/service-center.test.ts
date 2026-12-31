import { describe, expect, it } from 'vitest';
import { validateAiServiceProfile, type AiServiceProfile } from '@glottoflux/contracts';
import {
  MemoryCredentialVault,
  PROVIDER_CATALOG,
  addService,
  captureServiceTaskBinding,
  clearDefaultService,
  containsCredentialLikeValue,
  createBrowserNativeAdapter,
  createCustomEndpointAdapter,
  createDefaultAdapterRegistry,
  createLocalTestAdapter,
  createMyMemoryServiceAdapter,
  createOpenAiCompatibleAdapter,
  createSelfHostedAdapter,
  credentialNamespace,
  deleteService,
  duplicateService,
  emptyServiceCenterState,
  exportServiceConfig,
  importServiceConfig,
  newCredentialRef,
  normalizeServiceError,
  patchService,
  presetFor,
  recordServiceHealth,
  redactSecrets,
  selectServiceModel,
  serviceDeleteImpact,
  serviceNamespace,
  setDefaultService,
  setLocalOnly,
  setServiceEnabled,
  updateService,
  validateCredentialSecret,
} from '@glottoflux/application';
import { validateServiceCenterState } from '@glottoflux/contracts';

function profileFor(
  providerId: string,
  patch: Partial<AiServiceProfile> = {},
): AiServiceProfile {
  const preset = presetFor(providerId);
  if (!preset) throw Error('unknown preset ' + providerId);
  const capabilities = preset.capabilities;
  const modelId = preset.modelId;
  const base: AiServiceProfile = {
    schemaVersion: 1,
    id: `${providerId}-1`,
    version: `${providerId}-1-v1`,
    revision: 1,
    providerId,
    instanceName: preset.labelKey,
    connection: preset.connection,
    capabilities,
    models: [
      {
        id: modelId,
        version: preset.modelVersion,
        capabilities,
        languages: ['en', 'zh-Hans'],
      },
    ],
    languages: ['en', 'zh-Hans'],
    cost: structuredClone(preset.defaultCost),
    limits: { maxInputBytes: 5000, concurrency: 1, ratePerMinute: 60 },
    licenseRef: preset.licenseRef,
    enabled: true,
    selectedModelId: modelId,
    timeoutMs: 10_000,
    maxRetries: 1,
    ...(preset.defaultEndpointHost ? { endpointHost: preset.defaultEndpointHost } : {}),
    ...(preset.defaultEndpointUrl ? { endpointUrl: preset.defaultEndpointUrl } : {}),
    ...(preset.needsCredential ? { credentialRef: `cred-${providerId}` } : {}),
    ...patch,
  };
  return base;
}


describe('II-1B service center domain model and lifecycle', () => {
  it('extends existing AiServiceProfile without a conflicting model and rejects unsafe configs', () => {
    const local = profileFor('glottoflux-local-test');
    expect(validateAiServiceProfile(local).ok).toBe(true);
    expect(validateAiServiceProfile({ ...local, unknownField: true }).ok).toBe(false);
    expect(
      validateAiServiceProfile({ ...local, selectedModelId: 'missing-model' }).ok,
    ).toBe(false);
    expect(validateAiServiceProfile({ ...local, timeoutMs: 100 }).ok).toBe(false);
    expect(validateAiServiceProfile({ ...local, maxRetries: 9 }).ok).toBe(false);
    expect(validateAiServiceProfile({ ...local, customParams: { 'bad key': 'x' } }).ok).toBe(false);
    expect(
      validateAiServiceProfile({
        ...local,
        endpointHost: 'api.example.org',
        endpointUrl: 'https://user:pass@api.example.org/v1',
      }).ok,
    ).toBe(false);
    expect(
      validateAiServiceProfile({
        ...local,
        endpointHost: 'api.example.org',
        endpointUrl: 'http://api.example.org/v1',
      }).ok,
    ).toBe(false);
    expect(
      validateAiServiceProfile({
        ...local,
        endpointHost: 'localhost',
        endpointUrl: 'http://localhost:8080/v1',
      }).ok,
    ).toBe(true);
    expect(
      validateAiServiceProfile({
        ...local,
        endpointHost: 'api.example.org',
        endpointUrl: 'https://other.example.org/v1',
      }).ok,
    ).toBe(false);
    expect(
      validateAiServiceProfile({ ...local, customPrompt: 'Translate carefully.' }).ok,
    ).toBe(true);
  });

  it('supports CRUD, provider multi-instance, config versions, duplication and reference-safe deletion', () => {
    let state = emptyServiceCenterState();
    const first = profileFor('glottoflux-local-test');
    const added = addService(state, first);
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    state = added.value;
    expect(state.revision).toBe(1);
    const dupId = addService(state, first);
    expect(dupId.ok).toBe(false); // duplicate id
    const second = profileFor('openai-compatible', { id: 'openai-1', instanceName: 'OpenAI personal' });
    const added2 = addService(state, second);
    expect(added2.ok).toBe(true);
    if (!added2.ok) return;
    state = added2.value;
    const secondInstance = profileFor('openai-compatible', {
      id: 'openai-2',
      version: 'openai-2-v1',
      instanceName: 'OpenAI work',
    });
    const added3 = addService(state, secondInstance);
    expect(added3.ok).toBe(true);
    if (!added3.ok) return;
    state = added3.value;
    expect(state.services.filter((s) => s.providerId === 'openai-compatible')).toHaveLength(2);

    // Editing increments revision/version and stale versions are rejected.
    const patched = patchService(state, 'openai-1', { instanceName: 'Renamed', timeoutMs: 20_000 });
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;
    state = patched.value;
    const updated = state.services.find((s) => s.id === 'openai-1')!;
    expect(updated.revision).toBe(2);
    expect(updated.version).not.toBe(second.version);
    expect(updated.instanceName).toBe('Renamed');
    const stale = updateService(state, { ...second, revision: 2, version: 'stale-version' });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('SERVICE_VERSION_CONFLICT');

    // Duplicate clears credential reference and creates a new independent version.
    const copy = duplicateService(state, 'openai-1', {
      id: 'openai-copy',
      instanceName: 'OpenAI copy',
    });
    expect(copy.ok).toBe(true);
    if (!copy.ok) return;
    state = copy.value;
    const copied = state.services.find((s) => s.id === 'openai-copy')!;
    expect(copied.credentialRef).toBeUndefined();
    expect(copied.revision).toBe(1);
    expect(copied.version).not.toBe(updated.version);

    // Defaults, disable and delete impact; no silent replacement.
    const setDef = setDefaultService(state, 'translation', 'glottoflux-local-test-1');
    expect(setDef.ok).toBe(true);
    if (!setDef.ok) return;
    state = setDef.value;
    const disabled = setServiceEnabled(state, 'glottoflux-local-test-1', false);
    expect(disabled.ok).toBe(true);
    if (!disabled.ok) return;
    state = disabled.value;
    const blockedBinding = captureServiceTaskBinding(state, 'translation');
    expect(blockedBinding.ok).toBe(false);
    if (!blockedBinding.ok) expect(blockedBinding.error.code).toBe('SERVICE_DISABLED');
    // No fallback to another capable service exists.
    const blockedDelete = deleteService(state, 'glottoflux-local-test-1');
    expect(blockedDelete.ok).toBe(false);
    if (!blockedDelete.ok) expect(blockedDelete.error.code).toBe('SERVICE_REFERENCED');
    const impact = serviceDeleteImpact(state, 'glottoflux-local-test-1');
    expect(impact.defaultCapabilities).toEqual(['translation']);
    const cleared = deleteService(state, 'glottoflux-local-test-1', { clearDefaults: true });
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    state = cleared.value;
    expect(state.services.some((s) => s.id === 'glottoflux-local-test-1')).toBe(false);
    expect(state.defaults).toEqual([]); // cleared, never silently replaced
    const noDefault = captureServiceTaskBinding(state, 'translation');
    expect(noDefault.ok).toBe(false);
    if (!noDefault.ok) expect(noDefault.error.code).toBe('NO_DEFAULT_SERVICE');
  });

  it('supports per-capability defaults, model selection and new-task-only default switching', () => {
    let state = emptyServiceCenterState();
    const local = profileFor('glottoflux-local-test', {
      models: [
        {
          id: 'model-a',
          version: '1',
          capabilities: ['translation', 'asr'],
          languages: ['en', 'zh-Hans'],
        },
        {
          id: 'model-b',
          version: '2',
          capabilities: ['translation', 'asr'],
          languages: ['en', 'zh-Hans'],
        },
      ],
      selectedModelId: 'model-a',
    });
    const openai = profileFor('openai-compatible', { id: 'openai-1' });
    for (const svc of [local, openai]) {
      const r = addService(state, svc);
      if (!r.ok) throw Error(r.error.code);
      state = r.value;
    }
    const d1 = setDefaultService(state, 'translation', 'openai-1');
    if (!d1.ok) throw Error(d1.error.code);
    state = d1.value;
    const d2 = setDefaultService(state, 'asr', 'glottoflux-local-test-1');
    if (!d2.ok) throw Error(d2.error.code);
    state = d2.value;
    expect(state.defaults).toEqual(
      expect.arrayContaining([
        { capability: 'translation', serviceId: 'openai-1', serviceVersion: openai.version },
        {
          capability: 'asr',
          serviceId: 'glottoflux-local-test-1',
          serviceVersion: local.version,
        },
      ]),
    );
    const oldBinding = captureServiceTaskBinding(state, 'asr');
    expect(oldBinding.ok).toBe(true);
    if (!oldBinding.ok) return;
    const modelSwitch = selectServiceModel(state, 'glottoflux-local-test-1', 'model-b');
    expect(modelSwitch.ok).toBe(true);
    if (!modelSwitch.ok) return;
    state = modelSwitch.value;
    // Existing task binding retains the old service version; new task resolves new version/model.
    expect(oldBinding.value.serviceVersion).toBe(local.version);
    const newBinding = captureServiceTaskBinding(state, 'asr');
    expect(newBinding.ok).toBe(true);
    if (newBinding.ok) {
      expect(newBinding.value.serviceVersion).not.toBe(local.version);
      expect(newBinding.value.modelId).toBe('model-b');
    }
    const cleared = clearDefaultService(state, 'translation');
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.value.defaults.some((d) => d.capability === 'translation')).toBe(false);
      expect(captureServiceTaskBinding(cleared.value, 'translation').ok).toBe(false);
    }
    const invalidDefault = setDefaultService(state, 'synthesis', 'openai-1');
    expect(invalidDefault.ok).toBe(false);
    if (!invalidDefault.ok) expect(invalidDefault.error.code).toBe('CAPABILITY_NOT_SUPPORTED');
  });

  it('enforces local mode, exact service resolution and bounded health records', () => {
    let state = emptyServiceCenterState();
    const local = profileFor('glottoflux-local-test');
    const openai = profileFor('openai-compatible', { id: 'openai-1' });
    for (const svc of [local, openai]) {
      const r = addService(state, svc);
      if (!r.ok) throw Error(r.error.code);
      state = r.value;
    }
    const localOnly = setLocalOnly(state, true);
    expect(localOnly.ok).toBe(true);
    if (!localOnly.ok) return;
    state = localOnly.value;
    const remote = captureServiceTaskBinding(state, 'translation', { serviceId: 'openai-1' });
    expect(remote.ok).toBe(false);
    if (!remote.ok) expect(remote.error.code).toBe('LOCAL_ONLY_BLOCKED');
    const localBinding = captureServiceTaskBinding(state, 'translation', {
      serviceId: 'glottoflux-local-test-1',
    });
    expect(localBinding.ok).toBe(true);
    const missing = captureServiceTaskBinding(state, 'translation', { serviceId: 'missing' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('SERVICE_NOT_FOUND');
    const health = recordServiceHealth(state, {
      serviceId: 'glottoflux-local-test-1',
      serviceVersion: local.version,
      providerId: local.providerId,
      status: 'available',
      checkedAt: 10,
      capabilities: ['translation'],
      languages: ['en', 'zh-Hans'],
    });
    expect(health.ok).toBe(true);
    if (!health.ok) return;
    state = health.value;
    const again = recordServiceHealth(state, {
      serviceId: 'glottoflux-local-test-1',
      serviceVersion: local.version,
      providerId: local.providerId,
      status: 'degraded',
      checkedAt: 20,
      note: 'restricted',
    });
    if (!again.ok) throw Error(again.error.code);
    state = again.value;
    expect(state.health).toHaveLength(1);
    expect(state.health[0]?.status).toBe('degraded');
    const badHealth = recordServiceHealth(state, {
      serviceId: 'missing',
      serviceVersion: 'v1',
      status: 'available',
      checkedAt: 1,
    });
    expect(badHealth.ok).toBe(false);
  });

  it('exports whitelisted config without credentials and imports with remote connections disabled', () => {
    let state = emptyServiceCenterState();
    const openai = profileFor('openai-compatible', {
      id: 'openai-1',
      credentialRef: 'cred-local-secret-ref',
      customPrompt: 'Keep names unchanged.',
      customParams: { temperature: 0.2 },
    });
    const local = profileFor('glottoflux-local-test');
    for (const svc of [local, openai]) {
      const r = addService(state, svc);
      if (!r.ok) throw Error(r.error.code);
      state = r.value;
    }
    const d1 = setDefaultService(state, 'translation', 'openai-1');
    if (!d1.ok) throw Error(d1.error.code);
    state = d1.value;
    const d2 = setDefaultService(state, 'asr', 'glottoflux-local-test-1');
    if (!d2.ok) throw Error(d2.error.code);
    state = d2.value;
    const exported = exportServiceConfig(state);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    const json = JSON.stringify(exported.value);
    expect(json).not.toContain('cred-local-secret-ref');
    expect(json).not.toContain('credentialRef');
    expect(containsCredentialLikeValue(exported.value)).toBe(false);
    expect(exported.value.services).toHaveLength(2);
    expect(exported.value.defaults).toHaveLength(2);
    // Import: remote disabled, defaults to remote cleared, local retained, no credentials imported.
    const imported = importServiceConfig(exported.value);
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    const imp = imported.value;
    expect(imp.services.find((s) => s.id === 'openai-1')?.enabled).toBe(false);
    expect(imp.services.find((s) => s.id === 'glottoflux-local-test-1')?.enabled).toBe(true);
    expect(imp.services.every((s) => s.credentialRef === undefined)).toBe(true);
    expect(imp.defaults).toEqual([
      {
        capability: 'asr',
        serviceId: 'glottoflux-local-test-1',
        serviceVersion: local.version,
      },
    ]);
    expect(imp.health).toEqual([]);
    expect(validateServiceCenterState(imp).ok).toBe(true);
    expect(importServiceConfig({ ...exported.value, secret: 'x' }).ok).toBe(false);
    expect(importServiceConfig(null).ok).toBe(false);
  });
});

describe('II-1B credentials isolation and redaction', () => {
  it('isolates guest/account partitions, supports session/persistent modes and safe removal', () => {
    const vault = new MemoryCredentialVault();
    const guest = 'guest-owner';
    const account = '11111111-1111-4111-8111-111111111111';
    expect(serviceNamespace('')).not.toBe(serviceNamespace(account));
    expect(credentialNamespace(guest)).not.toBe(credentialNamespace(account));
    const ref = newCredentialRef();
    expect(ref.length).toBeGreaterThan(8);
    expect(vault.set(guest, ref, 'SECRET-GUEST', 'session').ok).toBe(true);
    expect(vault.get(guest, ref)).toBe('SECRET-GUEST');
    expect(vault.get(account, ref)).toBeUndefined();
    expect(vault.list(guest)).toEqual([{ ref, mode: 'session', length: 'SECRET-GUEST'.length }]);
    expect(JSON.stringify(vault.list(guest))).not.toContain('SECRET-GUEST');
    expect(vault.set(account, ref, 'SECRET-ACCOUNT', 'persistent').ok).toBe(true);
    expect(vault.get(guest, ref)).toBe('SECRET-GUEST');
    expect(vault.get(account, ref)).toBe('SECRET-ACCOUNT');
    expect(vault.replace(account, ref, 'SECRET-NEW').ok).toBe(true);
    expect(vault.get(account, ref)).toBe('SECRET-NEW');
    expect(vault.delete(guest, ref)).toEqual({ ok: true, value: true });
    expect(vault.get(guest, ref)).toBeUndefined();
    expect(vault.get(account, ref)).toBe('SECRET-NEW');
    expect(vault.clear(account).ok).toBe(true);
    expect(vault.list(account)).toEqual([]);
    expect(validateCredentialSecret('  ').ok).toBe(false);
    expect(validateCredentialSecret('line\nbreak').ok).toBe(false);
    expect(validateCredentialSecret('sk-valid-token-123456').ok).toBe(true);
    expect(redactSecrets('Bearer SECRET-TOKEN sk-abcdefgh12345678 SECRET-SENTINEL', ['SECRET-SENTINEL'])).toBe(
      'Bearer [REDACTED] [REDACTED] [REDACTED]',
    );
  });
});

describe('II-1B adapters, error normalization, cost and lifecycle safety', () => {
  it('registers adapters and normalizes errors without leaking secrets', async () => {
    const registry = createDefaultAdapterRegistry();
    expect(registry.list().length).toBeGreaterThanOrEqual(6);
    const adapter = registry.get('local-test');
    expect(adapter).toBeDefined();
    const duplicate = registry.register(createLocalTestAdapter());
    expect(duplicate.ok).toBe(false);
    const unknown = registry.resolve(profileFor('custom-endpoint', { providerId: 'unknown-provider' }));
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.code).toBe('UNKNOWN_ADAPTER');
    const secret = 'sk-SECRET-SENTINEL-123456789';
    const normalized = normalizeServiceError(
      new Error(`Authorization: Bearer ${secret} failed at https://x?key=${secret}`),
    );
    expect(JSON.stringify(normalized)).not.toContain(secret);
    expect(normalized.category).toBe('unknown');
    expect(normalizeServiceError({ status: 429 }).category).toBe('rate_limit');
    expect(normalizeServiceError({ status: 429 }).retryable).toBe(true);
    expect(normalizeServiceError({ status: 401 }).category).toBe('auth');
    expect(normalizeServiceError({ status: 500 }).category).toBe('provider');
    expect(normalizeServiceError({ name: 'TimeoutError' }).category).toBe('timeout');
    expect(normalizeServiceError({ name: 'AbortError' }).category).toBe('cancelled');
    expect(normalizeServiceError(new TypeError('fetch failed')).category).toBe('network');
    expect(normalizeServiceError('LOCAL_ONLY_BLOCKED').category).toBe('local_only');
    expect(normalizeServiceError('QUOTA_EXHAUSTED').category).toBe('quota');
    expect(normalizeServiceError('HTTP_429').suggestion).toBe('wait_retry_after');
  });

  it('runs the local test adapter with capability-specific shapes, cancellation and estimates', async () => {
    const local = createLocalTestAdapter();
    const profile = profileFor('glottoflux-local-test');
    const ctx = { nowMs: () => 0 };
    const health = await local.testConnection(profile, ctx);
    expect(health).toMatchObject({ status: 'available', note: 'local-test-adapter' });
    expect(health.latencyMs).toBeUndefined();
    const tr = await local.execute(
      profile,
      { capability: 'translation', text: 'Hello.', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      { ...ctx, taskId: 't1' },
    );
    expect(tr.ok && tr.value).toMatchObject({ capability: 'translation', testOnly: true });
    const asr = await local.execute(
      profile,
      { capability: 'asr', audioRef: 'aud-1', language: 'en' },
      { ...ctx, taskId: 't2' },
    );
    expect(asr.ok && asr.value.capability).toBe('asr');
    if (asr.ok && asr.value.capability === 'asr') expect(asr.value.segments).toEqual([]);
    const tts = await local.execute(
      profile,
      { capability: 'synthesis', text: 'Hello.', language: 'en', voiceRef: 'v1' },
      ctx,
    );
    expect(tts.ok && tts.value.capability).toBe('synthesis');
    if (tts.ok && tts.value.capability === 'synthesis') {
      expect(tts.value.mimeType).toBe('audio/wav');
      expect(tts.value.audioBase64?.length).toBeGreaterThan(100);
    }
    const seg = await local.execute(
      profile,
      { capability: 'segmentation', text: 'A. B.', language: 'en' },
      ctx,
    );
    expect(seg.ok && seg.value.capability).toBe('segmentation');
    const align = await local.execute(
      profile,
      { capability: 'alignment', sourceRef: 'src', transcript: 'text', language: 'en' },
      ctx,
    );
    expect(align.ok && align.value.capability).toBe('alignment');
    const sum = await local.execute(
      profile,
      { capability: 'summary', text: 'Long text.', language: 'en' },
      ctx,
    );
    expect(sum.ok && sum.value.capability).toBe('summary');
    const proof = await local.execute(
      profile,
      { capability: 'proofreading', text: 'Some text.', language: 'en' },
      ctx,
    );
    expect(proof.ok && proof.value.capability).toBe('proofreading');
    const estimate = local.estimateCost(profile, { capability: 'translation', characters: 100 });
    expect(estimate).toEqual({ ok: true, value: { known: true, amountMinor: 0, unit: 'request' } });
    // Cancellation returns cancelled result.
    const pending = local.execute(
      profile,
      { capability: 'translation', text: 'Cancel me.', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      { ...ctx, taskId: 'cancel-me' },
    );
    expect(local.cancel('cancel-me')).toBe(true);
    const cancelled = await pending;
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) expect(cancelled.error.code).toBe('CANCELLED');
    // Language coverage check.
    expect(local.checkLanguages(profile, 'translation', { source: 'en', target: 'zh-Hans' }).ok).toBe(true);
    const unsupported = local.checkLanguages(profile, 'translation', { source: 'en', target: 'fr' });
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) expect(unsupported.error.code).toBe('LANGUAGE_NOT_SUPPORTED');
  });

  it('requires explicit consent/credentials and handles transport states for remote adapters', async () => {
    const openai = createOpenAiCompatibleAdapter();
    const profile = profileFor('openai-compatible');
    let calls = 0;
    const transport = async () => {
      calls++;
      return { status: 200, headers: {}, body: '{}' };
    };
    // Local-only blocks all remote probes/executions.
    const localBlocked = await openai.testConnection(profile, {
      nowMs: () => 0,
      transport,
      credential: 'SECRET',
      explicitConsent: true,
      localOnly: true,
    });
    expect(localBlocked.status).toBe('blocked');
    expect(calls).toBe(0);
    // Missing credential -> authorization_required without network.
    const noCredential = await openai.testConnection(profile, {
      nowMs: () => 0,
      transport,
      explicitConsent: true,
    });
    expect(noCredential.status).toBe('authorization_required');
    expect(noCredential.error?.code).toBe('AUTH_REQUIRED');
    expect(calls).toBe(0);
    // Missing explicit consent -> authorization_required without network.
    const noConsent = await openai.testConnection(profile, {
      nowMs: () => 0,
      transport,
      credential: 'SECRET',
    });
    expect(noConsent.status).toBe('authorization_required');
    expect(noConsent.error?.code).toBe('EXPLICIT_CONSENT_REQUIRED');
    expect(calls).toBe(0);
    // Without transport no fabricated connectivity.
    const noTransport = await openai.testConnection(profile, {
      nowMs: () => 0,
      credential: 'SECRET',
      explicitConsent: true,
    });
    expect(noTransport.status).toBe('not_tested');
    // Successful mock connection with injected clock.
    let clock = 100;
    const ok = await openai.testConnection(profile, {
      nowMs: () => clock,
      transport: async () => {
        calls++;
        clock += 25;
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: '{"data":[{"id":"chat-model"}]}',
        };
      },
      credential: 'SECRET',
      explicitConsent: true,
    });
    expect(ok.status).toBe('available');
    expect(ok.latencyMs).toBe(25);
    expect(calls).toBe(1);
    // 429/401/500 normalized statuses.
    for (const [status, expected, callsInc] of [
      [429, 'degraded', 2],
      [401, 'authorization_required', 1],
      [500, 'unavailable', 2],
    ] as const) {
      let attempts = 0;
      const r = await openai.testConnection(profile, {
        nowMs: () => 0,
        transport: async () => {
          attempts++;
          return { status, headers: {}, body: '' };
        },
        credential: 'SECRET',
        explicitConsent: true,
        sleepMs: async () => {},
      });
      expect(r.status).toBe(expected);
      expect(attempts).toBe(callsInc === 2 ? 2 : 1); // maxRetries=1 → 2 attempts
      expect(r.error?.code).toBe(status === 429 ? 'HTTP_429' : status === 401 ? 'HTTP_401' : 'HTTP_5XX');
    }
    // Simulated timeout and network error.
    const timeout = await openai.testConnection(profile, {
      nowMs: () => 0,
      transport: async () => {
        throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      },
      credential: 'SECRET',
      explicitConsent: true,
      sleepMs: async () => {},
    });
    expect(timeout.error?.category).toBe('timeout');
    const network = await openai.execute(
      profile,
      { capability: 'translation', text: 'Hello.', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      {
        nowMs: () => 0,
        transport: async () => {
          throw new TypeError('fetch failed');
        },
        credential: 'SECRET',
        explicitConsent: true,
        sleepMs: async () => {},
      },
    );
    expect(network.ok).toBe(false);
    if (!network.ok) expect(network.error.path).toBe('network');
    // Translation execution with mock OpenAI-compatible response.
    const exec = await openai.execute(
      profile,
      { capability: 'translation', text: 'Hello.', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      {
        nowMs: () => 0,
        transport: async (req) => {
          expect(req.url).toBe('https://api.openai.com/v1/chat/completions');
          expect(req.headers.Authorization).toBe('Bearer SECRET');
          expect(req.body).toContain('chat-model');
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ choices: [{ message: { content: '你好。' } }] }),
          };
        },
        credential: 'SECRET',
        explicitConsent: true,
      },
    );
    expect(exec).toEqual({ ok: true, value: { capability: 'translation', text: '你好。' } });
  });

  it('supports custom endpoint, self-hosted LibreTranslate, MyMemory consent, browser detection and cost estimation', async () => {
    const custom = createCustomEndpointAdapter();
    const customProfile = profileFor('custom-endpoint');
    const customExec = await custom.execute(
      customProfile,
      { capability: 'translation', text: 'Hello.', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      {
        nowMs: () => 0,
        explicitConsent: true,
        transport: async (req) => {
          expect(req.url).toBe('https://example.invalid/v1');
          return { status: 200, headers: {}, body: JSON.stringify({ translation: '你好。' }) };
        },
      },
    );
    expect(customExec).toEqual({ ok: true, value: { capability: 'translation', text: '你好。' } });

    const selfHosted = createSelfHostedAdapter();
    const shProfile = profileFor('libretranslate');
    const shExec = await selfHosted.execute(
      shProfile,
      { capability: 'translation', text: 'Hello.', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      {
        nowMs: () => 0,
        explicitConsent: true,
        transport: async (req) => {
          expect(req.url).toBe('http://127.0.0.1:5000/translate');
          return { status: 200, headers: {}, body: JSON.stringify({ translatedText: '你好。' }) };
        },
      },
    );
    expect(shExec).toEqual({ ok: true, value: { capability: 'translation', text: '你好。' } });

    const myMemory = createMyMemoryServiceAdapter();
    const memProfile = profileFor('mymemory');
    let memCalls = 0;
    const noConsent = await myMemory.testConnection(memProfile, {
      nowMs: () => 0,
      transport: async () => {
        memCalls++;
        return { status: 200, headers: {}, body: '{}' };
      },
    });
    expect(noConsent.status).toBe('authorization_required');
    expect(noConsent.error?.code).toBe('EXPLICIT_CONSENT_REQUIRED');
    expect(memCalls).toBe(0);
    const memOk = await myMemory.testConnection(memProfile, {
      nowMs: () => 0,
      explicitConsent: true,
      transport: async (req) => {
        memCalls++;
        expect(req.url).toContain('api.mymemory.translated.net');
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            responseStatus: 200,
            quotaFinished: false,
            responseData: { translatedText: '雨停了。' },
          }),
        };
      },
    });
    expect(memOk.status).toBe('degraded');
    expect(memCalls).toBe(1);

    const browserNative = createBrowserNativeAdapter();
    const browserProfile = profileFor('browser-native');
    expect(
      (await browserNative.testConnection(browserProfile, { nowMs: () => 0, browser: { hasTranslator: false } }))
        .status,
    ).toBe('unsupported');
    expect(
      (
        await browserNative.testConnection(browserProfile, {
          nowMs: () => 0,
          browser: { hasTranslator: true, availability: 'downloadable' },
        })
      ).status,
    ).toBe('degraded');
    expect(
      (
        await browserNative.testConnection(browserProfile, {
          nowMs: () => 0,
          browser: { hasTranslator: true, availability: 'available' },
        })
      ).status,
    ).toBe('available');
    const pending = await browserNative.execute(
      browserProfile,
      { capability: 'translation', text: 'Hello.', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      { nowMs: () => 0 },
    );
    expect(pending.ok).toBe(false);
    if (!pending.ok) expect(pending.error.code).toBe('PENDING_INTEGRATION');

    // Cost estimates: free, free quota, metered character/unknown token, unknown provider cost.
    expect(custom.estimateCost(customProfile, { capability: 'translation', characters: 10 })).toEqual({
      ok: true,
      value: { known: false, reason: 'provider_cost_unknown' },
    });
    const metered = profileFor('openai-compatible');
    const meteredChar = {
      ...metered,
      cost: { kind: 'metered' as const, currency: 'USD', unit: 'character' as const, unitPriceMinor: 2 },
    };
    const openai = createOpenAiCompatibleAdapter();
    expect(openai.estimateCost(meteredChar, { capability: 'translation', characters: 50 })).toEqual({
      ok: true,
      value: { known: true, amountMinor: 100, unit: 'character' },
    });
    expect(openai.estimateCost(metered, { capability: 'translation', characters: 50 })).toEqual({
      ok: true,
      value: { known: false, reason: 'token_count_unavailable' },
    });
    expect(openai.estimateCost(metered, { capability: 'translation', tokens: 50 })).toEqual({
      ok: true,
      value: { known: true, amountMinor: 50, unit: 'token' },
    });
    expect(custom.checkLanguages(customProfile, 'translation', { source: 'en', target: 'fr' })).toMatchObject({
      ok: false,
      error: { code: 'LANGUAGE_NOT_SUPPORTED' },
    });
  });

  it('exposes provider catalog metadata without claiming live success', () => {
    expect(PROVIDER_CATALOG.length).toBeGreaterThanOrEqual(6);
    for (const preset of PROVIDER_CATALOG) {
      expect(['available', 'restricted', 'detect_only', 'needs_config', 'pending_integration']).toContain(
        preset.status,
      );
    }
    expect(presetFor('official-hosted')?.status).toBe('pending_integration');
    expect(presetFor('browser-native')?.status).toBe('detect_only');
    expect(presetFor('mymemory')?.status).toBe('restricted');
  });
});

describe('II-1B deletion/artifacts isolation and remote cancellation', () => {
  it('does not mutate existing generated artifacts or unrelated services when deleting config', async () => {
    let state = emptyServiceCenterState();
    const local = profileFor('glottoflux-local-test');
    const openai = profileFor('openai-compatible', { id: 'openai-1' });
    for (const svc of [local, openai]) {
      const r = addService(state, svc);
      if (!r.ok) throw Error(r.error.code);
      state = r.value;
    }
    const artifacts = Object.freeze([
      Object.freeze({
        id: 'artifact-1',
        version: 'v1',
        kind: 'translation',
        serviceProfile: { id: 'openai-1', version: openai.version },
        fingerprint: 'fp-1',
      }),
    ]);
    const before = JSON.stringify(artifacts);
    const deleted = deleteService(state, 'openai-1', { clearDefaults: true });
    expect(deleted.ok).toBe(true);
    expect(JSON.stringify(artifacts)).toBe(before);
    // Switching model does not remove or rewrite existing artifacts or other service configs.
    const modelSwitch = selectServiceModel(state, 'glottoflux-local-test-1', 'local-test-v1');
    expect(modelSwitch.ok).toBe(true);
    if (modelSwitch.ok) {
      expect(JSON.stringify(artifacts)).toBe(before);
      expect(modelSwitch.value.services.find((s) => s.id === 'openai-1')).toEqual(openai);
    }
  });

  it('cancels a pending remote adapter task through the adapter cancel port', async () => {
    const openai = createOpenAiCompatibleAdapter();
    const profile = profileFor('openai-compatible');
    let observedAbort = false;
    const pending = openai.execute(
      profile,
      { capability: 'translation', text: 'Hello.', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      {
        nowMs: () => 0,
        credential: 'SECRET',
        explicitConsent: true,
        taskId: 'remote-cancel-1',
        transport: (req) =>
          new Promise((_ok, no) => {
            req.signal?.addEventListener('abort', () => {
              observedAbort = true;
              no(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          }),
      },
    );
    await Promise.resolve();
    expect(openai.cancel('remote-cancel-1')).toBe(true);
    const result = await pending;
    expect(observedAbort).toBe(true);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('CANCELLED');
  });
});
