/**
 * Phase II-1B AI Service Center contracts.
 * Builds on the existing AiServiceProfile / ProcessingProfile / PlaybackProfile model.
 * Stores only local opaque credential references; secrets are never part of these records.
 */
import type { Id } from './model.ts';
import type { Result } from './ports.ts';
import type { AiServiceProfile, Capability, ConnectionKind } from './profiles.ts';
import { CAPABILITIES, validateAiServiceProfile } from './profiles.ts';
import type { AlignmentState } from './sources.ts';
import { fail, rec, list, id, int, one, bool, lang, opt, unique, parse, schemaOne } from './guards.ts';

export type ServiceHealthState =
  | 'not_tested'
  | 'available'
  | 'degraded'
  | 'unconfigured'
  | 'unavailable'
  | 'unsupported'
  | 'authorization_required'
  | 'pending_integration'
  | 'disabled'
  | 'blocked';

export type ServiceErrorCategory =
  | 'config'
  | 'auth'
  | 'authorization'
  | 'rate_limit'
  | 'timeout'
  | 'network'
  | 'provider'
  | 'unsupported'
  | 'quota'
  | 'local_only'
  | 'cancelled'
  | 'unknown';

export const SERVICE_ERROR_CATEGORIES: readonly ServiceErrorCategory[] = [
  'config', 'auth', 'authorization', 'rate_limit', 'timeout', 'network', 'provider',
  'unsupported', 'quota', 'local_only', 'cancelled', 'unknown',
];

/** Normalized error. Messages are safe/static summaries and never contain credentials. */
export type ServiceError = Readonly<{
  code: Id;
  category: ServiceErrorCategory;
  message?: string;
  retryable: boolean;
  /** UI translation key for repair guidance, e.g. check_credential / wait_rate_limit. */
  suggestion?: Id;
  retryAfterMs?: number;
  resumeAfterMs?: number;
}>;

export type ServiceTestChecks = Readonly<{
  network: boolean;
  protocol: boolean;
  auth?: boolean;
  model?: boolean;
  capability?: boolean;
  execution: 'not_run' | 'ok' | 'failed';
}>;
export type ServiceHealth = Readonly<{
  serviceId: Id;
  serviceVersion: Id;
  providerId?: Id;
  status: ServiceHealthState;
  checkedAt?: number;
  latencyMs?: number;
  error?: ServiceError;
  capabilities?: readonly Capability[];
  languages?: readonly string[];
  note?: Id;
  checks?: ServiceTestChecks;
  retryAfterMs?: number;
  resumeAfterMs?: number;
}>;

export type CapabilityDefault = Readonly<{
  capability: Capability;
  serviceId: Id;
  serviceVersion: Id;
}>;

export type ServiceCenterState = Readonly<{
  schemaVersion: 1;
  revision: number;
  services: readonly AiServiceProfile[];
  defaults: readonly CapabilityDefault[];
  health: readonly ServiceHealth[];
  localOnly: boolean;
}>;

export type ExportedService = Readonly<{
  schemaVersion: 1;
  id: Id;
  version: Id;
  revision: number;
  providerId: Id;
  instanceName: string;
  connection: ConnectionKind;
  capabilities: readonly Capability[];
  models: AiServiceProfile['models'];
  languages: readonly string[];
  cost: AiServiceProfile['cost'];
  limits: AiServiceProfile['limits'];
  licenseRef: Id;
  endpointHost?: string;
  endpointUrl?: string;
  enabled?: boolean;
  selectedModelId?: Id;
  timeoutMs?: number;
  maxRetries?: number;
  customPrompt?: string;
  customParams?: Readonly<Record<string, string | number | boolean>>;
}>;

export type ServiceConfigExport = Readonly<{
  schemaVersion: 1;
  exportedAtRevision: number;
  services: readonly ExportedService[];
  defaults: readonly CapabilityDefault[];
}>;

const HEALTH_STATES: readonly ServiceHealthState[] = [
  'not_tested', 'available', 'degraded', 'unconfigured', 'unavailable', 'unsupported',
  'authorization_required', 'pending_integration', 'disabled', 'blocked',
];

function serviceError(x: unknown, p: string): void {
  const o = rec(x, p, ['code', 'category', 'message', 'retryable', 'suggestion', 'retryAfterMs', 'resumeAfterMs']);
  id(o.code, p + '.code');
  one(o.category, SERVICE_ERROR_CATEGORIES, p + '.category');
  bool(o.retryable, p + '.retryable');
  opt(o, 'retryAfterMs', (v, q) => int(v, q, 0), p);
  opt(o, 'resumeAfterMs', (v, q) => int(v, q, 0), p);
  if (Object.hasOwn(o, 'message')) {
    if (typeof o.message !== 'string' || o.message.length > 500 || /[\u0000-\u001f]/.test(o.message))
      fail('INVALID_ERROR_MESSAGE', p + '.message');
  }
  opt(o, 'suggestion', id, p);
}

function serviceHealth(x: unknown, p: string): ServiceHealth {
  const o = rec(x, p, [
    'serviceId', 'serviceVersion', 'providerId', 'status', 'checkedAt', 'latencyMs', 'error',
    'capabilities', 'languages', 'note', 'checks', 'retryAfterMs', 'resumeAfterMs',
  ]);
  id(o.serviceId, p + '.serviceId');
  id(o.serviceVersion, p + '.serviceVersion');
  opt(o, 'providerId', id, p);
  one(o.status, HEALTH_STATES, p + '.status');
  opt(o, 'checkedAt', (v, q) => int(v, q, 0), p);
  opt(o, 'latencyMs', (v, q) => int(v, q, 0), p);
  if (Object.hasOwn(o, 'error')) serviceError(o.error, p + '.error');
  if (Object.hasOwn(o, 'capabilities')) {
    const caps = list(o.capabilities, p + '.capabilities', 32).map((v, i) => one(v, CAPABILITIES, p + '.capabilities.' + i));
    unique(caps, p + '.capabilities');
  }
  if (Object.hasOwn(o, 'languages')) {
    const languages = list(o.languages, p + '.languages', 256).map((v, i) => lang(v, p + '.languages.' + i));
    unique(languages, p + '.languages');
  }
  opt(o, 'note', id, p);
  opt(o, 'retryAfterMs', (v, q) => int(v, q, 0), p);
  opt(o, 'resumeAfterMs', (v, q) => int(v, q, 0), p);
  if (Object.hasOwn(o, 'checks')) {
    const c = rec(o.checks, p + '.checks', ['network', 'protocol', 'auth', 'model', 'capability', 'execution']);
    bool(c.network, p + '.checks.network');
    bool(c.protocol, p + '.checks.protocol');
    for (const k of ['auth', 'model', 'capability']) opt(c, k, bool, p + '.checks');
    one(c.execution, ['not_run', 'ok', 'failed'], p + '.checks.execution');
  }
  return o as unknown as ServiceHealth;
}

function capabilityDefault(x: unknown, p: string): CapabilityDefault {
  const o = rec(x, p, ['capability', 'serviceId', 'serviceVersion']);
  one(o.capability, CAPABILITIES, p + '.capability');
  id(o.serviceId, p + '.serviceId');
  id(o.serviceVersion, p + '.serviceVersion');
  return o as unknown as CapabilityDefault;
}

export function validateServiceError(x: unknown): Result<ServiceError> {
  return parse(x, (v) => {
    serviceError(v, 'serviceError');
  });
}

export function validateServiceHealth(x: unknown): Result<ServiceHealth> {
  return parse(x, (v) => {
    serviceHealth(v, 'serviceHealth');
  });
}

export function validateServiceCenterState(x: unknown): Result<ServiceCenterState> {
  return parse(x, (v) => {
    const p = 'serviceCenter',
      o = rec(v, p, ['schemaVersion', 'revision', 'services', 'defaults', 'health', 'localOnly']);
    schemaOne(o.schemaVersion, p + '.schemaVersion');
    int(o.revision, p + '.revision', 0);
    const services = list(o.services, p + '.services', 64).map((raw, i) => {
      const q = p + '.services.' + i;
      const checked = validateAiServiceProfile(raw);
      if (!checked.ok)
        fail(checked.error.code, q + (checked.error.path ? '.' + checked.error.path : ''), checked.error.detail);
      return checked.value;
    });
    unique(services.map((s) => s.id), p + '.services');
    const defaults = list(o.defaults, p + '.defaults', CAPABILITIES.length).map((raw, i) =>
      capabilityDefault(raw, p + '.defaults.' + i),
    );
    unique(defaults.map((d) => d.capability), p + '.defaults');
    for (const d of defaults) {
      const svc = services.find((s) => s.id === d.serviceId && s.version === d.serviceVersion);
      if (!svc) fail('DEFAULT_SERVICE_NOT_FOUND', p + '.defaults.' + d.capability);
      if (!svc.capabilities.includes(d.capability))
        fail('DEFAULT_SERVICE_CAPABILITY_MISMATCH', p + '.defaults.' + d.capability);
    }
    const health = list(o.health, p + '.health', 64).map((raw, i) => serviceHealth(raw, p + '.health.' + i));
    unique(health.map((h) => h.serviceId), p + '.health');
    for (const h of health) {
      const svc = services.find((s) => s.id === h.serviceId && s.version === h.serviceVersion);
      if (!svc) fail('HEALTH_SERVICE_NOT_FOUND', p + '.health.' + h.serviceId);
      if (h.providerId !== undefined && h.providerId !== svc.providerId)
        fail('HEALTH_PROVIDER_MISMATCH', p + '.health.' + h.serviceId);
    }
    bool(o.localOnly, p + '.localOnly');
  });
}

const EXPORT_FIELDS = [
  'schemaVersion', 'id', 'version', 'revision', 'providerId', 'instanceName', 'connection',
  'capabilities', 'models', 'languages', 'cost', 'limits', 'licenseRef', 'endpointHost',
  'endpointUrl', 'enabled', 'selectedModelId', 'timeoutMs', 'maxRetries', 'customPrompt',
  'customParams',
] as const;

export function validateServiceConfigExport(x: unknown): Result<ServiceConfigExport> {
  return parse(x, (v) => {
    const p = 'serviceConfigExport',
      o = rec(v, p, ['schemaVersion', 'exportedAtRevision', 'services', 'defaults']);
    schemaOne(o.schemaVersion, p + '.schemaVersion');
    int(o.exportedAtRevision, p + '.exportedAtRevision', 0);
    const services = list(o.services, p + '.services', 64).map((raw, i) => {
      const q = p + '.services.' + i;
      const so = rec(raw, q, EXPORT_FIELDS);
      const checked = validateAiServiceProfile(so);
      if (!checked.ok)
        fail(checked.error.code, q + (checked.error.path ? '.' + checked.error.path : ''), checked.error.detail);
      return checked.value as unknown as ExportedService;
    });
    unique(services.map((s) => s.id), p + '.services');
    const defaults = list(o.defaults, p + '.defaults', CAPABILITIES.length).map((raw, i) =>
      capabilityDefault(raw, p + '.defaults.' + i),
    );
    unique(defaults.map((d) => d.capability), p + '.defaults');
    for (const d of defaults) {
      const svc = services.find((s) => s.id === d.serviceId && s.version === d.serviceVersion);
      if (!svc) fail('DEFAULT_SERVICE_NOT_FOUND', p + '.defaults.' + d.capability);
      if (!svc.capabilities.includes(d.capability))
        fail('DEFAULT_SERVICE_CAPABILITY_MISMATCH', p + '.defaults.' + d.capability);
    }
  });
}

export const SERVICE_EXPORT_WHITELIST: readonly string[] = EXPORT_FIELDS;

// ---------------------------------------------------------------------------
// Unified adapter port contracts (capability-specific request/response shapes)
// ---------------------------------------------------------------------------
export type ServiceCapabilityRequest = Readonly<
  | {
      capability: 'translation';
      text: string;
      sourceLanguage: string;
      targetLanguage: string;
      /** Structured multi-segment input with stable segment ids for batch translation. */
      segments?: readonly Readonly<{
        id: Id;
        text: string;
        context?: string;
        glossary?: readonly Readonly<{ source: string; target: string; status: string; category: string }>[];
      }>[];
      mode?: 'structured' | 'plain';
      promptVersion?: string;
      glossaryVersion?: string;
      contextId?: string;
      parameters?: Readonly<Record<string, string | number | boolean>>;
    }
  | {
      capability: 'asr';
      audioRef: Id;
      language?: string;
      audioBase64?: string;
      mimeType?: string;
      audioDurationMs?: number;
      audioRange?: Readonly<{ startMs: number; endMs: number }>;
      modelId?: Id;
    }
  | { capability: 'synthesis'; text: string; language: string; voiceRef?: Id }
  | { capability: 'segmentation'; text: string; language: string }
  | { capability: 'alignment'; sourceRef: Id; transcript?: string; language?: string }
  | { capability: 'simplification' | 'summary' | 'explanation'; text: string; language: string }
  | { capability: 'proofreading'; text: string; language: string }
>;

export type TimedTextSegment = Readonly<{ startMs: number; endMs: number; text: string }>;
export type TextSegment = Readonly<{ start: number; end: number; text: string }>;
export type ProofreadingSuggestion = Readonly<{ start: number; end: number; note: string }>;

export type ServiceCostReceipt = Readonly<{
  amountMinor: number;
  basis: 'provider_receipt' | 'explicit_metering';
  currency?: Id;
}>;

export type ServiceCapabilityResult = Readonly<
  | {
      capability: 'translation';
      text: string;
      segments?: readonly Readonly<{ id: Id; text: string }>[];
      finishReason?: string;
      truncated?: boolean;
      testOnly?: boolean;
      usage?: Readonly<{ characters?: number; tokens?: number; requests?: number }>;
      requestId?: Id;
    }
  | {
      capability: 'asr';
      transcript: string;
      segments: readonly TimedTextSegment[];
      testOnly?: boolean;
      language?: string;
      durationMs?: number;
      engine?: Id;
      modelName?: Id;
      segmentTiming?: 'segment' | 'word' | 'none';
      noSpeech?: boolean;
      energyRms?: number;
    }
  | {
      capability: 'synthesis';
      audioRef: Id;
      mimeType: string;
      bytes: number;
      testOnly?: boolean;
      audioBase64?: string;
      durationMs?: number;
    }
  | { capability: 'segmentation'; segments: readonly TextSegment[]; testOnly?: boolean }
  | {
      capability: 'alignment';
      state: AlignmentState;
      anchors: readonly Readonly<{ ordinal: number; mediaMs: number }>[];
      testOnly?: boolean;
    }
  | {
      capability: 'simplification' | 'summary' | 'explanation';
      text: string;
      testOnly?: boolean;
    }
  | {
      capability: 'proofreading';
      text: string;
      suggestions: readonly ProofreadingSuggestion[];
      testOnly?: boolean;
    }
> & Readonly<{ costReceipt?: ServiceCostReceipt }>;

export type AdapterHttpRequest = Readonly<{
  url: string;
  method: 'GET' | 'POST';
  headers: Readonly<Record<string, string>>;
  body?: string;
  /** Optional binary payload for multipart/binary protocols; decoded by the transport. */
  bodyBase64?: string;
  signal?: AbortSignal;
}>;
export type AdapterHttpResponse = Readonly<{
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
}>;
export type AdapterTransport = (request: AdapterHttpRequest) => Promise<AdapterHttpResponse>;

export type ServiceCostEstimate = Readonly<{
  known: boolean;
  amountMinor?: number;
  unit?: string;
  reason?: Id;
}>;
export type CostEstimateInput = Readonly<{
  capability: Capability;
  characters?: number;
  bytes?: number;
  tokens?: number;
  audioMs?: number;
  requests?: number;
}>;

export type AdapterRuntimeState = Readonly<{
  localOnly?: boolean;
  serviceEnabled?: boolean;
  serviceVersion?: string;
  credentialPresent?: boolean;
  credentialRevoked?: boolean;
  identity?: string;
  accountActive?: boolean;
  cancelled?: boolean;
  authorizationError?: string;
}>;
export type RateLimitStoreLike = Readonly<{
  waitUntil(key: string, nowMs: number): number | undefined;
  record(key: string, untilMs: number, nowMs: number): void;
}>;
export type AdapterContext = Readonly<{
  nowMs: () => number;
  wallNowMs?: () => number;
  transport?: AdapterTransport;
  signal?: AbortSignal;
  /** Resolved locally by the caller; never persisted in profiles or error output. */
  credential?: string;
  localOnly?: boolean;
  taskId?: Id;
  explicitConsent?: boolean;
  browser?: Readonly<{
    hasTranslator: boolean;
    availability?: string;
    translatorAvailability?: Readonly<Record<string, string>>;
    hasSpeechSynthesis?: boolean;
    voices?: readonly Readonly<{ name: string; lang: string; localService?: boolean }>[];
    hasSpeechRecognition?: boolean;
    speechRecognitionLocal?: boolean;
  }>;
  /** Injectable backoff wait (tests use an immediate resolver). */
  sleepMs?: (ms: number) => Promise<void>;
  /** Checked synchronously before every real external request/connection probe. */
  runtime?: () => AdapterRuntimeState;
  /** Shared provider rate-limit deadlines. */
  rateLimitStore?: RateLimitStoreLike;
  rateLimitKey?: string;
  maxRetryWaitMs?: number;
  identity?: string;
  /** Called synchronously immediately before a real external send/retry attempt. */
  onSend?: () => void;
  /** False for paid/unknown-cost requests without provider idempotency: no automatic resend. */
  automaticRetryAllowed?: boolean;
}>;

export type AdapterTestResult = Readonly<{
  status: ServiceHealthState;
  checkedAt: number;
  latencyMs?: number;
  error?: ServiceError;
  languages?: readonly string[];
  capabilities?: readonly Capability[];
  note?: Id;
  checks?: ServiceTestChecks;
  retryAfterMs?: number;
  resumeAfterMs?: number;
}>;

export interface ServiceAdapter {
  readonly id: Id;
  readonly providerId: Id;
  readonly connection: ConnectionKind;
  /** True only when the provider guarantees idempotent replay for the request key. */
  readonly supportsProviderIdempotency?: boolean;
  readonly capabilities: readonly Capability[];
  validateConfig(profile: AiServiceProfile): Result<void>;
  estimateCost(profile: AiServiceProfile, input: CostEstimateInput): Result<ServiceCostEstimate>;
  checkLanguages(
    profile: AiServiceProfile,
    capability: Capability,
    pair: Readonly<{ source: string; target: string }>,
  ): Result<void>;
  testConnection(profile: AiServiceProfile, context: AdapterContext): Promise<AdapterTestResult>;
  execute(
    profile: AiServiceProfile,
    request: ServiceCapabilityRequest,
    context: AdapterContext,
  ): Promise<Result<ServiceCapabilityResult>>;
  cancel(taskId: Id): boolean;
  normalizeError(error: unknown): ServiceError;
}
