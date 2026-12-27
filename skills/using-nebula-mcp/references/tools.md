# Inventaire des outils Nebula MCP

Serveur `takeacontrol-mcp`. Les outils sont modelés par l'agent ; certains
n'apparaissent que si l'opérateur a activé leur option. Vérifie toujours la
liste réellement exposée avant de supposer un outil présent.

## Toujours disponibles

### Diagnostic (lecture seule)

| Outil | Paramètres | Notes |
|---|---|---|
| `server_overview` | — | OS, uptime, CPU, RAM, charge. |
| `disk_usage` | — | `df -hT` (tmpfs/devtmpfs exclus). |
| `run_diagnostic` | `diagnostic`: `memory` \| `uptime` \| `failed_services` \| `processes` \| `docker` | Commandes fixes, aucun argument libre. `docker` = `ps` en lecture seule via le diagnostic prévu (socket Docker jamais exposé). |
| `list_system_services` | `filter?` | Toutes les unités, filtrées par sous-chaîne. |
| `service_logs` | `service`, `lines?` (défaut 100, max serveur) | Service obligatoirement dans `services.allow` de l'opérateur. |
| `service_action` | `service`, `action`: `status` \| `start` \| `stop` \| `restart`, `user_confirmation?` | Hors liste = refus définitif. `start/stop/restart` exigent la confirmation exacte `CONFIRMER <ACTION> <service>`, déjà demandée explicitement à l'opérateur. |

### Fichiers (racines autorisées, voir `list_allowed_roots`)

| Outil | Paramètres | Notes |
|---|---|---|
| `list_allowed_roots` | — | Racines lisibles + workspace dédié s'il existe. À appeler en premier dans une nouvelle session. |
| `list_directory` | `path` | Liens symboliques et sensibles masqués. |
| `read_file` | `path` | Texte seulement ; binaire refusé ; plafond de taille serveur (défaut 256 Kio). Pour un gros fichier : page web `/workspace` (opérateur) ou lecture par parties via un job dans le workspace. |
| `git_status` | `path` (dossier dépôt) | `git status --short --branch`, ne modifie rien. |

### Modifications hors workspace — toujours via approbation

| Outil | Paramètres | Notes |
|---|---|---|
| `request_file_change` | `path`, `content`, `reason` | Prépare création/modification ; **n'applique rien**. Le résultat donne l'`id` de demande et la voie de validation. |
| `request_file_removal` | `path`, `reason` | Prépare un retrait ; l'application déplace le fichier en sauvegarde (jamais de destruction). |
| `list_pending_file_changes` | — | Demandes en attente (expiration ~24 h). |

### Workspace dédié de l'agent

| Outil | Paramètres | Notes |
|---|---|---|
| `list_workspace` | `path?` (relatif au workspace) | Liste l'espace de travail de l'agent, hors dépôt. |
| `list_zip_archive` | `path` | Contenu d'un ZIP (en mémoire, bornes strictes, rien extrait sur disque). |
| `read_zip_entry` | `path`, `entry` | Entrée texte d'un ZIP ; binaires et entrées sensibles refusés. |

## Si `MCP_WORKSPACE_EXEC=1` (choix de l'opérateur)

Exécution comme l'utilisateur du service, cwd = workspace, `HOME` = workspace,
environnement enfant minimal (jamais les secrets du serveur). Aucun plafond
interne de délai, aucune liste de commandes. Voir `recipes.md` pour les usages longs.

| Outil | Paramètres | Notes |
|---|---|---|
| `workspace_write_file` | `path` (relatif), `content` | Écriture directe dans le workspace (plafond mémoire par écriture, défaut 10 Mio). |
| `workspace_delete_file` | `path` (relatif) | Déplace vers `workspace/.trash/` horodatée : récupérable, à signaler dans le bilan. |
| `run_workspace_script` | `file`, `args?`, `timeout_seconds?` | `.py`/`.js`/`.mjs`/`.sh` via interpréteur ; tout autre fichier régulier exécuté directement (binaire/shebang, `+x` requis). Si le client déclare MCP Tasks → handle de tâche immédiat. |
| `run_workspace_command` | `argv` (≥1), `timeout_seconds?` | argv0 libre : binaire du `PATH` ou chemin relatif/absolu. `sh -c` possible mais à éviter sauf pipes/redirections. Même branche Tasks que ci-dessus. |
| `start_workspace_job` | `argv` **ou** `file`+`args?`, `timeout_seconds?` | Démarre un job détaché, retourne `job_id` immédiatement. Journal `.jobs/<id>.log`, métadonnées `.jobs/<id>.json`. |
| `get_workspace_job` | `job_id`, `max_chars?` (défaut 60000, max 120000) | Statut + queue du journal. `running`/`completed`/`failed`/`cancelled`, codes de sortie. |
| `list_workspace_jobs` | `limit?` (défaut 50) | Jobs récents d'abord ; réconcilie les jobs orphelins d'un redémarrage serveur. |
| `cancel_workspace_job` | `job_id` | SIGKILL du groupe de processus. |

Sortie synchrone tronquée à 60 000 octets par flux (reste sous la limite de
résultat du client) **sans tuer le processus**. Les jobs conservent jusqu'à
16 Mio de journal par job sur disque, puis jettent l'excès.

## Si `MCP_CHAT_APPROVAL=1` (superviseur uniquement)

| Outil | Paramètres | Notes |
|---|---|---|
| `approve_pending_change` | `id`, `confirmation` | À appeler **uniquement** après que l'opérateur a tapé exactement `APPLIQUER <id>` dans la conversation ; retransmettre la phrase telle quelle. En mode systemd (racines `/var/lib/...`), refus explicite : terminal requis. |
| `reject_pending_change` | `id` | Après accord clair de l'opérateur ; déplace la demande en `processed/`, aucun fichier touché. |

## Ce qui n'existe pas (et ne doit pas être contourné)

- Pas de shell libre hors workspace, pas de `sudo`, pas d'installation système (`apt`) : tout s'installe dans le workspace.
- Pas de lecture de secrets (`.env*`, clés, credentials) : refus du serveur, définitif.
- Pas d'écriture directe hors workspace : uniquement le flux demande → approbation.
- Pas de socket Docker, pas de service hors `services.allow`.
- Les appels sont audit-logués (outil, cible résumée, résultat, durée) — jamais les contenus.
