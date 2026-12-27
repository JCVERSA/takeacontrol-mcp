# Nebula VPS MCP — `tcm`

[![CI](https://github.com/JCVERSA/takeacontrol-mcp/actions/workflows/ci.yml/badge.svg?branch=arena%2F65178950-takeacontrol-mcp)](https://github.com/JCVERSA/takeacontrol-mcp/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/Node-%3E%3D%2022-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green)](LICENSE)

**Administre ton VPS Debian depuis Claude Web** — supervision, services systemd bornés, lecture de fichiers en racines autorisées, et modifications de fichiers uniquement après validation locale en SSH avec diff visible et sauvegarde. Un seul dépôt, une seule commande : `tcm`.

[Features](#features) · [Quick Start](#quick-start) · [MCP Tools](#mcp-tools) · [Configuration](#configuration) · [Manage](#manage-your-installation) · [Security](#security) · [Development](#development)

## Features

- **Aucun shell arbitraire exposé.** Les 13 outils MCP sont des lectures fixes (supervision, diagnostics prédéfinis, journaux) ou passent par des helpers root à commande fixe et liste d'autorisation.
- **Écritures différées.** Claude prépare les modifications/suppressions ; rien n'est appliqué sans validation SSH locale (`nebula-mcp-approve`) avec diff affiché, confirmation tapée et sauvegarde horodatée.
- **Authentification stricte.** Clé API Bearer longue comparée en temps constant, contrôle du Host public et de l'Origin, rate-limit, service sur loopback derrière ton tunnel Cloudflare existant.
- **Journal d'audit local.** Chaque appel d'outil est journalisé (outil, cible, résultat, durée) — jamais de contenu de fichier, de confirmation ni de clé.
- **Anti-OOM intégré.** Pour survivre aux conteneurs serrés : heap V8 plafonnée selon le plafond mémoire du cgroup, `MALLOC_ARENA_MAX=2`, superviseur à redémarrage borné, watchdog cron avec verrous anti-double-démarrage (patterns nebula-p/ncrafto).
- **Deux modes, une commande.** systemd sur VPS classique, superviseur détaché dans un conteneur/sandbox sans systemd — détectés automatiquement, pilotés par le même `tcm`.

## Quick Start

### 1. Install

> ⚠️ `github.com/JCVERSA/takeacontrol-mcp` est le seul dépôt officiel de `tcm`. N'installe pas `tcm` depuis un fork lookalike et n'exécute que les commandes de ce README.

Linux (VPS **et** conteneur/sandbox) :

```
curl -fsSL "https://raw.githubusercontent.com/JCVERSA/takeacontrol-mcp/arena/65178950-takeacontrol-mcp/scripts/install.sh" | sh
```

En interactif (recommandé — assistant de configuration à la fin) :

```
sh -c "$(curl -fsSL https://raw.githubusercontent.com/JCVERSA/takeacontrol-mcp/arena/65178950-takeacontrol-mcp/scripts/install.sh)"
```

L'installeur est **idempotent** : le relancer met à jour l'installation. Il installe Node.js 22 si nécessaire (root + apt uniquement), clone la branche `arena/65178950-takeacontrol-mcp` (`TCM_BRANCH=main` pour la branche de production), installe les dépendances avec un heap plafonné et crée la commande `tcm` disponible partout.

Prérequis non-root (conteneur utilisateur) : `git`, `curl`, Node.js ≥ 22 et Python 3 (helpers d'approbation) déjà présents.

### 2. Configure the public host

```
tcm env set MCP_PUBLIC_HOST mcp.ton-domaine.com
```

Colle le hostname seul ou l'**URL complète** (`https://…`) : elle est normalisée automatiquement en hostname nu. En mode conteneur, l'assistant propose `MCP_HOST=0.0.0.0` (joignable via le proxy de port de ton sandbox).

L'installeur a généré une clé API aléatoire et l'a écrite dans la configuration (`.env` du clone en mode conteneur, `/etc/nebula-vps-mcp/.env` en mode systemd). À la fin de l'assistant comme de l'installation, ton **URL MCP** et ta **clé** s'affichent dans le terminal — copie-les dans un gestionnaire de mots de passe, et seulement en local, jamais dans un chat ou un dépôt :

```
tcm env get MCP_API_KEY --reveal
```

Conserve-la dans un gestionnaire de mots de passe. L'assistant complet (hôte, port, régénération de clé) : `tcm env`.

### 3. Start

```
tcm start
tcm doctor
```

Le serveur écoute sur le port **8787** (endpoint `/mcp`, santé sur `/health`) : sur `127.0.0.1` en mode systemd, sur `0.0.0.0` dans le conteneur en mode superviseur (publication de port) — voir [Configuration](#configuration). Au démarrage, `tcm start` affiche les URLs locale et publique prêtes à coller dans le connecteur Claude.

### 4. Publish with a Cloudflare Tunnel

Dans ton tunnel existant, ajoute une route **Published application** :

| Champ | Valeur |
|---|---|
| Hostname | `mcp.ton-domaine.com` |
| Service | `http://127.0.0.1:8787` |

N'ouvre jamais le port 8787 directement sur Internet. Vérifie ensuite :

```
curl http://127.0.0.1:8787/health
curl https://mcp.ton-domaine.com/health
```

### 5. Connect Claude Web

Dans **Claude → Settings → Connectors → Add → Custom connector** :

- Nom : `Nebula VPS`
- URL : `https://mcp.ton-domaine.com/mcp`
- Authentification : API key — en-tête `Authorization: Bearer`, valeur : la clé générée à l'étape 2

Active le connecteur uniquement dans les conversations où tu veux administrer le VPS. Demande une confirmation explicite à Claude avant toute action qui modifie l'état d'un service ou prépare un changement de fichier.

## MCP Tools

| Outil | Rôle |
|---|---|
| `server_overview` | OS, uptime, CPU, charge, mémoire (lecture seule) |
| `disk_usage` | Utilisation des disques et systèmes de fichiers |
| `run_diagnostic` | Diagnostic prédéfini : `memory`, `uptime`, `failed_services`, `processes`, `docker` |
| `list_system_services` | Liste les unités systemd (filtre optionnel) |
| `service_action` | `status`/`start`/`stop`/`restart` d'un service **autorisé** (confirmation littérale requise pour les actions) |
| `service_logs` | Journaux d'un service autorisé (≤ 200 lignes) |
| `list_allowed_roots` | Racines de fichiers consultables |
| `list_directory` | Lister un répertoire autorisé (symlinks et sensibles masqués) |
| `read_file` | Lire un fichier non sensible (≤ 256 Ko, binaires refusés) |
| `git_status` | `git status` en lecture seule dans un dépôt autorisé |
| `request_file_change` | Préparer une création/modification (approbation SSH requise) |
| `request_file_removal` | Préparer un retrait (sauvegardé à l'approbation, jamais détruit) |
| `list_pending_file_changes` | Demandes en attente (les expirées > 24 h sont purgées) |
| `approve_pending_change` | (Optionnel, `MCP_CHAT_APPROVAL=1`) Applique une demande en attente après confirmation tapée dans le chat |
| `reject_pending_change` | (Optionnel, `MCP_CHAT_APPROVAL=1`) Rejette une demande en attente |
| `list_workspace` | Liste le workspace dédié de l'agent (dossier séparé du dépôt) |
| `list_zip_archive / read_zip_entry` | Liste un ZIP et lit un fichier texte dedans, en mémoire sans extraction |
| `workspace_write_file / workspace_delete_file` | (Optionnel, `MCP_WORKSPACE_EXEC=1`) Écrit/supprime dans le workspace seul (corbeille `.trash`) |
| `run_workspace_script / run_workspace_command` | (Optionnel, `MCP_WORKSPACE_EXEC=1`) Lance un script ou n'importe quelle commande dans le workspace, sans plafond interne de délai ni de commandes ; si le client déclare l'extension MCP Tasks, l'appel retourne un handle de tâche au lieu d'attendre |
| `start_workspace_job / get_workspace_job / list_workspace_jobs / cancel_workspace_job` | (Optionnel, `MCP_WORKSPACE_EXEC=1`) Jobs de fond dans le workspace (logs `.jobs/<id>.log`) pour les tâches longues : démarrage immédiat, suivi par polling, annulation — le processus survit aux coupures client/proxy et aux redémarrages du serveur |

Valider une demande préparée, depuis une session SSH :

```bash
sudo nebula-mcp-approve list
sudo nebula-mcp-approve show ID_DE_LA_DEMANDE
sudo nebula-mcp-approve approve ID_DE_LA_DEMANDE   # tape exactement : APPLIQUER <ID>
sudo nebula-mcp-approve reject ID_DE_LA_DEMANDE    # pour rejeter
```

En mode superviseur/conteneur (sandbox), pas de root ni de `/var/lib/...` : depuis la racine du clone, `./scripts/nebula-mcp-approve list` (mêmes sous-commandes) lit les demandes dans `data/approvals` et les sauvegardes dans `data/backups`, avec la même confirmation tapée. Si `MCP_CHAT_APPROVAL=1` (optionnel, mode superviseur uniquement), la même confirmation tapée dans la conversation Claude suffit : Claude relaie `APPLIQUER <ID>` à l'outil `approve_pending_change`, qui fait appliquer par ce même approbateur local (revalidation, sauvegarde, journal) — le terminal reste recommandé pour les changements sensibles. Raccourci équivalent dans les deux modes : `tcm approve` (une seule demande en attente = sélection automatique, sinon choix par numéro) et `tcm reject` — le diff et la confirmation tapée `APPLIQUER <ID>` restent affichés par le même script, toujours depuis ton terminal, jamais depuis Claude.

**Workspace dédié à l'agent.** En plus des racines ci-dessus, Claude dispose d'un dossier de travail séparé du dépôt (`claude-workspace` à côté du clone en mode superviseur, `/var/lib/nebula-vps-mcp/workspace` en systemd, surchargeable par `MCP_WORKSPACE_DIR`) : la page `<URL publique>/workspace` (clé API requise, jamais en URL) permet d'y déposer et télécharger des fichiers — ZIP et binaires inclus — et Claude peut lister/lire les ZIP en mémoire (`list_zip_archive`, `read_zip_entry`) sans les extraire sur le disque. Avec `MCP_WORKSPACE_EXEC=1` (optionnel), Claude peut en outre écrire/supprimer des fichiers et lancer des scripts ou n'importe quelle commande **dans ce seul dossier** comme cwd, sans plafond interne de délai ni liste de commandes (seule la sortie *retournée* est tronquée, le processus va jusqu'au bout). Pour les tâches longues, deux voies évitent de tenir la connexion ouverte au-delà des limites du client Muse et des proxys (Cloudflare : 125 s) : les **jobs de fond** (`start_workspace_job` → `get_workspace_job`, journal `.jobs/<id>.log`, survie aux redémarrages) et, si le client déclare l'extension **MCP Tasks** (`io.modelcontextprotocol/tasks`, expérimentale), un handle de tâche retourné immédiatement par `run_workspace_*` avec polling `tasks/get` — notre store Tasks est durable et adossé aux mêmes jobs. Voir la section Sécurité avant d'activer.

**Skill pour Claude.** Un Agent Skill prêt à l'emploi apprend à Claude à bien utiliser ce MCP (modèle deux zones, jobs de fond pour les tâches longues, protocoles de confirmation exacts, installs dans le workspace, pièges secrets/injection) : dossier `skills/using-nebula-mcp/` (`SKILL.md` + `references/tools.md` + `references/recipes.md`) et zip prêt à téléverser dans Claude (`skills/using-nebula-mcp.zip`, dossier du skill au premier niveau de l'archive). Alternative sans téléversement : demander à Claude de lire `skills/using-nebula-mcp/SKILL.md` dans le clone au début de la session — un test garde la doc synchronisée avec les outils réellement enregistrés.

Les versions précédentes sont sauvegardées dans le dossier de backups de l'état du service ; chaque décision est journalisée dans `/var/log/nebula-vps-mcp-approvals.log` (mode systemd).

## Configuration

| Variable | Rôle | Défaut (exemple) |
|---|---|---|
| `MCP_PUBLIC_HOST` | Hôte public exact du connecteur (sans `https://`) | `mcp.example.com` |
| `MCP_PORT` | Port d'écoute | `8787` |
| `MCP_HOST` | Interface d'écoute (`127.0.0.1` systemd, `0.0.0.0` conteneur) | selon mode |
| `MCP_PATH` | Chemin de l'endpoint MCP | `/mcp` |
| `MCP_API_KEY` | Clé Bearer (≥ 40 caractères, générée à l'installation) | — |
| `MCP_ALLOWED_PATHS_FILE` | Racines fichiers autorisées (1 par ligne) | `/etc/nebula-vps-mcp/allowed-paths` ou `data/allowed-paths` |
| `MCP_ALLOWED_SERVICES_FILE` | Services systemd autorisés (1 par ligne) | `/etc/nebula-vps-mcp/services.allow` ou `data/services.allow` |
| `MCP_APPROVALS_DIR` | Demandes de modification en attente | `…/approvals` |
| `MCP_CHAT_APPROVAL` | `1` = approbation des changements depuis le chat Claude (confirmation tapée relayée ; superviseur uniquement — voir Sécurité) | désactivé |
| `MCP_WORKSPACE_DIR` | Dossier de travail dédié de l'agent, hors dépôt (page fichiers sur `/workspace`) | selon mode |
| `MCP_WORKSPACE_EXEC` | `1` = écriture directe + exécution de scripts/commandes sans limite interne dans le workspace (cwd = workspace ; voir Sécurité) | désactivé |
| `MCP_AUDIT_LOG_FILE` | Journal d'audit des appels MCP | `…/audit.log` |
| `MCP_MAX_FILE_BYTES` / `MCP_MAX_LOG_LINES` | Bornes de lecture | `262144` / `200` |
| `MCP_RATE_LIMIT_PER_MINUTE` | Limite de requêtes | `120` |
| `TCM_MODE` | `auto` / `systemd` / `supervisor` | `auto` |
| `TCM_BRANCH` | Branche installée/mise à jour | `arena/65178950-takeacontrol-mcp` |
| `TCM_HEAP_MB` | Heap V8 forcée (Mo) | déduite du cgroup, sinon 256 |

Commence par des racines précises (`/opt/mes-projets`, `/srv`, `/var/www`) — évite `/` et `/root` : les secrets usuels (`.env*`, clés privées, `.ssh`, credentials…) sont bloqués, mais une racine large expose plus de surface. Repère les vrais noms d'unités avec `systemctl list-units --type=service --all --no-pager`, puis n'autorise que les services que Claude a le droit de piloter. Redémarre après tout changement : `tcm restart`.

## Manage Your Installation

Vérifie la version installée sans démarrer le service :

```
tcm version
```

### Update

```
tcm update
```

`tcm update` pose un verrou anti-batch, fait un `git pull --ff-only` (un clone avec des changements locaux est préservé, jamais écrasé), réinstalle les dépendances à heap plafonné, puis redémarre. Si `tcm update` est indisponible ou échoue, relance simplement la [commande d'installation](#1-install) — elle est idempotente.

Commandes quotidiennes du manager :

| Commande | Rôle |
|---|---|
| `tcm start / stop / restart` | Cycle de vie (service systemd ou superviseur détaché) |
| `tcm status` | Processus, RAM vs plafond cgroup, santé locale/publique, audit, disque |
| `tcm logs [filtre]` | Logs en direct, éventuellement filtrés (`tcm logs error`) |
| `tcm env [list\|get\|set\|unset]` | Configuration — secrets masqués sauf `get --reveal` |
| `tcm doctor` | Diagnostic complet (Node, clé, hôte, RAM/OOM, heap active…) |
| `tcm clean` | Purge demandes expirées, verrous périmés, temporaires |
| `tcm watchdog` | Relance si arrêté — pour cron (`* * * * * …/tcm watchdog`) |
| `tcm approve [ID\|n°]` | Approuve une demande en attente depuis le terminal (sélection auto si une seule ; diff + confirmation tapée) |
| `tcm reject [ID\|n°]` | Rejette une demande en attente (confirmation `o/N`) |

### Troubleshoot

Pour un problème après installation, lance le diagnostic et joins sa sortie à ton [rapport de bug](https://github.com/JCVERSA/takeacontrol-mcp/issues) — il ne contient aucun secret (la clé n'y figure qu'en longueur) :

```
tcm doctor
tcm status
tcm logs
```

En mode systemd, ajoute `sudo journalctl -u nebula-vps-mcp -n 100 --no-pager`. Si le serveur est arrêté après un OOM-kill, `tcm watchdog` (cron) ou `tcm start` le relance ; `tcm status` affiche le compteur d'OOM-kills du kernel.

### Audit log

Chaque appel d'outil est ajouté au journal local (une ligne JSON : heure, outil, cible résumée, résultat, durée) — `/var/lib/nebula-vps-mcp/audit.log` en mode systemd, `./data/audit.log` en mode superviseur.

```bash
sudo tail -f /var/lib/nebula-vps-mcp/audit.log
sudo jq -c 'select(.result == "error")' /var/lib/nebula-vps-mcp/audit.log
```

Le fichier grossit à chaque appel : prévois une rotation (logrotate, ou copie horodatée + troncature par l'opérateur local). Les demandes de modification approuvables ont leur propre journal : `/var/log/nebula-vps-mcp-approvals.log`.

### Rotate the API key

À faire immédiatement si la clé passe dans un journal, un chat ou un dépôt, et régulièrement par hygiène. La rotation invalide l'ancienne clé dès le redémarrage :

```bash
openssl rand -hex 32                       # 1. nouvelle clé
tcm env set MCP_API_KEY <nouvelle-clé>     # 2. l'enregistrer
tcm restart                                # 3. redémarrer (+ curl /health)
# 4. mettre à jour le connecteur Claude avec la nouvelle valeur Bearer
```

Si la clé est compromise, déconnecte d'abord le connecteur Claude (ou `tcm stop`), puis seulement effectue la rotation avant de reconnecter.

### Uninstall

Arrête tout (`tcm stop`) et déconnecte le connecteur Claude avant de désinstaller.

**Supprime**

- La commande `tcm` et, selon le mode, l'installation du clone
- Mode systemd : le service, la sudoers, les helpers root (`nebula-mcp-systemctl`, `nebula-mcp-docker`, `nebula-mcp-approve` dans `/usr/local/bin`)

```bash
# Mode systemd
sudo systemctl disable --now nebula-vps-mcp
sudo rm /etc/systemd/system/nebula-vps-mcp.service /etc/sudoers.d/nebula-vps-mcp \
        /usr/local/sbin/nebula-mcp-systemctl /usr/local/sbin/nebula-mcp-docker \
        /usr/local/bin/nebula-mcp-approve /usr/local/bin/tcm
sudo systemctl daemon-reload
# Optionnel (config, clé et données perdus) :
sudo rm -rf /opt/nebula-vps-mcp /etc/nebula-vps-mcp /var/lib/nebula-vps-mcp

# Mode superviseur/conteneur
tcm stop
crontab -e   # retire la ligne watchdog pointant sur ce clone
rm ~/takeacontrol-mcp/.local/bin/tcm 2>/dev/null; rm -rf ~/takeacontrol-mcp   # adapte le chemin
```

**Conserve**

- Node.js, git et cloudflared éventuellement installés
- La route Cloudflare Tunnel et le connecteur Claude (à retirer dans leurs interfaces)

## Security

- Garde la clé API secrète ; fais-la tourner si elle est exposée ([procédure](#rotate-the-api-key)).
- N'expose jamais directement le port 8787 ; garde les racines et services autorisés aussi restreints que possible.
- Ne donne pas au compte `nebula-mcp` un shell ou un accès root ; les seuls accès privilégiés sont les helpers root à commande fixe et liste d'autorisation.
- Les modifications de fichiers exigent une validation SSH locale avec diff visible ; les actions systemd non consultatives exigent une confirmation explicite dans l'appel MCP.
- Consulte [SECURITY.md](SECURITY.md) avant d'installer sur un serveur sensible, et coupe le connecteur quand tu ne l'utilises pas.

## Development

Prérequis : Node.js ≥ 22, Python 3.

```bash
npm ci --ignore-scripts
npm run check        # syntaxe des modules JS
npm test             # tests Node (sécurité, commandes, audit)
python3 -m unittest discover -s test -p 'test_*.py' -v   # helpers root Python
bash test/manage-smoke.sh                                # cycle de vie tcm (superviseur)
```

La CI (`.github/workflows/ci.yml`) exécute l'ensemble sur chaque push et pull request. Voir [CHANGELOG.md](CHANGELOG.md) pour l'historique.

## Project Links

- [Report bugs or request features](https://github.com/JCVERSA/takeacontrol-mcp/issues)
- [Security model](SECURITY.md) · [Changelog](CHANGELOG.md)
- Dépôt : https://github.com/JCVERSA/takeacontrol-mcp

## License

MIT. Voir [LICENSE](LICENSE) pour les détails.
