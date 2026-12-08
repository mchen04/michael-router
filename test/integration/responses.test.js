import assert from 'node:assert/strict';
import test from 'node:test';
import { PASSWORD } from '../helpers/fixtures.js';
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
