# Changelog

## Unreleased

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
