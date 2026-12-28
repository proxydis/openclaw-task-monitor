import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';

/**
 * Vérification hors serveur de ce que la vue Graph montre de la CI : seulement ce qui est en cours ou
 * en attente, dans la vue active comme avec les unités terminées ou inactives.
 *
 *  - `ciShown` et `filterGraph` sur un graphe fictif : chaque état, lignée, natures hors CI ;
 *  - `buildGraph` avec un instantané GitHub fictif : runs, jobs, nœud du dépôt, garde-fou de cohérence.
 *
 * `node scripts/verif-ci-affichee.mts`
 */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'verif-ci-affichee-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
Object.assign(process.env, {
  OPENCLAW_HOME: path.join(TMP, 'oc'),
  MONITOR_STATE_DIR: path.join(TMP, 'state'),
  CLAUDE_CONFIG_DIR: path.join(TMP, 'claude'),
  CYCLE_LOT_CYCLES_DIR: path.join(TMP, 'cycles'),
  CYCLE_MOBILE_CYCLES_DIR: '',
  MONITOR_CI_STATE_DIR: path.join(TMP, 'ci'),
  MONITOR_CI_UNIT_RE: '^aucun-runner-dans-la-fixture$',
  MONITOR_CI_GITHUB_REPOS: '',
  MONITOR_CI_GITHUB_DEFAULT_REPOS: 'acme/app-back,acme/app-front',
  MONITOR_REDACT: '0',
});
register('./ts-resolve.mjs', import.meta.url);

const { buildGraph, ciShown, filterGraph } = await import('../lib/graph.ts');
const { ghJobState } = await import('../lib/ci-github.ts');
type GraphData = import('../lib/types.ts').GraphData;
type GraphNode = import('../lib/types.ts').GraphNode;
type GhRun = import('../lib/ci-github.ts').GhRun;
type GhJob = import('../lib/ci-github.ts').GhJob;

let ok = 0;
const check = (name: string, fn: () => void) => {
  fn();
  ok++;
  console.log(`ok  ${name}`);
};

const STATES: GraphNode['state'][] = ['running', 'idle', 'paused', 'done', 'failed', 'killed', 'scheduled', 'unknown'];
const node = (id: string, parent: string | null, kind: GraphNode['kind'], state: GraphNode['state']): GraphNode => ({
  id,
  parent,
  role: 'job',
  kind,
  label: id,
  sub: null,
  state,
  startedAt: null,
  endedAt: null,
  model: null,
  effort: null,
  activity: { type: 'none', text: null },
  usage: null,
  turnUsage: null,
  res: { cpuPct: 0, rssMb: 0, procs: 0 },
  procs: [],
  facts: [],
  note: null,
});
const graph = (nodes: GraphNode[]): GraphData => ({ ts: 0, nodes: [node('gw', null, 'gateway', 'running'), ...nodes], procCount: 0, inactive: true });
const idsOf = (g: GraphData, inactive: boolean) => filterGraph(g, inactive).nodes.map((n) => n.id).filter((id) => id !== 'gw');

check('CI : seuls « en cours » et « en attente » restent, même avec les terminés et inactifs', () => {
  const g = graph(STATES.map((s) => node(s, 'gw', 'ci', s)));
  assert.deepEqual(idsOf(g, true), ['running', 'scheduled']);
  assert.deepEqual(idsOf(g, false), ['running']);
});

check('natures hors CI : rien ne change, quel que soit l\'état', () => {
  for (const kind of ['agent', 'session', 'subagent', 'lane', 'runner', 'cycle', 'cli', 'systemd', 'detached', 'cron', 'service', 'browser', 'other'] as const) {
    assert.ok(STATES.every((state) => ciShown({ kind, state })), kind);
    const g = graph(STATES.map((s) => node(s, 'gw', kind, s)));
    assert.deepEqual(idsOf(g, true), STATES, kind);
    assert.deepEqual(idsOf(g, false), ['running'], kind);
  }
});

check('lignée : un parent de CI fini reste pour son descendant actif, sans ses autres enfants finis', () => {
  const g = graph([
    node('lot', 'gw', 'lane', 'done'),
    node('pr-rouge', 'lot', 'ci', 'failed'),
    node('run-fini', 'pr-rouge', 'ci', 'failed'),
    node('job-fini', 'run-fini', 'ci', 'failed'),
    node('run-actif', 'pr-rouge', 'ci', 'running'),
    node('job-actif', 'run-actif', 'ci', 'running'),
    node('job-vert', 'run-actif', 'ci', 'done'),
    node('pr-verte', 'lot', 'ci', 'done'),
    node('pr-attendue', 'lot', 'ci', 'scheduled'),
    node('lot-fini', 'gw', 'lane', 'failed'),
    node('pr-echec', 'lot-fini', 'ci', 'failed'),
  ]);
  assert.deepEqual(idsOf(g, false), ['lot', 'pr-rouge', 'run-actif', 'job-actif']);
  // la voie finie reste avec les inactifs, sans sa PR en échec
  assert.deepEqual(idsOf(g, true), ['lot', 'pr-rouge', 'run-actif', 'job-actif', 'pr-attendue', 'lot-fini']);
});

// ------------------------------------------------------------------ buildGraph, instantané GitHub fictif
const NOW = Date.parse('2026-06-15T09:19:00Z');
const job = (id: number, status: string, conclusion: string | null): GhJob => ({
  id,
  name: `job-${id}`,
  status,
  conclusion,
  state: ghJobState(status, conclusion),
  runner: null,
  startedAt: null,
  endedAt: null,
  url: null,
});
const run = (id: number, repo: string, status: string, conclusion: string | null, jobs: GhJob[] | null): GhRun => ({
  id,
  repo,
  workflow: `CI ${id}`,
  event: 'push',
  branch: 'main',
  sha: '0a1b2c3d4e5f',
  prs: [],
  status,
  conclusion,
  attempt: 1,
  createdAt: NOW - id * 60_000,
  updatedAt: NOW - 30_000,
  url: null,
  jobs,
});
const FRONT = 'acme/app-front';
const RUNS = [
  run(1, FRONT, 'in_progress', null, [job(11, 'in_progress', null), job(12, 'queued', null), job(13, 'completed', 'success'), job(14, 'completed', 'failure')]),
  run(2, FRONT, 'queued', null, null),
  run(3, FRONT, 'waiting', null, null),
  run(4, FRONT, 'completed', 'failure', [job(41, 'completed', 'failure')]),
  run(5, FRONT, 'completed', 'success', [job(51, 'completed', 'success')]),
  run(6, FRONT, 'completed', 'cancelled', null),
  run(7, FRONT, 'completed', 'action_required', null),
  run(8, 'acme/app-back', 'completed', 'failure', [job(81, 'completed', 'failure')]),
];
const shared = globalThis as typeof globalThis & { monitorCiGithub?: import('../lib/ci-github.ts').CiGithub };
const montrer = (runs: GhRun[]) => {
  shared.monitorCiGithub = {
    snapshot: () => ({ state: 'ok', fetchedAt: NOW, runs, fetched: RUNS, repos: ['acme/app-back', FRONT], error: null }),
    want: async () => {},
  };
};
const passes = (n: number): GraphData => {
  let g!: GraphData;
  for (let i = 0; i < n; i++) {
    g = buildGraph({
      now: NOW + i * 2000,
      agents: [],
      procs: new Map(),
      gateway: { pid: null, ownPids: [], res: { cpuPct: 0, rssMb: 0, procs: 0 }, port: null, uptimeSec: null },
      browserPids: [],
      runtimes: [],
      looseByAgent: new Map(),
      workUnits: [],
      pidMeta: () => ({ cgroup: null, cwd: null }),
    } as never);
  }
  return g;
};
const ATTENDUS = [`ci:gh:${FRONT}:1`, `ci:gh:${FRONT}:1:11`, `ci:gh:${FRONT}:1:12`, `ci:gh:${FRONT}:2`, `ci:gh:${FRONT}:3`, `ci:ghrepo:${FRONT}`];

check('CI GitHub : runs et jobs en cours ou en file, nœud du dépôt actif ; ni échec récent, ni dépôt au repos', () => {
  montrer(RUNS);
  const g = passes(3);
  for (const inactive of [false, true]) {
    const vue = filterGraph(g, inactive).nodes.filter((n) => n.kind === 'ci');
    assert.deepEqual(vue.map((n) => n.id).sort(), ATTENDUS, `inactive=${inactive}`);
    assert.deepEqual(vue.find((n) => n.id === `ci:ghrepo:${FRONT}`)!.sub, { k: 'graph.gh.repoSub', p: { n: 3 } });
  }
});

check('garde-fou : un échec masqué n\'est pas un écart, un run en cours ou en file sans nœud en est un', () => {
  montrer(RUNS);
  const bon = passes(4).coherence!;
  assert.ok(bon.ok && bon.ciChecked);
  assert.deepEqual([bon.missing, bon.pending], [[], []]);
  assert.equal(bon.checked.ci, 3);
  montrer(RUNS.slice(2));
  const casse = passes(3).coherence!;
  assert.equal(casse.ok, false);
  assert.deepEqual(casse.missing.map((m) => m.id).sort(), [`ci:${FRONT}#1`, `ci:${FRONT}#2`]);
});

console.log(`\n${ok} vérifications passées`);
