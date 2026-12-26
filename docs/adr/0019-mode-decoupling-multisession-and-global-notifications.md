# ADR 0019: Mode Decoupling (Orchestrator vs Sage), Multi-Session Concurrency, and Global Cross-Mode Notifications

- **Status**: Accepted
- **Date**: 2026-12-26

## Context

Prior to this change, `Orchestrator` and `Sage` shared nearly identical TUI dispatch paths and suffered from three compounding usability defects:

1. **Blurred mode boundaries & mechanical friction**:
   - Both `Orchestrator` and `Sage` ran regex auto-tracking (`assessOrchestratorInput`) by default on the main deck, hijacking conversational prompts into background `Task` cards unpredictably.
   - `Sage` imposed a mechanical `requireWriteApproval` modal during `exploring`/`draft` even when the user had explicitly chosen `permission: auto`, while hiding tool cards without a clean single-line live stage summary.
   - Opening or creating a `Task` silently mutated global `conversationMode` / `workMode`, causing mode switches whenever a user clicked a task in the sidebar.
   - `orc task new` lacked `--workflow <orchestrator|sage>`, `$task policy` lacked `workflow=`, and Plain REPL lacked `$switch`.
2. **Single-session global blocking**:
   - Regular turns in `Chat`, `Orchestrator`, and `Sage` set global `this.busy = true` on `MissionDeckTuiController`, blocking `Ctrl+K`, `Ctrl+R`, `Ctrl+B`, `Ctrl+N`, `$session`, and `$new` while any session was streaming, making true multi-session concurrency impossible.
   - `OrcIpcServer.sessionAllowedTiers` was previously keyed only by `taskId ?? 'global'`, allowing concurrent non-task sessions to leak approval tiers across each other.
3. **Silent/dropped notifications & mode-coupled inbox**:
   - `hideSelfOnlyInbox` suppressed the composer Action Strip and inbox badges when the user was viewing the finished task itself, while `autoSummaryOnFinish` only triggered on the main `Orchestrator`/`Sage` deck (`isTaskDeckMode() && !activeTask`) and was silent inside any `Task`, in `Chat`, or across sessions.

## Decision

### 1. Decouple Orchestrator (human-driven) vs Sage (agent-driven)

- **Orchestrator** is the human-driven task workbench:
  - `DEFAULT_UI_PREFERENCES.autoTrackOrchestratorTasks` defaults to `false` (opt-in via `$task auto on`).
  - Full transparent tool cards remain visible; structured tasks are created explicitly via `$ship` / `$shape` / `$fix` / `$epic` / `$research` / `$task new` / `$task bg`.
- **Sage** is the agent-driven end-to-end delivery partner:
  - Runs directly inside concurrent Sage sessions without regex auto-hijacking into background Tasks.
  - Removes mechanical `requireWriteApproval` during `exploring`/`draft` under `permission: auto` (runtime `DangerGuard` and explicit `$epic` `plan_approval` / `$research` `readonly_only` phase gates remain enforced).
  - Hides verbose tool cards by default in Sage main sessions while rendering a compact single-line live activity summary (`Ctrl+O` expands full tool details).
- **View vs Mode separation**:
  - Clicking, opening, creating, running, or resuming a `Task` preserves the user's global `workMode` (`Ctrl+X` returns cleanly to the previous mode/session).
  - Exposed explicit workflow control everywhere: `$task policy workflow=orchestrator|sage`, `$task new|bg --workflow`, `orc task new --workflow`, and Plain REPL `$switch [chat|orchestrator|sage]`.

### 2. Per-Session Concurrent Execution (`SessionRunnerService`)

- Added `SessionRunnerService` keyed by `sessionId`, giving every `Chat`, `Orchestrator`, and `Sage` session its own `AbortController`, live `BackgroundTaskLiveStream`, per-session `followUpQueue`, and `waitingApproval` state.
- Removed global `this.busy = true` locking from normal session turns in `MissionDeckTuiController`: users can freely switch sessions/modes (`Ctrl+K`, `Ctrl+R`, `Ctrl+B`, `Ctrl+N`, `$session [all]`, `$new`, sidebar click) and run multiple sessions in parallel; `Esc` cancels only the currently viewed session/task; graceful exit guards both running tasks and running sessions.
- Isolated `OrcIpcServer` `sessionAllowedTiers` by `taskId ?? sessionId ?? 'global'` and resolved scoped IPC context directly via `scope.sessionId` so concurrent sessions never bleed permissions or context.
- Surfaced active/running/unread sessions in a compact top section of `TaskSidebarComponent` and `$session all`.

### 3. Global Mode-Agnostic / Session-Agnostic Notification Center (`NotificationService`)

- Added `NotificationService` unifying persistent `TaskHandoffView` records with in-memory `SessionNotificationItem` notices (emitted whenever a non-focused session completes or fails).
- Removed `hideSelfOnlyInbox` and `isTaskDeckMode() && !activeTask` gates: the Composer Action Strip, StatusLine unread badge, non-intrusive transient arrival banners, `Ctrl+N` Inbox, and `$do` work identically across all modes (`Chat` / `Orchestrator` / `Sage`) and inside any `Task` or `Session`.
- Disabled automatic LLM `autoSummaryOnFinish` by default (kept `$digest` on-demand and opt-in `autoSummaryOnFinish: true` for explicit legacy callers), replacing hidden background summary delays with immediate structured notifications.

## Consequences

- Zero SQLite schema migration required (compatible with parallel worktree feature branches).
- Existing tests asserting legacy defaults (`autoTrackOrchestratorTasks: true`, default `autoSummaryOnFinish: true`, or mechanical `requireWriteApproval` in Sage `auto` mode) are reconciled to match the updated contract while keeping explicit opt-in coverage intact.
