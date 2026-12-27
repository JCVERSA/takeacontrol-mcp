#!/usr/bin/env bash
# ============================================================================
#  TCM — Manager de takeacontrol-mcp (Nebula VPS MCP)
#  Dépôt   : https://github.com/JCVERSA/takeacontrol-mcp
#  Usage   : tcm <commande>   (voir: tcm help)
#
#  Commandes : install | update | start | stop | restart | status | logs
#              env [list|get|set|unset] | doctor | clean | watchdog | version
#
#  Deux modes, détectés automatiquement (TCM_MODE=auto|systemd|supervisor) :
#   - systemd    : service nebula-vps-mcp (emplacements /opt + /etc + /var/lib)
#   - supervisor : conteneur/sandbox sans systemd — superviseur détaché dans
#                  le clone (.env local, données dans ./data), watchdog cron.
# ============================================================================
set -uo pipefail

REPO_URL="https://github.com/JCVERSA/takeacontrol-mcp"
BRANCH="${TCM_BRANCH:-arena/65178950-takeacontrol-mcp}"
SERVICE="nebula-vps-mcp"

# Résolution du script à travers le lien symbolique `tcm` (/usr/local/bin/tcm).
TCM_SRC="${BASH_SOURCE[0]}"
while [ -L "${TCM_SRC}" ]; do
  TCM_LINK_DIR="$(cd "$(dirname "${TCM_SRC}")" && pwd)"
  TCM_SRC="$(readlink "${TCM_SRC}")"
  case "${TCM_SRC}" in /*) ;; *) TCM_SRC="${TCM_LINK_DIR}/${TCM_SRC}" ;; esac
done
APP_DIR="$(cd "$(dirname "${TCM_SRC}")" && pwd)"
DATA_DIR="${TCM_DATA_DIR:-${APP_DIR}/data}"
SUPERVISOR_PID_FILE="${DATA_DIR}/tcm.pid"
CHILD_PID_FILE="${DATA_DIR}/tcm-node.pid"
LOG_FILE="${DATA_DIR}/tcm.log"
WATCHDOG_LOG="${DATA_DIR}/watchdog.log"
LOCAL_ENV_FILE="${APP_DIR}/.env"
SYSTEMD_ENV_FILE="/etc/nebula-vps-mcp/.env"
SYSTEMD_STATE_DIR="/var/lib/nebula-vps-mcp"
# Verrous ancrés dans le clone : jamais sur $TMPDIR, dont la valeur varie
# selon les plateformes (sandbox) et rendrait les verrous introuvables.
LOCK_BASE_DIR="${TCM_LOCK_DIR:-${APP_DIR}/.tcm-locks}"

if [ "$(id -u)" -eq 0 ]; then BIN_DIR="/usr/local/bin"; else BIN_DIR="${HOME:-/root}/.local/bin"; fi

# Couleurs (désactivées hors TTY, ex: cron)
if [ -t 1 ]; then
  C_GREEN=$'\033[1;32m'; C_RED=$'\033[1;31m'; C_YELLOW=$'\033[1;33m'
  C_CYAN=$'\033[1;36m'; C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'; C_RESET=$'\033[0m'
else
  C_GREEN=""; C_RED=""; C_YELLOW=""; C_CYAN=""; C_BOLD=""; C_DIM=""; C_RESET=""
fi
ok()   { echo "${C_GREEN}✔${C_RESET} $*"; }
ko()   { echo "${C_RED}✘${C_RESET} $*"; }
warn() { echo "${C_YELLOW}⚠${C_RESET} $*"; }
info() { echo "${C_CYAN}ℹ${C_RESET} $*"; }
hdr()  { echo; echo "${C_BOLD}${C_CYAN}═══ $* ═══${C_RESET}"; }
die()  { ko "$*" >&2; exit 1; }

maybe_root() {
  if [ "$(id -u)" -eq 0 ]; then "$@"
  elif command -v sudo >/dev/null 2>&1; then sudo "$@"
  else die "Commande root requise ($*) — relance en root ou avec sudo."; fi
}

# ---------------------------------------------------------------------------
# Mode systemd vs supervisor
# ---------------------------------------------------------------------------
resolve_mode() {
  MODE="${TCM_MODE:-auto}"
  if [ "${MODE}" = "auto" ]; then
    if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 \
       && systemctl cat "${SERVICE}.service" >/dev/null 2>&1; then
      MODE="systemd"
    else
      MODE="supervisor"
    fi
  fi
  case "${MODE}" in systemd|supervisor) ;; *) die "TCM_MODE invalide: ${MODE} (auto|systemd|supervisor)" ;; esac
}
eff_env_file()        { if [ "${MODE}" = "systemd" ]; then echo "${SYSTEMD_ENV_FILE}"; else echo "${LOCAL_ENV_FILE}"; fi; }
eff_approvals_dir()   { if [ "${MODE}" = "systemd" ]; then echo "${SYSTEMD_STATE_DIR}/approvals"; else echo "${DATA_DIR}/approvals"; fi; }
eff_allowed_paths()   { if [ "${MODE}" = "systemd" ]; then echo "/etc/nebula-vps-mcp/allowed-paths"; else echo "${DATA_DIR}/allowed-paths"; fi; }
eff_services_allow()  { if [ "${MODE}" = "systemd" ]; then echo "/etc/nebula-vps-mcp/services.allow"; else echo "${DATA_DIR}/services.allow"; fi; }
eff_audit_log()       { if [ "${MODE}" = "systemd" ]; then echo "${SYSTEMD_STATE_DIR}/audit.log"; else echo "${DATA_DIR}/audit.log"; fi; }

# ---------------------------------------------------------------------------
# .env : lecture / écriture (masquage des secrets hors --reveal)
# ---------------------------------------------------------------------------
env_value() { # $1=clé $2=fichier
  local file="${2:-$(eff_env_file)}" v=""
  [ -f "${file}" ] || return 0
  v="$(grep -E "^$1=" "${file}" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
  printf '%s' "${v}" | tr -d '\r'
}
normalize_public_host() { # colle une URL complète -> hostname nu
  local h="$1"
  h="${h#https://}"; h="${h#http://}"
  h="${h%%/*}"; h="${h%%:*}"
  printf '%s' "${h}" | tr '[:upper:]' '[:lower:]' | tr -d ' \r\t'
}
set_env_var() { # $1=clé $2=valeur $3=fichier
  local key="$1" value="$2" file="${3:-$(eff_env_file)}" tmp
  case "${key}" in ''|[0-9]*|*[!A-Z0-9_]*) die "Nom de variable invalide: ${key}" ;; esac
  if [ "${key}" = "MCP_PUBLIC_HOST" ]; then value="$(normalize_public_host "${value}")"; fi
  tmp="$(mktemp "$(dirname "${file}")/.env.tmp.XXXXXX")" || die "mktemp impossible dans $(dirname "${file}")"
  grep -v -E "^${key}=" "${file}" > "${tmp}" 2>/dev/null || true
  printf '%s=%s\n' "${key}" "${value}" >> "${tmp}"
  chmod 600 "${tmp}"
  mv "${tmp}" "${file}" || die "Écriture de ${file} impossible"
}
unset_env_var() { # $1=clé $2=fichier
  local file="${2:-$(eff_env_file)}" tmp
  [ -f "${file}" ] || return 0
  tmp="$(mktemp "$(dirname "${file}")/.env.tmp.XXXXXX")" || die "mktemp impossible"
  grep -v -E "^$1=" "${file}" > "${tmp}" 2>/dev/null || true
  chmod 600 "${tmp}"; mv "${tmp}" "${file}"
}
mask_value() { # $1=clé $2=valeur
  if [ "$1" = "MCP_API_KEY" ] && [ "${#2}" -gt 8 ]; then
    printf '%s…%s' "${2:0:4}" "${2: -4}"
  else
    printf '%s' "$2"
  fi
}
generate_api_key() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex 32; return 0; fi
  if command -v node >/dev/null 2>&1; then node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))'; return 0; fi
  head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'
}
ensure_local_env() {
  if [ ! -f "${LOCAL_ENV_FILE}" ]; then
    cp "${APP_DIR}/.env.example" "${LOCAL_ENV_FILE}" || die ".env.example introuvable dans ${APP_DIR}"
    chmod 600 "${LOCAL_ENV_FILE}"
    local key; key="$(generate_api_key)"
    [ -n "${key}" ] || die "Génération de la clé API impossible (openssl/node requis)"
    set_env_var MCP_API_KEY "${key}" "${LOCAL_ENV_FILE}"
    # Conteneur/sandbox : 127.0.0.1 seul est souvent injoignable via le proxy
    # de la plateforme (URL preview) — 0.0.0.0 dans le conteneur par défaut.
    set_env_var MCP_HOST "0.0.0.0" "${LOCAL_ENV_FILE}"
    info "Fichier ${LOCAL_ENV_FILE} créé avec une clé API générée (MCP_HOST=0.0.0.0, mode conteneur)."
    warn "Conserve la clé (tcm env get MCP_API_KEY --reveal) dans un gestionnaire de mots de passe."
    warn "MCP_PUBLIC_HOST vaut encore l'exemple par défaut — règle-le avec: tcm env"
  fi
}
init_supervisor_data() {
  mkdir -p "${DATA_DIR}/approvals" "${DATA_DIR}/backups" || die "Création de ${DATA_DIR} impossible"
  [ -f "${DATA_DIR}/allowed-paths" ] || cp "${APP_DIR}/config/allowed-paths.example" "${DATA_DIR}/allowed-paths"
  [ -f "${DATA_DIR}/services.allow" ] || cp "${APP_DIR}/config/services.allow.example" "${DATA_DIR}/services.allow"
  if [ ! -f "${DATA_DIR}/audit.log" ]; then : > "${DATA_DIR}/audit.log"; chmod 600 "${DATA_DIR}/audit.log"; fi
  # Workspace dedie de l'agent, HORS du depot (defaut : ../claude-workspace) :
  # jamais dans le clone, pour ne pas le salir pour les updates.
  local ws_dir="${TCM_WORKSPACE_DIR:-$(dirname "${APP_DIR}")/claude-workspace}"
  mkdir -p "${ws_dir}" || die "Création du workspace dedie impossible (${ws_dir})"
  grep -qxF "${ws_dir}" "${DATA_DIR}/allowed-paths" 2>/dev/null || echo "${ws_dir}" >> "${DATA_DIR}/allowed-paths"
}

# ---------------------------------------------------------------------------
# Mémoire : plafond cgroup, heap V8, preuve OOM (patterns nebula-p / ncrafto)
# ---------------------------------------------------------------------------
cgroup_max_mb() {
  local v=""
  if [ -r /sys/fs/cgroup/memory.max ]; then
    v="$(cat /sys/fs/cgroup/memory.max 2>/dev/null)"
    [ "${v}" = "max" ] && v=""
  elif [ -r /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then
    v="$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null)"
  fi
  case "${v}" in ''|*[!0-9]*) return 0 ;; esac
  # v1 « illimité » ≈ 2^63 : au-delà de 2^60, on considère « pas de limite ».
  if [ "${v}" -lt 1152921504606846976 ]; then echo $(( v / 1048576 )); fi
}
heap_mb() { # heap du serveur : TCM_HEAP_MB > 50% du cgroup (borné) > 256
  local v="${TCM_HEAP_MB:-}" cg=""
  case "${v}" in ''|*[!0-9]*) v="" ;; esac
  if [ -z "${v}" ]; then
    cg="$(cgroup_max_mb)"
    if [ -n "${cg}" ]; then
      v=$(( cg / 2 )); [ "${v}" -lt 128 ] && v=128; [ "${v}" -gt 1024 ] && v=1024
    else
      v=256
    fi
  fi
  echo "${v}"
}
npm_heap_mb() { # heap de npm ci : borné plus bas pour ne pas OOM pendant l'install
  local cg="" v=512
  cg="$(cgroup_max_mb)"
  if [ -n "${cg}" ]; then v=$(( cg / 2 )); [ "${v}" -lt 128 ] && v=128; [ "${v}" -gt 512 ] && v=512; fi
  echo "${v}"
}
cgroup_oom_kills() { # compteur kernel des OOM-kills du cgroup (v2 uniquement)
  local events="/sys/fs/cgroup/memory.events"
  [ -r "${events}" ] || return 0
  awk '$1 == "oom_kill" { print $2; found = 1 } END { exit found ? 0 : 1 }' "${events}" 2>/dev/null || true
}
npm_ci_capped() {
  local mem; mem="$(npm_heap_mb)"
  info "npm ci (heap plafonnée à ${mem} Mo, MALLOC_ARENA_MAX=2)…"
  ( cd "${APP_DIR}" && MALLOC_ARENA_MAX=2 NODE_OPTIONS="--max-old-space-size=${mem}" npm ci --ignore-scripts --no-audit --no-fund ) \
    || die "npm ci a échoué — voir le log ci-dessus."
}

# ---------------------------------------------------------------------------
# Verrous (patterns nebula-p : update 15 min, watchdog 3 min — anti double départ)
# ---------------------------------------------------------------------------
LOCK_HELD=""
lock_acquire() { # $1=nom $2=périmé_min
  local name="$1" stale_min="$2" age
  local dir="${LOCK_BASE_DIR}/tcm-${name}.lock"
  if [ -d "${dir}" ]; then
    age=$(( ( $(date +%s) - $(stat -c %Y "${dir}" 2>/dev/null || echo 0) ) / 60 ))
    if [ "${age}" -ge "${stale_min}" ]; then
      warn "Verrou ${name} >${stale_min} min (processus interrompu ?) — nettoyé."
      rm -rf "${dir}"
    else
      return 1
    fi
  fi
  mkdir -p "${LOCK_BASE_DIR}" 2>/dev/null || { warn "Impossible de créer le dossier de verrous ${LOCK_BASE_DIR}"; return 2; }
  mkdir "${dir}" 2>/dev/null || { warn "Impossible de créer le verrou ${dir}"; return 2; }
  echo "$$" > "${dir}/pid"; date -Is > "${dir}/since"
  # Liste (pas une variable unique) : les verrous peuvent s'imbriquer
  # (update -> start, watchdog -> start) et doivent tous être libérés.
  LOCK_HELD="${LOCK_HELD} ${dir}"
  trap 'lock_release' EXIT
  return 0
}
lock_release() {
  local d
  for d in ${LOCK_HELD}; do rm -rf "${d}"; done
  LOCK_HELD=""
}
update_lock_held() {
  local dir="${LOCK_BASE_DIR}/tcm-update.lock" age
  [ -d "${dir}" ] || return 1
  age=$(( ( $(date +%s) - $(stat -c %Y "${dir}" 2>/dev/null || echo 0) ) / 60 ))
  if [ "${age}" -ge 15 ]; then rm -rf "${dir}"; return 1; fi
  return 0
}

# ---------------------------------------------------------------------------
# HTTP helpers
# ---------------------------------------------------------------------------
http_code() {
  local c=""
  command -v curl >/dev/null 2>&1 || { echo "000"; return 0; }
  c="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$1" 2>/dev/null)"
  echo "${c:-000}"
}
eff_port() {
  local p; p="$(env_value MCP_PORT)"
  case "${p}" in ''|*[!0-9]*) echo 8787 ;; *) echo "${p}" ;; esac
}
wait_health() { # $1=secondes max
  local deadline=$(( $(date +%s) + $1 ))
  while [ "$(date +%s)" -lt "${deadline}" ]; do
    [ "$(http_code "http://127.0.0.1:$(eff_port)/health")" != "000" ] && return 0
    sleep 2
  done
  return 1
}

# ---------------------------------------------------------------------------
# PID supervisor/node : identité vérifiée, jamais de signal à un inconnu
# (pattern ncrafto : exe + cmdline exacte du checkout)
# ---------------------------------------------------------------------------
cmdline_of() { tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null || true; }
pid_alive() { [ -d "/proc/$1" ]; }
supervisor_pid() {
  local pid=""
  [ -f "${SUPERVISOR_PID_FILE}" ] || return 0
  pid="$(cat "${SUPERVISOR_PID_FILE}" 2>/dev/null || true)"
  case "${pid}" in ''|*[!0-9]*) return 0 ;; esac
  pid_alive "${pid}" || return 0
  case "$(cmdline_of "${pid}")" in
    *"_supervise"*|*"${APP_DIR}/manage.sh"*) echo "${pid}" ;;
  esac
}
child_pid() {
  local pid=""
  [ -f "${CHILD_PID_FILE}" ] || return 0
  pid="$(cat "${CHILD_PID_FILE}" 2>/dev/null || true)"
  case "${pid}" in ''|*[!0-9]*) return 0 ;; esac
  pid_alive "${pid}" || return 0
  case "$(cmdline_of "${pid}")" in
    *"src/index.js"*) echo "${pid}" ;;
  esac
}
foreign_pidfile_pid() {
  local pid=""
  [ -f "${SUPERVISOR_PID_FILE}" ] || return 0
  pid="$(cat "${SUPERVISOR_PID_FILE}" 2>/dev/null || true)"
  case "${pid}" in ''|*[!0-9]*) return 0 ;; esac
  if pid_alive "${pid}" && [ -z "$(supervisor_pid)" ]; then echo "${pid}"; fi
}
rss_mb() { awk '/^VmRSS:/{print int($2/1024)}' "/proc/$1/status" 2>/dev/null || true; }

# ---------------------------------------------------------------------------
# Superviseur (mode conteneur) : lance node, redémarre à backoff borné,
# journalise chaque sortie — un OOM-kill du kernel devient visible dans les logs.
# ---------------------------------------------------------------------------
load_supervisor_env() {
  local key val
  for key in MCP_PUBLIC_HOST MCP_API_KEY MCP_HOST MCP_PORT MCP_PATH MCP_RATE_LIMIT_PER_MINUTE MCP_MAX_FILE_BYTES MCP_MAX_LOG_LINES MCP_CHAT_APPROVAL MCP_WORKSPACE_EXEC MCP_WORKSPACE_EXEC_TIMEOUT_MAX_SECONDS; do
    unset "${key}"
    val="$(env_value "${key}" "${LOCAL_ENV_FILE}")"
    [ -n "${val}" ] && export "${key}=${val}"
  done
  # Bind : en conteneur, 127.0.0.1 seul est injoignable via un port publié.
  [ -n "${MCP_HOST:-}" ] || export MCP_HOST=0.0.0.0
  export MCP_ALLOWED_PATHS_FILE="${DATA_DIR}/allowed-paths"
  export MCP_ALLOWED_SERVICES_FILE="${DATA_DIR}/services.allow"
  export MCP_APPROVALS_DIR="${DATA_DIR}/approvals"
  export MCP_AUDIT_LOG_FILE="${DATA_DIR}/audit.log"
  export MCP_WORKSPACE_DIR="${TCM_WORKSPACE_DIR:-$(dirname "${APP_DIR}")/claude-workspace}"
  export MALLOC_ARENA_MAX="${TCM_MALLOC_ARENA_MAX:-2}"
}
cmd__supervise() {
  init_supervisor_data
  load_supervisor_env
  cd "${APP_DIR}" || exit 1
  echo "$$" > "${SUPERVISOR_PID_FILE}"
  mkdir -p "$(dirname "${LOG_FILE}")" "$(dirname "${WATCHDOG_LOG}")"
  local heap; heap="$(heap_mb)"
  local cg; cg="$(cgroup_max_mb)"
  echo "$(date '+%F %T') superviseur démarré (PID $$, heap ${heap} Mo${cg:+, cgroup ${cg} Mo}, node $(node -v 2>/dev/null))" >> "${WATCHDOG_LOG}"
  SUP_STOP=0; NODE_CHILD=""
  on_sup_term() {
    SUP_STOP=1
    [ -n "${NODE_CHILD}" ] && kill "${NODE_CHILD}" 2>/dev/null || true
  }
  trap on_sup_term TERM INT
  local failures=0 restarts=0 started rc runtime delay oomk
  while [ "${SUP_STOP}" -eq 0 ]; do
    # Recharge le .env à chaque relance : une correction faite pendant un
    # crash-loop (ex. hôte public corrigé après un update) est prise en
    # compte au cycle suivant, sans intervention manuelle.
    load_supervisor_env
    heap="$(heap_mb)"
    started="$(date +%s)"
    node --max-old-space-size="${heap}" src/index.js >> "${LOG_FILE}" 2>&1 &
    NODE_CHILD=$!
    echo "${NODE_CHILD}" > "${CHILD_PID_FILE}"
    wait "${NODE_CHILD}"; rc=$?
    NODE_CHILD=""
    rm -f "${CHILD_PID_FILE}"
    runtime=$(( $(date +%s) - started ))
    oomk="$(cgroup_oom_kills)"
    echo "$(date '+%F %T') node terminé (code ${rc}, runtime ${runtime}s${oomk:+, oom_kill cumulés: ${oomk}})" >> "${WATCHDOG_LOG}"
    [ "${SUP_STOP}" -eq 1 ] && break
    if [ "${runtime}" -ge 10 ]; then failures=0; else failures=$(( failures + 1 )); fi
    if [ "${failures}" -ge 10 ]; then
      echo "$(date '+%F %T') superviseur: 10 échecs rapides consécutifs — abandon, relance manuelle via tcm start/watchdog" >> "${WATCHDOG_LOG}"
      break
    fi
    if [ "${failures}" -eq 0 ]; then delay=1; else delay=$(( 1 << failures )); [ "${delay}" -gt 30 ] && delay=30; fi
    restarts=$(( restarts + 1 ))
    echo "$(date '+%F %T') superviseur: redémarrage n°${restarts} dans ${delay}s" >> "${WATCHDOG_LOG}"
    sleep "${delay}" &
    wait $! 2>/dev/null || true
  done
  rm -f "${SUPERVISOR_PID_FILE}" "${CHILD_PID_FILE}"
  echo "$(date '+%F %T') superviseur arrêté" >> "${WATCHDOG_LOG}"
  exit 0
}

# ---------------------------------------------------------------------------
# Affichage prêt-à-coller : URL MCP (+ clé en fin de wizard/install)
# ---------------------------------------------------------------------------
print_mcp_urls() {
  local file host port mpath
  file="$(eff_env_file)"
  host="$(normalize_public_host "$(env_value MCP_PUBLIC_HOST "${file}")")"
  port="$(eff_port)"
  mpath="$(env_value MCP_PATH "${file}")"; [ -n "${mpath}" ] || mpath="/mcp"
  info "URL MCP locale   : http://127.0.0.1:${port}${mpath}"
  if [ -n "${host}" ] && [ "${host}" != "mcp.example.com" ]; then
    info "URL MCP publique : https://${host}${mpath}"
  fi
}
print_ready_block() {
  local file key
  file="$(eff_env_file)"
  echo
  echo "${C_BOLD}${C_CYAN}═══ Prêt — tes accès ═══${C_RESET}"
  print_mcp_urls
  key="$(env_value MCP_API_KEY "${file}")"
  if [ "${#key}" -ge 40 ]; then
    echo "Clé API (copie-la maintenant, dans un gestionnaire de mots de passe) :"
    echo "  ${key}"
  else
    warn "Clé API illisible dans ${file} — récupère-la avec: tcm env get MCP_API_KEY --reveal"
  fi
  echo "Connecteur Claude : Settings → Connectors → Add → Custom connector"
  echo "  URL = l'URL MCP publique ci-dessus · Auth = API key, Authorization: Bearer"
}

# ---------------------------------------------------------------------------
# Cycle de vie
# ---------------------------------------------------------------------------
cmd_start() {
  if [ "${MODE}" = "systemd" ]; then
    hdr "Démarrage du service ${SERVICE} (systemd)"
    maybe_root systemctl start "${SERVICE}.service"
    if wait_health 30; then ok "Service en ligne (health sur :$(eff_port))."; print_mcp_urls; else
      ko "Le service ne répond pas sur :$(eff_port) — journal : tcm logs"; exit 1; fi
    return 0
  fi
  hdr "Démarrage (superviseur, conteneur)"
  command -v node >/dev/null 2>&1 || die "Node.js introuvable — lance scripts/install.sh ou installe Node ≥ 22."
  [ -f "${APP_DIR}/src/index.js" ] || die "src/index.js absent — clone incomplet, lance tcm update."
  [ -d "${APP_DIR}/node_modules" ] || die "Dépendances absentes — lance tcm install."
  local foreign; foreign="$(foreign_pidfile_pid)"
  [ -z "${foreign}" ] || die "Le PID ${foreign} du fichier ${SUPERVISOR_PID_FILE} est vivant mais ce n'est pas notre superviseur : jamais signalé automatiquement. Vérifie-le, puis supprime le fichier PID si besoin."
  local existing; existing="$(supervisor_pid)"
  if [ -n "${existing}" ]; then
    local healthy=0 tries=0
    while [ "${tries}" -lt 3 ]; do
      [ "$(http_code "http://127.0.0.1:$(eff_port)/health")" != "000" ] && { healthy=1; break; }
      sleep 2; tries=$(( tries + 1 ))
    done
    if [ "${healthy}" -eq 1 ]; then
      warn "Déjà en cours (superviseur PID ${existing})."
      print_mcp_urls
      return 0
    fi
    warn "Superviseur présent (PID ${existing}) mais serveur injoignable (crash-loop ou config modifiée ?) — redémarrage du superviseur pour recharger la configuration…"
    cmd_stop >/dev/null 2>&1 || true
    [ -z "$(supervisor_pid)" ] || die "Le superviseur ${existing} ne s'est pas arrêté — inspecte avec: tcm status, puis tcm stop."
  fi
  init_supervisor_data
  [ -f "${LOCAL_ENV_FILE}" ] || ensure_local_env
  mkdir -p "${DATA_DIR}"
  lock_acquire "start" 3; local start_lock_rc=$?
  if [ "${start_lock_rc}" -eq 1 ]; then warn "Un démarrage est déjà en cours (verrou) — patiente quelques secondes."; return 0; fi
  [ "${start_lock_rc}" -eq 0 ] || die "Impossible de poser le verrou de démarrage (voir ci-dessus)."
  nohup "${APP_DIR}/manage.sh" _supervise >> "${WATCHDOG_LOG}" 2>&1 &
  info "Superviseur lancé, logs: ${LOG_FILE} / ${WATCHDOG_LOG}"
  if wait_health 30; then
    ok "En ligne (health sur :$(eff_port)). PID superviseur: $(supervisor_pid) node: $(child_pid)"
    print_mcp_urls
  else
    ko "Le serveur ne répond pas sur :$(eff_port) — dernières lignes du log :"
    tail -n 30 "${LOG_FILE}" 2>/dev/null | sed 's/^/    /'
    warn "Inspecte avec: tcm logs"
    exit 1
  fi
}
cmd_stop() {
  if [ "${MODE}" = "systemd" ]; then
    hdr "Arrêt du service ${SERVICE} (systemd)"
    maybe_root systemctl stop "${SERVICE}.service"
    ok "Service arrêté."
    return 0
  fi
  hdr "Arrêt (superviseur)"
  local sup child deadline
  sup="$(supervisor_pid)"; child="$(child_pid)"
  local foreign; foreign="$(foreign_pidfile_pid)"
  [ -z "${foreign}" ] || die "PID ${foreign} vivant mais inconnu (pas notre superviseur) : aucun signal envoyé."
  if [ -z "${sup}" ] && [ -z "${child}" ]; then
    rm -f "${SUPERVISOR_PID_FILE}" "${CHILD_PID_FILE}"
    info "Aucun processus tcm en cours."; return 0
  fi
  [ -n "${sup}" ] && kill -TERM "${sup}" 2>/dev/null || true
  deadline=$(( $(date +%s) + 10 ))
  while [ "$(date +%s)" -lt "${deadline}" ]; do
    [ -z "$(supervisor_pid)" ] && [ -z "$(child_pid)" ] && break
    sleep 1
  done
  if [ -n "$(supervisor_pid)" ]; then
    warn "Le superviseur ne répond pas — SIGKILL au superviseur vérifié."
    kill -KILL "$(supervisor_pid)" 2>/dev/null || true
  fi
  child="$(child_pid)"
  if [ -n "${child}" ]; then
    warn "SIGTERM au node vérifié ${child}…"; kill -TERM "${child}" 2>/dev/null || true
    sleep 3
    [ -n "$(child_pid)" ] && kill -KILL "$(child_pid)" 2>/dev/null || true
  fi
  rm -f "${SUPERVISOR_PID_FILE}" "${CHILD_PID_FILE}"
  ok "Arrêté."
}
cmd_restart() { cmd_stop; cmd_start; }

cmd_watchdog() {
  # Pour cron (* * * * *) : ne relance que si vraiment arrêté, jamais pendant
  # un update, jamais deux démarrages concurrents (patterns nebula-p 8.50/8.51).
  if [ "${MODE}" = "systemd" ]; then
    if maybe_root systemctl is-active --quiet "${SERVICE}.service" 2>/dev/null; then exit 0; fi
    echo "$(date '+%F %T') watchdog: service inactif — restart" >> "${DATA_DIR}/watchdog.log" 2>/dev/null || \
      echo "$(date '+%F %T') watchdog: service inactif — restart" >> "${SYSTEMD_STATE_DIR}/audit.log" 2>/dev/null || true
    maybe_root systemctl restart "${SERVICE}.service" 2>/dev/null || true
    exit 0
  fi
  [ -n "$(supervisor_pid)" ] && exit 0
  update_lock_held && exit 0
  lock_acquire "watchdog" 3 || exit 0
  mkdir -p "${DATA_DIR}"
  echo "$(date '+%F %T') watchdog: superviseur arrêté — relance" >> "${WATCHDOG_LOG}"
  cmd_start
}

# ---------------------------------------------------------------------------
# Update : verrou anti-batch, pull ff-only (clone propre exigé), deps, restart
# ---------------------------------------------------------------------------
git_ff_update() {
  [ -d "${APP_DIR}/.git" ] || die "Pas un clone Git (${APP_DIR}) — update impossible."
  local origin dirty cur
  origin="$(git -C "${APP_DIR}" remote get-url origin 2>/dev/null || true)"
  case "${origin}" in
    *takeacontrol-mcp*) ;;
    *) die "L'origine du clone (${origin}) ne correspond pas à takeacontrol-mcp — aucun fichier modifié." ;;
  esac
  dirty="$(git -C "${APP_DIR}" status --porcelain --untracked-files=normal)"
  [ -z "${dirty}" ] || die "Le clone contient des changements locaux — préserve-les puis relance l'update."
  git -C "${APP_DIR}" fetch origin "${BRANCH}" || die "git fetch impossible."
  cur="$(git -C "${APP_DIR}" rev-parse --abbrev-ref HEAD)"
  if [ "${cur}" != "${BRANCH}" ]; then
    git -C "${APP_DIR}" checkout "${BRANCH}" 2>/dev/null || git -C "${APP_DIR}" checkout -b "${BRANCH}" FETCH_HEAD || die "Basculement sur ${BRANCH} impossible."
  fi
  git -C "${APP_DIR}" merge --ff-only FETCH_HEAD >/dev/null || die "Merge fast-forward impossible — traite la divergence manuellement."
  ok "Clone à jour: $(git -C "${APP_DIR}" log -1 --format='%h %s')"
}
cmd_update() {
  hdr "Mise à jour (${BRANCH})"
  lock_acquire "update" 15; local lock_rc=$?
  [ "${lock_rc}" -eq 1 ] && die "Une mise à jour est déjà en cours — réessaie dans quelques minutes."
  [ "${lock_rc}" -eq 0 ] || die "Impossible de poser le verrou de mise à jour (voir ci-dessus) — aucun changement effectué."
  if [ "${MODE}" = "systemd" ]; then
    maybe_root systemctl stop "${SERVICE}.service" || true
    git_ff_update
    if [ "$(id -u)" -eq 0 ]; then bash "${APP_DIR}/install.sh"; else sudo bash "${APP_DIR}/install.sh"; fi
    maybe_root systemctl start "${SERVICE}.service"
  else
    cmd_stop
    git_ff_update
    npm_ci_capped
    cmd_install_quiet_link
    cmd_start
  fi
  ok "Mise à jour terminée."
}

# ---------------------------------------------------------------------------
# Install (manager) : deps + commande tcm + initialisation selon le mode
# ---------------------------------------------------------------------------
link_tcm_command() {
  mkdir -p "${BIN_DIR}" 2>/dev/null || die "Création de ${BIN_DIR} impossible"
  ln -sf "${APP_DIR}/manage.sh" "${BIN_DIR}/tcm" || die "Lien ${BIN_DIR}/tcm impossible"
  case ":${PATH}:" in
    *":${BIN_DIR}:"*) ;;
    *) warn "${BIN_DIR} n'est pas dans le PATH — ajoute-le ou lance tcm via ${BIN_DIR}/tcm" ;;
  esac
}
install_watchdog_cron() {
  command -v crontab >/dev/null 2>&1 || { info "Pas de crontab — ajoute manuellement: * * * * * ${APP_DIR}/manage.sh watchdog"; return 0; }
  local line="* * * * * ${APP_DIR}/manage.sh watchdog >/dev/null 2>&1"
  if ( crontab -l 2>/dev/null || true ) | grep -Fq "${APP_DIR}/manage.sh watchdog"; then
    info "Watchdog déjà présent dans le crontab."
  elif ( ( crontab -l 2>/dev/null || true ); echo "${line}" ) | crontab - 2>/dev/null; then
    ok "Watchdog cron installé: ${line}"
  else
    warn "Crontab non modifiable — ajoute manuellement: ${line}"
  fi
}
cmd_install_quiet_link() {
  # Étape lien+init réutilisée par update (sans les messages longs).
  link_tcm_command
  if [ "${MODE}" = "supervisor" ]; then init_supervisor_data; ensure_local_env; fi
}
node_major() {
  command -v node >/dev/null 2>&1 || { echo 0; return 0; }
  node -v 2>/dev/null | tr -d 'v' | cut -d. -f1
}
cmd_install() {
  hdr "Installation tcm (mode ${MODE})"
  [ "$(node_major)" -ge 22 ] || die "Node.js ≥ 22 requis (.script install.sh l'installe en root+apt). Détecté: $(node -v 2>/dev/null || echo aucun)."
  if [ "${MODE}" = "systemd" ]; then
    info "Installation systemd via le script dédié (copie dans /opt, service, sudoers)…"
    if [ "$(id -u)" -eq 0 ]; then bash "${APP_DIR}/install.sh"; else sudo bash "${APP_DIR}/install.sh"; fi
  else
    if [ "${TCM_SKIP_NPM_CI:-0}" != "1" ]; then npm_ci_capped; else info "npm ci déjà fait par l'installateur — sauté."; fi
    init_supervisor_data
    ensure_local_env
    install_watchdog_cron
  fi
  link_tcm_command
  ok "Commande tcm installée: ${BIN_DIR}/tcm"
  info "Ensuite: tcm env (configurer l'hôte public) puis tcm start, puis tcm doctor."
  print_ready_block
}

# ---------------------------------------------------------------------------
# Status / logs
# ---------------------------------------------------------------------------
cmd_status() {
  hdr "État tcm (mode ${MODE})"
  local cg; cg="$(cgroup_max_mb)"
  [ -n "${cg}" ] && info "Limite mémoire cgroup: ${cg} Mo (heap node prévue: $(heap_mb) Mo)" || info "Pas de limite cgroup détectée (heap node: $(heap_mb) Mo)"
  local oomk; oomk="$(cgroup_oom_kills)"
  [ -n "${oomk}" ] && [ "${oomk}" != "0" ] && warn "Le kernel a OOM-tué ${oomk} processus dans ce cgroup depuis son démarrage."
  if [ "${MODE}" = "systemd" ]; then
    systemctl is-active "${SERVICE}.service" >/dev/null 2>&1 && ok "Service systemd actif" || warn "Service systemd inactif — tcm start"
    local mpid; mpid="$(systemctl show -p MainPID --value "${SERVICE}.service" 2>/dev/null || true)"
    if [ -n "${mpid}" ] && [ "${mpid}" != "0" ] && pid_alive "${mpid}"; then
      info "Node PID ${mpid}, RSS: $(rss_mb "${mpid}") Mo"
    fi
  else
    local sup child; sup="$(supervisor_pid)"; child="$(child_pid)"
    if [ -n "${sup}" ]; then ok "Superviseur PID ${sup}"; else warn "Superviseur arrêté — tcm start"; fi
    if [ -n "${child}" ]; then
      local rss note=""; rss="$(rss_mb "${child}")"
      [ -n "${cg}" ] && [ "${cg}" -gt 0 ] && note=" / ${cg} Mo cgroup ($(( rss * 100 / cg )) %)"
      ok "Node PID ${child}, RSS: ${rss} Mo${note}"
    else
      warn "Node arrêté"
    fi
  fi
  local code; code="$(http_code "http://127.0.0.1:$(eff_port)/health")"
  [ "${code}" != "000" ] && ok "Santé locale: HTTP ${code} sur :$(eff_port)" || warn "Santé locale: pas de réponse sur :$(eff_port)"
  local host; host="$(env_value MCP_PUBLIC_HOST)"
  if [ -n "${host}" ] && [ "${host}" != "mcp.example.com" ]; then
    code="$(http_code "https://${host}/health")"
    [ "${code}" != "000" ] && ok "URL publique https://${host}/health: HTTP ${code}" || warn "URL publique https://${host}/health injoignable — tunnel Cloudflare ?"
  fi
  local adir; adir="$(eff_approvals_dir)"
  if [ -d "${adir}" ]; then
    local n; n="$(find "${adir}" -maxdepth 1 -name '*.json' 2>/dev/null | wc -l | tr -d ' ')"
    info "Demandes de modification en attente: ${n} (${adir})"
  fi
  if [ "$(env_value MCP_CHAT_APPROVAL)" = "1" ]; then
    warn "Approbation par chat activee (MCP_CHAT_APPROVAL=1) : Claude peut appliquer les demandes apres confirmation tapee dans la conversation (voir SECURITY.md). Le terminal reste recommande pour les changements sensibles."
  fi
  local audit; audit="$(eff_audit_log)"
  if [ -f "${audit}" ]; then info "Journal d'audit: ${audit} ($(wc -l < "${audit}" | tr -d ' ') lignes)"; fi
  local avail; avail="$(df -Pm "${APP_DIR}" 2>/dev/null | awk 'NR==2{print int($4/1024)}')"
  [ -n "${avail}" ] && info "Disque libre: ${avail} Go"
  return 0
}
cmd_logs() {
  local filter="${1:-}"
  if [ "${MODE}" = "systemd" ]; then
    if [ -n "${filter}" ]; then
      maybe_root journalctl -u "${SERVICE}.service" -f --no-pager 2>/dev/null | grep --line-buffered -- "${filter}"
    else
      maybe_root journalctl -u "${SERVICE}.service" -f --no-pager 2>/dev/null || journalctl -u "${SERVICE}.service" -f --no-pager
    fi
    return 0
  fi
  [ -f "${WATCHDOG_LOG}" ] && touch "${WATCHDOG_LOG}"
  [ -f "${LOG_FILE}" ] || { warn "Aucun log pour l'instant — tcm start"; return 0; }
  if [ -n "${filter}" ]; then
    tail -f "${LOG_FILE}" "${WATCHDOG_LOG}" 2>/dev/null | grep --line-buffered -- "${filter}"
  else
    info "Logs: ${LOG_FILE} + ${WATCHDOG_LOG} (Ctrl-C pour quitter)"
    tail -f "${LOG_FILE}" "${WATCHDOG_LOG}"
  fi
}

# ---------------------------------------------------------------------------
# env : wizard interactif + get/set/list non interactifs (secrets masqués)
# ---------------------------------------------------------------------------
have_tty() {
  if [ -t 0 ] || [ -t 1 ]; then return 0; fi
  ( exec 3<> /dev/tty ) 2>/dev/null || true
  [ -r /dev/tty ] && [ -w /dev/tty ]
}
prompt_line() { # $1=question $2=défaut
  local reply=""
  if [ -r /dev/tty ]; then
    printf '%s [%s] ' "$1" "$2" > /dev/tty
    IFS= read -r reply < /dev/tty || reply=""
  else
    printf '%s [%s] ' "$1" "$2"
    IFS= read -r reply || reply=""
  fi
  [ -n "${reply}" ] && printf '%s' "${reply}" || printf '%s' "$2"
}
cmd_env() {
  local sub="${1:-}" file; file="$(eff_env_file)"
  case "${sub}" in
    get)
      [ -n "${2:-}" ] || die "Usage: tcm env get CLÉ [--reveal]"
      local v; v="$(env_value "$2" "${file}")"
      [ -z "${v}" ] && die "Clé absente: $2"
      if [ "${3:-}" = "--reveal" ]; then printf '%s\n' "${v}"; else printf '%s\n' "$(mask_value "$2" "${v}")"; fi
      ;;
    set)
      [ -n "${2:-}" ] && [ "${3:-}" != "" ] || die "Usage: tcm env set CLÉ VALEUR"
      [ -f "${file}" ] || die "Fichier ${file} absent — lance d'abord tcm install."
      set_env_var "$2" "$3" "${file}"
      ok "$2 mis à jour dans ${file} (pense à tcm restart)."
      ;;
    unset)
      [ -n "${2:-}" ] || die "Usage: tcm env unset CLÉ"
      unset_env_var "$2" "${file}"; ok "$2 retiré."
      ;;
    list)
      [ -f "${file}" ] || die "Fichier ${file} absent — lance d'abord tcm install."
      info "${file}:"
      local k v c
      while IFS= read -r line; do
        case "${line}" in ''|'#'*) continue ;; esac
        k="${line%%=*}"; v="${line#*=}"
        printf '  %s=%s\n' "${k}" "$(mask_value "${k}" "${v}")"
      done < "${file}"
      c="$(wc -l < "${file}" | tr -d ' ')"
      info "(${c} lignes — clé API masquée, --reveal pour la voir)"
      ;;
    "")
      have_tty || die "Assistant interactif impossible sans terminal — utilise: tcm env set CLÉ VALEUR"
      if [ "${MODE}" = "supervisor" ]; then ensure_local_env; else [ -f "${file}" ] || die "Fichier ${file} absent — lance d'abord l'installation."; fi
      hdr "Configuration (${file})"
      local key cur answer suggested
      for key in MCP_PUBLIC_HOST MCP_PORT MCP_PATH MCP_HOST; do
        cur="$(env_value "${key}" "${file}")"
        suggested="${cur}"
        # Conteneur/sandbox : 0.0.0.0 par défaut (joignable via le proxy de port).
        if [ "${key}" = "MCP_HOST" ] && [ "${MODE}" = "supervisor" ] && { [ -z "${cur}" ] || [ "${cur}" = "127.0.0.1" ]; }; then
          suggested="0.0.0.0"
        fi
        if [ "${key}" = "MCP_PUBLIC_HOST" ]; then
          info "Colle le hostname seul, ou l'URL complète (https://…) : elle sera normalisée."
        fi
        answer="$(prompt_line "${key}" "${suggested}")"
        [ "${answer}" != "${cur}" ] && set_env_var "${key}" "${answer}" "${file}"
      done
      cur="$(env_value MCP_API_KEY "${file}")"
      info "Clé API actuelle: $(mask_value MCP_API_KEY "${cur}")"
      answer="$(prompt_line "Régénérer la clé API ? (o/N)" "N")"
      case "${answer}" in y|Y|o|O|yes)
        set_env_var MCP_API_KEY "$(generate_api_key)" "${file}"
        warn "Nouvelle clé générée — récupère-la avec: tcm env get MCP_API_KEY --reveal (puis mets à jour le connecteur Claude)."
        ;;
      esac
      ok "Configuration enregistrée dans ${file}."
      info "Applique avec: tcm restart"
      print_ready_block
      ;;
    *) die "Usage: tcm env [list|get CLÉ [--reveal]|set CLÉ VALEUR|unset CLÉ]" ;;
  esac
}

# ---------------------------------------------------------------------------
# doctor : diagnostic complet, exit 1 si un problème est bloquant
# ---------------------------------------------------------------------------
cmd_doctor() {
  hdr "Diagnostic tcm (mode ${MODE}, dépôt ${APP_DIR})"
  local fails=0
  command -v node >/dev/null 2>&1 && [ "$(node_major)" -ge 22 ] && ok "Node $(node -v) / npm $(npm -v 2>/dev/null)" || { ko "Node ≥ 22 requis (détecté: $(node -v 2>/dev/null || echo aucun)) — scripts/install.sh"; fails=$(( fails + 1 )); }
  [ -d "${APP_DIR}/node_modules" ] && ok "Dépendances présentes" || { ko "Dépendances absentes — tcm install"; fails=$(( fails + 1 )); }
  local file; file="$(eff_env_file)"
  if [ -f "${file}" ]; then
    local key host; key="$(env_value MCP_API_KEY "${file}")"; host="$(env_value MCP_PUBLIC_HOST "${file}")"
    if [ "${#key}" -ge 40 ] && [ "${key}" != "REPLACE_WITH_A_LONG_RANDOM_SECRET" ]; then ok "Clé API configurée (${#key} car.)"; else ko "Clé API absente/trop courte dans ${file} — tcm env"; fails=$(( fails + 1 )); fi
    case "${host}" in
      mcp.example.com|'') warn "MCP_PUBLIC_HOST non réglé (exemple) — tcm env" ;;
      *[!a-z0-9.-]*|'') ko "MCP_PUBLIC_HOST invalide: ${host} (hostname nu requis — tcm env set MCP_PUBLIC_HOST https://ton-hôte le normalise)"; fails=$(( fails + 1 )) ;;
      *) ok "Hôte public: ${host}" ;;
    esac
  else
    ko "Fichier ${file} absent — tcm install"; fails=$(( fails + 1 ))
  fi
  local cg; cg="$(cgroup_max_mb)"
  if [ -n "${cg}" ]; then
    [ "${cg}" -lt 1024 ] && warn "Mémoire conteneur serrée: ${cg} Mo (heap node: $(heap_mb) Mo, npm: $(npm_heap_mb) Mo)" || ok "Limite mémoire conteneur: ${cg} Mo (heap node: $(heap_mb) Mo)"
  else
    info "Pas de limite cgroup détectée (heap node par défaut: $(heap_mb) Mo)"
  fi
  local oomk; oomk="$(cgroup_oom_kills)"
  [ -n "${oomk}" ] && [ "${oomk}" != "0" ] && warn "Le kernel a OOM-tué ${oomk} processus dans ce cgroup — augmente la limite ou réduis la charge."
  # Preuve que la protection mémoire tourne sur le process réel (pattern nebula-p 8.50)
  local npid=""
  if [ "${MODE}" = "systemd" ]; then
    npid="$(systemctl show -p MainPID --value "${SERVICE}.service" 2>/dev/null || true)"
    [ "${npid}" = "0" ] && npid=""
  else
    npid="$(child_pid)"
  fi
  if [ -n "${npid}" ] && pid_alive "${npid}" && [ -r "/proc/${npid}/environ" ]; then
    local penv; penv="$(tr '\0' '\n' < "/proc/${npid}/environ" 2>/dev/null || true)"
    if printf '%s' "${penv}" | grep -q '^MALLOC_ARENA_MAX='; then
      ok "Arenas glibc bridées (MALLOC_ARENA_MAX actif sur le process)"
    else
      warn "Process lancé sans MALLOC_ARENA_MAX — tcm restart (protection OOM)"
    fi
    if tr '\0' ' ' < "/proc/${npid}/cmdline" 2>/dev/null | grep -q -- '--max-old-space-size='; then
      ok "Heap V8 plafonné sur le process (--max-old-space-size)"
    else
      warn "Process sans --max-old-space-size — tcm restart"
    fi
    local rss; rss="$(rss_mb "${npid}")"; [ -n "${rss}" ] && info "RSS actuel du node: ${rss} Mo"
  else
    warn "Node arrêté — tcm start"
  fi
  local code; code="$(http_code "http://127.0.0.1:$(eff_port)/health")"
  if [ "${code}" != "000" ]; then ok "Santé locale: HTTP ${code}"; else warn "Santé locale: pas de réponse sur :$(eff_port)"; fi
  local avail; avail="$(df -Pm "${APP_DIR}" 2>/dev/null | awk 'NR==2{print int($4/1024)}')"
  if [ -n "${avail}" ]; then
    if [ "${avail}" -ge 1 ]; then ok "Disque: ${avail} Go libres"; else ko "Disque: ${avail} Go (<1 Go) — tcm clean"; fails=$(( fails + 1 )); fi
  fi
  local audit; audit="$(eff_audit_log)"
  if [ "${MODE}" = "supervisor" ]; then
    [ -f "${audit}" ] && ok "Journal d'audit présent (${audit})" || warn "Journal d'audit absent (créé au premier appel) — ${audit}"
  else
    [ -f "${audit}" ] && ok "Journal d'audit présent (${audit})" || warn "Journal d'audit absent — ${audit}"
  fi
  if [ "${MODE}" = "systemd" ]; then
    systemctl cat "${SERVICE}.service" >/dev/null 2>&1 && ok "Unité systemd ${SERVICE} installée" || { ko "Unité systemd absente — re-lance install.sh"; fails=$(( fails + 1 )); }
  else
    if ( crontab -l 2>/dev/null || true ) | grep -Fq "${APP_DIR}/manage.sh watchdog"; then ok "Watchdog cron installé"; else warn "Watchdog cron absent — tcm install (ou ajoute: * * * * * ${APP_DIR}/manage.sh watchdog)"; fi
  fi
  command -v cloudflared >/dev/null 2>&1 && ok "cloudflared présent" || warn "cloudflared absent — requis seulement pour publier le MCP via un tunnel Cloudflare (route -> http://127.0.0.1:$(eff_port))"
  [ -f "$(eff_allowed_paths)" ] && ok "Racines autorisées: $(eff_allowed_paths)" || { ko "Fichier des racines absent: $(eff_allowed_paths) — tcm install"; fails=$(( fails + 1 )); }
  [ -f "$(eff_services_allow)" ] && ok "Services autorisés: $(eff_services_allow)" || { ko "Fichier des services absent: $(eff_services_allow) — tcm install"; fails=$(( fails + 1 )); }
  if [ "$(env_value MCP_CHAT_APPROVAL "${file}")" = "1" ]; then
    warn "Approbation par chat activee (MCP_CHAT_APPROVAL=1) : Claude peut appliquer les demandes apres confirmation tapee dans la conversation (voir SECURITY.md). Le terminal reste recommande pour les changements sensibles."
  fi
  local ws_display
  if [ "${MODE}" = "systemd" ]; then ws_display="/var/lib/nebula-vps-mcp/workspace"; else ws_display="${TCM_WORKSPACE_DIR:-$(dirname "${APP_DIR}")/claude-workspace}"; fi
  info "Workspace dedie de l agent: ${ws_display} (page fichiers: http://127.0.0.1:$(eff_port)/workspace)"
  if [ "$(env_value MCP_WORKSPACE_EXEC "${file}")" = "1" ]; then
    local ws_timeout; ws_timeout="$(env_value MCP_WORKSPACE_EXEC_TIMEOUT_MAX_SECONDS "${file}")"
    warn "Execution dans le workspace ACTIVEe (MCP_WORKSPACE_EXEC=1, delai max par execution : ${ws_timeout:-600} s) : Claude peut ecrire et lancer des scripts dans le workspace dedie (voir SECURITY.md)."
  fi
  echo
  if [ "${fails}" -eq 0 ]; then ok "Diagnostic global : RIEN DE BLOQUANT 🎉"; else ko "${fails} problème(s) bloquant(s) à corriger."; exit 1; fi
}

# ---------------------------------------------------------------------------
# clean : demandes expirées (>24h), verrous périmés, fichiers temporaires
# ---------------------------------------------------------------------------
cmd_clean() {
  hdr "Nettoyage (mode ${MODE})"
  local adir; adir="$(eff_approvals_dir)"
  local n=0
  if [ -d "${adir}" ]; then
    n="$(find "${adir}" -maxdepth 1 -name '*.json' -mmin +1440 2>/dev/null | wc -l | tr -d ' ')"
    if [ "${n}" -gt 0 ]; then find "${adir}" -maxdepth 1 -name '*.json' -mmin +1440 -delete 2>/dev/null || true; fi
  fi
  ok "Demandes de modification expirées (>24h) purgées: ${n}"
  local lock nlock=0
  for lock in "${LOCK_BASE_DIR}"/tcm-*.lock; do
    [ -d "${lock}" ] || continue
    local age; age=$(( ( $(date +%s) - $(stat -c %Y "${lock}" 2>/dev/null || echo 0) ) / 60 ))
    if [ "${age}" -ge 15 ]; then rm -rf "${lock}"; nlock=$(( nlock + 1 )); fi
  done
  ok "Verrous périmés nettoyés: ${nlock}"
  if [ "${MODE}" = "supervisor" ] && [ -d "${DATA_DIR}" ]; then
    local nt; nt="$(find "${DATA_DIR}" -name '*.tmp*' -mmin +60 2>/dev/null | wc -l | tr -d ' ')"
    [ "${nt}" -gt 0 ] && find "${DATA_DIR}" -name '*.tmp*' -mmin +60 -delete 2>/dev/null || true
    ok "Fichiers temporaires périmés purgés: ${nt}"
  fi
}

cmd_version() {
  if [ -d "${APP_DIR}/.git" ]; then
    echo "tcm — $(git -C "${APP_DIR}" log -1 --format='%h (%ad)' --date=format:'%d/%m/%Y %H:%M' 2>/dev/null) [branche $(git -C "${APP_DIR}" rev-parse --abbrev-ref HEAD 2>/dev/null)]"
  else
    local v; v="$(grep -m1 '"version"' "${APP_DIR}/package.json" 2>/dev/null | cut -d'"' -f4)"
    echo "tcm — version ${v:-inconnue} (pas un clone Git)"
  fi
}

# ---------------------------------------------------------------------------
# Approbations : raccourci terminal vers nebula-mcp-approve
# (même script, même confirmation tapée APPLIQUER <ID> — l'approbation reste
# hors MCP, dans ce terminal ; on supprime juste la recherche manuelle d'ID).
# ---------------------------------------------------------------------------
run_approve_script() {
  if [ "${MODE}" = "systemd" ]; then
    sudo nebula-mcp-approve "$@"
  else
    python3 "${APP_DIR}/scripts/nebula-mcp-approve" "$@"
  fi
}

# Charge la liste des demandes en attente (PENDING_LIST) et leurs IDs
# (PENDING_IDS, dans l'ordre d'affichage du script). Retourne 1 si aucune.
pending_ids() {
  PENDING_LIST="$(run_approve_script list)" || die "Lecture des demandes en attente impossible (voir ci-dessus)."
  PENDING_IDS=()
  local line id
  while IFS= read -r line; do
    [ -n "${line}" ] || continue
    id="${line%% *}"
    case "${id}" in *[!0-9a-f-]*) continue ;; esac
    [ "${#id}" -eq 36 ] || continue
    PENDING_IDS+=("${id}")
  done <<< "${PENDING_LIST}"
  [ "${#PENDING_IDS[@]}" -gt 0 ]
}

print_pending() {
  local n=0 line id
  while IFS= read -r line; do
    [ -n "${line}" ] || continue
    id="${line%% *}"
    case "${id}" in *[!0-9a-f-]*) continue ;; esac
    [ "${#id}" -eq 36 ] || continue
    n=$((n + 1))
    printf '  %s) %s\n' "${n}" "${line}"
  done <<< "${PENDING_LIST}"
}

# $1 = cible (vide | numero | ID complet) ; met RESOLVED_ID, retourne 0.
# Demande unique + cible vide = sélection automatique (cas courant).
# Retourne 3 si cible = list (l'appelant affiche alors la liste).
choose_pending_id() {
  local target="${1:-}" choice
  [ "${target}" = "list" ] && return 3
  case "${target}" in
    "")
      if [ "${#PENDING_IDS[@]}" -eq 1 ]; then
        RESOLVED_ID="${PENDING_IDS[0]}"
        return 0
      fi
      print_pending
      printf 'Numero de la demande : '
      read -r choice || return 1
      ;;
    *[!0-9]*)
      RESOLVED_ID="${target}"
      return 0
      ;;
    *)
      choice="${target}"
      ;;
  esac
  case "${choice}" in
    ''|*[!0-9]*) die "Choix invalide." ;;
  esac
  choice=$((10#${choice}))
  if [ "${choice}" -lt 1 ] || [ "${choice}" -gt "${#PENDING_IDS[@]}" ]; then
    die "Numero hors liste (1..${#PENDING_IDS[@]})."
  fi
  RESOLVED_ID="${PENDING_IDS[$((choice - 1))]}"
  return 0
}

cmd_approve() {
  local target="${1:-}" rc
  if ! pending_ids; then info "Aucune demande en attente."; return 0; fi
  choose_pending_id "${target}"; rc=$?
  [ "${rc}" -eq 3 ] && { print_pending; return 0; }
  [ "${rc}" -eq 0 ] || return "${rc}"
  run_approve_script approve "${RESOLVED_ID}"
}

cmd_reject() {
  local target="${1:-}" rc answer
  if ! pending_ids; then info "Aucune demande en attente."; return 0; fi
  choose_pending_id "${target}"; rc=$?
  [ "${rc}" -eq 3 ] && { print_pending; return 0; }
  [ "${rc}" -eq 0 ] || return "${rc}"
  printf 'Rejeter la demande %s ? [o/N] ' "${RESOLVED_ID}"
  read -r answer || return 1
  case "${answer}" in
    o|O) run_approve_script reject "${RESOLVED_ID}" ;;
    *) info "Rejet annule : rien n'a ete modifie." ;;
  esac
}

cmd_help() {
  local self; self="$(basename "$0")"
  cat <<EOF
${C_BOLD}${C_CYAN} ╔═══════════════════════════════════════════════════════════════╗
 ║   TCM — takeacontrol-mcp (Nebula VPS MCP)                      ║
 ╚═══════════════════════════════════════════════════════════════╝${C_RESET}
${C_BOLD}Usage:${C_RESET} ${self} <commande> [arguments]      Mode: auto (systemd si présent, sinon superviseur conteneur)

${C_BOLD}Cycle de vie${C_RESET}
   ${C_BOLD}install${C_RESET}    Installe/met à jour : dépendances, commande tcm, données selon le mode
   ${C_BOLD}start${C_RESET}      Démarre (service systemd ou superviseur détaché) et attend la santé HTTP
   ${C_BOLD}stop${C_RESET}       Arrêt propre (SIGTERM, puis repli borné)
   ${C_BOLD}restart${C_RESET}    stop + start
   ${C_BOLD}update${C_RESET}     Verrou anti-batch → git pull ff-only → deps (heap plafonné) → restart
   ${C_BOLD}status${C_RESET}     État : processus, RAM vs cgroup, santé locale/publique, audit, disque
   ${C_BOLD}logs${C_RESET} [filtre]  Suivi des logs en direct (superviseur: tcm.log + watchdog.log ; systemd: journal)
   ${C_BOLD}env${C_RESET}        Assistant interactif .env (clé API masquée, régénération proposée)
   ${C_BOLD}env list|get|set|unset${C_RESET}  Lecture/écriture non interactive (get masque les secrets sans --reveal)
   ${C_BOLD}doctor${C_RESET}     Diagnostic complet (node, clé, hôte, RAM/OOM, heap active, disque, tunnel…)
   ${C_BOLD}clean${C_RESET}      Purge demandes expirées (>24h), verrous périmés, temporaires
   ${C_BOLD}approve${C_RESET} [ID|n°]  Approuve une demande en attente (auto si unique ; diff + confirmation tapée « APPLIQUER <ID> »)
   ${C_BOLD}reject${C_RESET} [ID|n°]   Rejette une demande en attente (confirmation o/N)
   ${C_BOLD}watchdog${C_RESET}   Relance si arrêté (pour cron * * * * *) — verrou anti-double-démarrage
   ${C_BOLD}version${C_RESET}    Version (commit + branche du clone)

${C_BOLD}Variables${C_RESET}
   TCM_MODE=auto|systemd|supervisor   TCM_BRANCH=<branche> (défaut arena/65178950-takeacontrol-mcp)
   TCM_HEAP_MB=<Mo>                   TCM_DATA_DIR=<chemin> (défaut ./data en mode superviseur)
   TCM_WORKSPACE_DIR=<chemin>         Workspace dedie de l'agent (défaut ../claude-workspace en superviseur, /var/lib/nebula-vps-mcp/workspace en systemd ; MCP_WORKSPACE_EXEC=1 pour ecriture+execution)

${C_BOLD}Exemples${C_RESET}
   tcm doctor && tcm env && tcm start
   tcm update
   tcm logs error
   tcm env set MCP_PUBLIC_HOST mcp.ton-domaine.com && tcm restart
EOF
}

# ---------------------------------------------------------------------------
# Dispatch
# ---------------------------------------------------------------------------
resolve_mode
case "${1:-}" in
  install) shift; cmd_install "$@" ;;
  update) shift; cmd_update "$@" ;;
  start) shift; cmd_start "$@" ;;
  stop) shift; cmd_stop "$@" ;;
  restart) shift; cmd_restart "$@" ;;
  status) shift; cmd_status "$@" ;;
  logs) shift; cmd_logs "$@" ;;
  env) shift; cmd_env "$@" ;;
  doctor) shift; cmd_doctor "$@" ;;
  clean) shift; cmd_clean "$@" ;;
  approve) shift; cmd_approve "$@" ;;
  reject) shift; cmd_reject "$@" ;;
  watchdog) cmd_watchdog ;;
  version) cmd_version ;;
  _supervise) cmd__supervise ;;
  help|-h|--help|"") cmd_help ;;
  *) ko "Commande inconnue: $1 (tcm help)" >&2; exit 2 ;;
esac
