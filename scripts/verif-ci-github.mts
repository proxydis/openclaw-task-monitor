import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCiGithub,
  ghFailure,
  ghJobState,
  ghJobView,
  ghRunView,
  isRepo,
  nextDelay,
  parseGhJobs,
  parseGhRuns,
  pickRuns,
  ERROR_DELAY_MS,
  IDLE_DELAY_MS,
  MIN_DELAY_MS,
  ACTIVE_FAILURE_MS,
  DEFAULT_REPOS,
  defaultRepos,
  FAILURE_KEEP_MS,
  FAILURE_LIST_EVERY_MS,
  GH_PATH_RE,
  MAX_CALLS,
  QUOTA_DELAY_MS,
  RECENT_MS,
  RUNS_PER_REPO,
  failuresPath,
  runPinned,
  runsPath,
  type GhRun,
  type GhTargets,
} from '../lib/ci-github.ts';

/**
 * Vérification hors serveur de `lib/ci-github.ts` : analyse des réponses de l'API GitHub
 * Actions (forme réelle, identifiants neutralisés), choix des runs montrés, vues du graphe,
 * causes d'échec, et cache (cadence, repli silencieux, quota) avec un faux `gh`.
 * `node scripts/verif-ci-github.mts`
 */

let ok = 0;
const check = async (name: string, fn: () => void | Promise<void>) => {
  await fn();
  ok++;
  console.log(`ok  ${name}`);
};
const key = (m: unknown) => (typeof m === 'string' ? m : (m as { k: string }).k);
const par = (m: unknown) => (m as { p: Record<string, unknown> }).p;

const REPO = 'owner/app-back';
const NOW = Date.parse('2026-06-14T11:05:00Z');

// ------------------------------------------------------------------ réponses de l'API (forme réelle)
const runsJson = JSON.stringify({
  total_count: 4,
  workflow_runs: [
    {
      id: 900000004, name: 'Back CI', event: 'pull_request', head_branch: 'feat/lot-demo', head_sha: 'd66ab607aaaabbbbcccc',
      status: 'in_progress', conclusion: null, run_attempt: 1, pull_requests: [{ number: 101 }],
      created_at: '2026-06-14T10:50:00Z', updated_at: '2026-06-14T11:16:18Z', html_url: 'https://github.com/owner/app-back/actions/runs/900000004',
    },
    {
      id: 900000003, name: 'Scheduled probe', event: 'schedule', head_branch: 'main', head_sha: 'aaa',
      status: 'completed', conclusion: 'failure', run_attempt: 1, pull_requests: [],
      created_at: '2026-06-14T10:36:11Z', updated_at: '2026-06-14T10:40:00Z', html_url: 'https://github.com/owner/app-back/actions/runs/900000003',
    },
    {
      id: 900000002, name: 'Back CI', event: 'pull_request', head_branch: 'feat/lot-demo', head_sha: 'bbb',
      status: 'completed', conclusion: 'success', run_attempt: 2, pull_requests: [{ number: 101 }],
      created_at: '2026-06-14T09:00:00Z', updated_at: '2026-06-14T09:50:00Z', html_url: 'javascript:alert(1)',
    },
    { id: 'pas-un-nombre', name: 'cassé' },
    {
      id: 900000001, name: 'Back CI', event: 'pull_request', head_branch: 'feat/lot-demo', head_sha: 'ccc',
      status: 'completed', conclusion: 'failure', run_attempt: 1, pull_requests: [{ number: 101 }],
      created_at: '2026-06-14T08:00:00Z', updated_at: '2026-06-14T08:50:00Z', html_url: 'https://github.com/owner/app-back/actions/runs/900000001',
    },
  ],
});
const jobsJson = JSON.stringify({
  total_count: 6,
  jobs: [
    { id: 1, name: 'route', status: 'completed', conclusion: 'success', runner_name: 'runner-b', started_at: '2026-06-14T10:50:10Z', completed_at: '2026-06-14T10:50:20Z', html_url: 'https://github.com/owner/app-back/actions/runs/900000004/job/1' },
    { id: 2, name: 'oracle', status: 'completed', conclusion: 'success', runner_name: 'runner-a', started_at: '2026-06-14T10:52:17Z', completed_at: '2026-06-14T11:05:00Z', html_url: 'https://github.com/owner/app-back/actions/runs/900000004/job/2' },
    { id: 3, name: 'tests-1', status: 'in_progress', conclusion: null, runner_name: 'runner-a', started_at: '2026-06-14T10:55:25Z', completed_at: null, html_url: 'https://github.com/owner/app-back/actions/runs/900000004/job/3' },
    { id: 4, name: 'tests-2', status: 'queued', conclusion: null, runner_name: null, started_at: '2026-06-14T10:55:25Z', completed_at: null, html_url: 'https://github.com/owner/app-back/actions/runs/900000004/job/4' },
    { id: 5, name: 'env-parity', status: 'completed', conclusion: 'skipped', runner_name: null, started_at: '2026-06-14T10:50:02Z', completed_at: '2026-06-14T10:50:01Z', html_url: null },
    { id: 6, name: 'lint', status: 'completed', conclusion: 'failure', runner_name: 'runner-a', started_at: '2026-06-14T11:00:00Z', completed_at: '2026-06-14T11:10:00Z', html_url: 'https://github.com/owner/app-back/actions/runs/900000004/job/6' },
  ],
});

const runs = parseGhRuns(REPO, runsJson);
const jobs = parseGhJobs(jobsJson);

await check('parseGhRuns : runs lus, ligne cassée ignorée, lien non GitHub écarté', () => {
  assert.equal(runs.length, 4);
  const r = runs[0];
  assert.equal(r.id, 900000004);
  assert.equal(r.repo, REPO);
  assert.equal(r.workflow, 'Back CI');
  assert.deepEqual(r.prs, [101]);
  assert.equal(r.status, 'in_progress');
  assert.equal(r.conclusion, null);
  assert.equal(r.createdAt, Date.parse('2026-06-14T10:50:00Z'));
  assert.equal(r.jobs, null);
  assert.equal(runs[2].url, null);
  assert.equal(runs[2].attempt, 2);
});

await check('parseGhRuns / parseGhJobs : entrée illisible → liste vide, sans lever', () => {
  assert.deepEqual(parseGhRuns(REPO, 'pas du json'), []);
  assert.deepEqual(parseGhRuns(REPO, null), []);
  assert.deepEqual(parseGhRuns(REPO, { workflow_runs: 'x' }), []);
  assert.deepEqual(parseGhJobs('{'), []);
  assert.deepEqual(parseGhJobs({ message: 'API rate limit exceeded' }), []);
});

await check('ghJobState : statuts et conclusions GitHub', () => {
  assert.equal(ghJobState('in_progress', null), 'running');
  for (const s of ['queued', 'waiting', 'pending', 'requested']) assert.equal(ghJobState(s, null), 'queued');
  assert.equal(ghJobState('completed', 'success'), 'success');
  for (const c of ['failure', 'timed_out', 'startup_failure']) assert.equal(ghJobState('completed', c), 'failure');
  assert.equal(ghJobState('completed', 'cancelled'), 'cancelled');
  assert.equal(ghJobState('completed', 'skipped'), 'skipped');
  assert.equal(ghJobState('completed', 'action_required'), 'other');
});

await check('parseGhJobs : runner, état, pas de début pour un job en file', () => {
  assert.equal(jobs.length, 6);
  const t1 = jobs.find((j) => j.name === 'tests-1')!;
  assert.equal(t1.runner, 'runner-a');
  assert.equal(t1.state, 'running');
  assert.equal(t1.endedAt, null);
  const t2 = jobs.find((j) => j.name === 'tests-2')!;
  assert.equal(t2.state, 'queued');
  assert.equal(t2.runner, null);
  assert.equal(t2.startedAt, null);
  assert.equal(jobs.find((j) => j.name === 'env-parity')!.state, 'skipped');
});

await check('ghJobView : sous-titres avec le runner, job en file vivant', () => {
  const v = ghJobView(jobs.find((j) => j.name === 'tests-1')!);
  assert.equal(v.state, 'running');
  assert.equal(key(v.sub), 'graph.gh.job.running');
  assert.equal(par(v.sub).runner, 'runner-a');
  const q = ghJobView(jobs.find((j) => j.name === 'tests-2')!);
  assert.equal(q.state, 'running');
  assert.equal(key(q.sub), 'graph.gh.job.queued');
  assert.equal(key(ghJobView({ ...jobs[3], runner: 'runner-a' }).sub), 'graph.gh.job.assigned');
  const f = ghJobView(jobs.find((j) => j.name === 'lint')!);
  assert.equal(f.state, 'failed');
  assert.equal(key(f.sub), 'graph.gh.job.failure');
  assert.equal(ghJobView(jobs[0]).state, 'done');
  assert.equal(ghJobView({ ...jobs[0], state: 'cancelled', conclusion: 'cancelled' }).state, 'killed');
});

await check('ghRunView : run en cours — jobs en cours avec leur runner, sautés à part', () => {
  const v = ghRunView({ ...runs[0], jobs });
  assert.equal(v.state, 'running');
  assert.equal(key(v.sub), 'graph.gh.run.running');
  assert.equal(par(v.sub).cur, 'tests-1 @ runner-a');
  // 5 jobs montrés (env-parity sauté), 3 finis (route, oracle, lint)
  assert.equal(par(v.sub).n, 5);
  assert.equal(par(v.sub).done, 3);
  assert.deepEqual(v.skipped, ['env-parity']);
  assert.equal(v.shown.length, 5);
  assert.deepEqual(v.runners.sort(), ['runner-a', 'runner-b']);
  assert.deepEqual(v.red, ['lint']);
});

await check('ghRunView : en file, sans jobs lus, vert, rouge', () => {
  const queued = jobs.filter((j) => j.state !== 'running');
  assert.equal(key(ghRunView({ ...runs[0], jobs: queued }).sub), 'graph.gh.run.queued');
  assert.equal(key(ghRunView({ ...runs[0], jobs: null }).sub), 'graph.gh.run.activeNoJobs');
  const green = ghRunView({ ...runs[2], jobs: [jobs[0], jobs[1]] });
  assert.equal(green.state, 'done');
  assert.equal(key(green.sub), 'graph.gh.run.success');
  const red = ghRunView({ ...runs[3], jobs: [jobs[5]] });
  assert.equal(red.state, 'failed');
  assert.equal(key(red.sub), 'graph.gh.run.red');
  assert.equal(par(red.sub).red, 'lint');
});

const targets: GhTargets = { repos: [REPO], branches: [{ repo: REPO, branch: 'feat/lot-demo' }], prs: [{ repo: REPO, n: 101 }] };

await check('pickRuns : sans aucune cible de lot — actifs, dernier fini de chaque couple (workflow, évènement, branche)', () => {
  const picked = pickRuns(runs, NOW);
  // 900000001 (échec) est masqué par 900000002, succès plus récent du même couple
  assert.deepEqual(picked.map((r) => r.id), [900000004, 900000003, 900000002]);
  // la planification de main reste après 30 min (ancienne règle « autre branche ») : 47 h plus tard encore
  const later = pickRuns(runs, Date.parse('2026-06-14T10:40:00Z') + 47 * 3_600_000);
  assert.ok(later.some((r) => r.id === 900000003));
  assert.ok(later.some((r) => r.id === 900000002));
  // succès au-delà de RECENT_MS : plus montré ; échec : gardé jusqu'à FAILURE_KEEP_MS
  const t49 = Date.parse('2026-06-14T09:50:00Z') + RECENT_MS + 1;
  const old = pickRuns(runs, t49);
  assert.ok(!old.some((r) => r.id === 900000002));
  assert.ok(old.some((r) => r.id === 900000003));
  assert.ok(!pickRuns(runs, Date.parse('2026-06-14T10:40:00Z') + FAILURE_KEEP_MS + 1).some((r) => r.id === 900000003));
});

await check('pickRuns : un échec n\'est jamais masqué par le succès d\'une autre branche', () => {
  const red: GhRun = { ...runs[2], id: 7001, branch: 'feat/a', status: 'completed', conclusion: 'failure', createdAt: NOW - 3_600_000, updatedAt: NOW - 3_500_000 };
  const green: GhRun = { ...red, id: 7002, branch: 'feat/b', conclusion: 'success', createdAt: NOW - 60_000, updatedAt: NOW - 30_000 };
  const p = pickRuns([green, red], NOW);
  assert.deepEqual(p.map((r) => r.id).sort(), [7001, 7002]);
  // même branche : le succès plus récent résout l'échec
  assert.deepEqual(pickRuns([{ ...green, branch: 'feat/a' }, red], NOW).map((r) => r.id), [7002]);
  // même branche, autre évènement (dispatch manuel) : deux chaînes distinctes
  assert.equal(pickRuns([{ ...green, branch: 'feat/a', event: 'workflow_dispatch' }, red], NOW).length, 2);
});

await check('pickRuns : un run fini « skipped » n\'est pas montré et ne masque pas le dernier vrai run', () => {
  const skipped: GhRun = { ...runs[2], id: 900000005, status: 'completed', conclusion: 'skipped', createdAt: NOW - 60_000, updatedAt: NOW - 60_000 };
  const p = pickRuns([skipped, ...runs], NOW);
  assert.ok(!p.some((r) => r.id === 900000005));
  assert.ok(p.some((r) => r.id === 900000002));
  // actif : montré même si GitHub finira par le sauter
  assert.ok(pickRuns([{ ...skipped, status: 'queued', conclusion: null }], NOW).length === 1);
});

await check('pickRuns : une annulation est montrée sans masquer le dernier verdict ; un échec n\'est jamais caché par une annulation', () => {
  const green: GhRun = { ...runs[2], id: 7101, branch: 'feat/x', conclusion: 'success', createdAt: NOW - 5 * 3_600_000, updatedAt: NOW - 4 * 3_600_000 };
  const cancel: GhRun = { ...green, id: 7102, conclusion: 'cancelled', createdAt: NOW - 600_000, updatedAt: NOW - 500_000 };
  const oldCancel: GhRun = { ...green, id: 7100, conclusion: 'cancelled', createdAt: NOW - 6 * 3_600_000, updatedAt: NOW - 6 * 3_600_000 };
  assert.deepEqual(pickRuns([cancel, green, oldCancel], NOW).map((r) => r.id), [7102, 7101]);
  const red = { ...green, conclusion: 'failure' };
  const p = pickRuns([cancel, red], NOW);
  assert.deepEqual(p.map((r) => r.id), [7102, 7101]);
  assert.ok(runPinned(p[1], NOW));
});

await check('runPinned : en cours, ou échec de moins de 24 h (jamais coupé, jobs lus en premier)', () => {
  assert.ok(runPinned(runs[0], NOW));
  assert.ok(runPinned(runs[1], NOW));
  assert.ok(!runPinned(runs[2], NOW));
  assert.ok(!runPinned(runs[1], Date.parse('2026-06-14T10:40:00Z') + ACTIVE_FAILURE_MS + 1));
});

await check('pickRuns : plafond par dépôt hors runs épinglés, qui ne sont jamais coupés', () => {
  const many: GhRun[] = Array.from({ length: RUNS_PER_REPO + 8 }, (_, i) => ({
    ...runs[0],
    id: 1000 + i,
    workflow: `wf-${i}`,
    status: i < 2 ? 'queued' : 'completed',
    conclusion: i < 2 ? null : i < 4 ? 'failure' : 'success',
    createdAt: NOW - (40 - i) * 60_000,
    updatedAt: NOW - (40 - i) * 60_000,
  }));
  const p = pickRuns(many, NOW);
  // 2 actifs + 2 échecs récents (épinglés) + RUNS_PER_REPO autres
  assert.equal(p.length, 4 + RUNS_PER_REPO);
  for (const id of [1000, 1001, 1002, 1003]) assert.ok(p.some((r) => r.id === id), String(id));
});

await check('chemins : liste bornée par created>=, échecs à part, acceptés par la garde de ghGet', () => {
  const now = Date.parse('2026-06-15T09:19:00Z');
  assert.equal(runsPath('owner/a', now), 'repos/owner/a/actions/runs?per_page=100&created=%3E%3D2026-06-13');
  assert.equal(runsPath('owner/a', now, 2), 'repos/owner/a/actions/runs?per_page=100&created=%3E%3D2026-06-13&page=2');
  assert.equal(failuresPath('owner/a', now), 'repos/owner/a/actions/runs?per_page=50&status=failure&created=%3E%3D2026-06-08');
  for (const p of [runsPath('owner/a', now), runsPath('owner/a', now, 2), failuresPath('owner/a', now), 'repos/owner/a/actions/runs/123/jobs?per_page=100']) {
    assert.ok(GH_PATH_RE.test(p), p);
  }
  for (const bad of ['repos/owner/a/actions/runs?x=1;rm', 'repos/owner/a/pulls?per_page=1', 'repos/owner/a/actions/runs?a=b c', '/user']) assert.ok(!GH_PATH_RE.test(bad), bad);
});

await check('ghFailure : causes courtes, quota repéré', () => {
  assert.deepEqual(ghFailure({ code: 'ENOENT' }), { error: 'gh absent', quota: false });
  assert.equal(ghFailure({ killed: true, signal: 'SIGTERM' }).error, 'délai dépassé');
  assert.deepEqual(ghFailure({ stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' }), { error: 'quota API atteint', quota: true });
  assert.equal(ghFailure({ stderr: 'gh: You have exceeded a secondary rate limit (HTTP 403)' }).quota, true);
  assert.equal(ghFailure({ stderr: 'HTTP 401: Bad credentials' }).error, 'gh non authentifié');
  assert.equal(ghFailure({ stderr: 'gh: Not Found (HTTP 404)' }).error, 'dépôt introuvable (404)');
  assert.equal(ghFailure(null).error, 'appel gh en échec');
});

await check('nextDelay : 30 s au moins, plus lent au repos, après un échec, au quota', () => {
  const active = { state: 'ok' as const, fetchedAt: NOW, runs: [runs[0]], fetched: [], repos: [], error: null };
  assert.equal(nextDelay(active, false), MIN_DELAY_MS);
  assert.ok(MIN_DELAY_MS >= 30_000);
  assert.equal(nextDelay({ ...active, runs: [runs[2]] }, false), IDLE_DELAY_MS);
  assert.equal(nextDelay({ ...active, state: 'unavailable' }, false), ERROR_DELAY_MS);
  assert.equal(nextDelay({ ...active, state: 'unavailable' }, true), QUOTA_DELAY_MS);
});

await check('isRepo : seuls des identifiants owner/nom passent', () => {
  assert.ok(isRepo('owner/app-back'));
  for (const bad of ['app-back', 'owner/app back', '../x/y', 'owner/x?y=1', '-X/y', 'a/b/c']) assert.ok(!isRepo(bad), bad);
});

// ------------------------------------------------------------------ cache avec un faux gh
await check('cache : lecture seule (GET de listes et de jobs), jobs d\'un run fini lus une fois, cadence ≥ 30 s', async () => {
  const calls: string[] = [];
  const ci = createCiGithub(async (p) => {
    calls.push(p);
    if (p.includes('/jobs')) return jobsJson;
    return p.includes('status=failure') ? JSON.stringify({ total_count: 0, workflow_runs: [] }) : runsJson;
  });
  assert.equal(ci.snapshot().state, 'idle');
  await ci.want(targets, NOW);
  const s1 = ci.snapshot();
  assert.equal(s1.state, 'ok');
  assert.equal(s1.fetchedAt, NOW);
  assert.deepEqual(s1.runs.map((r) => r.id), [900000004, 900000003, 900000002]);
  assert.ok(s1.runs.every((r) => r.jobs && r.jobs.length === 6));
  // la vérité de référence du contrôle de cohérence : tous les runs lus, sans tri ni jobs
  assert.equal(s1.fetched.length, 4);
  assert.ok(s1.fetched.every((r) => r.jobs === null));
  assert.deepEqual(s1.repos, [REPO]);
  // liste + échecs + jobs des 3 runs montrés
  assert.equal(calls.length, 5);
  assert.ok(calls.every((c) => /^repos\/owner\/app-back\/actions\/runs(\/\d+\/jobs)?\?/.test(c)));
  assert.ok(calls.every((c) => GH_PATH_RE.test(c)));
  // trop tôt : aucun appel
  await ci.want(targets, NOW + MIN_DELAY_MS - 1);
  assert.equal(calls.length, 5);
  // après la cadence : la liste et le seul run actif sont relus, les runs finis viennent du cache, la
  // liste des échecs n'est relue qu'après FAILURE_LIST_EVERY_MS
  await ci.want(targets, NOW + MIN_DELAY_MS);
  assert.equal(calls.length, 7);
  assert.ok(calls.slice(5).some((c) => c.includes('/900000004/jobs')));
  assert.ok(!calls.slice(5).some((c) => c.includes('status=failure')));
  await ci.want(targets, NOW + FAILURE_LIST_EVERY_MS);
  assert.ok(calls.slice(7).some((c) => c.includes('status=failure')));
});

await check('cache : dépôt par défaut que gh ne voit pas (404) → ignoré en silence, pas d\'indicateur', async () => {
  const calls: string[] = [];
  const ci = createCiGithub(async (p) => {
    calls.push(p);
    if (p.startsWith('repos/owner/absent/')) throw Object.assign(new Error('x'), { stderr: 'gh: Not Found (HTTP 404)' });
    if (p.includes('/jobs')) return jobsJson;
    return p.includes('status=failure') ? '{"workflow_runs":[]}' : runsJson;
  });
  await ci.want({ repos: [], optional: ['owner/absent', REPO], branches: [], prs: [] }, NOW);
  const s = ci.snapshot();
  assert.equal(s.state, 'ok');
  assert.equal(s.error, null);
  assert.deepEqual(s.repos, [REPO]);
  assert.equal(s.runs.length, 3);
  // réessayé seulement après OPTIONAL_RETRY_MS
  const n = calls.filter((c) => c.startsWith('repos/owner/absent/')).length;
  await ci.want({ repos: [], optional: ['owner/absent', REPO], branches: [], prs: [] }, NOW + IDLE_DELAY_MS + 1);
  assert.equal(calls.filter((c) => c.startsWith('repos/owner/absent/')).length, n);
  // aucun dépôt par défaut dans le code : la liste vient de MONITOR_CI_GITHUB_DEFAULT_REPOS
  assert.deepEqual(DEFAULT_REPOS, []);
  const saved = process.env.MONITOR_CI_GITHUB_DEFAULT_REPOS;
  try {
    delete process.env.MONITOR_CI_GITHUB_DEFAULT_REPOS;
    assert.deepEqual(defaultRepos(), []);
    process.env.MONITOR_CI_GITHUB_DEFAULT_REPOS = 'acme/app-back, acme/app-front,pas-un-depot';
    assert.deepEqual(defaultRepos(), ['acme/app-back', 'acme/app-front']);
    process.env.MONITOR_CI_GITHUB_DEFAULT_REPOS = '';
    assert.deepEqual(defaultRepos(), []);
  } finally {
    if (saved === undefined) delete process.env.MONITOR_CI_GITHUB_DEFAULT_REPOS;
    else process.env.MONITOR_CI_GITHUB_DEFAULT_REPOS = saved;
  }
});

await check('cache : gh en échec → « indisponible », sans lever, runs récents gardés puis oubliés', async () => {
  let fail = false;
  const ci = createCiGithub(async (p) => {
    if (fail) throw Object.assign(new Error('Command failed'), { stderr: 'error connecting to api.github.com' });
    return p.includes('/jobs') ? jobsJson : runsJson;
  });
  await ci.want(targets, NOW);
  fail = true;
  await ci.want(targets, NOW + MIN_DELAY_MS);
  const s = ci.snapshot();
  assert.equal(s.state, 'unavailable');
  assert.equal(s.error, 'appel gh en échec');
  assert.equal(s.fetchedAt, NOW);
  assert.equal(s.runs.length, 3);
  // après un échec, pas de nouvel essai avant ERROR_DELAY_MS
  await ci.want(targets, NOW + MIN_DELAY_MS + 1000);
  assert.equal(ci.snapshot().runs.length, 3);
  await ci.want(targets, NOW + MIN_DELAY_MS + ERROR_DELAY_MS + 11 * 60_000);
  assert.equal(ci.snapshot().state, 'unavailable');
  assert.equal(ci.snapshot().runs.length, 0);
  // retour de GitHub
  fail = false;
  await ci.want(targets, NOW + 3 * 3_600_000);
  assert.equal(ci.snapshot().state, 'ok');
});

await check('cache : quota atteint → plus aucun appel du passage, attente de 15 min', async () => {
  let n = 0;
  const ci = createCiGithub(async () => {
    n++;
    throw Object.assign(new Error('x'), { stderr: 'API rate limit exceeded (HTTP 403)' });
  });
  const two: GhTargets = { ...targets, repos: [REPO, 'owner/app-front'] };
  await ci.want(two, NOW);
  assert.equal(ci.snapshot().state, 'unavailable');
  assert.equal(ci.snapshot().error, 'quota API atteint');
  const first = n;
  assert.ok(first <= 2);
  await ci.want(two, NOW + ERROR_DELAY_MS + 1);
  assert.equal(n, first);
  await ci.want(two, NOW + QUOTA_DELAY_MS);
  assert.ok(n > first);
});

await check('cache : coupé (MONITOR_CI_GITHUB=0) ou sans dépôt → aucun appel', async () => {
  let n = 0;
  const off = createCiGithub(async () => {
    n++;
    return runsJson;
  }, false);
  await off.want(targets, NOW);
  assert.equal(off.snapshot().state, 'off');
  const none = createCiGithub(async () => {
    n++;
    return runsJson;
  });
  await none.want({ repos: ['pas un dépôt'], branches: [], prs: [] }, NOW);
  assert.equal(none.snapshot().state, 'idle');
  assert.equal(n, 0);
});

await check('cache : un passage en cours n\'en lance pas un second', async () => {
  let n = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const ci = createCiGithub(async (p) => {
    n++;
    await gate;
    return p.includes('/jobs') ? jobsJson : runsJson;
  });
  const a = ci.want(targets, NOW);
  const b = ci.want(targets, NOW + 10 * MIN_DELAY_MS);
  assert.equal(a, b);
  release();
  await a;
  assert.equal(ci.snapshot().state, 'ok');
  assert.equal(n, 5);
});

// ------------------------------------------------------------------ scénario « CI sans lot » (fixtures)
// Réponses de l'API fictives, figées (champs utiles seulement) : aucun process run-lot.sh, donc aucune
// branche ni PR « suivie ». Avant le correctif, tout run fini expirait en 30 min et la vue active
// n'avait aucun nœud ci:gh.
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'visibilite-sans-lot');
const fix = (f: string): string | null => (fs.existsSync(path.join(FIX, f)) ? fs.readFileSync(path.join(FIX, f), 'utf8') : null);
const SCEN_NOW = Date.parse('2026-06-15T09:19:00Z');
const SCEN_REPOS = ['acme/app-back', 'acme/app-front', 'acme/app-mobile'];
const fixtureGh = async (p: string): Promise<string> => {
  const m = p.match(/^repos\/acme\/app-(back|front|mobile)\/actions\/runs(?:\/(\d+)\/jobs)?\?(.*)$/);
  if (!m) throw Object.assign(new Error('x'), { stderr: 'gh: Not Found (HTTP 404)' });
  if (m[2]) return fix(`jobs-${m[2]}.json`) ?? '{"total_count":0,"jobs":[]}';
  if (/page=2/.test(m[3])) return '{"total_count":0,"workflow_runs":[]}';
  return fix(`${/status=failure/.test(m[3]) ? 'failures' : 'runs'}-${m[1]}.json`)!;
};
const SCEN_TARGETS: GhTargets = { repos: [], optional: SCEN_REPOS, branches: [], prs: [] };

await check('scénario sans lot : les runs récents sont retenus (dont l\'échec « Tiles publish » épinglé)', async () => {
  const calls: string[] = [];
  const ci = createCiGithub(async (p) => {
    calls.push(p);
    return fixtureGh(p);
  });
  await ci.want(SCEN_TARGETS, SCEN_NOW);
  const s = ci.snapshot();
  assert.equal(s.state, 'ok');
  assert.deepEqual([...s.repos].sort(), SCEN_REPOS);
  assert.ok(calls.length <= MAX_CALLS, `${calls.length} appels`);
  const id = (repo: string, n: number) => s.runs.find((r) => r.repo === `acme/app-${repo}` && r.id === n);
  // app-back : Back CI succès la veille à 19:59 (dispatch) et 19:11 (PR), Nightly backup à 08:07
  assert.ok(id('back', 7000130), 'Back CI 19:59');
  assert.ok(id('back', 7000128), 'Back CI 19:11');
  assert.ok(id('back', 7000146), 'Nightly backup 08:07');
  // app-front : Tiles publish ÉCHEC à 07:09, Front CI succès à 05:00
  const pm = id('front', 7000145);
  assert.ok(pm, 'Tiles publish 07:09');
  assert.equal(pm!.conclusion, 'failure');
  assert.ok(runPinned(pm!, SCEN_NOW), 'échec < 24 h épinglé');
  assert.ok(id('front', 7000142), 'Front CI 05:00');
  // app-mobile : succès à 02:43 UTC
  assert.ok(id('mobile', 7000138), 'Mobile CI 02:43');
  // aucun run sauté ; les workflows planifiés ne noient pas la CI : un run par couple
  assert.ok(!s.runs.some((r) => r.conclusion === 'skipped'));
  const couples = new Set(s.runs.map((r) => `${r.repo}|${r.workflow}|${r.event}|${r.branch}`));
  assert.equal(couples.size, s.runs.length);
  // les jobs des runs épinglés sont lus en premier : l'échec Tiles publish a ses jobs, dont le rouge
  assert.ok(pm!.jobs && pm!.jobs.some((j) => j.state === 'failure'));
  // per_page=30 sans borne aurait vu 30 runs d'app-front, dont 20 sautés : la liste bornée en voit 67
  assert.equal(s.fetched.filter((r) => r.repo === 'acme/app-front' && r.createdAt! >= Date.parse('2026-06-13')).length, 67);
});

console.log(`\n${ok} vérifications passées`);
