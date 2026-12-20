# Scénario « CI sans lot » (jeu d'essai synthétique)

Réponses de l'API GitHub Actions **fictives**, réduites aux champs que lit `lib/ci-github.ts`, pour
trois dépôts d'exemple (`acme/app-back`, `acme/app-front`, `acme/app-mobile`) et figées à
`2026-06-15T09:19:00Z` :

- `runs-<dépôt>.json` : `repos/acme/app-<dépôt>/actions/runs?per_page=100&created=>=2026-06-13`
- `failures-<dépôt>.json` : `…&status=failure&created=>=2026-06-08`
- `jobs-<id>.json` : jobs des runs attendus dans le graphe

Propriétés exercées : runs récents d'une branche qu'aucun lot ne suit (`feat/lot-demo`), un échec
de moins de 24 h (« Tiles publish », épinglé dans la vue active), des workflows planifiés
(« Nightly backup », « Scheduled probe »…) et 67 runs en 2,5 jours sur `acme/app-front`, dont une
majorité sautés (une liste `per_page=30` sans borne n'en verrait que 30).

Aucun process `run-lot.sh` : aucune branche ni PR « suivie ». Les process sont décrits dans
`scripts/verif-coherence.mts` (4 `claude`, dont un `--print` lancé par le job systemd
`lot-demo-mobile`, deux avec `--settings {"hooks"…}` lancés par un lot repris sans `run-lot.sh`,
et la session OpenClaw de la gateway).

Utilisées par `scripts/verif-ci-github.mts` et `scripts/verif-coherence.mts`.
