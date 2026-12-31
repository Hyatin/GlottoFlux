import type {
  Result,
  ShareDependency,
  ShareLicense,
  ShareResource,
  ShareResourceKind,
} from '@glottoflux/contracts';
import { validateShareLicense, validateShareResource } from '@glottoflux/contracts';

export const SHARE_PUBLIC_FIELDS = [
  'schemaVersion',
  'id',
  'version',
  'kind',
  'contentVersionId',
  'language',
  'author',
  'contributors',
  'licenseRef',
  'rightsRef',
  'provenanceRef',
  'digest',
  'dependencies',
  'compatibility',
  'withdrawal',
] as const;

export const PRIVATE_FIELDS = [
  'credentialRef',
  'apiKey',
  'api_key',
  'token',
  'secret',
  'password',
  'localPath',
  'filePath',
  'fileName',
  'privateNotes',
  'rawSource',
  'rawBytes',
  'privateLibraryRef',
] as const;
const privateSet = new Set<string>([...PRIVATE_FIELDS, ...SHARE_PUBLIC_FIELDS.filter(() => false)]);
const kindSet = new Set<ShareResourceKind>([
  'source_text', 'translation', 'original_audio', 'synthesized_audio', 'alignment', 'auxiliary',
  'playback_mode', 'processing_recipe', 'prompt',
]);
const REQUIRED = ['id', 'version', 'kind', 'author', 'contributors', 'licenseRef', 'rightsRef', 'provenanceRef', 'digest', 'compatibility'] as const;

function scanForbidden(value: unknown, path: string): string | undefined {
  if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) {
      const hit = scanForbidden(v, path + '.' + i);
      if (hit) return hit;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (PRIVATE_FIELDS.includes(k as (typeof PRIVATE_FIELDS)[number]))
        return path + '.' + k;
      const hit = scanForbidden(v, path + '.' + k);
      if (hit) return hit;
    }
  }
  return undefined;
}

export type ShareExportInput = Readonly<{
  /** Internal candidate; may contain private fields that must never reach the export. */
  candidate: Readonly<Record<string, unknown>>;
  whitelist: readonly string[];
  license?: ShareLicense;
  licenses?: readonly ShareLicense[];
  dependencyCandidates?: readonly Readonly<Record<string, unknown>>[];
  withdrawal?: ShareResource['withdrawal'];
}>;

export type ShareExport = Readonly<{
  resource: ShareResource;
  droppedFields: readonly string[];
  attribution: string[];
}>;

/**
 * Build a whitelisted public copy. Unknown or private fields are dropped, nested private keys
 * are rejected, missing/non-redistributable rights and incompatible dependency licenses block
 * publication. The input object is never returned or mutated.
 */
export function buildShareExport(input: ShareExportInput): Result<ShareExport> {
  if (!Array.isArray(input.whitelist) || !input.whitelist.length)
    return { ok: false, error: { code: 'EMPTY_WHITELIST' } };
  for (const f of input.whitelist) {
    if (!(SHARE_PUBLIC_FIELDS as readonly string[]).includes(f) || privateSet.has(f))
      return { ok: false, error: { code: 'FORBIDDEN_WHITELIST_FIELD', path: f } };
  }
  const candidate = input.candidate;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
    return { ok: false, error: { code: 'INVALID_SHARE_INPUT' } };
  const licenseValid = input.license ? validateShareLicense(input.license) : undefined;
  if (input.license && !licenseValid?.ok)
    return { ok: false, error: { code: 'INVALID_LICENSE' } };
  const license = licenseValid?.ok ? licenseValid.value : undefined;
  if (license && !license.redistributionAllowed)
    return { ok: false, error: { code: 'REDISTRIBUTION_NOT_ALLOWED', path: 'license' } };
  const kept: Record<string, unknown> = {};
  const droppedFields: string[] = [];
  for (const key of Object.keys(candidate)) {
    if (!input.whitelist.includes(key)) {
      droppedFields.push(key);
      continue;
    }
    if (privateSet.has(key)) return { ok: false, error: { code: 'PRIVATE_FIELD', path: key } };
    const value = candidate[key];
    const leak = scanForbidden(value, key);
    if (leak) return { ok: false, error: { code: 'PRIVATE_FIELD', path: leak } };
    kept[key] = value;
  }
  for (const k of REQUIRED) {
    if (!Object.hasOwn(kept, k) || kept[k] === undefined)
      return { ok: false, error: { code: 'MISSING_REQUIRED_FIELD', path: k } };
  }
  if (typeof kept.kind !== 'string' || !kindSet.has(kept.kind as ShareResourceKind))
    return { ok: false, error: { code: 'INVALID_SHARE_KIND', path: 'kind' } };
  if (!kept.schemaVersion) kept.schemaVersion = 1;
  if (kept.schemaVersion !== 1)
    return { ok: false, error: { code: 'UNSUPPORTED_SCHEMA', path: 'schemaVersion' } };
  if (!license) return { ok: false, error: { code: 'MISSING_LICENSE', path: 'license' } };
  if (license.id !== kept.licenseRef)
    return { ok: false, error: { code: 'LICENSE_MISMATCH', path: 'licenseRef' } };
  if (typeof kept.rightsRef !== 'string' || !kept.rightsRef.trim())
    return { ok: false, error: { code: 'MISSING_RIGHTS', path: 'rightsRef' } };
  if (typeof kept.provenanceRef !== 'string' || !kept.provenanceRef.trim())
    return { ok: false, error: { code: 'MISSING_PROVENANCE', path: 'provenanceRef' } };

  const licenseMap = new Map<string, ShareLicense>();
  for (const l of input.licenses ?? []) {
    const v = validateShareLicense(l);
    if (!v.ok) return { ok: false, error: { code: 'INVALID_DEPENDENCY_LICENSE' } };
    licenseMap.set(l.id, l);
  }
  licenseMap.set(license.id, license);
  const includesDeps = input.whitelist.includes('dependencies');
  // Explicit dependencyCandidates win; embedded dependency objects are never trusted.
  const rawDeps = includesDeps
    ? (input.dependencyCandidates ??
        (Array.isArray(kept.dependencies) ? (kept.dependencies as Readonly<Record<string, unknown>>[]) : []))
    : [];
  const dependencies: ShareDependency[] = [];
  const attribution: string[] = [license.attribution];
  for (const [i, d] of rawDeps.entries()) {
    const p = 'dependencies.' + i;
    if (!d || typeof d !== 'object' || Array.isArray(d))
      return { ok: false, error: { code: 'INVALID_DEPENDENCY', path: p } };
    const leak = scanForbidden(d, p);
    if (leak) return { ok: false, error: { code: 'PRIVATE_FIELD', path: leak } };
    for (const k of Object.keys(d))
      if (!['resourceId', 'resourceVersion', 'digest', 'licenseRef', 'rightsRef', 'compatible'].includes(k))
        return { ok: false, error: { code: 'UNKNOWN_DEPENDENCY_FIELD', path: p + '.' + k } };
    if (typeof d.resourceId !== 'string' || !d.resourceId || typeof d.resourceVersion !== 'string' || !d.resourceVersion)
      return { ok: false, error: { code: 'INVALID_DEPENDENCY', path: p } };
    if (typeof d.licenseRef !== 'string' || !d.licenseRef || typeof d.rightsRef !== 'string' || !d.rightsRef)
      return { ok: false, error: { code: 'UNLICENSED_DEPENDENCY', path: p } };
    const dl = licenseMap.get(d.licenseRef);
    if (!dl) return { ok: false, error: { code: 'UNKNOWN_DEPENDENCY_LICENSE', path: p + '.licenseRef' } };
    if (!dl.redistributionAllowed)
      return { ok: false, error: { code: 'DEPENDENCY_REDISTRIBUTION_NOT_ALLOWED', path: p + '.licenseRef' } };
    if (d.compatible !== true)
      return { ok: false, error: { code: 'INCOMPATIBLE_DEPENDENCY', path: p + '.compatible' } };
    attribution.push(dl.attribution);
    dependencies.push({
      resourceId: d.resourceId,
      resourceVersion: d.resourceVersion,
      ...(typeof d.digest === 'string' ? { digest: d.digest } : {}),
      licenseRef: d.licenseRef,
      rightsRef: d.rightsRef,
      compatible: true,
    } as ShareDependency);
  }
  const resourceCandidate: Record<string, unknown> = {
    ...kept,
    dependencies,
    ...(input.withdrawal ? { withdrawal: input.withdrawal } : {}),
  };
  const validated = validateShareResource(resourceCandidate);
  if (!validated.ok)
    return {
      ok: false,
      error: {
        code: validated.error.code,
        ...(validated.error.path ? { path: validated.error.path } : {}),
        ...(validated.error.detail ? { detail: validated.error.detail } : {}),
      },
    };
  return {
    ok: true,
    value: { resource: validated.value, droppedFields, attribution },
  };
}

export function withdrawResource(
  resource: ShareResource,
  reason: string,
  replacedBy?: string,
): Result<ShareResource> {
  if (!reason.trim()) return { ok: false, error: { code: 'MISSING_WITHDRAWAL_REASON' } };
  const next: ShareResource = {
    ...resource,
    withdrawal: {
      status: 'withdrawn',
      reason,
      ...(replacedBy ? { replacedBy } : {}),
    },
  };
  return validateShareResource(next);
}

export function checkShareCompatibility(
  resource: ShareResource,
  clientContract: number,
  contentSchema: number,
): Result<void> {
  if (!validateShareResource(resource).ok)
    return { ok: false, error: { code: 'INVALID_SHARE_RESOURCE' } };
  if (resource.compatibility.clientContract > clientContract)
    return { ok: false, error: { code: 'CLIENT_INCOMPATIBLE' } };
  if (resource.compatibility.contentSchema > contentSchema)
    return { ok: false, error: { code: 'CONTENT_SCHEMA_INCOMPATIBLE' } };
  if (resource.withdrawal?.status === 'withdrawn')
    return { ok: false, error: { code: 'RESOURCE_WITHDRAWN' } };
  return { ok: true, value: undefined };
}
