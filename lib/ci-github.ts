import { execFile } from 'node:child_process';
import type { Msg, UnitState } from './types';

/**
 * CI GitHub des dépôts suivis : runs GitHub Actions et leurs jobs, avec le runner qui les
 * exécute. Complète `ci-local.ts`, qui ne voit que les runners locaux munis du hook d'état :
 * les jobs qui tournent sur d'autres machines, ou sur des runners locaux sans hook, restent
 * sinon invisibles.
 *
 * Lecture seule, par `gh api --method GET` (le `gh` déjà authentifié de la machine, aucun jeton
 * lu ni écrit ici), jamais pendant le rendu : `buildGraph` est synchrone et repasse toutes les
 * 2 s, il lit le dernier instantané et demande un rafraîchissement en tâche de fond. Cache d'au
 * moins 30 s, délai par appel, plafond d'appels par passage, repli silencieux en cas d'échec (gh
 * absent, réseau, quota) : l'instantané passe « indisponible », le graphe le signale d'un indicateur
 * discret et garde ce qu'il avait tant que c'est récent.
 *
 * Les dépôts suivis viennent de ce que le monitor lit déjà (`.runner` des runners locaux),
 * de `MONITOR_CI_GITHUB_REPOS`, et des dépôts par défaut (`MONITOR_CI_GITHUB_DEFAULT_REPOS`, gardés seulement si
 * `gh` les voit). Ce qui est montré ne dépend PLUS des lots : tout run en cours, et pour chaque
 * couple (workflow, évènement, branche) le dernier run fini des `RECENT_MS`, `FAILURE_KEEP_MS` si
 * c'est un échec. Les branches et PR d'un lot (journal de chaîne, `etapes.txt`) ne servent plus
 * qu'au rattachement : sans lot reconnu, un run va sous le nœud « CI GitHub · <dépôt> ».
 *
 * Les fonctions d'analyse (`parseGhRuns`, `parseGhJobs`, `ghJobState`, `pickRuns`, `ghRunView`,
 * `ghJobView`, `ghFailure`, `nextDelay`) sont pures : `scripts/verif-ci-github.mts` les exerce,
 * ainsi que le cache avec un faux `gh`. Ce module n'importe que des modules `node:` et des types.
 */

// ------------------------------------------------------------------ données

export type GhJobState = 'queued' | 'running' | 'success' | 'failure' | 'cancelled' | 'skipped' | 'other';

export type GhJob = {
  id: number;
  name: string;
  /** runner qui exécute ou a exécuté le job (`runner-a`), `null` tant qu'il est en file */
  runner: string | null;
  state: GhJobState;
  status: string;
  conclusion: string | null;
  startedAt: number | null;
  endedAt: number | null;
  url: string | null;
};

export type GhRun = {
  id: number;
  repo: string;
  workflow: string;
  event: string;
  branch: string;
  sha: string;
  /** PR du même dépôt rattachées au run par GitHub */
  prs: number[];
  /** `queued`, `in_progress`, `waiting`, `pending`, `requested`, `completed` */
  status: string;
  conclusion: string | null;
  attempt: number;
  createdAt: number | null;
  updatedAt: number | null;
  url: string | null;
  /** jobs de la dernière tentative ; `null` si non lus */
  jobs: GhJob[] | null;
};

export type GhTargets = {
  repos: string[];
  /** dépôts essayés en plus, ignorés en silence si `gh` ne les voit pas (404/403) */
  optional?: string[];
  /** branches suivies (celles d'un lot) */
  branches: { repo: string; branch: string }[];
  /** PR suivies (étape CI d'un lot) */
  prs: { repo: string; n: number }[];
};

export type CiGithubState = 'off' | 'idle' | 'ok' | 'unavailable';

export type CiGithubSnap = {
  state: CiGithubState;
  /** dernier passage réussi */
  fetchedAt: number | null;
  runs: GhRun[];
  /**
   * runs lus au dernier passage, avant tri, sans jobs : la vérité de référence du contrôle de
   * cohérence (`coherence.ts`), qui vérifie que chaque run en cours ou en file a son nœud
   */
  fetched: GhRun[];
  /** dépôts lus avec succès au dernier passage (un nœud « CI GitHub · <dépôt> » chacun) */
  repos: string[];
  /** cause courte du dernier échec (`quota`, `délai`, `gh absent`, …) */
  error: string | null;
};

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const isRepo = (r: string): boolean => REPO_RE.test(r) && !r.startsWith('-');

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
const date = (v: unknown): number | null => {
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};
/** seuls les liens GitHub en `https` sont gardés : la valeur finit dans un `href` */
const ghUrl = (v: unknown): string | null => (typeof v === 'string' && /^https:\/\/github\.com\/[^\s"<>]+$/.test(v) ? v : null);

const parse = (raw: unknown): any => {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

/** Réponse de `repos/<repo>/actions/runs`. Ne lève jamais. */
export function parseGhRuns(repo: string, raw: unknown): GhRun[] {
  const o = parse(raw);
  const list: any[] = Array.isArray(o?.workflow_runs) ? o.workflow_runs : [];
  const out: GhRun[] = [];
  for (const r of list) {
    const id = int(r?.id);
    if (id === null) continue;
    out.push({
      id,
      repo,
      workflow: str(r.name) || str(r.display_title) || '?',
      event: str(r.event),
      branch: str(r.head_branch),
      sha: str(r.head_sha),
      prs: (Array.isArray(r.pull_requests) ? r.pull_requests : []).map((p: any) => int(p?.number)).filter((n: number | null): n is number => n !== null),
      status: str(r.status) || 'completed',
      conclusion: str(r.conclusion) || null,
      attempt: int(r.run_attempt) ?? 1,
      createdAt: date(r.created_at),
      updatedAt: date(r.updated_at),
      url: ghUrl(r.html_url),
      jobs: null,
    });
  }
  return out;
}

/** État d'un job ou d'un run GitHub à partir de `status` et `conclusion`. */
export function ghJobState(status: string, conclusion: string | null): GhJobState {
  if (status === 'in_progress') return 'running';
  if (status !== 'completed') return 'queued';
  switch (conclusion) {
    case 'success':
      return 'success';
    case 'failure':
    case 'timed_out':
    case 'startup_failure':
      return 'failure';
    case 'cancelled':
    case 'stale':
      return 'cancelled';
    case 'skipped':
    case 'neutral':
      return 'skipped';
    default:
      return 'other';
  }
}

/** Réponse de `repos/<repo>/actions/runs/<id>/jobs`. Ne lève jamais. */
export function parseGhJobs(raw: unknown): GhJob[] {
  const o = parse(raw);
  const list: any[] = Array.isArray(o?.jobs) ? o.jobs : [];
  const out: GhJob[] = [];
  for (const j of list) {
    const id = int(j?.id);
    if (id === null) continue;
    const status = str(j.status) || 'completed';
    const conclusion = str(j.conclusion) || null;
    const state = ghJobState(status, conclusion);
    out.push({
      id,
      name: str(j.name) || '?',
      runner: str(j.runner_name) || null,
      state,
      status,
      conclusion,
      // GitHub date le début d'un job en file à sa mise en file : pas de début avant qu'il tourne
      startedAt: state === 'queued' ? null : date(j.started_at),
      endedAt: status === 'completed' ? date(j.completed_at) : null,
      url: ghUrl(j.html_url),
    });
  }
  return out;
}

// ------------------------------------------------------------------ choix des runs retenus
// Retenus dans l'instantané ; la vue Graph n'affiche ensuite que ceux en cours ou en file (`ciShown`).

/** Dernier run fini de chaque couple (workflow, évènement, branche) : montré pendant ce temps. */
export const RECENT_MS = 48 * 3_600_000;
/** Un échec (dernier run de son couple) reste montré ce temps-là. */
export const FAILURE_KEEP_MS = 7 * 24 * 3_600_000;
/** Un échec plus récent que ça est épinglé (`runPinned`) : jamais coupé, jobs lus en premier. */
export const ACTIVE_FAILURE_MS = 24 * 3_600_000;
/** Runs gardés par dépôt hors runs épinglés (en cours, échec récent), qui ne sont jamais coupés. */
export const RUNS_PER_REPO = 12;

export const runActive = (r: GhRun): boolean => r.status !== 'completed';
export const runFailed = (r: GhRun): boolean => r.status === 'completed' && ghJobState(r.status, r.conclusion) === 'failure';
const runAge = (r: GhRun, now: number): number => now - (r.updatedAt ?? r.createdAt ?? 0);
/**
 * Run jamais coupé par `RUNS_PER_REPO` et dont les jobs sont lus en premier : en cours, ou échec de
 * moins de `ACTIVE_FAILURE_MS`. Ne décide pas de l'affichage : `filterGraph` masque les runs finis.
 */
export const runPinned = (r: GhRun, now: number): boolean => runActive(r) || (runFailed(r) && runAge(r, now) < ACTIVE_FAILURE_MS);
/** Couple dont un run est le dernier : un échec n'est masqué que par un run plus récent du même couple. */
export const runCouple = (r: GhRun): string => `${r.repo}\u0000${r.workflow}\u0000${r.event}\u0000${r.branch}`;

/** La branche ou une PR du run est suivie (lot) : ne sert qu'au rattachement. */
export function runTargeted(r: GhRun, t: GhTargets): boolean {
  return t.branches.some((b) => b.repo === r.repo && b.branch === r.branch) || t.prs.some((p) => p.repo === r.repo && r.prs.includes(p.n));
}

/**
 * Runs à montrer, du plus récent au plus ancien, sans aucune condition de lot : tous ceux qui ne
 * sont pas finis ; pour chaque couple (workflow, évènement, branche), le dernier run fini s'il a
 * moins de `RECENT_MS`, ou moins de `FAILURE_KEEP_MS` si c'est un échec. Un run fini `skipped` (PR
 * en pause de CI pendant les phases d'un lot) n'est jamais montré et ne masque rien. Un run annulé
 * (`cancelled`, souvent par le groupe de concurrence) n'est pas un verdict : il est montré (le plus
 * récent du couple) sans masquer le dernier succès ou échec de son couple. L'évènement
 * fait partie du couple : `pull_request` et `workflow_dispatch` d'une même branche sont deux
 * chaînes distinctes. Au plus `RUNS_PER_REPO` runs non épinglés par dépôt ; les runs épinglés
 * (`runPinned`) ne sont jamais coupés.
 */
export function pickRuns(runs: GhRun[], now: number): GhRun[] {
  const sorted = [...runs].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  /** couples dont le dernier verdict (succès, échec…) est déjà pris */
  const seen = new Set<string>();
  /** couples dont une annulation plus récente que tout verdict est déjà prise */
  const cancelSeen = new Set<string>();
  const byRepo = new Map<string, GhRun[]>();
  const ids = new Set<string>();
  for (const r of sorted) {
    const idk = `${r.repo}#${r.id}`;
    if (ids.has(idk)) continue;
    let keep = runActive(r);
    if (!keep) {
      if (r.conclusion === 'skipped') continue;
      const key = runCouple(r);
      if (seen.has(key)) continue;
      if (ghJobState(r.status, r.conclusion) === 'cancelled') {
        if (cancelSeen.has(key)) continue;
        cancelSeen.add(key);
      } else seen.add(key);
      const age = runAge(r, now);
      keep = age < RECENT_MS || (runFailed(r) && age < FAILURE_KEEP_MS);
    }
    if (!keep) continue;
    ids.add(idk);
    const arr = byRepo.get(r.repo) ?? [];
    arr.push(r);
    byRepo.set(r.repo, arr);
  }
  const out: GhRun[] = [];
  for (const arr of byRepo.values()) {
    out.push(...arr.filter((r) => runPinned(r, now)), ...arr.filter((r) => !runPinned(r, now)).slice(0, RUNS_PER_REPO));
  }
  return out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

/** `YYYY-MM-DD` (UTC) de `now - ms` : borne `created>=` des listes, stable sur la journée (cache HTTP de GitHub). */
export const sinceDay = (now: number, ms: number): string => new Date(now - ms).toISOString().slice(0, 10);

/**
 * Chemins des listes d'un dépôt. Une seule liste `per_page=30` était noyée par les workflows
 * planifiés (sauvegardes, sondes : plusieurs dizaines de runs en 2,5 jours sur un dépôt) : la liste
 * principale est bornée par `created>=` (fenêtre `RECENT_MS`, à la journée) et prend 100 runs,
 * une seconde page si GitHub en annonce plus ; les échecs plus anciens (jusqu'à `FAILURE_KEEP_MS`)
 * ont leur propre liste `status=failure`, relue au plus toutes les `FAILURE_LIST_EVERY_MS`.
 */
export const runsPath = (repo: string, now: number, page = 1): string =>
  `repos/${repo}/actions/runs?per_page=100&created=%3E%3D${sinceDay(now, RECENT_MS)}${page > 1 ? `&page=${page}` : ''}`;
export const failuresPath = (repo: string, now: number): string =>
  `repos/${repo}/actions/runs?per_page=50&status=failure&created=%3E%3D${sinceDay(now, FAILURE_KEEP_MS)}`;
export const FAILURE_LIST_EVERY_MS = 10 * 60_000;
/** Dépôt par défaut que `gh` ne voit pas : réessayé après ce délai. */
export const OPTIONAL_RETRY_MS = 60 * 60_000;

/** `total_count` d'une réponse de liste, `null` si absent. */
export function ghTotal(raw: unknown): number | null {
  return int(parse(raw)?.total_count);
}

const UNIT: Record<GhJobState, UnitState> = {
  queued: 'running',
  running: 'running',
  success: 'done',
  failure: 'failed',
  cancelled: 'killed',
  skipped: 'done',
  other: 'unknown',
};

/** Ce que fait un job, en une ligne, et son état de nœud. Un job en file compte comme vivant. */
export function ghJobView(j: GhJob): { state: UnitState; sub: Msg } {
  const p = { job: j.name, runner: j.runner ?? '—', c: j.conclusion ?? j.status };
  const k =
    j.state === 'running'
      ? 'graph.gh.job.running'
      : j.state === 'queued'
        ? j.runner
          ? 'graph.gh.job.assigned'
          : 'graph.gh.job.queued'
        : j.state === 'success'
          ? 'graph.gh.job.success'
          : j.state === 'failure'
            ? 'graph.gh.job.failure'
            : j.state === 'cancelled'
              ? 'graph.gh.job.cancelled'
              : j.state === 'skipped'
                ? 'graph.gh.job.skipped'
                : 'graph.gh.job.other';
  return { state: UNIT[j.state], sub: { k, p } };
}

/** `tests-1 @ runner-a, tests-2 @ runner-a` : jobs en cours, au plus `max`. */
const runningList = (jobs: GhJob[], max = 2): string => {
  const run = jobs.filter((j) => j.state === 'running');
  const s = run.slice(0, max).map((j) => `${j.name} @ ${j.runner ?? '?'}`).join(', ');
  return run.length > max ? `${s} +${run.length - max}` : s;
};

export type GhRunView = {
  state: UnitState;
  sub: Msg;
  /** jobs montrés comme nœuds (les sautés n'en sont pas : ils sont listés dans les faits) */
  shown: GhJob[];
  skipped: string[];
  /** runners distincts du run */
  runners: string[];
  red: string[];
};

/** Résumé d'un run : état, sous-titre, jobs à montrer. */
export function ghRunView(r: GhRun): GhRunView {
  const jobs = r.jobs ?? [];
  const skipped = jobs.filter((j) => j.state === 'skipped').map((j) => j.name);
  const shown = jobs.filter((j) => j.state !== 'skipped');
  const runners = [...new Set(jobs.map((j) => j.runner).filter((x): x is string => !!x))];
  const red = jobs.filter((j) => j.state === 'failure').map((j) => j.name);
  const state = ghJobState(r.status, r.conclusion);
  const n = shown.length;
  const done = shown.filter((j) => j.state !== 'running' && j.state !== 'queued').length;
  const queued = shown.filter((j) => j.state === 'queued').length;
  let sub: Msg;
  if (state === 'running' || state === 'queued') {
    const cur = runningList(shown);
    sub = !r.jobs
      ? { k: 'graph.gh.run.activeNoJobs', p: { status: r.status } }
      : cur
        ? { k: 'graph.gh.run.running', p: { cur, done, n } }
        : { k: 'graph.gh.run.queued', p: { queued, done, n } };
  } else if (state === 'failure') {
    sub = red.length ? { k: 'graph.gh.run.red', p: { c: r.conclusion ?? '?', red: red.join(', ') } } : (r.conclusion ?? '?');
  } else if (state === 'success') {
    sub = { k: 'graph.gh.run.success', p: { n, runners: runners.join(', ') || '—' } };
  } else {
    sub = r.conclusion ?? r.status;
  }
  return { state: UNIT[state], sub, shown, skipped, runners, red };
}

// ------------------------------------------------------------------ échecs et cadence

/** Cause courte d'un échec de `gh`, et si c'est le quota (attente plus longue). */
export function ghFailure(e: unknown): { error: string; quota: boolean } {
  const any = e as { code?: unknown; killed?: boolean; signal?: string; stderr?: unknown; message?: unknown } | null;
  const text = `${str(any?.stderr)} ${str(any?.message)}`;
  if (any?.code === 'ENOENT') return { error: 'gh absent', quota: false };
  if (any?.killed || any?.signal === 'SIGTERM' || /ETIMEDOUT|timed? ?out/i.test(text)) return { error: 'délai dépassé', quota: false };
  if (/rate limit|secondary rate|HTTP 429/i.test(text)) return { error: 'quota API atteint', quota: true };
  if (/HTTP 401|auth(entication)? (required|failed)|gh auth login/i.test(text)) return { error: 'gh non authentifié', quota: false };
  if (/HTTP 403/i.test(text)) return { error: 'accès refusé (403)', quota: false };
  if (/HTTP 404/i.test(text)) return { error: 'dépôt introuvable (404)', quota: false };
  return { error: 'appel gh en échec', quota: false };
}

/** Rafraîchissement rapide quand un run est en cours, plus lent au repos ou après un échec. */
export const MIN_DELAY_MS = 30_000;
export const IDLE_DELAY_MS = 90_000;
export const ERROR_DELAY_MS = 2 * 60_000;
export const QUOTA_DELAY_MS = 15 * 60_000;

export function nextDelay(snap: CiGithubSnap, quota: boolean): number {
  if (snap.state === 'unavailable') return quota ? QUOTA_DELAY_MS : ERROR_DELAY_MS;
  return snap.runs.some(runActive) ? MIN_DELAY_MS : IDLE_DELAY_MS;
}

// ------------------------------------------------------------------ cache et appels

/** Appel `gh api` en lecture : chemin relatif à l'API, JSON brut en retour. */
export type GhGet = (apiPath: string) => Promise<string>;

/** Délai par appel `gh`. */
export const CALL_TIMEOUT_MS = 12_000;
/** Plafond d'appels par passage (listes de runs + jobs). */
export const MAX_CALLS = 16;
/** Un instantané en échec garde ses runs ce temps-là, puis les oublie (ils mentiraient). */
export const STALE_KEEP_MS = 10 * 60_000;

/** Seuls chemins acceptés par `ghGet` : listes de runs d'un dépôt et jobs d'un run, requête sans espace ni séparateur de shell. */
export const GH_PATH_RE = /^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs(\/\d+\/jobs)?\?[\w=&%-]+$/;

/**
 * `gh api --method GET <chemin>` : jamais de champ (`-f`) ni de méthode mutante, aucun shell,
 * pas d'invite, pas de pager. Le chemin est construit ici à partir d'identifiants validés.
 */
export const ghGet: GhGet = (apiPath) =>
  new Promise((resolve, reject) => {
    if (!GH_PATH_RE.test(apiPath)) {
      reject(new Error('chemin refusé'));
      return;
    }
    execFile(
      'gh',
      ['api', '--method', 'GET', '-H', 'Accept: application/vnd.github+json', apiPath],
      {
        timeout: CALL_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', GH_PAGER: '', PAGER: 'cat' },
      },
      (err, stdout, stderr) => {
        if (err) reject(Object.assign(err, { stderr }));
        else resolve(stdout);
      },
    );
  });

export const EMPTY_TARGETS: GhTargets = { repos: [], branches: [], prs: [] };

const targetsKey = (t: GhTargets): string =>
  JSON.stringify([[...t.repos].sort(), [...(t.optional ?? [])].sort(), t.branches.map((b) => `${b.repo}:${b.branch}`).sort(), t.prs.map((p) => `${p.repo}#${p.n}`).sort()]);

export type CiGithub = {
  /** dernier instantané, sans attendre */
  snapshot(): CiGithubSnap;
  /** demande un passage si le cache a expiré (ou si les cibles ont changé, sans descendre sous `MIN_DELAY_MS`) */
  want(t: GhTargets, now?: number): Promise<void>;
};

/**
 * Cache de la CI GitHub. `get` est injectable pour les vérifications ; par défaut, `gh`.
 * `enabled` : `MONITOR_CI_GITHUB=0` coupe tout (aucun appel, instantané `off`).
 */
export function createCiGithub(get: GhGet = ghGet, enabled = true): CiGithub {
  let snap: CiGithubSnap = { state: enabled ? 'idle' : 'off', fetchedAt: null, runs: [], fetched: [], repos: [], error: null };
  let started = 0;
  let delay = 0;
  let lastKey = '';
  let pending: Promise<void> | null = null;
  /** jobs des runs finis : immuables tant que la tentative et la date de mise à jour ne changent pas */
  const jobsCache = new Map<string, GhJob[]>();

  /** liste des échecs par dépôt (fenêtre `FAILURE_KEEP_MS`), relue au plus toutes les `FAILURE_LIST_EVERY_MS` */
  const failCache = new Map<string, { at: number; runs: GhRun[] }>();
  /** dépôt facultatif (par défaut) que `gh` ne voit pas → date jusqu'à laquelle on ne le réessaie pas */
  const unseen = new Map<string, number>();

  const pass = async (t: GhTargets, now: number): Promise<{ snap: CiGithubSnap; quota: boolean }> => {
    // objet plutôt que variable : TypeScript ne suit pas l'affectation faite dans la fermeture
    const acc: { calls: number; failure: { error: string; quota: boolean } | null } = { calls: 0, failure: null };
    const optional = new Set((t.optional ?? []).filter((r) => isRepo(r) && !t.repos.includes(r)));
    const call = async (p: string, repo?: string): Promise<string | null> => {
      if (acc.calls >= MAX_CALLS || acc.failure?.quota) return null;
      acc.calls++;
      try {
        return await get(p);
      } catch (e) {
        const f = ghFailure(e);
        // dépôt par défaut invisible pour ce `gh` : ni échec ni indicateur, réessayé plus tard
        if (repo && optional.has(repo) && /40[34]/.test(f.error)) {
          unseen.set(repo, now + OPTIONAL_RETRY_MS);
          return null;
        }
        acc.failure ??= f;
        return null;
      }
    };
    const repos = [...new Set([...t.repos.filter(isRepo), ...[...optional].filter((r) => (unseen.get(r) ?? 0) <= now)])].slice(0, 6);
    const lists = await Promise.all(repos.map((r) => call(runsPath(r, now), r)));
    const fresh: GhRun[] = [];
    const failedRepos = new Set<string>();
    const okRepos: string[] = [];
    for (const [i, r] of repos.entries()) {
      if (lists[i] === null) {
        if (!unseen.has(r) || (unseen.get(r) ?? 0) <= now) failedRepos.add(r);
        continue;
      }
      unseen.delete(r);
      okRepos.push(r);
      fresh.push(...parseGhRuns(r, lists[i]));
      // fenêtre plus chargée qu'une page : la suivante, si le budget le permet
      if ((ghTotal(lists[i]) ?? 0) > 100) {
        const more = await call(runsPath(r, now, 2), r);
        if (more !== null) fresh.push(...parseGhRuns(r, more));
      }
      const fc = failCache.get(r);
      if (!fc || now - fc.at >= FAILURE_LIST_EVERY_MS) {
        const raw = await call(failuresPath(r, now), r);
        if (raw !== null) failCache.set(r, { at: now, runs: parseGhRuns(r, raw) });
      }
      // échecs plus anciens que la liste principale ; un run présent dans les deux garde sa version fraîche
      const freshIds = new Set(fresh.map((x) => x.id));
      for (const x of failCache.get(r)?.runs ?? []) if (!freshIds.has(x.id)) fresh.push({ ...x, jobs: null });
    }
    // dépôt en échec : ses runs précédents restent, s'ils sont récents
    const keepOld = snap.fetchedAt !== null && now - snap.fetchedAt < STALE_KEEP_MS;
    const old = keepOld ? snap.runs.filter((r) => failedRepos.has(r.repo)) : [];
    const oldFetched = keepOld ? snap.fetched.filter((r) => failedRepos.has(r.repo)) : [];
    const picked = pickRuns(fresh, now);
    // jobs à lire d'abord pour les runs épinglés (en cours, échec récent), puis du plus récent au plus ancien
    const order = [...picked].sort((a, b) => Number(runPinned(b, now)) - Number(runPinned(a, now)));
    for (const r of order) {
      const key = `${r.repo}:${r.id}:${r.attempt}:${r.updatedAt}`;
      const hit = jobsCache.get(key);
      if (hit) {
        r.jobs = hit;
        continue;
      }
      const raw = await call(`repos/${r.repo}/actions/runs/${r.id}/jobs?per_page=100`);
      if (raw === null) {
        // jobs illisibles (budget, échec) : ceux du passage précédent pour ce run, à défaut rien ;
        // le nœud du run existe de toute façon
        r.jobs = snap.runs.find((x) => x.repo === r.repo && x.id === r.id)?.jobs ?? null;
        continue;
      }
      r.jobs = parseGhJobs(raw);
      if (!runActive(r)) jobsCache.set(key, r.jobs);
    }
    if (jobsCache.size > 200) for (const k of [...jobsCache.keys()].slice(0, jobsCache.size - 200)) jobsCache.delete(k);
    const runs = [...picked, ...old];
    const fetched = [...fresh.map((r) => ({ ...r, jobs: null })), ...oldFetched];
    const seenRepos = [...okRepos, ...(keepOld ? snap.repos.filter((r) => failedRepos.has(r)) : [])];
    const failure = acc.failure;
    if (failure && fresh.length === 0 && failedRepos.size > 0) {
      return {
        snap: {
          state: 'unavailable',
          fetchedAt: snap.fetchedAt,
          runs: keepOld ? snap.runs : [],
          fetched: keepOld ? snap.fetched : [],
          repos: keepOld ? snap.repos : [],
          error: failure.error,
        },
        quota: failure.quota,
      };
    }
    return {
      snap: { state: failure ? 'unavailable' : 'ok', fetchedAt: failure ? snap.fetchedAt : now, runs, fetched, repos: seenRepos, error: failure?.error ?? null },
      quota: failure?.quota ?? false,
    };
  };

  return {
    snapshot: () => snap,
    want(t, now = Date.now()) {
      if (!enabled) return Promise.resolve();
      if (pending) return pending;
      const key = targetsKey(t);
      const changed = key !== lastKey && snap.state !== 'unavailable';
      const wait = changed ? MIN_DELAY_MS : Math.max(MIN_DELAY_MS, delay);
      if (started && now - started < wait) return Promise.resolve();
      if (!t.repos.some(isRepo) && !(t.optional ?? []).some(isRepo)) {
        snap = { state: 'idle', fetchedAt: snap.fetchedAt, runs: [], fetched: [], repos: [], error: null };
        return Promise.resolve();
      }
      started = now;
      lastKey = key;
      pending = pass(t, now)
        .then((r) => {
          snap = r.snap;
          delay = nextDelay(r.snap, r.quota);
        })
        .catch(() => {
          snap = { ...snap, state: 'unavailable', error: 'erreur interne' };
          delay = ERROR_DELAY_MS;
        })
        .finally(() => {
          pending = null;
        });
      return pending;
    },
  };
}

/** Instance du serveur, partagée entre les rechargements de module (comme `chatgpt-usage.ts`). */
const shared = globalThis as typeof globalThis & { monitorCiGithub?: CiGithub };
export function ciGithub(): CiGithub {
  return (shared.monitorCiGithub ??= createCiGithub(ghGet, process.env.MONITOR_CI_GITHUB !== '0'));
}

/**
 * Dépôts essayés par défaut, gardés seulement si `gh` les voit (404/403 : ignorés en silence,
 * réessayés après `OPTIONAL_RETRY_MS`). Aucun dans le code : la liste vient de
 * `MONITOR_CI_GITHUB_DEFAULT_REPOS` (`owner/a,owner/b` ; vide ou absente : aucun).
 */
export const DEFAULT_REPOS: readonly string[] = [];
export function defaultRepos(): string[] {
  const env = process.env.MONITOR_CI_GITHUB_DEFAULT_REPOS;
  if (env === undefined) return [...DEFAULT_REPOS];
  return env
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(isRepo);
}

/** Dépôts supplémentaires à suivre (`MONITOR_CI_GITHUB_REPOS=owner/a,owner/b`). */
export function extraRepos(): string[] {
  return (process.env.MONITOR_CI_GITHUB_REPOS ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(isRepo);
}
