# orc

Open-source, CLI-first, chat-native **multi-domain task orchestration workbench** powered by [harnix](https://github.com/sunzhenkai/harnix).

`orc` unifies **general Chat** and **structured multi-agent task workflows** inside your terminal:

- **Multi-domain workspaces** (`personal`, `work`, or custom domains) with isolated tasks, chat histories, working directories, system prompts, default agent bindings, and provider allowlists.
- **Chat-first, dual-track UX**: chat freely in any domain, then promote a conversation into a structured task (`$promote`) without losing context.
- **Unified 12-state Task Machine & Intelligent Dynamic Policy Planning**: every task runs on one strongly-validated state machine (`draft → exploring → planning → plan_ready → approved → running → verifying → completed`, plus `paused`/`blocked`/`failed`/`cancelled`) governed by 3 orthogonal axes (`planMode`: `none|light|formal`, `executionMode`: `direct|dag`, `verificationMode`: `quick|strict`). `simple` / `medium` / `complex` serve as default presets and board badges—not rigid cages—allowing free mixing, subtask-free `direct` execution, and mid-flight escalation/downgrade without losing context, todos, or checkpoints.
- **Default Git Worktree Isolation (`.worktrees/` end-to-end pipeline)**: enabled by default (`UiPreferences.useWorktree = true`, overridable via `$worktree on|off`, `orc worktree mode`, `ORC_WORKTREE`, or `--no-worktree`), non-readonly tasks in Git repositories automatically run in dedicated `.worktrees/<code-lower>-<slug>` worktrees on `task/<code-lower>-<slug>` branches isolated from main-checkout uncommitted edits. Task sessions, subtasks, specialist delegations, code review, prompts, Git delivery gates, and safe cleanup (`$worktree` / `orc worktree` / `orch_*_worktree`) share one consistent worktree lifecycle; dirty or unmerged worktrees are never silently removed (forced removal is gated by the Dangerous-Action Guard).
- **Decoupled Orchestrator vs Sage, Multi-Session Concurrency & Global Notifications**: `Orchestrator` is a human-driven transparent workbench (regex auto-tracking off by default; opt-in via `$task auto on`, explicit tasks via `$ship`/`$shape`/`$fix`/`$epic`/`$research`/`$task new|bg`), while `Sage` is an agent-driven end-to-end delivery partner running directly in concurrent sessions with compact single-line progress (`Ctrl+O` expands) and no mechanical write modals in `auto` mode (`DangerGuard` and explicit `$epic`/`$research` phase gates remain enforced). Every `Chat`, `Orchestrator`, and `Sage` session runs concurrently via `SessionRunnerService` without blocking switching (`$session [all]` / sidebar click / `Ctrl+K`), and `NotificationService` delivers task handoffs and background session completions uniformly across all modes and sessions via the Action Strip, `Ctrl+N` Inbox, and `$do`.
- **Heterogeneous multi-subtask DAG execution**: split an approved plan into dependent subtasks (`S1`, `S2`, ...) and bind **a different mature Agent + Model to each subtask** — mixing built-in LLM harnesses (`native`, `pi`) and local ACP coding agents (`opencode`, `claude-code`, `codex`, `kimi`, `cursor-agent`, `gemini-cli`, `qodercli`, `antigravity`, etc.).
- **Human-in-the-loop safety, dangerous-action guard & takeover**: inline approval prompts (`[y/a/n]`) for write/exec actions plus a runtime **Dangerous-Action Guard** (on by default, toggleable via `$permission guard [on|off]`) that intercepts 6 high-risk categories (remote push/publish including `git push`, destructive Git history/working-tree resets, recursive/disk deletes, database `DROP`/`TRUNCATE`/unfiltered `DELETE`, infra/deploy mutations, and privilege/guard escalations), requiring per-call confirmation with a red risk banner in both `ask` (bypassing session `allow_kind`) and `auto` modes and failing closed in non-interactive runs; upstream summary/artifact handoffs between heterogeneous agents, one-command retry with a stronger agent/model, and `$attach <subtask>` to converse directly with any subtask's dedicated agent session.
- **Mission Deck terminal TUI** (powered by `@mariozechner/pi-tui` differential rendering with native scrollback preservation): explicit mode switching (`Ctrl+K` / `$switch` between **Chat**, **Orchestrator**, and **Sage**), interactive 4-tab Mission Board (`Ctrl+B` / `$board`: **Tasks** / **Todos** / **Workers** / **Archive**), unified **Agent Plugin** layer (live `orc` process command control across `native`/`pi`/`acp` via loopback IPC + MCP bridge, plus hierarchical multi-level **Todos** step tree plugin), **Orchestrator** task orchestration with persistent breakpoint checkpoints & cross-restart resume, **Sage** adaptive end-to-end delivery mode (context aggregation, read-only intent reconnaissance, right-sized planning, role/subtask execution, preference-aware code review & structured wrap-up knowledge/gap tracking), framed composer dock with telemetry, `$` mode-aware command completion, `/` skill completion, `@path` mentions, `!`/`!!` local shell, `Ctrl+G` agent picker, `Ctrl+L` pure model picker, and `Ctrl+P` 4-section plan reviewer.
- **Six-Role Specialist Pantheon (`harness + model` per role) & `@council` multi-model consensus**: bind persistent `native` / `pi` / `acp` + `model` combinations to **Orchestrator**, **Explorer** (readonly reconnaissance), **Oracle** (readonly strategic advisor/reviewer), **Council** (parallel multi-seat inquiry + Master synthesis), **Designer** (UI/UX), and **Fixer** (bounded coding). Invoke `@council <question>` or `@explorer` / `@oracle` / `@designer` / `@fixer` directly in Chat/Orchestrator (coexisting with `@path`), configure via `$role` or `orc role`, or let `Orchestrator` dispatch parallel background experts and `role:<id>` subtasks visible live in **Board → Workers**.
- **No reinvented agent runtime**: `orc`'s own agent capabilities and ACP process pooling run directly on `harnix`. Non-TTY environments or `--plain` / `ORC_PLAIN_REPL=1` gracefully fall back to the lightweight readline REPL, and all `--json` scriptable subcommands remain 100% intact.

## Architecture

```text
src/
├── domain/     Pure types, task state transitions, 4-section plan validator, DAG cycle/ready solver
├── adapters/   node:sqlite storage (WAL + migrations), 0600 secret store, HarnixBridge (native/pi/acp), scoped local tools
├── app/        DomainService, AgentService, ChatService, PlannerService, Orchestrator (DAG + handoff + takeover)
└── cli/        Interactive chat REPL ($domain, $promote, $plan, $split, $assign, $run, $attach) + scriptable subcommands (--json)
```

## Requirements

- **Node.js >= 22.5.0** (uses built-in `node:sqlite`, zero native C++ build dependencies)
- **pnpm >= 10** (auto-resolved via `pnpm`, `corepack`, or `npx` during one-line install)

## Install

One-line install (Linux / macOS):

```bash
curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | bash
```

Installs the `orc` executable to `~/.local/bin/orc` (with app files in `~/.local/share/orc`). Re-run the same command anytime to update.

Custom install options:

```bash
# System-wide install (binary in /usr/local/bin, app files in /usr/local/lib/orc)
curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | sudo INSTALL_DIR=/usr/local/bin bash

# Install a specific branch, tag, or commit
curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | VERSION=v0.1.0 bash
```

## Quick Start

After installing `orc` (or running `pnpm install && pnpm build` in a local checkout and replacing `orc` with `node dist/cli/bin.js`):

```bash
# Discover & sync locally installed mature ACP coding agents
orc agent discover --sync

# Or add any 3rd-party provider from the cached models.dev catalog (auto-fills URL, env & models)
orc provider catalog refresh
orc provider add-catalog deepseek

# Or import specific provider(s) from `senv ai provider` (zero plaintext keys on disk)
orc provider sync-senv api

# Or add an OpenAI-compatible / Anthropic provider manually for native & pi harnesses
orc provider add openai \
  --kind openai-compatible \
  --base-url https://api.openai.com/v1 \
  --model gpt-4o \
  --api-key-env OPENAI_API_KEY

# Launch the interactive chat & task console
orc
```

To install `orc` from a local checkout:

```bash
SOURCE_DIR=. ./scripts/install.sh
orc
```

## Interactive Mission Deck TUI

Start `orc` in any TTY to launch the interactive Mission Deck TUI (pass `--plain` or set `ORC_PLAIN_REPL=1` for the lightweight readline fallback):

### Keyboard Shortcuts & Prefixes

| Shortcut / Prefix | Action |
|---|---|
| `Ctrl+T` | Show or hide the right Task Sidebar (persisted; auto-folds below 96 columns) |
| `Ctrl+R` | Focus/unfocus the right Task Sidebar (`↑↓`/`Enter` or `1-9` switch, `p` pause, `a` archive, `v` plan, `u` clear focus; falls back to quick picker on narrow terminals) |
| `Ctrl+N` | Open Task Inbox (`$inbox`) to review human-readable finished task summaries & dispose without leaving Main Session |
| `Ctrl+X` | Return from any task or subtask session back to the Main Orchestrator session |
| `Ctrl+K` | Switch work mode (`Chat` / `Orchestrator` / `Sage`) |
| `Ctrl+B` | Open or close interactive Mission Board (`1.Tasks` / `2.Todos` / `3.Workers` / `4.Archive` — time-sorted, foldable archive with resume & sole TUI delete gate) |
| `Ctrl+G` | Open Agent picker (pinned saved presets + `native` / `pi` / one-click auto-sync & connect local ACP agents) |
| `Ctrl+L` | Open Model picker for the active agent, immediately followed by Reasoning Effort selection |
| `Ctrl+P` | Open 4-section Structured Plan reviewer (`[A]` approve / `[R]` revise) |
| `Ctrl+O` | Expand or collapse thinking blocks, tool cards, shell outputs & multi-level Todo tree |
| `Shift+Tab` | Cycle saved `agent + model + effort` presets in order (persisted; use `$think` for standalone effort) |
| `Esc` | Close overlay, cancel active foreground turn (`AbortController`), or pause focused running background task |
| `$` | Mode-aware built-in command autocomplete (merges workspace prompts & ACP commands) |
| `/` | Universal `/skill` autocomplete (works at line start or inline) |
| `@role` / `@path` | Specialist role (`@council`, `@explorer`, `@oracle`, `@designer`, `@fixer`, `@orchestrator`) & fuzzy workspace file autocomplete |
| `!<cmd>` / `!!<cmd>` | Run local shell command in current `cwd` (`!!` also injects output into next turn) |

### Built-in Commands

| Command | Action |
|---|---|
| *(plain text)* | Converse in active mode (`Chat` with live `orc` command control, `Orchestrator` task orchestration driver, or `Sage` end-to-end adaptive delivery mode) |
| `$switch [chat\|orchestrator\|sage]` | Switch work mode (`Ctrl+K`) |
| `$board [tasks\|todos\|workers\|archive]` | Open interactive Tasks / Todos / Workers / Archive board (`Ctrl+B`) |
| `$sidebar [show\|hide\|toggle\|focus]` | Show, hide, or focus the right Task Sidebar (`Ctrl+T` / `Ctrl+R`) |
| `$domain [list\|use <slug>\|new <slug> <name>]` | Switch or create isolated domains |
| `$session [list\|all\|use <id>\|new [title]]` / `$new [title]` | Browse (current mode or across all modes with running/unread badges), resume, or start concurrent conversation sessions |
| `$ship` · `$shape` · `$fix` · `$epic` · `$research` | Quick complexity/intent-aware task launch presets (non-blocking background dispatch in all modes): fast clear delivery (`$ship`), read-only intent & option alignment first (`$shape`, write-gated), root-cause fix + strict regression (`$fix`), formal 4-section plan approval + DAG (`$epic`, write-gated until approved), and read-only research (`$research`) |
| `$task [list [--archived\|--all]\|show\|wrapup [query] [clear]\|use [query]\|exit\|new [--preset ...] [--tier ...] [--no-worktree]\|bg [--preset ...] [--no-worktree] <prompt>\|run [query] [--bg]\|pause\|resume [query] [:: <note>]\|reply <code\|query> <prompt>\|ack [code\|all]\|inbox\|digest [code\|all]\|archive [query]\|unarchive [query]\|archives\|complete\|cancel [query]\|rename\|policy\|status\|auto [on\|off]]` | Manage, inspect, switch, run, pause, resume (including archived), reply, ack, digest, archive, cancel, rename, or view/clear wrap-up records for tasks (deletion is gated to `4.Archive`; also supported inside `Ctrl+N` Task Inbox targeting the selected task) |
| `$worktree [status [task]\|list\|create [task] [--base <ref>]\|clean [task] [--keep-branch] [--force]\|prune\|on\|off]` | Inspect, create, safely clean, prune, or toggle default Git worktree isolation for tasks |
| `$inbox` / `$do [<code> <action\|prompt>]` / `$digest [code\|all] [:: <note>]` | Inspect pending background task handoff reports (`Ctrl+N`), dispose directly from Main Session, or digest summaries into Main Orchestrator |
| `$agent [<preset>\|native\|pi\|<acpId>\|list\|discover\|probe]` | Switch active agent or preset, list harnesses, discover local ACP, or probe health (`Ctrl+G`) |
| `$model [all\|refresh\|<id>]` | Select model & reasoning effort for the active agent (`Ctrl+L`) |
| `$preset [list\|use <id>\|save <id>\|add <id> <spec> [--effort <level>]\|remove <id>\|move <id> <pos>\|next]` | Manage and switch saved `agent + model + effort` presets (`Shift+Tab`; respected across TUI, plain REPL, and CLI) |
| `$role [list\|set <role> <preset\|spec\|inherit>\|reset <role\|all>\|council ...]` | Interactive Role Studio & CLI management for the 6 specialist roles and Council seats/master (supports pinned presets) |
| `$council <question>` / `@council <question>` | Query all configured Council seats in parallel and synthesize one consensus verdict |
| `$review [uncommitted\|branch\|commit <sha>\|range <a..b>\|inspect\|probe\|prefs] [--engine builtin\|acp] [--agent <spec>] [--save [--save-dir <dir>]]` | Run read-only code review (builtin `way2cr`-style 7-dimension P0–P3 review or ACP native `/review`·`/review-branch`·`/review-commit`·`/code-review`; `--save` defaults to `~/.orc/reviews/<repo>/` so reviewed repos stay clean) |
| `$provider [list\|use <id>\|catalog\|add <id>\|senv [alias]\|refresh]` | Manage providers (`models.dev` catalog, `senv` import & active provider) |
| `$think [off\|low\|medium\|high]` / `$permission [readonly\|ask\|auto\|guard [on\|off]]` / `$output [standard\|minimal]` | Switch reasoning effort, tool permission mode or dangerous-action guard (`guard` on by default), and reply output mode (`standard` default vs `minimal` key facts / decisions / questions & choices) live |
| `$promote` · `$plan [show]` · `$revise` · `$approve` · `$split` · `$subtasks` · `$assign` · `$run` · `$attach` · `$done` · `$back` · `$retry` · `$logs` | Contextual Task/DAG manual controls (auto-surfaced in Orchestrator/Task mode; normally driven automatically by Orchestrator) |
| `$archive` · `$pause` · `$resume` · `$complete` · `$cancel` · `$rename` · `$show` · `$policy` · `$status` · `$ack` | Current-task shorthands (omits `$task`; auto-surfaced only inside a task context or `Ctrl+N` Task Inbox and strictly bound to the active/selected task) |
| `$context [list\|on\|off]` / `$prompt <name> [args]` / `$doctor` | Inspect workspace context/skills/prompts and run diagnostics (also available in plain REPL and `orc doctor [--json]`) |
| `$expand` / `$clear` / `$help` / `$exit` | Toggle detail/todo expansion, clear feed, help, quit (asks confirmation if background tasks are still running; plain REPL shares the `$` command parser, rejects unknown `$` commands, and supports `Ctrl+C` turn abort) |

## Scriptable CLI Subcommands

Every subcommand supports `--json` for automation and piping:

```bash
# Diagnostics & health checks
orc doctor --json

# Multi-domain management
orc domain list
orc domain create oss --name "Open Source" --cwd ~/projects --agent acp:opencode
orc domain use work

# Agents, presets & providers
orc agent list
orc agent discover --sync
orc agent probe acp --acp-agent opencode
orc agent models opencode [--live]
orc preset add codex-high acp:codex@gpt-5 --effort high --label "Codex Deep"
orc preset add fast native:openai@gpt-4o-mini --effort low
orc preset list
orc preset use codex-high
orc preset move fast 1

# Specialist roles & multi-model Council (each role is harness + model)
orc role list
orc role set orchestrator native:anthropic@claude-opus-4
orc role set explorer native:openai@gpt-4o-mini
orc role set oracle acp:codex@o3
orc role set designer acp:opencode@claude-sonnet-4
orc role set fixer native:openai@gpt-4o
orc role council master native:anthropic@claude-opus-4
orc role council add-seat alpha native:openai@gpt-4o --focus "pragmatism"
orc role council add-seat beta acp:opencode@claude-sonnet-4 --focus "architecture"
orc council "Should we use SQLite or Postgres for local state?" --json
orc role run explorer "Map all SQLite migrations in src/"

# Read-only code review (builtin way2cr engine + ACP native review)
orc review inspect
orc review probe
orc review uncommitted --engine builtin --save
orc review branch --engine acp --agent acp:codex --json
orc review --commit abc1234 --agent role:oracle -b "Focus on concurrency"
orc review prefs set --engine builtin --save off

# Full structured task workflow (supports --tier simple|medium|complex, --[no-]worktree & dynamic policy adjustment)
orc task new "Add rate limiter" --tier complex --problem "Protect /api/login with token bucket rate limiting"
orc worktree list
orc worktree status W-1
orc worktree clean W-1
orc worktree mode on
orc task policy W-1 --plan-mode light --exec-mode direct --reason "Single-module scope"
orc task transition W-1 running --reason "Starting implementation"
orc task complete W-1 --verification "Unit & integration tests passing"
orc task plan W-1
orc task approve W-1
orc task split W-1
orc subtask assign W-1 S1 role:explorer
orc subtask assign W-1 S2 role:fixer
orc task run W-1 --permission auto
orc task pause W-1 --reason "waiting on API spec"
orc task resume W-1         # recover breakpoint & auto-continue (--no-run for snapshot only)
orc task show W-1
orc task rename W-1 "Add Redis token bucket rate limiter"
orc task archive W-1        # stop background run if any & move to 4.Archive (preserves history)
orc task unarchive W-1      # restore archived task to active list
orc task rm W-1 --yes       # permanently delete an archived task by exact code (aliases: delete, del; --yes required in non-TTY)
orc task prune              # remove archived completed & cancelled tasks (--all / --failed includes failed)
```

## End-to-End Heterogeneous Multi-Agent Example

Run the bundled example script to verify a full workflow driven by two different mature ACP agents in an isolated temporary workspace:

```bash
chmod +x examples/e2e-heterogeneous-workflow.sh
ORC_PLANNER_AGENT="acp:opencode" \
ORC_SUBTASK1_AGENT="acp:opencode" \
ORC_SUBTASK2_AGENT="acp:kimi" \
./examples/e2e-heterogeneous-workflow.sh
```

## Security & Data Isolation

- State is persisted locally at `~/.orc/orc.db` (override with `ORC_HOME` for isolated runs or tests).
- Provider API keys should be supplied via environment variables (`--api-key-env`); optional local storage uses `0600` `~/.orc/secrets.json`.
- ACP agents follow `harnix`'s strict credential policy: never pass secrets in CLI args; only pass explicit `envPassthrough` variable names.
- Built-in `native`/`pi` workspace tools enforce strict `cwd` boundary checks and default to `ask` interactive approval for edits and command execution.

## Development

```bash
pnpm typecheck
pnpm build
pnpm test
```

## License

[MITNC-1.1](./LICENSE)
