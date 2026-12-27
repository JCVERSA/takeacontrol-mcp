import fs from 'node:fs/promises';
import path from 'node:path';

// Journal d'audit local des appels MCP : une ligne JSON par appel.
// Volontairement sans secrets : ni contenu de fichiers, ni confirmation
// utilisateur, ni clé API — seuls outil, cible résumée, résultat et durée.
const DEFAULT_AUDIT_LOG_FILE = '/var/lib/nebula-vps-mcp/audit.log';

export function auditLogPath() {
  return process.env.MCP_AUDIT_LOG_FILE || DEFAULT_AUDIT_LOG_FILE;
}

function truncate(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

// Allowlist stricte : tout champ hors de cette liste est ignoré, même si
// l'appelant le fournit (content, user_confirmation, en-têtes, etc.).
export function summarizeTarget(target = {}) {
  const summary = {};
  if (typeof target.path === 'string') summary.path = truncate(target.path, 300);
  if (typeof target.service === 'string') summary.service = truncate(target.service, 128);
  if (typeof target.action === 'string') summary.action = truncate(target.action, 32);
  if (typeof target.diagnostic === 'string') summary.diagnostic = truncate(target.diagnostic, 32);
  if (typeof target.filter === 'string') summary.filter = truncate(target.filter, 100);
  if (typeof target.reason === 'string') summary.reason = truncate(target.reason, 200);
  if (Number.isInteger(target.lines)) summary.lines = target.lines;
  if (Number.isInteger(target.contentBytes)) summary.contentBytes = target.contentBytes;
  // Jobs de fond du workspace : identifiant et etat seulement, jamais de
  // commande ni de sortie (la commande peut contenir des arguments libres).
  if (typeof target.job_id === 'string') summary.job_id = truncate(target.job_id, 64);
  if (typeof target.status === 'string') summary.status = truncate(target.status, 32);
  if (Number.isInteger(target.code)) summary.code = target.code;
  return summary;
}

export async function writeAudit(entry) {
  try {
    const file = auditLogPath();
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }).catch(() => {});
    await fs.appendFile(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch (error) {
    // L'audit ne doit jamais faire échouer un appel d'outil.
    console.error('[audit] ecriture impossible:', error instanceof Error ? error.message : 'erreur inconnue');
  }
}

export async function auditCall({ tool, target = {}, error = null, durationMs }) {
  const entry = {
    time: new Date().toISOString(),
    tool,
    ...summarizeTarget(target),
    result: error ? 'error' : 'ok',
    durationMs,
  };
  if (error) entry.error = truncate(error, 300);
  await writeAudit(entry);
}
