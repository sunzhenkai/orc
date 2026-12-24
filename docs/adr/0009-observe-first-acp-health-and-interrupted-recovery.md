# ADR 0009: Observe-First ACP Health Diagnosis, Non-Destructive Stuck Alerts & Interrupted Progress Recovery

- **Date**: 2026-12-25
- **Status**: Accepted

## Context
Long-running ACP coding tasks (e.g. multi-step `/way2ship` runs performing dozens of tool calls and full test/build suites) were previously aborted at a fixed 600s wall-clock cutoff (`promptTimeoutMs = 600_000`) even while actively progressing. In addition, `HarnixBridge` omitted timeout settings from its ACP harness pool fingerprint, `sessions.acp_session_id` was only persisted after a successful turn return (making `r` retry cold-start instead of resuming the remote ACP session), and interrupted turns persisted no assistant progress message or tool summary in checkpoints/handoffs.

Raising the hard kill timeout (e.g. to 60 minutes) merely delays false kills without distinguishing active long work from genuinely wedged processes.

## Decisions
1. **Observe-First ACP Contract (`harnix` + `src/adapters/acp/acp-compat.ts`, `src/adapters/harnix/bridge.ts`, `src/app/agent-service.ts`, `src/cli/bin.ts`)**:
   - Default ACP `promptTimeoutMs` to `0` (unlimited wall-clock; explicit positive timeouts `5_000..86_400_000` remain supported) and add `idleTimeoutAction: 'warn' | 'abort'` defaulting to `'warn'` in `orc`.
   - Under `'warn'`, silent live ACP processes emit `agent.liveness` (`status: 'suspected_stuck'` with `stderrTail` / `elapsedMs`) instead of sending `session/cancel`, auto-emit `status: 'active'` on resumed activity, and still fail immediately with `ACP_PROCESS_ERROR` if the child process actually exits.
   - Migrate pre-migration SQLite settings (`idleTimeoutAction === undefined && promptTimeoutMs === 600_000`) to `promptTimeoutMs: 0` + `idleTimeoutAction: 'warn'` while preserving custom timeouts and any post-migration explicit `orc agent timeout <id>` overrides (including an explicit `600000`). Include all timeout/action fields in `HarnixBridge`'s ACP pool fingerprint.
2. **Read-Only `TaskHealthObserver` & Non-Destructive UI Alerts (`src/app/task-health-observer.ts`, `src/app/background-task-service.ts`, `src/cli/tui/*`, `src/plugins/orchestrator-plugin.ts`)**:
   - When a background task emits `suspected_stuck` (or stays silent in `waiting_tool` past `2 * idleThresholdMs`), invoke a lightweight read-only native LLM observer (`15s` timeout, `180s` cooldown per task, deterministic OS-telemetry heuristic fallback) to classify `working | waiting_input | stuck`.
   - The observer **never kills or aborts** tasks. A `working` verdict suppresses false alarms; `stuck` / `waiting_input` surfaces a non-destructive orange `⚠` indicator (`TaskVisualState: 'suspected_stuck'`, priority below `waiting_approval`) with diagnosis/suggestion across `TaskSidebarComponent`, `StatusLineComponent`, `MessageFeedComponent`, Board/Launch Deck badges, and `orch_check_tasks`, leaving pause/cancel (`p`/`x`/`Ctrl+C`) to the human. Any subsequent stream/tool activity or `agent.liveness: active` clears the warning automatically.
3. **Early `acpSessionId` Binding & Interrupted Progress Retention (`src/app/chat-service.ts`, `src/app/task-tracker-service.ts`, `src/app/task-handoff-service.ts`)**:
   - Persist `sessions.acp_session_id` immediately upon `agent.session_bound` (and recover from `HarnixError.details.acpSessionId` on error) so retry/resume reconnects to the remote ACP session even after failure or cancellation.
   - On failure or manual cancel, record `runs.status = 'cancelled'` when aborted, retain `[中断前进度]` assistant messages only when substantial progress occurred (`toolStartedCount > 0 || partialText.length > 0`, avoiding noisy messages on 0-tool instant errors), and surface tool progress plus saved-session recovery hints in checkpoints, failed handoffs, and `buildTaskResultPacket`.

## Verification
- Covered by `harnix` (`packages/core/src/index.test.ts`, `packages/acp/src/index.test.ts` — 9 files / 77 tests) and `orc` (`tests/s31-observe-first-health-and-recovery.test.ts` — 33 files / 152 tests), verified with `pnpm typecheck && pnpm test && pnpm build` and `grepom scan`.
