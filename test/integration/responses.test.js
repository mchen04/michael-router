import assert from 'node:assert/strict';
import test from 'node:test';
import { PASSWORD, bearer, fakeClock } from '../helpers/fixtures.js';
import { makeHarness } from '../helpers/harness.js';

test('POST /v1/responses forwards OpenAI Responses requests and records usage', async (t) => {
  const seen = [];
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), method: init.method, body: JSON.parse(new TextDecoder().decode(init.body)) });
    return new Response(JSON.stringify({
      id: 'resp_123',
      object: 'response',
      model: 'gpt-6.2-sol',
      output: [{
        type: 'function_call',
        call_id: 'call_1',
        name: 'list_schedules',
        arguments: '{}',
      }],
      usage: { input_tokens: 42, output_tokens: 11, input_tokens_details: { cached_tokens: 5 }, output_tokens_details: { reasoning_tokens: 4 } },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const h = await makeHarness({
    env: {
      OPENAI_API_KEY: 'sk-test-openai-key',
      OPENAI_BASE_URL: 'https://openai.example.test',
    },
  });

  const res = await h.handler(new Request('https://router.example.test/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${PASSWORD}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-6.2-sol',
      input: [{ role: 'user', content: 'List schedules' }],
      tools: [{ type: 'function', name: 'list_schedules', parameters: { type: 'object', properties: {} } }],
    }),
  }));

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.id, 'resp_123');
  assert.equal(body.output[0].name, 'list_schedules');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://openai.example.test/v1/responses');
  assert.equal(seen[0].body.model, 'gpt-6.2-sol');

  const streamRes = await h.handler(new Request('https://router.example.test/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${PASSWORD}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-6.2-sol', input: 'hi', stream: true }),
  }));
  assert.equal(streamRes.status, 400);
});

test('GET /control/usage estimates gpt-6.2-sol cost with cache writes instead of marking calls cost_unknown', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/v1/responses')) {
      return new Response(JSON.stringify({
        id: 'resp_priced',
        object: 'response',
        model: 'gpt-6.2-sol',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: {
          input_tokens: 100000,
          output_tokens: 10000,
          input_tokens_details: { cached_tokens: 40000, cache_write_tokens: 20000, cache_write_tokens_details: { ttl_30m_tokens: 8000, ttl_12h_tokens: 12000 } },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      id: 'chatcmpl_priced',
      object: 'chat.completion',
      model: 'gpt-6.2-sol',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 300000,
        completion_tokens: 10000,
        prompt_tokens_details: { cached_tokens: 100000, cache_write_tokens: 50000 },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const h = await makeHarness({
    clock: fakeClock(Date.parse('2026-12-29T20:00:00Z')),
    env: {
      OPENAI_API_KEY: 'sk-test-openai-key',
      OPENAI_BASE_URL: 'https://openai.example.test',
    },
  });

  const userHeaders = { authorization: `Bearer ${PASSWORD}`, 'content-type': 'application/json' };
  const respRes = await h.call('/v1/responses', {
    method: 'POST',
    headers: userHeaders,
    body: JSON.stringify({ model: 'gpt-6.2-sol', input: 'Summarize' }),
  });
  const chatRes = await h.call('/v1/chat/completions', {
    method: 'POST',
    headers: userHeaders,
    body: JSON.stringify({ model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'Long context' }] }),
  });
  assert.deepEqual([respRes.status, chatRes.status], [200, 200]);
  await h.settle();

  const usage = await h.call('/control/usage?days=1', { headers: bearer() });
  assert.equal(usage.status, 200);
  const row = usage.json.models.find((m) => m.provider === 'openai' && m.model === 'gpt-6.2-sol');
  assert.ok(row, 'expected gpt-6.2-sol row in /control/usage');
  assert.deepEqual(
    {
      requests: row.requests,
      prompt_tokens: row.prompt_tokens,
      completion_tokens: row.completion_tokens,
      cached_tokens: row.cached_tokens,
      cache_write_tokens: row.cache_write_tokens,
      cache_write_12h_tokens: row.cache_write_12h_tokens,
      cost_estimated: row.cost_estimated,
      cost_unknown: row.cost_unknown,
      cost_nusd: row.cost_nusd,
      cost_usd: row.cost_usd,
      cost_status: row.cost_status,
    },
    {
      requests: 2,
      prompt_tokens: 400000,
      completion_tokens: 20000,
      cached_tokens: 140000,
      cache_write_tokens: 70000,
      cache_write_12h_tokens: 12000,
      cost_estimated: 2,
      cost_unknown: 0,
      cost_nusd: 1_284_000_000,
      cost_usd: 1.284,
      cost_status: 'estimated',
    },
  );
});
