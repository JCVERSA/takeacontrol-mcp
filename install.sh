#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="/opt/nebula-vps-mcp"
ETC_DIR="/etc/nebula-vps-mcp"
STATE_DIR="/var/lib/nebula-vps-mcp"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Lance ce script avec sudo : sudo ./install.sh" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Node.js 22+ et npm sont requis. Installe Node.js 22, puis relance ce script." >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if (( NODE_MAJOR < 22 )); then
  echo "Version Node.js detectee : $(node --version). Il faut Node.js 22 ou plus." >&2
  exit 1
fi
if ! command -v cloudflared >/dev/null 2>&1; then
  echo "Attention : cloudflared n'a pas ete detecte. Le MCP peut fonctionner localement, mais le tunnel devra etre installe." >&2
fi

# Hôte public : configuration existante prioritaire, puis TCM_PUBLIC_HOST,
# sinon prompt interactif (permet l'installation one-line non interactive).
PUBLIC_HOST=""
if [[ -f "$ETC_DIR/.env" ]]; then
  PUBLIC_HOST="$(sed -n 's/^MCP_PUBLIC_HOST=//p' "$ETC_DIR/.env" | tail -n 1)"
fi
if [[ -z "$PUBLIC_HOST" && -n "${TCM_PUBLIC_HOST:-}" ]]; then
  PUBLIC_HOST="$TCM_PUBLIC_HOST"
fi
if [[ -z "$PUBLIC_HOST" ]]; then
  read -r -p "Nom d'hote public (ex. mcp.ton-domaine.com) : " PUBLIC_HOST
fi
PUBLIC_HOST="$(printf '%s' "$PUBLIC_HOST" | tr '[:upper:]' '[:lower:]' | xargs)"
if [[ ! "$PUBLIC_HOST" =~ ^[a-z0-9.-]+$ ]]; then
  echo "Nom d'hote invalide." >&2
  exit 1
fi

if ! id nebula-mcp >/dev/null 2>&1; then
  useradd --system --home-dir "$STATE_DIR" --create-home --shell /usr/sbin/nologin nebula-mcp
fi
if getent group systemd-journal >/dev/null 2>&1; then usermod -aG systemd-journal nebula-mcp; fi
if getent group adm >/dev/null 2>&1; then usermod -aG adm nebula-mcp; fi

install -d -o root -g nebula-mcp -m 0750 "$APP_DIR" "$ETC_DIR"
install -d -o nebula-mcp -g nebula-mcp -m 0700 "$STATE_DIR" "$STATE_DIR/approvals" "$STATE_DIR/workspace"
if [[ ! -f "$STATE_DIR/audit.log" ]]; then
  install -o nebula-mcp -g nebula-mcp -m 0600 /dev/null "$STATE_DIR/audit.log"
fi
install -d -o root -g root -m 0700 "$STATE_DIR/backups" "$STATE_DIR/approvals/processed"

# Copier les sources sans ecraser la configuration locale existante.
cp -a "$ROOT_DIR/package.json" "$ROOT_DIR/package-lock.json" "$ROOT_DIR/src" "$APP_DIR/"
chown -R root:nebula-mcp "$APP_DIR"
find "$APP_DIR" -type d -exec chmod 0750 {} \;
find "$APP_DIR" -type f -exec chmod 0640 {} \;

if [[ ! -f "$ETC_DIR/allowed-paths" ]]; then
  install -o root -g nebula-mcp -m 0640 "$ROOT_DIR/config/allowed-paths.example" "$ETC_DIR/allowed-paths"
fi
# Workspace dedie de l'agent (hors depot) : racine autorisee en plus des exemples.
grep -qxF "$STATE_DIR/workspace" "$ETC_DIR/allowed-paths" 2>/dev/null || echo "$STATE_DIR/workspace" >> "$ETC_DIR/allowed-paths"
if [[ ! -f "$ETC_DIR/services.allow" ]]; then
  install -o root -g root -m 0644 "$ROOT_DIR/config/services.allow.example" "$ETC_DIR/services.allow"
fi
if [[ ! -f "$ETC_DIR/.env" ]]; then
  API_KEY="$(openssl rand -hex 32)"
  sed \
    -e "s/^MCP_PUBLIC_HOST=.*/MCP_PUBLIC_HOST=$PUBLIC_HOST/" \
    -e "s/^MCP_API_KEY=.*/MCP_API_KEY=$API_KEY/" \
    "$ROOT_DIR/.env.example" > "$ETC_DIR/.env"
  chown root:nebula-mcp "$ETC_DIR/.env"
  chmod 0640 "$ETC_DIR/.env"
  echo
  echo "CLE API MCP GENEREE (copie-la et conserve-la en lieu sur) :"
  echo "$API_KEY"
  echo
else
  echo "Configuration existante conservee : $ETC_DIR/.env"
  echo "Verifier MCP_PUBLIC_HOST et MCP_API_KEY dans ce fichier."
fi

cd "$APP_DIR"
npm ci --omit=dev --no-audit --no-fund --ignore-scripts

install -o root -g root -m 0755 "$ROOT_DIR/scripts/nebula-mcp-systemctl" /usr/local/sbin/nebula-mcp-systemctl
install -o root -g root -m 0755 "$ROOT_DIR/scripts/nebula-mcp-docker" /usr/local/sbin/nebula-mcp-docker
install -o root -g root -m 0755 "$ROOT_DIR/scripts/nebula-mcp-approve" /usr/local/bin/nebula-mcp-approve
printf '%s\n' 'nebula-mcp ALL=(root) NOPASSWD: /usr/local/sbin/nebula-mcp-systemctl, /usr/local/sbin/nebula-mcp-docker' > /etc/sudoers.d/nebula-vps-mcp
chmod 0440 /etc/sudoers.d/nebula-vps-mcp
visudo -cf /etc/sudoers.d/nebula-vps-mcp >/dev/null

install -o root -g root -m 0644 "$ROOT_DIR/systemd/nebula-vps-mcp.service" /etc/systemd/system/nebula-vps-mcp.service
systemctl daemon-reload
systemctl enable --now nebula-vps-mcp.service

cat <<SUMMARY

Nebula VPS MCP installe.
Service : systemctl status nebula-vps-mcp
Logs    : journalctl -u nebula-vps-mcp -n 100 --no-pager
Health  : curl http://127.0.0.1:8787/health
MCP     : https://$PUBLIC_HOST/mcp
Cle     : sudo grep '^MCP_API_KEY=' $ETC_DIR/.env

Etapes restantes :
1. Verifier les racines dans $ETC_DIR/allowed-paths.
2. Ajouter les vrais noms d'unites autorisees dans $ETC_DIR/services.allow.
3. Publier $PUBLIC_HOST -> http://127.0.0.1:8787 dans ton tunnel Cloudflare.
4. Redemarrer : systemctl restart nebula-vps-mcp.
SUMMARY
