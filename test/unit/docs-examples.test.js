import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createHandler } from '../../src/handler.js';
import { PRICING, costOf, priceEntry } from '../../src/pricing.js';
import { routeImageModel, routeModel } from '../../src/routing.js';
import { ENV_KEYS, baseEnv, bearer } from '../helpers/fixtures.js';

const API_DOC = readFileSync(new URL('../../docs/API.md', import.meta.url), 'utf8');
const CLI_DOC = readFileSync(new URL('../../docs/CLI.md', import.meta.url), 'utf8');

const NON_TABLE_TOKENS = new Set(['automatic', 'vendor/model:free', 'unknown-model', 'gemini-key-file']);
const MODEL_TOKEN = /\b(?:claude-[a-z0-9.-]+|gemini-[a-z0-9.-]+|gpt-[a-z0-9.-]+|o\d(?:-[a-z0-9.-]+)?|kimi-[a-z0-9.-]+|deepseek-[a-z0-9.-]+|openrouter\/[a-z0-9.:/_-]+)\b/g;

/**
 * Extracts concrete model IDs from a Markdown doc, omitting URLs, wildcard prefixes, and fake-provider scenario names.
 * @param {string} markdown
 * @returns {string[]}
 */
function extractDocumentedModels(markdown) {
  const withoutUrls = markdown.replace(/https?:\/\/[^\s)>\]]+/g, '');
  const found = new Set();

  for (const [, , raw] of withoutUrls.matchAll(/(?:["']model["']\s*:\s*|model\s*=\s*|model\s*:\s*)(["'])([^"']+)\1/g)) {
    found.add(raw);
  }
  for (const [, , raw] of withoutUrls.matchAll(/\bmrouter\s+(?:ask|test|image)\b[^\n]*?\s(?:-m|--model)(?:=|\s+)(["']?)([^\s"'`]+)\1/g)) {
    found.add(raw);
  }
  for (const match of withoutUrls.matchAll(MODEL_TOKEN)) {
    const token = match[0];
    const rest = withoutUrls.slice(match.index + token.length);
    if (token.endsWith('-') || rest.startsWith('-*') || rest.startsWith('-`') || rest.startsWith('*')) continue;
    if (/(?:^|[-/])fake-/.test(token)) continue;
    found.add(token);
  }

  for (const ignored of NON_TABLE_TOKENS) found.delete(ignored);
  return [...found].sort();
}

/** @param {string} markdown @param {string} heading @returns {string} */
function jsonBlockAfter(markdown, heading) {
  const start = markdown.indexOf(heading);
  assert.notEqual(start, -1, `missing heading ${heading}`);
  const match = markdown.slice(start).match(/```json\n([\s\S]*?)\n```/);
  assert.ok(match, `missing JSON code block after ${heading}`);
  return match[1];
}

test('docs/API.md GET /v1/models sample matches actual GET /v1/models response entries', async () => {
  const sample = JSON.parse(jsonBlockAfter(API_DOC, '### 5.1 `GET /v1/models`'));
  const handle = createHandler({
    env: await baseEnv({
      ...ENV_KEYS,
      OPENAI_API_KEY: 'sk-proj-fake-SENTINEL-env-openai-0001',
      MORPH_API_KEY: 'sk-morph-fake-SENTINEL-env-morph-0001',
    }),
    logSink: () => {},
  });
  const res = await handle(new Request('https://router.test/v1/models', { headers: bearer() }));
  assert.equal(res.status, 200);
  const actual = await res.json();

  assert.equal(sample.object, actual.object);
  assert.ok(Array.isArray(sample.data) && sample.data.length > 0);
  for (const entry of sample.data) {
    const live = actual.data.find((/** @type {any} */ item) => item.id === entry.id);
    assert.ok(live, `sample model ${entry.id} is not returned by GET /v1/models`);
    assert.deepEqual(entry, live, `sample entry for ${entry.id} differs from GET /v1/models`);
  }
});

test('docs/API.md and docs/CLI.md examples name only listed, priced models', () => {
  const nowMs = Date.now();
  const sampleUsage = { prompt_tokens: 1000, completion_tokens: 200, cached_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 };

  for (const [name, markdown] of [['docs/API.md', API_DOC], ['docs/CLI.md', CLI_DOC]]) {
    const models = extractDocumentedModels(markdown);
    assert.ok(models.length > 0, `${name}: expected at least one model example`);

    for (const model of models) {
      assert.ok(Object.hasOwn(PRICING.models, model), `${name}: "${model}" is not in src/pricing.json`);
      const entry = PRICING.models[model];
      const routed = model.startsWith('gpt-image-') ? routeImageModel(model) : routeModel(model);
      assert.equal(routed.provider, entry.provider, `${name}: "${model}" routes to ${routed.provider}, table says ${entry.provider}`);

      if (entry.priced === false) {
        assert.equal(costOf(entry.provider, model, { ...sampleUsage, cost: 0.001 }, nowMs).status, 'exact', `${name}: ${model}`);
      } else {
        assert.ok(priceEntry(entry.provider, model, nowMs), `${name}: "${model}" has no active price entry`);
        assert.equal(costOf(entry.provider, model, sampleUsage, nowMs).status, 'estimated', `${name}: "${model}" records cost_unknown`);
      }
    }
  }

  const events = JSON.parse(jsonBlockAfter(API_DOC, '### 5.3 Recent events'));
  assert.ok(Array.isArray(events) && events.length > 0);
  for (const event of events) {
    assert.ok(Object.hasOwn(PRICING.models, event.model), `GET /control/errors sample "${event.model}" is not in src/pricing.json`);
    assert.equal(routeModel(event.model).provider, event.provider);
  }
});
