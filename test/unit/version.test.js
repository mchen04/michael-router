import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { VERSION, shortCommit } from '../../src/version.js';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const vercel = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'));

test('version comes from package.json; commit is the short VERCEL_GIT_COMMIT_SHA', () => {
  assert.equal(VERSION, pkg.version);
  assert.equal(shortCommit('0123456789abcdef0123456789abcdef01234567'), '0123456');
  assert.equal(shortCommit(undefined), null);
  assert.equal(shortCommit('not-a-sha'), null);
});

test('package.json and vercel.json match DESIGN §2/§11', () => {
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines.node, '24.x');
  assert.deepEqual(Object.keys(pkg.dependencies), ['@neondatabase/serverless', '@vercel/functions', 'pg']);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(vercel.framework, null);
  assert.equal(vercel.outputDirectory, 'public');
  assert.equal(vercel.buildCommand, '');
  assert.deepEqual(vercel.regions, ['cle1'], 'the function runs next to the database (DEPLOY.md step 5.1)');
  const [route] = vercel.routes;
  const forwarded = (/** @type {string} */ path) => new RegExp(`^${route.src}$`).exec(path)?.[1] ?? null;
  assert.equal(route.dest, 'https://michael-router.michaelluochen1.workers.dev/$1');
  assert.equal(forwarded('/v1/chat/completions'), 'v1/chat/completions');
  assert.equal(forwarded('/control/keys/openai'), 'control/keys/openai');
  assert.equal(forwarded('/v1'), 'v1');
  for (const path of ['/', '/v10/models', '/docs/v1/', '/controls', '/llms.txt']) assert.equal(forwarded(path), null, path);
  assert.deepEqual(vercel.functions['api/router.js'], { maxDuration: 300, supportsCancellation: true });
});

test('api/router.js exports a Web fetch handler', async () => {
  const mod = await import('../../api/router.js');
  assert.equal(typeof mod.default.fetch, 'function');
});

test('src/worker.js exports a Cloudflare Workers fetch handler', async () => {
  const mod = await import('../../src/worker.js');
  assert.equal(typeof mod.default.fetch, 'function');
});
