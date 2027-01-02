import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { createServer } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { upstreamDeadline } from '../../src/proxy.js';
import { bearer, fakeClock } from '../helpers/fixtures.js';
import { makeHarness } from '../helpers/harness.js';

const primary = 'primary-SENTINEL-gemini-key';
const fallback = 'fallback-SENTINEL-gemini-key';
const MEDIA = Buffer.from('media-bytes').toString('base64');
const usage = { total_input_tokens: 10, total_output_tokens: 1120, total_thought_tokens: 40, total_cached_tokens: 0, output_tokens_by_modality: [{ modality: 'image', tokens: 1120 }] };
let server;
let url;
let requests = [];
let answer;
const reply = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const interaction = (block, extra = {}) => ({ id: 'v1_x', object: 'interaction', status: 'completed', steps: [{ type: 'thought', signature: 'c2ln' }, { type: 'model_output', content: block ? [block] : [] }], usage, ...extra });
const image = { type: 'image', mime_type: 'image/jpeg', data: MEDIA };

before(async () => {
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const request = { method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null };
    requests.push(request);
    answer(request, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
beforeEach(() => { requests = []; answer = (req, res) => reply(res, 200, interaction(image)); });

const harness = (extra = {}) => makeHarness({ clock: fakeClock(), env: { GEMINI_API_KEY: primary, GEMINI_API_KEY_2: fallback, GEMINI_BASE_URL: url, ...extra } });
const post = (h, path, body, headers = {}) => h.call(path, { method: 'POST', headers: { ...bearer(), ...headers }, body: JSON.stringify(body) });
const images = (h, body) => post(h, '/v1/images/generations', { model: 'gemini-nano-banana-3', prompt: 'a lighthouse', ...body });
const row = async (h, model) => { await h.settle(); return (await h.call('/control/usage?days=1', { headers: bearer() })).json.models.find((m) => m.model === model); };

test('Gemini images are translated to an interaction and returned in the OpenAI shape with cost', async () => {
  const h = await harness();
  const result = await images(h, { size: '1536x1024', n: 3, quality: 'high' });
  assert.equal(result.status, 200, result.text);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/v1beta/interactions');
  assert.equal(requests[0].headers['x-goog-api-key'], primary);
  assert.equal(requests[0].headers.authorization, undefined);
  assert.deepEqual(requests[0].body, { model: 'gemini-nano-banana-3', input: 'a lighthouse', store: false, response_format: { type: 'image', mime_type: 'image/jpeg', aspect_ratio: '3:2', image_size: '1K' } });
  assert.equal(result.headers.get('x-router-provider'), 'gemini');
  assert.equal(result.headers.get('x-router-adjusted-params'), 'output_format=jpeg, aspect_ratio=3:2, image_size=1K, n=1');
  assert.equal(result.headers.get('x-router-dropped-params'), 'quality');
  assert.equal(result.json.output_format, 'jpeg');
  assert.deepEqual(result.json.data, [{ b64_json: MEDIA }]);
  assert.deepEqual(result.json.usage, { input_tokens: 10, output_tokens: 1160, total_tokens: 1170, output_tokens_details: { text_tokens: 40, image_tokens: 1120 } });
  const used = await row(h, 'gemini-nano-banana-3');
  assert.deepEqual([used.requests, used.errors, used.images, used.cost_estimated], [1, 0, 1, 1]);
  assert.equal(used.cost_nusd, 10 * 1500 + 1120 * 30000 + 40 * 7500);
});

test('Gemini image sizes, transparency and bad input', async () => {
  const h = await harness();
  await images(h, { size: '4K', background: 'transparent' });
  assert.deepEqual(requests[0].body.response_format, { type: 'image', mime_type: 'image/png', background: 'transparent', image_size: '4K' });
  await images(h, { size: '1024x1792', output_format: 'webp' });
  assert.deepEqual(requests[1].body.response_format, { type: 'image', mime_type: 'image/jpeg', aspect_ratio: '9:16', image_size: '2K' });
  for (const body of [{ size: 'huge' }, { size: '0x10' }, { prompt: ' ' }]) assert.equal((await images(h, body)).json.error.code, 'invalid_parameter');
  assert.equal((await images(h, { model: 'gemini-4-neon' })).json.error.code, 'model_not_routable');
  assert.equal(requests.length, 2);
});

test('an image reply without an image is an error, not an empty success', async () => {
  const h = await harness();
  answer = (req, res) => reply(res, 200, interaction(null));
  const result = await images(h, {});
  assert.deepEqual([result.status, result.json.error.code], [502, 'no_image_returned']);
  assert.equal((await row(h, 'gemini-nano-banana-3')).errors, 1);
});

test('interactions pass media through untouched, scrub keys elsewhere and price songs per request', async () => {
  const h = await harness();
  const block = { type: 'audio', mime_type: 'audio/mpeg', data: MEDIA };
  answer = (req, res) => reply(res, 200, interaction(block, { note: `leak ${primary}`, usage: { ...usage, total_output_tokens: 0, total_thought_tokens: 0 } }));
  const result = await post(h, '/v1/interactions', { model: 'lyria-4', input: 'a calm song' }, { cookie: 'private' });
  assert.equal(result.status, 200, result.text);
  assert.deepEqual(result.json.steps[1].content, [block]);
  assert.ok(!result.text.includes(primary));
  assert.equal(requests[0].headers.cookie, undefined);
  assert.equal((await row(h, 'lyria-4')).cost_nusd, 100_000_000);
  answer = (req, res) => reply(res, 200, interaction(null, { usage: { ...usage, total_output_tokens: 0, total_thought_tokens: 0 } }));
  await post(h, '/v1/interactions', { model: 'lyria-4', input: 'blocked' });
  assert.equal((await row(h, 'lyria-4')).cost_nusd, 100_000_000, 'a blocked song costs nothing');
});

test('video cost uses the video rate for media tokens and the text rate for thinking', async () => {
  const h = await harness();
  answer = (req, res) => reply(res, 200, interaction({ type: 'video', mime_type: 'video/mp4', uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc:download?alt=media' }, { usage: { total_input_tokens: 10, total_output_tokens: 28960, total_thought_tokens: 100 } }));
  const result = await post(h, '/v1/interactions', { model: 'gemini-omni-1.2-flash', input: 'x' });
  assert.match(result.json.steps[1].content[0].uri, /files\/abc/);
  assert.equal((await row(h, 'gemini-omni-1.2-flash')).cost_nusd, 10 * 1500 + 28960 * 12000 + 100 * 9000);
});

test('interactions refuse agents, streaming, background and other providers before any upstream call', async () => {
  const h = await harness();
  for (const [body, code] of [
    [{ model: 'lyria-4', stream: true }, 'unsupported_parameter'],
    [{ model: 'lyria-4', background: true }, 'unsupported_parameter'],
    [{ agent: 'deep-research' }, 'unsupported_parameter'],
    [{ model: 'claude-opus-5-6' }, 'model_not_routable'],
    [{ model: 'gemini-x/../y' }, 'model_not_routable'],
    [{}, 'model_required'],
  ]) assert.equal((await post(h, '/v1/interactions', body)).json.error.code, code);
  assert.equal(requests.length, 0);
  const none = await makeHarness({ env: { GEMINI_BASE_URL: url } });
  assert.equal((await post(none, '/v1/interactions', { model: 'lyria-4' })).json.error.code, 'provider_not_configured');
  assert.equal((await h.call('/v1/interactions', { method: 'POST', body: '{}' })).status, 401);
});

test('upstream errors map, and only a billing refusal uses the second key', async () => {
  const h = await harness();
  answer = (req, res) => (req.headers['x-goog-api-key'] === primary ? reply(res, 429, { error: { code: 429, message: 'Quota exceeded for daily requests', status: 'RESOURCE_EXHAUSTED' } }) : reply(res, 200, interaction(image)));
  assert.equal((await images(h, {})).status, 200);
  assert.equal(requests.length, 2);
  requests = [];
  answer = (req, res) => reply(res, 400, { error: { code: 400, message: 'API key not valid', status: 'INVALID_ARGUMENT' } });
  assert.deepEqual([(await images(h, {})).json.error.code, requests.length], ['provider_auth_failed', 1]);
  answer = (req, res) => reply(res, 200, 'not json');
  assert.equal((await images(h, {})).json.error.code, 'provider_error');
  answer = (req, res) => reply(res, 302, '', { location: 'https://example.com/' });
  assert.equal((await images(h, {})).status, 502);
});

test('files report their state and download as attachments', async () => {
  const h = await harness();
  answer = (req, res) => (req.url === '/v1beta/files/abc-1' ? reply(res, 200, { name: 'files/abc-1', state: 'ACTIVE', mimeType: 'video/mp4', sizeBytes: '11', uri: 'private' }) : reply(res, 200, 'video-bytes', { 'content-type': 'video/mp4' }));
  const state = await h.call('/v1/files/abc-1', { headers: bearer() });
  assert.deepEqual(state.json, { id: 'abc-1', object: 'file', state: 'ACTIVE', mime_type: 'video/mp4', size_bytes: 11 });
  const content = await h.call('/v1/files/abc-1/content', { headers: bearer() });
  assert.equal(content.text, 'video-bytes');
  assert.equal(requests.at(-1).url, '/v1beta/files/abc-1:download?alt=media');
  assert.deepEqual(['content-type', 'content-disposition'].map((name) => content.headers.get(name)), ['video/mp4', 'attachment']);
  answer = (req, res) => reply(res, 200, '<script>', { 'content-type': 'text/html' });
  assert.equal((await h.call('/v1/files/abc-1/content', { headers: bearer() })).headers.get('content-type'), 'application/octet-stream');
});

test('a Google redirect is followed once without the key', async (t) => {
  const h = await harness();
  const real = globalThis.fetch;
  const calls = [];
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (input, options) => {
    calls.push({ url: String(input), headers: options.headers, redirect: options.redirect });
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: 'https://storage.googleapis.com/video' } });
    return new Response('video-bytes', { headers: { 'content-type': 'video/mp4' } });
  };
  const content = await h.call('/v1/files/abc/content', { headers: bearer() });
  assert.equal(content.text, 'video-bytes');
  assert.equal(calls[1].url, 'https://storage.googleapis.com/video');
  assert.equal(calls[1].headers['x-goog-api-key'], undefined);
  assert.deepEqual(calls.map((call) => call.redirect), ['manual', 'manual']);
});

test('a redirect to any other host is never fetched', async (t) => {
  const h = await harness();
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  for (const location of ['https://evilgoogleapis.com/x', 'http://storage.googleapis.com/x', 'https://storage.googleapis.com.evil.test/x', 'nonsense']) {
    let calls = 0;
    globalThis.fetch = async () => (++calls === 1 ? new Response(null, { status: 302, headers: { location } }) : new Response('stolen'));
    const content = await h.call('/v1/files/abc/content', { headers: bearer() });
    assert.deepEqual([content.status, calls], [502, 1], location);
  }
});

test('media over the size limit is refused but still counted', async () => {
  const h = await harness();
  answer = (req, res) => reply(res, 200, interaction({ ...image, data: 'A'.repeat(17 * 1024 * 1024) }));
  assert.equal((await images(h, {})).json.error.code, 'response_too_large');
  assert.equal((await row(h, 'gemini-nano-banana-3')).requests, 1);
});

test('file downloads need a password, a safe id and a Google redirect target', async () => {
  const h = await harness();
  assert.equal((await h.call('/v1/files/abc/content')).status, 401);
  assert.equal((await h.call('/v1/files/a%2Fb', { headers: bearer() })).json.error.code, 'invalid_parameter');
  assert.equal(requests.length, 0);
  answer = (req, res) => (req.headers['x-goog-api-key'] === fallback ? reply(res, 200, { state: 'PROCESSING' }) : reply(res, 403, { error: { message: 'no access' } }));
  assert.equal((await h.call('/v1/files/abc', { headers: bearer() })).json.state, 'PROCESSING', 'a file made with the second key is found');
  answer = (req, res) => reply(res, 404, { error: { message: 'missing' } });
  assert.equal((await h.call('/v1/files/abc', { headers: bearer() })).json.error.code, 'file_not_found');
});

test('media and Gemini image headers redact secrets and sanitize or bound dropped parameter names', async () => {
  const lowerSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const h = await harness({ ROUTER_FORWARD_SECRET: lowerSecret });
  const inter = await post(h, '/v1/interactions', { model: `gemini-${primary}`, input: 'hi' });
  assert.equal(inter.status, 200);
  assert.ok(!(inter.headers.get('x-router-model') ?? '').includes(primary), 'interactions x-router-model must redact secret');

  const gemImgModel = await images(h, { model: `gemini-nano-banana-${lowerSecret}` });
  assert.equal(gemImgModel.status, 200);
  assert.ok(!(gemImgModel.headers.get('x-router-model') ?? '').includes(lowerSecret), 'Gemini images x-router-model must redact secret');

  const secretDrop = await images(h, { [primary]: 1, quality: 'high' });
  assert.equal(secretDrop.status, 200);
  const droppedSecrets = secretDrop.headers.get('x-router-dropped-params') ?? '';
  assert.ok(!droppedSecrets.includes(primary), 'x-router-dropped-params must redact secrets');
  assert.ok(droppedSecrets.includes('quality'));

  for (const badKey of ['bad\r\nkey', 'nul\x00key', 'bel\x07key', 'euro€key']) {
    const res = await images(h, { [badKey]: 1 });
    assert.equal(res.status, 200, `unsafe dropped key ${JSON.stringify(badKey)} must not crash 500`);
    const header = res.headers.get('x-router-dropped-params') ?? '';
    assert.match(header, /^[\x20-\x7e]*$/, 'dropped header must be printable ASCII');
  }

  const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`param_${i}_${'x'.repeat(30)}`, 1]));
  const bounded = await images(h, many);
  assert.equal(bounded.status, 200);
  assert.ok((bounded.headers.get('x-router-dropped-params') ?? '').length <= 264, 'x-router-dropped-params must be bounded');

  answer = (req, res) => reply(res, 200, 'bytes', { 'content-type': `image/${primary}` });
  const fileRes = await h.call('/v1/files/abc-1/content', { headers: bearer() });
  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.headers.get('content-type'), 'application/octet-stream');

  answer = (req, res) => reply(res, 200, 'bytes', { 'content-type': `image/${'z'.repeat(100)}` });
  const longTypeRes = await h.call('/v1/files/abc-1/content', { headers: bearer() });
  assert.equal(longTypeRes.status, 200);
  assert.equal(longTypeRes.headers.get('content-type'), 'application/octet-stream');
});

test('base64, hex, and hyphen-free API keys are scrubbed from interactions and Gemini image payloads', async () => {
  const cleanGeminiKey = `${'AIza'}FAKE0123456789abcdefghijklmNOPQRSTU`;
  const hexForward = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const bigPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const h = await harness({ GEMINI_API_KEY: cleanGeminiKey, ROUTER_FORWARD_SECRET: hexForward });

  for (const payload of [cleanGeminiKey, `${cleanGeminiKey}A${bigPng}`, `${hexForward}${bigPng}`]) {
    answer = (req, res) => reply(res, 200, interaction({ type: 'image', mime_type: 'image/png', data: payload }));
    const inter = await post(h, '/v1/interactions', { model: 'gemini-nano-banana-3', input: 'hi' });
    assert.equal(inter.status, 200);
    assert.ok(!inter.text.includes(cleanGeminiKey), 'interactions leaked hyphen-free GEMINI_API_KEY');
    assert.ok(!inter.text.includes(hexForward), 'interactions leaked hex ROUTER_FORWARD_SECRET');

    const img = await images(h, {});
    assert.ok(!img.text.includes(cleanGeminiKey), 'Gemini images leaked hyphen-free GEMINI_API_KEY');
    assert.ok(!img.text.includes(hexForward), 'Gemini images leaked hex ROUTER_FORWARD_SECRET');
  }

  answer = (req, res) => reply(res, 200, interaction({ type: 'image', mime_type: 'image/png', data: bigPng }));
  const clean = await images(h, {});
  assert.equal(clean.status, 200);
  assert.equal(clean.json.data[0].b64_json, bigPng);
});

test('file status and content retry GEMINI_API_KEY_2 on billing quota 429 but not plain rate limits', async () => {
  const h = await harness();
  for (const path of ['/v1/files/abc-1', '/v1/files/abc-1/content']) {
    requests = [];
    answer = (req, res) => (req.headers['x-goog-api-key'] === primary
      ? reply(res, 429, { error: { code: 429, message: 'Quota exceeded for daily requests', status: 'RESOURCE_EXHAUSTED' } })
      : path.endsWith('/content') ? reply(res, 200, 'video-bytes', { 'content-type': 'video/mp4' }) : reply(res, 200, { state: 'ACTIVE' }));
    const res = await h.call(path, { headers: bearer() });
    assert.equal(res.status, 200, path);
    assert.equal(requests.length, 2, path);
    assert.equal(requests[1].headers['x-goog-api-key'], fallback, path);
  }
  requests = [];
  answer = (_req, res) => reply(res, 429, { error: { code: 429, message: 'Too many requests', status: 'RESOURCE_EXHAUSTED' } });
  assert.equal((await h.call('/v1/files/abc-1', { headers: bearer() })).status, 502);
  assert.equal(requests.length, 1);
});

test('upstreamDeadline cleans up timers and abort listeners across pre-aborted, client-aborted, and timed-out paths', async (t) => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Set();
  t.after(() => {
    for (const id of activeTimers) realClearTimeout(id);
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  });
  globalThis.setTimeout = /** @type {any} */ ((fn, ms, ...args) => {
    const id = realSetTimeout(() => {
      activeTimers.delete(id);
      fn(...args);
    }, ms);
    if (ms === 295_000) activeTimers.add(id);
    return id;
  });
  globalThis.clearTimeout = /** @type {any} */ ((id) => {
    activeTimers.delete(id);
    return realClearTimeout(id);
  });

  // Pre-aborted client signal must not schedule a timer or attach a listener.
  const preAborted = new AbortController();
  preAborted.abort(new Error('already gone'));
  const d0 = upstreamDeadline(preAborted.signal, 295_000);
  assert.equal(d0.signal.aborted, true);
  assert.equal(d0.timedOut, false);
  assert.equal(activeTimers.size, 0, 'pre-aborted signal must not schedule a timer');
  assert.equal(getEventListeners(preAborted.signal, 'abort').length, 0);

  // Client abort while active must clear the pending timer immediately without waiting for clear().
  const clientAc = new AbortController();
  const d1 = upstreamDeadline(clientAc.signal, 295_000);
  assert.equal(activeTimers.size, 1);
  assert.equal(getEventListeners(clientAc.signal, 'abort').length, 1);
  clientAc.abort(new Error('client left'));
  assert.equal(d1.signal.aborted, true);
  assert.equal(d1.timedOut, false);
  assert.equal(activeTimers.size, 0, 'client abort must clear the deadline timer immediately');
  assert.equal(getEventListeners(clientAc.signal, 'abort').length, 0);

  // Timeout firing must remove the client abort listener immediately.
  const timeoutAc = new AbortController();
  const d2 = upstreamDeadline(timeoutAc.signal, 15);
  assert.equal(getEventListeners(timeoutAc.signal, 'abort').length, 1);
  await new Promise((resolve) => realSetTimeout(resolve, 40));
  assert.equal(d2.timedOut, true);
  assert.equal(d2.signal.aborted, true);
  assert.equal(getEventListeners(timeoutAc.signal, 'abort').length, 0, 'timeout firing must remove the client abort listener');
});

test('fileContent clears its upstream deadline timer and abort listener on cancel, stream error, client abort, and timeout', async (t) => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Set();
  t.after(() => {
    for (const id of activeTimers) realClearTimeout(id);
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  });
  globalThis.setTimeout = /** @type {any} */ ((fn, ms, ...args) => {
    const id = realSetTimeout(() => {
      activeTimers.delete(id);
      fn(...args);
    }, ms);
    if (ms === 295_000) activeTimers.add(id);
    return id;
  });
  globalThis.clearTimeout = /** @type {any} */ ((id) => {
    activeTimers.delete(id);
    return realClearTimeout(id);
  });

  const h = await makeHarness({ clock: fakeClock(), env: { GEMINI_API_KEY: primary, GEMINI_BASE_URL: url }, upstreamTimeoutMs: 295_000 });
  const tick = () => new Promise((resolve) => realSetTimeout(resolve, 15));

  // 1. Consumer cancels response body mid-stream -> upstream cancels, timer and listener cleared.
  let upstreamCancelled = false;
  globalThis.fetch = async () => new Response(
    new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); },
      cancel() { upstreamCancelled = true; },
    }),
    { status: 200, headers: { 'content-type': 'video/mp4' } },
  );
  const cancelAc = new AbortController();
  const req1 = new Request('http://localhost/v1/files/abc-1/content', { headers: bearer(), signal: cancelAc.signal });
  const r1 = await h.handler(req1);
  assert.equal(r1.status, 200);
  assert.equal(activeTimers.size, 1);
  assert.equal(getEventListeners(req1.signal, 'abort').length, 1);
  const reader1 = r1.body.getReader();
  await reader1.read();
  await reader1.cancel('done early');
  await tick();
  assert.equal(upstreamCancelled, true, 'cancelling response body must cancel upstream stream');
  assert.equal(activeTimers.size, 0, 'cancelling fileContent body must clear deadline timer');
  assert.equal(getEventListeners(req1.signal, 'abort').length, 0, 'cancelling fileContent body must remove abort listener');

  // 2. Upstream stream errors mid-body -> consumer sees error, timer and listener cleared.
  /** @type {ReadableStreamDefaultController<Uint8Array>} */
  let ctrl2;
  globalThis.fetch = async () => new Response(
    new ReadableStream({ start(controller) { ctrl2 = controller; controller.enqueue(new Uint8Array([4, 5])); } }),
    { status: 200, headers: { 'content-type': 'video/mp4' } },
  );
  const errAc = new AbortController();
  const req2 = new Request('http://localhost/v1/files/abc-1/content', { headers: bearer(), signal: errAc.signal });
  const r2 = await h.handler(req2);
  const reader2 = r2.body.getReader();
  await reader2.read();
  ctrl2.error(new Error('upstream reset'));
  await assert.rejects(() => reader2.read(), /upstream reset/);
  await tick();
  assert.equal(activeTimers.size, 0, 'upstream stream error must clear deadline timer');
  assert.equal(getEventListeners(req2.signal, 'abort').length, 0, 'upstream stream error must remove abort listener');

  // 3. Client aborts mid-body -> upstream cancels, timer and listener cleared.
  let abortedUpstream = false;
  globalThis.fetch = async () => new Response(
    new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([6])); },
      cancel() { abortedUpstream = true; },
    }),
    { status: 200, headers: { 'content-type': 'video/mp4' } },
  );
  const abortAc = new AbortController();
  const req3 = new Request('http://localhost/v1/files/abc-1/content', { headers: bearer(), signal: abortAc.signal });
  const r3 = await h.handler(req3);
  const reader3 = r3.body.getReader();
  await reader3.read();
  abortAc.abort(new Error('client closed'));
  await assert.rejects(() => reader3.read());
  await tick();
  assert.equal(abortedUpstream, true, 'client abort must cancel upstream stream');
  assert.equal(activeTimers.size, 0, 'client abort must clear deadline timer');
  assert.equal(getEventListeners(req3.signal, 'abort').length, 0, 'client abort must remove abort listener');

  // 4. Upstream stalls past deadline timeout -> pipeTo aborts stream and clears listener.
  const hFast = await makeHarness({ clock: fakeClock(), env: { GEMINI_API_KEY: primary, GEMINI_BASE_URL: url }, upstreamTimeoutMs: 25 });
  let timedOutUpstream = false;
  globalThis.fetch = async () => new Response(
    new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([7])); },
      cancel() { timedOutUpstream = true; },
    }),
    { status: 200, headers: { 'content-type': 'video/mp4' } },
  );
  const timeoutAc = new AbortController();
  const req4 = new Request('http://localhost/v1/files/abc-1/content', { headers: bearer(), signal: timeoutAc.signal });
  const r4 = await hFast.handler(req4);
  const reader4 = r4.body.getReader();
  await reader4.read();
  await assert.rejects(() => reader4.read());
  await tick();
  assert.equal(timedOutUpstream, true, 'deadline timeout must cancel stalled upstream stream');
  assert.equal(getEventListeners(req4.signal, 'abort').length, 0, 'deadline timeout must remove abort listener');
});

test('interactions enforce the 16 MiB byte limit on multi-byte UTF-8 and declared Content-Length without buffering past the cap', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const h = await harness();

  // 1. Multi-byte UTF-8 (> 16 MiB bytes, < 16M UTF-16 code units) must return 502 response_too_large (not provider_error) and cancel early.
  let chunksPulled = 0;
  let cancelled = false;
  const mbChunk = new TextEncoder().encode('中'.repeat(349_526)); // ~1 MiB UTF-8, ~350k UTF-16 chars
  globalThis.fetch = async () => new Response(
    new ReadableStream({
      pull(controller) {
        if (chunksPulled === 0) controller.enqueue(new TextEncoder().encode('{"id":"v1","steps":[{"content":[{"text":"'));
        chunksPulled++;
        if (chunksPulled <= 25) controller.enqueue(mbChunk);
        else controller.close();
      },
      cancel() { cancelled = true; },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
  const utf8Res = await post(h, '/v1/interactions', { model: 'lyria-4', input: 'hi' });
  assert.deepEqual([utf8Res.status, utf8Res.json.error.code], [502, 'response_too_large']);
  assert.equal(cancelled, true, 'oversized UTF-8 interaction stream must be cancelled early');
  assert.ok(chunksPulled <= 18, `expected early cancel near 16 MiB, pulled ${chunksPulled} MiB`);

  // 2. Uncompressed Content-Length > 16 MiB must reject immediately without pulling a single chunk.
  let pulledDeclared = 0;
  let cancelledDeclared = false;
  globalThis.fetch = async () => new Response(
    new ReadableStream(
      {
        pull(controller) {
          pulledDeclared++;
          controller.enqueue(mbChunk);
        },
        cancel() { cancelledDeclared = true; },
      },
      { highWaterMark: 0 },
    ),
    { status: 200, headers: { 'content-type': 'application/json', 'content-length': String(32 * 1024 * 1024) } },
  );
  const clRes = await post(h, '/v1/interactions', { model: 'lyria-4', input: 'hi' });
  assert.deepEqual([clRes.status, clRes.json.error.code], [502, 'response_too_large']);
  assert.equal(pulledDeclared, 0, 'Content-Length fast reject must not read body');
  assert.equal(cancelledDeclared, true, 'Content-Length fast reject must cancel body');
});
