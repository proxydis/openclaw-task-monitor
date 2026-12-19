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
 * Les dépôts, branches et PR suivis viennent de ce que le monitor lit déjà : `.runner` des
 * runners locaux, journal de chaîne et `etapes.txt` du lot. Rien n'est en dur.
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

// ------------------------------------------------------------------ choix des runs montrés

/** Run d'une branche ou d'une PR suivie : montré terminé pendant ce temps (vue « inactifs »). */
export const TARGET_RECENT_MS = 12 * 3_600_000;
/** Run d'une autre branche : montré terminé pendant ce temps. */
export const OTHER_RECENT_MS = 30 * 60_000;
/** Runs gardés par dépôt (ceux dont on lit les jobs). */
export const RUNS_PER_REPO = 6;

export const runActive = (r: GhRun): boolean => r.status !== 'completed';

/** La branche ou une PR du run est suivie. */
export function runTargeted(r: GhRun, t: GhTargets): boolean {
  return t.branches.some((b) => b.repo === r.repo && b.branch === r.branch) || t.prs.some((p) => p.repo === r.repo && r.prs.includes(p.n));
}

/**
 * Runs à montrer, du plus récent au plus ancien : tous ceux qui ne sont pas finis ; pour une
 * branche ou une PR suivie, le dernier run fini de chaque workflow pendant `TARGET_RECENT_MS` ;
 * pour le reste, le dernier run fini de chaque workflow pendant `OTHER_RECENT_MS`. Un run fini
 * `skipped` (tous ses jobs sautés : PR en pause de CI pendant les phases) n'est jamais montré. Au plus
 * `RUNS_PER_REPO` par dépôt, les runs actifs d'abord.
 */
export function pickRuns(runs: GhRun[], t: GhTargets, now: number): GhRun[] {
  const sorted = [...runs].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const seen = new Set<string>();
  const byRepo = new Map<string, GhRun[]>();
  for (const r of sorted) {
    let keep = runActive(r);
    // run fini entièrement sauté (PR en pause de CI) : rien à montrer, et il ne masque pas le dernier vrai run
    if (!keep && r.conclusion === 'skipped') continue;
    if (!keep) {
      const targeted = runTargeted(r, t);
      const age = now - (r.updatedAt ?? r.createdAt ?? 0);
      const key = `${r.repo}\u0000${r.workflow}\u0000${r.event}\u0000${r.branch}`;
      keep = age < (targeted ? TARGET_RECENT_MS : OTHER_RECENT_MS) && !seen.has(key);
      if (keep) seen.add(key);
    }
    if (!keep) continue;
    const arr = byRepo.get(r.repo) ?? [];
    arr.push(r);
    byRepo.set(r.repo, arr);
  }
  const out: GhRun[] = [];
  for (const arr of byRepo.values()) {
    const active = arr.filter(runActive);
    out.push(...[...active, ...arr.filter((r) => !runActive(r))].slice(0, RUNS_PER_REPO));
  }
  return out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

// ------------------------------------------------------------------ vues (graphe)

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

/**
 * `gh api --method GET <chemin>` : jamais de champ (`-f`) ni de méthode mutante, aucun shell,
 * pas d'invite, pas de pager. Le chemin est construit ici à partir d'identifiants validés.
 */
export const ghGet: GhGet = (apiPath) =>
  new Promise((resolve, reject) => {
    if (!/^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs(\/\d+\/jobs)?\?[\w=&]+$/.test(apiPath)) {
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
  JSON.stringify([[...t.repos].sort(), t.branches.map((b) => `${b.repo}:${b.branch}`).sort(), t.prs.map((p) => `${p.repo}#${p.n}`).sort()]);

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
  let snap: CiGithubSnap = { state: enabled ? 'idle' : 'off', fetchedAt: null, runs: [], error: null };
  let started = 0;
  let delay = 0;
  let lastKey = '';
  let pending: Promise<void> | null = null;
  /** jobs des runs finis : immuables tant que la tentative et la date de mise à jour ne changent pas */
  const jobsCache = new Map<string, GhJob[]>();

  const pass = async (t: GhTargets, now: number): Promise<{ snap: CiGithubSnap; quota: boolean }> => {
    // objet plutôt que variable : TypeScript ne suit pas l'affectation faite dans la fermeture
    const acc: { calls: number; failure: { error: string; quota: boolean } | null } = { calls: 0, failure: null };
    const call = async (p: string): Promise<string | null> => {
      if (acc.calls >= MAX_CALLS || acc.failure?.quota) return null;
      acc.calls++;
      try {
        return await get(p);
      } catch (e) {
        acc.failure ??= ghFailure(e);
        return null;
      }
    };
    const repos = [...new Set(t.repos.filter(isRepo))].slice(0, 6);
    const lists = await Promise.all(repos.map((r) => call(`repos/${r}/actions/runs?per_page=30`)));
    const fresh: GhRun[] = [];
    const failedRepos = new Set<string>();
    repos.forEach((r, i) => {
      if (lists[i] === null) failedRepos.add(r);
      else fresh.push(...parseGhRuns(r, lists[i]));
    });
    // dépôt en échec : ses runs précédents restent, s'ils sont récents
    const keepOld = snap.fetchedAt !== null && now - snap.fetchedAt < STALE_KEEP_MS;
    const old = keepOld ? snap.runs.filter((r) => failedRepos.has(r.repo)) : [];
    const picked = pickRuns(fresh, t, now);
    for (const r of picked) {
      const key = `${r.repo}:${r.id}:${r.attempt}:${r.updatedAt}`;
      const hit = jobsCache.get(key);
      if (hit) {
        r.jobs = hit;
        continue;
      }
      const raw = await call(`repos/${r.repo}/actions/runs/${r.id}/jobs?per_page=100`);
      if (raw === null) {
        // jobs illisibles : ceux du passage précédent pour ce run, à défaut rien
        r.jobs = snap.runs.find((x) => x.repo === r.repo && x.id === r.id)?.jobs ?? null;
        continue;
      }
      r.jobs = parseGhJobs(raw);
      if (!runActive(r)) jobsCache.set(key, r.jobs);
    }
    if (jobsCache.size > 200) for (const k of [...jobsCache.keys()].slice(0, jobsCache.size - 200)) jobsCache.delete(k);
    const runs = [...picked, ...old];
    const failure = acc.failure;
    if (failure && fresh.length === 0 && repos.length > 0) {
      return { snap: { state: 'unavailable', fetchedAt: snap.fetchedAt, runs: keepOld ? snap.runs : [], error: failure.error }, quota: failure.quota };
    }
    return {
      snap: { state: failure ? 'unavailable' : 'ok', fetchedAt: failure ? snap.fetchedAt : now, runs, error: failure?.error ?? null },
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
      if (!t.repos.some(isRepo)) {
        snap = { state: 'idle', fetchedAt: snap.fetchedAt, runs: [], error: null };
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

/** Dépôts supplémentaires à suivre (`MONITOR_CI_GITHUB_REPOS=owner/a,owner/b`). */
export function extraRepos(): string[] {
  return (process.env.MONITOR_CI_GITHUB_REPOS ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(isRepo);
}
