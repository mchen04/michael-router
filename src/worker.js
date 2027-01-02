import { Buffer } from 'node:buffer';
import { createHmac, randomBytes } from 'node:crypto';
import { createHandler, isProtected } from './handler.js';

const SECURITY_HEADERS = [
  ['content-security-policy', "default-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"],
  ['x-content-type-options', 'nosniff'],
  ['referrer-policy', 'no-referrer'],
  ['permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'],
  ['x-robots-tag', 'noindex'],
];

let envDigestKey = null;
let cachedKey = '';
let cachedHandle = null;

function stringEnv(env) {
  const out = {};
  if (!env || typeof env !== 'object') return out;
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function envKey(vars) {
  envDigestKey ??= randomBytes(32);
  const mac = createHmac('sha256', envDigestKey);
  for (const k of Object.keys(vars).sort()) {
    const v = vars[k];
    mac.update(`${Buffer.byteLength(k)}:${k}=${Buffer.byteLength(v)}:${v}\0`);
  }
  return mac.digest('base64');
}

function getHandler(env) {
  const vars = stringEnv(env);
  const key = envKey(vars);
  if (!cachedHandle || key !== cachedKey) {
    cachedHandle = createHandler({ env: vars, storeDriver: 'neon-http', cacheVerifiedPrecheckMs: 15_000 });
    cachedKey = key;
  }
  return cachedHandle;
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of SECURITY_HEADERS) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!isProtected(url) && env?.ASSETS && typeof env.ASSETS.fetch === 'function') {
      const assetResponse = await env.ASSETS.fetch(request);
      return withSecurityHeaders(assetResponse);
    }
    const handle = getHandler(env);
    const response = await handle(request, {
      waitUntil: (promise) => ctx.waitUntil(promise),
      remoteAddress: request.headers.get('cf-connecting-ip') ?? undefined,
    });
    return withSecurityHeaders(response);
  },
};
