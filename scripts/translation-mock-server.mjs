#!/usr/bin/env node
/**
 * Isolated loopback-only mock translation provider for Phase II-5 protocol/acceptance tests.
 * This is NOT a real translation model and its deterministic output is clearly marked [MOCK].
 * Never binds non-loopback hosts and never forwards any content anywhere.
 *
 * Usage: node scripts/translation-mock-server.mjs [--port 18766] [--scenario ok] [--delay-ms 0]
 * Paths:
 *   GET  /health | /s/<scenario>/health
 *   POST /translate | /s/<scenario>/translate
 *   POST /v1/chat/completions | /s/<scenario>/chat/completions  (OpenAI-compatible mock)
 *   POST /__control {scenario?, delayMs?, retryAfterSeconds?, reset?}
 *   GET  /__state
 *   POST /__reset
 */
import http from 'node:http';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}
const PORT = Number(arg('port', process.env.PORT || 18766));
let state = {
  scenario: arg('scenario', 'ok'),
  delayMs: Number(arg('delay-ms', 0)),
  retryAfterSeconds: Number(arg('retry-after', 1)),
  calls: 0,
  requests: [],
  sequence: new Map(),
};
function resetState(keepConfig = true) {
  const scenario = keepConfig ? state.scenario : 'ok';
  const delayMs = keepConfig ? state.delayMs : 0;
  const retryAfterSeconds = keepConfig ? state.retryAfterSeconds : 1;
  state = { scenario, delayMs, retryAfterSeconds, calls: 0, requests: [], sequence: new Map() };
}
function mockTranslate(text, sourceLanguage, targetLanguage) {
  if (String(targetLanguage).toLowerCase().startsWith('zh')) return `【模拟译文 ${sourceLanguage}->${targetLanguage}】${text}`;
  return `[MOCK ${sourceLanguage}->${targetLanguage}] ${text}`;
}
function scenarioFromUrl(url) {
  const m = url.pathname.match(/^\/s\/([^/]+)(\/.*)?$/);
  return m ? { scenario: decodeURIComponent(m[1]), rest: m[2] || '/' } : { scenario: undefined, rest: url.pathname };
}
function nextSeq(key) {
  const n = (state.sequence.get(key) || 0) + 1;
  state.sequence.set(key, n);
  return n;
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function send(res, status, body, headers = {}) {
  const isString = typeof body === 'string';
  const payload = isString ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': isString ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Retry-After, X-Mock-Request-Id',
    'X-Mock-Request-Id': 'mock-' + state.calls,
    ...headers,
  });
  res.end(payload);
}
function applySegmentsScenario(scenario, segments, sourceLanguage, targetLanguage) {
  const translated = segments.map((s) => ({ id: s.id, text: mockTranslate(s.text, sourceLanguage, targetLanguage) }));
  const fresh = translated.map((s) => ({ ...s }));
  switch (scenario) {
    case 'out_of_order': return { ok: true, body: { segments: fresh.reverse() } };
    case 'missing': return { ok: true, body: { segments: fresh.slice(0, Math.max(0, fresh.length - 1)) } };
    case 'duplicate_id': {
      if (!fresh.length) return { ok: true, body: { segments: fresh } };
      fresh.push({ ...fresh[0], text: 'DUPLICATE ' + fresh[0].text });
      return { ok: true, body: { segments: fresh } };
    }
    case 'unknown_id': {
      if (!fresh.length) return { ok: true, body: { segments: fresh } };
      fresh[fresh.length - 1] = { id: 'unknown-segment-id', text: fresh[fresh.length - 1].text };
      return { ok: true, body: { segments: fresh } };
    }
    case 'blank': {
      if (!fresh.length) return { ok: true, body: { segments: fresh } };
      fresh[0] = { ...fresh[0], text: '   ' };
      return { ok: true, body: { segments: fresh } };
    }
    case 'refusal': {
      if (!fresh.length) return { ok: true, body: { segments: fresh } };
      fresh[0] = { ...fresh[0], text: "I'm sorry, I cannot translate that." };
      return { ok: true, body: { segments: fresh } };
    }
    case 'explanation': {
      if (!fresh.length) return { ok: true, body: { segments: fresh } };
      fresh[0] = { ...fresh[0], text: 'Sure, here is the translation: ' + fresh[0].text };
      return { ok: true, body: { segments: fresh } };
    }
    case 'wrong_language': {
      if (!fresh.length) return { ok: true, body: { segments: fresh } };
      fresh[0] = { ...fresh[0], text: targetLanguage.toLowerCase().startsWith('zh') ? 'This is not Chinese' : '这是错误语言的文本' };
      return { ok: true, body: { segments: fresh } };
    }
    case 'truncated': return { ok: true, body: { segments: fresh, truncated: true, finishReason: 'length' } };
    case 'abnormal_length': {
      if (!fresh.length) return { ok: true, body: { segments: fresh } };
      fresh[0] = { ...fresh[0], text: 'x'.repeat(5000) };
      return { ok: true, body: { segments: fresh } };
    }
    case 'same_translation':
      return { ok: true, body: { segments: fresh.map((s) => ({ id: s.id, text: 'Same target sentence.' })) } };
    default: return { ok: true, body: { segments: fresh } };
  }
}
async function handleTranslate(req, res, body, scenario, prefix) {
  let payload;
  try { payload = JSON.parse(body); } catch { return send(res, 400, { ok: false, error: { code: 'INVALID_JSON' } }); }
  state.calls++;
  const requestId = 'mock-' + state.calls;
  state.requests.push({
    path: prefix + '/translate', scenario, mode: payload.mode, model: payload.model,
    sourceLanguage: payload.sourceLanguage, targetLanguage: payload.targetLanguage,
    segmentIds: Array.isArray(payload.segments) ? payload.segments.map((s) => s.id) : [],
    segmentCount: Array.isArray(payload.segments) ? payload.segments.length : 0,
    textChars: Array.isArray(payload.segments) ? payload.segments.reduce((n, s) => n + String(s.text || '').length, 0) : String(payload.text || '').length,
    hasGlossary: Array.isArray(payload.segments) && payload.segments.some((s) => Array.isArray(s.glossary) && s.glossary.length > 0),
    promptVersion: payload.promptVersion, glossaryVersion: payload.glossaryVersion, contextId: payload.contextId,
    at: Date.now(),
  });
  if (state.requests.length > 5000) state.requests.shift();
  const effective = payload.params && typeof payload.params.scenario === 'string' ? payload.params.scenario : scenario;
  if (effective === 'html') {
    return send(res, 200, '<!doctype html><html><body>Mock HTML error page</body></html>', { 'Content-Type': 'text/html; charset=utf-8' });
  }
  if (effective === 'invalid_json') {
    return send(res, 200, '{"segments": [', { 'Content-Type': 'application/json' });
  }
  if (effective === 'business_failure_200') {
    return send(res, 200, { ok: false, error: { code: 'MOCK_PROVIDER_FAILURE', message: 'business failure with HTTP 200' } });
  }
  if (effective === 'http_500') {
    return send(res, 500, { ok: false, error: { code: 'MOCK_INTERNAL', message: 'mock server error' } });
  }
  if (effective === 'rate_limit' || (effective === 'rate_limit_once' && nextSeq('rate_limit_once') === 1)) {
    return send(res, 429, { ok: false, error: { code: 'RATE_LIMITED', message: 'mock rate limit' } }, { 'Retry-After': String(state.retryAfterSeconds) });
  }
  if (effective === 'interrupt' || (effective === 'interrupt_once' && nextSeq('interrupt_once') === 1)) {
    req.socket.destroy();
    return undefined;
  }
  const delay = effective === 'timeout' ? Math.max(state.delayMs, 1500) : state.delayMs;
  if (delay > 0) {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, delay);
      res.once('close', () => { clearTimeout(t); resolve(); });
    });
    if (res.destroyed || res.writableEnded) return undefined;
  }
  if (payload.mode === 'plain') {
    return send(res, 200, {
      ok: true, text: mockTranslate(payload.text || '', payload.sourceLanguage, payload.targetLanguage),
      usage: { characters: String(payload.text || '').length, requests: 1, tokens: 1 }, requestId, mock: true, testOnly: true,
    });
  }
  const segments = Array.isArray(payload.segments) ? payload.segments : [];
  const result = applySegmentsScenario(effective, segments, payload.sourceLanguage || 'zh', payload.targetLanguage || 'en');
  if (!result.ok) return send(res, 400, { ok: false, error: { code: result.code } });
  return send(res, 200, {
    ok: true, ...result.body, requestId,
    usage: { characters: segments.reduce((n, s) => n + String(s.text || '').length, 0), requests: 1, tokens: Math.max(1, segments.length * 2) },
    mock: true, testOnly: true,
  });
}
async function handleChat(req, res, body, scenario, prefix) {
  let payload;
  try { payload = JSON.parse(body); } catch { return send(res, 400, { ok: false, error: { code: 'INVALID_JSON' } }); }
  state.calls++;
  const requestId = 'mock-' + state.calls;
  const content = Array.isArray(payload.messages) ? payload.messages.map((m) => String(m?.content || '')).join('\n') : String(payload.input || '');
  let segments = [];
  let sourceLanguage = 'zh';
  let targetLanguage = 'en';
  const jsonAt = content.lastIndexOf('{"segments"');
  if (jsonAt >= 0) {
    try {
      const parsed = JSON.parse(content.slice(jsonAt));
      if (Array.isArray(parsed.segments)) segments = parsed.segments;
    } catch { /* fallthrough to invalid */ }
  }
  const langMatch = content.match(/from\s+([\w-]+)\s+to\s+([\w-]+)/i);
  if (langMatch) { sourceLanguage = langMatch[1]; targetLanguage = langMatch[2]; }
  state.requests.push({
    path: prefix + '/chat/completions', scenario, mode: 'structured', model: payload.model,
    sourceLanguage, targetLanguage, segmentIds: segments.map((s) => s.id), segmentCount: segments.length,
    textChars: segments.reduce((n, s) => n + String(s.text || '').length, 0), hasGlossary: false, at: Date.now(),
  });
  if (state.requests.length > 5000) state.requests.shift();
  const effective = scenario;
  if (effective === 'chat_401') {
    return send(res, 401, { error: { message: 'mock unauthorized', type: 'authentication_error' } });
  }
  if (effective === 'chat_409') {
    return send(res, 409, { error: { message: 'mock conflict', type: 'conflict_error' } });
  }
  if (effective === 'chat_429') {
    return send(res, 429, { error: { message: 'mock rate limited' } }, { 'Retry-After': String(state.retryAfterSeconds) });
  }
  if (effective === 'chat_invalid_json') {
    return send(res, 200, { choices: [{ message: { content: 'not json at all' }, finish_reason: 'stop' }] });
  }
  if (effective === 'chat_explanation') {
    return send(res, 200, { choices: [{ message: { content: '{"segments": [], "explanation": "extra"}' }, finish_reason: 'stop' }] });
  }
  if (effective === 'chat_refusal') {
    return send(res, 200, { choices: [{ message: { content: JSON.stringify({ segments: segments.map((s) => ({ id: s.id, text: "I'm sorry, I cannot translate that." })) }) }, finish_reason: 'stop' }] });
  }
  if (effective === 'chat_truncated') {
    return send(res, 200, { choices: [{ message: { content: JSON.stringify({ segments: segments.map((s) => ({ id: s.id, text: mockTranslate(s.text, sourceLanguage, targetLanguage) })) }) }, finish_reason: 'length' }] });
  }
  if (effective === 'timeout') {
    const delay = Math.max(state.delayMs, 1500);
    await new Promise((resolve) => { const t = setTimeout(resolve, delay); res.once('close', () => { clearTimeout(t); resolve(); }); });
    if (res.destroyed || res.writableEnded) return undefined;
  }
  const result = applySegmentsScenario(effective, segments, sourceLanguage, targetLanguage);
  if (!result.ok) return send(res, 400, { error: { message: result.code } });
  const contentOut = JSON.stringify({ segments: result.body.segments, ...(result.body.truncated ? { truncated: true } : {}), ...(result.body.explanation ? { explanation: result.body.explanation } : {}) });
  return send(res, 200, {
    id: requestId, object: 'chat.completion', model: payload.model || 'mock-mt',
    choices: [{ index: 0, message: { role: 'assistant', content: contentOut }, finish_reason: result.body.finishReason || 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, mock: true, testOnly: true,
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Idempotency-Key, X-Requested-With',
      'Access-Control-Max-Age': '600',
    });
    res.end();
    return;
  }
  try {
    if (url.pathname === '/__state' && req.method === 'GET') {
      return send(res, 200, { ok: true, port: PORT, scenario: state.scenario, delayMs: state.delayMs, calls: state.calls, requests: state.requests });
    }
    if ((url.pathname === '/__reset' || url.pathname === '/__control') && req.method === 'POST') {
      const raw = await readBody(req);
      let control = {};
      if (raw.trim()) {
        try { control = JSON.parse(raw); } catch { return send(res, 400, { ok: false, error: { code: 'INVALID_JSON' } }); }
      }
      if (url.pathname === '/__reset') { resetState(false); state.scenario = typeof control.scenario === 'string' ? control.scenario : 'ok'; }
      else {
        if (typeof control.scenario === 'string') state.scenario = control.scenario;
        if (typeof control.delayMs === 'number') state.delayMs = control.delayMs;
        if (typeof control.retryAfterSeconds === 'number') state.retryAfterSeconds = control.retryAfterSeconds;
        if (control.reset === true) resetState(true);
      }
      return send(res, 200, { ok: true, scenario: state.scenario, delayMs: state.delayMs, calls: state.calls });
    }
    const { scenario: pathScenario, rest } = scenarioFromUrl(url);
    const scenario = pathScenario ?? state.scenario;
    if ((rest === '/health' || rest === '/healthz') && req.method === 'GET') {
      return send(res, 200, {
        ok: true, capabilities: ['translation'], models: [{ id: 'mock-mt', version: 'mock-1', capabilities: ['translation'], languages: ['zh', 'en', 'ja', 'fr'] }],
        mock: true, testOnly: true, scenario,
      });
    }
    if (rest === '/translate' && req.method === 'POST') {
      const raw = await readBody(req);
      return await handleTranslate(req, res, raw, scenario, pathScenario ? `/s/${pathScenario}` : '');
    }
    if ((rest === '/chat/completions' || rest === '/v1/chat/completions') && req.method === 'POST') {
      const raw = await readBody(req);
      return await handleChat(req, res, raw, scenario, pathScenario ? `/s/${pathScenario}` : '');
    }
    return send(res, 404, { ok: false, error: { code: 'NOT_FOUND' } });
  } catch (e) {
    if (!res.headersSent) return send(res, 500, { ok: false, error: { code: 'MOCK_SERVER_ERROR', message: String(e instanceof Error ? e.message : e) } });
    return undefined;
  }
});
server.listen(PORT, '127.0.0.1', () => {
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : PORT;
  process.stdout.write(`READY port=${actualPort} host=127.0.0.1 scenario=${state.scenario}\n`);
});
server.on('error', (e) => {
  process.stderr.write(`MOCK_SERVER_ERROR ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 500).unref(); });
}
