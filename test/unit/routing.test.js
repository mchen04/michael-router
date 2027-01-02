import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GatewayError } from '../../src/http.js';
import { classifyFallback, routeModel, usesTools } from '../../src/routing.js';

test('routing table: "/" -> openrouter (first match), claude- -> claude, gemini- -> gemini; names forwarded unchanged', () => {
  const cases = [
    ['anthropic/claude-sonnet-5-5:free', 'openrouter'],
    ['openrouter/free', 'openrouter'],
    ['claude-x/y:free', 'openrouter'],
    ['gemini-2.5-flash/variant:free', 'openrouter'],
    ['gpt-6.1-sol', 'openai'],
    ['o3', 'openai'],
    ['o4-mini', 'openai'],
    ['gpt-x/y:free', 'openrouter'],
    ['claude-haiku-5-5', 'claude'],
    ['claude-', 'claude'],
    ['gemini-2.5-flash-lite', 'gemini'],
  ];
  for (const [model, provider] of cases) assert.deepEqual(routeModel(model), { provider, model }, model);
});

test('missing, malformed and unroutable model names are 400s with distinct codes', () => {
  /** @param {unknown} model @param {string} code */
  const rejects = (model, code) =>
    assert.throws(
      () => routeModel(model),
      (/** @type {any} */ e) => e instanceof GatewayError && e.status === 400 && e.code === code,
      JSON.stringify(model),
    );
  for (const m of [undefined, null, '']) rejects(m, 'model_required');
  for (const m of [42, ['claude-x'], { id: 'claude-x' }, ' claude-x', '-claude', 'claude x', 'claude-é', 'claude-x\n', `claude-${'a'.repeat(122)}`]) {
    rejects(m, 'invalid_model');
  }
  assert.equal(routeModel(`claude-${'a'.repeat(121)}`).model.length, 128, '128 characters is the maximum');
  for (const m of ['other-model', 'Claude-haiku-5-5', 'GEMINI-2.5-pro', 'o-series']) rejects(m, 'model_not_routable');
  assert.throws(() => routeModel('other-model'), /contain.*"\/".*"claude-".*"gemini-".*"gpt-"/s, 'the message lists the three rules');
});

for (const model of ['Morphology-7b', 'morphology-7b', 'MoRpHology-7b']) {
  test(`unroutable model ${model} is quoted exactly as sent`, () => {
    assert.throws(() => routeModel(model), (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, 'model_not_routable');
      assert.ok(error.message.startsWith(`Model "${model}" is not routable.`));
      return true;
    });
  });
}

test('only an Anthropic HTTP 400 invalid request reporting a too-low credit balance becomes quota_exhausted', () => {
  const lowCredit = 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.';
  const claude = (message) => ({ provider: 'claude', status: 400, info: { code: 'invalid_request_error', message } });
  assert.equal(classifyFallback(claude(lowCredit)), 'quota_exhausted');
  assert.equal(classifyFallback({ provider: 'openai', status: 400, info: { code: 'invalid_request_error', message: lowCredit } }), null);
  assert.equal(classifyFallback(claude('Your credit card was declined; update billing details.')), null);
  assert.equal(classifyFallback(claude('Your credit limit is too low for this request.')), null);
  assert.equal(classifyFallback(claude(`${lowCredit} This request was blocked by our safety policy.`)), null);
  assert.equal(classifyFallback(claude(`messages.0.content.0.text: unexpected value "${lowCredit}"`)), null);
  assert.equal(classifyFallback(claude(`  ${lowCredit}\n`)), 'quota_exhausted');
  assert.equal(classifyFallback(claude('messages: field required')), null);
});

test('OpenRouter rejects chained modifiers, presets, router aliases, multi-slash, and empty segments ending in :free', () => {
  for (const model of [
    'vendor/model:online:free',
    'vendor/model:nitro:free',
    'vendor/model:floor:free',
    'vendor/model:exacto:free',
    'vendor/model@preset/paid:free',
    'vendor/model@preset:free',
    'openrouter/auto:free',
    'OpenRouter/auto:free',
    'vendor/a/b:free',
    'vendor/:free',
    'vendor/model::free',
    'vendor/.hidden:free',
  ]) {
    assert.throws(
      () => routeModel(model),
      (e) => e instanceof GatewayError && e.status === 400 && e.code === 'model_not_allowed',
      model,
    );
  }
});

test('usesTools requires real arrays and never throws on objects with non-callable length.toString', () => {
  assert.equal(usesTools({ tools: { length: { toString: 1 } }, messages: [{ role: 'user', content: 'hi' }] }), false);
  assert.equal(usesTools({ messages: [{ role: 'assistant', tool_calls: { length: { toString: 1 } } }] }), false);
  assert.equal(usesTools({ tools: 'none', messages: [{ role: 'user', content: 'hi' }] }), false);
  assert.equal(usesTools({ tools: { length: 2 }, messages: [{ role: 'user', content: 'hi' }] }), false);
  assert.equal(usesTools({ messages: [{ role: 'assistant', tool_calls: 'none' }] }), false);
  assert.equal(usesTools({ tools: [{ type: 'function', function: { name: 'f' } }] }), true);
  assert.equal(usesTools({ messages: [{ role: 'tool', tool_call_id: '1', content: 'ok' }] }), true);
  assert.equal(usesTools({ messages: [{ role: 'assistant', tool_calls: [{ id: '1' }] }] }), true);
});
