import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { finishCliSuite, makeHome, runCli } from '../helpers/cli.js';

const env = { MROUTER_PASSWORD: 'stub-router-password' };
const bytes = Buffer.from('media-bytes');
const seen = [];
let server;
let url;
let block;

before(async () => {
  server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push({ url: req.url, body: raw ? JSON.parse(raw) : null });
    if (req.url.endsWith('/content')) { res.writeHead(200, { 'content-type': 'video/mp4' }); return res.end(bytes); }
    res.writeHead(200, { 'content-type': 'application/json', 'x-router-provider': 'gemini' });
    if (req.url.startsWith('/v1/files/')) return res.end(JSON.stringify({ state: 'ACTIVE' }));
    res.end(JSON.stringify({ id: 'v1_x', steps: [{ type: 'model_output', content: block ? [block] : [] }], usage: { total_input_tokens: 0, total_output_tokens: 0 } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await finishCliSuite();
});

test('video asks for a short 720p file, downloads it and never overwrites', async () => {
  const home = await makeHome();
  const out = path.join(home, 'boat');
  block = { type: 'video', mime_type: 'video/mp4', uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc-1:download?alt=media' };
  const run = () => runCli(['video', '--url', url, '-o', out, 'a', 'boat'], { home, env });
  const r = await run();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `${out}.mp4\n`);
  assert.deepEqual(seen.map((s) => s.url), ['/v1/interactions', '/v1/files/abc-1', '/v1/files/abc-1/content']);
  assert.deepEqual(seen[0].body, { model: 'gemini-omni-1.2-flash', input: 'a boat', response_format: { type: 'video', delivery: 'uri', duration: '5s', resolution: '720p' } });
  assert.deepEqual(await readFile(`${out}.mp4`), bytes);
  await writeFile(`${out}.mp4`, 'keep');
  assert.equal((await run()).code, 1);
  assert.equal(await readFile(`${out}.mp4`, 'utf8'), 'keep');
});

test('music saves the song and reports its flat price; a blocked prompt fails', async () => {
  const home = await makeHome();
  const out = path.join(home, 'song');
  block = { type: 'audio', mime_type: 'audio/mpeg', data: bytes.toString('base64') };
  const r = await runCli(['music', '--url', url, '--json', '-o', out, 'calm piano'], { home, env });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).cost, { usd: 0.1, status: 'estimated' });
  assert.deepEqual(await readFile(`${out}.mp3`), bytes);
  block = null;
  assert.equal((await runCli(['music', '--url', url, '-o', `${out}2`, 'x'], { home, env })).code, 1);
});

test('bad options stop before any request', async () => {
  const home = await makeHome();
  const count = seen.length;
  for (const args of [['video', '--duration', '20', 'x'], ['video', '--resolution', '8k', 'x'], ['video', '--aspect', '1:1', 'x'], ['video', '--image', 'a.gif', 'x'], ['music', '-m', 'gpt-6-luna', 'x'], ['music']]) {
    assert.equal((await runCli([...args, '--url', url], { home, env })).code, 2, args.join(' '));
  }
  assert.equal(seen.length, count);
});
