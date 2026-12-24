// createStreamScrubber: configured values that arrive cut across stream events.
// Intent, from the owner's approved fix of 2026-12-23: a configured key placed in a reply is still
// removed, whole and split across stream pieces, and everything else arrives unchanged.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRedactor, createStreamScrubber } from '../../src/redact.js';
import { ENV_KEYS, PASSWORD } from '../helpers/fixtures.js';
import { cut } from '../helpers/reply-providers.js';

const KEY = ENV_KEYS.ANTHROPIC_API_KEY;
const DATABASE_URL = 'postgres://router:db-SENTINEL-pass@db.example.test/router';
const DATABASE_PASS = 'db-SENTINEL-pass';

/** @param {Record<string, unknown>} delta @param {number} [index] */
const event = (delta, index = 0) => `data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index, delta, finish_reason: null }] })}\n\n`;
/** @param {string} content */
const text = (content) => event({ content });
/** @param {number} index @param {string} args */
const toolArgs = (index, args) => event({ tool_calls: [{ index, function: { arguments: args } }] });
const scrubber = () => createStreamScrubber(createRedactor([KEY, PASSWORD, DATABASE_URL, DATABASE_PASS]).values);
/** @param {string[]} events @returns {string} all that is sent */
function run(events) {
  const s = scrubber();
  return events.map((e) => s.push(e)).join('') + s.end();
}
/** @param {string} sent @returns {any[]} */
const deltas = (sent) => sent.split('\n\n').filter(Boolean).map((e) => JSON.parse(e.slice(6)).choices[0].delta);
/** @param {string} sent */
const joinedText = (sent) => deltas(sent).map((d) => d.content ?? '').join('');

test('a configured key cut in two at any position is removed, and the words around it stay', () => {
  for (let at = 1; at < KEY.length; at++) {
    const sent = run([text(`my key ${KEY.slice(0, at)}`), text(`${KEY.slice(at)} works`)]);
    assert.equal(joinedText(sent), 'my key [redacted] works', `cut after ${at} characters`);
  }
});

test('events without a configured value are sent at once with the bytes they came with', () => {
  const s = scrubber();
  for (const e of [
    'event: message\nid: 7\ndata: {"choices": [{"index": 0, "delta": {"content": "caf\\u00e9 "}}]}\n\n',
    text('https://shop.example.com/products/Womens-Relaxed-Linen-Shirt-12345-Sand/Size-M '),
    'data: not json\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":3}}\n\n',
  ]) {
    assert.equal(s.push(e), e);
  }
  assert.equal(s.end(), '');
});

test('text that could begin a key waits for the next piece only; a keep-alive comment does not wait', () => {
  const s = scrubber();
  assert.equal(s.push(text('the detail')), text('the detail'));
  assert.equal(s.push(text('s')), '', '"s" may begin sk-ant-…');
  assert.equal(s.push(': OPENROUTER PROCESSING\n\n'), ': OPENROUTER PROCESSING\n\n');
  assert.equal(s.push(text(' are here.')), text('s') + text(' are here.'));
});

test('a sentence that ends like the start of a key or database URL does not hold back the tool call after it', () => {
  for (const [sentence, rest] of [['checking the details', KEY.slice(1)], ['writing the post', DATABASE_URL.slice(4)]]) {
    const s = scrubber();
    assert.equal(s.push(text(sentence)), '');
    assert.equal(s.push(toolArgs(0, '{"q":')), text(sentence) + toolArgs(0, '{"q":'));
    assert.equal(joinedText(s.push(text(`${rest} done`)) + s.end()), '[redacted] done', 'what was sent still counts as the start of the value');
  }
});

test('a Gemini thought signature that ends like the start of a key does not hold back the tool call after it', () => {
  /** @param {number} index @param {string} thought_signature */
  const signedCall = (index, thought_signature) =>
    event({ tool_calls: [{ index, id: `call_${index}`, type: 'function', function: { name: 'save_link', arguments: '{"q":1}' }, extra_content: { google: { thought_signature } } }] });
  const s = scrubber();
  assert.equal(s.push(signedCall(0, 'CpQBAdHtim9s')), '');
  assert.equal(s.push(signedCall(1, 'CpQBAdHtim9x')), signedCall(0, 'CpQBAdHtim9s') + signedCall(1, 'CpQBAdHtim9x'));
});

test('most of a key is not sent when a tool call comes between its pieces', () => {
  const s = scrubber();
  const sent = s.push(text(`key ${KEY.slice(0, -1)}`)) + s.push(toolArgs(0, '{}')) + s.push(text(`${KEY.slice(-1)} end`)) + s.end();
  assert.equal(joinedText(sent), 'key [redacted] end');
});

test('the end of the stream sends what still waits, unchanged', () => {
  const s = scrubber();
  assert.equal(s.push(text('Ask about postgres')), '');
  assert.equal(s.end(), text('Ask about postgres'));
});

test('two tool calls that interleave their pieces cannot carry a key between them', () => {
  const pieces = cut(KEY, 5);
  const sent = run(pieces.flatMap((piece) => [toolArgs(0, piece), toolArgs(1, piece)]));
  for (const index of [0, 1]) {
    const args = deltas(sent).flatMap((d) => d.tool_calls).filter((c) => c.index === index).map((c) => c.function.arguments).join('');
    assert.equal(args, '[redacted]', `tool call ${index}`);
  }
});

test('two choices are joined apart from each other', () => {
  const sent = run([event({ content: KEY.slice(0, 12) }, 0), event({ content: KEY.slice(12) }, 1), event({ content: ' a' }, 0)]);
  assert.equal(joinedText(sent), `${KEY} a`, 'halves in different choices are not a key');
  assert.ok(!sent.includes('[redacted]'));
});

test('a value inside a longer one is removed with it, and alone when the longer one does not follow', () => {
  assert.equal(joinedText(run(cut(`url ${DATABASE_URL} end`, 3).map(text))), 'url [redacted] end');
  const otherHost = DATABASE_URL.replace('db.example.test', 'other.example.test');
  assert.equal(joinedText(run(cut(`url ${otherHost} end`, 3).map(text))), 'url postgres://router:[redacted]@other.example.test/router end');
});

test('a password with quotes is removed from tool arguments, where JSON escapes it', () => {
  const password = 'pw-"SENTINEL"\\quoted';
  const s = createStreamScrubber(createRedactor([password]).values);
  const sent = cut('{"password":"pw-\\"SENTINEL\\"\\\\quoted"}', 4).map((piece) => s.push(toolArgs(0, piece))).join('') + s.end();
  assert.equal(deltas(sent).map((d) => d.tool_calls[0].function.arguments).join(''), '{"password":"[redacted]"}');
});
