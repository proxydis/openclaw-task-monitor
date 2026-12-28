# OpenClaw Task Monitor

[English](README.md) · **Français**

Tableau de bord temps réel pour une installation [OpenClaw](https://github.com/openclaw/openclaw) :
agents, sessions, sous-agents, tâches et consommation CPU/RAM de chaque unité, dans un seul
arbre.

**Aucun appel modèle, aucun token consommé.** L'outil se contente de lire des informations
déjà produites par OpenClaw : base d'état SQLite, fichiers de sessions, transcripts et `/proc`.

![Capture du tableau de bord](docs/screenshot.fr.png)

## Ce qu'il montre

- **Arbre** `agent → session → sous-agent → tâche`, replié sur les unités inactives
- **État** de chaque unité : en cours · inactif · suspendue · terminée · échouée · tuée · planifiée
- **CPU et RAM par unité** — le CPU est un pourcentage d'un cœur (comme `top`), la RAM le RSS
  cumulé de tout le sous-arbre de process rattaché à l'unité
- **Jetons par unité — colonnes `IN` / `OUT` / `CACHE`**, lues dans les transcripts locaux du
  CLI Claude : aucun appel API, aucun jeton dépensé par la mesure. `IN` regroupe l'entrée et
  les écritures de cache (plein tarif), `OUT` la génération (raisonnement compris), `CACHE`
  le contexte relu (~10 % du tarif d'entrée). Un tiret signifie « rien de mesurable »,
  pas « zéro » ; un `~` signale une valeur encore incomplète ou issue du repli SQLite
- **Titre court de la tâche**, extrait du dernier message utilisateur du transcript, pour
  identifier d'un coup d'œil la nature du travail en cours
- **Santé machine** : CPU, mémoire, swap, load, uptime de la gateway
- **Vue Graph** — qui a lancé qui : Gateway → agents → sessions → sous-agents et jobs séparés,
  dessinés en graphe animé, déplaçable et zoomable. Un clic sur un nœud ouvre son type (agent,
  sous-agent, job séparé), l'heure de lancement, le modèle et le niveau d'effort, ce qu'il fait
  (prompt, commande ou job), les jetons consommés en direct depuis le lancement, son état et tous
  ses process. Chaque process OpenClaw vivant est rangé dans un nœud et un seul (workers de la
  gateway, navigateur, services `openclaw-*` et process isolés compris). Servie par `/api/graph`,
  interrogée seulement tant que l'onglet est ouvert
- Panneau de détail vivant, filtre texte, onglet des process bruts
- **Interface en anglais ou en français**, via le sélecteur `EN / FR` en haut à droite
  (anglais par défaut, choix mémorisé dans le navigateur)

## Prérequis

| | |
|---|---|
| OS | Linux — l'outil lit `/proc` |
| Node.js | **≥ 22.5**, imposé par le module natif `node:sqlite` (`node --version` pour vérifier) |
| OpenClaw | une installation locale, lisible par l'utilisateur qui lance le monitor |
| Port | `3200` libre par défaut (configurable) |

Rien d'autre à installer : pas de base de données, pas de service externe, pas de clé d'API.

## Installation et démarrage

### Option A — en service utilisateur systemd (recommandé)

Démarre au boot, redémarre en cas d'échec, plafonné en mémoire. Une seule commande :

```bash
git clone https://github.com/proxydis/openclaw-task-monitor.git
cd openclaw-task-monitor
./install.sh
```

`install.sh` fait tout : installation des dépendances, build de production, génération de
l'unité `~/.config/systemd/user/openclaw-monitor.service`, activation et démarrage. Dès
qu'il affiche `✓ http://127.0.0.1:3200`, ouvre cette URL.

Pour un autre port :

```bash
./install.sh 3300
```

Pour que le service survive à la déconnexion (sinon systemd arrête les services
utilisateur à la fin de la session) :

```bash
sudo loginctl enable-linger "$USER"
```

### Option B — à la main, sans systemd

Utile pour essayer l'outil ou sur une machine sans systemd :

```bash
git clone https://github.com/proxydis/openclaw-task-monitor.git
cd openclaw-task-monitor

npm install                                     # dépendances
npx next build                                  # build de production
cp -r .next/static .next/standalone/.next/static # assets statiques du bundle standalone

PORT=3200 node .next/standalone/server.js       # démarrage
```

Puis ouvrir <http://127.0.0.1:3200>. Arrêt avec `Ctrl+C`.

### Option C — mode développement

Rechargement à chaud, pas d'étape de build :

```bash
npm install
npm run dev     # http://127.0.0.1:3200
```

### Vérifier que ça tourne

```bash
curl -s http://127.0.0.1:3200/api/state | head -c 200   # instantané JSON
```

Un arbre vide signifie en général que le monitor ne regarde pas la bonne installation :
voir `OPENCLAW_HOME` ci-dessous.

## Configuration

Tout se règle par variables d'environnement.

| Variable | Défaut | Rôle |
|---|---|---|
| `PORT` | `3200` | port d'écoute |
| `HOSTNAME` | `127.0.0.1` | interface d'écoute |
| `OPENCLAW_HOME` | `~/.openclaw` | racine de l'installation supervisée |
| `MONITOR_REDACT` | — | `1` masque tout contenu métier (voir ci-dessous) |
| `MONITOR_PLAN_USAGE` | — | `0` désactive la carte des limites de forfait (aucun appel réseau) et son onglet *Par modèle* (aucune lecture des transcripts) |
| `CODEX_HOME` | `~/.codex` | dossier du CLI Codex : lecture seule de la session ChatGPT pour les limites 5 h et semaine (repli sur OpenClaw si absente ou expirée). Actualisation toutes les 5 min, désactivée par `MONITOR_PLAN_USAGE=0` |
| `MONITOR_PLAN_TTL_MS` | `600000` | période d'interrogation du relevé d'usage ; l'API n'accorde qu'environ un appel toutes les 5 min, descendre plus bas fait limiter le compte |
| `MONITOR_CI_STATE_DIR` | `~/ci-runner/etat` | fichiers d'état tenus par les hooks des runners de la CI locale (`<runner>.json`, `historique.jsonl`), voir *Jobs CI du mini PC* |
| `MONITOR_CI_GITHUB` | — | `0` coupe la lecture de la CI GitHub (aucun appel `gh`), voir *CI GitHub* |
| `MONITOR_CI_GITHUB_REPOS` | — | dépôts GitHub suivis en plus (`owner/a,owner/b`) |
| `MONITOR_CI_GITHUB_DEFAULT_REPOS` | *(vide)* | dépôts essayés par défaut, séparés par des virgules (ex. `acme/app-back,acme/app-front`), gardés seulement si `gh` les voit (404/403 ignorés en silence, réessai après 1 h) ; vide : aucun |
| `MONITOR_CI_UNIT_RE` | `^gh-runner-[\w.-]+\.service$` | unités systemd `--user` traitées comme des runners GitHub Actions auto-hébergés |
| `MONITOR_TRELLO_BOARD` | — | identifiant court du tableau Trello de l'onglet *Travail* ; vide : pas de Trello |
| `CYCLE_LOT_CYCLES_DIR` | `~/agentic-dev/cycles` | états des cycles de lot (`<version>/etat.json`) et pouls du relais (`.veille.json`) écrits par `cycle-lot` ([agentic-dev](https://github.com/proxydis/agentic-dev)) |
| `CYCLE_LOT_RELAY_UNIT` | `cycle-lot-relais` | unité systemd `--user` du relais du cycle de lot, sans suffixe |
| `CYCLE_MOBILE_CYCLES_DIR` | *(vide)* | états des cycles de lot mobiles (`M<x.y.z>/etat.json`) et pouls du relais (`.veille.json`) écrits par `cycle-mobile` ; vide : cycle mobile non affiché, voir *Cycle de lot mobile* |
| `CYCLE_MOBILE_RELAY_UNIT` | `cycle-mobile-relais` | unité systemd `--user` du relais du cycle mobile, sans suffixe |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | emplacement du jeton OAuth Claude Code (lecture seule) |

Avec systemd, éditer l'unité générée puis recharger :

```bash
systemctl --user edit --full openclaw-monitor.service
systemctl --user restart openclaw-monitor.service
```

## Sécurité — à lire avant d'exposer le service

Le tableau de bord affiche **le contenu des demandes envoyées aux agents**, les noms de
canaux et les identifiants de session. Il n'a **aucune authentification**.

- Il écoute sur `127.0.0.1` par défaut. Ne le bindez sur `0.0.0.0` qu'en réseau de confiance,
  ou placez-le derrière un reverse proxy authentifié.
- Pour une capture d'écran, une démo ou une présentation publique, lancez-le avec
  `MONITOR_REDACT=1` : la structure de l'arbre et les mesures CPU/RAM restent intactes, mais
  les énoncés de tâches, noms de canaux, chemins et nom d'hôte sont remplacés par des
  libellés neutres.

## Sources de données (lecture seule)

| Donnée | Source |
|---|---|
| Agents, workspace, modèle | `openclaw.json` + `agents/*/` |
| Sessions, canal, dernière activité | `agents/<id>/sessions/sessions.json` |
| Titre de la tâche en cours | dernier message utilisateur du transcript `.jsonl` (queue du fichier, 512 Ko max) |
| Tâches, sous-agents, flows, cron | `state/openclaw.sqlite`, ouvert en `readOnly` |
| CPU / RAM | `/proc/<pid>/stat`, `/proc/meminfo`, `/proc/stat` |

### Rattachement process → session

La gateway lance chaque runtime CLI (`claude`, `codex`, `gemini`) avec
`--append-system-prompt-file`. Ce fichier contient une ligne
`Runtime: agent=… | session=… | model=…`, ce qui donne un rattachement **exact** process →
session. Tout le sous-arbre du process — serveurs MCP, shells, outils — est comptabilisé sur
cette session. À défaut, le `cwd` du process est comparé aux workspaces déclarés pour
rattacher au moins l'agent. Le reste du sous-arbre de la gateway est comptabilisé comme
« gateway », Chrome comme « navigateur ».

### Voies d'un lot et preuves en réel (`run-lot.sh`, `run-reel.sh`)

- **Voies** : sous l'unité d'un lot `run-lot.sh <dossier> pre|impl`, un nœud par voie (A, B, C,
  FIN). Quand la phase FIN suit deux files parallèles, une par dépôt, les voies sont `FIN-back` et
  `FIN-front` ; chaque passe Claude va dans la file de son dépôt.
- **Partie mécanique de la FIN** (`fin-mecanique.sh`, sans Claude) : la voie affiche « partie
  mécanique · passage N » (allégé compris), « en attente de celle de l'autre file », une partie
  mécanique rouge en note (pas un échec de voie tant que la phase n'a pas fini en échec), la passe
  de correction qui suit, et le sous-arbre de `fin-mecanique.sh` (pytest, vitest, build, e2e). Une
  fin d'application compte pour une étape.
- **Preuves en réel** (`run-reel.sh <dossier> [<preuves>]`) : un nœud par passe (« REEL
  a-designations ») avec son état, son journal, sa section et ses process ; le job porte le `rc`
  final et le fichier des preuves.

`node scripts/essai-voies.mts` rejoue hors serveur de vrais journaux de chaîne et des journaux factices.

### Voies d'un lot mobile (`run-lot-mobile.sh`)

Un lot mobile a les mêmes nœuds de voie sous l'unité de son `run-lot-mobile.sh <dossier>
pre|impl|fin`, au nom de l'application : `ios`, `commun`, `android` (`PRE`, puis `FIN-ios`… dans les
autres modes). Une reprise du lot (`m010r1`) a ses propres voies, à côté du premier lancement.

- Chaque passe tourne dans **sa propre** unité systemd ; cette unité et ses process sont montrés dans
  la voie, pas comme un job à part. Une passe dont le lot est inconnu garde son nœud.
- Le lanceur n'écrit ni marqueur de voie ni ligne de début d'étape. L'étape en cours est la première
  de la voie absente de `<PREFIX>-ok.txt` ; son avancement vient de la date de sa consigne, de la
  ligne `=== début` de son journal et du journal de chaîne.
- Une voie en attente dit ce qu'elle attend : un créneau Claude, de la mémoire, une autre étape
  (`apres=`), ou les verrous de la machine pour la partie mécanique. Une limite d'usage de Claude
  montre la voie en pause, pas en échec.
- « Étapes terminées » compte tous les lancements du dossier (`34/36`) : une relance ne les rejoue pas.

`node scripts/verif-lot-mobile.mts` vérifie ces voies hors serveur.

### Jobs CI du mini PC (runners auto-hébergés)

Quand les runners GitHub Actions d'un lot tournent sur la machine (unités utilisateur
`gh-runner-*.service`), la vue Graph les montre, sans aucun appel réseau :

- **Un nœud par runner vivant** sous la gateway (« CI locale · runner-back ») : libre ou
  occupé, ses process, la mémoire de son cgroup (`memory.current`, `memory.swap.current`,
  `memory.peak`, nombre d'événements `memory.high`, bornes) et son dernier job connu, avec liens.
- **Pendant l'étape CI d'un lot `run-lot.sh`** (après `##### phase FIN terminée`), la voie FIN
  reste en cours, « CI des PR du lot · 1/2 verdicts », avec un nœud par PR (« CI back #276 ») :
  en attente de l'autre job de CI, d'un créneau ou de mémoire, en cours sur quel runner et quel
  créneau. Le nœud de la PR disparaît une fois son verdict connu (ou sur un conflit ou un
  refus). Le sous-arbre `Runner.Worker` du job (et le
  `sleep` qui tient le créneau) est compté dans le nœud de la PR ; le socle du runner reste dans
  le nœud du runner.
- **Liens GitHub cliquables** (job, run, PR, vérifications de la PR) : ils s'ouvrent depuis
  n'importe quel poste du réseau ; cette partie locale n'appelle jamais GitHub.

Sources : le journal de chaîne du lot (lignes `CI : …` de `ci_fin`), les fichiers d'état des
hooks du runner (`MONITOR_CI_STATE_DIR`), le `.runner` du répertoire d'installation, et le
cgroup de l'unité sous `/sys/fs/cgroup/user.slice/user-<uid>.slice/user@<uid>.service/app.slice/`.
Une fiche « en attente » ou « en cours » alors que le runner n'a plus de process `Runner.Worker`
est affichée comme un job interrompu. `node scripts/verif-ci-local.mts` vérifie l'analyse hors
serveur.

### CI GitHub (jobs exécutés sur d'autres machines)

**Seule la CI en cours ou en attente est affichée**, dans la vue active comme avec les unités
terminées ou inactives : un run, un job, une PR de lot ou un banc fini (succès, échec, annulé…)
quitte le graphe, de même qu'un nœud « CI GitHub · <dépôt> » au repos. Un parent fini reste tant
qu'il porte un descendant affiché. Les nœuds de runner et les voies de lot ne sont pas concernés.
`node scripts/verif-ci-affichee.mts` vérifie cette règle hors serveur.

Les jobs qui tournent sur d'autres machines, ou sur des runners locaux sans hook d'état, sont
invisibles pour la CI locale. La vue
Graph lit donc aussi les runs GitHub Actions des dépôts suivis, **en lecture seule** par le `gh`
déjà authentifié de la machine (`gh api --method GET`, aucun jeton lu ni stocké par le monitor) :

- **Un nœud par run** (« CI GitHub · back · Back CI/CD · #331 ») : sous la PR de l'étape CI du
  lot, sinon sous le lot de sa branche, sinon sous le nœud stable **« CI GitHub · <dépôt> »** de la
  gateway ; en cours (« tests-1 @ runner-a · 3/7 jobs finis ») ou en file, avec liens run / PR / vérifications. Le rattachement ne conditionne jamais l'existence
  du nœud.
- **Un nœud par job non sauté** (« tests-2 · runner-a ») tant qu'il est en file ou en cours, avec le
  runner qui l'exécute, ses heures et sa durée. Les jobs rouges et sautés sont listés dans le
  panneau du run.
- **Nœud de PR de l'étape CI** : tant que le journal n'a pas de verdict et qu'aucune fiche de
  runner local ne porte la PR, son sous-titre reprend l'état du run GitHub.

**Ce qui est lu ne dépend d'aucun lot** (auparavant, les runs finis n'étaient
gardés 12 h que pour les branches d'un `run-lot.sh` vivant, 30 min sinon, et tout disparaissait dès
qu'un lot était lancé autrement). Dépôts lus : ceux des runners locaux (`.runner`),
`MONITOR_CI_GITHUB_REPOS` et `MONITOR_CI_GITHUB_DEFAULT_REPOS`. Pour chacun,
l'instantané garde (les runs finis sont lus mais pas affichés) :

- tout run **en cours ou en file** ;
- pour chaque couple **(workflow, évènement, branche)**, le dernier run fini des **48 h**, ou des
  **7 jours** si c'est un **échec**. Un échec n'est remplacé que par un run plus récent du même
  couple, jamais par le succès d'une autre branche ; `pull_request` et `workflow_dispatch` d'une
  même branche sont deux couples. Un run **sauté** n'est jamais gardé et ne remplace rien ; un run
  **annulé** est gardé sans remplacer le dernier verdict de son couple ;
- au plus 12 runs par dépôt, plus les runs **épinglés** qui ne sont jamais coupés : en cours, et
  **échecs de moins de 24 h**.

Requêtes : `per_page=30` sans borne était noyé par les workflows planifiés (sauvegardes,
sondes : des dizaines de runs en 2,5 jours sur un seul dépôt, dont une majorité sautés). La liste principale est
bornée par `created>=<J-2>` et prend 100 runs (une seconde page si GitHub en annonce plus) ; les
échecs de 7 jours ont leur propre liste `status=failure`, relue au plus toutes les 10 min. Les jobs
des runs épinglés sont lus en premier. Les branches et PR des lots (`etapes.txt`, `REPO_<X>=` de
`lot.conf`, journal de chaîne) ne servent plus qu'au rattachement.

Jamais pendant le rendu : le graphe montre le dernier instantané, rafraîchi en tâche de fond
toutes les 30 s quand un run est en cours, 90 s au repos, 2 min après un échec, 15 min si le quota
API est atteint ; 12 s au plus par appel, 16 appels au plus par passage, jobs des runs finis mis en
cache. Si `gh` échoue (absent, non authentifié, réseau, quota), le reste du graphe ne change pas
et un indicateur discret « CI GitHub indisponible » apparaît dans le bandeau (cause et dernière
lecture réussie en infobulle). `node scripts/verif-ci-github.mts` vérifie l'analyse et le cache
avec un faux `gh`, et rejoue un scénario synthétique « CI sans lot »
(`scripts/fixtures/visibilite-sans-lot`).

### Agents CLI (`claude`, `codex`, `gemini`), quel que soit leur lanceur

Le travail délégué ne passe plus forcément par les sous-agents OpenClaw : des `claude --print` sont
lancés directement par `systemd-run`, un script de chaîne, `run-lot.sh` ou un terminal. La vue Graph garantit
**un nœud par process d'agent CLI racine vivant** (un `claude` lancé par l'outil d'un autre `claude`
fait partie de la passe de son parent), sans dépendre de `run-lot.sh` :

- déjà porté par un nœud (session OpenClaw de la gateway, voie de lot, preuve en réel, job systemd
  d'un agent avec un seul agent CLI) : pas de doublon, le job est **enrichi** — sous-titre
  « claude · <début du prompt> », faits *Prompt* et *Répertoire de travail* ;
- plusieurs agents CLI dans un même job (lot repris sans `run-lot.sh`) : un nœud par agent sous le
  job ;
- unité `systemd-run` qu'aucun agent ne revendique (nom libre) : un nœud `u:<unité>` ;
- sinon (terminal, `nohup`) : un nœud sous l'agent dont le workspace contient son répertoire, à
  défaut sous la gateway.

Libellé : début lisible du prompt (`--print "<prompt>"` ou premier argument), sinon sous-commande
de service (`codex app-server`), sinon répertoire de travail (`/proc/<pid>/cwd`). Sous-titre :
lanceur déduit du cgroup (unité systemd, ex. `lot-demo-impl`, ou scope de session) et durée. Seules
la ligne de commande déjà lue par `procs.ts`, le cgroup et le lien `cwd` sont lus (aucun transcript
pour ces nœuds) ; `MONITOR_REDACT=1` masque libellés, prompts et faits.

### Contrôle de visibilité (« travail invisible »)

À chaque passage du graphe, `lib/coherence.ts` compare la réalité lue par le monitor à la **vue
active** :

- (a) chaque process d'agent CLI racine vivant est-il dans un nœud ? Un nœud d'infrastructure
  (gateway, service, « autres ») ne compte pas : une session absorbée par la gateway est un écart
- (b) chaque run GitHub lu en cours ou en file a-t-il son nœud ? (règle réécrite indépendamment de
  la sélection ; un run fini, échec compris, est masqué exprès et n'est jamais un écart ; non
  vérifiée si GitHub n'est pas lu)
- (c) chaque unité systemd utilisateur **transitoire** en cours (`systemd-run`) a-t-elle un nœud
  (le sien, ou un nœud qui porte un de ses process) ?

Le résultat est publié dans `/api/graph` (`coherence: { ok, missing[], pending[], checked,
ciChecked }`). Un écart n'est signalé (`missing`, `ok: false`) qu'après plus de 2 passes d'affilée.
Dans la vue Graph : **bandeau rouge persistant** « N éléments en cours ne sont pas affichés », liste
dépliable ; sinon une **puce verte** discrète « tout est visible » (le détail des vérifications en
infobulle).

En ligne de commande (cron, timer) :

```bash
node scripts/verif-visibilite.mts                # 0 : tout est visible ; 1 : écart, monitor
                                                 # injoignable ou sans champ `coherence`
node scripts/verif-visibilite.mts --log          # en plus : écart écrit dans le journal
journalctl --user -t openclaw-monitor            # (logger -t openclaw-monitor), rien d'autre
node scripts/verif-visibilite.mts --url http://127.0.0.1:3299/api/graph?inactive=1
```

Le port vient de `PORT` (3200 par défaut). La sonde de santé (`healthcheck.sh`) ne sait que
redémarrer, elle n'alerte pas : ce contrôle n'y est pas branché. Pour le lancer toutes les 5 min,
copier `openclaw-monitor-visibilite.{service,timer}.example` dans `~/.config/systemd/user/` (sans
`.example`, en remplaçant `__APP_DIR__` et `__NODE__`), puis
`systemctl --user enable --now openclaw-monitor-visibilite.timer`. Aucun envoi de message externe.
`node scripts/verif-coherence.mts` rejoue le scénario « CI sans lot » (aucun `run-lot.sh`,
runs GitHub fictifs, 4 process `claude`) et les variantes où un élément manque.
`node scripts/verif-runtimes.mts` rejoue sur un arbre de process fictif les façons dont OpenClaw
lance une session (enfant direct de la gateway, ou sous `service-child-group-anchor.js`, avec ou
sans worker) et vérifie les vues Arbre, Process et Graph.

### Cycle de lot (relais de `cycle-lot`)

Quand les lots suivent le cycle développeur ↔ relecteur d'[agentic-dev](https://github.com/proxydis/agentic-dev),
la vue Graph montre son relais sous la gateway (« Relais du cycle de lot », en échec quand son
pouls a plus de 6 min) et un nœud par lot (« Cycle du lot 1.0.0 ») : étape, qui a la main,
aller-retours, PR du lot et de livraison, réveil en attente, et en enfants les runs GitHub que le
relais attend.

- **Avancement du lot** : le coin haut droit du nœud du lot montre les cartes faites par le
  développeur sur les cartes du lot (`4/22`), avec une jauge sous le titre. Une carte est faite
  dès que `run-lot.sh` l'a passée en Waiting for review (sa passe est poussée), ou plus loin
  (Under review, Finished). Une carte renvoyée en Work in progress au verdict repasse dans le
  reste à faire ; annulée ou archivée, elle sort du total.
- Le relais lit le tableau Trello à chaque passage et écrit le compte dans l'état du lot
  (`avancement`). Le panneau ajoute le compte par liste Trello et l'heure de la lecture ; une
  lecture ratée garde le dernier compte et affiche l'erreur.

Sources : `CYCLE_LOT_CYCLES_DIR` (`<version>/etat.json`, `.veille.json`) ; le monitor lui-même ne
fait aucun appel réseau. `node scripts/verif-cycle-lot.mts` vérifie la lecture hors serveur.

### Cycle de lot mobile (relais de `cycle-mobile`)

Les lots mobiles (`M<x.y.z>`, voies iOS / commun / Android) suivent leur propre cycle,
`cycle-mobile`, avec son relais et ses étapes. Une fois `CYCLE_MOBILE_CYCLES_DIR` posée, la vue
Graph les montre comme les lots web : un nœud « Relais cycle mobile » sous la gateway (en
échec quand son pouls a plus de 6 min ; gardé dans la vue complète même sans lot, *au repos*), et
un nœud par lot (« Lot mobile M0.2.0 ») : étape, main, aller-retours (sur 5), PR du lot et
de livraison, réveils, note d'arrêt. Un lot livré ou abandonné reste visible 24 h.

- **Étapes où personne n'agit** (main au relais) : `ci-pr`, `ci-release`, `ci-livraison`,
  `etiquette` (le relais attend GitHub), `attente-banc`, `banc-release`, `installation-validation`,
  `validation-ipad` (le relais attend l'iPad, ou la compilation Xcode Cloud ; `attente-banc`
  attend la CI une fois tous les bancs finis). `pause-quota` et `arret` sont montrées en pause ;
  les autres étapes disent qui a la main.
- **Enfants du nœud du lot** : la CI de chaque PR du lot ou de livraison (verdict du juge de CI),
  le push de la release, le banc iPad de chaque PR et de la release, la compilation Xcode Cloud et
  l'installation sur l'iPad, les parcours de validation ; chacun seulement tant qu'il est en cours
  ou en attente.
- **Panneau** : banc iPad par PR (exigé, état, détail) et dérogations, iPad attendu depuis et
  rappels, branche suivie par le veilleur iPad et avance de son worktree, avis Xcode Cloud à 80 %
  et seuil levé, pause-quota avec son heure de reprise, étape de reprise et rappels d'un arrêt,
  interventions et réglages ouverts, rouges de CI de suite, voies, préfixe des units.
- Seul `M<x.y.z>/etat.json` est lu : `etat.essai.json` (mode essai), `etat.json.prec` et les
  dossiers qui ne sont pas des lots mobiles sont ignorés ; un état illisible garde sa dernière
  lecture.
- **Avancement du lot** : même compte `faites/total`, même jauge et mêmes faits du panneau que pour un
  lot web, lus dans le champ `avancement` que le relais mobile écrit à chaque passage (aussi pendant
  `arret` et `pause-quota`) ; pas de jauge tant que l'état n'a pas ce champ. Le panneau montre aussi
  les cartes du lot et les déplacements en retard.

Exemple de drop-in (`~/.config/systemd/user/openclaw-monitor.service.d/85-cycle-mobile.conf`), puis
`systemctl --user daemon-reload && systemctl --user restart openclaw-monitor.service` :

```ini
[Service]
Environment=CYCLE_MOBILE_CYCLES_DIR=/chemin/vers/mobile/cycles
Environment=CYCLE_MOBILE_RELAY_UNIT=cycle-mobile-relais
```

`node scripts/verif-cycle-mobile.mts` vérifie la lecture hors serveur (une fixture par étape).

### Tâches en cours

Les tours d'agent CLI ne sont écrits dans `task_runs` qu'à leur terminaison. Une tâche
« en cours » est donc soit une ligne `task_runs` non terminée, soit un **tour synthétisé** à
partir d'un process vivant, titré avec le dernier message utilisateur de la session.

## Coût d'un instantané

Un scan `/proc`, quatre requêtes SQLite et quelques lectures de queue de fichier : 20 à 300 ms,
~60 Mo de RSS. Les colonnes de jetons ajoutent ~4 ms par cycle : les transcripts du CLI
(jusqu'à 27 Mo pièce, ~1 Go au total) sont lus **de façon incrémentale** — seuls les octets
ajoutés depuis le cycle précédent, avec court-circuit sur taille et `mtime` inchangés et un
budget de 8 Mo par cycle au démarrage (voir `lib/token-usage.ts`). L'instantané est mutualisé entre tous les clients — au plus un scan toutes les
1,5 s — et diffusé en SSE toutes les 2 s. Le service est plafonné à `MemoryMax=600M`.

## API

- `GET /api/state` — instantané JSON complet
- `GET /api/stream` — flux SSE, une trame toutes les 2 s
- `GET /api/graph` — vue Graph active (ce qui tourne) ; `?inactive=1` ajoute les unités au
  repos, sauf la CI finie. Champ `coherence` : contrôle de visibilité ci-dessus

Les instantanés ne transportent aucun texte d'interface : chaque libellé produit par l'outil
est émis sous forme de clé de traduction (voir `lib/i18n.ts`) et rendu par le navigateur dans
la langue choisie.

## Exploitation

```bash
systemctl --user status  openclaw-monitor      # état
systemctl --user restart openclaw-monitor      # redémarrage
journalctl --user -u openclaw-monitor -n 50    # 50 dernières lignes de log
```

Mise à jour :

```bash
git pull
./install.sh          # reconstruit et redémarre le service
```

### Sonde de santé et redémarrage automatique

`install.sh` installe aussi un timer qui interroge `http://127.0.0.1:<port>/` une
fois par minute et redémarre le service dès qu'il ne répond plus :

```bash
systemctl --user list-timers openclaw-monitor-healthcheck.timer
journalctl --user -u openclaw-monitor-healthcheck -n 30
./healthcheck.sh                                  # une sonde à la main
```

Il existe parce que `systemctl status` ne suffit pas. Un process `next-server`
peut garder son unité `active/running` avec `NRestarts=0` tout en ayant perdu son
socket d'écoute : plus rien ne s'y connecte, et systemd annonce un service en
pleine forme. Seule une vraie requête sur le port le voit.

Trois garde-fous l'empêchent de faire plus de dégâts que la panne qu'il répare :

- trois sondes à cinq secondes d'intervalle avant d'agir, pour qu'une requête
  perdue ne coûte un redémarrage à personne ;
- une unité `inactive` est laissée tranquille — `Restart=always` couvre déjà les
  plantages, donc une unité arrêtée l'est parce qu'un humain l'a voulu ;
- cinq minutes de délai entre deux redémarrages automatiques. Au-delà le script
  journalise la raison et refuse d'agir : un service qui remeurt en moins de cinq
  minutes a un autre problème, et une boucle de redémarrage ne ferait qu'effacer
  les indices.

Réglages via les lignes `Environment=MONITOR_HC_*` de
`openclaw-monitor-healthcheck.service`, désactivation avec
`systemctl --user disable --now openclaw-monitor-healthcheck.timer`.

Désinstallation :

```bash
systemctl --user disable --now openclaw-monitor-healthcheck.timer
systemctl --user disable --now openclaw-monitor.service
rm ~/.config/systemd/user/openclaw-monitor.service
rm ~/.config/systemd/user/openclaw-monitor-healthcheck.{service,timer}
systemctl --user daemon-reload
```

## Dépannage

| Symptôme | Cause et correctif |
|---|---|
| `Cannot find module 'node:sqlite'` | Node.js antérieur à 22.5 — mettre Node à jour |
| `EADDRINUSE` au démarrage | port déjà pris — `./install.sh <autre-port>` |
| La carte du forfait affiche « Anthropic limite les appels… » | normal : le relevé d'usage n'accorde qu'environ un appel toutes les 5 min, quota partagé avec le CLI Claude. Les jauges gardent leur dernière valeur et l'interrogation repart seule ; n'augmenter `MONITOR_PLAN_TTL_MS` que si ça persiste |
| Arbre vide, aucun agent | mauvaise racine d'installation — pointer `OPENCLAW_HOME` sur le dossier qui contient `openclaw.json` |
| Bandeau d'avertissement `sqlite : …` | `state/openclaw.sqlite` illisible (droits, ou gateway jamais démarrée) |
| Page bloquée sur « connexion au flux… » | serveur arrêté ou injoignable — voir `journalctl --user -u openclaw-monitor` |
| Page qui alterne « live » et « reconnecting » toutes les secondes | le process tourne mais n'écoute plus : le socket SSE ouvert plus tôt continue de délivrer son tick pendant que toute nouvelle requête est refusée. Confirmer avec `ss -tlnp \| grep 3200` — le timer de santé répare ça en ~90 s, `journalctl --user -u openclaw-monitor-healthcheck` dit ce qu'il a vu |
| CPU à 0 % partout | le monitor ne voit que les process de l'utilisateur qui l'exécute ; le lancer sous l'utilisateur propriétaire de la gateway |

## Licence

MIT — voir [LICENSE](LICENSE).
