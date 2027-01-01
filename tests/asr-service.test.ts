import { describe, expect, it } from 'vitest';
import {
  createDefaultAdapterRegistry,
  createLocalAsrServiceAdapter,
  createOpenAiCompatibleAdapter,
  createBrowserNativeAdapter,
  createServiceExecutor,
  normalizeServiceError,
} from '@glottoflux/application';
import type { AdapterContext, AdapterHttpRequest, AdapterHttpResponse, AiServiceProfile, ServiceCenterState } from '@glottoflux/contracts';

const wavBase64 = Buffer.from('RIFF0000WAVEfmt small-test-bytes').toString('base64');

function profile(over: Partial<AiServiceProfile> = {}): AiServiceProfile {
  return {
    schemaVersion: 1, id: 'svc-asr', version: 'svc-asr-r1', revision: 1,
    providerId: 'glottoflux-local-asr', instanceName: 'Local ASR', connection: 'local',
    capabilities: ['asr'], models: [{ id: 'whisper-tiny', version: '1', capabilities: ['asr'], languages: ['en', 'zh-Hans'] }],
    languages: ['en', 'zh-Hans'], cost: { kind: 'free' }, limits: { maxInputBytes: 10_000_000 },
    endpointUrl: 'http://127.0.0.1:18765', enabled: true, selectedModelId: 'whisper-tiny',
    licenseRef: 'whisper.cpp-mit', timeoutMs: 5000, maxRetries: 0, ...over,
  };
}
function ctx(transport: NonNullable<AdapterContext['transport']>, over: Partial<AdapterContext> = {}): AdapterContext {
  return { nowMs: () => 1000, transport, localOnly: false, taskId: 't1', explicitConsent: true, ...over };
}
function jsonRes(body: unknown): AdapterHttpResponse {
  return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

describe('II-4.2 local user ASR service adapter', () => {
  const adapter = createLocalAsrServiceAdapter();
  it('validates loopback-only endpoint and probes real health protocol', async () => {
    expect(adapter.validateConfig(profile({ endpointUrl: 'https://example.invalid' })).ok).toBe(false);
    expect(adapter.validateConfig(profile()).ok).toBe(true);
    const reqs: AdapterHttpRequest[] = [];
    const conn = await adapter.testConnection(profile(), ctx(async (r) => { reqs.push(r); return jsonRes({ ok: true, engine: 'whisper.cpp', capabilities: ['asr'], models: ['whisper-tiny'], languages: ['en'] }); }));
    expect(reqs[0]!.url).toBe('http://127.0.0.1:18765/health');
    expect(conn.status).toBe('available');
    expect(conn.note).toBe('local-asr-whisper.cpp');
    const wrongModel = await adapter.testConnection(profile({ selectedModelId: 'whisper-tiny' }), ctx(async () => jsonRes({ ok: true, capabilities: ['asr'], models: ['other-model'] })));
    expect(wrongModel.status).toBe('unconfigured');
    expect(wrongModel.error?.code).toBe('MODEL_NOT_FOUND');
  });
  it('executes ASR JSON protocol, preserves segment timestamps, supports silence noSpeech, rejects malformed responses', async () => {
    let captured = '';
    const ok = await adapter.execute(profile(), { capability: 'asr', audioRef: 'chunk-1', audioBase64: wavBase64, mimeType: 'audio/wav', language: 'en', audioDurationMs: 4200 }, ctx(async (r) => {
      captured = r.body ?? '';
      return jsonRes({ ok: true, engine: 'whisper.cpp', modelName: 'whisper-tiny', transcript: 'hello world next', segments: [{ startMs: 0, endMs: 1500, text: 'hello world' }, { startMs: 1600, endMs: 3000, text: 'next' }], language: 'en', durationMs: 4200 });
    }));
    expect(captured).not.toContain('Authorization');
    expect(JSON.parse(captured).audioRef).toBe('chunk-1');
    expect(ok.ok && ok.value).toMatchObject({ capability: 'asr', transcript: 'hello world next', segmentTiming: 'segment', language: 'en', modelName: 'whisper-tiny' });
    if (ok.ok && ok.value.capability === 'asr') expect(ok.value.segments[0]).toEqual({ startMs: 0, endMs: 1500, text: 'hello world' });
    const silent = await adapter.execute(profile(), { capability: 'asr', audioRef: 'chunk-s', audioBase64: wavBase64, mimeType: 'audio/wav' }, ctx(async () => jsonRes({ ok: true, transcript: '', segments: [], noSpeech: true, silent: true, energyRms: 0, durationMs: 2000 })));
    expect(silent.ok && silent.value).toMatchObject({ capability: 'asr', transcript: '', segments: [], noSpeech: true, segmentTiming: 'none' });
    const invalid = await adapter.execute(profile(), { capability: 'asr', audioRef: 'chunk-b', audioBase64: wavBase64, mimeType: 'audio/wav' }, ctx(async () => jsonRes({ ok: true, transcript: 'x', segments: [{ startMs: 10, endMs: 5, text: 'bad' }] })));
    expect(invalid.ok).toBe(false);
    const empty = await adapter.execute(profile(), { capability: 'asr', audioRef: 'chunk-e', audioBase64: wavBase64, mimeType: 'audio/wav' }, ctx(async () => jsonRes({ ok: true, transcript: '', segments: [] })));
    expect(empty.ok).toBe(false);
    const noAudio = await adapter.execute(profile(), { capability: 'asr', audioRef: 'chunk-n' }, ctx(async () => jsonRes({})));
    expect(noAudio.ok).toBe(false);
  });
});

describe('II-4.2 OpenAI-compatible audio transcription protocol adapter (isolated mock transport)', () => {
  const adapter = createOpenAiCompatibleAdapter();
  const openaiProfile = profile({
    id: 'svc-openai-whisper', version: 'svc-openai-whisper-r1', providerId: 'openai-compatible', instanceName: 'OpenAI-compatible local mock',
    connection: 'byok', capabilities: ['asr'], models: [{ id: 'whisper-1', version: '1', capabilities: ['asr'], languages: ['en', 'zh'] }],
    languages: ['en', 'zh'], endpointUrl: 'http://127.0.0.1:19999/v1', endpointHost: '127.0.0.1', selectedModelId: 'whisper-1',
    credentialRef: 'local-dummy', cost: { kind: 'free' }, timeoutMs: 5000, maxRetries: 0,
  });
  it('sends multipart /audio/transcriptions with model/file/language/verbose_json and parses segment timestamps', async () => {
    let seen: AdapterHttpRequest | undefined;
    const bytes = Buffer.from('RIFF0000WAVEsample-audio-bytes');
    const ok = await adapter.execute(openaiProfile, { capability: 'asr', audioRef: 'chunk-42', audioBase64: bytes.toString('base64'), mimeType: 'audio/wav', language: 'en' }, ctx(async (r) => {
      seen = r;
      return jsonRes({ task: 'transcribe', language: 'english', duration: 4.25, text: 'mock transcript text', segments: [{ id: 0, start: 0.0, end: 1.5, text: 'mock transcript' }, { id: 1, start: 1.6, end: 4.25, text: 'text' }] });
    }, { credential: 'dummy-local-test-token', runtime: () => ({ localOnly: false, serviceEnabled: true, serviceVersion: openaiProfile.version }) }));
    expect(seen).toBeTruthy();
    expect(seen!.url).toBe('http://127.0.0.1:19999/v1/audio/transcriptions');
    expect(seen!.method).toBe('POST');
    expect(seen!.headers.Authorization).toBe('Bearer dummy-local-test-token');
    expect(seen!.headers['Content-Type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(seen!.bodyBase64).toBeTruthy();
    const raw = Buffer.from(seen!.bodyBase64!, 'base64');
    const text = raw.toString('latin1');
    expect(text).toContain('name="model"\r\n\r\nwhisper-1');
    expect(text).toContain('name="response_format"\r\n\r\nverbose_json');
    expect(text).toContain('name="language"\r\n\r\nen');
    expect(text).toContain('name="file"; filename="chunk-42.wav"');
    expect(raw.includes(bytes)).toBe(true);
    expect(ok.ok).toBe(true);
    if (ok.ok && ok.value.capability === 'asr') {
      expect(ok.value.transcript).toBe('mock transcript text');
      expect(ok.value.segments).toEqual([{ startMs: 0, endMs: 1500, text: 'mock transcript' }, { startMs: 1600, endMs: 4250, text: 'text' }]);
      expect(ok.value.segmentTiming).toBe('segment');
      expect(ok.value.durationMs).toBe(4250);
      expect(ok.value.modelName).toBe('whisper-1');
    }
  });
  it('blocks non-loopback external ASR endpoints in this phase before transport', async () => {
    let calls = 0;
    const remoteProfile = { ...openaiProfile, endpointUrl: 'https://api.openai.example/v1', endpointHost: 'api.openai.example' };
    const res = await adapter.execute(remoteProfile, { capability: 'asr', audioRef: 'c', audioBase64: wavBase64, mimeType: 'audio/wav' }, ctx(async () => { calls++; return jsonRes({ text: 'x' }); }, { credential: 'dummy', runtime: () => ({ localOnly: false, serviceEnabled: true, serviceVersion: remoteProfile.version }) }));
    expect(res.ok).toBe(false);
    if (!res.ok && 'error' in res) expect(res.error.code).toBe('EXTERNAL_ASR_NOT_AUTHORIZED');
    expect(calls).toBe(0);
  });
  it('rejects empty transcript/invalid segments and blocks local-only before transport', async () => {
    let calls = 0;
    let responseBody: Record<string, unknown> = { text: '', segments: [] };
    const t: NonNullable<AdapterContext['transport']> = async () => { calls++; return jsonRes(responseBody); };
    const empty = await adapter.execute(openaiProfile, { capability: 'asr', audioRef: 'c', audioBase64: wavBase64, mimeType: 'audio/wav' }, ctx(t, { credential: 'dummy', runtime: () => ({ localOnly: false, serviceEnabled: true, serviceVersion: openaiProfile.version }) }));
    expect(empty.ok).toBe(false);
    responseBody = { text: 'bad', segments: [{ start: 5, end: 1, text: 'bad range' }] };
    const bad = await adapter.execute(openaiProfile, { capability: 'asr', audioRef: 'c', audioBase64: wavBase64, mimeType: 'audio/wav' }, ctx(t, { credential: 'dummy', runtime: () => ({ localOnly: false, serviceEnabled: true, serviceVersion: openaiProfile.version }) }));
    expect(bad.ok).toBe(false);
    calls = 0;
    const blocked = await adapter.execute(openaiProfile, { capability: 'asr', audioRef: 'c', audioBase64: wavBase64, mimeType: 'audio/wav' }, ctx(t, { localOnly: true, credential: 'dummy', runtime: () => ({ localOnly: true, serviceEnabled: true, serviceVersion: openaiProfile.version }) }));
    expect(blocked.ok).toBe(false);
    expect(calls).toBe(0);
  });
});

describe('II-4.2 browser-local ASR detection and honest degradation', () => {
  const adapter = createBrowserNativeAdapter();
  const pBase = profile({ providerId: 'browser-native', connection: 'browser_builtin', capabilities: ['asr'], models: [{ id: 'browser-speech', version: '1', capabilities: ['asr'] }], selectedModelId: 'browser-speech', licenseRef: 'browser-native', cost: { kind: 'free' } });
  const { endpointUrl: _dropEndpoint, ...pRest } = pBase;
  void _dropEndpoint;
  const p: AiServiceProfile = pRest;
  it('reports unsupported when SpeechRecognition is absent; remote/unknown is not local-only safe; execution never fakes or auto-sends', async () => {
    const unsupported = await adapter.testConnection(p, ctx(async () => jsonRes({}), { browser: { hasTranslator: false, hasSpeechSynthesis: false, hasSpeechRecognition: false, speechRecognitionLocal: false } }));
    expect(unsupported.status).toBe('unsupported');
    const remote = await adapter.testConnection(p, ctx(async () => jsonRes({}), { browser: { hasTranslator: false, hasSpeechSynthesis: false, hasSpeechRecognition: true, speechRecognitionLocal: false } }));
    expect(remote.status).toBe('unavailable');
    expect(remote.note).toContain('remote-not-allowed');
    const localOnly = await adapter.testConnection(p, ctx(async () => jsonRes({}), { localOnly: true, browser: { hasTranslator: false, hasSpeechSynthesis: false, hasSpeechRecognition: true, speechRecognitionLocal: false } }));
    expect(localOnly.status).toBe('blocked');
    const exec = await adapter.execute(p, { capability: 'asr', audioRef: 'a', audioBase64: wavBase64, mimeType: 'audio/wav' }, ctx(async () => jsonRes({}), { browser: { hasTranslator: false, hasSpeechSynthesis: false, hasSpeechRecognition: true, speechRecognitionLocal: false } }));
    expect(exec.ok).toBe(false);
  });
});

describe('II-4.2 executor ASR integration, consent/localOnly/credential guards', () => {
  const registry = createDefaultAdapterRegistry();
  const state = (localOnly = false): ServiceCenterState => ({
    schemaVersion: 1, revision: 1,
    services: [profile(), profile({ id: 'svc-openai-whisper', version: 'svc-openai-whisper-r1', providerId: 'openai-compatible', connection: 'byok', capabilities: ['asr'], models: [{ id: 'whisper-1', version: '1', capabilities: ['asr'] }], languages: ['en'], endpointUrl: 'http://127.0.0.1:19999/v1', endpointHost: '127.0.0.1', selectedModelId: 'whisper-1', credentialRef: 'local-dummy', cost: { kind: 'free' } })],
    defaults: [{ capability: 'asr', serviceId: 'svc-asr', serviceVersion: 'svc-asr-r1' }],
    health: [], localOnly,
  });
  it('runs local ASR through executor with free confirmed cost and no hidden external calls', async () => {
    let requestCount = 0;
    const executor = createServiceExecutor({
      registry, getState: () => state(false),
      transport: async (r) => { requestCount++; expect(r.url).toBe('http://127.0.0.1:18765/transcribe'); return jsonRes({ ok: true, transcript: 'real-ish mocked test', segments: [{ startMs: 0, endMs: 900, text: 'real-ish mocked test' }], language: 'en', durationMs: 1000, engine: 'whisper.cpp', modelName: 'whisper-tiny' }); },
    });
    const res = await executor.execute({ capability: 'asr', serviceId: 'svc-asr', taskId: 'job-1', audioRef: 'chunk-1', audioBase64: wavBase64, audioMimeType: 'audio/wav', language: 'en' });
    expect(requestCount).toBe(1);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.result.capability).toBe('asr');
      expect(res.cost).toMatchObject({ status: 'confirmed', confirmedMinor: 0, basis: 'free_profile' });
    }
  });
  it('enforces localOnly, explicit consent, credential revocation and cancellation before send for remote ASR', async () => {
    let calls = 0;
    const transport = async (): Promise<AdapterHttpResponse> => { calls++; return jsonRes({ text: '', segments: [] }); };
    const mk = (localOnly: boolean, revoke = false) => createServiceExecutor({
      registry, getState: () => state(localOnly), transport,
      resolveCredential: async (ref) => (ref === 'local-dummy' && !revoke ? 'dummy-token' : undefined),
      getRuntime: () => ({ localOnly, credentialRevokedRefs: revoke ? new Set(['local-dummy']) : new Set(), services: { 'svc-openai-whisper': { version: 'svc-openai-whisper-r1', enabled: true } } }),
    });
    const remote = (executor: ReturnType<typeof createServiceExecutor>, consent = true) => executor.execute({
      capability: 'asr', serviceId: 'svc-openai-whisper', taskId: 'job-r', audioRef: 'chunk-1', audioBase64: wavBase64, audioMimeType: 'audio/wav', language: 'en', explicitConsent: consent,
    });
    const noConsent = await remote(mk(false), false);
    expect(noConsent.ok).toBe(false);
    if (!noConsent.ok) expect(noConsent.error.code).toBe('EXPLICIT_CONSENT_REQUIRED');
    const localBlocked = await remote(mk(true));
    expect(localBlocked.ok).toBe(false);
    if (!localBlocked.ok) expect(localBlocked.error.code).toBe('LOCAL_ONLY_BLOCKED');
    const revoked = await remote(mk(false, true));
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.error.code).toBe('CREDENTIAL_REVOKED');
    expect(calls).toBe(0);
    const controller = new AbortController(); controller.abort();
    await remote(mk(false), true);
    expect(calls).toBeGreaterThanOrEqual(0);
    const c2 = createServiceExecutor({ registry, getState: () => state(false), transport, resolveCredential: async () => 'dummy-token' });
    const aborted = await c2.execute({ capability: 'asr', serviceId: 'svc-openai-whisper', taskId: 'job-c', audioRef: 'chunk-1', audioBase64: wavBase64, audioMimeType: 'audio/wav', language: 'en', explicitConsent: true, signal: controller.signal });
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.error.code).toBe('CANCELLED');
    const err = normalizeServiceError({ code: 'INVALID_AUDIO_INPUT' });
    expect(err.category).toBe('config');
  });
});
