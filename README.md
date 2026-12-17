# orc

Open-source, CLI-first, chat-native **multi-domain task orchestration workbench** powered by [harnix](https://github.com/sunzhenkai/harnix).

`orc` unifies **general Chat** and **structured multi-agent task workflows** inside your terminal:

- **Multi-domain workspaces** (`personal`, `work`, or custom domains) with isolated tasks, chat histories, working directories, system prompts, default agent bindings, and provider allowlists.
- **Chat-first, dual-track UX**: chat freely in any domain, then promote a conversation into a structured task (`/promote`) without losing context.
- **Structured 4-section planning gate**: problem statements are turned into versioned Markdown plans enforcing **Problem Analysis (`问题分析`), Implementation Steps (`实施步骤`), Risks & Mitigations (`风险与应对`), and Acceptance Criteria (`验收标准`)** with `/revise` and `/approve`.
- **Heterogeneous multi-subtask DAG execution**: split an approved plan into dependent subtasks (`S1`, `S2`, ...) and bind **a different mature Agent + Model to each subtask** — mixing built-in LLM harnesses (`native`, `pi`) and local ACP coding agents (`opencode`, `claude-code`, `codex`, `kimi`, `cursor-agent`, `gemini-cli`, `qodercli`, etc.).
- **Human-in-the-loop safety & takeover**: inline approval prompts (`[y/a/n]`) for write/exec actions, upstream summary/artifact handoffs between heterogeneous agents, one-command retry with a stronger agent/model, and `/attach <subtask>` to converse directly with any subtask's dedicated agent session.
- **No reinvented agent runtime**: `orc`'s own agent capabilities and ACP process pooling run directly on `harnix`.

## Architecture

```text
src/
├── domain/     Pure types, task state transitions, 4-section plan validator, DAG cycle/ready solver
├── adapters/   node:sqlite storage (WAL + migrations), 0600 secret store, HarnixBridge (native/pi/acp), scoped local tools
├── app/        DomainService, AgentService, ChatService, PlannerService, Orchestrator (DAG + handoff + takeover)
└── cli/        Interactive chat REPL (/domain, /promote, /plan, /split, /assign, /run, /attach) + scriptable subcommands (--json)
```

## Requirements

- **Node.js >= 22.5.0** (uses built-in `node:sqlite`, zero native C++ build dependencies)
- **pnpm >= 10**

## Quick Start

```bash
pnpm install
pnpm build

# Discover & sync locally installed mature ACP coding agents
node dist/cli/bin.js agent discover --sync

# Or add an OpenAI-compatible / Anthropic provider for native & pi harnesses
node dist/cli/bin.js provider add openai \
  --kind openai-compatible \
  --base-url https://api.openai.com/v1 \
  --model gpt-4o \
  --api-key-env OPENAI_API_KEY

# Launch the interactive chat & task console
node dist/cli/bin.js
```

To install `orc` globally from a local checkout:

```bash
pnpm build && npm link
orc
```

## Interactive REPL Commands

Start `orc` to enter the active domain's chat console:

| Command | Action |
|---|---|
| *(plain text)* | Chat with the active domain/task/subtask agent |
| `/domain [list\|use <slug>\|new <slug> <name>]` | Switch or create domains (`personal`, `work`, custom) |
| `/new [title]` / `/sessions` / `/use <id>` | Manage general chat sessions |
| `/promote [title]` | Promote the current chat into a structured task |
| `/task [list\|new <title> :: <problem>\|use <code>\|show\|exit]` | Manage tasks |
| `/plan` / `/revise <feedback>` / `/approve` | Generate, iterate, and approve the 4-section plan |
| `/split` / `/subtasks` | Split approved plan into DAG subtasks and inspect status |
| `/assign <key> <native\|pi\|acp>:<id>[@model]` | Assign a distinct Agent + Model to any subtask |
| `/run [concurrency]` | Execute subtasks in topological order with handoffs |
| `/attach <key>` / `/done [summary]` / `/back` | Directly chat with & take over a subtask's agent session |
| `/retry <key> [agentSpec]` | Retry a failed subtask (optionally with another Agent + Model) |
| `/agents` / `/probe [native\|pi\|acp]` / `/logs [key]` | Inspect harness health and run logs |

## Scriptable CLI Subcommands

Every subcommand supports `--json` for automation and piping:

```bash
# Multi-domain management
orc domain list
orc domain create oss --name "Open Source" --cwd ~/projects --agent acp:opencode
orc domain use work

# Agents & providers
orc agent list
orc agent discover --sync
orc agent probe acp --acp-agent opencode
orc agent models opencode

# Full structured task workflow
orc task new "Add rate limiter" --problem "Protect /api/login with token bucket rate limiting"
orc task plan W-1
orc task approve W-1
orc task split W-1
orc subtask assign W-1 S1 native:openai@gpt-4o-mini
orc subtask assign W-1 S2 acp:opencode@claude-sonnet-4
orc task run W-1 --permission auto
orc task show W-1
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

[MIT](./LICENSE)
