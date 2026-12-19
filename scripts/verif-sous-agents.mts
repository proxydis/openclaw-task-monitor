import assert from 'node:assert/strict';
import {
  SUBAGENT_PRESUMED_RUNNING_MS,
  subagentPayload,
  subagentState,
  subagentTitleText,
  toSubagentRow,
  type SubagentDbRow,
} from '../lib/subagent-row.ts';

/**
 * Vérification hors serveur de `lib/subagent-row.ts` : lecture des lignes `subagent_runs`, y
 * compris celles dont tout le run est imbriqué sous `parentCompletion` (forme observée dans une
 * base OpenClaw réelle, identifiants et contenus fictifs), et état affiché d'un sous-agent.
 * `node scripts/verif-sous-agents.mts`
 */

let ok = 0;
const check = (name: string, fn: () => void) => {
  fn();
  ok++;
  console.log(`ok  ${name}`);
};

const H = 3_600_000;
const T0 = Date.parse('2026-11-27T18:26:15Z');
const NOW = Date.parse('2026-12-19T12:00:00Z');

const run = {
  runId: 'run-1',
  childSessionKey: 'agent:agent-a:subagent:0a1b2c3d-0000-0000-0000-000000000000',
  requesterSessionKey: 'agent:agent-a:main',
  task: 'Tâche de démonstration, un seul sujet.',
  taskName: 'demo-synthese',
  label: 'Démonstration : synthèse',
  model: 'anthropic/claude-opus',
  spawnMode: 'run',
  createdAt: T0,
  sessionStartedAt: T0 + 50,
  execution: {
    status: 'terminal',
    startedAt: T0 + 76,
    endedAt: T0 + 270_584,
    outcome: { status: 'ok', startedAt: T0 + 76, endedAt: T0 + 270_584, elapsedMs: 270_508 },
  },
  completion: { required: true, resultText: '…', capturedAt: T0 + 270_584 },
  endedReason: 'subagent-complete',
  cleanupCompletedAt: T0 + 270_879,
};

const row = (payload: unknown, over: Partial<SubagentDbRow> = {}): SubagentDbRow => ({
  run_id: 'run-1',
  child_session_key: run.childSessionKey,
  requester_session_key: run.requesterSessionKey,
  created_at: T0,
  payload_json: typeof payload === 'string' ? payload : JSON.stringify(payload),
  ...over,
});

check('ligne ordinaire : titre, fin, raison lus au premier niveau', () => {
  const s = toSubagentRow(row(run));
  assert.equal(s.label, run.label);
  assert.equal(s.task_name, 'demo-synthese');
  assert.equal(s.ended_at, T0 + 270_584);
  assert.equal(s.ended_reason, 'subagent-complete');
  assert.equal(s.started_at, T0 + 76);
  assert.deepEqual(subagentState(s, false, NOW), { state: 'done', expired: false });
});

check('ligne réécrite `{ parentCompletion: … }` : titre et état réels, plus « unknown » sans titre', () => {
  const s = toSubagentRow(row({ parentCompletion: run }));
  assert.equal(s.label, run.label);
  assert.equal(subagentTitleText(s), run.label);
  assert.equal(s.ended_at, T0 + 270_584);
  assert.equal(s.ended_reason, 'subagent-complete');
  assert.equal(s.model, 'anthropic/claude-opus');
  assert.equal(s.spawn_mode, 'run');
  const st = subagentState(s, false, NOW);
  assert.equal(st.state, 'done');
  assert.equal(st.expired, false);
});

check('ligne réécrite en échec : « failed » depuis endedReason ou, à défaut, l\'issue de l\'exécution', () => {
  const err = { ...run, endedReason: 'subagent-error', execution: { ...run.execution, outcome: { status: 'error', error: 'limit' } } };
  assert.equal(subagentState(toSubagentRow(row({ parentCompletion: err })), false, NOW).state, 'failed');
  const { endedReason: _drop, ...noReason } = err;
  const s = toSubagentRow(row({ parentCompletion: noReason }));
  assert.equal(s.ended_reason, 'subagent-error');
  assert.equal(subagentState(s, false, NOW).state, 'failed');
});

check('bloc imbriqué d\'un autre run : ignoré, le premier niveau l\'emporte', () => {
  const other = { ...run, runId: 'autre', childSessionKey: 'agent:x:subagent:autre', label: 'parent' };
  assert.deepEqual(subagentPayload(row({ parentCompletion: other })), { parentCompletion: other });
  const mixed = subagentPayload(row({ parentCompletion: run, label: 'premier niveau' }));
  assert.equal(mixed.label, 'premier niveau');
  assert.equal(mixed.taskName, 'demo-synthese');
  // rattaché par la session fille quand le runId manque
  const { runId: _r, ...noId } = run;
  assert.equal(subagentPayload(row({ parentCompletion: noId })).label, run.label);
});

check('fin absente mais exécution terminale : capture du compte rendu, sinon fin du nettoyage', () => {
  const { endedAt: _e, outcome: _o, ...exec } = run.execution;
  const s = toSubagentRow(row({ ...run, execution: exec }));
  assert.equal(s.ended_at, run.completion.capturedAt);
  const s2 = toSubagentRow(row({ ...run, execution: exec, completion: {} }));
  assert.equal(s2.ended_at, run.cleanupCompletedAt);
  // non terminale : pas de fin inventée
  const s3 = toSubagentRow(row({ ...run, execution: { status: 'running', startedAt: T0 } }));
  assert.equal(s3.ended_at, null);
});

check('vraiment rien : présumé en cours 12 h, puis « terminé, détail expiré », jamais « unknown »', () => {
  const s = toSubagentRow(row('{}'));
  assert.equal(subagentTitleText(s), null);
  assert.deepEqual(subagentState(s, false, T0 + SUBAGENT_PRESUMED_RUNNING_MS - 1), { state: 'running', expired: false });
  assert.deepEqual(subagentState(s, false, T0 + SUBAGENT_PRESUMED_RUNNING_MS + 1), { state: 'done', expired: true });
  assert.deepEqual(subagentState(s, false, NOW), { state: 'done', expired: true });
  assert.equal(toSubagentRow(row('pas du json')).task, '');
  assert.equal(toSubagentRow(row(null as unknown as string, { payload_json: null })).label, null);
});

check('process vivant, pause, tué, échoué', () => {
  const s = toSubagentRow(row('{}'));
  assert.equal(subagentState(s, true, NOW).state, 'running');
  assert.equal(subagentState({ ...s, pause_reason: 'x' }, false, NOW).state, 'paused');
  const ended = { ...s, ended_at: T0 + H };
  assert.equal(subagentState({ ...ended, ended_reason: 'subagent-timeout' }, false, NOW).state, 'killed');
  assert.equal(subagentState({ ...ended, ended_reason: 'subagent-killed' }, false, NOW).state, 'killed');
  assert.equal(subagentState({ ...ended, ended_reason: 'subagent-error' }, false, NOW).state, 'failed');
  assert.equal(subagentState({ ...ended, ended_reason: 'subagent-complete' }, false, NOW).state, 'done');
});

check('titre : libellé, puis nom de tâche, puis énoncé', () => {
  const s = toSubagentRow(row(run));
  assert.equal(subagentTitleText({ ...s, label: null }), 'demo-synthese');
  assert.equal(subagentTitleText({ ...s, label: null, task_name: null }), run.task);
});

console.log(`\n${ok} vérifications passées`);
