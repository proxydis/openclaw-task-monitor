import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Contrôle de visibilité en ligne de commande, réutilisable en cron ou par un timer systemd.
 *
 * Lit `http://127.0.0.1:${PORT:-3200}/api/graph?inactive=1` et le champ `coherence` calculé par le
 * monitor à chaque passage (`lib/coherence.ts`) : chaque agent CLI vivant, chaque run GitHub en
 * cours ou en échec récent, chaque unité `systemd-run` en cours a-t-il un nœud dans la vue active ?
 *
 *   node scripts/verif-visibilite.mts            # sortie 0 si tout est visible, 1 sinon
 *   node scripts/verif-visibilite.mts --log      # en plus, un écart est écrit dans le journal
 *                                                # (`logger -t openclaw-monitor`), rien d'autre
 *   node scripts/verif-visibilite.mts --url http://127.0.0.1:3299/api/graph?inactive=1
 *   node scripts/verif-visibilite.mts --self-test
 *
 * Sortie 1 aussi quand le monitor ne répond pas ou ne publie pas `coherence` (le garde-fou lui-même
 * a disparu : c'est une régression). Aucun envoi de message externe.
 */

type Item = { kind: string; id: string; label: string | null; passes: number };
type Graph = {
  nodes?: { id: string; kind: string; state: string; pinned?: boolean }[];
  ciGithub?: { state: string; error: string | null };
  coherence?: { ok: boolean; missing: Item[]; pending: Item[]; checked: { procs: number; ci: number; units: number }; ciChecked: boolean };
};

const args = process.argv.slice(2);
const arg = (name: string): string | null => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? null) : null;
};

export async function verify(url: string): Promise<{ ok: boolean; message: string }> {
  let g: Graph;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
    if (!r.ok) return { ok: false, message: `visibilité : le monitor répond HTTP ${r.status} sur ${url}` };
    g = (await r.json()) as Graph;
  } catch (e) {
    return { ok: false, message: `visibilité : monitor injoignable sur ${url} (${(e as Error).message})` };
  }
  const c = g.coherence;
  if (!c || typeof c.ok !== 'boolean') {
    return { ok: false, message: `visibilité : ${url} ne publie pas de champ « coherence » (garde-fou absent : version du monitor sans contrôle de visibilité ?)` };
  }
  const nodes = g.nodes ?? [];
  const runs = nodes.filter((n) => /^ci:gh:[^:]+:\d+$/.test(n.id)).length;
  const clis = nodes.filter((n) => n.kind === 'cli').length;
  const ci = c.ciChecked ? `${c.checked.ci} runs GitHub en cours ou en échec < 24 h` : `CI GitHub non vérifiée (${g.ciGithub?.state ?? '?'}${g.ciGithub?.error ? ` : ${g.ciGithub.error}` : ''})`;
  const scope = `${c.checked.procs} agents CLI vivants, ${ci}, ${c.checked.units} unités systemd-run vérifiés ; graphe : ${nodes.length} nœuds, ${runs} runs GitHub, ${clis} nœuds d'agent CLI`;
  if (c.ok) {
    const pend = c.pending.length ? ` (${c.pending.length} écart(s) de moins de 3 passes en observation)` : '';
    return { ok: true, message: `visibilité OK : ${scope}${pend}` };
  }
  const list = c.missing.map((m) => `  - ${m.kind} ${m.label ?? m.id} (absent depuis ${m.passes} passes)`).join('\n');
  return { ok: false, message: `VISIBILITÉ EN DÉFAUT : ${c.missing.length} éléments en cours ne sont pas affichés\n${list}\n(${scope})` };
}

function journal(message: string): void {
  // une ligne par élément : le journal reste lisible avec `journalctl -t openclaw-monitor`
  for (const line of message.split('\n')) {
    spawnSync('logger', ['-t', 'openclaw-monitor', '-p', 'user.warning', line.trim()], { stdio: 'ignore', timeout: 5_000 });
  }
}

/**
 * Auto-vérification : un faux monitor (process séparé, `spawnSync` bloquerait un serveur local)
 * sert un graphe cohérent, un graphe en défaut, un graphe sans `coherence` et une erreur 500.
 */
async function selfTest(): Promise<void> {
  const base = { nodes: [{ id: 'gw', kind: 'gateway', state: 'running' }, { id: 'ci:gh:o/r:1', kind: 'ci', state: 'failed', pinned: true }, { id: 'cli:9', kind: 'cli', state: 'running' }] };
  const coh = { pending: [], checked: { procs: 1, ci: 1, units: 0 }, ciChecked: true };
  const bodies: Record<string, unknown> = {
    '/ok': { ...base, coherence: { ...coh, ok: true, missing: [] } },
    '/ko': { ...base, coherence: { ...coh, ok: false, missing: [{ kind: 'proc', id: 'proc:42', label: 'claude · …/app-back', passes: 3 }] } },
    '/old': { ...base },
  };
  const code = `import http from 'node:http'; const b = ${JSON.stringify(bodies)};
    const s = http.createServer((q, r) => { const x = b[q.url]; r.writeHead(x ? 200 : 500, { 'content-type': 'application/json' }); r.end(JSON.stringify(x ?? { error: 'x' })); });
    s.listen(0, '127.0.0.1', () => console.log(s.address().port));`;
  const server = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<number>((r) => server.stdout!.once('data', (d) => r(Number(String(d).trim()))));
  const self = fileURLToPath(import.meta.url);
  const run = (url: string) => spawnSync(process.execPath, ['--no-warnings', self, '--url', url], { encoding: 'utf8' });
  const cases: [string, number, RegExp][] = [
    [`http://127.0.0.1:${port}/ok`, 0, /visibilité OK : 1 agents CLI vivants, 1 runs GitHub.*3 nœuds, 1 runs GitHub, 1 nœuds d'agent CLI/],
    [`http://127.0.0.1:${port}/ko`, 1, /VISIBILITÉ EN DÉFAUT : 1 éléments en cours ne sont pas affichés\n {2}- proc claude · …\/app-back \(absent depuis 3 passes\)/],
    [`http://127.0.0.1:${port}/old`, 1, /ne publie pas de champ « coherence »/],
    [`http://127.0.0.1:${port}/500`, 1, /HTTP 500/],
    ['http://127.0.0.1:9/api/graph?inactive=1', 1, /injoignable/],
  ];
  let n = 0;
  try {
    for (const [url, want, re] of cases) {
      const r = run(url);
      const out = r.stdout + r.stderr;
      if (r.status !== want || !re.test(out)) throw new Error(`cas ${url} : sortie ${r.status}, attendue ${want}\n${out}`);
      console.log(`ok  ${url.replace(/^http:\/\/127\.0\.0\.1:\d+/, '')} → sortie ${want}`);
      n++;
    }
  } finally {
    server.kill();
  }
  console.log(`\n${n} vérifications passées`);
}

if (args.includes('--self-test')) {
  await selfTest();
} else {
  const port = process.env.PORT || '3200';
  const url = arg('--url') ?? process.env.MONITOR_GRAPH_URL ?? `http://127.0.0.1:${port}/api/graph?inactive=1`;
  const r = await verify(url);
  (r.ok ? console.log : console.error)(r.message);
  if (!r.ok && args.includes('--log')) journal(r.message);
  process.exit(r.ok ? 0 : 1);
}
