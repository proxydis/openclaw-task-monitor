/**
 * Garde-fou « travail invisible » : à chaque passage du graphe, compare la réalité lue par le
 * monitor à ce que la vue active affiche, et dit ce qui tourne sans être montré.
 *
 * Deux régressions du même genre (CI GitHub puis sous-agents disparus de l'affichage) n'ont été
 * vues que par un humain : l'affichage dépendait de la façon dont les agents lancent leur travail.
 * Ce contrôle rend la prochaine immédiatement visible (bandeau rouge dans la vue Graph, champ
 * `coherence` de `/api/graph`, `scripts/verif-visibilite.mts` en cron). Trois réalités :
 *
 *  (a) chaque process d'agent CLI racine vivant (`claude`, `codex`, `gemini`) est dans les process
 *      d'un nœud de la vue active ;
 *  (b) chaque run GitHub en cours, ou échoué depuis moins de 24 h et dernier verdict de son couple
 *      (workflow, évènement, branche ; un run sauté ou annulé n'est pas un verdict), lu par `ci-github.ts`, a son nœud `ci:gh:<dépôt>:<id>` dans
 *      la vue active ;
 *  (c) chaque unité systemd utilisateur de travail en cours (transitoire : `systemd-run`) a un
 *      nœud dans la vue active (le sien, ou un nœud qui porte un de ses process).
 *
 * La règle (b) est réécrite ici, indépendamment de `pickRuns` : ce contrôle vérifie la promesse,
 * pas l'implémentation. Un écart n'est signalé qu'après `MISSING_AFTER_PASSES` passes d'affilée
 * (un process né entre la lecture de `/proc` et celle des unités n'est pas une régression).
 *
 * Pur : aucun accès disque ni réseau, aucun import de valeur. `scripts/verif-coherence.mts` l'exerce.
 */

export type CohRun = {
  id: number;
  repo: string;
  workflow: string;
  event: string;
  branch: string;
  status: string;
  conclusion: string | null;
  createdAt: number | null;
  updatedAt: number | null;
};

export type CohReality = {
  now: number;
  /** agents CLI racines vivants, avec un libellé court (prompt, répertoire) */
  cli: { pid: number; label: string }[];
  /** lecture de la CI GitHub : `runs` = runs lus au dernier passage, avant tout tri */
  gh: { state: 'off' | 'idle' | 'ok' | 'unavailable'; runs: CohRun[] };
  /** unités systemd utilisateur de travail en cours, et leurs process vivants */
  units: { unit: string; pids: number[] }[];
};

/** Ce dont le contrôle a besoin d'un nœud de la vue active. */
export type CohNode = { id: string; procs: { pid: number }[] };

export type CohKind = 'proc' | 'ci' | 'unit';
export type CohItem = { kind: CohKind; id: string; label: string | null; passes: number };

export type Coherence = {
  /** aucun écart qui dure */
  ok: boolean;
  /** écarts présents depuis plus de `MISSING_AFTER_PASSES - 1` passes : ce que montre le bandeau */
  missing: CohItem[];
  /** écarts plus récents, pas encore signalés */
  pending: CohItem[];
  /** combien d'éléments de chaque réalité ont été vérifiés */
  checked: { procs: number; ci: number; units: number };
  /** `false` quand la lecture GitHub n'est pas disponible : (b) n'a pas pu être vérifié */
  ciChecked: boolean;
  ts: number;
};

/** Un écart est signalé quand il dure plus de 2 passes. */
export const MISSING_AFTER_PASSES = 3;
/** Fenêtre des échecs GitHub qui doivent rester dans la vue active. */
export const COH_FAILURE_MS = 24 * 3_600_000;

const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);

/**
 * Runs GitHub qui doivent être dans la vue active : en cours (ou en file), ou échec de moins de
 * `COH_FAILURE_MS` qui est le dernier run fini non sauté de son couple (un succès plus récent de la
 * même branche le résout ; celui d'une autre branche, non).
 */
export function expectedRuns(runs: CohRun[], now: number): CohRun[] {
  const sorted = [...runs].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const latest = new Set<string>();
  const out: CohRun[] = [];
  const ids = new Set<string>();
  for (const r of sorted) {
    const idk = `${r.repo}#${r.id}`;
    if (ids.has(idk)) continue;
    ids.add(idk);
    if (r.status !== 'completed') {
      out.push(r);
      continue;
    }
    // sauté ou annulé : pas un verdict, ne résout pas un échec plus ancien du couple
    if (r.conclusion === 'skipped' || r.conclusion === 'cancelled' || r.conclusion === 'stale') continue;
    const couple = `${r.repo}\u0000${r.workflow}\u0000${r.event}\u0000${r.branch}`;
    if (latest.has(couple)) continue;
    latest.add(couple);
    if (FAILED.has(r.conclusion ?? '') && now - (r.updatedAt ?? r.createdAt ?? 0) < COH_FAILURE_MS) out.push(r);
  }
  return out;
}

/** Écarts de ce passage, sans hystérésis. `active` : nœuds de la vue active (après filtrage). */
export function findGaps(reality: CohReality, active: CohNode[]): { gaps: Omit<CohItem, 'passes'>[]; checked: Coherence['checked']; ciChecked: boolean } {
  const ids = new Set(active.map((n) => n.id));
  const shown = new Set<number>();
  for (const n of active) for (const p of n.procs) shown.add(p.pid);
  const gaps: Omit<CohItem, 'passes'>[] = [];
  for (const c of reality.cli) {
    if (!shown.has(c.pid)) gaps.push({ kind: 'proc', id: `proc:${c.pid}`, label: c.label });
  }
  const ciChecked = reality.gh.state === 'ok' || (reality.gh.state === 'unavailable' && reality.gh.runs.length > 0);
  const runs = ciChecked ? expectedRuns(reality.gh.runs, reality.now) : [];
  for (const r of runs) {
    if (!ids.has(`ci:gh:${r.repo}:${r.id}`)) {
      const what = r.status === 'completed' ? (r.conclusion ?? '?') : r.status;
      gaps.push({ kind: 'ci', id: `ci:${r.repo}#${r.id}`, label: `${r.repo} · ${r.workflow} · ${r.branch} · ${what}` });
    }
  }
  let units = 0;
  for (const u of reality.units) {
    if (!u.pids.length) continue;
    units++;
    const has = ids.has(`j:systemd:${u.unit}`) || ids.has(`u:${u.unit}`) || u.pids.some((p) => shown.has(p));
    if (!has) gaps.push({ kind: 'unit', id: `unit:${u.unit}`, label: u.unit });
  }
  return { gaps, checked: { procs: reality.cli.length, ci: runs.length, units }, ciChecked };
}

/**
 * Contrôle complet avec hystérésis : `streaks` (écart → passes d'affilée) est l'état gardé d'un
 * passage à l'autre ; la fonction rend le nouvel état sans modifier l'ancien.
 */
export function checkCoherence(
  reality: CohReality,
  active: CohNode[],
  streaks: ReadonlyMap<string, number>,
): { coherence: Coherence; streaks: Map<string, number> } {
  const { gaps, checked, ciChecked } = findGaps(reality, active);
  const next = new Map<string, number>();
  const missing: CohItem[] = [];
  const pending: CohItem[] = [];
  for (const g of gaps) {
    const passes = (streaks.get(g.id) ?? 0) + 1;
    next.set(g.id, passes);
    (passes >= MISSING_AFTER_PASSES ? missing : pending).push({ ...g, passes });
  }
  return { coherence: { ok: missing.length === 0, missing, pending, checked, ciChecked, ts: reality.now }, streaks: next };
}

/** Ce que l'interface affiche : bandeau rouge persistant tant qu'un écart dure, puce verte sinon. */
export function coherenceBanner(c: Pick<Coherence, 'ok' | 'missing'> | null | undefined): { level: 'ok' | 'alert' | 'none'; n: number; items: CohItem[] } {
  if (!c) return { level: 'none', n: 0, items: [] };
  return c.ok ? { level: 'ok', n: 0, items: [] } : { level: 'alert', n: c.missing.length, items: c.missing };
}
