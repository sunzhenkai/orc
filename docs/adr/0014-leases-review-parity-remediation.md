# ADR 0014: Multi-Process Leases, Safe Migrations, Review Storage & Surface Parity Remediation

- **Date**: 2026-12-25
- **Status**: Accepted

## Context
A comprehensive functional review of `orc` uncovered five cross-cutting reliability and UX boundaries that required explicit architectural decisions:
1. **Multi-process SQLite concurrency & crash recovery**: `SqliteStore.migrate()` previously executed multi-step schema changes without `BEGIN IMMEDIATE` serialization, pre-migration backup, or downgrade refusal; `DelegationService` constructor unconditionally failed all `running` role delegations (killing active sibling processes); and `tasks` had no process lease or heartbeat, enabling double execution and leaving crashed runs stuck in `running`/`exploring`.
2. **ACP permission authority (`permissionMode` vs legacy `readonlyOnly`)**: Commit `47c61e0` intentionally made runtime `permissionMode` (`readonly | ask | auto`) the single authority for ACP write/exec approval because `harnix` defaults `acp.defaults.readonlyOnly: true` and `discover --sync` writes `allowWrite: false`. Keeping `--readonly-only` and `ro` display in CLI misled users into thinking a static toggle governed writes.
3. **Read-only code review persistence (`$review --save`)**: Writing review artifacts into `<gitRoot>/docs/reviews/` dirtied the git working tree of the very repository being reviewed, collided on same-day runs, and misreported empty engine output as `complete` / `No findings.` with exit code `0`.
4. **IPC/MCP protocol & write-gate enforcement**: ACP sessions without `mcpServers` still received phantom plugin system prompts; `OrcIpcServer` did not enforce task `phaseGate` read-only locks or cancel on client HTTP response close; and `orc mcp-bridge` processed JSON-RPC calls serially while ignoring `notifications/cancelled`.
5. **Three-surface parity & CLI automation contracts**: Plain REPL used prefix-matching (`startsWith`) that collided on command names, lacked common commands and `SIGINT` cancellation, and leaked unknown `$` commands to the LLM; CLI `--json` early returns dropped non-zero exit codes; `orc task rm` exposed a dangerous `abort` alias with fuzzy title matching; and active ACP presets only restored `model`/`reasoningEffort` inside TUI.

## Decisions
1. **SQLite v9 Process Leases & Transactional Migrations (`src/adapters/storage/sqlite-store.ts`, `src/app/orc-app.ts`, `src/app/delegation-service.ts`, `src/app/orchestrator.ts`, `src/app/background-task-service.ts`)**:
   - Add nullable `owner_pid`, `owner_token`, and `heartbeat_at` columns + indexes on `tasks` and `role_delegations` (Migration v9).
   - Wrap each migration step in `BEGIN IMMEDIATE` with inside-transaction version re-check, refuse downgrades when `dbVersion > LATEST_MIGRATION_VERSION`, and write a one-time `VACUUM INTO <db>.bak-v<from>-to-v<to>` backup before upgrading an existing file-backed database.
   - Enforce atomic per-task leases (`TaskLeaseConflictError`) across in-process and cross-process runners with 10s `.unref()` heartbeats and PID + TTL liveness checks; interactive startup runs `recoverStaleRuns()` to pause only genuinely dead/stale tasks while leaving live sibling processes untouched.
2. **Preserve `permissionMode` as Sole ACP Authority, Deprecate `--readonly-only` (`src/cli/bin.ts`)**:
   - Keep `47c61e0`'s runtime semantics intact (`permissionMode` controls ACP tool approval), fail explicitly on `orc agent use acp --readonly-only` directing users to `--permission readonly` / `$permission readonly`, and display `via permissionMode` in `orc agent list`.
3. **Non-Polluting Review Storage & Explicit Empty Status (`src/app/review-service.ts`, `src/domain/review.ts`, `src/cli/bin.ts`)**:
   - Default `$review --save` to `<orcHome>/reviews/<repo-slug>/<date>/<changeName>-HHMMSS[-seq]/` (leaving reviewed repositories clean; `--save-dir` remains available for explicit in-repo output), persist `savedFiles` inside `raw.json`, and deduplicate `INDEX.md` only by exact report path.
   - Classify empty engine output as `status: 'empty'`, `explicitNoFindings: false`, `⚠` in `INDEX.md`, and CLI exit code `1` (`ok: false`).
4. **Cohesive Command Parity Layer & Active Preset Resolution (`src/cli/command-parity.ts`, `src/app/agent-service.ts`, `src/cli/repl.ts`, `src/cli/bin.ts`, `src/cli/tui/app.ts`)**:
   - Extract `src/cli/command-parity.ts` for whitespace-bounded `$` command tokenization, canonical parity classification, and explicit TUI-only hints without rewriting `OrcTuiController`'s executors.
   - Resolve active preset fallback (`model` + `reasoningEffort`) centrally in `AgentService.resolveBinding` via `getEffectiveActivePreset()` (preserving manual model overrides) so TUI, plain REPL, and CLI stay aligned.
   - Harden CLI contracts: set `process.exitCode = 1` before `--json` returns, emit `{ ok: false, error: { code, message } }` on top-level `--json` errors, add `orc doctor [--json]`, wire interactive TTY `[y/a/n]` approval & non-TTY warnings for `permissionMode='ask'`, remove `abort` alias from `task rm` requiring exact task code + `--yes` in non-TTY, resolve symlinks in CLI entrypoint detection, confirm TUI exit when background tasks are running, and allow cross-task `$task` controls while busy.

## Verification
- Covered by new regression suites `tests/s46-lifecycle-interrupts-remediation.test.ts`, `tests/s47-multiprocess-lease-and-migration.test.ts`, `tests/s48-providers-roles-review-ipc.test.ts`, and `tests/s49-surfaces-parity-and-cli.test.ts`, plus full `pnpm typecheck`, consecutive `pnpm test` runs, `pnpm build`, and local `scripts/install.sh` smoke testing.
