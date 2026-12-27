// Dev local uniquement : en production systemd fournit les variables via
// EnvironmentFile, et dotenv n'écrase jamais une variable déjà définie.
import 'dotenv/config';
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { buildServer } from './tools.js';

const host = process.env.MCP_HOST || '127.0.0.1';
const port = Number(process.env.MCP_PORT || 8787);
const mcpPath = process.env.MCP_PATH || '/mcp';
const publicHost = (process.env.MCP_PUBLIC_HOST || '').trim().toLowerCase();
const apiKey = process.env.MCP_API_KEY || '';
const rateLimit = Number(process.env.MCP_RATE_LIMIT_PER_MINUTE || 120);

if (!publicHost || !/^[a-z0-9.-]+$/.test(publicHost)) {
  throw new Error('MCP_PUBLIC_HOST doit contenir le nom d’hote public exact, sans protocole.');
}
if (apiKey.length < 40 || apiKey === 'REPLACE_WITH_A_LONG_RANDOM_SECRET') {
  throw new Error('MCP_API_KEY doit etre un secret aleatoire d’au moins 40 caracteres.');
}
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('MCP_PORT invalide.');
if (!mcpPath.startsWith('/') || mcpPath.includes('..')) throw new Error('MCP_PATH invalide.');
if (!Number.isInteger(rateLimit) || rateLimit < 1) throw new Error('MCP_RATE_LIMIT_PER_MINUTE invalide.');

const expectedToken = Buffer.from(apiKey, 'utf8');
const requests = [];
const handler = createMcpHandler(buildServer);
const mcpHandler = toNodeHandler(handler, { maxRequestBodySize: 1024 * 1024 });

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function authorized(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7), 'utf8');
  return supplied.length === expectedToken.length && timingSafeEqual(supplied, expectedToken);
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function normalizeHost(value) {
  if (typeof value !== 'string') return '';
  const host = value.split(',')[0].trim().toLowerCase();
  if (host.startsWith('[')) { // IPv6 littéral : [::1]:8787 -> ::1
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(1, end);
  }
  return host.split(':')[0];
}

function forwardedHost(req) {
  const xfh = normalizeHost(req.headers['x-forwarded-host']);
  if (xfh) return xfh;
  const forwarded = req.headers.forwarded;
  if (typeof forwarded === 'string') {
    const match = forwarded.match(/host="?([^";,]+)"?/i);
    if (match) return normalizeHost(match[1]);
  }
  return '';
}

// Derrière un proxy (tunnel, proxy de port sandbox), l'en-tête Host reçu est
// souvent réécrit en adresse interne (ex. 127.0.0.1:8787 chez instabox) :
// on accepte donc aussi l'hôte transmis par X-Forwarded-Host/Forwarded et
// les hôtes loopback. La protection anti-rebinding des navigateurs reste
// assurée par le contrôle d'Origin ci-dessous, et l'accès exige toujours
// la clé Bearer (comparée en temps constant) : aucun affaiblissement là.
function hostOriginRefusal(req) {
  const hosts = [normalizeHost(req.headers.host), forwardedHost(req)];
  if (!hosts.includes(publicHost) && !hosts.some((h) => LOOPBACK_HOSTS.has(h))) return 'host';
  const origin = req.headers.origin;
  if (origin === undefined) return null;
  return new Set([`https://${publicHost}`, 'https://claude.ai', 'https://www.claude.ai', 'https://claude.com']).has(origin) ? null : 'origin';
}

// Diagnostic des refus (visible dans tcm logs / journal) : host, hôte
// transmis et origin reçus sont journalisés (tronqués, sans la clé ni
// l'en-tête Authorization, jamais de secret).
function logValue(value) {
  return String(value ?? '-').replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 120) || '-';
}

function logRefusal(req, reason) {
  console.error(`[refus] ${reason} host=${logValue(req.headers.host)} x-forwarded-host=${logValue(req.headers['x-forwarded-host'])} origin=${logValue(req.headers.origin)}`);
}

function withinRateLimit() {
  const now = Date.now();
  while (requests.length && requests[0] <= now - 60_000) requests.shift();
  if (requests.length >= rateLimit) return false;
  requests.push(now);
  return true;
}

const httpServer = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${publicHost}`);

  if (url.pathname === '/health' && req.method === 'GET') {
    return send(res, 200, { status: 'ok', service: 'nebula-vps-mcp' });
  }
  if (url.pathname !== mcpPath) return send(res, 404, { error: 'Not found' });
  const refusal = hostOriginRefusal(req);
  if (refusal) {
    logRefusal(req, refusal === 'host' ? `host refuse (attendu: ${publicHost})` : 'origin refusee');
    return send(res, 403, { error: 'Host or Origin refused' });
  }
  if (!authorized(req)) {
    logRefusal(req, 'authentification invalide ou absente');
    return send(res, 401, { error: 'Unauthorized' }, { 'www-authenticate': 'Bearer realm="Nebula VPS MCP"' });
  }
  if (!withinRateLimit()) {
    logRefusal(req, 'rate-limit depasse');
    return send(res, 429, { error: 'Rate limit exceeded' }, { 'retry-after': '60' });
  }

  void mcpHandler(req, res).catch((error) => {
    console.error('[mcp] request failed:', error instanceof Error ? error.message : 'unknown error');
    if (!res.headersSent) send(res, 500, { error: 'Internal server error' });
    else res.destroy();
  });
});

httpServer.requestTimeout = 30_000;
httpServer.headersTimeout = 15_000;
httpServer.keepAliveTimeout = 5_000;

httpServer.listen(port, host, () => {
  console.error(`[nebula-vps-mcp] listening on http://${host}:${port}${mcpPath}`);
  console.error(`[nebula-vps-mcp] public host: ${publicHost}`);
});

async function shutdown(signal) {
  console.error(`[nebula-vps-mcp] ${signal}: shutting down`);
  httpServer.closeIdleConnections?.();
  await new Promise((resolve) => httpServer.close(() => resolve()));
  await handler.close().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
