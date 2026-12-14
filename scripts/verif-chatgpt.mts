// node scripts/verif-chatgpt.mts — aucun appel réseau ni lecture de session réelle.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatGptLimits, getChatGptUsage, refreshChatGpt } from '../lib/chatgpt-usage.ts';

const now = Date.now();
assert.deepEqual(chatGptLimits([
  { label: 'Day', usedPercent: 1 },
  { label: 'Week', usedPercent: NaN },
  { label: '5h', usedPercent: 101 },
  { label: 'Week', usedPercent: 88, resetAt: now - 1 },
], now), []);
assert.equal(chatGptLimits([{ label: 'Week', usedPercent: 0 }], now)[0].percent, 0);

const dir = await mkdtemp(join(tmpdir(), 'monitor-test-'));
try {
  process.env.CODEX_HOME = dir;
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture' } }));
  let calls = 0;
  const reset = Math.floor(now / 1000) + 3600;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({
      email: 'private@example.test',
      rate_limit: {
        primary_window: { limit_window_seconds: 604800, used_percent: 7, reset_at: reset + 86400 },
        secondary_window: { limit_window_seconds: 18000, used_percent: 46, reset_at: reset },
      },
    });
  };
  process.env.MONITOR_PLAN_USAGE = '0';
  assert.equal(getChatGptUsage(), null);
  await refreshChatGpt();
  assert.equal(calls, 0);
  process.env.MONITOR_PLAN_USAGE = '1';
  await Promise.all([refreshChatGpt(), refreshChatGpt()]);
  const usage = getChatGptUsage();
  assert.deepEqual(usage?.limits.map(l => [l.group, l.percent, l.resetsAt]), [
    ['weekly', 7, (reset + 86400) * 1000], ['session', 46, reset * 1000],
  ]);
  assert.doesNotMatch(JSON.stringify(usage), /fixture|private/);
  assert.equal(calls, 1);
  Date.now = () => now + 3600_000;
  globalThis.fetch = async () => new Response(null, { status: 429 });
  await refreshChatGpt();
  assert.ok(getChatGptUsage()?.error);
  assert.deepEqual(getChatGptUsage()?.limits.map(l => l.group), ['weekly']);
  console.log('OK: fenêtres, pourcentages, reset, cache, désactivation, confidentialité et 429');
} finally {
  await rm(dir, { recursive: true, force: true });
}
