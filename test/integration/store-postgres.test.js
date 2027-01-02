// Postgres-only store behaviour on a task-local cluster: exact results and no deadlock under
// concurrency across many pool clients; the pool and TLS options (built, never connected); and
// fail-closed requests through the handler when the database is unmigrated, slow (a held row
// lock), refuses the password, or is down. The last test stops the cluster.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { createHandler } from '../../src/handler.js';
import { verifyPassword } from '../../src/auth.js';
import { loadConfig } from '../../src/config.js';
import { normalizeAddress, sourceId } from '../../src/source.js';
import { STORE_TIMEOUT_MS, StoreError } from '../../src/store/contract.js';
import { createStore } from '../../src/store/index.js';
import { createPostgresStore } from '../../src/store/postgres.js';
import { ADMIN_PASSWORD as PASSWORD, ROUTER_SECRET, WRONG_PASSWORD, baseEnv, bearer } from '../helpers/fixtures.js';
import { makeHarness } from '../helpers/harness.js';
import { dumpRouterTables, generatedPassword, migrate, startPostgres, storeConfig, withClient } from '../helpers/postgres.js';

const T0 = Date.parse('2026-10-21T12:00:00Z');
const range = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => i + 1);
const byNumber = (/** @type {number} */ a, /** @type {number} */ b) => a - b;

/** @type {Awaited<ReturnType<typeof startPostgres>>} */
let cluster;
/** @type {import('pg').Pool[]} pools the handlers built (ended after the file) */
const pools = [];
let verifies = 0;

before(async () => {
  cluster = await startPostgres();
});
after(async () => {
  await Promise.all(pools.map((p) => p.end().catch(() => {})));
  await cluster?.stop();
});

/** @param {string} name */
async function migratedStore(name, max = 20) {
  const url = await cluster.createDatabase(name);
  await migrate(url);
  return { url, store: createPostgresStore(storeConfig(url), { max }) };
}

/** A handler whose store comes from DATABASE_URL, counting password evaluations. @param {string} url */
const handlerFor = (url) =>
  makeHarness({
    store: null,
    env: { ROUTER_STORE: /** @type {any} */ (undefined), DATABASE_URL: url },
    verifyPassword: async (/** @type {any} */ parsed, /** @type {string} */ presented) => {
      verifies++;
      return verifyPassword(parsed, presented);
    },
    attachDatabasePool: (pool) => pools.push(pool),
  });

/** @param {Awaited<ReturnType<typeof makeHarness>>} h @param {string} [password] @param {string} [address] */
const health = (h, password = PASSWORD, address = '127.0.0.1') => h.call('/control/health', { headers: bearer(password) }, { remoteAddress: address });

test('50 parallel failures on one source: counts exactly 1..50 and exactly one strike', async () => {
  const { store } = await migratedStore('burst_failures');
  try {
    const limits = { windowMs: 600_000, maxFailures: 8 };
    const results = await Promise.all(range(50).map(() => store.authFailure('burst', T0, limits)));
    assert.deepEqual(results.map((r) => r.failures).sort(byNumber), range(50));
    assert.deepEqual(results.filter((r) => r.strikes !== null), [{ failures: 8, strikes: 1 }]);
  } finally {
    await store.close();
  }
});

test('100 parallel prechecks: inflight exactly 1..100; after 100 releases the row is gone', async () => {
  const { url, store } = await migratedStore('burst_inflight');
  try {
    const pre = await Promise.all(range(100).map(() => store.authPrecheck('wide', T0)));
    assert.deepEqual(pre.map((p) => p.inflight).sort(byNumber), range(100));
    await Promise.all(range(100).map(() => store.authRelease('wide', T0 + 1)));
    const { rows } = await withClient(url, (c) => c.query("SELECT count(*)::int AS n FROM michael_router.auth_sources WHERE source = 'wide'"));
    assert.equal(rows[0].n, 0);
  } finally {
    await store.close();
  }
});

test('20 parallel usage writers with shuffled entries: exact totals, no deadlock or serialization failure', async () => {
  const { url, store } = await migratedStore('burst_usage');
  try {
    const old = { retainFromDay: '2025-01-01' };
    await store.addUsage('2025-06-01', range(30).map((i) => ({ provider: 'claude', model: `old-${i}`, metric: 'requests', value: 1 })), old);
    /** @type {{provider: string, model: string, metric: string, value: number}[]} */
    const entries = [];
    for (const provider of ['claude', 'gemini', 'openrouter']) {
      for (const model of ['m-a', 'm-b', 'M-c', 'm_d']) {
        for (const [k, metric] of ['requests', 'input_tokens', 'output_tokens'].entries()) entries.push({ provider, model, metric, value: k + 1 });
      }
    }
    const shuffle = () => entries.map((e) => [Math.random(), e]).sort((a, b) => Number(a[0]) - Number(b[0])).map(([, e]) => /** @type {typeof e} */ (e));
    const ROUNDS = 10;
    const writers = range(20).map(async () => {
      for (let r = 0; r < ROUNDS; r++) await store.addUsage('2026-10-21', shuffle(), { retainFromDay: '2025-09-17' });
    });
    const settled = await Promise.allSettled(writers);
    const failed = settled.flatMap((s) => (s.status === 'rejected' ? [`${s.reason?.name} ${s.reason?.sqlstate}`] : []));
    assert.deepEqual(failed, [], 'no writer failed (40P01 = deadlock, 40001 = serialization)');
    const rows = await store.readUsageSummary('2000-01-01', '2100-12-31');
    assert.equal(rows.length, entries.length, 'the old day was purged');
    for (const e of entries) {
      const row = rows.find((r) => r.provider === e.provider && r.model === e.model && r.metric === e.metric);
      assert.equal(row?.value, e.value * 20 * ROUNDS, JSON.stringify(e));
    }
    const { rows: old2025 } = await withClient(url, (c) => c.query("SELECT count(*)::int AS n FROM michael_router.usage_daily WHERE day < '2025-09-17'"));
    assert.equal(old2025[0].n, 0);
  } finally {
    await store.close();
  }
});

test('300 parallel event appends with rolled-back inserts among them: exactly the newest 200 remain, listed newest first', async () => {
  const { url, store } = await migratedStore('burst_events');
  try {
    /** Ids taken by inserts that rolled back: gaps in the identity sequence, never rows. */
    const discarded = new Set();
    const gap = () =>
      withClient(url, async (c) => {
        await c.query('BEGIN');
        const { rows } = await c.query("INSERT INTO michael_router.events (event) SELECT '{}' FROM generate_series(1, 20) RETURNING id");
        await c.query('ROLLBACK');
        for (const r of rows) discarded.add(Number(r.id));
      });
    /** @type {Promise<void>[]} */
    const gaps = [];
    let done = 0;
    await Promise.all(
      range(300).map(async (i) => {
        await store.appendEvent(JSON.stringify({ kind: 'auth', i }), 200);
        if (++done % 50 === 0) gaps.push(gap()); // while the later appends run
      }),
    );
    await Promise.all(gaps);

    const listed = await store.listEvents(1000);
    const { rows } = await withClient(url, (c) => c.query('SELECT id, event::text AS event FROM michael_router.events ORDER BY id DESC'));
    const { rows: seq } = await withClient(url, (c) => c.query("SELECT pg_sequence_last_value(pg_get_serial_sequence('michael_router.events', 'id')::regclass) AS last"));
    const appended = range(Number(seq[0].last)).filter((id) => !discarded.has(id));
    assert.equal(appended.length, 300, 'every other id belongs to an append');
    assert.deepEqual(rows.map((r) => Number(r.id)).reverse(), appended.slice(-200), 'exactly the 200 newest appends remain');
    assert.deepEqual(listed, rows.map((r) => r.event), 'listed newest (highest id) first');
    assert.equal(new Set(listed.map((t) => JSON.parse(t).i)).size, 200);
  } finally {
    await store.close();
  }
});

test('pool and TLS options: the handler hands its pool to attachDatabasePool; TLS is verify-full with channel binding and no pg SECURITY WARNING', async () => {
  const { attachDatabasePool } = await import('@vercel/functions');
  assert.equal(typeof attachDatabasePool, 'function', 'api/router.js imports it');
  const raw = 'postgresql://router:pw-SENTINEL-tls@db-pooler.example.test/router?sslmode=require&channel_binding=require';
  const config = loadConfig({ ...(await baseEnv()), ROUTER_STORE: /** @type {any} */ (undefined), VERCEL: '1', DATABASE_URL_POOLED: raw });
  assert.deepEqual([...config.problems], []);
  /** @type {string[]} */
  const warnings = [];
  const emitWarning = process.emitWarning;
  process.emitWarning = /** @type {any} */ ((/** @type {unknown} */ w) => warnings.push(String(w)));
  /** @type {import('pg').Pool[]} */
  const built = [];
  let store;
  try {
    store = /** @type {any} */ (createStore(config.store, { onPool: (pool) => built.push(pool) }));
    assert.equal(built.length, 1);
    const o = /** @type {any} */ (built[0]).options;
    assert.deepEqual(
      { max: o.max, idle: o.idleTimeoutMillis, connect: o.connectionTimeoutMillis, app: o.application_name, ssl: o.ssl, binding: o.enableChannelBinding },
      { max: 5, idle: 2000, connect: 5000, app: 'michael-router', ssl: { rejectUnauthorized: true }, binding: true },
    );
    assert.equal(new URL(o.connectionString).search, '', 'sslmode and channel_binding are not passed to pg');
    for (const startup of ['statement_timeout', 'options', 'lock_timeout']) assert.equal(o[startup], undefined, startup);
    const client = /** @type {any} */ (new pg.Client(o)); // parses the URL as each pool client does; never connects
    assert.deepEqual([client.host, client.ssl, client.enableChannelBinding], ['db-pooler.example.test', { rejectUnauthorized: true }, true]);
    assert.deepEqual(warnings, []);
    new pg.Client({ connectionString: raw }); // control: pg's own sslmode=require handling does warn
    assert.match(warnings.join('\n'), /SECURITY WARNING/);
  } finally {
    process.emitWarning = emitWarning;
    await store?.close();
  }
});

test('unmigrated database: 503 store_unavailable, the password is never evaluated, and the request migrates nothing', async () => {
  const url = await cluster.createDatabase('unmigrated');
  const h = await handlerFor(url);
  const before = verifies;
  for (const password of [PASSWORD, WRONG_PASSWORD]) {
    const r = await health(h, password);
    assert.deepEqual([r.status, r.json?.error?.code], [503, 'store_unavailable']);
  }
  await h.settle();
  assert.equal(verifies, before);
  const { rows } = await withClient(url, (c) => c.query("SELECT to_regnamespace('michael_router') IS NULL AS absent"));
  assert.equal(rows[0].absent, true);
});

test('a statement held up by a row lock: 503 within the statement budget, other sources unaffected, and the pool recovers', async () => {
  const url = await cluster.createDatabase('slow');
  await migrate(url);
  const h = await handlerFor(url);
  assert.equal((await health(h)).status, 200);
  await h.settle();
  const source = sourceId(loadConfig({ ROUTER_SECRET }).sourceKey, normalizeAddress('127.0.0.1').key);
  const holder = new pg.Client({ connectionString: url });
  holder.on('error', () => {});
  await holder.connect();
  try {
    await holder.query('INSERT INTO michael_router.auth_sources (source) VALUES ($1) ON CONFLICT DO NOTHING', [source]);
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM michael_router.auth_sources WHERE source = $1 FOR UPDATE', [source]);
    const before = verifies;
    const t = performance.now();
    const r = await health(h);
    const elapsed = performance.now() - t;
    assert.deepEqual([r.status, r.json?.error?.code], [503, 'store_unavailable']);
    assert.ok(elapsed >= STORE_TIMEOUT_MS - 50 && elapsed < STORE_TIMEOUT_MS + 1000, `${Math.round(elapsed)} ms`);
    assert.equal(verifies, before, 'not evaluated');
    assert.equal((await health(h, PASSWORD, '127.0.0.2')).status, 200, 'another source is served meanwhile');
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    await holder.end();
  }
  assert.equal((await health(h)).status, 200, 'after the lock goes the source is served again');
  await h.settle();
});

test('wrong database password: 503, and no response, log line, error or row holds the URL or either password', async () => {
  const password = generatedPassword();
  const url = await cluster.createDatabase('wrong_password', { password });
  await migrate(url);
  const wrong = generatedPassword();
  const wrongUrl = url.replace(`:${encodeURIComponent(password)}@`, `:${encodeURIComponent(wrong)}@`);
  assert.notEqual(wrongUrl, url);
  const h = await handlerFor(wrongUrl);
  const before = verifies;
  const r = await health(h);
  assert.deepEqual([r.status, r.json?.error?.code], [503, 'store_unavailable']);
  await h.settle();
  assert.equal(verifies, before);

  const direct = createPostgresStore(storeConfig(wrongUrl));
  /** @type {any} */
  let err;
  try {
    await direct.authPrecheck('s', T0);
  } catch (e) {
    err = e;
  } finally {
    await direct.close();
  }
  assert.ok(err instanceof StoreError);
  assert.deepEqual([err.message, err.sqlstate, err.cause], ['store connection failed', '28P01', undefined]);

  const rows = JSON.stringify(await dumpRouterTables(url));
  const seen = [r.text, ...h.logs, String(err.stack), JSON.stringify(err), rows].join('\n');
  for (const secret of [url, wrongUrl, password, wrong, cluster.socketDir, encodeURIComponent(cluster.socketDir)]) assert.ok(!seen.includes(secret), 'a secret leaked');
  assert.ok(!seen.includes('SENTINEL'));
  assert.ok(h.logs.length > 0, 'the request was logged');
});

test('cross-instance key revocations stay within 15s on warm handlers, show immediately on /control/*, and backward clock steps evict caches permanently', async () => {
  const { url, store: store1 } = await migratedStore('keys_freshness', 5);
  const store2 = createPostgresStore(storeConfig(url), { max: 5 });
  try {
    let nowMs = T0;
    let prechecks1 = 0;
    const countedStore1 = {
      ...store1,
      authPrecheck: (...args) => {
        prechecks1++;
        return store1.authPrecheck(...args);
      },
    };
    const env = await baseEnv({ ROUTER_STORE: /** @type {any} */ (undefined), DATABASE_URL: url, AUTH_MAX_FAILURES: '2' });
    const h1 = createHandler({ env, store: countedStore1, now: () => nowMs, sleep: async () => {}, cacheVerifiedPrecheckMs: 15_000, logSink: () => {}, errorSink: () => {} });
    const h2 = createHandler({ env, store: store2, now: () => nowMs, sleep: async () => {}, cacheVerifiedPrecheckMs: 15_000, logSink: () => {}, errorSink: () => {} });
    const req = async (h, path, init = {}, ip = '127.0.0.1') => {
      const pending = [];
      const res = await h(new Request(`http://localhost${path}`, init), { remoteAddress: ip, waitUntil: (p) => pending.push(p) });
      const json = await res.json();
      while (pending.length) await Promise.all(pending.splice(0));
      return { status: res.status, json };
    };

    // Instance 2 stores a claude key; Instance 1 sees it at t=0 and caches it for hot /v1/* traffic (0 DB prechecks on repeat hit).
    assert.equal((await req(h2, '/control/keys/claude', { method: 'PUT', headers: bearer(), body: JSON.stringify({ key: 'sk-ant-fake-v1-key-0001', verify: false }) })).status, 200);
    assert.equal((await req(h1, '/v1/models', { headers: bearer() }, '198.51.100.1')).json.data.some((m) => m.owned_by === 'claude'), true);
    const afterWarm = prechecks1;
    nowMs = T0 + 500;
    assert.equal((await req(h1, '/v1/models', { headers: bearer() }, '198.51.100.1')).json.data.some((m) => m.owned_by === 'claude'), true);
    assert.equal(prechecks1, afterWarm, 'hot /v1/* within 15s must bypass DB precheck');

    // Instance 2 deletes the key at t=1000.
    nowMs = T0 + 1000;
    assert.equal((await req(h2, '/control/keys/claude', { method: 'DELETE', headers: bearer() })).status, 200);

    // Instance 1 /control/keys and /control/health must immediately see the deletion (no 15s DB key cache).
    nowMs = T0 + 2000;
    const ctrlKeys = await req(h1, '/control/keys', { headers: bearer() });
    assert.equal(ctrlKeys.json.find((p) => p.provider === 'claude').configured, false, '/control/keys must be immediately fresh');
    const ctrlHealth = await req(h1, '/control/health', { headers: bearer() });
    assert.equal(ctrlHealth.json.providers.claude.configured, false, '/control/health must be immediately fresh');

    // Re-add key, warm h1 at t=2000, delete at t=3000, probe from second IP at t=16_900 (14.9s) -> must NOT extend stale cache past 15s!
    assert.equal((await req(h2, '/control/keys/claude', { method: 'PUT', headers: bearer(), body: JSON.stringify({ key: 'sk-ant-fake-v2-key-0002', verify: false }) })).status, 200);
    assert.equal((await req(h1, '/v1/models', { headers: bearer() }, '198.51.100.2')).json.data.some((m) => m.owned_by === 'claude'), true);
    nowMs = T0 + 3000;
    assert.equal((await req(h2, '/control/keys/claude', { method: 'DELETE', headers: bearer() })).status, 200);
    nowMs = T0 + 16_900; // 14.9s after warm (still < 15s) -> /control/health & source B must read fresh DB keys (no compounding)
    assert.equal((await req(h1, '/control/health', { headers: bearer() })).json.providers.claude.configured, false, '/control/health at 14.9s must not compound');
    assert.equal((await req(h1, '/v1/models', { headers: bearer() }, '198.51.100.3')).json.data.some((m) => m.owned_by === 'claude'), false);
    nowMs = T0 + 17_500; // 15.5s after warm -> even source A's verifiedKeysCache has expired
    assert.equal((await req(h1, '/v1/models', { headers: bearer() }, '198.51.100.2')).json.data.some((m) => m.owned_by === 'claude'), false);

    // Backward clock step must clear postgres cooldownCache across all providers so nothing resurrects when the clock catches back up.
    const tCooldown = nowMs;
    await store1.setCooldown('claude', tCooldown + 60_000, 'rate_limited');
    await store1.setCooldown('gemini', tCooldown + 60_000, 'rate_limited');
    assert.ok(await store1.getCooldown('claude', tCooldown));
    assert.ok(await store1.getCooldown('gemini', tCooldown));
    await withClient(url, (c) => c.query("DELETE FROM michael_router.provider_cooldowns WHERE provider IN ('claude', 'gemini')"));
    nowMs = tCooldown - 30_000; // step clock backwards
    assert.equal(await store1.getCooldown('claude', nowMs), null, 'backward clock step must invalidate queried provider');
    nowMs = tCooldown + 1_000; // clock catches back up inside original [tCooldown, tCooldown + 10_000) window
    assert.equal(await store1.getCooldown('gemini', nowMs), null, 'other cached providers must not resurrect when clock catches up');

    // Backward clock step must evict both verifiedKeysCache and ALL cleanSources entries so neither resurrects on clock catch-up.
    const tKeys = nowMs;
    assert.equal((await req(h2, '/control/keys/claude', { method: 'PUT', headers: bearer(), body: JSON.stringify({ key: 'sk-ant-fake-v3-key-0003', verify: false }) })).status, 200);
    assert.equal((await req(h1, '/v1/models', { headers: bearer() }, '198.51.100.4')).json.data.some((m) => m.owned_by === 'claude'), true);
    assert.equal((await req(h1, '/v1/models', { headers: bearer() }, '198.51.100.5')).json.data.some((m) => m.owned_by === 'claude'), true);
    // Delete key and block IP .4 on instance 2.
    assert.equal((await req(h2, '/control/keys/claude', { method: 'DELETE', headers: bearer() })).status, 200);
    assert.equal((await req(h2, '/v1/models', { headers: bearer(WRONG_PASSWORD) }, '198.51.100.4')).status, 401);
    assert.equal((await req(h2, '/v1/models', { headers: bearer(WRONG_PASSWORD) }, '198.51.100.4')).status, 401);
    // Step clock backwards; an invalid request from another IP detects the step without repopulating verifiedKeysCache.
    nowMs = tKeys - 5_000;
    assert.equal((await req(h1, '/v1/models', { headers: bearer(WRONG_PASSWORD) }, '198.51.100.6')).status, 401);
    // Clock catches back up inside [tKeys, tKeys + 15_000): neither verifiedKeysCache nor IP .4's cleanSources entry may resurrect!
    nowMs = tKeys + 1_000;
    assert.equal((await req(h1, '/v1/models', { headers: bearer() }, '198.51.100.4')).status, 429, 'blocked source must not resurrect in cleanSources after clock catches up');
    assert.equal((await req(h1, '/v1/models', { headers: bearer() }, '198.51.100.5')).json.data.some((m) => m.owned_by === 'claude'), false, 'revoked key must not resurrect in verifiedKeysCache after clock catches up');
  } finally {
    await store1.close();
    await store2.close();
  }
});

test('postgres stopped: 503 store_unavailable and the password is never evaluated', async () => {
  const url = await cluster.createDatabase('stopped');
  await migrate(url);
  const h = await handlerFor(url);
  assert.equal((await health(h)).status, 200);
  await h.settle();
  const before = verifies;
  await cluster.stop();
  for (const password of [PASSWORD, WRONG_PASSWORD]) {
    const r = await health(h, password);
    assert.deepEqual([r.status, r.json?.error?.code], [503, 'store_unavailable']);
  }
  await h.settle();
  assert.equal(verifies, before);
});
