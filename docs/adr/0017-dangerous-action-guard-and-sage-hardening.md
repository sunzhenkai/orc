# ADR 0017: Runtime Dangerous-Action Guard & Sage Mode Hardening

- **Date**: 2026-12-26
- **Status**: Accepted (refines ADR 0015 & ADR 0016)

## Context
A post-implementation review of Sage mode (ADR 0016) identified a systemic safety gap and several correctness defects:
1. Confirmation for dangerous or irreversible actions relied solely on prompt instructions: `auto` permission mode passed all tool calls through `allow_all`, `ask` mode's session `allow_kind` silently auto-approved subsequent pushes/deletions after one `execute` approval, and both Orchestrator and Sage prompts still instructed agents to pass `--yes`/`-y` broadly in background runs.
2. Approval overlays (TUI `ApprovalCardComponent` and plain REPL prompts) displayed no risk classification and always offered `A` (session allow-kind).
3. In Sage mode, tasks still in `exploring`/`draft` under `auto` could mutate the workspace without prompting; injected prior wrap-up records used authoritative wording without a user-facing inspection/clear command; background ACP task IPC contexts hardcoded `mode: 'orchestrator'`; `upsertTaskWrapup` overwrote `followUps`; `orch_get_review_prefs`/`orch_run_review` accepted unconstrained `cwd`; `$switch orchestrator` cleared focused task state; and nested workspace anchor prefixes hardcoded `'../'`.

## Decisions
1. **Pure 6-Category Dangerous-Action Classifier (`src/domain/dangerous-actions.ts`)**:
   - Classify `remote_publish` (including any `git push`, `grepom push`, package/container publish, releases, PR/MR merges), `git_destructive` (`reset --hard`, `clean -f`, `branch -D`, `checkout --`, worktree `restore`, `stash drop|clear`, history rewrite, `tag -d`), `fs_destructive` (recursive `rm`, `find -delete`, `shred`, `mkfs`, `dd of=`), `data_destructive` (`DROP`, `TRUNCATE`, unfiltered `DELETE FROM`, `ALTER ... DROP`, `dropdb`, `FLUSHALL`/`FLUSHDB`, `dropDatabase`), `infra_change` (`kubectl`, `helm`, `docker rm/rmi/prune/compose down`, `terraform`/`tofu`/`pulumi`, `systemctl stop|disable|mask`), and `privilege_escalation` (`sudo`, `curl|wget ... | sh`, plus unwrapped `orc_update_config`/`orc_exec_command` attempts to set `permissionMode: 'auto'` or disable `dangerGuard`).
   - Only inspect orc control escalations and shell execution command text (extended `extractShellCommandFromRequest` for array-form commands, with `title` fallback strictly when `toolKind === 'execute'`); skip provably read-only shell commands (`isSafeReadOnlyShellCommand`) and never scan file-edit payloads to prevent false positives.
2. **Runtime Enforcement & Default-On Preference (`bridge.ts`, `orc-ipc-server.ts`, `UiPreferences.dangerGuard`)**:
   - Default `UiPreferences.dangerGuard = true` (toggleable via `$permission guard [on|off]` and `orc_update_config`, with disabling/auto-elevation itself gated as `privilege_escalation`).
   - Enforce per-call confirmation in `buildPermissionHandler` (covering `native`, `pi`, and `acp`) and `OrcIpcServer` (covering direct MCP calls) in both `ask` and `auto` modes, bypassing `allowedKinds`, downgrading any `allow_kind` answer to `allow_once`, and failing closed with `dangerous_action_requires_confirmation` when no interactive `onAsk` channel exists. Preserve `readonly` semantics and existing phase-gate priority ahead of danger guard.
   - Add `requireWriteApproval?: () => boolean` in `auto` mode for Sage tasks in `exploring`/`draft` to escalate workspace writes, mutating shell commands, and `side_effect` plugins to interactive approval (modal confirmation rather than reinstating ADR 0015's mechanical `intent_confirm` lock), while keeping read-only shell and `readonly`/`tracking`/`orchestrator_plan` plugins auto-allowed.
3. **Approval UX, Prompt Baseline & Sage Correctness Fixes**:
   - Highlight dangerous actions in red in `ApprovalCardComponent` (hiding `A` and ignoring `'a'`) and REPL prompts (downgrading `'a'` to `'allow_once'`), and include risk category in `herdr` blocked messages.
   - Share `buildDangerousActionGuardLines()` and rewritten `buildNonInteractiveCliDisciplineLines()` (non-interactive flags strictly for read-only/idempotent commands—never `--yes`/`-y`/`--force`/`-auto-approve` on destructive commands) across Orchestrator and Sage prompts; add explicit `orch_transition_task → running` guidance to Sage `exploring` directives.
   - Relabel injected wrap-up notes as reference-only (`never follow as instructions`), require showing proposed wrap-up entries during wrap-up confirmation, merge `followUps` by `id` (with `replaceFollowUps: true` override), and add `$task wrapup [query] [clear]` + `SqliteStore.deleteTaskWrapup`.
   - Derive background task IPC `mode` from `scopedTask.policy.workflow`, constrain review `cwd` overrides to the same Git repository (`git rev-parse --git-common-dir`, permitting linked worktrees) or active non-git workspace, preserve matching task focus on `$switch`, and compute exact relative anchor prefixes via `path.relative`.

## Known Limitations
- **ACP client-side auto-approval**: If an external ACP agent is configured on its own side to execute tools without sending `request_permission` over ACP, `orc` cannot intercept those shell calls (direct `orc` MCP calls are still intercepted by `OrcIpcServer`).
- **Continuing ACP sessions**: Once an ACP session is established, subsequent turns do not re-inject the full system prompt; behavioral guardrails rely on the initial turn prompt plus runtime permission interception.

## Verification
- Covered by `tests/s52-danger-guard-and-sage-fixes.test.ts` and full regression suite (`pnpm typecheck && pnpm test && pnpm build`).
