import type { UnitState } from './types';

/**
 * Lignes `subagent_runs` (OpenClaw >= 2026.9.2) et état affiché d'un sous-agent.
 *
 * Fonctions pures, sans dépendance hors des types : `scripts/verif-sous-agents.mts` les exerce
 * hors du serveur (suppression de types native de Node).
 */

export type SubagentRow = {
  run_id: string;
  child_session_key: string;
  requester_session_key: string;
  task: string;
  task_name: string | null;
  label: string | null;
  model: string | null;
  workspace_dir: string | null;
  spawn_mode: string | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  ended_reason: string | null;
  pause_reason: string | null;
};

/** Six colonnes, tout le détail est passé dans le blob `payload_json`. */
export type SubagentDbRow = {
  run_id: string;
  child_session_key: string | null;
  requester_session_key: string | null;
  created_at: number;
  payload_json: string | null;
};

function parseJson(raw: unknown): any {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
const asNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const asStr = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Charge utile du run. Certaines lignes, réécrites par OpenClaw à la remise du compte rendu au
 * parent, ne portent plus que `{ parentCompletion: { …le run complet… } }` : sans ce repli, ni
 * titre, ni fin, ni raison ne sont lus, et le sous-agent ressort « unknown » sans titre — quel
 * que soit son âge, puisque la fenêtre de `readDb` garde toute ligne sans `ended_at`. Le bloc
 * imbriqué n'est pris que s'il décrit bien ce run (même `runId` ou même session fille) ; les
 * champs de premier niveau l'emportent.
 */
export function subagentPayload(r: Pick<SubagentDbRow, 'run_id' | 'child_session_key' | 'payload_json'>): Record<string, any> {
  const p = parseJson(r.payload_json);
  if (!isObj(p)) return {};
  const nested = p.parentCompletion;
  if (isObj(nested) && (nested.runId === r.run_id || (!!r.child_session_key && nested.childSessionKey === r.child_session_key))) {
    return { ...nested, ...p };
  }
  return p;
}

/** Reconstruit `SubagentRow` à partir d'une ligne de `subagent_runs`. */
export function toSubagentRow(r: SubagentDbRow): SubagentRow {
  const p = subagentPayload(r);
  const exec = isObj(p.execution) ? p.execution : {};
  const outcome = isObj(exec.outcome) ? exec.outcome : {};
  const completion = isObj(p.completion) ? p.completion : {};
  // fin du run : l'exécution d'abord, puis son issue, puis la capture du compte rendu
  const terminal = exec.status === 'terminal';
  const ended =
    asNum(exec.endedAt) ?? asNum(outcome.endedAt) ?? (terminal ? (asNum(completion.capturedAt) ?? asNum(p.cleanupCompletedAt)) : null);
  const reason = asStr(p.endedReason) ?? (outcome.status === 'error' ? 'subagent-error' : outcome.status === 'ok' ? 'subagent-complete' : null);
  return {
    run_id: r.run_id,
    child_session_key: r.child_session_key ?? asStr(p.childSessionKey) ?? '',
    requester_session_key: r.requester_session_key ?? asStr(p.requesterSessionKey) ?? '',
    task: asStr(p.task) ?? '',
    task_name: asStr(p.taskName),
    label: asStr(p.label),
    model: asStr(p.model),
    workspace_dir: asStr(p.workspaceDir),
    spawn_mode: asStr(p.spawnMode),
    created_at: r.created_at,
    started_at: asNum(exec.startedAt) ?? asNum(p.sessionStartedAt),
    ended_at: ended,
    ended_reason: reason,
    pause_reason: null, // aucun équivalent dans le nouveau schéma
  };
}

/** Sans fin connue ni process, un sous-agent est présumé encore en cours pendant ce temps. */
export const SUBAGENT_PRESUMED_RUNNING_MS = 12 * 3600 * 1000;

/**
 * État d'un sous-agent. `expired` : ni process, ni fin enregistrée, et lancé depuis plus de
 * `SUBAGENT_PRESUMED_RUNNING_MS` — il ne tourne plus, mais la base ne dit plus comment il a
 * fini. Il est montré terminé, « détail expiré », plutôt qu'en état inconnu.
 */
export function subagentState(s: SubagentRow, live: boolean, now: number): { state: UnitState; expired: boolean } {
  if (live) return { state: 'running', expired: false };
  if (s.pause_reason) return { state: 'paused', expired: false };
  if (!s.ended_at) {
    return now - s.created_at < SUBAGENT_PRESUMED_RUNNING_MS ? { state: 'running', expired: false } : { state: 'done', expired: true };
  }
  if (/kill|timeout|abort|cancel/i.test(s.ended_reason ?? '')) return { state: 'killed', expired: false };
  if (/error|fail/i.test(s.ended_reason ?? '')) return { state: 'failed', expired: false };
  return { state: 'done', expired: false };
}

/** Texte de titre d'un sous-agent : libellé, nom de tâche, énoncé ; `null` si la base n'a rien. */
export function subagentTitleText(s: SubagentRow): string | null {
  return s.label || s.task_name || s.task || null;
}
