import { createHandler, isProtected } from './handler.js';

const SECURITY_HEADERS = [
  ['content-security-policy', "default-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"],
  ['x-content-type-options', 'nosniff'],
  ['referrer-policy', 'no-referrer'],
  ['permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'],
  ['x-robots-tag', 'noindex'],
];

/** @type {Record<string, string> | null} */
let cachedVars = null;
let cachedCount = 0;
let cachedHandle = null;

function sameStringEnv(env, snapshot, count) {
  if (!env || typeof env !== 'object') return count === 0;
  let seen = 0;
  for (const k in env) {
    if (!Object.hasOwn(env, k)) continue;
    const v = env[k];
    if (typeof v !== 'string') continue;
    if (!Object.hasOwn(snapshot, k) || snapshot[k] !== v) return false;
    seen++;
  }
  return seen === count;
}

function getHandler(env) {
  if (cachedHandle && sameStringEnv(env, cachedVars, cachedCount)) return cachedHandle;
  const vars = Object.create(null);
  let count = 0;
  if (env && typeof env === 'object') {
    for (const k in env) {
      if (!Object.hasOwn(env, k)) continue;
      const v = env[k];
      if (typeof v === 'string') {
        vars[k] = v;
        count++;
      }
    }
  }
  cachedHandle = createHandler({ env: vars, storeDriver: 'neon-http', cacheVerifiedPrecheckMs: 15_000 });
  cachedVars = vars;
  cachedCount = count;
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
