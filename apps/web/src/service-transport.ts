import type { AdapterContext, AdapterHttpRequest } from '@glottoflux/contracts';

function decodeBase64(b64: string): Uint8Array {
  const bin = globalThis.atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function browserTransport(): NonNullable<AdapterContext['transport']> {
  return async (req: AdapterHttpRequest) => {
    const body =
      req.bodyBase64 !== undefined
        ? decodeBase64(req.bodyBase64)
        : req.body;
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      ...(body !== undefined ? { body: typeof body === 'string' ? body : body as BodyInit } : {}),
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
