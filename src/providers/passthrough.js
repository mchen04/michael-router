// Gemini and OpenRouter pass-through specifics (DESIGN §5.4). Request bodies are forwarded as the
// client sent them, except that a streaming Gemini request gets `stream_options.include_usage`.
import { modelInfo } from '../pricing.js';
import { GatewayError } from '../http.js';
import { serializeComment, serializeEvent } from '../sse.js';
import { normalizeUsage } from '../usage.js';

/** Gemini answers 400 (not 401) when the API key itself is invalid or expired. */
const GEMINI_KEY_INVALID = /API key not valid|API key expired|API_KEY_INVALID/i;
const IMAGE_BUDGET_BYTES = 3_000_000;
const PNG_BYTES_PER_PIXEL = 3;
const COMPRESSED_BYTES_PER_PIXEL = 0.5;
const AUTO_IMAGE_PIXELS = 1536 * 1024;
const DEFAULT_IMAGE_COMPRESSION = 80;

/** @param {unknown} v @returns {v is Record<string, any>} */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** @param {string} key */
const bearer = (key) => ({ authorization: `Bearer ${key}` });

/**
 * The `error` object of an OpenAI-style body (`{error}` or Gemini's `[{error}]`), if any.
 * @param {unknown} json
 * @returns {Record<string, any> | null}
 */
export function bodyError(json) {
  const v = Array.isArray(json) ? json[0] : json;
  return isObject(v) && isObject(v.error) ? v.error : null;
}

/**
 * @typedef {{
 *   chatPath: string,
 *   authHeaders: (key: string) => Record<string, string>,
 *   verifyRequest: (baseUrl: string, key: string) => {url: string, headers: Record<string, string>},
 *   keyInvalid: (status: number, error: {message?: string, reasons?: string[]}) => boolean,
 *   prepare: (body: Record<string, any>, bytes: Uint8Array) => {payload: Uint8Array | string, stream: boolean, stripUsageOnly: boolean},
 *   usage: (u: unknown) => import('../pricing.js').Usage | null,
 * }} PassthroughProvider
 */

/**
 * Gemini usage. Whether `completion_tokens` includes thinking tokens is not documented for the
 * OpenAI-compatible endpoint, while `total_tokens` includes them: bill output as
 * max(completion_tokens, total_tokens − prompt_tokens) and count the difference as reasoning.
 * @param {unknown} u
 */
function geminiUsage(u) {
  const usage = normalizeUsage(u);
  if (!usage) return null;
  const total = /** @type {Record<string, any>} */ (u).total_tokens;
  const hidden = Number.isSafeInteger(total) ? total - usage.prompt_tokens - usage.completion_tokens : 0;
  if (hidden <= 0) return usage;
  return { ...usage, completion_tokens: usage.completion_tokens + hidden, reasoning_tokens: Math.max(usage.reasoning_tokens, hidden) };
}

function prepareChat(body, bytes) {
  if (body.stream !== true) return { payload: bytes, stream: false, stripUsageOnly: false };
  const asked = body.stream_options?.include_usage === true;
  const streamOptions = isObject(body.stream_options) ? body.stream_options : {};
  const payload = JSON.stringify({ ...body, stream_options: { ...streamOptions, include_usage: true } });
  return { payload, stream: true, stripUsageOnly: !asked };
}

/**
 * An Images API body whose base64 response stays under Vercel's 4.5 MB limit: jpeg (webp with a
 * transparent background) at compression 80 unless the client chose a format, and `n` capped by
 * an estimated image size. `adjusted` names each changed field with its new value.
 * @param {Record<string, any>} body
 * @returns {{payload: string, adjusted: string[]}}
 */
function prepareImages(body) {
  const request = { ...body };
  const adjusted = [];
  if (!Object.hasOwn(request, 'output_format')) {
    request.output_format = request.background === 'transparent' ? 'webp' : 'jpeg';
    adjusted.push(`output_format=${request.output_format}`);
    if (!Object.hasOwn(request, 'output_compression')) {
      request.output_compression = DEFAULT_IMAGE_COMPRESSION;
      adjusted.push(`output_compression=${DEFAULT_IMAGE_COMPRESSION}`);
    }
  }
  if (request.size !== undefined && request.size !== null && typeof request.size !== 'string') {
    throw new GatewayError(400, 'invalid_parameter', 'size must be a string.');
  }
  const size = typeof request.size === 'string' ? /^(\d{1,5})x(\d{1,5})$/.exec(request.size) : null;
  const pixels = size ? Number(size[1]) * Number(size[2]) : AUTO_IMAGE_PIXELS;
  const perPixel = ['jpeg', 'webp'].includes(request.output_format) ? COMPRESSED_BYTES_PER_PIXEL : PNG_BYTES_PER_PIXEL;
  const maxImages = Math.max(1, Math.floor(IMAGE_BUDGET_BYTES / (pixels * perPixel)));
  if (Number.isInteger(request.n) && request.n > maxImages) {
    request.n = maxImages;
    adjusted.push(`n=${maxImages}`);
  }
  return { payload: JSON.stringify(request), adjusted };
}

const ASPECT_RATIOS = ['1:1', '1:4', '4:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
const IMAGE_SIZES = ['1K', '2K', '4K', '8K'];
const GEMINI_IMAGE_FIELDS = new Set(['model', 'prompt', 'n', 'size', 'output_format', 'background', 'aspect_ratio', 'image_size', 'response_format', 'stream', 'user']);

function nearestRatio(width, height) {
  const distance = (ratio) => {
    const [w, h] = ratio.split(':').map(Number);
    return Math.abs(Math.log((width / height) / (w / h)));
  };
  return ASPECT_RATIOS.reduce((best, ratio) => (distance(ratio) < distance(best) ? ratio : best));
}

function prepareGeminiImages(body) {
  const adjusted = [];
  const format = { type: 'image' };
  const transparent = body.background === 'transparent';
  const wanted = body.output_format ?? (transparent ? 'png' : 'jpeg');
  const output = transparent || wanted === 'png' ? 'png' : 'jpeg';
  format.mime_type = `image/${output}`;
  if (body.output_format !== output) adjusted.push(`output_format=${output}`);
  if (['opaque', 'transparent'].includes(body.background)) format.background = body.background;
  if (body.size !== undefined && body.size !== null && typeof body.size !== 'string') {
    throw new GatewayError(400, 'invalid_parameter', 'size must be auto, WIDTHxHEIGHT, 1K, 2K, 4K or 8K for Gemini image models.');
  }
  const size = body.size ?? 'auto';
  const pixels = /^(\d{1,5})x(\d{1,5})$/.exec(size);
  if (IMAGE_SIZES.includes(size)) format.image_size = size;
  else if (pixels && Number(pixels[1]) > 0 && Number(pixels[2]) > 0) {
    const [width, height] = [Number(pixels[1]), Number(pixels[2])];
    const edge = Math.max(width, height);
    format.aspect_ratio = nearestRatio(width, height);
    format.image_size = edge <= 1536 ? '1K' : edge <= 3072 ? '2K' : edge <= 6144 ? '4K' : '8K';
    adjusted.push(`aspect_ratio=${format.aspect_ratio}`, `image_size=${format.image_size}`);
  } else if (size !== 'auto') {
    throw new GatewayError(400, 'invalid_parameter', 'size must be auto, WIDTHxHEIGHT, 1K, 2K, 4K or 8K for Gemini image models.');
  }
  if (typeof body.aspect_ratio === 'string') format.aspect_ratio = body.aspect_ratio;
  if (typeof body.image_size === 'string') format.image_size = body.image_size;
  if (body.n !== undefined && body.n !== 1) adjusted.push('n=1');
  return {
    payload: JSON.stringify({ model: body.model, input: body.prompt, store: false, response_format: format }),
    adjusted,
    dropped: Object.keys(body).filter((name) => !GEMINI_IMAGE_FIELDS.has(name)),
  };
}

function defaultEffort(body, native = false) {
  return native || Object.hasOwn(body, 'reasoning_effort') ? body : { ...body, reasoning_effort: 'medium' };
}

/** @type {PassthroughProvider} */
export const gemini = {
  chatPath: '/v1beta/openai/chat/completions',
  authHeaders: bearer,
  verifyRequest: (baseUrl, key) => ({ url: `${baseUrl}/v1beta/openai/models`, headers: bearer(key) }),
  keyInvalid: (status, { message = '', reasons = [] }) => status === 400 && (GEMINI_KEY_INVALID.test(message) || reasons.includes('API_KEY_INVALID')),
  prepare(body, bytes) {
    const thinking = body.extra_body?.google?.thinking_config;
    const native = isObject(thinking) && (Object.hasOwn(thinking, 'thinking_level') || Object.hasOwn(thinking, 'thinking_budget'));
    const request = defaultEffort(body, native);
    return prepareChat(request, request === body ? bytes : JSON.stringify(request));
  },
  usage: geminiUsage,
  prepareImages: prepareGeminiImages,
};

export const openai = {
  chatPath: '/v1/chat/completions',
  authHeaders: bearer,
  verifyRequest: (baseUrl, key) => ({ url: `${baseUrl}/v1/models`, headers: bearer(key) }),
  keyInvalid: () => false,
  prepare(body, bytes) {
    const native = isObject(body.reasoning) && Object.hasOwn(body.reasoning, 'effort');
    let request = defaultEffort(body, native || modelInfo('openai', body.model)?.reasoning_effort === false);
    if (Object.hasOwn(request, 'max_tokens')) {
      const { max_tokens: maxTokens, ...rest } = request;
      request = Object.hasOwn(rest, 'max_completion_tokens') ? rest : { ...rest, max_completion_tokens: maxTokens };
    }
    return prepareChat(request, request === body ? bytes : JSON.stringify(request));
  },
  usage: normalizeUsage,
  imagesPath: '/v1/images/generations',
  decisionsPath: '/v1/decisions',
  responsesPath: '/v1/responses',
  prepareImages,
};

const OPENROUTER_BLOCKED_FIELDS = new Set([
  'models',
  'route',
  'plugins',
  'preset',
  'presets',
  'web_search_options',
  'web_search',
  'x_search',
  'search_parameters',
  'image_config',
  'audio',
  'output_modalities',
  'server_tool_config',
  'built_in_tools',
  'server_tools',
  'max_tool_calls',
  'stop_server_tools_when',
  'max_price',
  'extra_body',
  'input',
]);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TOOL_CHOICE_STRINGS = new Set(['auto', 'none', 'required']);
const TEXT_PART_KEYS = new Set(['type', 'text', 'cache_control']);
const IMAGE_PART_KEYS = new Set(['type', 'image_url', 'cache_control']);
const IMAGE_URL_OBJ_KEYS = new Set(['url', 'detail']);

/** @param {unknown} name */
const validClientToolName = (name) => typeof name === 'string' && name.length > 0 && !name.includes(':');

/** @param {unknown} raw */
function safeOpenRouterImageUrl(raw) {
  const url = typeof raw === 'string' ? raw : isObject(raw) && Object.keys(raw).every((k) => IMAGE_URL_OBJ_KEYS.has(k)) && typeof raw.url === 'string' ? raw.url : null;
  if (!url) return false;
  if (/^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(url)) return true;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !/\.pdf$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/** @param {Record<string, any>} body */
function assertOpenRouterFreeRequest(body) {
  for (const key of Object.keys(body)) {
    if (DANGEROUS_KEYS.has(key) || OPENROUTER_BLOCKED_FIELDS.has(key.toLowerCase())) {
      throw new GatewayError(400, 'model_not_allowed', 'OpenRouter model fallbacks, routing overrides, presets, search, media generation and paid plugins are disabled.');
    }
  }
  if (isObject(body.provider) && Object.keys(body.provider).some((key) => DANGEROUS_KEYS.has(key))) {
    throw new GatewayError(400, 'model_not_allowed', 'Invalid OpenRouter provider preferences.');
  }
  if (body.modalities !== undefined && body.modalities !== null) {
    if (!Array.isArray(body.modalities) || !body.modalities.every((m) => m === 'text')) {
      throw new GatewayError(400, 'model_not_allowed', 'OpenRouter allows only text output modality.');
    }
  }
  if (body.tools !== undefined && body.tools !== null) {
    if (!Array.isArray(body.tools) || !body.tools.every((t) => isObject(t) && t.type === 'function' && isObject(t.function) && validClientToolName(t.function.name))) {
      throw new GatewayError(400, 'model_not_allowed', 'OpenRouter allows only client function tools; server tools are disabled.');
    }
  }
  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    const okChoice =
      (typeof body.tool_choice === 'string' && TOOL_CHOICE_STRINGS.has(body.tool_choice)) ||
      (isObject(body.tool_choice) && body.tool_choice.type === 'function' && isObject(body.tool_choice.function) && validClientToolName(body.tool_choice.function.name));
    if (!okChoice) {
      throw new GatewayError(400, 'model_not_allowed', 'OpenRouter allows only auto, none, required, or client function tool_choice values.');
    }
  }
  if (body.functions !== undefined && body.functions !== null) {
    if (!Array.isArray(body.functions) || !body.functions.every((f) => isObject(f) && validClientToolName(f.name))) {
      throw new GatewayError(400, 'model_not_allowed', 'OpenRouter allows only client function definitions.');
    }
  }
  if (body.function_call !== undefined && body.function_call !== null) {
    const okCall =
      (typeof body.function_call === 'string' && (body.function_call === 'auto' || body.function_call === 'none')) ||
      (isObject(body.function_call) && validClientToolName(body.function_call.name));
    if (!okCall) {
      throw new GatewayError(400, 'model_not_allowed', 'OpenRouter allows only auto, none, or client function_call values.');
    }
  }
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!isObject(msg) || msg.content === undefined || msg.content === null || typeof msg.content === 'string') continue;
      if (!Array.isArray(msg.content)) {
        throw new GatewayError(400, 'model_not_allowed', 'OpenRouter message content must be a string or an array of text/image_url parts.');
      }
      for (const part of msg.content) {
        if (!isObject(part)) {
          throw new GatewayError(400, 'model_not_allowed', 'OpenRouter allows only text and safe image_url content parts.');
        }
        const keys = Object.keys(part);
        const okText = part.type === 'text' && typeof part.text === 'string' && keys.every((k) => TEXT_PART_KEYS.has(k));
        const okImage = part.type === 'image_url' && keys.every((k) => IMAGE_PART_KEYS.has(k)) && safeOpenRouterImageUrl(part.image_url);
        if (!okText && !okImage) {
          throw new GatewayError(400, 'model_not_allowed', 'OpenRouter allows only text and safe image_url content parts; file, PDF, audio and video parts are disabled.');
        }
      }
    }
  }
}

/** @type {PassthroughProvider} */
export const openrouter = {
  chatPath: '/api/v1/chat/completions',
  authHeaders: bearer,
  verifyRequest: (baseUrl, key) => ({ url: `${baseUrl}/api/v1/key`, headers: bearer(key) }),
  keyInvalid: () => false,
  prepare(body) {
    assertOpenRouterFreeRequest(body);
    const provider = isObject(body.provider) ? body.provider : {};
    const payload = JSON.stringify({ ...body, models: [body.model], provider: { ...provider, allow_fallbacks: false, max_price: { prompt: 0, completion: 0, request: 0, image: 0, audio: 0 } } });
    return { payload, stream: body.stream === true, stripUsageOnly: false };
  },
  usage: normalizeUsage,
};

/**
 * The usage the router records for a chat response's OpenAI-shaped `usage` from `provider`
 * (the Claude adapter already emits normalized usage in that shape). The CLI computes its
 * per-request cost with this too, so both agree.
 * @param {string} provider
 * @param {unknown} raw
 */
export function usageFor(provider, raw) {
  const p = provider === 'gemini' ? gemini : provider === 'openrouter' ? openrouter : null;
  return p ? p.usage(raw) : normalizeUsage(raw);
}

/**
 * Relay tap for an OpenAI-style stream: events and comments are relayed as they arrive, `usage`
 * is read from any chunk that carries it, and a chunk with a top-level `error` ends the stream.
 * Usage is final once `[DONE]` arrived, or when it came on a chunk with a `finish_reason` or on
 * the usage-only chunk; usage seen earlier in a stream that then broke is partial.
 * @param {{stripUsageOnly: boolean, normalize?: PassthroughProvider['usage'], model?: string}} options
 *   stripUsageOnly: drop the usage-only chunk (`choices: []`) the client did not ask for
 */
export function createRelay({ stripUsageOnly, normalize = normalizeUsage, model }) {
  /** @type {import('../pricing.js').Usage | null} */
  let usage = null;
  let finalChunk = false;
  let done = false;
  return {
    get usage() {
      return usage;
    },
    get usageFinal() {
      return usage !== null && (done || finalChunk);
    },
    /**
     * @param {import('../sse.js').SSEItem} item
     * @returns {import('./claude.js').StreamStep}
     */
    onItem(item) {
      if (!('data' in item)) return { out: serializeComment(item.comment) };
      if (item.data.trim() === '[DONE]') {
        done = true;
        return { done: true };
      }
      let json;
      try {
        json = JSON.parse(item.data);
      } catch {
        return { out: serializeEvent(item) };
      }
      const error = bodyError(json);
      if (error) return { error };
      const usageOnly = isObject(json) && Array.isArray(json.choices) && json.choices.length === 0;
      if (isObject(json) && isObject(json.usage)) {
        usage = normalize(json.usage);
        finalChunk = usageOnly || (Array.isArray(json.choices) && json.choices.some((c) => isObject(c) && c.finish_reason != null));
      }
      if (stripUsageOnly && usageOnly && json.usage) return {};
      let outJson = json;
      if (model && isObject(json)) {
        outJson = { ...json, model };
        item = { ...item, data: JSON.stringify(outJson) };
      }
      return { out: serializeEvent(item), json: outJson };
    },
  };
}

export const morph = {
  ...openai,
  prepare: prepareChat,
};
