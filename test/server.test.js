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
      MCP_WORKSPACE_DIR: path.join(os.tmpdir(), `nebula-ws-${port}`),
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

function rawRequest(port, { method = 'GET', path: reqPath, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = [];
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    crc32.table = table;
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cdStart = locals.reduce((s, b) => s + b.length, 0);
  const cdSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdStart, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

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

test('page workspace et API fichiers : auth exigee, depot/telechargement corps binaire, traversee refusee', { timeout: 60_000 }, async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'nebula-wsapi-'));
  try {
    await withServer(async (port) => {
      const auth = { host: '127.0.0.1', authorization: `Bearer ${API_KEY}` };
      const page = await rawRequest(port, { path: '/workspace' });
      assert.equal(page.status, 200);
      assert.match(page.headers['content-type'], /text\/html/);
      assert.ok(page.body.toString('utf8').includes('Workspace de l agent'));

      const unauth = await rawRequest(port, { path: '/workspace/api/list?path=.' });
      assert.equal(unauth.status, 401);

      const payload = Buffer.from([0, 1, 2, 255, 10, 65]);
      const up = await rawRequest(port, { method: 'PUT', path: '/workspace/api/upload?path=bin.dat', headers: { ...auth, 'content-type': 'application/octet-stream' }, body: payload });
      assert.equal(up.status, 200, up.body.toString('utf8'));

      const list = await rawRequest(port, { path: '/workspace/api/list?path=.', headers: auth });
      assert.equal(list.status, 200);
      assert.ok(list.body.toString('utf8').includes('bin.dat'));

      const down = await rawRequest(port, { path: '/workspace/api/download?path=bin.dat', headers: auth });
      assert.equal(down.status, 200);
      assert.deepEqual(down.body, payload);

      const traversal = await rawRequest(port, { method: 'PUT', path: '/workspace/api/upload?path=' + encodeURIComponent('../evil.txt'), headers: { ...auth, 'content-type': 'application/octet-stream' }, body: Buffer.from('x') });
      assert.ok(traversal.status >= 400, `traversee acceptee (${traversal.status})`);
      await assert.rejects(fs.stat(path.join(path.dirname(ws), 'evil.txt')));
      const badDown = await rawRequest(port, { path: '/workspace/api/download?path=' + encodeURIComponent('../evil.txt'), headers: auth });
      assert.ok(badDown.status >= 400);
    }, { MCP_WORKSPACE_DIR: ws });
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('workspace exec : ecriture directe bornee, script et commande executes, ZIP lu en memoire', { timeout: 60_000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nebula-wsexec-'));
  try {
    const ws = path.join(dir, 'claude-workspace');
    await fs.mkdir(ws, { recursive: true });
    const rootsFile = path.join(dir, 'allowed-paths');
    await fs.writeFile(rootsFile, `${ws}\n`);
    const zipPath = path.join(ws, 'fixture.zip');
    await fs.writeFile(zipPath, buildStoredZip([
      { name: 'salut.txt', data: Buffer.from('contenu zip') },
      { name: 'bin.dat', data: Buffer.from([0, 1, 2, 255]) },
      { name: '.env', data: Buffer.from('SECRET=1') }
    ]));

    await withServer(async (port) => {
      const auth = { host: '127.0.0.1', authorization: `Bearer ${API_KEY}` };
      await postMcp(port, auth);
      const call = async (name, args) => {
        const res = await postMcp(port, auth, JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name, arguments: args } }));
        assert.equal(res.status, 200);
        return parseSseJson(res.body);
      };
      const text = (r) => r.result.content[0].text;

      const written = await call('workspace_write_file', { path: 'hello.js', content: "console.log('bonjour-' + process.argv[2]);" });
      assert.notEqual(written.result.isError, true, JSON.stringify(written));
      assert.match(await fs.readFile(path.join(ws, 'hello.js'), 'utf8'), /bonjour-/);

      const scriptRun = await call('run_workspace_script', { file: 'hello.js', args: ['monde'] });
      assert.notEqual(scriptRun.result.isError, true, JSON.stringify(scriptRun));
      assert.ok(text(scriptRun).includes('bonjour-monde'), text(scriptRun));

      const cmdRun = await call('run_workspace_command', { argv: ['python3', '-c', 'print(6*7)'] });
      assert.notEqual(cmdRun.result.isError, true, JSON.stringify(cmdRun));
      assert.ok(text(cmdRun).includes('42'), text(cmdRun));

      // Aucun plafond interne : le schema n'expose aucun maximum de delai,
      // une valeur elevee est acceptee (commande rapide : elle ne dure pas
      // reellement 5000 s), et n'importe quel binaire peut etre lance.
      const toolList = parseSseJson((await postMcp(port, auth, JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list', params: {} }))).body);
      const runTool = toolList.result.tools.find((t) => t.name === 'run_workspace_command');
      // Zod rend le plafond technique maximal des entiers JS : aucun plafond pratique.
      assert.ok(runTool.inputSchema.properties.timeout_seconds.maximum >= 31536000, JSON.stringify(runTool.inputSchema));
      assert.match(runTool.description, /sans limite/);
      const longTimeout = await call('run_workspace_command', { argv: ['python3', '-c', 'print(6*7)'], timeout_seconds: 5000 });
      assert.notEqual(longTimeout.result.isError, true, JSON.stringify(longTimeout));
      assert.ok(text(longTimeout).includes('42'), text(longTimeout));

      const freeCmd = await call('run_workspace_command', { argv: ['echo', 'bonjour-libre'] });
      assert.notEqual(freeCmd.result.isError, true, JSON.stringify(freeCmd));
      assert.ok(text(freeCmd).includes('bonjour-libre'), text(freeCmd));

      // Sortie volumineuse : capture tronquee mais processus non tue.
      const loud = await call('run_workspace_command', { argv: ['python3', '-c', 'print("x" * 500000)'] });
      assert.notEqual(loud.result.isError, true, JSON.stringify(loud).slice(0, 300));
      assert.ok(text(loud).includes('code=0'), text(loud).slice(0, 200));
      assert.ok(text(loud).includes('tronque=true'), text(loud).slice(0, 200));

      // Fichier sans extension execute directement (shebang + permission +x).
      const direct = await call('workspace_write_file', { path: 'outil-libre', content: '#!/bin/sh\necho direct-ok\n' });
      assert.notEqual(direct.result.isError, true, JSON.stringify(direct));
      const chmodRun = await call('run_workspace_command', { argv: ['sh', '-c', 'chmod +x outil-libre'] });
      assert.notEqual(chmodRun.result.isError, true, JSON.stringify(chmodRun));
      const directRun = await call('run_workspace_script', { file: 'outil-libre' });
      assert.notEqual(directRun.result.isError, true, JSON.stringify(directRun));
      assert.ok(text(directRun).includes('direct-ok'), text(directRun));

      // Jobs de fond : demarrage immediat, suivi par polling, annulation.
      const jobStart = await call('start_workspace_job', { argv: ['sh', '-c', 'sleep 1; echo job-ok'] });
      assert.notEqual(jobStart.result.isError, true, JSON.stringify(jobStart));
      const startedJob = JSON.parse(text(jobStart));
      assert.equal(startedJob.status, 'running', text(jobStart));
      assert.match(startedJob.job_id, /^[0-9a-f-]{36}$/);
      const pollJob = async (id, wantStatus) => {
        for (let i = 0; i < 40; i++) {
          const got = await call('get_workspace_job', { job_id: id });
          assert.notEqual(got.result.isError, true, JSON.stringify(got));
          const parsed = JSON.parse(text(got));
          if (parsed.status === wantStatus) return parsed;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        throw new Error(`job ${id} jamais passe a ${wantStatus}`);
      };
      const finishedJob = await pollJob(startedJob.job_id, 'completed');
      assert.equal(finishedJob.exit_code, 0);
      assert.ok(finishedJob.log_tail.includes('job-ok'), finishedJob.log_tail);

      const listedJobs = await call('list_workspace_jobs', {});
      assert.ok(JSON.parse(text(listedJobs)).jobs.some((j) => j.job_id === startedJob.job_id), text(listedJobs));

      const slowStart = await call('start_workspace_job', { argv: ['sh', '-c', 'sleep 30'] });
      const slowId = JSON.parse(text(slowStart)).job_id;
      const cancelReply = await call('cancel_workspace_job', { job_id: slowId });
      assert.notEqual(cancelReply.result.isError, true, JSON.stringify(cancelReply));
      assert.equal((await pollJob(slowId, 'cancelled')).cancelled, true);

      const unknownJob = await call('get_workspace_job', { job_id: '11111111-2222-3333-4444-555555555555' });
      assert.equal(unknownJob.result.isError, true, 'job inexistant accepte');

      const traversal = await call('workspace_write_file', { path: '../evil.txt', content: 'x' });
      assert.equal(traversal.result.isError, true, 'ecriture hors workspace acceptee');

      const listed = await call('list_zip_archive', { path: zipPath });
      assert.notEqual(listed.result.isError, true, JSON.stringify(listed));
      assert.ok(text(listed).includes('salut.txt'), text(listed));

      const entry = await call('read_zip_entry', { path: zipPath, entry: 'salut.txt' });
      assert.notEqual(entry.result.isError, true, JSON.stringify(entry));
      assert.ok(text(entry).includes('contenu zip'), text(entry));

      const binary = await call('read_zip_entry', { path: zipPath, entry: 'bin.dat' });
      assert.equal(binary.result.isError, true, 'entree binaire lue dans un ZIP');

      const secret = await call('read_zip_entry', { path: zipPath, entry: '.env' });
      assert.equal(secret.result.isError, true, 'entree sensible lue dans un ZIP');

      const del = await call('workspace_delete_file', { path: 'hello.js' });
      assert.notEqual(del.result.isError, true, JSON.stringify(del));
      await assert.rejects(fs.stat(path.join(ws, 'hello.js')));
      const trash = await fs.readdir(path.join(ws, '.trash'));
      assert.ok(trash.some((n) => n.endsWith('_hello.js')), `corbeille sans hello.js : ${trash}`);
    }, { MCP_WORKSPACE_EXEC: '1', MCP_WORKSPACE_DIR: ws, MCP_ALLOWED_PATHS_FILE: rootsFile });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('MCP Tasks : un appel declare retourne un handle immediat, tasks/get rend le resultat du job', { timeout: 60_000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nebula-wstasks-'));
  try {
    const ws = path.join(dir, 'claude-workspace');
    await fs.mkdir(ws, { recursive: true });
    const rootsFile = path.join(dir, 'allowed-paths');
    await fs.writeFile(rootsFile, `${ws}\n`);

    await withServer(async (port) => {
      const meta = { 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } };
      const rpc = async (body, extraHeaders = {}) => {
        const res = await postMcp(port, { host: 'mcp.example.com', authorization: `Bearer ${API_KEY}`, ...extraHeaders }, JSON.stringify(body));
        assert.equal(res.status, 200, res.body.slice(0, 300));
        return parseSseJson(res.body);
      };

      await rpc({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'test-tasks', version: '1' } }
      });

      const started = await rpc({
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: {
          name: 'run_workspace_command',
          arguments: { argv: ['sh', '-c', 'sleep 2; echo tache-ok'] },
          _meta: meta
        }
      }, { 'mcp-method': 'tools/call', 'mcp-name': 'run_workspace_command' });
      // Handle de tache immediat, pas le resultat final.
      assert.equal(started.result.resultType, 'task', JSON.stringify(started).slice(0, 400));
      assert.equal(started.result.status, 'working');
      assert.equal(started.result.ttlMs, null);
      const taskId = started.result.taskId;
      assert.match(taskId, /^[0-9a-f-]{36}$/);

      let final = null;
      for (let i = 0; i < 40 && !final; i++) {
        const got = await rpc(
          { jsonrpc: '2.0', id: 10 + i, method: 'tasks/get', params: { taskId, _meta: meta } },
          { 'mcp-method': 'tasks/get', 'mcp-name': 'run_workspace_command' }
        );
        assert.equal(got.result.resultType, 'complete', JSON.stringify(got).slice(0, 300));
        if (got.result.status === 'completed') final = got.result;
        else await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert.ok(final, 'tache jamais terminee');
      const resultText = final.result.content[0].text;
      assert.ok(resultText.includes('tache-ok'), resultText);
      assert.ok(resultText.includes('code=0'), resultText);

      const unknown = await rpc(
        { jsonrpc: '2.0', id: 99, method: 'tasks/get', params: { taskId: '11111111-2222-3333-4444-555555555555', _meta: meta } },
        { 'mcp-method': 'tasks/get', 'mcp-name': 'run_workspace_command' }
      );
      assert.ok(unknown.error, `tache inconnue acceptee : ${JSON.stringify(unknown).slice(0, 300)}`);
    }, { MCP_WORKSPACE_EXEC: '1', MCP_WORKSPACE_DIR: ws, MCP_ALLOWED_PATHS_FILE: rootsFile });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
