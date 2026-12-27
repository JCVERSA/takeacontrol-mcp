import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { auditCall } from './audit.js';

// Jobs de fond du workspace dedie (opt-in MCP_WORKSPACE_EXEC=1, voir
// tools.js) : un processus detache, non bloque sur la requete HTTP qui l'a
// lance — il survit aux coupures client/proxy (claude.ai ~60 s mesures,
// Cloudflare 125 s) et meme a un redemarrage du serveur. Etat et sortie
// sont persistes dans workspace/.jobs/ : <id>.json (metadonnees) et
// <id>.log (stdout+stderr combines). Les taches MCP Tasks
// (WorkspaceTaskStore) s'adossent aux memes jobs.
//
// Borne technique unique : le log conserve est plafonne en taille pour ne
// pas remplir le disque (l'exces est jete, le processus continue) — ce
// n'est ni un delai ni une limite de commande.
const JOB_LOG_MAX_BYTES = 16 * 1024 * 1024;
const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const activeJobs = new Map();

export function isValidJobId(id) {
  return typeof id === 'string' && JOB_ID_RE.test(id);
}
export function jobsDir(workspace) {
  return path.join(workspace, '.jobs');
}
export function jobLogRel(id) {
  return `.jobs/${id}.log`;
}
async function ensureJobsDirs(workspace) {
  const dir = jobsDir(workspace);
  await fsp.mkdir(path.join(dir, 'tasks'), { recursive: true, mode: 0o700 });
  await fsp.mkdir(path.join(workspace, '.tmp'), { recursive: true, mode: 0o700 });
  return dir;
}
async function persistJson(file, value) {
  const tmp = `${file}.tmp-${crypto.randomUUID()}`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  await fsp.rename(tmp, file);
}
async function loadJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}
function jobMetaPath(workspace, id) {
  return path.join(jobsDir(workspace), `${id}.json`);
}

// Environnement enfant minimal : JAMAIS l'environnement du serveur (il
// contient la cle API). Meme base que runConfined (commands.js), plus les
// surcharges de l'appelant (HOME/TMPDIR du workspace).
function childEnv(extraEnv = {}) {
  return { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', ...extraEnv };
}
function killProcessTree(child, signal = 'SIGKILL') {
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* deja termine */ }
  }
}
function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}
function friendlySpawnError(error, binary) {
  if (error.code === 'ENOENT') return `Commande absente : ${binary}`;
  if (error.code === 'EACCES') return `Fichier non executable (permission +x manquante ?) : ${binary}`;
  return error.message;
}

/**
 * Demarre un job detache. Retourne immediatement { record, completion } :
 * record est l'objet metadonnees (mute au fil de l'execution, persiste sur
 * disque), completion se resout avec la fiche finale a la fin du processus.
 */
export async function startJob({ workspace, binary, args = [], label, timeoutSeconds, env: extraEnv = {} }) {
  await ensureJobsDirs(workspace);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const record = {
    id,
    label: (label || [binary, ...args].join(' ')).slice(0, 300),
    binary,
    args,
    pid: null,
    status: 'running',
    startedAt: now,
    updatedAt: now,
    endedAt: null,
    exitCode: null,
    signal: null,
    timedOut: false,
    cancelled: false,
    timeoutSeconds: timeoutSeconds || null,
    logBytes: 0,
    logTruncated: false,
    error: null
  };
  const logPath = path.join(jobsDir(workspace), `${id}.log`);
  const logStream = fs.createWriteStream(logPath, { flags: 'w', mode: 0o600 });
  let resolveCompletion;
  const completion = new Promise((resolve) => { resolveCompletion = resolve; });
  const entry = { id, record, child: null, timer: null, settled: false, completion };

  const persist = async () => {
    record.updatedAt = new Date().toISOString();
    try {
      await persistJson(jobMetaPath(workspace, id), record);
    } catch { /* le job continue meme si la metadonnee echoue une fois */ }
  };
  const finish = async (parts) => {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
    Object.assign(record, parts, { endedAt: new Date().toISOString() });
    try { logStream.end(); } catch { /* deja fermee */ }
    // Le job reste dans activeJobs jusqu'a la persistance de l'etat final :
    // sinon un getJob concurrent le prendrait pour un orphelin de
    // redemarrage (reconcileJob) et ecraserait le vrai statut.
    await persist();
    activeJobs.delete(id);
    try {
      await auditCall({
        tool: 'workspace_job_finished',
        target: { job_id: id, status: record.status, code: record.exitCode ?? record.signal },
        durationMs: Date.now() - Date.parse(record.startedAt)
      });
    } catch { /* l'audit ne doit jamais casser un job */ }
    resolveCompletion({ ...record });
  };
  entry.finish = finish;
  entry.persist = persist;

  let retained = 0;
  const makeSink = (stream) => (chunk) => {
    record.logBytes += chunk.length;
    if (record.logTruncated) return;
    const room = JOB_LOG_MAX_BYTES - retained;
    if (room <= 0) {
      record.logTruncated = true;
      return;
    }
    const toWrite = chunk.length > room ? chunk.subarray(0, room) : chunk;
    retained += toWrite.length;
    if (toWrite.length < chunk.length) record.logTruncated = true;
    if (!logStream.write(toWrite)) {
      stream.pause();
      logStream.once('drain', () => stream.resume());
    }
  };

  let child;
  try {
    child = spawn(binary, args, {
      cwd: workspace,
      env: childEnv(extraEnv),
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (error) {
    activeJobs.set(id, entry);
    await persist();
    void finish({ status: 'failed', error: friendlySpawnError(error, binary) });
    return entry;
  }
  entry.child = child;
  record.pid = child.pid ?? null;
  // Pas d'unref() : le serveur reste vivant de toute facon (et son arret
  // passe par process.exit explicite sur SIGTERM), tandis que le processus
  // detache survit a cet arret en orphelin portant le log en heritage.
  child.stdout.on('data', makeSink(child.stdout));
  child.stderr.on('data', makeSink(child.stderr));
  child.on('error', (error) => {
    void finish({ status: 'failed', error: friendlySpawnError(error, binary) });
  });
  child.on('close', (code, signal) => {
    const status = record.cancelled ? 'cancelled' : (code === 0 && !record.timedOut ? 'completed' : 'failed');
    void finish({ status, exitCode: code, signal });
  });
  if (timeoutSeconds && timeoutSeconds * 1000 <= 2147483647) {
    entry.timer = setTimeout(() => {
      record.timedOut = true;
      void persist();
      killProcessTree(child);
    }, timeoutSeconds * 1000);
  }
  activeJobs.set(id, entry);
  await persist();
  return entry;
}

async function reconcileJob(workspace, record) {
  if (!record || record.status !== 'running' || activeJobs.has(record.id)) return record;
  if (isAlive(record.pid)) return record; // orphelin d'un redemarrage, toujours vivant
  if (record.cancelled) {
    record.status = 'cancelled';
  } else {
    record.status = 'failed';
    record.error = 'Processus termine pendant un redemarrage du serveur ; code de sortie inconnu (voir le log).';
  }
  record.endedAt = new Date().toISOString();
  record.updatedAt = record.endedAt;
  try {
    await persistJson(jobMetaPath(workspace, record.id), record);
  } catch { /* lecture seule : retourner la fiche reconciliée quand meme */ }
  return record;
}

export async function getJob(workspace, id) {
  if (!isValidJobId(id)) return null;
  const record = await loadJson(jobMetaPath(workspace, id));
  return reconcileJob(workspace, record);
}

export async function listJobs(workspace, limit = 50) {
  let names;
  try {
    names = await fsp.readdir(jobsDir(workspace));
  } catch {
    return [];
  }
  const records = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const record = await loadJson(path.join(jobsDir(workspace), name));
    if (record && isValidJobId(record.id)) records.push(await reconcileJob(workspace, record));
  }
  records.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  return records.slice(0, Math.max(1, limit));
}

export async function cancelJob(workspace, id) {
  if (!isValidJobId(id)) return null;
  let record = await getJob(workspace, id);
  if (!record) return null;
  if (record.status !== 'running') return record;
  const entry = activeJobs.get(id);
  if (entry) {
    entry.record.cancelled = true;
    await entry.persist();
    killProcessTree(entry.child);
    return { ...entry.record };
  }
  // Job orphelin d'un redemarrage du serveur : tuer par PID (groupe).
  record.cancelled = true;
  record.status = 'cancelled';
  record.endedAt = new Date().toISOString();
  record.updatedAt = record.endedAt;
  try {
    process.kill(-record.pid, 'SIGKILL');
  } catch {
    try { process.kill(record.pid, 'SIGKILL'); } catch { /* deja termine */ }
  }
  try {
    await persistJson(jobMetaPath(workspace, id), record);
  } catch { /* ignore */ }
  return record;
}

// Queue du log : lit seulement la fin du fichier (maxChars octets), pour
// ne jamais charger un gros log en memoire.
export async function readJobTail(workspace, id, maxChars = 60000) {
  if (!isValidJobId(id)) return { text: '', bytes: 0, truncated: false };
  const logPath = path.join(jobsDir(workspace), `${id}.log`);
  let handle;
  try {
    const stat = await fsp.stat(logPath);
    const size = stat.size;
    const want = Math.min(size, Math.max(1, maxChars));
    handle = await fsp.open(logPath, 'r');
    const buffer = Buffer.alloc(want);
    await handle.read(buffer, 0, want, size - want);
    let text = buffer.toString('utf8');
    const truncated = size > want;
    if (truncated) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return { text, bytes: size, truncated };
  } catch {
    return { text: '', bytes: 0, truncated: false };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

export function buildJobResultText(record, tail) {
  const code = record.exitCode ?? (record.signal ? `signal ${record.signal}` : '-');
  const lines = [
    `job_id=${record.id} status=${record.status} code=${code} timeout=${record.timedOut} annule=${record.cancelled} tronque=${Boolean(tail.truncated || record.logTruncated)}`,
    `log=${jobLogRel(record.id)} (${tail.bytes} octets conserves sur ${record.logBytes} produits)`
  ];
  if (record.error) lines.push(`--- erreur ---\n${record.error}`);
  if (tail.text) lines.push(`--- sortie (fin du journal) ---\n${tail.text}`);
  if (!record.error && !tail.text) lines.push('(aucune sortie)');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Store MCP Tasks durable, adosse aux jobs : une tache = un job de fond.
// create/get/update/cancel correspondent a l'interface TaskStore du SDK
// (@modelcontextprotocol/server/ext/tasks, experimentale). L'etat vit dans
// .jobs/tasks/<taskId>.json ; les resultats sont derives des metadonnees du
// job (donc corrects meme apres un redemarrage du serveur), puis figes.
export class WorkspaceTaskStore {
  constructor(getWorkspace) {
    this.getWorkspace = getWorkspace;
  }

  tasksDir() {
    return path.join(jobsDir(this.getWorkspace()), 'tasks');
  }
  taskPath(taskId) {
    return path.join(this.tasksDir(), `${taskId}.json`);
  }
  async load(taskId) {
    if (!isValidJobId(taskId)) return null;
    return loadJson(this.taskPath(taskId));
  }
  async save(record) {
    await ensureJobsDirs(this.getWorkspace());
    await persistJson(this.taskPath(record.taskId), record);
  }
  expired(record) {
    return record.ttlMs != null && (Date.now() - Date.parse(record.createdAt) > record.ttlMs);
  }
  foreign(record, access) {
    return Boolean(record.principal && access?.principal && record.principal !== access.principal);
  }
  base(record, status) {
    return {
      taskId: record.taskId,
      status,
      createdAt: record.createdAt,
      lastUpdatedAt: new Date().toISOString(),
      ttlMs: record.ttlMs,
      pollIntervalMs: record.pollIntervalMs
    };
  }

  async create(params) {
    const now = new Date().toISOString();
    const record = {
      taskId: crypto.randomUUID(),
      jobId: typeof params.context?.jobId === 'string' ? params.context.jobId : null,
      principal: params.principal ?? null,
      ttlMs: params.ttlMs ?? null,
      pollIntervalMs: params.pollIntervalMs ?? 5000,
      createdAt: now,
      settled: null
    };
    await this.save(record);
    return {
      taskId: record.taskId,
      status: 'working',
      createdAt: now,
      lastUpdatedAt: now,
      ttlMs: record.ttlMs,
      pollIntervalMs: record.pollIntervalMs
    };
  }

  async get(taskId, access) {
    const record = await this.load(taskId);
    if (!record || this.expired(record) || this.foreign(record, access)) return undefined;
    if (record.settled) return record.settled;
    const workspace = this.getWorkspace();
    const job = record.jobId ? await getJob(workspace, record.jobId) : null;
    if (!job) {
      const settled = {
        ...this.base(record, 'failed'),
        error: { code: -32603, message: `Job associe introuvable (${record.jobId})` },
        statusMessage: 'job introuvable'
      };
      record.settled = settled;
      await this.save(record).catch(() => {});
      return settled;
    }
    if (job.status === 'running' && !job.cancelled) {
      return {
        ...this.base(record, 'working'),
        lastUpdatedAt: job.updatedAt || record.createdAt,
        statusMessage: `job ${job.id} en cours : ${job.label}`
      };
    }
    let settled;
    if (job.status === 'cancelled' || job.cancelled) {
      settled = { ...this.base(record, 'cancelled'), statusMessage: `job ${job.id} annulé` };
    } else {
      const tail = await readJobTail(workspace, job.id, 60000);
      const result = { content: [{ type: 'text', text: buildJobResultText(job, tail) }] };
      if (job.error) result.isError = true;
      settled = { ...this.base(record, 'completed'), result };
    }
    settled.lastUpdatedAt = job.endedAt || settled.lastUpdatedAt;
    record.settled = settled;
    await this.save(record).catch(() => {});
    return settled;
  }

  async update() {
    // Aucune tache ne demande jamais de saisie : rien a mettre a jour.
    return false;
  }

  async cancel(taskId, access) {
    const record = await this.load(taskId);
    if (!record || this.expired(record) || this.foreign(record, access)) return false;
    if (record.jobId) await cancelJob(this.getWorkspace(), record.jobId).catch(() => null);
    return true;
  }
}
