import assert from 'node:assert/strict';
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
  OTHER_RECENT_MS,
  QUOTA_DELAY_MS,
  RUNS_PER_REPO,
  TARGET_RECENT_MS,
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

await check('pickRuns : actifs, dernier fini par workflow d\'une branche suivie, autres récents seulement', () => {
  const picked = pickRuns(runs, targets, NOW);
  assert.deepEqual(picked.map((r) => r.id), [900000004, 900000003, 900000002]);
  // la planification de main n'est plus montrée après OTHER_RECENT_MS
  const later = pickRuns(runs, targets, Date.parse('2026-06-14T10:40:00Z') + OTHER_RECENT_MS + 1);
  assert.ok(!later.some((r) => r.id === 900000003));
  assert.ok(later.some((r) => r.id === 900000002));
  // sans cible : seulement l'actif (et rien de vieux)
  const none = pickRuns(runs, { repos: [REPO], branches: [], prs: [] }, NOW + OTHER_RECENT_MS);
  assert.deepEqual(none.map((r) => r.id), [900000004]);
  // une PR suivie suffit, même sans branche
  const byPr = pickRuns(runs, { repos: [REPO], branches: [], prs: [{ repo: REPO, n: 101 }] }, NOW + OTHER_RECENT_MS);
  assert.ok(byPr.some((r) => r.id === 900000002));
  // fenêtre des cibles
  const old = pickRuns(runs, targets, Date.parse('2026-06-14T09:50:00Z') + TARGET_RECENT_MS + 1);
  assert.ok(!old.some((r) => r.id === 900000002));
});

await check('pickRuns : un run fini « skipped » n\'est pas montré et ne masque pas le dernier vrai run', () => {
  const skipped: GhRun = { ...runs[2], id: 900000005, status: 'completed', conclusion: 'skipped', createdAt: NOW - 60_000, updatedAt: NOW - 60_000 };
  const p = pickRuns([skipped, ...runs], targets, NOW);
  assert.ok(!p.some((r) => r.id === 900000005));
  assert.ok(p.some((r) => r.id === 900000002));
  // actif : montré même si GitHub finira par le sauter
  assert.ok(pickRuns([{ ...skipped, status: 'queued', conclusion: null }], targets, NOW).length === 1);
});

await check('pickRuns : plafond par dépôt, les actifs d\'abord', () => {
  const many: GhRun[] = Array.from({ length: 12 }, (_, i) => ({
    ...runs[0],
    id: 1000 + i,
    workflow: `wf-${i}`,
    status: i < 2 ? 'queued' : 'completed',
    conclusion: i < 2 ? null : 'success',
    createdAt: NOW - (12 - i) * 60_000,
    updatedAt: NOW - (12 - i) * 60_000,
  }));
  const p = pickRuns(many, targets, NOW);
  assert.equal(p.length, RUNS_PER_REPO);
  assert.ok(p.some((r) => r.id === 1000) && p.some((r) => r.id === 1001));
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
  const active = { state: 'ok' as const, fetchedAt: NOW, runs: [runs[0]], error: null };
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
    return runsJson;
  });
  assert.equal(ci.snapshot().state, 'idle');
  await ci.want(targets, NOW);
  const s1 = ci.snapshot();
  assert.equal(s1.state, 'ok');
  assert.equal(s1.fetchedAt, NOW);
  assert.deepEqual(s1.runs.map((r) => r.id), [900000004, 900000003, 900000002]);
  assert.ok(s1.runs.every((r) => r.jobs && r.jobs.length === 6));
  assert.equal(calls.length, 4);
  assert.ok(calls.every((c) => /^repos\/owner\/app-back\/actions\/runs(\/\d+\/jobs)?\?/.test(c)));
  // trop tôt : aucun appel
  await ci.want(targets, NOW + MIN_DELAY_MS - 1);
  assert.equal(calls.length, 4);
  // après la cadence : la liste et le seul run actif sont relus, les runs finis viennent du cache
  await ci.want(targets, NOW + MIN_DELAY_MS);
  assert.equal(calls.length, 6);
  assert.ok(calls.slice(4).some((c) => c.includes('/900000004/jobs')));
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
  assert.equal(n, 4);
});

console.log(`\n${ok} vérifications passées`);
