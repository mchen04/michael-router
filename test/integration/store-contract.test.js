// One set of store-contract cases, run against both stores: the in-process memory store and the
// Postgres store on a freshly migrated database of a task-local cluster. Every interface method,
// the expiry of every limiter field under a fake clock, and literal round trips of hostile strings.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { INFLIGHT_TTL_MS, STORE_METHODS, STRIKES_TTL_MS, SWEEP_LIMIT } from '../../src/store/contract.js';
import { createMemoryStore } from '../../src/store/memory.js';
import { LATEST_SCHEMA_VERSION } from '../../src/store/migrations.js';
import { createPostgresStore } from '../../src/store/postgres.js';
import { migrate, startPostgres, storeConfig, withClient } from '../helpers/postgres.js';

const T0 = Date.parse('2026-10-21T12:00:00Z');

/** @type {Awaited<ReturnType<typeof startPostgres>>} */
let cluster;
before(async () => {
  cluster = await startPostgres();
});
after(async () => {
  await cluster?.stop();
});

/**
 * @typedef {{store: any, authRow: (source: string) => Promise<Record<string, any> | undefined>,
 *   sources: () => Promise<string[]>,
 *   usageRows: () => Promise<{day: string, provider: string, model: string, metric: string, value: number}[]>,
 *   eventIdGap: (n: number) => Promise<void>, close: () => Promise<void>}} Backend
 *   eventIdGap: skip event ids the way Postgres does (an insert that rolled back, sequence values
 *   lost in a crash); the memory store has no ids to skip
 */

/** @type {Record<string, (name: string) => Promise<Backend>>} */
const BACKENDS = {
  async memory() {
    const store = createMemoryStore();
    const rows = () => store.dump().auth_sources;
    return {
      store,
      authRow: async (source) => rows().find((r) => r.source === source),
      sources: async () => rows().map((r) => r.source).sort(),
      usageRows: async () => store.dump().usage_daily,
      eventIdGap: async () => {},
      close: async () => {},
    };
  },
  async postgres(name) {
    const url = await cluster.createDatabase(name);
    await migrate(url);
    const store = createPostgresStore(storeConfig(url));
    const rows = () =>
      withClient(url, (c) => c.query('SELECT * FROM michael_router.auth_sources')).then((r) =>
        r.rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, k === 'source' ? v : Number(v)]))),
      );
    return {
      store,
      authRow: async (source) => (await rows()).find((r) => r.source === source),
      sources: async () => (await rows()).map((r) => r.source).sort(),
      usageRows: () =>
        withClient(url, (c) => c.query("SELECT to_char(day, 'YYYY-MM-DD') AS day, provider, model, metric, value FROM michael_router.usage_daily")).then((r) =>
          r.rows.map((row) => ({ day: row.day, provider: row.provider, model: row.model, metric: row.metric, value: Number(row.value) })),
        ),
      eventIdGap: (n) =>
        withClient(url, async (c) => {
          await c.query('BEGIN');
          await c.query("INSERT INTO michael_router.events (event) SELECT '{}' FROM generate_series(1, $1::integer)", [n]);
          await c.query('ROLLBACK');
          await c.query("SELECT setval(pg_get_serial_sequence('michael_router.events', 'id'), nextval(pg_get_serial_sequence('michael_router.events', 'id')) + $1::bigint)", [n]);
        }),
      close: () => store.close(),
    };
  },
};

/** @param {{day: string, provider: string, model: string, metric: string, value: number}[]} rows */
const sorted = (rows) => rows.map((r) => JSON.stringify([r.day, r.provider, r.model, r.metric, r.value])).sort();

/** @type {[string, (b: Backend) => Promise<void>][]} */
const CASES = [
  [
    'a fresh store: ping reports the schema version and nothing is stored',
    async ({ store, sources }) => {
      for (const m of STORE_METHODS) assert.equal(typeof store[m], 'function', m);
      assert.deepEqual(await store.ping(), { schemaVersion: LATEST_SCHEMA_VERSION });
      assert.deepEqual(await store.listEvents(200), []);
      assert.deepEqual(await store.readUsageSummary('2000-01-01', '2100-12-31'), []);
      assert.equal(await store.deleteProviderKey('claude'), false);
      await store.authRelease('nobody', T0); // no row: nothing to release
      await store.authPenalty('nobody', T0, { waitUntilMs: null, blockUntilMs: null });
      assert.deepEqual(await sources(), []);
    },
  ],
  [
    'inflight: a precheck holds a slot for 60 s, a release frees it (never below zero), and a source with nothing active is deleted',
    async ({ store, authRow }) => {
      const s = 'src-inflight';
      assert.deepEqual(await store.authPrecheck(s, T0), { blockUntilMs: null, waitUntilMs: null, failures: 0, inflight: 1, keys: {} });
      assert.equal((await store.authPrecheck(s, T0 + 1)).inflight, 2);
      await store.authRelease(s, T0 + 2);
      assert.equal((await authRow(s))?.inflight, 1);
      await store.authRelease(s, T0 + 3);
      assert.equal(await authRow(s), undefined, 'nothing active: the row is deleted');
      await store.authRelease(s, T0 + 4);
      assert.equal(await authRow(s), undefined, 'a late release creates nothing');

      // Leaked slots (no release) expire 60 s after the latest precheck, and the count restarts.
      await store.authPrecheck(s, T0);
      await store.authPrecheck(s, T0 + 1000);
      const t = T0 + 1000 + INFLIGHT_TTL_MS - 1;
      assert.equal((await store.authPrecheck(s, t)).inflight, 3, 'active until its end time');
      assert.equal((await store.authPrecheck(s, t + INFLIGHT_TTL_MS)).inflight, 1, 'expired at its end time');
      await store.authRelease(s, t + 2 * INFLIGHT_TTL_MS);
      assert.equal(await authRow(s), undefined, 'a release after the slot expired deletes the row');
    },
  ],
  [
    'failures: the first failure starts a fixed window; a strike at maxFailures escalates while strikes are active and they expire after 7 days',
    async ({ store, authRow }) => {
      const s = 'src-failures';
      const limits = { windowMs: 600_000, maxFailures: 3 };
      await store.authPrecheck(s, T0);
      assert.deepEqual(await store.authFailure(s, T0, limits), { failures: 1, strikes: null });
      assert.deepEqual([(await authRow(s))?.inflight, (await authRow(s))?.failures_until_ms], [0, T0 + 600_000], 'the failure released the slot');
      assert.deepEqual(await store.authFailure(s, T0 + 1000, limits), { failures: 2, strikes: null });
      assert.equal((await authRow(s))?.failures_until_ms, T0 + 600_000, 'later failures keep the end time');
      assert.deepEqual(await store.authFailure(s, T0 + 2000, limits), { failures: 3, strikes: 1 });
      assert.deepEqual(await store.authFailure(s, T0 + 3000, limits), { failures: 4, strikes: null }, 'one strike per window');
      assert.equal((await store.authPrecheck(s, T0 + 599_999)).failures, 4);
      await store.authRelease(s, T0 + 599_999);
      assert.ok(await authRow(s), 'a penalized source is kept at zero inflight');
      assert.equal((await store.authPrecheck(s, T0 + 600_000)).failures, 0, 'the window ended at its end time');

      const t1 = T0 + 600_000;
      await store.authFailure(s, t1, limits);
      await store.authFailure(s, t1, limits);
      assert.deepEqual(await store.authFailure(s, t1, limits), { failures: 3, strikes: 2 }, 'strikes escalate while active');
      const t2 = t1 + STRIKES_TTL_MS;
      await store.authFailure(s, t2, limits);
      await store.authFailure(s, t2, limits);
      assert.deepEqual(await store.authFailure(s, t2, limits), { failures: 3, strikes: 1 }, 'the strikes expired 7 days after the last one');
      await store.authRelease(s, t2 + STRIKES_TTL_MS);
      assert.equal(await authRow(s), undefined, 'every end time passed: the row is deleted');

      assert.deepEqual(await store.authFailure('src-strict', T0, { windowMs: 1000, maxFailures: 1 }), { failures: 1, strikes: 1 }, 'a first failure can strike');
    },
  ],
  [
    'penalties: wait and block never shorten, either may be null, and each is reported only while active',
    async ({ store, authRow }) => {
      const s = 'src-penalty';
      await store.authPenalty(s, T0, { waitUntilMs: T0 + 500, blockUntilMs: null });
      let pre = await store.authPrecheck(s, T0);
      assert.deepEqual([pre.waitUntilMs, pre.blockUntilMs], [T0 + 500, null]);
      await store.authPenalty(s, T0, { waitUntilMs: T0 + 100, blockUntilMs: T0 + 60_000 });
      await store.authPenalty(s, T0, { waitUntilMs: null, blockUntilMs: T0 + 30_000 });
      pre = await store.authPrecheck(s, T0 + 1);
      assert.deepEqual([pre.waitUntilMs, pre.blockUntilMs], [T0 + 500, T0 + 60_000], 'shorter values do not shorten');
      pre = await store.authPrecheck(s, T0 + 500);
      assert.deepEqual([pre.waitUntilMs, pre.blockUntilMs], [null, T0 + 60_000], 'the wait ended at its end time');
      pre = await store.authPrecheck(s, T0 + 60_000);
      assert.deepEqual([pre.waitUntilMs, pre.blockUntilMs, pre.failures, pre.inflight], [null, null, 0, 4]);
      for (let i = 0; i < 4; i++) await store.authRelease(s, T0 + 60_000);
      assert.equal(await authRow(s), undefined);
    },
  ],
  [
    'sweep: a failure deletes up to the sweep limit of dead rows of other sources, oldest first, and keeps live ones',
    async ({ store, sources }) => {
      const limits = { windowMs: 1000, maxFailures: 5 };
      const dead = Array.from({ length: SWEEP_LIMIT + 2 }, (_, i) => `dead-${String(i).padStart(3, '0')}`);
      for (const [i, s] of dead.entries()) await store.authFailure(s, T0 + i, limits); // ends at T0 + 1000 + i
      await store.authPrecheck('live', T0 + 5000);
      await store.authFailure('self', T0, limits);
      await store.authFailure('self', T0 + 5000, limits);
      assert.deepEqual(await sources(), [...dead.slice(SWEEP_LIMIT), 'live', 'self'], 'the oldest dead rows went first');
      await store.authFailure('self', T0 + 5001, limits);
      assert.deepEqual(await sources(), ['live', 'self']);
    },
  ],
  [
    'provider keys: upsert, delete reports whether a record went, and every precheck returns all records',
    async ({ store }) => {
      await store.setProviderKey('claude', 'record-1', '2026-10-21T12:00:00.000Z');
      await store.setProviderKey('gemini', 'record-2', '2026-10-21T12:00:01.000Z');
      await store.setProviderKey('claude', 'record-3', '2026-10-21T12:00:02.000Z');
      assert.deepEqual((await store.authPrecheck('k', T0)).keys, { claude: 'record-3', gemini: 'record-2' });
      assert.equal(await store.deleteProviderKey('claude'), true);
      assert.equal(await store.deleteProviderKey('claude'), false);
      assert.deepEqual((await store.authPrecheck('k', T0)).keys, { gemini: 'record-2' });
      await assert.rejects(store.setProviderKey('openrouter', 'record', 'not a time'));
    },
  ],
  [
    'cooldowns: provider isolation, exact expiry, concurrent maximum and literal strings',
    async ({ store }) => {
      assert.equal(await store.getCooldown('claude', T0), null);
      await store.setCooldown('claude', T0 + 1000, 'rate_limited');
      await store.setCooldown('openai', T0 + 2000, 'unavailable');
      assert.deepEqual(await store.getCooldown('claude', T0), { untilMs: T0 + 1000, reason: 'rate_limited' });
      assert.deepEqual(await store.getCooldown('openai', T0), { untilMs: T0 + 2000, reason: 'unavailable' });
      assert.equal(await store.getCooldown('morph', T0), null);
      assert.deepEqual(await store.getCooldown('claude', T0 + 999), { untilMs: T0 + 1000, reason: 'rate_limited' });
      assert.equal(await store.getCooldown('claude', T0 + 1000), null);
      await Promise.all([5000, 3000, 9000, 7000].map((ms) => store.setCooldown('claude', T0 + ms, `reason-${ms}`)));
      assert.deepEqual(await store.getCooldown('claude', T0), { untilMs: T0 + 9000, reason: 'reason-9000' });
      await store.setCooldown('claude', T0 + 2000, 'shorter');
      assert.deepEqual(await store.getCooldown('claude', T0), { untilMs: T0 + 9000, reason: 'reason-9000' });
      assert.equal(await store.getCooldown('claude', T0 + 9000), null);
      await store.setCooldown('claude', T0 + 10_000, 'recovered');
      assert.deepEqual(await store.getCooldown('claude', T0 + 9000), { untilMs: T0 + 10_000, reason: 'recovered' });
      await Promise.all([8_640_000_000_000_000, T0 + 2000].map((until) => store.setCooldown('morph', until, 'unavailable')));
      assert.deepEqual(await store.getCooldown('morph', T0), { untilMs: 8_640_000_000_000_000, reason: 'unavailable' });
      const hostile = "'); DROP TABLE michael_router.events; --";
      await store.setCooldown(hostile, T0 + 500, hostile);
      assert.deepEqual(await store.getCooldown(hostile, T0), { untilMs: T0 + 500, reason: hostile });
      for (const bad of [NaN, Infinity, 1.5, 2 ** 53, '1', null]) {
        await assert.rejects(store.getCooldown('claude', bad));
        await assert.rejects(store.setCooldown('claude', bad, 'bad'));
      }
      await assert.rejects(store.getCooldown(null, T0));
      await assert.rejects(store.setCooldown('claude', T0, null));
    },
  ],
  [
    'usage: entries add up exactly (repeats within one call too), ranges are inclusive, and days before retainFromDay are purged',
    async ({ store, usageRows }) => {
      const e = (/** @type {string} */ metric, /** @type {number} */ value, model = 'claude-haiku-5-5') => ({ provider: 'claude', model, metric, value });
      const keep = { retainFromDay: '2025-09-17' };
      await store.addUsage('2026-10-20', [e('requests', 1), e('input_tokens', 10)], keep);
      await store.addUsage('2026-10-21', [e('requests', 1), e('requests', 2), e('input_tokens', 5)], keep);
      await store.addUsage('2026-10-21', [e('requests', 4), e('requests', 1, 'claude-opus-5-6')], keep);
      await store.addUsage('2026-10-21', [], keep);
      const total = (/** @type {string} */ metric, /** @type {number} */ value, model = 'claude-haiku-5-5') => ({ provider: 'claude', model, metric, value });
      assert.deepEqual(sorted(await store.readUsageSummary('2026-10-21', '2026-10-21')), sorted([total('requests', 7), total('input_tokens', 5), total('requests', 1, 'claude-opus-5-6')]));
      assert.equal((await usageRows()).length, 5);
      assert.deepEqual(
        sorted(await store.readUsageSummary('2026-10-20', '2026-10-21')),
        sorted([total('requests', 8), total('input_tokens', 15), total('requests', 1, 'claude-opus-5-6')]),
        'the summary sums each counter across the inclusive range',
      );
      assert.deepEqual(await store.readUsageSummary('2026-10-22', '2026-10-30'), []);
      await assert.rejects(store.readUsageSummary('2026-10-22', 'tomorrow'));

      await store.addUsage('2026-10-22', [e('requests', 1)], { retainFromDay: '2026-10-21' });
      assert.deepEqual(
        (await usageRows()).map((r) => r.day).sort(),
        ['2026-10-21', '2026-10-21', '2026-10-21', '2026-10-22'],
        'the day before retainFromDay was purged',
      );
      for (const bad of [0, -1, 1.5, 2 ** 53, '1', null]) await assert.rejects(store.addUsage('2026-10-22', [e('requests', /** @type {any} */ (bad))], keep), String(bad));
      await assert.rejects(store.addUsage('2026-10-2', [e('requests', 1)], keep));
      await store.addUsage('2026-10-20', Array.from({ length: 1005 }, (_, i) => e('requests', 1, `m${i}`)), keep);
      for (let i = 0; i < 3; i++) await store.addUsage('2026-10-22', [e('requests', 1)], { retainFromDay: '2026-10-22' });
      assert.deepEqual(await store.readUsageSummary('2026-10-20', '2026-10-20'), [], 'a purge backlog drains over later calls');
    },
  ],
  [
    'events: newest first, the stored JSON text exactly as given, and at most max kept',
    async ({ store }) => {
      const texts = Array.from({ length: 7 }, (_, i) => JSON.stringify({ i, kind: 'auth', z: 1, a: 2 }));
      texts.push('{"b":1,  "a":[1, 2]}');
      for (const t of texts) await store.appendEvent(t, 5);
      assert.deepEqual(await store.listEvents(5), texts.slice(-5).reverse(), 'field order and spacing kept');
      assert.deepEqual(await store.listEvents(2), texts.slice(-2).reverse());
      await assert.rejects(store.appendEvent('{"truncated', 5));
      assert.deepEqual(await store.listEvents(200), texts.slice(-5).reverse());
      for (const bad of [0, -1, 1.5]) await assert.rejects(store.listEvents(bad), TypeError, String(bad));
    },
  ],
  [
    'events: optional kind filter returns newest matching JSON objects up to max',
    async ({ store }) => {
      const rows = [
        '{"i":1,"kind":"auth"}',
        '{"i":2,"kind":"upstream"}',
        '"not-an-object"',
        '{"i":3,"kind":123}',
        '["array"]',
        '{"i":4,"kind":"gateway"}',
        '{"i":5,"kind":"auth"}',
        '{"i":6,"kind":"upstream"}',
      ];
      for (const r of rows) await store.appendEvent(r, 20);
      assert.deepEqual(await store.listEvents(1, 'auth'), ['{"i":5,"kind":"auth"}']);
      assert.deepEqual(await store.listEvents(5, 'auth'), ['{"i":5,"kind":"auth"}', '{"i":1,"kind":"auth"}']);
      assert.deepEqual(await store.listEvents(5, 'upstream'), ['{"i":6,"kind":"upstream"}', '{"i":2,"kind":"upstream"}']);
      assert.deepEqual(await store.listEvents(5, '123'), [], 'numeric kind must not match string filter');
      assert.deepEqual(await store.listEvents(5, 'missing'), []);
    },
  ],
  [
    'events: exactly the newest max are kept, also across gaps in the ids',
    async ({ store, eventIdGap }) => {
      const event = (/** @type {number} */ i) => JSON.stringify({ kind: 'auth', i });
      const newest = (/** @type {number} */ last, /** @type {number} */ n) => Array.from({ length: n }, (_, k) => event(last - k));
      for (const i of [1, 2, 3]) await store.appendEvent(event(i), 5);
      await eventIdGap(50);
      await store.appendEvent(event(4), 5);
      assert.deepEqual(await store.listEvents(200), newest(4, 4), 'fewer than max: nothing is trimmed');
      for (const i of [5, 6]) await store.appendEvent(event(i), 5);
      await eventIdGap(50);
      await store.appendEvent(event(7), 5);
      assert.deepEqual(await store.listEvents(200), newest(7, 5));
      for (const bad of [0, -1, 1.5]) await assert.rejects(store.appendEvent(event(8), bad), TypeError, String(bad));
      assert.deepEqual(await store.listEvents(200), newest(7, 5), 'a count below 1 is refused before anything is written');
    },
  ],
  [
    'hostile strings round-trip literally through sources, providers, models and records',
    async ({ store, authRow }) => {
      const hostile = [
        `it's "quoted"`,
        'back\\slash \\x00 \\\\ \\n',
        '100% _under_ %_% LIKE',
        'unicode é 漢字 🚀 ‮ right-to-left',
        "'); DROP TABLE michael_router.events; --",
        '$1 $$ dollar-quoted $$ ::text',
        `${'m'.repeat(1000)}🚀`,
      ];
      for (const [i, h] of hostile.entries()) {
        assert.equal((await store.authPrecheck(h, T0)).inflight, 1);
        assert.deepEqual(await store.authFailure(h, T0, { windowMs: 1000, maxFailures: 5 }), { failures: 1, strikes: null });
        assert.equal((await authRow(h))?.source, h);
        await store.setProviderKey(h, `${h} record`, '2026-10-21T12:00:00.000Z');
        await store.addUsage('2026-10-21', [{ provider: h, model: h, metric: 'requests', value: i + 1 }], { retainFromDay: '2025-09-17' });
        await store.appendEvent(JSON.stringify({ message: h }), 200);
      }
      const { keys } = await store.authPrecheck('k', T0);
      assert.deepEqual(keys, Object.fromEntries(hostile.map((h) => [h, `${h} record`])));
      assert.deepEqual(
        sorted(await store.readUsageSummary('2026-10-21', '2026-10-21')),
        sorted(hostile.map((h, i) => ({ provider: h, model: h, metric: 'requests', value: i + 1 }))),
      );
      assert.deepEqual((await store.listEvents(200)).map((/** @type {string} */ t) => JSON.parse(t).message), [...hostile].reverse());
    },
  ],
];

for (const kind of Object.keys(BACKENDS)) {
  describe(`${kind} store`, () => {
    for (const [i, [name, fn]] of CASES.entries()) {
      test(name, async () => {
        const backend = await BACKENDS[kind](`contract_${i}`);
        try {
          await fn(backend);
        } finally {
          await backend.close();
        }
      });
    }
  });
}
