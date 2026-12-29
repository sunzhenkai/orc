# orc

Open-source, CLI-first, chat-native **multi-domain AI orchestration workbench** powered by [harnix](https://github.com/sunzhenkai/harnix).

> [!NOTE]
> **Active Development (Pre-1.0):** `orc` is under active, rapid iteration. CLI commands, TUI keybindings, configuration formats, and workflows are still evolving and may introduce breaking changes without prior notice before v1.0.

`orc` v0.2 organizes terminal AI collaboration into a clean **three-layer architecture (`Main → Session → Task`)** so your front-desk conversation never blocks on long background coding or research:

- **Layer 1 — Single-Active `Main` (Direct Command Deck via `$orc`)**: every domain (`personal`, `work`, or custom) has one active `Main` session (`mainReasoningEffort: low`, optional dedicated `mainBinding` via `$main agent`). Plain messages entered in `Main` dispatch directly to non-blocking background `WorkSession`s with zero routing latency; use `$orc <prompt>` whenever you want to converse directly in `Main` (general chat, cross-session coordination, or live `orc` control via internal MCP, with automatic offloading disabled and `Ctrl+J` available to manually offload an active Main turn to a background `WorkSession`).
- **Layer 2 — Concurrent `Session` (`WorkSession`, `S-n`)**: merges background tasks and concurrent sessions into one unified entity running on a **7-state machine** (`active | waiting | paused | blocked | done | failed | cancelled` + orthogonal soft archive `archivedAt`) governed by `style` (`sage | orchestrator`), launch `preset` (`$ship` / `$shape` / `$fix` / `$epic` / `$research`), `phaseGate` (`none | intent_confirm | plan_approval | readonly_only`), and `verificationMode` (`quick | strict`). `Ctrl+K` (`$main style`) chooses the default style for new sessions (`SG` Sage vs `OR` Orchestrator).
- **Layer 3 — Unified `Task` (`SessionTask`)**: unifies checklists and DAG workers in one hierarchical `session_tasks` table (up to 8 levels). Start with lightweight step trees (`task_set_tree` / `task_upsert`), then progressively upgrade any step into an executable DAG worker (`key`, `dependsOn`, `roleId`, dedicated `harness + model` binding, `$attach <key>`) only when heterogeneous parallelism helps.
- **On-Demand Git Worktree Isolation (`.worktrees/` pipeline)**: automatically creates dedicated `.worktrees/<code-lower>-<slug>` worktrees on `task/<code-lower>-<slug>` branches for mutating coding presets (`$ship` / `$fix` / `$shape` / `$epic`), Main pre-write auto-offloads, or explicit `--worktree`, while keeping `$research` and generic discussion sessions lightweight until needed (`$worktree create` / `session_prepare_worktree`). Dirty or unmerged worktrees are never silently deleted (forced removal is gated by `DangerGuard`).
- **Human-in-the-loop safety, Dangerous-Action Guard & persistent Handoffs**: inline approval prompts (`[y/a/n]`) plus a runtime **Dangerous-Action Guard** (on by default, toggleable via `$permission guard [on|off]`) intercepting 6 high-risk categories (remote push/publish including `git push`, destructive Git resets, recursive/disk deletes, database `DROP`/`TRUNCATE`/unfiltered `DELETE`, infra/deploy mutations, and privilege/guard escalations), failing closed in non-interactive runs. Every background `WorkSession` produces a persistent human-readable `SessionHandoff` delivered globally via the Action Strip, `Ctrl+N` Session Inbox, `$do`, and `$digest`.
- **Mission Deck terminal TUI** (powered by `@mariozechner/pi-tui` differential rendering with dirty-flag render caching & zero-SQLite 120ms spinner ticks): unified **Sessions** right sidebar (`Ctrl+T` / `Ctrl+R`, pinned `MAIN` row + live `S-n` sessions with `SG`/`OR` badges), 3-tab Mission Board (`Ctrl+B` / `$board`: **`1.Sessions`** / **`2.Tasks`** / **`3.Archive`**), unified **Agent Plugin** layer (live `orc` process control across `native`/`pi`/`acp` via loopback IPC + MCP bridge), framed composer dock with telemetry, `$` command completion, `/` skill completion, `@role` / `@path` mentions, `!`/`!!` local shell, `Ctrl+G` agent picker, `Ctrl+L` model picker, and `Ctrl+P` 4-section plan reviewer.
- **Seven-Role Specialist Pantheon (`harness + model` per role) & `@council` multi-model consensus**: bind persistent `native` / `pi` / `acp` + `model` combinations to **Orchestrator**, **Explorer** (readonly reconnaissance), **Oracle** (readonly strategic advisor/debugger), **Reviewer** (readonly independent code/design/plan reviewer — also used automatically as `$review` default when configured), **Council** (parallel multi-seat inquiry + Master synthesis), **Designer** (UI/UX), and **Fixer** (bounded coding).
- **Pluggable Knowledge Base Abstraction (`$kb` / `kb_*` MCP) & Optional Post-Completion Workflows (`$wrap`)**: register external or local knowledge bases (`llmwiki` HTTP API with optional custom CA PEM, `local-markdown` directory, or custom `KnowledgeAdapter` drivers) strictly in local `~/.orc/orc.db` with `SecretStore` credential isolation, `domains`/`domainSpaces` routing, secret-redaction preflight, and public-write guardrails. When a `WorkSession` reaches `done`, optional non-intrusive shortcuts (`w` wrap check, `s` distill memory, `b` retro & improve) appear in `Ctrl+N` Session Inbox and `$do`, and remain callable anytime via `$wrap [check|memory|better]`.
- **No reinvented agent runtime**: `orc`'s agent capabilities and single-owner ACP process pooling run directly on `harnix`. Non-TTY environments or `--plain` / `ORC_PLAIN_REPL=1` fall back cleanly to the Plain REPL, and all `--json` scriptable subcommands remain 100% intact.

## Architecture

```text
src/
├── domain/     Pure types, 7-state WorkSession machine, presets, 4-section plan validator, SessionTask DAG solver, DangerGuard
├── adapters/   node:sqlite storage (WAL + lossless v11→v12 migration), 0600 secret store, HarnixBridge (native/pi/acp), Git worktree/delivery inspectors, loopback IPC
├── app/        DomainService, AgentService, ChatService, MainSessionRunner (4-layer anti-blocking guard), WorkSessionRunner, WorkSessionService, SessionTaskService, SessionHandoffService, NotificationService, WorktreeService
├── plugins/    work-sessions (24 session_* + 8 orch_* tools), session-tasks (9 task_* tools), knowledge (4 kb_* tools), orc-control (live runtime tools)
└── cli/        Mission Deck TUI, Plain REPL, and scriptable CLI subcommands (orc main/session/task/worktree/... --json)
```

## Requirements

- **Node.js >= 22.13.0** (uses built-in `node:sqlite` without `--experimental-sqlite`; zero native C++ build dependencies)
- **pnpm >= 10** (auto-resolved via `pnpm`, `corepack`, or `npx` during one-line install)

## Install

One-line install (Linux / macOS):

```bash
curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | bash
```

Installs the `orc` executable to `~/.local/bin/orc` (with app files in `~/.local/share/orc`). Run `orc update` (or re-run the install script) anytime to update.

```bash
# Check for updates or update in place
orc update --check
orc update
orc update --ref v0.2.0
```

Custom install options:

```bash
# System-wide install (binary in /usr/local/bin, app files in /usr/local/lib/orc)
curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | sudo INSTALL_DIR=/usr/local/bin bash

# Install a specific branch, tag, or commit
curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | VERSION=v0.2.0 bash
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

# Launch the interactive Mission Deck TUI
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
| `Ctrl+J` | Offload the active `Main` turn immediately into a background `WorkSession` (non-blocking) |
| `Ctrl+T` | Show or hide the right Sessions Sidebar (persisted; auto-folds below 96 columns) |
| `Ctrl+R` | Focus/unfocus the right Sessions Sidebar (pinned `MAIN` row + `S-n` sessions: `↑↓` select, `Enter` open, `Space`/`z` cycle task list between compact ±2 around current task (default for open sessions), full expand & collapsed (`←`/`→` step fold/expand, `Z` all; done sessions folded by default), `r` resume, `p` pause, `a` archive, `d` complete, `v` plan, `u` return to Main) |
| `Ctrl+N` | Open Session Inbox (`$inbox`) to review human-readable finished session handoffs & dispose without leaving Main |
| `Ctrl+X` | Return from any `WorkSession` or attached `Task` worker back to `Main` |
| `Ctrl+K` | Switch default `WorkSession` style (`Sage` vs `Orchestrator`) |
| `Ctrl+B` | Open or close interactive 3-tab Mission Board (`1.Sessions` / `2.Tasks` / `3.Archive` — time-sorted, foldable archive with resume & sole TUI delete gate) |
| `Ctrl+G` | Open Agent picker (pinned saved presets + `native` / `pi` / one-click auto-sync & connect local ACP agents) |
| `Ctrl+L` | Open Model picker for the active agent, immediately followed by Reasoning Effort selection |
| `Ctrl+P` | Open 4-section Structured Plan reviewer (`[A]` approve / `[R]` revise) |
| `Ctrl+O` | Expand or collapse thinking blocks, tool cards, shell outputs & hierarchical Task tree |
| `Shift+Tab` | Cycle saved `agent + model + effort` presets in order (persisted; use `$think` or `$main think` for effort) |
| `Esc` | Close overlay, cancel active foreground turn (`AbortController`), or pause focused running `WorkSession` |
| `$` | Built-in command autocomplete (merges workspace prompts & ACP commands) |
| `/` | Universal `/skill` autocomplete (works at line start or inline) |
| `@role` / `@path` | Specialist role (`@council`, `@explorer`, `@oracle`, `@reviewer`, `@designer`, `@fixer`, `@orchestrator`) & fuzzy workspace file autocomplete |
| `!<cmd>` / `!!<cmd>` | Run local shell command in current `cwd` (`!!` also injects output into next turn) |

### Built-in Commands

| Command | Action |
|---|---|
| *(plain text)* | In `Main`, immediately dispatch a non-blocking background `WorkSession` (zero routing delay); inside a focused `WorkSession` or attached `Task` worker, continue that session/worker |
| `$orc [<prompt>\|init [--no-gitignore]\|config [section]\|status]` | Chat directly in `Main` (general chat & live `orc` MCP control, no auto-offload; `Ctrl+J` offloads to background), initialize workspace (`.tmp/` & `.worktrees/`), or inspect `orc` config |
| `$main [show\|think <off\|low\|medium\|high\|inherit>\|style <sage\|orchestrator>\|agent <spec\|inherit>]` | Inspect or configure single-active `Main` settings (reasoning effort, default session style, dedicated Main agent binding) |
| `$ship` · `$shape` · `$fix` · `$epic` · `$research` | Launch presets dispatching non-blocking background `WorkSession`s: fast delivery (`$ship`), read-only intent alignment first (`$shape`, `intent_confirm` gate), root-cause fix + strict regression (`$fix`), formal 4-section plan approval + DAG (`$epic`, `plan_approval` gate), and read-only research (`$research`, `readonly_only` gate) |
| `$switch [sage\|orchestrator]` | Switch default `WorkSession` style (`Ctrl+K`) |
| `$board [sessions\|tasks\|archive]` | Open interactive 3-tab Mission Board (`Ctrl+B`) |
| `$sidebar [show\|hide\|toggle\|focus]` | Show, hide, or focus the right Sessions Sidebar (`Ctrl+T` / `Ctrl+R`) |
| `$domain [list\|use <slug>\|new <slug> <name>]` | Switch or create isolated domains |
| `$session [list [--archived\|--all]\|show\|wrapup [query] [clear]\|use [query]\|exit\|new [--preset ...] [--style ...] [--worktree\|--no-worktree]\|run [query] [--bg]\|pause\|resume [query] [:: <note>]\|reply <code\|query> <prompt>\|ack [code\|all]\|inbox\|digest [code\|all]\|archive [query]\|unarchive [query]\|archives\|complete\|cancel [query]\|rename\|policy\|status]` | Manage, inspect, switch, run, pause, resume (including archived), reply, ack, digest, archive, cancel, rename, or view/clear wrap-up records for `WorkSession`s (deletion is gated to `3.Archive`; also supported inside `Ctrl+N` Session Inbox) |
| `$task [list\|add [--run\|--bg] [--role <r>] [--after <keys>] [--parent <key>] <title> [:: <objective>]\|start [--bg] <title>\|run [<key>] [--bg]\|done <ref>\|assign <key> <spec>\|retry <key>\|attach <key>\|rm <key>]` · `$subtask` | Manage Layer 3 tasks and manually create & run executable subtasks (foreground or `--bg`) inside a non-Main `WorkSession` (or lightweight `Main` checklist) |
| `$worktree [status [session]\|list\|create [session] [--base <ref>]\|clean [session] [--keep-branch] [--force]\|prune\|on\|off]` | Inspect, create, safely clean, prune, or toggle on-demand Git worktree isolation for `WorkSession`s |
| `$inbox` / `$do [<code> <action\|prompt>]` / `$digest [code\|all] [:: <note>]` | Inspect pending `WorkSession` handoff reports (`Ctrl+N`), dispose directly from Main, or digest summaries into Main |
| `$agent [<preset>\|native\|pi\|<acpId>\|list\|discover\|probe]` | Switch active agent or preset, list harnesses, discover local ACP, or probe health (`Ctrl+G`) |
| `$model [all\|refresh\|<id>]` | Select model & reasoning effort for the active agent (`Ctrl+L`) |
| `$preset [list\|use <id>\|save <id>\|add <id> <spec> [--effort <level>]\|remove <id>\|move <id> <pos>\|next]` | Manage and switch saved `agent + model + effort` presets (`Shift+Tab`; respected across TUI, Plain REPL, and CLI) |
| `$role [list\|set <role> <preset\|spec\|inherit>\|reset <role\|all>\|council ...]` | Interactive Role Studio & CLI management for the 7 specialist roles and Council seats/master |
| `$council <question>` / `@council <question>` | Query all configured Council seats in parallel and synthesize one consensus verdict |
| `$review [uncommitted\|branch\|commit <sha>\|range <a..b>\|inspect\|probe\|prefs] [--engine builtin\|acp] [--agent <spec>] [--save [--save-dir <dir>]]` | Run read-only code review (builtin `way2cr`-style 7-dimension P0–P3 review or ACP native review; `--save` defaults to `~/.orc/reviews/<repo>/`) |
| `$provider [list\|use <id>\|catalog\|add <id>\|senv [alias]\|refresh]` | Manage providers (`models.dev` catalog, `senv` import & active provider) |
| `$think [off\|low\|medium\|high]` / `$permission [readonly\|ask\|auto\|guard [on\|off]]` / `$output [standard\|minimal]` | Switch reasoning effort, tool permission mode or dangerous-action guard (`guard` on by default), and reply output mode (`standard` vs `minimal`) live |
| `$promote` · `$plan [show]` · `$revise` · `$approve` · `$split` · `$assign` · `$run` · `$attach` · `$done` · `$back` · `$retry` · `$logs` | Contextual WorkSession/DAG controls (promote Main into a WorkSession, review/approve 4-section plans, split/assign/run/attach DAG tasks) |
| `$archive` · `$pause` · `$resume` · `$complete` · `$cancel` · `$rename` · `$show` · `$policy` · `$status` · `$ack` | Current-session shorthands (omits `$session`; auto-surfaced inside a `WorkSession` or `Ctrl+N` Session Inbox) |
| `$context [list\|on\|off]` / `$prompt <name> [args]` / `$doctor` | Inspect workspace context/skills/prompts and run diagnostics (also in Plain REPL and `orc doctor [--json]`) |
| `$new [title]` / `$expand` / `$clear` / `$help` / `$exit` | Start fresh Main conversation, toggle expansion, clear feed, help, quit (asks confirmation if background `WorkSession`s are running) |

## Scriptable CLI Subcommands

Every subcommand supports `--json` for automation and piping:

```bash
# Diagnostics, health checks & self-update
orc doctor --json
orc update --check --json
orc update

# Layer 1: Main command deck configuration
orc main show
orc main think low
orc main style sage
orc main agent native:openai@gpt-4o-mini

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
orc preset list
orc preset use codex-high

# Specialist roles & multi-model Council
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
orc review prefs set --engine builtin --save off

# Layer 2 & 3: Structured WorkSession + SessionTask workflow
orc session new "Add rate limiter" --preset epic --goal "Protect /api/login with token bucket rate limiting"
orc worktree list
orc worktree status S-1
orc worktree clean S-1
orc worktree mode on
orc session policy S-1 --style orchestrator --gate plan_approval --verify strict
orc session status S-1 active --reason "Starting implementation"
orc session plan S-1
orc session approve S-1
orc session split S-1
orc task list S-1
orc task assign S-1 T1 role:explorer
orc task assign S-1 T2 role:fixer
orc session run S-1 --permission auto
orc session pause S-1 --reason "waiting on API spec"
orc session resume S-1       # recover breakpoint & auto-continue (--no-run for snapshot only)
orc session complete S-1 --verification "Unit & integration tests passing"
orc session show S-1
orc session rename S-1 "Add Redis token bucket rate limiter"
orc session archive S-1      # stop background run if any & move to 3.Archive (preserves history)
orc session unarchive S-1    # restore archived session to active list
orc session rm S-1 --yes     # permanently delete an archived session by exact code (--yes required in non-TTY)
orc session prune            # remove archived done & cancelled sessions (--all / --failed includes failed)
```

## Security & Data Isolation

- State is persisted locally at `~/.orc/orc.db` (override with `ORC_HOME` for isolated runs or tests). Existing pre-v12 databases migrate losslessly to v12 on first launch after creating an automatic `VACUUM INTO` backup (`~/.orc/orc.db.bak-v<from>-to-v12`).
- Provider API keys should be supplied via environment variables (`--api-key-env`); optional local storage uses `0600` `~/.orc/secrets.json`.
- ACP agents follow `harnix`'s strict credential policy: never pass secrets in CLI args; only pass explicit `envPassthrough` variable names.
- `Main` enforces workspace read-only isolation at the permission boundary (auto-offloading writes into worktree-backed `WorkSession`s even in `auto` mode), while `DangerGuard` protects high-risk shell/Git/DB/deploy mutations across all sessions.

## Development

```bash
pnpm typecheck
pnpm build
pnpm test
pnpm --dir site typecheck && pnpm --dir site build
```

## License

[MITNC-1.1](./LICENSE)
