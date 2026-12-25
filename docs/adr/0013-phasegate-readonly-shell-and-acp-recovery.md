# ADR 0013: Phase-Gate Read-Only Shell Allowlist & Bounded ACP Empty-Turn Recovery

- **Date**: 2026-12-25
- **Status**: Accepted

## Context
During `$epic` (`phaseGate=plan_approval`) exploration, `agy acp` (Antigravity ACP) terminates the entire `session/prompt` turn immediately with `stopReason: "end_turn"` and zero assistant text whenever any `session/request_permission` call receives `reject_once` (`optionId: "deny"`). Because `evaluateWorkspacePhaseGate()` previously rejected every `execute` tool call (even read-only inspection commands like `ls`/`find`/`git status`), a single reconnaissance shell call aborted the turn silently, caused `TaskTrackerService` to write a placeholder checkpoint (`Orchestrator turn synced (status=exploring).`), and caused `TaskHandoffService` to recommend `d:验收完成` on an unstarted task.

## Decisions
1. **Fail-Closed Read-Only Shell Classifier (`src/domain/readonly-shell.ts`, `src/adapters/harnix/bridge.ts`)**: Inside `phaseGate` only (preserving strict `permissionMode='readonly'`), allow structured shell commands verified as pure read-only inspection (`ls`, `find` without `-exec/-delete`, `rg` without `--pre`, `git status/log/diff/show` without `-c`/`--output`, etc., tolerating standalone `2>/dev/null`). Any missing structured input, `$(...)`, backticks, `$VAR`, redirections, subshells, interpreters, or mutating flags fail closed to `workspace_readonly_phase_gate`.
2. **Bounded Same-Session Auto-Recovery & Honest `blocked` Fallback (`src/app/chat-service.ts`, `src/app/background-task-service.ts`, `src/app/task-tracker-service.ts`)**: Expose `deniedPermissions` on `SendMessageResult`; when a background turn ends empty after permission denial without advancing the task, run at most 1 non-persisted same-session recovery prompt (`MAX_PERMISSION_DENIAL_AUTO_RECOVERIES = 1`) before closing ACP. If still empty (or non-denied empty without progress), transition the task to `blocked` with explicit blocker diagnostics instead of writing `Orchestrator turn synced`.
3. **Policy-Aware Handoff & Inbox Actions (`src/domain/types.ts`, `src/adapters/storage/sqlite-store.ts`, `src/app/task-handoff-service.ts`, `src/cli/tui/components/task-inbox-overlay.ts`)**: Hydrate `TaskHandoffView.taskPolicy` from existing `tasks.policy_json` (zero migration); omit `d:验收完成` for `plan_ready` and `exploring + plan_approval` (including legacy persisted rows), never recommend `d:验收完成` in pre-execution stages, and always display the outcome status tag in Task Inbox detail headers.

## Verification
- Covered by `tests/s42-phasegate-robustness.test.ts`, full suite (`pnpm typecheck && pnpm test && pnpm build`), and isolated `ORC_HOME` live `agy acp` verification.
