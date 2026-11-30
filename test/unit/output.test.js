import assert from 'node:assert/strict';
import test from 'node:test';
import { fmtInt } from '../../cli/lib/output.js';

// A large usage table calls fmtInt ~84k times, so it no longer goes through toLocaleString; it
// must still produce exactly the same text.
test('fmtInt matches toLocaleString for every supported value', () => {
  const ref = (/** @type {number} */ n) => Math.round(n).toLocaleString('en-US');
  const values = [
    0, -0, 0.4, -0.4, 0.6, 1, -1, 999, 1000, 1234, -1234, 999999, 1000000, 1000001,
    1e9, -1e9, 1e15, 1234567890123, -9876543210987, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER,
  ];
  let seed = 42;
  for (let i = 0; i < 20000; i++) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    values.push((seed / 2147483648 - 0.5) * 1e13);
  }
  for (const v of values) assert.equal(fmtInt(v), ref(v), String(v));
});

test('fmtInt returns a dash when there is no finite number', () => {
  for (const v of [undefined, null, NaN, Infinity, -Infinity, '12', {}]) assert.equal(fmtInt(v), '-');
});
