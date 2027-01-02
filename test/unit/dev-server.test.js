// The node:http <-> Web Request/Response adapter: per-chunk streaming, request bodies,
// client-disconnect aborts, waitUntil tracking, static files with the vercel.json headers.
import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { startFakeProviders } from '../../dev/fake-providers.js';
import { SECURITY_HEADERS, startDevServer } from '../../dev/server.js';
import { baseEnv, bearer } from '../helpers/fixtures.js';

test('responses stream chunk by chunk; request bodies arrive; socket address is passed', async () => {
  /** @type {any} */
  let seen;
  const dev = await startDevServer({
    port: 0,
    handler: async (request, platform) => {
      seen = { method: request.method, body: request.body ? await request.text() : null, platform, url: request.url };
      let n = 0;
      const stream = new ReadableStream({
        async pull(controller) {
          if (n === 2) return controller.close();
          if (n === 1) await new Promise((r) => setTimeout(r, 400));
          controller.enqueue(new TextEncoder().encode(`data: ${n++}\n\n`));
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  try {
    const body = 'x'.repeat(256 * 1024);
    const t0 = performance.now();
    const res = await fetch(`${dev.url}/v1/chat/completions?a=1`, { method: 'POST', body });
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const reader = /** @type {ReadableStreamDefaultReader<Uint8Array>} */ (res.body?.getReader());
    const first = await reader.read();
    const tFirst = performance.now() - t0;
    assert.equal(new TextDecoder().decode(first.value), 'data: 0\n\n');
    let rest = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    const tAll = performance.now() - t0;
    assert.equal(rest, 'data: 1\n\n');
    assert.ok(tFirst < tAll - 250, `first chunk flushed early (${tFirst.toFixed(0)} ms vs ${tAll.toFixed(0)} ms)`);
    assert.equal(seen.method, 'POST');
    assert.equal(seen.body.length, body.length);
    assert.equal(new URL(seen.url).search, '?a=1');
    assert.match(seen.platform.remoteAddress, /127\.0\.0\.1/);
    assert.equal(typeof seen.platform.waitUntil, 'function');
  } finally {
    await dev.close();
  }
});

/** @template T @param {Promise<T>} promise @param {number} [ms] */
function withTimeout(promise, ms = 2000) {
  /** @type {ReturnType<typeof setTimeout>} */
  let id;
  const timer = new Promise((resolve) => {
    id = setTimeout(() => resolve('timeout'), ms);
    id.unref();
  });
  return Promise.race([promise, timer]).finally(() => clearTimeout(id));
}

test('client disconnect aborts request.signal and cancels the response stream; waitUntil is awaited on close', async () => {
  /** @type {(v: string) => void} */
  let reportAbort = () => {};
  const aborted = new Promise((resolve) => (reportAbort = resolve));
  /** @type {(v: string) => void} */
  let reportCancel = () => {};
  const cancelled = new Promise((resolve) => (reportCancel = resolve));
  let backgroundDone = false;
  const timer = { id: /** @type {ReturnType<typeof setInterval> | null} */ (null) };
  const dev = await startDevServer({
    port: 0,
    handler: async (request, /** @type {any} */ platform) => {
      request.signal.addEventListener('abort', () => reportAbort('aborted'));
      platform.waitUntil(new Promise((r) => setTimeout(r, 200)).then(() => (backgroundDone = true)));
      return new Response(
        new ReadableStream({
          start(controller) {
            timer.id = setInterval(() => controller.enqueue(new TextEncoder().encode('data: tick\n\n')), 20);
            timer.id.unref();
          },
          cancel() {
            if (timer.id) clearInterval(timer.id);
            reportCancel('cancelled');
          },
        }),
      );
    },
  });
  try {
    const ac = new AbortController();
    const res = await fetch(`${dev.url}/v1/chat/completions`, { method: 'POST', body: '{}', signal: ac.signal });
    const reader = /** @type {ReadableStreamDefaultReader<Uint8Array>} */ (res.body?.getReader());
    await reader.read();
    ac.abort();
    const [abortOutcome, cancelOutcome] = await Promise.all([withTimeout(aborted), withTimeout(cancelled)]);
    assert.equal(abortOutcome, 'aborted');
    assert.equal(cancelOutcome, 'cancelled');
  } finally {
    if (timer.id) clearInterval(timer.id);
    await dev.close();
  }
  assert.equal(backgroundDone, true, 'close() waits for tracked waitUntil promises');
});

test('a client that leaves before the handler returns still gets the response stream cancelled', async () => {
  /** @type {(v: string) => void} */
  let reportCancel = () => {};
  const cancelled = new Promise((resolve) => (reportCancel = resolve));
  /** @type {() => void} */
  let reportEntered = () => {};
  const entered = new Promise((resolve) => (reportEntered = () => resolve(undefined)));
  const dev = await startDevServer({
    port: 0,
    handler: async (request) => {
      const abortWait = new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
      reportEntered();
      await abortWait;
      return new Response(
        new ReadableStream({
          pull: (controller) => controller.enqueue(new Uint8Array(1)),
          cancel: () => reportCancel('cancelled'),
        }),
      );
    },
  });
  try {
    const ac = new AbortController();
    const pending = fetch(`${dev.url}/v1/chat/completions`, { method: 'POST', body: '{}', signal: ac.signal }).catch(() => 'aborted');
    await entered;
    ac.abort();
    assert.equal(await pending, 'aborted');
    assert.equal(await withTimeout(cancelled), 'cancelled');
  } finally {
    await dev.close();
  }
});

test('static files from public/ with the same security headers as vercel.json; API paths go to the handler', async () => {
  /** @type {string[]} */
  const handled = [];
  const dev = await startDevServer({
    port: 0,
    handler: async (request) => {
      handled.push(new URL(request.url).pathname);
      return new Response('api');
    },
  });
  try {
    const expectedHeaders = Object.fromEntries(JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'))
      .headers.find((rule) => rule.source === '/(.*)').headers.map(({ key, value }) => [key.toLowerCase(), value]));
    assert.deepEqual(SECURITY_HEADERS, expectedHeaders);
    const documents = readdirSync(new URL('../../public/docs/', import.meta.url), { recursive: true })
      .filter((file) => file.endsWith('.html')).map((file) => [`/docs/${file}`, 'text/html; charset=utf-8']);
    const resources = [['/', 'text/html; charset=utf-8'], ...documents,
      ['/AGENTS.md', 'application/octet-stream'], ['/llms.txt', 'text/plain; charset=utf-8'],
      ['/style.css', 'text/css; charset=utf-8'], ['/app.js', 'text/javascript; charset=utf-8'], ['/favicon.svg', 'image/svg+xml']];
    for (const [resource, contentType] of resources) {
      const response = await fetch(dev.url + resource);
      assert.equal(response.status, 200, resource);
      assert.equal(response.headers.get('content-type'), contentType, resource);
      for (const [key, value] of Object.entries(expectedHeaders)) assert.equal(response.headers.get(key), value, `${resource}: ${key}`);
      const body = await response.text();
      if (resource === '/') {
        assert.match(body, /<h1[^>]*>Five providers\.<br>One connection\.<\/h1>/);
        assert.match(body, /<title>Five providers, one private API \| Michael Router<\/title>/);
      } else if (resource.endsWith('.html')) assert.match(body, /<h1[^>]*>[^<]+<\/h1>/, resource);
      else assert.ok(body.length > 0, resource);
    }
    assert.deepEqual(handled, [], 'static files bypass the API handler');
    assert.match(SECURITY_HEADERS['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(SECURITY_HEADERS['x-robots-tag'], 'noindex');
    assert.equal((await fetch(`${dev.url}/robots.txt`)).status, 200);
    assert.equal((await fetch(`${dev.url}/nope.html`)).status, 404);
    assert.equal((await fetch(`${dev.url}/%2e%2e/package.json`)).status, 404);
    assert.equal((await fetch(`${dev.url}/..%2fpackage.json`)).status, 404);
    assert.equal((await fetch(`${dev.url}/`, { method: 'POST' })).status, 405);
    for (const p of ['/v1/models', '/control', '/control/health', '/api/router']) assert.equal(await (await fetch(dev.url + p)).text(), 'api');
    assert.equal(await (await fetch(`${dev.url}/v1x`)).status, 404, '/v1x is not an API path');
    assert.deepEqual(handled, ['/v1/models', '/control', '/control/health', '/api/router']);
  } finally {
    await dev.close();
  }
});

/** Send a raw HTTP/1.1 request over TCP so Node's client URL normalizer does not alter req.url. */
function rawHttp(port, requestLine, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let raw = '';
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error(`rawHttp timed out for ${requestLine}`));
    });
    socket.on('error', reject);
    socket.on('data', (chunk) => { raw += chunk.toString('utf8'); });
    socket.on('end', () => {
      const sep = raw.indexOf('\r\n\r\n');
      const head = sep === -1 ? raw : raw.slice(0, sep);
      const body = sep === -1 ? '' : raw.slice(sep + 4);
      const status = Number(/^HTTP\/1\.\d (\d{3})\b/.exec(head)?.[1] ?? 0);
      resolve({ status, head, body });
    });
    const lines = [requestLine, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), 'Connection: close', '', ''];
    socket.write(lines.join('\r\n'));
  });
}

test('dev server rejects protocol-relative, backslash, and malformed request targets and enforces local Origin against bound port', async () => {
  const env = await baseEnv();
  const dev = await startDevServer({ port: 0, env });
  const auth = bearer().authorization;
  try {
    // Protocol-relative and backslash targets must never hijack Origin or route to static/500.
    for (const target of [
      '//evil.com/control/health',
      '/\\evil.com/control/health',
      '//[bad/control/health',
      '//v1/models',
      '/v1\\models',
    ]) {
      const res = await rawHttp(dev.port, `GET ${target} HTTP/1.1`, {
        Host: `127.0.0.1:${dev.port}`,
        Authorization: auth,
        Origin: 'http://evil.com',
      });
      assert.equal(res.status, 400, `${target} must return 400, got ${res.status}`);
    }

    // Valid local Origins matching the bound port are allowed.
    for (const host of [`127.0.0.1:${dev.port}`, `localhost:${dev.port}`]) {
      const res = await rawHttp(dev.port, 'GET /control/health HTTP/1.1', {
        Host: host,
        Authorization: auth,
        Origin: `http://${host}`,
      });
      assert.equal(res.status, 200, `same-origin local ${host} must be allowed, got ${res.status}: ${res.body}`);
    }

    // Untrusted Host or mismatched Origin (including wrong localhost port) must be rejected with 403.
    for (const [host, origin] of [
      [`127.0.0.1:${dev.port}`, 'http://evil.com'],
      ['evil.com', 'http://evil.com'],
      ['localhost:9999', 'http://localhost:9999'],
      [`localhost:${dev.port}`, `http://127.0.0.1:${dev.port}`],
    ]) {
      const res = await rawHttp(dev.port, 'GET /control/health HTTP/1.1', {
        Host: host,
        Authorization: auth,
        Origin: origin,
      });
      assert.equal(res.status, 403, `Host=${host} Origin=${origin} must return 403, got ${res.status}`);
      assert.match(res.body, /cross_origin_forbidden/);
    }
  } finally {
    await dev.close();
  }
});

test('fake-providers rejects malformed and protocol-relative request targets with 400 without crashing', async () => {
  const fake = await startFakeProviders({ port: 0 });
  const port = Number(new URL(fake.url).port);
  try {
    for (const target of ['//[bad', '//evil.com/claude/v1/messages', '/\\evil.com/claude/v1/messages']) {
      const res = await rawHttp(port, `GET ${target} HTTP/1.1`, { Host: `127.0.0.1:${port}` });
      assert.equal(res.status, 400, `${target} must return 400, got ${res.status}`);
    }
    const ok = await fetch(`${fake.url}/__requests`);
    assert.equal(ok.status, 200);
  } finally {
    await fake.close();
  }
});
