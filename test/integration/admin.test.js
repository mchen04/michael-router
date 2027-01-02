import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyPassword } from '../../src/auth.js';
import { ROUTES } from '../../src/handler.js';
import { baseEnv, bearer, passwordHash, PASSWORD, WRONG_PASSWORD } from '../helpers/fixtures.js';
import { makeHarness } from '../helpers/harness.js';

const ADMIN = 'owner-SENTINEL-admin-password';
const adminEnv = async (extra = {}) => ({ ...await baseEnv(), ROUTER_ADMIN_PASSWORD_HASH: await passwordHash(ADMIN), ...extra });

test('every control route and rewrite rejects the shared user password without counting a failure', async () => {
  const h = await makeHarness({ env: await adminEnv({ AUTH_MAX_FAILURES: '1' }) });
  for (const route of ROUTES.filter((route) => route.path.startsWith('/control/'))) {
    const path = route.path.replace(':provider', 'openai');
    for (const target of [path, `/api/router?__route=${path.slice(1)}`]) {
      const response = await h.call(target, { method: route.method, headers: bearer(PASSWORD), body: ['PUT', 'POST'].includes(route.method) ? '{}' : undefined });
      assert.equal(response.status, 403, target);
      assert.equal(response.json.error.code, 'admin_required');
    }
  }
  await h.settle();
  assert.equal((await h.call('/control/health', { headers: bearer(ADMIN) })).status, 200);
  assert.equal(h.store.dump().auth_sources.length, 0);
});

test('admin may use every control route and either credential may use v1', async () => {
  const h = await makeHarness({ env: await adminEnv() });
  for (const route of ROUTES.filter((route) => route.path.startsWith('/control/'))) {
    const result = await h.call(route.path.replace(':provider', 'openai'), { method: route.method, headers: bearer(ADMIN), body: route.method === 'PUT' ? JSON.stringify({ key: 'fake-admin-key' }) : undefined });
    assert.equal(result.status, 200, route.path);
  }
  for (const password of [PASSWORD, ADMIN]) assert.equal((await h.call('/v1/models', { headers: bearer(password) })).status, 200);
});

test('missing or malformed admin configuration fails closed without disclosing variable names or bypassing limiter', async () => {
  for (const extra of [{ ROUTER_ADMIN_PASSWORD_HASH: '' }, { ROUTER_ADMIN_PASSWORD_HASH: 'bad-hash' }, { ROUTER_ADMIN_PASSWORD: 'too-short', ROUTER_ADMIN_PASSWORD_HASH: '' }, { ROUTER_ADMIN_PASSWORD: ADMIN }]) {
    const h = await makeHarness({ env: await adminEnv({ AUTH_MAX_FAILURES: '1', ...extra }) });
    for (const target of ['/control/keys', '/api/router?__route=control/health']) {
      const response = await h.call(target, { headers: bearer(WRONG_PASSWORD) });
      assert.equal(response.status, 503, target);
      assert.equal(response.json.error.code, 'server_misconfigured');
      assert.doesNotMatch(response.json.error.message, /ROUTER_ADMIN_PASSWORD/);
    }
    await h.settle();
    assert.equal(h.store.dump().auth_sources.length, 0, 'inflight slot released on generic 503');
    assert.equal((await h.call('/v1/models', { headers: bearer(PASSWORD) })).status, 200);
    // A blocked source must receive 429 on /control/* even when admin auth is misconfigured.
    assert.equal((await h.call('/v1/models', { headers: bearer(WRONG_PASSWORD) })).status, 401);
    assert.equal((await h.call('/control/health', { headers: bearer(WRONG_PASSWORD) })).status, 429);
  }
});

test('non-admin shared-password users do not receive operator env var names on misconfiguration or unconfigured providers', async () => {
  const mis = await makeHarness({ env: await adminEnv({ ROUTER_FORWARD_SECRET: 'too-short' }) });
  const userMis = await mis.call('/v1/models', { headers: bearer(PASSWORD) });
  assert.equal(userMis.status, 503);
  assert.doesNotMatch(userMis.json.error.message, /ROUTER_FORWARD_SECRET/);
  const adminMis = await mis.call('/v1/models', { headers: bearer(ADMIN) });
  assert.equal(adminMis.status, 503);
  assert.match(adminMis.json.error.message, /ROUTER_FORWARD_SECRET/);

  const unconf = await makeHarness({ env: await adminEnv() });
  const userUnconf = await unconf.call('/v1/chat/completions', {
    method: 'POST',
    headers: bearer(PASSWORD),
    body: JSON.stringify({ model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(userUnconf.status, 503);
  assert.equal(userUnconf.json.error.code, 'provider_not_configured');
  assert.doesNotMatch(userUnconf.json.error.message, /MORPH_API_KEY|mrouter keys set/);
  const adminUnconf = await unconf.call('/v1/chat/completions', {
    method: 'POST',
    headers: bearer(ADMIN),
    body: JSON.stringify({ model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(adminUnconf.status, 503);
  assert.match(adminUnconf.json.error.message, /MORPH_API_KEY/);
});

test('wrong admin attempts share the limiter with user attempts, while user control refusals do not count', async () => {
  const h = await makeHarness({ env: await adminEnv({ AUTH_MAX_FAILURES: '1' }) });
  assert.equal((await h.call('/control/keys', { headers: bearer(PASSWORD) })).status, 403);
  assert.equal((await h.call('/control/keys', { headers: bearer(WRONG_PASSWORD) })).status, 401);
  assert.equal((await h.call('/v1/models', { headers: bearer(PASSWORD) })).status, 429);
  assert.equal((await h.call('/control/health', { headers: bearer(ADMIN) })).status, 429);
});

test('plaintext admin password accepts one trailing newline and never appears in state or logs', async () => {
  const h = await makeHarness({ env: await adminEnv({ ROUTER_ADMIN_PASSWORD_HASH: '', ROUTER_ADMIN_PASSWORD: `${ADMIN}\n` }) });
  assert.equal((await h.call('/control/health', { headers: bearer(ADMIN) })).status, 200);
  await h.settle();
  for (const text of [...h.logs, JSON.stringify(h.store.dump())]) assert.ok(!text.includes(ADMIN));
});

test('the verified-credential role cache is per handler instance', async () => {
  const a = await makeHarness({ env: await adminEnv() });
  assert.equal((await a.call('/control/health', { headers: bearer(ADMIN) })).status, 200);
  const b = await makeHarness({
    env: await adminEnv({
      ROUTER_ADMIN_PASSWORD_HASH: await passwordHash('second-admin-password'),
      ROUTER_PASSWORD_HASH: await passwordHash('second-user-password'),
    }),
  });
  assert.equal((await b.call('/control/health', { headers: bearer(ADMIN) })).status, 401);
  assert.equal((await b.call('/control/health', { headers: bearer('second-admin-password') })).status, 200);
  assert.equal((await b.call('/control/health', { headers: bearer('second-user-password') })).status, 403);
});

test('a verified admin credential is classified once, not re-scrypted on every control request', async () => {
  let verifications = 0;
  const h = await makeHarness({
    env: await adminEnv(),
    verifyPassword: async (parsed, presented) => {
      verifications++;
      return verifyPassword(parsed, presented);
    },
  });
  assert.equal((await h.call('/control/health', { headers: bearer(ADMIN) })).status, 200);
  const afterFirst = verifications;
  assert.equal((await h.call('/control/health', { headers: bearer(ADMIN) })).status, 200);
  assert.equal(verifications, afterFirst, 'the second request must not run scrypt again');
});

test('reusing the shared user password as admin never grants control access', async () => {
  const h = await makeHarness({ env: await adminEnv({ ROUTER_ADMIN_PASSWORD_HASH: await passwordHash(PASSWORD) }) });
  assert.equal((await h.call('/control/keys', { headers: bearer(PASSWORD) })).status, 403);
});
