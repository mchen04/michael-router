// Route table, authentication pipeline and the top-level error boundary.
//
// createHandler() returns `handle(request, platform?)`. `platform` is optional:
//   { waitUntil?(promise), remoteAddress?: string }   (dev/server.js passes both; Vercel neither)
//
// Route handlers receive a per-request `ctx`:
//   requestId, request, url, method, params, config, now(), sleep(ms), cold, instance,
//   timings {auth, store, upstream}, store (timed, fail-closed), waitUntil(promise),
//   source {id, display}, keys {claude|gemini|openrouter: {provider, configured, source, updated_at, key}},
//   events.record({kind, code, status, upstream_status?, provider?, model?, source?, block_seconds?})
//   (allowlisted metadata only, never request or upstream text), redact(text), redactor,
//   log {provider, model, upstream_ms} (fields for the request log line),
//   fail(status, code, message, headers?) -> gateway_error Response (recorded as a gateway event),
//   deferLog / finishLog(status) (streaming routes log at stream end), verifyProviderKey,
//   upstreamTimeoutMs.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { bearerCredential, createAuthenticator } from './auth.js';
import { loadConfig } from './config.js';
import * as control from './control.js';
import { createEventRecorder } from './events.js';
import { GatewayError, errorEnvelope, jsonResponse, serverTimingHeader } from './http.js';
import { createKeyResolver } from './keys.js';
import { createLimiter } from './limiter.js';
import { createLogger } from './log.js';
import { fileContent, fileStatus, interactions } from './media.js';
import { UPSTREAM_TIMEOUT_MS, chatCompletions, decisions, imageGenerations, listModels, responses, verifyProviderKey as defaultVerifyProviderKey } from './proxy.js';
import { createRedactor } from './redact.js';
import { resolveSource } from './source.js';
import { STORE_METHODS, StoreError, createStore, failClosed } from './store/index.js';

/** @type {{method: string, path: string, handler: (ctx: any) => Response | Promise<Response>}[]} */
export const ROUTES = [
  { method: 'POST', path: '/v1/chat/completions', handler: chatCompletions },
  { method: 'POST', path: '/v1/decisions', handler: decisions },
  { method: 'POST', path: '/v1/responses', handler: responses },
  { method: 'POST', path: '/v1/images/generations', handler: imageGenerations },
  { method: 'POST', path: '/v1/interactions', handler: interactions },
  { method: 'GET', path: '/v1/files/:id', handler: fileStatus },
  { method: 'GET', path: '/v1/files/:id/content', handler: fileContent },
  { method: 'GET', path: '/v1/models', handler: listModels },
  { method: 'GET', path: '/control/health', handler: control.health },
  { method: 'GET', path: '/control/keys', handler: control.listKeys },
  { method: 'PUT', path: '/control/keys/:provider', handler: control.setKey },
  { method: 'DELETE', path: '/control/keys/:provider', handler: control.unsetKey },
  { method: 'GET', path: '/control/usage', handler: control.usage },
  { method: 'GET', path: '/control/errors', handler: control.errors },
];

const REJECTIONS = {
  source_blocked: 'Too many failed attempts from this source; it is temporarily blocked.',
  auth_backoff: 'Too many failed attempts; retry after the indicated delay.',
  auth_busy: 'Too many concurrent authentication attempts from this source.',
};

/**
 * The route path: `__route` when Vercel rewrote to /api/router, else the pathname (dev server).
 * @param {URL} url
 * @returns {string | null}
 */
export function routePath(url) {
  if (url.pathname !== '/api/router') return url.pathname;
  const route = url.searchParams.get('__route');
  return route === null ? null : `/${route.replace(/^\/+/, '')}`;
}

/** Everything under /v1 and /control (and the function path itself) requires auth first. @param {URL} url */
export function isProtected(url) {
  return url.pathname === '/api/router' || /^\/(v1|control)(\/|$)/.test(url.pathname);
}

/**
 * @param {string} path
 * @param {string} method
 * @returns {{route: typeof ROUTES[number], params: Record<string, string>} | {status: 404} | {status: 405, allow: string[]}}
 */
export function matchRoute(path, method) {
  const segments = path.split('/');
  /** @type {string[]} */
  const allow = [];
  for (const route of ROUTES) {
    const pattern = route.path.split('/');
    if (pattern.length !== segments.length) continue;
    /** @type {Record<string, string>} */
    const params = {};
    const ok = pattern.every((p, i) => {
      if (p.startsWith(':')) {
        params[p.slice(1)] = segments[i];
        return segments[i] !== '';
      }
      return p === segments[i];
    });
    if (!ok) continue;
    if (route.method === method) return { route, params };
    allow.push(route.method);
  }
  return allow.length ? { status: 405, allow } : { status: 404 };
}

/**
 * Names variables only, never values.
 * @param {{problems: readonly string[], passwordConflict: boolean}} config
 */
function misconfiguredMessage({ problems, passwordConflict }) {
  const parts = [];
  let rest = problems;
  if (passwordConflict) {
    parts.push('ROUTER_PASSWORD_HASH and ROUTER_PASSWORD are both set (set exactly one)');
    rest = problems.filter((p) => p !== 'ROUTER_PASSWORD_HASH' && p !== 'ROUTER_PASSWORD');
  }
  if (rest.length) parts.push(`${rest.join(', ')} ${rest.length === 1 ? 'is' : 'are'} missing or invalid`);
  return `Server misconfigured: ${parts.join('; ')}.`;
}

/** @param {number} ms */
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** @param {number} ms */
const round1 = (ms) => Math.round(ms * 10) / 10;

/**
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   waitUntil?: (p: Promise<unknown>) => void,
 *   store?: import('./store/index.js').Store,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   verifyPassword?: typeof import('./auth.js').verifyPassword,
 *   verifyProviderKey?: typeof defaultVerifyProviderKey,
 *   upstreamTimeoutMs?: number,
 *   logSink?: (line: string) => void,
 *   errorSink?: (line: string) => void,
 *   attachDatabasePool?: (pool: import('pg').Pool) => void,
 * }} [options] everything except `env`, `waitUntil` and `attachDatabasePool` is for tests/dev
 *   (Vercel's attachDatabasePool keeps the instance alive for the pool's idle timeout plus about
 *   100 ms after each client release, so pg-pool closes its idle clients before the instance
 *   suspends)
 */
export function createHandler(options = {}) {
  const config = loadConfig(options.env ?? {});
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const logger = createLogger({ sink: options.logSink, errorSink: options.errorSink });
  const baseRedactor = createRedactor(config.secrets);
  const problems = config.problems;
  const configured = problems.length === 0;
  const store = !config.store || !config.sourceKey ? null : options.store ? failClosed(options.store) : createStore(config.store, { onPool: options.attachDatabasePool, driver: options.storeDriver });
  const authenticator = (config.passwordHash || config.password) && !config.passwordConflict
    ? createAuthenticator({ passwordHash: config.passwordHash, password: config.password, verifyPassword: options.verifyPassword })
    : null;
  const adminAuthenticator = config.adminPasswordHash || config.adminPassword
    ? createAuthenticator({ passwordHash: config.adminPasswordHash, password: config.adminPassword, verifyPassword: options.verifyPassword })
    : null;
  const roleKey = randomBytes(32);
  /** @type {Map<string, 'user' | 'admin'>} */
  const roles = new Map();
  const ROLE_CACHE_SIZE = 16;
  const cacheVerifiedPrecheckMs = options.cacheVerifiedPrecheckMs ?? 0;
  const useMonotonicClock = options.now === undefined;
  /** @type {{keys: Record<string, string>, cachedAt: number, expiresAt: number, cachedMono: number} | null} */
  let verifiedKeysCache = null;
  /** @type {Map<string, {cachedAt: number, expiresAt: number, cachedMono: number}>} */
  const cleanSources = new Map();
  const CLEAN_SOURCE_CACHE_SIZE = 64;
  let lastNowMs = -Infinity;
  let cacheEpoch = 0;
  const keyResolver = createKeyResolver(config);
  const verifyProviderKey = options.verifyProviderKey ?? defaultVerifyProviderKey;
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const instance = { startedAt: now(), requests: 0 };
  const misconfigured = misconfiguredMessage(config);

  /**
   * @param {Request} request
   * @param {{waitUntil?: (p: Promise<unknown>) => void, remoteAddress?: string}} [platform]
   * @returns {Promise<Response>}
   */
  return async function handle(request, platform = {}) {
    const ctx = createContext(request, platform);
    let response;
    try {
      response = await run(ctx, platform);
    } catch (err) {
      if (err instanceof StoreError) response = ctx.fail(503, 'store_unavailable', 'Store unavailable; request refused.');
      else if (err instanceof GatewayError) response = ctx.fail(err.status, err.code, err.message, err.headers);
      else {
        logger.exception(err, ctx);
        response = ctx.fail(500, 'internal_error', 'Internal gateway error.');
      }
    }
    return finalize(ctx, response);
  };

  /** @param {Request} request @param {{waitUntil?: (p: Promise<unknown>) => void}} platform */
  function createContext(request, platform) {
    const platformWaitUntil = platform.waitUntil ?? options.waitUntil;
    /** @type {any} */
    const ctx = {
      requestId: randomUUID(),
      request,
      url: new URL(request.url),
      method: request.method,
      params: {},
      config,
      now,
      sleep,
      instance,
      cold: instance.requests++ === 0,
      t0: performance.now(),
      startedAtMs: now(),
      timings: { auth: undefined, store: 0, upstream: undefined },
      route: null,
      source: null,
      keys: null,
      authenticated: false,
      error: null,
      redactor: baseRedactor,
      log: { provider: undefined, model: undefined, upstream_ms: undefined },
      deferLog: false,
      logged: false,
      verifyProviderKey,
      upstreamTimeoutMs,
    };
    ctx.redact = (/** @type {unknown} */ text) => ctx.redactor.scrub(text);
    ctx.waitUntil = (/** @type {Promise<unknown>} */ promise) => {
      const guarded = Promise.resolve(promise).catch((err) => logger.exception(err, ctx));
      if (platformWaitUntil) platformWaitUntil(guarded);
    };
    ctx.store = store && timed(store, ctx.timings);
    ctx.events = createEventRecorder({ store: ctx.store, waitUntil: ctx.waitUntil, scrub: ctx.redact, now, requestId: ctx.requestId });
    ctx.fail = (/** @type {number} */ status, /** @type {string} */ code, /** @type {string} */ message, headers = {}) => {
      ctx.error = { status, code, recorded: false };
      return jsonResponse(status, errorEnvelope({ message: ctx.redact(message), code: ctx.redact(code) }), { 'x-router-error-source': 'gateway', ...headers });
    };
    ctx.finishLog = (/** @type {number} */ status) => {
      if (ctx.logged) return;
      ctx.logged = true;
      logger.request(
        {
          request_id: ctx.requestId,
          route: ctx.route,
          method: ctx.method,
          status,
          provider: ctx.log.provider,
          model: ctx.log.model,
          duration_ms: round1(performance.now() - ctx.t0),
          upstream_ms: ctx.log.upstream_ms,
          store_ms: round1(ctx.timings.store),
          error_code: ctx.error?.code,
          cold: ctx.cold,
        },
        ctx.redact,
      );
    };
    return ctx;
  }

  /** Invalidate precheck caches if wall time moved backwards. @param {number} nowMs */
  function syncCacheClock(nowMs) {
    if (nowMs < lastNowMs) {
      verifiedKeysCache = null;
      cleanSources.clear();
      cacheEpoch++;
    }
    lastNowMs = nowMs;
  }

  /** @param {{cachedAt: number, expiresAt: number, cachedMono: number}} entry @param {number} nowMs @param {number} monoNow */
  function isCacheEntryFresh(entry, nowMs, monoNow) {
    return (
      nowMs >= entry.cachedAt &&
      nowMs < entry.expiresAt &&
      (!useMonotonicClock || (monoNow >= entry.cachedMono && monoNow - entry.cachedMono < cacheVerifiedPrecheckMs))
    );
  }

  /** @param {string} presented @returns {Promise<{ok: boolean, isAdmin: boolean}>} */
  async function verifyCredential(presented) {
    let isUser = false;
    let isAdmin = false;
    let roleId;
    if (authenticator && adminAuthenticator) roleId = createHmac('sha256', roleKey).update(presented).digest('base64');
    const role = roleId === undefined ? undefined : roles.get(roleId);
    if (role === 'user') isUser = true;
    else if (role === 'admin') isAdmin = true;
    else {
      isUser = authenticator ? await authenticator.check(presented) : false;
      isAdmin = !isUser && adminAuthenticator ? await adminAuthenticator.check(presented) : false;
      if (roleId !== undefined && (isUser || isAdmin)) {
        roles.set(roleId, isUser ? 'user' : 'admin');
        if (roles.size > ROLE_CACHE_SIZE) roles.delete(/** @type {string} */ (roles.keys().next().value));
      }
    }
    return { ok: isUser || isAdmin, isAdmin };
  }

  /**
   * Enforce rate limits, verify credentials (or reuse the verified precheck cache on non-admin routes),
   * and return either `{ response }` on rejection or `{ keys, isAdmin }` on success.
   * @param {any} ctx @param {string} presented @param {boolean} adminRequired
   * @returns {Promise<{response: Response} | {keys: Record<string, string>, isAdmin: boolean}>}
   */
  async function authenticate(ctx, presented, adminRequired) {
    const limiter = createLimiter({ store: ctx.store, limits: config.limiter, now });
    const currentMs = now();
    const monoNow = useMonotonicClock ? performance.now() : 0;
    syncCacheClock(currentMs);
    if (verifiedKeysCache !== null && !isCacheEntryFresh(verifiedKeysCache, currentMs, monoNow)) verifiedKeysCache = null;
    let cleanEntry = cleanSources.get(ctx.source.id);
    if (cleanEntry !== undefined && !isCacheEntryFresh(cleanEntry, currentMs, monoNow)) {
      cleanSources.delete(ctx.source.id);
      cleanEntry = undefined;
    }
    const startEpoch = cacheEpoch;
    const precheckEligible =
      cacheVerifiedPrecheckMs > 0 &&
      !adminRequired &&
      verifiedKeysCache !== null &&
      cleanEntry !== undefined;
    const cachedUser = precheckEligible && Boolean(authenticator?.isCached?.(presented));
    const cachedAdmin = precheckEligible && !cachedUser && Boolean(adminAuthenticator?.isCached?.(presented));
    if (cachedUser || cachedAdmin) {
      ctx.timings.auth = 0;
      return { keys: verifiedKeysCache.keys, isAdmin: cachedAdmin };
    }

    const pre = await limiter.precheck(ctx.source.id);
    if (!pre.allowed) {
      cleanSources.delete(ctx.source.id);
      ctx.waitUntil(limiter.release(ctx.source.id));
      return { response: ctx.fail(429, pre.code, REJECTIONS[pre.code], { 'retry-after': String(pre.retryAfter) }) };
    }
    if ((!authenticator && !adminAuthenticator) || (adminRequired && !adminAuthenticator)) {
      ctx.waitUntil(limiter.release(ctx.source.id));
      return { response: ctx.fail(503, 'server_misconfigured', 'Server authentication is unavailable.') };
    }
    const t = performance.now();
    let result;
    try {
      result = await verifyCredential(presented);
    } catch (err) {
      ctx.waitUntil(limiter.release(ctx.source.id));
      throw err;
    } finally {
      ctx.timings.auth = performance.now() - t;
    }
    if (!result.ok) {
      cleanSources.delete(ctx.source.id);
      const { waitMs, blockSeconds } = await limiter.recordFailure(ctx.source.id);
      ctx.events.record({
        kind: 'auth',
        code: 'invalid_credentials',
        status: 401,
        source: ctx.source.display,
        block_seconds: blockSeconds || undefined,
      });
      const delay = Math.min(waitMs, 1000);
      if (delay > 0) await ctx.sleep(delay);
      const retryAfter = blockSeconds || Math.ceil(waitMs / 1000);
      const response = ctx.fail(401, 'invalid_credentials', 'Invalid credentials.', retryAfter > 0 ? { 'retry-after': String(retryAfter) } : {});
      ctx.error.recorded = true;
      return { response };
    }
    ctx.waitUntil(limiter.release(ctx.source.id));
    if (cacheVerifiedPrecheckMs > 0) {
      const cachedAt = now();
      const cachedMono = useMonotonicClock ? performance.now() : 0;
      syncCacheClock(cachedAt);
      const expiresAt = cachedAt + cacheVerifiedPrecheckMs;
      if (startEpoch === cacheEpoch) {
        verifiedKeysCache = { keys: pre.keys, cachedAt, expiresAt, cachedMono };
      }
      cleanSources.delete(ctx.source.id);
      cleanSources.set(ctx.source.id, { cachedAt, expiresAt, cachedMono });
      if (cleanSources.size > CLEAN_SOURCE_CACHE_SIZE) cleanSources.delete(/** @type {string} */ (cleanSources.keys().next().value));
    }
    return { keys: pre.keys, isAdmin: result.isAdmin };
  }

  /** @param {any} ctx @param {{remoteAddress?: string}} platform @returns {Promise<Response>} */
  async function run(ctx, platform) {
    const path = routePath(ctx.url);
    const match = path === null ? null : matchRoute(path, ctx.method);
    if (match && 'route' in match) ctx.route = match.route.path;
    if (!isProtected(ctx.url)) return ctx.fail(404, 'not_found', 'Not found.');
    const presented = bearerCredential(ctx.request);
    if (presented === null) {
      return ctx.fail(401, 'missing_credentials', 'Missing credentials: send "Authorization: Bearer <password>".');
    }
    ctx.redactor = ctx.redactor.with([presented]);
    const adminRequired = /^\/control(?:\/|$)/.test(path ?? '');
    if (!store) return ctx.fail(503, 'server_misconfigured', 'Server authentication is unavailable.');
    ctx.source = resolveSource(ctx.request, config, platform.remoteAddress);

    const auth = await authenticate(ctx, presented, adminRequired);
    if ('response' in auth) return auth.response;

    ctx.authenticated = true;
    ctx.isAdmin = auth.isAdmin;
    if (adminRequired && !auth.isAdmin) return ctx.fail(403, 'admin_required', 'An admin password is required for control routes.');
    if (!configured) return ctx.fail(503, 'server_misconfigured', auth.isAdmin ? misconfigured : 'Server is misconfigured.');
    ctx.keys = keyResolver.resolve(auth.keys, (provider) =>
      ctx.events.record({
        kind: 'gateway',
        code: 'provider_key_undecryptable',
        status: 500,
        provider,
      }),
    );
    ctx.redactor = ctx.redactor.with(Object.values(ctx.keys).map((k) => k.key));

    if (!match || !('route' in match)) {
      if (match && match.status === 405) {
        return ctx.fail(405, 'method_not_allowed', 'Method not allowed.', { allow: match.allow.join(', ') });
      }
      return ctx.fail(404, 'not_found', 'Not found.');
    }
    const origin = ctx.request.headers.get('origin');
    if ((origin !== null && origin !== ctx.url.origin) || ctx.request.headers.get('sec-fetch-site') === 'cross-site') {
      return ctx.fail(403, 'cross_origin_forbidden', 'Cross-origin requests are not allowed.');
    }
    ctx.params = match.params;
    const result = await match.route.handler(ctx);
    if (match.route.path === '/control/keys/:provider' && (ctx.method === 'PUT' || ctx.method === 'DELETE') && result.status < 300) {
      verifiedKeysCache = null;
      cacheEpoch++;
    }
    return result;
  }

  /** @param {any} ctx @param {Response} response */
  function finalize(ctx, response) {
    const headers = new Headers(response.headers);
    for (const name of ['x-router-model', 'x-router-dropped-params', 'content-type']) {
      const value = headers.get(name);
      if (value !== null) headers.set(name, ctx.redact(value));
    }
    headers.set('cache-control', 'no-store');
    headers.set('x-router-request-id', ctx.requestId);
    if (ctx.log.provider && !headers.has('x-router-provider')) headers.set('x-router-provider', ctx.log.provider); // routed requests
    if (ctx.authenticated) {
      if (ctx.cold) headers.set('x-router-cold', '1'); // the first request this instance served
      if (!headers.has('server-timing')) {
        const { auth, store: storeMs, upstream } = ctx.timings;
        headers.set('server-timing', serverTimingHeader({ auth, store: storeMs, upstream, gw: performance.now() - ctx.t0 }));
      }
    }
    if (ctx.error && ctx.authenticated && !ctx.error.recorded) {
      ctx.error.recorded = true;
      const { provider, model } = ctx.log;
      ctx.events.record({ kind: 'gateway', code: ctx.error.code, status: ctx.error.status, provider, model });
    }
    const out = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    if (!ctx.deferLog) ctx.finishLog(out.status);
    return out;
  }
}

/**
 * Wrap a store so every call adds its duration to `timings.store`.
 * @param {import('./store/index.js').Store} store
 * @param {{store: number}} timings
 * @returns {import('./store/index.js').Store}
 */
function timed(store, timings) {
  /** @type {any} */
  const out = { kind: store.kind };
  for (const name of STORE_METHODS) {
    out[name] = async (/** @type {unknown[]} */ ...args) => {
      const t = performance.now();
      try {
        return await /** @type {any} */ (store)[name](...args);
      } finally {
        timings.store += performance.now() - t;
      }
    };
  }
  return out;
}
