#!/usr/bin/env bash
# Smoke test du manager tcm en mode superviseur (conteneur/sandbox, sans systemd).
# Copie le dépôt dans un temporaire, installe, démarre, vérifie les preuves
# anti-OOM sur le process réel, tue le node (-9) et vérifie le restart
# automatique du superviseur, puis arrête proprement.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
APP="${TMP}/app"
export HOME="${TMP}/home"
export TCM_MODE="supervisor"
PORT=18787
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }

cleanup() {
  ( cd "${APP}" && bash ./manage.sh stop >/dev/null 2>&1 ) || true
  rm -rf "${TMP}"
}
trap cleanup EXIT

mkdir -p "${APP}" "${HOME}"
( cd "${ROOT}" && tar --exclude=.git --exclude=node_modules -cf - . ) | ( cd "${APP}" && tar -xf - ) \
  || fail "copie du dépôt impossible"
cd "${APP}" || fail "cd ${APP} impossible"

echo "== verrous imbriqués (update puis start) libérés ensemble =="
( set -- help; source ./manage.sh >/dev/null 2>&1; lock_acquire update 15 || exit 3; lock_acquire start 3 || exit 4; lock_release; [ ! -d "${APP}/.tcm-locks/tcm-update.lock" ] && [ ! -d "${APP}/.tcm-locks/tcm-start.lock" ] ) \
  || fail "les verrous imbriqués ne sont pas tous libérés (verrou orphelin)"
rm -rf "${APP}/.tcm-locks"

echo "== tcm install (mode superviseur) =="
bash ./manage.sh install > "${TMP}/install.log" 2>&1 || { cat "${TMP}/install.log"; fail "tcm install a échoué"; }
[ -f "${APP}/.env" ] || fail ".env local non créé"
grep -Eq '^MCP_API_KEY=[0-9a-f]{64}$' "${APP}/.env" || fail "clé API générée absente/invalide dans .env"
[ -f "${APP}/data/allowed-paths" ] || fail "data/allowed-paths non créé"
[ -f "${APP}/data/services.allow" ] || fail "data/services.allow non créé"
[ -x "${HOME}/.local/bin/tcm" ] || [ -L "${HOME}/.local/bin/tcm" ] || fail "commande tcm non liée dans ~/.local/bin"
grep -q '^MCP_HOST=0.0.0.0$' "${APP}/.env" || fail "MCP_HOST conteneur par défaut (0.0.0.0) non appliqué dans .env"

echo "== tcm env set/get (masquage) =="
bash ./manage.sh env set MCP_PUBLIC_HOST "https://MCP.Example.COM:443/mcp/" >/dev/null || fail "env set host (URL complète)"
grep -q '^MCP_PUBLIC_HOST=mcp.example.com$' "${APP}/.env" || fail "normalisation de l'URL complète en hostname nu échouée"
bash ./manage.sh env set MCP_PORT "${PORT}" >/dev/null || fail "env set MCP_PORT"
bash ./manage.sh env set MCP_PUBLIC_HOST mcp.example.com >/dev/null || fail "env set MCP_PUBLIC_HOST"
bash ./manage.sh env set MCP_HOST 127.0.0.1 >/dev/null || fail "env set MCP_HOST"
KEY="$(bash ./manage.sh env get MCP_API_KEY --reveal)" || fail "env get --reveal"
[ "${#KEY}" -ge 40 ] || fail "clé révélée trop courte"
MASKED="$(bash ./manage.sh env get MCP_API_KEY)" || fail "env get masqué"
[ "${MASKED}" != "${KEY}" ] || fail "la clé n'est pas masquée sans --reveal"
case "${MASKED}" in *"${KEY}"*) fail "la valeur masquée contient la clé complète" ;; esac

echo "== tcm start =="
bash ./manage.sh start > "${TMP}/start.log" 2>&1 || { cat "${TMP}/start.log"; fail "tcm start a échoué"; }
grep -q "URL MCP locale" "${TMP}/start.log" || fail "tcm start n'affiche pas l'URL MCP locale"
CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${PORT}/health")"
[ "${CODE}" = "200" ] || fail "health inattendu: ${CODE}"

SUP_PID="$(cat "${APP}/data/tcm.pid")"
CHILD1="$(cat "${APP}/data/tcm-node.pid")"
[ -n "${SUP_PID}" ] && [ -d "/proc/${SUP_PID}" ] || fail "superviseur introuvable"
[ -n "${CHILD1}" ] && [ -d "/proc/${CHILD1}" ] || fail "node introuvable"
tr '\0' ' ' < "/proc/${CHILD1}/cmdline" | grep -q -- '--max-old-space-size=' \
  || fail "heap non plafonnée sur la cmdline du node"
tr '\0' '\n' < "/proc/${CHILD1}/environ" | grep -q '^MALLOC_ARENA_MAX=2$' \
  || fail "MALLOC_ARENA_MAX absent de l'environnement du node"
echo "   preuves OOM OK (heap capé, MALLOC_ARENA_MAX=2, superviseur ${SUP_PID}, node ${CHILD1})"

echo "== status / doctor / watchdog (en cours) =="
bash ./manage.sh status >/dev/null || fail "tcm status (rc != 0)"
bash ./manage.sh doctor > "${TMP}/doctor.log" 2>&1 || { cat "${TMP}/doctor.log"; fail "tcm doctor signale un blocage dans le smoke"; }
bash ./manage.sh watchdog || fail "tcm watchdog pendant l'exécution"

echo "== kill -9 du node : le superviseur doit redémarrer tout seul =="
kill -9 "${CHILD1}" 2>/dev/null || fail "kill -9 impossible"
RESTARTED=""
for _ in $(seq 1 30); do
  sleep 1
  NEW_CHILD="$(cat "${APP}/data/tcm-node.pid" 2>/dev/null || true)"
  if [ -n "${NEW_CHILD}" ] && [ "${NEW_CHILD}" != "${CHILD1}" ] && [ -d "/proc/${NEW_CHILD}" ]; then
    CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${PORT}/health")"
    if [ "${CODE}" = "200" ]; then RESTARTED="${NEW_CHILD}"; break; fi
  fi
done
[ -n "${RESTARTED}" ] || fail "le superviseur n'a pas redémarré le node après SIGKILL"
echo "   node redémarré automatiquement: ${CHILD1} -> ${RESTARTED}"

echo "== .env cassé pendant un crash-loop : correction sans intervention, le superviseur se répare =="
sed -i 's|^MCP_PUBLIC_HOST=.*|MCP_PUBLIC_HOST=https://bad.example.com/|' "${APP}/.env"
kill -9 "${RESTARTED}" 2>/dev/null || fail "kill -9 (2e) impossible"
sleep 4
bash ./manage.sh env set MCP_PUBLIC_HOST mcp.example.com >/dev/null || fail "env set correctif"
HEALED=""
for _ in $(seq 1 45); do
  sleep 1
  NEW_CHILD="$(cat "${APP}/data/tcm-node.pid" 2>/dev/null || true)"
  if [ -n "${NEW_CHILD}" ] && [ "${NEW_CHILD}" != "${RESTARTED}" ] && [ -d "/proc/${NEW_CHILD}" ]; then
    CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${PORT}/health")"
    if [ "${CODE}" = "200" ]; then HEALED="${NEW_CHILD}"; break; fi
  fi
done
[ -n "${HEALED}" ] || fail "le superviseur ne s'est pas réparé après correction du .env en plein crash-loop"
echo "   réparé automatiquement: ${RESTARTED} -> ${HEALED}"

echo "== tcm start converge sur un superviseur en crash-loop =="
sed -i 's|^MCP_PUBLIC_HOST=.*|MCP_PUBLIC_HOST=https://bad.example.com/|' "${APP}/.env"
kill -9 "${HEALED}" 2>/dev/null || fail "kill -9 (3e) impossible"
sleep 3
bash ./manage.sh env set MCP_PUBLIC_HOST mcp.example.com >/dev/null || fail "env set correctif (2)"
bash ./manage.sh start > "${TMP}/start2.log" 2>&1 || { cat "${TMP}/start2.log"; fail "tcm start convergent a échoué"; }
CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${PORT}/health")"
[ "${CODE}" = "200" ] || fail "health inattendu après start convergent: ${CODE}"

echo "== tcm approve/reject (raccourci terminal, une seule demande) =="
bash ./manage.sh env set MCP_CHAT_APPROVAL 1 >/dev/null || fail "env set MCP_CHAT_APPROVAL"
( set -- help; source ./manage.sh >/dev/null 2>&1; load_supervisor_env; [ "${MCP_CHAT_APPROVAL:-}" = "1" ] ) || fail "MCP_CHAT_APPROVAL n'est pas exporte au superviseur"
DOCTOR_OUT="$(bash ./manage.sh doctor 2>/dev/null)" || true
printf '%s' "${DOCTOR_OUT}" | grep -q "Approbation par chat activee" || fail "tcm doctor ne signale pas l'approbation par chat activee"
bash ./manage.sh env set MCP_WORKSPACE_EXEC 1 >/dev/null || fail "env set MCP_WORKSPACE_EXEC"
( set -- help; source ./manage.sh >/dev/null 2>&1; load_supervisor_env; [ "${MCP_WORKSPACE_EXEC:-}" = "1" ] && [ "${MCP_WORKSPACE_DIR:-}" = "$(dirname "${APP}")/claude-workspace" ] ) || fail "MCP_WORKSPACE_EXEC/DIR non exportes au superviseur"
bash ./manage.sh env set MCP_WORKSPACE_EXEC_TIMEOUT_MAX_SECONDS 900 >/dev/null || fail "env set MCP_WORKSPACE_EXEC_TIMEOUT_MAX_SECONDS"
( set -- help; source ./manage.sh >/dev/null 2>&1; load_supervisor_env; [ "${MCP_WORKSPACE_EXEC_TIMEOUT_MAX_SECONDS:-}" = "900" ] ) || fail "MCP_WORKSPACE_EXEC_TIMEOUT_MAX_SECONDS n'est pas exporte au superviseur"
[ -d "$(dirname "${APP}")/claude-workspace" ] || fail "workspace dedie non cree par init_supervisor_data"
grep -qxF "$(dirname "${APP}")/claude-workspace" "${APP}/data/allowed-paths" || fail "workspace dedie absent des racines autorisees"
DOCTOR_OUT="$(bash ./manage.sh doctor 2>/dev/null)" || true
printf '%s' "${DOCTOR_OUT}" | grep -q "Execution dans le workspace ACTIVEe" || fail "doctor ne signale pas l'execution workspace activee"
printf '%s' "${DOCTOR_OUT}" | grep -q "900 s" || fail "doctor n'affiche pas le plafond d'execution workspace (900 s)"
mkdir -p "${APP}/smoke-root" "${APP}/data/approvals" || fail "préparation smoke approve impossible"
printf '%s\n' "${APP}/smoke-root" >> "${APP}/data/allowed-paths"
REQ_ID="11111111-2222-3333-4444-555555555555"
REQ_EXP=$(( $(date +%s) * 1000 + 3600000 ))
printf '{"id":"%s","operation":"write","path":"%s/smoke.txt","reason":"smoke approve","content":"x","expiresAt":%s}' "${REQ_ID}" "${APP}/smoke-root" "${REQ_EXP}" > "${APP}/data/approvals/${REQ_ID}.json"
bash ./manage.sh approve list 2>/dev/null | grep -q "${REQ_ID}" || fail "tcm approve list ne montre pas la demande factice"
SMOKE_OUT="$(bash ./manage.sh approve </dev/null 2>&1)" || true
printf '%s' "${SMOKE_OUT}" | grep -q "validation interactive obligatoire" || fail "tcm approve auto n'atteint pas la confirmation interactive du script"
printf 'o\n' | bash ./manage.sh reject >/dev/null 2>&1 || fail "tcm reject a échoué"
[ -f "${APP}/data/approvals/processed/${REQ_ID}.json" ] || fail "tcm reject n'a pas déplacé la demande en processed"
rm -rf "${APP}/smoke-root"

echo "== tcm stop =="
bash ./manage.sh stop >/dev/null 2>&1 || fail "tcm stop a échoué"
for _ in $(seq 1 10); do
  kill -0 "${SUP_PID}" 2>/dev/null || break
  sleep 1
done
kill -0 "${SUP_PID}" 2>/dev/null && fail "superviseur encore vivant après stop"
[ ! -f "${APP}/data/tcm.pid" ] || fail "fichier PID superviseur non nettoyé"
[ ! -f "${APP}/data/tcm-node.pid" ] || fail "fichier PID node non nettoyé"

echo "SMOKE MANAGER PASS"
