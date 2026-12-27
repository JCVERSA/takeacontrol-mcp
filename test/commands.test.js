import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { runConfined, runFixed } from '../src/commands.js';

test('runFixed returns stdout on success', async () => {
  const out = await runFixed(process.execPath, ['-e', 'process.stdout.write("bonjour")']);
  assert.equal(out, 'bonjour');
});

test('runFixed throws with stderr on non-zero exit instead of returning it as success', async () => {
  await assert.rejects(
    runFixed(process.execPath, ['-e', 'process.stderr.write("boom"); process.exit(2)']),
    /boom/
  );
});

test('runFixed passes extra env vars to the child (chat approval relay)', async () => {
  const out = await runFixed(process.execPath, ['-e', 'process.stdout.write(process.env.MCP_TEST_RELAY || "absent")'], { env: { MCP_TEST_RELAY: 'relaye' } });
  assert.equal(out, 'relaye');
});

test('runFixed still reports missing binaries distinctly', async () => {
  await assert.rejects(
    runFixed('/usr/bin/nebula-commande-inexistante-xyz', []),
    /Commande absente/
  );
});

test('runConfined captures stdout and exit code', async () => {
  const run = await runConfined(process.execPath, ['-e', 'process.stdout.write("hello")'], { cwd: os.tmpdir() });
  assert.equal(run.code, 0);
  assert.equal(run.stdout, 'hello');
  assert.equal(run.timedOut, false);
  assert.equal(run.truncated, false);
});

test('runConfined kills on timeout', async () => {
  const run = await runConfined(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { cwd: os.tmpdir(), timeoutMs: 150 });
  assert.equal(run.timedOut, true);
});

test('runConfined truncates oversized output capture without killing the process', async () => {
  const run = await runConfined(process.execPath, ['-e', 'process.stdout.write("x".repeat(10000)); process.stderr.write("fin");'], { cwd: os.tmpdir(), maxOutputBytes: 100 });
  assert.equal(run.truncated, true);
  assert.ok(run.stdout.length <= 100);
  // La sortie excessive ne tue plus : le processus finit normalement.
  assert.equal(run.code, 0, JSON.stringify(run));
  assert.equal(run.signal, null);
});

test('runConfined has no timeout unless explicitly requested', async () => {
  const run = await runConfined(process.execPath, ['-e', 'setTimeout(() => process.stdout.write("done"), 250)'], { cwd: os.tmpdir() });
  assert.equal(run.code, 0);
  assert.equal(run.stdout, 'done');
  assert.equal(run.timedOut, false);
});
