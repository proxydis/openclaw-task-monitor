import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { PlanLimit, PlanUsage } from './types';

const MINUTE = 60_000;
const empty: PlanUsage = { fetchedAt: null, limits: [], error: null, planLabel: null };

// Ne jamais transmettre au navigateur la réponse brute (identité, facturation…).
type Window = { label?: string; usedPercent?: number; resetAt?: number };

export function chatGptLimits(windows: Window[], now: number): PlanLimit[] {
  const limits: PlanLimit[] = [];
  for (const w of windows) {
    const group = w?.label === 'Week' ? 'weekly' : w?.label === '5h' ? 'session' : null;
    const value = w?.usedPercent;
    if (!group || typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) continue;
    if (limits.some((l) => l.group === group)) continue;
    const resetsAt = typeof w.resetAt === 'number' && Number.isFinite(w.resetAt) ? w.resetAt : null;
    if (resetsAt !== null && resetsAt <= now) continue;
    limits.push({
      id: 'chatgpt:' + group, group, kind: group === 'weekly' ? 'weekly_all' : 'session',
      label: { k: group === 'weekly' ? 'plan.chatgptWeekly' : 'plan.chatgptSession' },
      percent: Math.round(value), resetsAt, isActive: true, severity: value >= 90 ? 'warning' : 'normal',
    });
  }
  return limits;
}

// OpenClaw gère lui-même le renouvellement de sa session. Repli si le CLI Codex
// n'est pas connecté : ne jamais essayer de renouveler son jeton à sa place.
async function gatewayUsage(): Promise<PlanUsage> {
  const bin = path.dirname(process.execPath);
  const { stdout } = await promisify(execFile)('openclaw', ['gateway', 'call', 'usage.status', '--json'], {
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH },
    timeout: 15_000,
  });
  const data = JSON.parse(stdout);
  const provider = data.providers?.find((p: { provider: string }) => ['openai', 'openai-codex'].includes(p.provider));
  if (!Array.isArray(provider?.windows) || !Number.isFinite(data.updatedAt)) throw new Error();
  return { ...empty, fetchedAt: data.updatedAt, limits: chatGptLimits(provider.windows, Date.now()) };
}

// L'appel ciblé évite de solliciter aussi les quotas Anthropic via usage.status.
async function readUsage(): Promise<PlanUsage> {
  const dir = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const raw = await readFile(path.join(dir, 'auth.json'), 'utf8').catch(() => null);
  const tokens = raw ? JSON.parse(raw)?.tokens : null;
  if (!tokens?.access_token) return gatewayUsage();
  const headers: Record<string, string> = { Authorization: 'Bearer ' + tokens.access_token, Accept: 'application/json' };
  if (tokens.account_id) headers['ChatGPT-Account-Id'] = tokens.account_id;
  const r = await fetch('https://chatgpt.com/backend-api/wham/usage', {
    headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  if (r.status === 401 || r.status === 403) return gatewayUsage();
  if (!r.ok) throw new Error();
  const rate = (await r.json()).rate_limit;
  const windows = [rate?.primary_window, rate?.secondary_window].map((w) => ({
    label: w?.limit_window_seconds === 604800 ? 'Week' : w?.limit_window_seconds === 18000 ? '5h' : undefined,
    usedPercent: w?.used_percent,
    resetAt: typeof w?.reset_at === 'number' ? w.reset_at * 1000 : undefined,
  }));
  const now = Date.now();
  return { ...empty, fetchedAt: now, limits: chatGptLimits(windows, now) };
}

// Cache commun à /state, /stream et /plan, y compris si Next sépare leurs modules.
type Cache = { usage: PlanUsage; started: number; pending?: Promise<void> };
const shared = globalThis as typeof globalThis & { monitorChatGpt?: Cache };
const cache: Cache = shared.monitorChatGpt ??= { usage: empty, started: 0 };

export function refreshChatGpt(force = true): Promise<void> {
  if (cache.pending) return cache.pending;
  const now = Date.now();
  const expired = cache.usage.limits.some((l) => l.resetsAt !== null && l.resetsAt <= now);
  const ttl = force ? MINUTE : cache.usage.error ? 10 * MINUTE : expired ? MINUTE : 5 * MINUTE;
  if (process.env.MONITOR_PLAN_USAGE === '0' || now - cache.started < ttl) return Promise.resolve();
  cache.started = now;
  cache.pending = readUsage().then((usage) => {
    if (!usage.limits.length) throw new Error();
    cache.usage = usage;
  }).catch(() => {
    cache.usage = { ...cache.usage, error: { k: 'plan.chatgptUnavailable' } };
  }).finally(() => { cache.pending = undefined; });
  return cache.pending;
}

export function getChatGptUsage(): PlanUsage | null {
  if (process.env.MONITOR_PLAN_USAGE === '0') return null;
  void refreshChatGpt(false);
  const now = Date.now();
  const usage = cache.usage;
  const limits = usage.limits.filter((l) => !l.resetsAt || l.resetsAt > now);
  return { ...usage, limits };
}
