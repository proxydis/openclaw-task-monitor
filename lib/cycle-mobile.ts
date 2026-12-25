import type { Msg, UnitState } from './types';
import {
  arr,
  clock,
  cycleProgress,
  ghUrl,
  nomAgent,
  num,
  obj,
  readCycleDir,
  short,
  str,
  tsOf,
  type CycleFact,
  type CycleRead,
  type CycleRun,
  type CycleView,
  type Obj,
} from './cycle-lot';

/**
 * Cycle de lot mobile (`cycle-mobile` et son relais systemd, dépôt agentic-dev) : même principe que le
 * cycle web (`cycle-lot.ts`), autre dossier, autre relais, autres étapes. Un état par lot,
 * `<dossier>/M<x.y.z>/etat.json`, et le pouls du relais, `<dossier>/.veille.json` (même format que le web).
 *
 * Le relais mobile tient les attentes de la CI GitHub (PR du lot, push de la release, PR de livraison)
 * et celles de l'iPad (banc des PR, banc de la release, compilation et installation sur l'iPad,
 * parcours de validation), sans process vivant entre deux passages : sans ce module, un lot qui attend
 * l'iPad ne laisserait aucune trace dans le graphe.
 *
 * Désactivé tant que `CYCLE_MOBILE_CYCLES_DIR` n'est pas posée. Lecture seule de fichiers locaux, aucun
 * appel réseau ; `etat.essai.json` (mode essai de l'outil) n'est jamais lu. `cycleMobileView` est pure
 * (`scripts/verif-cycle-mobile.mts`).
 */

/** Dossier des états des lots mobiles ; vide : cycle mobile non suivi. */
export const MOBILE_CYCLES_DIR = process.env.CYCLE_MOBILE_CYCLES_DIR || '';
/** Unit systemd du relais mobile, sans suffixe (`<nom>.service` lancé par `<nom>.timer`). */
export const MOBILE_RELAY_UNIT = process.env.CYCLE_MOBILE_RELAY_UNIT || 'cycle-mobile-relais';

/** Nom d'un lot mobile : `M<x.y.z>` (les autres dossiers ne sont jamais lus). */
export const isMobileLot = (name: string): boolean => /^M\d+\.\d+\.\d+$/.test(name);

/** Un lot livré ou abandonné reste visible ce temps-là, puis quitte le graphe. */
const FINI_VISIBLE_MS = 24 * 3_600_000;
/** Plafond des aller-retours du cycle mobile (D6), si l'état ne le dit pas. */
const MAX_ALLER_RETOURS = 5;
/** Rouges de CI de suite à partir desquels un diagnostic écrit est exigé (comme au web). */
const DIAGNOSTIC_CI_ROUGES = 3;
/** Marge ajoutée par le relais à l'heure de reprise d'une pause-quota avant de réveiller l'agent. */
const MARGE_REPRISE_MS = 5 * 60_000;
/** Essais de réveil à partir desquels le relais prévient l'humain (le réveil est « signalé »). */
const REVEIL_SIGNALE = 4;

/**
 * Étapes où personne n'agit quand la main est au relais (`tour` = `veille`) : ce qu'il attend.
 * `validation-ipad` passe à la relectrice une fois les parcours joués (`tour` change) ; `attente-banc`
 * attend la CI une fois tous les bancs finis.
 */
const ATTENTES: Record<string, 'github' | 'ipad'> = {
  'ci-pr': 'github',
  'ci-release': 'github',
  'ci-livraison': 'github',
  etiquette: 'github',
  'attente-banc': 'ipad',
  'banc-release': 'ipad',
  'installation-validation': 'ipad',
  'validation-ipad': 'ipad',
};
export const MOBILE_WAIT_STEPS = Object.keys(ATTENTES);

/** États d'une entrée de banc qui ne retiennent plus le lot. */
const BANC_FINIS = new Set(['vert', 'derogation', 'hors-perimetre']);

/** Voie d'une branche de lot : `feat/M020-lot-ios` → `ios` ; autre branche : elle-même. */
export function voieOf(branche: string): string {
  const m = /-lot-([a-z0-9/-]+)$/.exec(branche);
  return m ? m[1] : branche;
}

/** Verdict du juge de CI (`ci_mobile.py`, relu par le relais) → état d'un nœud. */
function verdictState(verdict: string): UnitState {
  if (verdict === 'vert' || verdict === 'mergee' || verdict === 'mergée') return 'done';
  if (verdict === 'rouge' || verdict === 'conflit' || verdict === 'fermee') return 'failed';
  if (verdict === 'attente' || verdict === 'en cours') return 'running';
  return 'scheduled'; // absent, pause, perime : pas encore de run qui compte
}

/** `vert : texte` (champ `ci` d'une PR) → [verdict, texte]. */
function splitCi(ci: string): [string, string] {
  const i = ci.indexOf(' : ');
  return i < 0 ? [ci.trim(), ''] : [ci.slice(0, i).trim(), ci.slice(i + 3).trim()];
}

/** État d'une entrée de banc → état d'un nœud. */
function bancState(etat: string): UnitState {
  if (BANC_FINIS.has(etat)) return 'done';
  if (etat === 'rouge') return 'failed';
  if (etat === 'ambigu') return 'paused';
  return 'running'; // attente-suivi, attente-installation, en-file
}

/** Ligne d'une entrée de banc : `#11 1111111 · exigé · vert · détail`. */
function bancLine(x: Obj, label: string): string {
  const parts = [label, short(x.sha)].filter(Boolean).join(' ');
  const exige = x.exige === true ? 'exigé' : x.exige === false ? 'non exigé' : '';
  return [parts, exige, str(x.etat) || '?', str(x.detail).slice(0, 200)].filter(Boolean).join(' · ');
}

function bancRun(x: Obj, key: string, label: Msg, repo: string): CycleRun {
  const n = Array.isArray(x.dossiers) ? x.dossiers.length : 0;
  return {
    key,
    repo,
    label,
    state: bancState(str(x.etat)),
    startedAt: tsOf(x.file_ajoutee) ?? tsOf(x.suivi_demande) ?? tsOf(x.ouvert),
    note: str(x.etat),
    facts: [
      { k: 'graph.f.cycleCommit', v: short(x.sha) },
      ...(str(x.branche) ? [{ k: 'graph.f.branch', v: str(x.branche) }] : []),
      { k: 'graph.f.mobileBenchRequired', v: x.exige === true ? 'oui' : 'non' },
      { k: 'graph.f.verdict', v: str(x.etat) || '?' },
      ...(str(x.detail) ? [{ k: 'graph.f.mobileBenchDetail', v: str(x.detail).slice(0, 400) }] : []),
      ...(n ? [{ k: 'graph.f.mobileBenchDirs', v: String(n) }] : []),
    ],
  };
}

/** Ce que le relais attend à l'étape en cours : runs de CI, bancs iPad, compilation, parcours. */
function mobileRuns(e: Obj, etape: string): CycleRun[] {
  const out: CycleRun[] = [];
  const att = obj(e.attente);
  const suivi = (Array.isArray(att.suivi) ? att.suivi : []).map(str).filter(Boolean);
  const prPush = (p: Obj, key: string, repo: string) => {
    const [verdict, texte] = splitCi(str(p.ci));
    const merged = Object.keys(obj(p.merge)).length > 0;
    const url = ghUrl(p.url);
    out.push({
      key,
      repo,
      label: { k: 'graph.cycle.runPr', p: { repo, n: num(p.num) ?? '?', base: str(p.base) || '?' } },
      state: merged ? 'done' : verdict ? verdictState(verdict) : 'scheduled',
      startedAt: null,
      note: merged ? 'mergée' : str(p.ci).slice(0, 200),
      facts: [
        { k: 'graph.f.cycleCommit', v: short(p.sha) },
        ...(str(p.branche) ? [{ k: 'graph.f.branch', v: str(p.branche) }] : []),
        ...(url ? [{ k: 'graph.f.prUrl', v: url }] : []),
        ...(verdict ? [{ k: 'graph.f.verdict', v: texte ? `${verdict} : ${texte}` : verdict }] : []),
        ...(merged ? [{ k: 'graph.f.mobileMerged', v: `${short(obj(p.merge).commit)} · ${nomAgent(str(obj(p.merge).par))}` }] : []),
      ],
    });
  };
  if (etape === 'ci-pr' || etape === 'attente-banc' || etape === 'merge-lot') {
    for (const p of arr(e.prs_lot)) prPush(p, `pr:${num(p.num) ?? '?'}`, voieOf(str(p.branche)));
  }
  if (etape === 'ci-livraison' || etape === 'revue-livraison') {
    for (const p of arr(e.prs_livraison)) prPush(p, `livraison:${num(p.num) ?? '?'}`, str(p.base) || '?');
  }
  if (etape === 'ci-release') {
    const line = suivi[0] ?? '';
    const verdict = /` : ([a-zé ]+?),/.exec(line)?.[1] ?? (line ? 'attente' : 'absent');
    out.push({
      key: 'push:release',
      repo: 'release',
      label: { k: 'graph.cycle.runPush', p: { repo: 'mobile', branch: str(e.release) || '?' } },
      state: verdictState(verdict),
      startedAt: tsOf(e.depuis),
      note: line.slice(0, 200),
      facts: [
        ...(str(e.release) ? [{ k: 'graph.f.branch', v: str(e.release) }] : []),
        { k: 'graph.f.verdict', v: line || verdict },
      ],
    });
  }
  const banc = obj(e.banc);
  if (etape === 'revue' || etape === 'attente-banc') {
    const prs = Object.values(obj(banc.prs)).map(obj).sort((a, b) => (num(a.num) ?? 0) - (num(b.num) ?? 0));
    for (const x of prs) {
      out.push(bancRun(x, `banc:${num(x.num) ?? '?'}`, { k: 'graph.cycle.runBench', p: { n: num(x.num) ?? '?' } }, voieOf(str(x.branche))));
    }
  }
  if (etape === 'banc-release' && Object.keys(obj(banc.release)).length) {
    const x = obj(banc.release);
    out.push(bancRun(x, 'banc:release', { k: 'graph.cycle.runBenchRelease', p: { branch: str(x.branche) || str(e.release) || '?' } }, 'release'));
  }
  const inst = obj(e.installation);
  if (etape === 'installation-validation' && str(inst.sha)) {
    const lance = tsOf(inst.lance);
    out.push({
      key: 'build:master',
      repo: 'master',
      label: { k: 'graph.cycle.runBuild', p: { sha: short(inst.sha) } },
      state: inst.installer ? 'done' : lance !== null ? 'running' : 'scheduled',
      startedAt: lance,
      note: inst.installer ? 'installation en file' : lance !== null ? 'compilation lancée' : str(inst.erreur_lancement) || 'à lancer',
      facts: [
        { k: 'graph.f.cycleCommit', v: short(inst.sha) },
        ...(str(inst.unit) ? [{ k: 'graph.f.unit', v: str(inst.unit) }] : []),
        ...(lance !== null ? [{ k: 'graph.f.mobileBuildStarted', v: clock(lance), fmt: 'clock' as const }] : []),
        ...(tsOf(inst.installer) !== null ? [{ k: 'graph.f.mobileInstallQueued', v: clock(tsOf(inst.installer)), fmt: 'clock' as const }] : []),
        ...((num(inst.relances) ?? 0) > 0 ? [{ k: 'graph.f.mobileBuildRetries', v: String(num(inst.relances)) }] : []),
        ...(str(inst.erreur_lancement) ? [{ k: 'graph.f.relayError', v: str(inst.erreur_lancement) }] : []),
      ],
    });
  }
  const val = obj(e.validation);
  if (etape === 'validation-ipad' && Array.isArray(val.parcours)) {
    const parcours = val.parcours.map(str).filter(Boolean);
    out.push({
      key: 'validation',
      repo: 'master',
      label: { k: 'graph.cycle.runValidation', p: { n: parcours.length } },
      state: bancState(str(val.etat) === 'attente' ? 'en-file' : str(val.etat)),
      startedAt: tsOf(val.demande),
      note: str(val.etat),
      facts: [
        { k: 'graph.f.cycleCommit', v: short(val.sha) },
        { k: 'graph.f.mobileRoutes', v: parcours.join(', ') },
        { k: 'graph.f.verdict', v: str(val.etat) || '?' },
        ...(str(val.detail) ? [{ k: 'graph.f.mobileBenchDetail', v: str(val.detail).slice(0, 400) }] : []),
      ],
    });
  }
  return out;
}

/** Faits propres au mobile : banc iPad, veilleur, Xcode Cloud, installation, validation, pause, arrêt. */
function mobileFacts(e: Obj, etape: string): CycleFact[] {
  const facts: CycleFact[] = [];
  const voies = arr(e.prs_lot).map((p) => `${voieOf(str(p.branche)) || '?'} #${num(p.num) ?? '?'}`);
  if (voies.length) facts.push({ k: 'graph.f.mobileLanes', v: voies.join(' · ') });
  if (str(e.release)) facts.push({ k: 'graph.f.branch', v: str(e.release) });
  // units des passes, des revues et de la compilation : `<agent>-<préfixe>-…` (ex. `m020` pour M0.2.0)
  if (str(e.prefixe)) facts.push({ k: 'graph.f.mobileUnits', v: `<agent>-${str(e.prefixe)}-…` });

  // cartes du lot (leur avancement : `cycleProgress`) et déplacements Trello en retard
  const cartes = arr(e.cartes);
  if (cartes.length) {
    facts.push({ k: 'graph.f.mobileCards', v: `${cartes.length} · ${cartes.map((c) => num(c.num) ?? '?').join(', ')}` });
  }
  const retard = arr(e.cartes_a_deplacer);
  if (retard.length) {
    facts.push({ k: 'graph.f.mobileCardsPending', v: retard.map((d) => `${(Array.isArray(d.nums) ? d.nums.join(',') : 'lot')} → ${str(d.liste) || '?'}`).join(' · ') });
  }
  const reportees = Array.isArray(e.cartes_reportees) ? e.cartes_reportees.length : 0;
  if (reportees) facts.push({ k: 'graph.f.mobileCardsDeferred', v: String(reportees) });
  const bugs = Array.isArray(e.cartes_bugs) ? e.cartes_bugs.length : 0;
  if (bugs) facts.push({ k: 'graph.f.mobileBugCards', v: String(bugs) });

  if (etape === 'correction' && str(e.correction_motif)) facts.push({ k: 'graph.f.mobileCorrection', v: str(e.correction_motif) });

  // banc iPad : une ligne par PR, la release, les dérogations écrites de l'humain
  const banc = obj(e.banc);
  for (const x of Object.values(obj(banc.prs)).map(obj).sort((a, b) => (num(a.num) ?? 0) - (num(b.num) ?? 0))) {
    facts.push({ k: 'graph.f.mobileBench', v: bancLine(x, `#${num(x.num) ?? '?'}`) });
  }
  if (Object.keys(obj(banc.release)).length) facts.push({ k: 'graph.f.mobileBenchRelease', v: bancLine(obj(banc.release), str(obj(banc.release).branche) || 'release') });
  for (const [k, d] of Object.entries(obj(banc.derogations)).map(([k, d]) => [k, obj(d)] as const)) {
    facts.push({ k: 'graph.f.mobileBenchWaiver', v: `${k === 'release' ? 'release' : `#${k}`} · ${str(d.motif) || '?'}${str(d.source) ? ` (${str(d.source)})` : ''}` });
  }
  const series = Array.isArray(banc.series) ? banc.series.map(str).filter(Boolean) : [];
  const parcours = Array.isArray(banc.parcours) ? banc.parcours.map(str).filter(Boolean) : [];
  if (series.length || parcours.length) {
    facts.push({ k: 'graph.f.mobileBenchAsked', v: [series.length ? `séries ${series.join(',')}` : '', parcours.length ? `parcours ${parcours.join(', ')}` : ''].filter(Boolean).join(' · ') });
  }

  // iPad attendu depuis (avis, rappels toutes les 48 h) et veilleur
  const ipad = obj(e.ipad_attente);
  if (ATTENTES[etape] === 'ipad' && str(ipad.etape) === etape && tsOf(ipad.debut) !== null) {
    facts.push({ k: 'graph.f.mobileIpadSince', v: clock(tsOf(ipad.debut)), fmt: 'clock' });
    if ((num(ipad.rappels) ?? 0) > 0) facts.push({ k: 'graph.f.mobileIpadReminders', v: String(num(ipad.rappels)) });
  }
  const veilleur = obj(e.veilleur);
  if (str(veilleur.suivie)) facts.push({ k: 'graph.f.mobileWatcherBranch', v: str(veilleur.suivie) });
  const avance = obj(veilleur.avance);
  if (str(avance.etat)) {
    facts.push({
      k: 'graph.f.mobileWatcherAdvance',
      v: `${str(avance.etat)} · ${short(avance.precedent) || '?'} → ${short(avance.commit) || '?'}${str(avance.quoi) ? ` (${str(avance.quoi)})` : ''}`,
    });
  }

  // Xcode Cloud : avis des 80 % pour la période, seuil levé par une décision humaine
  const xcode = obj(e.xcode);
  if (str(xcode.avis_80)) facts.push({ k: 'graph.f.mobileXcode80', v: str(xcode.avis_80) });
  const inst = obj(e.installation);
  if (str(inst.budget_accorde)) facts.push({ k: 'graph.f.mobileXcodeGranted', v: str(inst.budget_accorde) });

  // installation sur l'iPad et parcours de validation (gardés jusqu'à la livraison)
  if (str(inst.sha) && etape !== 'installation-validation') {
    facts.push({ k: 'graph.f.mobileInstall', v: `master ${short(inst.sha)}${tsOf(inst.installer) !== null ? ' · installation demandée' : ''}` });
  }
  const val = obj(e.validation);
  if (Array.isArray(val.parcours) && etape !== 'validation-ipad') {
    facts.push({ k: 'graph.f.mobileValidation', v: `${str(val.etat) || '?'} · ${val.parcours.map(str).join(', ')}` });
  }

  // pause-quota : heure de reprise (heure lue + marge du relais), étape et main d'avant la pause
  const pause = obj(e.pause);
  if (etape === 'pause-quota') {
    const reprise = tsOf(pause.reprise);
    if (reprise !== null) facts.push({ k: 'graph.f.mobileQuotaResume', v: clock(reprise + MARGE_REPRISE_MS), fmt: 'clock' });
    if (pause.lu === false) facts.push({ k: 'graph.f.mobileQuotaUnread', v: 'heure illisible : +1 h, relue avant le réveil' });
    if (str(pause.etape)) facts.push({ k: 'graph.f.mobileResumeStep', v: `${str(pause.etape)} · ${nomAgent(str(pause.tour))}` });
    if (str(pause.motif)) facts.push({ k: 'graph.f.mobileQuotaReason', v: str(pause.motif).slice(0, 300) });
  }
  const pauses = Array.isArray(e.pauses) ? e.pauses.length : 0;
  if (pauses) facts.push({ k: 'graph.f.mobileQuotaPauses', v: String(pauses) });

  // arrêt : étape de reprise, rappels à l'humain, période Xcode Cloud d'un arrêt budget-mac
  const arret = obj(e.arret);
  if (etape === 'arret') {
    if (str(arret.etape)) facts.push({ k: 'graph.f.mobileResumeStep', v: `${str(arret.etape)} · ${nomAgent(str(arret.tour))}` });
    if (str(arret.par)) facts.push({ k: 'graph.f.mobileStopBy', v: nomAgent(str(arret.par)) });
    if ((num(arret.rappels) ?? 0) > 0) facts.push({ k: 'graph.f.mobileStopReminders', v: String(num(arret.rappels)) });
    if (str(arret.periode)) facts.push({ k: 'graph.f.mobileXcodePeriod', v: str(arret.periode) });
  }

  // interventions et réglages encore ouverts (retiennent la livraison)
  const interventions = arr(e.interventions).filter((i) => i.faite !== true);
  if (interventions.length) facts.push({ k: 'graph.f.mobileInterventions', v: interventions.map((i) => `${num(i.n) ?? '?'}. ${str(i.texte).slice(0, 120)}`).join(' · ') });
  const reglages = arr(e.reglages).filter((g) => g.fait !== true && !g.observation);
  if (reglages.length) facts.push({ k: 'graph.f.mobileSettings', v: reglages.map((g) => `${num(g.n) ?? '?'}. ${str(g.texte).slice(0, 120)}`).join(' · ') });

  // attente en cours : lignes de suivi de la dernière veille et dispatch de la livraison
  const att = obj(e.attente);
  if (ATTENTES[etape] && str(e.tour) === 'veille') {
    for (const l of [...(Array.isArray(att.raison) ? att.raison : []), ...(Array.isArray(att.suivi) ? att.suivi : [])].map(str).filter(Boolean).slice(0, 6)) {
      facts.push({ k: 'graph.f.mobileWaitLine', v: l.slice(0, 300) });
    }
    if (tsOf(att.verifie) !== null) facts.push({ k: 'graph.f.mobileChecked', v: clock(tsOf(att.verifie)), fmt: 'clock' });
  }
  const dispatch = obj(att.dispatch);
  if (etape === 'ci-livraison' && str(dispatch.heure)) {
    facts.push({ k: 'graph.f.mobileDispatch', v: `${dispatch.ok === true ? 'ok' : dispatch.ok === false ? 'échec' : 'en cours'} · ${num(dispatch.essais) ?? 1} essai(s)` });
  }
  if (att.voie_courte === true) facts.push({ k: 'graph.f.mobileShortLane', v: 'oui' });
  return facts;
}

/** Vue d'un lot mobile ; `null` pour un état illisible ou un lot fini depuis plus de 24 h. */
export function cycleMobileView(etat: unknown, now: number): CycleView | null {
  const e = obj(etat);
  const version = str(e.version);
  const etape = str(e.etape);
  if (!version || !etape) return null;
  const since = tsOf(e.depuis);
  const fini = etape === 'livre' || etape === 'abandonne';
  if (fini && since !== null && now - since > FINI_VISIBLE_MS) return null;
  const tour = str(e.tour);
  const rounds = `${num(e.aller_retours) ?? 0}/${num(e.max_aller_retours) ?? MAX_ALLER_RETOURS}`;
  const arret = obj(e.arret);
  const pause = obj(e.pause);
  const reveil = obj(e.a_reveiller);
  const dernier = arr(e.reveils).at(-1);
  const runs = fini ? [] : mobileRuns(e, etape);
  const att = obj(e.attente);
  const attend = ATTENTES[etape] && (tour === 'veille' || !tour) ? ATTENTES[etape] : null;

  let state: UnitState = 'running';
  let sub: Msg;
  let activity: string;
  let note: Msg | null = null;
  let noteIsError = false;
  if (etape === 'livre') {
    state = 'done';
    sub = { k: 'graph.cycle.subDoneMobile' };
    activity = str(obj(e.dernier_message).texte);
  } else if (etape === 'abandonne') {
    state = 'killed';
    sub = { k: 'graph.cycle.subAbandoned' };
    activity = str(obj(e.dernier_message).texte);
  } else if (etape === 'arret') {
    state = 'paused';
    sub = { k: 'graph.cycle.subStop', p: { motif: str(arret.motif) || '?' } };
    activity = str(arret.message);
    note = { k: 'graph.cycle.stopNote', p: { motif: str(arret.motif) || '?', message: str(arret.message) } };
    noteIsError = true;
  } else if (etape === 'pause-quota') {
    state = 'paused';
    sub = { k: 'graph.cycle.subQuota', p: { step: str(pause.etape) || '?', agent: nomAgent(str(pause.agent) || str(pause.tour)) } };
    activity = str(pause.motif);
    note = { k: 'graph.cycle.quotaNote', p: { agent: nomAgent(str(pause.agent) || str(pause.tour)), step: str(pause.etape) || '?' } };
  } else if (attend) {
    const bancsFinis = Object.values(obj(obj(e.banc).prs)).map(obj).every((x) => BANC_FINIS.has(str(x.etat)));
    const quoi = etape === 'attente-banc' && bancsFinis ? 'github' : attend;
    const build = etape === 'installation-validation' && !obj(e.installation).installer;
    sub = { k: build ? 'graph.cycle.subWaitBuild' : quoi === 'ipad' ? 'graph.cycle.subWaitIpad' : 'graph.cycle.subWait', p: { step: etape } };
    const lignes = [...(Array.isArray(att.raison) ? att.raison : []), ...(Array.isArray(att.suivi) ? att.suivi : [])].map(str).filter(Boolean);
    activity = lignes.join(' · ') || runs.map((r) => `${r.repo} : ${r.note || '…'}`).join(' · ');
  } else {
    sub = { k: 'graph.cycle.subHand', p: { step: etape, hand: nomAgent(tour) } };
    activity = str(obj(e.dernier_message).texte);
  }
  if (!noteIsError && !fini && str(reveil.agent) && (num(reveil.essais) ?? 0) >= 2) {
    note = { k: 'graph.cycle.wakeFailing', p: { agent: nomAgent(str(reveil.agent)), n: num(reveil.essais) ?? 0 } };
    noteIsError = true;
  } else if (!noteIsError && !fini && obj(e.relances).alerte) {
    note = { k: 'graph.cycle.silent', p: { agent: nomAgent(tour) } };
    noteIsError = true;
  }
  const rouges = num(e.ci_rouges) ?? 0;
  if (!note && !fini && rouges >= DIAGNOSTIC_CI_ROUGES) {
    note = { k: 'graph.cycle.ciDiagnostic', p: { n: rouges, agent: nomAgent(tour) } };
  }
  const banc = obj(e.banc);
  const bancRouge = Object.values(obj(banc.prs)).map(obj).some((x) => str(x.etat) === 'rouge') || str(obj(banc.release).etat) === 'rouge';
  if (!note && !fini && bancRouge) {
    note = { k: 'graph.cycle.benchRed' };
    noteIsError = true;
  }

  const avancement = cycleProgress(e);
  const hand = etape === 'arret' ? 'humain' : tour === 'veille' ? 'relais' : tour ? nomAgent(tour) : '—';
  const facts: CycleFact[] = [
    { k: 'graph.f.cycleStep', v: etape },
    { k: 'graph.f.cycleHand', v: hand },
    ...(since !== null ? [{ k: 'graph.f.cycleSince', v: clock(since), fmt: 'clock' as const }] : []),
    ...avancement.facts,
    { k: 'graph.f.cycleRounds', v: rounds },
  ];
  for (const p of arr(e.prs_lot)) {
    const url = ghUrl(p.url);
    if (url) facts.push({ k: 'graph.f.cyclePr', v: url });
  }
  for (const p of arr(e.prs_livraison)) {
    const url = ghUrl(p.url);
    if (url) facts.push({ k: 'graph.f.cycleDelivery', v: url });
  }
  if (str(reveil.agent)) {
    const essais = num(reveil.essais) ?? 0;
    facts.push({
      k: 'graph.f.cycleWake',
      v: `${nomAgent(str(reveil.agent))} (${str(reveil.motif)}), ${essais} essai(s)${reveil.signale === true || essais >= REVEIL_SIGNALE ? ', humain prévenu' : ''}`,
    });
  }
  if (dernier) {
    facts.push({ k: 'graph.f.cycleLastWakeAt', v: clock(tsOf(dernier.heure)), fmt: 'clock' });
    facts.push({
      k: 'graph.f.cycleLastWake',
      v: `${nomAgent(str(dernier.agent))} · ${str(dernier.motif)} · ${dernier.ok ? 'accepté' : `échec : ${str(dernier.erreur)}`}`,
    });
  }
  if (rouges > 0) {
    const r = obj(e.ci_rouge);
    facts.push({ k: 'graph.f.cycleCiRed', v: `${rouges}${str(r.quoi) ? ` · ${str(r.quoi)}` : ''}` });
  }
  facts.push(...mobileFacts(e, etape));
  const dossierLot = str(e.dossier_lot);
  if (dossierLot) facts.push({ k: 'graph.f.cycleDir', v: dossierLot });

  return {
    version,
    etape,
    state,
    since,
    label: { k: 'graph.cycle.lotMobile', p: { v: version } },
    sub,
    activity: activity.split('\n')[0].slice(0, 300),
    note,
    noteIsError,
    facts,
    runs,
    progress: avancement.progress,
  };
}

/** Lots mobiles à afficher et relais mobile ; `null` tant que `CYCLE_MOBILE_CYCLES_DIR` n'est pas posée. */
export function readMobileCycles(now: number, dir: string = MOBILE_CYCLES_DIR, relayUnit: string = MOBILE_RELAY_UNIT): CycleRead | null {
  if (!dir) return null;
  return readCycleDir({ dir, relayUnit, isLot: isMobileLot, view: cycleMobileView }, now);
}
