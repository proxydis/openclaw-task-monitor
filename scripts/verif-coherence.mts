import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Vérification hors serveur de la visibilité « structurelle » et du garde-fou « travail invisible » :
 *
 *  - `lib/cli-procs.ts` (agents CLI racines, prompt, lanceur) et `lib/coherence.ts` (contrôle pur) ;
 *  - un scénario « sans lot » passé dans `buildGraph` : aucun process `run-lot.sh`, aucune branche
 *    suivie, runs GitHub fictifs (`fixtures/visibilite-sans-lot`, plus un run en cours), 4 process `claude` dont un
 *    `--print` lancé par le job systemd `lot-demo-mobile`. La CI en cours doit apparaître, les process
 *    aussi, la cohérence doit être bonne ;
 *  - les variantes où un élément manque (régression : la lecture voit, le graphe ne montre pas) : le
 *    bandeau doit se déclencher
 *    après plus de 2 passes ;
 *  - la même chose sous `MONITOR_REDACT=1` (processus enfant).
 *
 * `node scripts/verif-coherence.mts`
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REDACT_CHILD = process.argv.includes('--redact-child');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'verif-coherence-'));
// tout ce que `buildGraph` lit sur disque pointe vers un répertoire vide : seule la fixture compte
Object.assign(process.env, {
  OPENCLAW_HOME: path.join(TMP, 'oc'),
  MONITOR_STATE_DIR: path.join(TMP, 'state'),
  CLAUDE_CONFIG_DIR: path.join(TMP, 'claude'),
  CYCLE_LOT_CYCLES_DIR: path.join(TMP, 'cycles'),
  CYCLE_MOBILE_CYCLES_DIR: '',
  MONITOR_CI_STATE_DIR: path.join(TMP, 'ci'),
  MONITOR_CI_UNIT_RE: '^aucun-runner-dans-la-fixture$',
  MONITOR_CI_GITHUB_REPOS: '',
  MONITOR_REDACT: REDACT_CHILD ? '1' : '0',
  MONITOR_CI_GITHUB_DEFAULT_REPOS: 'acme/app-back,acme/app-front,acme/app-mobile',
});
register('./ts-resolve.mjs', import.meta.url);

const cli = await import('../lib/cli-procs.ts');
const cohm = await import('../lib/coherence.ts');
const cig = await import('../lib/ci-github.ts');
const { buildGraph, filterGraph } = await import('../lib/graph.ts');
type GraphData = import('../lib/types.ts').GraphData;
type GraphNode = import('../lib/types.ts').GraphNode;
type AgentNode = import('../lib/types.ts').AgentNode;
type TaskNode = import('../lib/types.ts').TaskNode;
type RawProc = import('../lib/procs.ts').RawProc;

let ok = 0;
const check = async (name: string, fn: () => void | Promise<void>) => {
  await fn();
  ok++;
  console.log(`ok  ${name}`);
};
const key = (m: unknown) => (typeof m === 'string' ? m : (m as { k: string } | null)?.k);
const par = (m: unknown) => (m as { p: Record<string, unknown> }).p;

// ------------------------------------------------------------------ fixture : process du scénario
const NOW = Date.parse('2026-06-15T09:19:00Z');
const HOME = os.homedir();
const WS = path.join(HOME, 'agents', 'agent-a');
const SHARED = path.join(HOME, 'outils', 'lot');
// pid au-delà de pid_max (4 194 304) : jamais un vrai process de la machine
const P = 9_000_000;
const min = (n: number) => NOW - n * 60_000;
const GARDE = `{"hooks":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"python3 ${SHARED}/garde.py"}]}]}}`;
const MOBILE_PROMPT =
  "Application d'exemple, lot de démonstration, carte 7 : corrige les retours de la revue sur la PR #103 (`feat/lot-demo-mobile`, tête relue `0a1b2c3`).\n\nLis d'abord le rapport de revue en entier.";
const cg = (unit: string) => `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}`;
type FP = { pid: number; ppid: number; cmd: string; started: number; cwd?: string; cgroup?: string };
const FIX_PROCS: FP[] = [
  // gateway et sa session OpenClaw : `collect` la rattache à son agent (cf. `verif-runtimes.mts`)
  { pid: P + 2000, ppid: 1, cmd: 'openclaw-gateway', started: min(900), cgroup: cg('openclaw-gateway.service') },
  { pid: P + 94315, ppid: P + 2000, cmd: '/usr/bin/node /home/user/openclaw/dist/cli-runner.js', started: min(4), cgroup: cg('openclaw-gateway.service') },
  {
    pid: P + 94322,
    ppid: P + 94315,
    cmd: `${HOME}/.nvm/versions/node/v26.13.0/bin/claude --mcp-config ${HOME}/.cache/openclaw-tmp/openclaw-cli-mcp-demo/mcp.json --effort high --settings {"disableAllHooks":true,"enabledPlugins":{}} --resume 0f6c2c1e-1111-4222-8333-944444444444`,
    started: min(4),
    cwd: path.join(HOME, '.openclaw', 'workspace'),
    cgroup: cg('openclaw-gateway.service'),
  },
  // job systemd du lot mobile : `claude --print "<prompt>"`
  { pid: P + 80282, ppid: 1, cmd: `/usr/bin/bash ${WS}/prompts/demo/mobile.sh`, started: min(62), cgroup: cg('lot-demo-mobile.service') },
  {
    pid: P + 80302,
    ppid: P + 80282,
    cmd: `claude --permission-mode bypassPermissions --print ${MOBILE_PROMPT}`,
    started: min(62),
    cwd: `${WS}/app-mobile-wt-demo`,
    cgroup: cg('lot-demo-mobile.service'),
  },
  { pid: P + 80400, ppid: P + 80302, cmd: '/bin/bash -c xcodebuild test', started: min(3), cgroup: cg('lot-demo-mobile.service') },
  // lot repris sans `run-lot.sh` : script de chaîne et deux `claude --settings {"hooks"…garde…} --print` (prompt sur l'entrée standard)
  { pid: P + 88700, ppid: 1, cmd: `/usr/bin/bash ${SHARED}/chaine.sh demo impl`, started: min(41), cgroup: cg('lot-demo-impl.service') },
  { pid: P + 88725, ppid: P + 88700, cmd: `/usr/bin/bash ${SHARED}/chaine.sh demo impl`, started: min(40), cgroup: cg('lot-demo-impl.service') },
  { pid: P + 88728, ppid: P + 88725, cmd: `claude --permission-mode bypassPermissions --settings ${GARDE} --print `, started: min(40), cwd: `${WS}/app-front`, cgroup: cg('lot-demo-impl.service') },
  { pid: P + 88764, ppid: P + 88700, cmd: `/usr/bin/bash ${SHARED}/chaine.sh demo impl`, started: min(40), cgroup: cg('lot-demo-impl.service') },
  { pid: P + 88768, ppid: P + 88764, cmd: `claude --permission-mode bypassPermissions --settings ${GARDE} --print `, started: min(40), cwd: `${WS}/app-back`, cgroup: cg('lot-demo-impl.service') },
  { pid: P + 88800, ppid: P + 88768, cmd: `python3 ${SHARED}/garde.py`, started: min(1), cgroup: cg('lot-demo-impl.service') },
];
const CLAUDES = [P + 80302, P + 88728, P + 88768, P + 94322];

const toRaw = (list: FP[]): Map<number, RawProc> =>
  new Map(list.map((p) => [p.pid, { pid: p.pid, ppid: p.ppid, comm: p.cmd.split(' ')[0].split('/').pop()!.slice(0, 15), cmd: p.cmd, ticks: 0, rssMb: 120, startedAt: p.started, cpuPct: 3 }]));
const metaOf = (list: FP[]) => (pid: number) => {
  const p = list.find((x) => x.pid === pid);
  return { cgroup: p?.cgroup ?? null, cwd: p?.cwd ?? null };
};
const unitPids = (list: FP[], unit: string) => list.filter((p) => p.cgroup === cg(unit)).map((p) => p.pid);

const sysTask = (unit: string, list: FP[], started: number): TaskNode => ({
  id: `systemd:${unit}`,
  kind: 'task',
  title: unit.replace(/\.service$/, ''),
  detail: list.find((p) => p.cgroup === cg(unit))?.cmd ?? unit,
  state: 'running',
  runtime: { k: 'runtime.systemd' },
  createdAt: started,
  startedAt: started,
  endedAt: null,
  durationMs: NOW - started,
  summary: null,
  error: null,
  res: { cpuPct: 0, rssMb: 0, procs: 0 },
  usage: null,
  pids: unitPids(list, unit),
  children: [],
});
const agent = (id: string, workspace: string, tasks: TaskNode[]): AgentNode => ({
  id,
  name: id,
  workspace,
  model: 'claude-opus-5-5',
  state: tasks.length ? 'running' : 'idle',
  res: { cpuPct: 0, rssMb: 0, procs: 0 },
  usage: null,
  lastActivityAt: NOW,
  stats: { liveSessions: 0, sessions: 0, subagents: 0, runningTasks: tasks.length, tasks24h: 0, failed24h: 0 },
  sessions: tasks.length
    ? [
        {
          key: `agent:${id}:__jobs`,
          sessionId: null,
          kind: 'main',
          title: { k: 'session.bgJobs' },
          subtitle: { k: 'session.bgJobsSub', p: { n: tasks.length } },
          channel: 'systemd',
          state: 'running',
          startedAt: NOW - 3_600_000,
          lastActivityAt: NOW,
          model: null,
          prompt: null,
          turns: 0,
          res: { cpuPct: 0, rssMb: 0, procs: 0 },
          usage: null,
          pids: tasks.flatMap((t) => t.pids ?? []),
          tasks,
          children: [],
        },
      ]
    : [],
});

type Scenario = { procs: FP[]; jobUnits: string[]; workUnits: string[]; absorbed?: boolean };
/** session de la gateway ; `absorbed` : non reconnue, laissée dans les process de la gateway */
const SESSION_PID = P + 94322;
const SCEN: Scenario = { procs: FIX_PROCS, jobUnits: ['lot-demo-mobile.service', 'lot-demo-impl.service'], workUnits: ['lot-demo-mobile.service', 'lot-demo-impl.service'] };

const ctxOf = (s: Scenario, now = NOW) => ({
  now,
  agents: [
    agent('main', path.join(HOME, '.openclaw', 'workspace'), []),
    agent('agent-a', WS, s.jobUnits.map((u) => sysTask(u, s.procs, Math.min(...s.procs.filter((p) => p.cgroup === cg(u)).map((p) => p.started))))),
  ],
  procs: toRaw(s.procs),
  gateway: { pid: P + 2000, ownPids: s.procs.filter((p) => p.cgroup === cg('openclaw-gateway.service') && (s.absorbed || p.pid !== SESSION_PID)).map((p) => p.pid), res: { cpuPct: 0, rssMb: 0, procs: 0 }, port: 18789, uptimeSec: 54_000 },
  browserPids: [],
  runtimes: s.absorbed ? [] : [{ pid: SESSION_PID, agentId: 'main', sessionKey: null, model: null, effort: 'high', cliSessionId: null, startedAt: min(4), pids: [SESSION_PID] }],
  looseByAgent: new Map<string, number[]>(s.absorbed ? [] : [['main', [SESSION_PID]]]),
  workUnits: s.workUnits.map((u) => ({ unit: u, description: `[systemd-run] ${u}`, startedAt: min(60), pids: unitPids(s.procs, u) })),
  pidMeta: metaOf(s.procs),
});

// CI GitHub : faux `gh` qui rend les réponses fictives figées du scénario
const FIX = path.join(HERE, 'fixtures', 'visibilite-sans-lot');
const fix = (f: string): string | null => (fs.existsSync(path.join(FIX, f)) ? fs.readFileSync(path.join(FIX, f), 'utf8') : null);
let ghCalls = 0;
const fixtureGh = async (p: string): Promise<string> => {
  ghCalls++;
  const m = p.match(/^repos\/acme\/app-(back|front|mobile)\/actions\/runs(?:\/(\d+)\/jobs)?\?(.*)$/);
  if (!m) throw Object.assign(new Error('x'), { stderr: 'gh: Not Found (HTTP 404)' });
  if (m[2]) return fix(`jobs-${m[2]}.json`) ?? '{"total_count":0,"jobs":[]}';
  if (/page=2/.test(m[3])) return '{"total_count":0,"workflow_runs":[]}';
  return fix(`${/status=failure/.test(m[3]) ? 'failures' : 'runs'}-${m[1]}.json`)!;
};
const shared = globalThis as typeof globalThis & { monitorCiGithub?: import('../lib/ci-github.ts').CiGithub };
const lu = cig.createCiGithub(fixtureGh);
await lu.want({ repos: [], optional: cig.defaultRepos(), branches: [], prs: [] }, NOW);
// les réponses figées n'ont que des runs finis : un run en cours s'y ajoute, seul attendu à l'affichage
const EN_COURS: import('../lib/ci-github.ts').GhRun = {
  ...lu.snapshot().runs.find((r) => r.id === 7000145)!,
  id: 7000200,
  status: 'in_progress',
  conclusion: null,
  createdAt: min(6),
  updatedAt: min(1),
  jobs: null,
};
const realCi: import('../lib/ci-github.ts').CiGithub = {
  ...lu,
  snapshot: () => {
    const s = lu.snapshot();
    return { ...s, runs: [EN_COURS, ...s.runs], fetched: [EN_COURS, ...s.fetched] };
  },
};
shared.monitorCiGithub = realCi;

/** `n` passes du graphe (le contrôle a une hystérésis de 2 passes) ; rend la dernière */
const passes = (s: Scenario, n: number): GraphData => {
  let g!: GraphData;
  for (let i = 0; i < n; i++) g = buildGraph(ctxOf(s, NOW + i * 2000));
  return g;
};
const nodeOf = (g: GraphData, pid: number) => g.nodes.filter((n) => n.procs.some((p) => p.pid === pid));
const byId = (g: GraphData, id: string) => g.nodes.find((n) => n.id === id);

if (!REDACT_CHILD) {
  // ---------------------------------------------------------------- cli-procs.ts (pur)
  await check('cliName / topCliPids : agents CLI racines seulement (un claude lancé par un claude fait partie de sa passe)', () => {
    assert.equal(cli.cliName('claude --print x'), 'claude');
    assert.equal(cli.cliName('/home/user/.nvm/versions/node/v26/bin/claude --resume a'), 'claude');
    assert.equal(cli.cliName('node /usr/lib/node_modules/@openai/codex/bin/codex exec y'), 'codex');
    assert.equal(cli.cliName('gemini -p z'), 'gemini');
    for (const no of ['claude-mcp-server', 'bash -c claude --print x', 'python3 /x/claude.py', 'node /x/serena']) assert.equal(cli.cliName(no), null, no);
    const raw = toRaw([...FIX_PROCS, { pid: P + 1, ppid: P + 80302, cmd: 'claude --print sous-tâche', started: NOW }]);
    assert.deepEqual(cli.topCliPids(raw), [...CLAUDES].sort((a, b) => a - b));
  });

  await check('cliPrompt : prompt de --print, rien sur l\'entrée standard, JSON de --settings coupé par ses espaces', () => {
    assert.ok(cli.cliPrompt(FIX_PROCS.find((p) => p.pid === P + 80302)!.cmd)!.startsWith("Application d'exemple, lot de démonstration, carte 7"));
    assert.equal(cli.cliPrompt(`claude --permission-mode bypassPermissions --settings ${GARDE} --print `), null);
    assert.equal(cli.cliPrompt(FIX_PROCS.find((p) => p.pid === P + 94322)!.cmd), null);
    assert.equal(cli.cliPrompt('claude --model opus "corrige le test"'), '"corrige le test"');
    assert.equal(cli.cliPrompt('claude'), null);
    assert.equal(cli.cliPrompt('claude mcp serve'), null);
    assert.equal(cli.cliPrompt('node /x/codex exec répare la CI'), 'répare la CI');
    // codex lancé par la gateway : `-c clé=valeur` n'est pas un prompt, `app-server` est un service
    const appServer = '/home/user/.openclaw/tools/codex-latest/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex -c cli_auth_credentials_store="ephemeral" -c thread_unload_delay_secs=0 app-server --listen stdio://';
    assert.equal(cli.cliName(appServer), 'codex');
    assert.equal(cli.cliPrompt(appServer), null);
    assert.equal(cli.cliService(appServer), 'app-server');
    assert.equal(cli.cliPrompt('codex -p rapide -m gpt-5 exec "ajoute un test"'), '"ajoute un test"');
    assert.equal(cli.cliService('claude mcp serve'), 'mcp');
    assert.equal(cli.promptHead(MOBILE_PROMPT, 40), "Application d'exemple, lot de démonstra…");
  });

  await check('launcherOfCgroup / launcherLabel / compactDur / cwdLabel', () => {
    assert.deepEqual(cli.launcherOfCgroup(cg('lot-demo-mobile.service')), { unit: 'lot-demo-mobile.service', scope: null });
    assert.deepEqual(cli.launcherOfCgroup('0::/user.slice/user-1000.slice/session-2.scope'), { unit: null, scope: 'session-2.scope' });
    assert.equal(cli.launcherOfCgroup('0::/user.slice/user-1000.slice/user@1000.service/app.slice/run-p1\\x2di2.service').unit, 'run-p1-i2.service');
    assert.equal(cli.launcherLabel('lot-demo-mobile.service', null), 'lot-demo-mobile');
    assert.equal(cli.launcherLabel(null, 'tmux-spawn-1.scope'), 'tmux-spawn-1');
    assert.equal(cli.launcherLabel(null, null), null);
    assert.deepEqual([35_000, 42 * 60_000, 187 * 60_000, 52 * 3_600_000].map(cli.compactDur), ['35s', '42min', '3h07', '2j04h']);
    assert.equal(cli.cwdLabel('/home/user/work/a/b/c', '/home/user'), '…/a/b/c');
    assert.equal(cli.cwdLabel('/home/user/work', '/home/user'), '~/work');
  });

  // ---------------------------------------------------------------- coherence.ts (pur)
  const run = (o: Partial<import('../lib/coherence.ts').CohRun>) => ({ id: 1, repo: 'o/r', workflow: 'CI', event: 'push', branch: 'main', status: 'completed', conclusion: 'success', createdAt: NOW - 3_600_000, updatedAt: NOW - 3_000_000, ...o });

  await check('expectedRuns : en cours ou en file seulement ; tout run fini exclu, échec récent compris', () => {
    const e = cohm.expectedRuns([
      run({ id: 1, status: 'in_progress', conclusion: null }),
      run({ id: 1, status: 'in_progress', conclusion: null }),
      run({ id: 2, status: 'queued', conclusion: null }),
      run({ id: 3, status: 'waiting', conclusion: null }),
      run({ id: 4, conclusion: 'failure', updatedAt: NOW - 60_000 }),
      run({ id: 5, conclusion: 'success' }),
      run({ id: 6, conclusion: 'cancelled' }),
      run({ id: 7, conclusion: 'skipped' }),
    ]);
    assert.deepEqual(e.map((r) => r.id), [1, 2, 3]);
  });

  await check('checkCoherence : écart signalé après plus de 2 passes, oublié dès qu\'il se résout ; bandeau', () => {
    const reality = { now: NOW, cli: [{ pid: 10, label: 'claude · x' }], gh: { state: 'ok' as const, runs: [run({ id: 9, status: 'queued', conclusion: null })] }, units: [{ unit: 'run-u1.service', pids: [11] }] };
    const shownAll = [{ id: 'cli:10', procs: [{ pid: 10 }] }, { id: 'ci:gh:o/r:9', procs: [] }, { id: 'u:run-u1.service', procs: [{ pid: 11 }] }];
    let st: ReadonlyMap<string, number> = new Map();
    let r = cohm.checkCoherence(reality, shownAll, st);
    assert.ok(r.coherence.ok);
    assert.deepEqual(r.coherence.checked, { procs: 1, ci: 1, units: 1 });
    assert.equal(cohm.coherenceBanner(r.coherence).level, 'ok');
    // unité montrée par un nœud qui porte un de ses process (job détaché, voie de lot…) : suffisant
    assert.ok(cohm.checkCoherence(reality, [shownAll[0], shownAll[1], { id: 'j:detached:11', procs: [{ pid: 11 }] }], new Map()).coherence.pending.length === 0);
    const none: { id: string; procs: { pid: number }[] }[] = [];
    for (let i = 1; i <= 3; i++) {
      r = cohm.checkCoherence(reality, none, st);
      st = r.streaks;
      if (i < cohm.MISSING_AFTER_PASSES) {
        assert.ok(r.coherence.ok, `passe ${i}`);
        assert.equal(r.coherence.pending.length, 3);
      }
    }
    assert.ok(!r.coherence.ok);
    assert.deepEqual(r.coherence.missing.map((m) => m.id).sort(), ['ci:o/r#9', 'proc:10', 'unit:run-u1.service']);
    const b = cohm.coherenceBanner(r.coherence);
    assert.equal(b.level, 'alert');
    assert.equal(b.n, 3);
    // l'écart se résout : plus rien, et un nouvel écart repart de zéro
    r = cohm.checkCoherence(reality, shownAll, st);
    assert.ok(r.coherence.ok && r.streaks.size === 0);
    assert.equal(cohm.coherenceBanner(null).level, 'none');
    // lecture GitHub absente : (b) non vérifié, pas d'écart inventé
    const off = cohm.checkCoherence({ ...reality, gh: { state: 'off', runs: [] } }, [shownAll[0], shownAll[2]], new Map());
    assert.equal(off.coherence.ciChecked, false);
    assert.equal(off.coherence.pending.length, 0);
  });
}

// ---------------------------------------------------------------- scénario sans lot dans buildGraph
const g = passes(SCEN, 3);
const active = filterGraph(g, false);
const inactive = filterGraph(g, true);

if (!REDACT_CHILD) {
  await check('scénario sans lot · CI : le run en cours dans les deux vues, les runs finis dans aucune (échec « Tiles publish » compris)', () => {
    assert.ok(ghCalls <= cig.MAX_CALLS, `${ghCalls} appels gh`);
    const finis: [string, number][] = [
      ['back', 7000130],
      ['back', 7000128],
      ['back', 7000146],
      ['front', 7000145], // Tiles publish ÉCHEC de moins de 24 h
      ['front', 7000142],
      ['mobile', 7000138],
    ];
    for (const [r, id] of finis) {
      const nid = `ci:gh:acme/app-${r}:${id}`;
      assert.ok(byId(g, nid), `${r} ${id} lu`);
      for (const v of [active, inactive]) assert.ok(!byId(v, nid), `${r} ${id} affiché`);
    }
    for (const v of [active, inactive]) {
      // sans lot reconnu : sous le nœud stable du dépôt, lui-même sous la gateway
      assert.equal(byId(v, 'ci:gh:acme/app-front:7000200')?.parent, 'ci:ghrepo:acme/app-front');
      const repo = byId(v, 'ci:ghrepo:acme/app-front')!;
      assert.equal(repo.parent, 'gw');
      assert.equal(key(repo.label), 'graph.gh.repo');
      // le compte du dépôt ne parle pas des runs masqués
      assert.deepEqual(par(repo.sub), { n: 1 });
      assert.equal(repo.startedAt, EN_COURS.createdAt);
      assert.deepEqual(v.nodes.filter((n) => n.kind === 'ci').map((n) => n.id).sort(), ['ci:gh:acme/app-front:7000200', 'ci:ghrepo:acme/app-front']);
    }
  });

  await check('scénario sans lot · process : les 4 claude dans la vue active, chacun dans un seul nœud, sans doublon', () => {
    for (const pid of CLAUDES) {
      assert.equal(nodeOf(g, pid).length, 1, `pid ${pid} dans un seul nœud`);
      assert.equal(nodeOf(active, pid).length, 1, `pid ${pid} dans la vue active`);
    }
    // job systemd du lot mobile : enrichi de son prompt, pas dupliqué
    const c23 = byId(g, 'j:systemd:lot-demo-mobile.service')!;
    assert.ok(c23.procs.some((p) => p.pid === P + 80302));
    assert.equal(key(c23.sub), 'graph.cli.jobSub');
    assert.ok(String(par(c23.sub).what).startsWith("Application d'exemple, lot de démonstration"));
    assert.ok(c23.facts.some((f) => f.k === 'graph.f.prompt'));
    assert.ok(!byId(g, `cli:${P + 80302}`) && !byId(g, 'u:lot-demo-mobile.service'));
    // lot repris sans run-lot.sh : un nœud par claude sous le job, hook de garde compris
    for (const [pid, dir] of [[P + 88728, 'app-front'], [P + 88768, 'app-back']] as const) {
      const n = byId(g, `cli:${pid}`)!;
      assert.ok(n, `cli:${pid}`);
      assert.equal(n.parent, 'j:systemd:lot-demo-impl.service');
      assert.equal(n.kind, 'cli');
      assert.equal(n.state, 'running');
      assert.equal(key(n.label), 'graph.cli.inDir');
      assert.ok(String(par(n.label).dir).endsWith(dir));
      assert.equal(key(n.sub), 'graph.cli.sub');
      assert.equal(par(n.sub).launcher, 'lot-demo-impl');
      assert.equal(par(n.sub).dur, '40min');
    }
    assert.ok(byId(g, `cli:${P + 88768}`)!.procs.some((p) => p.pid === P + 88800));
    // la session OpenClaw est sous son agent : ni dans la gateway, ni dans un second nœud
    assert.equal(byId(g, `r:${SESSION_PID}`)?.parent, 'a:main');
    assert.ok(!byId(g, 'gw')!.procs.some((p) => p.pid === SESSION_PID));
    assert.ok(!byId(g, `cli:${SESSION_PID}`));
  });

  await check('scénario sans lot · cohérence : ok, 4 process, 2 unités, runs GitHub vérifiés', () => {
    const c = g.coherence!;
    assert.ok(c, 'champ coherence présent');
    assert.ok(c.ok, JSON.stringify(c.missing));
    assert.deepEqual(c.missing, []);
    assert.deepEqual(c.pending, []);
    assert.equal(c.checked.procs, 4);
    assert.equal(c.checked.units, 2);
    assert.ok(c.ciChecked);
    // seul le run en cours est attendu : les échecs récents, masqués, ne sont pas un écart
    assert.equal(c.checked.ci, 1);
    assert.equal(active.coherence?.ok, true);
    assert.equal(cohm.coherenceBanner(active.coherence).level, 'ok');
  });

  await check('sans job reconnu (unités non attribuées) : les process restent visibles, rattachés à l\'agent du workspace', () => {
    const s: Scenario = { ...SCEN, jobUnits: [], workUnits: [] };
    const gg = passes(s, 3);
    for (const pid of CLAUDES) assert.equal(nodeOf(filterGraph(gg, false), pid).length, 1, `pid ${pid}`);
    assert.equal(byId(gg, `cli:${P + 80302}`)?.parent, 'a:agent-a');
    assert.ok(String(byId(gg, `cli:${P + 80302}`)!.label).startsWith("Application d'exemple"));
    assert.equal(par(byId(gg, `cli:${P + 80302}`)!.sub).launcher, 'lot-demo-mobile');
    assert.ok(gg.coherence!.ok);
  });

  await check('unité systemd-run au nom libre (hors workspace) avec un claude : un seul nœud u:<unité>, sous la gateway', () => {
    const extra: FP[] = [
      { pid: P + 95554, ppid: 1, cmd: '/usr/bin/bash /home/user/run.sh', started: min(30), cgroup: cg('demo-tache.service') },
      { pid: P + 95556, ppid: P + 95554, cmd: '/home/user/.nvm/bin/claude --permission-mode bypassPermissions --print ', started: min(30), cwd: '/home/user/work/demo-tache', cgroup: cg('demo-tache.service') },
      // session interactive dans un terminal, et un claude lancé par un outil de ce claude
      { pid: P + 70000, ppid: 1, cmd: 'claude', started: min(5), cwd: '/home/user/projets/demo', cgroup: '0::/user.slice/user-1000.slice/session-2.scope' },
      { pid: P + 70001, ppid: P + 70000, cmd: 'claude --print résume ce fichier', started: min(1), cgroup: '0::/user.slice/user-1000.slice/session-2.scope' },
    ];
    const s: Scenario = { procs: [...FIX_PROCS, ...extra], jobUnits: SCEN.jobUnits, workUnits: [...SCEN.workUnits, 'demo-tache.service'] };
    const gg = passes(s, 3);
    const u = byId(gg, 'u:demo-tache.service')!;
    assert.ok(u);
    assert.equal(u.kind, 'cli');
    assert.equal(u.parent, 'gw');
    assert.equal(key(u.label), 'graph.cli.inDir');
    assert.ok(u.procs.some((p) => p.pid === P + 95556) && u.procs.some((p) => p.pid === P + 95554));
    const term = byId(gg, `cli:${P + 70000}`)!;
    assert.equal(term.parent, 'gw');
    assert.equal(par(term.sub).launcher, 'session-2');
    assert.ok(term.procs.some((p) => p.pid === P + 70001), 'le claude de l\'outil fait partie de la passe');
    assert.ok(!byId(gg, `cli:${P + 70001}`));
    assert.ok(gg.coherence!.ok);
    assert.equal(gg.coherence!.checked.procs, 6);
    assert.equal(gg.coherence!.checked.units, 3);
  });

  await check('variante régression (la lecture voit les runs, le graphe ne les montre pas) → bandeau après 2 passes', () => {
    const snap = realCi.snapshot();
    shared.monitorCiGithub = { snapshot: () => ({ ...snap, runs: [] }), want: async () => {} };
    try {
      const g1 = passes(SCEN, 2);
      assert.ok(g1.coherence!.ok, 'pas encore au bout de 2 passes');
      assert.ok(g1.coherence!.pending.some((m) => m.id === 'ci:acme/app-front#7000200'));
      const g3 = buildGraph(ctxOf(SCEN, NOW + 10_000));
      assert.ok(!g3.coherence!.ok);
      const b = cohm.coherenceBanner(filterGraph(g3, false).coherence);
      assert.equal(b.level, 'alert');
      assert.ok(b.items.some((m) => m.id === 'ci:acme/app-front#7000200' && /Tiles publish/.test(m.label ?? '')));
      assert.ok(b.items.every((m) => m.kind === 'ci'));
    } finally {
      shared.monitorCiGithub = realCi;
    }
    assert.ok(passes(SCEN, 1).coherence!.ok, 'résolu dès le passage suivant');
  });

  await check('variante process volontairement absent (nœud retiré de l\'affichage) → bandeau', () => {
    const shown = filterGraph(g, false).nodes.filter((n) => n.id !== `cli:${P + 88728}`);
    const reality = {
      now: NOW,
      cli: CLAUDES.map((pid) => ({ pid, label: String(pid) })),
      gh: { state: 'ok' as const, runs: realCi.snapshot().fetched },
      units: SCEN.workUnits.map((u) => ({ unit: u, pids: unitPids(FIX_PROCS, u) })),
    };
    let st: ReadonlyMap<string, number> = new Map();
    let r!: ReturnType<typeof cohm.checkCoherence>;
    for (let i = 0; i < 3; i++) {
      r = cohm.checkCoherence(reality, shown, st);
      st = r.streaks;
    }
    assert.ok(!r.coherence.ok);
    assert.deepEqual(r.coherence.missing.map((m) => m.id), [`proc:${P + 88728}`]);
    assert.equal(cohm.coherenceBanner(r.coherence).n, 1);
  });

  await check('variante session absorbée par le nœud gateway → bandeau après 2 passes, résolu une fois rattachée', () => {
    assert.ok(passes(SCEN, 1).coherence!.ok);
    const s: Scenario = { ...SCEN, absorbed: true };
    assert.ok(passes(s, 2).coherence!.ok, 'pas encore au bout de 2 passes');
    const c = passes(s, 1).coherence!;
    assert.ok(!c.ok);
    assert.deepEqual(c.missing.map((m) => m.id), [`proc:${SESSION_PID}`]);
    assert.match(c.missing[0].label ?? '', /→ gw/);
    assert.ok(passes(SCEN, 1).coherence!.ok);
    // un service ou le nœud « autres » cachent autant que la gateway
    const reality = { now: NOW, cli: [{ pid: 10, label: 'claude' }], gh: { state: 'off' as const, runs: [] }, units: [] };
    for (const id of ['gw', 'other', 'svc:openclaw-gateway.service']) assert.equal(cohm.findGaps(reality, [{ id, procs: [{ pid: 10 }] }]).gaps.length, 1, id);
    assert.equal(cohm.findGaps(reality, [{ id: 'gw', procs: [{ pid: 10 }] }, { id: 's:x', procs: [{ pid: 10 }] }]).gaps.length, 0);
  });

  await check('MONITOR_REDACT=1 (processus enfant) : libellés masqués, aucun prompt exposé, cohérence ok', () => {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--redact-child'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /redact-ok/);
  });
} else {
  const json = JSON.stringify(filterGraph(g, true));
  assert.ok(!json.includes("Application d'exemple"), 'prompt exposé sous MONITOR_REDACT');
  assert.ok(!json.includes('app-mobile-wt-demo') && !json.includes('agents/agent-a/app-'), 'répertoire exposé');
  const c23 = byId(g, 'j:systemd:lot-demo-mobile.service')!;
  assert.equal(key(c23.label), 'redact.session');
  assert.equal(c23.sub, null);
  assert.deepEqual(c23.facts, []);
  for (const pid of CLAUDES) assert.equal(nodeOf(filterGraph(g, false), pid).length, 1);
  assert.ok(g.coherence!.ok);
  shared.monitorCiGithub = { snapshot: () => ({ ...realCi.snapshot(), runs: [] }), want: async () => {} };
  const g3 = passes(SCEN, 3);
  assert.ok(!g3.coherence!.ok);
  assert.ok(g3.coherence!.missing.every((m) => m.label === null));
  console.log('redact-ok');
  process.exit(0);
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${ok} vérifications passées`);
