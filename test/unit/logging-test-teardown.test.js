// Ensure test/integration/logging.test.js exits promptly with the missing-initdb error when
// PostgreSQL binaries are absent, rather than hanging on an unclosed fake-providers HTTP server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const LOGGING_TEST = fileURLToPath(new URL('../integration/logging.test.js', import.meta.url));
const TIMEOUT_MS = 5000;

/** @param {import('node:child_process').ChildProcess} child */
function terminate(child) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  if (process.platform !== 'win32') {
    try {
      // Kill the detached process group so an isolated node --test worker cannot outlive a hang.
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // The process group already exited between the exitCode check and kill.
    }
  }
  child.kill('SIGKILL');
}

test('logging integration test exits promptly with the missing-initdb error when PostgreSQL binaries are absent', async () => {
  const emptyBin = await mkdtemp(path.join(os.tmpdir(), 'mr-empty-pg-bin-'));
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let child;
  try {
    // Strip NODE_TEST_* so the child node --test runner does not attach to the outer runner's IPC.
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      PG_BIN: emptyBin,
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    };
    child = spawn(process.execPath, ['--test', LOGGING_TEST], {
      detached: process.platform !== 'win32',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));

    let timedOut = false;
    /** @type {{ code: number | null, signal: NodeJS.Signals | null }} */
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        timedOut = true;
        if (child) terminate(child);
      }, TIMEOUT_MS);
      child?.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child?.once('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });

    assert.equal(timedOut, false, `logging.test.js hung past ${TIMEOUT_MS} ms instead of exiting cleanly:\n${output}`);
    assert.equal(result.signal, null, `logging.test.js exited by signal ${result.signal}:\n${output}`);
    assert.equal(result.code, 1, `expected non-zero failure exit code, got ${result.code}:\n${output}`);
    assert.match(output, /PostgreSQL's initdb is not in PG_BIN/, `expected missing-initdb error in output:\n${output}`);
  } finally {
    if (child) terminate(child);
    await rm(emptyBin, { recursive: true, force: true });
  }
});
