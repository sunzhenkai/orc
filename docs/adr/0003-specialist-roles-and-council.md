# ADR 0003: Six-Role Specialist Pantheon, Parallel Multi-Model Council & Background Delegations

- **Date**: 2026-12-17
- **Status**: Accepted

## Context
`orc` previously offered a standalone `Orchestrator` mode and per-subtask `AgentBinding`, but users had no way to bind persistent `harness + model` profiles to distinct engineering responsibilities (reconnaissance, strategic advisory, UI/UX polish, bounded coding, and multi-model consensus) or invoke `@council` / background specialists directly without going through full 4-section task ceremonies.

## Decisions
1. **Six Built-in Roles (`Orchestrator`, `Explorer`, `Oracle`, `Council`, `Designer`, `Fixer`) Persisted in SQLite**: Store single-role `AgentBinding` profiles and `Council` (`master` + named `presets` of `CouncilSeat[]`) in `settings['role_profiles']` alongside a forward-compatible SQLite v3 migration (`subtasks.role_id` nullable column and `role_delegations` table). Unconfigured roles inherit domain/global defaults seamlessly, and `Orchestrator` mode resolves the `orchestrator` role binding automatically.
2. **Hard Read-Only Permission Caps & Split Orchestrator Tools**: Enforce `readonly` at runtime for `explorer`, `oracle`, and `council` even when global permission mode is `auto` (disabling write/exec local tools for `native`/`pi` and setting `acpReadonlyOnly: true` for ACP). In `orchestrator-plugin`, separate read-only specialist tools (`orch_list_roles`, `orch_consult_role`, `orch_convene_council`, `orch_check_delegations` at tier `readonly`) from write-capable delegation (`orch_delegate_role` at tier `side_effect`) to stay strictly aligned with ADR 0002's 4-tier permission model.
3. **Concurrent Council Execution with Per-ACP Semaphore & Resilient Degradation**: Query all enabled seats in parallel via `Promise.allSettled`, guard shared ACP agents with a per-`acpAgentId` semaphore honoring `harnix`'s `maxConcurrentSessions` (default 4), and always close ephemeral ACP sessions in `finally`. Partial seat failures still flow to the Master with transparent failure notes; Master failures degrade gracefully to raw seat outputs instead of losing completed work. Zero configured seats fail fast with actionable configuration hints rather than silently spending quota on unconfigured agents.
4. **Coexistent `@role` / `@council` Invocations & Unified Workers Visibility**: Trigger all built-in roles including `@council[:preset]` only at line start (start of trimmed input) across Chat and Orchestrator modes so mid-sentence discussions, quoted text, or pasted conversation history mentioning `@council` are never hijacked (inline mentions only highlight in the composer and never invoke Council), exclude the 6 role names from `@path` file resolution while merging `@role` + `@path` autocomplete, and surface both role-tagged subtasks and background/council delegations in **Board → `3.Workers`**.

## Verification
- Covered by `tests/s14-roles-council.test.ts` and `tests/s15-orchestrator-delegation-ui.test.ts`, full `pnpm typecheck && pnpm build && pnpm test`, plus compiled `dist/cli/bin.js` CLI/TUI end-to-end verification.
