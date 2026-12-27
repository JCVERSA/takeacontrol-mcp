# Recettes : tâches longues et installations dans le workspace

Tout se passe dans le workspace dédié de l'agent (cwd = workspace,
`HOME` = workspace) : les caches pip/npm/Hugging Face et les environnements
virtuel y restent. Aucun `sudo`/`apt` : on installe en local, jamais « système ».

## Pattern « job long » (installations, rendus, téléchargements)

Les limites du client Muse (doc : 240 s ; mesures communautaires :
~60 s sur claude.ai) et des proxys (Cloudflare : 125 s) coupent l'*attente*
d'un appel synchrone, pas le processus. Pour tout ce qui peut dépasser une
cinquantaine de secondes :

1. `start_workspace_job` avec un argv explicite (évite `sh -c` sauf pipes) :
   - commande : `{ "argv": ["./.venv/bin/pip", "install", "..."] }` (binaire du venv, pas le `pip` système)
   - script : `{ "file": "install.sh" }` ou `{ "file": "transcrire.py", "args": ["audio.mp3"] }`
2. Polling `get_workspace_job` toutes les 5–15 s ; lire `log_tail` pour suivre
   (la queue du journal `.jobs/<job_id>.log`).
3. Fin : vérifier `status` + `exit_code` + la fin du journal avant de déclarer
   succès/échec. Un `failed` avec code ≠ 0 est un vrai échec : lis la queue du
   log, corrige, relance un *nouveau* job (ne relance jamais à l'aveugle un job
   dont le statut est inconnu).
4. `cancel_workspace_job` si la tâche devient inutile ou bloquée ; les jobs
   survivent aux redémarrages du serveur (un job dont le processus est mort
   pendant un redémarrage est réconcilié en `failed` avec une note).

Alternative synchrone : `run_workspace_script`/`run_workspace_command` pour les
commandes courtes. Si ton client déclare l'extension MCP Tasks, ces appels
retournent directement un handle de tâche (`resultType: "task"`) que le client
polle lui-même — ne double pas avec un job manuel dans ce cas.

Timeouts : `timeout_seconds` est *ta* borne optionnelle (le serveur n'en impose
aucune). Ne le mets que si tu veux tuer le processus à échéance fixe.

## Python : venv + faster-whisper (CPU)

```text
job: python3 -m venv .venv
job: ./.venv/bin/pip install --upgrade pip faster-whisper
```

- faster-whisper (CTranslate2) n'a **pas besoin d'un FFmpeg système** : PyAV
  embarque les bibliothèques. CPU : `WhisperModel("small", device="cpu", compute_type="int8")`
  (ou `medium`/`large-v3` selon la RAM/l'espace disque — les modèles se
  téléchargent depuis Hugging Face dans `~/.cache/huggingface`, donc dans le
  workspace ; compte plusieurs Go pour les gros modèles et vérifie `disk_usage`).
- Évite Python 3.13 pour faster-whisper (wheels capricieuses signalées dans la
  communauté) ; 3.11/3.12 sont les valeurs sûres. `python3 --version` d'abord.
- Threads CPU : `OMP_NUM_THREADS=<cœurs> ./.venv/bin/python script.py` (variable
  d'environnement via `sh -c` ou dans le script lui-même avec `os.environ`
  *avant* d'importer faster_whisper).
- Transcription longue (ou modèle qui se télécharge) = job obligatoire.

## FFmpeg : binaire statique dans le workspace

Les builds statiques johnvansickle ne sont plus maintenus ; ffmpeg.org lie
maintenant les builds **BtbN** (Linux x86_64/arm64, GPL, glibc ≥ 2.28) :

1. Choisir une release épinglée sur `github.com/BtbN/FFmpeg-Builds/releases`
   (asset `ffmpeg-n<ver>-linux64-gpl-<ver>.tar.xz` + `SHA256SUMS`), jamais
   « latest » non épinglé pour une recette reproductible.
2. Job de téléchargement + vérification du checksum, extraction dans le
   workspace ; les binaires sont sous `<dossier extrait>/bin/ffmpeg`.
3. Vérifier : `./ffmpeg-n<ver>-linux64-gpl-<ver>/bin/ffmpeg -version` (job court),
   puis l'utiliser par chemin relatif ou absolu dans les argv.
4. Noter dans ton bilan : version épinglée, chemin, checksum vérifié.

## HyperFrames (rendu vidéo HTML → MP4)

Prérequis réels : Node ≥ 22.19, FFmpeg (ci-dessus), Chrome headless shell
épinglé, et `unzip` sur l'hôte pour déplier le Chrome téléchargé.

1. Vérifier d'abord (job court) : `node -v`, `ffmpeg -version` (binaire du
   workspace), `unzip -v`. Sans `unzip` système, pas de contournement par
   contournement : signale-le à l'opérateur (il l'installera sur l'hôte) —
   l'extraction manuelle du cache Chrome est fragile et non supportée ici.
2. Projet dans le workspace, installation en job :
   `npx -y hyperframes init mon-projet` (depuis le workspace), puis
   `npx -y hyperframes browser ensure` (télécharge le Chrome épinglé —
   `HOME` = workspace, donc le cache vit dans le workspace).
3. Rendu = job long : `npx hyperframes render` dans le dossier projet,
   polling `get_workspace_job` ; le MP4 produit reste dans le workspace,
   téléchargeable par l'opérateur via la page `/workspace`. Signale le chemin
   exact de l'artefact, ne tente pas de le coller dans le chat.

## Gros téléchargements et artefacts

- Téléchargements longs : job `curl -L -o <fichier> <URL>` (+ vérification de
  checksum si fournie), jamais d'appel synchrone qui expire au client.
- Binaires produits (vidéo, image, archive) : laisse-les dans le workspace et
  donne le chemin ; l'opérateur les récupère via la page `/workspace`.
  `read_file` refuse les binaires — c'est normal, ne force rien.
- ZIP reçus : `list_zip_archive` puis `read_zip_entry` (texte, en mémoire) ;
  pour extraire pour de vrai, job `unzip`/`python3 -m zipfile` dans le workspace.

## Serveur de développement occasionnel

Un job `npm run dev` (ou équivalent) reste vivant jusqu'à annulation : lis la
queue du journal pour port/URL, fais ton travail, puis `cancel_workspace_job`
quand c'est terminé — ne laisse pas de job orphelin sans le signaler dans le bilan.
