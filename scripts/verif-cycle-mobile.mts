/**
 * Vérification hors serveur de la lecture du cycle de lot mobile (`lib/cycle-mobile.ts`) :
 *
 *   node scripts/verif-cycle-mobile.mts
 *
 * Les états sont fabriqués au format de `<dossier>/M<x.y.z>/etat.json` écrit par `cycle-mobile`
 * (dépôt agentic-dev), une fixture par étape du cycle, plus l'arrêt, la pause-quota, le lot livré
 * (moins et plus de 24 h), le pouls périmé, l'état corrompu et le mode essai. Les valeurs sont
 * anonymes (dépôt, agents, chemins). Seule écriture : un dossier temporaire pour la lecture sur
 * disque (`readMobileCycles`), supprimé à la fin. Le cycle web (`verif-cycle-lot.mts`) n'est pas
 * concerné ; ce script vérifie seulement que la lecture paramétrée lui garde sa sortie.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';

// le passage dans `buildGraph` (fin du script) lit tout sous un dossier temporaire : jamais la machine
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'verif-cycle-mobile-'));
Object.assign(process.env, {
  OPENCLAW_HOME: path.join(TMP, 'oc'),
  MONITOR_STATE_DIR: path.join(TMP, 'state'),
  CLAUDE_CONFIG_DIR: path.join(TMP, 'claude'),
  CYCLE_LOT_CYCLES_DIR: path.join(TMP, 'graphe-web'),
  CYCLE_MOBILE_CYCLES_DIR: path.join(TMP, 'graphe-mobile'),
  CYCLE_MOBILE_RELAY_UNIT: 'relais-mobile-essai',
  MONITOR_CI_STATE_DIR: path.join(TMP, 'ci'),
  MONITOR_CI_UNIT_RE: '^aucun-runner$',
  MONITOR_CI_GITHUB: '0',
  MONITOR_CI_GITHUB_REPOS: '',
  MONITOR_CI_GITHUB_DEFAULT_REPOS: '',
  MONITOR_REDACT: '0',
});
register('./ts-resolve.mjs', import.meta.url);
const { cycleMobileView, isMobileLot, readMobileCycles, voieOf, MOBILE_WAIT_STEPS } = await import('../lib/cycle-mobile.ts');
const { cycleView, readCycleDir, relayView } = await import('../lib/cycle-lot.ts');
type CycleView = import('../lib/cycle-lot.ts').CycleView;

let ok = 0;
const check = (name: string, fn: () => void) => {
  fn();
  ok++;
  console.log(`ok  ${name}`);
};
const key = (m: unknown) => (typeof m === 'string' ? m : (m as { k: string } | null)?.k ?? null);
const params = (m: unknown) => (typeof m === 'string' || !m ? {} : ((m as { p?: Record<string, unknown> }).p ?? {}));
const fact = (v: { facts: { k: string; v: string }[] }, k: string) => v.facts.filter((f) => f.k === k).map((f) => f.v);

const NOW = Date.parse('2027-01-04T12:00:00+01:00');
const iso = (min: number) => new Date(NOW - min * 60_000).toISOString();
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const R = 'c'.repeat(40);
const M = 'd'.repeat(40);
const pr = (num: number, voie: string, sha: string, extra: Record<string, unknown> = {}) => ({
  num,
  branche: `feat/M020-lot-${voie}`,
  sha,
  url: `https://github.com/exemple/app-mobile/pull/${num}`,
  titre: 'PR',
  labels: [],
  brouillon: false,
  base: 'release/0.2.0',
  ...extra,
});
const entreeBanc = (num: number, voie: string, sha: string, etat: string, extra: Record<string, unknown> = {}) => ({
  num,
  branche: `feat/M020-lot-${voie}`,
  sha,
  exige: etat !== 'hors-perimetre',
  perimetre: '1 fichier(s) du périmètre compilé',
  etat,
  ouvert: iso(60),
  suivi_demande: iso(60),
  file_ajoutee: null,
  rejeux: 0,
  echecs: 0,
  detail: etat === 'vert' ? 'séries vertes : D ; parcours verts : socle' : 'séries sans verdict sur la tête : D',
  dossiers: [],
  ...extra,
});
const base = {
  version: 'M0.2.0',
  prefixe: 'm020',
  release: 'release/0.2.0',
  depot: 'exemple/app-mobile',
  fil: { canal: 'C000TEST', ts: '1700000000.000100', cle_neo: 'agent:dev:slack:channel:c000test:thread:1700000000.000100' },
  dossier_lot: '/srv/lots/M0.2.0',
  dossiers_reprise: [],
  cree: iso(600),
  depuis: iso(30),
  seq: 3,
  aller_retours: 1,
  max_aller_retours: 5,
  ci_rouges: 0,
  cartes: [
    { id: 'k1', num: 1, nom: '[M0.2.0-iOS] 1. carte 1', url: 'https://trello.example/k1' },
    { id: 'k2', num: 2, nom: '[M0.2.0-Commun] 2. carte 2', url: 'https://trello.example/k2' },
  ],
  prs_lot: [pr(11, 'ios', A), pr(12, 'commun', B)],
  prs_mergees: [],
  prs_livraison: [],
  interventions: [],
  rapports: [],
  cartes_bugs: [],
  cartes_reportees: [],
  reglages: [],
  banc: { series: null, parcours: null, prs: {}, derogations: {}, reportes: [] },
  bancs_verts: [],
  installs_vus: [],
  attente: null,
  arret: null,
  pause: null,
  relances: { nb: 0, derniere: null, alerte: false, alerte_plafond: false, vu_actif: null },
  reveils: [],
  a_reveiller: null,
  avis_en_attente: [],
  historique: [],
  dernier_message: { de: 'dev', heure: iso(30), texte: 'lot prêt pour la revue\nsuite' },
  etiquette: false,
};
const view = (over: Record<string, unknown>, now = NOW): CycleView => {
  const v = cycleMobileView({ ...base, ...over }, now);
  assert.ok(v, 'vue attendue');
  return v!;
};
const livraison = [
  { num: 100, base: 'master', branche: 'release/0.2.0', sha: R, url: 'https://github.com/exemple/app-mobile/pull/100', ci: 'vert : quality, android et sonar verts au run 7' },
  { num: 101, base: 'develop', branche: 'release/0.2.0', sha: R, url: 'https://github.com/exemple/app-mobile/pull/101' },
];

// ------------------------------------------------------------------ étapes tenues par un agent

check('dev : main au dev, PR du lot en liens, voies ios/commun, aller-retours sur 5', () => {
  const v = view({ etape: 'dev', tour: 'dev' });
  assert.equal(v.state, 'running');
  assert.equal(key(v.label), 'graph.cycle.lotMobile');
  assert.deepEqual(params(v.label), { v: 'M0.2.0' });
  assert.equal(key(v.sub), 'graph.cycle.subHand');
  assert.deepEqual(params(v.sub), { step: 'dev', hand: 'Dev' });
  assert.equal(v.activity, 'lot prêt pour la revue');
  assert.deepEqual(fact(v, 'graph.f.cycleHand'), ['Dev']);
  assert.deepEqual(fact(v, 'graph.f.cyclePr'), base.prs_lot.map((p) => p.url));
  assert.deepEqual(fact(v, 'graph.f.cycleRounds'), ['1/5']);
  assert.deepEqual(fact(v, 'graph.f.mobileLanes'), ['ios #11 · commun #12']);
  assert.deepEqual(fact(v, 'graph.f.mobileCards'), ['2 · 1, 2']);
  assert.deepEqual(fact(v, 'graph.f.mobileUnits'), ['<agent>-m020-…']);
  assert.deepEqual(fact(v, 'graph.f.branch'), ['release/0.2.0']);
  assert.equal(v.progress, null);
  assert.equal(v.runs.length, 0);
  assert.equal(v.note, null);
});

for (const [etape, tour] of [
  ['revue', 'relecteur'],
  ['correction', 'dev'],
  ['merge-lot', 'relecteur'],
  ['livraison', 'dev'],
  ['revue-livraison', 'relecteur'],
  ['diagnostic', 'dev'],
  ['liste-validation', 'dev'],
] as const) {
  check(`${etape} : main à ${tour}, aucune attente du relais`, () => {
    const v = view({ etape, tour, prs_livraison: livraison });
    assert.equal(v.state, 'running');
    assert.equal(key(v.sub), 'graph.cycle.subHand');
    assert.deepEqual(params(v.sub), { step: etape, hand: tour.charAt(0).toUpperCase() + tour.slice(1) });
    assert.deepEqual(fact(v, 'graph.f.cycleDelivery'), livraison.map((p) => p.url));
    assert.equal(v.noteIsError, false);
  });
}

// une fixture par situation : le mobile doit rendre la jauge et les faits « cartes » du web, au champ près
const CARTES = ['graph.f.cycleCards', 'graph.f.cycleCardsLists', 'graph.f.cycleCardsAt', 'graph.f.cycleCardsError'];
const cartesDe = (v: CycleView) => ({ progress: v.progress, facts: v.facts.filter((f) => CARTES.includes(f.k)) });
const AVANCEMENT = {
  heure: iso(2),
  faites: 3,
  total: 5,
  par_liste: { 'Work in progress': 2, 'Waiting for review': 2, Finished: 1 },
  cartes: { '1': 'waiting', '2': 'waiting', '3': 'finished', '4': 'wip', '5': 'wip', '6': 'canceled' },
};

check('avancement : jauge faites/total, compte par liste, heure de lecture', () => {
  const v = cycleMobileView({ ...base, etape: 'dev', tour: 'dev', avancement: AVANCEMENT }, NOW)!;
  assert.deepEqual(v.progress, { done: 3, total: 5 });
  assert.deepEqual(fact(v, 'graph.f.cycleCards'), ['3/5']);
  assert.deepEqual(fact(v, 'graph.f.cycleCardsLists'), ['Work in progress 2 · Waiting for review 2 · Finished 1']);
  assert.deepEqual(fact(v, 'graph.f.cycleCardsAt'), [String(Date.parse(AVANCEMENT.heure))]);
  assert.deepEqual(fact(v, 'graph.f.cycleCardsError'), []);
  assert.equal(v.facts.find((f) => f.k === 'graph.f.cycleCardsAt')!.fmt, 'clock');
});

check('avancement : erreur Trello avec le dernier compte gardé, sans note d\'erreur ; tenu en arrêt et en pause', () => {
  const panne = cycleMobileView({ ...base, etape: 'revue', tour: 'relecteur', avancement: { ...AVANCEMENT, erreur: 'Trello GET : timed out' } }, NOW)!;
  assert.deepEqual(panne.progress, { done: 3, total: 5 });
  assert.deepEqual(fact(panne, 'graph.f.cycleCardsError'), ['Trello GET : timed out']);
  assert.equal(panne.noteIsError, false);
  for (const etape of ['arret', 'pause-quota', 'ci-pr', 'livre']) {
    assert.deepEqual(cycleMobileView({ ...base, etape, tour: null, avancement: AVANCEMENT }, NOW)!.progress, { done: 3, total: 5 }, etape);
  }
});

check('avancement : même rendu que le web pour le même champ, y compris absent, nul, incohérent ou de mauvais type', () => {
  for (const avancement of [undefined, null, 'x', [], AVANCEMENT, { ...AVANCEMENT, erreur: 'panne' }, { erreur: 'x' },
    { faites: 0, total: 0 }, { faites: 5, total: 3 }, { faites: '3', total: 5 }, { faites: 1, total: 2, par_liste: { a: 'x', b: 0, c: 1 } }]) {
    const e = { ...base, etape: 'dev', tour: 'dev', avancement };
    const web = cartesDe(cycleView({ ...e, version: '1.0.0' }, NOW)!);
    assert.deepEqual(cartesDe(cycleMobileView(e, NOW)!), web, JSON.stringify(avancement));
  }
});

check('revue : bancs iPad des PR en parallèle (exigé, vert, hors périmètre, dérogation)', () => {
  const v = view({
    etape: 'revue',
    tour: 'relecteur',
    banc: {
      series: ['D'],
      parcours: ['socle'],
      prs: { '11': entreeBanc(11, 'ios', A, 'en-file', { file_ajoutee: iso(10) }), '12': entreeBanc(12, 'commun', B, 'hors-perimetre') },
      derogations: { '13': { motif: "pas d'iPad", source: 'https://chat.example/p1' } },
      reportes: [],
    },
  });
  assert.deepEqual(
    v.runs.map((r) => [r.key, r.repo, key(r.label), r.state]),
    [
      ['banc:11', 'ios', 'graph.cycle.runBench', 'running'],
      ['banc:12', 'commun', 'graph.cycle.runBench', 'done'],
    ],
  );
  assert.equal(v.runs[0].startedAt, Date.parse(iso(10)));
  assert.deepEqual(fact(v.runs[0], 'graph.f.mobileBenchRequired'), ['oui']);
  assert.deepEqual(fact(v, 'graph.f.mobileBench'), [
    '#11 aaaaaaa · exigé · en-file · séries sans verdict sur la tête : D',
    '#12 bbbbbbb · non exigé · hors-perimetre · séries sans verdict sur la tête : D',
  ]);
  assert.deepEqual(fact(v, 'graph.f.mobileBenchWaiver'), ["#13 · pas d'iPad (https://chat.example/p1)"]);
  assert.deepEqual(fact(v, 'graph.f.mobileBenchAsked'), ['séries D · parcours socle']);
});

check('correction : banc rouge en note d\'erreur, motif de la correction', () => {
  const v = view({ etape: 'correction', tour: 'dev', correction_motif: 'banc', banc: { prs: { '11': entreeBanc(11, 'ios', A, 'rouge') } } });
  assert.equal(key(v.note), 'graph.cycle.benchRed');
  assert.equal(v.noteIsError, true);
  assert.deepEqual(fact(v, 'graph.f.mobileCorrection'), ['banc']);
});

// ------------------------------------------------------------------ attentes du relais

check('les étapes d\'attente du mobile sont celles du tableau de CYCLE-MOBILE.md', () => {
  assert.deepEqual([...MOBILE_WAIT_STEPS].sort(), ['attente-banc', 'banc-release', 'ci-livraison', 'ci-pr', 'ci-release', 'etiquette', 'installation-validation', 'validation-ipad']);
});

check('ci-pr : le relais attend GitHub, un run par PR avec le verdict du juge', () => {
  const v = view({
    etape: 'ci-pr',
    tour: 'veille',
    prs_lot: [pr(11, 'ios', A, { ci: 'vert : quality, android et sonar verts au run 7' }), pr(12, 'commun', B, { ci: 'attente : run 8 : jobs en cours android' }), pr(13, 'android', B)],
    attente: { voie_courte: false, passe: iso(20), relances: [], basculees: [], suivi: ['#11 `aaaaaaa` : vert, run 7', '#12 `bbbbbbb` : attente, run 8'], suivi_heure: iso(2), verifie: iso(2) },
  });
  assert.equal(v.state, 'running');
  assert.equal(key(v.sub), 'graph.cycle.subWait');
  assert.deepEqual(params(v.sub), { step: 'ci-pr' });
  assert.deepEqual(fact(v, 'graph.f.cycleHand'), ['relais']);
  assert.equal(v.activity, '#11 `aaaaaaa` : vert, run 7 · #12 `bbbbbbb` : attente, run 8');
  assert.deepEqual(
    v.runs.map((r) => [r.key, key(r.label), params(r.label), r.state]),
    [
      ['pr:11', 'graph.cycle.runPr', { repo: 'ios', n: 11, base: 'release/0.2.0' }, 'done'],
      ['pr:12', 'graph.cycle.runPr', { repo: 'commun', n: 12, base: 'release/0.2.0' }, 'running'],
      ['pr:13', 'graph.cycle.runPr', { repo: 'android', n: 13, base: 'release/0.2.0' }, 'scheduled'],
    ],
  );
  assert.deepEqual(fact(v.runs[0], 'graph.f.prUrl'), ['https://github.com/exemple/app-mobile/pull/11']);
  assert.deepEqual(fact(v.runs[0], 'graph.f.verdict'), ['vert : quality, android et sonar verts au run 7']);
  assert.deepEqual(fact(v, 'graph.f.mobileWaitLine'), ['#11 `aaaaaaa` : vert, run 7', '#12 `bbbbbbb` : attente, run 8']);
  assert.deepEqual(fact(v, 'graph.f.mobileChecked').length, 1);
});

check('ci-pr : rouge et conflit en échec, voie courte signalée', () => {
  const v = view({ etape: 'ci-pr', tour: 'veille', prs_lot: [pr(11, 'ios', A, { ci: 'rouge : run 8 : jobs rouges quality' }), pr(12, 'commun', B, { ci: 'conflit : en conflit avec release/0.2.0' })], attente: { voie_courte: true } });
  assert.deepEqual(v.runs.map((r) => r.state), ['failed', 'failed']);
  assert.deepEqual(fact(v, 'graph.f.mobileShortLane'), ['oui']);
});

check('attente-banc : le relais attend l\'iPad tant qu\'un banc exigé n\'est pas fini, puis la CI', () => {
  const ipad = view({
    etape: 'attente-banc',
    tour: 'veille',
    attente: { raison: ['#11 : banc iPad exigé pas encore vert (attente-installation)'] },
    banc: { prs: { '11': entreeBanc(11, 'ios', A, 'attente-installation') } },
    ipad_attente: { debut: iso(50), dernier_avis: iso(50), rappels: 2, etape: 'attente-banc' },
    veilleur: { suivie: 'feat/M020-lot-ios' },
  });
  assert.equal(key(ipad.sub), 'graph.cycle.subWaitIpad');
  assert.equal(ipad.activity, '#11 : banc iPad exigé pas encore vert (attente-installation)');
  assert.deepEqual(ipad.runs.map((r) => r.key), ['pr:11', 'pr:12', 'banc:11']);
  assert.deepEqual(fact(ipad, 'graph.f.mobileIpadSince'), [String(Date.parse(iso(50)))]);
  assert.deepEqual(fact(ipad, 'graph.f.mobileIpadReminders'), ['2']);
  assert.deepEqual(fact(ipad, 'graph.f.mobileWatcherBranch'), ['feat/M020-lot-ios']);
  const ci = view({ etape: 'attente-banc', tour: 'veille', banc: { prs: { '11': entreeBanc(11, 'ios', A, 'vert'), '12': entreeBanc(12, 'commun', B, 'derogation') } } });
  assert.equal(key(ci.sub), 'graph.cycle.subWait');
  // l'avis « iPad attendu » d'une autre étape n'est pas celui-ci
  const autre = view({ etape: 'attente-banc', tour: 'veille', ipad_attente: { debut: iso(50), etape: 'revue' } });
  assert.deepEqual(fact(autre, 'graph.f.mobileIpadSince'), []);
});

check('ci-release : run du push sur la release, verdict relu dans la ligne de suivi', () => {
  for (const [ligne, state] of [
    ['release/0.2.0 `ccccccc` : absent, aucun run push sur la tête', 'scheduled'],
    ['release/0.2.0 `ccccccc` : attente, run 9 in_progress', 'running'],
    ['release/0.2.0 `ccccccc` : vert, run 9 : quality, android et sonar verts', 'done'],
    ['release/0.2.0 `ccccccc` : rouge, run 9 : sonar failure', 'failed'],
  ] as const) {
    const v = view({ etape: 'ci-release', tour: 'veille', attente: { relances: [], suivi: [ligne] } });
    assert.equal(key(v.sub), 'graph.cycle.subWait');
    assert.deepEqual(v.runs.map((r) => [r.key, key(r.label), params(r.label), r.state]), [['push:release', 'graph.cycle.runPush', { repo: 'mobile', branch: 'release/0.2.0' }, state]]);
  }
});

check('banc-release : banc de la release, dérogation, avance du veilleur', () => {
  const v = view({
    etape: 'banc-release',
    tour: 'veille',
    sha_release: R,
    prs_livraison: livraison,
    banc: {
      prs: {},
      derogations: { release: { motif: 'iPad absent', source: 'https://chat.example/p2' } },
      release: { num: null, branche: 'release/0.2.0', sha: R, exige: true, etat: 'attente-suivi', ouvert: iso(20), series: ['D'], parcours: ['socle'], detail: '', dossiers: [] },
    },
    veilleur: { suivie: 'release/0.2.0', avance: { commit: R, quoi: 'après merge-lot', etat: 'redemarre', precedent: M } },
  });
  assert.equal(key(v.sub), 'graph.cycle.subWaitIpad');
  assert.deepEqual(v.runs.map((r) => [r.key, key(r.label), params(r.label), r.state]), [['banc:release', 'graph.cycle.runBenchRelease', { branch: 'release/0.2.0' }, 'running']]);
  assert.deepEqual(fact(v, 'graph.f.mobileBenchRelease'), ['release/0.2.0 ccccccc · exigé · attente-suivi']);
  assert.deepEqual(fact(v, 'graph.f.mobileBenchWaiver'), ['release · iPad absent (https://chat.example/p2)']);
  assert.deepEqual(fact(v, 'graph.f.mobileWatcherAdvance'), ['redemarre · ddddddd → ccccccc (après merge-lot)']);
});

check('ci-livraison : PR de livraison suivies, dispatch, mergée vers master', () => {
  const v = view({
    etape: 'ci-livraison',
    tour: 'veille',
    prs_livraison: [{ ...livraison[0], merge: { heure: iso(5), commit: M, par: 'veille' } }, livraison[1]],
    attente: { relances: [], dispatch: { heure: iso(4), ok: true, sortie: '', essais: 1 }, suivi: ['#100 vers master `ccccccc` : vert -> mergée par le relais'] },
  });
  assert.equal(key(v.sub), 'graph.cycle.subWait');
  assert.deepEqual(v.runs.map((r) => [r.key, r.repo, r.state]), [['livraison:100', 'master', 'done'], ['livraison:101', 'develop', 'scheduled']]);
  assert.deepEqual(fact(v.runs[0], 'graph.f.mobileMerged'), ['ddddddd · Veille']);
  assert.deepEqual(fact(v, 'graph.f.mobileDispatch'), ['ok · 1 essai(s)']);
});

check('etiquette : sautée (D4), le relais passe', () => {
  const v = view({ etape: 'etiquette', tour: 'veille' });
  assert.equal(key(v.sub), 'graph.cycle.subWait');
  assert.equal(v.runs.length, 0);
});

check('installation-validation : compilation Xcode Cloud puis installation sur l\'iPad, unit de la compilation', () => {
  const build = view({ etape: 'installation-validation', tour: 'veille', installation: { sha: M, lance: iso(20), installer: null, relances: 1, unit: 'agent-m020-ipa-ddddddd-1', log: '/srv/lots/ipa.log' } });
  assert.equal(key(build.sub), 'graph.cycle.subWaitBuild');
  assert.deepEqual(build.runs.map((r) => [r.key, key(r.label), params(r.label), r.state, r.startedAt]), [['build:master', 'graph.cycle.runBuild', { sha: 'ddddddd' }, 'running', Date.parse(iso(20))]]);
  assert.deepEqual(fact(build.runs[0], 'graph.f.unit'), ['agent-m020-ipa-ddddddd-1']);
  assert.deepEqual(fact(build.runs[0], 'graph.f.mobileBuildRetries'), ['1']);
  const ipad = view({ etape: 'installation-validation', tour: 'veille', installation: { sha: M, lance: iso(60), installer: iso(5), relances: 0 } });
  assert.equal(key(ipad.sub), 'graph.cycle.subWaitIpad');
  assert.equal(ipad.runs[0].state, 'done');
  const pasLance = view({ etape: 'installation-validation', tour: 'veille', installation: { sha: M, lance: null, installer: null, relances: 0 } });
  assert.equal(pasLance.runs[0].state, 'scheduled');
});

check('validation-ipad : parcours en file (relais), puis main à la relectrice une fois joués', () => {
  const attente = view({ etape: 'validation-ipad', tour: 'veille', validation: { sha: M, parcours: ['socle', 'alerte'], demande: iso(15), etat: 'attente', detail: null }, installation: { sha: M, installer: iso(30) } });
  assert.equal(key(attente.sub), 'graph.cycle.subWaitIpad');
  assert.deepEqual(attente.runs.map((r) => [r.key, key(r.label), params(r.label), r.state]), [['validation', 'graph.cycle.runValidation', { n: 2 }, 'running']]);
  assert.deepEqual(fact(attente.runs[0], 'graph.f.mobileRoutes'), ['socle, alerte']);
  assert.deepEqual(fact(attente, 'graph.f.mobileInstall'), ['master ddddddd · installation demandée']);
  const joue = view({ etape: 'validation-ipad', tour: 'relecteur', validation: { sha: M, parcours: ['socle'], demande: iso(15), etat: 'vert', detail: 'parcours verts : socle' } });
  assert.equal(key(joue.sub), 'graph.cycle.subHand');
  assert.deepEqual(params(joue.sub), { step: 'validation-ipad', hand: 'Relecteur' });
  assert.equal(joue.runs[0].state, 'done');
  const ambigu = view({ etape: 'validation-ipad', tour: 'relecteur', validation: { sha: M, parcours: ['socle'], etat: 'ambigu' } });
  assert.equal(ambigu.runs[0].state, 'paused');
});

// ------------------------------------------------------------------ pause, arrêt, fin

check('pause-quota : en pause, heure de reprise (+5 min), étape et main de retour, note sans erreur', () => {
  const v = view({
    etape: 'pause-quota',
    tour: null,
    pause: { etape: 'dev', tour: 'dev', attente: null, debut: iso(30), reprise: '2027-01-04T19:30:00+00:00', motif: "You've hit your weekly limit · resets 7pm", lu: true, agent: 'dev' },
    pauses: [{ etape: 'revue' }],
  });
  assert.equal(v.state, 'paused');
  assert.equal(key(v.sub), 'graph.cycle.subQuota');
  assert.deepEqual(params(v.sub), { step: 'dev', agent: 'Dev' });
  assert.equal(key(v.note), 'graph.cycle.quotaNote');
  assert.equal(v.noteIsError, false);
  assert.deepEqual(fact(v, 'graph.f.mobileQuotaResume'), [String(Date.parse('2027-01-04T19:35:00+00:00'))]);
  assert.deepEqual(fact(v, 'graph.f.mobileResumeStep'), ['dev · Dev']);
  assert.deepEqual(fact(v, 'graph.f.mobileQuotaPauses'), ['1']);
  assert.deepEqual(fact(v, 'graph.f.mobileQuotaUnread'), []);
  assert.deepEqual(fact(v, 'graph.f.cycleHand'), ['—']);
  const illisible = view({ etape: 'pause-quota', tour: null, pause: { etape: 'revue', tour: 'relecteur', reprise: iso(-60), motif: 'limit', lu: false } });
  assert.equal(fact(illisible, 'graph.f.mobileQuotaUnread').length, 1);
});

check('arrêt : en pause, note d\'erreur, étape de reprise, rappels, période Xcode Cloud (budget-mac)', () => {
  const v = view({
    etape: 'arret',
    tour: 'humain',
    arret: { motif: 'budget-mac', message: 'Xcode Cloud : 21.0 h consommées', par: 'veille', heure: iso(30), etape: 'installation-validation', tour: 'veille', rappels: 2, periode: '2027-01-01' },
    xcode: { avis_80: '2027-01-01' },
  });
  assert.equal(v.state, 'paused');
  assert.equal(key(v.sub), 'graph.cycle.subStop');
  assert.deepEqual(params(v.sub), { motif: 'budget-mac' });
  assert.equal(key(v.note), 'graph.cycle.stopNote');
  assert.equal(v.noteIsError, true);
  assert.deepEqual(fact(v, 'graph.f.cycleHand'), ['humain']);
  assert.deepEqual(fact(v, 'graph.f.mobileResumeStep'), ['installation-validation · Veille']);
  assert.deepEqual(fact(v, 'graph.f.mobileStopReminders'), ['2']);
  assert.deepEqual(fact(v, 'graph.f.mobileXcodePeriod'), ['2027-01-01']);
  assert.deepEqual(fact(v, 'graph.f.mobileXcode80'), ['2027-01-01']);
});

check('livré : terminé moins de 24 h, sorti du graphe au-delà ; abandonné pareil', () => {
  const livre = view({ etape: 'livre', tour: null, depuis: iso(60), installation: { sha: M, budget_accorde: '2027-01-01' }, validation: { parcours: ['socle'], etat: 'vert' } });
  assert.equal(livre.state, 'done');
  assert.equal(key(livre.sub), 'graph.cycle.subDoneMobile');
  assert.equal(livre.runs.length, 0);
  assert.deepEqual(fact(livre, 'graph.f.mobileValidation'), ['vert · socle']);
  assert.deepEqual(fact(livre, 'graph.f.mobileXcodeGranted'), ['2027-01-01']);
  assert.equal(cycleMobileView({ ...base, etape: 'livre', depuis: iso(25 * 60) }, NOW), null);
  const abandon = view({ etape: 'abandonne', tour: null, depuis: iso(60) });
  assert.equal(abandon.state, 'killed');
  assert.equal(key(abandon.sub), 'graph.cycle.subAbandoned');
  assert.equal(cycleMobileView({ ...base, etape: 'abandonne', depuis: iso(25 * 60) }, NOW), null);
  // une alerte restée dans l'état ne colore pas un lot fini
  assert.equal(view({ etape: 'livre', depuis: iso(60), relances: { alerte: true }, ci_rouges: 4 }).note, null);
});

check('réveil en échec, agent muet, diagnostic au 3e rouge, rouges de CI de suite', () => {
  const reveil = view({ etape: 'correction', tour: 'dev', a_reveiller: { agent: 'dev', motif: 'correction', essais: 4, signale: true } });
  assert.equal(key(reveil.note), 'graph.cycle.wakeFailing');
  assert.deepEqual(params(reveil.note), { agent: 'Dev', n: 4 });
  assert.deepEqual(fact(reveil, 'graph.f.cycleWake'), ['Dev (correction), 4 essai(s), humain prévenu']);
  const muet = view({ etape: 'revue', tour: 'relecteur', relances: { nb: 2, alerte: true } });
  assert.equal(key(muet.note), 'graph.cycle.silent');
  const diag = view({ etape: 'diagnostic', tour: 'dev', ci_rouges: 3, ci_rouge: { n: 3, quoi: 'CI du push sur release/0.2.0' } });
  assert.equal(key(diag.note), 'graph.cycle.ciDiagnostic');
  assert.equal(diag.noteIsError, false);
  assert.deepEqual(fact(diag, 'graph.f.cycleCiRed'), ['3 · CI du push sur release/0.2.0']);
  const dernier = view({ etape: 'revue', tour: 'relecteur', reveils: [{ n: 1, heure: iso(5), agent: 'relecteur', motif: 'revue', ok: false, erreur: 'gateway' }] });
  assert.deepEqual(fact(dernier, 'graph.f.cycleLastWake'), ['Relecteur · revue · échec : gateway']);
});

check('interventions et réglages ouverts, cartes en retard de déplacement, reportées, bugs', () => {
  const v = view({
    etape: 'livraison',
    tour: 'dev',
    interventions: [{ n: 1, texte: 'poser la clé', faite: false }, { n: 2, texte: 'faite', faite: true }],
    reglages: [{ n: 3, texte: 'variable X', fait: false }, { n: 4, texte: 'observé', fait: false, observation: true }],
    cartes_a_deplacer: [{ nums: [1, 2], liste: 'review' }, { nums: null, liste: 'finished' }],
    cartes_reportees: [{ nom: 'x' }],
    cartes_bugs: [{ nom: 'y' }, { nom: 'z' }],
  });
  assert.deepEqual(fact(v, 'graph.f.mobileInterventions'), ['1. poser la clé']);
  assert.deepEqual(fact(v, 'graph.f.mobileSettings'), ['3. variable X']);
  assert.deepEqual(fact(v, 'graph.f.mobileCardsPending'), ['1,2 → review · lot → finished']);
  assert.deepEqual(fact(v, 'graph.f.mobileCardsDeferred'), ['1']);
  assert.deepEqual(fact(v, 'graph.f.mobileBugCards'), ['2']);
});

// ------------------------------------------------------------------ robustesse

check('champs absents ou de mauvais type : jamais d\'exception, vue minimale', () => {
  assert.equal(cycleMobileView(null, NOW), null);
  assert.equal(cycleMobileView('x', NOW), null);
  assert.equal(cycleMobileView({ version: 'M0.2.0' }, NOW), null);
  assert.equal(cycleMobileView({ etape: 'dev' }, NOW), null);
  const abime = {
    version: 'M0.2.0',
    etape: 'attente-banc',
    tour: 3,
    depuis: 'pas une date',
    prs_lot: 'x',
    prs_livraison: [1, null, 'x'],
    banc: { prs: [1, 2], release: 'x', derogations: 4, series: 'D' },
    attente: { suivi: 'x', raison: [1, 'ligne'] },
    installation: 5,
    validation: { parcours: 'x' },
    pause: [],
    arret: 'x',
    ipad_attente: 3,
    veilleur: { avance: 'x' },
    xcode: [],
    cartes: [null, 2],
    cartes_a_deplacer: 'x',
    interventions: [null],
    reglages: 'x',
    reveils: [null],
    a_reveiller: 'x',
    relances: null,
  };
  for (const etape of [...MOBILE_WAIT_STEPS, 'dev', 'revue', 'pause-quota', 'arret', 'livre', 'abandonne', 'etape-inconnue']) {
    const v = cycleMobileView({ ...abime, etape }, NOW);
    assert.ok(v, etape);
    assert.equal(v!.since, null);
  }
});

check('noms de lot : seuls les dossiers M<x.y.z> ; voies des branches', () => {
  assert.equal(isMobileLot('M0.2.0'), true);
  assert.equal(isMobileLot('M0.11.1'), true);
  for (const n of ['1.0.7', 'M0.2', 'M0.2.0.bak', 'notes', '.veille.json', 'm0.2.0']) assert.equal(isMobileLot(n), false, n);
  assert.equal(voieOf('feat/M020-lot-ios'), 'ios');
  assert.equal(voieOf('feat/M0-11-1-lot-android'), 'android');
  assert.equal(voieOf('release/0.2.0'), 'release/0.2.0');
});

check('relais mobile : pouls frais, pouls périmé en rouge avec la unit mobile, erreurs', () => {
  const frais = relayView({ derniere: iso(1), duree_s: 0.4, lots: ['M0.2.0'], erreurs: [] }, 1, NOW, 'relais-mobile')!;
  assert.equal(frais.state, 'running');
  assert.equal(frais.noteIsError, false);
  assert.deepEqual(fact(frais, 'graph.f.unit'), ['relais-mobile.timer']);
  const vieux = relayView({ derniere: iso(20), lots: [], erreurs: [] }, 0, NOW, 'relais-mobile')!;
  assert.equal(vieux.state, 'failed');
  assert.equal(key(vieux.note), 'graph.cycle.relayStale');
  assert.deepEqual(params(vieux.note), { min: 20, unit: 'relais-mobile.timer' });
  const err = relayView({ derniere: iso(1), erreurs: ['M0.2.0 : RuntimeError : panne'] }, 1, NOW, 'relais-mobile')!;
  assert.equal(key(err.note), 'graph.cycle.relayErrors');
  assert.equal(relayView({ derniere: 'x' }, 0, NOW, 'relais-mobile'), null);
  // unit par défaut : celle du cycle web, inchangée
  assert.deepEqual(fact(relayView({ derniere: iso(1) }, 0, NOW)!, 'graph.f.unit'), ['cycle-lot-relais.timer']);
});

// ------------------------------------------------------------------ lecture sur disque

try {
  check('lecture désactivée sans dossier : aucune famille mobile', () => {
    assert.equal(readMobileCycles(NOW, ''), null);
    assert.deepEqual(readMobileCycles(NOW, path.join(TMP, 'absent'), 'relais-mobile'), { relay: null, cycles: [] });
  });

  const dir = path.join(TMP, 'cycles');
  const lot = path.join(dir, 'M0.2.0');
  fs.mkdirSync(lot, { recursive: true });
  const ecrire = (p: string, v: unknown) => fs.writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v));
  ecrire(path.join(lot, 'etat.json'), { ...base, etape: 'ci-pr', tour: 'veille' });
  ecrire(path.join(lot, 'etat.json.prec'), { ...base, etape: 'dev', tour: 'dev' });
  ecrire(path.join(lot, 'fil.json'), { version: 'M0.2.0', canal: 'C000TEST', ts: '1.2' });
  // mode essai : seul etat.essai.json existe, ce n'est pas un lot réel
  fs.mkdirSync(path.join(dir, 'M0.3.0'));
  ecrire(path.join(dir, 'M0.3.0', 'etat.essai.json'), { ...base, version: 'M0.3.0', etape: 'dev', tour: 'dev' });
  // à côté du vrai état, un etat.essai.json plus récent ne remplace pas l'état réel
  ecrire(path.join(lot, 'etat.essai.json'), { ...base, etape: 'revue', tour: 'relecteur' });
  // dossiers qui ne sont pas des lots, même avec un état valide
  for (const n of ['notes', '1.0.7', 'M0.4']) {
    fs.mkdirSync(path.join(dir, n));
    ecrire(path.join(dir, n, 'etat.json'), { ...base, version: n, etape: 'dev', tour: 'dev' });
  }
  // lot livré depuis plus de 24 h : sorti
  fs.mkdirSync(path.join(dir, 'M0.1.0'));
  ecrire(path.join(dir, 'M0.1.0', 'etat.json'), { ...base, version: 'M0.1.0', etape: 'livre', depuis: iso(30 * 60) });
  // état illisible dès la première lecture : écarté sans exception
  fs.mkdirSync(path.join(dir, 'M0.5.0'));
  ecrire(path.join(dir, 'M0.5.0', 'etat.json'), '{"version": "M0.5.0", "etape": ');
  ecrire(path.join(dir, '.veille.json'), { derniere: iso(1), duree_s: 0.2, lots: ['M0.2.0'], erreurs: [] });

  check('lecture : seul etat.json des dossiers M<x.y.z>, essai/prec/non-lots/livré ancien/illisible écartés', () => {
    const r = readMobileCycles(NOW, dir, 'relais-mobile')!;
    assert.deepEqual(r.cycles.map((c) => [c.version, c.etape]), [['M0.2.0', 'ci-pr']]);
    assert.deepEqual(fact(r.cycles[0], 'graph.f.cycleJournal'), [path.join(lot, 'journal.log')]);
    assert.equal(r.relay?.state, 'running');
    assert.deepEqual(fact(r.relay!, 'graph.f.relayLots'), ['1']);
    assert.deepEqual(fact(r.relay!, 'graph.f.unit'), ['relais-mobile.timer']);
  });

  check('état devenu illisible : la dernière lecture reste affichée', () => {
    ecrire(path.join(lot, 'etat.json'), '{"version": "M0.2.0", "etape": "revue", ');
    const r = readMobileCycles(NOW, dir, 'relais-mobile')!;
    assert.deepEqual(r.cycles.map((c) => [c.version, c.etape]), [['M0.2.0', 'ci-pr']]);
    ecrire(path.join(lot, 'etat.json'), { ...base, etape: 'revue', tour: 'relecteur', seq: 4 });
    assert.deepEqual(readMobileCycles(NOW, dir, 'relais-mobile')!.cycles.map((c) => c.etape), ['revue']);
  });

  check('pouls périmé ou corrompu : relais en rouge, ou absent, jamais d\'exception', () => {
    ecrire(path.join(dir, '.veille.json'), { derniere: iso(15), lots: [], erreurs: [] });
    const r = readMobileCycles(NOW, dir, 'relais-mobile')!;
    assert.equal(r.relay?.state, 'failed');
    assert.equal(key(r.relay?.note), 'graph.cycle.relayStale');
    const vide = path.join(TMP, 'vide');
    fs.mkdirSync(vide);
    ecrire(path.join(vide, '.veille.json'), 'pas du json');
    assert.deepEqual(readMobileCycles(NOW, vide, 'relais-mobile'), { relay: null, cycles: [] });
  });

  check('lecture paramétrée : le web lit toujours tous ses dossiers avec sa propre vue', () => {
    const web = path.join(TMP, 'web');
    fs.mkdirSync(path.join(web, '1.0.0'), { recursive: true });
    ecrire(path.join(web, '1.0.0', 'etat.json'), { version: '1.0.0', etape: 'dev', tour: 'dev', depuis: iso(5) });
    const r = readCycleDir({ dir: web, relayUnit: 'cycle-lot-relais', view: cycleView }, NOW);
    assert.deepEqual(r.cycles.map((c) => [c.version, key(c.label)]), [['1.0.0', 'graph.cycle.lot']]);
    assert.equal(r.relay, null);
  });

  // ---------------------------------------------------------------- passage dans le graphe
  const { buildGraph, filterGraph } = await import('../lib/graph.ts');
  const ctxVide = (now: number) => ({
    now,
    agents: [],
    procs: new Map(),
    gateway: { pid: 0, ownPids: [], res: { cpuPct: 0, rssMb: 0, procs: 0 }, port: 0, uptimeSec: 0 },
    browserPids: [],
    runtimes: [],
    looseByAgent: new Map<string, number[]>(),
    workUnits: [],
    pidMeta: new Map(),
  });
  const gm = path.join(TMP, 'graphe-mobile');
  const gw = path.join(TMP, 'graphe-web');
  fs.mkdirSync(gm, { recursive: true });
  fs.mkdirSync(path.join(gw, '1.0.0'), { recursive: true });
  ecrire(path.join(gm, '.veille.json'), { derniere: new Date(Date.now() - 60_000).toISOString(), duree_s: 0.1, lots: [], erreurs: [] });

  check('graphe : relais mobile au repos sans lot (vue complète seulement), aucun relais web sans lot', () => {
    const g = buildGraph(ctxVide(Date.now()) as never);
    const relais = g.nodes.find((n) => n.id === 'cyc:mobile:relais');
    assert.ok(relais, 'relais mobile présent');
    assert.equal(relais!.state, 'idle');
    assert.equal(key(relais!.label), 'graph.cycle.relayMobile');
    assert.deepEqual(fact(relais!, 'graph.f.unit'), ['relais-mobile-essai.timer']);
    assert.equal(g.nodes.some((n) => n.id === 'cyc:relais'), false);
    assert.equal(filterGraph(g, false).nodes.some((n) => n.id === 'cyc:mobile:relais'), false);
  });

  check('graphe : lot mobile sous son relais, enfants des attentes ; lot web sous le sien, inchangé', () => {
    const now = Date.now();
    fs.mkdirSync(path.join(gm, 'M0.2.0'));
    ecrire(path.join(gm, 'M0.2.0', 'etat.json'), {
      ...base,
      depuis: new Date(now - 600_000).toISOString(),
      etape: 'attente-banc',
      tour: 'veille',
      prs_lot: [pr(11, 'ios', A, { ci: 'vert : run 7' })],
      banc: { prs: { '11': entreeBanc(11, 'ios', A, 'en-file') } },
      avancement: AVANCEMENT,
    });
    ecrire(path.join(gm, 'M0.2.0', 'etat.essai.json'), { ...base, etape: 'livre' });
    ecrire(path.join(gw, '1.0.0', 'etat.json'), { version: '1.0.0', etape: 'dev', tour: 'dev', depuis: new Date(now - 60_000).toISOString() });
    ecrire(path.join(gw, '.veille.json'), { derniere: new Date(now - 60_000).toISOString(), erreurs: [] });
    const full = buildGraph(ctxVide(now) as never);
    const g = filterGraph(full, false);
    const by = (id: string) => g.nodes.find((n) => n.id === id);
    assert.equal(by('cyc:mobile:relais')?.state, 'running');
    assert.equal(by('cyc:M0.2.0')?.parent, 'cyc:mobile:relais');
    assert.equal(by('cyc:M0.2.0')?.kind, 'cycle');
    assert.equal(key(by('cyc:M0.2.0')?.sub), 'graph.cycle.subWaitIpad');
    assert.deepEqual(by('cyc:M0.2.0')?.progress, { done: 3, total: 5 });
    assert.ok(!by('cyc:1.0.0')?.progress);
    assert.deepEqual(full.nodes.filter((n) => n.parent === 'cyc:M0.2.0').map((n) => [n.id, n.kind, n.state]), [
      ['cyc:M0.2.0:pr:11', 'ci', 'done'],
      ['cyc:M0.2.0:banc:11', 'ci', 'running'],
    ]);
    // vue active : seul ce qui tourne (le run vert reste dans la vue complète, comme au web)
    assert.deepEqual(g.nodes.filter((n) => n.parent === 'cyc:M0.2.0').map((n) => n.id), ['cyc:M0.2.0:banc:11']);
    assert.equal(by('cyc:relais')?.parent, 'gw');
    assert.equal(by('cyc:1.0.0')?.parent, 'cyc:relais');
    assert.equal(key(by('cyc:1.0.0')?.label), 'graph.cycle.lot');
    assert.deepEqual(fact(by('cyc:relais')!, 'graph.f.unit'), ['cycle-lot-relais.timer']);
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${ok} vérifications passées`);
