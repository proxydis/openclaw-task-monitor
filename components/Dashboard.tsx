'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentNode,
  AgentShare,
  ModelShare,
  ModelUsage,
  PlanLimit,
  PlanUsage,
  ProcInfo,
  Res,
  SessionNode,
  Snapshot,
  TaskNode,
  TokenUsage,
  UnitState,
} from '@/lib/types';
import { agentStateLabel, stateLabel } from '@/lib/i18n';
import { LangProvider, LangSwitch, useI18n } from './LangProvider';
import { ago, agoRel, clock, dur, lvl, mb, mbShort, resetIn, share, tokens, tokensFull, usd, weekdayTime } from './format';
import CrabLogo from './CrabLogo';
import WorkTab from './WorkTab';
import { GraphDetail, GraphView, useGraph } from './GraphView';

// ------------------------------------------------------------------ flux

/**
 * Recharge la page quand le serveur a été redéployé sous un onglet resté ouvert : l'ancien
 * bundle ne connaît ni les nouvelles clés de traduction ni les nouveaux champs. Un seul
 * rechargement par identifiant serveur, pour qu'un écart persistant ne boucle jamais.
 */
function reloadIfStale(serverBuild: string | null | undefined): void {
  const mine = process.env.NEXT_PUBLIC_BUILD_ID;
  if (!serverBuild || !mine || serverBuild === mine) return;
  try {
    // un seul rechargement par identifiant serveur : si l'écart persiste après rechargement
    // (cache, identifiants incohérents), on s'abstient plutôt que de recharger en boucle
    if (window.sessionStorage.getItem('monitor.reload') === serverBuild) return;
    window.sessionStorage.setItem('monitor.reload', serverBuild);
  } catch {
    /* sessionStorage indisponible : on ne recharge pas, mieux vaut un onglet périmé qu'une boucle */
    return;
  }
  window.location.reload();
}

function useSnapshot() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [live, setLive] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const esRef = useRef<EventSource | null>(null);

  useEffect(() => {
    let stopped = false;
    let poll: ReturnType<typeof setInterval> | null = null;

    const startPolling = () => {
      if (poll) return;
      const tick = async () => {
        try {
          const r = await fetch('/api/state', { cache: 'no-store' });
          const j = await r.json();
          reloadIfStale(j.build);
          if (!stopped) {
            setSnap(j);
            setLive(true);
            setErr(null);
          }
        } catch (e: any) {
          if (!stopped) {
            setLive(false);
            setErr(String(e?.message ?? e));
          }
        }
      };
      tick();
      poll = setInterval(tick, 2500);
    };

    try {
      const es = new EventSource('/api/stream');
      esRef.current = es;
      es.onmessage = (ev) => {
        if (stopped) return;
        try {
          const next = JSON.parse(ev.data) as Snapshot;
          reloadIfStale(next.build);
          setSnap(next);
          setLive(true);
          setErr(null);
        } catch {
          /* trame partielle */
        }
      };
      es.onerror = () => {
        if (stopped) return;
        setLive(false);
        // EventSource retente seul ; filet de sécurité en polling
        startPolling();
      };
    } catch {
      startPolling();
    }

    return () => {
      stopped = true;
      esRef.current?.close();
      if (poll) clearInterval(poll);
    };
  }, []);

  return { snap, live, err };
}

// ------------------------------------------------------------------ limites du forfait

/** Horloge locale, pour que compte à rebours et « dernière mise à jour » restent vivants. */
function useNow(periodMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), periodMs);
    return () => clearInterval(id);
  }, [periodMs]);
  return now;
}

/**
 * Rafraîchissement forcé via `/api/plan`. La valeur obtenue est conservée localement
 * jusqu'à ce que le flux rapporte un relevé au moins aussi récent.
 */
function usePlan(snapPlan: PlanUsage | null) {
  const [forced, setForced] = useState<PlanUsage | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      const r = await fetch('/api/plan', { cache: 'no-store' });
      const j = (await r.json()) as PlanUsage | null;
      if (j) setForced(j);
    } catch {
      /* la carte garde le dernier relevé connu */
    } finally {
      setBusy(false);
    }
  }, []);

  const plan = useMemo(() => {
    if (!forced) return snapPlan;
    if (!snapPlan) return forced;
    return (snapPlan.fetchedAt ?? 0) >= (forced.fetchedAt ?? 0) ? snapPlan : forced;
  }, [snapPlan, forced]);

  return { plan, refresh, busy };
}

function PlanRow({ limit, now }: { limit: PlanLimit; now: number }) {
  const { lang, t: tr, m } = useI18n();
  const name = m(limit.label);
  // limite propre à un modèle et rien de consommé : le modèle n'a pas encore servi.
  // L'échéance existe malgré tout côté API, mais claude.ai affiche bien ce libellé-là.
  const unused = limit.kind === 'weekly_scoped' && limit.percent === 0;
  const sub = unused
    ? tr('plan.notUsedYet', { model: name })
    : resetIn(lang, limit.resetsAt, now);
  return (
    <div className="plan-row">
      <div className="plan-name">{name}</div>
      {sub ? <div className="plan-sub">{sub}</div> : null}
      <div className="plan-gauge">
        <span className="meter">
          <i className={lvl(limit.percent)} style={{ width: `${limit.percent}%` }} />
        </span>
        <span className="plan-pct">{tr('plan.percentUsed', { n: limit.percent })}</span>
      </div>
    </div>
  );
}

/** Choix d'interface mémorisé d'une visite à l'autre (lu après le montage : pas d'écart SSR). */
function usePersisted<T extends string>(key: string, initial: T, allowed: readonly T[]) {
  const [v, setV] = useState<T>(initial);
  useEffect(() => {
    try {
      const s = window.localStorage.getItem(key) as T | null;
      if (s && allowed.includes(s)) setV(s);
    } catch {
      /* localStorage indisponible */
    }
    // `allowed` est une constante de module
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const set = useCallback(
    (n: T) => {
      setV(n);
      try {
        window.localStorage.setItem(key, n);
      } catch {
        /* noop */
      }
    },
    [key],
  );
  return [v, set] as const;
}

const PLAN_TABS = ['limits', 'models', 'agents'] as const;
const MODEL_WINDOWS = ['session', 'weekly'] as const;
const MODEL_METRICS = ['cost', 'tokens'] as const;
type ModelMetric = (typeof MODEL_METRICS)[number];

/**
 * Palette catégorielle sombre (validée CVD et contraste ≥ 3:1 sur `--panel`). La couleur
 * suit le modèle ou l'agent, jamais son rang : les connus ont une case fixe, les autres
 * prennent les cases libres par ordre alphabétique, au-delà tout passe en gris.
 */
const MODEL_COLORS = ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#008300', '#9b6fe0'];
const MODEL_OTHER = '#64748b';
const KNOWN_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-fable-5-1'];
/** transcripts hors de tout workspace d'agent (`OTHER_AGENT` côté serveur) */
const OTHER_AGENT = '_other';

function paletteColors(ids: Iterable<string>, known: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set<number>();
  const rest: string[] = [];
  for (const id of new Set(ids)) {
    const k = known.indexOf(id);
    if (id === OTHER_AGENT) out.set(id, MODEL_OTHER);
    else if (k >= 0) {
      out.set(id, MODEL_COLORS[k]);
      used.add(k);
    } else rest.push(id);
  }
  const free = MODEL_COLORS.map((_, i) => i).filter((i) => !used.has(i));
  rest.sort().forEach((id, i) => out.set(id, i < free.length ? MODEL_COLORS[free[i]] : MODEL_OTHER));
  return out;
}

/** `claude-haiku-4-5` → « Haiku 4.5 ». */
function modelName(id: string): string {
  const [family, ...ver] = id.replace(/^claude-/, '').split('-');
  if (!family) return id;
  return `${family[0].toUpperCase()}${family.slice(1)}${ver.length ? ` ${ver.join('.')}` : ''}`;
}

type Share = ModelShare | AgentShare;

function shareTokens(s: Share): number {
  return s.in + s.out + s.cacheWrite + s.cacheRead;
}

function metricValue(s: Share, metric: ModelMetric): number | null {
  return metric === 'cost' ? s.cost : shareTokens(s);
}

/** Secteur d'anneau entre deux angles (radians, 0 = midi, sens horaire). */
function arcPath(a0: number, a1: number, R: number, r: number, c: number): string {
  const pt = (a: number, rad: number) => `${(c + rad * Math.sin(a)).toFixed(2)} ${(c - rad * Math.cos(a)).toFixed(2)}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M ${pt(a0, R)} A ${R} ${R} 0 ${large} 1 ${pt(a1, R)} L ${pt(a1, r)} A ${r} ${r} 0 ${large} 0 ${pt(a0, r)} Z`;
}

/**
 * Camembert de la consommation, par modèle ou par agent. Par agent, la fenêtre est figée à
 * la semaine : c'est la limite que les agents se partagent.
 */
function ModelUsageView({ usage, dim }: { usage: ModelUsage | null; dim: 'model' | 'agent' }) {
  const { lang, t: tr } = useI18n();
  const [winPref, setWinId] = usePersisted('monitor.models.window', 'weekly', MODEL_WINDOWS);
  const [metric, setMetric] = usePersisted<ModelMetric>('monitor.models.metric', 'cost', MODEL_METRICS);
  const [hover, setHover] = useState<string | null>(null);
  const byAgent = dim === 'agent';
  const winId = byAgent ? 'weekly' : winPref;

  const colors = useMemo(
    () =>
      byAgent
        ? paletteColors((usage?.windows ?? []).flatMap((w) => (w.agents ?? []).map((s) => s.agent)), [])
        : paletteColors((usage?.windows ?? []).flatMap((w) => w.models.map((s) => s.model)), KNOWN_MODELS),
    [usage, byAgent],
  );
  const win = usage?.windows.find((w) => w.id === winId) ?? null;
  const rows: Share[] = (byAgent ? win?.agents : win?.models) ?? [];
  const keyOf = (s: Share) => ('agent' in s ? s.agent : s.model);
  const label = (s: Share) =>
    'agent' in s ? (s.agent === OTHER_AGENT ? tr('agents.other') : s.name) : modelName(s.model);
  const approx = (s: Share) => metric === 'cost' && 'agent' in s && s.approx;
  const total = rows.reduce((a, s) => a + (metricValue(s, metric) ?? 0), 0);
  const fmt = (v: number | null) => (metric === 'cost' ? usd(lang, v) : tokens(lang, v));
  const tip = (s: Share) =>
    tr('models.tip', {
      in: tokensFull(lang, s.in),
      out: tokensFull(lang, s.out),
      cw: tokensFull(lang, s.cacheWrite),
      cr: tokensFull(lang, s.cacheRead),
      calls: tokensFull(lang, s.calls),
    });

  // secteurs : seuls les modèles chiffrables dans la métrique courante
  const SIZE = 132;
  const C = SIZE / 2;
  const R = 62;
  const r = 40;
  let acc = 0;
  const slices = rows
    .map((s) => ({ s, v: metricValue(s, metric) ?? 0 }))
    .filter((x) => x.v > 0)
    .map(({ s, v }) => {
      const a0 = (acc / total) * 2 * Math.PI;
      acc += v;
      return { s, ratio: v / total, a0, a1: (acc / total) * 2 * Math.PI };
    });
  const focus = hover ? rows.find((s) => keyOf(s) === hover) ?? null : null;
  const focusV = focus ? metricValue(focus, metric) : null;

  return (
    <>
      <div className="models-ctl">
        {byAgent ? null : (
          <div className="seg" role="group" aria-label={tr('models.chart')}>
            {MODEL_WINDOWS.map((w) => (
              <button key={w} type="button" className={`tab${winId === w ? ' on' : ''}`} onClick={() => setWinId(w)}>
                {tr(`models.win.${w}`)}
              </button>
            ))}
          </div>
        )}
        <div className="seg" role="group">
          {MODEL_METRICS.map((k) => (
            <button key={k} type="button" className={`tab${metric === k ? ' on' : ''}`} onClick={() => setMetric(k)}>
              {tr(`models.metric.${k}`)}
            </button>
          ))}
        </div>
      </div>

      {usage && usage.readPct < 100 ? (
        <div className="plan-note">
          {usage.readPct === 0 ? tr('models.loading') : tr('models.catchup', { n: usage.readPct })}
        </div>
      ) : null}

      {!slices.length ? (
        usage && usage.readPct > 0 ? <div className="empty">{tr('models.empty')}</div> : null
      ) : (
        <div className="models">
          <svg
            className="donut"
            width={SIZE}
            height={SIZE}
            viewBox={`0 0 ${SIZE} ${SIZE}`}
            role="img"
            aria-label={tr(byAgent ? 'agents.chart' : 'models.chart')}
            onMouseLeave={() => setHover(null)}
          >
            {slices.length === 1 ? (
              <circle
                cx={C}
                cy={C}
                r={(R + r) / 2}
                fill="none"
                stroke={colors.get(keyOf(slices[0].s))}
                strokeWidth={R - r}
                onMouseEnter={() => setHover(keyOf(slices[0].s))}
              >
                <title>{`${label(slices[0].s)} · ${share(lang, 1)}\n${tip(slices[0].s)}`}</title>
              </circle>
            ) : (
              slices.map(({ s, ratio, a0, a1 }) => (
                <path
                  key={keyOf(s)}
                  d={arcPath(a0, a1, R, r, C)}
                  fill={colors.get(keyOf(s))}
                  className={hover && hover !== keyOf(s) ? 'dim' : undefined}
                  onMouseEnter={() => setHover(keyOf(s))}
                >
                  <title>{`${label(s)} · ${share(lang, ratio)}\n${tip(s)}`}</title>
                </path>
              ))
            )}
            <text x={C} y={C - 3} className="donut-v">
              {focus ? (focusV != null && total ? share(lang, focusV / total) : '—') : fmt(total)}
            </text>
            <text x={C} y={C + 13} className="donut-k">
              {focus ? label(focus) : tr('models.total')}
            </text>
          </svg>

          <ul className="models-legend">
            {rows.map((s) => {
              const v = metricValue(s, metric);
              const note = metric === 'cost' && v == null
                ? tr('models.noPrice')
                : metric === 'cost' && 'priceRef' in s && s.priceRef
                  ? tr('models.priceRef', { ref: modelName(s.priceRef) })
                  : approx(s)
                    ? tr('agents.approxCost')
                    : null;
              const k = keyOf(s);
              return (
                <li
                  key={k}
                  className={hover && hover !== k ? 'dim' : undefined}
                  onMouseEnter={() => setHover(k)}
                  onMouseLeave={() => setHover(null)}
                  title={`${note ? `${note}\n` : ''}${tip(s)}`}
                >
                  <i className="sw" style={{ background: colors.get(k) }} />
                  <span className="nm">{label(s)}</span>
                  <span className="pc">{v != null && total ? share(lang, v / total) : '—'}</span>
                  <span className="vl">
                    {note && v != null ? '≈ ' : ''}
                    {fmt(v)}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {win ? (
        <div className="models-foot">
          {tr(win.aligned ? 'models.since' : 'models.rolling', { d: weekdayTime(lang, win.since) })}
          {' · '}
          {tr('models.calls', { n: tokensFull(lang, rows.reduce((a, s) => a + s.calls, 0)) })}
          {metric === 'cost' ? <div className="models-note">{tr('models.costNote')}</div> : null}
          {metric === 'cost' && rows.some(approx) ? <div className="models-note">{tr('agents.approxCost')}</div> : null}
        </div>
      ) : null}
    </>
  );
}

function PlanCard({
  plan,
  chatgpt,
  models,
  refresh,
  busy,
}: {
  plan: PlanUsage;
  chatgpt: PlanUsage | null;
  models: ModelUsage | null;
  refresh: () => void;
  busy: boolean;
}) {
  const { lang, t: tr, m } = useI18n();
  const now = useNow(20_000);
  const [tab, setTab] = usePersisted('monitor.plan.tab', 'limits', PLAN_TABS);
  const limits = plan.limits;
  const chatgptLimits = (['session', 'weekly'] as const).flatMap(
    (group) => chatgpt?.limits.filter((l) => l.group === group) ?? [],
  );
  const session = limits.filter((l) => l.group === 'session');
  const weekly = limits.filter((l) => l.group === 'weekly');
  const other = limits.filter((l) => l.group === 'other');
  const throttled = typeof plan.error === 'object' && plan.error?.k === 'plan.err.throttled';

  return (
    <div className="panel plan">
      <header>
        <h2>{tr('plan.title')}</h2>
        {plan.planLabel ? <span className="plan-tier">Claude {plan.planLabel}</span> : null}
      </header>
      <div className="plan-tabs" role="tablist">
        {PLAN_TABS.map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            className={`tab${tab === k ? ' on' : ''}`}
            onClick={() => setTab(k)}
          >
            {tr(`plan.tab.${k}`)}
          </button>
        ))}
      </div>
      {tab === 'models' || tab === 'agents' ? (
        <div className="body">
          <ModelUsageView usage={models} dim={tab === 'models' ? 'model' : 'agent'} />
        </div>
      ) : (
        <>
          <div className="body">
            {plan.error ? (
              // un throttle est un état de fonctionnement normal, pas une panne : les jauges
              // restent affichées, la note explique seulement pourquoi elles ne bougent plus.
              <div className={throttled ? 'plan-note' : 'plan-err'}>{m(plan.error)}</div>
            ) : null}
            {!limits.length && !chatgptLimits.length && !plan.error ? (
              <div className="empty">{plan.fetchedAt ? tr('plan.empty') : tr('plan.loading')}</div>
            ) : null}
            {session.map((l) => (
              <PlanRow key={l.id} limit={l} now={now} />
            ))}
            {weekly.length ? <div className="section-t">{tr('plan.weekly')}</div> : null}
            {weekly.map((l) => (
              <PlanRow key={l.id} limit={l} now={now} />
            ))}
            {other.map((l) => (
              <PlanRow key={l.id} limit={l} now={now} />
            ))}
            {chatgptLimits.length || chatgpt?.error ? <div className="section-t">ChatGPT</div> : null}
            {chatgpt?.error ? <div className="plan-note">{m(chatgpt.error)}</div> : null}
            {chatgptLimits.map((l) => (
              <PlanRow key={l.id} limit={l} now={now} />
            ))}
          </div>
          <div className="plan-foot">
            <span>
              Claude · {tr('plan.updated', { ago: agoRel(lang, plan.fetchedAt, now) })}
              {chatgpt?.fetchedAt ? (
                <><br />ChatGPT · {tr('plan.updated', { ago: agoRel(lang, chatgpt.fetchedAt, now) })}</>
              ) : null}
            </span>
            <button
              type="button"
              className={`plan-refresh${busy ? ' busy' : ''}`}
              title={tr('plan.refresh')}
              aria-label={tr('plan.refresh')}
              disabled={busy || (throttled && !chatgpt)}
              onClick={refresh}
            >
              ↻
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ arbre générique

type Sel =
  | { type: 'agent'; node: AgentNode }
  | { type: 'session'; node: SessionNode; agent: AgentNode }
  | { type: 'task'; node: TaskNode; agent: AgentNode; session: SessionNode | null };

type SelRef = { type: Sel['type']; id: string };

/** Re-résout la sélection dans le dernier instantané pour que le détail reste vivant. */
function resolveSel(snap: Snapshot, ref: SelRef | null): Sel | null {
  if (!ref) return null;
  for (const a of snap.agents) {
    if (ref.type === 'agent') {
      if (a.id === ref.id) return { type: 'agent', node: a };
      continue;
    }
    const stack: SessionNode[] = [...a.sessions];
    while (stack.length) {
      const s = stack.pop()!;
      if (ref.type === 'session' && s.key === ref.id) return { type: 'session', node: s, agent: a };
      if (ref.type === 'task') {
        const t = s.tasks.find((x) => x.id === ref.id);
        if (t) return { type: 'task', node: t, agent: a, session: s };
      }
      stack.push(...s.children);
    }
  }
  return null;
}

const KIND_KEY: Record<SessionNode['kind'], string> = {
  main: 'kind.main',
  subagent: 'kind.subagent',
  cron: 'kind.cron',
};

function Bars({ res, cores }: { res: Res; cores: number }) {
  const { lang, t } = useI18n();
  const cpuW = Math.min(100, (res.cpuPct / (cores * 100)) * 100 * 4);
  const memW = Math.min(100, (res.rssMb / 4096) * 100);
  const zero = res.procs === 0;
  return (
    <div className="metrics">
      <div
        className={`metric${zero ? ' zero' : ''}`}
        title={t('fmt.cpuTip', { p: res.cpuPct, n: res.procs })}
      >
        <span className="bar">
          <i style={{ width: `${cpuW}%` }} />
        </span>
        <span>{res.cpuPct.toFixed(0)}%</span>
      </div>
      <div className={`metric mem${zero ? ' zero' : ''}`} title={t('fmt.memTip', { v: mb(lang, res.rssMb) })}>
        <span className="bar">
          <i style={{ width: `${memW}%` }} />
        </span>
        <span>{mbShort(lang, res.rssMb)}</span>
      </div>
    </div>
  );
}

/** Périmètre couvert par une valeur de jetons, quand il diffère de celui de la ligne parente. */
type UsageScope = 'turn' | 'session';

/** Ligne d'infobulle qui nomme le périmètre mesuré. Vide quand il n'y a rien à lever. */
function scopeNote(t: (k: string) => string, scope?: UsageScope): string {
  return scope ? `\n${t(scope === 'turn' ? 'tok.scopeTurn' : 'tok.scopeSession')}` : '';
}

/**
 * Colonnes IN / OUT / CACHE d'une ligne d'arbre.
 *
 * Trois cellules monospace de largeur fixe, alignées à droite, pour que les ordres de
 * grandeur se comparent d'une ligne à l'autre sans lire les chiffres. `usage` à `null`
 * rend un tiret : l'unité n'a pas de transcript lisible, ce n'est pas une mesure à zéro.
 * Un total encore incomplet — rattrapage en cours, ou repli sur la base OpenClaw — est
 * préfixé d'un `~` plutôt que présenté comme exact.
 *
 * `scope` lève l'ambiguïté des deux lignes voisines qui n'affichent pas le même nombre :
 * le tour en cours ne compte que ses propres appels, sa session compte tous ses tours.
 */
function Tokens({ usage, scope }: { usage: TokenUsage | null; scope?: UsageScope }) {
  const { lang, t } = useI18n();
  if (!usage) {
    return (
      <div className="tokens none" title={t('tok.none')}>
        <span className="tok">—</span>
        <span className="tok">—</span>
        <span className="tok">—</span>
      </div>
    );
  }
  const mark = usage.approx ? t('tok.approxMark') : '';
  const tip = (key: string, v: number) =>
    `${t(key, { v: tokensFull(lang, v) })}${scopeNote(t, scope)}${usage.approx ? `\n${t('tok.approxTip')}` : ''}`;
  return (
    <div className={`tokens${usage.approx ? ' approx' : ''}`}>
      <span className="tok in" title={tip('tok.inTip', usage.in)}>
        {mark}
        {tokens(lang, usage.in)}
      </span>
      <span className="tok out" title={tip('tok.outTip', usage.out)}>
        {mark}
        {tokens(lang, usage.out)}
      </span>
      <span className="tok cache" title={tip('tok.cacheTip', usage.cache)}>
        {mark}
        {tokens(lang, usage.cache)}
      </span>
    </div>
  );
}

/** En-tête des colonnes numériques, aligné sur les largeurs fixes de `Tokens` et `Bars`. */
function TreeHead() {
  const { t } = useI18n();
  return (
    <div className="row head" title={t('tok.local')}>
      <span className="caret leaf">▶</span>
      <span className="dot" />
      <span className="title" />
      <div className="tokens">
        <span className="tok">{t('tok.in')}</span>
        <span className="tok">{t('tok.out')}</span>
        <span className="tok">{t('tok.cache')}</span>
      </div>
      <div className="metrics">
        <span className="metric">{t('th.cpu')}</span>
        <span className="metric mem">{t('th.rss')}</span>
      </div>
      <span className="age">{t('th.age')}</span>
    </div>
  );
}

function Row(props: {
  depth: number;
  state: UnitState;
  title: string;
  subtitle?: string;
  badges?: { text: string; cls?: string }[];
  usage?: TokenUsage | null;
  usageScope?: UsageScope;
  res?: Res;
  cores: number;
  age?: number | null;
  hasKids: boolean;
  open: boolean;
  selected: boolean;
  onToggle: () => void;
  onSelect: () => void;
}) {
  const { lang } = useI18n();
  const { state, title, subtitle, badges = [], usage, usageScope, res, cores, age, hasKids, open, selected } = props;
  return (
    <div
      className={`row${selected ? ' sel' : ''}`}
      onClick={() => {
        props.onSelect();
        if (hasKids) props.onToggle();
      }}
    >
      <span className={`caret${hasKids ? (open ? ' open' : '') : ' leaf'}`}>▶</span>
      <span className={`dot ${state}`} />
      <span className="title">
        <span className="t">{title}</span>
        {subtitle ? <span className="s">{subtitle}</span> : null}
      </span>
      <span className="cells">
        {badges.map((b, i) => (
          <span key={i} className={`badge ${b.cls ?? ''}`}>
            {b.text}
          </span>
        ))}
        <Tokens usage={usage ?? null} scope={usageScope} />
        {res ? <Bars res={res} cores={cores} /> : <div className="metrics" />}
        <span className="age">{age ? ago(lang, age) : ''}</span>
      </span>
    </div>
  );
}

function TaskRows({
  tasks,
  depth,
  cores,
  sel,
  onSelect,
  match,
}: {
  tasks: TaskNode[];
  depth: number;
  cores: number;
  sel: Sel | null;
  onSelect: (t: TaskNode) => void;
  match: (s: string) => boolean;
}) {
  const { lang, t: tr, m } = useI18n();
  const visible = tasks.filter((t) => match(`${m(t.title)} ${m(t.detail)} ${m(t.runtime)}`));
  if (!visible.length) return null;
  return (
    <div className="kids">
      {visible.map((t) => (
        <Row
          key={t.id}
          depth={depth}
          state={t.state}
          title={m(t.title)}
          subtitle={m(t.runtime)}
          badges={[
            { text: stateLabel(lang, t.state), cls: t.state },
            ...(t.kind === 'cron' ? [{ text: tr('badge.cron'), cls: 'scheduled' }] : []),
          ]}
          usage={t.usage}
          usageScope={t.usageScope}
          res={t.res}
          cores={cores}
          age={t.endedAt ?? t.startedAt ?? t.createdAt}
          hasKids={false}
          open={false}
          selected={sel?.type === 'task' && sel.node.id === t.id}
          onToggle={() => {}}
          onSelect={() => onSelect(t)}
        />
      ))}
    </div>
  );
}

function SessionRows({
  sessions,
  agent,
  depth,
  cores,
  open,
  toggle,
  sel,
  setSel,
  match,
  showDone,
  runningOnly,
}: {
  sessions: SessionNode[];
  agent: AgentNode;
  depth: number;
  cores: number;
  open: Set<string>;
  toggle: (id: string) => void;
  sel: Sel | null;
  setSel: (s: Sel) => void;
  match: (s: string) => boolean;
  showDone: boolean;
  runningOnly: boolean;
}) {
  const { lang, t: tr, m } = useI18n();
  return (
    <div className="kids">
      {sessions.map((s) => {
        const tasks = runningOnly
          ? s.tasks.filter((t) => t.state === 'running')
          : showDone
            ? s.tasks
            : s.tasks.filter((t) => t.state !== 'done');
        const children = runningOnly ? s.children.filter((c) => c.state === 'running') : s.children;
        const kids = children.length + tasks.length;
        const id = `s:${s.key}`;
        const isOpen = open.has(id);
        const deep = `${m(s.title)} ${m(s.subtitle)} ${s.key} ${s.tasks.map((t) => m(t.title)).join(' ')}`;
        const selfMatch = match(deep);
        const kidMatch = children.some((c) => match(`${m(c.title)} ${m(c.subtitle)}`));
        if (!selfMatch && !kidMatch) return null;
        return (
          <div className="node" key={id}>
            <Row
              depth={depth}
              state={s.state}
              title={m(s.title)}
              subtitle={m(s.subtitle)}
              badges={[
                ...(s.kind === 'subagent' ? [{ text: tr('badge.subagent'), cls: 'sub' }] : []),
                ...(s.kind === 'cron' ? [{ text: tr('badge.cron'), cls: 'scheduled' }] : []),
                ...(s.state === 'running' ? [{ text: stateLabel(lang, 'running'), cls: 'running' }] : []),
                ...(tasks.length ? [{ text: tr('badge.tasks', { n: tasks.length }), cls: '' }] : []),
              ]}
              usage={s.usage}
              usageScope={tasks.some((t) => t.usageScope === 'turn') ? 'session' : undefined}
              res={s.res}
              cores={cores}
              age={s.lastActivityAt}
              hasKids={kids > 0}
              open={isOpen}
              selected={sel?.type === 'session' && sel.node.key === s.key}
              onToggle={() => toggle(id)}
              onSelect={() => setSel({ type: 'session', node: s, agent })}
            />
            {isOpen ? (
              <>
                {children.length ? (
                  <SessionRows
                    sessions={children}
                    agent={agent}
                    depth={depth + 1}
                    cores={cores}
                    open={open}
                    toggle={toggle}
                    sel={sel}
                    setSel={setSel}
                    match={match}
                    showDone={showDone}
                    runningOnly={runningOnly}
                  />
                ) : null}
                <TaskRows
                  tasks={tasks}
                  depth={depth + 1}
                  cores={cores}
                  sel={sel}
                  onSelect={(t) => setSel({ type: 'task', node: t, agent, session: s })}
                  match={match}
                />
              </>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------ détail

/** Ligne « Jetons » du panneau de détail : valeurs exactes, pas la notation courte. */
function TokensDetail({ usage, scope }: { usage: TokenUsage | null; scope?: UsageScope }) {
  const { lang, t: tr } = useI18n();
  if (!usage) return <dd title={tr('tok.none')}>—</dd>;
  return (
    <dd title={`${usage.approx ? tr('tok.approxTip') : tr('tok.local')}${scopeNote(tr, scope)}`}>
      {usage.approx ? tr('tok.approxMark') : ''}
      {tr('v.tokens', {
        i: tokensFull(lang, usage.in),
        o: tokensFull(lang, usage.out),
        c: tokensFull(lang, usage.cache),
      })}
    </dd>
  );
}

function Detail({ sel }: { sel: Sel | null }) {
  const { lang, t: tr, m } = useI18n();

  if (!sel) {
    return (
      <div className="panel detail">
        <header>
          <h2>{tr('detail.title')}</h2>
        </header>
        <div className="empty">{tr('detail.empty')}</div>
      </div>
    );
  }

  if (sel.type === 'agent') {
    const a = sel.node;
    return (
      <div className="panel detail">
        <header>
          <h2>{tr('detail.agent')}</h2>
          <span className={`badge ${a.state}`}>{agentStateLabel(lang, a.state)}</span>
        </header>
        <div className="body">
          <h3>{a.name}</h3>
          <div className="path">{a.workspace ?? '—'}</div>
          <dl className="kv">
            <dt>{tr('f.id')}</dt>
            <dd>{a.id}</dd>
            <dt>{tr('f.model')}</dt>
            <dd>{a.model ?? '—'}</dd>
            <dt>{tr('f.cpu')}</dt>
            <dd>{tr('v.cpuProcs', { p: a.res.cpuPct, n: a.res.procs })}</dd>
            <dt>{tr('f.memory')}</dt>
            <dd>{mb(lang, a.res.rssMb)}</dd>
            <dt>{tr('f.tokens')}</dt>
            <TokensDetail usage={a.usage} />
            <dt>{tr('f.lastActivity')}</dt>
            <dd>{clock(lang, a.lastActivityAt)}</dd>
          </dl>
          <div className="section-t">{tr('f.counters')}</div>
          <dl className="kv">
            <dt>{tr('f.sessions')}</dt>
            <dd>{tr('v.sessionsOf', { n: a.stats.sessions, live: a.stats.liveSessions })}</dd>
            <dt>{tr('f.subagents')}</dt>
            <dd>{a.stats.subagents}</dd>
            <dt>{tr('f.tasks24h')}</dt>
            <dd>{tr('v.tasksOf', { n: a.stats.tasks24h, r: a.stats.runningTasks })}</dd>
            <dt>{tr('f.failed24h')}</dt>
            <dd>{a.stats.failed24h}</dd>
          </dl>
        </div>
      </div>
    );
  }

  if (sel.type === 'session') {
    const s = sel.node;
    return (
      <div className="panel detail">
        <header>
          <h2>{tr(KIND_KEY[s.kind])}</h2>
          <span className={`badge ${s.state}`}>{stateLabel(lang, s.state)}</span>
        </header>
        <div className="body">
          <h3>{m(s.title)}</h3>
          <div className="path">{s.key}</div>
          <dl className="kv">
            <dt>{tr('f.agent')}</dt>
            <dd>{sel.agent.name}</dd>
            <dt>{tr('f.channel')}</dt>
            <dd>{m(s.subtitle)}</dd>
            <dt>{tr('f.model')}</dt>
            <dd>{s.model ?? sel.agent.model ?? '—'}</dd>
            <dt>{tr('f.started')}</dt>
            <dd>{clock(lang, s.startedAt)}</dd>
            <dt>{tr('f.activity')}</dt>
            <dd>{clock(lang, s.lastActivityAt)}</dd>
            <dt>{tr('f.cpuRam')}</dt>
            <dd>
              {s.res.cpuPct}% · {mb(lang, s.res.rssMb)}
            </dd>
            <dt>{tr('f.processes')}</dt>
            <dd>{s.pids.length ? s.pids.slice(0, 12).join(', ') : tr('v.noProcs')}</dd>
            <dt>{tr('f.tokens')}</dt>
            <TokensDetail usage={s.usage} />
          </dl>
          {s.prompt ? (
            <>
              <div className="section-t">{tr('f.lastRequest')}</div>
              <div className="quote long">{m(s.prompt)}</div>
            </>
          ) : null}
          {s.tasks.length ? (
            <>
              <div className="section-t">{tr('v.tasksTitle', { n: s.tasks.length })}</div>
              <div className="quote">
                {s.tasks.map((t) => `[${stateLabel(lang, t.state)}] ${m(t.title)}`).join('\n')}
              </div>
            </>
          ) : null}
        </div>
      </div>
    );
  }

  const t = sel.node;
  return (
    <div className="panel detail">
      <header>
        <h2>{tr('detail.task')}</h2>
        <span className={`badge ${t.state}`}>{stateLabel(lang, t.state)}</span>
      </header>
      <div className="body">
        <h3>{m(t.title)}</h3>
        <div className="path">{t.id}</div>
        <dl className="kv">
          <dt>{tr('f.agent')}</dt>
          <dd>{sel.agent.name}</dd>
          <dt>{tr('f.session')}</dt>
          <dd>{sel.session ? m(sel.session.title) : '—'}</dd>
          <dt>{tr('f.runtime')}</dt>
          <dd>{m(t.runtime)}</dd>
          <dt>{tr('f.created')}</dt>
          <dd>{clock(lang, t.createdAt)}</dd>
          <dt>{tr('f.started')}</dt>
          <dd>{clock(lang, t.startedAt)}</dd>
          <dt>{tr('f.ended')}</dt>
          <dd>{t.endedAt ? clock(lang, t.endedAt) : '—'}</dd>
          <dt>{tr('f.duration')}</dt>
          <dd>{dur(lang, t.durationMs)}</dd>
          <dt>{tr('f.cpuRam')}</dt>
          <dd>{t.res.procs ? `${t.res.cpuPct}% · ${mb(lang, t.res.rssMb)}` : '—'}</dd>
          <dt>{tr('f.tokens')}</dt>
          <TokensDetail usage={t.usage} scope={t.usageScope} />
        </dl>
        {t.summary ? (
          <>
            <div className="section-t">{tr('f.progress')}</div>
            <div className="quote">{m(t.summary)}</div>
          </>
        ) : null}
        <div className="section-t">{tr('f.prompt')}</div>
        <div className="quote long">{m(t.detail)}</div>
        {t.error ? (
          <>
            <div className="section-t">{tr('f.error')}</div>
            <div className="quote err">{m(t.error)}</div>
          </>
        ) : null}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ process

function Procs({ procs }: { procs: ProcInfo[] }) {
  const { lang, t: tr, m } = useI18n();
  return (
    <div className="body" style={{ overflow: 'auto', maxHeight: '70vh' }}>
      <table className="procs">
        <thead>
          <tr>
            <th>{tr('th.pid')}</th>
            <th>{tr('th.role')}</th>
            <th>{tr('th.command')}</th>
            <th style={{ textAlign: 'right' }}>{tr('th.cpu')}</th>
            <th style={{ textAlign: 'right' }}>{tr('th.rss')}</th>
            <th style={{ textAlign: 'right' }}>{tr('th.age')}</th>
          </tr>
        </thead>
        <tbody>
          {procs.map((p) => (
            <tr key={p.pid}>
              <td className="n">{p.pid}</td>
              <td>
                <span className={`tag ${p.kind === 'agent-cli' ? 'agentcli' : p.kind}`}>{m(p.label)}</span>
              </td>
              <td title={p.cmd} style={{ maxWidth: 420, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {p.cmd}
              </td>
              <td className="n">{p.cpuPct.toFixed(1)}%</td>
              <td className="n">{mb(lang, p.rssMb)}</td>
              <td className="n">{ago(lang, p.startedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ------------------------------------------------------------------ légende

function Legend() {
  const { lang, t: tr } = useI18n();
  const states: UnitState[] = ['running', 'idle', 'paused', 'done', 'failed', 'killed', 'scheduled'];
  return (
    <div className="legend">
      {states.map((s) => (
        <span key={s}>
          <i className={`dot ${s}`} /> {stateLabel(lang, s)}
        </span>
      ))}
      <span>{tr('legend.note')}</span>
    </div>
  );
}

// ------------------------------------------------------------------ page

/**
 * Identifiants de tous les nœuds dépliables de l'arbre, pour le bouton « tout déplier ».
 * Les filtres d'affichage sont volontairement ignorés : ouvrir un nœud masqué ne coûte
 * rien, et le dépliage reste alors valable si l'on rétablit les filtres ensuite.
 */
function expandableIds(agents: AgentNode[]): string[] {
  const ids: string[] = [];
  const walk = (sessions: SessionNode[]) => {
    for (const s of sessions) {
      if (s.children.length || s.tasks.length) ids.push(`s:${s.key}`);
      walk(s.children);
    }
  };
  for (const a of agents) {
    if (a.sessions.length) ids.push(`a:${a.id}`);
    walk(a.sessions);
  }
  return ids;
}

function DashboardInner() {
  const { lang, t: tr, m } = useI18n();
  const { snap, live, err } = useSnapshot();
  const [open, setOpen] = useState<Set<string>>(new Set());
  // mode « tout déplier » : rémanent, pour que les nœuds apparus ensuite s'ouvrent aussi
  const [expandAll, setExpandAll] = useState(false);
  const openRef = useRef(open);
  const [selRef, setSelRef] = useState<SelRef | null>(null);
  const [tab, setTab] = useState<'tree' | 'procs' | 'work' | 'graph'>('graph');
  const [graphSel, setGraphSel] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [runningOnly, setRunningOnly] = useState(true);
  const [showIdle, setShowIdle] = useState(true);
  const [showDone, setShowDone] = useState(true);
  const bootstrapped = useRef(false);
  const { plan, refresh: refreshPlan, busy: planBusy } = usePlan(snap?.plan ?? null);
  const graph = useGraph(tab === 'graph', !runningOnly);

  // ouvre automatiquement les agents actifs au premier chargement
  useEffect(() => {
    if (!snap || bootstrapped.current) return;
    bootstrapped.current = true;
    const next = new Set<string>();
    let first: SessionNode | null = null;
    for (const a of snap.agents) {
      if (a.state === 'running') {
        next.add(`a:${a.id}`);
        for (const s of a.sessions)
          if (s.state === 'running') {
            next.add(`s:${s.key}`);
            if (!first) first = s;
          }
      }
    }
    setOpen(next);
    if (first) setSelRef({ type: 'session', id: first.key });
  }, [snap]);

  const setSel = useCallback((s: Sel) => {
    setSelRef({ type: s.type, id: s.type === 'session' ? s.node.key : s.node.id });
  }, []);
  const sel = snap ? resolveSel(snap, selRef) : null;

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  const toggle = useCallback((id: string) => {
    setOpen((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
    // un repli manuel quitte le mode « tout déplier », sinon le nœud que l'on
    // vient de fermer serait rouvert au snapshot suivant
    if (openRef.current.has(id)) setExpandAll(false);
  }, []);

  const match = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (s: string) => (needle ? s.toLowerCase().includes(needle) : true);
  }, [q]);

  // Bouton unique : il replie si tout est déjà déplié, il déplie sinon. Le mode
  // « tout déplier » reste armé tant qu'on ne replie pas (bouton ou nœud) : les
  // sessions et tâches apparues ensuite s'ouvrent donc dès leur arrivée.
  const allIds = useMemo(() => (snap ? expandableIds(snap.agents) : []), [snap]);
  const allOpen = allIds.length > 0 && allIds.every((id) => open.has(id));
  const expanded = expandAll || allOpen;
  const toggleAll = useCallback(() => {
    const next = !expanded;
    setExpandAll(next);
    setOpen(next ? new Set(allIds) : new Set<string>());
  }, [expanded, allIds]);

  // rattrape les nœuds apparus après l'activation du bouton « tout déplier »
  useEffect(() => {
    if (!expandAll) return;
    setOpen((prev) => {
      const missing = allIds.filter((id) => !prev.has(id));
      if (!missing.length) return prev;
      const n = new Set(prev);
      for (const id of missing) n.add(id);
      return n;
    });
  }, [expandAll, allIds]);

  if (!snap) {
    return (
      <div className="shell">
        <div className="topbar">
          <div className="brand">
            <CrabLogo className="logo" />
            <div>
              <h1>OpenClaw Monitor</h1>
              <div className="sub">{tr('ui.connecting')}</div>
            </div>
          </div>
          <LangSwitch />
        </div>
        <div className="panel">
          <div className="empty">{err ? tr('ui.error', { e: err }) : tr('ui.loading')}</div>
        </div>
      </div>
    );
  }

  const h = snap.host;
  const memPct = h.memTotalMb ? (h.memUsedMb / h.memTotalMb) * 100 : 0;
  const swapPct = h.swapTotalMb ? (h.swapUsedMb / h.swapTotalMb) * 100 : 0;
  // « en cours seulement » subsume les deux autres bascules : elles sont neutralisées tant qu'elle est active
  const idleVisible = showIdle && !runningOnly;
  const doneVisible = showDone && !runningOnly;
  const agents = snap.agents.filter((a) => idleVisible || a.state === 'running');

  return (
    <div className="shell">
      <div className="topbar">
        <div className="brand">
          <CrabLogo className="logo" />
          <div>
            <h1>OpenClaw Monitor</h1>
            <div className="sub">
              {tr('ui.hostLine', {
                host: m(h.hostname),
                cores: h.cores,
                up: dur(lang, h.uptimeSec * 1000),
              })}
            </div>
          </div>
        </div>
        <div className="live">
          <span className={`pulse${live ? '' : ' off'}`} />
          {tr('ui.streamLine', {
            state: live ? tr('ui.live') : tr('ui.reconnecting'),
            ago: ago(lang, snap.ts),
            ms: snap.collectMs,
          })}
        </div>
        <div className="live">
          <span className={`dot ${snap.gateway.up ? 'running' : 'failed'}`} />
          {snap.gateway.up
            ? tr('ui.gatewayUp', { pid: snap.gateway.pid ?? '?', port: snap.gateway.port ?? '?' })
            : tr('ui.gatewayDown')}
          {snap.gateway.uptimeSec ? ` · ${dur(lang, snap.gateway.uptimeSec * 1000)}` : ''}
        </div>
        <LangSwitch />
      </div>

      {snap.warnings.length ? <div className="warn-banner">{snap.warnings.map(m).join(' · ')}</div> : null}

      <div className="kpis">
        <div className="kpi">
          <div className="k">{tr('kpi.activeAgents')}</div>
          <div className="v">
            {snap.totals.activeAgents}
            <span className="u">/ {snap.totals.agents}</span>
          </div>
          <div className="foot">{tr('kpi.liveSessions', { n: snap.totals.liveSessions })}</div>
        </div>
        <div className="kpi">
          <div className="k">{tr('kpi.runningTasks')}</div>
          <div className="v">{snap.totals.runningTasks}</div>
          <div className="foot">{tr('kpi.liveSubagents', { n: snap.totals.subagentsLive })}</div>
        </div>
        <div className={`kpi${h.cpuPct >= 90 ? ' alert' : ''}`}>
          <div className="k">{tr('kpi.cpu')}</div>
          <div className="v">
            {h.cpuPct.toFixed(0)}
            <span className="u">%</span>
            {h.cpuTempC != null ? (
              <span className={`temp${h.cpuTempC >= 90 ? ' hot' : h.cpuTempC >= 80 ? ' warm' : ''}`}>
                {h.cpuTempC.toFixed(0)}
                <span className="u">°C</span>
              </span>
            ) : null}
          </div>
          <div className="meter">
            <i className={lvl(h.cpuPct)} style={{ width: `${h.cpuPct}%` }} />
          </div>
          <div className="foot">{tr('kpi.load', { v: h.load.map((x) => x.toFixed(2)).join(' · ') })}</div>
        </div>
        <div className={`kpi${memPct >= 90 ? ' alert' : ''}`}>
          <div className="k">{tr('kpi.memory')}</div>
          <div className="v">
            {(h.memUsedMb / 1024).toFixed(1)}
            <span className="u">/ {mb(lang, h.memTotalMb)}</span>
          </div>
          <div className="meter">
            <i className={lvl(memPct)} style={{ width: `${memPct}%` }} />
          </div>
          <div className="foot">{tr('kpi.available', { v: mb(lang, h.memAvailMb) })}</div>
        </div>
        <div className={`kpi${swapPct >= 85 ? ' alert' : ''}`}>
          <div className="k">{tr('kpi.swap')}</div>
          <div className="v">
            {(h.swapUsedMb / 1024).toFixed(1)}
            <span className="u">/ {mb(lang, h.swapTotalMb)}</span>
          </div>
          <div className="meter">
            <i className={lvl(swapPct)} style={{ width: `${swapPct}%` }} />
          </div>
          <div className="foot">{tr('kpi.swapUsed', { n: swapPct.toFixed(0) })}</div>
        </div>
        <div className="kpi">
          <div className="k">{tr('kpi.gateway')}</div>
          <div className="v">
            {snap.gateway.res.cpuPct.toFixed(0)}
            <span className="u">% · {mb(lang, snap.gateway.res.rssMb)}</span>
          </div>
          <div className="foot">
            {tr('kpi.gatewayFoot', {
              v: mb(lang, snap.system.browser.rssMb),
              n: snap.gateway.res.procs,
            })}
          </div>
        </div>
      </div>

      <div className="cols">
        <div className="panel">
          <header>
            <h2>{tr('panel.tree')}</h2>
            <div className="tabs">
              <button className={`tab${tab === 'tree' ? ' on' : ''}`} onClick={() => setTab('tree')}>
                {tr('tab.tree')}
              </button>
              <button className={`tab${tab === 'procs' ? ' on' : ''}`} onClick={() => setTab('procs')}>
                {tr('tab.procs', { n: snap.procs.length })}
              </button>
              <button className={`tab${tab === 'work' ? ' on' : ''}`} onClick={() => setTab('work')}>
                {tr('tab.work')}
              </button>
              <button className={`tab${tab === 'graph' ? ' on' : ''}`} onClick={() => setTab('graph')}>
                {tr('tab.graph')}
              </button>
            </div>
            {tab === 'tree' ? (
              <button
                type="button"
                className="tree-all"
                title={tr(expanded ? 'tree.collapseAll' : 'tree.expandAll')}
                aria-label={tr(expanded ? 'tree.collapseAll' : 'tree.expandAll')}
                aria-expanded={expanded}
                disabled={!allIds.length}
                onClick={toggleAll}
              >
                {expanded ? '⊟' : '⊞'}
              </button>
            ) : null}
            {tab !== 'work' ? (
              <>
            <input className="search" placeholder={tr('ui.filter')} value={q} onChange={(e) => setQ(e.target.value)} />
            <label className="toggle">
              <input type="checkbox" checked={runningOnly} onChange={(e) => setRunningOnly(e.target.checked)} />
              {tr('toggle.running')}
            </label>
            <label className="toggle">
              <input
                type="checkbox"
                checked={idleVisible}
                disabled={runningOnly}
                onChange={(e) => setShowIdle(e.target.checked)}
              />
              {tr('toggle.idle')}
            </label>
            <label className="toggle">
              <input
                type="checkbox"
                checked={doneVisible}
                disabled={runningOnly}
                onChange={(e) => setShowDone(e.target.checked)}
              />
              {tr('toggle.done')}
            </label>
              </>
            ) : null}
          </header>

          {tab === 'work' ? (
            <WorkTab />
          ) : tab === 'graph' ? (
            <GraphView
              data={graph.data}
              err={graph.err}
              runningOnly={runningOnly}
              showIdle={showIdle}
              showDone={showDone}
              q={q}
              selId={graphSel}
              onSelect={setGraphSel}
              snap={snap}
            />
          ) : tab === 'procs' ? (
            <Procs procs={snap.procs} />
          ) : (
            <div className="body">
              {agents.length === 0 ? <div className="empty">{tr('ui.noAgents')}</div> : null}
              {agents.length ? <TreeHead /> : null}
              {agents.map((a) => {
                const id = `a:${a.id}`;
                const isOpen = open.has(id);
                const sessions = a.sessions.filter((s) => idleVisible || s.state === 'running');
                return (
                  <div className="node" key={id}>
                    <Row
                      depth={0}
                      state={a.state}
                      title={a.name}
                      subtitle={a.model ?? undefined}
                      badges={[
                        { text: agentStateLabel(lang, a.state), cls: a.state === 'running' ? 'running' : '' },
                        ...(a.stats.runningTasks
                          ? [{ text: tr('badge.runningTasks', { n: a.stats.runningTasks }), cls: 'kind' }]
                          : []),
                        ...(a.stats.subagents
                          ? [{ text: tr('badge.subagents', { n: a.stats.subagents }), cls: 'sub' }]
                          : []),
                        ...(a.stats.failed24h
                          ? [{ text: tr('badge.failed', { n: a.stats.failed24h }), cls: 'failed' }]
                          : []),
                      ]}
                      usage={a.usage}
                      res={a.res}
                      cores={h.cores}
                      age={a.lastActivityAt}
                      hasKids={sessions.length > 0}
                      open={isOpen}
                      selected={sel?.type === 'agent' && sel.node.id === a.id}
                      onToggle={() => toggle(id)}
                      onSelect={() => setSel({ type: 'agent', node: a })}
                    />
                    {isOpen ? (
                      <SessionRows
                        sessions={sessions}
                        agent={a}
                        depth={1}
                        cores={h.cores}
                        open={open}
                        toggle={toggle}
                        sel={sel}
                        setSel={setSel}
                        match={match}
                        showDone={doneVisible}
                        runningOnly={runningOnly}
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}

          {tab === 'tree' || tab === 'procs' ? <Legend /> : null}
        </div>

        <div className="side">
          {plan ? (
            <PlanCard plan={plan} chatgpt={snap?.chatgpt ?? null} models={snap?.modelUsage ?? null} refresh={refreshPlan} busy={planBusy} />
          ) : null}
          {tab === 'graph' ? (
            <GraphDetail data={graph.data} selId={graphSel} onSelect={setGraphSel} />
          ) : (
            <Detail sel={sel} />
          )}
        </div>
      </div>
    </div>
  );
}

export default function Dashboard() {
  return (
    <LangProvider>
      <DashboardInner />
    </LangProvider>
  );
}
