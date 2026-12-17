# ADR 0002: 3-Mode Workbench, Unified Agent Plugin Architecture (IPC/MCP), Multi-level Todos & Breakpoint Resume

- **Date**: 2026-12-17
- **Status**: Accepted

## Context
`/switch` (`Ctrl+K`) previously mixed Domains, Tasks, Subtasks, and Chat Sessions in a single flat list while overlapping with dedicated pickers; 31 top-level slash commands scattered agent/session controls and forced humans to manually drive 13 Task/DAG ceremony commands. Meanwhile, agents lacked both live control over the running `orc` process and a persistent multi-level task-step plugin.

## Decisions
1. **Explicit 3-Mode Workbench (`/switch` / `Ctrl+K`) & Single-Responsibility Commands**: Restrict `/switch` strictly to switching between `Chat`, `Orchestrator`, and `Board` (`Tasks` / `Todos` / `Workers`, also accessible via `Ctrl+B`), persisting last conversation mode with `Chat` as first-launch default. Converge overlapping commands (`/session` absorbing `/sessions` + `/use`; `/agent` absorbing `/engine` + `/agents` + `/discover` + `/probe`), keep `/model` pure, filter `/` completions by active mode, and retain backward-compatible command aliases and `--json` CLI contracts.
2. **Unified `AgentPluginRegistry` + Loopback IPC & Stdio MCP Bridge**: Expose built-in plugins (`orc-control`, `todos`, `orchestrator`) directly as `HarnessTool[]` for `native`/`pi` and via an ephemeral loopback HTTP IPC server (`127.0.0.1:0`, random bearer token stored in a `0600` temp file referenced by `ORC_IPC_CONFIG`) plus zero-dependency stdio MCP bridge (`orc mcp-bridge`) passed through `harnix` ACP `mcpServers` (with `orc ctl` fallback). Using a `0600` config file instead of secret env overrides satisfies `harnix`'s strict credential policy and isolates concurrent `orc` instances.
3. **Multi-level `Todos` as a Built-in Agent Plugin & Persistent Breakpoint Checkpoints (SQLite v2)**: Store hierarchical task/session steps in self-referential `task_todos` (rendered live in `MissionStrip` and interactively folded/inspected in Board) and versioned task state snapshots in `task_checkpoints` so `Orchestrator` mode resumes cleanly across process restarts, recovering interrupted subtasks and skipping already completed ones.
4. **Tiered Permission Model (`readonly` / `tracking` / `orchestrator_plan` / `side_effect`)**: Under `ask` mode, read-only queries, Todo step tracking, checkpoints, and Orchestrator planning mutations run without interrupting conversation, while execution (`run`), live global environment mutations, workspace edits, and shell commands still require interactive approval.

## Verification
- Covered by `tests/s10-todos-checkpoints.test.ts`, `tests/s11-plugins-ipc-mcp.test.ts`, `tests/s12-orchestrator-resume.test.ts`, `tests/s13-modes-board-commands.test.ts`, plus compiled `dist/cli/bin.js` MCP/CLI smoke tests.
