import { performance } from 'node:perf_hooks';
import { GatewayError, jsonResponse, readBody } from './http.js';
import {
  MAX_BODY_BYTES,
  UPSTREAM_TIMEOUT_MS,
  USER_AGENT,
  failure,
  httpError,
  isObject,
  parseJson,
  parseUpstreamError,
  readBoundedBytes,
  readText,
  requireKey,
  round1,
  upstreamDeadline,
  upstreamError,
} from './proxy.js';
import { bodyError, gemini } from './providers/passthrough.js';
import { scrubMediaData, scrubParsed } from './redact.js';
import { retryableBilling, routeMediaModel } from './routing.js';
import { mediaBlocks, normalizeImageUsage, normalizeInteractionUsage, recordUsage } from './usage.js';

export const MAX_MEDIA_RESPONSE_BYTES = 16 * 1024 * 1024;
const DECODER = new TextDecoder();
const INTERACTIONS_PATH = '/v1beta/interactions';
const API_REVISION = '2026-05-20';
const ERROR_BODY_MAX_BYTES = 64 * 1024;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const FILE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DOWNLOAD_HOST = /(?:^|\.)(?:googleapis|googleusercontent)\.com$/;
const SAFE_PARAM_NAME = /^[A-Za-z0-9_.\[\]-]{1,64}$/;
const MAX_DROPPED_PARAMS = 16;
const MAX_DROPPED_HEADER_BYTES = 256;

/** @param {string[]} names @param {(s: unknown) => string} redact */
function formatDroppedParams(names, redact) {
  const out = [];
  const seen = new Set();
  let bytes = 0;
  let omitted = false;
  for (const raw of names) {
    const scrubbed = redact(raw);
    const safe = SAFE_PARAM_NAME.test(scrubbed) ? scrubbed : '[invalid]';
    if (seen.has(safe)) continue;
    const nextBytes = bytes + (out.length ? 2 : 0) + safe.length;
    if (out.length >= MAX_DROPPED_PARAMS || nextBytes > MAX_DROPPED_HEADER_BYTES) {
      omitted = true;
      break;
    }
    seen.add(safe);
    out.push(safe);
    bytes = nextBytes;
  }
  if (omitted) out.push('...');
  return out.join(', ');
}

const MEDIA_BLOCK_TYPES = new Set(['image', 'audio', 'video']);

const authHeaders = (key) => ({ 'x-goog-api-key': key });

function scrubMedia(body, values) {
  let changed = false;
  const scrubBlock = (block) => {
    if (!isObject(block) || !MEDIA_BLOCK_TYPES.has(block.type) || typeof block.data !== 'string') {
      const r = scrubParsed(block, values);
      if (r.changed) changed = true;
      return r.safe;
    }
    const { data, ...rest } = block;
    const safeRest = scrubParsed(rest, values);
    const safeData = scrubMediaData(data, values);
    if (!safeRest.changed && safeData === data) return block;
    changed = true;
    return { .../** @type {Record<string, unknown>} */ (safeRest.safe), data: safeData };
  };
  if (!Array.isArray(body.steps)) return scrubParsed(body, values);
  const { steps, ...rest } = body;
  const safeRest = scrubParsed(rest, values);
  if (safeRest.changed) changed = true;
  const safeSteps = steps.map((step) => {
    if (!isObject(step) || !Array.isArray(step.content)) {
      const r = scrubParsed(step, values);
      if (r.changed) changed = true;
      return r.safe;
    }
    const { content, ...stepRest } = step;
    const safeStepRest = scrubParsed(stepRest, values);
    let contentChanged = false;
    const safeContent = content.map((block) => {
      const safe = scrubBlock(block);
      if (safe !== block) contentChanged = true;
      return safe;
    });
    if (!safeStepRest.changed && !contentChanged) return step;
    changed = true;
    return { .../** @type {Record<string, unknown>} */ (safeStepRest.safe), content: safeContent };
  });
  return changed ? { safe: { .../** @type {Record<string, unknown>} */ (safeRest.safe), steps: safeSteps }, changed: true } : { safe: body, changed: false };
}

async function createInteraction(ctx, target, payload) {
  const { provider } = target;
  const settings = ctx.config.providers[provider];
  const timeoutMs = ctx.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const deadline = upstreamDeadline(ctx.request.signal, timeoutMs);
  const started = performance.now();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      ctx.keySlot = attempt + 1;
      const key = attempt === 0 ? ctx.keys[provider].key : settings.fallbackKey;
      let res;
      let read = null;
      try {
        res = await fetch(settings.baseUrl + INTERACTIONS_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT, 'api-revision': API_REVISION, ...authHeaders(key) },
          body: payload,
          signal: deadline.signal,
          redirect: 'manual',
        });
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => {});
          throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
        }
        read = res.ok ? await readBoundedBytes(res, MAX_MEDIA_RESPONSE_BYTES) : null;
      } catch (err) {
        return { error: failure(ctx, target, err, deadline, timeoutMs) };
      } finally {
        ctx.timings.upstream = performance.now() - started;
        ctx.log.upstream_ms = round1(ctx.timings.upstream);
      }
      if (read?.tooLarge) {
        recordUsage(ctx, { provider, model: target.model, error: true, billable: true, usage: null, usageFinal: false });
        throw new GatewayError(
          502,
          'response_too_large',
          `The generated media exceeds the ${MAX_MEDIA_RESPONSE_BYTES / 1024 / 1024} MiB response limit: ask for a smaller size, or for video set response_format.delivery to "uri" and download it from /v1/files/{id}/content.`,
        );
      }
      const text = read ? DECODER.decode(read.bytes) : '';
      const body = res.ok ? parseJson(text) : undefined;
      const embedded = bodyError(body);
      if (!res.ok || (embedded && !Array.isArray(body?.steps))) {
        const info = parseUpstreamError(res.ok ? text : await readText(res, ERROR_BODY_MAX_BYTES).catch(() => ''));
        const status = res.ok ? info.httpCode ?? 502 : res.status;
        if (attempt === 0 && settings.fallbackKey && retryableBilling(status, info, provider) && !deadline.signal.aborted) continue;
        return { error: httpError(ctx, target, status, info, res.headers.get('retry-after'), res.status) };
      }
      if (!isObject(body)) {
        return { error: upstreamError(ctx, target, { status: 502, code: 'provider_error', message: 'Unreadable response from the Gemini Interactions API.', upstreamStatus: res.status, billable: true }) };
      }
      return { body, rawBytes: read.bytes };
    }
  } finally {
    deadline.clear();
  }
}

export async function interactions(ctx) {
  const { bytes, json } = await readBody(ctx.request, MAX_BODY_BYTES);
  for (const name of ['agent', 'agent_config', 'environment', 'webhook_config']) {
    if (Object.hasOwn(json, name)) throw new GatewayError(400, 'unsupported_parameter', `"${name}" is not supported on /v1/interactions.`);
  }
  for (const name of ['stream', 'background']) {
    if (json[name] === true) throw new GatewayError(400, 'unsupported_parameter', `"${name}" is not supported on /v1/interactions: omit it.`);
  }
  const { provider, model } = routeMediaModel(json.model);
  ctx.log.provider = provider;
  ctx.log.model = model;
  requireKey(ctx, provider);
  const target = { provider, model, headers: { 'x-router-provider': provider, 'x-router-model': ctx.redact(model) } };
  const { error, body, rawBytes } = await createInteraction(ctx, target, bytes);
  if (error) return error;
  const usage = normalizeInteractionUsage(body);
  recordUsage(ctx, { provider, model, error: false, billable: true, usage, usageFinal: usage !== null });
  const { safe, changed } = scrubMedia(body, ctx.redactor.values);
  return changed
    ? jsonResponse(200, safe, target.headers)
    : new Response(rawBytes, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', ...target.headers } });
}

export async function geminiImages(ctx, target, json) {
  if (typeof json.prompt !== 'string' || json.prompt.trim() === '') {
    throw new GatewayError(400, 'invalid_parameter', 'Image generation needs a non-empty "prompt".');
  }
  const up = gemini.prepareImages(json);
  if (up.adjusted.length) target.headers['x-router-adjusted-params'] = up.adjusted.join(', ');
  if (up.dropped.length) {
    const formatted = formatDroppedParams(up.dropped, ctx.redact);
    if (formatted) target.headers['x-router-dropped-params'] = formatted;
  }
  const { error, body } = await createInteraction(ctx, target, up.payload);
  if (error) return error;
  const { provider, model } = target;
  const images = mediaBlocks(body, 'image').filter((block) => typeof block.data === 'string' && block.data.length > 0 && block.data.length % 4 === 0 && BASE64.test(block.data));
  const interactionUsage = normalizeInteractionUsage(body);
  if (images.length === 0) {
    recordUsage(ctx, { provider, model, error: true, billable: true, usage: interactionUsage, usageFinal: interactionUsage !== null });
    return ctx.fail(502, 'no_image_returned', 'Gemini returned no image. The prompt may have been blocked by its safety filter.', target.headers);
  }
  const usage = interactionUsage && {
    input_tokens: interactionUsage.prompt_tokens,
    output_tokens: interactionUsage.completion_tokens,
    total_tokens: interactionUsage.prompt_tokens + interactionUsage.completion_tokens,
    output_tokens_details: {
      text_tokens: interactionUsage.text_output_tokens,
      image_tokens: interactionUsage.completion_tokens - interactionUsage.text_output_tokens,
    },
  };
  const recorded = normalizeImageUsage(usage, images.length);
  recordUsage(ctx, { provider, model, error: false, billable: true, usage: recorded, usageFinal: recorded !== null });
  return jsonResponse(200, {
    created: Math.floor(ctx.now() / 1000),
    output_format: images[0].mime_type === 'image/png' ? 'png' : images[0].mime_type === 'image/webp' ? 'webp' : 'jpeg',
    data: images.map((block) => ({ b64_json: scrubMediaData(block.data, ctx.redactor.values, true) })),
    ...(usage ? { usage } : {}),
  }, target.headers);
}

async function requestFile(ctx, suffix) {
  const { id } = ctx.params;
  if (!FILE_ID.test(id)) throw new GatewayError(400, 'invalid_parameter', 'Invalid file id.');
  const provider = 'gemini';
  ctx.log.provider = provider;
  requireKey(ctx, provider);
  const target = { provider, model: undefined, headers: { 'x-router-provider': provider } };
  const timeoutMs = ctx.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const deadline = upstreamDeadline(ctx.request.signal, timeoutMs);
  const settings = ctx.config.providers[provider];
  const keys = [ctx.keys[provider].key, settings.fallbackKey].filter(Boolean);
  let res;
  let info;
  try {
    for (const key of keys) {
      const options = { signal: deadline.signal, redirect: 'manual' };
      res = await fetch(`${settings.baseUrl}/v1beta/files/${id}${suffix}`, { ...options, headers: { 'user-agent': USER_AGENT, ...authHeaders(key) } });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        const next = URL.parse(res.headers.get('location') ?? '');
        if (next?.protocol !== 'https:' || !DOWNLOAD_HOST.test(next.hostname)) throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
        res = await fetch(next, { ...options, headers: { 'user-agent': USER_AGENT } });
      }
      if (res.ok) return { res, target, deadline, timeoutMs };
      info = parseUpstreamError(await readText(res, ERROR_BODY_MAX_BYTES).catch(() => ''));
      if (deadline.signal.aborted || (res.status !== 403 && res.status !== 404 && !retryableBilling(res.status, info, provider))) break;
    }
  } catch (err) {
    deadline.clear();
    return { error: fileFailure(ctx, target, deadline, err) };
  }
  deadline.clear();
  return { error: ctx.fail(res.status === 403 || res.status === 404 ? 404 : 502, res.status === 403 || res.status === 404 ? 'file_not_found' : 'provider_error', info.message ?? 'Gemini could not return the file.', target.headers) };
}

function fileFailure(ctx, target, deadline, err) {
  if (deadline.timedOut) return ctx.fail(504, 'upstream_timeout', 'Gemini did not return the file in time.', target.headers);
  if (ctx.request.signal.aborted) return ctx.fail(499, 'client_closed_request', 'The client closed the request.', target.headers);
  return ctx.fail(502, 'provider_unreachable', `Could not read the file from Gemini${err?.cause?.message === 'unexpected redirect' ? ': unexpected redirect' : ''}.`, target.headers);
}

export async function fileStatus(ctx) {
  const { res, error, target, deadline } = await requestFile(ctx, '');
  if (error) return error;
  let body;
  try {
    body = parseJson(await readText(res, ERROR_BODY_MAX_BYTES));
  } catch (err) {
    return fileFailure(ctx, target, deadline, err);
  } finally {
    deadline.clear();
  }
  if (!isObject(body)) return ctx.fail(502, 'provider_error', 'Unreadable file status from Gemini.', target.headers);
  const { state = null, mimeType = null, sizeBytes = null } = body;
  return jsonResponse(200, scrubParsed({ id: ctx.params.id, object: 'file', state, mime_type: mimeType, size_bytes: sizeBytes === null ? null : Number(sizeBytes) }, ctx.redactor.values).safe, target.headers);
}

export async function fileContent(ctx) {
  const { res, error, target, deadline } = await requestFile(ctx, ':download?alt=media');
  if (error) return error;
  const scrubbedType = ctx.redact(res.headers.get('content-type') ?? '');
  const headers = {
    'content-type': /^(?:video|audio|image)\/[a-z0-9.+-]{1,64}$/i.test(scrubbedType) ? scrubbedType : 'application/octet-stream',
    'content-disposition': 'attachment',
    'x-content-type-options': 'nosniff',
    ...target.headers,
  };
  const length = res.headers.get('content-length');
  if (length && /^\d{1,15}$/.test(length) && !res.headers.get('content-encoding')) headers['content-length'] = length;
  let body = null;
  if (res.body) {
    const { readable, writable } = new TransformStream();
    res.body.pipeTo(writable, { signal: deadline.signal }).catch(() => {}).finally(() => deadline.clear());
    body = readable;
  } else {
    deadline.clear();
  }
  return new Response(body, { status: 200, headers });
}
