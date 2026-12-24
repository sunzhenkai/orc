# ADR 0010: Orthogonal Task Archiving, Safe Deletion Gate & Inbox `$task` Commands

- **Date**: 2026-12-25
- **Status**: Accepted

## Context
Previously, task deletion was directly accessible from active views (Right Task Sidebar `x`/`d`, Mission Board `1.Tasks` `x`/`d`, TUI `$task rm`/`prune`, CLI/REPL/MCP), making accidental permanent loss of active tasks easy, while lacking an archive staging area with time sorting/folding or support for `$task` commands (such as `$task archive`) inside the `Ctrl+N` Task Inbox overlay.

## Decisions
1. **Orthogonal `archived_at` Timestamp (SQLite v8, `src/domain/types.ts`, `src/adapters/storage/sqlite-store.ts`)**: Store archival state in a nullable `tasks.archived_at` column rather than adding a 13th `TaskStatus`. This preserves the pre-archive status (`completed`, `paused`, `failed`, `cancelled`, etc.) for clear display and lossless breakpoint `resume`, provides exact timestamps for sorting/grouping, and keeps `listTasks()` excluding archived tasks by default.
2. **Two-Layer Anti-Misdelete Guardrail (`planner-service.ts`, `background-task-service.ts`, `task-sidebar.ts`, `board-overlay.ts`, `app.ts`)**: Enforce an archived-only hard gate at the service seam (`PlannerService.deleteTask`, `BackgroundTaskService.abortTask`, `pruneClosedTasks`) so neither CLI/REPL scripts nor MCP agents (`orch_abort_task`) can delete unarchived tasks. In TUI, remove deletion entirely from Task Sidebar, Board `1.Tasks`, Task Inbox, and `$task rm`/`prune`, confining permanent 2-step deletion exclusively to the new **Mission Board `4.Archive`** tab (`$board archive` / `$task archives`), which supports time sorting (`s`), date-group folding (`Enter`/`Space`/`z`), ID + title display, unarchive (`u`), and direct `resume` (`r`).
3. **Lossless Archived Resume & Inbox `$task` Context Binding (`orchestrator.ts`, `commands.ts`, `task-inbox-overlay.ts`, `app.ts`)**: `Orchestrator.resumeTask` automatically unarchives archived tasks before breakpoint recovery across all resume entry points (Archive page, `$task resume`, CLI, MCP). Task Inbox (`Ctrl+N`) exposes `$task`, `$board`, `$sidebar`, `$help`, and `$archive` shorthand with autocomplete, binding omitted task targets to the currently selected inbox task (e.g. `$task archive` archives the selected task).

## Verification
- Covered by `tests/s32-task-archive-and-inbox-commands.test.ts` and updated `tests/s25-task-management-and-fuzzy-use.test.ts`, verified with `pnpm typecheck && pnpm test && pnpm build`.
