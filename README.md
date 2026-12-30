# orc

Open-source, CLI-first, chat-native **multi-domain AI orchestration workbench** powered by [harnix](https://github.com/sunzhenkai/harnix).

> [!NOTE]
> **Active Development (Pre-1.0):** `orc` is under active, rapid iteration. CLI commands, TUI keybindings, configuration formats, and workflows are still evolving and may introduce breaking changes without prior notice before v1.0.

`orc` v0.2 organizes terminal AI collaboration into a clean **three-layer architecture (`Main → Session → Task`)** so your front-desk conversation never blocks on long background coding or research:

- **Layer 1 — Single-Active `Main` (Direct Command Deck via `$orc`)**: every domain (`personal`, `work`, or custom) has one active `Main` session (`mainReasoningEffort: low`, optional dedicated `mainBinding` via `$main agent`). Plain messages entered in `Main` dispatch directly to non-blocking background `WorkSession`s with zero routing latency; use `$orc <prompt>` whenever you want to converse directly in `Main` (general chat, cross-session coordination, or live `orc` control via internal MCP, with automatic offloading disabled and `Ctrl+J` available to manually offload an active Main turn to a background `WorkSession`).
- **Layer 2 — Concurrent `Session` (`WorkSession`, `S-n`)**: merges background tasks and concurrent sessions into one unified entity running on a **7-state machine** (`active | waiting | paused | blocked | done | failed | cancelled` + orthogonal soft archive `archivedAt`) governed by `style` (`sage | orchestrator`), launch `preset` (`$ship` / `$shape` / `$fix` / `$epic` / `$research` / `$quick`), `phaseGate` (`none | plan_approval | readonly_only`, plus workflow step gates such as `user_confirm`), and `verificationMode` (`quick | strict`). `Ctrl+K` (`$main style`) chooses the default style for new sessions (`SG` Sage vs `OR` Orchestrator).
- **Layer 3 — Unified `Task` (`SessionTask`)**: unifies checklists and DAG workers in one hierarchical `session_tasks` table (up to 8 levels). Start with lightweight step trees (`task_set_tree` / `task_upsert`), then progressively upgrade any step into an executable DAG worker (`key`, `dependsOn`, `roleId`, dedicated `harness + model` binding, `$attach <key>`) only when heterogeneous parallelism helps.
- **On-Demand Git Worktree Isolation (`.worktrees/` pipeline)**: automatically creates dedicated `.worktrees/<code-lower>-<slug>` worktrees on `task/<code-lower>-<slug>` branches for mutating coding presets (`$ship` / `$fix` / `$shape` / `$epic`), Main pre-write auto-offloads, or explicit `--worktree`, while keeping `$research`, `$quick`, and generic discussion sessions lightweight until needed (`$worktree create` / `session_prepare_worktree`). Dirty or unmerged worktrees are never silently deleted (forced removal is gated by `DangerGuard`).
- **Human-in-the-loop safety, Dangerous-Action Guard & persistent Handoffs**: inline approval prompts (`[y/a/n]`) plus a runtime **Dangerous-Action Guard** (on by default, toggleable via `$permission guard [on|off]`) intercepting 6 high-risk categories (remote push/publish including `git push`, destructive Git resets, recursive/disk deletes, database `DROP`/`TRUNCATE`/unfiltered `DELETE`, infra/deploy mutations, and privilege/guard escalations), failing closed in non-interactive runs. Every background `WorkSession` produces a persistent human-readable `SessionHandoff` delivered globally via the Action Strip, `Ctrl+N` Session Inbox, `$do`, and `$digest`.
- **Mission Deck terminal TUI** (powered by `@mariozechner/pi-tui` differential rendering with dirty-flag render caching & zero-SQLite 120ms spinner ticks): unified **Sessions** right sidebar (`Ctrl+T` / `Ctrl+R`, pinned `MAIN` row + live `S-n` sessions with `SG`/`OR` badges), 3-tab Mission Board (`Ctrl+B` / `$board`: **`1.Sessions`** / **`2.Tasks`** / **`3.Archive`**), unified **Agent Plugin** layer (live `orc` process control across `native`/`pi`/`acp` via loopback IPC + MCP bridge), framed composer dock with telemetry, `$` command completion, `/` skill completion, `@role` / `@path` mentions, `!`/`!!` local shell, `Ctrl+G` agent picker, `Ctrl+L` model picker, and `Ctrl+P` 4-section plan reviewer.
- **Eight-Role Specialist Pantheon (`harness + model` per role) & `@council` multi-model consensus**: bind persistent `native` / `pi` / `acp` + `model` combinations to **Orchestrator**, **Explorer** (readonly reconnaissance), **Oracle** (readonly strategic advisor/debugger), **Reviewer** (readonly independent code/design/plan reviewer — also used automatically as `$review` default when configured), **Council** (parallel multi-seat inquiry + Master synthesis), **Designer** (UI/UX), **Fixer** (bounded coding), and **Helper** (low-overhead daily chores & quick single-layer tasks — paired automatically with `$quick`).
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

### Configure with another AI Agent

Already using **Claude Code**, **Codex**, **OpenCode**, **Cursor**, or **Antigravity**? Paste one of the prompts below and let your existing coding agent install, configure, or audit `orc` via official CLI commands (no manual DB edits, no plaintext API keys in chat).

> [!TIP]
> Prefer **one-click copy** or a **Chinese / English** toggle? Open [orc.wii.pub/#quickstart](https://orc.wii.pub/#quickstart).

<details>
<summary><strong>1. Quick Start</strong> (~2 min) — Minimal working setup with local ACP discovery or an API provider</summary>

```text
Please help me install and configure orc on this machine with a minimal working setup. Follow these safety and execution rules strictly:
- Only use official orc CLI commands; never edit ~/.orc/orc.db manually.
- Always configure sensitive credentials via --api-key-env <ENV_VAR> or senv; never ask me to paste plaintext API keys into chat.
- Ask for my confirmation before running any install, delete, or reset command.

Please proceed through these 4 steps:

1. Check prerequisites and install orc
   - Run read-only checks first: node -v (>= 22.13.0), pnpm -v (>= 10), and command -v orc.
   - If orc is not installed, ask for my confirmation and then run:
     curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | bash
     Make sure ~/.local/bin is in PATH.
   - If orc is already installed, run orc update --check to see if a newer version is available.

2. Discover and connect an Agent or model provider
   - Prefer discovering local ACP coding agents first:
     orc agent discover --sync
     orc agent probe acp
   - If a usable ACP agent is found, confirm the target <id> with me and run:
     orc agent use acp --acp-agent <id>
   - If no ACP agent is available or I prefer an API provider, guide me through either option using env vars for keys:
     • Catalog: orc provider catalog refresh && orc provider add-catalog <catalogId>
     • Custom API: orc provider add <id> --kind <openai-compatible|anthropic> --base-url <url> --model <model> --api-key-env <ENV_VAR>
     Then activate it:
     orc agent use native --provider <id> --model <model>

3. Set low-latency Main thinking and run diagnostics
   - Run orc main think low so Main stays fast and responsive.
   - Run orc doctor to verify workspace, credentials, and runtime; explain any warnings with concrete fixes.

4. Summarize active config and give 4 starter commands
   - Summarize the active default agent, model, and workspace status.
   - Share 4 immediately usable starter examples:
     1) Launch the TUI: orc
     2) Plain input in Main dispatches directly to a background WorkSession
     3) Direct chat in Main without offloading: $orc <question>
     4) Launch presets & multi-model council: $research / $ship / orc council "<question>"
```

</details>

<details>
<summary><strong>2. Full Multi-Agent Setup</strong> (~5 min) — Shift+Tab presets, all 8 specialist roles, @council, domains, worktrees, $kb &amp; $wrap</summary>

```text
Please help me set up a full multi-agent orc workspace (presets, all 8 specialist roles, @council, workspace policies, and optional knowledge base). Follow these rules strictly:
- Use official orc CLI commands only; never edit ~/.orc/orc.db directly.
- Use --api-key-env <ENV_VAR> or senv (e.g. orc provider sync-senv) for all secrets; never ask for plaintext API keys in chat.
- Ask for my confirmation before installing, overwriting, deleting, or resetting anything.

Please follow these 7 steps:

1. Check version and capture a read-only snapshot
   - Run orc --version and collect current state:
     orc agent list --json
     orc provider list --json
     orc preset list --json
     orc role list --json
     orc domain list --json
     orc main show --json
     orc kb list --json
     orc review prefs show --json

2. Sync local ACP agents and third-party providers
   - Discover local ACP agents and inspect models:
     orc agent discover --sync
     orc agent models <acpAgentId>
   - Add API providers as needed:
     • orc provider catalog refresh && orc provider add-catalog <catalogId>
     • orc provider add <id> --kind <openai-compatible|anthropic> --base-url <url> --model <model> --api-key-env <ENV_VAR>
     • Optional: orc provider sync-senv

3. Create 2–4 Shift+Tab presets
   - Propose 2–4 presets (e.g. fast, balanced, deep) based on available models, confirm with me, and create them:
     orc preset add <id> <spec> --effort <off|minimal|low|medium|high|xhigh|max> --label "<label>"
   - Activate the default preset: orc preset use <id>

4. Bind all 8 specialist roles and @council
   - Recommend bindings per role, confirm with me, and apply:
     orc role set orchestrator <spec> --effort <level>
     orc role set explorer <spec> --effort <level>
     orc role set oracle <spec> --effort <level>
     orc role set reviewer <spec> --effort <level>
     orc role set designer <spec> --effort <level>
     orc role set fixer <spec> --effort <level>
     orc role set helper <spec> --effort <level>
   - Configure @council master and seats:
     orc role council master <spec>
     orc role council add-seat <name> <spec> --focus "<perspective>"

5. Configure domains, Main, and workflow policies
   - Create extra domains if needed: orc domain create <slug> --name "<Name>" --cwd <dir>
   - Tune Main & workspace behavior:
     orc main think <level>
     orc main style <sage|orchestrator>
     orc main agent <spec>
     orc worktree mode <on|off>
     orc review prefs set --engine <builtin|acp> --save <on|off>
     orc decision show

6. Optionally connect a Knowledge Base ($kb) and check wrap flow ($wrap)
   - If I want a knowledge base, guide me with:
     • LLMWiki: orc kb add <id> --kind llmwiki --url <https://wiki.example.com> --api-key-env <ENV_VAR>
     • Local Markdown: orc kb add <id> --kind local-markdown --dir <path>
     Then verify with orc kb probe.
   - Run orc wrap config and briefly explain the optional post-completion flow ($wrap: check / memory / better).

7. Final verification and summary
   - Run: orc doctor, orc agent probe, orc role list, and orc preset list.
   - Present a concise summary table of active presets, all 8 roles, council seats, policies, and health status.
```

</details>

<details>
<summary><strong>3. Reconfigure &amp; Audit</strong> (~3 min) — Read-only snapshot, diagnostics, model switching, or troubleshooting</summary>

```text
Please help me audit, reconfigure, migrate, or troubleshoot my existing orc setup on this machine. Follow these rules strictly:
- Only inspect and modify settings via official orc CLI commands; never edit ~/.orc/orc.db manually.
- Use --api-key-env <ENV_VAR> or senv for credentials; never ask for plaintext API keys.
- Before applying any changes—especially deletes, resets, or upgrades—show me the exact change checklist and wait for my confirmation.

Please follow these 4 steps:

1. Read-only diagnostics and full snapshot
   - Collect version, health report, and current configuration without mutating anything:
     orc update --check
     orc doctor --json
     orc agent list --json
     orc provider list --json
     orc preset list --json
     orc role list --json
     orc domain list --json
     orc main show --json
     orc worktree mode --json
     orc kb list --json
     orc decision show --json
     orc review prefs show --json
   - Summarize active settings, anomalies, and any doctor warnings.

2. Clarify goals
   - Ask which adjustments I want (one or more) and suggest concrete actions based on the snapshot:
     • Switch default model, API provider, or local ACP agent
     • Update or reorder Shift+Tab presets
     • Rebind or reset the 8 specialist roles and council (e.g. orc role reset <role|all>)
     • Tune timeouts or policies: orc agent timeout <acpAgentId> / orc worktree mode / orc review prefs set / orc kb
     • Upgrade orc (orc update) or diagnose recurring issues (orc issue list / orc doctor evolve --offline)

3. Confirm before mutating
   - Present the exact list of orc commands to run, explicitly flagging every delete or reset operation.
   - Execute only after I confirm.

4. Re-verify and report before/after diff
   - Re-run orc doctor and orc agent probe after applying changes.
   - Output a clear before-vs-after summary and note any remaining warnings.
```

</details>

### Manual CLI Setup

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
| `@role` / `@path` | Specialist role (`@council`, `@explorer`, `@oracle`, `@reviewer`, `@designer`, `@fixer`, `@helper`, `@orchestrator`) & fuzzy workspace file autocomplete |
| `!<cmd>` / `!!<cmd>` | Run local shell command in current `cwd` (`!!` also injects output into next turn) |

### Built-in Commands

| Command | Action |
|---|---|
| *(plain text)* | In `Main`, immediately dispatch a non-blocking background `WorkSession` (zero routing delay); inside a focused `WorkSession` or attached `Task` worker, continue that session/worker |
| `$orc [<prompt>\|init [--no-gitignore]\|config [section]\|status]` | Chat directly in `Main` (general chat & live `orc` MCP control, no auto-offload; `Ctrl+J` offloads to background), initialize workspace (`.tmp/` & `.worktrees/`), or inspect `orc` config |
| `$setting [show\|main\|role\|preset\|provider\|decision\|kb\|permission\|output\|lang\|context\|worktree\|review\|wrap]` · `$settings` | Open the interactive Settings Hub or run configuration subcommands (also supports `role` / `preset`; legacy top-level `$main`, `$provider`, `$decision`, `$kb`, `$permission`, `$output`, `$lang`, `$context` remain callable as hidden compatibility aliases) |
| `$ship` · `$shape` · `$fix` · `$epic` · `$research` · `$quick` | Launch presets dispatching non-blocking background `WorkSession`s: fast delivery (`$ship`), read-only intent alignment first (`$shape`, `user_confirm` gate), root-cause fix + strict regression (`$fix`), formal 4-section plan approval + DAG (`$epic`, `plan_approval` gate), read-only research (`$research`, `readonly_only` gate), and single-layer quick chores via `@helper` (`$quick`, no worktree by default) |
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
| `$preset [list\|use <id>\|save <id>\|add <id> <spec> [--effort <level>]\|remove <id>\|move <id> <pos>\|next]` · `$presets` | Manage and switch saved `agent + model + effort` presets (`Shift+Tab`; also accessible via `$setting preset`) |
| `$role [list\|set <role> <preset\|spec\|inherit>\|reset <role\|all>\|council ...]` · `$roles` | Interactive Role Studio & CLI management for the 8 specialist roles and Council seats/master (also accessible via `$setting role`) |
| `$think [off\|minimal\|low\|medium\|high\|xhigh\|max]` | Switch reasoning effort live across all 7 levels |
| `$council <question>` / `@council <question>` | Query all configured Council seats in parallel and synthesize one consensus verdict |
| `$review [uncommitted\|branch\|commit <sha>\|range <a..b>\|inspect\|probe\|prefs] [--engine builtin\|acp] [--agent <spec>] [--save [--save-dir <dir>]]` | Run read-only code review (builtin `way2cr`-style 7-dimension P0–P3 review or ACP native review; `--save` defaults to `~/.orc/reviews/<repo>/`) |
| `$promote` · `$plan [show]` · `$revise` · `$approve` · `$split` · `$assign` · `$run` · `$attach` · `$done` · `$back` · `$retry` · `$logs` | Contextual WorkSession/DAG controls (promote Main into a WorkSession, review/approve 4-section plans, split/assign/run/attach DAG tasks) |
| `$archive` · `$pause` · `$resume` · `$complete` · `$cancel` · `$rename` · `$show` · `$policy` · `$status` · `$ack` | Current-session shorthands (omits `$session`; auto-surfaced inside a `WorkSession` or `Ctrl+N` Session Inbox) |
| `$prompt <name> [args]` / `$doctor` | Invoke workspace prompts and run diagnostics (also in Plain REPL and `orc doctor [--json]`) |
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
orc role set reviewer native:anthropic@claude-sonnet-4
orc role set designer acp:opencode@claude-sonnet-4
orc role set fixer native:openai@gpt-4o
orc role set helper native:openai@gpt-4o-mini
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

## Dynamic DAG & Continuous Scheduling

WorkSession task graphs use atomic SQLite transactions, optimistic concurrency (`graphVersion` / `expectedGraphVersion`), and execution protection (preserving `done`, `in_progress`, `waiting_approval`, claimed tasks, pending proposals, and their full ancestor chains during dynamic mutations).

To let an active run automatically continue into downstream or newly-inserted nodes under the same `runId` (explicitly opt-in via `mode: "continuous"`):

```json
// 1. Read current snapshot graphVersion
task_list({ "view": "summary" })

// 2. Start an explicitly approved continuous run (concurrency 1-8, default 2; max 128 distinct tasks/runId)
task_dispatch({
  "mode": "continuous",
  "taskKeys": ["A", "B"],
  "expectedGraphVersion": "gv_...",
  "concurrency": 2
})

// 3. While A is running, splice X between A and B and explicitly authorize X + rewired B
task_insert({
  "key": "X",
  "title": "Check interface contract",
  "afterTaskKeys": ["A"],
  "beforeTaskKeys": ["B"],
  "roleId": "explorer",
  "expectedGraphVersion": "gv_...",
  "authorizeForRunId": "run_...",
  "approveKeys": ["X", "B"]
})

// 4. Or expand an active runId with newly-approved keys
task_dispatch({
  "mode": "continuous",
  "runId": "run_...",
  "taskKeys": ["X", "B"],
  "expectedGraphVersion": "gv_..."
})

// 5. Wait for completion or progress (returns graphVersion, approvedKeys, awaitingAuthorizationKeys, stopReason, blockedReasons)
task_wait({ "runId": "run_...", "waitFor": "all", "maxWaitMs": 120000 })
```

### Rollback / Kill-Switches

- `ORC_EXP_CONTINUOUS_DAG=0`: disables `mode: "continuous"` (explicitly rejects continuous dispatches with `CONTINUOUS_DISABLED` instead of silently falling back to `all`), while keeping atomic dynamic DAG transactions and execution protections active.
- `ORC_EXP_DYNAMIC_BACKFILL=0`: disables dynamic backfill and continuous scheduling, reverting legacy `batch`/`next_wave` runs to whole-chunk barrier execution.

## Task Acceptance Constraints & Review Governance

Tasks can declare an optional structured `acceptanceSpec` (`version: 1`) across `task_set_tree`, `task_upsert`, `task_insert`, `task_replan`, `task_split`, and `task_adopt_proposal` to enforce design-review gating, machine-verified acceptance checks, and review-finding lifecycle transitions (persisted in SQLite `task_acceptance_results` and `review_findings`):

```json
task_upsert({
  "key": "Q2",
  "title": "Harden verification gate",
  "roleId": "fixer",
  "dependsOn": ["Q1"],
  "acceptanceSpec": {
    "version": 1,
    "kind": "implementation",
    "designReviewKey": "DESIGN-REVIEW",
    "caseIds": ["D1-1", "D1-2"],
    "checks": [
      { "id": "typecheck", "templateId": "tsc_noemit" },
      { "id": "unit", "templateId": "vitest_run", "args": ["tests/s376-review-flow.test.ts"] }
    ],
    "enforced": true
  }
})
```

- **Design Review Handoff (`designReviewKey`)**: protected implementation tasks wait until the same-session design review finishes and its P0/P1 findings are resolved (read-only exploration remains runnable in parallel); mandatory design guardrails, finding IDs, and case IDs are injected into the worker brief ahead of collapsible history.
- **Remediation & Re-Review Lifecycle**: review findings transition `open → fixed_pending_review → verified` via optimistic locking (`row_version`). Remediation tasks link findings via `remediationForFindingIds`, and independent same-version re-reviews clear only findings listed in `verifiesFindingIds` (unrelated or stale-snapshot PASS results never clear open findings).
- **Common Rejection Reasons**:
  - `missing_check_spec` / `missing_verification_evidence` / `acceptance_check_failed`: governed or check-declaring task lacks real passing `StandardCheckExecutor` evidence on the current workspace snapshot (task stops in `blocked` or `failed`, never `done`).
  - `design_review_pending` / `design_review_blocking_findings` / `unresolved_review_findings`: protected implementation, ordinary successor, or `session_complete` blocked until design review or P0/P1 findings are verified.
  - `finding_remediation_stalled`: same-cause P0/P1 finding remained unresolved across 2+ review rounds; automatic remediation expansion pauses and returns to design while preserving retry budgets.
  - `cannot_downgrade_acceptance_spec` / `cannot_bypass_acceptance_checks` / `cannot_skip_governed_task`: manual `task_complete`, `task_skip`, role downgrade, or stripping `acceptanceSpec` on governed tasks is rejected.
  - `delivery_action_drifted` / `proof_incomplete`: workspace or candidate SHA changed after verification/display, or workspace snapshot scan hit safety bounds/unreadable files; re-verify and re-confirm a freshly displayed action.
- **Check-Only & Remediation Recovery**:

```json
// Re-run only missing acceptanceSpec.checks on a blocked task (no LLM/fixer re-edit)
task_retry({ "taskRef": "Q2", "checksOnly": true })

// Insert targeted remediation & independent re-review for a specific finding
task_insert({
  "key": "REM-1",
  "title": "Fix P1 finding F-1",
  "roleId": "fixer",
  "taskKind": "remediation",
  "afterTaskKeys": ["REV-1"],
  "acceptanceSpec": {
    "version": 1,
    "kind": "remediation",
    "remediationForFindingIds": ["F-1"],
    "checks": [{ "id": "typecheck", "templateId": "tsc_noemit" }]
  }
})
task_insert({
  "key": "REV-2",
  "title": "Re-review F-1",
  "roleId": "reviewer",
  "afterTaskKeys": ["REM-1"],
  "acceptanceSpec": {
    "version": 1,
    "kind": "review",
    "verifiesFindingIds": ["F-1"]
  }
})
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
