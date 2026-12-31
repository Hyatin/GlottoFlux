import type { ExtensionManifest, ExtensionPermission, Result } from '@glottoflux/contracts';
import { validateExtensionManifest } from '@glottoflux/contracts';

export type ExtensionCall = Readonly<{
  permission: ExtensionPermission;
  bytes: number;
  originHost?: string;
}>;

/**
 * Future browser-extension / local-assistant boundary: every call is bounded, permission-checked
 * and requires explicit per-call user consent. No private library or credential access is implied.
 */
export function authorizeExtensionCall(
  manifest: ExtensionManifest,
  call: ExtensionCall,
  consentGranted: boolean,
): Result<void> {
  const valid = validateExtensionManifest(manifest);
  if (!valid.ok) return valid;
  if (!consentGranted) return { ok: false, error: { code: 'CONSENT_REQUIRED' } };
  if (!valid.value.permissions.includes(call.permission))
    return { ok: false, error: { code: 'PERMISSION_DENIED', path: 'permission' } };
  if (!Number.isSafeInteger(call.bytes) || call.bytes < 0 || call.bytes > valid.value.maxInputBytes)
    return { ok: false, error: { code: 'INPUT_TOO_LARGE', path: 'bytes' } };
  if (call.permission === 'network_request') {
    if (!call.originHost) return { ok: false, error: { code: 'ORIGIN_REQUIRED' } };
    if (!valid.value.allowedOrigins?.includes(call.originHost))
      return { ok: false, error: { code: 'ORIGIN_NOT_ALLOWED', path: 'originHost' } };
  }
  return { ok: true, value: undefined };
}
