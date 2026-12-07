import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GatewayError } from '../../src/http.js';
import { costOf } from '../../src/pricing.js';
import { routeDecisionModel } from '../../src/routing.js';
import { normalizeDecisionUsage, usageEntries } from '../../src/usage.js';
import { bearer } from '../helpers/fixtures.js';
import { makeHarness } from '../helpers/harness.js';

const NOW = Date.parse('2026-12-07T18:00:00Z');
const OPENAI_KEY = 'sk-proj-fake-SENTINEL-decisions-0001';

test('routeDecisionModel: OpenAI text models route to openai; image and non-OpenAI models are 400', () => {
  for (const model of ['gpt-6-luna', 'gpt-6.1-sol', 'o3', 'o4-mini']) {
    assert.deepEqual(routeDecisionModel(model), { provider: 'openai', model }, model);
  }
  const refused = (model, code) =>
    assert.throws(() => routeDecisionModel(model), (err) => err instanceof GatewayError && err.status === 400 && err.code === code, String(model));
  for (const model of ['gpt-image-2', 'gpt-image-2.5-sunburst', 'claude-haiku-5-5', 'gemini-3.5-flash-lite', 'openrouter/free', 'kimi-k3.1-pro']) {
    refused(model, 'model_not_routable');
  }
  refused(undefined, 'model_required');
  refused('', 'model_required');
  refused(42, 'invalid_model');
  refused('gpt 6 luna', 'invalid_model');
});

test('normalizeDecisionUsage: bills input tokens at model rate and output tokens at $0', () => {
  const u = normalizeDecisionUsage({
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 200, cache_write_tokens: 100 },
    output_tokens: 50,
    output_tokens_details: { reasoning_tokens: 10 },
    total_tokens: 1050,
  });
  assert.deepEqual(u, {
    prompt_tokens: 1000,
    completion_tokens: 0,
    cached_tokens: 200,
    cache_write_tokens: 100,
    reasoning_tokens: 0,
  });
  assert.equal(normalizeDecisionUsage(null), null);
  assert.deepEqual(costOf('openai', 'gpt-6-luna', u, NOW), {
    status: 'estimated',
    nusd: 700 * 100 + 200 * 10 + 100 * 125,
  });
  const metrics = usageEntries({ provider: 'openai', model: 'gpt-6-luna', nowMs: NOW, error: false, billable: true, usage: u, usageFinal: true }).map((e) => `${e.metric}=${e.value}`);
  assert.deepEqual(metrics, ['requests=1', 'prompt_tokens=1000', 'cached_tokens=200', 'cache_write_tokens=100', 'cost_nusd=84500', 'cost_estimated=1']);
});

test('POST /v1/decisions: auth, method check, model validation, proxy forwarding, redirect safety, and usage recording', async () => {
  const h = await makeHarness({
    env: { OPENAI_API_KEY: OPENAI_KEY, OPENAI_BASE_URL: 'https://openai.example.test' },
    clock: { now: () => NOW },
  });

  assert.equal((await h.call('/v1/decisions', { method: 'POST', body: '{}' })).status, 401);
  const wrongMethod = await h.call('/v1/decisions', { method: 'GET', headers: bearer() });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');

  const badModel = await h.call('/v1/decisions', {
    method: 'POST',
    headers: { ...bearer(), 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-haiku-5-5', input: 'hi', questions: [] }),
  });
  assert.equal(badModel.status, 400);
  assert.equal(badModel.json.error.code, 'model_not_routable');

  const originalFetch = globalThis.fetch;
  try {
    let seenUrl = '';
    let seenInit = null;
    globalThis.fetch = async (url, init) => {
      seenUrl = String(url);
      seenInit = init;
      return new Response(
        JSON.stringify({
          model: 'gpt-6-luna',
          answers: [{ type: 'predicate', name: 'is_urgent', probability: 0.91 }],
          usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 }, output_tokens: 4, total_tokens: 124 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const payload = {
      model: 'gpt-6-luna',
      input: 'Production database is down.',
      questions: [{ type: 'predicate', name: 'is_urgent', instructions: 'Is this urgent?' }],
    };
    const ok = await h.call('/v1/decisions', {
      method: 'POST',
      headers: { ...bearer(), 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(ok.status, 200);
    assert.equal(seenUrl, 'https://openai.example.test/v1/decisions');
    assert.equal(seenInit.redirect, 'manual');
    assert.equal(seenInit.headers.authorization, `Bearer ${OPENAI_KEY}`);
    assert.equal(ok.headers.get('x-router-provider'), 'openai');
    assert.equal(ok.headers.get('x-router-model'), 'gpt-6-luna');
    assert.equal(ok.json.answers[0].probability, 0.91);

    await h.settle();
    const usageRes = await h.call('/control/usage?days=1', { headers: bearer() });
    assert.equal(usageRes.status, 200);
    const row = usageRes.json.models.find((m) => m.model === 'gpt-6-luna');
    assert.equal(row.requests, 1);
    assert.equal(row.prompt_tokens, 120);
    assert.equal(row.cached_tokens, 20);
    assert.equal(row.completion_tokens, 0);
    assert.equal(row.cost_nusd, 100 * 100 + 20 * 10);

    globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } });
    const redir = await h.call('/v1/decisions', {
      method: 'POST',
      headers: { ...bearer(), 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(redir.status, 502);
    assert.equal(redir.json.error.code, 'upstream_unreachable');
    assert.match(redir.json.error.message, /redirect/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
