// Dev local uniquement : en production systemd fournit les variables via
// EnvironmentFile, et dotenv n'écrase jamais une variable déjà définie.
import 'dotenv/config';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { buildServer } from './tools.js';
import { ensureWorkspaceDir, getWorkspaceDir, resolveWorkspacePath } from './security.js';
import { auditCall } from './audit.js';

const host = process.env.MCP_HOST || '127.0.0.1';
const port = Number(process.env.MCP_PORT || 8787);
const mcpPath = process.env.MCP_PATH || '/mcp';
const publicHost = (process.env.MCP_PUBLIC_HOST || '').trim().toLowerCase();
const apiKey = process.env.MCP_API_KEY || '';
const rateLimit = Number(process.env.MCP_RATE_LIMIT_PER_MINUTE || 120);
const workspaceUploadMaxRaw = Number(process.env.MCP_WORKSPACE_UPLOAD_MAX_BYTES || 52428800);
const WORKSPACE_UPLOAD_MAX_BYTES = Number.isInteger(workspaceUploadMaxRaw) && workspaceUploadMaxRaw > 0 ? workspaceUploadMaxRaw : 52428800;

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
try {
  await ensureWorkspaceDir();
} catch (error) {
  console.error(`[workspace] dossier dedie indisponible au demarrage : ${error.message}`);
}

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

// Page fichiers du workspace dedie (operateur uniquement, dans son
// navigateur) : la coquille HTML est publique, mais chaque appele API exige
// la cle Bearer (en-tete, jamais en query string) + les memes controles
// Host/Origin que le MCP. Telechargement/depot limites au workspace dedie.
const WORKSPACE_PAGE = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Workspace - Nebula MCP</title><style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;margin:2rem}input,button{margin:.25rem;padding:.4rem .6rem}table{border-collapse:collapse;margin-top:1rem}td,th{border-bottom:1px solid #333;padding:.35rem .6rem;text-align:left}#ws-path{color:#9cf}</style></head><body>
<header><h1>Workspace de l agent</h1><p id="ws-path"></p></header>
<section><label>Cle API <input id="key" type="password" autocomplete="current-password"></label> <button id="savekey">Enregistrer pour cet onglet</button> <span id="status"></span></section>
<section><div><button id="up">Dossier parent</button> <button id="reload">Actualiser</button></div>
<p><input id="files" type="file" multiple> <button id="upload">Deposer dans le dossier courant</button></p>
<table><thead><tr><th>Nom</th><th>Taille</th><th>Modifie</th><th></th></tr></thead><tbody id="rows"></tbody></table></section>
<script>
var current='.';
function key(){return sessionStorage.getItem('nebula_key')||document.getElementById('key').value;}
function headers(){return {Authorization:'Bearer '+key()};}
function setStatus(t){document.getElementById('status').textContent=t;}
function joinRel(base,name){return (base && base!=='.')? base+'/'+name : name;}
async function list(rel){
  current=rel;
  const r=await fetch('/workspace/api/list?path='+encodeURIComponent(rel),{headers:headers()});
  if(!r.ok){setStatus('Erreur '+r.status+' '+(await r.text()));return;}
  const data=await r.json();
  document.getElementById('ws-path').textContent=data.workspace+' — dossier : '+(rel||'.');
  const tbody=document.getElementById('rows'); tbody.textContent='';
  data.entries.forEach(function(e){
    const tr=document.createElement('tr');
    const tdName=document.createElement('td');
    const btn=document.createElement('button'); btn.textContent=e.name;
    if(e.type==='directory'){btn.onclick=function(){list(joinRel(rel,e.name));};}else{btn.disabled=true;}
    tdName.appendChild(btn);
    const tdSize=document.createElement('td'); tdSize.textContent=(e.size==null?'-':e.size);
    const tdMod=document.createElement('td'); tdMod.textContent=e.modified||'';
    const tdAct=document.createElement('td');
    if(e.type==='file'){const dl=document.createElement('button'); dl.textContent='Telecharger'; dl.onclick=function(){download(joinRel(rel,e.name),e.name);}; tdAct.appendChild(dl);}
    tr.append(tdName,tdSize,tdMod,tdAct); tbody.appendChild(tr);
  });
  setStatus('');
}
async function download(rel,name){
  const r=await fetch('/workspace/api/download?path='+encodeURIComponent(rel),{headers:headers()});
  if(!r.ok){setStatus('Telechargement refuse ('+r.status+')');return;}
  const blob=await r.blob(); const url=URL.createObjectURL(blob);
  const a=document.createElement('a'); a.href=url; a.download=name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function(){URL.revokeObjectURL(url);},5000);
}
document.getElementById('savekey').onclick=function(){sessionStorage.setItem('nebula_key',document.getElementById('key').value); setStatus('Cle enregistree pour cet onglet.'); list(current);};
document.getElementById('reload').onclick=function(){list(current);};
document.getElementById('up').onclick=function(){if(current && current!=='.'){const p=current.split('/').filter(Boolean); p.pop(); list(p.join('/')||'.');}};
document.getElementById('upload').onclick=async function(){
  const input=document.getElementById('files');
  if(!input.files.length){setStatus('Choisis au moins un fichier.');return;}
  const count=input.files.length;
  for(const f of input.files){
    const target=joinRel(current,f.name);
    const r=await fetch('/workspace/api/upload?path='+encodeURIComponent(target),{method:'PUT',headers:Object.assign(headers(),{'content-type':'application/octet-stream'}),body:f});
    if(!r.ok){setStatus('Echec depot '+f.name+' ('+r.status+') '+(await r.text())); return;}
  }
  setStatus(count+' fichier(s) deposes.'); input.value=''; list(current);
};
var saved=sessionStorage.getItem('nebula_key'); if(saved) document.getElementById('key').value=saved;
list('.');
</script></body></html>`;

async function handleWorkspaceApi(req, res, url) {
  const refusal = hostOriginRefusal(req);
  if (refusal) {
    logRefusal(req, refusal === 'host' ? `host refuse (attendu: ${publicHost})` : 'origin refusee');
    return send(res, 403, { error: 'Host or Origin refused' });
  }
  if (!authorized(req)) {
    logRefusal(req, 'authentification invalide ou absente (workspace)');
    return send(res, 401, { error: 'Unauthorized' }, { 'www-authenticate': 'Bearer realm="Nebula VPS MCP"' });
  }
  if (!withinRateLimit()) {
    logRefusal(req, 'rate-limit depasse (workspace)');
    return send(res, 429, { error: 'Rate limit exceeded' }, { 'retry-after': '60' });
  }
  const startedAt = Date.now();
  try {
    const base = await ensureWorkspaceDir();
    if (url.pathname === '/workspace/api/list' && req.method === 'GET') {
      const rel = url.searchParams.get('path') || '.';
      const resolved = await resolveWorkspacePath(rel, { mustExist: true, allowSensitive: true });
      const stat = await fs.stat(resolved);
      if (!stat.isDirectory()) return send(res, 400, { error: 'Pas un dossier.' });
      const dirents = await fs.readdir(resolved, { withFileTypes: true });
      const entries = [];
      for (const entry of dirents) {
        const full = path.join(resolved, entry.name);
        const lst = await fs.lstat(full).catch(() => null);
        if (!lst) continue;
        entries.push({
          name: entry.name,
          type: lst.isSymbolicLink() ? 'link' : (entry.isDirectory() ? 'directory' : 'file'),
          size: lst.isFile() ? lst.size : undefined,
          modified: lst.mtime.toISOString()
        });
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      return send(res, 200, { workspace: base, path: rel, entries });
    }
    if (url.pathname === '/workspace/api/download' && req.method === 'GET') {
      const rel = url.searchParams.get('path');
      if (!rel) return send(res, 400, { error: 'Parametre path requis.' });
      const resolved = await resolveWorkspacePath(rel, { mustExist: true, allowSensitive: true });
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) return send(res, 400, { error: 'Pas un fichier.' });
      await auditCall({ tool: 'workspace_download', target: { path: rel }, durationMs: Date.now() - startedAt });
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': stat.size,
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(resolved))}`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store'
      });
      createReadStream(resolved).pipe(res);
      return;
    }
    if (url.pathname === '/workspace/api/upload' && req.method === 'PUT') {
      const rel = url.searchParams.get('path');
      if (!rel || rel.endsWith('/')) return send(res, 400, { error: 'Parametre path requis (fichier relatif au workspace).' });
      const resolved = await resolveWorkspacePath(rel, { mustExist: false, allowSensitive: true });
      const existing = await fs.lstat(resolved).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
      if (existing?.isDirectory()) return send(res, 400, { error: 'La cible est un dossier.' });
      let total = 0;
      let tooLarge = false;
      const chunks = [];
      for await (const chunk of req) {
        total += chunk.length;
        if (total > WORKSPACE_UPLOAD_MAX_BYTES) {
          tooLarge = true;
          chunks.length = 0;
        } else if (!tooLarge) {
          chunks.push(chunk);
        }
      }
      if (tooLarge) return send(res, 413, { error: `Fichier trop volumineux (max ${WORKSPACE_UPLOAD_MAX_BYTES} octets).` });
      await fs.mkdir(path.dirname(resolved), { recursive: true });
      const temp = path.join(path.dirname(resolved), `.upload-${randomUUID()}`);
      await fs.writeFile(temp, Buffer.concat(chunks), { mode: 0o644 });
      await fs.rename(temp, resolved);
      await auditCall({ tool: 'workspace_upload', target: { path: rel, bytes: total }, durationMs: Date.now() - startedAt });
      return send(res, 200, { path: rel, bytes: total });
    }
    return send(res, 404, { error: 'Route workspace inconnue.' });
  } catch (error) {
    if (!res.headersSent) return send(res, 400, { error: error.message });
    return undefined;
  }
}

const httpServer = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${publicHost}`);

  if (url.pathname === '/health' && req.method === 'GET') {
    return send(res, 200, { status: 'ok', service: 'nebula-vps-mcp' });
  }
  if (url.pathname === '/workspace' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(WORKSPACE_PAGE);
    return;
  }
  if (url.pathname.startsWith('/workspace/api/')) {
    void handleWorkspaceApi(req, res, url);
    return;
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

  // Apres authentification seulement : un appel MCP peut durer longtemps
  // (execution workspace sans plafond de delai) — ne pas laisser le timeout
  // socket de la requete (requestTimeout) tuer la connexion pendant que
  // l'outil tourne. Les protections pre-auth (headersTimeout) restent.
  req.setTimeout(0);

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
