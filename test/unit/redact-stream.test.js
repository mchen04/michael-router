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

test('an incomplete trailing token waits for the next delimiter; a keep-alive comment does not wait', () => {
  const s = scrubber();
  assert.equal(s.push(text('the ')), text('the '));
  assert.equal(s.push(text('detail')), '', 'incomplete token waits regardless of secret values');
  assert.equal(s.push(text('s')), '', 'still inside the same non-whitespace token');
  assert.equal(s.push(': OPENROUTER PROCESSING\n\n'), ': OPENROUTER PROCESSING\n\n');
  assert.equal(s.push(text(' are ')), text('detail') + text('s') + text(' are '));
});

test('a sentence that ends like the start of a key or database URL does not hold back the tool call after it', () => {
  for (const [sentence, rest] of [['checking the details', KEY.slice(1)], ['writing the post', DATABASE_URL.slice(4)]]) {
    const s = scrubber();
    assert.equal(s.push(text(sentence)), '');
    assert.equal(s.push(toolArgs(0, '{"q": ')), text(sentence) + toolArgs(0, '{"q": '));
    assert.equal(joinedText(s.push(text(`${rest} done`)) + s.end()), '[redacted] done', 'what was sent still counts as the start of the value');
  }
});

test('a Gemini thought signature is sent whole and never holds back tool calls', () => {
  /** @param {number} index @param {string} thought_signature @param {string} [args] */
  const signedCall = (index, thought_signature, args = '{"q":1} ') =>
    event({ tool_calls: [{ index, id: `call_${index}`, type: 'function', function: { name: 'save_link', arguments: args }, extra_content: { google: { thought_signature } } }] });
  const s = scrubber();
  assert.equal(s.push(signedCall(0, 'CpQBAdHtim9s')), signedCall(0, 'CpQBAdHtim9s'));
  assert.equal(s.push(signedCall(1, 'CpQBAdHtim9x')), signedCall(1, 'CpQBAdHtim9x'));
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

test('buffering and chunk boundaries never depend on configured secrets (no prefix or field-switch oracle)', () => {
  const withSecrets = () => createStreamScrubber(createRedactor([KEY, PASSWORD, DATABASE_URL, DATABASE_PASS]).values);
  const unrelated = () => createStreamScrubber(createRedactor(['zzzz-UNRELATED-secret-9999']).values);
  const sequences = [
    [text(KEY.slice(0, 1)), text('x'), text(' !')],
    [text(KEY.slice(0, 8)), text(KEY[8]), text(' !')],
    [text(KEY.slice(0, -1)), text('!'), text(' done')],
    [text(PASSWORD.slice(0, 6)), text(PASSWORD[6]), text(' !')],
    [text(DATABASE_URL.slice(0, 10)), text(DATABASE_URL[10]), text(' !')],
    // Field switch at various lengths must not distinguish secret prefixes from ordinary tokens.
    [text(`check ${KEY.slice(0, 8)}`), toolArgs(0, '{"q":1}'), text(' next ')],
    [text(`check ${KEY.slice(0, 15)}`), toolArgs(0, '{"q":1}'), text(' next ')],
    [text(`check ${KEY.slice(0, -1)}`), toolArgs(0, '{"q":1}'), text(' next ')],
  ];
  for (const seq of sequences) {
    const a = withSecrets();
    const b = unrelated();
    for (const ev of seq) {
      assert.equal(a.push(ev), b.push(ev), `chunk boundary differed on ${ev}`);
    }
    assert.equal(a.end(), b.end());
  }
});

test('short secrets are still redacted on field switch, empty deltas, empty finish_reason, and 512-char JSON-escaped keys', () => {
  const shortKey = 'k1234567';
  const s1 = createStreamScrubber(createRedactor([shortKey]).values);
  const switchOut = s1.push(event({ reasoning_content: `val ${shortKey}` })) + s1.push(text('ok ')) + s1.end();
  assert.ok(!switchOut.includes(shortKey), 'complete short secret must redact on field switch');

  const s2 = createStreamScrubber(createRedactor([KEY, shortKey]).values);
  assert.equal(s2.push(text(KEY.slice(0, 10))), '');
  assert.equal(s2.push(text('')), '', 'empty same-field delta must not release held prefix');
  assert.equal(s2.push(event({})), '', 'empty delta must not release held prefix');
  const afterEmpty = s2.push(text(`${KEY.slice(10)} `)) + s2.end();
  assert.equal(joinedText(afterEmpty), '[redacted] ');

  const emptyFinish = (content) => `data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { content }, finish_reason: '' }] })}\n\n`;
  const s3 = scrubber();
  const splitEmptyFinish = s3.push(emptyFinish(KEY.slice(0, 15))) + s3.push(emptyFinish(`${KEY.slice(15)} `)) + s3.end();
  assert.equal(joinedText(splitEmptyFinish), '[redacted] ', 'empty finish_reason must not disable cross-chunk redaction');

  const quoted512 = `"${'a'.repeat(509)}"!`;
  const s4 = createStreamScrubber(createRedactor([quoted512]).values);
  const escaped = JSON.stringify(quoted512).slice(1, -1);
  const sent512 = s4.push(toolArgs(0, `{"k":"${escaped.slice(0, 513)}`)) + s4.push(toolArgs(0, `${escaped.slice(513)}"}`)) + s4.end();
  assert.equal(deltas(sent512).map((d) => d.tool_calls[0].function.arguments).join(''), '{"k":"[redacted]"}');

  // Reasoning ending on a normal 14-char word does not stall subsequent content streaming.
  const s5 = scrubber();
  assert.equal(s5.push(event({ reasoning_content: 'Checked documentation.' })), '');
  assert.ok(s5.push(text('Here ')).includes('Here '), 'content streams after field switch');
});

test('stream scrubber keeps push/render in lockstep on empty keys, slash/newline keys, non-array choices, and unsafe choice indices', () => {
  const secret = 'SECRET1234567890';
  const s1 = createStreamScrubber(createRedactor([secret]).values);
  const out1 =
    s1.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { '': 'SECRET1234', 'a/name': 'ok ', 'k\n1': 'x ', content: `${secret} ` } }] })}\n\n`) +
    s1.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '567890 ' } }] })}\n\n`) +
    s1.end();
  assert.ok(!out1.includes(secret), 'must not desync and leak secret in delta.content');
  assert.equal(joinedText(out1), '[redacted] 567890 ');

  // Non-array choices and slash root keys with \u escapes must never throw TypeError in render().
  const s2 = createStreamScrubber(createRedactor([secret]).values);
  const nonArr = s2.push('data: {"choices":{"0":{"delta":{"content":"caf\\u00e9"}}}}\n\n') + s2.end();
  assert.ok(nonArr.includes('caf'));
  const slashKey = s2.push('data: {"choices/0/delta/content":"caf\\u00e9"}\n\n') + s2.end();
  assert.ok(slashKey.includes('caf'));

  // Unsafe choice index (1e21) must still scrub without crashing or desyncing.
  const s3 = createStreamScrubber(createRedactor([secret]).values);
  const bigIdx = s3.push(`data: ${JSON.stringify({ choices: [{ index: 1e21, delta: { content: `${secret} ` } }] })}\n\n`) + s3.end();
  assert.ok(!bigIdx.includes(secret));
});
