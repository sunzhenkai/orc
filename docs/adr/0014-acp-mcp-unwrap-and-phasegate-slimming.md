# ADR 0014: ACP MCP Permission Unwrapping & Phase-Gate Slimming

- **Date**: 2026-12-25
- **Status**: Accepted (refines ADR 0011 and ADR 0013)

## Context
Live `agy acp` (Antigravity ACP) sessions surfaced two bugs plus one structural over-engineering issue in the ADR 0011/0013 phase-gate stack:
1. `agy acp` wraps MCP tool invocations in a generic `call_mcp_tool` permission request (`input: { ServerName: "orc", ToolName: "orch_save_plan", Arguments: ... }`). Because `buildPermissionHandler()` only matched `request.toolName`, `orc`'s own `readonly`, `tracking`, and `orchestrator_plan` tools (`orch_save_plan`, `orch_update_task_policy`, `orc_get_state`) were self-blocked under `phaseGate` (and `readonly`/`ask`), deadlocking plan saving and gate unlocking and forcing users to manually run `$policy gate=none`.
2. `isSafeReadOnlyShellCommand()` rejected common read-only reconnaissance idioms (`cd <repo> && grep ... | head ...`, `git grep`, `2>&1`, `sed -n '1,80p'`), triggering immediate ACP empty-turn aborts.
3. `$shape`'s `phaseGate='intent_confirm'` attempted a mechanical write lock whose unlock tool (`orch_update_task_policy`) was held by the same agent—adding daily `$policy gate=none` ceremony and state overlap without forming a true security boundary.

## Decisions
1. **Strict `ServerName === 'orc'` ACP MCP Unwrapping (`src/adapters/harnix/bridge.ts`)**: Add `resolveEffectivePluginToolRequest()` to unwrap generic ACP MCP wrappers (`call_mcp_tool`, `mcp_call`, `use_mcp_tool`) strictly when structured `input` names `ServerName === 'orc'`, forwarding inner `ToolName` and `Arguments` (including `orc_exec_command` read-only checks) across `readonly`, `auto` + `phaseGate`, and `ask`. External MCP servers and non-`orc` `mcp__<server>__*` prefixes fail closed.
2. **Retire `intent_confirm` & Keep Mechanical Phase Gates Only for Hard Boundaries (`src/domain/task-state-machine.ts`, `src/domain/task-presets.ts`, TUI/CLI/Handoff/Plugin)**: Narrow `TASK_PHASE_GATES` to `none | plan_approval | readonly_only`. `$shape` starts in `exploring` (`requireExplore: true`) with alignment prompts and `preset === 'shape'` badges/hints, flowing directly to execution after user confirmation without unlocking a gate. Legacy SQLite rows storing `"phaseGate":"intent_confirm"` deserialize cleanly to unlocked via `normalizeStoredTaskPolicy()` with zero schema migration.
3. **Expand Fail-Closed Read-Only Shell Allowlist (`src/domain/readonly-shell.ts`)**: Permit safe `cd`, `git grep` (forbidding `-O`/`--open-files-in-pager`), standalone `2>&1`, strict line-range `sed -n '<range>p'`, and pure stdout filters (`jq`, `diff`, `cmp`, `comm`, `paste`, `rev`, `fold`, `expand`, `column`), raising caps to 16 segments / 2048 chars while keeping all writes, redirections, substitutions, variables, subshells, and interpreters fail-closed.

## Verification
- Covered by `tests/s11-plugins-ipc-mcp.test.ts`, `tests/s37-task-launch-presets.test.ts`, `tests/s42-phasegate-robustness.test.ts`, and full regression (`pnpm typecheck && pnpm test && pnpm build`).
