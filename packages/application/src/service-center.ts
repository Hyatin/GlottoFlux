import { canonical } from '@glottoflux/contracts';
import type {
  AiServiceProfile,
  Capability,
  CapabilityDefault,
  ConnectionKind,
  ProcessingProfile,
  Result,
  ServiceCenterState,
  ServiceConfigExport,
  ServiceCost,
  ServiceHealth,
  ExportedService,
  ServiceAdapter,
} from '@glottoflux/contracts';
import {
  SERVICE_EXPORT_WHITELIST,
  validateAiServiceProfile,
  validateServiceCenterState,
  validateServiceConfigExport,
  validateServiceHealth,
} from '@glottoflux/contracts';

export type ProviderStatus =
  | 'available'
  | 'restricted'
  | 'detect_only'
  | 'needs_config'
  | 'pending_integration';

export type ProviderPreset = Readonly<{
  providerId: string;
  labelKey: string;
  connection: ConnectionKind;
  capabilities: readonly Capability[];
  defaultCost: ServiceCost;
  defaultEndpointHost?: string;
  defaultEndpointUrl?: string;
  needsCredential: boolean;
  status: ProviderStatus;
  licenseRef: string;
  descriptionKey: string;
  modelId: string;
  modelVersion: string;
}>;

/**
 * Catalog metadata only. Status describes availability of the integration, never a fabricated
 * connection result or response time; live health is stored per instance in ServiceHealth.
 */
export const PROVIDER_CATALOG: readonly ProviderPreset[] = [
  {
    providerId: 'glottoflux-local-test',
    labelKey: 'provider.localTest',
    connection: 'local',
    capabilities: [
      'translation', 'asr', 'synthesis', 'segmentation', 'alignment',
      'simplification', 'summary', 'explanation', 'proofreading',
    ],
    defaultCost: { kind: 'free' },
    needsCredential: false,
    status: 'available',
    licenseRef: 'project-local-test',
    descriptionKey: 'provider.localTestHint',
    modelId: 'local-test-v1',
    modelVersion: '1',
  },
  {
    providerId: 'mymemory',
    labelKey: 'provider.myMemory',
    connection: 'client_direct',
    capabilities: ['translation'],
    defaultCost: { kind: 'free_quota', freeQuota: { amount: 5000, period: 'day' } },
    defaultEndpointHost: 'api.mymemory.translated.net',
    defaultEndpointUrl: 'https://api.mymemory.translated.net',
    needsCredential: false,
    status: 'restricted',
    licenseRef: 'mymemory-terms',
    descriptionKey: 'provider.myMemoryHint',
    modelId: 'mymemory-mt',
    modelVersion: '2026-12-31',
  },
  {
    providerId: 'browser-native',
    labelKey: 'provider.browserNative',
    connection: 'browser_builtin',
    capabilities: ['translation'],
    defaultCost: { kind: 'free' },
    needsCredential: false,
    status: 'detect_only',
    licenseRef: 'chrome-builtin-ai',
    descriptionKey: 'provider.browserNativeHint',
    modelId: 'browser-translator',
    modelVersion: '1',
  },
  {
    providerId: 'openai-compatible',
    labelKey: 'provider.openaiCompatible',
    connection: 'byok',
    capabilities: ['translation', 'simplification', 'summary', 'explanation', 'proofreading'],
    defaultCost: {
      kind: 'metered',
      currency: 'USD',
      unit: 'token',
      unitPriceMinor: 1,
    },
    defaultEndpointHost: 'api.openai.com',
    defaultEndpointUrl: 'https://api.openai.com/v1',
    needsCredential: true,
    status: 'needs_config',
    licenseRef: 'provider-terms',
    descriptionKey: 'provider.openaiCompatibleHint',
    modelId: 'chat-model',
    modelVersion: '1',
  },
  {
    providerId: 'custom-endpoint',
    labelKey: 'provider.customEndpoint',
    connection: 'byok',
    capabilities: ['translation', 'simplification', 'summary', 'explanation', 'proofreading'],
    defaultCost: { kind: 'unknown' },
    defaultEndpointUrl: 'https://example.invalid/v1',
    defaultEndpointHost: 'example.invalid',
    needsCredential: false,
    status: 'needs_config',
    licenseRef: 'provider-terms',
    descriptionKey: 'provider.customEndpointHint',
    modelId: 'custom-model',
    modelVersion: '1',
  },
  {
    providerId: 'libretranslate',
    labelKey: 'provider.libreTranslate',
    connection: 'self_hosted',
    capabilities: ['translation'],
    defaultCost: { kind: 'free' },
    defaultEndpointUrl: 'http://127.0.0.1:5000',
    defaultEndpointHost: '127.0.0.1',
    needsCredential: false,
    status: 'needs_config',
    licenseRef: 'agpl-3.0',
    descriptionKey: 'provider.libreTranslateHint',
    modelId: 'libretranslate-local',
    modelVersion: '1',
  },
  {
    providerId: 'official-hosted',
    labelKey: 'provider.officialHosted',
    connection: 'official_hosted',
    capabilities: ['translation', 'asr', 'synthesis', 'alignment'],
    defaultCost: { kind: 'unknown' },
    needsCredential: true,
    status: 'pending_integration',
    licenseRef: 'provider-terms',
    descriptionKey: 'provider.officialHostedHint',
    modelId: 'reserved-hosted-model',
    modelVersion: '1',
  },
];

export function presetFor(providerId: string): ProviderPreset | undefined {
  return PROVIDER_CATALOG.find((p) => p.providerId === providerId);
}

export function emptyServiceCenterState(): ServiceCenterState {
  return {
    schemaVersion: 1,
    revision: 0,
    services: [],
    defaults: [],
    health: [],
    localOnly: false,
  };
}

function bumpState(state: ServiceCenterState, patch: Partial<ServiceCenterState>): Result<ServiceCenterState> {
  const next: ServiceCenterState = {
    ...state,
    ...patch,
    schemaVersion: 1,
    revision: state.revision + 1,
  };
  return validateServiceCenterState(next);
}

export function addService(state: ServiceCenterState, profile: AiServiceProfile): Result<ServiceCenterState> {
  const valid = validateAiServiceProfile(profile);
  if (!valid.ok) return valid;
  if (state.services.some((s) => s.id === valid.value.id))
    return { ok: false, error: { code: 'SERVICE_ID_EXISTS', path: 'id' } };
  if (state.services.length >= 64)
    return { ok: false, error: { code: 'SERVICE_LIMIT', path: 'services' } };
  return bumpState(state, { services: [...state.services, valid.value] });
}

export type ServiceProfilePatch = Omit<
  Partial<AiServiceProfile>,
  'schemaVersion' | 'id' | 'version' | 'revision'
>;

export function reviseServiceProfile(profile: AiServiceProfile, patch: ServiceProfilePatch): AiServiceProfile {
  const revision = profile.revision + 1;
  return {
    ...profile,
    ...patch,
    schemaVersion: profile.schemaVersion,
    id: profile.id,
    revision,
    version: `${profile.id}-r${revision}`,
  };
}

export function updateService(state: ServiceCenterState, nextProfile: AiServiceProfile): Result<ServiceCenterState> {
  const valid = validateAiServiceProfile(nextProfile);
  if (!valid.ok) return valid;
  const next = valid.value;
  const existing = state.services.find((s) => s.id === next.id);
  if (!existing) return { ok: false, error: { code: 'SERVICE_NOT_FOUND', path: 'id' } };
  if (next.revision !== existing.revision + 1 || next.version === existing.version)
    return { ok: false, error: { code: 'SERVICE_VERSION_CONFLICT', path: 'revision' } };
  return bumpState(state, {
    services: state.services.map((s) => (s.id === next.id ? next : s)),
    defaults: state.defaults.map((d) =>
      d.serviceId === next.id ? { ...d, serviceVersion: next.version } : d,
    ),
    health: state.health.filter((h) => h.serviceId !== next.id),
  });
}

export function patchService(
  state: ServiceCenterState,
  serviceId: string,
  patch: ServiceProfilePatch,
): Result<ServiceCenterState> {
  const existing = state.services.find((s) => s.id === serviceId);
  if (!existing) return { ok: false, error: { code: 'SERVICE_NOT_FOUND', path: 'id' } };
  return updateService(state, reviseServiceProfile(existing, patch));
}

export function duplicateService(
  state: ServiceCenterState,
  sourceId: string,
  options: Readonly<{ id: string; instanceName: string }>,
): Result<ServiceCenterState> {
  const source = state.services.find((s) => s.id === sourceId);
  if (!source) return { ok: false, error: { code: 'SERVICE_NOT_FOUND', path: 'id' } };
  if (!options.id.trim() || options.id === sourceId)
    return { ok: false, error: { code: 'INVALID_ID', path: 'id' } };
  if (!options.instanceName.trim())
    return { ok: false, error: { code: 'INVALID_NAME', path: 'instanceName' } };
  const {
    credentialRef: _credentialRef,
    ...withoutCredential
  } = source;
  void _credentialRef;
  const copy: AiServiceProfile = {
    ...structuredClone(withoutCredential),
    id: options.id,
    version: `${options.id}-r1`,
    revision: 1,
    instanceName: options.instanceName.trim(),
  };
  return addService(state, copy);
}

export type ServiceDeleteImpact = Readonly<{
  serviceId: string;
  defaultCapabilities: readonly Capability[];
  processingReferences: readonly Readonly<{ profileId: string; profileVersion: string; capability: Capability }>[];
}>;

export function serviceDeleteImpact(
  state: ServiceCenterState,
  serviceId: string,
  processingProfiles: readonly ProcessingProfile[] = [],
): ServiceDeleteImpact {
  const defaultCapabilities = state.defaults
    .filter((d) => d.serviceId === serviceId)
    .map((d) => d.capability)
    .sort();
  const processingReferences: { profileId: string; profileVersion: string; capability: Capability }[] = [];
  for (const profile of processingProfiles)
    for (const step of profile.steps)
      if (step.serviceProfileRef.id === serviceId)
        processingReferences.push({
          profileId: profile.id,
          profileVersion: profile.version,
          capability: step.capability,
        });
  return { serviceId, defaultCapabilities, processingReferences };
}

/**
 * Delete a service instance. Defaults referencing it block deletion unless `clearDefaults` is
 * explicitly requested; no silent replacement provider is ever assigned. Generated outputs and
 * processing profile records are not touched by this service-center state operation.
 */
export function deleteService(
  state: ServiceCenterState,
  serviceId: string,
  options: Readonly<{ clearDefaults?: boolean }> = {},
): Result<ServiceCenterState> {
  const existing = state.services.find((s) => s.id === serviceId);
  if (!existing) return { ok: false, error: { code: 'SERVICE_NOT_FOUND', path: 'id' } };
  const impact = serviceDeleteImpact(state, serviceId);
  if (impact.defaultCapabilities.length && options.clearDefaults !== true)
    return {
      ok: false,
      error: {
        code: 'SERVICE_REFERENCED',
        path: 'defaults',
        detail: impact.defaultCapabilities.join(','),
      },
    };
  return bumpState(state, {
    services: state.services.filter((s) => s.id !== serviceId),
    defaults: state.defaults.filter((d) => d.serviceId !== serviceId),
    health: state.health.filter((h) => h.serviceId !== serviceId),
  });
}

export function setDefaultService(
  state: ServiceCenterState,
  capability: Capability,
  serviceId: string,
): Result<ServiceCenterState> {
  const service = state.services.find((s) => s.id === serviceId);
  if (!service) return { ok: false, error: { code: 'SERVICE_NOT_FOUND', path: 'serviceId' } };
  if (service.enabled === false)
    return { ok: false, error: { code: 'SERVICE_DISABLED', path: 'serviceId' } };
  if (!service.capabilities.includes(capability))
    return { ok: false, error: { code: 'CAPABILITY_NOT_SUPPORTED', path: 'capability' } };
  const defaults: CapabilityDefault[] = [
    ...state.defaults.filter((d) => d.capability !== capability),
    { capability, serviceId: service.id, serviceVersion: service.version },
  ];
  return bumpState(state, { defaults });
}

export function clearDefaultService(
  state: ServiceCenterState,
  capability: Capability,
): Result<ServiceCenterState> {
  if (!state.defaults.some((d) => d.capability === capability)) return { ok: true, value: state };
  return bumpState(state, { defaults: state.defaults.filter((d) => d.capability !== capability) });
}

export function setLocalOnly(state: ServiceCenterState, localOnly: boolean): Result<ServiceCenterState> {
  if (state.localOnly === localOnly) return { ok: true, value: state };
  return bumpState(state, { localOnly });
}

export function selectServiceModel(
  state: ServiceCenterState,
  serviceId: string,
  modelId: string,
): Result<ServiceCenterState> {
  const service = state.services.find((s) => s.id === serviceId);
  if (!service) return { ok: false, error: { code: 'SERVICE_NOT_FOUND', path: 'id' } };
  if (!service.models.some((m) => m.id === modelId))
    return { ok: false, error: { code: 'UNKNOWN_MODEL', path: 'modelId' } };
  return patchService(state, serviceId, { selectedModelId: modelId });
}

export function setServiceEnabled(
  state: ServiceCenterState,
  serviceId: string,
  enabled: boolean,
): Result<ServiceCenterState> {
  return patchService(state, serviceId, { enabled });
}

export function recordServiceHealth(
  state: ServiceCenterState,
  health: ServiceHealth,
): Result<ServiceCenterState> {
  const valid = validateServiceHealth(health);
  if (!valid.ok) return valid;
  const h = valid.value;
  const service = state.services.find((s) => s.id === h.serviceId && s.version === h.serviceVersion);
  if (!service) return { ok: false, error: { code: 'HEALTH_SERVICE_NOT_FOUND', path: 'serviceId' } };
  if (h.providerId !== undefined && h.providerId !== service.providerId)
    return { ok: false, error: { code: 'HEALTH_PROVIDER_MISMATCH', path: 'providerId' } };
  const next = [...state.health.filter((x) => x.serviceId !== h.serviceId), h];
  const checked = validateServiceCenterState({ ...state, health: next });
  return checked.ok ? { ok: true, value: checked.value } : checked;
}

export type ServiceTaskBinding = Readonly<{
  capability: Capability;
  serviceId: string;
  serviceVersion: string;
  providerId: string;
  connection: ConnectionKind;
  modelId?: string;
  resolvedRevision: number;
  source: 'explicit' | 'default';
}>;

/**
 * Resolve an exact service for a new processing task. Defaults only apply to new tasks; a
 * disabled/missing/unsupported/default service fails explicitly and never falls back to another
 * provider or to a paid service.
 */
export function captureServiceTaskBinding(
  state: ServiceCenterState,
  capability: Capability,
  options: Readonly<{ serviceId?: string; localOnly?: boolean }> = {},
): Result<ServiceTaskBinding> {
  const localOnly = options.localOnly ?? state.localOnly;
  let service: AiServiceProfile | undefined;
  let source: 'explicit' | 'default' = 'explicit';
  if (options.serviceId !== undefined) {
    service = state.services.find((s) => s.id === options.serviceId);
    if (!service) return { ok: false, error: { code: 'SERVICE_NOT_FOUND', path: 'serviceId' } };
  } else {
    source = 'default';
    const def = state.defaults.find((d) => d.capability === capability);
    if (!def) return { ok: false, error: { code: 'NO_DEFAULT_SERVICE', path: 'defaults' } };
    service = state.services.find((s) => s.id === def.serviceId && s.version === def.serviceVersion);
    if (!service) return { ok: false, error: { code: 'DEFAULT_SERVICE_NOT_FOUND', path: 'defaults' } };
  }
  if (service.enabled === false)
    return { ok: false, error: { code: 'SERVICE_DISABLED', path: 'serviceId' } };
  if (!service.capabilities.includes(capability))
    return { ok: false, error: { code: 'CAPABILITY_NOT_SUPPORTED', path: 'capability' } };
  if (localOnly && service.connection !== 'local' && service.connection !== 'browser_builtin')
    return { ok: false, error: { code: 'LOCAL_ONLY_BLOCKED', path: 'connection' } };
  const selected = service.selectedModelId
    ? service.models.find((m) => m.id === service.selectedModelId && m.capabilities.includes(capability))
    : service.models.find((m) => m.capabilities.includes(capability));
  return {
    ok: true,
    value: {
      capability,
      serviceId: service.id,
      serviceVersion: service.version,
      providerId: service.providerId,
      connection: service.connection,
      ...(selected ? { modelId: selected.id } : {}),
      resolvedRevision: state.revision,
      source,
    },
  };
}

export function exportServiceConfig(state: ServiceCenterState): Result<ServiceConfigExport> {
  const services: ExportedService[] = state.services.map((service) => {
    const raw = service as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of SERVICE_EXPORT_WHITELIST) {
      if (key === 'schemaVersion') {
        out[key] = 1;
        continue;
      }
      if (Object.hasOwn(raw, key) && raw[key] !== undefined) out[key] = structuredClone(raw[key]);
    }
    return out as unknown as ExportedService;
  });
  const exported: ServiceConfigExport = {
    schemaVersion: 1,
    exportedAtRevision: state.revision,
    services,
    defaults: state.defaults.map((d) => ({ ...d })),
  };
  return validateServiceConfigExport(exported);
}

/**
 * Import a whitelisted config export. Remote connections are disabled by default and no
 * credential material is imported; defaults pointing at disabled remote services are cleared.
 * No connection probes are triggered.
 */
export function importServiceConfig(input: unknown): Result<ServiceCenterState> {
  const valid = validateServiceConfigExport(input);
  if (!valid.ok) return valid;
  const exported = valid.value;
  const services: AiServiceProfile[] = exported.services.map((s) => ({
    ...structuredClone(s),
    enabled: s.connection === 'local' || s.connection === 'browser_builtin' ? (s.enabled ?? true) : false,
  }));
  const defaults = exported.defaults.filter((d) => {
    const svc = services.find((s) => s.id === d.serviceId && s.version === d.serviceVersion);
    return !!svc && svc.enabled !== false;
  });
  const state: ServiceCenterState = {
    schemaVersion: 1,
    revision: 1,
    services,
    defaults,
    health: [],
    localOnly: false,
  };
  return validateServiceCenterState(state);
}

/** Stable comparison helper for tests/config versioning; no secret fields are included. */
export function serviceConfigFingerprint(state: ServiceCenterState): string {
  return canonical({
    services: state.services.map((s) => ({
      id: s.id,
      version: s.version,
      revision: s.revision,
      enabled: s.enabled ?? true,
      selectedModelId: s.selectedModelId,
    })),
    defaults: state.defaults,
    localOnly: state.localOnly,
  });
}

export type AdapterRegistryApi = Readonly<{
  register: (adapter: ServiceAdapter) => Result<void>;
  get: (id: string) => ServiceAdapter | undefined;
  list: () => readonly ServiceAdapter[];
  resolve: (profile: AiServiceProfile) => Result<ServiceAdapter>;
}>;

/** Registry of service adapters; resolution is exact by provider/connection and never falls back. */
export function createAdapterRegistry(): AdapterRegistryApi {
  const adapters = new Map<string, ServiceAdapter>();
  const list = () => [...adapters.values()];
  const resolve = (profile: AiServiceProfile): Result<ServiceAdapter> => {
    const found =
      adapters.get(`${profile.connection}:${profile.providerId}`) ??
      list().find((a) => a.providerId === profile.providerId && a.connection === profile.connection);
    if (!found) return { ok: false, error: { code: 'UNKNOWN_ADAPTER', path: 'providerId' } };
    if (!found.capabilities.some((c) => profile.capabilities.includes(c)))
      return { ok: false, error: { code: 'UNSUPPORTED_CAPABILITY', path: 'capabilities' } };
    return { ok: true, value: found };
  };
  return {
    register(adapter) {
      if (!adapter.id.trim() || !adapter.providerId.trim())
        return { ok: false, error: { code: 'INVALID_ADAPTER' } };
      const key = `${adapter.connection}:${adapter.providerId}`;
      if (adapters.has(key)) return { ok: false, error: { code: 'ADAPTER_EXISTS' } };
      adapters.set(key, adapter);
      return { ok: true, value: undefined };
    },
    get: (id) => adapters.get(id) ?? list().find((a) => a.id === id),
    list,
    resolve,
  };
}
