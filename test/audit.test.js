import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { auditCall, summarizeTarget } from '../src/audit.js';

async function withTempLog(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nebula-audit-test-'));
  const file = path.join(dir, 'audit.log');
  const previous = process.env.MCP_AUDIT_LOG_FILE;
  process.env.MCP_AUDIT_LOG_FILE = file;
  try {
    await fn(file);
  } finally {
    if (previous === undefined) delete process.env.MCP_AUDIT_LOG_FILE;
    else process.env.MCP_AUDIT_LOG_FILE = previous;
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('auditCall writes one JSON line per call with tool, target and result', async () => {
  await withTempLog(async (file) => {
    await auditCall({ tool: 'read_file', target: { path: '/srv/app/main.js' }, durationMs: 42 });
    await auditCall({ tool: 'service_action', target: { service: 'nv.service', action: 'restart' }, error: 'Service non autorise', durationMs: 7 });
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].tool, 'read_file');
    assert.equal(lines[0].path, '/srv/app/main.js');
    assert.equal(lines[0].result, 'ok');
    assert.equal(lines[0].durationMs, 42);
    assert.match(lines[0].time, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(lines[1].result, 'error');
    assert.equal(lines[1].service, 'nv.service');
    assert.equal(lines[1].action, 'restart');
    assert.match(lines[1].error, /Service non autorise/);
  });
});

test('auditCall never logs content, confirmations or secrets passed in target', async () => {
  await withTempLog(async (file) => {
    await auditCall({
      tool: 'request_file_change',
      target: {
        path: '/srv/app/x.js',
        content: 'CONTENU-SECRET-123',
        user_confirmation: 'CONFIRMER RESTART nv.service',
        apiKey: 'CLE-API-SECRET-456',
        authorization: 'Bearer CLE-API-SECRET-456',
        contentBytes: 18,
      },
      durationMs: 3,
    });
    const raw = await fs.readFile(file, 'utf8');
    assert.doesNotMatch(raw, /CONTENU-SECRET-123/);
    assert.doesNotMatch(raw, /CONFIRMER/);
    assert.doesNotMatch(raw, /CLE-API-SECRET-456/);
    const entry = JSON.parse(raw.trim());
    assert.equal(entry.contentBytes, 18);
    assert.equal(entry.content, undefined);
  });
});

test('auditCall logs job_id/status/code for background jobs, never the command', async () => {
  await withTempLog(async (file) => {
    await auditCall({
      tool: 'workspace_job_finished',
      target: { job_id: '11111111-2222-3333-4444-555555555555', status: 'completed', code: 0, command: 'curl -H "Authorization: Bearer SECRET" https://x', argv: ['echo', 'SECRET'] },
      durationMs: 12,
    });
    const raw = await fs.readFile(file, 'utf8');
    assert.doesNotMatch(raw, /SECRET/);
    const entry = JSON.parse(raw.trim());
    assert.equal(entry.job_id, '11111111-2222-3333-4444-555555555555');
    assert.equal(entry.status, 'completed');
    assert.equal(entry.code, 0);
    assert.equal(entry.command, undefined);
  });
});

test('summarizeTarget truncates long values', () => {
  const summary = summarizeTarget({ path: `/${'a'.repeat(400)}`, reason: 'r'.repeat(300) });
  assert.ok(summary.path.length <= 303);
  assert.ok(summary.reason.length <= 203);
});

test('auditCall resolves even when the log file cannot be written', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nebula-audit-test-'));
  const previous = process.env.MCP_AUDIT_LOG_FILE;
  process.env.MCP_AUDIT_LOG_FILE = dir; // un répertoire : appendFile échouera
  try {
    await assert.doesNotReject(auditCall({ tool: 'disk_usage', target: {}, durationMs: 1 }));
  } finally {
    if (previous === undefined) delete process.env.MCP_AUDIT_LOG_FILE;
    else process.env.MCP_AUDIT_LOG_FILE = previous;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
