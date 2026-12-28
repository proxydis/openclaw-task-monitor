import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ciJobFacts,
  ciJobSub,
  ciLaneView,
  ciLinks,
  ciMemFacts,
  ciPrView,
  ghRepoOf,
  parseCiChain,
  readCiRunners,
  shortRepo,
  type CiRunner,
  type CiStep,
} from './ci-local';
import { ciGithub, defaultRepos, extraRepos, ghJobView, ghRunView, isRepo, runActive, type GhRun, type GhTargets } from './ci-github';
import { cliName, cliPrompt, cliService, compactDur, cwdLabel, isGroupAnchor, launcherLabel, launcherOfCgroup, promptHead, topCliPids } from './cli-procs';
import { checkCoherence, type CohReality } from './coherence';
import type { WorkUnit } from './systemd-jobs';
import { claudeProjectsDir } from './claude-cli';
import {
  baseStep,
  ciLaneOf,
  isFinLane,
  laneOfStep,
  mecaArgs,
  parseLaneLines,
  parseReelChain,
  reelArgs,
  stepOfLog,
  stepOfMecaDir,
  type LaneInfo,
  type ReelRun,
} from './lot-chain';
import {
  mobileBranch,
  mobileLaneKeys,
  mobileLanes,
  mobileLotArgs,
  mobileMecaStep,
  mobilePassLog,
  mobileVoieName,
  parseMobileConf,
  parseMobileSteps,
  parsePassLog,
  type MobileLane,
  type MobileMode,
} from './lot-mobile';
import { RELAY_UNIT, readCycles, type CycleRead } from './cycle-lot';
import { MOBILE_RELAY_UNIT, readMobileCycles } from './cycle-mobile';
import { childIndex, unitOfPid, type RawProc } from './procs';
import { OC_HOME, REDACT } from './store';
import { readSessionTokens, sumTokens } from './token-usage';
import type {
  AgentNode,
  GraphActivity,
  GraphData,
  GraphKind,
  GraphNode,
  GraphProc,
  Msg,
  Res,
  SessionNode,
  TaskNode,
  TokenUsage,
} from './types';
import { ZERO_RES } from './types';

/**
 * Données de la vue Graph : *qui a lancé qui*, pour tout ce qui tourne sur la machine.
 *
 * Aucune source nouvelle. Le graphe est assemblé à partir de ce que `collect()` a déjà
 * lu — arbre agents → sessions → sous-agents, tâches, process de `/proc` — plus deux
 * informations que l'arbre ne gardait pas : le niveau d'effort et le modèle portés par la
 * ligne de commande de chaque process d'exécution. Aucun appel réseau, aucun appel
 * modèle, aucun jeton dépensé.
 *
 * Invariant de couverture : chaque process OpenClaw vivant apparaît dans exactement un
 * nœud. Ceux que ni une session, ni un job, ni la gateway ne revendiquent tombent dans
 * un nœud de service (unité systemd `openclaw-*`) ou dans « autres process OpenClaw » —
 * jamais dans le vide. Le panneau de chaque nœud liste ses process sans seuil CPU/RAM,
 * contrairement à l'onglet Process qui ne garde que les plus gourmands.
 *
 * Seule exception à « aucune source nouvelle » : la CI locale du mini PC (`ci-local.ts`),
 * runners `gh-runner-*` lus dans leur cgroup et fichiers d'état de leurs hooks. Leurs process
 * suivent la même règle : le job d'une PR de lot va sous la voie FIN, tout le reste de l'unité
 * dans le nœud du runner.
 *
 * Et la CI GitHub (`ci-github.ts`) : runs et jobs des dépôts suivis, avec le runner qui les
 * exécute, y compris sur d'autres machines que celle du monitor. Lus en tâche de fond par `gh`, jamais
 * pendant le rendu : le graphe montre le dernier instantané. Ces nœuds n'ont aucun process.
 */

/** Process d'exécution agent (`claude`, `codex`, `gemini`) et ce qu'on en sait. */
export type GraphRuntime = {
  pid: number;
  agentId: string | null;
  sessionKey: string | null;
  model: string | null;
  effort: string | null;
  cliSessionId: string | null;
  startedAt: number | null;
  /** le process et tout son sous-arbre (serveurs MCP, serveurs de langage, shells) */
  pids: number[];
};

export type GraphCtx = {
  now: number;
  agents: AgentNode[];
  procs: Map<number, RawProc>;
  gateway: { pid: number | null; ownPids: number[]; res: Res; port: number | null; uptimeSec: number | null };
  browserPids: number[];
  runtimes: GraphRuntime[];
  looseByAgent: Map<string, number[]>;
  /** unités `--user` transitoires en cours (`systemd-run`) : nœud garanti, et réalité (c) du contrôle de cohérence */
  workUnits?: WorkUnit[];
  /**
   * cgroup (première ligne de `/proc/<pid>/cgroup`) et répertoire de travail d'un process ; par
   * défaut lus dans `/proc`, injectés par les vérifications
   */
  pidMeta?: (pid: number) => { cgroup: string | null; cwd: string | null };
};

function procMeta(pid: number): { cgroup: string | null; cwd: string | null } {
  let cgroup: string | null = null;
  let cwd: string | null = null;
  try {
    cgroup = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n')[0] ?? null;
  } catch {
    /* process disparu */
  }
  try {
    cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    /* process d'un autre utilisateur ou disparu */
  }
  return { cgroup, cwd };
}

/** écarts du contrôle de cohérence d'un passage à l'autre (hystérésis de `checkCoherence`) */
let cohStreaks: ReadonlyMap<string, number> = new Map();

/** Niveau d'effort du CLI (`--effort <niveau>`), `null` quand le drapeau est absent. */
export function effortOfCmd(cmd: string): string | null {
  return cmd.match(/--effort[\s=]+(\S+)/)?.[1] ?? null;
}

function modelOfCmd(cmd: string): string | null {
  return cmd.match(/--model[\s=]+(\S+)/)?.[1] ?? null;
}

// ---------------------------------------------------------------- niveau d'effort

type EffortSrc = NonNullable<GraphNode['effortSrc']>;
const EFFORT_FILE = path.join(
  process.env.MONITOR_STATE_DIR || path.join(os.homedir(), '.cache', 'openclaw-monitor'),
  'effort.json',
);
const EFFORT_MAX = 2000;
let lastEffort: Map<string, string> | null = null;
let effortDirty = false;

function loadLastEffort(): Map<string, string> {
  if (lastEffort) return lastEffort;
  lastEffort = new Map();
  try {
    for (const [k, v] of Object.entries<any>(JSON.parse(fs.readFileSync(EFFORT_FILE, 'utf8')))) {
      if (typeof v === 'string') lastEffort.set(k, v);
    }
  } catch {
    /* premier lancement */
  }
  return lastEffort;
}

function saveLastEffort(): void {
  if (!effortDirty || !lastEffort) return;
  effortDirty = false;
  try {
    while (lastEffort.size > EFFORT_MAX) lastEffort.delete(lastEffort.keys().next().value as string);
    fs.mkdirSync(path.dirname(EFFORT_FILE), { recursive: true });
    fs.writeFileSync(EFFORT_FILE, JSON.stringify(Object.fromEntries(lastEffort)));
  } catch {
    /* le repli est un confort, jamais une cause d'échec */
  }
}

/** Effort fixé dans la configuration (`agents.entries.<id>.models.<modèle>.params.thinking`). */
function configuredEffort(agentId: string, model: string | null): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(OC_HOME, 'openclaw.json'), 'utf8'));
    const a = raw?.agents?.entries?.[agentId] ?? (raw?.agents?.list ?? []).find((x: any) => x?.id === agentId);
    const t = (model && a?.models?.[model]?.params?.thinking) || a?.params?.thinking;
    return typeof t === 'string' && t ? t : null;
  } catch {
    return null;
  }
}

/**
 * Complète l'effort des nœuds qui n'en portent pas : un process `claude` vivant le dit
 * (`--effort`), mais une session au repos n'a plus de process, et un job `claude --print`
 * lancé sans drapeau tourne au défaut du CLI. Ordre : explicite, dernier connu, configuration,
 * parent (un sous-agent hérite de son lanceur), défaut du CLI.
 */
function resolveEfforts(nodes: GraphNode[]): void {
  const last = loadLastEffort();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const llm = (n: GraphNode) => n.kind === 'agent' || n.kind === 'session' || n.kind === 'subagent';
  for (const n of nodes) {
    if (n.effort && n.effortSrc !== 'default') {
      n.effortSrc = 'cli';
      if (last.get(n.id) !== n.effort) {
        last.delete(n.id);
        last.set(n.id, n.effort);
        effortDirty = true;
      }
    }
  }
  // du parent vers l'enfant : l'ordre d'insertion place toujours le lanceur avant le lancé
  for (const n of nodes) {
    if (n.effort) continue;
    const remembered = last.get(n.id);
    if (remembered && (llm(n) || n.kind === 'systemd' || n.kind === 'detached' || n.kind === 'cron')) {
      n.effort = remembered;
      n.effortSrc = 'last';
      continue;
    }
    if (n.kind === 'agent' || n.role === 'agent') {
      const agentId = n.id.startsWith('a:') ? n.id.slice(2) : null;
      const cfg = agentId ? configuredEffort(agentId, n.model) : null;
      if (cfg) {
        n.effort = cfg;
        n.effortSrc = 'config';
        continue;
      }
    }
    const parent = n.parent ? byId.get(n.parent) : undefined;
    if ((n.kind === 'session' || n.kind === 'subagent') && parent?.effort) {
      n.effort = parent.effort;
      n.effortSrc = parent.effortSrc === 'cli' ? 'last' : parent.effortSrc;
    }
  }
  saveLastEffort();
}

// ---------------------------------------------------------------- voies d'un lot (run-lot.sh)

type LotStep = { phase: string; repo: string; card: string; branch: string; trello: string | null };
type LotInfo = {
  prefix: string;
  logs: string;
  steps: Map<string, LotStep>;
  lanes: Map<string, LaneInfo>;
  trello: Map<string, string>;
  /** étape CI qui suit la phase FIN (`ci_fin`), `null` tant qu'elle n'a pas commencé */
  ci: CiStep | null;
  /** files parallèles de la phase FIN (`back front`), `null` en une seule file */
  finFiles: string[] | null;
  /** fin globale des files parallèles de la FIN */
  finEnd: { ts: number | null; rc: number } | null;
  /** `REPO_BACK=/…/app-back` de `lot.conf` : colonne dépôt d'`etapes.txt` (`back`) → répertoire (`app-back`) */
  repoDirs: Map<string, string>;
  /** lot mobile (`run-lot-mobile.sh`) : ses passes tournent chacune dans leur unit, hors de celle du lot */
  mobile?: { lanes: Map<string, MobileLane>; passes: MobilePass[] };
};
/** Passe d'un lot mobile : unit transitoire à part, reconnue à sa ligne de commande. */
type MobilePass = { unit: string | null; root: number; log: string; pids: number[] };

const lotCache = new Map<string, { sig: string; info: LotInfo | null }>();

/** Marge entre la réouverture d'une PR par `ci_fin` et la création de son run GitHub (horloges). */
const CI_GH_SLACK_MS = 120_000;

function readTailText(file: string, bytes: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Voies A / B / C / FIN d'un lot lancé par `run-lot.sh <dossier> <mode>` : les voies sont des
 * sous-shells de la même unit, indiscernables par leur ligne de commande. Leur état vit dans
 * le journal de chaîne (`[voie X]`, analysé par `parseLaneLines`) et dans `etapes.txt`. En FIN à
 * files parallèles, une voie par dépôt : `FIN-back`, `FIN-front`.
 */
function readLot(lotDir: string, mode: string): LotInfo | null {
  try {
    const conf = fs.readFileSync(path.join(lotDir, 'lot.conf'), 'utf8');
    const prefix = conf.match(/^\s*(?:.*;\s*)?PREFIX=(\S+?);?\s*$/m)?.[1] ?? conf.match(/PREFIX=([^\s;]+)/)?.[1];
    const logs = conf.match(/^LOGS=(\S+)/m)?.[1];
    if (!prefix || !logs) return null;
    const chain = path.join(logs, `${prefix}-${mode}-chain.log`);
    const etapes = path.join(lotDir, 'etapes.txt');
    const sig = `${fs.statSync(chain).mtimeMs}:${fs.statSync(chain).size}:${fs.statSync(etapes).mtimeMs}`;
    const hit = lotCache.get(chain);
    if (hit && hit.sig === sig) return hit.info;

    // `declare -A CARTE=([01]=mKpL5LxH [02]=…)` : numéro de carte du lot → identifiant court Trello
    const trello = new Map<string, string>();
    for (const m of conf.matchAll(/\[(\d+)\]=([A-Za-z0-9]+)/g)) trello.set(m[1], m[2]);
    const steps = new Map<string, LotStep>();
    for (const l of fs.readFileSync(etapes, 'utf8').split('\n')) {
      const f = l.trim().split(/\s+/);
      if (!l.trim() || l.trim().startsWith('#') || f.length < 6) continue;
      steps.set(f[0], { phase: f[1], repo: f[2], card: f[3], branch: f[4], trello: trello.get(f[3]) ?? null });
    }
    let text = readTailText(chain, 400_000);
    const start = text.lastIndexOf(`##### ${prefix} ${mode} lancée`);
    if (start >= 0) text = text.slice(start);
    const { lanes, finFiles, finEnd } = parseLaneLines(text, steps);
    const repoDirs = new Map<string, string>();
    for (const m of conf.matchAll(/^\s*(?:export\s+)?REPO_([A-Z0-9_]+)=(\S+)/gm)) repoDirs.set(m[1].toLowerCase(), path.basename(m[2].replace(/["';]/g, '')));
    const info: LotInfo = { prefix, logs, steps, lanes, trello, ci: parseCiChain(text, prefix), finFiles, finEnd, repoDirs };
    lotCache.set(chain, { sig, info });
    return info;
  } catch {
    return null;
  }
}

/**
 * Voies d'un lot mobile (`lib/lot-mobile.ts`) dans la même forme que `readLot`. Relu à chaque passage : les
 * voies dépendent aussi des dates des consignes et des journaux de passe, pas du seul journal de chaîne.
 */
function readMobileLot(lotDir: string, mode: MobileMode, since: number, allPasses: MobilePass[]): LotInfo | null {
  const text = (file: string): string => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  };
  const tail = (file: string): string => {
    try {
      return readTailText(file, 400_000);
    } catch {
      return '';
    }
  };
  const mtime = (file: string): number | null => {
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return null;
    }
  };
  const conf = parseMobileConf(text(path.join(lotDir, 'lot.conf')), lotDir, process.env);
  if (!conf) return null;
  const { prefix, logs, appliC } = conf;
  const list = parseMobileSteps(text(path.join(lotDir, 'etapes.txt')));
  const keys = mobileLaneKeys(list, mode, appliC);
  const repo = path.basename(conf.repo);
  const steps = new Map<string, LotStep>();
  for (const [voie, key] of keys) {
    const base = { phase: key, repo, branch: mobileBranch(prefix, mobileVoieName(voie, appliC)) };
    if (mode === 'impl') {
      for (const s of list) if (s.voie === voie) steps.set(s.id, { ...base, card: s.card, trello: conf.cards.get(s.card) ?? null });
    } else steps.set(mode === 'pre' ? 'pre' : `FIN-${voie}`, { ...base, card: '-', trello: null });
  }
  const lanes = mobileLanes({
    mode,
    since,
    prefix,
    logs,
    appliC,
    steps: list,
    ok: new Set(text(path.join(logs, `${prefix}-ok.txt`)).split('\n').filter(Boolean)),
    chain: tail(path.join(logs, `${prefix}-${mode}-chain.log`)),
    files: {
      promptTs: (s) => mtime(path.join(logs, `${prefix}-${s}.prompt.md`)),
      pass: (s) => parsePassLog(tail(path.join(logs, `${prefix}-${s}.log`))),
      report: (f) => {
        const ts = mtime(f);
        const v = ts === null ? '' : (text(f).match(/^Verdict : (.*)$/m)?.[1] ?? '');
        return ts === null ? null : { ts, verdict: v.replace(/\*\*/g, '').replace(/^ROUGE,\s*/, '').trim() };
      },
    },
  });
  // seules les passes de ce lot, dans une voie connue : les autres gardent leur nœud
  const passes = allPasses.filter((p) => {
    const step = path.dirname(p.log) === logs ? stepOfLog(p.log, prefix) : null;
    return !!step && steps.has(baseStep(step, steps));
  });
  return {
    prefix,
    logs,
    steps,
    lanes,
    trello: conf.cards,
    ci: null,
    finFiles: null,
    finEnd: null,
    repoDirs: new Map([[repo, conf.depot ?? repo]]),
    mobile: { lanes, passes },
  };
}

// ---------------------------------------------------------------- preuves en réel (run-reel.sh)

/** Où lire le journal d'une unit `run-reel.sh` : retenu pendant qu'elle tourne, pour la montrer encore une fois finie. */
type ReelSrc = { chain: string; dir: string; proofs: string | null };
const reelSrcByUnit = new Map<string, ReelSrc>();
const REEL_UNITS_MAX = 50;
const reelCache = new Map<string, { sig: string; run: ReelRun | null }>();

function readReel(chain: string): ReelRun | null {
  try {
    const st = fs.statSync(chain);
    const sig = `${st.mtimeMs}:${st.size}`;
    const hit = reelCache.get(chain);
    if (hit && hit.sig === sig) return hit.run;
    let text = readTailText(chain, 200_000);
    if (st.size > 200_000) text = text.slice(text.indexOf('\n') + 1);
    const run = parseReelChain(text);
    reelCache.set(chain, { sig, run });
    if (reelCache.size > REEL_UNITS_MAX) reelCache.delete(reelCache.keys().next().value as string);
    return run;
  } catch {
    return null;
  }
}

/** Variable d'environnement d'un process (`/proc/<pid>/environ`), `null` si absente ou illisible. */
function envOf(pid: number, key: string): string | null {
  try {
    const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
    for (const kv of env.split('\0')) if (kv.startsWith(`${key}=`)) return kv.slice(key.length + 1) || null;
  } catch {
    /* process d'un autre utilisateur ou disparu */
  }
  return null;
}

const CMD_MAX = 320;

// ---------------------------------------------------------------- jetons d'un job

/**
 * Un job détaché qui lance `claude --print` consomme des jetons sans que la base
 * OpenClaw en sache rien : son transcript n'est rattaché à aucune session. On le retrouve
 * par son répertoire de travail — le CLI range ses transcripts sous
 * `projects/<cwd avec tout caractère non alphanumérique remplacé par « - »>` — en prenant le
 * fichier touché depuis le lancement du process. C'est une inférence, pas une jointure :
 * deux `claude` lancés ensemble dans le même répertoire se confondraient. Le résultat est
 * donc toujours marqué `approx`.
 */
const jobSessionCache = new Map<number, string>();
const jobSessionTried = new Map<number, number>();
const JOB_LOOKUP_EVERY_MS = 5_000;

function claudeSessionOfProc(p: RawProc, now: number): string | null {
  const hit = jobSessionCache.get(p.pid);
  if (hit) return hit;
  if (now - (jobSessionTried.get(p.pid) ?? 0) < JOB_LOOKUP_EVERY_MS) return null;
  jobSessionTried.set(p.pid, now);
  let cwd: string;
  try {
    cwd = fs.readlinkSync(`/proc/${p.pid}/cwd`);
  } catch {
    return null;
  }
  const dir = path.join(claudeProjectsDir(), cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  let best: { id: string; fresh: boolean; mtime: number; born: number } | null = null;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      const st = fs.statSync(path.join(dir, f));
      if (st.mtimeMs < p.startedAt - 5_000) continue;
      // un fichier né juste après le process est son transcript ; à défaut le plus récent
      const c = { id: f.slice(0, -'.jsonl'.length), fresh: st.birthtimeMs >= p.startedAt - 60_000, mtime: st.mtimeMs, born: st.birthtimeMs };
      if (!best || (c.fresh && !best.fresh) || (c.fresh === best.fresh && c.mtime > best.mtime)) best = c;
    }
  } catch {
    return null;
  }
  if (!best) return null;
  if (best.fresh) jobSessionCache.set(p.pid, best.id);
  return best.id;
}

function jobTokens(pids: number[], procs: Map<number, RawProc>, now: number): TokenUsage | null {
  const seen = new Set<string>();
  const parts: TokenUsage[] = [];
  for (const pid of pids) {
    const p = procs.get(pid);
    if (!p || !/(^|\/)claude(\s|$)/.test(p.cmd.split(' --')[0] ?? '')) continue;
    const id = claudeSessionOfProc(p, now);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const u = readSessionTokens(id);
    if (u) parts.push(u);
  }
  const total = sumTokens(parts);
  return total ? { ...total, approx: true } : null;
}

// ---------------------------------------------------------------- assemblage

const JOB_PSEUDO = /:__(jobs|scheduler)$/;

function turnUsageOf(s: SessionNode): TokenUsage | null {
  const turn = s.tasks.find((t) => t.usageScope === 'turn' && t.state === 'running');
  return turn?.usage ?? null;
}

function activityOfTask(t: TaskNode, type: GraphActivity['type']): GraphActivity {
  return { type, text: t.detail };
}

export function buildGraph(ctx: GraphCtx): GraphData {
  const { now, procs } = ctx;
  const nodes: GraphNode[] = [];
  /** process déjà rangés dans un nœud : un pid ne compte qu'une fois */
  const placed = new Set<number>();
  const ids = new Set<string>();

  const toProc = (pid: number): GraphProc | null => {
    const p = procs.get(pid);
    if (!p) return null;
    return {
      pid,
      ppid: p.ppid,
      comm: p.comm,
      cmd: REDACT ? (p.cmd.split(' ')[0].split('/').pop() ?? '') : p.cmd.slice(0, CMD_MAX),
      cpuPct: p.cpuPct,
      rssMb: p.rssMb,
      startedAt: p.startedAt,
    };
  };
  const procsOf = (pids: number[]): GraphProc[] => {
    const out: GraphProc[] = [];
    const seen = new Set<number>();
    for (const pid of pids) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      const p = toProc(pid);
      if (p) out.push(p);
    }
    for (const p of out) placed.add(p.pid);
    return out.sort((a, b) => a.pid - b.pid);
  };
  const resOf = (list: GraphProc[]): Res =>
    list.length
      ? {
          cpuPct: Math.round(list.reduce((a, p) => a + p.cpuPct, 0) * 10) / 10,
          rssMb: Math.round(list.reduce((a, p) => a + p.rssMb, 0) * 10) / 10,
          procs: list.length,
        }
      : ZERO_RES;

  const push = (n: Omit<GraphNode, 'noteIsError'> & { noteIsError?: boolean }) => {
    let id = n.id;
    for (let i = 2; ids.has(id); i++) id = `${n.id}#${i}`;
    ids.add(id);
    nodes.push({ noteIsError: false, ...n, id });
    return id;
  };
  const NONE: GraphActivity = { type: 'none', text: null };

  // --- agents CLI (`claude`, `codex`, `gemini`) : un nœud par process racine vivant, quel que soit
  // son lanceur (cf. `cli-procs.ts`). Les helpers servent aux jobs (enrichissement) et au passage final.
  const metaCache = new Map<number, { cgroup: string | null; cwd: string | null }>();
  const metaOf = (pid: number) => {
    let m = metaCache.get(pid);
    if (!m) metaCache.set(pid, (m = (ctx.pidMeta ?? procMeta)(pid)));
    return m;
  };
  const cliRoots = new Set(topCliPids(procs));
  let kidsIdx: Map<number, number[]> | null = null;
  /** sous-arbre d'un process, limité aux process encore libres (et à `within` s'il est donné) */
  const freeSubtree = (root: number, within?: Set<number>, ignorePlaced = false): number[] => {
    kidsIdx ??= childIndex(procs);
    const out: number[] = [];
    const stack = [root];
    const seen = new Set<number>();
    while (stack.length) {
      const q = stack.pop()!;
      if (seen.has(q) || (!ignorePlaced && placed.has(q)) || (within && !within.has(q))) continue;
      seen.add(q);
      out.push(q);
      // un autre agent CLI racine a son propre nœud
      for (const c of kidsIdx.get(q) ?? []) if (!cliRoots.has(c)) stack.push(c);
    }
    return out;
  };
  const homeDir = os.homedir();
  /** agent dont le workspace contient ce répertoire (le plus spécifique), sinon `null` */
  const agentOfCwd = (cwd: string | null): string | null => {
    if (!cwd) return null;
    let best: { id: string; len: number } | null = null;
    for (const a of ctx.agents) {
      const ws = a.workspace?.replace(/\/+$/, '');
      if (!ws || !(cwd === ws || cwd.startsWith(`${ws}/`))) continue;
      if (!best || ws.length > best.len) best = { id: `a:${a.id}`, len: ws.length };
    }
    return best?.id ?? null;
  };
  /** lanceur lisible d'un process d'après son cgroup (`lot-demo-impl`, `session-2`) */
  const launcherOf = (pid: number): { unit: string | null; label: string | null } => {
    const { unit, scope } = launcherOfCgroup(metaOf(pid).cgroup ?? '');
    return { unit, label: launcherLabel(unit, scope) };
  };
  /** titre d'un agent CLI : début du prompt, sinon répertoire de travail */
  const cliTitle = (pid: number): { label: Msg; prompt: string | null; name: string } => {
    const p = procs.get(pid);
    const name = (p && cliName(p.cmd)) || 'claude';
    const prompt = p ? cliPrompt(p.cmd) : null;
    const cwd = metaOf(pid).cwd;
    const head = prompt ? promptHead(prompt) : '';
    return {
      name,
      prompt,
      label:
        head ||
        (p && cliService(p.cmd) ? `${name} ${cliService(p.cmd)}` : null) ||
        (cwd ? { k: 'graph.cli.inDir', p: { cli: name, dir: cwdLabel(cwd, homeDir) } } : name),
    };
  };
  const cliFacts = (pid: number, launcher: string | null): GraphNode['facts'] => {
    const p = procs.get(pid);
    const t = cliTitle(pid);
    const cwd = metaOf(pid).cwd;
    const f: GraphNode['facts'] = [
      { k: 'graph.f.cli', v: t.name },
      { k: 'graph.f.pid', v: String(pid) },
    ];
    if (launcher) f.push({ k: 'graph.f.launcher', v: launcher });
    if (cwd) f.push({ k: 'graph.f.cwd', v: cwd });
    if (t.prompt) f.push({ k: 'graph.f.prompt', v: promptHead(t.prompt, 240) });
    if (p && /--resume[\s=]/.test(p.cmd)) f.push({ k: 'graph.f.session', v: p.cmd.match(/--resume[\s=]+(\S+)/)?.[1] ?? '' });
    return f.filter((x) => x.v !== '');
  };
  /**
   * Nœud d'un agent CLI racine. `id` : `cli:<pid>` par défaut, `u:<unité>` quand le nœud représente
   * aussi l'unité transitoire qui le porte. Aucune lecture de transcript : seule la ligne de commande,
   * le cgroup et le répertoire de travail sont lus.
   */
  const cliNode = (pid: number, parent: string, pids: number[], opts: { id?: string; launcher: string | null; startedAt?: number | null; unit?: string }): string => {
    const p = procs.get(pid);
    const t = cliTitle(pid);
    const list = procsOf(pids);
    const facts = cliFacts(pid, opts.launcher);
    if (opts.unit) facts.unshift({ k: 'graph.f.unit', v: opts.unit });
    const started = opts.startedAt ?? p?.startedAt ?? null;
    return push({
      id: opts.id ?? `cli:${pid}`,
      parent,
      role: 'job',
      kind: 'cli',
      label: t.label,
      sub: { k: 'graph.cli.sub', p: { cli: t.name, launcher: opts.launcher ?? '—', dur: started ? compactDur(now - started) : '—' } },
      state: 'running',
      startedAt: started,
      endedAt: null,
      model: p ? modelOfCmd(p.cmd) : null,
      effort: p && t.name === 'claude' ? (effortOfCmd(p.cmd) ?? 'default') : null,
      effortSrc: p && t.name === 'claude' && !effortOfCmd(p.cmd) ? 'default' : undefined,
      activity: t.prompt
        ? { type: 'prompt', text: REDACT ? null : t.prompt.slice(0, CMD_MAX) }
        : p
          ? { type: 'command', text: REDACT ? null : p.cmd.slice(0, CMD_MAX) }
          : NONE,
      usage: null,
      turnUsage: null,
      res: resOf(list),
      procs: list,
      facts,
      note: null,
    });
  };

  // runners de la CI locale : lus avant les lots, dont les PR revendiquent le job en cours
  const ciRunners = readCiRunners(procs);
  const ciOwner = ciRunners.map((r) => r.repo?.split('/')[0]).find(Boolean) ?? 'proxydis';
  /** runner → nœud de PR qui a pris son job (le nœud du runner n'y garde que son socle) */
  const ciAttached = new Map<string, string>();

  // CI GitHub : dernier instantané (lu en tâche de fond) et cibles relevées pendant ce passage
  const gh = ciGithub();
  const ghSnap = gh.snapshot();
  const ghTargets: GhTargets = {
    repos: [...new Set([...ciRunners.map((r) => r.repo).filter((r): r is string => !!r && isRepo(r)), ...extraRepos()])],
    // dépôts par défaut : lus même sans runner local ni lot, gardés seulement si `gh` les voit
    optional: defaultRepos(),
    branches: [],
    prs: [],
  };
  /** `<repo>:<branche>` d'un lot → nœud du lot */
  const ghBranchParent = new Map<string, string>();
  /** `<repo>#<n>` d'une PR de l'étape CI → nœud de la PR, et heure de réouverture */
  const ghPrParent = new Map<string, { id: string; since: number }>();
  const ghAddRepo = (repo: string) => {
    if (isRepo(repo) && !ghTargets.repos.includes(repo)) ghTargets.repos.push(repo);
  };
  /** dernier run GitHub d'une PR depuis `since` */
  const ghRunOfPr = (repo: string, n: number, since: number): GhRun | null =>
    ghSnap.runs
      .filter((r) => r.repo === repo && r.prs.includes(n) && (r.createdAt ?? 0) >= since)
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0] ?? null;

  // runtime vivant par session : le plus récent l'emporte
  const runtimeByKey = new Map<string, GraphRuntime>();
  for (const r of ctx.runtimes) {
    if (!r.sessionKey) continue;
    const prev = runtimeByKey.get(r.sessionKey);
    if (!prev || (r.startedAt ?? 0) > (prev.startedAt ?? 0)) runtimeByKey.set(r.sessionKey, r);
  }

  // --- racine : la gateway
  const gwProcs = procsOf(ctx.gateway.ownPids);
  const gwUp = ctx.gateway.pid !== null;
  const gwProc = ctx.gateway.pid !== null ? procs.get(ctx.gateway.pid) : undefined;
  push({
    id: 'gw',
    parent: null,
    role: 'infra',
    kind: 'gateway',
    label: { k: 'graph.gateway' },
    sub: gwUp ? { k: 'graph.gatewaySub', p: { port: ctx.gateway.port ?? '—' } } : { k: 'graph.gatewayDown' },
    state: gwUp ? 'running' : 'failed',
    startedAt: gwProc?.startedAt ?? null,
    endedAt: null,
    model: null,
    effort: null,
    activity: gwProc ? { type: 'command', text: REDACT ? null : gwProc.cmd.slice(0, CMD_MAX) } : NONE,
    usage: null,
    turnUsage: null,
    res: ctx.gateway.res.procs ? ctx.gateway.res : resOf(gwProcs),
    procs: gwProcs,
    facts: ctx.gateway.port ? [{ k: 'graph.f.port', v: String(ctx.gateway.port) }] : [],
    note: gwUp ? null : { k: 'graph.gatewayDown' },
    noteIsError: !gwUp,
  });

  // --- navigateur de l'outil browser
  if (ctx.browserPids.length) {
    const list = procsOf(ctx.browserPids);
    const root = list.find((p) => !ctx.browserPids.includes(p.ppid)) ?? list[0];
    push({
      id: 'browser',
      parent: 'gw',
      role: 'infra',
      kind: 'browser',
      label: { k: 'graph.browser' },
      sub: { k: 'graph.browserSub', p: { n: list.length } },
      state: 'running',
      startedAt: root?.startedAt ?? null,
      endedAt: null,
      model: null,
      effort: null,
      activity: root ? { type: 'command', text: REDACT ? null : root.cmd } : NONE,
      usage: null,
      turnUsage: null,
      res: resOf(list),
      procs: list,
      facts: [],
      note: null,
    });
  }

  // --- agents, sessions, sous-agents, jobs
  const lotOfProcs = (list: GraphProc[]): LotInfo | null => {
    for (const p of list) {
      const m = p.cmd.match(/run-lot\.sh\s+(\S+)\s+(pre|impl)\b/);
      if (m) return readLot(m[1], m[2]);
    }
    return null;
  };

  const isClaude = (cmd: string) => /(^|\/)claude(\s|$)/.test(cmd.split(' --')[0] ?? '');
  const fdOut = (pid: number): string | null => {
    try {
      return fs.readlinkSync(`/proc/${pid}/fd/1`);
    } catch {
      return null;
    }
  };
  /** enfants de chaque process de l'unit, et sous-arbre d'un process limité à l'unit */
  const unitTree = (pids: number[]) => {
    const inUnit = new Set(pids);
    const kidsOf = new Map<number, number[]>();
    for (const pid of pids) {
      const pp = procs.get(pid)?.ppid;
      if (pp !== undefined) kidsOf.set(pp, [...(kidsOf.get(pp) ?? []), pid]);
    }
    const subtree = (root: number, taken: Set<number>): number[] => {
      const out: number[] = [];
      const stack = [root];
      while (stack.length) {
        const q = stack.pop()!;
        if (!inUnit.has(q) || taken.has(q)) continue;
        taken.add(q);
        out.push(q);
        stack.push(...(kidsOf.get(q) ?? []));
      }
      return out;
    };
    // un process lancé par une passe Claude (outil, hook, question annexe) appartient à cette passe
    const underClaude = (pid: number): boolean => {
      for (let q = procs.get(procs.get(pid)?.ppid ?? -1); q && inUnit.has(q.pid); q = procs.get(q.ppid)) {
        if (isClaude(q.cmd)) return true;
      }
      return false;
    };
    return { kidsOf, subtree, underClaude };
  };

  /**
   * pids de l'unit d'un lot rangés par voie : le sous-arbre de chaque `claude --print` (voie de
   * l'étape dont le journal est son fd 1) et celui de chaque `fin-mecanique.sh` (voie de l'étape
   * dont il écrit les journaux, `<LOGS>/<PREFIX>-<étape>-meca`, sinon la file FIN de son dépôt).
   */
  const lanePids = (lot: LotInfo, pids: number[]): Map<string, number[]> => {
    const { subtree, underClaude } = unitTree(pids);
    const names = new Set([...lot.lanes.keys(), ...(lot.finFiles ?? []).map((r) => `FIN-${r}`)]);
    const out = new Map<string, number[]>();
    const taken = new Set<number>();
    const add = (lane: string, root: number) => out.set(lane, [...(out.get(lane) ?? []), ...subtree(root, taken)]);
    for (const pid of pids) {
      const p = procs.get(pid);
      if (!p) continue;
      const meca = mecaArgs(p.cmd);
      if (meca && !underClaude(pid)) {
        const step = stepOfMecaDir(meca.dir, lot.prefix);
        const fin = names.has(`FIN-${meca.repo}`) ? `FIN-${meca.repo}` : 'FIN';
        add((step && laneOfStep(step, lot.steps, names)) || fin, pid);
        continue;
      }
      if (!isClaude(p.cmd) || !/--print/.test(p.cmd) || underClaude(pid)) continue;
      let lane: string | null = null;
      const log = fdOut(pid);
      const step = log ? stepOfLog(log, lot.prefix) : null;
      if (step) lane = laneOfStep(step, lot.steps, names);
      if (!lane) {
        // pas de droit de lecture sur fd/1 : repli sur le répertoire de travail (worktree -vB, -vC)
        try {
          lane = fs.readlinkSync(`/proc/${pid}/cwd`).match(/-v([BC])$/)?.[1] ?? 'A';
        } catch {
          continue;
        }
      }
      add(lane, pid);
    }
    return out;
  };

  /**
   * Lots mobiles vivants, par job : relevés avant la boucle des agents, car l'unit d'une passe peut y passer
   * avant celle de son lot. `mobileClaimed` : units de passe portées par une voie, donc sans nœud à part.
   */
  const mobileLots = new Map<string, LotInfo>();
  const mobileClaimed = new Set<string>();
  const scanMobileLots = (): void => {
    const all: MobilePass[] = [];
    for (const p of procs.values()) {
      const log = p.cmd.includes('mobile-passe') ? mobilePassLog(p.cmd) : null;
      if (log) all.push({ unit: launcherOf(p.pid).unit, root: p.pid, log, pids: [] });
    }
    const tasks = ctx.agents.flatMap((a) => a.sessions.flatMap((s) => s.tasks)).filter((t) => t.state === 'running' && t.id.startsWith('systemd:'));
    const unitPids = new Map<string, number[]>([
      ...(ctx.workUnits ?? []).map((u) => [u.unit, u.pids] as const),
      ...tasks.map((t) => [t.id.slice('systemd:'.length), t.pids ?? []] as const),
    ]);
    for (const x of all) {
      const pids = x.unit ? unitPids.get(x.unit) : undefined;
      x.pids = pids?.includes(x.root) ? pids : freeSubtree(x.root, undefined, true);
      if (!x.pids.length) x.pids = [x.root];
    }
    for (const t of tasks) {
      // le lanceur se ré-exécute sous le nom `run-lot.sh(mobile)`, ses voies sont des sous-shells du même nom
      const own = (t.pids ?? []).map((pid) => procs.get(pid)).filter((p): p is RawProc => !!p && !!mobileLotArgs(p.cmd));
      const named = own.filter((p) => p.cmd.startsWith('run-lot.sh(mobile) '));
      const shells = named.length ? named : own;
      const main = shells.find((p) => !shells.some((q) => q.pid === p.ppid));
      const args = main && mobileLotArgs(main.cmd);
      if (!main || !args) continue;
      let dir = path.resolve(metaOf(main.pid).cwd ?? '/', args.dir);
      try {
        dir = fs.realpathSync(dir);
      } catch {
        /* dossier disparu : la lecture rendra null */
      }
      const lot = readMobileLot(dir, args.mode, main.startedAt, all);
      if (!lot) continue;
      // une voie peut s'arrêter sans rien écrire à son nom (« ABANDON : aucun créneau… ») : quand il ne reste
      // aucun sous-shell sans passe, les voies encore en attente sont arrêtées
      const busy = (pid: number) => [...procs.values()].some((p) => p.ppid === pid && (/ --unit \S+-p-/.test(p.cmd) || mecaArgs(p.cmd)));
      const idle = shells.filter((p) => p.ppid === main.pid && !busy(p.pid));
      if (!idle.length && now - main.startedAt > 120_000) {
        for (const x of lot.mobile!.lanes.values()) if (x.wait && !x.stopped) Object.assign(x, { stopped: true, waiting: false, wait: null });
      }
      mobileLots.set(t.id, lot);
      for (const x of lot.mobile!.passes) if (x.unit) mobileClaimed.add(`systemd:${x.unit}`);
    }
  };

  /** pids d'un lot mobile par voie : l'unit de chaque passe et le `systemd-run --wait` qui l'attend, chaque partie mécanique */
  const mobileLanePids = (lot: LotInfo, pids: number[]): Map<string, number[]> => {
    const { subtree } = unitTree(pids);
    const taken = new Set<number>();
    const out = new Map<string, number[]>();
    const add = (lane: string | undefined, list: number[]) => lane && out.set(lane, [...(out.get(lane) ?? []), ...list]);
    const laneOf = (step: string | null) => (step ? lot.steps.get(baseStep(step, lot.steps))?.phase : undefined);
    for (const x of lot.mobile?.passes ?? []) {
      const lane = laneOf(stepOfLog(x.log, lot.prefix));
      add(lane, x.pids);
      const name = x.unit?.replace(/\.service$/, '');
      const client = name && pids.find((pid) => procs.get(pid)?.cmd.includes(` --unit ${name} `));
      if (client) add(lane, subtree(client, taken));
    }
    for (const pid of pids) {
      const meca = mecaArgs(procs.get(pid)?.cmd ?? '');
      if (meca) add(laneOf(mobileMecaStep(meca.dir, lot.prefix)), subtree(pid, taken));
    }
    return out;
  };

  /** Sous-titre d'une voie mobile sans passe en cours : ce qu'elle attend, ou sa pause. */
  const mobileWaitSub = (x: MobileLane | undefined): Msg | null => {
    const step = x?.step ?? '?';
    if (x?.quota) return { k: 'graph.lane.quota', p: { step } };
    if (!x?.wait || x.stopped) return null;
    if (x.wait.kind === 'memory') return { k: 'graph.lane.waitMemory', p: { step, free: x.wait.free, min: x.wait.min } };
    if (x.wait.kind === 'step') return { k: 'graph.lane.waitStep', p: { step, after: x.wait.after } };
    return { k: x.wait.kind === 'locks' ? 'graph.lane.waitLocks' : 'graph.lane.waitSlot', p: { step } };
  };

  const laneNodes = (lot: LotInfo, pidsByPhase: Map<string, number[]>, t: TaskNode, parentId: string): void => {
    const unitUp = t.state === 'running';
    // CI GitHub : branches du lot (dépôt d'`etapes.txt` résolu par `lot.conf`, sinon par les runners) et PR de l'étape CI
    for (const st of lot.steps.values()) {
      const dir = lot.repoDirs.get(st.repo) ?? ciRunners.find((r) => r.repo && shortRepo(r.repo) === st.repo)?.repo ?? null;
      if (!dir || !st.branch || st.branch === '-') continue;
      const repo = ghRepoOf(dir, ciRunners, ciOwner);
      ghAddRepo(repo);
      if (!ghTargets.branches.some((b) => b.repo === repo && b.branch === st.branch)) ghTargets.branches.push({ repo, branch: st.branch });
      ghBranchParent.set(`${repo}:${st.branch}`, parentId);
    }
    for (const p of lot.ci?.prs ?? []) {
      const repo = ghRepoOf(p.dir, ciRunners, ciOwner);
      ghAddRepo(repo);
      ghTargets.prs.push({ repo, n: p.n });
    }
    const phases = [...new Set([...lot.lanes.keys(), ...pidsByPhase.keys()])].sort();
    // étape CI : chaque PR sous la file FIN de son dépôt (`FIN-back`), sinon sous la première voie FIN
    const finLanes = phases.filter(isFinLane);
    const ciPrsOf = new Map<string, CiStep['prs']>();
    if (lot.ci) {
      for (const p of lot.ci.prs) {
        const l = ciLaneOf(p.dir, finLanes);
        if (l) ciPrsOf.set(l, [...(ciPrsOf.get(l) ?? []), p]);
      }
    }
    for (const ph of phases) {
      const info: LaneInfo | undefined = lot.lanes.get(ph);
      const mob = lot.mobile?.lanes.get(ph);
      const lp = pidsByPhase.get(ph) ?? [];
      const list = procsOf(lp);
      const live = lp.length > 0;
      const stepName = info?.step ? baseStep(info.step, lot.steps) : null;
      const st = stepName ? lot.steps.get(stepName) : undefined;
      const running = !info?.finished && !info?.stopped;
      const meca = running && info?.mode === 'meca';
      const state: GraphNode['state'] = live
        ? 'running'
        : info?.finished
          ? info.failed
            ? 'failed'
            : 'done'
          : info?.stopped
            ? mob?.quota
              ? 'idle'
              : 'failed'
            : unitUp
              ? 'running'
              : 'idle';
      const facts: GraphNode['facts'] = [];
      const card = st && st.card !== '-' ? st.card : null;
      if (info?.step) facts.push({ k: 'graph.f.step', v: info.step });
      if (st) facts.push({ k: 'graph.f.repo', v: st.repo }, { k: 'graph.f.branch', v: st.branch });
      if (card) facts.push({ k: 'graph.f.card', v: card });
      if (st?.trello) facts.push({ k: 'graph.f.trello', v: `https://trello.com/c/${st.trello}` });
      if (info) facts.push({ k: 'graph.f.stepsDone', v: mob?.total != null ? `${info.okCount}/${mob.total}` : String(info.okCount) });
      if (info?.slot !== null && info?.slot !== undefined && running) facts.push({ k: 'graph.f.slot', v: String(info.slot) });
      if (info?.mode === 'meca') {
        if (info.mecaPass !== null) facts.push({ k: 'graph.f.mecaPass', v: `${info.mecaPass}${info.mecaLight ? ' (allégé)' : ''}` });
        if (info.mecaDir) facts.push({ k: 'graph.f.mecaLogs', v: info.mecaDir });
      } else if (info?.step && !mob?.wait) {
        facts.push({ k: 'graph.f.log', v: info.log ?? path.join(lot.logs, `${lot.prefix}-${info.step}.log`) });
      }
      if (info?.red?.report) facts.push({ k: 'graph.f.mecaReport', v: info.red.report });
      const claude = list.find((p) => isClaude(p.cmd));
      for (const x of lot.mobile?.passes ?? []) if (x.unit && lp.includes(x.root)) facts.push({ k: 'graph.f.unit', v: x.unit });
      const what = st
        ? `${info?.step} — ${st.repo} · ${st.branch}${st.card !== '-' ? ` · carte ${st.card}` : ''}`
        : (info?.last ?? '');
      // sous-titre de l'étape en cours : partie mécanique, attente de l'autre file, passe de correction
      const stepSub: Msg | null =
        running && info?.mecaWait && info.step
          ? { k: 'graph.lane.mecaWait', p: { step: info.step } }
          : meca && info?.step
            ? { k: info.mecaLight ? 'graph.lane.mecaLight' : 'graph.lane.meca', p: { step: info.step, pass: info.mecaPass ?? '?' } }
            : running && info?.mode === 'claude' && info.correction !== null && stepName
              ? { k: 'graph.lane.correction', p: { step: stepName, n: info.correction } }
              : null;
      // étape CI : la voie FIN qui porte des PR reste en cours tant que le lanceur attend leurs verdicts
      const ciPrs = ciPrsOf.get(ph);
      const ciHere = lot.ci && (ciPrs?.length || (lot.ci.noPr && ph === finLanes[0]));
      const ciStep = ciHere && lot.ci ? { ...lot.ci, prs: ciPrs ?? [] } : null;
      const ci = isFinLane(ph) && info?.finished && !live && ciStep ? ciLaneView(ciStep) : null;
      const note: Msg | null = info?.failed
        ? `échecs :${info.failed}`
        : (ci?.note ??
          (running && info?.red
            ? { k: 'graph.lane.mecaRed', p: { step: info.red.step, pass: info.red.pass ?? '?', verdict: info.red.verdict } }
            : (running || mob) && info?.error
              ? info.error
              : null));
      const laneId = push({
        id: `l:${t.id}:${ph}`,
        parent: parentId,
        role: 'subagent',
        kind: 'lane',
        // la carte n'est dans le titre que pour une passe en cours : une voie finie ou en attente
        // porte encore l'étape précédente, la montrer en titre ferait croire qu'elle y travaille
        label: live && card && !meca ? { k: 'graph.laneCard', p: { ph, card } } : { k: 'graph.lane', p: { ph } },
        sub: ci
          ? ci.sub
          : info?.finished && !live
            ? { k: 'graph.lane.done' }
            : ((live ? null : mobileWaitSub(mob)) ?? stepSub ?? (info?.waiting && !live ? { k: 'graph.lane.waiting' } : what || null)),
        state: ci ? ci.state : state,
        startedAt: info?.firstTs ?? claude?.startedAt ?? list[0]?.startedAt ?? null,
        endedAt: live ? null : ci ? ci.endedAt : (info?.endTs ?? null),
        // le lanceur mobile passe le modèle sur la ligne de commande, `run-lot.sh` non
        model: mob && claude ? modelOfCmd(claude.cmd) : null,
        effort: claude ? 'default' : null,
        effortSrc: claude ? 'default' : undefined,
        activity: what ? { type: 'job', text: REDACT ? null : what } : NONE,
        usage: live ? jobTokens(lp, procs, now) : null,
        turnUsage: null,
        res: live ? resOf(list) : ZERO_RES,
        procs: list,
        facts,
        note,
        // un rouge de la partie mécanique n'est pas un échec de voie tant que la phase n'a pas fini en échec
        noteIsError: !!info?.failed || ci?.state === 'failed' || (!!mob && !!info?.stopped && !mob.quota),
      });
      if (ci && ciStep) ciPrNodes(ciStep, laneId);
    }
  };

  /** Un nœud par PR du lot sous sa voie FIN, avec le job du runner qui la teste quand il tourne. */
  const ciPrNodes = (step: CiStep, laneId: string): void => {
    for (const p of step.prs) {
      const v = ciPrView(p, step, ciRunners, now, ciOwner);
      const runner = v.attached ? ciRunners.find((r) => r.name === v.attached) : undefined;
      const list = runner ? procsOf(runner.jobPids) : [];
      const facts: GraphNode['facts'] = [...v.facts];
      if (runner) facts.push(...ciMemFacts(runner.mem));
      // sans fiche de runner local (jobs sur une autre machine) : ce que GitHub dit du run de la PR
      const since = (p.ts ?? step.startTs ?? 0) - CI_GH_SLACK_MS;
      const ghRun = ghRunOfPr(v.repo, v.n, since);
      if (v.state === 'running' && !v.job && ghRun) {
        const rv = ghRunView(ghRun);
        v.sub = rv.sub;
        if (rv.runners.length) facts.push({ k: 'graph.f.runners', v: rv.runners.join(', ') });
      }
      const id = push({
        id: `ci:${laneId}:${v.short}:${v.n}`,
        parent: laneId,
        role: 'job',
        kind: 'ci',
        label: { k: 'graph.ci.pr', p: { repo: v.short, n: v.n } },
        sub: v.sub,
        state: v.state,
        startedAt: v.startedAt,
        endedAt: v.endedAt,
        model: null,
        effort: null,
        activity: v.job ? { type: 'job', text: REDACT ? null : `${v.job.repo} · ${v.job.job} · ${v.job.headRef || v.job.ref}` } : NONE,
        usage: null,
        turnUsage: null,
        res: resOf(list),
        procs: list,
        facts,
        note: v.note,
        noteIsError: v.noteIsError,
      });
      if (runner) ciAttached.set(runner.name, id);
      ghPrParent.set(`${v.repo}#${v.n}`, { id, since });
    }
  };

  /** nœud d'un lot (PR de l'étape CI, sinon branche du lot) qui revendique ce run, sinon `null` */
  const ghLotParent = (run: GhRun): string | null => {
    const prParent = run.prs.map((n) => ghPrParent.get(`${run.repo}#${n}`)).find((x) => x && (run.createdAt ?? 0) >= x.since);
    return prParent?.id ?? ghBranchParent.get(`${run.repo}:${run.branch}`) ?? null;
  };
  /** nœud stable « CI GitHub · <dépôt> » sous la gateway : parent des runs qu'aucun lot ne revendique */
  const ghRepoId = (repo: string) => `ci:ghrepo:${repo}`;

  const ghRunNode = (run: GhRun): void => {
    const rv = ghRunView(run);
    // le rattachement ne conditionne jamais l'existence du nœud : sans lot, le nœud du dépôt
    const parent = ghLotParent(run) ?? ghRepoId(run.repo);
    const short = shortRepo(run.repo);
    const target = run.prs.length ? run.prs.map((n) => `#${n}`).join(' ') : run.branch || '?';
    const facts: GraphNode['facts'] = [
      { k: 'graph.f.repo', v: `https://github.com/${run.repo}` },
      { k: 'graph.f.workflow', v: run.workflow },
      { k: 'graph.f.event', v: run.event },
      { k: 'graph.f.branch', v: run.branch },
    ];
    if (run.sha) facts.push({ k: 'graph.f.sha', v: run.sha.slice(0, 10) });
    if (run.attempt > 1) facts.push({ k: 'graph.f.attempt', v: String(run.attempt) });
    if (rv.runners.length) facts.push({ k: 'graph.f.runners', v: rv.runners.join(', ') });
    if (rv.red.length) facts.push({ k: 'graph.f.redJobs', v: rv.red.join(', ') });
    if (rv.skipped.length) facts.push({ k: 'graph.f.skippedJobs', v: rv.skipped.join(', ') });
    if (run.url) facts.push({ k: 'graph.f.runUrl', v: run.url });
    for (const n of run.prs) {
      const base = `https://github.com/${run.repo}/pull/${n}`;
      facts.push({ k: 'graph.f.prUrl', v: base }, { k: 'graph.f.checksUrl', v: `${base}/checks` });
    }
    if (ghSnap.fetchedAt) facts.push({ k: 'graph.f.ghFetched', v: String(ghSnap.fetchedAt), fmt: 'clock' });
    const running = rv.state === 'running';
    const ends = (run.jobs ?? []).map((j) => j.endedAt ?? 0);
    const runId = push({
      id: `ci:gh:${run.repo}:${run.id}`,
      parent,
      role: 'job',
      kind: 'ci',
      label: { k: 'graph.gh.run', p: { repo: short, wf: run.workflow, target } },
      sub: rv.sub,
      state: rv.state,
      startedAt: run.createdAt,
      endedAt: running ? null : ends.length ? Math.max(...ends) || run.updatedAt : run.updatedAt,
      model: null,
      effort: null,
      activity: REDACT ? NONE : { type: 'job', text: `${run.repo} · ${run.workflow} · ${run.branch}` },
      usage: null,
      turnUsage: null,
      res: ZERO_RES,
      procs: [],
      facts,
      note: rv.red.length ? { k: 'graph.gh.run.red', p: { c: run.conclusion ?? '?', red: rv.red.join(', ') } } : null,
      noteIsError: rv.state === 'failed',
    });
    for (const j of rv.shown) {
      const jv = ghJobView(j);
      const jf: GraphNode['facts'] = [{ k: 'graph.f.runner', v: j.runner ?? '—' }, { k: 'graph.f.ghState', v: j.conclusion ?? j.status }];
      if (j.startedAt) jf.push({ k: 'graph.f.jobStarted', v: String(j.startedAt), fmt: 'clock' });
      if (j.startedAt) {
        const until = j.endedAt ?? (jv.state === 'running' ? now : null);
        if (until) jf.push({ k: 'graph.f.ranFor', v: String(Math.max(0, until - j.startedAt)), fmt: 'dur' });
      }
      if (j.endedAt) jf.push({ k: 'graph.f.jobEnded', v: String(j.endedAt), fmt: 'clock' });
      if (j.url) jf.push({ k: 'graph.f.jobUrl', v: j.url });
      push({
        id: `${runId}:${j.id}`,
        parent: runId,
        role: 'job',
        kind: 'ci',
        label: j.runner ? { k: 'graph.gh.job', p: { job: j.name, runner: j.runner } } : j.name,
        sub: jv.sub,
        state: jv.state,
        startedAt: j.startedAt,
        endedAt: j.endedAt,
        model: null,
        effort: null,
        activity: NONE,
        usage: null,
        turnUsage: null,
        res: ZERO_RES,
        procs: [],
        facts: jf,
        note: null,
        noteIsError: jv.state === 'failed',
      });
    }
  };

  /**
   * Un nœud par runner vivant. Son socle y reste toujours ; le job n'y figure que s'il n'est
   * rattaché à aucune PR de lot (PR ouverte à la main, job refusé pendant les phases d'un lot).
   */
  const runnerNode = (r: CiRunner): void => {
    const list = procsOf(r.pids.filter((pid) => !placed.has(pid)));
    const cur = r.state;
    const js = cur ? ciJobSub(cur, r.workerAlive) : null;
    const lotPr = ciAttached.has(r.name);
    const sub: Msg =
      lotPr && cur
        ? { k: 'graph.ci.runnerLot', p: { job: cur.job, repo: shortRepo(cur.repo), n: cur.pr ?? '?' } }
        : js?.live
          ? js.sub
          : r.workerAlive
            ? { k: 'graph.ci.runnerBusy' }
            : { k: 'graph.ci.runnerFree' };
    const last = r.last;
    const facts: GraphNode['facts'] = [
      { k: 'graph.f.unit', v: r.unit },
      { k: 'graph.f.runner', v: r.name },
    ];
    if (r.repo) facts.push({ k: 'graph.f.repo', v: `https://github.com/${r.repo}` });
    if (r.dir) facts.push({ k: 'graph.f.workspace', v: r.dir });
    facts.push(...ciMemFacts(r.mem));
    if (last) {
      const target = last.pr !== null ? `PR #${last.pr}` : last.headRef || last.ref;
      facts.push(
        { k: js?.live ? 'graph.f.ciCurrent' : 'graph.f.ciLast', v: `${last.job} · ${target}` },
        // l'état brut du fichier (`en_cours`…) est traduit par le panneau
        { k: 'graph.f.ciState', v: last.state, fmt: 'ciState' },
      );
      facts.push(...ciJobFacts(last, now), ...ciLinks(last.repo, last.pr, last, last.runId));
    }
    const root = list.find((p) => !list.some((q) => q.pid === p.ppid));
    push({
      id: `ci:runner:${r.unit}`,
      parent: 'gw',
      role: 'infra',
      kind: 'runner',
      label: { k: 'graph.ci.runner', p: { name: r.name } },
      sub,
      // un runner qui exécute un job (le sien ou celui d'une PR de lot) est en cours, au repos sinon
      state: r.workerAlive ? 'running' : 'idle',
      startedAt: js?.live ? (cur?.startedAt ?? cur?.queuedAt ?? r.startedAt) : r.startedAt,
      endedAt: null,
      model: null,
      effort: null,
      activity:
        cur && r.workerAlive
          ? { type: 'job', text: REDACT ? null : `${cur.repo}${cur.pr !== null ? ` #${cur.pr}` : ''} · ${cur.job} · ${cur.headRef || cur.ref}` }
          : root
            ? { type: 'command', text: REDACT ? null : root.cmd }
            : NONE,
      usage: null,
      turnUsage: null,
      res: resOf(list),
      procs: list,
      facts,
      note: js?.interrupted ? { k: 'graph.ci.job.interruptedNote', p: { job: cur!.job, runner: r.name } } : null,
      noteIsError: !!js?.interrupted,
    });
  };

  /**
   * Unit `run-reel.sh <dossier> [<preuves>]` : son journal de chaîne (`REEL_LOGS` du lanceur,
   * sinon `<dossier>/logs`, sinon le répertoire du journal d'une passe), et les process de
   * chaque passe — le sous-shell lancé par le lanceur, dont le fd 1 est le journal de la passe,
   * ou à défaut le `claude --print` qui écrit dans ce journal, avec leur sous-arbre.
   */
  const reelOf = (t: TaskNode, pids: number[]): { src: ReelSrc; run: ReelRun | null; passPids: Map<string, number[]> } | null => {
    const passPids = new Map<string, number[]>();
    const isReel = (pid: number) => !!reelArgs(procs.get(pid)?.cmd ?? '');
    const main = pids.find((pid) => isReel(pid) && !isReel(procs.get(pid)?.ppid ?? -1));
    let src = reelSrcByUnit.get(t.id) ?? null;
    if (main !== undefined) {
      const args = reelArgs(procs.get(main)!.cmd)!;
      let cwd = '/';
      try {
        cwd = fs.readlinkSync(`/proc/${main}/cwd`);
      } catch {
        /* repli : chemin tel qu'écrit */
      }
      const dir = path.resolve(cwd, args.dir);
      const kids = pids.filter((pid) => procs.get(pid)?.ppid === main);
      const kidLogs = kids.map((pid) => fdOut(pid)).filter((f): f is string => !!f && f.endsWith('.log'));
      const env = envOf(main, 'REEL_LOGS');
      const candidates = [env && path.resolve(cwd, env), path.join(dir, 'logs'), kidLogs[0] && path.dirname(kidLogs[0])].filter(
        (d): d is string => !!d,
      );
      const logs = candidates.find((d) => fs.existsSync(path.join(d, 'reel-chain.log'))) ?? candidates[0];
      src = { chain: path.join(logs, 'reel-chain.log'), dir, proofs: args.proofs ? path.resolve(cwd, args.proofs) : null };
      reelSrcByUnit.delete(t.id);
      reelSrcByUnit.set(t.id, src);
      if (reelSrcByUnit.size > REEL_UNITS_MAX) reelSrcByUnit.delete(reelSrcByUnit.keys().next().value as string);
    }
    if (!src) return null;
    let run = readReel(src.chain);
    // journal d'un lancement précédent : celui-ci n'a encore rien écrit
    const t0 = t.startedAt ?? t.createdAt;
    if (run && t0 && run.startTs !== null && run.startTs < t0 - 60_000) run = null;
    if (run && pids.length) {
      const { subtree, underClaude } = unitTree(pids);
      const taken = new Set<number>();
      const byLog = new Map(run.passes.filter((p) => p.log).map((p) => [p.log!, p.md]));
      const add = (md: string, root: number) => passPids.set(md, [...(passPids.get(md) ?? []), ...subtree(root, taken)]);
      for (const pid of pids.filter((q) => procs.get(q)?.ppid === main)) {
        const md = byLog.get(fdOut(pid) ?? '');
        if (md) add(md, pid);
      }
      for (const pid of pids) {
        const p = procs.get(pid);
        if (!p || taken.has(pid) || !isClaude(p.cmd) || !/--print/.test(p.cmd) || underClaude(pid)) continue;
        const md = byLog.get(fdOut(pid) ?? '');
        if (md) add(md, pid);
      }
    }
    return { src, run, passPids };
  };

  const reelNodes = (reel: { run: ReelRun | null; passPids: Map<string, number[]> }, t: TaskNode, parentId: string): void => {
    const unitUp = t.state === 'running';
    for (const p of reel.run?.passes ?? []) {
      const lp = reel.passPids.get(p.md) ?? [];
      const list = procsOf(lp);
      const live = lp.length > 0;
      // passe « lancée » sans fin écrite alors que le lanceur est mort : interrompue
      const state: GraphNode['state'] = live ? 'running' : p.state === 'done' ? 'done' : p.state === 'failed' ? 'failed' : unitUp ? 'running' : 'killed';
      const claude = list.find((q) => isClaude(q.cmd));
      const facts: GraphNode['facts'] = [{ k: 'graph.f.reelStep', v: p.md }];
      if (p.log) facts.push({ k: 'graph.f.passLog', v: p.log });
      if (p.section) facts.push({ k: 'graph.f.section', v: p.section });
      push({
        id: `l:${t.id}:reel:${p.name || 'REEL'}`,
        parent: parentId,
        role: 'subagent',
        kind: 'lane',
        label: p.name ? { k: 'graph.reel.pass', p: { name: p.name } } : 'REEL',
        sub:
          state === 'running'
            ? { k: 'graph.reel.running' }
            : state === 'done'
              ? { k: 'graph.reel.ok' }
              : state === 'killed'
                ? { k: 'graph.reel.killed' }
                : { k: 'graph.reel.failed' },
        state,
        startedAt: p.startTs ?? claude?.startedAt ?? null,
        endedAt: live ? null : p.endTs,
        model: claude ? modelOfCmd(claude.cmd) : null,
        effort: claude ? (effortOfCmd(claude.cmd) ?? 'default') : null,
        effortSrc: claude && !effortOfCmd(claude.cmd) ? 'default' : undefined,
        activity: { type: 'job', text: REDACT ? null : p.md },
        usage: live ? jobTokens(lp, procs, now) : null,
        turnUsage: null,
        res: live ? resOf(list) : ZERO_RES,
        procs: list,
        facts,
        note: p.reason,
        noteIsError: state === 'failed' || state === 'killed',
      });
    }
  };

  const jobNode = (t: TaskNode, agent: AgentNode): void => {
    const sysd = t.id.startsWith('systemd:');
    const det = t.id.startsWith('detached:');
    const kind: GraphKind = sysd ? 'systemd' : det ? 'detached' : 'cron';
    const live = t.state === 'running';
    const list0 = procsOf(t.pids ?? []);
    const lot = sysd ? (mobileLots.get(t.id) ?? lotOfProcs(list0)) : null;
    const lanes = lot ? (lot.mobile ? mobileLanePids : lanePids)(lot, t.pids ?? []) : null;
    const reel = sysd && !lot ? reelOf(t, t.pids ?? []) : null;
    const laneSet = new Set([...(lanes?.values() ?? []), ...(reel?.passPids.values() ?? [])].flat());
    let list = laneSet.size ? list0.filter((p) => !laneSet.has(p.pid)) : list0;
    // agents CLI racines restés dans le job (hors voies de lot) : un seul → le job est enrichi de son
    // prompt ; plusieurs (script de chaîne lancé à la main, reprise sans `run-lot.sh`) → un nœud par agent
    const roots = live ? list.filter((p) => cliRoots.has(p.pid)).map((p) => p.pid) : [];
    const rootPids = new Map<number, number[]>();
    if (roots.length > 1) {
      const within = new Set(list.map((p) => p.pid));
      for (const r of roots) rootPids.set(r, freeSubtree(r, within, true));
      const moved = new Set([...rootPids.values()].flat());
      list = list.filter((p) => !moved.has(p.pid));
    }
    const claude = list.find((p) => isClaude(p.cmd)) ?? (roots.length ? list0.find((p) => p.pid === roots[0]) : undefined);
    const facts: GraphNode['facts'] = [];
    if (sysd) facts.push({ k: 'graph.f.unit', v: t.id.slice('systemd:'.length) });
    if (det) facts.push({ k: 'graph.f.pid', v: t.id.slice('detached:'.length) });
    if (t.kind === 'cron') facts.push({ k: 'graph.f.schedule', v: '' });
    let sub: Msg | null = t.runtime;
    if (roots.length === 1) {
      const ti = cliTitle(roots[0]);
      const cwd = metaOf(roots[0]).cwd;
      if (ti.prompt) {
        sub = { k: 'graph.cli.jobSub', p: { cli: ti.name, what: promptHead(ti.prompt) } };
        facts.push({ k: 'graph.f.prompt', v: promptHead(ti.prompt, 240) });
      } else if (cwd) {
        sub = { k: 'graph.cli.jobSub', p: { cli: ti.name, what: cwdLabel(cwd, homeDir) } };
      }
      if (cwd) facts.push({ k: 'graph.f.cwd', v: cwd });
    }
    let note: Msg | null = t.error ?? t.summary;
    let noteIsError = !!t.error;
    if (reel) {
      const run = reel.run;
      facts.push({ k: 'graph.f.chainLog', v: reel.src.chain });
      const proofs = run?.proofs ?? reel.src.proofs;
      if (proofs) facts.push({ k: 'graph.f.proofs', v: proofs });
      if (run?.end) facts.push({ k: 'graph.f.rc', v: String(run.end.rc) });
      if (run?.abort) {
        note = { k: 'graph.reel.abort', p: { msg: run.abort } };
        noteIsError = true;
      } else if (run?.end) {
        note = { k: 'graph.reel.end', p: { rc: run.end.rc, ok: run.passes.filter((p) => p.state === 'done').length, n: run.passes.length } };
        noteIsError = run.end.rc !== 0;
      } else if (run && live) {
        note = { k: 'graph.reel.progress', p: { ok: run.passes.filter((p) => p.state !== 'running').length, n: run.passes.length } };
      }
    }
    const jobId = push({
      id: `j:${t.id}`,
      parent: `a:${agent.id}`,
      role: 'job',
      kind,
      label: t.title,
      sub,
      state: t.state,
      startedAt: t.startedAt ?? t.createdAt,
      endedAt: t.endedAt,
      model: claude ? modelOfCmd(claude.cmd) : null,
      effort: claude ? (effortOfCmd(claude.cmd) ?? 'default') : null,
      effortSrc: claude && !effortOfCmd(claude.cmd) ? 'default' : undefined,
      activity: activityOfTask(t, kind === 'cron' ? 'job' : 'command'),
      // les passes d'un lot mobile sont hors de l'unit du lot : leurs jetons comptent quand même dans le job
      usage: live ? jobTokens([...(t.pids ?? []), ...(lot?.mobile?.passes ?? []).flatMap((x) => x.pids)], procs, now) : null,
      turnUsage: null,
      res: live ? resOf(list) : ZERO_RES,
      procs: list,
      facts: facts.filter((f) => f.v !== ''),
      note,
      noteIsError,
    });
    if (lot) laneNodes(lot, lanes ?? new Map(), t, `j:${t.id}`);
    if (reel) reelNodes(reel, t, `j:${t.id}`);
    const unitName = sysd ? t.id.slice('systemd:'.length).replace(/\.service$/, '') : null;
    for (const [r, pids] of rootPids) cliNode(r, jobId, pids, { launcher: unitName ?? launcherOf(r).label });
  };

  const sessionNode = (s: SessionNode, agent: AgentNode, parentId: string): void => {
    const rt = runtimeByKey.get(s.key);
    const list = procsOf(s.pids);
    const isSub = s.kind === 'subagent';
    const failNote = s.tasks.find((t) => t.error)?.error ?? null;
    const facts: GraphNode['facts'] = [{ k: 'graph.f.session', v: s.key }];
    if (s.channel) facts.push({ k: 'graph.f.channel', v: s.channel });
    if (s.turns) facts.push({ k: 'graph.f.turns', v: String(s.turns) });
    if (rt) facts.push({ k: 'graph.f.pid', v: String(rt.pid) });
    const runningTask = s.tasks.find((t) => t.state === 'running');
    const id = push({
      id: `s:${s.key}`,
      parent: parentId,
      role: isSub ? 'subagent' : 'agent',
      kind: isSub ? 'subagent' : 'session',
      label: s.title,
      sub: s.subtitle,
      state: s.state,
      startedAt: rt?.startedAt ?? s.startedAt,
      endedAt: null,
      model: rt?.model ?? s.model ?? agent.model,
      effort: rt?.effort ?? null,
      activity: s.prompt
        ? { type: 'prompt', text: s.prompt }
        : runningTask
          ? { type: 'prompt', text: runningTask.detail }
          : NONE,
      // le process vivant porte l'uuid CLI sur sa ligne de commande : lien direct vers le
      // transcript, là où la base OpenClaw ne l'écrit qu'à la fin du tour
      usage: (rt?.cliSessionId ? readSessionTokens(rt.cliSessionId) : null) ?? s.usage,
      turnUsage: turnUsageOf(s),
      res: s.res,
      procs: list,
      facts,
      note: failNote,
      noteIsError: !!failNote,
    });
    for (const c of s.children) sessionNode(c, agent, id);
  };

  const looseByAgent = new Map<string, GraphRuntime[]>();
  for (const r of ctx.runtimes) {
    if (r.sessionKey || !r.agentId) continue;
    const arr = looseByAgent.get(r.agentId) ?? [];
    arr.push(r);
    looseByAgent.set(r.agentId, arr);
  }

  scanMobileLots();
  for (const a of ctx.agents) {
    const agentId = `a:${a.id}`;
    const live = ctx.runtimes.filter((r) => r.agentId === a.id);
    const loose = looseByAgent.get(a.id) ?? [];
    const looseCovered = new Set(loose.flatMap((r) => r.pids));
    // process de l'agent que ni une session ni un run non identifié ne porte
    const rest = (ctx.looseByAgent.get(a.id) ?? []).filter((pid) => !looseCovered.has(pid));
    const list = procsOf(rest);
    push({
      id: agentId,
      parent: 'gw',
      role: 'agent',
      kind: 'agent',
      label: a.name,
      sub: a.model,
      state: a.state,
      startedAt: live.reduce<number | null>(
        (m, r) => (r.startedAt !== null && (m === null || r.startedAt < m) ? r.startedAt : m),
        null,
      ),
      endedAt: null,
      model: a.model,
      effort: live.length && live.every((r) => r.effort === live[0].effort) ? live[0].effort : null,
      activity: NONE,
      usage: a.usage,
      turnUsage: null,
      res: a.res,
      procs: list,
      facts: [
        ...(a.workspace ? [{ k: 'graph.f.workspace', v: a.workspace }] : []),
        { k: 'graph.f.agentId', v: a.id },
      ],
      note: null,
    });

    for (const r of loose) {
      const list2 = procsOf(r.pids);
      push({
        id: `r:${r.pid}`,
        parent: agentId,
        role: 'agent',
        kind: 'session',
        label: { k: 'graph.looseRun' },
        sub: { k: 'graph.looseRunSub' },
        state: 'running',
        startedAt: r.startedAt,
        endedAt: null,
        model: r.model ?? a.model,
        effort: r.effort,
        activity: NONE,
        usage: r.cliSessionId ? readSessionTokens(r.cliSessionId) : null,
        turnUsage: null,
        res: resOf(list2),
        procs: list2,
        facts: [{ k: 'graph.f.pid', v: String(r.pid) }],
        note: null,
      });
    }

    for (const s of a.sessions) {
      if (JOB_PSEUDO.test(s.key)) {
        // les tâches orphelines terminées (des centaines d'échecs et de succès passés) restent
        // dans l'arbre ; le graphe garde les jobs, les crons déclarés et tout ce qui tourne
        for (const t of s.tasks) {
          if (mobileClaimed.has(t.id)) continue; // passe d'un lot mobile : rangée dans sa voie
          if (t.state === 'running' || /^(systemd|detached|cron):/.test(t.id)) jobNode(t, a);
        }
        continue;
      }
      sessionNode(s, a, agentId);
    }
  }

  // --- runners de la CI locale, après les lots : le job d'une PR de lot est déjà rangé sous sa voie FIN
  for (const r of ciRunners) runnerNode(r);

  // --- CI GitHub : un nœud par run (sous la PR de l'étape CI, sinon sous le lot de sa branche, sinon
  // sous le nœud « CI GitHub · <dépôt> » de la gateway) et un par job non sauté, avec le runner qui
  // l'exécute. Aucun process. Les runs montrés ne dépendent d'aucun lot (`pickRuns`).
  const ghFallback = new Map<string, GhRun[]>();
  for (const run of ghSnap.runs) {
    if (ghLotParent(run)) continue;
    ghFallback.set(run.repo, [...(ghFallback.get(run.repo) ?? []), run]);
  }
  for (const repo of [...new Set([...ghSnap.repos, ...ghFallback.keys()])].sort()) {
    const runs = ghFallback.get(repo) ?? [];
    // les runs finis ne sont pas affichés (`ciShown`) : ni compte ni heure de lancement tirés d'eux
    const active = runs.filter(runActive);
    push({
      id: ghRepoId(repo),
      parent: 'gw',
      role: 'infra',
      kind: 'ci',
      label: { k: 'graph.gh.repo', p: { repo: shortRepo(repo) } },
      sub: { k: 'graph.gh.repoSub', p: { n: active.length } },
      state: active.length ? 'running' : 'idle',
      startedAt: active.reduce<number | null>((m, r) => (r.createdAt !== null && (m === null || r.createdAt < m) ? r.createdAt : m), null),
      endedAt: null,
      model: null,
      effort: null,
      activity: NONE,
      usage: null,
      turnUsage: null,
      res: ZERO_RES,
      procs: [],
      facts: [
        { k: 'graph.f.repo', v: `https://github.com/${repo}` },
        ...(ghSnap.fetchedAt ? [{ k: 'graph.f.ghFetched', v: String(ghSnap.fetchedAt), fmt: 'clock' as const }] : []),
      ],
      note: null,
      noteIsError: false,
    });
  }
  for (const run of ghSnap.runs) ghRunNode(run);
  void gh.want(ghTargets, now);

  // --- cycle de lot (`cycle-lot` et son relais systemd) : un nœud par lot sous le relais, et les runs
  // GitHub qu'il attend. Ces attentes n'ont aucun process : sans ces nœuds, un lot en attente de sa CI
  // de release ou de sa mise en production ne laisserait aucune trace dans le graphe. Deux familles, même
  // rendu : le cycle web, puis le cycle mobile (`cycle-mobile`) quand `CYCLE_MOBILE_CYCLES_DIR` est posée ;
  // le relais mobile reste dans la vue complète même sans lot (état « au repos »), pour qu'on voie qu'il est lu.
  const cycleFamilies: { cyc: CycleRead; relayId: string; relayLabel: Msg; relayUnit: string; cmd: RegExp; idleRelay: boolean }[] = [
    { cyc: readCycles(now), relayId: 'cyc:relais', relayLabel: { k: 'graph.cycle.relay' }, relayUnit: RELAY_UNIT, cmd: /cycle-lot|openclaw|(^|\/)gh(\s|$)/, idleRelay: false },
  ];
  const mobileCyc = readMobileCycles(now);
  if (mobileCyc) {
    cycleFamilies.push({
      cyc: mobileCyc,
      relayId: 'cyc:mobile:relais',
      relayLabel: { k: 'graph.cycle.relayMobile' },
      relayUnit: MOBILE_RELAY_UNIT,
      cmd: /cycle-mobile|ci_mobile|ipad_file|openclaw|(^|\/)(gh|git)(\s|$)/,
      idleRelay: true,
    });
  }
  for (const { cyc, relayId: relayNodeId, relayLabel, relayUnit, cmd, idleRelay } of cycleFamilies) {
    if (cyc.relay && (cyc.cycles.length || cyc.relay.noteIsError || idleRelay)) {
      const relayPids: number[] = [];
      for (const p of procs.values()) {
        if (placed.has(p.pid) || !cmd.test(p.cmd)) continue;
        if (unitOfPid(p.pid) === `${relayUnit}.service`) relayPids.push(p.pid);
      }
      const list = procsOf(relayPids);
      const idle = !cyc.cycles.length && !cyc.relay.noteIsError && !list.length;
      const relayId = push({
        id: relayNodeId,
        parent: 'gw',
        role: 'infra',
        kind: 'service',
        label: relayLabel,
        sub: cyc.relay.sub,
        state: idle ? 'idle' : cyc.relay.state,
        startedAt: cyc.relay.last,
        endedAt: null,
        model: null,
        effort: null,
        activity: list.length ? { type: 'command', text: REDACT ? null : list[0].cmd.slice(0, CMD_MAX) } : NONE,
        usage: null,
        turnUsage: null,
        res: resOf(list),
        procs: list,
        facts: cyc.relay.facts,
        note: cyc.relay.note,
        noteIsError: cyc.relay.noteIsError,
      });
      for (const c of cyc.cycles) {
        const lotId = push({
          id: `cyc:${c.version}`,
          parent: relayId,
          role: 'job',
          kind: 'cycle',
          label: c.label,
          sub: c.sub,
          state: c.state,
          startedAt: c.since,
          endedAt: c.state === 'done' || c.state === 'killed' ? c.since : null,
          model: null,
          effort: null,
          activity: c.activity ? { type: 'job', text: c.activity } : NONE,
          usage: null,
          turnUsage: null,
          res: ZERO_RES,
          procs: [],
          facts: c.facts,
          note: c.note,
          noteIsError: c.noteIsError,
          progress: c.progress,
        });
        for (const r of c.runs) {
          push({
            id: `${lotId}:${r.key}`,
            parent: lotId,
            role: 'job',
            kind: 'ci',
            label: r.label,
            sub: r.note || null,
            state: r.state,
            startedAt: r.startedAt,
            endedAt: null,
            model: null,
            effort: null,
            activity: NONE,
            usage: null,
            turnUsage: null,
            res: ZERO_RES,
            procs: [],
            facts: r.facts,
            note: null,
          });
        }
      }
    }
  }

  // --- unités `systemd-run` qu'aucun agent ne revendique (nom libre) : un nœud chacune, avec ses
  // process encore libres. Un agent CLI seul dans l'unité ne fait qu'un nœud avec elle (libellé : son
  // prompt) ; plusieurs → un nœud par agent sous celui de l'unité.
  for (const u of ctx.workUnits ?? []) {
    if (ids.has(`j:systemd:${u.unit}`)) continue;
    const free = u.pids.filter((pid) => procs.has(pid) && !placed.has(pid));
    if (!free.length) continue;
    const freeSet = new Set(free);
    const roots = free.filter((pid) => cliRoots.has(pid));
    const main = free.find((pid) => !freeSet.has(procs.get(pid)?.ppid ?? -1)) ?? free[0];
    const parent = agentOfCwd(metaOf(roots[0] ?? main).cwd) ?? 'gw';
    const name = u.unit.replace(/\.service$/, '');
    if (roots.length === 1) {
      cliNode(roots[0], parent, free, { id: `u:${u.unit}`, launcher: name, startedAt: u.startedAt, unit: u.unit });
      continue;
    }
    const rootPids = new Map(roots.map((r) => [r, freeSubtree(r, freeSet)]));
    const moved = new Set([...rootPids.values()].flat());
    const list = procsOf(free.filter((pid) => !moved.has(pid)));
    const top = list.find((q) => q.pid === main) ?? list[0];
    const unitId = push({
      id: `u:${u.unit}`,
      parent,
      role: 'job',
      kind: 'systemd',
      label: name,
      sub: u.description !== u.unit ? u.description.replace(/^\[systemd-run\]\s*/, '').slice(0, 120) : { k: 'runtime.systemd' },
      state: 'running',
      startedAt: u.startedAt ?? top?.startedAt ?? null,
      endedAt: null,
      model: null,
      effort: null,
      activity: top ? { type: 'command', text: REDACT ? null : top.cmd.slice(0, CMD_MAX) } : NONE,
      usage: null,
      turnUsage: null,
      res: resOf(list),
      procs: list,
      facts: [{ k: 'graph.f.unit', v: u.unit }],
      note: null,
    });
    for (const [r, pids] of rootPids) cliNode(r, unitId, pids, { launcher: name });
  }

  // --- agents CLI racines vivants qu'aucun nœud ne porte encore (terminal, `nohup`, unité d'un job
  // terminé…) : un nœud chacun, sous le nœud de son unité s'il existe, sinon sous l'agent dont le
  // workspace contient son répertoire, sinon sous la gateway. Avant les services : un `claude` égaré
  // dans le cgroup de la gateway a son propre nœud plutôt que d'être noyé dans `openclaw-gateway`.
  for (const pid of cliRoots) {
    if (placed.has(pid)) continue;
    const l = launcherOf(pid);
    const unitNode = l.unit ? [`j:systemd:${l.unit}`, `u:${l.unit}`].find((x) => ids.has(x)) : undefined;
    const parent = unitNode ?? agentOfCwd(metaOf(pid).cwd) ?? 'gw';
    cliNode(pid, parent, freeSubtree(pid), { launcher: l.label });
  }

  // --- tout le reste d'OpenClaw : services systemd `openclaw-*`, puis process isolés
  const services = new Map<string, number[]>();
  const strays: number[] = [];
  for (const p of procs.values()) {
    // une ancre d'OpenClaw restée seule n'est qu'une enveloppe : pas de nœud pour elle
    if (placed.has(p.pid) || isGroupAnchor(p.cmd)) continue;
    const unit = unitOfPid(p.pid);
    if (unit && /openclaw/i.test(unit)) {
      const arr = services.get(unit) ?? [];
      arr.push(p.pid);
      services.set(unit, arr);
    } else if (/openclaw/i.test(p.cmd)) {
      strays.push(p.pid);
    }
  }
  for (const [unit, pids] of [...services].sort((a, b) => a[0].localeCompare(b[0]))) {
    const list = procsOf(pids);
    // le gateway est déjà la racine : son unité n'est pas un second nœud
    const main = list.find((p) => !pids.includes(p.ppid)) ?? list[0];
    push({
      id: `svc:${unit}`,
      parent: 'gw',
      role: 'infra',
      kind: 'service',
      label: unit.replace(/\.service$/, ''),
      sub: { k: 'graph.serviceSub', p: { n: list.length } },
      state: 'running',
      startedAt: main?.startedAt ?? null,
      endedAt: null,
      model: null,
      effort: null,
      activity: main ? { type: 'command', text: REDACT ? null : main.cmd } : NONE,
      usage: null,
      turnUsage: null,
      res: resOf(list),
      procs: list,
      facts: [{ k: 'graph.f.unit', v: unit }],
      note: null,
    });
  }
  if (strays.length) {
    const list = procsOf(strays);
    push({
      id: 'other',
      parent: 'gw',
      role: 'infra',
      kind: 'other',
      label: { k: 'graph.other' },
      sub: { k: 'graph.otherSub', p: { n: list.length } },
      state: 'running',
      startedAt: list.reduce<number | null>((m, p) => (m === null || p.startedAt < m ? p.startedAt : m), null),
      endedAt: null,
      model: null,
      effort: null,
      activity: NONE,
      usage: null,
      turnUsage: null,
      res: resOf(list),
      procs: list,
      facts: [],
      note: null,
    });
  }

  resolveEfforts(nodes);

  if (REDACT) {
    let n = 0;
    for (const g of nodes) {
      if (g.kind === 'session' || g.kind === 'subagent' || g.kind === 'lane' || g.kind === 'ci' || g.kind === 'runner' || g.kind === 'cycle' || g.kind === 'cli' || g.kind === 'systemd' || g.kind === 'detached' || g.kind === 'cron') {
        n++;
        g.label = { k: g.kind === 'subagent' ? 'redact.subagent' : 'redact.session', p: { n } };
        g.sub = null;
        g.note = g.note ? { k: 'redact.hidden' } : null;
        g.facts = [];
      }
      if (g.activity.text) g.activity = { type: g.activity.type, text: { k: 'redact.content' } };
    }
  }

  const ciGh = gh.snapshot();
  const graph: GraphData = {
    ts: now,
    nodes,
    procCount: placed.size,
    inactive: true,
    ciGithub: { state: ciGh.state, fetchedAt: ciGh.fetchedAt, error: REDACT ? null : ciGh.error },
  };

  // --- garde-fou « travail invisible » : la réalité lue (agents CLI vivants, runs GitHub lus, unités
  // de travail) contre la vue ACTIVE, celle qu'on regarde. Même instantané GitHub que les nœuds.
  const reality: CohReality = {
    now,
    cli: [...cliRoots].filter((pid) => procs.has(pid)).map((pid) => {
      const t = cliTitle(pid);
      return { pid, label: typeof t.label === 'string' ? t.label : `${t.name} · ${metaOf(pid).cwd ?? '?'}` };
    }),
    gh: { state: ghSnap.state, runs: ghSnap.fetched },
    units: (ctx.workUnits ?? []).map((u) => ({ unit: u.unit, pids: u.pids.filter((pid) => procs.has(pid)) })),
  };
  const coh = checkCoherence(reality, filterGraph(graph, false).nodes, cohStreaks);
  cohStreaks = coh.streaks;
  graph.coherence = REDACT
    ? {
        ...coh.coherence,
        missing: coh.coherence.missing.map((m, i) => ({ ...m, id: m.kind === 'unit' ? `unit:#${i + 1}` : m.id, label: null })),
        pending: coh.coherence.pending.map((m, i) => ({ ...m, id: m.kind === 'unit' ? `unit:#${i + 1}` : m.id, label: null })),
      }
    : coh.coherence;
  return graph;
}

// ---------------------------------------------------------------- filtrage

const INACTIVE_TEXT_MAX = 600;

function clipMsg(m: Msg | null): Msg | null {
  return typeof m === 'string' && m.length > INACTIVE_TEXT_MAX ? `${m.slice(0, INACTIVE_TEXT_MAX)}…` : m;
}

/**
 * États d'un nœud de CI qui reste affiché : `running` (en cours ; un run ou un job GitHub en file,
 * une PR qui attend son verdict et un banc en file y sont aussi) et `scheduled` (run attendu par un
 * lot, pas encore créé). Les autres (`done`, `failed`, `killed`, `idle`, `paused`, `unknown`) disent
 * une CI finie ou sans travail.
 */
const CI_SHOWN: ReadonlySet<GraphNode['state']> = new Set(['running', 'scheduled']);

/** Faux pour un nœud de CI ni en cours ni en attente ; les autres natures ne sont pas concernées. */
export const ciShown = (n: Pick<GraphNode, 'kind' | 'state'>): boolean => n.kind !== 'ci' || CI_SHOWN.has(n.state);

/**
 * Réduit le graphe à ce qui tourne (`inactive` faux), ancêtres compris pour que chaque
 * nœud garde sa lignée. Dans les deux vues, un nœud de CI ni en cours ni en attente (`ciShown`)
 * ne reste que s'il porte un descendant affiché. Avec `inactive`, tout le reste est gardé ; les textes longs des unités au repos
 * sont tronqués : le flux est rafraîchi toutes les 2 s, inutile d'y rejouer 4 000
 * caractères de prompt par session terminée.
 */
export function filterGraph(g: GraphData, inactive: boolean): GraphData {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const keep = new Set<string>(['gw']);
  for (const n of g.nodes) {
    if (!ciShown(n) || (!inactive && n.state !== 'running')) continue;
    for (let cur: GraphNode | undefined = n; cur && !keep.has(cur.id); cur = cur.parent ? byId.get(cur.parent) : undefined) {
      keep.add(cur.id);
    }
  }
  const nodes = g.nodes
    .filter((n) => keep.has(n.id))
    .map((n) => (n.state === 'running' ? n : { ...n, activity: { ...n.activity, text: clipMsg(n.activity.text) }, procs: [] }));
  return { ...g, nodes, inactive };
}
