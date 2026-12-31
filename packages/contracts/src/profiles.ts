/**
 * Three independent, versioned configuration profiles:
 * AI Service Profile (service/model/credential reference/cost),
 * Processing Profile (generation pipeline inputs and prompts),
 * Playback Profile (playback-only policy).
 * Cross-kind fields are rejected by each allowlisted validator.
 */
import type { Id, Policy } from './model.ts';
import type { Result } from './ports.ts';
import { fail, rec, list, id, int, one, bool, lang, opt, unique, parse, schemaOne } from './guards.ts';
import { validatePolicy } from './validation.ts';

export type Capability =
  | 'asr'
  | 'segmentation'
  | 'alignment'
  | 'translation'
  | 'synthesis'
  | 'simplification'
  | 'summary'
  | 'explanation'
  | 'proofreading';

export type ConnectionKind =
  | 'client_direct'
  | 'browser_builtin'
  | 'byok'
  | 'official_free_tier'
  | 'local'
  | 'self_hosted'
  | 'official_hosted';

export type ServiceCost = Readonly<{
  kind: 'free' | 'free_quota' | 'metered' | 'unknown';
  currency?: Id;
  unit?: 'character' | 'byte' | 'token' | 'audio_ms' | 'request';
  unitPriceMinor?: number;
  freeQuota?: Readonly<{ amount: number; period: 'day' | 'month' | 'total' }>;
}>;

export type AiServiceProfile = Readonly<{
  schemaVersion: 1;
  id: Id;
  version: Id;
  revision: number;
  providerId: Id;
  instanceName: string;
  connection: ConnectionKind;
  capabilities: readonly Capability[];
  models: readonly Readonly<{
    id: Id;
    version: Id;
    capabilities: readonly Capability[];
    languages?: readonly string[];
  }>[];
  languages: readonly string[];
  /** Local opaque reference resolved only on this device; never the credential itself. */
  credentialRef?: Id;
  cost: ServiceCost;
  limits: Readonly<{ maxInputBytes?: number; ratePerMinute?: number; concurrency?: number }>;
  endpointHost?: string;
  /** Full custom endpoint (https, or http only for loopback); no credentials in URL. */
  endpointUrl?: string;
  licenseRef: Id;
  enabled?: boolean;
  selectedModelId?: Id;
  timeoutMs?: number;
  maxRetries?: number;
  customPrompt?: string;
  customParams?: Readonly<Record<string, string | number | boolean>>;
}>;

export type ProcessingOutput =
  | 'transcript'
  | 'translation'
  | 'speech'
  | 'alignment'
  | 'segmentation'
  | 'auxiliary'
  | 'proofreading';
export type ProcessingStepProfile = Readonly<{
  capability: Capability;
  serviceProfileRef: Readonly<{ id: Id; version: Id }>;
  output: ProcessingOutput;
  range?: 'chapter' | 'book';
  promptRef?: Id;
  glossaryRef?: Id;
  voiceRef?: Id;
  modelRef?: Id;
  paramsVersion: Id;
  budgetLimitMinor?: number;
}>;
export type ProcessingProfile = Readonly<{
  schemaVersion: 1;
  id: Id;
  version: Id;
  revision: number;
  languagePair: Readonly<{ source: string; target: string; native: string }>;
  steps: readonly ProcessingStepProfile[];
  contextPolicy: Readonly<{ maxContextAnchors: number; exposeFuture: boolean }>;
  proofreading: boolean;
}>;

export type PlaybackProfile = Readonly<{
  schemaVersion: 1;
  id: Id;
  version: Id;
  revision: number;
  policy: Policy;
}>;

export const CAPABILITIES: readonly Capability[] = [
  'asr', 'segmentation', 'alignment', 'translation', 'synthesis',
  'simplification', 'summary', 'explanation', 'proofreading',
];

function capability(x: unknown, p: string): Capability {
  return one(x, CAPABILITIES, p);
}
function ref(x: unknown, p: string): { id: Id; version: Id } {
  const o = rec(x, p, ['id', 'version']);
  id(o.id, p + '.id');
  id(o.version, p + '.version');
  return o as { id: Id; version: Id };
}

function aiServiceProfile(x: unknown): void {
  const p = 'serviceProfile',
    o = rec(x, p, [
      'schemaVersion', 'id', 'version', 'revision', 'providerId', 'instanceName', 'connection',
      'capabilities', 'models', 'languages', 'credentialRef', 'cost', 'limits', 'endpointHost',
      'endpointUrl', 'licenseRef', 'enabled', 'selectedModelId', 'timeoutMs', 'maxRetries',
      'customPrompt', 'customParams',
    ]);
  schemaOne(o.schemaVersion, p + '.schemaVersion');
  id(o.id, p + '.id');
  id(o.version, p + '.version');
  int(o.revision, p + '.revision', 1);
  id(o.providerId, p + '.providerId');
  if (typeof o.instanceName !== 'string' || !o.instanceName.trim() || o.instanceName.length > 120)
    fail('INVALID_NAME', p + '.instanceName');
  one(
    o.connection,
    ['client_direct', 'browser_builtin', 'byok', 'official_free_tier', 'local', 'self_hosted', 'official_hosted'],
    p + '.connection',
  );
  const caps = list(o.capabilities, p + '.capabilities', 32).map((v, i) => capability(v, p + '.capabilities.' + i));
  if (!caps.length) fail('EMPTY_CAPABILITIES', p + '.capabilities');
  unique(caps, p + '.capabilities');
  const modelIds: string[] = [];
  const models = list(o.models, p + '.models', 64).map((m, i) => {
    const q = p + '.models.' + i,
      mo = rec(m, q, ['id', 'version', 'capabilities', 'languages']);
    id(mo.id, q + '.id');
    id(mo.version, q + '.version');
    const mc = list(mo.capabilities, q + '.capabilities', 32).map((v, j) =>
      capability(v, q + '.capabilities.' + j),
    );
    if (!mc.length) fail('EMPTY_CAPABILITIES', q + '.capabilities');
    unique(mc, q + '.capabilities');
    for (const c of mc) if (!caps.includes(c)) fail('MODEL_CAPABILITY_OUTSIDE_SERVICE', q + '.capabilities');
    if (Object.hasOwn(mo, 'languages'))
      list(mo.languages, q + '.languages', 256).forEach((v, j) => lang(v, q + '.languages.' + j));
    modelIds.push(mo.id as string);
    return mo.id as string;
  });
  unique(models, p + '.models');
  opt(o, 'enabled', bool, p);
  if (Object.hasOwn(o, 'selectedModelId')) {
    const selected = id(o.selectedModelId, p + '.selectedModelId');
    if (!modelIds.includes(selected)) fail('UNKNOWN_MODEL', p + '.selectedModelId');
  }
  opt(o, 'timeoutMs', (v, q) => int(v, q, 1000, 120_000), p);
  opt(o, 'maxRetries', (v, q) => int(v, q, 0, 5), p);
  if (Object.hasOwn(o, 'customPrompt')) {
    const text = o.customPrompt;
    if (
      typeof text !== 'string' ||
      text.length > 4000 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)
    )
      fail('INVALID_CUSTOM_PROMPT', p + '.customPrompt');
  }
  if (Object.hasOwn(o, 'customParams')) {
    const params = rec(o.customParams, p + '.customParams');
    const keys = Object.keys(params);
    if (keys.length > 16) fail('TOO_MANY_CUSTOM_PARAMS', p + '.customParams');
    for (const k of keys) {
      if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(k)) fail('INVALID_CUSTOM_PARAM_KEY', p + '.customParams.' + k);
      const val = params[k];
      if (
        !(
          typeof val === 'boolean' ||
          (typeof val === 'string' && val.length <= 1000) ||
          (typeof val === 'number' && Number.isFinite(val))
        )
      )
        fail('INVALID_CUSTOM_PARAM_VALUE', p + '.customParams.' + k);
    }
  }
  list(o.languages, p + '.languages', 256).forEach((v, i) => lang(v, p + '.languages.' + i));
  opt(o, 'credentialRef', id, p);
  if (Object.hasOwn(o, 'endpointHost')) {
    const host = id(o.endpointHost, p + '.endpointHost');
    if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host))
      fail('INVALID_ENDPOINT_HOST', p + '.endpointHost');
  }
  if (Object.hasOwn(o, 'endpointUrl')) {
    if (typeof o.endpointUrl !== 'string' || !o.endpointUrl.trim() || o.endpointUrl.length > 512)
      fail('INVALID_ENDPOINT_URL', p + '.endpointUrl');
    let parsed: URL;
    try {
      parsed = new URL(o.endpointUrl);
    } catch {
      fail('INVALID_ENDPOINT_URL', p + '.endpointUrl');
    }
    const loopback =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]';
    if (
      !(parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback)) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      !parsed.hostname
    )
      fail('INVALID_ENDPOINT_URL', p + '.endpointUrl');
    if (Object.hasOwn(o, 'endpointHost') && o.endpointHost !== parsed.hostname)
      fail('ENDPOINT_HOST_MISMATCH', p + '.endpointUrl');
  }
  id(o.licenseRef, p + '.licenseRef');
  const cost = rec(o.cost, p + '.cost', ['kind', 'currency', 'unit', 'unitPriceMinor', 'freeQuota']);
  const kind = one(cost.kind, ['free', 'free_quota', 'metered', 'unknown'], p + '.cost.kind');
  if (kind === 'metered') {
    id(cost.currency, p + '.cost.currency');
    one(cost.unit, ['character', 'byte', 'token', 'audio_ms', 'request'], p + '.cost.unit');
    int(cost.unitPriceMinor, p + '.cost.unitPriceMinor', 0);
  } else {
    opt(cost, 'currency', id, p + '.cost');
    if (Object.hasOwn(cost, 'unit'))
      one(cost.unit, ['character', 'byte', 'token', 'audio_ms', 'request'], p + '.cost.unit');
    opt(cost, 'unitPriceMinor', (v, q) => int(v, q, 0), p + '.cost');
  }
  if (kind === 'free_quota') {
    if (!Object.hasOwn(cost, 'freeQuota')) fail('MISSING_FREE_QUOTA', p + '.cost.freeQuota');
  }
  if (Object.hasOwn(cost, 'freeQuota')) {
    const fq = rec(cost.freeQuota, p + '.cost.freeQuota', ['amount', 'period']);
    int(fq.amount, p + '.cost.freeQuota.amount', 1);
    one(fq.period, ['day', 'month', 'total'], p + '.cost.freeQuota.period');
  }
  const limits = rec(o.limits, p + '.limits', ['maxInputBytes', 'ratePerMinute', 'concurrency']);
  opt(limits, 'maxInputBytes', (v, q) => int(v, q, 1), p + '.limits');
  opt(limits, 'ratePerMinute', (v, q) => int(v, q, 0), p + '.limits');
  opt(limits, 'concurrency', (v, q) => int(v, q, 1), p + '.limits');
}

export function validateAiServiceProfile(x: unknown): Result<AiServiceProfile> {
  return parse(x, aiServiceProfile);
}

export function validateProcessingProfile(x: unknown): Result<ProcessingProfile> {
  return parse(x, (v) => {
    const p = 'processingProfile',
      o = rec(v, p, [
        'schemaVersion', 'id', 'version', 'revision', 'languagePair', 'steps', 'contextPolicy', 'proofreading',
      ]);
    schemaOne(o.schemaVersion, p + '.schemaVersion');
    id(o.id, p + '.id');
    id(o.version, p + '.version');
    int(o.revision, p + '.revision', 1);
    const lp = rec(o.languagePair, p + '.languagePair', ['source', 'target', 'native']);
    lang(lp.source, p + '.languagePair.source');
    lang(lp.target, p + '.languagePair.target');
    lang(lp.native, p + '.languagePair.native');
    const steps = list(o.steps, p + '.steps', 32);
    if (!steps.length) fail('EMPTY_SEQUENCE', p + '.steps');
    const keys = steps.map((s, i) => {
      const q = p + '.steps.' + i,
        so = rec(s, q, [
          'capability', 'serviceProfileRef', 'output', 'range', 'promptRef', 'glossaryRef',
          'voiceRef', 'modelRef', 'paramsVersion', 'budgetLimitMinor',
        ]);
      const c = capability(so.capability, q + '.capability');
      ref(so.serviceProfileRef, q + '.serviceProfileRef');
      const out = one(
        so.output,
        ['transcript', 'translation', 'speech', 'alignment', 'segmentation', 'auxiliary', 'proofreading'],
        q + '.output',
      );
      if (Object.hasOwn(so, 'range')) one(so.range, ['chapter', 'book'], q + '.range');
      for (const k of ['promptRef', 'glossaryRef', 'voiceRef', 'modelRef']) opt(so, k, id, q);
      id(so.paramsVersion, q + '.paramsVersion');
      opt(so, 'budgetLimitMinor', (w, wq) => int(w, wq, 0), q);
      return c + ':' + out;
    });
    unique(keys, p + '.steps');
    const ctx = rec(o.contextPolicy, p + '.contextPolicy', ['maxContextAnchors', 'exposeFuture']);
    int(ctx.maxContextAnchors, p + '.contextPolicy.maxContextAnchors', 0, 10_000);
    bool(ctx.exposeFuture, p + '.contextPolicy.exposeFuture');
    bool(o.proofreading, p + '.proofreading');
  });
}

export function validatePlaybackProfile(x: unknown): Result<PlaybackProfile> {
  return parse(x, (v) => {
    const p = 'playbackProfile',
      o = rec(v, p, ['schemaVersion', 'id', 'version', 'revision', 'policy']);
    schemaOne(o.schemaVersion, p + '.schemaVersion');
    id(o.id, p + '.id');
    id(o.version, p + '.version');
    int(o.revision, p + '.revision', 1);
    const policy = validatePolicy(o.policy);
    if (!policy.ok) fail(policy.error.code, p + '.policy' + (policy.error.path ? '.' + policy.error.path : ''), policy.error.detail);
  });
}
