import { getChatGptUsage } from './chatgpt-usage';
import fs from 'node:fs';
import os from 'node:os';
import { getPlanUsage } from './anthropic-usage';
import { cliSessionIdOfCmd, gatewayRuntimes, isGroupAnchor, topCliPids } from './cli-procs';
import { getModelUsage, scanModelUsage } from './model-usage';
import { childIndex, descendants, getHostCpuPct, readCpuTempC, readMemInfo, scanProcs, unitOfPid, type RawProc } from './procs';
import { collectSystemdJobs, infraMainPids, jobCommand, type SystemdJob, collectWorkUnits } from './systemd-jobs';
import { agentForPath, agentForText, withWorkspaces } from './workspaces';
import {
  OC_HOME,
  REDACT,
  agentDbPath,
  readAgents,
  readCliSessionIndex,
  readCliSessionKeyIndex,
  readDb,
  readRunningWindows,
  readSessions,
  readTranscript,
  type AgentCfg,
  type CliSessionRef,
  type CronRow,
  type RunningWindow,
  type SessionMeta,
  type SubagentRow,
  type TaskRow,
  type Transcript,
} from './store';
import { buildGraph, effortOfCmd, type GraphRuntime } from './graph';
import { subagentState, subagentTitleText } from './subagent-row';
import { beginTokenCycle, readDbTokens, readSessionTokens, readSessionTokensSince, sumTokens } from './token-usage';
import type { AgentNode, GraphData, Msg, ProcInfo, Res, SessionNode, Snapshot, TaskNode, TokenUsage, UnitState } from './types';
import { ZERO_RES } from './types';

function res(pids: number[], procs: Map<number, RawProc>): Res {
  let cpu = 0;
  let rss = 0;
  let n = 0;
  for (const pid of pids) {
    const p = procs.get(pid);
    if (!p) continue;
    cpu += p.cpuPct;
    rss += p.rssMb;
    n++;
  }
  return { cpuPct: Math.round(cpu * 10) / 10, rssMb: Math.round(rss), procs: n };
}

function addRes(a: Res, b: Res): Res {
  return {
    cpuPct: Math.round((a.cpuPct + b.cpuPct) * 10) / 10,
    rssMb: a.rssMb + b.rssMb,
    procs: a.procs + b.procs,
  };
}

const NOISE = [
  /^\[System\][^.]*\.\s*/i,
  /^\s*<@[^>]+>\s*/,
  /^\s*\([A-Z][\p{L}]+\)\s*/u, // « (Neo) », « (Ada) »… ajouté par le pont Slack
];

/** Balisage de pont retiré, retours à la ligne conservés. */
function normalizeRequest(text: string): string {
  // liens Slack <url|libellé> → libellé
  let t = String(text).replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, '$2').replace(/<(https?:\/\/[^>]+)>/g, '$1');
  for (const re of NOISE) t = t.replace(re, '');
  return t
    .replace(/<@[A-Z0-9]+>/g, '')
    .replace(/^[\s:•\-–]+/, '')
    .trim();
}

export function shortTitle(text: string | null | undefined, max = 78): string {
  if (!text) return '—';
  let t = normalizeRequest(String(text)).replace(/\s+/g, ' ').trim();
  // une ligne d'arbre : on s'arrête à la première fin de phrase si elle tombe bien
  const stop = t.search(/[.!?\n]\s/);
  if (stop > 24 && stop < max) t = t.slice(0, stop + 1);
  if (t.length > max) t = t.slice(0, max - 1).trimEnd() + '…';
  return t || '—';
}

/**
 * Plafond d'un énoncé affiché dans le panneau de détail. Quatre fois le plafond de
 * lecture du transcript côté `store`, pour que la coupe vienne d'une seule source.
 */
const DETAIL_MAX = 4000;

/** Coupe annoncée : le panneau doit dire ce qu'il ne montre pas. */
function clipped(text: string, max = DETAIL_MAX): Msg {
  if (text.length <= max) return text;
  return { k: 'prompt.clipped', p: { text: text.slice(0, max).trimEnd(), n: text.length - max } };
}

/**
 * Énoncé intégral pour le champ `detail` du panneau de droite.
 *
 * `shortTitle` ne convient pas ici, et c'était le bug : conçu pour tenir sur une ligne
 * d'arbre, il coupe à la **première fin de phrase** puis plafonne à 220 caractères.
 * Appliqué au prompt, tout ce qui suivait le premier point disparaissait — une consigne
 * en trois phrases n'en montrait qu'une, sans le moindre « … » pour le dire.
 */
function detailText(text: string | null | undefined, max = DETAIL_MAX): Msg {
  if (!text) return '—';
  const t = normalizeRequest(String(text))
    .replace(/[^\S\n]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
  return t ? clipped(t, max) : '—';
}

/** Énoncé venu du transcript : `store` a déjà coupé, on rétablit l'annonce de la coupe. */
function transcriptPrompt(tr: Transcript): Msg | null {
  if (!tr.prompt) return null;
  const extra = tr.promptChars - tr.prompt.length;
  return extra > 0 ? { k: 'prompt.clipped', p: { text: tr.prompt, n: extra } } : tr.prompt;
}

/** « slack:t0b7…#monitoring » → « #monitoring » */
function prettyName(name: string | null | undefined): string | null {
  if (!name) return null;
  const m = name.match(/^[a-z]+:[a-z0-9]+(#.+)$/i);
  if (m) return m[1];
  return name;
}

/** agentId / kind / cible depuis une clé de session OpenClaw */
function parseKey(key: string) {
  const p = key.split(':');
  const agentId = p[0] === 'agent' ? p[1] : null;
  const surface = p[2] ?? null;
  let kind: SessionNode['kind'] = 'main';
  if (surface === 'subagent') kind = 'subagent';
  else if (surface === 'cron') kind = 'cron';
  return { agentId, surface, kind };
}

// ---------------------------------------------------------------- process → session

type Resolved = { agentId: string | null; sessionKey: string | null; model: string | null };

type RuntimeProc = { pid: number } & Resolved;

const promptCache = new Map<string, Resolved>();

function resolveFromPrompt(cmd: string) {
  const m = cmd.match(/--append-system-prompt-file\s+(\S+)/);
  if (!m) return null;
  const file = m[1];
  const hit = promptCache.get(file);
  if (hit) return hit;
  let parsed = { agentId: null as string | null, sessionKey: null as string | null, model: null as string | null };
  try {
    const fd = fs.openSync(file, 'r');
    try {
      // la ligne "Runtime:" est en fin de prompt — on lit la queue du fichier
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 16384);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, Math.max(0, size - len));
      const tail = buf.toString('utf8');
      const line = tail.match(/Runtime:\s*agent=([^\s|]+)\s*\|\s*session=([^\s|]+)[^\n]*/);
      if (line) {
        parsed.agentId = line[1];
        parsed.sessionKey = line[2];
        const mm = tail.match(/Runtime:[^\n]*?\bmodel=([^\s|]+)/);
        if (mm) parsed.model = mm[1];
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* fichier temporaire déjà nettoyé */
  }
  promptCache.set(file, parsed);
  if (promptCache.size > 400) promptCache.clear();
  return parsed;
}

function cwdOf(pid: number): string | null {
  try {
    return fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

/** Agent propriétaire d'un répertoire de travail (règle du workspace le plus long, cf. `workspaces`). */
function agentByCwd(cwd: string | null, agentsCfg: AgentCfg[]): string | null {
  return agentForPath(cwd, agentsCfg);
}

/**
 * Résolution nominale depuis la ligne de commande (OpenClaw >= 2026.9.2, qui ne passe plus
 * `--append-system-prompt-file`) : l'uuid `--resume`/`--session-id` appartient à l'espace de
 * noms du CLI Claude, disjoint des clés OpenClaw, et se traduit via l'index `session_nodes`.
 * Session trop fraîche pour être encore écrite en base : le `cwd` donne au moins l'agent.
 */
export function resolveFromCmdline(
  cmd: string,
  cwd: string | null,
  cliIndex: Map<string, CliSessionRef>,
  agentsCfg: AgentCfg[],
): Resolved {
  const cliSessionId = cliSessionIdOfCmd(cmd);
  const hit = cliSessionId ? (cliIndex.get(cliSessionId) ?? null) : null;
  return {
    agentId: hit?.agentId ?? agentByCwd(cwd, agentsCfg),
    sessionKey: hit?.sessionKey ?? null,
    model: cmd.match(/--model[\s=]+(\S+)/)?.[1] ?? null,
  };
}

/**
 * Tolérance entre l'ouverture du tour en base et le démarrage du process CLI. La gateway
 * écrit la ligne `session_windows` juste avant de lancer `claude`, mais rien ne garantit
 * l'ordre à la milliseconde : le relevé en direct a montré le process démarré ~6 s *avant*
 * l'horodatage de sa propre fenêtre.
 */
const WINDOW_SPAWN_SKEW_MS = 120_000;

/**
 * Session d'un process CLI que sa ligne de commande n'a pas suffi à identifier.
 *
 * On retient, parmi les fenêtres ouvertes non réclamées et actives depuis le lancement du
 * process, celle qui s'est ouverte au même moment (session neuve) ou, à défaut, la plus
 * récemment active (session reprise). C'est le filet qui manquait : `session_nodes.cliSessionIds`, seul
 * chemin jusqu'ici, n'est écrit qu'à la fin du tour, donc le travail en cours restait
 * anonyme — rattaché à l'agent mais à aucune session.
 */
function windowForProc(windows: RunningWindow[], startedAt: number, taken: Set<string>): RunningWindow | null {
  // une fenêtre ouverte reste ouverte entre deux tours : seule celle qui a bougé depuis le
  // lancement du process peut être la sienne (un process neuf ouvre ou reprend sa fenêtre)
  const fresh = windows.filter(
    (w) => !taken.has(w.sessionKey) && (w.updatedAt ?? w.startedAt ?? 0) >= startedAt - WINDOW_SPAWN_SKEW_MS,
  );
  // session neuve : sa fenêtre s'ouvre au moment où le process démarre
  let best: RunningWindow | null = null;
  let bestGap = Infinity;
  for (const w of fresh) {
    if (w.startedAt === null) continue;
    const gap = Math.abs(w.startedAt - startedAt);
    if (gap <= WINDOW_SPAWN_SKEW_MS && gap < bestGap) {
      best = w;
      bestGap = gap;
    }
  }
  if (best) return best;
  // session reprise : fenêtre ancienne, mais active depuis le lancement du process
  for (const w of fresh) {
    if (!best || (w.updatedAt ?? 0) > (best.updatedAt ?? 0)) best = w;
  }
  return best;
}

// ---------------------------------------------------------------- tâches

function taskState(t: TaskRow): UnitState {
  const s = (t.status || '').toLowerCase();
  if (s === 'running' || s === 'active' || s === 'in_progress') return 'running';
  if (s === 'succeeded' || s === 'success' || s === 'done' || s === 'completed') return 'done';
  if (s === 'cancelled' || s === 'canceled' || s === 'aborted') return 'killed';
  if (s === 'paused' || s === 'waiting' || s === 'blocked') return 'paused';
  if (s === 'failed' || s === 'error') {
    const e = `${t.error ?? ''} ${t.terminal_outcome ?? ''}`.toLowerCase();
    if (/kill|oom|timeout|sigterm|sigkill|interrupt/.test(e)) return 'killed';
    return 'failed';
  }
  if (!t.ended_at) return 'running';
  return 'unknown';
}

function taskTitle(t: TaskRow): string {
  if (t.label) return shortTitle(t.label, 60);
  if (t.task_kind) return `${t.task_kind.replace(/_/g, ' ')} — ${shortTitle(t.task, 46)}`;
  return shortTitle(t.task);
}

function toTaskNode(t: TaskRow, r: Res, usage: TokenUsage | null = null): TaskNode {
  const st = taskState(t);
  return {
    id: t.task_id,
    kind: 'task',
    title: taskTitle(t),
    detail: detailText(t.task),
    state: st,
    runtime: t.runtime,
    createdAt: t.created_at ?? null,
    startedAt: t.started_at ?? null,
    endedAt: t.ended_at ?? null,
    durationMs: t.started_at ? (t.ended_at ?? Date.now()) - t.started_at : null,
    summary: t.progress_summary || t.terminal_summary || null,
    error: t.error || null,
    res: st === 'running' ? r : ZERO_RES,
    usage,
    children: [],
  };
}

/**
 * Heure d'ouverture du tour en cours.
 *
 * Deux bornes possibles, la première est la bonne : `session_windows.started_at`, écrit
 * par la gateway au démarrage du tour, donc exactement l'instant cherché. Le démarrage
 * du process CLI n'en est qu'une approximation — il précède la fenêtre de quelques
 * secondes, et un process qui enchaîne plusieurs tours garde l'heure du premier.
 *
 * La fenêtre est écartée quand elle précède le process de plus de `WINDOW_SPAWN_SKEW_MS` :
 * une ligne `running` jamais refermée (tour interrompu) date alors d'un tour révolu et
 * ferait compter des appels qui n'appartiennent pas au tour affiché.
 */
function turnStartedAt(
  windowStartedAt: number | null,
  pids: number[],
  procs: Map<number, RawProc>,
): number | null {
  const procStart = pids.reduce((min, pid) => {
    const p = procs.get(pid);
    return p && (min === null || p.startedAt < min) ? p.startedAt : min;
  }, null as number | null);
  if (windowStartedAt === null) return procStart;
  if (procStart === null) return windowStartedAt;
  return windowStartedAt < procStart - WINDOW_SPAWN_SKEW_MS ? procStart : windowStartedAt;
}

/** Tour en cours : synthétisé depuis le process vivant + le dernier prompt du transcript. */
function liveTurnNode(
  key: string,
  prompt: string | null,
  detail: Msg | null,
  pids: number[],
  r: Res,
  startedAt: number | null,
  usage: TokenUsage | null,
): TaskNode {
  return {
    id: `turn:${key}`,
    kind: 'task',
    title: prompt ? shortTitle(prompt, 74) : { k: 'task.liveTurn' },
    detail: detail ?? { k: 'task.liveTurnDetail' },
    state: 'running',
    runtime: { k: 'runtime.agentTurn' },
    createdAt: startedAt,
    startedAt,
    endedAt: null,
    durationMs: startedAt ? Date.now() - startedAt : null,
    summary: { k: 'task.activeProcs', p: { n: pids.length } },
    error: null,
    res: r,
    // somme des seuls appels API postérieurs à l'ouverture du tour, pas le cumul de la
    // session : un sous-ensemble de celui de la session juste au-dessus, jamais un
    // supplément — il ne remonte donc ni vers la session ni vers l'agent
    usage,
    usageScope: 'turn',
    children: [],
  };
}

function cronNode(c: CronRow): TaskNode {
  const st: UnitState = c.running_at_ms
    ? 'running'
    : !c.enabled
      ? 'paused'
      : c.last_run_status === 'error' || c.last_run_status === 'failed'
        ? 'failed'
        : 'scheduled';
  const desc = c.description || c.name;
  const detail: Msg = c.every_ms
    ? { k: 'cron.detailEvery', p: { desc, min: Math.round(c.every_ms / 60000) } }
    : { k: 'cron.detailExpr', p: { desc, expr: c.schedule_expr || c.schedule_kind } };
  return {
    id: `cron:${c.job_id}`,
    kind: 'cron',
    title: shortTitle(c.display_name || c.name, 60),
    detail,
    state: st,
    runtime: 'cron',
    createdAt: c.last_run_at_ms ?? null,
    startedAt: c.running_at_ms ?? c.last_run_at_ms ?? null,
    endedAt: null,
    durationMs: c.last_duration_ms ?? null,
    summary: c.next_run_at_ms ? { k: 'cron.next', ts: c.next_run_at_ms } : null,
    error: c.last_error || null,
    res: ZERO_RES,
    usage: null, // aucune session CLI derrière un job cron : tiret, pas zéro
    children: [],
  };
}

/**
 * Job détaché `systemd-run` d'un agent. Vivant tant que son cgroup porte des process ;
 * `Result` tranche ensuite entre fin propre, échec et kill (OOM, signal, timeout).
 */
function systemdJobNode(j: SystemdJob, r: Res): TaskNode {
  const live = j.activeState === 'active' || j.activeState === 'activating';
  let st: UnitState;
  if (live) st = 'running';
  else if (j.activeState === 'failed' || /exit-code|core-dump|protocol|resources/.test(j.result)) st = 'failed';
  else if (/signal|oom-kill|timeout|watchdog/.test(j.result)) st = 'killed';
  else if (j.result === 'success') st = 'done';
  else st = 'unknown';
  const startedAt = j.startedAt ?? null;
  const endedAt = live ? null : j.endedAt;
  return {
    id: `systemd:${j.unit}`,
    kind: 'task',
    title: j.unit.replace(/\.service$/, ''),
    detail: detailText(jobCommand(j)),
    state: st,
    runtime: { k: 'runtime.systemd' },
    createdAt: startedAt,
    startedAt,
    endedAt,
    durationMs: startedAt ? (endedAt ?? Date.now()) - startedAt : null,
    summary: live
      ? { k: 'job.activeProcs', p: { n: r.procs, unit: j.unit } }
      : { k: 'job.result', p: { result: j.result || j.subState } },
    error: st === 'failed' || st === 'killed' ? { k: 'job.ended', p: { result: j.result || j.subState } } : null,
    res: live ? r : ZERO_RES,
    usage: null, // job systemd : aucune session CLI à interroger
    pids: live ? j.pids : [],
    children: [],
  };
}

type DetachedJob = { agentId: string; pid: number; cmd: string; startedAt: number; pids: number[] };

/**
 * Âge minimal d'un process réparenté pour compter comme un job. Écarte le bruit — un
 * utilitaire éphémère qui perd son parent le temps d'un cycle de collecte — sans rien
 * supposer du binaire exécuté : un `nohup ./run-temsi1.sh &` est un job au même titre
 * qu'un `claude --print`.
 */
const DETACHED_MIN_AGE_MS = 20_000;

/** Durée pendant laquelle un job terminé reste affiché, unités systemd et détachés confondus. */
const RECENT_JOB_MS = 2 * 3600 * 1000;

/**
 * Shell d'un appel d'outil Claude Code. Ce n'est jamais le job : c'est l'enveloppe qui l'a
 * lancé, et elle se retrouve orpheline quand le CLI qui la pilotait se termine. Le job, lui,
 * est son descendant — on descend donc d'un cran plutôt que d'afficher `bash -c source …`.
 */
const TOOL_SHELL = /shell-snapshots\/snapshot-bash-/;

/** Vrais points de départ sous un process : lui-même, ou ses descendants s'il n'est qu'une enveloppe (shell d'outil, ancre d'OpenClaw). */
function unwrapToolShell(pid: number, procs: Map<number, RawProc>, kids: Map<number, number[]>): number[] {
  const p = procs.get(pid);
  if (!p || !(TOOL_SHELL.test(p.cmd) || isGroupAnchor(p.cmd))) return [pid];
  return (kids.get(pid) ?? []).flatMap((c) => unwrapToolShell(c, procs, kids));
}

/** Mémoire des jobs détachés déjà vus : sans unité systemd, rien ne survit à la mort du process. */
const detachedSeen = new Map<number, { agentId: string; cmd: string; startedAt: number; endedAt: number | null }>();

/**
 * Jobs détachés sans unité systemd — `nohup`, `setsid`, `disown`. Leur signature est la
 * réparentation : le parent a disparu, donc l'arbre ne remonte plus ni à la gateway ni à
 * un service. Sans ce filet, seul le `systemd-run` était visible.
 */
function findDetachedJobs(
  procs: Map<number, RawProc>,
  kids: Map<number, number[]>,
  claimed: Set<number>,
  unitJobs: Set<string>,
  infraPids: Set<number>,
  agentsCfg: AgentCfg[],
  now: number,
): DetachedJob[] {
  const out: DetachedJob[] = [];
  // parents d'abord : un descendant d'un job déjà retenu ne doit pas ouvrir un second job
  const roots = [...procs.values()].sort((a, b) => a.startedAt - b.startedAt);
  for (const p of roots) {
    if (claimed.has(p.pid) || infraPids.has(p.pid)) continue;
    if (now - p.startedAt < DETACHED_MIN_AGE_MS) continue;
    // réparentation : init, ou le gestionnaire `systemd --user` qui est subreaper ici
    const parent = procs.get(p.ppid);
    if (p.ppid > 1 && parent && parent.comm !== 'systemd') continue;
    // un job `nohup` hérite du cgroup de qui l'a lancé (souvent celui de la gateway) :
    // seule l'appartenance à une unité déjà rendue comme job doit exclure
    const unit = unitOfPid(p.pid);
    if (unit && unitJobs.has(unit)) continue;
    const agentOf = (q: RawProc) => agentByCwd(cwdOf(q.pid), agentsCfg) ?? agentForText(q.cmd, agentsCfg);
    const ownAgent = agentOf(p);
    for (const rootPid of unwrapToolShell(p.pid, procs, kids)) {
      const root = procs.get(rootPid);
      if (!root || claimed.has(rootPid)) continue;
      // l'ancre ne tourne pas dans le workspace : c'est la commande qu'elle porte qui désigne l'agent
      const agentId = ownAgent ?? (rootPid !== p.pid ? agentOf(root) : null);
      if (!agentId) continue;
      const tree = descendants(rootPid, kids).filter((pid) => !claimed.has(pid));
      for (const pid of tree) claimed.add(pid);
      out.push({ agentId, pid: rootPid, cmd: root.cmd, startedAt: root.startedAt, pids: tree });
    }
  }
  return out;
}

/**
 * Jobs détachés terminés, gardés `RECENT_JOB_MS` comme les unités systemd : un job mort juste
 * avant un coup d'œil doit rester lisible. Le statut de sortie, lui, est perdu avec le process.
 */
function forgetOrHoldDetached(live: DetachedJob[], now: number, keepMs: number): DetachedJob[] {
  const alive = new Set(live.map((j) => j.pid));
  for (const j of live) {
    detachedSeen.set(j.pid, { agentId: j.agentId, cmd: j.cmd, startedAt: j.startedAt, endedAt: null });
  }
  const ended: DetachedJob[] = [];
  for (const [pid, seen] of detachedSeen) {
    if (alive.has(pid)) continue;
    seen.endedAt ??= now;
    if (now - seen.endedAt > keepMs) {
      detachedSeen.delete(pid);
      continue;
    }
    ended.push({ agentId: seen.agentId, pid, cmd: seen.cmd, startedAt: seen.startedAt, pids: [] });
  }
  return ended;
}

/** Nom d'un job détaché : le script exécuté plutôt que l'interpréteur — `run-temsi1.sh`, pas `sh`. */
function detachedTitle(cmd: string, pid: number): string {
  const parts = cmd.split(/\s+/).filter(Boolean);
  const script = parts.slice(1).find((a) => !a.startsWith('-') && (a.includes('/') || /\.\w{1,4}$/.test(a)));
  const pick = script ?? parts[0] ?? '';
  return pick.split('/').pop() || `pid ${pid}`;
}

function detachedJobNode(j: DetachedJob, r: Res): TaskNode {
  const endedAt = detachedSeen.get(j.pid)?.endedAt ?? null;
  return {
    id: `detached:${j.pid}`,
    kind: 'task',
    title: shortTitle(detachedTitle(j.cmd, j.pid), 60),
    detail: detailText(j.cmd),
    state: endedAt ? 'done' : 'running',
    runtime: { k: 'runtime.detached' },
    createdAt: j.startedAt,
    startedAt: j.startedAt,
    endedAt,
    durationMs: (endedAt ?? Date.now()) - j.startedAt,
    summary: endedAt
      ? { k: 'job.detachedEnded', p: { pid: j.pid } }
      : { k: 'job.detachedProcs', p: { n: r.procs, pid: j.pid } },
    error: null,
    res: endedAt ? ZERO_RES : r,
    usage: null, // job détaché : aucune session CLI à interroger
    pids: endedAt ? [] : j.pids,
    children: [],
  };
}

// ---------------------------------------------------------------- collecte

/**
 * Mode démo (MONITOR_REDACT=1) : remplace tout contenu métier — énoncés de tâches,
 * noms de canaux, lignes de commande — par des libellés neutres. La structure de l'arbre
 * et les mesures CPU/RAM restent intactes. À utiliser pour toute capture publique.
 */
function redactSnapshot(snap: Snapshot): Snapshot {
  let sIdx = 0;
  let tIdx = 0;
  const scrubSessions = (nodes: SessionNode[]) => {
    for (const s of nodes) {
      sIdx++;
      s.title = { k: s.kind === 'subagent' ? 'redact.subagent' : 'redact.session', p: { n: sIdx } };
      s.subtitle = s.channel ? { k: 'redact.channel', p: { ch: s.channel } } : { k: 'redact.hidden' };
      s.key = `${s.key.split(':').slice(0, 3).join(':')}:…`;
      s.sessionId = null;
      s.prompt = null;
      for (const t of s.tasks) {
        tIdx++;
        t.title = { k: 'redact.task', p: { n: tIdx } };
        t.detail = { k: 'redact.content' };
        t.summary = t.summary ? { k: 'redact.hidden' } : null;
        t.error = t.error ? { k: 'redact.hidden' } : null;
      }
      scrubSessions(s.children);
    }
  };
  for (const a of snap.agents) {
    a.workspace = a.workspace ? `…/${a.workspace.split('/').pop()}` : null;
    scrubSessions(a.sessions);
  }
  for (const p of snap.procs) p.cmd = p.cmd.split(' ')[0].split('/').pop() ?? '';
  snap.host.hostname = { k: 'redact.hidden' };
  return snap;
}

export function collect(opts: { window?: number } = {}): Snapshot {
  return collectAll(opts).snapshot;
}

/** Instantané du tableau de bord et graphe de la vue Graph, issus d'un seul balayage de `/proc`. */
export function collectAll(opts: { window?: number; procs?: Map<number, RawProc> } = {}): { snapshot: Snapshot; graph: GraphData } {
  const t0 = Date.now();
  const procs = opts.procs ?? scanProcs(); // arbre fictif injecté par `scripts/verif-runtimes.mts`
  const kids = childIndex(procs);
  const db = readDb(opts.window ?? 72 * 3600 * 1000);
  // workspaces normalisés une fois : toutes les pistes d'attribution partagent la même base
  const agentsCfg = withWorkspaces(readAgents(), OC_HOME);
  const warnings: Msg[] = [];

  // --- jobs détachés (systemd-run), invisibles du store OpenClaw
  const jobsByAgent = new Map<string, SystemdJob[]>();
  for (const j of collectSystemdJobs(agentsCfg, OC_HOME)) {
    const arr = jobsByAgent.get(j.agentId) ?? [];
    arr.push(j);
    jobsByAgent.set(j.agentId, arr);
  }
  // une entrée par table en défaut : l'avertissement nomme la table cassée
  for (const e of db.errors) warnings.push({ k: 'warn.sqlite', p: { table: e.table, err: e.message } });

  // --- gateway + navigateur
  let gatewayPid: number | null = null;
  let gatewayPort: number | null = null;
  let browserRoot: number | null = null;
  for (const p of procs.values()) {
    if (!gatewayPid && /openclaw\/dist\/index\.js\s+gateway/.test(p.cmd)) {
      gatewayPid = p.pid;
      const m = p.cmd.match(/--port\s+(\d+)/);
      gatewayPort = m ? Number(m[1]) : null;
    }
    if (!browserRoot && /chrome\s+--remote-debugging-port/.test(p.cmd)) browserRoot = p.pid;
  }

  // --- process de runtime agent (claude / codex / gemini CLI)
  const cliIndex = readCliSessionIndex(agentsCfg.map((a) => a.id));
  // index inverse + ouverture du budget de lecture des transcripts (colonnes IN/OUT/CACHE)
  const cliByKey = readCliSessionKeyIndex(agentsCfg.map((a) => a.id));
  beginTokenCycle();
  // répartition par modèle : tous les transcripts de l'hôte, budget de lecture séparé
  scanModelUsage(agentsCfg, OC_HOME);
  const runtimeProcs: RuntimeProc[] = [];
  const runtimeCmds = new Map<number, string>(); // pid -> ligne de commande (effort, modèle : vue Graph)
  const anchorOf = gatewayRuntimes(procs, gatewayPid); // pid du CLI -> son ancre éventuelle
  for (const pid of anchorOf.keys()) {
    const p = procs.get(pid)!;
    // ligne de commande d'abord ; le prompt-file ne subsiste que sur les installations antérieures
    const byCmd = resolveFromCmdline(p.cmd, cwdOf(p.pid), cliIndex, agentsCfg);
    const byPrompt = byCmd.sessionKey ? null : resolveFromPrompt(p.cmd);
    runtimeProcs.push({
      pid: p.pid,
      agentId: byCmd.sessionKey ? byCmd.agentId : (byPrompt?.agentId ?? byCmd.agentId),
      sessionKey: byCmd.sessionKey ?? byPrompt?.sessionKey ?? null,
      model: byCmd.model ?? byPrompt?.model ?? null,
    });
    runtimeCmds.set(p.pid, p.cmd);
  }

  const runtimeRoots = new Set(runtimeProcs.map((r) => r.pid));
  const sessionPids = new Map<string, number[]>(); // sessionKey -> pids
  const agentLoosePids = new Map<string, number[]>(); // agentId -> pids sans session identifiée
  const claimed = new Set<number>();
  const graphRuntimes: GraphRuntime[] = [];

  // tours ouverts par agent : la seule source qui existe *pendant* le tour
  const windowsByAgent = new Map<string, RunningWindow[]>();
  // heure d'ouverture du tour par session : borne basse de la conso du tour en cours.
  // Les lignes arrivent triées par `started_at` décroissant, la première gagne.
  const windowStartByKey = new Map<string, number>();
  for (const cfg of agentsCfg) {
    const w = readRunningWindows(cfg.id);
    if (w.length) windowsByAgent.set(cfg.id, w);
    for (const win of w) {
      if (win.startedAt !== null && !windowStartByKey.has(win.sessionKey)) {
        windowStartByKey.set(win.sessionKey, win.startedAt);
      }
    }
  }
  // une session déjà reliée par son uuid CLI ne doit pas être réattribuée à un autre process
  const boundKeys = new Set(runtimeProcs.map((r) => r.sessionKey).filter((k): k is string => !!k));

  // du process le plus récent au plus ancien : un sous-agent réclame son propre tour avant son parent
  const byRecency = [...runtimeProcs].sort(
    (a, b) => (procs.get(b.pid)?.startedAt ?? 0) - (procs.get(a.pid)?.startedAt ?? 0),
  );
  for (const rp of byRecency) {
    // depuis l'ancre quand il y en a une : elle compte avec la session, une seule fois, comme les
    // process détachés qu'elle a adoptés
    const tree = descendants(anchorOf.get(rp.pid) ?? rp.pid, kids, new Set([...runtimeRoots].filter((x) => x !== rp.pid)));
    for (const pid of tree) claimed.add(pid);
    let key = rp.sessionKey;
    if (!key && rp.agentId) {
      const startedAt = procs.get(rp.pid)?.startedAt ?? Date.now();
      const w = windowForProc(windowsByAgent.get(rp.agentId) ?? [], startedAt, boundKeys);
      if (w) {
        key = w.sessionKey;
        boundKeys.add(w.sessionKey);
      }
    }
    const info: GraphRuntime = {
      pid: rp.pid,
      agentId: rp.agentId,
      sessionKey: key,
      model: rp.model,
      effort: effortOfCmd(runtimeCmds.get(rp.pid) ?? ''),
      cliSessionId: cliSessionIdOfCmd(runtimeCmds.get(rp.pid) ?? ''),
      startedAt: procs.get(rp.pid)?.startedAt ?? null,
      pids: tree,
    };
    graphRuntimes.push(info);
    if (key) {
      const arr = sessionPids.get(key) ?? [];
      arr.push(...tree);
      sessionPids.set(key, arr);
    } else if (rp.agentId) {
      const arr = agentLoosePids.get(rp.agentId) ?? [];
      arr.push(...tree);
      agentLoosePids.set(rp.agentId, arr);
    }
  }

  // --- navigateur
  const browserPids = browserRoot ? descendants(browserRoot, kids) : [];
  for (const pid of browserPids) claimed.add(pid);

  // --- gateway (hors sous-arbres déjà attribués)
  let gatewayRes: Res = ZERO_RES;
  let gatewayUptime: number | null = null;
  let gatewayOwn: number[] = [];
  if (gatewayPid !== null) {
    // un CLI d'agent qui n'est pas une session (`claude --print` lancé par l'outil exec) n'est pas de
    // la gateway : laissé libre, il a son propre nœud dans le graphe
    const tree = descendants(gatewayPid, kids, new Set([...runtimeRoots, ...topCliPids(procs), ...(browserRoot ? [browserRoot] : [])]));
    const own = tree.filter((pid) => !claimed.has(pid));
    for (const pid of own) claimed.add(pid);
    gatewayOwn = own;
    gatewayRes = res(own, procs);
    const gp = procs.get(gatewayPid);
    gatewayUptime = gp ? Math.round((Date.now() - gp.startedAt) / 1000) : null;
  }

  // --- jobs détachés sans unité : `claimed` n'est complet qu'après gateway et navigateur
  const detachedByAgent = new Map<string, DetachedJob[]>();
  {
    const nowMs = Date.now();
    const unitJobs = new Set<string>();
    for (const arr of jobsByAgent.values()) for (const j of arr) unitJobs.add(j.unit);
    const live = findDetachedJobs(procs, kids, claimed, unitJobs, infraMainPids(), agentsCfg, nowMs);
    for (const d of [...live, ...forgetOrHoldDetached(live, nowMs, RECENT_JOB_MS)]) {
      const arr = detachedByAgent.get(d.agentId) ?? [];
      arr.push(d);
      detachedByAgent.set(d.agentId, arr);
    }
  }

  // --- index des données
  const subsByRequester = new Map<string, SubagentRow[]>();
  const subByChild = new Map<string, SubagentRow>();
  for (const s of db.subagents) {
    const arr = subsByRequester.get(s.requester_session_key) ?? [];
    arr.push(s);
    subsByRequester.set(s.requester_session_key, arr);
    subByChild.set(s.child_session_key, s);
  }

  const tasksBySession = new Map<string, TaskRow[]>();
  const tasksByAgent = new Map<string, TaskRow[]>();
  for (const t of db.tasks) {
    const key = t.child_session_key || t.owner_key || t.requester_session_key;
    if (key) {
      const arr = tasksBySession.get(key) ?? [];
      arr.push(t);
      tasksBySession.set(key, arr);
    }
    const aid = t.agent_id || t.requester_agent_id || (key ? parseKey(key).agentId : null);
    if (aid) {
      const arr = tasksByAgent.get(aid) ?? [];
      arr.push(t);
      tasksByAgent.set(aid, arr);
    }
  }

  const cronById = new Map<string, CronRow>();
  for (const c of db.crons) cronById.set(c.job_id, c);
  /** « agent:neo:cron:<jobId>… » → nom lisible du job */
  const cronNameFor = (key: string): string | null => {
    const p = key.split(':');
    if (p[2] !== 'cron') return null;
    const job = cronById.get(p[3] ?? '');
    return job ? `Cron · ${job.display_name || job.name}` : 'Session cron';
  };

  const cronsByAgent = new Map<string, CronRow[]>();
  for (const c of db.crons) {
    const aid = c.agent_id || (c.session_key ? parseKey(c.session_key).agentId : null) || 'main';
    const arr = cronsByAgent.get(aid) ?? [];
    arr.push(c);
    cronsByAgent.set(aid, arr);
  }

  const now = Date.now();
  const RECENT = 24 * 3600 * 1000;

  // --- construction des agents
  const agents: AgentNode[] = [];
  for (const cfg of agentsCfg) {
    const metas = readSessions(cfg.id);
    const built: SessionNode[] = [];
    const subagentKeys = new Set<string>();

    /**
     * Jetons d'une session, indexés par *origine* (identifiant de session CLI, ou
     * identifiant OpenClaw pour le repli SQLite). Passer par une table évite le double
     * comptage au niveau de l'agent : la même session vue deux fois — comme session et
     * comme session fille d'une tâche déléguée — n'est sommée qu'une fois.
     */
    const dbFile = agentDbPath(cfg.id);
    const tokenByOrigin = new Map<string, TokenUsage>();
    const tokensFor = (key: string, sessionId: string | null): TokenUsage | null => {
      const cli = cliByKey.get(key);
      if (cli) {
        // `.jsonl` du CLI : une ligne par appel API, écrite pendant le tour
        const u = readSessionTokens(cli);
        if (u) {
          tokenByOrigin.set(cli, u);
          return u;
        }
      }
      // repli : session dont le transcript CLI a disparu. Jamais additionné au précédent.
      if (!sessionId) return null;
      const u = readDbTokens(dbFile, sessionId);
      if (u) tokenByOrigin.set(`db:${sessionId}`, u);
      return u;
    };
    /**
     * Jetons du tour en cours : les appels du `.jsonl` postérieurs à l'ouverture du tour.
     *
     * Délibérément hors de `tokenByOrigin` : le tour est un sous-ensemble de sa session,
     * l'ajouter ferait compter deux fois la même consommation au niveau de l'agent. Pas
     * de repli sur la base OpenClaw non plus — elle n'écrit qu'à la fin du tour, elle ne
     * peut donc rien dire d'un tour en cours : tiret plutôt que zéro.
     */
    const turnTokensFor = (key: string, since: number | null): TokenUsage | null => {
      if (since === null) return null;
      const cli = cliByKey.get(key);
      return cli ? readSessionTokensSince(cli, since) : null;
    };
    /**
     * Tâches d'une session, avec report des jetons sur la tâche quand — et seulement
     * quand — la correspondance est exacte.
     *
     * Le transcript du CLI porte des appels API horodatés, pas des bornes de tâche : il
     * ne permet pas de ventiler une session entre plusieurs tâches. Tant qu'une seule
     * tâche s'adosse à la session, son total *est* celui de la tâche. Dès qu'il y en a
     * plusieurs, répéter ce total sur chaque ligne laisserait croire à autant de
     * consommations distinctes — ces lignes gardent donc un tiret.
     */
    const taskNodes = (rows: TaskRow[], r: Res, usage: TokenUsage | null): TaskNode[] => {
      const lone = rows.length === 1 ? rows[0] : null;
      return rows.map((t) => toTaskNode(t, r, t === lone ? usage : null));
    };

    const buildSubagents = (parentKey: string): SessionNode[] => {
      const rows = subsByRequester.get(parentKey) ?? [];
      return rows
        .filter((s) => !s.ended_at || now - (s.ended_at ?? 0) < RECENT)
        .map((s) => {
          subagentKeys.add(s.child_session_key);
          const pids = sessionPids.get(s.child_session_key) ?? [];
          const live = pids.length > 0;
          // sans fin enregistrée et lancé depuis plus de 12 h : terminé, « détail expiré », jamais « unknown »
          const { state: st, expired } = subagentState(s, live, now);
          const titleText = subagentTitleText(s);
          const r = res(pids, procs);
          const usage = tokensFor(s.child_session_key, metas.get(s.child_session_key)?.sessionId ?? null);
          const tasks = taskNodes(tasksBySession.get(s.child_session_key) ?? [], r, usage);
          if (live && !tasks.some((t) => t.state === 'running')) {
            const since = turnStartedAt(windowStartByKey.get(s.child_session_key) ?? null, pids, procs);
            tasks.unshift(
              liveTurnNode(
                s.child_session_key,
                s.task,
                detailText(s.task),
                pids,
                r,
                since,
                turnTokensFor(s.child_session_key, since),
              ),
            );
          }
          return {
            key: s.child_session_key,
            sessionId: null,
            kind: 'subagent' as const,
            title: titleText ? shortTitle(titleText, 62) : { k: 'session.subagentUntitled', p: { id: s.child_session_key.split(':').pop()?.slice(0, 8) ?? '?' } },
            subtitle: {
              k: expired ? 'session.subagentExpired' : 'session.subagent',
              p: {
                extra: `${s.spawn_mode ? ` · ${s.spawn_mode}` : ''}${s.model ? ` · ${s.model.split('/').pop()}` : ''}`,
              },
            },
            channel: 'subagent',
            state: st,
            startedAt: s.started_at ?? s.created_at,
            lastActivityAt: s.ended_at ?? s.started_at ?? s.created_at,
            model: s.model,
            prompt: detailText(s.task),
            turns: 0,
            res: r,
            usage,
            pids,
            tasks,
            children: buildSubagents(s.child_session_key),
          } satisfies SessionNode;
        });
    };

    // sessions principales : celles vues récemment, vivantes, ou porteuses de tâches
    const candidates = new Set<string>();
    for (const [key, m] of metas) {
      const last = m.lastInteractionAt ?? m.updatedAt ?? 0;
      if (now - last < RECENT) candidates.add(key);
    }
    for (const key of sessionPids.keys()) if (parseKey(key).agentId === cfg.id) candidates.add(key);
    for (const key of tasksBySession.keys()) if (parseKey(key).agentId === cfg.id) candidates.add(key);
    for (const s of db.subagents) if (parseKey(s.requester_session_key).agentId === cfg.id) candidates.add(s.requester_session_key);

    for (const key of candidates) {
      if (parseKey(key).agentId !== cfg.id) continue;
      if (subByChild.has(key)) continue; // rattaché à son parent
      const meta: SessionMeta | undefined = metas.get(key);
      const { kind, surface } = parseKey(key);
      const pids = sessionPids.get(key) ?? [];
      const live = pids.length > 0;
      const r = res(pids, procs);
      const tr = readTranscript(meta?.transcript ?? null);
      const usage = tokensFor(key, meta?.sessionId ?? null);
      const tasks = taskNodes(tasksBySession.get(key) ?? [], r, usage);
      if (live && !tasks.some((t) => t.state === 'running')) {
        const since = turnStartedAt(windowStartByKey.get(key) ?? null, pids, procs);
        tasks.unshift(
          liveTurnNode(key, tr.prompt, transcriptPrompt(tr), pids, r, since, turnTokensFor(key, since)),
        );
      }
      const children = buildSubagents(key);
      const lastActivity =
        tr.lastMessageAt ??
        meta?.lastInteractionAt ??
        meta?.updatedAt ??
        tasks.reduce((a, t) => Math.max(a, t.endedAt ?? t.startedAt ?? t.createdAt ?? 0), 0) ??
        null;
      const hasRunning = live || tasks.some((t) => t.state === 'running') || children.some((c) => c.state === 'running');
      const st: UnitState = hasRunning ? 'running' : 'idle';
      const label = meta?.groupChannel || meta?.channel || surface || '';
      const named = prettyName(meta?.displayName) || cronNameFor(key) || tr.prompt;
      // à défaut de nom propre, on reprend le titre de la première tâche (déjà tronqué)
      const title: Msg = named ? shortTitle(named, 70) : (tasks[0]?.title ?? shortTitle(key, 70));
      built.push({
        key,
        sessionId: meta?.sessionId ?? null,
        kind: kind === 'cron' ? 'cron' : 'main',
        title,
        subtitle: [label, meta?.chatType].filter(Boolean).join(' · ') || { k: 'session.generic' },
        channel: meta?.channel ?? surface,
        state: st,
        startedAt: meta?.startedAt ?? null,
        lastActivityAt: lastActivity || null,
        model: null,
        prompt: transcriptPrompt(tr),
        turns: tr.userTurns,
        res: r,
        usage,
        pids,
        tasks,
        children,
      });
    }

    // tâches de l'agent sans session rattachée (cron sans clé, etc.)
    const orphanTasks = (tasksByAgent.get(cfg.id) ?? []).filter(
      (t) => !(t.child_session_key || t.owner_key || t.requester_session_key),
    );
    const crons = cronsByAgent.get(cfg.id) ?? [];
    if (orphanTasks.length || crons.length) {
      const tasks = [...orphanTasks.map((t) => toTaskNode(t, ZERO_RES)), ...crons.map(cronNode)];
      const running = tasks.some((t) => t.state === 'running');
      built.push({
        key: `agent:${cfg.id}:__scheduler`,
        sessionId: null,
        kind: 'cron',
        title: { k: 'session.scheduler' },
        subtitle: { k: 'session.cronJobs', p: { n: crons.length } },
        channel: 'cron',
        state: running ? 'running' : 'scheduled',
        startedAt: null,
        lastActivityAt: tasks.reduce((a, t) => Math.max(a, t.startedAt ?? 0), 0) || null,
        model: null,
        prompt: null,
        turns: 0,
        res: ZERO_RES,
        usage: null,
        pids: [],
        tasks,
        children: [],
      });
    }

    // jobs détachés de l'agent : tout ce qui tourne, plus les fins des 2 dernières heures
    const jobs = (jobsByAgent.get(cfg.id) ?? []).filter((j) => {
      if (j.pids.length || j.activeState === 'active' || j.activeState === 'activating') return true;
      const end = j.endedAt ?? j.startedAt ?? 0;
      return end > 0 && now - end < RECENT_JOB_MS;
    });
    const detached = detachedByAgent.get(cfg.id) ?? [];
    if (jobs.length || detached.length) {
      const jobNodes = [
        ...jobs.map((j) => systemdJobNode(j, res(j.pids, procs))),
        ...detached.map((d) => detachedJobNode(d, res(d.pids, procs))),
      ];
      const jobRes = jobNodes.reduce((a, t) => addRes(a, t.res), ZERO_RES);
      const jobsRunning = jobNodes.some((t) => t.state === 'running');
      built.push({
        key: `agent:${cfg.id}:__jobs`,
        sessionId: null,
        kind: 'main',
        title: { k: 'session.bgJobs' },
        subtitle: { k: 'session.bgJobsSub', p: { n: jobNodes.filter((t) => t.state === 'running').length } },
        channel: 'systemd',
        state: jobsRunning ? 'running' : 'idle',
        startedAt: jobNodes.reduce<number | null>(
          (a, t) => (t.startedAt && (a === null || t.startedAt < a) ? t.startedAt : a),
          null,
        ),
        lastActivityAt: jobNodes.reduce((a, t) => Math.max(a, t.endedAt ?? t.startedAt ?? 0), 0) || null,
        model: null,
        prompt: null,
        turns: 0,
        res: jobRes,
        usage: null,
        pids: [...jobs.flatMap((j) => j.pids), ...detached.flatMap((d) => d.pids)],
        tasks: jobNodes,
        children: [],
      });
    }

    built.sort((a, b) => {
      if (a.state === 'running' && b.state !== 'running') return -1;
      if (b.state === 'running' && a.state !== 'running') return 1;
      return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
    });

    const walk = (nodes: SessionNode[], fn: (n: SessionNode) => void) => {
      for (const n of nodes) {
        fn(n);
        walk(n.children, fn);
      }
    };
    let agentRes = res(agentLoosePids.get(cfg.id) ?? [], procs);
    let live = 0;
    let subs = 0;
    let runningTasks = 0;
    let tasks24h = 0;
    let failed24h = 0;
    let lastAct = 0;
    walk(built, (n) => {
      agentRes = addRes(agentRes, n.res);
      if (n.state === 'running') live++;
      if (n.kind === 'subagent') subs++;
      lastAct = Math.max(lastAct, n.lastActivityAt ?? 0);
      for (const t of n.tasks) {
        if (t.state === 'running') runningTasks++;
        if ((t.createdAt ?? 0) > now - RECENT) tasks24h++;
        if ((t.state === 'failed' || t.state === 'killed') && (t.createdAt ?? 0) > now - RECENT) failed24h++;
      }
    });

    const st: UnitState = agentRes.procs > 0 || live > 0 ? 'running' : 'idle';
    agents.push({
      id: cfg.id,
      name: cfg.name,
      workspace: cfg.workspace,
      model: cfg.model,
      state: st,
      res: agentRes,
      // somme des origines distinctes, pas de l'arbre : un parent et sa tâche déléguée
      // renvoient le même total, les sommer le compterait deux fois
      usage: sumTokens(tokenByOrigin.values()),
      lastActivityAt: lastAct || null,
      stats: {
        liveSessions: live,
        sessions: built.length,
        subagents: subs,
        runningTasks,
        tasks24h,
        failed24h,
      },
      sessions: built,
    });
  }

  agents.sort((a, b) => {
    if (a.state === 'running' && b.state !== 'running') return -1;
    if (b.state === 'running' && a.state !== 'running') return 1;
    return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
  });

  // --- process bruts (onglet système)
  const procList: ProcInfo[] = [];
  for (const p of procs.values()) {
    if (p.cpuPct < 0.5 && p.rssMb < 60) continue;
    let kind: ProcInfo['kind'] = 'other';
    let label: Msg = p.comm;
    if (p.pid === gatewayPid) {
      kind = 'gateway';
      label = { k: 'proc.gateway' };
    } else if (runtimeRoots.has(p.pid)) {
      kind = 'agent-cli';
      const rp = runtimeProcs.find((r) => r.pid === p.pid);
      label = { k: 'proc.runtime', p: { id: rp?.agentId ?? '?' } };
    } else if (/mcp/i.test(p.cmd)) {
      kind = 'mcp';
      label = { k: 'proc.mcp' };
    } else if (/chrome/.test(p.comm)) {
      kind = 'browser';
      label = { k: 'proc.browser' };
    } else if (claimed.has(p.pid)) {
      kind = 'child';
    }
    procList.push({
      pid: p.pid,
      ppid: p.ppid,
      comm: p.comm,
      cmd: p.cmd.slice(0, 160),
      cpuPct: p.cpuPct,
      rssMb: p.rssMb,
      startedAt: p.startedAt,
      kind,
      label,
    });
  }
  procList.sort((a, b) => b.cpuPct - a.cpuPct || b.rssMb - a.rssMb);

  const otherPids = [...procs.keys()].filter((pid) => !claimed.has(pid));
  const mem = readMemInfo();
  const load = os.loadavg() as [number, number, number];

  let liveSessions = 0;
  let runningTasks = 0;
  let subagentsLive = 0;
  for (const a of agents) {
    liveSessions += a.stats.liveSessions;
    runningTasks += a.stats.runningTasks;
    const walk = (ns: SessionNode[]) => {
      for (const n of ns) {
        if (n.kind === 'subagent' && n.state === 'running') subagentsLive++;
        walk(n.children);
      }
    };
    walk(a.sessions);
  }

  // accesseur synchrone : rend le dernier relevé connu, rafraîchit en arrière-plan
  const plan = getPlanUsage();
  const snapshot: Snapshot = {
    build: process.env.NEXT_PUBLIC_BUILD_ID ?? null,
    ts: now,
    collectMs: Date.now() - t0,
    host: {
      hostname: os.hostname(),
      cores: os.cpus().length,
      cpuPct: getHostCpuPct(),
      cpuTempC: readCpuTempC(),
      load,
      uptimeSec: Math.round(os.uptime()),
      ...mem,
    },
    gateway: {
      pid: gatewayPid,
      up: gatewayPid !== null,
      uptimeSec: gatewayUptime,
      res: gatewayRes,
      port: gatewayPort,
      version: null,
    },
    plan,
    chatgpt: getChatGptUsage(),
    modelUsage: getModelUsage(plan),
    agents,
    system: {
      browser: res(browserPids, procs),
      other: res(otherPids, procs),
    },
    totals: {
      agents: agents.length,
      activeAgents: agents.filter((a) => a.state === 'running').length,
      liveSessions,
      runningTasks,
      subagentsLive,
    },
    procs: procList.slice(0, 60),
    warnings,
  };

  const graph = buildGraph({
    now,
    agents,
    procs,
    gateway: { pid: gatewayPid, ownPids: gatewayOwn, res: gatewayRes, port: gatewayPort, uptimeSec: gatewayUptime },
    browserPids,
    runtimes: graphRuntimes,
    looseByAgent: agentLoosePids,
    workUnits: collectWorkUnits(now),
  });
  return { snapshot: REDACT ? redactSnapshot(snapshot) : snapshot, graph };
}
