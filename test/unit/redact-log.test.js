// What errors, log lines and usage labels lose, and what replies lose: docs/SECURITY.md §5.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXCEPTION_FIELDS, LOG_FIELDS, createLogger } from '../../src/log.js';
import { REDACTED, createRedactor, scrub, scrubParsed, scrubReply } from '../../src/redact.js';
import { ENV_KEYS, PASSWORD, ROUTER_SECRET, DATABASE_PASSWORD } from '../helpers/fixtures.js';

test('redaction patterns: sk-ant, sk-or, AIza, Bearer, long hex and base64 tokens', () => {
  const cases = [
    ['key sk-ant-api03-AbC_dEf-123456789 here', `key ${REDACTED} here`],
    ['sk-or-v1-0123456789abcdef', REDACTED],
    ['AIzaSyA1234567890abcdefghijklmnopqrstu', REDACTED],
    ['Authorization: Bearer abc.def-ghi', `Authorization: Bearer ${REDACTED}`],
    ['authorization: bearer xyz', `authorization: Bearer ${REDACTED}`],
    [`hex ${'0123456789abcdef'.repeat(2)} end`, `hex ${REDACTED} end`],
    [`b64 ${'aB3dE6gH9+/'.repeat(4)}==`, `b64 ${REDACTED}`],
    [`b64url ${'Ab3_-'.repeat(9)}`, `b64url ${REDACTED}`],
  ];
  for (const [input, expected] of cases) assert.equal(scrub(input), expected, input);
});

test('redaction leaves ordinary text, model ids and short tokens alone', () => {
  for (const text of [
    'model anthropic/claude-sonnet-4.5 is not routable',
    'openrouter/some-very-long-lowercase-model-name-2025-preview',
    'upstream returned 529 overloaded_error',
    'request 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed failed',
    'deadbeef',
  ]) {
    assert.equal(scrub(text), text);
  }
});

// Intent of the next two, from the owner's approved fix of 2026-12-23: successful replies reach apps
// unchanged, except that the router's own configured passwords and keys are removed.
test('a reply loses configured values from every string and key, and nothing else', () => {
  const { values } = createRedactor([PASSWORD]);
  const body = { a: `x ${PASSWORD}`, b: ['Bearer abc', { c: 'sk-ant-abcdefgh', n: 1.5, t: true, z: null }], [`k${PASSWORD}`]: 'Ab3_-'.repeat(12) };
  const expected = { a: 'x [redacted]', b: ['Bearer abc', { c: 'sk-ant-abcdefgh', n: 1.5, t: true, z: null }], 'k[redacted]': 'Ab3_-'.repeat(12) };
  assert.deepEqual(scrubParsed(body, values), { safe: expected, changed: true });
  assert.equal(scrubReply(JSON.stringify(body), body, values), JSON.stringify(expected));
  assert.equal(scrubReply(`upstream glitch ${PASSWORD} {`, undefined, values), 'upstream glitch [redacted] {', 'a body that is not JSON');
});

test('long strings use the byte scan without changing what is redacted', () => {
  const clean = 'ordinary words and code(); '.repeat(400);
  assert.equal(scrub(clean), clean);
  const filler = 'word '.repeat(1000);
  const hex = `${filler} 0123456789abcdef0123456789abcdef end`;
  assert.equal(scrub(hex), `${filler} [redacted] end`);
  const token = `${filler} ${'Ab3_-'.repeat(12)}`;
  assert.equal(scrub(token), `${filler} [redacted]`);
});

test('a reply without a configured value keeps its bytes, and an escape cannot hide one', () => {
  const { values } = createRedactor([PASSWORD]);
  /** @param {string} text */
  const reply = (text) => scrubReply(text, JSON.parse(text), values);
  for (const text of ['{ "a": "hello", "n": 1.0 }', '{"a":"line\\nbreak \\u00e9"}', '{"a":"sk-ant-api03-zzzzzzzzzzzz"}']) assert.equal(reply(text), text);
  assert.equal(reply(`{"a":"\\u0070${PASSWORD.slice(1)}"}`), '{"a":"[redacted]"}');
});

test('the byte scan never misses a delimited secret in long mixed text', () => {
  let seed = 123456789;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
  const secrets = ['sk-ant-api03-' + 'z'.repeat(12), `AIza${'A'.repeat(30)}`, '0123456789abcdef0123456789abcdef', 'Ab3_-'.repeat(10)];
  const chars = 'abcXYZ09._- éü漢';
  for (let n = 0; n < 60; n++) {
    let text = '';
    while (text.length < 5000) {
      const len = 1 + (next() % 12);
      for (let i = 0; i < len; i++) text += chars[next() % chars.length];
      text += ' ';
    }
    const secret = secrets[n % secrets.length];
    const at = next() % (text.length - 1);
    const mixed = `${text.slice(0, at)} ${secret} ${text.slice(at)}`;
    assert.ok(!scrub(mixed).includes(secret), `case ${n} kept the secret`);
    assert.ok(scrub(mixed).includes('[redacted]'), `case ${n} did not redact`);
  }
});

test('the long-string byte scan treats non-ASCII as a delimiter', () => {
  const wide = '\u00e9'.repeat(5000);
  assert.equal(scrub(`${wide} sk-ant-api03-${'z'.repeat(20)}`), `${wide} [redacted]`);
  const split = `${'b'.repeat(20)}\u00e9${'b'.repeat(20)}`;
  assert.equal(scrub(split), split, 'a non-ASCII character breaks the run');
  const embedded = `${'x'.repeat(39)}\u00e9${'x'.repeat(39)}`;
  assert.equal(scrub(embedded), embedded);
});

test('configured values and the presented bearer are replaced, longest first', () => {
  const r = createRedactor([...Object.values(ENV_KEYS), ROUTER_SECRET, DATABASE_PASSWORD, 'abc', null, undefined]);
  const withBearer = r.with([PASSWORD]);
  const text = `p=${PASSWORD} s=${ROUTER_SECRET} t=${DATABASE_PASSWORD} k=${ENV_KEYS.GEMINI_API_KEY} abc stays`;
  const out = withBearer.scrub(text);
  for (const secret of [PASSWORD, ROUTER_SECRET, DATABASE_PASSWORD, ENV_KEYS.GEMINI_API_KEY]) assert.ok(!out.includes(secret), out);
  assert.equal(out, `p=${REDACTED} s=${REDACTED} t=${REDACTED} k=${REDACTED} abc stays`);
  assert.equal(r.scrub(`p=${PASSWORD}`), `p=${PASSWORD}`, 'the bearer is only scrubbed once presented');
  assert.equal(scrub(undefined), '');
  assert.equal(scrub(42), '42');
});

test('request log lines contain only allowlisted primitive fields', () => {
  /** @type {string[]} */
  const lines = [];
  const logger = createLogger({ sink: (l) => lines.push(l), errorSink: (l) => lines.push(l) });
  logger.request({
    request_id: 'r1',
    route: '/control/health',
    method: 'GET',
    status: 200,
    duration_ms: 1.2,
    store_ms: 0.4,
    cold: true,
    error_code: undefined,
    authorization: `Bearer ${PASSWORD}`,
    body: { prompt: 'secret prompt' },
    model: { nested: true },
  });
  const line = JSON.parse(lines[0]);
  assert.deepEqual(line, { request_id: 'r1', route: '/control/health', method: 'GET', status: 200, duration_ms: 1.2, store_ms: 0.4, cold: true });
  assert.ok(Object.keys(line).every((k) => LOG_FIELDS.includes(k)));
});

test('exception lines carry only the request id and the exception name', () => {
  /** @type {string[]} */
  const lines = [];
  const logger = createLogger({ sink: (l) => lines.push(l), errorSink: (l) => lines.push(l) });
  const err = new RangeError('bad sk-ant-api03-SENTINELxyz on quoted-request-text');
  err.stack = `stack with ${PASSWORD}`;
  logger.exception(err, { requestId: 'r2' });
  logger.exception({ name: 'weird name with spaces', message: 7 });
  const [a, b] = lines.map((l) => JSON.parse(l));
  assert.deepEqual(a, { request_id: 'r2', exception: 'RangeError' });
  assert.deepEqual(Object.keys(a), [...EXCEPTION_FIELDS]);
  assert.ok(!lines[0].includes('SENTINEL') && !lines[0].includes('quoted') && !lines[0].includes(PASSWORD));
  assert.deepEqual(b, { request_id: null, exception: 'Error' });
});

test('exception names are scrubbed with the request secrets', () => {
  const output = [];
  const secret = 'customSecretValue';
  const logger = createLogger({ errorSink: (line) => output.push(line) });
  logger.exception({ name: secret }, { redact: (text) => String(text).replaceAll(secret, '[redacted]') });
  assert.equal(JSON.parse(output[0]).exception, '[redacted]');
});

test('scrubParsed preserves own __proto__ property without mutating prototype, and createRedactor().with accepts iterables', () => {
  const secret = 'SECRET1234567890';
  const input = JSON.parse(`{"__proto__":{"isAdmin":true},"msg":"${secret}"}`);
  const r = createRedactor([secret]).with(new Set(['ANOTHER_SECRET_99']));
  assert.ok(r.values.includes('ANOTHER_SECRET_99'));
  const { safe, changed } = scrubParsed(input, r.values);
  assert.equal(changed, true);
  assert.equal(/** @type {any} */ (safe).isAdmin, undefined, 'must not pollute prototype of scrubbed copy');
  assert.equal(Object.hasOwn(/** @type {object} */ (safe), '__proto__'), true, 'must preserve own __proto__ property');
  assert.equal(JSON.stringify(safe), '{"__proto__":{"isAdmin":true},"msg":"[redacted]"}');
});
