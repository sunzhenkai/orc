# ADR 0005: Right Task Sidebar, Adaptive Statusline & Task Permission Inheritance

- **Date**: 2026-12-24
- **Status**: Accepted

## Context
The Mission Deck TUI previously surfaced tasks only inside the top `LaunchDeck` (scrolled away during conversation) and the blocking center `Ctrl+B` Mission Board modal, lacked a dedicated shortcut statusline that degrades cleanly on narrow terminals, and failed to propagate the active `PermissionMode` (`readonly | ask | auto`) consistently across CLI startup, task creation, subtask execution, and non-readonly specialist role delegations.

## Decisions
1. **Viewport-Pinned Split Layout (`SplitWorkspaceComponent` + `TaskSidebarComponent`)**: Render the persistent right Task Sidebar inside a root split layout container (`MIN_SPLIT_WIDTH = 96`, `sidebarWidth = clamp(floor(width * 0.25), 24, 36)`) that composites sidebar rows ONLY onto visible viewport rows rather than using `pi-tui`'s `nonCapturing` overlay stack—preventing `TUI.hasOverlay()` from blocking queued messages/hotkeys, keeping scrollback history clean, preserving 0-offset left-column IME `CURSOR_MARKER` positioning, and keeping 130-column `LaunchDeck` 3-column compatibility (`mainWidth = 97`). Toggle with `Ctrl+T` (persisted via `UiPreferences.showTaskSidebar`) and focus/switch with `Ctrl+R` (`↑↓`/`Enter`/`1-9`/`p`/`v`/`u`/`Esc`, falling back to the quick task picker on narrow viewports).
2. **Priority-Degrading Bottom Statusline (`StatusLineComponent`)**: Place a full-width single-line statusbar beneath the split workspace using `fitPrioritySegments`, keeping primary sidebar shortcuts highest priority and dropping lower-priority hints cleanly without mid-word clipping or line wrapping as terminal width shrinks.
3. **End-to-End Task Permission Inheritance (SQLite v5 + Runtime Resolution)**: Add nullable `tasks.permission_mode` via SQLite v5 migration, inherit the active `permissionMode` at all task creation entries (manual `/task new`, `/promote`, auto-tracking, `orch_create_task`, CLI `orc task new`) and sync it on TUI `/perm` updates while keeping switched tasks aligned with the active TUI `permissionMode`. Remove hardcoded `-p ask` defaults in `bin.ts`/`repl.ts`, stop freezing transient `permissionMode` into `subtask.binding`, and update `resolveEffectiveRolePermission` so non-readonly roles follow `callerPermissionMode` unless explicitly pinned to `readonly` (preserving hard `readonly` caps on `explorer`, `oracle`, and `council`).

## Verification
- Covered by `tests/s22-task-sidebar-and-permission-inheritance.test.ts` alongside full regression (`pnpm typecheck && pnpm build && pnpm test`, 23 files / 103 tests).
