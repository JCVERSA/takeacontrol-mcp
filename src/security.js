import fs from 'node:fs/promises';
import path from 'node:path';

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
