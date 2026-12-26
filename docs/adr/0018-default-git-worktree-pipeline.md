# ADR 0018: Default Git Worktree Isolation & End-to-End Task Pipeline

- **Date**: 2026-12-26
- **Status**: Accepted

## Context
`orc init` previously created `.tmp/` and `.worktrees/` directories and `git-delivery-inspector.ts` could inspect linked worktrees passively, yet `orc` never provisioned or bound worktrees during task creation or execution. Consequently, tasks ran directly inside the main checkout (`main`/`master`), and agents operating in alignment/planning stages (`$shape`, Sage) frequently proposed overlaying edits directly onto a dirty `master` working tree.

## Decisions
1. **Default-On Task Worktree Isolation (`UiPreferences.useWorktree = true`, overridable via `ORC_WORKTREE` & `--[no-]worktree`)**:
   - Inside a valid Git repository with commits, non-readonly tasks automatically provision an isolated worktree (`<container>/<code-lower>-<slug>`) and dedicated branch (`task/<code-lower>-<slug>`) from `HEAD` before their first execution turn.
   - Pure `Chat`, read-only `$research` (`phaseGate=readonly_only`), non-Git directories, unborn repos, and explicit `--no-worktree` tasks (`policy.noWorktree = true`) skip automatic creation cleanly.
2. **Seamless `.worktrees/` Integration Without Polluting Tracked `.gitignore`**:
   - Reuse `<cwd>/.worktrees` or `<primaryRepoRoot>/.worktrees` created by `orc init`; when `orc init` has not been run yet, auto-create `<primaryRepoRoot>/.worktrees` and register `/.worktrees/` in `<gitCommonDir>/info/exclude` without mutating tracked `.gitignore`.
   - Resolve `primaryRepoRoot` via `git worktree list --porcelain` when launched inside an existing linked worktree (preventing nested worktrees), preserve relative subdirectories (`worktreeCwd`), and honor initialized meta-workspace `<ws>/.worktrees/` when targeting sub-repos via `orch_prepare_worktree`.
3. **Persistence, Execution Plumbing & Delivery/Cleanup Safety**:
   - SQLite migration v11 adds nullable `tasks.worktree_json TEXT` and atomic `updateTaskWorktreeBinding()` (syncing `tasks.cwd`, `task_orchestrator`/`subtask` session `cwd`, and clearing stale `acp_session_id` when `cwd` changes).
   - Shared `buildWorktreePolicyLines()` injects active worktree metadata and worktree-first rules into Orchestrator, Sage, Presets, Checkpoints, and subtask briefs.
   - `collectTaskGitDelivery()` and `orch_complete_task` pass bound `worktreePath` via `extraRepoRoots` so shell-only edits and unmerged worktree commits never bypass the delivery gate.
   - `WorktreeService` + `orch_worktree_status`/`orch_prepare_worktree`/`orch_cleanup_worktree` + `$worktree` / `orc worktree` enforce hard dirty/unmerged refusal on cleanup (with `force` gated by Dangerous-Action Guard as `git_destructive`), while safely recycling untouched zero-commit worktrees on cancel/delete.

## Verification
- Covered by `tests/s53-worktree-pipeline.test.ts` (real Git repositories in isolated temp dirs) and full regression suite (`pnpm typecheck && pnpm test && pnpm build`).
