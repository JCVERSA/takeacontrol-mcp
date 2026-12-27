import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { runFixed } from './commands.js';
import { auditCall } from './audit.js';
import { assertAllowedService, getAllowedRoots, resolveAllowedPath } from './security.js';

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

export function buildServer() {
  const server = new McpServer({ name: 'nebula-vps-mcp', version: '0.1.0' });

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
