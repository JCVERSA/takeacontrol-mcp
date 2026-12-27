import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const API_KEY = '0123456789abcdef0123456789abcdef01234567';
const INIT_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
});

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function withServer(fn) {
  const port = await freePort();
  const auditFile = path.join(os.tmpdir(), `nebula-server-test-${process.pid}-${port}.log`);
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      MCP_HOST: '127.0.0.1',
      MCP_PORT: String(port),
      MCP_PUBLIC_HOST: 'mcp.example.com',
      MCP_API_KEY: API_KEY,
      MCP_AUDIT_LOG_FILE: auditFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) break;
      } catch { /* pas encore prêt */ }
      if (Date.now() > deadline) throw new Error(`serveur muet au démarrage: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await fn(port);
  } finally {
    child.kill('SIGTERM');
    await Promise.race([
      once(child, 'exit'),
      new Promise((resolve) => setTimeout(resolve, 5_000)).then(() => child.kill('SIGKILL')),
    ]);
    await fs.rm(auditFile, { force: true });
  }
}

// http.request plutôt que fetch : il permet de poser un en-tête Host arbitraire,
// indispensable pour simuler un proxy qui réécrit le Host.
function postMcp(port, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject);
    req.end(INIT_BODY);
  });
}

test('Host public direct et X-Forwarded-Host derrière proxy acceptés', { timeout: 30_000 }, async () => {
  await withServer(async (port) => {
    const direct = await postMcp(port, {
      host: 'mcp.example.com',
      origin: 'https://claude.ai',
      authorization: `Bearer ${API_KEY}`,
    });
    assert.equal(direct.status, 200, 'Host public direct refuse');
    assert.match(direct.body, /nebula-vps-mcp/);

    const proxied = await postMcp(port, {
      host: '10.0.0.5:8787',
      'x-forwarded-host': 'mcp.example.com',
      authorization: `Bearer ${API_KEY}`,
    });
    assert.equal(proxied.status, 200, 'X-Forwarded-Host public refuse derriere proxy');
  });
});

test('Host loopback (proxy sandbox) accepte, Origin et auth toujours exiges', { timeout: 30_000 }, async () => {
  await withServer(async (port) => {
    // Cas instabox : le proxy de port réécrit Host en 127.0.0.1:8787,
    // Claude se connecte en serveur-à-serveur (pas d'Origin).
    const sandbox = await postMcp(port, {
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${API_KEY}`,
    });
    assert.equal(sandbox.status, 200, 'Host loopback de proxy sandbox refuse');

    const badOrigin = await postMcp(port, {
      host: '127.0.0.1',
      origin: 'https://evil.example.com',
      authorization: `Bearer ${API_KEY}`,
    });
    assert.equal(badOrigin.status, 403, 'Origin arbitraire acceptee via Host loopback');

    const badAuth = await postMcp(port, {
      host: '127.0.0.1',
      authorization: 'Bearer wrong',
    });
    assert.equal(badAuth.status, 401, 'Mauvaise cle acceptee via Host loopback');
  });
});

test('Host arbitraire sans X-Forwarded-Host valide refuse', { timeout: 30_000 }, async () => {
  await withServer(async (port) => {
    const evil = await postMcp(port, {
      host: 'evil.example.com',
      authorization: `Bearer ${API_KEY}`,
    });
    assert.equal(evil.status, 403, 'Host arbitraire accepte');

    const evilForwarded = await postMcp(port, {
      host: 'evil.example.com',
      'x-forwarded-host': 'other.example.com',
      authorization: `Bearer ${API_KEY}`,
    });
    assert.equal(evilForwarded.status, 403, 'X-Forwarded-Host arbitraire accepte');
  });
});
