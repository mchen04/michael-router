// What a successful reply looks like after the router, for every provider, whole and streamed.
// Intent, from the owner's approved fix of 2026-12-23: replies reach apps unchanged, except that
// the router's own configured passwords and keys are removed; error text, logs and usage labels
// still lose anything shaped like a key.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSWORD, ROUTER_SECRET, bearer } from '../helpers/fixtures.js';
import { makeHarness } from '../helpers/harness.js';
import { REPLY_PROVIDERS, cut, errorFrame, readReply, replyFrames, startReplyProviders, wholeReply } from '../helpers/reply-providers.js';

/** The shop link the router broke on 2026-12-23. */
const LINK = 'https://shop.example.com/products/Womens-Relaxed-Linen-Shirt-12345-Sand/Size-M';
/** Shaped like keys, but none of them is configured. */
const KEY_SHAPED = 'sk-ant-api03-docs-example-0001 and Bearer abc.def and 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b';
const ENCRYPTED_CONTENT =
  'gAAAAABpSxQ2Zr8vK1mW0c9TqLJfY3uXhBn5EoRzD7iPgVwA4sNkUe6HtMbC-yQjG2xFlOa_S0dIpZrT8vW1nKq3LmXcY9BfJhE5uRoD7gPiVwA4sNkUe6HtMbCyQjG2xFlOaS0dIpZrT8vW1nKq3LmXcY9BfJhE5uRoD7gPiVw==';
const KEY = 'sk-proj-SENTINEL-Primary0001key';
const KEY_2 = 'sk-proj-SENTINEL-Fallback002key';

/** @type {Awaited<ReturnType<typeof startReplyProviders>>} */
let providers;
/** @type {Awaited<ReturnType<typeof makeHarness>>} */
let h;
before(async () => {
  providers = await startReplyProviders();
  const keys = Object.fromEntries(REPLY_PROVIDERS.flatMap(([, name]) => [[`${name}_API_KEY`, KEY], [`${name}_API_KEY_2`, KEY_2]]));
  h = await makeHarness({ env: { ...providers.env, ...keys } });
});
after(() => providers.close());

/** @param {string} path @param {Record<string, unknown>} body */
const post = (path, body) => h.call(path, { method: 'POST', headers: bearer(PASSWORD), body: JSON.stringify(body) });
/** @param {string} model @param {boolean} stream */
const chat = (model, stream) => post('/v1/chat/completions', { model, stream, messages: [{ role: 'user', content: 'Save this link' }] });

/** How a reply travels: whole, or streamed in pieces of a size. */
const WAYS = /** @type {const} */ ([['whole', 0], ['streamed in one piece', 1000], ['streamed in pieces of 7', 7], ['streamed one character at a time', 1]]);
/** @param {string} provider @param {Required<import('../helpers/reply-providers.js').Reply>} reply @param {number} size */
function answerWith(provider, reply, size) {
  if (size === 0) return providers.answer(() => ({ body: wholeReply(provider, reply) }));
  const pieces = /** @type {const} */ (['thinking', 'text', 'args']).flatMap((field) => cut(reply[field], size).map((piece) => /** @type {any} */ ([field, piece])));
  providers.answer(() => ({ frames: replyFrames(provider, pieces) }));
}

for (const [provider, , model] of REPLY_PROVIDERS) {
  for (const [way, size] of WAYS) {
    test(`${provider}, ${way}: links and key-shaped text arrive unchanged in thinking, text and tool arguments`, async () => {
      const reply = { thinking: `Open ${LINK} first`, text: `Saved ${LINK}, see ${KEY_SHAPED}`, args: JSON.stringify({ url: LINK, note: KEY_SHAPED }) };
      answerWith(provider, reply, size);
      const r = await chat(model, size > 0);
      assert.equal(r.status, 200);
      assert.deepEqual(readReply(r.text, size > 0), reply);
    });

    test(`${provider}, ${way}: configured keys and passwords are removed from thinking, text and tool arguments`, async () => {
      answerWith(provider, { thinking: `k ${KEY} t`, text: `a ${KEY} b ${KEY_2} c ${PASSWORD} d ${ROUTER_SECRET}.`, args: `{"key":"${KEY}","url":"${LINK}"}` }, size);
      const r = await chat(model, size > 0);
      assert.equal(r.status, 200);
      assert.deepEqual(readReply(r.text, size > 0), {
        thinking: 'k [redacted] t',
        text: 'a [redacted] b [redacted] c [redacted] d [redacted].',
        args: `{"key":"[redacted]","url":"${LINK}"}`,
      });
    });
  }

  test(`${provider}: error text loses anything shaped like a key, over HTTP and inside a stream that already sent a link`, async () => {
    const message = `Rejected sk-live-docs-example-0001 for ${LINK}`;
    const blanked = 'Rejected [redacted] for https://shop.example.[redacted]';
    providers.answer(() => ({ status: 400, body: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }) }));
    const whole = await chat(model, false);
    assert.deepEqual([whole.status, whole.json.error.message], [400, blanked]);

    providers.answer(() => ({ frames: [...replyFrames(provider, [['text', `See ${LINK} `]]).slice(0, provider === 'claude' ? 3 : 2), errorFrame(provider, message)] }));
    const streamed = await chat(model, true);
    const last = streamed.text.trimEnd().split('\n').at(-1) ?? '';
    assert.equal(JSON.parse(last.slice(6)).error.message, blanked);
    assert.equal(readReply(streamed.text, true).text, `See ${LINK} `);
  });
}

test('a pass-through reply without a configured value keeps the bytes the provider sent', async () => {
  const body = `{ "choices": [ {"index":0,"message":{"role":"assistant","content":"caf\\u00e9 ${LINK}"}} ], "usage": {"prompt_tokens": 1.0} }`;
  providers.answer(() => ({ body }));
  assert.equal((await chat('gpt-6-astra', false)).text, body);
});

test('a stream cut off inside a configured key ends with the error event and never held the key', async () => {
  providers.answer(() => ({ frames: replyFrames('openai', [['text', `Key ${KEY.slice(0, 20)}`]]).slice(0, 2) }));
  const r = await chat('gpt-6-astra', true);
  assert.equal(readReply(r.text, true).text, `Key ${KEY.slice(0, 20)}`);
  assert.match(r.text, /"code":"upstream_stream_incomplete"/);
  assert.ok(!r.text.includes(KEY));
});

test('/v1/responses returns links, tool arguments and encrypted_content unchanged, and OpenAI gets the same bytes back', async () => {
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: ENCRYPTED_CONTENT };
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'save_link', arguments: JSON.stringify({ url: LINK }) };
  const message = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: `Saved ${LINK}` }] };
  providers.answer(() => ({ body: JSON.stringify({ id: 'resp_1', object: 'response', status: 'completed', error: null, output: [reasoning, call, message] }) }));
  const first = await post('/v1/responses', { model: 'gpt-6-astra', input: 'Save this link', store: false, include: ['reasoning.encrypted_content'] });
  assert.equal(first.status, 200);
  assert.deepEqual(first.json.output, [reasoning, call, message]);

  await post('/v1/responses', { model: 'gpt-6-astra', input: [...first.json.output, { type: 'function_call_output', call_id: 'call_1', output: 'ok' }], store: false });
  assert.equal(providers.requests.at(-1)?.body.input[0].encrypted_content, ENCRYPTED_CONTENT);
});

test('/v1/responses removes configured values from output, and key-shaped text only from its error', async () => {
  const output = [{ type: 'message', content: [{ type: 'output_text', text: `${KEY} for ${LINK}` }] }];
  providers.answer(() => ({ body: JSON.stringify({ id: 'resp_1', status: 'failed', error: { code: 'server_error', message: 'Bad key sk-live-docs-example-0001' }, output }) }));
  const r = await post('/v1/responses', { model: 'gpt-6-astra', input: 'hi' });
  assert.equal(r.status, 200);
  assert.equal(r.json.output[0].content[0].text, `[redacted] for ${LINK}`);
  assert.equal(r.json.error.message, 'Bad key [redacted]');
});

test('log lines and usage labels still lose anything shaped like a key', async () => {
  const model = 'gemini-Ab3dE6gH9kLmN2pQrS5tUvW8xYz1bCdF4';
  answerWith('gemini', { thinking: '', text: 'ok', args: '{}' }, 0);
  assert.equal((await chat(model, false)).status, 200);
  await h.settle();
  assert.equal(JSON.parse(h.logs.at(-1) ?? '').model, '[redacted]');
  const usage = await h.call('/control/usage?days=1', { headers: bearer() });
  const labels = usage.json.models.filter((/** @type {any} */ m) => m.provider === 'gemini').map((/** @type {any} */ m) => m.model);
  assert.deepEqual(labels.sort(), ['[redacted]', 'gemini-3.5-flash-lite']);
});
