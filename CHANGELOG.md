# Changelog

## Unreleased

### Added
- Agent Skill `using-nebula-mcp` (`skills/using-nebula-mcp/`, zip
  `skills/using-nebula-mcp.zip`) : apprend à Claude à bien utiliser ce MCP —
  modèle deux zones (lecture/approbation vs workspace direct), jobs de fond
  pour les longues tâches, protocoles `APPLIQUER <id>` et
  `CONFIRMER <action> <service>`, recettes d'installation dans le workspace
  (venv/faster-whisper, FFmpeg statique BtbN, HyperFrames) ; test garde-fou
  de synchronisation avec les outils enregistrés.
- Raccourcis terminaux `tcm approve` / `tcm reject` : sélection d'une
  demande en attente par numéro ou ID (automatique si une seule), puis le
  même script `nebula-mcp-approve` avec diff et confirmation tapée
  `APPLIQUER <ID>`. L'approbation reste hors MCP, dans le terminal de
  l'opérateur — seule la recherche manuelle de l'ID disparaît.
- Exécution workspace sans plafonds internes, à la demande de l'opérateur
  (« le workspace que je lui donne, sans restriction ») : plus de limite de
  délai (120 s, puis 600 s — `timeout_seconds` libre, omis = sans limite),
  plus de liste de commandes autorisées ni d'extensions pour les scripts
  (tout fichier exécutable/shebang inclus), et une sortie trop longue
  tronque seulement la capture retournée sans tuer le processus, qui va
  jusqu'au bout. Le timeout socket HTTP des appels authentifiés est levé
  pour ne pas couper une exécution longue. Reste assumé : même utilisateur
  que le serveur, pas de bac à sable OS (voir SECURITY.md).
- Jobs de fond workspace (`start_workspace_job` / `get_workspace_job` /
  `list_workspace_jobs` / `cancel_workspace_job`, opt-in
  `MCP_WORKSPACE_EXEC=1`) : processus détachés dont l'état et la sortie
  sont persistés dans `workspace/.jobs/` — ils survivent aux coupures
  client/proxy (limites claude.ai ~60 s mesurées / 240 s documentées,
  Cloudflare 125 s) et aux redémarrages du serveur. Extension **MCP Tasks**
  officielle (`io.modelcontextprotocol/tasks`, expérimentale, SDK 2.6.0) :
  si le client la déclare, `run_workspace_script`/`run_workspace_command`
  retournent un handle de tâche immédiat adossé au même job, avec store
  durable. Capture synchrone ramenée à 60 000 octets/flux pour rester sous
  la limite de résultat claude.ai (~150 000 caractères), processus toujours
  non tué.
- Approbation par chat optionnelle (`MCP_CHAT_APPROVAL=1`, désactivée par
  défaut, superviseur uniquement) : outils MCP `approve_pending_change` /
  `reject_pending_change` relayant la confirmation tapée « APPLIQUER <ID> »
  dans la conversation vers le même approbateur local (revalidation,
  sauvegarde, journal). Le terminal reste la voie recommandée pour les
  changements sensibles ; en mode systemd le chat refuse explicitement.
- Workspace dédié de l'agent hors dépôt (`claude-workspace` en
  superviseur, `/var/lib/nebula-vps-mcp/workspace` en systemd,
  `MCP_WORKSPACE_DIR`) : page fichiers sur `/workspace` (dépôt et
  téléchargement authentifiés, ZIP/binaires inclus, confinés au
  workspace), lecture de ZIP en mémoire sans extraction
  (`list_zip_archive` / `read_zip_entry`, bornes strictes), et — opt-in
  `MCP_WORKSPACE_EXEC=1` — écriture/suppression directes et exécution de
  scripts/commandes sans plafond interne dans ce dossier comme cwd
  (même utilisateur que le serveur : voir SECURITY.md).
- Installation en une ligne (`scripts/install.sh`, `curl … | sh`) idempotente,
  pour VPS systemd comme pour conteneur/sandbox : installe Node 22 si besoin,
  clone en fast-forward, dépendances à heap plafonné, crée la commande `tcm`.
- Manager `tcm` (`manage.sh`) : install/update/start/stop/restart/status/
  logs/env/doctor/clean/watchdog, détection auto systemd vs superviseur
  conteneur (mode superviseur sans systemd, données locales dans `./data/`).
- Watchdog anti-OOM porté de nebula-p/ncrafto : heap V8 déduite du cgroup,
  `MALLOC_ARENA_MAX=2`, superviseur à redémarrage borné journalisé,
  détection des OOM-kills kernel, verrous anti-double-démarrage, doctor
  qui prouve la protection sur le processus réel. Smoke test du cycle de
  vie complet en CI (`test/manage-smoke.sh`).

### Security
- Journal d'audit local des appels MCP (JSON par ligne : outil, cible
  resumée, résultat, durée — sans contenus, confirmations ni clé API) dans
  `/var/lib/nebula-vps-mcp/audit.log`, et procédure documentée de rotation
  de la clé API dans le README.
- Dependances reproductibles : `package-lock.json` commite, installation par
  `npm ci --ignore-scripts` (plus d'installation root non figee).
- Fichiers d'environnement bloques dans toutes leurs variantes (.env.*,
  *.env, .envrc), en parite entre le serveur Node et l'approbateur Python.
- Regle « chemin sensible » unifiee JS/Python (segments exacts, .config/gcloud,
  suffixes .pem/.key/.p12/.pfx).
- Diagnostic Docker en lecture seule via un helper root a commande fixe ;
  le user du service n'a pas acces au socket Docker.
- CI GitHub Actions (check, tests JS/Python) et tests des helpers root.

### Fixed
- CLI d'approbation : les rejets sont désormais journalisés dans
  `approvals.log` comme les applications (avant : seule l'application
  était tracée, le rejet ne laissait que le fichier `processed/`).
- CLI d'approbation : un répertoire parent non inscriptible (ex. `/srv`
  en lecture seule pour l'utilisateur du sandbox) produisait un traceback
  *après* la confirmation tapée ; il est désormais détecté avant, avec
  une erreur explicite et rien d'appliqué.
- CLI d'approbation : une racine autorisée configurée mais absente de la
  machine (ex. `/var/www` dans un sandbox) faisait planter `approve` en
  traceback ; les racines absentes sont désormais ignorées, et un fichier
  de racines introuvable donne une erreur explicite sans rien appliquer.
- Diagnostic Docker : une sortie vide (`docker ps` OK, aucun conteneur
  démarré) est désormais expliquée explicitement au lieu du
  « (aucune sortie) » générique, pour éviter l'ambiguïté côté client MCP.
- CLI d'approbation (`nebula-mcp-approve`) utilisable en mode
  clone/superviseur : lancé depuis le dépôt, il vise `data/approvals`
  (sans root, avec confirmation tapée) au lieu des chemins systemd codés
  en dur ; hors clone, l'exigence root et les chemins `/var/lib/...` sont
  inchangés. Sans ce correctif, impossible d'approuver une demande mise
  en file dans un sandbox.
- Diagnostic Docker en mode superviseur/sandbox : le helper root
  `/usr/local/sbin/nebula-mcp-docker` n'existe qu'en installation systemd ;
  repli sans sudo sur le CLI docker du même utilisateur (mêmes arguments
  fixes), avec erreur explicite si Docker est réellement absent.
- Derrière un proxy qui réécrit le Host (proxy de port sandbox type
  instabox : Host reçu `127.0.0.1:8787` au lieu du hostname public), le
  serveur accepte désormais l'hôte transmis (`X-Forwarded-Host` /
  `Forwarded`) et les hôtes loopback ; authentification Bearer et contrôle
  d'Origin inchangés. Sans ce correctif, tout le trafic public était
  refusé en 403 malgré une clé valide, et le connecteur Claude échouait.
- Les refus d'accès HTTP (host, origin, authentification, rate-limit) sont
  journalisés avec la raison et les en-têtes host/origin reçus (jamais la
  clé), pour diagnostiquer un connecteur refusé sans deviner.
- Verrous du manager ancrés dans le clone (`.tcm-locks/`) plutôt que sur
  `$TMPDIR`, dont la valeur varie selon les plateformes (sandbox) et
  rendait les verrous introuvables ; un échec de création de verrou est
  désormais distingué d'un verrou déjà tenu.
- Verrous imbriqués du manager (update → start, watchdog → start) : tous
  les verrous pris sont libérés à la sortie, plus de verrou orphelin qui
  bloquait l'`update` suivant pendant jusqu'à 15 minutes.
- Le superviseur recharge le `.env` à chaque relance du serveur et
  `tcm start` converge : si un superviseur tourne mais que le serveur est
  injoignable (crash-loop, config corrigée entre-temps), il est redémarré
  au lieu d'un simple « déjà en cours » bloquant.
- `MCP_PUBLIC_HOST` est normalisé par le manager (une URL complète collée
  comme `https://mon-hote/...` devient le hostname nu attendu par le
  serveur) ; la fin de l'assistant `tcm env`, de `tcm install` et de
  l'installateur one-line affiche l'URL MCP et la clé API ; en mode
  conteneur, `MCP_HOST=0.0.0.0` par défaut (joignable via le proxy du
  sandbox).
- Les erreurs d'outils MCP sont signalees avec `isError` au lieu d'etre
  renvoyees comme un contenu normal ; les commandes en echec ne sont plus
  deguisees en sortie reussie.
- Les demandes de modification expirees sont filtrees et purgees.
- Validation des variables numeriques (rate-limit, tailles max) et arret
  gracieux du serveur HTTP awaité avant fermeture.

## 0.1.0

- Version initiale : serveur MCP distant (Claude Web via Cloudflare Tunnel)
  pour administrer un VPS Debian — supervision, services systemd bornes,
  lecture de fichiers en racines autorisees, modifications uniquement apres
  validation locale SSH avec diff et sauvegarde.
