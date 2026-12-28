import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Vérification hors serveur du rattachement des sessions d'agents à leurs process.
 *
 * Un arbre de process fictif, passé à `collectAll`, reproduit les façons dont OpenClaw lance le CLI :
 *
 *  - ancien : gateway → claude ;
 *  - >= 2026.12 : gateway → ancre (`service-child-group-anchor.js`) → claude ;
 *  - >= 2026.12 : gateway → worker → ancre → claude ;
 *
 * et ce qui y ressemble sans être une session : `ancre → bash → claude --print` (outil exec), un
 * `claude --print` détaché adopté par une ancre, un `claude` de terminal. On vérifie les trois vues
 * (Arbre : `agents`, Process : `procs`, Graph) et le contrôle « travail invisible ».
 *
 * `node scripts/verif-runtimes.mts`
 */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'verif-runtimes-'));
const OC = path.join(TMP, 'oc');
Object.assign(process.env, {
  OPENCLAW_HOME: OC,
  MONITOR_STATE_DIR: path.join(TMP, 'state'),
  CLAUDE_CONFIG_DIR: path.join(TMP, 'claude'),
  CYCLE_LOT_CYCLES_DIR: path.join(TMP, 'cycles'),
  CYCLE_MOBILE_CYCLES_DIR: '',
  MONITOR_CI_STATE_DIR: path.join(TMP, 'ci'),
  MONITOR_CI_UNIT_RE: '^aucun-runner-dans-la-fixture$',
  MONITOR_CI_GITHUB_REPOS: '',
  MONITOR_REDACT: '0',
  // ni forfait Anthropic ni forfait ChatGPT : aucun appel réseau
  MONITOR_PLAN_USAGE: '0',
});
register('./ts-resolve.mjs', import.meta.url);

type RawProc = import('../lib/procs.ts').RawProc;
type GraphData = import('../lib/types.ts').GraphData;
type SessionNode = import('../lib/types.ts').SessionNode;

const NOW = Date.now();
const min = (n: number) => NOW - n * 60_000;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ---------------------------------------------------------------- base OpenClaw fictive : 3 agents
const AGENTS = ['alpha', 'beta', 'gamma'] as const;
const sessionKey = (id: string) => `agent:${id}:main`;
fs.mkdirSync(OC, { recursive: true });
fs.writeFileSync(
  path.join(OC, 'openclaw.json'),
  JSON.stringify({ agents: { list: AGENTS.map((id) => ({ id, name: id, workspace: path.join(TMP, 'ws', id) })) } }),
);
AGENTS.forEach((id, i) => {
  const dir = path.join(OC, 'agents', id, 'agent');
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'openclaw-agent.sqlite'));
  db.exec('create table session_nodes (session_key text, current_session_id text, entry_json text, updated_at integer)');
  db.prepare('insert into session_nodes values (?, ?, ?, ?)').run(
    sessionKey(id),
    `oc-${id}`,
    JSON.stringify({ sessionId: `oc-${id}`, updatedAt: min(1), cliSessionIds: { 'claude-cli': uuid(i + 1) } }),
    min(1),
  );
  db.close();
});

// aucun appel `gh`
const shared = globalThis as typeof globalThis & { monitorCiGithub?: import('../lib/ci-github.ts').CiGithub };
const ci = (await import('../lib/ci-github.ts')).createCiGithub(async () => {
  throw new Error('hors ligne');
});
shared.monitorCiGithub = { ...ci, want: async () => {} };

const { collectAll } = await import('../lib/collect.ts');
const cli = await import('../lib/cli-procs.ts');

let ok = 0;
const check = (name: string, fn: () => void) => {
  fn();
  ok++;
  console.log(`ok  ${name}`);
};

// ---------------------------------------------------------------- arbre de process fictif
// pid au-delà de pid_max (4 194 304) : jamais un vrai process de la machine
const P = 9_000_000;
const DIST = '/opt/node/lib/node_modules/openclaw/dist';
const ANCHOR = `/opt/node/bin/node ${DIST}/process/supervisor/service-child-group-anchor.js`;
const session = (n: number, flag = '--session-id') =>
  `/opt/node/bin/claude --mcp-config /tmp/demo/mcp.json --effort high --settings {"disableAllHooks":true} --print --output-format stream-json --model claude-opus-5-6 ${flag} ${uuid(n)}`;
type FP = [pid: number, ppid: number, cmd: string, started?: number];
const GW = P + 1;
const DIRECT = P + 10;
const ANCHOR_B = P + 20;
const CLI_B = P + 21;
const MCP_B = P + 22;
const ADOPTED = P + 23;
const WORKER = P + 30;
const ANCHOR_C = P + 31;
const CLI_C = P + 32;
const ANCHOR_X = P + 40;
const SHELL_X = P + 41;
const CLI_X = P + 42;
const ANCHOR_EMPTY = P + 50;
const TERMINAL = P + 60;
const TREE: FP[] = [
  [GW, 1, `/opt/node/bin/node ${DIST}/index.js gateway --port 18789`, min(600)],
  // ancien lancement : enfant direct
  [DIRECT, GW, session(1), min(9)],
  // ancre enfant direct de la gateway, session reprise, serveur MCP, et une commande détachée adoptée
  [ANCHOR_B, GW, ANCHOR, min(8)],
  [CLI_B, ANCHOR_B, session(2, '--resume'), min(8)],
  [MCP_B, CLI_B, 'python3 /opt/outils/serveur.py', min(7)],
  [ADOPTED, ANCHOR_B, 'claude --print tâche détachée', min(2)],
  // ancre sous un worker de la gateway
  [WORKER, GW, `/opt/node/bin/node ${DIST}/process/spawn-broker/worker.js`, min(600)],
  [ANCHOR_C, WORKER, ANCHOR, min(6)],
  [CLI_C, ANCHOR_C, session(3), min(6)],
  // outil exec : la même ancre porte un shell, qui lance lui-même un claude
  [ANCHOR_X, WORKER, ANCHOR, min(5)],
  [SHELL_X, ANCHOR_X, '/bin/bash --noprofile --norc -c eval "claude --print"', min(5)],
  [CLI_X, SHELL_X, 'claude --permission-mode bypassPermissions --print', min(5)],
  // ancre dont la commande n'est pas encore née
  [ANCHOR_EMPTY, GW, ANCHOR, min(0)],
  // terminal, hors de la gateway
  [TERMINAL, 1, 'claude', min(30)],
];
const toRaw = (list: FP[]): Map<number, RawProc> =>
  new Map(
    list.map(([pid, ppid, cmd, startedAt = NOW]) => [pid, { pid, ppid, comm: cmd.split(' ')[0].split('/').pop()!, cmd, ticks: 0, rssMb: 100, startedAt, cpuPct: 1 }]),
  );
const SESSIONS: [string, number, number[]][] = [
  ['alpha', DIRECT, [DIRECT]],
  ['beta', CLI_B, [ANCHOR_B, CLI_B, MCP_B, ADOPTED]],
  ['gamma', CLI_C, [ANCHOR_C, CLI_C]],
];
const nodesOf = (g: GraphData, pid: number) => g.nodes.filter((n) => n.procs.some((p) => p.pid === pid)).map((n) => n.id);
const sorted = (l: Iterable<number>) => [...l].sort((a, b) => a - b);

// ---------------------------------------------------------------- reconnaissance (pur)
check('gatewayRuntimes : enfant direct, ancre directe, ancre sous worker ; rien d\'autre', () => {
  assert.deepEqual([...cli.gatewayRuntimes(toRaw(TREE), GW)].sort((a, b) => a[0] - b[0]), [[DIRECT, null], [CLI_B, ANCHOR_B], [CLI_C, ANCHOR_C]]);
});

check('gatewayRuntimes : un shell dans la chaîne la rompt, même avec un identifiant de session', () => {
  const via = (...cmds: string[]) => cli.gatewayRuntimes(toRaw([TREE[0], ...cmds.map((c, i): FP => [P + 100 + i, i ? P + 99 + i : GW, c])]), GW).size;
  assert.equal(via(ANCHOR, session(9)), 1);
  assert.equal(via(ANCHOR, '/bin/bash -c x', session(9)), 0);
  assert.equal(via('/bin/bash -c x', ANCHOR, session(9)), 0);
  assert.equal(via('/bin/bash -c /opt/node/bin/claude --print x', 'claude --print x'), 0);
  // la session a fini, un `claude --print` détaché reste seul sous l'ancre
  assert.equal(via(ANCHOR, 'claude --print tâche détachée'), 0);
  assert.equal(via(ANCHOR, '/opt/node/bin/codex -c a=b app-server'), 1);
  // hors de la gateway
  assert.equal(cli.gatewayRuntimes(toRaw([[P + 1, 1, ANCHOR], [P + 2, P + 1, session(9)]]), null).size, 0);
  // installations antérieures : le drapeau suffit
  assert.equal(cli.gatewayRuntimes(toRaw([[P + 2, 1, 'claude --append-system-prompt-file /tmp/openclaw-cli-system-prompt-x']]), null).size, 1);
});

check('isGroupAnchor : le script lancé par node, pas une commande qui le cite', () => {
  assert.ok(cli.isGroupAnchor(ANCHOR));
  assert.ok(cli.isGroupAnchor(`node --max-old-space-size=64 ${DIST}/process/supervisor/service-child-group-anchor.js`));
  assert.ok(!cli.isGroupAnchor('grep -r service-child-group-anchor.js .'));
  assert.ok(!cli.isGroupAnchor(`node ${DIST}/index.js gateway`));
});

// ---------------------------------------------------------------- les trois vues
const run = (list: FP[]) => collectAll({ procs: toRaw(list) });
let r = run(TREE);

check('vue Arbre : chaque agent en cours, sa session porte ses process, ancre comprise une seule fois', () => {
  const pidsSeen: number[] = [];
  for (const [id, , pids] of SESSIONS) {
    const a = r.snapshot.agents.find((x) => x.id === id)!;
    assert.equal(a.state, 'running', id);
    const s = a.sessions.find((x: SessionNode) => x.key === sessionKey(id))!;
    assert.equal(s.state, 'running');
    assert.deepEqual(sorted(s.pids), sorted(pids), id);
    assert.equal(a.res.procs, pids.length);
    assert.ok(!a.sessions.some((x: SessionNode) => x.key.endsWith(':__jobs')), 'aucun job détaché parasite');
    pidsSeen.push(...s.pids);
  }
  assert.equal(new Set(pidsSeen).size, pidsSeen.length);
  assert.equal(r.snapshot.totals.activeAgents, 3);
  // la gateway garde elle-même, son worker, l'ancre et le shell de l'outil exec, l'ancre vide
  assert.equal(r.snapshot.gateway.res.procs, 5);
});

check('vue Process : sessions étiquetées agent-cli, ni l\'ancre ni les autres claude', () => {
  const kinds = new Map(r.snapshot.procs.map((p) => [p.pid, p.kind]));
  assert.deepEqual(sorted([...kinds].filter(([, k]) => k === 'agent-cli').map(([pid]) => pid)), sorted(SESSIONS.map((s) => s[1])));
  assert.equal(kinds.get(ANCHOR_B), 'child');
  assert.equal(kinds.get(GW), 'gateway');
});

check('vue Graph : un nœud par process, session sous son agent, claude de l\'outil exec à part, pas de nœud parasite', () => {
  for (const [pid] of TREE) assert.equal(nodesOf(r.graph, pid).length, 1, `pid ${pid} : ${nodesOf(r.graph, pid)}`);
  for (const [id, , pids] of SESSIONS) {
    for (const pid of pids) assert.deepEqual(nodesOf(r.graph, pid), [`s:${sessionKey(id)}`]);
    assert.equal(r.graph.nodes.find((n) => n.id === `s:${sessionKey(id)}`)!.parent, `a:${id}`);
  }
  assert.deepEqual(nodesOf(r.graph, CLI_X), [`cli:${CLI_X}`]);
  assert.deepEqual(nodesOf(r.graph, TERMINAL), [`cli:${TERMINAL}`]);
  assert.deepEqual(sorted(r.graph.nodes.find((n) => n.id === 'gw')!.procs.map((p) => p.pid)), [GW, WORKER, ANCHOR_X, SHELL_X, ANCHOR_EMPTY]);
  assert.ok(!r.graph.nodes.some((n) => n.kind === 'detached' || n.kind === 'service' || n.kind === 'other'));
});

check('contrôle « travail invisible » : rien à signaler, écart nul même en observation', () => {
  for (let i = 0; i < 3; i++) r = run(TREE);
  const c = r.graph.coherence!;
  const fake = (l: { id: string }[]) => l.filter((m) => m.id.startsWith('proc:'));
  assert.deepEqual([fake(c.missing), fake(c.pending)], [[], []]);
  assert.equal(c.checked.procs, 6);
});

check('ancre orpheline (gateway disparue) : le job est la commande portée, jamais l\'ancre', () => {
  const ws = path.join(TMP, 'ws', 'alpha');
  const job = P + 71;
  const g = run([
    [P + 70, 1, ANCHOR, min(3)],
    [job, P + 70, `/bin/bash ${ws}/tache.sh`, min(3)],
    [P + 72, 1, ANCHOR, min(3)],
  ]);
  const ids = g.graph.nodes.filter((n) => n.procs.length).map((n) => n.id);
  assert.deepEqual(ids, [`j:detached:${job}`]);
  const tasks = g.snapshot.agents.find((a) => a.id === 'alpha')!.sessions.flatMap((s) => s.tasks).filter((t) => t.id.startsWith('detached:'));
  assert.deepEqual(tasks.map((t) => t.id), [`detached:${job}`]);
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${ok} vérifications passées`);
