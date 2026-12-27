import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BLOCKED_NAMES = new Set([
  '.env', '.env.local', '.env.production', '.npmrc', '.pypirc',
  'id_rsa', 'id_ed25519', 'authorized_keys', 'known_hosts',
  'credentials.json', 'service-account.json'
]);
const BLOCKED_SUFFIXES = ['.pem', '.key', '.p12', '.pfx'];
// Segments de chemin exacts (parité avec validate_target dans scripts/nebula-mcp-approve).
const BLOCKED_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', 'secrets']);

export function isInside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

// Fichiers d'environnement : `.env`, `.env.*` (staging, production, example…),
// `*.env` et `.envrc` (direnv). Doit rester en parité avec scripts/nebula-mcp-approve.
function isEnvFile(base) {
  return base === '.envrc' || base.startsWith('.env.') || base.endsWith('.env');
}

function hasBlockedSegment(normalized) {
  const parts = normalized.split('/').filter(Boolean);
  if (parts.some((part) => BLOCKED_SEGMENTS.has(part))) return true;
  // Séquence `.config/gcloud` (credentials GCP), parité avec le helper Python.
  return parts.some((part, i) => part === '.config' && parts[i + 1] === 'gcloud');
}

export function isSensitivePath(candidate) {
  const normalized = candidate.replaceAll('\\', '/').toLowerCase();
  const base = path.basename(normalized);
  return BLOCKED_NAMES.has(base) || isEnvFile(base) || BLOCKED_SUFFIXES.some((suffix) => base.endsWith(suffix)) ||
    hasBlockedSegment(normalized);
}

// Dossier dedie de l'agent, hors du depot : c'est son workspace de travail
// (fichiers + executions eventuelles), separe du clone du serveur.
// Defaut systemd : /var/lib/nebula-vps-mcp/workspace (a cote de l'etat).
// Defaut superviseur/clone : <parent du depot>/claude-workspace, pour ne
// jamais salir le clone Git. MCP_WORKSPACE_DIR prime dans les deux cas.
export function getWorkspaceDir() {
  const fromEnv = process.env.MCP_WORKSPACE_DIR;
  if (fromEnv) return path.resolve(fromEnv);
  const approvals = process.env.MCP_APPROVALS_DIR || '';
  if (approvals.startsWith('/var/lib/nebula-vps-mcp')) return '/var/lib/nebula-vps-mcp/workspace';
  const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  return path.join(path.dirname(repoRoot), 'claude-workspace');
}

export async function ensureWorkspaceDir() {
  const dir = getWorkspaceDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// Resout un chemin RELATIF au workspace dedie, sans jamais en sortir :
// traversee lexicale rejetee, ancetre reel le plus proche verifie (aucun
// composant existant ne peut etre un lien sortant du workspace).
export async function resolveWorkspacePath(input, { mustExist = true, allowSensitive = false } = {}) {
  if (typeof input !== 'string' || input.includes('\0')) throw new Error('Chemin invalide.');
  const base = await ensureWorkspaceDir();
  const realBase = await fs.realpath(base);
  const requested = input.trim() === '' ? '.' : input;
  const candidate = path.isAbsolute(requested) ? path.resolve(requested) : path.resolve(base, requested);
  if (!isInside(base, candidate)) throw new Error('Chemin hors du workspace dedie.');
  if (!allowSensitive && isSensitivePath(candidate)) throw new Error('Acces refuse : fichier ou chemin sensible.');

  let ancestor = candidate;
  const suffix = [];
  let realAncestor = null;
  while (realAncestor === null) {
    try {
      realAncestor = await fs.realpath(ancestor);
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Chemin inaccessible.');
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw new Error('Chemin introuvable.');
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
  if (!isInside(realBase, realAncestor)) {
    throw new Error('Le chemin reel sort du workspace dedie (lien symbolique refuse).');
  }
  if (mustExist && suffix.length > 0) throw new Error('Chemin introuvable dans le workspace.');
  const resolved = suffix.length ? path.join(realAncestor, ...suffix) : realAncestor;
  if (!allowSensitive && isSensitivePath(resolved)) throw new Error('Acces refuse : fichier ou chemin sensible.');
  return resolved;
}

export async function getAllowedRoots() {
  const file = process.env.MCP_ALLOWED_PATHS_FILE || '/etc/nebula-vps-mcp/allowed-paths';
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    throw new Error(`Fichier des racines autorisees introuvable : ${file}`);
  }
  const roots = [];
  for (const line of raw.split(/\r?\n/)) {
    const value = line.trim();
    if (!value || value.startsWith('#')) continue;
    const resolved = path.resolve(value);
    try {
      const real = await fs.realpath(resolved);
      const stat = await fs.stat(real);
      if (stat.isDirectory()) roots.push(real);
    } catch {
      // Une racine absente est ignoree, sans interrompre les autres.
    }
  }
  try {
    const workspaceReal = await fs.realpath(getWorkspaceDir());
    if ((await fs.stat(workspaceReal)).isDirectory()) roots.push(workspaceReal);
  } catch {
    // Workspace pas encore cree : ignore, les racines du fichier suffisent.
  }
  if (roots.length === 0) throw new Error('Aucune racine de fichiers valide n’est configuree.');
  return [...new Set(roots)];
}

export async function resolveAllowedPath(input, { mustExist = true, allowSensitive = false } = {}) {
  if (typeof input !== 'string' || input.trim() === '' || input.includes('\0')) {
    throw new Error('Chemin invalide.');
  }
  const candidate = path.resolve(input);
  const roots = await getAllowedRoots();
  const lexicalRoot = roots.find((root) => isInside(root, candidate));
  if (!lexicalRoot) throw new Error('Chemin hors des repertoires autorises.');
  if (!allowSensitive && isSensitivePath(candidate)) throw new Error('Acces refuse : fichier ou chemin sensible.');

  let realCandidate;
  try {
    realCandidate = await fs.realpath(candidate);
  } catch (error) {
    if (mustExist || error.code !== 'ENOENT') throw new Error('Chemin introuvable ou inaccessible.');
    const parent = path.dirname(candidate);
    const realParent = await fs.realpath(parent).catch(() => null);
    if (!realParent || !isInside(lexicalRoot, realParent)) {
      throw new Error('Le dossier parent doit exister dans une racine autorisee.');
    }
    realCandidate = path.join(realParent, path.basename(candidate));
  }

  const realRoot = roots.find((root) => isInside(root, realCandidate));
  if (!realRoot) throw new Error('Le chemin reel sort des repertoires autorises (lien symbolique refuse).');
  if (!allowSensitive && isSensitivePath(realCandidate)) throw new Error('Acces refuse : fichier ou chemin sensible.');
  return realCandidate;
}

export async function readAllowedServices() {
  const file = process.env.MCP_ALLOWED_SERVICES_FILE || '/etc/nebula-vps-mcp/services.allow';
  const raw = await fs.readFile(file, 'utf8');
  return [...new Set(raw.split(/\r?\n/).map((line) => line.trim()).filter((line) =>
    line && !line.startsWith('#') && /^[A-Za-z0-9_.@:-]{1,128}$/.test(line)
  ))];
}

export async function assertAllowedService(service) {
  if (typeof service !== 'string' || !/^[A-Za-z0-9_.@:-]{1,128}$/.test(service)) {
    throw new Error('Nom de service invalide.');
  }
  const allowed = await readAllowedServices();
  if (!allowed.includes(service)) throw new Error(`Service non autorise : ${service}.`);
  return service;
}
