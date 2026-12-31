import type { AdapterContext, AdapterHttpRequest } from '@glottoflux/contracts';

export function browserTransport(): NonNullable<AdapterContext['transport']> {
  return async (req: AdapterHttpRequest) => {
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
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
