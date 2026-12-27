import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/server';
import { TasksExtension, declaresTasksExtension } from '@modelcontextprotocol/server/ext/tasks';
import * as z from 'zod/v4';
import { runFixed, runConfined } from './commands.js';
import { WorkspaceTaskStore, cancelJob, getJob, listJobs, readJobTail, startJob } from './jobs.js';
import { auditCall } from './audit.js';
import { assertAllowedService, ensureWorkspaceDir, getAllowedRoots, getWorkspaceDir, isSensitivePath, resolveAllowedPath, resolveWorkspacePath } from './security.js';

function envPositiveInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
const MAX_FILE_BYTES = envPositiveInt('MCP_MAX_FILE_BYTES', 262144);
const MAX_LOG_LINES = envPositiveInt('MCP_MAX_LOG_LINES', 200);
const approvalsDir = process.env.MCP_APPROVALS_DIR || '/var/lib/nebula-vps-mcp/approvals';
const APPROVER_SCRIPT = fileURLToPath(new URL('../scripts/nebula-mcp-approve', import.meta.url));
// Approbation depuis le chat (optionnelle, desactivee par defaut) : les
// outils approve/reject ne sont enregistres que si MCP_CHAT_APPROVAL=1.
// Meme confirmation tapee que le terminal (« APPLIQUER <id> »), relaiee par
// Claude ; voir SECURITY.md pour le compromis de securite assume.
const CHAT_APPROVAL_ENABLED = ['1', 'true', 'yes', 'on'].includes(String(process.env.MCP_CHAT_APPROVAL || '').toLowerCase());
// En disposition systemd (/var/lib/...), l'approbateur exige root : le chat
// y est refuse explicitement, le terminal (tcm approve) reste la voie.
const CHAT_APPROVAL_SYSTEMD = approvalsDir.startsWith('/var/lib/nebula-vps-mcp');
// Workspace dedie de l'agent (hors depot, voir security.js getWorkspaceDir).
// Lecture ZIP toujours disponible (bornes en memoire). Ecriture directe et
// execution de scripts/commandes reservees au workspace : seulement si
// MCP_WORKSPACE_EXEC=1 (opt-in explicite de l'operateur — ces outils lancent
// du code comme l'utilisateur du serveur, ce n'est pas un bac a sable OS).
const WORKSPACE_EXEC_ENABLED = ['1', 'true', 'yes', 'on'].includes(String(process.env.MCP_WORKSPACE_EXEC || '').toLowerCase());
// Ecriture directe bornee seulement par la memoire du serveur (un contenu
// arrive en une fois dans le champ de l'outil) ; reglable par l'operateur.
const WORKSPACE_MAX_WRITE_BYTES = envPositiveInt('MCP_WORKSPACE_MAX_BYTES', 10485760);
const ZIP_MAX_ARCHIVE_BYTES = envPositiveInt('MCP_WORKSPACE_ZIP_MAX_BYTES', 52428800);
// Execution workspace SANS plafond interne, a la demande de l'operateur :
// aucun delai impose (timeout_seconds libre, omis = sans limite), aucune
// liste de commandes ni d'extensions. Pour les taches longues, les jobs de
// fond (start_workspace_job, voir jobs.js) et les taches MCP Tasks evitent
// de tenir la connexion ouverte au-dela des limites du client Muse
// (~60 s mesurees sur claude.ai, 240 s documentees) et des proxys
// (Cloudflare : 125 s). Seule borne restante, technique : la capture
// synchrone retournee a Claude est tronquee a 60000 octets par flux, pour
// rester sous la limite de resultat claude.ai (~150000 caracteres) au
// total stdout+stderr — le processus, lui, n'est jamais tue pour sa sortie
// et va jusqu'au bout. Voir SECURITY.md : cela tourne comme l'utilisateur
// du serveur, ce n'est pas un bac a sable OS.
const EXEC_OUTPUT_MAX_BYTES = 60000;

function result(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}
function fail(error) {
  const text = `Erreur : ${error instanceof Error ? error.message : String(error)}`;
  return { content: [{ type: 'text', text }], isError: true };
}
async function safeTool(tool, target, fn) {
  const startedAt = Date.now();
  try {
    const value = await fn();
    await auditCall({ tool, target, durationMs: Date.now() - startedAt });
    return value;
  } catch (error) {
    await auditCall({ tool, target, error: error instanceof Error ? error.message : String(error), durationMs: Date.now() - startedAt });
    return fail(error);
  }
}
async function createApproval(payload) {
  await fs.mkdir(approvalsDir, { recursive: true, mode: 0o700 });
  const id = crypto.randomUUID();
  const record = { id, createdAt: new Date().toISOString(), expiresAt: Date.now() + 24 * 60 * 60 * 1000, ...payload };
  const target = path.join(approvalsDir, `${id}.json`);
  await fs.writeFile(target, JSON.stringify(record, null, 2), { mode: 0o600, flag: 'wx' });
  return { id, expiresIn: '24 heures', operation: payload.operation, path: payload.path };
}

const inflateRawAsync = promisify(zlib.inflateRaw);

// --- ZIP en memoire (aucune extraction sur disque) ---------------------------
// Parse le repertoire central, lit une entree texte bornee. Store (0) et
// deflate (8) uniquement ; ZIP64, multi-disque et entrees chiffrees rejetes.
function parseZipEntries(buffer) {
  const scanMin = Math.max(0, buffer.length - 65557);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= scanMin; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Archive ZIP invalide (fin d archive introuvable).');
  const diskNo = buffer.readUInt16LE(eocd + 4);
  const cdDisk = buffer.readUInt16LE(eocd + 6);
  const entriesDisk = buffer.readUInt16LE(eocd + 8);
  const entriesTotal = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (diskNo !== 0 || cdDisk !== 0 || entriesDisk !== entriesTotal) {
    throw new Error('Archive multi-disque non supportee.');
  }
  if (entriesTotal > 5000) throw new Error('Archive ZIP : trop d entrees (5000 max).');
  if (cdOffset > buffer.length || cdOffset + cdSize > buffer.length) {
    throw new Error('Archive ZIP corrompue (repertoire central hors limites).');
  }
  const entries = [];
  let offset = cdOffset;
  for (let n = 0; n < entriesTotal; n += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Archive ZIP corrompue (en-tete de repertoire illisible).');
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('Archive ZIP64 non supportee.');
    }
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen);
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localOffset,
      encrypted: (flags & 1) !== 0,
      isDirectory: name.endsWith('/')
    });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function loadZipBuffer(zipAbsolute) {
  const stat = await fs.stat(zipAbsolute);
  if (!stat.isFile()) throw new Error('L archive ZIP doit etre un fichier regulier.');
  if (stat.size > ZIP_MAX_ARCHIVE_BYTES) {
    throw new Error(`Archive ZIP trop volumineuse (${ZIP_MAX_ARCHIVE_BYTES} octets max, MCP_WORKSPACE_ZIP_MAX_BYTES).`);
  }
  return fs.readFile(zipAbsolute);
}

async function readZipEntryText(zipAbsolute, entryName) {
  const buffer = await loadZipBuffer(zipAbsolute);
  const entries = parseZipEntries(buffer);
  const entry = entries.find((e) => e.name === entryName);
  if (!entry) throw new Error('Entree introuvable dans l archive (lister d abord avec list_zip_archive).');
  if (entry.isDirectory) throw new Error('Entree est un dossier, pas un fichier.');
  if (entry.encrypted) throw new Error('Entree chiffree : lecture refusee.');
  if (isSensitivePath(entry.name)) throw new Error('Acces refuse : entree sensible.');
  if (entry.uncompressedSize > MAX_FILE_BYTES) {
    throw new Error(`Entree trop volumineuse pour la lecture chat (${MAX_FILE_BYTES} octets max).`);
  }
  const at = entry.localOffset;
  if (at + 30 > buffer.length || buffer.readUInt32LE(at) !== 0x04034b50) {
    throw new Error('Archive ZIP corrompue (en-tete local illisible).');
  }
  const nameLen = buffer.readUInt16LE(at + 26);
  const extraLen = buffer.readUInt16LE(at + 28);
  const dataStart = at + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) throw new Error('Archive ZIP corrompue (donnees hors limites).');
  const compressed = buffer.subarray(dataStart, dataEnd);
  let data;
  if (entry.method === 0) {
    data = compressed;
  } else if (entry.method === 8) {
    try {
      data = await inflateRawAsync(compressed, { maxOutputLength: MAX_FILE_BYTES + 1 });
    } catch {
      throw new Error('Entree ZIP illisible ou corrompue (decompression refusee).');
    }
  } else {
    throw new Error(`Methode de compression non supportee (${entry.method}) : seuls store et deflate sont lus.`);
  }
  if (data.length !== entry.uncompressedSize) throw new Error('Entree ZIP corrompue (taille decompressee incoherente).');
  if (data.includes(0)) throw new Error('Fichier binaire refuse.');
  return { entry: entry.name, bytes: data.length, content: data.toString('utf8') };
}

function formatRunResult(run) {
  const parts = [`code=${run.code ?? `signal ${run.signal}`} timeout=${run.timedOut} tronque=${run.truncated}`];
  if (run.stdout) parts.push(`--- stdout ---\n${run.stdout}`);
  if (run.stderr) parts.push(`--- stderr ---\n${run.stderr}`);
  if (!run.stdout && !run.stderr) parts.push('(aucune sortie)');
  return result(parts.join('\n'));
}

// Preparation commune execution synchrone / job de fond / tache MCP.
async function ensureExecWorkspace() {
  const workspace = getWorkspaceDir();
  await ensureWorkspaceDir();
  const tmpDir = path.join(workspace, '.tmp');
  await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 });
  return { workspace, tmpDir, env: { HOME: workspace, TMPDIR: tmpDir } };
}
function scriptTarget(file, resolved) {
  const lower = file.toLowerCase();
  if (lower.endsWith('.py')) return { binary: '/usr/bin/python3', prefix: [resolved] };
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return { binary: process.execPath, prefix: [resolved] };
  if (lower.endsWith('.sh')) return { binary: '/usr/bin/sh', prefix: [resolved] };
  return { binary: resolved, prefix: [] };
}
async function resolveScriptTarget(file) {
  const resolved = await resolveWorkspacePath(file, { mustExist: true });
  if (!(await fs.stat(resolved)).isFile()) throw new Error('Le script doit etre un fichier regulier.');
  return scriptTarget(file, resolved);
}
function jobSummary(job) {
  return {
    job_id: job.id,
    status: job.status,
    pid: job.pid,
    label: job.label,
    started_at: job.startedAt,
    ended_at: job.endedAt,
    exit_code: job.exitCode,
    signal: job.signal,
    timed_out: job.timedOut,
    cancelled: job.cancelled,
    timeout_seconds: job.timeoutSeconds,
    log_bytes_total: job.logBytes,
    log_truncated: job.logTruncated,
    ...(job.error ? { error: job.error } : {})
  };
}

export function buildServer() {
  // Extension MCP Tasks (experimentale cote SDK) : seulement avec
  // l'execution workspace, et un appel tools/call ne devient une tache que
  // si le client declare l'extension dans sa requete (declaresTasksExtension)
  // — sinon le comportement synchrone/jobs manuel s'applique inchangé.
  let tasksExtension = null;
  if (WORKSPACE_EXEC_ENABLED) {
    tasksExtension = new TasksExtension(
      new WorkspaceTaskStore(() => getWorkspaceDir()),
      { defaultTtlMs: null, defaultPollIntervalMs: 5000 }
    );
  }
  const server = new McpServer(
    { name: 'nebula-vps-mcp', version: '0.1.0' },
    tasksExtension ? { extensions: [tasksExtension] } : {}
  );

  server.registerTool('server_overview', {
    description: 'Affiche l’etat general du VPS : OS, uptime, CPU, charge et memoire. Lecture seule.',
    inputSchema: z.object({})
  }, async () => safeTool('server_overview', {}, async () => result({
    hostname: os.hostname(), platform: `${os.type()} ${os.release()}`, architecture: os.arch(),
    uptimeSeconds: os.uptime(), cpuCores: os.cpus().length,
    loadAverage: os.loadavg(), memory: {
      totalBytes: os.totalmem(), freeBytes: os.freemem(),
      usedPercent: Math.round((1 - os.freemem() / os.totalmem()) * 100)
    }
  })));

  server.registerTool('disk_usage', {
    description: 'Affiche l’utilisation des disques et systèmes de fichiers. Lecture seule.',
    inputSchema: z.object({})
  }, async () => safeTool('disk_usage', {}, async () => result(await runFixed('/usr/bin/df', ['-hT', '-x', 'tmpfs', '-x', 'devtmpfs']))));

  server.registerTool('run_diagnostic', {
    description: 'Execute un diagnostic predefini. Aucun shell libre ni argument arbitraire.',
    inputSchema: z.object({ diagnostic: z.enum(['memory', 'uptime', 'failed_services', 'processes', 'docker']) })
  }, async ({ diagnostic }) => safeTool('run_diagnostic', { diagnostic }, async () => {
    // Via le helper root a commande fixe : pas d'acces au socket Docker
    // pour le user du service (le groupe docker equivaut a root sur l'hote).
    // Le helper n'est installe que par install.sh systemd (mode VPS) : en
    // mode superviseur/sandbox il est absent, on retente alors sans sudo
    // sur le CLI docker du meme utilisateur (aucune frontiere de privilege
    // franchie), avec les memes arguments fixes que le helper.
    if (diagnostic === 'docker') {
      let output;
      try {
        output = await runFixed('/usr/bin/sudo', ['-n', '/usr/local/sbin/nebula-mcp-docker'], { timeout: 15000 });
      } catch (primaryError) {
        try {
          output = await runFixed('/usr/bin/docker', ['ps', '--no-trunc', '--format', '{{.Names}}\t{{.Status}}\t{{.Ports}}'], { timeout: 15000 });
        } catch {
          throw new Error(`Diagnostic Docker indisponible dans cet environnement : helper /usr/local/sbin/nebula-mcp-docker absent (installe par install.sh systemd uniquement) et CLI docker inutilisable sans sudo. Detail helper : ${primaryError.message}`);
        }
      }
      // docker ps reussi sans sortie = aucun conteneur demarre ; le dire
      // explicitement plutot que le '(aucune sortie)' generique de runFixed,
      // sinon le client MCP ne peut pas distinguer succes vide et panne.
      if (output === '(aucune sortie)') {
        return result('Docker repond (docker ps OK) mais aucun conteneur demarre n est liste : soit ce daemon n a aucun conteneur, soit aucun n est en cours d execution (ce diagnostic lecture seule ne liste pas les conteneurs arretes).');
      }
      return result(output);
    }
    const commands = {
      memory: ['/usr/bin/free', ['-h']],
      uptime: ['/usr/bin/uptime', []],
      failed_services: ['/usr/bin/systemctl', ['--failed', '--no-pager', '--no-legend']],
      processes: ['/usr/bin/ps', ['-eo', 'pid,ppid,user,%cpu,%mem,comm', '--sort=-%cpu']]
    };
    const [binary, args] = commands[diagnostic];
    return result(await runFixed(binary, args, { timeout: 15000 }));
  }));

  server.registerTool('list_system_services', {
    description: 'Liste les unites systemd, y compris celles qui sont arretees. Lecture seule.',
    inputSchema: z.object({ filter: z.string().max(80).optional() })
  }, async ({ filter }) => safeTool('list_system_services', { filter }, async () => {
    const raw = await runFixed('/usr/bin/systemctl', ['list-units', '--type=service', '--all', '--no-pager', '--no-legend']);
    const lines = raw.split('\n').filter(Boolean);
    const filtered = filter ? lines.filter((line) => line.toLowerCase().includes(filter.toLowerCase())) : lines;
    return result(filtered.slice(0, 150).join('\n') || 'Aucun service trouve.');
  }));

  server.registerTool('service_action', {
    description: 'Consulte ou controle un service systemd autorise. Les actions start/stop/restart doivent etre demandees explicitement a l’utilisateur avant l’appel. Le service doit figurer dans services.allow.',
    inputSchema: z.object({
      service: z.string().min(1).max(128),
      action: z.enum(['status', 'start', 'stop', 'restart']),
      user_confirmation: z.string().optional()
    })
  }, async ({ service, action, user_confirmation }) => safeTool('service_action', { service, action }, async () => {
    await assertAllowedService(service);
    if (action !== 'status') {
      const expected = `CONFIRMER ${action.toUpperCase()} ${service}`;
      if (user_confirmation !== expected) throw new Error(`Confirmation requise. Demander explicitement a l’utilisateur de confirmer, puis fournir exactement : ${expected}`);
    }
    const output = await runFixed('/usr/bin/sudo', ['-n', '/usr/local/sbin/nebula-mcp-systemctl', action, service], { timeout: 60000 });
    return result(output);
  }));

  server.registerTool('service_logs', {
    description: 'Lit les journaux systemd d’un service explicitement autorise. Lecture seule.',
    inputSchema: z.object({ service: z.string().min(1).max(128), lines: z.number().int().min(1).max(MAX_LOG_LINES).default(100) })
  }, async ({ service, lines }) => safeTool('service_logs', { service, lines }, async () => {
    await assertAllowedService(service);
    return result(await runFixed('/usr/bin/journalctl', ['--no-pager', '--output=short-iso', '-u', service, '-n', String(lines)], { timeout: 15000 }));
  }));

  server.registerTool('list_allowed_roots', {
    description: 'Affiche les racines de fichiers que le MCP est autorise a consulter.',
    inputSchema: z.object({})
  }, async () => safeTool('list_allowed_roots', {}, async () => result(await getAllowedRoots())));

  server.registerTool('list_directory', {
    description: 'Liste un dossier dans les racines autorisees. Les liens symboliques et fichiers sensibles ne sont pas exposes.',
    inputSchema: z.object({ path: z.string().min(1).max(1024) })
  }, async ({ path: requestedPath }) => safeTool('list_directory', { path: requestedPath }, async () => {
    const safe = await resolveAllowedPath(requestedPath);
    const entries = await fs.readdir(safe, { withFileTypes: true });
    const output = [];
    for (const entry of entries.slice(0, 200)) {
      const full = path.join(safe, entry.name);
      if (entry.isSymbolicLink()) continue;
      const stat = await fs.stat(full).catch(() => null);
      if (!stat) continue;
      output.push({ name: entry.name, type: stat.isDirectory() ? 'directory' : 'file', size: stat.isFile() ? stat.size : undefined });
    }
    return result({ path: safe, entries: output, truncated: entries.length > 200 });
  }));

  server.registerTool('read_file', {
    description: 'Lit un fichier texte dans les racines autorisees. Les fichiers de secrets et fichiers trop volumineux sont bloques.',
    inputSchema: z.object({ path: z.string().min(1).max(1024) })
  }, async ({ path: requestedPath }) => safeTool('read_file', { path: requestedPath }, async () => {
    const safe = await resolveAllowedPath(requestedPath);
    const stat = await fs.stat(safe);
    if (!stat.isFile()) throw new Error('Le chemin ne correspond pas a un fichier.');
    if (stat.size > MAX_FILE_BYTES) throw new Error(`Fichier trop volumineux (limite ${MAX_FILE_BYTES} octets).`);
    const data = await fs.readFile(safe);
    if (data.includes(0)) throw new Error('Fichier binaire refuse.');
    return result({ path: safe, bytes: stat.size, content: data.toString('utf8') });
  }));

  server.registerTool('git_status', {
    description: 'Affiche git status dans un depot autorise. Ne modifie rien.',
    inputSchema: z.object({ path: z.string().min(1).max(1024) })
  }, async ({ path: requestedPath }) => safeTool('git_status', { path: requestedPath }, async () => {
    const safe = await resolveAllowedPath(requestedPath);
    const stat = await fs.stat(safe);
    if (!stat.isDirectory()) throw new Error('Le chemin doit etre un dossier de depot.');
    return result(await runFixed('/usr/bin/git', ['-C', safe, 'status', '--short', '--branch'], { timeout: 15000 }));
  }));

  server.registerTool('request_file_change', {
    description: 'Prepare une creation ou modification de fichier. Ne change rien directement : l’application exige ensuite une validation par l’utilisateur — terminal (tcm approve / nebula-mcp-approve), ou confirmation tapee dans le chat si MCP_CHAT_APPROVAL=1 (voir approve_pending_change).',
    inputSchema: z.object({ path: z.string().min(1).max(1024), content: z.string().max(MAX_FILE_BYTES), reason: z.string().min(5).max(500) })
  }, async ({ path: requestedPath, content, reason }) => safeTool('request_file_change', { path: requestedPath, reason, contentBytes: Buffer.byteLength(content, 'utf8') }, async () => {
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) throw new Error(`Contenu trop volumineux (limite ${MAX_FILE_BYTES} octets).`);
    const safe = await resolveAllowedPath(requestedPath, { mustExist: false });
    const existing = await fs.lstat(safe).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (existing?.isSymbolicLink() || (existing && !existing.isFile())) throw new Error('Seuls les fichiers reguliers peuvent etre modifies.');
    const approval = await createApproval({ operation: 'write', path: safe, content, reason });
    // Le message de resultat est lu juste apres la mise en file : il doit
    // designer la bonne voie de validation, sinon le client reste sur le
    // terminal meme quand l'approbation par chat est activee.
    const validationHint = CHAT_APPROVAL_ENABLED && !CHAT_APPROVAL_SYSTEMD
      ? `Pour appliquer depuis le chat, demander a l'utilisateur de taper exactement « APPLIQUER ${approval.id} » dans la conversation, puis appeler approve_pending_change avec cet id et cette confirmation telle quelle.`
      : 'Validation locale necessaire sur le VPS (terminal : tcm approve).';
    return result({ ...approval, message: `Aucune modification effectuee. ${validationHint}` });
  }));

  server.registerTool('request_file_removal', {
    description: 'Prepare la suppression d’un fichier. Le fichier sera place en sauvegarde lors de la validation par l’utilisateur (terminal, ou chat si MCP_CHAT_APPROVAL=1), pas detruit directement.',
    inputSchema: z.object({ path: z.string().min(1).max(1024), reason: z.string().min(5).max(500) })
  }, async ({ path: requestedPath, reason }) => safeTool('request_file_removal', { path: requestedPath, reason }, async () => {
    const safe = await resolveAllowedPath(requestedPath);
    const stat = await fs.lstat(safe);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Seuls les fichiers reguliers peuvent etre retires.');
    const approval = await createApproval({ operation: 'remove', path: safe, reason });
    const validationHint = CHAT_APPROVAL_ENABLED && !CHAT_APPROVAL_SYSTEMD
      ? `Pour appliquer depuis le chat, demander a l'utilisateur de taper exactement « APPLIQUER ${approval.id} » dans la conversation, puis appeler approve_pending_change avec cet id et cette confirmation telle quelle.`
      : 'Validation locale necessaire (terminal : tcm approve).';
    return result({ ...approval, message: `Aucun fichier retire. ${validationHint} La validation deplace le fichier en sauvegarde, pas en destruction.` });
  }));

  server.registerTool('list_pending_file_changes', {
    description: 'Liste les demandes de modifications en attente de validation par l’utilisateur (terminal, ou chat si MCP_CHAT_APPROVAL=1).',
    inputSchema: z.object({})
  }, async () => safeTool('list_pending_file_changes', {}, async () => {
    await fs.mkdir(approvalsDir, { recursive: true, mode: 0o700 });
    const names = (await fs.readdir(approvalsDir)).filter((name) => name.endsWith('.json')).slice(0, 500);
    const now = Date.now();
    const items = [];
    for (const name of names) {
      const item = JSON.parse(await fs.readFile(path.join(approvalsDir, name), 'utf8'));
      if (typeof item.expiresAt === 'number' && item.expiresAt <= now) {
        // Demande expiree : l'approbateur local la rejetterait de toute facon.
        // Purge opportuniste pour ne pas accumuler de fichiers morts.
        await fs.unlink(path.join(approvalsDir, name)).catch(() => {});
        continue;
      }
      items.push({ createdAt: item.createdAt, id: item.id, operation: item.operation, path: item.path, reason: item.reason, expiresAt: item.expiresAt });
    }
    items.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    return result(items.slice(0, 50).map(({ createdAt, ...item }) => item));
  }));

  server.registerTool('list_workspace', {
    description: 'Liste le workspace dedie de l’agent (dossier separe du depot, cree au besoin) ou un sous-dossier relatif. Lecture seule.',
    inputSchema: z.object({ path: z.string().max(1024).optional() })
  }, async ({ path: requestedPath }) => safeTool('list_workspace', { path: requestedPath || '.' }, async () => {
    const base = await ensureWorkspaceDir();
    const resolved = await resolveWorkspacePath(requestedPath || '.', { mustExist: true });
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) throw new Error('Le chemin workspace doit etre un dossier (pour un fichier, utiliser read_file).');
    const dirents = await fs.readdir(resolved, { withFileTypes: true });
    const entries = [];
    for (const entry of dirents.slice(0, 200)) {
      if (entry.isSymbolicLink()) continue;
      const entryStat = await fs.stat(path.join(resolved, entry.name)).catch(() => null);
      if (!entryStat) continue;
      entries.push({ name: entry.name, type: entryStat.isDirectory() ? 'directory' : 'file', size: entryStat.isFile() ? entryStat.size : undefined });
    }
    return result({ workspace: base, path: resolved, entries, truncated: dirents.length > 200 });
  }));

  server.registerTool('list_zip_archive', {
    description: 'Liste les entrees d’une archive ZIP (noms, tailles, compression) sans l’extraire sur le disque. Lecture seule, bornes strictes.',
    inputSchema: z.object({ path: z.string().min(1).max(1024) })
  }, async ({ path: requestedPath }) => safeTool('list_zip_archive', { path: requestedPath }, async () => {
    await ensureWorkspaceDir();
    const safe = await resolveAllowedPath(requestedPath);
    const buffer = await loadZipBuffer(safe);
    const entries = parseZipEntries(buffer);
    return result({
      archive: safe,
      totalEntries: entries.length,
      truncated: entries.length > 500,
      entries: entries.slice(0, 500).map(({ name, method, compressedSize, uncompressedSize, isDirectory, encrypted }) => ({
        name, size: uncompressedSize, compressedSize, method, isDirectory, encrypted
      }))
    });
  }));

  server.registerTool('read_zip_entry', {
    description: 'Lit un fichier texte precis a l’interieur d’une archive ZIP, en memoire et sans extraction. Limites : entree texte non sensible, taille bornee comme read_file, methodes store/deflate uniquement.',
    inputSchema: z.object({ path: z.string().min(1).max(1024), entry: z.string().min(1).max(1024) })
  }, async ({ path: requestedPath, entry }) => safeTool('read_zip_entry', { path: requestedPath, entry }, async () => {
    await ensureWorkspaceDir();
    const safe = await resolveAllowedPath(requestedPath);
    return result(await readZipEntryText(safe, entry));
  }));

  if (WORKSPACE_EXEC_ENABLED) {
    server.registerTool('workspace_write_file', {
      description: 'Ecrit (cree ou remplace) un fichier texte dans le workspace dedie de l’agent, hors depot. Aucune approbation requise DANS le workspace uniquement ; hors workspace, request_file_change + validation restent obligatoires. Parents crees au besoin, ecriture atomique, fichiers sensibles refuses.',
      inputSchema: z.object({ path: z.string().min(1).max(1024), content: z.string().max(WORKSPACE_MAX_WRITE_BYTES) })
    }, async ({ path: requestedPath, content }) => safeTool('workspace_write_file', { path: requestedPath }, async () => {
      if (Buffer.byteLength(content, 'utf8') > WORKSPACE_MAX_WRITE_BYTES) {
        throw new Error(`Contenu trop volumineux (limite ${WORKSPACE_MAX_WRITE_BYTES} octets, MCP_WORKSPACE_MAX_BYTES).`);
      }
      const resolved = await resolveWorkspacePath(requestedPath, { mustExist: false });
      const existing = await fs.lstat(resolved).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
      if (existing?.isSymbolicLink()) throw new Error('Lien symbolique refuse.');
      if (existing?.isDirectory()) throw new Error('Le chemin designe un dossier, pas un fichier.');
      await fs.mkdir(path.dirname(resolved), { recursive: true });
      const temp = path.join(path.dirname(resolved), `.nebula-ws-${crypto.randomUUID()}`);
      await fs.writeFile(temp, content, { mode: 0o644 });
      await fs.rename(temp, resolved);
      return result({ path: resolved, bytes: Buffer.byteLength(content, 'utf8') });
    }));

    server.registerTool('workspace_delete_file', {
      description: 'Deplace un fichier du workspace dedie vers workspace/.trash (sauvegarde horodatee, recuperable), au lieu de le detruire. Fichiers reguliers uniquement.',
      inputSchema: z.object({ path: z.string().min(1).max(1024) })
    }, async ({ path: requestedPath }) => safeTool('workspace_delete_file', { path: requestedPath }, async () => {
      const resolved = await resolveWorkspacePath(requestedPath, { mustExist: true });
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) throw new Error('Seuls les fichiers reguliers peuvent etre deplaces en corbeille.');
      const trashDir = path.join(getWorkspaceDir(), '.trash');
      await fs.mkdir(trashDir, { recursive: true, mode: 0o700 });
      const stamp = new Date().toISOString().replaceAll(':', '-');
      const dest = path.join(trashDir, `${stamp}_${path.basename(resolved)}`);
      await fs.rename(resolved, dest);
      return result({ path: resolved, trashedTo: dest });
    }));

    server.registerTool('run_workspace_script', {
      description: 'Execute un fichier du workspace dedie, sans limite interne : interpreteurs connus (.py via python3, .js/.mjs via node, .sh via sh), tout autre fichier regulier est execute directement (binaire ou script a shebang, permission +x requise). Arguments fixes, aucun shell libre. Aucun plafond de delai : timeout_seconds libre, omis = sans limite. La sortie retournee est tronquee a 60000 octets par flux mais le processus n’est jamais tue pour sa sortie. Si le client declare l’extension MCP Tasks, cet appel demarre un job de fond et retourne un handle de tache au lieu d’attendre ; pour une longue tache sans Tasks, preferer start_workspace_job + get_workspace_job. Repertoire de travail = workspace. Tourne comme l’utilisateur du serveur : activer MCP_WORKSPACE_EXEC seulement si ce niveau de confiance est voulu.',
      inputSchema: z.object({
        file: z.string().min(1),
        args: z.array(z.string()).optional(),
        timeout_seconds: z.number().int().min(1).optional()
      })
    }, async ({ file, args, timeout_seconds: timeoutSeconds }, ctx) => safeTool('run_workspace_script', { file }, async () => {
      const { binary, prefix } = await resolveScriptTarget(file);
      const execArgs = [...prefix, ...(args || [])];
      const { workspace, tmpDir, env } = await ensureExecWorkspace();
      if (tasksExtension && declaresTasksExtension(ctx)) {
        const job = await startJob({ workspace, binary, args: execArgs, label: `script ${file}`, timeoutSeconds, env });
        return tasksExtension.create(ctx, { context: { jobId: job.record.id }, ttlMs: null, pollIntervalMs: 5000 });
      }
      const run = await runConfined(binary, execArgs, {
        cwd: workspace,
        timeoutMs: timeoutSeconds ? timeoutSeconds * 1000 : 0,
        maxOutputBytes: EXEC_OUTPUT_MAX_BYTES,
        env: { HOME: workspace, TMPDIR: tmpDir }
      });
      return formatRunResult(run);
    }));

    server.registerTool('run_workspace_command', {
      description: 'Execute une commande dans le workspace dedie, sans limite interne : argv0 libre (binaire du PATH — python3, node, npm, pip, git, curl, ffmpeg… — ou chemin relatif/absolu, ex. un binaire telecharge dans le workspace), arguments passes tels quels, aucun shell sauf « sh -c » explicite. Aucun plafond de delai : timeout_seconds libre, omis = sans limite ; la sortie retournee est tronquee a 60000 octets par flux mais le processus n’est jamais tue pour sa sortie. Si le client declare l’extension MCP Tasks, cet appel demarre un job de fond et retourne un handle de tache au lieu d’attendre ; pour une longue tache sans Tasks, preferer start_workspace_job + get_workspace_job. Repertoire de travail = workspace. Meme avertissement de confiance que run_workspace_script.',
      inputSchema: z.object({
        argv: z.array(z.string().min(1)).min(1),
        timeout_seconds: z.number().int().min(1).optional()
      })
    }, async ({ argv, timeout_seconds: timeoutSeconds }, ctx) => safeTool('run_workspace_command', { command: argv[0] }, async () => {
      if (argv.some((a) => a.includes('\0'))) throw new Error('Argument invalide.');
      const { workspace, tmpDir, env } = await ensureExecWorkspace();
      if (tasksExtension && declaresTasksExtension(ctx)) {
        const job = await startJob({ workspace, binary: argv[0], args: argv.slice(1), label: argv.join(' '), timeoutSeconds, env });
        return tasksExtension.create(ctx, { context: { jobId: job.record.id }, ttlMs: null, pollIntervalMs: 5000 });
      }
      const run = await runConfined(argv[0], argv.slice(1), {
        cwd: workspace,
        timeoutMs: timeoutSeconds ? timeoutSeconds * 1000 : 0,
        maxOutputBytes: EXEC_OUTPUT_MAX_BYTES,
        env: { HOME: workspace, TMPDIR: tmpDir }
      });
      return formatRunResult(run);
    }));

    server.registerTool('start_workspace_job', {
      description: 'Demarre un job de fond dans le workspace dedie et retourne immediatement son job_id, sans attendre la fin : fait pour les taches longues (installation, rendu, telechargement) qui depasseraient la limite d’un appel synchrone cote client ou proxy. Fournir soit argv (commande libre), soit file et args (script du workspace). La sortie est journalisee dans workspace/.jobs/<job_id>.log et survit aux coupures de connexion et aux redemarrages du serveur ; suivre l’avancement avec get_workspace_job, arreter avec cancel_workspace_job. Aucun plafond interne de delai : timeout_seconds optionnel = seulement la borne que vous choisissez.',
      inputSchema: z.object({
        argv: z.array(z.string().min(1)).min(1).optional(),
        file: z.string().min(1).optional(),
        args: z.array(z.string()).optional(),
        timeout_seconds: z.number().int().min(1).optional()
      })
    }, async ({ argv, file, args, timeout_seconds: timeoutSeconds }) => safeTool('start_workspace_job', { file: file || argv?.[0] }, async () => {
      if (Boolean(argv) === Boolean(file)) throw new Error('Fournir exactement un des deux : argv (commande) ou file (script du workspace).');
      const { workspace, env } = await ensureExecWorkspace();
      let binary;
      let execArgs;
      let label;
      if (argv) {
        if (argv.some((a) => a.includes('\0'))) throw new Error('Argument invalide.');
        binary = argv[0];
        execArgs = argv.slice(1);
        label = argv.join(' ');
      } else {
        const target = await resolveScriptTarget(file);
        binary = target.binary;
        execArgs = [...target.prefix, ...(args || [])];
        label = `script ${file}`;
      }
      const job = await startJob({ workspace, binary, args: execArgs, label, timeoutSeconds, env });
      return result({
        ...jobSummary(job.record),
        log: `.jobs/${job.record.id}.log`,
        next: 'Suivre avec get_workspace_job (job_id), arreter avec cancel_workspace_job.'
      });
    }));

    server.registerTool('get_workspace_job', {
      description: 'Lit l’etat d’un job de fond du workspace (running/completed/failed/cancelled, code de sortie, pid) et la queue de son journal (.jobs/<job_id>.log). max_chars borne la queue retournee (defaut 60000, max 120000 pour rester sous la limite de resultat du client) ; le job lui-meme n’est jamais affecte.',
      inputSchema: z.object({
        job_id: z.string().min(1),
        max_chars: z.number().int().min(1).max(120000).optional()
      })
    }, async ({ job_id: jobId, max_chars: maxChars }) => safeTool('get_workspace_job', { job_id: jobId }, async () => {
      const workspace = getWorkspaceDir();
      const job = await getJob(workspace, jobId);
      if (!job) throw new Error(`Job introuvable : ${jobId} (aucun fichier .jobs/${jobId}.json dans le workspace).`);
      const tail = await readJobTail(workspace, jobId, maxChars || 60000);
      return result({
        ...jobSummary(job),
        log_bytes: tail.bytes,
        log_tail_truncated: tail.truncated,
        log_tail: tail.text
      });
    }));

    server.registerTool('list_workspace_jobs', {
      description: 'Liste les jobs de fond du workspace dedie (plus recents d’abord) : id, statut, pid, horaires et codes de sortie. Le journal complet de chacun reste dans .jobs/<job_id>.log.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(200).optional()
      })
    }, async ({ limit }) => safeTool('list_workspace_jobs', {}, async () => {
      const jobs = await listJobs(getWorkspaceDir(), limit || 50);
      return result({ jobs: jobs.map(jobSummary) });
    }));

    server.registerTool('cancel_workspace_job', {
      description: 'Arrete un job de fond du workspace en cours (SIGKILL sur son groupe de processus, enfants inclus) et le marque cancelled. Sans effet sur un job deja termine.',
      inputSchema: z.object({
        job_id: z.string().min(1)
      })
    }, async ({ job_id: jobId }) => safeTool('cancel_workspace_job', { job_id: jobId }, async () => {
      const job = await cancelJob(getWorkspaceDir(), jobId);
      if (!job) throw new Error(`Job introuvable : ${jobId}.`);
      return result({
        ...jobSummary(job),
        log: `.jobs/${job.id}.log`,
        note: job.status === 'running' ? 'Arret demande ; le statut passe a cancelled quand le processus se termine (relire avec get_workspace_job).' : undefined
      });
    }));
  }

  if (CHAT_APPROVAL_ENABLED) {
    server.registerTool('approve_pending_change', {
      description: 'Approuve et applique une demande en attente mise en file par request_file_change/request_file_removal : l’approbateur local revalide le chemin (racines autorisees, fichiers sensibles, liens), affiche le diff, sauvegarde l’ancienne version, applique (creation/ecriture ou retrait vers la sauvegarde), deplace la demande en processed et journalise. A appeler UNIQUEMENT apres que l’utilisateur a tape exactement la confirmation « APPLIQUER <id> » dans la conversation : la retransmettre telle quelle, ne jamais l’inventer ni la completer a sa place.',
      inputSchema: z.object({ id: z.string().min(1).max(64), confirmation: z.string().min(1).max(128) })
    }, async ({ id, confirmation }) => safeTool('approve_pending_change', { id }, async () => {
      if (CHAT_APPROVAL_SYSTEMD) throw new Error('Approbation par chat desactivee en mode systemd (l’approbateur y exige root) : utiliser le terminal (tcm approve / sudo nebula-mcp-approve).');
      if (confirmation !== `APPLIQUER ${id}`) throw new Error(`Confirmation invalide. Demander explicitement a l’utilisateur de taper exactement : APPLIQUER ${id}`);
      const output = await runFixed('/usr/bin/python3', [APPROVER_SCRIPT, 'approve', id], {
        timeout: 15000,
        env: {
          MCP_APPROVE_CONFIRMATION: confirmation,
          MCP_APPROVALS_DIR: approvalsDir,
          MCP_APPROVALS_AUDIT_LOG: path.join(path.dirname(approvalsDir), 'approvals.log'),
          ...(process.env.MCP_ALLOWED_PATHS_FILE ? { MCP_ALLOWED_PATHS_FILE: process.env.MCP_ALLOWED_PATHS_FILE } : {})
        }
      });
      return result(`Approbation appliquee et journalisee. ${output}`);
    }));

    server.registerTool('reject_pending_change', {
      description: 'Rejette une demande en attente : elle est deplacee en processed, aucun fichier n’est touche. A appeler apres accord explicite de l’utilisateur dans la conversation.',
      inputSchema: z.object({ id: z.string().min(1).max(64) })
    }, async ({ id }) => safeTool('reject_pending_change', { id }, async () => {
      if (CHAT_APPROVAL_SYSTEMD) throw new Error('Rejet par chat desactive en mode systemd : utiliser le terminal (tcm reject / sudo nebula-mcp-approve).');
      const output = await runFixed('/usr/bin/python3', [APPROVER_SCRIPT, 'reject', id], {
        timeout: 15000,
        env: {
          MCP_APPROVALS_DIR: approvalsDir,
          MCP_APPROVALS_AUDIT_LOG: path.join(path.dirname(approvalsDir), 'approvals.log'),
          ...(process.env.MCP_ALLOWED_PATHS_FILE ? { MCP_ALLOWED_PATHS_FILE: process.env.MCP_ALLOWED_PATHS_FILE } : {})
        }
      });
      return result(`Demande rejetee, aucun fichier modifie. ${output}`);
    }));
  }

  return server;
}
