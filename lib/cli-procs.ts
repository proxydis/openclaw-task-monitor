/**
 * Process d'agents CLI (`claude`, `codex`, `gemini`) visibles comme tâches, quel que soit leur
 * lanceur : session OpenClaw, job `systemd-run`, script de chaîne lancé à la main, `run-lot.sh`, terminal.
 *
 * Depuis le 16/12, le travail délégué ne passe plus par les sous-agents OpenClaw (`subagent_runs`)
 * mais par des `claude --print` lancés directement. Le graphe ne les voyait que si un lanceur
 * connu les revendiquait (lot reconnu, unité attribuable à un agent) : un `claude` lancé dans une
 * unité `systemd-run` au nom libre, ou dans un terminal, était invisible. Ce module dit, à partir de
 * la seule ligne de commande déjà lue par `procs.ts` (aucun autre contenu lu), quels process sont
 * des agents CLI « racines » (pas lancés par un autre agent CLI), et comment les nommer.
 *
 * Pur : aucune dépendance, aucun accès disque. `buildGraph` lui fournit le cgroup et le répertoire
 * de travail ; `scripts/verif-coherence.mts` l'exerce.
 */

export type CliName = 'claude' | 'codex' | 'gemini';

type ProcLike = { pid: number; ppid: number; cmd: string };

const CLI = new Set<string>(['claude', 'codex', 'gemini']);
const RUNNERS = new Set<string>(['node', 'nodejs', 'bun', 'deno']);
const base = (s: string | undefined): string => (s ?? '').split('/').pop() ?? '';

/** Agent CLI lancé par cette ligne de commande (`/…/bin/claude --print …`, `node /…/codex …`), sinon `null`. */
export function cliName(cmd: string): CliName | null {
  const argv = cmd.split(' ');
  const a0 = base(argv[0]);
  if (CLI.has(a0)) return a0 as CliName;
  if (RUNNERS.has(a0)) {
    const a1 = base(argv[1]);
    if (CLI.has(a1)) return a1 as CliName;
  }
  return null;
}

/**
 * Agents CLI racines : ceux dont aucun ancêtre n'est un agent CLI (un `claude` lancé par l'outil
 * d'un autre `claude` fait partie de la passe de son parent). Triés par pid.
 */
export function topCliPids(procs: Map<number, ProcLike>): number[] {
  const out: number[] = [];
  for (const p of procs.values()) {
    if (!cliName(p.cmd)) continue;
    let nested = false;
    const seen = new Set<number>([p.pid]);
    for (let q = procs.get(p.ppid); q && !seen.has(q.pid); q = procs.get(q.ppid)) {
      seen.add(q.pid);
      if (cliName(q.cmd)) {
        nested = true;
        break;
      }
    }
    if (!nested) out.push(p.pid);
  }
  return out.sort((a, b) => a - b);
}

/** Identifiant de session du CLI Claude porté par la ligne de commande (reprise ou session neuve). */
export function cliSessionIdOfCmd(cmd: string): string | null {
  const m = cmd.match(/--(?:resume|session-id)[\s=]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return m ? m[1] : null;
}

/**
 * Ancre de groupe d'OpenClaw (>= 2026.12) : `node …/service-child-group-anchor.js`, simple enveloppe
 * intercalée entre la gateway et chaque commande qu'elle lance (session d'agent, mais aussi shell de
 * l'outil exec). Ce n'est jamais un travail en soi.
 */
export function isGroupAnchor(cmd: string): boolean {
  const argv = cmd.split(' ');
  if (!RUNNERS.has(base(argv[0]))) return false;
  return base(argv.slice(1).find((a) => a && !a.startsWith('-'))) === 'service-child-group-anchor.js';
}

const SHELLS = /^-?(ba|da|z|k|fi)?sh$/;

/** Process interne d'OpenClaw qui peut s'intercaler sous la gateway (worker de lancement, ancre). */
const isOpenclawRelay = (cmd: string): boolean =>
  RUNNERS.has(base(cmd.split(' ')[0])) && !cliName(cmd) && /\/openclaw\/dist\//.test(cmd);

/**
 * Process d'exécution des sessions d'agents → leur ancre (`null` sans ancre). Trois lancements :
 *
 *  - ancien : drapeau `openclaw-cli-system-prompt`, ou CLI enfant direct de la gateway ;
 *  - OpenClaw >= 2026.12 : gateway → [workers d'OpenClaw] → ancre → CLI.
 *
 * Un shell dans la chaîne la rompt : `ancre → bash → claude --print` est une commande lancée par un
 * agent, pas sa session. L'ancre peut aussi adopter un `claude --print` détaché dont le shell est
 * mort : seul son premier enfant compte, et un `claude` doit porter un identifiant de session.
 */
export function gatewayRuntimes(procs: Map<number, ProcLike & { startedAt: number }>, gatewayPid: number | null): Map<number, number | null> {
  const underGateway = (pid: number): boolean => {
    const seen = new Set<number>();
    for (let q = procs.get(pid); q && !seen.has(q.pid); q = procs.get(q.ppid)) {
      if (q.pid === gatewayPid) return true;
      if (!isOpenclawRelay(q.cmd)) return false;
      seen.add(q.pid);
    }
    return false;
  };
  const out = new Map<number, number | null>();
  /** ancre → son plus ancien enfant : la commande qu'elle a lancée */
  const first = new Map<number, ProcLike & { startedAt: number }>();
  for (const p of procs.values()) {
    const parent = procs.get(p.ppid);
    if (parent && isGroupAnchor(parent.cmd)) {
      const f = first.get(parent.pid);
      if (!f || p.startedAt < f.startedAt || (p.startedAt === f.startedAt && p.pid < f.pid)) first.set(parent.pid, p);
    }
    const direct =
      gatewayPid !== null && p.ppid === gatewayPid && /\/(claude|codex|gemini)\b/.test(p.cmd) && !SHELLS.test(base(p.cmd.split(' ')[0]));
    if (direct || /openclaw-cli-system-prompt/.test(p.cmd)) out.set(p.pid, null);
  }
  for (const [anchor, p] of first) {
    const name = cliName(p.cmd);
    const isSession = name !== null && (name !== 'claude' || cliSessionIdOfCmd(p.cmd) !== null);
    if (out.has(p.pid) || (isSession && underGateway(anchor))) out.set(p.pid, anchor);
  }
  return out;
}

/** Drapeaux du CLI qui prennent une valeur : la valeur n'est pas le prompt. */
const VALUE_FLAGS = new Set([
  '--permission-mode',
  '--settings',
  '--model',
  '--effort',
  '--mcp-config',
  '--resume',
  '-r',
  '--session-id',
  '--output-format',
  '--input-format',
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--add-dir',
  '--append-system-prompt',
  '--system-prompt',
  '--max-turns',
  '--fallback-model',
  '--agents',
  '--setting-sources',
  '--plugin-dir',
  '--name',
]);

/** Drapeaux à valeur propres à codex (`-p` y est `--profile`, pas `--print`). */
const CODEX_VALUE_FLAGS = new Set(['-c', '--config', '-m', '-s', '--sandbox', '-a', '--ask-for-approval', '-C', '--cd', '-p', '--profile', '-i', '--image', '--listen', '--port']);

/** Sous-commandes qui ne portent pas de prompt : le process est un serveur ou un outil du CLI. */
const SERVICE_SUBCOMMANDS = /^(app-server|mcp-server|mcp|serve|proto|login|logout|doctor|update|config|install|setup-token|plugin|migrate-installer|completion)$/;

const PROMPT_HEAD_MAX = 90;

/** Début lisible d'un prompt : première ligne non vide, blancs réduits, au plus `max` caractères. */
export function promptHead(text: string, max = PROMPT_HEAD_MAX): string {
  const line =
    text
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/**
 * Prompt passé sur la ligne de commande (`claude --print "<prompt>"`, `claude "<prompt>"`), sinon
 * `null` (prompt lu sur l'entrée standard, session interactive, `--resume`). Les arguments ont été
 * joints par des espaces par `procs.ts` : on prend le texte qui suit `--print`/`-p` s'il ne commence
 * pas par un drapeau, sinon le premier argument positionnel après les drapeaux connus.
 */
export function cliPrompt(cmd: string): string | null {
  return scanArgs(cmd).prompt;
}

/** Sous-commande de service (`codex app-server`, `claude mcp serve`), sinon `null`. */
export function cliService(cmd: string): string | null {
  return scanArgs(cmd).service;
}

function scanArgs(cmd: string): { prompt: string | null; service: string | null } {
  const argv = cmd.split(' ');
  const first = RUNNERS.has(base(argv[0])) ? 2 : 1;
  const codex = cliName(cmd) === 'codex';
  const none = { prompt: null, service: null };
  let i = first;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '') {
      i++;
      continue;
    }
    if (!codex && (a === '--print' || a === '-p')) {
      const rest = argv.slice(i + 1).join(' ').trim();
      if (rest && !rest.startsWith('-')) return { prompt: rest, service: null };
      i++;
      continue;
    }
    if (a.startsWith('-')) {
      i++;
      if (!(codex ? CODEX_VALUE_FLAGS : VALUE_FLAGS).has(a) || a.includes('=') || i >= argv.length) continue;
      // valeur JSON (`--settings {"hooks":…"python3 /…/garde.py"…}`) : coupée par ses espaces, on
      // la consomme jusqu'à l'équilibre des accolades
      let depth = 0;
      do {
        for (const ch of argv[i]) depth += ch === '{' || ch === '[' ? 1 : ch === '}' || ch === ']' ? -1 : 0;
        i++;
      } while (depth > 0 && i < argv.length);
      continue;
    }
    // sous-commande du CLI (`claude mcp serve`, `codex app-server`) : pas un prompt
    if (SERVICE_SUBCOMMANDS.test(a)) return { prompt: null, service: a };
    if ((a === 'exec' || a === 'e') && codex) {
      i++;
      continue;
    }
    return { prompt: argv.slice(i).join(' ').trim() || null, service: null };
  }
  return none;
}

/** Unité ou scope systemd d'un process, d'après la première ligne de `/proc/<pid>/cgroup`. */
export function launcherOfCgroup(line: string): { unit: string | null; scope: string | null } {
  const parts = line.trim().split('/');
  const unit = [...parts].reverse().find((s) => s.endsWith('.service')) ?? null;
  const scope = [...parts].reverse().find((s) => s.endsWith('.scope')) ?? null;
  const clean = (s: string | null) => (s ? s.replaceAll('\\x2d', '-') : null);
  return { unit: clean(unit), scope: clean(scope) };
}

/** Lanceur lisible : unité sans `.service` (`lot-demo-impl`), sinon scope (`session-2`), sinon `null`. */
export function launcherLabel(unit: string | null, scope: string | null): string | null {
  if (unit) return unit.replace(/\.service$/, '');
  if (scope) return scope.replace(/\.scope$/, '');
  return null;
}

/** Durée compacte, neutre en langue : `35s`, `42min`, `3h07`, `2j04h`. */
export function compactDur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, '0')}`;
  return `${Math.floor(h / 24)}j${String(h % 24).padStart(2, '0')}h`;
}

/** Répertoire de travail lisible : `~/…` et les trois derniers segments au plus. */
export function cwdLabel(cwd: string, home: string): string {
  let p = cwd;
  if (home && (p === home || p.startsWith(`${home}/`))) p = `~${p.slice(home.length)}`;
  const seg = p.split('/').filter(Boolean);
  return seg.length > 3 ? `…/${seg.slice(-3).join('/')}` : p;
}
