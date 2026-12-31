/**
 * Phase II governance contracts: explicit outbound authorization, budget limits,
 * sharing whitelist / community resource metadata and extension boundaries.
 * No timestamps or secrets are generated here; callers inject clocks and references.
 */
import type { Digest, Id, Range } from './model.ts';
import type { Result } from './ports.ts';
import { fail, rec, list, id, int, one, bool, hash, lang, opt, unique, parse, range, schemaOne } from './guards.ts';

export type AuthorizationPurpose = 'translation' | 'asr' | 'tts' | 'auxiliary' | 'alignment' | 'segmentation';
export type ExternalAuthorizationGrant = Readonly<{
  id: Id;
  version: number;
  purpose: AuthorizationPurpose;
  serviceProfileId: Id;
  serviceProfileVersion: Id;
  providerId: Id;
  bookId: Id;
  languages: readonly Readonly<{ source: string; target: string }>[];
  /** Whitelisted outbound field names only, e.g. selected_passage. */
  fields: readonly string[];
  bookRange?: Range;
  expiresAtMs?: number;
  revoked: boolean;
}>;

export type BudgetLimits = Readonly<{
  bookLimitMinor: number | null;
  dayLimitMinor: number | null;
  monthLimitMinor: number | null;
  allowUnknownCost: boolean;
  allowPaid: boolean;
}>;

export type CostEstimate =
  | Readonly<{ known: true; amountMinor: number }>
  | Readonly<{ known: false; reason?: string }>;

export type ShareResourceKind =
  | 'source_text'
  | 'translation'
  | 'original_audio'
  | 'synthesized_audio'
  | 'alignment'
  | 'auxiliary'
  | 'playback_mode'
  | 'processing_recipe'
  | 'prompt';

export type ShareLicense = Readonly<{
  id: Id;
  name: string;
  redistributionAllowed: boolean;
  attribution: string;
  commercialUseAllowed?: boolean;
}>;

export type ShareDependency = Readonly<{
  resourceId: Id;
  resourceVersion: Id;
  digest?: Digest;
  licenseRef: Id;
  rightsRef: Id;
  compatible: boolean;
}>;

export type ShareResource = Readonly<{
  schemaVersion: 1;
  id: Id;
  version: Id;
  kind: ShareResourceKind;
  contentVersionId?: Id;
  language?: string;
  author: Id;
  contributors: readonly Id[];
  licenseRef: Id;
  rightsRef: Id;
  provenanceRef: Id;
  digest: Digest;
  dependencies: readonly ShareDependency[];
  compatibility: Readonly<{ clientContract: number; contentSchema: number }>;
  withdrawal?: Readonly<{ status: 'active' | 'withdrawn'; reason?: string; replacedBy?: Id }>;
}>;

export type ExtensionPermission =
  | 'read_selected_passage'
  | 'write_derived_artifact'
  | 'local_compute'
  | 'network_request';
export type ExtensionManifest = Readonly<{
  schemaVersion: 1;
  id: Id;
  version: Id;
  kind: 'browser_extension' | 'local_assistant';
  permissions: readonly ExtensionPermission[];
  explicitConsentPerCall: true;
  maxInputBytes: number;
  allowedOrigins?: readonly string[];
}>;

const SHARE_KINDS: readonly ShareResourceKind[] = [
  'source_text', 'translation', 'original_audio', 'synthesized_audio', 'alignment', 'auxiliary',
  'playback_mode', 'processing_recipe', 'prompt',
];
const PERMISSIONS: readonly ExtensionPermission[] = [
  'read_selected_passage', 'write_derived_artifact', 'local_compute', 'network_request',
];

export function validateAuthorizationGrant(x: unknown): Result<ExternalAuthorizationGrant> {
  return parse(x, (v) => {
    const p = 'grant',
      o = rec(v, p, [
        'id', 'version', 'purpose', 'serviceProfileId', 'serviceProfileVersion', 'providerId',
        'bookId', 'languages', 'fields', 'bookRange', 'expiresAtMs', 'revoked',
      ]);
    id(o.id, p + '.id');
    int(o.version, p + '.version', 1);
    one(o.purpose, ['translation', 'asr', 'tts', 'auxiliary', 'alignment', 'segmentation'], p + '.purpose');
    id(o.serviceProfileId, p + '.serviceProfileId');
    id(o.serviceProfileVersion, p + '.serviceProfileVersion');
    id(o.providerId, p + '.providerId');
    id(o.bookId, p + '.bookId');
    const languages = list(o.languages, p + '.languages', 64).map((l, i) => {
      const q = p + '.languages.' + i,
        lo = rec(l, q, ['source', 'target']);
      lang(lo.source, q + '.source');
      lang(lo.target, q + '.target');
      return lo;
    });
    if (!languages.length) fail('EMPTY_LANGUAGES', p + '.languages');
    const fields = list(o.fields, p + '.fields', 32).map((f, i) => id(f, p + '.fields.' + i));
    if (!fields.length) fail('EMPTY_FIELDS', p + '.fields');
    unique(fields, p + '.fields');
    opt(o, 'bookRange', (r, q) => range(r, q), p);
    opt(o, 'expiresAtMs', (n, q) => int(n, q, 0), p);
    bool(o.revoked, p + '.revoked');
  });
}

export function validateShareLicense(x: unknown): Result<ShareLicense> {
  return parse(x, (v) => {
    const p = 'license',
      o = rec(v, p, ['id', 'name', 'redistributionAllowed', 'attribution', 'commercialUseAllowed']);
    id(o.id, p + '.id');
    if (typeof o.name !== 'string' || !o.name.trim() || o.name.length > 120)
      fail('INVALID_NAME', p + '.name');
    bool(o.redistributionAllowed, p + '.redistributionAllowed');
    if (typeof o.attribution !== 'string' || !o.attribution.trim() || o.attribution.length > 512)
      fail('INVALID_ATTRIBUTION', p + '.attribution');
    opt(o, 'commercialUseAllowed', bool, p);
  });
}

export function validateShareResource(x: unknown): Result<ShareResource> {
  return parse(x, (v) => {
    const p = 'shareResource',
      o = rec(v, p, [
        'schemaVersion', 'id', 'version', 'kind', 'contentVersionId', 'language', 'author',
        'contributors', 'licenseRef', 'rightsRef', 'provenanceRef', 'digest', 'dependencies',
        'compatibility', 'withdrawal',
      ]);
    schemaOne(o.schemaVersion, p + '.schemaVersion');
    id(o.id, p + '.id');
    id(o.version, p + '.version');
    one(o.kind, SHARE_KINDS, p + '.kind');
    opt(o, 'contentVersionId', id, p);
    opt(o, 'language', lang, p);
    id(o.author, p + '.author');
    const contributors = list(o.contributors, p + '.contributors', 128).map((c, i) =>
      id(c, p + '.contributors.' + i),
    );
    unique(contributors, p + '.contributors');
    id(o.licenseRef, p + '.licenseRef');
    id(o.rightsRef, p + '.rightsRef');
    id(o.provenanceRef, p + '.provenanceRef');
    hash(o.digest, p + '.digest');
    const deps = list(o.dependencies, p + '.dependencies', 256).map((d, i) => {
      const q = p + '.dependencies.' + i,
        d_o = rec(d, q, ['resourceId', 'resourceVersion', 'digest', 'licenseRef', 'rightsRef', 'compatible']);
      id(d_o.resourceId, q + '.resourceId');
      id(d_o.resourceVersion, q + '.resourceVersion');
      opt(d_o, 'digest', hash, q);
      id(d_o.licenseRef, q + '.licenseRef');
      id(d_o.rightsRef, q + '.rightsRef');
      bool(d_o.compatible, q + '.compatible');
      return d_o;
    });
    unique(deps.map((d) => (d.resourceId as string) + '@' + d.resourceVersion), p + '.dependencies');
    const compat = rec(o.compatibility, p + '.compatibility', ['clientContract', 'contentSchema']);
    int(compat.clientContract, p + '.compatibility.clientContract', 1);
    int(compat.contentSchema, p + '.compatibility.contentSchema', 1);
    if (Object.hasOwn(o, 'withdrawal')) {
      const w = rec(o.withdrawal, p + '.withdrawal', ['status', 'reason', 'replacedBy']);
      one(w.status, ['active', 'withdrawn'], p + '.withdrawal.status');
      opt(w, 'replacedBy', id, p + '.withdrawal');
      if (w.status === 'withdrawn' && !Object.hasOwn(w, 'reason')) fail('MISSING_WITHDRAWAL_REASON', p + '.withdrawal');
      opt(w, 'reason', id, p + '.withdrawal');
    }
  });
}

export function validateExtensionManifest(x: unknown): Result<ExtensionManifest> {
  return parse(x, (v) => {
    const p = 'extension',
      o = rec(v, p, ['schemaVersion', 'id', 'version', 'kind', 'permissions', 'explicitConsentPerCall', 'maxInputBytes', 'allowedOrigins']);
    schemaOne(o.schemaVersion, p + '.schemaVersion');
    id(o.id, p + '.id');
    id(o.version, p + '.version');
    one(o.kind, ['browser_extension', 'local_assistant'], p + '.kind');
    const perms = list(o.permissions, p + '.permissions', 8).map((x2, i) => one(x2, PERMISSIONS, p + '.permissions.' + i));
    unique(perms, p + '.permissions');
    if (!perms.length) fail('EMPTY_PERMISSIONS', p + '.permissions');
    if (o.explicitConsentPerCall !== true) fail('CONSENT_REQUIRED_PER_CALL', p + '.explicitConsentPerCall');
    int(o.maxInputBytes, p + '.maxInputBytes', 1, 64 * 1024 * 1024);
    if (Object.hasOwn(o, 'allowedOrigins')) {
      const origins = list(o.allowedOrigins, p + '.allowedOrigins', 64).map((x2, i) => id(x2, p + '.allowedOrigins.' + i));
      unique(origins, p + '.allowedOrigins');
      if (origins.some((h) => !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(h)))
        fail('INVALID_ENDPOINT_HOST', p + '.allowedOrigins');
    }
  });
}

export function validateBudgetLimits(x: unknown): Result<BudgetLimits> {
  return parse(x, (v) => {
    const p = 'budget',
      o = rec(v, p, ['bookLimitMinor', 'dayLimitMinor', 'monthLimitMinor', 'allowUnknownCost', 'allowPaid']);
    for (const k of ['bookLimitMinor', 'dayLimitMinor', 'monthLimitMinor'])
      if (o[k] !== null) int(o[k], p + '.' + k, 0);
    bool(o.allowUnknownCost, p + '.allowUnknownCost');
    bool(o.allowPaid, p + '.allowPaid');
  });
}
