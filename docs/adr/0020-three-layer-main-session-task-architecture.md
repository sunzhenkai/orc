# ADR 0020: Three-Layer `Main → Session → Task` Architecture, Main Anti-Blocking Guard & SQLite v12 Migration

- **Status**: Accepted
- **Date**: 2026-12-27
- **Supersedes**: ADR 0004 (12-state Task Machine), ADR 0019 (Mode Decoupling & Multi-Session Concurrency)

## Context

Prior to v0.2, `orc` had accumulated three structural tensions:

1. **Overlapping entity layers (`Chat/Orchestrator/Sage` sessions vs `Task` vs `Subtask` + `Todo`)**:
   - Regular conversations and background `Task`s both ran work through separate runners (`SessionRunnerService` vs `BackgroundTaskRunner`), separate notification paths (`SessionNotificationItem` with synthetic `session:<id>` IDs vs persistent `TaskHandoff`), and separate UI groupings.
   - `Subtask` (executable DAG workers) and `Todo` (hierarchical checklist items) were split across two tables (`subtasks` and `task_todos`), causing users to ignore subtasks on routine work while duplicating progress tracking.
   - A 12-state task state machine (`draft → exploring → planning → plan_ready → approved → running → verifying → completed` + 4 side states) added ceremony without matching how work actually pauses and resumes.
2. **Main conversation blocking the foreground**:
   - Long read-only loops or direct workspace writes executed inside the Main conversation tied up the user's primary front desk, mutating the main checkout directly and blocking quick follow-ups.
   - `MissionDeckTuiController`'s 120ms spinner timer and every streaming `text.delta` re-queried SQLite (`listTasks`, `listHandoffs`, `listTodos`, `listDelegations`) and re-rebuilt autocomplete on the TUI main thread, causing visible stutter under concurrent background runs.
3. **Duplicated concurrency/IPC wiring**:
   - ACP concurrency limits were split across callers instead of being owned centrally by `HarnixBridge`.
   - Live turn hooks were not cleanly routed across ACP loopback IPC calls, and `OrcIpcServer` tier approvals needed explicit cleanup on session pause/cancel/archive.

## Decision

### 1. Three-Layer Model (`Main → WorkSession → SessionTask`)

- **Layer 1 — `Main` (Single-Active Read-Only Command Deck)**:
  - Each domain has one active `Main` session (`sessions.kind = 'main'`), strictly workspace-readonly, defaulting to lightweight `mainReasoningEffort: 'low'` with an optional dedicated `mainBinding` (`$main think`, `$main agent`).
  - `sage` vs `orchestrator` is no longer a global Main mode; it becomes `defaultSessionStyle` (`$main style` / `Ctrl+K`), choosing the default execution style for newly spawned `WorkSession`s.
- **Layer 2 — `Session` (`WorkSession`, `S-n`)**:
  - Merges legacy `Task` and concurrent background `Session` into a single first-class `WorkSession` entity (`work_sessions` table) with globally monotonic `S-n` codes continuing above the highest existing migrated code (preserving legacy `P-1..P-n` codes and fuzzy lookup).
  - Simplified **7-state machine**: `active | waiting | paused | blocked | done | failed | cancelled`, plus orthogonal `archivedAt` (soft archive; permanent delete gated to `3.Archive` or `--yes` on archived sessions).
  - Policy axes streamline to `style` (`sage | orchestrator`), `preset` (`ship | fix | shape | epic | research`), `phaseGate` (`none | intent_confirm | plan_approval | readonly_only`), `verificationMode` (`quick | strict`), and `noWorktree`.
  - **On-demand Git worktree isolation**: auto-provisioned only for mutating coding presets (`$ship`, `$fix`, `$shape`, `$epic`), pre-write auto-offloads from Main, or explicit `--worktree`; `$research` and generic discussion sessions defer worktree creation until needed (`session_prepare_worktree`).
- **Layer 3 — `Task` (`SessionTask`)**:
  - Unifies legacy `Subtask` and `Todo` into one `session_tasks` table supporting up to 8 hierarchical levels (checklist by default, progressively upgraded to DAG-scheduled `task_worker` sessions with dedicated `workerSessionId`, `key`, `objective`, `dependsOn`, `roleId`, and `binding`).

### 2. Four-Layer Main Anti-Blocking Guard

1. **Pre-write hard intercept**: Even under `permissionMode: 'auto'`, any workspace-mutating tool attempt in Main is denied before execution (zero mutation to the main checkout), automatically creating a worktree-backed background `WorkSession`, aborting the Main turn, and returning a concise handoff receipt so Main is immediately ready again.
2. **Read-only step/time budget fuse**: If Main exceeds `maxReadonlySteps` (default `5`) or `maxReadonlyElapsedMs` (default `25_000ms`) **while** `totalToolCallsStarted > 0 && streamedTextChars < 80`, Main automatically offloads into a background `WorkSession`. Active streaming answers (`>= 80` chars) are never interrupted.
3. **Manual offload (`Ctrl+J` / `$bg`)**: Users can push an active Main turn into a background `WorkSession` at any time without losing context.
4. **Atomic idempotent offload latch & ACP IPC live hooks**: Concurrent write/budget/manual triggers share one atomic latch per Main turn (spawning strictly one `WorkSession`). `ActiveTurnHookRegistry` routes live hooks across both in-process `native`/`pi` tools and out-of-process ACP MCP IPC calls, while `OrcIpcServer.sessionAllowedTiers` is isolated and cleaned up per session.

### 3. Unified Runtime & Zero-SQLite TUI Render Path

- Replaced legacy `PlannerService`, `Orchestrator`, `BackgroundTaskRunner`, `SessionRunnerService`, and `TaskHandoffService` with `WorkSessionService`, `SessionTaskService`, `SessionHandoffService`, `WorkSessionRunner`, and `MainSessionRunner`.
- `HarnixBridge` is the single owner of per-ACP-agent `acpSemaphores`.
- `NotificationService` is backed solely by persistent `SessionHandoff` records (removing the synthetic `session:<id>` notification layer).
- `OrcTuiController` maintains dirty-flag snapshot caches (`cachedSessionRows`, `cachedPendingHandoffs`, `cachedBoardTaskScopes`, `cachedBoardWorkers`), throttles streaming redraws to `50ms`, and runs 120ms `spinnerTimer` ticks via `renderLiveTick()` with **zero** SQLite queries per tick.
- Right sidebar becomes the unified **Sessions** panel (pinned `MAIN` row + live `WorkSession`s with `SG`/`OR` badges), and Mission Board converges to 3 tabs: **`1.Sessions` / `2.Tasks` / `3.Archive`**.

### 4. Lossless SQLite v11 → v12 Migration & Clean v0.2 Cutover

- Opening any pre-v12 database automatically writes a `VACUUM INTO` backup (`<db>.bak-v<from>-to-v12`) before running a single transactional migration:
  - `sessions` (`chat`/`orchestrator`/`sage` → `main`, `task_orchestrator` → `work_session`, `subtask` → `task_worker`).
  - `tasks` → `work_sessions` (12 states mapped to 7 states, preserving `P-1..P-n` codes, injecting `style: 'orchestrator'` when absent, advancing global sequence to `S-(max+1)`).
  - `subtasks` + `task_todos` → `session_tasks`.
  - `task_plans` / `task_checkpoints` / `task_transitions` / `task_handoffs` / `task_wrapups` → `session_*` equivalents with clean foreign keys.
- Clean v0.2 cutover across CLI (`orc main`, `orc session`, `orc task`, `orc worktree`), Plain REPL, TUI (`$main`, `$bg`, `$session`, `$task`, `$worktree`), and MCP plugins (`session_*`, `task_*`, `orch_*`) without carrying legacy dual command aliases, while preserving `orc -s <id>` Herdr compatibility and `DangerGuard` fail-closed semantics.

## Consequences

- Main stays responsive and workspace-safe even when users ask coding or deep-investigation questions directly on the front desk.
- High-frequency streaming and spinner ticks stay O(1) with respect to SQLite I/O.
- Legacy v11 databases upgrade transparently on first run with automatic pre-migration backups and zero foreign-key violations.
