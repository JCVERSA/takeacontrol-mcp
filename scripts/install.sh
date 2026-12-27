#!/bin/sh
# ============================================================================
#  TCM (takeacontrol-mcp) — Installation en une ligne, VPS et conteneur
#
#  Usage (depuis n'importe quel VPS/conteneur Linux) :
#    curl -fsSL "https://raw.githubusercontent.com/JCVERSA/takeacontrol-mcp/arena/65178950-takeacontrol-mcp/scripts/install.sh" | sh
#
#  Ou en interactif (recommandé — permet l'assistant .env à la fin) :
#    sh -c "$(curl -fsSL https://raw.githubusercontent.com/JCVERSA/takeacontrol-mcp/arena/65178950-takeacontrol-mcp/scripts/install.sh)"
#
#  Options (variables d'environnement ou arguments) :
#    TCM_BRANCH=main            — autre branche (défaut: arena/65178950-takeacontrol-mcp)
#    TCM_INSTALL_DIR=/chemin    — dossier d'installation (défaut /root/takeacontrol-mcp ou ~/takeacontrol-mcp)
#    TCM_PUBLIC_HOST=host       — hôte public (mode systemd non interactif)
#    --dir /chemin              — équivaut à TCM_INSTALL_DIR
#    --skip-build               — saute npm ci (tests/CI uniquement)
#
#  Le script détecte l'environnement :
#   - systemd présent (root)  : délègue à l'installateur systemd du dépôt
#                               (service nebula-vps-mcp, /opt + /etc + /var/lib)
#   - conteneur/sandbox       : mode superviseur dans le clone (.env local,
#                               données dans ./data, watchdog cron)
#  Dans les deux cas, la commande `tcm` est disponible partout.
#  Idempotent : le relancer met à jour l'installation (fast-forward Git).
# ============================================================================
set -eu

REPO_URL="https://github.com/JCVERSA/takeacontrol-mcp"
BRANCH="${TCM_BRANCH:-arena/65178950-takeacontrol-mcp}"

export LC_ALL=C.UTF-8 LANG=C.UTF-8

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) [ $# -ge 2 ] || { printf 'ERREUR: --dir nécessite un chemin\n' >&2; exit 1; }
           TCM_INSTALL_DIR="$2"; shift 2 ;;
    --skip-build) TCM_SKIP_BUILD=1; shift ;;
    --help|-h)
      sed -n '2,27p' "$0" 2>/dev/null || echo "Voir https://github.com/JCVERSA/takeacontrol-mcp"
      exit 0 ;;
    *) printf 'Option inconnue: %s (essaie --help)\n' "$1" >&2; exit 1 ;;
  esac
done

step() { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }
ok()   { printf '\033[1;32mOK\033[0m %s\n' "$1"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$1"; }
fail() { printf '\033[1;31mERREUR:\033[0m %s\n' "$1" >&2; exit 1; }
info() { printf '\033[1;36mℹ\033[0m %s\n' "$1"; }
have_tty() {
  if [ -t 0 ] || [ -t 1 ]; then return 0; fi
  ( : < /dev/tty ) 2>/dev/null
}
ask_yes_no() {
  have_tty || return 1
  printf '%s [y/N] ' "$1" > /dev/tty
  IFS= read -r answer < /dev/tty || return 1
  case "$answer" in [Yy]|[Yy][Ee][Ss]) return 0 ;; *) return 1 ;; esac
}

APT=""; APT_UPDATED=0
apt_install() {
  [ -n "$APT" ] || return 1
  if [ "$APT_UPDATED" -eq 0 ]; then
    DEBIAN_FRONTEND=noninteractive $APT update -qq >/dev/null 2>&1 \
      || warn "apt update a échoué — on tente l'installation quand même."
    APT_UPDATED=1
  fi
  DEBIAN_FRONTEND=noninteractive $APT install -y -qq "$@" >/dev/null 2>&1 && return 0
  warn "Installation silencieuse de '$*' échouée — retry en mode détaillé…"
  DEBIAN_FRONTEND=noninteractive $APT install -y "$@" || return 1
}

# ---------------------------------------------------------------------------
step "1/7 · Vérifications de base"
# ---------------------------------------------------------------------------
[ "$(uname -s)" = "Linux" ] || fail "Ce script cible Linux (détecté: $(uname -s))."
case "$(uname -m)" in
  x86_64|aarch64|arm64) ok "Architecture: $(uname -m)" ;;
  *) warn "Architecture non testée: $(uname -m) — on continue, sans garantie." ;;
esac

if [ "$(id -u)" -eq 0 ]; then
  INSTALL_DIR="${TCM_INSTALL_DIR:-/root/takeacontrol-mcp}"
  BIN_DIR="/usr/local/bin"
else
  INSTALL_DIR="${TCM_INSTALL_DIR:-$HOME/takeacontrol-mcp}"
  BIN_DIR="$HOME/.local/bin"
  warn "Mode non-root: installation dans ${INSTALL_DIR} et ${BIN_DIR} (mode superviseur/conteneur)."
fi
printf '    Dossier cible : %s\n    Commande      : %s/tcm\n    Branche       : %s\n' "$INSTALL_DIR" "$BIN_DIR" "$BRANCH"

# Espace disque sur le plus proche ancêtre existant (le dépôt est petit).
df_target="$INSTALL_DIR"
while [ ! -d "$df_target" ] && [ "$df_target" != "/" ]; do df_target=$(dirname "$df_target"); done
avail_mb="$(df -Pm "$df_target" 2>/dev/null | awk 'NR==2{print $4}')"
case "$avail_mb" in
  ''|*[!0-9]*) ;;
  *) [ "$avail_mb" -ge 256 ] || fail "Espace disque insuffisant (${avail_mb} Mo libres — il faut ~256 Mo)."
     [ "$avail_mb" -ge 1024 ] || warn "Espace disque juste (${avail_mb} Mo libres — ~1 Go recommandé)." ;;
esac

command -v curl >/dev/null 2>&1 || fail "curl est introuvable — installe-le d'abord (apt install curl)."
command -v apt-get >/dev/null 2>&1 && APT="apt-get"
if ! command -v git >/dev/null 2>&1; then
  [ -n "$APT" ] || fail "git est introuvable et apt-get absent — installe git manuellement."
  [ "$(id -u)" -eq 0 ] || fail "git est introuvable — passe en root (apt install git) puis relance ce script."
  step "· Installation de git"
  apt_install git || fail "Installation de git impossible (voir le log apt ci-dessus)."
fi
ok "git $(git --version 2>/dev/null | awk '{print $3}')"

# Avertissement mémoire conteneur (le serveur est petit, mais npm aussi compte).
mem_limit=""
if [ -r /sys/fs/cgroup/memory.max ]; then
  mem_limit=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || true)
  [ "$mem_limit" = "max" ] && mem_limit=""
elif [ -r /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then
  mem_limit=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || true)
fi
case "$mem_limit" in
  ''|*[!0-9]*) ;;
  *) if [ "$mem_limit" -lt 1152921504606846976 ] && [ "$mem_limit" -lt 536870912 ]; then
       warn "Limite mémoire conteneur basse ($((mem_limit / 1048576)) Mio) — le heap de npm/Node sera plafonné par tcm."
     fi ;;
esac

# ---------------------------------------------------------------------------
step "2/7 · Node.js (>= 22)"
# ---------------------------------------------------------------------------
NODE_MAJOR=0
command -v node >/dev/null 2>&1 && NODE_MAJOR="$(node -v 2>/dev/null | tr -d 'v' | cut -d. -f1)"
case "$NODE_MAJOR" in ''|*[!0-9]*) NODE_MAJOR=0 ;; esac
if [ "$NODE_MAJOR" -lt 22 ]; then
  if [ -n "$APT" ] && [ "$(id -u)" -eq 0 ]; then
    warn "Node.js absent ou trop ancien (${NODE_MAJOR}) — installation via NodeSource 22.x…"
    setup_file="$(mktemp)"
    curl -fsSL https://deb.nodesource.com/setup_22.x -o "$setup_file" || fail "Échec du téléchargement du setup NodeSource."
    bash "$setup_file" >/dev/null || fail "Échec du setup NodeSource."
    rm -f "$setup_file"
    apt_install nodejs || fail "Installation de nodejs impossible."
    NODE_MAJOR="$(node -v 2>/dev/null | tr -d 'v' | cut -d. -f1)"
  else
    fail "Node.js >= 22 requis (root+apt indisponibles pour l'auto-install). Installe-le (https://nodejs.org) puis relance."
  fi
fi
[ "$NODE_MAJOR" -ge 22 ] || fail "Node.js ${NODE_MAJOR} détecté — il faut >= 22."
ok "node $(node -v) / npm $(npm -v)"

# ---------------------------------------------------------------------------
step "3/7 · Récupération du dépôt (${BRANCH})"
# ---------------------------------------------------------------------------
LOCK_DIR="${INSTALL_DIR}/.tcm-installer.lock"
LOCK_HELD=0
cleanup_lock() {
  if [ "$LOCK_HELD" = "1" ]; then rmdir "$LOCK_DIR" 2>/dev/null || true; LOCK_HELD=0; fi
}
trap cleanup_lock EXIT HUP INT TERM
acquire_lock() {
  if [ -e "$LOCK_DIR" ] || [ -L "$LOCK_DIR" ]; then
    fail "Une installation est en cours ou un verrou doit être inspecté (${LOCK_DIR})."
  fi
  mkdir "$LOCK_DIR" 2>/dev/null || fail "Impossible de poser le verrou d'installation."
  LOCK_HELD=1
}

if [ -d "${INSTALL_DIR}/.git" ]; then
  acquire_lock
  ORIGIN="$(git -C "$INSTALL_DIR" remote get-url origin 2>/dev/null || true)"
  case "$ORIGIN" in
    *JCVERSA/takeacontrol-mcp*|*JCVERSA/takeacontrol-mcp.git) ;;
    *) fail "Le dépôt existant dans ${INSTALL_DIR} ne correspond pas à ${REPO_URL} (${ORIGIN}) — aucun fichier modifié." ;;
  esac
  DIRTY="$(git -C "$INSTALL_DIR" status --porcelain --untracked-files=normal)"
  [ -z "$DIRTY" ] || fail "Le clone existant contient des changements locaux — préserve-les puis relance."
  info_msg="Mise à jour fast-forward du clone existant…"
  printf '    %s\n' "$info_msg"
  git -C "$INSTALL_DIR" fetch origin "$BRANCH" || fail "git fetch impossible."
  CUR_BRANCH="$(git -C "$INSTALL_DIR" rev-parse --abbrev-ref HEAD)"
  if [ "$CUR_BRANCH" != "$BRANCH" ]; then
    git -C "$INSTALL_DIR" checkout "$BRANCH" >/dev/null 2>&1 \
      || git -C "$INSTALL_DIR" checkout -b "$BRANCH" FETCH_HEAD >/dev/null 2>&1 \
      || fail "Basculement sur la branche ${BRANCH} impossible."
  fi
  git -C "$INSTALL_DIR" merge --ff-only FETCH_HEAD >/dev/null || fail "Merge fast-forward impossible — traite la divergence manuellement."
elif [ -d "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]; then
  fail "${INSTALL_DIR} existe et n'est pas un clone Git de takeacontrol-mcp — choisis --dir."
else
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR" || fail "Le clonage a échoué."
  acquire_lock
fi
ok "Dépôt prêt dans ${INSTALL_DIR}"
[ -f "${INSTALL_DIR}/package.json" ] || fail "package.json absent du clone — installation incomplète."
[ -f "${INSTALL_DIR}/manage.sh" ] || fail "manage.sh absent du clone — installation incomplète."
chmod 755 "${INSTALL_DIR}/manage.sh" "${INSTALL_DIR}/install.sh" "${INSTALL_DIR}/scripts/install.sh" 2>/dev/null || true

# ---------------------------------------------------------------------------
step "4/7 · Dépendances (npm ci, heap plafonnée)"
# ---------------------------------------------------------------------------
npm_heap_mb() {
  local v=""
  if [ -r /sys/fs/cgroup/memory.max ]; then
    v=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || true); [ "$v" = "max" ] && v=""
  elif [ -r /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then
    v=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || true)
  fi
  case "$v" in ''|*[!0-9]*) echo 512; return 0 ;; esac
  if [ "$v" -ge 1152921504606846976 ]; then echo 512; return 0; fi
  v=$(( v / 1048576 / 2 ))
  [ "$v" -lt 128 ] && v=128; [ "$v" -gt 512 ] && v=512
  echo "$v"
}
NPM_DONE=0
if [ "${TCM_SKIP_BUILD:-0}" = "1" ]; then
  warn "npm ci sauté (--skip-build)."
else
  ( cd "$INSTALL_DIR" && MALLOC_ARENA_MAX=2 NODE_OPTIONS="--max-old-space-size=$(npm_heap_mb)" \
      npm ci --ignore-scripts --no-audit --no-fund >/dev/null 2>&1 ) \
    || ( cd "$INSTALL_DIR" && MALLOC_ARENA_MAX=2 NODE_OPTIONS="--max-old-space-size=$(npm_heap_mb)" \
         npm ci --ignore-scripts --no-audit --no-fund ) \
    || fail "npm ci a échoué (voir le log ci-dessus)."
  NPM_DONE=1
  ok "Dépendances installées."
fi

# ---------------------------------------------------------------------------
step "5/7 · Commande tcm"
# ---------------------------------------------------------------------------
mkdir -p "$BIN_DIR"
ln -sf "${INSTALL_DIR}/manage.sh" "${BIN_DIR}/tcm" || fail "Lien ${BIN_DIR}/tcm impossible."
ok "Commande installée: ${BIN_DIR}/tcm"

# ---------------------------------------------------------------------------
step "6/7 · Mode d'exploitation"
# ---------------------------------------------------------------------------
systemd_available() {
  [ "$(id -u)" -eq 0 ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1
}
if systemd_available; then
  printf '    systemd détecté — installation du service nebula-vps-mcp (installateur systemd du dépôt).\n'
  existing_host=""
  [ -f /etc/nebula-vps-mcp/.env ] && existing_host="$(sed -n 's/^MCP_PUBLIC_HOST=//p' /etc/nebula-vps-mcp/.env | tail -n 1)"
  if [ -z "$existing_host" ] && [ -z "${TCM_PUBLIC_HOST:-}" ] && ! have_tty; then
    fail "Mode systemd non interactif: définis TCM_PUBLIC_HOST=<ton-hôte> puis relance."
  fi
  if have_tty; then
    ( cd "$INSTALL_DIR" && ./install.sh < /dev/tty ) || fail "L'installateur systemd a échoué."
  else
    ( cd "$INSTALL_DIR" && ./install.sh < /dev/null ) || fail "L'installateur systemd a échoué."
  fi
  ok "Service systemd installé (tcm utilisera systemd automatiquement)."
else
  printf '    Pas de systemd — mode superviseur/conteneur (données locales dans %s/data).\n' "$INSTALL_DIR"
  if [ "$NPM_DONE" = "1" ]; then
    ( cd "$INSTALL_DIR" && TCM_SKIP_NPM_CI=1 bash ./manage.sh install )
  else
    ( cd "$INSTALL_DIR" && bash ./manage.sh install )
  fi
fi

# ---------------------------------------------------------------------------
step "7/7 · Configuration"
# ---------------------------------------------------------------------------
if ask_yes_no "Lancer maintenant l'assistant de configuration (tcm env) ?"; then
  "${BIN_DIR}/tcm" env || warn "Assistant interrompu — relance plus tard avec: tcm env"
else
  info "Configure plus tard avec : tcm env"
fi

# Résumé avec les valeurs réelles configurées (URL + clé, une seule fois ici).
ENV_DISP="${INSTALL_DIR}/.env"
if [ -r /etc/nebula-vps-mcp/.env ]; then ENV_DISP="/etc/nebula-vps-mcp/.env"; fi
disp_host=""; disp_port="8787"; disp_path="/mcp"; disp_key=""
if [ -r "$ENV_DISP" ]; then
  disp_host="$(sed -n 's/^MCP_PUBLIC_HOST=//p' "$ENV_DISP" | tail -n 1 | sed -E 's#^https?://##; s#/.*$##; s/:[0-9]+$//' | tr '[:upper:]' '[:lower:]')"
  _p="$(sed -n 's/^MCP_PORT=//p' "$ENV_DISP" | tail -n 1)"
  case "$_p" in ''|*[!0-9]*) ;; *) disp_port="$_p" ;; esac
  _pp="$(sed -n 's/^MCP_PATH=//p' "$ENV_DISP" | tail -n 1)"
  [ -n "$_pp" ] && disp_path="$_pp"
  disp_key="$(sed -n 's/^MCP_API_KEY=//p' "$ENV_DISP" | tail -n 1)"
fi
if [ -n "$disp_host" ] && [ "$disp_host" != "mcp.example.com" ]; then
  PUBLIC_LINE="URL MCP publique : https://${disp_host}${disp_path}"
else
  PUBLIC_LINE="URL MCP publique : (à définir d'abord — tcm env set MCP_PUBLIC_HOST <ton-hôte>)"
fi
LOCAL_LINE="URL MCP locale   : http://127.0.0.1:${disp_port}${disp_path}"
if [ "${#disp_key}" -ge 40 ]; then
  KEY_LINE="Clé API (copie-la maintenant, gestionnaire de mots de passe) : ${disp_key}"
else
  KEY_LINE="Clé API : tcm env get MCP_API_KEY --reveal"
fi

cat <<SUMMARY

Installation terminée.
  ${PUBLIC_LINE}
  ${LOCAL_LINE}
  ${KEY_LINE}

Étapes suivantes :
  1. Si l'hôte public n'est pas encore réglé : tcm env set MCP_PUBLIC_HOST <ton-hôte>
  2. Vérifier : tcm doctor
  3. Démarrer : tcm start
  4. Cloudflare Tunnel (si externe) : route <ton-hôte> -> http://127.0.0.1:${disp_port}
     En conteneur/sandbox : utilise l'URL publique affichée ci-dessus.
  5. Claude Web → Settings → Connectors → Add → Custom connector :
     URL = ${PUBLIC_LINE##*: } · Auth API key, Authorization: Bearer, valeur = la clé ci-dessus
SUMMARY
