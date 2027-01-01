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
    providerId: 'glottoflux-local-asr',
    labelKey: 'provider.localAsr',
    connection: 'local',
    capabilities: ['asr'],
    defaultCost: { kind: 'free' },
    defaultEndpointUrl: 'http://127.0.0.1:18765',
    needsCredential: false,
    status: 'needs_config',
    licenseRef: 'whisper.cpp-mit',
    descriptionKey: 'provider.localAsrHint',
    modelId: 'whisper-tiny',
    modelVersion: '1',
  },
  {
    providerId: 'glottoflux-local-translation',
    labelKey: 'provider.localTranslation',
    connection: 'local',
    capabilities: ['translation'],
    defaultCost: { kind: 'free' },
    defaultEndpointUrl: 'http://127.0.0.1:18766',
    needsCredential: false,
    status: 'needs_config',
    licenseRef: 'project-local-mock',
    descriptionKey: 'provider.localTranslationHint',
    modelId: 'mock-mt',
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
    capabilities: ['translation', 'asr'],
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
    capabilities: ['translation', 'asr', 'simplification', 'summary', 'explanation', 'proofreading'],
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
    providerId: 'local-model',
    labelKey: 'provider.localModel',
    connection: 'local',
    capabilities: ['translation', 'simplification', 'summary', 'explanation', 'proofreading'],
    defaultCost: { kind: 'free' },
    defaultEndpointHost: '127.0.0.1',
    defaultEndpointUrl: 'http://127.0.0.1:11434/v1',
    needsCredential: false,
    status: 'needs_config',
    licenseRef: 'local-model-license',
    descriptionKey: 'provider.localModelHint',
    modelId: 'local-model',
    modelVersion: '1',
  },
  {
    providerId: 'deepseek-compatible',
    labelKey: 'provider.deepseekCompatible',
    connection: 'byok',
    capabilities: ['translation', 'simplification', 'summary', 'explanation', 'proofreading'],
    defaultCost: { kind: 'unknown' },
    defaultEndpointHost: 'api.deepseek.com',
    defaultEndpointUrl: 'https://api.deepseek.com',
    needsCredential: true,
    status: 'needs_config',
    licenseRef: 'provider-terms',
    descriptionKey: 'provider.deepseekCompatibleHint',
    modelId: 'deepseek-chat',
    modelVersion: '1',
  },
  {
    providerId: 'xiaomi-mimo-compatible',
    labelKey: 'provider.xiaomiMiMoCompatible',
    connection: 'byok',
    capabilities: ['translation', 'simplification', 'summary', 'explanation', 'proofreading'],
    defaultCost: { kind: 'unknown' },
    needsCredential: true,
    status: 'needs_config',
    licenseRef: 'provider-terms',
    descriptionKey: 'provider.xiaomiMiMoCompatibleHint',
    modelId: 'mimo-chat',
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

export type ServiceImportConflict = Readonly<{
  serviceId: string;
  existingVersion: string;
  incomingVersion: string;
}>;

export type ServiceImportResult = Readonly<{
  state: ServiceCenterState;
  added: readonly string[];
  unchanged: readonly string[];
  conflicts: readonly ServiceImportConflict[];
  overwritten: readonly string[];
  keptExisting: readonly string[];
  removed: readonly string[];
  clearedDefaults: readonly Capability[];
  localOnlyBefore: boolean;
  localOnlyAfter: boolean;
  credentialsImported: false;
  remoteEnabledByImport: false;
}>;

function isLocalConnection(connection: string) {
  return connection === 'local' || connection === 'browser_builtin';
}

function buildImport(
  current: ServiceCenterState,
  exported: ServiceConfigExport,
  overwriteConflicts: boolean,
): Result<ServiceImportResult> {
  const incomingProfiles = exported.services.map((s) => {
    const copy = structuredClone(s) as unknown as Record<string, unknown> & AiServiceProfile;
    // External connections are never auto-enabled by import; credentials are never imported.
    const profile: AiServiceProfile = {
      ...copy,
      enabled: isLocalConnection(copy.connection) ? (copy.enabled ?? true) : false,
    };
    const out = profile as unknown as Record<string, unknown>;
    delete out.credentialRef;
    return profile;
  });
  const existingById = new Map(current.services.map((s) => [s.id, s]));
  const incomingIds = new Set(incomingProfiles.map((s) => s.id));
  const added: string[] = [];
  const unchanged: string[] = [];
  const conflicts: ServiceImportConflict[] = [];
  const overwritten: string[] = [];
  const keptExisting = current.services
    .filter((s) => !incomingIds.has(s.id))
    .map((s) => s.id)
    .sort();
  const services: AiServiceProfile[] = current.services.map((s) => structuredClone(s));
  const clearedDefaults: Capability[] = [];
  for (const incoming of incomingProfiles) {
    const existing = existingById.get(incoming.id);
    if (!existing) {
      services.push(incoming);
      added.push(incoming.id);
      continue;
    }
    const strip = (p: AiServiceProfile) => {
      const copy = structuredClone(p) as unknown as Record<string, unknown>;
      delete copy.credentialRef;
      delete copy.enabled;
      delete copy.revision;
      delete copy.version;
      return canonical(copy);
    };
    if (strip(existing) === strip(incoming)) {
      unchanged.push(incoming.id);
      continue;
    }
    conflicts.push({
      serviceId: incoming.id,
      existingVersion: existing.version,
      incomingVersion: incoming.version,
    });
    if (overwriteConflicts) {
      const idx = services.findIndex((s) => s.id === incoming.id);
      services[idx] = incoming;
      overwritten.push(incoming.id);
    }
  }
  const overwrittenSet = new Set(overwritten);
  const defaults = current.defaults
    .filter((d) => !overwrittenSet.has(d.serviceId))
    .map((d) => ({ ...d }));
  for (const c of current.defaults)
    if (overwrittenSet.has(c.serviceId) && !clearedDefaults.includes(c.capability))
      clearedDefaults.push(c.capability);
  for (const incomingDefault of exported.defaults) {
    if (current.defaults.some((d) => d.capability === incomingDefault.capability)) continue;
    const svc = services.find(
      (s) => s.id === incomingDefault.serviceId && s.version === incomingDefault.serviceVersion,
    );
    if (!svc || svc.enabled === false || !added.includes(svc.id)) continue;
    if (!svc.capabilities.includes(incomingDefault.capability)) continue;
    defaults.push({ ...incomingDefault });
  }
  const localOnlyAfter = current.localOnly;
  const changed =
    added.length > 0 ||
    overwritten.length > 0 ||
    defaults.length !== current.defaults.length ||
    defaults.some(
      (d, i) =>
        d.capability !== current.defaults[i]?.capability ||
        d.serviceId !== current.defaults[i]?.serviceId ||
        d.serviceVersion !== current.defaults[i]?.serviceVersion,
    );
  const next: ServiceCenterState = {
    schemaVersion: 1,
    revision: changed ? current.revision + 1 : current.revision,
    services,
    defaults,
    health: current.health.filter((h) => !overwrittenSet.has(h.serviceId)),
    localOnly: localOnlyAfter,
  };
  const valid = validateServiceCenterState(next);
  if (!valid.ok) return valid;
  return {
    ok: true,
    value: {
      state: valid.value,
      added: added.sort(),
      unchanged: unchanged.sort(),
      conflicts,
      overwritten: overwritten.sort(),
      keptExisting,
      removed: [],
      clearedDefaults: clearedDefaults.sort(),
      localOnlyBefore: current.localOnly,
      localOnlyAfter,
      credentialsImported: false,
      remoteEnabledByImport: false,
    },
  };
}

export type ServiceImportPreview = Readonly<{
  added: readonly string[];
  unchanged: readonly string[];
  conflicts: readonly ServiceImportConflict[];
  overwrittenIfConfirmed: readonly string[];
  keptExisting: readonly string[];
  removed: readonly string[];
  clearedDefaultsIfConfirmed: readonly Capability[];
  localOnlyBefore: boolean;
  localOnlyAfter: boolean;
  credentialsImported: false;
  remoteEnabledByImport: false;
  next: ServiceCenterState;
  nextWithOverwrite: ServiceCenterState;
}>;

/**
 * Preview an import before applying. Existing services are never removed, existing defaults
 * are preserved, local-only mode is never disabled, remote connections stay disabled and no
 * credentials are imported. Conflicts require an explicit overwrite decision.
 */
export function previewServiceImport(
  current: ServiceCenterState,
  input: unknown,
): Result<ServiceImportPreview> {
  const valid = validateServiceConfigExport(input);
  if (!valid.ok) return valid;
  const plain = buildImport(current, valid.value, false);
  if (!plain.ok) return plain;
  const overwrite = buildImport(current, valid.value, true);
  if (!overwrite.ok) return overwrite;
  return {
    ok: true,
    value: {
      added: plain.value.added,
      unchanged: plain.value.unchanged,
      conflicts: plain.value.conflicts,
      overwrittenIfConfirmed: overwrite.value.overwritten,
      keptExisting: plain.value.keptExisting,
      removed: [],
      clearedDefaultsIfConfirmed: overwrite.value.clearedDefaults,
      localOnlyBefore: current.localOnly,
      localOnlyAfter: current.localOnly,
      credentialsImported: false,
      remoteEnabledByImport: false,
      next: plain.value.state,
      nextWithOverwrite: overwrite.value.state,
    },
  };
}

/** Merge an import into an existing state (or a safe fresh state) without credential import. */
export function importServiceConfig(
  input: unknown,
  options: Readonly<{ current?: ServiceCenterState; overwriteConflicts?: boolean }> = {},
): Result<ServiceCenterState> {
  const current = options.current ?? { ...emptyServiceCenterState(), localOnly: true };
  const validCurrent = validateServiceCenterState(current);
  if (!validCurrent.ok) return validCurrent;
  const valid = validateServiceConfigExport(input);
  if (!valid.ok) return valid;
  const result = buildImport(validCurrent.value, valid.value, options.overwriteConflicts === true);
  return result.ok ? { ok: true, value: result.value.state } : result;
}

export function credentialUsage(state: ServiceCenterState, ref: string): readonly string[] {
  return state.services
    .filter((s) => s.credentialRef === ref)
    .map((s) => s.id)
    .sort();
}

/** Deletion is blocked while another service still references the same credential. */
export function canDeleteCredential(
  state: ServiceCenterState,
  ref: string,
  exceptServiceId?: string,
): Result<void> {
  const users = credentialUsage(state, ref).filter((id) => id !== exceptServiceId);
  if (users.length)
    return { ok: false, error: { code: 'CREDENTIAL_IN_USE', path: 'credentialRef', detail: users.join(',') } };
  return { ok: true, value: undefined };
}

/** Explicitly remove a credential reference from every service (versions bump; outputs untouched). */
export function clearCredentialReferences(
  state: ServiceCenterState,
  ref: string,
): Result<ServiceCenterState> {
  if (!state.services.some((s) => s.credentialRef === ref)) return { ok: true, value: state };
  let next = state;
  for (const s of state.services) {
    if (s.credentialRef !== ref) continue;
    const raw: Record<string, unknown> = { ...s };
    delete raw.credentialRef;
    const revision = s.revision + 1;
    const cleaned: AiServiceProfile = {
      ...(raw as unknown as AiServiceProfile),
      revision,
      version: `${s.id}-r${revision}`,
    };
    const updated = updateService(next, cleaned);
    if (!updated.ok) return updated;
    next = updated.value;
  }
  return { ok: true, value: next };
}

export function orphanCredentialRefs(
  state: ServiceCenterState,
  refs: readonly string[],
): readonly string[] {
  return refs.filter((ref) => !state.services.some((s) => s.credentialRef === ref));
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
