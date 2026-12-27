# Nebula VPS MCP

Connecteur MCP distant pour administrer un VPS Debian 12 depuis **Claude Web**, publié par ton **Cloudflare Tunnel existant**.

Dépôt : https://github.com/JCVERSA/takeacontrol-mcp

## Fonctionnalités

- Supervision CPU, mémoire, uptime et stockage.
- Diagnostics prédéfinis : mémoire, uptime, services en échec, processus et Docker.
- Lecture des services systemd, état, démarrage, arrêt, redémarrage et journaux pour les unités explicitement autorisées.
- Navigation et lecture des fichiers dans des racines explicitement autorisées.
- Consultation de l'état Git d'un dépôt.
- Modifications et retraits de fichiers préparés par Claude, mais appliqués seulement après validation interactive locale en SSH avec affichage du diff et sauvegarde.

Aucun outil de shell arbitraire n'est exposé. Le serveur fonctionne sous un compte système non privilégié. Les opérations systemd passent par un helper root avec liste d'autorisation.

## Installation rapide

### En une ligne (VPS systemd ou conteneur/sandbox)

\`\`\`bash
curl -fsSL "https://raw.githubusercontent.com/JCVERSA/takeacontrol-mcp/arena/65178950-takeacontrol-mcp/scripts/install.sh" | sh
\`\`\`

En interactif (assistant de configuration à la fin) :

\`\`\`bash
sh -c "$(curl -fsSL https://raw.githubusercontent.com/JCVERSA/takeacontrol-mcp/arena/65178950-takeacontrol-mcp/scripts/install.sh)"
\`\`\`

L'installateur est idempotent (le relancer met à jour) : il installe Node.js 22 si besoin (root + apt), clone la branche `arena/65178950-takeacontrol-mcp` (`TCM_BRANCH=main` pour la branche de production), installe les dépendances avec un heap plafonné, crée la commande **`tcm`**, puis détecte l'environnement :

- **systemd présent** : délègue à l'installateur systemd historique ci-dessous (service sur `127.0.0.1:8787`, config dans `/etc/nebula-vps-mcp/`).
- **Conteneur/sandbox sans systemd** : mode superviseur dans le clone — `.env` local, données dans `./data/`, superviseur détaché avec redémarrage borné et watchdog cron. Aucun Docker-in-Docker requis.

Ensuite : `tcm env` (hôte public), `tcm doctor`, `tcm start`. La clé API générée est à conserver dans un gestionnaire de mots de passe (`tcm env get MCP_API_KEY --reveal`).

### Manager `tcm`

| Commande | Rôle |
|---|---|
| `tcm install` | (Ré)installe dépendances, commande `tcm` et données selon le mode |
| `tcm update` | Verrou anti-batch → `git pull --ff-only` → deps → restart |
| `tcm start/stop/restart` | Cycle de vie (systemd ou superviseur) |
| `tcm status` | Processus, RAM vs plafond cgroup, santé locale/publique, audit |
| `tcm logs [filtre]` | Logs en direct (journal systemd ou `data/tcm.log` + `watchdog.log`) |
| `tcm env [list\|get\|set\|unset]` | Configuration (assistant interactif, secrets masqués) |
| `tcm doctor` | Diagnostic complet, avec preuve de la protection anti-OOM active |
| `tcm clean` | Purge demandes expirées, verrous périmés, temporaires |
| `tcm watchdog` | Relance si arrêté (pour cron, `* * * * *`) |

Protection anti-OOM (portée de nebula-p) : heap V8 plafonnée selon la limite mémoire du cgroup (`--max-old-space-size`), `MALLOC_ARENA_MAX=2`, superviseur qui redémarre le serveur à backoff borné en journalisant chaque sortie (y compris les OOM-kills du kernel, détectés via `memory.events`), watchdog cron avec verrou anti-double-démarrage.

### Installation systemd manuelle (classique)

Prérequis : Debian 12, Node.js 22 ou plus, npm, systemd, sudo, openssl, Python 3 et cloudflared déjà installé/connecté.

\`\`\`bash
git clone https://github.com/JCVERSA/takeacontrol-mcp.git
cd takeacontrol-mcp
sudo ./install.sh
\`\`\`

L'installateur demande le hostname public, par exemple mcp.ton-domaine.com, génère une clé API aléatoire et démarre le service sur 127.0.0.1:8787.

## Cloudflare Tunnel

Dans le tunnel existant, ajoute une route **Published application** :

| Champ | Valeur |
|---|---|
| Hostname | mcp.ton-domaine.com |
| Service | http://127.0.0.1:8787 |

N'ouvre pas le port 8787 sur Internet. En mode systemd, le serveur écoute seulement sur loopback. En mode superviseur/conteneur, il écoute sur `0.0.0.0` dans le conteneur (pour être joignable via une publication de port ou un tunnel latéral) : ne publie le port que si nécessaire — l'authentification Bearer et le contrôle Host/Origin restent obligatoires dans les deux modes.

- Santé locale : curl http://127.0.0.1:8787/health
- Santé publique : curl https://mcp.ton-domaine.com/health
- Endpoint MCP : https://mcp.ton-domaine.com/mcp

## Configurer les accès

### Racines de fichiers

\`\`\`bash
sudo nano /etc/nebula-vps-mcp/allowed-paths
\`\`\`

Une racine autorisée par ligne. Commence par des chemins précis comme /opt/mes-projets, /srv ou /var/www. Évite / et /root. Les secrets usuels (.env, clés privées, .ssh, credentials) sont bloqués.

### Services systemd

Repère les noms réels :

\`\`\`bash
systemctl list-units --type=service --all --no-pager
\`\`\`

Puis ajoute uniquement les services que Claude peut gérer :

\`\`\`bash
sudo nano /etc/nebula-vps-mcp/services.allow
\`\`\`

Exemples à adapter : cloudflared.service, nv.service, ncraft.service.

Redémarre le MCP après toute modification de configuration :

\`\`\`bash
sudo systemctl restart nebula-vps-mcp
\`\`\`

## Connecter Claude Web

Dans **Claude → Settings → Connectors → Add → Custom connector** :

- Nom : Nebula VPS
- URL : https://mcp.ton-domaine.com/mcp
- Authentification : API key
- En-tête : Authorization: Bearer
- Valeur : la clé générée par l'installateur

Active le connecteur uniquement dans les conversations où tu veux administrer ton VPS. Demande une confirmation explicite avant toute action qui modifie l'état d'un service.

## Valider une modification de fichier

Claude ne modifie pas directement les fichiers. Il crée une demande en attente. Depuis une session SSH :

\`\`\`bash
sudo nebula-mcp-approve list
sudo nebula-mcp-approve show ID_DE_LA_DEMANDE
sudo nebula-mcp-approve approve ID_DE_LA_DEMANDE
\`\`\`

La commande approve affiche le diff et exige de saisir exactement APPLIQUER <ID>. Les versions précédentes sont sauvegardées dans /var/lib/nebula-vps-mcp/backups/. Une suppression validée déplace le fichier vers les sauvegardes au lieu de le détruire définitivement.

Pour rejeter :

\`\`\`bash
sudo nebula-mcp-approve reject ID_DE_LA_DEMANDE
\`\`\`

Les demandes expirent après 24 heures.

## Outils MCP

| Outil | Fonction |
|---|---|
| server_overview | CPU, RAM, OS, uptime |
| disk_usage | Stockage |
| run_diagnostic | Diagnostic prédéfini |
| list_system_services | Liste systemd |
| service_action | Statut/start/stop/restart d'un service autorisé |
| service_logs | Journaux d'un service autorisé |
| list_allowed_roots | Racines autorisées |
| list_directory | Parcourir un répertoire autorisé |
| read_file | Lire un fichier non sensible |
| git_status | État Git en lecture seule |
| request_file_change | Préparer une modification soumise à approbation |
| request_file_removal | Préparer un retrait sauvegardé |
| list_pending_file_changes | Voir les demandes en attente |

## Exploitation

\`\`\`bash
sudo systemctl status nebula-vps-mcp
sudo journalctl -u nebula-vps-mcp -n 100 --no-pager
sudo systemctl restart nebula-vps-mcp
\`\`\`

### Journal d'audit des appels MCP

Chaque appel d'outil est ajouté au journal local `/var/lib/nebula-vps-mcp/audit.log`
(une ligne JSON par appel : heure, outil, cible résumée — chemin, service,
diagnostic — résultat `ok`/`error`, durée). Le contenu des fichiers, la
confirmation utilisateur et la clé API ne sont jamais journalisés. Le chemin
est réglable via `MCP_AUDIT_LOG_FILE` dans `/etc/nebula-vps-mcp/.env`.

\`\`\`bash
sudo tail -f /var/lib/nebula-vps-mcp/audit.log
sudo jq -c 'select(.result == "error")' /var/lib/nebula-vps-mcp/audit.log
\`\`\`

Le fichier grossit à chaque appel : prévois une rotation (par exemple
logrotate sur `/var/lib/nebula-vps-mcp/audit.log`, ou copie horodatée suivie
d'une troncature par l'opérateur local).

### Rotation de la clé API

À faire immédiatement si la clé passe dans un journal, un chat ou un dépôt,
et régulièrement par hygiène. La rotation invalide l'ancienne clé dès le
redémarrage du service.

\`\`\`bash
# 1. Générer la nouvelle clé (64 caractères hexadécimaux)
openssl rand -hex 32

# 2. Remplacer MCP_API_KEY dans la configuration du service
sudo nano /etc/nebula-vps-mcp/.env

# 3. Redémarrer le service
sudo systemctl restart nebula-vps-mcp

# 4. Vérifier la santé locale
curl http://127.0.0.1:8787/health

# 5. Mettre à jour le connecteur dans Claude (Settings → Connectors →
#    Nebula VPS) avec la nouvelle valeur Authorization: Bearer.
\`\`\`

Si la clé est compromise, déconnecte d'abord le connecteur Claude (ou coupe
le service par `sudo systemctl stop nebula-vps-mcp`), puis effectue la
rotation ci-dessus avant de reconnecter.

## Sécurité

- Garde la clé API secrète et fais-la tourner si elle est exposée (voir « Rotation de la clé API » plus haut).
- N'expose jamais directement le port 8787.
- Garde les racines et services autorisés aussi restreints que possible.
- Ne donne pas au compte nebula-mcp un shell ou un accès root.
- Les modifications de fichiers nécessitent une validation SSH locale avec diff visible.
- Les actions systemd non consultatives exigent une confirmation explicite dans l'appel MCP.
- Consulte SECURITY.md avant d'installer sur un serveur sensible.
