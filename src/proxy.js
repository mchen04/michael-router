// POST /v1/chat/completions (forwarding, streaming tap, error mapping), POST /v1/images/generations,
// GET /v1/models and provider key verification (DESIGN §5.3-§5.6, §6, §7).
//
// Nothing from the client request is forwarded except the body: upstream requests carry only
// content-type, the provider auth header and user-agent. Every credentialed fetch uses
// `redirect: "error"` (a followed redirect would carry the key to another origin).
import { Buffer } from 'node:buffer';
import { performance } from 'node:perf_hooks';
import { PROVIDERS } from './config.js';
import { GatewayError, errorEnvelope, jsonResponse, readBody } from './http.js';
import { modelList } from './pricing.js';
import { geminiImages } from './media.js';
import * as claude from './providers/claude.js';
import { bodyError, createRelay, gemini, openrouter, openai, morph } from './providers/passthrough.js';
import { createStreamScrubber, scrubMediaData, scrubParsed, scrubReply } from './redact.js';
import { AUTOMATIC_CHAIN, classifyFallback, cooldownEnd, retryableBilling, routeDecisionModel, routeImageModel, routeModel, usesTools } from './routing.js';
import { DONE, SSELimitError, createSSEParser, serializeJson } from './sse.js';
import { normalizeDecisionUsage, normalizeImageUsage, normalizeResponseUsage, recordUsage } from './usage.js';
import { VERSION } from './version.js';

export { retryableBilling } from './routing.js';

export const MAX_BODY_BYTES = 4 * 1024 * 1024;
export const UPSTREAM_TIMEOUT_MS = 295_000;
export const AUTOMATIC_TIMEOUT_MS = UPSTREAM_TIMEOUT_MS - 10_000;
const AUTOMATIC_MIN_ATTEMPT_MS = 1000;
export const VERIFY_TIMEOUT_MS = 10_000;
export const MAX_RESPONSE_BYTES = 4_500_000;
export const MAX_UPSTREAM_RESPONSE_BYTES = 16 * 1024 * 1024;
const ERROR_BODY_MAX_BYTES = 64 * 1024;
const MESSAGE_MAX = 1000;
export const USER_AGENT = `michael-router/${VERSION}`;
const UPSTREAM_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const RETRY_AFTER = /^(\d{1,9}|[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT)$/;
const PASSTHROUGH = { gemini, openrouter, openai, morph };
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

/** @param {unknown} v @returns {v is Record<string, any>} */
export const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** @param {number} ms */
export const round1 = (ms) => Math.round(ms * 10) / 10;
/** @param {string} text */
const truncate = (text) => (text.length > MESSAGE_MAX ? `${text.slice(0, MESSAGE_MAX - 1)}…` : text);
/** @param {string} text */
export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * @typedef {{provider: 'claude' | 'gemini' | 'openrouter' | 'openai' | 'morph', model: string, upstreamModel?: string, headers: Record<string, string>}} Target
 * @typedef {{message?: string, code?: string, httpCode?: number, reasons?: string[], signals?: string[]}} UpstreamErrorInfo
 */

/**
 * Message, string code and numeric HTTP code of a provider error object
 * (OpenAI/OpenRouter `{message, type, code}`, Anthropic `{type, message}`, Gemini `{code, message, status}`).
 * @param {Record<string, any>} e
 * @returns {UpstreamErrorInfo}
 */
function errorInfo(e) {
  return {
    message: typeof e.message === 'string' ? e.message : undefined,
    code: [e.code, e.type, e.status].find((c) => typeof c === 'string' && UPSTREAM_CODE.test(c)),
    httpCode: Number.isInteger(e.code) && e.code >= 100 && e.code <= 599 ? e.code : undefined,
    // Google error details: [{"@type": "...ErrorInfo", "reason": "API_KEY_INVALID", ...}]
    reasons: Array.isArray(e.details) ? e.details.map((d) => d?.reason).filter((r) => typeof r === 'string') : [],
    signals: [e.code, e.type, e.status].filter((r) => typeof r === 'string'),
  };
}

/**
 * Tolerant parse of an upstream error body: `{error:{…}}`, Anthropic `{type:"error", error:{…}}`,
 * Gemini's array-wrapped `[{error:{…}}]`, or plain text.
 * @param {string} text
 * @returns {UpstreamErrorInfo}
 */
export function parseUpstreamError(text) {
  const json = parseJson(text);
  if (json === undefined) return { message: text.trim() || undefined };
  const e = bodyError(json);
  if (e) return errorInfo(e);
  if (isObject(json) && typeof json.error === 'string') return { message: json.error };
  if (isObject(json)) return errorInfo(json);
  return { message: typeof json === 'string' ? json : undefined };
}

/**
 * DESIGN §5.4 table: the client status and gateway code for an upstream HTTP error
 * (`code` null = use the upstream code, else `provider_error`).
 * @param {string} provider
 * @param {number} status
 * @param {UpstreamErrorInfo} [info] the parsed upstream error (message, Google error reasons)
 * @returns {{status: number, code: string | null}}
 */
export function mapUpstreamStatus(provider, status, info = {}) {
  const p = /** @type {Record<string, typeof gemini>} */ (PASSTHROUGH)[provider];
  if (status === 401 || (p && p.keyInvalid(status, info))) return { status: 502, code: 'provider_auth_failed' };
  if (status === 402) return { status: 402, code: 'provider_billing' };
  if (status === 403) return { status: 403, code: 'provider_forbidden' };
  if (status === 429) return { status: 429, code: 'provider_rate_limited' };
  return { status: status >= 400 && status <= 599 ? status : 502, code: null };
}

/**
 * Build the upstream request for a routed model.
 * @param {any} ctx
 * @param {Target} target
 * @param {Record<string, any>} json
 * @param {Uint8Array} bytes
 */
function prepare(ctx, { provider, model, upstreamModel }, json, bytes) {
  const baseUrl = ctx.config.providers[provider].baseUrl;
  if (provider === 'claude') {
    const cache = (ctx.request.headers.get('x-router-cache') ?? '').trim().toLowerCase() !== 'off';
    const r = claude.buildRequest(json, { model, cache });
    return {
      url: `${baseUrl}/v1/messages`,
      payload: JSON.stringify(r.body),
      stream: r.stream,
      dropped: r.dropped,
      includeUsage: r.includeUsage,
      stripUsageOnly: false,
    };
  }
  const p = PASSTHROUGH[provider];
  if (upstreamModel && upstreamModel !== json.model) {
    json = { ...json, model: upstreamModel };
    bytes = null;
  }
  const r = p.prepare(json, bytes);
  return { url: baseUrl + p.chatPath, payload: r.payload, stream: r.stream, dropped: [], includeUsage: false, stripUsageOnly: r.stripUsageOnly };
}

/** @param {any} ctx @param {'claude' | 'gemini' | 'openrouter' | 'openai' | 'morph'} provider */
/** @param {string | null} raw @param {(s: unknown) => string} redact */
function safeContentType(raw, redact) {
  const cleaned = String(raw ?? '').replace(/[^\x20-\x7e]+/g, '').trim();
  const scrubbed = redact(cleaned);
  return scrubbed ? scrubbed.slice(0, 256) : 'application/json';
}

/** @param {any} ctx @param {string} provider */
export function requireKey(ctx, provider) {
  if (!ctx.keys[provider].configured) {
    const label = PROVIDERS[provider].label;
    throw new GatewayError(
      503,
      'provider_not_configured',
      ctx.isAdmin
        ? `Provider "${label}" has no API key: set ${PROVIDERS[provider].keyEnv} on the server or store one with "mrouter keys set ${label}".`
        : `Provider "${label}" is not configured.`,
    );
  }
}

/** POST /v1/chat/completions @param {any} ctx @returns {Promise<Response>} */
export async function chatCompletions(ctx) {
  const { bytes, json } = await readBody(ctx.request, MAX_BODY_BYTES);
  if (json.model === 'automatic') return automaticCompletion(ctx, json);
  const route = routeModel(json.model);
  const { provider, model } = route;
  ctx.log.provider = provider;
  ctx.log.model = model;
  requireKey(ctx, provider);
  const target = { ...route, headers: { 'x-router-provider': provider, 'x-router-model': ctx.redact(model) } };
  return chatAttempt(ctx, json, bytes, target);
}

async function automaticCompletion(ctx, json) {
  const deadlineAtMs = ctx.startedAtMs + Math.min(ctx.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS, AUTOMATIC_TIMEOUT_MS);
  const skipped = [];
  const tools = usesTools(json);
  for (const step of AUTOMATIC_CHAIN) {
    const { provider, model } = step;
    if (ctx.request.signal.aborted) return clientGone(ctx, { ...step, headers: {} });
    if (!ctx.keys[provider]?.configured) {
      skipped.push({ ...step, reason: classifyFallback({ configured: false }) });
      continue;
    }
    if (tools && step.tools === false) {
      skipped.push({ ...step, reason: 'tools_unsupported' });
      continue;
    }
    if (deadlineAtMs - ctx.now() < AUTOMATIC_MIN_ATTEMPT_MS) {
      skipped.push({ ...step, reason: 'deadline_exhausted' });
      continue;
    }
    const cooldown = await ctx.store.getCooldown(provider, ctx.now()).catch(() => null);
    if (cooldown) {
      skipped.push({ ...step, reason: 'cooldown', cause: cooldown.reason, untilMs: cooldown.untilMs });
      continue;
    }
    if (deadlineAtMs - ctx.now() < AUTOMATIC_MIN_ATTEMPT_MS) {
      skipped.push({ ...step, reason: 'deadline_exhausted' });
      continue;
    }
    ctx.log.provider = provider;
    ctx.log.model = model;
    ctx.error = null;
    const target = { ...routeModel(model), automatic: true, deadlineAtMs, failure: null, headers: { 'x-router-provider': provider, 'x-router-model': ctx.redact(model) } };
    const body = { ...json, model };
    const response = await chatAttempt(ctx, body, null, target);
    if (!target.failure) {
      response.headers.set('x-router-fallback', skipped.map((s) => `${s.provider}:${s.reason}`).join(','));
      return response;
    }
    const { reason, retryAfter } = target.failure;
    const untilMs = cooldownEnd(retryAfter, ctx.now());
    await response.body?.cancel().catch(() => {});
    await ctx.store.setCooldown(provider, untilMs, reason).catch(() => {});
    skipped.push({ ...step, reason, untilMs });
  }
  ctx.log.provider = undefined;
  ctx.log.model = undefined;
  const rateLimited = skipped.filter((s) => s.reason !== 'tools_unsupported').every((s) => (s.cause ?? s.reason) === 'rate_limited');
  const deadlines = skipped.filter((s) => s.untilMs !== undefined).map((s) => s.untilMs);
  const retryAfter = Math.max(1, Math.ceil(((deadlines.length ? Math.min(...deadlines) : cooldownEnd(null, ctx.now())) - ctx.now()) / 1000));
  return ctx.fail(rateLimited ? 429 : 503, 'all_providers_unavailable',
    'All automatic steps unavailable: ' + skipped.map((s) => `${s.model} (${PROVIDERS[s.provider].label}:${s.reason})`).join(', ') + '.',
    { 'retry-after': String(retryAfter), 'x-router-fallback': skipped.map((s) => `${s.provider}:${s.reason}`).join(',') });
}

async function chatAttempt(ctx, json, bytes, target) {
  const { provider, model } = target;
  if (target.automatic) routeModel(model);
  const up = prepare(ctx, target, json, bytes);
  if (up.dropped.length) target.headers['x-router-dropped-params'] = up.dropped.join(', ');

  const timeoutMs = target.deadlineAtMs === undefined
    ? ctx.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS
    : Math.max(1, target.deadlineAtMs - ctx.now());
  const deadline = upstreamDeadline(ctx.request.signal, timeoutMs);
  /** @param {unknown} err */
  const broken = (err) => {
    deadline.clear();
    return failure(ctx, target, err, deadline, timeoutMs);
  };
  const started = performance.now();
  let res;
  let raw;
  let text = '';
  let body;
  for (let attempt = 0; attempt < 2; attempt++) {
    ctx.keySlot = attempt + 1;
    const key = attempt === 0 ? ctx.keys[provider].key : ctx.config.providers[provider].fallbackKey;
    const auth = provider === 'claude' ? claude.authHeaders(key) : PASSTHROUGH[provider].authHeaders(key);
    if (target.automatic && target.deadlineAtMs - ctx.now() < AUTOMATIC_MIN_ATTEMPT_MS) {
      deadline.clear();
      return ctx.fail(504, 'upstream_timeout', 'Automatic request deadline exhausted.', target.headers);
    }
    try {
      res = await fetch(up.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT, ...auth },
        body: up.payload,
        signal: deadline.signal,
        redirect: 'manual',
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
      }
    } catch (err) {
      return broken(err);
    } finally {
      ctx.timings.upstream = performance.now() - started;
      ctx.log.upstream_ms = round1(ctx.timings.upstream);
    }

    if (!res.ok) {
      const text = await readText(res, ERROR_BODY_MAX_BYTES).catch(() => '');
      const info = parseUpstreamError(text);
      if (attempt === 0 && ctx.config.providers[provider].fallbackKey && retryableBilling(res.status, info, provider) && !deadline.signal.aborted) continue;
      deadline.clear();
      return httpError(ctx, target, res.status, info, res.headers.get('retry-after'));
    }
    const eventStream = /^text\/event-stream\b/i.test(res.headers.get('content-type') ?? '');
    if (up.stream && eventStream && res.body) return relayStream(ctx, target, up, res, deadline, timeoutMs);

    let read;
    try {
      read = await readBoundedBytes(res, MAX_UPSTREAM_RESPONSE_BYTES);
    } catch (err) {
      return broken(err);
    }
    if (read.tooLarge) {
      deadline.clear();
      return upstreamError(ctx, target, {
        status: 502,
        code: 'response_too_large',
        message: `The ${PROVIDERS[provider].label} response exceeded the ${MAX_UPSTREAM_RESPONSE_BYTES / 1024 / 1024} MiB limit.`,
        upstreamStatus: res.status,
        billable: true,
      });
    }
    raw = read.bytes;
    text = DECODER.decode(raw);
    body = parseJson(text);
    const err = bodyError(body);
    if (err && !(isObject(body) && (Array.isArray(body.choices) || body.type === 'message'))) {
      // A 2xx carrying only an error (OpenRouter does this) is an error, mapped by its code.
      const info = errorInfo(err);
      if (attempt === 0 && ctx.config.providers[provider].fallbackKey && retryableBilling(info.httpCode, info, provider) && !deadline.signal.aborted) continue;
      deadline.clear();
      return httpError(ctx, target, info.httpCode ?? 502, info, null, res.status);
    }
    break;
  }
  deadline.clear();
  if (up.stream) {
    return upstreamError(ctx, target, { status: 502, code: 'provider_error', message: `${PROVIDERS[provider].label} did not return an event stream.`, upstreamStatus: res.status, billable: true });
  }
  if (provider === 'claude') {
    if (!isObject(body) || body.type !== 'message') {
      return upstreamError(ctx, target, { status: 502, code: 'provider_error', message: 'Unreadable response from the Claude API.', upstreamStatus: res.status, billable: true });
    }
    const out = claude.translateResponse(body, { model, created: Math.floor(ctx.now() / 1000) });
    recordUsage(ctx, { provider, model, error: false, billable: true, usage: out.usage, usageFinal: out.usage !== null });
    const translated = JSON.stringify(out.body);
    return new Response(scrubReply(translated, out.body, ctx.redactor.values), { status: res.status, headers: { 'content-type': 'application/json; charset=utf-8', ...target.headers } });
  }
  if ((target.automatic || provider === 'morph') && isObject(body)) {
    body = { ...body, model };
    text = JSON.stringify(body);
  }
  const usage = PASSTHROUGH[provider].usage(isObject(body) ? body.usage : null);
  recordUsage(ctx, { provider, model, error: false, billable: true, usage, usageFinal: usage !== null });
  return new Response(scrubReply(text, body, ctx.redactor.values), { status: res.status, headers: { 'content-type': safeContentType(res.headers.get('content-type'), ctx.redact), ...target.headers } });
}

/**
 * Scrub an Images API response, scanning strict base64 `b64_json` blobs for configured secrets
 * (>= 8 chars) while scrubbing all other fields normally. Skips JSON.stringify when unchanged.
 * @param {Record<string, any>} body @param {string[]} values
 * @returns {{out: string | null, changed: boolean}}
 */
function scrubImages(body, values) {
  const { data, ...rest } = body;
  const safeRest = scrubParsed(rest, values);
  let changed = safeRest.changed;
  const safeData = data.map((/** @type {any} */ item) => {
    if (!isObject(item) || typeof item.b64_json !== 'string') {
      const r = scrubParsed(item, values);
      if (r.changed) changed = true;
      return r.safe;
    }
    const { b64_json, ...itemRest } = item;
    const safeItemRest = scrubParsed(itemRest, values);
    const safeB64 = scrubMediaData(b64_json, values);
    if (!safeItemRest.changed && safeB64 === b64_json) return item;
    changed = true;
    return { .../** @type {Record<string, unknown>} */ (safeItemRest.safe), b64_json: safeB64 };
  });
  return changed ? { out: JSON.stringify({ .../** @type {Record<string, unknown>} */ (safeRest.safe), data: safeData }), changed: true } : { out: null, changed: false };
}

/** POST /v1/images/generations (OpenAI gpt-image-* and Gemini image models) @param {any} ctx @returns {Promise<Response>} */
export async function imageGenerations(ctx) {
  const { json } = await readBody(ctx.request, MAX_BODY_BYTES);
  const { provider, model } = routeImageModel(json.model);
  ctx.log.provider = provider;
  ctx.log.model = model;
  requireKey(ctx, provider);
  if (json.stream === true) throw new GatewayError(400, 'unsupported_parameter', 'Streaming image generation is not supported: omit "stream".');
  if (provider === 'gemini') return geminiImages(ctx, { provider, model, headers: { 'x-router-provider': provider, 'x-router-model': ctx.redact(model) } }, json);
  /** @type {Target} */
  const target = { provider, model, headers: { 'x-router-provider': provider } };
  const up = openai.prepareImages(json);
  if (up.adjusted.length) target.headers['x-router-adjusted-params'] = up.adjusted.join(', ');

  const timeoutMs = ctx.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const deadline = upstreamDeadline(ctx.request.signal, timeoutMs);
  const started = performance.now();
  let res;
  let rawBytes;
  for (let attempt = 0; attempt < 2; attempt++) {
    ctx.keySlot = attempt + 1;
    const key = attempt === 0 ? ctx.keys[provider].key : ctx.config.providers[provider].fallbackKey;
    try {
      res = await fetch(ctx.config.providers[provider].baseUrl + openai.imagesPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT, ...openai.authHeaders(key) },
        body: up.payload,
        signal: deadline.signal,
        redirect: 'manual',
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
      }
    } catch (err) {
      deadline.clear();
      return failure(ctx, target, err, deadline, timeoutMs);
    } finally {
      ctx.timings.upstream = performance.now() - started;
      ctx.log.upstream_ms = round1(ctx.timings.upstream);
    }
    if (!res.ok) {
      const text = await readText(res, ERROR_BODY_MAX_BYTES).catch(() => '');
      const info = parseUpstreamError(text);
      if (attempt === 0 && ctx.config.providers[provider].fallbackKey && retryableBilling(res.status, info, provider) && !deadline.signal.aborted) continue;
      deadline.clear();
      return httpError(ctx, target, res.status, info, res.headers.get('retry-after'));
    }
    let read;
    try {
      read = await readBoundedBytes(res, MAX_UPSTREAM_RESPONSE_BYTES);
    } catch (err) {
      deadline.clear();
      return failure(ctx, target, err, deadline, timeoutMs);
    }
    if (read.tooLarge) {
      deadline.clear();
      recordUsage(ctx, { provider, model, error: true, billable: true, usage: null, usageFinal: false });
      throw new GatewayError(
        502,
        'response_too_large',
        `The generated images exceed the ${MAX_RESPONSE_BYTES / 1e6} MB response limit: request fewer images, a smaller size, or output_format "jpeg" or "webp" with a lower output_compression.`,
      );
    }
    rawBytes = read.bytes;
    break;
  }
  deadline.clear();
  const body = parseJson(DECODER.decode(rawBytes));
  if (!isObject(body) || !Array.isArray(body.data)) {
    return upstreamError(ctx, target, { status: 502, code: 'provider_error', message: 'Unreadable response from the OpenAI Images API.', upstreamStatus: res.status, billable: true });
  }
  const usage = normalizeImageUsage(body.usage, body.data.length);
  if (rawBytes.byteLength > MAX_RESPONSE_BYTES) {
    recordUsage(ctx, { provider, model, error: true, billable: true, usage, usageFinal: usage !== null });
    throw new GatewayError(
      502,
      'response_too_large',
      `The generated images exceed the ${MAX_RESPONSE_BYTES / 1e6} MB response limit: request fewer images, a smaller size, or output_format "jpeg" or "webp" with a lower output_compression.`,
    );
  }
  const scrubbed = scrubImages(body, ctx.redactor.values);
  const tooLarge = scrubbed.changed ? Buffer.byteLength(/** @type {string} */ (scrubbed.out)) > MAX_RESPONSE_BYTES : false;
  recordUsage(ctx, { provider, model, error: tooLarge, billable: true, usage, usageFinal: usage !== null });
  if (tooLarge) {
    throw new GatewayError(
      502,
      'response_too_large',
      `The generated images exceed the ${MAX_RESPONSE_BYTES / 1e6} MB response limit: request fewer images, a smaller size, or output_format "jpeg" or "webp" with a lower output_compression.`,
    );
  }
  return new Response(scrubbed.changed ? scrubbed.out : rawBytes, {
    status: res.status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...target.headers },
  });
}

export async function decisions(ctx) {
  const { bytes, json } = await readBody(ctx.request, MAX_BODY_BYTES);
  const { provider, model } = routeDecisionModel(json.model);
  ctx.log.provider = provider;
  ctx.log.model = model;
  requireKey(ctx, provider);
  const target = { provider, model, headers: { 'x-router-provider': provider, 'x-router-model': ctx.redact(model) } };

  const timeoutMs = ctx.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const deadline = upstreamDeadline(ctx.request.signal, timeoutMs);
  const started = performance.now();
  let res;
  let text = '';
  let body;
  for (let attempt = 0; attempt < 2; attempt++) {
    ctx.keySlot = attempt + 1;
    const key = attempt === 0 ? ctx.keys[provider].key : ctx.config.providers[provider].fallbackKey;
    try {
      res = await fetch(ctx.config.providers[provider].baseUrl + openai.decisionsPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT, ...openai.authHeaders(key) },
        body: bytes,
        signal: deadline.signal,
        redirect: 'manual',
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
      }
    } catch (err) {
      deadline.clear();
      return failure(ctx, target, err, deadline, timeoutMs);
    } finally {
      ctx.timings.upstream = performance.now() - started;
      ctx.log.upstream_ms = round1(ctx.timings.upstream);
    }
    if (!res.ok) {
      const errText = await readText(res, ERROR_BODY_MAX_BYTES).catch(() => '');
      const info = parseUpstreamError(errText);
      if (attempt === 0 && ctx.config.providers[provider].fallbackKey && retryableBilling(res.status, info, provider) && !deadline.signal.aborted) continue;
      deadline.clear();
      return httpError(ctx, target, res.status, info, res.headers.get('retry-after'));
    }
    let read;
    try {
      read = await readBoundedBytes(res, MAX_UPSTREAM_RESPONSE_BYTES);
    } catch (err) {
      deadline.clear();
      return failure(ctx, target, err, deadline, timeoutMs);
    }
    if (read.tooLarge) {
      deadline.clear();
      return upstreamError(ctx, target, {
        status: 502,
        code: 'response_too_large',
        message: `The ${PROVIDERS[provider].label} response exceeded the ${MAX_UPSTREAM_RESPONSE_BYTES / 1024 / 1024} MiB limit.`,
        upstreamStatus: res.status,
        billable: true,
      });
    }
    text = DECODER.decode(read.bytes);
    body = parseJson(text);
    const err = bodyError(body);
    if (err && !(isObject(body) && Array.isArray(body.answers))) {
      const info = errorInfo(err);
      if (attempt === 0 && ctx.config.providers[provider].fallbackKey && retryableBilling(info.httpCode, info, provider) && !deadline.signal.aborted) continue;
      deadline.clear();
      return httpError(ctx, target, info.httpCode ?? 502, info, null, res.status);
    }
    break;
  }
  deadline.clear();
  const usage = normalizeDecisionUsage(isObject(body) ? body.usage : null);
  recordUsage(ctx, { provider, model, error: false, billable: true, usage, usageFinal: usage !== null });
  return new Response(scrubReply(text, body, ctx.redactor.values), {
    status: res.status,
    headers: { 'content-type': safeContentType(res.headers.get('content-type'), ctx.redact), ...target.headers },
  });
}

export async function responses(ctx) {
  const { bytes, json } = await readBody(ctx.request, MAX_BODY_BYTES);
  if (json.stream === true) {
    throw new GatewayError(400, 'streaming_unsupported', 'Streaming is not supported on /v1/responses.');
  }
  const { provider, model } = routeDecisionModel(json.model);
  ctx.log.provider = provider;
  ctx.log.model = model;
  requireKey(ctx, provider);
  const target = { provider, model, headers: { 'x-router-provider': provider, 'x-router-model': ctx.redact(model) } };

  const timeoutMs = ctx.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const deadline = upstreamDeadline(ctx.request.signal, timeoutMs);
  const started = performance.now();
  let res;
  let text = '';
  let body;
  for (let attempt = 0; attempt < 2; attempt++) {
    ctx.keySlot = attempt + 1;
    const key = attempt === 0 ? ctx.keys[provider].key : ctx.config.providers[provider].fallbackKey;
    try {
      res = await fetch(ctx.config.providers[provider].baseUrl + openai.responsesPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT, ...openai.authHeaders(key) },
        body: bytes,
        signal: deadline.signal,
        redirect: 'manual',
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
      }
    } catch (err) {
      deadline.clear();
      return failure(ctx, target, err, deadline, timeoutMs);
    } finally {
      ctx.timings.upstream = performance.now() - started;
      ctx.log.upstream_ms = round1(ctx.timings.upstream);
    }
    if (!res.ok) {
      const errText = await readText(res, ERROR_BODY_MAX_BYTES).catch(() => '');
      const info = parseUpstreamError(errText);
      if (attempt === 0 && ctx.config.providers[provider].fallbackKey && retryableBilling(res.status, info, provider) && !deadline.signal.aborted) continue;
      deadline.clear();
      return httpError(ctx, target, res.status, info, res.headers.get('retry-after'));
    }
    let read;
    try {
      read = await readBoundedBytes(res, MAX_UPSTREAM_RESPONSE_BYTES);
    } catch (err) {
      deadline.clear();
      return failure(ctx, target, err, deadline, timeoutMs);
    }
    if (read.tooLarge) {
      deadline.clear();
      return upstreamError(ctx, target, {
        status: 502,
        code: 'response_too_large',
        message: `The ${PROVIDERS[provider].label} response exceeded the ${MAX_UPSTREAM_RESPONSE_BYTES / 1024 / 1024} MiB limit.`,
        upstreamStatus: res.status,
        billable: true,
      });
    }
    text = DECODER.decode(read.bytes);
    body = parseJson(text);
    const err = bodyError(body);
    if (err && !(isObject(body) && Array.isArray(body.output))) {
      const info = errorInfo(err);
      if (attempt === 0 && ctx.config.providers[provider].fallbackKey && retryableBilling(info.httpCode, info, provider) && !deadline.signal.aborted) continue;
      deadline.clear();
      return httpError(ctx, target, info.httpCode ?? 502, info, null, res.status);
    }
    break;
  }
  deadline.clear();
  const usage = normalizeResponseUsage(isObject(body) ? body.usage : null);
  recordUsage(ctx, { provider, model, error: false, billable: true, usage, usageFinal: usage !== null });
  return new Response(scrubReply(text, body, ctx.redactor.values), {
    status: res.status,
    headers: { 'content-type': safeContentType(res.headers.get('content-type'), ctx.redact), ...target.headers },
  });
}

/**
 * The upstream call's signal, aborted when the client leaves or `timeoutMs` after the call started
 * (one deadline for the headers and the whole body). The caller clears it once the call is over:
 * an AbortSignal.timeout would still fire, and allocate its error, long after the call.
 * @param {AbortSignal} clientSignal @param {number} timeoutMs
 */
export function upstreamDeadline(clientSignal, timeoutMs) {
  const controller = new AbortController();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    clientSignal.removeEventListener('abort', onClientAbort);
  };
  const onClientAbort = () => {
    clear();
    controller.abort(clientSignal.reason);
  };
  const deadline = {
    signal: controller.signal,
    timedOut: false,
    clear,
  };
  if (clientSignal.aborted) {
    controller.abort(clientSignal.reason);
  } else {
    timer = setTimeout(() => {
      timer = undefined;
      clientSignal.removeEventListener('abort', onClientAbort);
      deadline.timedOut = true;
      controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    }, timeoutMs);
    clientSignal.addEventListener('abort', onClientAbort, { once: true });
  }
  return deadline;
}

/**
 * Read a response body up to `maxBytes` bytes, cancelling immediately if an uncompressed
 * Content-Length or streamed bytes exceed `maxBytes`.
 * @param {Response} res @param {number} maxBytes
 * @returns {Promise<{bytes: Uint8Array, tooLarge: boolean}>}
 */
export async function readBoundedBytes(res, maxBytes) {
  const encoding = res.headers.get('content-encoding');
  const declared = res.headers.get('content-length');
  if (!encoding && declared && /^\d{1,15}$/.test(declared) && Number(declared) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return { bytes: new Uint8Array(0), tooLarge: true };
  }
  if (!res.body) return { bytes: new Uint8Array(0), tooLarge: false };
  const reader = res.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return { bytes: new Uint8Array(0), tooLarge: true };
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  if (size === 0) return { bytes: new Uint8Array(0), tooLarge: false };
  return { bytes: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size), tooLarge: false };
}

/** Read at most `max` bytes of a response body as text. @param {Response} res @param {number} max */
export async function readText(res, max) {
  if (!res.body || max <= 0) return '';
  const reader = res.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = max - size;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        size = max;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  if (size === 0) return '';
  return DECODER.decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size));
}

/**
 * Upstream HTTP error (or a 2xx error body) -> mapped upstream_error response.
 * @param {any} ctx @param {Target} target @param {number} status @param {UpstreamErrorInfo} info
 * @param {string | null} retryAfter @param {number} [upstreamStatus]
 */
export function httpError(ctx, target, status, info, retryAfter, upstreamStatus = status) {
  const reason = classifyFallback({ provider: target.provider, status, info, aborted: ctx.request.signal.aborted });
  if (reason) target.failure = { reason, retryAfter };
  const mapped = mapUpstreamStatus(target.provider, status, info);
  const upstreamMessage = info.message ?? `HTTP ${upstreamStatus}`;
  const message =
    mapped.code === 'provider_auth_failed'
      ? `The ${PROVIDERS[target.provider].label} API rejected the router's API key for this provider (${upstreamMessage}).`
      : upstreamMessage;
  return upstreamError(ctx, target, {
    status: mapped.status,
    code: mapped.code ?? info.code ?? 'provider_error',
    message,
    upstreamStatus,
    headers: retryAfter && RETRY_AFTER.test(retryAfter.trim()) ? { 'retry-after': retryAfter.trim() } : {},
    billable: false,
  });
}

/**
 * A failed fetch or body read: client gone, timeout, or unreachable/broken connection.
 * @param {any} ctx @param {Target} target @param {unknown} err @param {{timedOut: boolean}} deadline @param {number} timeoutMs
 */
export function failure(ctx, target, err, deadline, timeoutMs) {
  if (ctx.request.signal.aborted) return clientGone(ctx, target);
  target.failure = { reason: classifyFallback({ network: true }), retryAfter: null };
  if (deadline.timedOut) {
    const message = `${PROVIDERS[target.provider].label} did not respond within ${Math.round(timeoutMs / 1000)} s.`;
    return upstreamError(ctx, target, { status: 504, code: 'upstream_timeout', message, billable: true });
  }
  const cause = /** @type {any} */ (err)?.cause;
  const message = /redirect/i.test(String(cause?.message ?? cause ?? ''))
    ? `${PROVIDERS[target.provider].label} answered with a redirect, which the gateway never follows.`
    : `Could not reach ${PROVIDERS[target.provider].label}.`;
  return upstreamError(ctx, target, { status: 502, code: 'upstream_unreachable', message, billable: false });
}

/**
 * @param {any} ctx
 * @param {Target} target
 * @param {{status: number, code: string, message: string, upstreamStatus?: number, headers?: Record<string, string>, billable: boolean}} e
 */
export function upstreamError(ctx, target, { status, code, message, upstreamStatus, headers = {}, billable }) {
  const scrubbed = truncate(ctx.redact(message));
  code = ctx.redact(code);
  ctx.error = { status, code, recorded: true };
  ctx.events.record({ kind: 'upstream', code, status, upstream_status: upstreamStatus, provider: target.provider, model: target.model });
  recordUsage(ctx, { provider: target.provider, model: target.model, error: true, billable, usage: null, usageFinal: false });
  const envelope = errorEnvelope({ message: scrubbed, code, type: 'upstream_error', provider: target.provider, upstream_status: upstreamStatus });
  return jsonResponse(status, envelope, { ...target.headers, 'x-router-error-source': 'upstream', ...headers });
}

/** The client went away before the upstream answered: nothing to send, no event. @param {any} ctx @param {Target} target */
function clientGone(ctx, target) {
  ctx.error = { status: 499, code: 'client_disconnected', recorded: true };
  recordUsage(ctx, { provider: target.provider, model: target.model, error: false, billable: true, usage: null, usageFinal: false });
  return jsonResponse(499, errorEnvelope({ message: 'Client disconnected.', code: 'client_disconnected' }), target.headers);
}

/**
 * Relay an upstream event stream as OpenAI chat.completion.chunk events. Ends with `[DONE]` only
 * when the upstream completed; an in-stream error, a broken or truncated stream, or a timeout ends
 * it with one error chunk and no `[DONE]`. Usage, events and the log line are written once, at the end.
 * @param {any} ctx @param {Target} target @param {ReturnType<typeof prepare>} up @param {Response} res
 * @param {ReturnType<typeof upstreamDeadline>} deadline client disconnect or upstream timeout, cleared when the stream is finished
 * @param {number} timeoutMs
 */
async function relayStream(ctx, target, up, res, deadline, timeoutMs) {
  const { provider, model } = target;
  const { signal } = deadline;
  const tap =
    provider === 'claude'
      ? claude.createStreamTranslator({ model, created: Math.floor(ctx.now() / 1000), includeUsage: up.includeUsage, checkEmbeddedError: Boolean(target.automatic) })
      : createRelay({ stripUsageOnly: up.stripUsageOnly, normalize: PASSTHROUGH[provider].usage, model: target.automatic || provider === 'morph' ? model : undefined });
  const reader = /** @type {ReadableStream<Uint8Array>} */ (res.body).getReader();
  const parser = createSSEParser();
  const scrubber = createStreamScrubber(ctx.redactor.values);
  let settled = false;
  let committed = false;
  let preCommit = '';
  /** @type {(v?: unknown) => void} */
  let settle = () => {};
  ctx.waitUntil(new Promise((resolve) => (settle = resolve)));
  ctx.deferLog = true;

  /** @param {{kind: 'done'} | {kind: 'aborted'} | {kind: 'error', code: string, message: string}} outcome */
  const finish = (outcome) => {
    if (settled) return;
    settled = true;
    signal.removeEventListener('abort', onAbort);
    deadline.clear();
    if (outcome.kind === 'error') {
      ctx.error = { status: 200, code: outcome.code, recorded: true };
      ctx.events.record({ kind: 'upstream', code: outcome.code, status: 200, provider, model });
    } else if (outcome.kind === 'aborted') {
      ctx.error = { status: 200, code: 'client_disconnected', recorded: true };
    }
    recordUsage(ctx, { provider, model, error: outcome.kind === 'error', billable: true, usage: tap.usage, usageFinal: tap.usageFinal });
    if (target.automatic && target.failure) ctx.deferLog = false;
    else ctx.finishLog(200);
    settle();
  };
  /** @param {string} code @param {string} message */
  const errorChunk = (code, message) => {
    code = ctx.redact(code);
    const scrubbed = truncate(ctx.redact(message));
    return { text: serializeJson(errorEnvelope({ message: scrubbed, code, type: 'upstream_error', provider })), code, message: scrubbed };
  };
  const timeoutChunk = () => errorChunk('upstream_timeout', `${PROVIDERS[provider].label} did not finish within ${Math.round(timeoutMs / 1000)} s.`);
  // Finish (usage, event, log line, waitUntil) as soon as the client leaves or the timeout fires,
  // even if the runtime never pulls or cancels the body again. A later pull still ends the body.
  function onAbort() {
    if (ctx.request.signal.aborted) return finish({ kind: 'aborted' });
    const e = timeoutChunk();
    if (target.automatic && !committed) target.failure = { reason: classifyFallback({ network: true }), retryAfter: null };
    finish({ kind: 'error', code: e.code, message: e.message });
  }
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  /** @param {ReadableStreamDefaultController<Uint8Array>} controller @param {string} out @param {Parameters<typeof finish>[0]} outcome */
  const end = (controller, out, outcome) => {
    const payload = committed && preCommit ? preCommit + out : out;
    preCommit = '';
    try {
      if (payload) {
        controller.enqueue(ENCODER.encode(payload));
        committed = true;
      }
      controller.close();
    } catch {
      // the client already cancelled
    }
    finish(outcome);
    reader.cancel().catch(() => {});
  };

  const body = new ReadableStream(
    {
      async pull(controller) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            let out = '';
            for (const item of done ? parser.end() : parser.push(value)) {
              const step = tap.onItem(item);
              if (step.out) {
                if (!step.out.startsWith(':')) committed = true;
                out += scrubber.push(step.out, step.json);
              }
              if (step.error) {
                // Normalized and scrubbed; anything after it (including a [DONE]) is dropped.
                const info = errorInfo(step.error);
                const reason = classifyFallback({ provider, status: info.httpCode, info });
                if (target.automatic && !committed && reason) target.failure = { reason, retryAfter: res.headers.get('retry-after') };
                const special = info.httpCode ? mapUpstreamStatus(provider, info.httpCode, info).code : null;
                const e = errorChunk(special ?? info.code ?? 'provider_error', info.message ?? 'Upstream stream error.');
                return end(controller, out + scrubber.end() + e.text, { kind: 'error', code: e.code, message: e.message });
              }
              if (step.done) return end(controller, out + scrubber.end() + DONE, { kind: 'done' });
            }
            if (done) {
              if (target.automatic && !committed) target.failure = { reason: classifyFallback({ network: true }), retryAfter: res.headers.get('retry-after') };
              const e = errorChunk('upstream_stream_incomplete', `The ${PROVIDERS[provider].label} stream ended before it completed.`);
              return end(controller, out + scrubber.end() + e.text, { kind: 'error', code: e.code, message: e.message });
            }
            if (out) {
              if (target.automatic && !committed) {
                if (preCommit.length < 16384) preCommit += out;
                continue;
              }
              const payload = preCommit ? preCommit + out : out;
              preCommit = '';
              return controller.enqueue(ENCODER.encode(payload));
            }
          }
        } catch (err) {
          if (ctx.request.signal.aborted) return end(controller, '', { kind: 'aborted' });
          if (err instanceof SSELimitError) {
            const e = errorChunk('response_too_large', `The ${PROVIDERS[provider].label} stream event exceeded the size limit.`);
            return end(controller, scrubber.end() + e.text, { kind: 'error', code: e.code, message: e.message });
          }
          if (target.automatic && !committed) target.failure = { reason: classifyFallback({ network: true }), retryAfter: res.headers.get('retry-after') };
          const e = deadline.timedOut ? timeoutChunk() : errorChunk('upstream_stream_incomplete', `The ${PROVIDERS[provider].label} stream broke before it completed.`);
          end(controller, scrubber.end() + e.text, { kind: 'error', code: e.code, message: e.message });
        }
      },
      cancel() {
        finish({ kind: 'aborted' });
        reader.cancel().catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
  let output = body;
  if (target.automatic) {
    const primed = body.getReader();
    const first = await primed.read();
    if (target.failure) {
      await primed.cancel().catch(() => {});
      return jsonResponse(502, errorEnvelope({ message: 'Upstream stream failed before commitment.', code: 'provider_error' }), target.headers);
    }
    let initial = first;
    output = new ReadableStream({
      async pull(controller) {
        const next = initial ?? await primed.read();
        initial = null;
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel() { return primed.cancel(); },
    }, { highWaterMark: 0 });
  }
  return new Response(output, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8', ...target.headers } });
}

/** GET /v1/models: known models of configured providers. @param {any} ctx */
export function listModels(ctx) {
  const data = modelList((provider) => Boolean(ctx.keys[provider]?.configured));
  if (AUTOMATIC_CHAIN.some((step) => ctx.keys[step.provider]?.configured)) {
    data.push({ id: 'automatic', object: 'model', created: 0, owned_by: 'router', description: AUTOMATIC_CHAIN.map((step) => step.model).join(' then ') + '; fallback only on unavailability, rate limits or exhausted quota. Requests with tools skip gpt-6-astra.' });
  }
  return jsonResponse(200, { object: 'list', data });
}

/**
 * Verify a key against the provider's model-list endpoint (no token spend): `true` on 2xx, `false`
 * when the provider refused the key (a 4xx other than 408/429), `null` when it could not judge it
 * (408, 429, 5xx). Network failures throw (the caller treats them as `null`).
 * @param {'claude' | 'gemini' | 'openrouter' | 'openai' | 'morph'} provider
 * @param {string} key
 * @param {any} ctx
 * @returns {Promise<{verified: boolean | null, upstream_status: number}>}
 */
export async function verifyProviderKey(provider, key, ctx) {
  const adapter = provider === 'claude' ? claude : PASSTHROUGH[provider];
  const { url, headers } = adapter.verifyRequest(ctx.config.providers[provider].baseUrl, key);
  const signal = AbortSignal.any([AbortSignal.timeout(VERIFY_TIMEOUT_MS), ctx.request.signal]);
  const res = await fetch(url, { headers: { 'user-agent': USER_AGENT, ...headers }, redirect: 'manual', signal });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
  }
  await res.body?.cancel().catch(() => {});
  const refused = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
  return { verified: res.ok ? true : refused ? false : null, upstream_status: res.status };
}
