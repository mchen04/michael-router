// Intent: wrong passwords sent through the Vercel address count against the real caller, and nobody
// can choose the address they count against by sending headers straight to the Worker.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import worker from '../../src/worker.js';
import { ADMIN_PASSWORD, PASSWORD, WRONG_PASSWORD, baseEnv, bearer, passwordHash } from '../helpers/fixtures.js';

const [ROUTE] = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8')).routes;
const FORWARD_SECRET = Buffer.alloc(32, 9).toString('hex');
const VERCEL_ADDRESS = '64.29.17.65';
const CALLER = '198.51.100.7';
const OTHER_CALLER = '203.0.113.20';
const MAX_FAILURES = 3;

/**
 * The Worker reuses its router, and so the failure counts, while the string env digest is unchanged:
 * pass a `secretBytes` no other test uses. The clock moves only between requests.
 * @param {import('node:test').TestContext} t
 * @param {number} secretBytes
 * @param {Record<string, string>} [extra]
 */
async function setup(t, secretBytes, extra = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-21T12:00:00Z') });
  const env = await baseEnv({
    ROUTER_SECRET: Buffer.alloc(secretBytes, 7).toString('base64url'),
    AUTH_MAX_FAILURES: String(MAX_FAILURES),
    AUTH_BACKOFF_BASE_MS: '1',
    AUTH_BACKOFF_MAX_MS: '1',
    ...extra,
  });
  /** @type {Promise<unknown>[]} */
  const pending = [];
  /** What Cloudflare hands the Worker: it sets cf-connecting-ip and appends to x-forwarded-for. */
  const send = async (/** @type {string} */ peer, /** @type {string} */ url, /** @type {Record<string, string>} */ sent) => {
    const headers = new Headers(sent);
    const chain = headers.get('x-forwarded-for');
    headers.set('x-forwarded-for', chain ? `${chain}, ${peer}` : peer);
    headers.set('x-real-ip', peer);
    headers.set('cf-connecting-ip', peer);
    const res = await worker.fetch(new Request(url, { headers }), env, { waitUntil: (/** @type {Promise<unknown>} */ p) => pending.push(p) });
    const body = await res.json();
    while (pending.length) await Promise.all(pending.splice(0));
    t.mock.timers.tick(1); // past the wait a wrong password sets
    return { status: res.status, body };
  };
  const { origin } = new URL(ROUTE.dest);
  return {
    /** Straight to the Worker address. */
    direct: (/** @type {string} */ caller, /** @type {string} */ password, headers = {}) =>
      send(caller, `${origin}/control/errors`, { ...bearer(password), ...headers }),
    /** Through the Vercel address: its documented address headers, then the route in vercel.json. */
    viaVercel: (/** @type {string} */ caller, /** @type {string} */ password, /** @type {Record<string, string>} */ vercelEnv = { ROUTER_FORWARD_SECRET: FORWARD_SECRET }) => {
      const match = new RegExp(`^${ROUTE.src}$`).exec('/control/errors');
      assert.ok(match, 'vercel.json forwards /control/errors');
      const out = new Headers(bearer(password));
      for (const name of ['x-forwarded-for', 'x-real-ip']) out.set(name, caller);
      for (const { target, args, env: names } of ROUTE.transforms) {
        // Vercel leaves the reference as it stands when the project does not set the variable.
        out.set(target.key, args.replace(/\$(\w+)/g, (/** @type {string} */ ref, /** @type {string} */ name) => (names.includes(name) && vercelEnv[name]) || ref));
      }
      return send(VERCEL_ADDRESS, ROUTE.dest.replace('$1', match[1]), Object.fromEntries(out));
    },
  };
}

test('through Vercel, each caller is counted apart and the event names the caller', async (t) => {
  const { direct, viaVercel } = await setup(t, 32, { ROUTER_FORWARD_SECRET: FORWARD_SECRET });
  for (let i = 0; i < MAX_FAILURES; i++) assert.equal((await viaVercel(CALLER, WRONG_PASSWORD)).status, 401);
  assert.equal((await viaVercel(CALLER, ADMIN_PASSWORD)).status, 429, 'the guesser is blocked');
  assert.equal((await direct(CALLER, ADMIN_PASSWORD)).status, 429, 'also when it goes to the Worker directly');

  const other = await viaVercel(OTHER_CALLER, ADMIN_PASSWORD);
  assert.equal(other.status, 200, 'another caller behind the same Vercel address is not');
  assert.deepEqual(new Set(other.body.map((/** @type {{source: string}} */ e) => e.source)), new Set([CALLER]));
});

test('a direct caller cannot choose the address its wrong passwords count against', async (t) => {
  const { direct, viaVercel } = await setup(t, 33, { ROUTER_FORWARD_SECRET: FORWARD_SECRET });
  const claims = { 'x-vercel-forwarded-for': OTHER_CALLER, 'x-forwarded-for': OTHER_CALLER, 'x-real-ip': OTHER_CALLER };
  const guesses = [
    {},
    { 'x-router-forward-secret': '$ROUTER_FORWARD_SECRET' },
    { 'x-router-forward-secret': FORWARD_SECRET.replace(/9$/, '8') },
  ];
  assert.equal(guesses.length, MAX_FAILURES);
  for (const guess of guesses) assert.equal((await direct(CALLER, WRONG_PASSWORD, { ...claims, ...guess })).status, 401);
  assert.equal((await direct(CALLER, ADMIN_PASSWORD, claims)).status, 429, 'the sender is blocked');
  assert.equal((await viaVercel(OTHER_CALLER, ADMIN_PASSWORD)).status, 200, 'the claimed address is not');
});

test('a malformed secret on the Worker does not let a direct caller who sends it choose an address', async (t) => {
  const malformed = '$ROUTER_FORWARD_SECRET';
  const { direct } = await setup(t, 36, { ROUTER_FORWARD_SECRET: malformed });
  const forged = { 'x-router-forward-secret': malformed, 'x-forwarded-for': OTHER_CALLER };
  for (let i = 0; i < MAX_FAILURES; i++) assert.equal((await direct(CALLER, WRONG_PASSWORD, forged)).status, 401);
  assert.equal((await direct(CALLER, ADMIN_PASSWORD)).status, 429, 'the sender is blocked');
  assert.equal((await direct(OTHER_CALLER, ADMIN_PASSWORD)).status, 503, 'the claimed address is not: it reaches the configuration check');
});

for (const [side, bytes, workerEnv, vercelEnv] of /** @type {[string, number, Record<string, string>, Record<string, string>][]} */ ([
  ['the Worker', 34, {}, { ROUTER_FORWARD_SECRET: FORWARD_SECRET }],
  ['Vercel', 35, { ROUTER_FORWARD_SECRET: FORWARD_SECRET }, {}],
])) {
  test(`without the secret on ${side}, forwarded requests count against the Vercel address`, async (t) => {
    const { direct, viaVercel } = await setup(t, bytes, workerEnv);
    for (let i = 0; i < MAX_FAILURES; i++) assert.equal((await viaVercel(CALLER, WRONG_PASSWORD, vercelEnv)).status, 401);
    assert.equal((await viaVercel(OTHER_CALLER, ADMIN_PASSWORD, vercelEnv)).status, 429);
    assert.equal((await direct(CALLER, ADMIN_PASSWORD)).status, 200, 'and never against an address nobody proved');
  });
}

test('same-length secret and config changes invalidate the cached Worker handler immediately', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-21T12:00:00Z') });
  const newAdmin = 'admin-SENTINEL-rotated-owner-44cd';
  const newUser = 'pw-SENTINEL-rotated-horse-battery-8e4b';
  const rotatedForward = Buffer.alloc(32, 4).toString('hex');
  const [oldAdminHash, newAdminHash, oldUserHash, newUserHash] = await Promise.all([
    passwordHash(ADMIN_PASSWORD),
    passwordHash(newAdmin),
    passwordHash(PASSWORD),
    passwordHash(newUser),
  ]);
  assert.equal(oldAdminHash.length, newAdminHash.length);
  assert.equal(oldUserHash.length, newUserHash.length);
  assert.equal(FORWARD_SECRET.length, rotatedForward.length);

  const common = {
    ROUTER_SECRET: Buffer.alloc(37, 7).toString('base64url'),
    ROUTER_STORE: 'memory',
    AUTH_BACKOFF_BASE_MS: '1',
    AUTH_BACKOFF_MAX_MS: '1',
  };
  const env1 = {
    ...common,
    ROUTER_ADMIN_PASSWORD_HASH: oldAdminHash,
    ROUTER_PASSWORD_HASH: oldUserHash,
    ROUTER_FORWARD_SECRET: FORWARD_SECRET,
    AUTH_MAX_FAILURES: '8',
  };
  const env2 = {
    ...common,
    ROUTER_ADMIN_PASSWORD_HASH: newAdminHash,
    ROUTER_PASSWORD_HASH: newUserHash,
    ROUTER_FORWARD_SECRET: rotatedForward,
    AUTH_MAX_FAILURES: '1',
  };
  const { origin } = new URL(ROUTE.dest);
  const call = async (env, path, password, ip = CALLER, extraHeaders = {}) => {
    const pending = [];
    const res = await worker.fetch(
      new Request(`${origin}${path}`, { headers: { 'cf-connecting-ip': ip, ...bearer(password), ...extraHeaders } }),
      env,
      { waitUntil: (p) => pending.push(p) },
    );
    const body = await res.json();
    while (pending.length) await Promise.all(pending.splice(0));
    t.mock.timers.tick(1);
    return { status: res.status, body };
  };

  assert.equal((await call(env1, '/control/health', ADMIN_PASSWORD)).status, 200);
  // Same-length rotation must immediately accept rotated credentials and reject revoked ones.
  assert.equal((await call(env2, '/control/health', newAdmin)).status, 200, 'rotated admin password must be accepted');
  assert.equal((await call(env2, '/v1/models', newUser)).status, 200, 'rotated user password must be accepted');
  assert.equal((await call(env2, '/control/health', ADMIN_PASSWORD, '198.51.100.8')).status, 401, 'revoked admin password must be rejected');
  assert.equal((await call(env2, '/v1/models', PASSWORD, '198.51.100.9')).status, 401, 'revoked user password must be rejected');
  // Same-length AUTH_MAX_FAILURES change ('8' -> '1') and ROUTER_FORWARD_SECRET rotation must take effect.
  assert.equal((await call(env2, '/v1/models', WRONG_PASSWORD, VERCEL_ADDRESS, { 'x-router-forward-secret': rotatedForward, 'x-forwarded-for': OTHER_CALLER })).status, 401);
  assert.equal((await call(env2, '/v1/models', newUser, VERCEL_ADDRESS, { 'x-router-forward-secret': rotatedForward, 'x-forwarded-for': OTHER_CALLER })).status, 429);
  assert.equal((await call(env2, '/v1/models', newUser, VERCEL_ADDRESS, { 'x-router-forward-secret': rotatedForward, 'x-forwarded-for': CALLER })).status, 200, 'rotated forward secret must isolate callers behind Vercel');
});
