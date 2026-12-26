# ADR 0016: Remove Board from Mode Switcher & Introduce Sage Mode

- **Date**: 2026-12-26
- **Status**: Accepted (refines ADR 0002)

## Context
Mission Board already has dedicated direct entry points (`Ctrl+B` and `$board [tasks|todos|workers|archive]`), making the third `Board` item inside `$switch` / `Ctrl+K` redundant. Meanwhile, `Orchestrator` mixed general task orchestration with "sage" copy while lacking built-in runtime tools for preference-aware code review (`ReviewService`) and structured post-task knowledge/gap wrap-up persistence. Users needed a dedicated adaptive end-to-end mode alongside `Chat` and `Orchestrator` that synthesizes workspace & domain context, explores read-only to confirm intent first, right-sizes planning and role/subtask execution, verifies according to risk and user review preferences, and closes the entire loop including knowledge additions, corrections, lessons learned, and open follow-up gaps.

## Decisions
1. **3-Mode Switcher (`chat` / `orchestrator` / `sage`) & Pure Orchestrator Positioning**: Remove `board` from `$switch` / `Ctrl+K` (directing `$switch board` to `Ctrl+B` / `$board`), re-position `Orchestrator` strictly as task orchestration (removing all legacy "sage / 智者" copy), and add `sage` (`Sage` / 智者) as a peer `ConversationMode`, `AgentMode`, `SessionKind`, and TUI `TrackMode`.
2. **SQLite v10 Migration & Workflow Policy (`src/adapters/storage/sqlite-store.ts`, `src/domain/task-state-machine.ts`)**: Expand `sessions.kind` CHECK to include `'sage'` (isolating Sage main-session transcripts and ACP prompt caches from `Orchestrator`), add backward-compatible `workflow?: 'orchestrator' | 'sage'` to `TaskExecutionPolicy` (`policy_json`), and add `task_wrapups` table (`task_id UNIQUE`) storing structured `deliverySummary`, `knowledgeAdded`, `knowledgeCorrected`, `lessonsLearned`, `followUps` (`open|tracked|resolved`), and `externalSyncNotes`.
3. **Comprehensive Context Brief & Shared Plugin Capabilities (`src/app/sage-context.ts`, `src/plugins/orchestrator-plugin.ts`)**: Aggregate bounded workspace knowledge anchors, recent domain wrap-up corrections/lessons/open gaps, Council readiness, and `review_preferences` for `sage` mode (zero coupling to private external services). Keep `orchestrator-plugin` shared across `orchestrator` and `sage` with separate prompt builders and add four tools: `orch_get_review_prefs`, `orch_run_review` (wrapping read-only `ReviewService`), `orch_record_wrapup`, and `orch_list_wrapups`. Per ADR 0015, Sage tasks enter `exploring` (`requireExplore: true`) for read-only intent reconnaissance without reintroducing a mechanical `intent_confirm` write lock.

## Verification
- Covered by `tests/s12-orchestrator-resume.test.ts`, `tests/s13-modes-board-commands.test.ts`, and `tests/s51-sage-mode-and-wrapup.test.ts`, plus `pnpm typecheck && pnpm test && pnpm build`.
