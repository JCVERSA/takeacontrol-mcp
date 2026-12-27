import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startJob, getJob, listJobs, cancelJob, readJobTail, WorkspaceTaskStore } from '../src/jobs.js';

// Les fins de jobs sont auditees : journal temporaire, pas le chemin systeme.
process.env.MCP_AUDIT_LOG_FILE = path.join(os.tmpdir(), `nebula-jobs-audit-${process.pid}.log`);

async function tempWorkspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nebula-jobs-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
const envFor = (ws) => ({ HOME: ws, TMPDIR: path.join(ws, '.tmp') });

test('job de fond : execution complete, metadonnees persistees, queue du log lisible', async (t) => {
  const ws = await tempWorkspace(t);
  const job = await startJob({ workspace: ws, binary: '/usr/bin/python3', args: ['-c', 'print("job-ok")'], label: 'echo python', env: envFor(ws) });
  assert.equal(job.record.status, 'running');
  const done = await job.completion;
  assert.equal(done.status, 'completed');
  assert.equal(done.exitCode, 0);
  const saved = await getJob(ws, job.record.id);
  assert.equal(saved.status, 'completed');
  const tail = await readJobTail(ws, job.record.id, 1000);
  assert.ok(tail.text.includes('job-ok'), tail.text);
  assert.equal(tail.truncated, false);
  const listed = await listJobs(ws);
  assert.ok(listed.some((j) => j.id === job.record.id));
});

test('job avec timeout explicite : tue au delai, marque timeout', async (t) => {
  const ws = await tempWorkspace(t);
  const job = await startJob({ workspace: ws, binary: '/usr/bin/python3', args: ['-c', 'import time; time.sleep(30)'], timeoutSeconds: 1, env: envFor(ws) });
  const done = await job.completion;
  assert.equal(done.timedOut, true, JSON.stringify(done));
  assert.equal(done.status, 'failed');
});

test('cancelJob arrete un job en cours et le marque cancelled', async (t) => {
  const ws = await tempWorkspace(t);
  const job = await startJob({ workspace: ws, binary: '/usr/bin/python3', args: ['-c', 'import time; time.sleep(30)'], env: envFor(ws) });
  const cancelled = await cancelJob(ws, job.record.id);
  assert.equal(cancelled.cancelled, true);
  const done = await job.completion;
  assert.equal(done.status, 'cancelled', JSON.stringify(done));
});

test('ids invalides et jobs inconnus : null, jamais de lecture hors .jobs', async (t) => {
  const ws = await tempWorkspace(t);
  assert.equal(await getJob(ws, '../../etc/passwd'), null);
  assert.equal(await getJob(ws, '11111111-2222-3333-4444-555555555555'), null);
  assert.equal(await cancelJob(ws, '../x'), null);
});

test('TaskStore durable : working puis completed avec le resultat du job, cancel delegue', async (t) => {
  const ws = await tempWorkspace(t);
  const store = new WorkspaceTaskStore(() => ws);

  const job = await startJob({ workspace: ws, binary: '/usr/bin/python3', args: ['-c', 'import time; print("tache-ok", flush=True); time.sleep(1)'], env: envFor(ws) });
  const created = await store.create({ ttlMs: null, pollIntervalMs: 5000, context: { jobId: job.record.id } });
  assert.equal(created.status, 'working');
  assert.equal(created.ttlMs, null);

  const during = await store.get(created.taskId);
  // working tant que le job tourne (sleep 1), completed ensuite.
  if (during.status === 'working') {
    await job.completion;
  }
  const done = await store.get(created.taskId);
  assert.equal(done.status, 'completed', JSON.stringify(done).slice(0, 400));
  assert.ok(done.result.content[0].text.includes('tache-ok'), done.result.content[0].text);
  // Resultat fige : un second get rend la meme chose.
  const again = await store.get(created.taskId);
  assert.equal(again.status, 'completed');

  const job2 = await startJob({ workspace: ws, binary: '/usr/bin/python3', args: ['-c', 'import time; time.sleep(30)'], env: envFor(ws) });
  const created2 = await store.create({ ttlMs: null, context: { jobId: job2.record.id } });
  assert.equal(await store.cancel(created2.taskId), true);
  await job2.completion;
  const cancelled = await store.get(created2.taskId);
  assert.equal(cancelled.status, 'cancelled', JSON.stringify(cancelled).slice(0, 300));

  assert.equal(await store.get('11111111-2222-3333-4444-555555555555'), undefined);
  assert.equal(await store.get('../../etc/passwd'), undefined);

  // TTL expire : creation immediate, lecture apres expiration.
  const expiring = await store.create({ ttlMs: 1, context: { jobId: job.record.id } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await store.get(expiring.taskId), undefined);
});
