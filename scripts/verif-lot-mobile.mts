/**
 * Vérification hors serveur des voies d'un lot mobile (`lib/lot-mobile.ts` et leur rendu dans `lib/graph.ts`) :
 *
 *   node scripts/verif-lot-mobile.mts
 *
 * Les journaux reprennent le format de `run-lot-mobile.sh` (dépôt agentic-dev) avec des valeurs anonymes. La
 * première partie appelle les fonctions pures ; la seconde écrit deux dossiers de lot (le lot et sa reprise) dans
 * un dossier temporaire et passe des process fictifs dans `buildGraph`, à côté d'un lot web.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'verif-lot-mobile-')));
Object.assign(process.env, {
  OPENCLAW_HOME: path.join(TMP, 'oc'),
  MONITOR_STATE_DIR: path.join(TMP, 'state'),
  CLAUDE_CONFIG_DIR: path.join(TMP, 'claude'),
  CYCLE_LOT_CYCLES_DIR: path.join(TMP, 'cycles'),
  CYCLE_MOBILE_CYCLES_DIR: '',
  MONITOR_CI_STATE_DIR: path.join(TMP, 'ci'),
  MONITOR_CI_UNIT_RE: '^aucun-runner$',
  MONITOR_CI_GITHUB: '0',
  MONITOR_CI_GITHUB_REPOS: '',
  MONITOR_CI_GITHUB_DEFAULT_REPOS: '',
  MONITOR_REDACT: '0',
});
register('./ts-resolve.mjs', import.meta.url);
const lm = await import('../lib/lot-mobile.ts');
const { buildGraph, filterGraph } = await import('../lib/graph.ts');
type MobileMode = import('../lib/lot-mobile.ts').MobileMode;
type MobileLane = import('../lib/lot-mobile.ts').MobileLane;
type GraphData = import('../lib/types.ts').GraphData;
type TaskNode = import('../lib/types.ts').TaskNode;
type RawProc = import('../lib/procs.ts').RawProc;

let ok = 0;
const check = (name: string, fn: () => void) => {
  fn();
  ok++;
  console.log(`ok  ${name}`);
};
const key = (m: unknown) => (typeof m === 'string' ? m : ((m as { k: string } | null)?.k ?? null));
const par = (m: unknown) => (m as { p: Record<string, unknown> }).p;

// ------------------------------------------------------------------ fonctions pures
const DAY = '2027-01-04T';
const at = (hms: string) => Date.parse(`${DAY}${hms}+01:00`);
const L = (hms: string, msg: string) => `${DAY}${hms}+01:00 ${msg}`;
const LOGS = '/lots/demo/logs';
const ETAPES = `# lot de démonstration
A1 A 1
A2 A 2 apres=B1 xcode=2
A3 A -
B1 B 3
C1 C 4
`;
type Fx = {
  mode?: MobileMode;
  since: string;
  etapes?: string;
  ok?: string[];
  chain?: string[];
  prompts?: Record<string, string>;
  passes?: Record<string, [string, string?]>;
  reports?: Record<string, [string, string?]>;
};
const lanes = (f: Fx): Map<string, MobileLane> =>
  lm.mobileLanes({
    mode: f.mode ?? 'impl',
    since: at(f.since),
    prefix: 'm010',
    logs: LOGS,
    appliC: 'android',
    steps: lm.parseMobileSteps(f.etapes ?? ETAPES),
    ok: new Set(f.ok ?? []),
    chain: (f.chain ?? []).join('\n'),
    files: {
      promptTs: (s) => (f.prompts?.[s] ? at(f.prompts[s]) : null),
      pass: (s) => ({ beginTs: f.passes?.[s] ? at(f.passes[s][0]) : null, endTs: f.passes?.[s]?.[1] ? at(f.passes[s][1]!) : null }),
      report: (p) => {
        const r = f.reports?.[path.basename(p)];
        return r ? { ts: at(r[0]), verdict: r[1] ?? '' } : null;
      },
    },
  });
const lane = (m: Map<string, MobileLane>, k: string): MobileLane => {
  const x = m.get(k);
  assert.ok(x, `voie ${k} absente (voies : ${[...m.keys()].join(', ')})`);
  return x;
};
const ATT = "attente d'un créneau Claude (1 job(s) lourd(s) extérieur(s), 3 créneaux)";

check('lignes de commande : lanceur, passe, partie mécanique ; run-lot.sh et le mode etat ne sont pas un lot mobile', () => {
  assert.deepEqual(lm.mobileLotArgs('run-lot.sh(mobile) /outils/run-lot-mobile.sh /lots/demo impl'), { dir: '/lots/demo', mode: 'impl' });
  assert.deepEqual(lm.mobileLotArgs('bash /outils/run-lot-mobile.sh /lots/demo fin'), { dir: '/lots/demo', mode: 'fin' });
  assert.equal(lm.mobileLotArgs('bash /outils/run-lot-mobile.sh /lots/demo etat'), null);
  assert.equal(lm.mobileLotArgs('bash /outils/run-lot.sh /lots/demo impl'), null);
  assert.equal(lm.mobilePassLog('/bin/bash -c "$1" --print <"$3" run-lot.sh:mobile-passe claude un-modele /l/m010-A1.prompt.md /l/m010-A1.log'), '/l/m010-A1.log');
  assert.equal(lm.mobilePassLog('systemd-run --user --unit u --wait /bin/bash -c "$1" run-lot.sh:mobile-passe claude un-modele /l/m010-A1.prompt.md /l/m010-A1.log'), null);
  assert.equal(lm.mobilePassLog('claude --print'), null);
  assert.equal(lm.mobileMecaStep('/l/m010-FIN-B-meca-2', 'm010'), 'FIN-B');
  assert.equal(lm.mobileMecaStep('/l/m010r1-FIN-B-meca-2', 'm010'), null);
});

check('lot.conf : affectations sur une ligne, LOGS facultatif, variables, cartes', () => {
  const c = lm.parseMobileConf('# PREFIX=non\nVERSION=M0.1.0; REL=release/0.1.0; PREFIX=m010\nREPO_MOBILE="$HOME/app-mobile"\ndeclare -A CARTE=([1]=aaa [2]=bbb)\n', '/lots/demo', { HOME: '/h' })!;
  assert.deepEqual([c.version, c.release, c.prefix, c.repo, c.logs, c.appliC, c.depot], ['M0.1.0', 'release/0.1.0', 'm010', '/h/app-mobile', LOGS, 'android', null]);
  assert.equal(c.cards.get('2'), 'bbb');
  const d = lm.parseMobileConf('VERSION=M0.1.0 REL=r PREFIX=m010\nREPO_MOBILE=/r\nAPPLI_C=ios\nLOGS=$LOT/journaux\nDEPOT=exemple/app-mobile', '/lots/demo')!;
  assert.deepEqual([d.logs, d.appliC, d.depot], ['/lots/demo/journaux', 'ios', 'exemple/app-mobile']);
  assert.equal(lm.parseMobileConf('PREFIX=m010', '/x'), null);
});

check('etapes.txt, noms des voies, branches (reprise et version à deux chiffres)', () => {
  const s = lm.parseMobileSteps(ETAPES);
  assert.deepEqual(s.map((x) => x.id), ['A1', 'A2', 'A3', 'B1', 'C1']);
  assert.deepEqual(s[1], { id: 'A2', voie: 'A', card: '2', after: 'B1', xcode: 2 });
  assert.deepEqual([...lm.mobileLaneKeys(s, 'impl', 'android').values()], ['ios', 'commun', 'android']);
  assert.deepEqual([...lm.mobileLaneKeys(s, 'fin', 'android').values()], ['FIN-ios', 'FIN-commun', 'FIN-android']);
  assert.deepEqual([...lm.mobileLaneKeys(s, 'pre', 'android')], [['A', 'PRE']]);
  assert.deepEqual([...lm.mobileLaneKeys(s, 'impl', 'ios').values()], ['ios (A)', 'commun', 'ios (C)']);
  assert.equal(lm.mobileBranch('m010r1', 'ios'), 'feat/M010-lot-ios');
  assert.equal(lm.mobileBranch('m0-11-1r2', 'commun'), 'feat/M0-11-1-lot-commun');
});

check('impl : passe en cours, attente apres=, attente de créneau, chacune dans sa voie', () => {
  const m = lanes({
    since: '09:00:00',
    ok: ['A1'],
    chain: [L('08:00:00', 'OK étape A1 : feat/M010-lot-ios poussée en 0000000'), L('09:00:03', ATT), L('09:00:03', 'créneau 2 pris, mémoire OK : 4000 Mio'), L('09:15:03', ATT)],
    prompts: { B1: '09:00:01', C1: '09:00:02' },
    passes: { B1: ['09:00:05'] },
  });
  const b = lane(m, 'commun');
  assert.deepEqual([b.step, b.mode, b.slot, b.waiting, b.stepTs, b.log], ['B1', 'claude', 2, false, at('09:00:05'), `${LOGS}/m010-B1.log`]);
  const a = lane(m, 'ios');
  assert.deepEqual([a.step, a.okCount, a.total, a.waiting, a.wait], ['A2', 1, 3, true, { kind: 'step', after: 'B1' }]);
  const c = lane(m, 'android');
  assert.deepEqual([c.step, c.waiting, c.wait, c.finished], ['C1', true, { kind: 'slot' }, false]);
});

check('impl : attente de la mémoire, puis d\'un créneau seulement', () => {
  const base = { since: '09:00:00', etapes: 'A1 A 1', prompts: { A1: '09:00:00' } };
  const mem = [L('09:00:01', 'attente mémoire : 2330 Mio (seuil 2560)'), L('09:00:01', ATT)];
  assert.deepEqual(lane(lanes({ ...base, chain: mem }), 'ios').wait, { kind: 'memory', free: '2330 Mio', min: '2560' });
  assert.deepEqual(lane(lanes({ ...base, chain: [...mem, L('09:15:01', ATT)] }), 'ios').wait, { kind: 'slot' });
});

check('impl : les traces d\'un lancement précédent ne comptent pas (consigne, journal, échec)', () => {
  const x = lane(
    lanes({ since: '12:00:00', etapes: 'A1 A 1', chain: [L('09:30:00', 'ÉCHEC étape A1 essai 2 : rc=1 local=1111111 origin=2222222')], prompts: { A1: '09:00:00' }, passes: { A1: ['09:20:00', '09:30:00'] } }),
    'ios',
  );
  assert.deepEqual([x.stopped, x.error, x.log, x.step, x.wait], [false, null, null, 'A1', null]);
});

check('impl : 1er essai raté (la voie continue), 2e essai raté (voie en échec), étape sautée', () => {
  const e1 = L('09:30:00', 'ÉCHEC étape A1 essai 1 : rc=255 local=1111111 origin=2222222');
  const base = { since: '09:00:00', etapes: 'A1 A 1\nA2 A 2', prompts: { A1: '09:00:00' }, passes: { A1: ['09:30:01'] as [string] } };
  const un = lane(lanes({ ...base, chain: [e1] }), 'ios');
  assert.deepEqual([un.stopped, un.waiting], [false, false]);
  assert.match(un.error!, /essai 1/);
  const deux = lane(lanes({ ...base, chain: [e1, L('10:00:00', 'ÉCHEC étape A1 essai 2 : rc=1 local=1111111 origin=2222222')] }), 'ios');
  assert.deepEqual([deux.stopped, deux.step, deux.endTs], [true, 'A1', at('10:00:00')]);
  const saut = lane(lanes({ since: '09:00:00', ok: ['B1'], chain: [L('09:10:00', 'A2 sautée : B1 en échec')], etapes: 'A2 A 2 apres=B1' }), 'ios');
  assert.deepEqual([saut.finished, saut.failed], [true, ' A2']);
});

check('impl : NE-PAS-LANCER et worktree impossible arrêtent la voie ; pause-quota l\'arrête sans échec', () => {
  const one = { since: '09:00:00', etapes: 'A1 A 1\nB1 B 2' };
  assert.ok(lane(lanes({ ...one, chain: [L('09:00:01', 'NE-PAS-LANCER : arrêt avant A1')] }), 'ios').stopped);
  const wt = lanes({ ...one, chain: [L('09:00:05', 'ÉCHEC : worktree /depots/app-mobile-wt-m010-ios')], prompts: { A1: '09:00:01' } });
  assert.deepEqual([lane(wt, 'ios').stopped, lane(wt, 'commun').stopped], [true, false]);
  const q = lane(lanes({ ...one, prompts: { A1: '09:00:01' }, passes: { A1: ['09:00:02'] }, chain: [L('09:40:00', 'PAUSE-QUOTA : étape A1 non notée faite, arrêt propre ; reprise illisible ; motif : usage limit reached')] }), 'ios');
  assert.deepEqual([q.quota, q.stopped, q.finished], [true, true, false]);
});

check('impl : voie finie dans ce lancement, ou déjà finie avant lui', () => {
  const m = lanes({ since: '09:00:00', ok: ['A1', 'C1'], etapes: 'A1 A 1\nC1 C 4', chain: [L('08:00:00', 'OK étape C1 : b poussée en 1'), L('09:20:00', 'OK étape A1 : b poussée en 2')] });
  assert.deepEqual([lane(m, 'ios').finished, lane(m, 'ios').endTs, lane(m, 'ios').okCount], [true, at('09:20:00'), 1]);
  assert.deepEqual([lane(m, 'android').finished, lane(m, 'android').endTs, lane(m, 'android').okCount], [true, null, 1]);
});

check('pre : une voie PRE, en cours puis finie', () => {
  const f: Fx = { mode: 'pre', since: '09:00:00', prompts: { pre: '09:00:01' }, passes: { pre: ['09:00:03'] } };
  const x = lane(lanes(f), 'PRE');
  assert.deepEqual([x.step, x.finished, x.stepTs], ['pre', false, at('09:00:03')]);
  assert.ok(lane(lanes({ ...f, chain: [L('09:30:00', 'OK étape pre : b poussée en 1')] }), 'PRE').finished);
});

check('fin : relecture, verrous, partie mécanique, rouge, correction, 2e passage, vert', () => {
  const base: Fx = { mode: 'fin', since: '09:00:00', etapes: 'A1 A 1', prompts: { 'FIN-A': '09:00:00' }, passes: { 'FIN-A': ['09:00:02'] } };
  const chain: string[] = [];
  const get = (o: Partial<Fx> = {}) => lane(lanes({ ...base, ...o, chain }), 'FIN-ios');
  let x = get();
  assert.deepEqual([x.step, x.mode, x.wait], ['FIN-A', 'claude', null]);
  chain.push(L('09:20:00', 'OK étape FIN-A : b poussée en 1'));
  x = get({ ok: ['FIN-A'] });
  assert.deepEqual([x.mode, x.mecaPass, x.wait, x.okCount], ['meca', 1, { kind: 'locks' }, 0]);
  const r1: Fx['reports'] = { 'm010-FIN-A-meca-1.md': ['09:21:00'] };
  x = get({ ok: ['FIN-A'], reports: r1 });
  assert.deepEqual([x.mode, x.mecaPass, x.wait, x.mecaDir], ['meca', 1, null, `${LOGS}/m010-FIN-A-meca-1`]);
  // le rapport d'une fin précédente n'est pas une partie mécanique en cours
  assert.deepEqual(get({ ok: ['FIN-A'], reports: { 'm010-FIN-A-meca-1.md': ['08:00:00'] } }).wait, { kind: 'locks' });
  chain.push(L('09:40:00', `FIN-A : ROUGE (${LOGS}/m010-FIN-A-meca-1.md), passe de correction 1/2`));
  const rouge: Fx['reports'] = { 'm010-FIN-A-meca-1.md': ['09:39:59', '1 commande(s) sur 6 : lint.'] };
  const corr: Partial<Fx> = { ok: ['FIN-A'], reports: rouge, prompts: { 'FIN-A-c1': '09:40:01' }, passes: { 'FIN-A-c1': ['09:40:03'] } };
  x = get(corr);
  assert.deepEqual([x.step, x.mode, x.correction, x.wait], ['FIN-A-c1', 'claude', 1, null]);
  assert.deepEqual(x.red, { step: 'FIN-A', pass: 1, verdict: '1 commande(s) sur 6 : lint.', report: `${LOGS}/m010-FIN-A-meca-1.md` });
  chain.push(L('09:50:00', 'OK étape FIN-A-c1 : b poussée en 2'));
  x = get({ ...corr, reports: { ...rouge, 'm010-FIN-A-meca-2.md': ['09:51:00'] } });
  assert.deepEqual([x.step, x.mode, x.mecaPass, x.correction], ['FIN-A', 'meca', 2, null]);
  chain.push(L('10:10:00', `FIN-A : partie mécanique VERTE (${LOGS}/m010-FIN-A-meca-2.md)`));
  x = get({ ...corr, reports: rouge });
  assert.deepEqual([x.finished, x.okCount, x.red, x.endTs], [true, 1, null, at('10:10:00')]);
});

check('fin : encore rouge après les corrections, ou partie mécanique non jouée : voie en échec', () => {
  const f: Fx = { mode: 'fin', since: '09:00:00', etapes: 'B1 B 1', ok: ['FIN-B'] };
  for (const msg of ['FIN-B : encore ROUGE après 2 corrections', 'FIN-B : partie mécanique non jouée ou délai (code 2, /r.md)', 'FIN-B : verrous mécaniques indisponibles depuis 6 h']) {
    const x = lane(lanes({ ...f, chain: [L('10:00:00', msg)] }), 'FIN-commun');
    assert.deepEqual([x.stopped, x.finished, x.error], [true, false, msg]);
  }
});

check('journal de passe : dernier essai, sortie de la passe ignorée', () => {
  const t = `=== début ${DAY}09:00:00+01:00 dev-m010-p-a1 ===\ntexte === début faux\n=== fin ${DAY}09:10:00+01:00 rc=1 ===\n=== début ${DAY}09:10:01+01:00 dev-m010-p-a1 ===\n`;
  assert.deepEqual(lm.parsePassLog(t), { beginTs: at('09:10:01'), endTs: null });
  assert.deepEqual(lm.parsePassLog(''), { beginTs: null, endTs: null });
});

// ------------------------------------------------------------------ dans le graphe : lot, reprise et lot web côte à côte
const NOW = at('10:00:00');
const P = 9_000_000;
const cg = (u: string) => `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${u}`;
type FP = { pid: number; ppid: number; cmd: string; started: number; unit: string; cwd?: string };
const write = (f: string, text: string, ts?: number) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  if (ts) fs.utimesSync(f, ts / 1000, ts / 1000);
};
const lot = (name: string, prefix: string, etapes: string, chain: string[], okSteps: string[]) => {
  const dir = path.join(TMP, name);
  write(path.join(dir, 'lot.conf'), `VERSION=M0.1.0; REL=release/0.1.0; PREFIX=${prefix}\nREPO_MOBILE=${TMP}/app-mobile\ndeclare -A CARTE=([1]=aaaa1111 [2]=bbbb2222 [3]=cccc3333)\n`);
  write(path.join(dir, 'etapes.txt'), etapes);
  write(path.join(dir, 'logs', `${prefix}-impl-chain.log`), `${chain.join('\n')}\n`);
  write(path.join(dir, 'logs', `${prefix}-ok.txt`), `${okSteps.join('\n')}\n`);
  return dir;
};
const D1 = lot('demo', 'm010', 'A1 A 1\nA2 A 2\nC1 C 3\n', [L('09:00:01', 'créneau 1 pris, mémoire OK : 4000 Mio'), L('09:30:00', 'OK étape A1 : feat/M010-lot-ios poussée en 1'), L('09:30:06', 'créneau 1 pris, mémoire OK : 4000 Mio')], ['A1', 'C1']);
const D2 = lot('demo-r1', 'm010r1', 'B1 B 3\n', [L('09:31:01', ATT)], []);
write(path.join(D1, 'logs/m010-A2.prompt.md'), 'x', at('09:30:05'));
write(path.join(D1, 'logs/m010-A2.log'), `=== début ${DAY}09:30:08+01:00 dev-m010-p-a2 ===\n`);
write(path.join(D2, 'logs/m010r1-B1.prompt.md'), 'x', at('09:31:00'));
// lot web : même agent, à côté
const WEB = path.join(TMP, 'web');
write(path.join(WEB, 'lot.conf'), `PREFIX=dev-100\nLOGS=${WEB}/logs\nREPO_BACK=${TMP}/app-back\n`);
write(path.join(WEB, 'etapes.txt'), 'W1 A back 7 feat/lot-100 -\n');
write(path.join(WEB, 'logs/dev-100-impl-chain.log'), `${L('09:00:00', '##### dev-100 impl lancée')}\n${L('09:00:01', `[voie A] === étape W1 : run Claude Code, créneau 3 (log ${WEB}/logs/dev-100-W1.log)`)}\n`);

const launcher = (dir: string) => `run-lot.sh(mobile) /outils/run-lot-mobile.sh ${dir} impl`;
const passe = (dir: string, prefix: string, s: string) =>
  `/bin/bash -c "$1" --permission-mode bypassPermissions --print --model "$2" <"$3" >>"$4" 2>&1; r=$?; exit "$r" run-lot.sh:mobile-passe claude un-modele ${dir}/logs/${prefix}-${s}.prompt.md ${dir}/logs/${prefix}-${s}.log`;
const PROCS: FP[] = [
  { pid: P + 1, ppid: 1, cmd: launcher(D1), started: at('09:00:00'), unit: 'dev-m010-impl.service' },
  { pid: P + 2, ppid: P + 1, cmd: launcher(D1), started: at('09:00:00'), unit: 'dev-m010-impl.service' },
  { pid: P + 3, ppid: P + 2, cmd: `systemd-run --user --unit dev-m010-p-a2 --collect --wait --quiet ${passe(D1, 'm010', 'A2')}`, started: at('09:30:08'), unit: 'dev-m010-impl.service' },
  { pid: P + 10, ppid: 1, cmd: passe(D1, 'm010', 'A2'), started: at('09:30:08'), unit: 'dev-m010-p-a2.service', cwd: `${TMP}/app-mobile-wt-m010-ios` },
  { pid: P + 11, ppid: P + 10, cmd: 'claude --permission-mode bypassPermissions --print --model un-modele', started: at('09:30:08'), unit: 'dev-m010-p-a2.service', cwd: `${TMP}/app-mobile-wt-m010-ios` },
  { pid: P + 12, ppid: P + 11, cmd: 'cargo test -p coeur', started: at('09:59:00'), unit: 'dev-m010-p-a2.service' },
  { pid: P + 20, ppid: 1, cmd: launcher(D2), started: at('09:31:00'), unit: 'dev-m010r1-impl.service' },
  { pid: P + 21, ppid: P + 20, cmd: launcher(D2), started: at('09:31:00'), unit: 'dev-m010r1-impl.service' },
  { pid: P + 22, ppid: P + 21, cmd: 'sleep 60', started: at('09:59:30'), unit: 'dev-m010r1-impl.service' },
  { pid: P + 30, ppid: 1, cmd: `bash /outils/run-lot.sh ${WEB} impl`, started: at('09:00:00'), unit: 'dev-100-impl.service' },
  { pid: P + 31, ppid: P + 30, cmd: 'claude --permission-mode bypassPermissions --print', started: at('09:00:01'), unit: 'dev-100-impl.service', cwd: `${TMP}/app-back` },
];
const graph = (procs: FP[], order?: string[], passes = 1): GraphData => {
  const units = order ?? [...new Set(procs.map((p) => p.unit))];
  const pidsOf = (u: string) => procs.filter((p) => p.unit === u).map((p) => p.pid);
  const res = { cpuPct: 0, rssMb: 0, procs: 0 };
  const tasks: TaskNode[] = units.map((u) => ({
    id: `systemd:${u}`, kind: 'task', title: u.replace(/\.service$/, ''), detail: u, state: 'running', runtime: { k: 'runtime.systemd' },
    createdAt: at('09:00:00'), startedAt: at('09:00:00'), endedAt: null, durationMs: 0, summary: null, error: null, res, usage: null, pids: pidsOf(u), children: [],
  }));
  const raw = new Map<number, RawProc>(procs.map((p) => [p.pid, { pid: p.pid, ppid: p.ppid, comm: 'x', cmd: p.cmd, ticks: 0, rssMb: 100, startedAt: p.started, cpuPct: 1 }]));
  let g!: GraphData;
  for (let i = 0; i < passes; i++) {
    g = buildGraph({
      now: NOW + i * 2000,
      agents: [{
        id: 'dev', name: 'dev', workspace: '/agents/dev', model: null, state: 'running', res, usage: null, lastActivityAt: NOW,
        stats: { liveSessions: 0, sessions: 0, subagents: 0, runningTasks: tasks.length, tasks24h: 0, failed24h: 0 },
        sessions: [{ key: 'agent:dev:__jobs', sessionId: null, kind: 'main', title: 'jobs', subtitle: null, channel: 'systemd', state: 'running', startedAt: NOW, lastActivityAt: NOW, model: null, prompt: null, turns: 0, res, usage: null, pids: [], tasks, children: [] }],
      }],
      procs: raw,
      gateway: { pid: null, ownPids: [], res, port: null, uptimeSec: null },
      browserPids: [], runtimes: [], looseByAgent: new Map(),
      workUnits: units.map((u) => ({ unit: u, description: u, startedAt: NOW, pids: pidsOf(u) })),
      pidMeta: (pid) => { const p = procs.find((x) => x.pid === pid); return { cgroup: p ? cg(p.unit) : null, cwd: p?.cwd ?? null }; },
    });
  }
  return g;
};
const node = (g: GraphData, id: string) => {
  const n = g.nodes.find((x) => x.id === id);
  assert.ok(n, `${id} absent (${g.nodes.map((x) => x.id).join(', ')})`);
  return n;
};
const fact = (n: { facts: { k: string; v: string }[] }, k: string) => n.facts.filter((f) => f.k === k).map((f) => f.v);
const J1 = 'systemd:dev-m010-impl.service';
const J2 = 'systemd:dev-m010r1-impl.service';

check('graphe : voie en cours sous le job du lot, avec l\'unit de sa passe, sa carte et son lien Trello', () => {
  const g = graph(PROCS);
  const n = node(g, `l:${J1}:ios`);
  assert.deepEqual([n.parent, n.kind, n.role, n.state], [`j:${J1}`, 'lane', 'subagent', 'running']);
  assert.deepEqual(n.label, { k: 'graph.laneCard', p: { ph: 'ios', card: '2' } });
  assert.deepEqual(n.procs.map((p) => p.pid), [P + 3, P + 10, P + 11, P + 12]);
  assert.deepEqual([fact(n, 'graph.f.step'), fact(n, 'graph.f.branch'), fact(n, 'graph.f.stepsDone'), fact(n, 'graph.f.slot')], [['A2'], ['feat/M010-lot-ios'], ['1/2'], ['1']]);
  assert.deepEqual([fact(n, 'graph.f.trello'), fact(n, 'graph.f.unit')], [['https://trello.com/c/bbbb2222'], ['dev-m010-p-a2.service']]);
  assert.equal(n.model, 'un-modele');
  assert.ok(!g.nodes.some((x) => x.id === 'j:systemd:dev-m010-p-a2.service' || x.id === 'u:dev-m010-p-a2.service' || x.id.startsWith('cli:')), 'passe en double');
  const c = node(g, `l:${J1}:android`);
  assert.deepEqual([c.state, key(c.sub), fact(c, 'graph.f.stepsDone')], ['done', 'graph.lane.done', ['1/1']]);
});

check('graphe : la reprise a ses propres voies à côté du lot, en attente d\'un créneau', () => {
  const n = node(graph(PROCS), `l:${J2}:commun`);
  assert.deepEqual([n.parent, n.state, n.label], [`j:${J2}`, 'running', { k: 'graph.lane', p: { ph: 'commun' } }]);
  assert.deepEqual([key(n.sub), par(n.sub).step, fact(n, 'graph.f.log')], ['graph.lane.waitSlot', 'B1', []]);
});

check('graphe : unit de la passe listée avant celle du lot, même résultat ; cohérence sans écart', () => {
  const order = ['dev-m010-p-a2.service', 'dev-100-impl.service', 'dev-m010r1-impl.service', 'dev-m010-impl.service'];
  const g = graph(PROCS, order, 3);
  assert.ok(!g.nodes.some((x) => x.id === 'j:systemd:dev-m010-p-a2.service'));
  assert.equal(node(g, `l:${J1}:ios`).procs.length, 4);
  assert.deepEqual([g.coherence?.ok, g.coherence?.pending], [true, []]);
  assert.ok(node(filterGraph(g, false), `l:${J1}:ios`), 'voie en cours dans la vue active');
});

check('graphe : passe sans lanceur vivant, ou étape inconnue : elle garde son nœud', () => {
  const seule = graph(PROCS.filter((p) => p.unit === 'dev-m010-p-a2.service'), undefined, 3);
  assert.equal(node(seule, 'j:systemd:dev-m010-p-a2.service').procs.length, 3);
  assert.equal(seule.coherence?.ok, true);
  const autre = PROCS.map((p) => (p.pid === P + 10 ? { ...p, cmd: passe(D1, 'm010', 'ZZ') } : p));
  assert.ok(node(graph(autre), 'j:systemd:dev-m010-p-a2.service'));
});

check('graphe : voie abandonnée sans ligne à son nom (plus aucun sous-shell) : arrêtée, pas « en attente »', () => {
  const n = node(graph(PROCS.filter((p) => ![P + 21, P + 22].includes(p.pid))), `l:${J2}:commun`);
  assert.equal(n.state, 'failed');
});

check('graphe : lot.conf illisible ou incomplet : le job et la passe gardent leurs nœuds, aucune exception', () => {
  const conf = path.join(D1, 'lot.conf');
  const old = fs.readFileSync(conf, 'utf8');
  fs.writeFileSync(conf, 'PREFIX=m010\n');
  const g = graph(PROCS);
  fs.writeFileSync(conf, old);
  assert.ok(node(g, `j:${J1}`) && node(g, 'j:systemd:dev-m010-p-a2.service'));
});

check('graphe : le lot web voisin a le même rendu avec et sans lots mobiles', () => {
  const pick = (g: GraphData) => g.nodes.filter((n) => n.id.includes('dev-100-impl'));
  const web = pick(graph(PROCS));
  assert.deepEqual(web.map((n) => n.id), ['j:systemd:dev-100-impl.service', 'l:systemd:dev-100-impl.service:A']);
  assert.deepEqual(web, pick(graph(PROCS.filter((p) => p.unit === 'dev-100-impl.service'))));
  assert.deepEqual([web[1].model, fact(web[1], 'graph.f.stepsDone')], [null, ['0']]);
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${ok} vérifications passées`);
