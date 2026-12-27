# Règles de session Arena — repo JCVERSA/takeacontrol-mcp

Instructions permanentes de l'owner (enregistrées le 27/12/2026, valables pour
toutes les sessions Arena sur ce repo), adaptées depuis les règles du repo
`JCVERSA/nebula-p` (`ARENA_RULES.md`) :

## Pull requests et branches

1. **Ne jamais ouvrir de pull request.**
2. **Ne jamais fermer une pull request existante.** (Aucune PR n'existe sur ce
   repo à ce jour — si une PR est ouverte par l'owner, on n'y touche pas.)
3. **Ne jamais merger la branche de travail.** `arena/65178950-takeacontrol-mcp`
   EST la branche principale de fait : tout le travail se committe et se pousse
   dessus, directement. Pas de merge, pas de rebase vers une autre branche,
   pas de squash.

La branche `arena/65178950-takeacontrol-mcp` porte l'ensemble du projet
(serveur MCP Node, helpers Python, installateur, CI) — c'est la seule branche
de travail vivante.

## Sync vers la branche de production (`main`)

4. **Après chaque mise à jour livrée sur `arena/65178950-takeacontrol-mcp`**,
   synchroniser la branche `main` de `JCVERSA/takeacontrol-mcp` — c'est la
   branche de déploiement : c'est elle que l'owner clone/pull sur le VPS avant
   de lancer `install.sh`. Le sync canonique se fait **depuis le PC de
   l'owner** (format repris de nebula-p, décision owner) :

   ```
   cd <clone local de takeacontrol-mcp>; git fetch https://github.com/JCVERSA/takeacontrol-mcp.git arena/65178950-takeacontrol-mcp; git rev-parse --short FETCH_HEAD; git read-tree -u --reset FETCH_HEAD; git status; git commit -m "sync (<résumé court>)"; git push origin main
   ```

   Le hash affiché par `git rev-parse --short` doit correspondre à celui du
   rapport de session — sinon, ne pas pousser (arbre en cours de mise à jour).

   Message de commit : `sync (<résumé>)` — ex. `sync (lockfile npm ci,
   blocage .env.*, CI + tests helpers)`.

   Note (vérifié le 27/12/2026) : le token Arena a bien un droit push/admin
   sur CE repo — un sync depuis une session Arena est donc techniquement
   possible, mais il reste soumis au même format canonique ci-dessus (avec
   le rev-parse avant le read-tree) et à la décision de l'owner dans la
   session concernée.

   Puis, sur le VPS (dans le clone du repo) :

   ```
   git pull
   sudo ./install.sh
   sudo systemctl restart nebula-vps-mcp
   curl http://127.0.0.1:8787/health
   ```

   `install.sh` préserve une configuration `/etc/nebula-vps-mcp/` existante
   (vérifié dans le code) ; le restart explicite est nécessaire pour recharger
   le code à jour dans le service systemd déjà en cours d'exécution.

   Dernier sync prod connu : **aucun** — `main` est toujours au commit initial
   `54ac095` (vérifié le 27/12/2026). En attente : premier sync complet de
   l'arbre `arena/65178950-takeacontrol-mcp` (inclut les correctifs F1–F3 de
   l'audit Fast Track déjà livrés sur la branche).
