# ADR 0006: Non-Blocking Orchestrator Background Tasks, Live Inspection & Concurrent Isolation

- **Date**: 2026-12-24
- **Status**: Accepted

## Context
In `Orchestrator` mode, submitting a task prompt previously ran the entire agent turn synchronously on the main TUI session under a global `this.busy = true` lock—queuing subsequent tasks into FIFO `queuedInputs`, blocking `Ctrl+R` task switching, and binding `activeTask` mid-turn so queued tasks leaked into the previous task's session. Additionally, concurrent ACP runs could evict each other in `HarnixBridge.acpPool`, share a single UI-focus-bound `OrcIpcServer` context, or overwrite active `ApprovalCard` overlays under `perm:ask`.

## Decisions
1. **First-Class `BackgroundTaskService` (`src/app/background-task-service.ts`, `OrcApp.backgroundTasks`)**: Execute Orchestrator tasks asynchronously on each Task's isolated `task.orchestratorSessionId` (`ChatService.sendMessage` with `agentMode: 'orchestrator'`) or via `Orchestrator.runTask()`, maintaining per-task live stream views, dedicated follow-up queues, and targeted cancellation without setting global TUI `busy`. Reconcile terminal states cleanly on turn finish (`simple` → `completed`, `strict` → `verifying`, cancel → `paused`, error → `failed`) so finished workers never dangle in `running`.
2. **Non-Blocking Main Dispatch Deck & Live Task Switching (`src/domain/task-intake.ts`, `src/cli/tui/app.ts`)**: Expand Chinese/English task action & deliverable intake signals (`shouldDispatchBackground`) so task requests in the Orchestrator main deck immediately spawn concurrent background tasks without hijacking focus while pure Q&A/greetings remain inline (and `Chat` mode stays unchanged). Users can switch into any running task mid-flight via `Ctrl+R` to attach its live stream without duplicating messages, queue task-scoped follow-ups, or pause a single task via `p`/`Esc`. Add `orch_dispatch_task`, `orch_check_tasks`, `orch_run_task(background: true)`, `$task bg`, and `$run --bg`.
3. **Concurrency & Approval Isolation (`src/domain/concurrency.ts`, `HarnixBridge`, `OrcIpcServer`, `ApprovalCardComponent`)**: Key `HarnixBridge.acpPool` by `(acpAgentId, fingerprint)` with a shared abort-aware `ConcurrencySemaphore(maxConcurrentSessions)` and post-turn ACP session cleanup; propagate `X-Orc-Task-Id`/`X-Orc-Session-Id`/`X-Orc-Task-Code` headers from `mcp-bridge` to bind each background ACP task's MCP tools to its own context; serialize concurrent `perm:ask` prompts through a FIFO `ApprovalQueue` displaying `[P-x]` source badges and `1/N pending` counts, automatically evicting entries if a task is cancelled.

## Verification
- Covered by `tests/s23-background-tasks-nonblocking.test.ts` plus full regression (`pnpm typecheck && pnpm build && pnpm test`).
