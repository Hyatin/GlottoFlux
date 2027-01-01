import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  buildTranslationSourceSegments, createDefaultAdapterRegistry, createLocalTranslationServiceAdapter,
  createServiceExecutor, planTranslationTask,
} from '@glottoflux/application';
import type {
  AdapterContext, AdapterHttpRequest, AdapterHttpResponse, AiServiceProfile, ServiceCenterState,
  TranslationBatch, TranslationServiceBinding, TranslationTask,
} from '@glottoflux/contracts';
import { executeTranslationBatch, type TranslationBatchOutcome } from '../apps/web/src/translation-runner.ts';

let server: ChildProcess | undefined;
let baseUrl = '';

beforeAll(async () => {
  server = spawn(process.execPath, ['scripts/translation-mock-server.mjs', '--port', '0'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MOCK_SERVER_START_TIMEOUT')), 10_000);
    let buf = '';
    server!.stdout!.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/READY port=(\d+)/);
      if (m) { clearTimeout(timer); resolve(`http://127.0.0.1:${m[1]}`); }
    });
    server!.stderr!.on('data', (chunk: Buffer) => { buf += chunk.toString('utf8'); });
    server!.on('exit', (code) => { clearTimeout(timer); reject(new Error('MOCK_SERVER_EXIT_' + code + ' ' + buf)); });
  });
});
afterAll(async () => {
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { try { server?.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 1000);
      server!.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }
});

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): AdapterHttpResponse {
  return { status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) };
}
function localProfile(over: Partial<AiServiceProfile> = {}): AiServiceProfile {
  return {
    schemaVersion: 1, id: 'svc-tr-local', version: 'svc-tr-local-r1', revision: 1,
    providerId: 'glottoflux-local-translation', instanceName: 'Local translation mock', connection: 'local',
    capabilities: ['translation'],
    models: [{ id: 'mock-mt', version: '1', capabilities: ['translation'], languages: ['zh', 'en'] }],
    languages: ['zh', 'en'], cost: { kind: 'free' }, limits: { maxInputBytes: 1_000_000 },
    endpointUrl: `${baseUrl}/s/ok`, enabled: true, selectedModelId: 'mock-mt',
    licenseRef: 'project-local-mock', timeoutMs: 5000, maxRetries: 0, ...over,
  };
}
function chatProfile(over: Partial<AiServiceProfile> = {}): AiServiceProfile {
  return {
    schemaVersion: 1, id: 'svc-tr-chat', version: 'svc-tr-chat-r1', revision: 1,
    providerId: 'custom-endpoint', instanceName: 'Loopback chat mock', connection: 'byok',
    capabilities: ['translation'],
    models: [{ id: 'mock-mt', version: '1', capabilities: ['translation'], languages: ['zh', 'en'] }],
    languages: ['zh', 'en'], cost: { kind: 'free' }, limits: { maxInputBytes: 1_000_000 },
    endpointUrl: `${baseUrl}/s/ok/v1/chat/completions`, endpointHost: '127.0.0.1',
    credentialRef: 'ref-mock-tr', enabled: true, selectedModelId: 'mock-mt',
    licenseRef: 'project-local-mock', timeoutMs: 5000, maxRetries: 0, ...over,
  };
}
function stateFor(profile: AiServiceProfile, localOnly = false): ServiceCenterState {
  return {
    schemaVersion: 1, revision: 1, services: [profile],
    defaults: [{ capability: 'translation', serviceId: profile.id, serviceVersion: profile.version }],
    health: [], localOnly,
  };
}
function fetchTransport(): NonNullable<AdapterContext['transport']> {
  return async (req: AdapterHttpRequest) => {
    const res = await fetch(req.url, {
      method: req.method, headers: req.headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => { headers[k] = v; });
    return { status: res.status, headers, body: await res.text() };
  };
}
function makeExecutor(profile: AiServiceProfile, opts: Readonly<{ localOnly?: boolean; credential?: string; revoked?: boolean }> = {}) {
  return createServiceExecutor({
    registry: createDefaultAdapterRegistry(),
    getState: () => stateFor(profile, opts.localOnly === true),
    transport: fetchTransport(),
    ...(profile.credentialRef ? { resolveCredential: async (ref: string) => (ref === profile.credentialRef && !opts.revoked ? opts.credential ?? 'dummy-local-token' : undefined) } : {}),
    getRuntime: () => ({
      localOnly: opts.localOnly === true,
      credentialRevokedRefs: opts.revoked && profile.credentialRef ? new Set([profile.credentialRef]) : new Set(),
      services: { [profile.id]: { version: profile.version, enabled: true } },
    }),
  });
}
function serviceBinding(profile: AiServiceProfile, over: Partial<TranslationServiceBinding> = {}): TranslationServiceBinding {
  return {
    serviceId: profile.id, serviceVersion: profile.version, providerId: profile.providerId,
    connection: profile.connection, environment: 'user_local_service',
    modelId: 'mock-mt', modelVersion: '1', paramsVersion: 'p1', promptVersion: 'prompt-1',
    cost: profile.cost, protocol: 'structured', ...over,
  };
}
function planBatch(profile: AiServiceProfile, text: string, opts: Readonly<{ mode?: 'structured' | 'plain'; binding?: Partial<TranslationServiceBinding> }> = {}) {
  const source = buildTranslationSourceSegments({ bookId: 'book-tr', sourceKind: 'original_text', revision: 1, language: 'zh', chapters: [{ id: 'c0', index: 0, text }] });
  const service = serviceBinding(profile, { ...(opts.mode ? { protocol: opts.mode } : {}), ...opts.binding });
  const planned = planTranslationTask({
    id: 'task-tr', bookId: 'book-tr', documentId: 'doc-tr', sourceKind: 'original_text',
    sourceSegments: source, selection: { kind: 'whole_book' }, service,
    sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 1000,
    policy: { chapterBoundary: 'soft', maxSegmentsPerBatch: 20 },
  });
  if (!planned.ok) throw new Error('PLAN_FAILED ' + planned.error.code);
  return { task: planned.value, source };
}
function firstBatch(task: TranslationTask): TranslationBatch {
  const b = task.batches.find((x) => x.state === 'pending');
  if (!b) throw new Error('NO_PENDING_BATCH');
  return b;
}

describe('Phase II-5.4 local translation adapter protocol', () => {
  const adapter = createLocalTranslationServiceAdapter();
  const ctx = (transport: NonNullable<AdapterContext['transport']>, over: Partial<AdapterContext> = {}): AdapterContext => ({
    nowMs: () => 1000, transport, localOnly: false, taskId: 't1', explicitConsent: true, ...over,
  });
  it('validates loopback-only config, probes real /health protocol, rejects non-loopback endpoints and wrong capability', async () => {
    expect(adapter.validateConfig(localProfile()).ok).toBe(true);
    expect(adapter.validateConfig(localProfile({ endpointUrl: 'https://example.invalid' })).ok).toBe(false);
    const conn = await adapter.testConnection(localProfile(), ctx(fetchTransport()));
    expect(conn.status).toBe('available');
    const bad = await adapter.execute(localProfile(), { capability: 'asr', audioRef: 'a', audioBase64: 'AA==' }, ctx(fetchTransport()));
    expect(bad.ok).toBe(false);
  });
  it('structured protocol sends stable segment ids and parses segments/usage/requestId', async () => {
    let seen = '';
    const ok = await adapter.execute(localProfile(), {
      capability: 'translation', text: '甲。乙。', sourceLanguage: 'zh', targetLanguage: 'en', mode: 'structured',
      segments: [{ id: 's1', text: '甲。' }, { id: 's2', text: '乙。', context: 'preceding' }],
    }, ctx(async (r) => { seen = r.body ?? ''; return jsonRes({ ok: true, segments: [{ id: 's2', text: '[MOCK] B' }, { id: 's1', text: '[MOCK] A' }], usage: { characters: 4, requests: 1 }, requestId: 'rq-1' }); }));
    expect(JSON.parse(seen).segments.map((s: { id: string }) => s.id)).toEqual(['s1', 's2']);
    expect(ok.ok).toBe(true);
    if (ok.ok && ok.value.capability === 'translation') {
      expect(ok.value.segments).toEqual([{ id: 's2', text: '[MOCK] B' }, { id: 's1', text: '[MOCK] A' }]);
      expect(ok.value.requestId).toBe('rq-1');
      expect(ok.value.usage?.characters).toBe(4);
    }
  });
  it('plain protocol accepts text/translation/translatedText and rejects empty/malformed responses', async () => {
    const input = { capability: 'translation' as const, text: '甲。', sourceLanguage: 'zh', targetLanguage: 'en', mode: 'plain' as const };
    for (const body of [{ text: 'Hello' }, { translation: 'Hello' }, { translatedText: 'Hello' }]) {
      const ok = await adapter.execute(localProfile(), input, ctx(async () => jsonRes(body)));
      expect(ok.ok).toBe(true);
    }
    const empty = await adapter.execute(localProfile(), input, ctx(async () => jsonRes({ text: ' ' })));
    expect(empty.ok).toBe(false);
    const noSegments = await adapter.execute(localProfile(), { ...input, mode: 'structured' }, ctx(async () => jsonRes({ ok: true })));
    expect(noSegments.ok).toBe(false);
    const badRow = await adapter.execute(localProfile(), { ...input, mode: 'structured' }, ctx(async () => jsonRes({ ok: true, segments: [{ id: 1, text: 'x' }] })));
    expect(badRow.ok).toBe(false);
  });
  it('rejects HTML, malformed JSON and HTTP 200 business failure through real loopback mock paths', async () => {
    const task = planBatch(localProfile(), '第一句。').task;
    const batch = firstBatch(task);
    for (const [scenario, expectedCode] of [['html', 'INVALID_CONTENT_TYPE'], ['invalid_json', 'INVALID_PROTOCOL'], ['business_failure_200', 'PROVIDER_ERROR']] as const) {
      const p = localProfile({ endpointUrl: `${baseUrl}/s/${scenario}` });
      const t = { ...task, service: { ...task.service, serviceId: p.id } };
      const outcome = await executeTranslationBatch(t, batch, { executor: makeExecutor(p) });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.code).toBe(expectedCode);
    }
  });
});

describe('Phase II-5.4 batch protocol matrix against isolated loopback mock', () => {
  const local = localProfile();
  const taskFor = (text?: string) => planBatch(local, text ?? '第一句话。第二句话。第三句话。').task;
  const run = async (scenario: string, text?: string): Promise<{ task: TranslationTask; batch: TranslationBatch; outcome: TranslationBatchOutcome }> => {
    const p = localProfile({ endpointUrl: `${baseUrl}/s/${scenario}` });
    const task = taskFor(text);
    const batch = firstBatch(task);
    const outcome = await executeTranslationBatch({ ...task, service: { ...task.service, providerId: p.providerId, connection: p.connection } }, batch, { executor: makeExecutor(p) });
    return { task, batch, outcome };
  };
  it('structured out-of-order responses remap by stable id and identical translations are allowed', async () => {
    const { batch, outcome } = await run('out_of_order');
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.translations.map((t) => t.segmentId)).toEqual(batch.segmentIds);
      expect(outcome.translations.every((t) => t.text.includes('[MOCK'))).toBe(true);
    }
    const same = await run('same_translation');
    expect(same.outcome.ok).toBe(true);
    if (same.outcome.ok) {
      expect(new Set(same.outcome.translations.map((t) => t.text)).size).toBe(1);
      expect(same.outcome.translations.length).toBe(same.batch.segmentIds.length);
    }
  });
  it('validates missing/duplicate/unknown/blank/refusal/explanation/wrong-language/truncated/abnormal-length responses', async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['missing', 'TRANSLATION_MISSING_SEGMENTS'],
      ['duplicate_id', 'TRANSLATION_DUPLICATE_SEGMENT_IDS'],
      ['unknown_id', 'TRANSLATION_UNKNOWN_SEGMENT_IDS'],
      ['blank', 'TRANSLATION_EMPTY_TRANSLATION'],
      ['refusal', 'TRANSLATION_PROVIDER_REFUSAL'],
      ['explanation', 'TRANSLATION_UNEXPECTED_EXPLANATION'],
      ['wrong_language', 'TRANSLATION_WRONG_LANGUAGE'],
      ['truncated', 'TRANSLATION_TRUNCATED_TRANSLATION'],
      ['abnormal_length', 'TRANSLATION_ABNORMAL_LENGTH'],
    ];
    for (const [scenario, code] of cases) {
      const { outcome } = await run(scenario);
      expect(outcome.ok, scenario).toBe(false);
      if (!outcome.ok) {
        expect(outcome.code, scenario).toBe(code);
        expect(outcome.retryable, scenario).toBe(false);
      }
    }
  });
  it('plain mode uses one segment per request and returns validated target text', async () => {
    const { batch } = await run('ok');
    expect(batch.mode).toBe('structured');
    const p = localProfile({ customParams: { protocol: 'plain' } });
    const planned = planBatch(p, '第一句。第二句。', { mode: 'plain' });
    expect(planned.task.batches.length).toBe(2);
    expect(planned.task.batches.every((b) => b.mode === 'plain' && b.segmentIds.length === 1)).toBe(true);
    const plainBatch = firstBatch(planned.task);
    const plainOutcome = await executeTranslationBatch(planned.task, plainBatch, { executor: makeExecutor(p) });
    expect(plainOutcome.ok).toBe(true);
    if (plainOutcome.ok) expect(plainOutcome.translations[0]!.segmentId).toBe(plainBatch.segmentIds[0]);
  });
  it('maps 429 Retry-After, timeout, interruption and HTTP 5xx to explicit retryable waiting outcomes', async () => {
    const limited = await run('rate_limit');
    expect(limited.outcome.ok).toBe(false);
    if (!limited.outcome.ok) { expect(limited.outcome.wait).toBe('external'); expect(limited.outcome.retryable).toBe(true); }
    const slowProfile = localProfile({ endpointUrl: `${baseUrl}/s/timeout`, timeoutMs: 1000, maxRetries: 0 });
    const slowTask = planBatch(slowProfile, '第一句。').task;
    const slowOutcome = await executeTranslationBatch(slowTask, firstBatch(slowTask), { executor: makeExecutor(slowProfile) });
    expect(slowOutcome.ok).toBe(false);
    if (!slowOutcome.ok) { expect(slowOutcome.code).toBe('TIMEOUT'); expect(slowOutcome.wait).toBe('external'); }
    const interrupted = await run('interrupt');
    expect(interrupted.outcome.ok).toBe(false);
    if (!interrupted.outcome.ok) { expect(interrupted.outcome.wait).toBe('external'); expect(interrupted.outcome.retryable).toBe(true); }
    const serverErr = await run('http_500');
    expect(serverErr.outcome.ok).toBe(false);
    if (!serverErr.outcome.ok) expect(serverErr.outcome.wait).toBe('external');
  });
  it('rate_limit_once succeeds after one 429 when retries enabled and Retry-After honored', async () => {
    await fetch(`${baseUrl}/__reset`, { method: 'POST', body: JSON.stringify({ scenario: 'ok' }) });
    await fetch(`${baseUrl}/__control`, { method: 'POST', body: JSON.stringify({ scenario: 'ok', retryAfterSeconds: 0 }) });
    const p = localProfile({ endpointUrl: `${baseUrl}/s/rate_limit_once`, maxRetries: 1, timeoutMs: 3000 });
    const task = planBatch(p, '第一句。').task;
    const outcome = await executeTranslationBatch(task, firstBatch(task), { executor: makeExecutor(p) });
    expect(outcome.ok).toBe(true);
  });
  it('scenario can be selected via mock-only customParams without changing protocol', async () => {
    const p = localProfile({ customParams: { scenario: 'out_of_order' } });
    const task = planBatch(p, '第一句。第二句。').task;
    const outcome = await executeTranslationBatch(task, firstBatch(task), { executor: makeExecutor(p) });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.translations.map((t) => t.segmentId)).toEqual(firstBatch(task).segmentIds);
  });
});

describe('Phase II-5.4 chat-like structured protocol, consent/localOnly/key revocation', () => {
  const ctxProfile = (scenario: string): AiServiceProfile => chatProfile({ endpointUrl: `${baseUrl}/s/${scenario}/v1/chat/completions` });
  const buildTask = (p: AiServiceProfile) => planBatch(p, '第一句。第二句。').task;
  it('parses strict JSON segments from OpenAI-compatible chat content and keeps order by id', async () => {
    const p = ctxProfile('out_of_order');
    const task = buildTask(p);
    const outcome = await executeTranslationBatch(task, firstBatch(task), {
      executor: makeExecutor(p, { credential: 'dummy-local-token' }), explicitConsent: true,
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.translations.map((t) => t.segmentId)).toEqual(firstBatch(task).segmentIds);
  });
  it('maps chat 401/409/invalid JSON/refusal and enforces consent/localOnly/credential revocation/public scope before any send', async () => {
    const p = ctxProfile('chat_401');
    const task = buildTask(p);
    const batch = firstBatch(task);
    const noConsent = await executeTranslationBatch(task, batch, { executor: makeExecutor(p, { credential: 'dummy-local-token' }), explicitConsent: false });
    expect(noConsent.ok).toBe(false);
    if (!noConsent.ok) { expect(noConsent.code).toBe('EXPLICIT_CONSENT_REQUIRED'); expect(noConsent.wait).toBe('authorization'); }
    const localOnly = await executeTranslationBatch(task, batch, { executor: makeExecutor(p, { credential: 'dummy-local-token', localOnly: true }), explicitConsent: true });
    expect(localOnly.ok).toBe(false);
    if (!localOnly.ok) { expect(localOnly.code).toBe('LOCAL_ONLY_BLOCKED'); expect(localOnly.wait).toBe('authorization'); }
    const revoked = await executeTranslationBatch(task, batch, { executor: makeExecutor(p, { credential: 'dummy-local-token', revoked: true }), explicitConsent: true });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) { expect(revoked.code).toBe('CREDENTIAL_REVOKED'); expect(revoked.wait).toBe('authorization'); }
    const ok401 = await executeTranslationBatch(task, batch, { executor: makeExecutor(p, { credential: 'dummy-local-token' }), explicitConsent: true });
    expect(ok401.ok).toBe(false);
    if (!ok401.ok) expect(ok401.wait).toBe('authorization');
    const conflict = await executeTranslationBatch(buildTask(ctxProfile('chat_409')), firstBatch(buildTask(ctxProfile('chat_409'))), { executor: makeExecutor(ctxProfile('chat_409'), { credential: 'dummy-local-token' }), explicitConsent: true });
    expect(conflict.ok).toBe(false);
    const badJson = await executeTranslationBatch(buildTask(ctxProfile('chat_invalid_json')), firstBatch(buildTask(ctxProfile('chat_invalid_json'))), { executor: makeExecutor(ctxProfile('chat_invalid_json'), { credential: 'dummy-local-token' }), explicitConsent: true });
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) { expect(badJson.retryable).toBe(false); expect(badJson.wait).toBeUndefined(); }
    const refusal = await executeTranslationBatch(buildTask(ctxProfile('chat_refusal')), firstBatch(buildTask(ctxProfile('chat_refusal'))), { executor: makeExecutor(ctxProfile('chat_refusal'), { credential: 'dummy-local-token' }), explicitConsent: true });
    expect(refusal.ok).toBe(false);
    if (!refusal.ok) expect(refusal.code).toBe('TRANSLATION_PROVIDER_REFUSAL');
  });
  it('blocks non-loopback chat endpoints for the local translation mock protocol path (no external send)', async () => {
    const p = localProfile({ endpointUrl: 'https://api.example.invalid' });
    const task = planBatch(p, '第一句。').task;
    const outcome = await executeTranslationBatch(task, firstBatch(task), { executor: makeExecutor(p), explicitConsent: true });
    expect(outcome.ok).toBe(false);
  });
});
