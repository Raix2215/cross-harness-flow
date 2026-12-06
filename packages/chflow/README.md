# chflow v3.7.0

`chflow` coordinates Pi, Codex, Claude Code, and Antigravity sessions across multiple projects and stable roles. It requires Node.js **22.13.0+** and has **zero third-party runtime dependencies**.

- **Interactive multi-pane orchestration** (`start`, `adopt`, `handoff`, `send`, `switch`, `respond`, `role bind --spawn`) requires **[Herdr](https://github.com/herdrdev/herdr) >= 0.9.5** and the target Harness CLI on `PATH`.
- **Headless runs & control plane** (`run`, Daemon, SQLite state, `.chflow/` mailbox, embedded WebUI) run standalone with only Node.js and the target Harness CLI (`codex`, `claude`, or `pi`).

## Install

From `packages/chflow/` in the source workspace, install with user permissions:

```sh
npm ci
npm run build
npm install -g --prefix "$HOME/.local" .
```

Put `$HOME/.local/bin` on `PATH`. With pnpm (including pnpm 12+), pack first and install offline:

```sh
npm pack
pnpm add -g --offline ./chflow-3.7.0.tgz
```

For cross-machine offline distribution, copy `chflow-3.7.0.tgz` and run:

```sh
# Linux / Unix
npm install --offline -g --prefix "$HOME/.local" ./chflow-3.7.0.tgz
```

```powershell
# Windows (with a user-writable npm prefix on PATH)
npm install --offline -g .\chflow-3.7.0.tgz
```

## Quick Start

```sh
chflow health

# Define reusable global role templates (~/.config/chflow/roles.yaml, zero credentials)
chflow role set reviewer --global --kind claude --perm readonly --desc "Cross-harness diff & security reviewer"
chflow role list --global

# Lazily instantiate global templates or define project-specific roles and hot-swap sessions anytime
chflow role set backend --kind codex --perm auto-workspace --workspace-mode workspace-write --worktree --desc "Backend implementation & tests"
chflow role bind backend --spawn
chflow send reviewer --spawn --brief-file review-brief.md

# Or spin up an ad-hoc worker pane directly (5 permission tiers: readonly | ask | auto | auto-workspace | yolo)
chflow start worker-1 --kind codex --place split --perm auto
chflow send worker-1 --brief-file task-brief.md
```

Global role templates live in `$XDG_CONFIG_HOME/chflow/roles.yaml` (override via `CHFLOW_CONFIG_DIR`) and do not clutter projects until first bound/dispatched (`role bind` or `send --spawn`). Override precedence: **per-dispatch flags > project role instance (incl. `.chflow/project.yaml`) > global role template > Skill defaults**.

### Five Permission Tiers & Harness-Owned Security

- `readonly`: read-only / plan mode (`agy --mode plan`, `claude --permission-mode plan`, `codex -s read-only`, `pi --no-mcp --tools read,grep,find,ls`).
- `ask`: interactive confirmation by the Harness (default).
- `auto`: **Harness Native Auto** (`agy --mode auto`, `claude --permission-mode auto`, `codex --approve-for-me`, `pi` default). `chflow` never presses keys on `auto` (`auto_guard: false`); switching an existing pane into `auto` without matching native flags reports `restart_required`.
- `auto-workspace`: **Workspace Auto + `chflow` permission guard**, with selectable native base (`--workspace-mode`): `agy`/`claude` (`accept-edits` default, or `auto`), `codex` (`workspace-write` default, or `approve-for-me`). Command/path safety stays governed natively by each Harness (no duplicate `chflow`-side command blacklist); `chflow` only inspects the active prompt region (`activePromptText()`) to distinguish permission dialogs from user questions.
- `yolo`: native skip-permissions flags plus filterless runtime passthrough (skipping only user questions, unsafe selections, and 3-repeat approval loops). Explicit authorization or external isolation required.
- **Resilient Native Restart, Zero-Turn/Fresh Restart & Controlled Maintenance (`--restart` / `--fresh` / `compact` / `reset`)**: Switching native permissions clears stray input drafts, uses Harness-native exit commands (`/quit` for `pi`, `/exit` for `codex`/`claude`/`agy`), escalates cleanly (`Esc`/`Ctrl+U` → `Ctrl+C`×2 → `Ctrl+D`) if exit stalls, allows freshly launched zero-turn panes to restart without an exact session ID, supports `--fresh` to drop prior conversation context cleanly, and provides draft-safe `chflow compact` (including Codex's verified second-Enter menu confirmation) and `chflow reset` sharing the per-pane delivery lock.
- **AGY & Codex Runtime Protections (`v3.7.0`)**: Detects AGY background sub-tasks (`bg:N` in footer) across daemon restarts, applies a settlement grace window with verified single late-reply correction (`late_corrected`), enforces zero auto-retry/fallback for AGY, distinguishes active Codex TUI work and non-blocking waiting notices from real permission prompts, returns `trust_required` (exit 2) for directory trust dialogs, attaches `--reply-only` MCP (`flow_reply` only) to `codex --perm readonly`, and surfaces `blocked(quota)` with reset countdowns without ever sending approval keys or leaking raw terminal lines into diagnostics.
- **Role Pool (1:N), Nested Delegation & SQLite Maintenance (`v3.7.0`)**: Roles support `max_sessions`, `pool_strategy` (`idle-first` | `least-context` | `round-robin`), `role start`, `role bind --add|--replace`, and `send --slot|--pane` alongside persisted `attended` and `max_retries` YAML defaults. Nested delegations propagate `parent_task` and dynamic `ancestor_controllers` (with `finish`/`cancel --cascade-cancel` and `handoff` ancestry sync). Lean current-project snapshots omit `audit` by default (`chflow audit`), support opt-in `--context` usage sampling (30s cache), automatic SQLite WAL checkpointing/retention, and `chflow prune --all --dry-run --vacuum`.
- **Dual-Track Pane Coordinates, 3-Class Topology & M3 Multi-Slot WebUI (`v3.7.0`)**: Preserves native Herdr `pane_id` for commands/IPC/keys while adding human-readable `<workspace>:<Tab>:<pane>` locators (`pane_locator`) and dual-format audit/log references (`pane_ref`); enforces `(pane_id, terminal_id, kind, agent_session, launch_cwd)` identity checks; syncs readable names via `herdr agent rename` without minting synthetic `kind-<6hex>` names; separates real controllers from matched unbound-role panes (with one-click rebind CTA) and ordinary observed panes; rebuilds the WebUI with Material Design 3 monochrome tonal surfaces, WCAG AA contrast, dynamic depth-layered DAGs (`L0 → L1 → L2+`), grouped 1:N role-pool slot containers with per-slot edges, lazy-loaded `/api/tasks`·`/api/queue`·`/api/audit`, context usage bars, quota countdowns, elapsed times, and `compact`/`reset` actions.

### Live Sync, Stall Liveness Probe & Lifecycle

Use `chflow health`, `chflow status`, or `chflow list --panes` to view live projects, roles, managed panes, and unmanaged agents with human-readable Herdr `workspace / tab` locations and `folder · Harness` names (raw pane IDs stay available as secondary technical identifiers). Herdr `agent list` is treated as the live source of truth: exited/closed panes without active tasks are auto-pruned, role bindings revert to `unbound` standby, and `chflow prune [--tasks]` cleans up stale entries on demand.

Before raising a `stalled` alert on long-running active workers, the Daemon runs a **two-sample liveness probe** (`CHFLOW_STALL_CONFIRM_MS`, default `20000` ms) comparing bottom-20-line screen hashes plus `out`/local session file `mtime`, eliminating false stall alerts while keeping routine monitoring zero-screen-read.

Explicit Daemon shutdown is available via `chflow stop` / `chflow quit` (pass `--force` when active tasks exist), WebUI topbar "Stop Service", or `x` (twice) in `chflow top`. Idle Daemons auto-exit after `CHFLOW_IDLE_TIMEOUT_SEC` (default 1800s with no clients) or `CHFLOW_UI_IDLE_TIMEOUT_SEC` (default 3600s when only passive WebUI tabs remain with zero live sessions or active tasks).

`chflow adopt <pane> --name <alias>` registers an existing pane; `chflow handoff <pane_or_task> --to <pane>` transfers ownership and queued receipts; `chflow start <alias> --kind <kind> --resume <id|last>` migrates an external native session into Herdr.

Workers read the brief path from the dispatch and reply with `chflow reply <task> --attempt <attempt> --ok --note '<summary>'`; `--body -` lets a read-only Worker stream its result to the Daemon. Follow-up turns require the current `--attempt`. The controller verifies the output file and closes the task with `chflow finish <task> --ok`.

## Embedded WebUI, CLI Dashboard & MCP

- **Embedded WebUI**: Starts automatically with the Daemon on `http://127.0.0.1:4317` (falling back to a free port on conflict). Features a pure monochrome light/dark visual system with muted semantic status accents, adaptive SVG brand mark & favicon, multi-project / multi-controller switching, rich controller cards & 3-tab controller drawer (`Overview` / `Workers` / `Activity`) with quick DND toggle, interactive centered DAG canvas (with touch pan, node drag & 2-finger pinch-zoom) & responsive card views (narrow/mobile breakpoints with bottom-sheet drawers and mobile-friendly modals), one-click **Focus in Herdr** (`herdr agent focus`), 5-tier permission matrix with selectable Workspace Native Base, explicit project switching & `.chflow/project.yaml` persistence, historical multi-turn task mailbox inspection & Turn `N+1` continuation, global template fill/save, session hot-swapping, and one-click operator actions.
  - Run `chflow` in an interactive terminal for live status + WebUI URL, `chflow top` for an in-place live dashboard, `chflow open` (or `chflow ui --open`) to open the browser, and `approve` / `perm` / `queue` / `view` for quick human TTY overrides.
  - For LAN / Tailnet remote access, run a standalone instance with `chflow ui --host 0.0.0.0 --allow-remote`, or stop the Daemon (`chflow daemon stop`, after confirming no active tasks) and restart it with `CHFLOW_UI_HOST=0.0.0.0 CHFLOW_UI_ALLOW_REMOTE=1` to enforce Access Token + `HttpOnly` cookie auth. Note that `?token=...` links are reusable credentials — do not share them publicly.
- **Project-scoped MCP**: Configure your host to run `chflow mcp` over stdio. It shares the same Daemon, exposes **19 compact tools** by default (including `flow_role` with `--global` template & `workspace_mode` support), and keeps `flow_respond` opt-in.

## Architecture & Guarantees

The CLI, MCP server, and embedded WebUI are thin clients to a lazily started, per-user Daemon backed by SQLite, global role templates (`~/.config/chflow/roles.yaml`), and workspace `.chflow/` mailboxes (with fallback mailbox when no writable workspace exists). Herdr carries short control signals while the Daemon handles live reconciliation, coalesced notifications, typing-aware delivery deferral (`chflow inbox` / `chflow flush`), two-sample stall liveness verification, and retry/fallback scheduling.

`--machine` routes Herdr operations over SSH; cross-host file exchange requires a shared mounted mailbox and Worker callback connectivity to the owning Daemon. Antigravity (`agy`) is strictly attended-only (`--attended`) and excluded from unattended runs, automatic retries, and automatic fallbacks.

## Development

Run `npm run build` to compile to `dist/`, `npm run test:e2e` for the full black-box E2E suite, and `npm run pack:check` for the offline npm tarball verification (including `LICENSE`).
