import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { isInside, isSensitivePath, getAllowedRoots, resolveAllowedPath } from '../src/security.js';

test('isInside accepts the root and descendants but rejects traversal', () => {
  const root = path.resolve('/srv/projects');
  assert.equal(isInside(root, root), true);
  assert.equal(isInside(root, path.join(root, 'app')), true);
  assert.equal(isInside(root, path.resolve(root, '..', 'secrets')), false);
});

test('isSensitivePath rejects common secrets and allows ordinary source files', () => {
  assert.equal(isSensitivePath('/srv/app/.env'), true);
  assert.equal(isSensitivePath('/srv/app/.ssh/id_ed25519'), true);
  assert.equal(isSensitivePath('/srv/app/cert.pem'), true);
  assert.equal(isSensitivePath('/srv/app/src/index.js'), false);
});

test('isSensitivePath segment rules match the Python approve helper', () => {
  assert.equal(isSensitivePath('/srv/app/secrets/token.txt'), true);
  assert.equal(isSensitivePath('/srv/app/secrets'), true);
  assert.equal(isSensitivePath('/srv/app/.aws/credentials'), true);
  assert.equal(isSensitivePath('/home/x/.config/gcloud/config.json'), true);
  assert.equal(isSensitivePath('/srv/app/secrets-backup/file.txt'), false);
  assert.equal(isSensitivePath('/srv/.config/other/file.txt'), false);
  assert.equal(isSensitivePath('/srv/app/cert.pem.backup'), false);
});

test('isSensitivePath blocks env-file variants but not look-alike source names', () => {
  assert.equal(isSensitivePath('/srv/app/.env.staging'), true);
  assert.equal(isSensitivePath('/srv/app/.env.example'), true);
  assert.equal(isSensitivePath('/srv/app/.envrc'), true);
  assert.equal(isSensitivePath('/srv/app/prod.env'), true);
  assert.equal(isSensitivePath('/srv/app/ENVIRONMENTS.md'), false);
  assert.equal(isSensitivePath('/srv/app/environment.js'), false);
});

test('resolveAllowedPath confines access to configured roots and blocks symlink escapes', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'nebula-mcp-test-'));
  const root = path.join(temp, 'allowed');
  const outside = path.join(temp, 'outside');
  await fs.mkdir(root);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(root, 'ok.txt'), 'ok');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
  const config = path.join(temp, 'allowed-paths');
  await fs.writeFile(config, `${root}\n`);
  const previous = process.env.MCP_ALLOWED_PATHS_FILE;
  process.env.MCP_ALLOWED_PATHS_FILE = config;
  t.after(async () => {
    if (previous === undefined) delete process.env.MCP_ALLOWED_PATHS_FILE;
    else process.env.MCP_ALLOWED_PATHS_FILE = previous;
    await fs.rm(temp, { recursive: true, force: true });
  });

  assert.deepEqual(await getAllowedRoots(), [root]);
  assert.equal(await resolveAllowedPath(path.join(root, 'ok.txt')), path.join(root, 'ok.txt'));
  await assert.rejects(resolveAllowedPath(path.join(outside, 'secret.txt')));
  await fs.symlink(outside, path.join(root, 'escape'));
  await assert.rejects(resolveAllowedPath(path.join(root, 'escape', 'secret.txt')));
  await fs.writeFile(path.join(root, '.env.staging'), 'SECRET=1');
  await assert.rejects(resolveAllowedPath(path.join(root, '.env.staging')));
});
