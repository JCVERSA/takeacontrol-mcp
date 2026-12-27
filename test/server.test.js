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

async function withServer(fn, extraEnv = {}) {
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
      ...extraEnv,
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
function postMcp(port, headers, body = INIT_BODY) {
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
    req.end(body);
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

function parseSseJson(body) {
  const line = body.split('\n').find((l) => l.startsWith('data:'));
  assert.ok(line, `reponse SSE sans data: ${body.slice(0, 200)}`);
  return JSON.parse(line.slice(5));
}

test('sans MCP_CHAT_APPROVAL, aucun outil d approbation par chat expose', { timeout: 30_000 }, async () => {
  await withServer(async (port) => {
    const auth = { host: '127.0.0.1', authorization: `Bearer ${API_KEY}` };
    await postMcp(port, auth);
    const res = await postMcp(port, auth, JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }));
    assert.equal(res.status, 200);
    const names = parseSseJson(res.body).result.tools.map((t) => t.name);
    assert.ok(!names.includes('approve_pending_change'), 'approve_pending_change expose sans opt-in');
    assert.ok(!names.includes('reject_pending_change'), 'reject_pending_change expose sans opt-in');
  });
});

test('approbation par chat : phrase fausse refusee, phrase exacte appliquee, rejet sans effet', { timeout: 60_000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nebula-chat-approve-'));
  try {
    const root = path.join(dir, 'root');
    await fs.mkdir(root);
    const approvals = path.join(dir, 'data', 'approvals');
    await fs.mkdir(approvals, { recursive: true });
    const rootsFile = path.join(dir, 'allowed-paths');
    await fs.writeFile(rootsFile, `${root}\n`);
    const ID1 = '22222222-3333-4444-5555-666666666666';
    const ID2 = '33333333-4444-5555-6666-777777777777';
    const mk = (id, operation, p, content) => fs.writeFile(
      path.join(approvals, `${id}.json`),
      JSON.stringify({ id, operation, path: p, ...(content ? { content } : {}), reason: 'test chat', expiresAt: Date.now() + 3_600_000 }),
    );
    await mk(ID1, 'write', path.join(root, 'chat.txt'), 'contenu chat');
    await mk(ID2, 'remove', path.join(root, 'a-supprimer.txt'));
    await fs.writeFile(path.join(root, 'a-supprimer.txt'), 'bye');

    await withServer(async (port) => {
      const auth = { host: '127.0.0.1', authorization: `Bearer ${API_KEY}` };
      await postMcp(port, auth);
      const call = async (name, args) => {
        const res = await postMcp(port, auth, JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }));
        assert.equal(res.status, 200);
        return parseSseJson(res.body);
      };
      const listed = parseSseJson((await postMcp(port, auth, JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }))).body);
      const names = listed.result.tools.map((t) => t.name);
      assert.ok(names.includes('approve_pending_change'), 'approve_pending_change absent avec opt-in');

      const bad = await call('approve_pending_change', { id: ID1, confirmation: 'APPLIQUER autre' });
      assert.equal(bad.result.isError, true, 'confirmation fausse acceptee');
      await assert.rejects(fs.stat(path.join(root, 'chat.txt')));

      const good = await call('approve_pending_change', { id: ID1, confirmation: `APPLIQUER ${ID1}` });
      assert.notEqual(good.result.isError, true, JSON.stringify(good));
      assert.equal(await fs.readFile(path.join(root, 'chat.txt'), 'utf8'), 'contenu chat');

      const rej = await call('reject_pending_change', { id: ID2 });
      assert.notEqual(rej.result.isError, true, JSON.stringify(rej));
      await fs.stat(path.join(root, 'a-supprimer.txt'));
      await fs.stat(path.join(approvals, 'processed', `${ID2}.json`));

      const queued = await call('request_file_change', { path: path.join(root, 'chat2.txt'), content: 'x2', reason: 'test message de validation' });
      const queuedData = JSON.parse(queued.result.content[0].text);
      assert.match(queuedData.message, /approve_pending_change/);
      assert.ok(queuedData.message.includes(`APPLIQUER ${queuedData.id}`), 'message sans la phrase exacte a taper');
    }, {
      MCP_CHAT_APPROVAL: '1',
      MCP_APPROVALS_DIR: approvals,
      MCP_ALLOWED_PATHS_FILE: rootsFile,
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
