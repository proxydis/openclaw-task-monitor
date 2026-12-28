# OpenClaw Task Monitor

**English** · [Français](README.fr.md)

Real-time dashboard for an [OpenClaw](https://github.com/openclaw/openclaw) install:
agents, sessions, subagents, tasks and the CPU/RAM footprint of every unit, in a single tree.

**No model call, no token spent.** The tool only reads information OpenClaw already
produces: the SQLite state database, session files, transcripts and `/proc`.

![Dashboard screenshot](docs/screenshot.png)

## What it shows

- **Tree** `agent → session → subagent → task`, collapsed on idle units
- **State** of every unit: running · idle · paused · finished · failed · killed · scheduled
- **CPU and RAM per unit** — CPU is a percentage of one core (like `top`), RAM is the
  cumulative RSS of the whole process subtree attached to the unit
- **Tokens per unit — `IN` / `OUT` / `CACHE` columns**, read from the local Claude CLI
  transcripts: no API call, no token spent by the measurement itself. `IN` covers input plus
  cache writes (full rate), `OUT` the generation (reasoning included), `CACHE` the context
  read back (~10% of the input rate). A dash means “nothing measurable”, not “zero”; a `~`
  marks a value that is still incomplete or comes from the SQLite fallback
- **Short task title**, extracted from the last user message of the transcript, to tell
  at a glance what the work in progress is about
- **Machine health**: CPU, memory, swap, load, gateway uptime
- **Graph view** — who launched whom: Gateway → agents → sessions → subagents and separate
  jobs, drawn as an animated pannable/zoomable graph. Clicking a node opens its type (agent,
  subagent, separate job), launch time, model and effort level, what it is doing (prompt,
  command or job), live token count since launch, state, and every process it owns. Every
  live OpenClaw process is placed in exactly one node (gateway workers, browser, `openclaw-*`
  services and stray processes included). Served by `/api/graph`, polled only while the tab is open
- Live detail panel, text filter, raw process tab
- **Interface in English or French**, switchable from the `EN / FR` toggle in the top-right
  corner (English by default, choice remembered in the browser)

## Requirements

| | |
|---|---|
| OS | Linux — the tool reads `/proc` |
| Node.js | **≥ 22.5**, required by the built-in `node:sqlite` module (`node --version` to check) |
| OpenClaw | a local install, readable by the user running the monitor |
| Port | `3200` free by default (configurable) |

Nothing else to install: no database, no external service, no API key.

## Install and run

### Option A — as a systemd user service (recommended)

Starts on boot, restarts on failure, memory-capped. One command:

```bash
git clone https://github.com/proxydis/openclaw-task-monitor.git
cd openclaw-task-monitor
./install.sh
```

`install.sh` does everything: installs dependencies, builds the production bundle,
generates the `~/.config/systemd/user/openclaw-monitor.service` unit, enables it and
starts it. Once it prints `✓ http://127.0.0.1:3200`, open that URL.

To use another port:

```bash
./install.sh 3300
```

To keep the service alive after logout (otherwise systemd stops user services at the end
of the session):

```bash
sudo loginctl enable-linger "$USER"
```

### Option B — run it by hand, no systemd

Useful to try it out or on a machine without systemd:

```bash
git clone https://github.com/proxydis/openclaw-task-monitor.git
cd openclaw-task-monitor

npm install                                     # dependencies
npx next build                                  # production build
cp -r .next/static .next/standalone/.next/static # static assets of the standalone bundle

PORT=3200 node .next/standalone/server.js       # start
```

Then open <http://127.0.0.1:3200>. Stop it with `Ctrl+C`.

### Option C — development mode

Hot reload, no build step:

```bash
npm install
npm run dev     # http://127.0.0.1:3200
```

### Check it works

```bash
curl -s http://127.0.0.1:3200/api/state | head -c 200   # JSON snapshot
```

An empty tree usually means the monitor is not looking at the right install: see
`OPENCLAW_HOME` below.

## Configuration

Every setting goes through environment variables.

| Variable | Default | Role |
|---|---|---|
| `PORT` | `3200` | listening port |
| `HOSTNAME` | `127.0.0.1` | listening interface |
| `OPENCLAW_HOME` | `~/.openclaw` | root of the supervised install |
| `MONITOR_REDACT` | — | `1` masks all business content (see below) |
| `MONITOR_PLAN_USAGE` | — | `0` disables the plan-usage card (no network call) and its *By model* tab (no transcript scan) |
| `CODEX_HOME` | `~/.codex` | Codex CLI directory: read-only ChatGPT session for 5h and weekly limits (OpenClaw fallback if missing or expired). Refreshes every 5 min, disabled by `MONITOR_PLAN_USAGE=0` |
| `MONITOR_PLAN_TTL_MS` | `600000` | polling interval of the usage endpoint; the API grants about one call every 5 min, going lower gets the account rate-limited |
| `MONITOR_CI_STATE_DIR` | `~/ci-runner/etat` | state files written by the local CI runner hooks (`<runner>.json`, `historique.jsonl`), see *Local CI jobs* |
| `MONITOR_CI_GITHUB` | — | `0` disables GitHub CI reading (no `gh` call), see *GitHub CI* |
| `MONITOR_CI_GITHUB_REPOS` | — | extra GitHub repositories to watch (`owner/a,owner/b`) |
| `MONITOR_CI_GITHUB_DEFAULT_REPOS` | *(empty)* | comma-separated repositories tried by default (e.g. `acme/app-back,acme/app-front`), kept only if `gh` can see them (404/403 silently ignored, retried after 1 h); empty: none |
| `MONITOR_CI_UNIT_RE` | `^gh-runner-[\w.-]+\.service$` | systemd `--user` units treated as self-hosted GitHub Actions runners |
| `MONITOR_TRELLO_BOARD` | — | short id of the Trello board shown in the *Work* tab; empty: no Trello |
| `CYCLE_LOT_CYCLES_DIR` | `~/agentic-dev/cycles` | batch cycle states (`<version>/etat.json`) and relay heartbeat (`.veille.json`) written by `cycle-lot` ([agentic-dev](https://github.com/proxydis/agentic-dev)) |
| `CYCLE_LOT_RELAY_UNIT` | `cycle-lot-relais` | systemd `--user` unit of the batch cycle relay, without suffix |
| `CYCLE_MOBILE_CYCLES_DIR` | *(empty)* | mobile batch cycle states (`M<x.y.z>/etat.json`) and relay heartbeat (`.veille.json`) written by `cycle-mobile`; empty: mobile cycle not shown, see *Mobile batch cycle* |
| `CYCLE_MOBILE_RELAY_UNIT` | `cycle-mobile-relais` | systemd `--user` unit of the mobile cycle relay, without suffix |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | where the Claude Code OAuth token is read from (read-only) |

With systemd, edit the generated unit then reload:

```bash
systemctl --user edit --full openclaw-monitor.service
systemctl --user restart openclaw-monitor.service
```

## Security — read before exposing the service

The dashboard displays **the content of the requests sent to the agents**, channel names
and session identifiers. It has **no authentication**.

- It listens on `127.0.0.1` by default. Only bind it to `0.0.0.0` on a trusted network,
  or put it behind an authenticated reverse proxy.
- For a screenshot, a demo or a public talk, run it with `MONITOR_REDACT=1`: the tree
  structure and the CPU/RAM measurements stay intact, but task prompts, channel names,
  paths and hostname are replaced by neutral labels.

## Data sources (read-only)

| Data | Source |
|---|---|
| Agents, workspace, model | `openclaw.json` + `agents/*/` |
| Sessions, channel, last activity | `agents/<id>/sessions/sessions.json` |
| Title of the running task | last user message of the `.jsonl` transcript (tail of the file, 512 KB max) |
| Tasks, subagents, flows, cron | `state/openclaw.sqlite`, opened `readOnly` |
| CPU / RAM | `/proc/<pid>/stat`, `/proc/meminfo`, `/proc/stat` |

### Attaching a process to a session

The gateway starts every CLI runtime (`claude`, `codex`, `gemini`) with
`--append-system-prompt-file`. That file contains a
`Runtime: agent=… | session=… | model=…` line, which gives an **exact** process → session
mapping. The whole process subtree — MCP servers, shells, tools — is accounted for on that
session. Failing that, the process `cwd` is compared to the declared workspaces to at least
attach the agent. The rest of the gateway subtree is accounted as “gateway”, Chrome as
“browser”.

### Batch lanes and real-world proofs (`run-lot.sh`, `run-reel.sh`)

- **Lanes**: under the unit of a `run-lot.sh <dir> pre|impl` batch, one node per lane (A, B, C,
  FIN). When the FIN phase runs as two parallel queues, one per repository, the lanes are
  `FIN-back` and `FIN-front`; each Claude pass goes to the queue of its repository.
- **Mechanical part of FIN** (`fin-mecanique.sh`, no Claude): the lane shows “mechanical part ·
  pass N” (light pass included), “waiting for the other queue”, a red mechanical part as a note
  (not a lane failure until the phase ends failed), the fix pass that follows, and the
  `fin-mecanique.sh` subtree (pytest, vitest, build, e2e). An application end counts as one step.
- **Real-world proofs** (`run-reel.sh <dir> [<proofs>]`): one node per pass (“REEL
  a-designations”) with its state, log, section and processes; the job carries the final `rc`
  and the proofs file.

`node scripts/essai-voies.mts` replays real and synthetic chain logs offline.

### Mobile batch lanes (`run-lot-mobile.sh`)

A mobile batch gets the same lane nodes under the unit of its `run-lot-mobile.sh <dir>
pre|impl|fin`, named after the application: `ios`, `commun`, `android` (`PRE`, then `FIN-ios`… in
the other modes). A rerun of the batch (`m010r1`) has its own lanes next to the first run.

- Each pass runs in its **own** systemd unit; that unit and its processes are shown in the lane, not
  as a separate job. A pass whose batch is unknown keeps its own node.
- The launcher writes no lane marker and no “step started” line. The current step is the first one of
  the lane missing from `<PREFIX>-ok.txt`; its progress comes from the date of its prompt file, the
  `=== début` line of its log and the chain log.
- A waiting lane says what it waits for: a Claude slot, memory, another step (`apres=`), or the
  machine locks of the mechanical part. A Claude usage limit shows the lane paused, not failed.
- “Steps done” counts every run of the batch folder (`34/36`), since a rerun skips them.

`node scripts/verif-lot-mobile.mts` checks these lanes offline.

### Local CI jobs (self-hosted runners)

When the GitHub Actions runners of a batch run on this machine (`gh-runner-*.service` user
units), the Graph view shows them without any network call:

- **One node per live runner** under the gateway (“Local CI · runner-back”): free or busy,
  its processes, the memory of its cgroup (`memory.current`, `memory.swap.current`,
  `memory.peak`, number of `memory.high` events, limits) and its last known job with links.
- **During the CI step of a `run-lot.sh` batch** (after `##### phase FIN terminée`), the FIN
  lane stays running with “CI of the batch PRs · 1/2 verdicts”, and gets one child node per PR
  (“CI back #276”): waiting for the other CI job, for a slot or for memory, running on which
  runner and slot. The PR node disappears once its verdict is known (or on conflict or
  refusal). The `Runner.Worker` subtree of the job
  (and the `sleep` holding the slot) is accounted on the PR node; the runner base processes
  stay on the runner node.
- **Clickable GitHub links** (job, run, PR, PR checks): they open from any machine of the
  network; this local part never calls GitHub.

Sources: the batch chain log (`CI : …` lines written by `ci_fin`), the runner hook state files
(`MONITOR_CI_STATE_DIR`), `.runner` in the runner install directory, and the unit cgroup under
`/sys/fs/cgroup/user.slice/user-<uid>.slice/user@<uid>.service/app.slice/`. A state file
saying “queued” or “running” while the runner has no `Runner.Worker` process is shown as an
interrupted job. `node scripts/verif-ci-local.mts` checks the parsing offline.

### GitHub CI (jobs running on other machines)

**Only CI in progress or waiting is displayed**, in the active view and with finished / idle units
alike: a finished run, job, batch PR or bench (success, failure, cancelled…) leaves the graph, and
so does an idle “GitHub CI · <repo>” node. A finished parent stays while it carries a displayed
descendant. Runner nodes and batch lanes are not concerned. `node scripts/verif-ci-affichee.mts`
checks this rule offline.

Jobs that run on other machines, or on local runners without the state hook, are invisible to
local CI. The Graph view therefore also reads the GitHub Actions runs of the watched repositories, **read-only**, through the
machine's already authenticated `gh` (`gh api --method GET`; the monitor reads or stores no token):

- **One node per run** (“GitHub CI · back · Back CI/CD · #331”): under the batch CI-step PR,
  else under the batch of its branch, else under the stable **“GitHub CI · <repo>”** node of the
  gateway; running (“tests-1 @ runner-a · 3/7 jobs finished”) or queued, with run / PR / checks
  links. Attachment never decides whether the node exists.
- **One node per non-skipped job** (“tests-2 · runner-a”) while it is queued or running, with the
  runner executing it, its times and duration. Red and skipped jobs are listed on the run panel.
- **Batch CI-step PR node**: while the chain log has no verdict and no local runner state file
  carries the PR, its subtitle shows the GitHub run state.

**What is read no longer depends on any batch** (previously, finished runs were kept 12 h
only for the branches of a live `run-lot.sh`, 30 min otherwise, so everything vanished as soon as
a batch was launched another way). Repositories read: local runners (`.runner`),
`MONITOR_CI_GITHUB_REPOS` and `MONITOR_CI_GITHUB_DEFAULT_REPOS`. For each one, the
snapshot keeps (finished runs are read but not displayed):

- every run **in progress or queued**;
- for each **(workflow, event, branch)** pair, the last finished run of the last **48 h**, or
  **7 days** for a **failure**. A failure is only replaced by a newer run of the same pair, never by
  a success on another branch; `pull_request` and `workflow_dispatch` on one branch are two pairs.
  A **skipped** run is never kept and replaces nothing; a **cancelled** run is kept without
  replacing the last verdict of its pair;
- at most 12 runs per repository, plus **pinned** runs that are never cut: in progress, and
  **failures younger than 24 h**.

Requests: an unbounded `per_page=30` was drowned by scheduled workflows (backups, probes:
dozens of runs in 2.5 days on a single repository, most of them skipped). The main list is bounded by
`created>=<D-2>` and takes 100 runs (a second page if GitHub reports more); 7-day failures have
their own `status=failure` list, re-read at most every 10 min. Jobs of pinned runs are read
first. Batch branches and PRs (`etapes.txt`, `REPO_<X>=` of `lot.conf`, chain log) are only used
for attachment now.

Never during rendering: the graph shows the last snapshot, refreshed in the background every
30 s while a run is active, 90 s when idle, 2 min after a failure, 15 min once the API quota is
hit; at most 12 s per call and 16 calls per pass, jobs of finished runs cached. When `gh` fails
(missing, not authenticated, network, quota) the rest of the graph is unaffected and a discreet
“GitHub CI unavailable” chip appears in the HUD (cause and last successful read in its tooltip).
`node scripts/verif-ci-github.mts` checks parsing and caching with a fake `gh`, and replays a
synthetic “CI without batch” scenario (`scripts/fixtures/visibilite-sans-lot`).

### Agent CLIs (`claude`, `codex`, `gemini`), whatever launched them

Delegated work no longer always goes through OpenClaw subagents: `claude --print` processes are
started directly by `systemd-run`, a chain script, `run-lot.sh` or a terminal. The Graph view
guarantees **one node per live root agent-CLI process** (a `claude` started by another `claude`'s
tool belongs to its parent's pass), without depending on `run-lot.sh`:

- already carried by a node (gateway OpenClaw session, batch lane, real-world proof, agent systemd
  job with a single agent CLI): no duplicate, the job is **enriched** — subtitle
  “claude · <start of the prompt>”, *Prompt* and *Working directory* facts;
- several agent CLIs in one job (batch resumed without `run-lot.sh`): one node per agent under the
  job;
- a `systemd-run` unit no agent claims (free name): a `u:<unit>` node;
- otherwise (terminal, `nohup`): a node under the agent whose workspace contains its directory,
  else under the gateway.

Label: readable start of the prompt (`--print "<prompt>"` or first argument), else service
subcommand (`codex app-server`), else working directory (`/proc/<pid>/cwd`). Subtitle: launcher
taken from the cgroup (systemd unit, e.g. `lot-demo-impl`, or session scope) and duration. Only the
command line already read by `procs.ts`, the cgroup and the `cwd` link are read (no transcript for
these nodes); `MONITOR_REDACT=1` hides labels, prompts and facts.

### Visibility check (“invisible work”)

On every graph pass, `lib/coherence.ts` compares what the monitor reads with the **active view**:

- (a) is every live root agent-CLI process in a node? An infrastructure node (gateway, service,
  “other”) does not count: a session absorbed by the gateway is a gap
- (b) does every GitHub run read as in progress or queued have its node? (rule rewritten
  independently of the selection; finished runs, failures included, are hidden on purpose and
  never a gap; skipped when GitHub is not read)
- (c) does every running **transient** systemd user unit (`systemd-run`) have a node (its own, or
  one carrying one of its processes)?

The result is published in `/api/graph` (`coherence: { ok, missing[], pending[], checked,
ciChecked }`). A gap is only reported (`missing`, `ok: false`) after more than 2 consecutive
passes. In the Graph view: a **persistent red banner** “N running items are not displayed” with an
expandable list; otherwise a discreet **green chip** “all visible” (details in its tooltip).

From the command line (cron, timer):

```bash
node scripts/verif-visibilite.mts                # 0: all visible; 1: gap, monitor unreachable
                                                 # or no `coherence` field
node scripts/verif-visibilite.mts --log          # also writes a gap to the journal
journalctl --user -t openclaw-monitor            # (logger -t openclaw-monitor), nothing else
node scripts/verif-visibilite.mts --url http://127.0.0.1:3299/api/graph?inactive=1
```

The port comes from `PORT` (3200 by default). The healthcheck (`healthcheck.sh`) only restarts, it
does not alert, so this check is not wired into it. To run it every 5 min, copy
`openclaw-monitor-visibilite.{service,timer}.example` to `~/.config/systemd/user/` (without
`.example`, replacing `__APP_DIR__` and `__NODE__`), then
`systemctl --user enable --now openclaw-monitor-visibilite.timer`. No external message is sent.
`node scripts/verif-coherence.mts` replays the “CI without batch” scenario (no `run-lot.sh`,
synthetic GitHub runs, 4 `claude` processes) and the variants where an item is missing.
`node scripts/verif-runtimes.mts` replays, on a synthetic process tree, the ways OpenClaw starts a
session (direct child of the gateway, or under `service-child-group-anchor.js`, with or without a
worker) and checks the Tree, Process and Graph views.

### Batch cycle (`cycle-lot` relay)

When batches follow the developer ↔ reviewer cycle of [agentic-dev](https://github.com/proxydis/agentic-dev),
the Graph view shows its relay under the gateway (“Batch cycle relay”, failed when its heartbeat
is older than 6 minutes) and one node per batch (“Batch 1.0.0 cycle”): step, who has the hand,
review rounds, batch and delivery PRs, pending wake-up, and as children the GitHub runs the relay
waits for.

- **Batch progress**: the top right corner of the batch node shows the cards done by the
  developer out of the batch cards (`4/22`), with a gauge under the title. A card is done once
  `run-lot.sh` has moved it to Waiting for review (its pass is pushed), or further (Under review,
  Finished). A card sent back to Work in progress at the verdict is counted as not done again;
  a canceled or archived card leaves the total.
- The relay reads the Trello board on each pass and writes the count into the batch state
  (`avancement`). The panel adds the count per Trello list and the time of the reading; a failed
  read keeps the last count and shows the error.

Sources: `CYCLE_LOT_CYCLES_DIR` (`<version>/etat.json`, `.veille.json`); the monitor itself makes
no network call. `node scripts/verif-cycle-lot.mts` checks the reading offline.

### Mobile batch cycle (`cycle-mobile` relay)

Mobile batches (`M<x.y.z>`, iOS / shared / Android lanes) follow their own cycle, `cycle-mobile`,
with its own relay and steps. Once `CYCLE_MOBILE_CYCLES_DIR` is set, the Graph view shows them
the same way as web batches: a “Mobile cycle relay” node under the gateway (failed when its
heartbeat is older than 6 minutes; kept in the full view even without a batch, *idle*), and one
node per batch (“Mobile batch M0.2.0”) with its step, hand, review rounds (out of 5), batch
and delivery PRs, wake-ups and stop note. A delivered or abandoned batch stays visible 24 h.

- **Steps where nobody acts** (the hand is on the relay): `ci-pr`, `ci-release`, `ci-livraison`,
  `etiquette` (the relay waits for GitHub), `attente-banc`, `banc-release`,
  `installation-validation`, `validation-ipad` (the relay waits for the iPad, or for the Xcode Cloud
  build; `attente-banc` waits for the CI once every bench is done). `pause-quota` and `arret` are
  shown paused; the other steps show who has the hand.
- **Children of the batch node**: the CI of each batch or delivery PR (verdict of the CI judge),
  the release push, the iPad bench of each PR and of the release, the Xcode Cloud build and iPad
  install, the validation routes; each one only while in progress or waiting.
- **Panel**: iPad bench per PR (required, state, detail) and waivers, iPad awaited since and
  reminders, branch followed by the iPad watcher and advance of its worktree, Xcode Cloud 80 %
  notice and lifted threshold, quota pause with its resume time, stop step and reminders, open
  interventions and settings, red CI runs in a row, lanes, units prefix.
- Only `M<x.y.z>/etat.json` is read: `etat.essai.json` (dry-run mode), `etat.json.prec` and folders
  that are not mobile batches are ignored; an unreadable state keeps its last reading.
- **Batch progress**: same `done/total` count, gauge and panel facts as a web batch, read from the
  `avancement` field that the mobile relay writes on each pass (also during `arret` and
  `pause-quota`); no gauge as long as the state has no such field. The panel also lists the batch
  cards and pending moves.

Example drop-in (`~/.config/systemd/user/openclaw-monitor.service.d/85-cycle-mobile.conf`), then
`systemctl --user daemon-reload && systemctl --user restart openclaw-monitor.service`:

```ini
[Service]
Environment=CYCLE_MOBILE_CYCLES_DIR=/path/to/mobile/cycles
Environment=CYCLE_MOBILE_RELAY_UNIT=cycle-mobile-relais
```

`node scripts/verif-cycle-mobile.mts` checks the reading offline (one fixture per step).

### Running tasks

Agent CLI turns are only written to `task_runs` once they end. A “running” task is
therefore either an unfinished `task_runs` row, or a **synthesized turn** built from a live
process, titled with the last user message of the session.

## Cost of a snapshot

One `/proc` scan, four SQLite queries and a few file-tail reads: 20 to 300 ms, ~60 MB of
RSS. The token columns add ~4 ms per cycle: the Claude CLI transcripts (up to 27 MB each,
~1 GB in total) are read **incrementally** — only the bytes appended since the previous
cycle, with a short-circuit on unchanged size and `mtime` and an 8 MB per-cycle budget while
catching up at startup (see `lib/token-usage.ts`). The snapshot is shared across every client — at most one scan every 1.5 s — and pushed
over SSE every 2 s. The service is capped at `MemoryMax=600M`.

## API

- `GET /api/state` — full JSON snapshot
- `GET /api/stream` — SSE stream, one frame every 2 s
- `GET /api/graph` — active Graph view (what is running); `?inactive=1` adds idle units,
  except finished CI. `coherence` field: visibility check above

Snapshots carry no interface text: any label produced by the tool is emitted as a
translation key (see `lib/i18n.ts`) and rendered by the browser in the selected language.

## Operating the service

```bash
systemctl --user status  openclaw-monitor      # state
systemctl --user restart openclaw-monitor      # restart
journalctl --user -u openclaw-monitor -n 50    # last 50 log lines
```

Update to the latest version:

```bash
git pull
./install.sh          # rebuilds and restarts the service
```

### Healthcheck and auto-restart

`install.sh` also installs a timer that requests `http://127.0.0.1:<port>/` once a
minute and restarts the service when it stops answering:

```bash
systemctl --user list-timers openclaw-monitor-healthcheck.timer
journalctl --user -u openclaw-monitor-healthcheck -n 30
./healthcheck.sh                                  # run one probe by hand
```

It exists because `systemctl status` is not enough. A `next-server` process can
keep its unit `active/running` with `NRestarts=0` while having lost its listening
socket — nothing connects any more, and systemd reports a healthy service. Only a
real request against the port sees it.

Three safeguards keep it from doing more harm than the failure it repairs:

- three probes five seconds apart before it acts, so one dropped request costs
  nobody a restart;
- a unit that is `inactive` is left alone — `Restart=always` already covers
  crashes, so an inactive unit means a human stopped it on purpose;
- a five-minute cooldown between two automatic restarts. Past that the script
  logs the reason and refuses to act, because a service dying again within five
  minutes has a different problem and a restart loop would only bury the evidence.

Tune it through the `Environment=MONITOR_HC_*` lines of
`openclaw-monitor-healthcheck.service`, or turn it off with
`systemctl --user disable --now openclaw-monitor-healthcheck.timer`.

Uninstall:

```bash
systemctl --user disable --now openclaw-monitor-healthcheck.timer
systemctl --user disable --now openclaw-monitor.service
rm ~/.config/systemd/user/openclaw-monitor.service
rm ~/.config/systemd/user/openclaw-monitor-healthcheck.{service,timer}
systemctl --user daemon-reload
```

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Cannot find module 'node:sqlite'` | Node.js older than 22.5 — upgrade Node |
| `EADDRINUSE` on startup | port already taken — `./install.sh <other-port>` |
| Plan card shows “Anthropic is rate-limiting…” | normal: the usage endpoint grants ~1 call every 5 min and the Claude CLI shares that quota. The gauges keep their last reading and polling resumes on its own; only raise `MONITOR_PLAN_TTL_MS` if it persists |
| Empty tree, no agent | wrong install root — set `OPENCLAW_HOME` to the folder that holds `openclaw.json` |
| `sqlite: …` warning in the banner | `state/openclaw.sqlite` unreadable (permissions, or gateway never started) |
| Page stuck on “connecting to stream…” | server down or unreachable — check `journalctl --user -u openclaw-monitor` |
| Page alternating between “live” and “reconnecting” every second | the process is up but no longer listening: the SSE socket opened earlier still delivers its tick while every new request is refused. Confirm with `ss -tlnp \| grep 3200` — the healthcheck timer repairs this within ~90 s, `journalctl --user -u openclaw-monitor-healthcheck` says what it saw |
| CPU shown as 0 % everywhere | the monitor only sees the processes of the user it runs as; run it as the user that owns the gateway |

## License

MIT — see [LICENSE](LICENSE).
