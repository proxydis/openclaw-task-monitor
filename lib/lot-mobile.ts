import path from 'node:path';
import { newLane, type LaneInfo } from './lot-chain';

/**
 * Voies d'un lot mobile (`run-lot-mobile.sh <dossier> pre|impl|fin`), rendues dans le format des voies
 * d'un lot web (`LaneInfo`), pour que le graphe les dessine avec le même code.
 *
 * Le lanceur mobile n'écrit pas les mêmes traces que `run-lot.sh` :
 *  - aucun marqueur `[voie X]` : une ligne se rattache à une voie par son étape (`OK étape C14 : …`) et
 *    `etapes.txt` ; « créneau N pris » et « attente … » ne nomment ni étape ni voie ;
 *  - aucune ligne au début d'une étape ni au lancement : l'étape en cours est la première de la voie qui
 *    n'est pas dans `<PREFIX>-ok.txt`, et son avancement se lit dans la date de `<PREFIX>-<id>.prompt.md`
 *    (écrit juste avant la prise du créneau) et dans les lignes `=== début … ===` / `=== fin … ===` du
 *    journal de la passe ;
 *  - la partie mécanique de la FIN commence avec son rapport `<PREFIX>-FIN-<v>-meca-<n>.md`.
 *
 * Fonctions pures : les fichiers sont lus par l'appelant (`MobileFiles`). Exercé par
 * `scripts/verif-lot-mobile.mts`.
 */

export type MobileMode = 'pre' | 'impl' | 'fin';
export type MobileVoie = 'A' | 'B' | 'C';
/** Une ligne d'`etapes.txt` : `<id> <A|B|C> <carte> [apres=<id>] [xcode=<n>]`. */
export type MobileStep = { id: string; voie: MobileVoie; card: string; after: string | null; xcode: number | null };

export type MobileConf = {
  version: string;
  prefix: string;
  release: string;
  /** clone du dépôt mobile */
  repo: string;
  /** `<propriétaire>/<dépôt>` GitHub, si `lot.conf` le donne */
  depot: string | null;
  logs: string;
  appliC: string;
  /** numéro de carte → identifiant Trello */
  cards: Map<string, string>;
};

/** Ce que le disque dit d'une étape ou d'une partie mécanique ; `null` : fichier absent. */
export type MobileFiles = {
  /** date de `<PREFIX>-<étape>.prompt.md` */
  promptTs: (step: string) => number | null;
  /** dernières lignes `=== début` et `=== fin` de `<PREFIX>-<étape>.log` */
  pass: (step: string) => { beginTs: number | null; endTs: number | null };
  /** date et verdict (`Verdict : …`) du rapport de la partie mécanique */
  report: (file: string) => { ts: number; verdict: string } | null;
};

/** Ce qu'attend une voie sans passe en cours. */
export type MobileWait =
  | { kind: 'slot' }
  | { kind: 'memory'; free: string; min: string }
  | { kind: 'step'; after: string }
  | { kind: 'locks' };

export type MobileLane = LaneInfo & {
  /** étapes de la voie dans `etapes.txt` (`okCount` compte les réussies, lancements précédents compris) */
  total: number | null;
  wait: MobileWait | null;
  /** la passe a buté sur une limite de Claude : arrêt propre, pas un échec */
  quota: boolean;
};

/** Marge entre l'heure de naissance du lanceur (tics du noyau) et les dates écrites à la seconde. */
const SLACK_MS = 2_000;

const tsOf = (s: string): number | null => {
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
};

/** `run-lot-mobile.sh <dossier> <mode>` sur la ligne de commande du lanceur (`etat` ne lance rien). */
export function mobileLotArgs(cmd: string): { dir: string; mode: MobileMode } | null {
  const m = cmd.match(/(?:^|\s|\/)run-lot-mobile\.sh\s+(\S+)\s+(pre|impl|fin)(?=\s|$)/);
  return m ? { dir: m[1], mode: m[2] as MobileMode } : null;
}

/**
 * Journal de la passe, dernier argument du `bash -c` de son unit (`… run-lot.sh:mobile-passe <claude> <modèle>
 * <prompt> <journal>`). Le `systemd-run --wait` resté dans l'unit du lot porte les mêmes arguments : ce n'est pas la passe.
 */
export function mobilePassLog(cmd: string): string | null {
  return cmd.match(/^\S*bash -c .*\srun-lot\.sh:mobile-passe\s+\S+\s+\S+\s+\S+\s+(\S+\.log)\s*$/s)?.[1] ?? null;
}

/** `<LOGS>/<PREFIX>-FIN-A-meca-2` (journaux de la partie mécanique) → `FIN-A`. */
export function mobileMecaStep(dir: string, prefix: string): string | null {
  const b = path.basename(dir);
  if (!b.startsWith(`${prefix}-`)) return null;
  return b.slice(prefix.length + 1).match(/^(FIN-[ABC])-meca-\d+$/)?.[1] ?? null;
}

/** `lot.conf` (sourcé par bash) : affectations simples, plusieurs par ligne admises ; `null` si incomplet. */
export function parseMobileConf(text: string, lotDir: string, env: Record<string, string | undefined> = {}): MobileConf | null {
  const vars = new Map<string, string>();
  const get = (k: string) => vars.get(k) ?? '';
  for (const raw of text.split('\n')) {
    if (/^\s*#/.test(raw)) continue;
    for (const m of raw.matchAll(/(?:^|[;\s])([A-Z][A-Z0-9_]*)=("[^"]*"|'[^']*'|[^\s;()]*)/g)) {
      const quoted = /^["']/.test(m[2]);
      const v = quoted ? m[2].slice(1, -1) : m[2];
      vars.set(m[1], m[2].startsWith("'") ? v : v.replace(/\$\{?([A-Z][A-Z0-9_]*)\}?/g, (_, k: string) => (k === 'LOT' ? lotDir : vars.get(k) ?? env[k] ?? '')));
    }
  }
  const [version, prefix, release, repo] = ['VERSION', 'PREFIX', 'REL', 'REPO_MOBILE'].map(get);
  if (!version || !prefix || !release || !repo) return null;
  const cards = new Map<string, string>();
  for (const m of text.matchAll(/\[(\d+)\]=["']?([A-Za-z0-9]+)/g)) cards.set(m[1], m[2]);
  return { version, prefix, release, repo, depot: get('DEPOT') || null, logs: get('LOGS') || path.join(lotDir, 'logs'), appliC: get('APPLI_C') || 'android', cards };
}

/** Lignes d'`etapes.txt` reconnues, dans l'ordre (celui de la voie). */
export function parseMobileSteps(text: string): MobileStep[] {
  const out: MobileStep[] = [];
  for (const l of text.split('\n')) {
    const f = l.trim().split(/\s+/);
    if (!f[0] || f[0].startsWith('#') || !/^[ABC]$/.test(f[1] ?? '')) continue;
    const opts = f.slice(3).join(' ');
    const x = opts.match(/xcode=(\d+)/);
    out.push({ id: f[0], voie: f[1] as MobileVoie, card: f[2] ?? '-', after: opts.match(/apres=(\S+)/)?.[1] ?? null, xcode: x ? Number(x[1]) : null });
  }
  return out;
}

/** Nom d'une voie, comme `voie_nom` du lanceur : A = ios, B = commun, C = android ou `APPLI_C`. */
export const mobileVoieName = (v: MobileVoie, appliC = 'android'): string => (v === 'A' ? 'ios' : v === 'B' ? 'commun' : appliC);

/** Branche d'une voie, comme `branche_de` : une reprise (`m010r1`) garde la branche du lot. */
export const mobileBranch = (prefix: string, name: string): string => `feat/M${prefix.replace(/r\d+$/, '').replace(/^m/, '')}-lot-${name}`;

/** Clés des voies d'un mode : `ios`, `FIN-ios`, `PRE` ; deux voies de même nom gardent leur lettre. */
export function mobileLaneKeys(steps: MobileStep[], mode: MobileMode, appliC: string): Map<MobileVoie, string> {
  const voies = [...new Set(steps.map((s) => s.voie))].sort();
  // `pre` : une seule passe, dans la première voie du lot (A si etapes.txt est vide)
  if (mode === 'pre') return new Map([[voies[0] ?? 'A', 'PRE']]);
  const names = voies.map((v) => mobileVoieName(v, appliC));
  return new Map(
    voies.map((v, i) => {
      const name = names.filter((n) => n === names[i]).length > 1 ? `${names[i]} (${v})` : names[i];
      return [v, mode === 'fin' ? `FIN-${name}` : name];
    }),
  );
}

/** Dernières lignes `=== début <date> <unit> ===` et `=== fin <date> rc=<n> ===` d'un journal de passe. */
export function parsePassLog(text: string): { beginTs: number | null; endTs: number | null } {
  let beginTs: number | null = null;
  let endTs: number | null = null;
  for (const m of text.matchAll(/^=== (début|fin) (\S+) .*===$/gm)) {
    if (m[1] === 'début') [beginTs, endTs] = [tsOf(m[2]), null];
    else endTs = tsOf(m[2]);
  }
  return { beginTs, endTs };
}

type Line = { ts: number; msg: string };

/** Lignes du journal de chaîne écrites depuis `since` (le journal s'ajoute d'un lancement à l'autre). */
function runLines(chain: string, since: number): Line[] {
  const out: Line[] = [];
  for (const l of chain.split('\n')) {
    const m = l.match(/^(\d{4}-\d\d-\d\dT\S+) (.*)$/);
    const ts = m ? tsOf(m[1]) : null;
    if (m && ts !== null && ts >= since) out.push({ ts, msg: m[2] });
  }
  return out;
}

/** Étape nommée par une ligne (`null` : ligne sans étape, créneau ou attente). */
function stepOfLine(msg: string): string | null {
  return (
    msg.match(/^(?:OK|ÉCHEC) étape (\S+) /)?.[1] ??
    msg.match(/^ÉCHEC (\S+) : /)?.[1] ??
    msg.match(/^(\S+) sautée : /)?.[1] ??
    msg.match(/^NE-PAS-LANCER : arrêt avant (\S+)/)?.[1] ??
    msg.match(/^PAUSE-QUOTA : étape (\S+) /)?.[1] ??
    msg.match(/^(FIN-[ABC]) : /)?.[1] ??
    null
  );
}

export type MobileLotInput = {
  mode: MobileMode;
  /** naissance du lanceur : rien de ce qui la précède n'appartient à ce lancement */
  since: number;
  prefix: string;
  logs: string;
  appliC: string;
  steps: MobileStep[];
  /** `<PREFIX>-ok.txt` : étapes réussies, tous lancements confondus ; le lanceur ne les rejoue pas */
  ok: ReadonlySet<string>;
  chain: string;
  files: MobileFiles;
};

/** État de chaque voie d'un lancement, clé = libellé (`ios`, `FIN-commun`, `PRE`). */
export function mobileLanes(input: MobileLotInput): Map<string, MobileLane> {
  const { mode, steps, ok, files, logs, prefix } = input;
  const since = input.since - SLACK_MS;
  const lines = runLines(input.chain, since);
  const keys = mobileLaneKeys(steps, mode, input.appliC);
  const recent = (ts: number | null): number | null => (ts !== null && ts >= since ? ts : null);
  const passLog = (step: string) => path.join(logs, `${prefix}-${step}.log`);
  const out = new Map<string, MobileLane>();

  /** attente du créneau ou de la mémoire, d'après la dernière ligne « attente » écrite depuis `from` */
  const slotWait = (from: number): MobileWait => {
    const waits = lines.filter((l) => l.ts >= from - SLACK_MS && /^attente (?:mémoire|d'un créneau)/.test(l.msg));
    const slot = waits.findLast((l) => l.msg.startsWith("attente d'un créneau"));
    const mem = waits.findLast((l) => l.msg.startsWith('attente mémoire'));
    // le lanceur note l'attente d'un créneau dans la foulée d'un manque de mémoire (même seconde)
    const m = mem && (!slot || mem.ts >= slot.ts - SLACK_MS) ? mem.msg.match(/: (\d+ Mio) \(seuil (\d+)\)/) : null;
    return m ? { kind: 'memory', free: m[1], min: m[2] } : { kind: 'slot' };
  };
  /** créneau d'une passe : la ligne « créneau N pris » écrite entre son prompt et son début, si elle est seule */
  const slotOf = (promptTs: number | null, beginTs: number): number | null => {
    const taken = lines.filter((l) => l.ts <= beginTs + 1_000 && l.ts >= (promptTs ?? beginTs) - SLACK_MS && /^créneau \d+ pris/.test(l.msg));
    const near = taken.filter((l) => beginTs - l.ts <= 10_000);
    const hit = near.length === 1 ? near[0] : taken.length === 1 ? taken[0] : null;
    return hit ? Number(hit.msg.match(/\d+/)![0]) : null;
  };

  for (const [voie, key] of keys) {
    const x: MobileLane = { ...newLane(key), total: null, wait: null, quota: false };
    out.set(key, x);
    /** lignes de ce lancement qui nomment cette étape */
    const of = (step: string) => lines.filter((l) => stepOfLine(l.msg) === step);
    /** worktree de la voie impossible à préparer : le lanceur arrête la voie sans nommer l'étape */
    const wtFail = lines.find((l) => l.msg.startsWith('ÉCHEC : worktree ') && l.msg.endsWith(`-${mobileVoieName(voie, input.appliC)}`));
    const see = (l: Line) => {
      x.firstTs = x.firstTs === null ? l.ts : Math.min(x.firstTs, l.ts);
      x.last = l.msg.slice(0, 240);
    };
    const stop = (l: Line) => {
      x.stopped = true;
      x.endTs = l.ts;
      x.error = l.msg.slice(0, 240);
    };
    /** passe en cours, en attente ou arrêtée pour cette étape ; vrai si la voie s'arrête là */
    const current = (step: string, after: string | null, lastOkTs: number | null): void => {
      x.step = step;
      x.mode = 'claude';
      const prompt = recent(files.promptTs(step));
      const begin = recent(files.pass(step).beginTs);
      const started = begin ?? prompt;
      if (started !== null) x.firstTs = x.firstTs === null ? started : Math.min(x.firstTs, started);
      const evs = of(step);
      evs.forEach(see);
      const quota = evs.find((l) => l.msg.startsWith('PAUSE-QUOTA'));
      const fatal = evs.find((l) => /essai 2 : /.test(l.msg) || /^NE-PAS-LANCER/.test(l.msg) || /^ÉCHEC (?!étape )/.test(l.msg)) ?? wtFail;
      const failed = evs.findLast((l) => l.msg.startsWith('ÉCHEC'));
      if (failed) x.error = failed.msg.slice(0, 240);
      if (quota) {
        stop(quota);
        x.quota = true;
      } else if (fatal) stop(fatal);
      if (x.stopped) return;
      if (begin !== null && begin >= (prompt ?? 0) - SLACK_MS) {
        x.stepTs = begin;
        x.log = passLog(step);
        x.slot = slotOf(prompt, begin);
      } else if (prompt !== null) {
        x.stepTs = prompt;
        x.waiting = true;
        x.wait = slotWait(prompt);
      } else {
        x.mode = null;
        x.stepTs = lastOkTs;
        if (after && !ok.has(after)) {
          x.waiting = true;
          x.wait = { kind: 'step', after };
        }
      }
    };

    if (mode === 'pre') {
      const done = of('pre').find((l) => l.msg.startsWith('OK '));
      current('pre', null, null);
      if (done) Object.assign(x, { finished: true, endTs: done.ts, okCount: 1, waiting: false, wait: null });
      continue;
    }

    if (mode === 'impl') {
      const mine = steps.filter((s) => s.voie === voie);
      x.total = mine.length;
      x.okCount = mine.filter((s) => ok.has(s.id)).length;
      const skipped: string[] = [];
      let cur = false;
      for (const s of mine) {
        if (ok.has(s.id)) {
          const done = of(s.id).find((l) => l.msg.startsWith('OK '));
          if (done) {
            see(done);
            x.endTs = done.ts;
            x.step = s.id;
          }
          continue;
        }
        const jump = of(s.id).find((l) => / sautée : /.test(l.msg));
        if (jump) {
          see(jump);
          x.endTs = jump.ts;
          skipped.push(s.id);
          continue;
        }
        const last = x.endTs;
        x.endTs = null;
        current(s.id, s.after, last);
        cur = true;
        break;
      }
      if (!cur) x.finished = true;
      if (skipped.length) x.failed = ` ${skipped.join(' ')}`;
      continue;
    }

    // --- fin : relecture, partie mécanique, corrections ciblées
    const fid = `FIN-${voie}`;
    if (!ok.has(fid)) {
      current(fid, null, null);
      continue;
    }
    x.okCount = 0;
    x.step = fid;
    const evs = of(fid);
    evs.forEach(see);
    const green = evs.find((l) => /partie mécanique VERTE/.test(l.msg));
    const reds = evs.filter((l) => / : ROUGE \(/.test(l.msg));
    const over = evs.find((l) => /non jouée ou délai|verrous mécaniques indisponibles|encore ROUGE après|^ÉCHEC /.test(l.msg)) ?? wtFail;
    const tour = reds.length + 1;
    const mecaDir = (n: number) => path.join(logs, `${prefix}-${fid}-meca-${n}`);
    const redOf = (n: number): LaneInfo['red'] => {
      const report = `${mecaDir(n)}.md`;
      return { step: fid, pass: n, verdict: files.report(report)?.verdict ?? '', report };
    };
    if (green) {
      Object.assign(x, { finished: true, endTs: green.ts, okCount: 1 });
      continue;
    }
    if (reds.length) x.red = redOf(reds.length);
    if (over) {
      if (/encore ROUGE/.test(over.msg)) x.red = redOf(tour);
      stop(over);
      continue;
    }
    if (reds.length) {
      const corr = `${fid}-c${reds.length}`;
      if (!of(corr).some((l) => l.msg.startsWith('OK '))) {
        current(corr, null, reds[reds.length - 1].ts);
        x.correction = reds.length;
        continue;
      }
    }
    const report = files.report(`${mecaDir(tour)}.md`);
    if (report && recent(report.ts) !== null) {
      Object.assign(x, { mode: 'meca', mecaPass: tour, mecaDir: mecaDir(tour) });
      // le rapport est créé vide au début, puis réécrit : sa date n'est pas celle du début
    } else {
      Object.assign(x, { mode: 'meca', mecaPass: tour, waiting: true, wait: { kind: 'locks' } });
    }
  }
  return out;
}
