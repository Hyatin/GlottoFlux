/**
 * Local credential handling. Secrets are stored only in local browser/device storage under an
 * owner (guest or account) partition; they are never part of profiles, sync, exports, logs or
 * diagnostics. Browser storage is not encryption: same-origin scripts can read it, and simple
 * encoding (e.g. Base64) is never presented as encryption.
 */
import type { Id, Result } from '@glottoflux/contracts';

export type CredentialMode = 'session' | 'persistent';
export type CredentialSummary = Readonly<{ ref: Id; mode: CredentialMode; length: number }>;
export interface CredentialVault {
  set(owner: string, ref: Id, secret: string, mode: CredentialMode): Result<CredentialSummary>;
  get(owner: string, ref: Id): string | undefined;
  has(owner: string, ref: Id): boolean;
  replace(owner: string, ref: Id, secret: string, mode?: CredentialMode): Result<CredentialSummary>;
  delete(owner: string, ref: Id): Result<boolean>;
  clear(owner: string): Result<void>;
  list(owner: string): readonly CredentialSummary[];
}

export function serviceNamespace(owner: string): string {
  return 'GlottoFlux.services.' + (owner || 'guest');
}

export function credentialNamespace(owner: string): string {
  return 'GlottoFlux.credentials.' + (owner || 'guest');
}

export function validateOwner(owner: string): Result<void> {
  if (typeof owner !== 'string' || owner.length > 512 || /[\u0000-\u001f\u007f]/.test(owner))
    return { ok: false, error: { code: 'INVALID_CREDENTIAL_OWNER' } };
  return { ok: true, value: undefined };
}

export function validateCredentialSecret(secret: string): Result<void> {
  if (
    typeof secret !== 'string' ||
    !secret.trim() ||
    secret.length > 4096 ||
    /[\u0000-\u001f\u007f]/.test(secret)
  )
    return { ok: false, error: { code: 'INVALID_CREDENTIAL_SECRET' } };
  return { ok: true, value: undefined };
}

export function newCredentialRef(): Id {
  return 'cred-' + globalThis.crypto.randomUUID();
}

/** Removes secret material from diagnostics/error strings before display. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\b(?:sk|pk|rk|api)[-_][A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

export class MemoryCredentialVault implements CredentialVault {
  readonly #owners = new Map<string, Map<string, { secret: string; mode: CredentialMode }>>();
  #bucket(owner: string): Map<string, { secret: string; mode: CredentialMode }> {
    let m = this.#owners.get(owner);
    if (!m) {
      m = new Map();
      this.#owners.set(owner, m);
    }
    return m;
  }
  set(owner: string, ref: Id, secret: string, mode: CredentialMode): Result<CredentialSummary> {
    const o = validateOwner(owner);
    if (!o.ok) return o;
    if (!ref.trim() || ref.length > 512 || /[\u0000-\u001f\u007f]/.test(ref))
      return { ok: false, error: { code: 'INVALID_CREDENTIAL_REF' } };
    if (mode !== 'session' && mode !== 'persistent')
      return { ok: false, error: { code: 'INVALID_CREDENTIAL_MODE' } };
    const s = validateCredentialSecret(secret);
    if (!s.ok) return s;
    this.#bucket(owner).set(ref, { secret, mode });
    return { ok: true, value: { ref, mode, length: secret.length } };
  }
  get(owner: string, ref: Id): string | undefined {
    return this.#owners.get(owner)?.get(ref)?.secret;
  }
  has(owner: string, ref: Id): boolean {
    return this.#owners.get(owner)?.has(ref) ?? false;
  }
  replace(owner: string, ref: Id, secret: string, mode?: CredentialMode): Result<CredentialSummary> {
    const current = this.#owners.get(owner)?.get(ref);
    if (!current) return { ok: false, error: { code: 'CREDENTIAL_NOT_FOUND' } };
    return this.set(owner, ref, secret, mode ?? current.mode);
  }
  delete(owner: string, ref: Id): Result<boolean> {
    const bucket = this.#owners.get(owner);
    if (!bucket) return { ok: true, value: false };
    return { ok: true, value: bucket.delete(ref) };
  }
  clear(owner: string): Result<void> {
    this.#owners.delete(owner);
    return { ok: true, value: undefined };
  }
  list(owner: string): readonly CredentialSummary[] {
    const bucket = this.#owners.get(owner);
    if (!bucket) return [];
    return [...bucket.entries()].map(([ref, v]) => ({
      ref,
      mode: v.mode,
      length: v.secret.length,
    }));
  }
}

/** Detect accidental credential material in exported/shareable data (none should be present). */
export function containsCredentialLikeValue(value: unknown): boolean {
  if (typeof value === 'string') {
    return /\b(?:sk|pk|rk|api)[-_][A-Za-z0-9_-]{8,}\b/.test(value) || /^Bearer\s+/i.test(value);
  }
  if (Array.isArray(value)) return value.some(containsCredentialLikeValue);
  if (value && typeof value === 'object')
    return Object.entries(value as Record<string, unknown>).some(
      ([k, v]) =>
        /^(?:credential|apiKey|api_key|token|secret|password)$/i.test(k) && k !== 'credentialRef'
          ? typeof v === 'string' && v.length > 0
          : containsCredentialLikeValue(v),
    );
  return false;
}
