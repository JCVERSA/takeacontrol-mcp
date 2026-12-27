import test from 'node:test';
import assert from 'node:assert/strict';
import { runFixed } from '../src/commands.js';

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
