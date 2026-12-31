# ADR 0026: Ten-Role Unified Base, Scenario Mappings & Legacy Migration Contract

- **Date**: 2026-12-31
- **Status**: Accepted
- **Scope**: Built-in role registry (`src/domain/roles.ts`), scenario mapping model (`src/domain/scenarios.ts`), `RoleService` / `DecisionService` convergence, 6 runtime call sites, CLI/TUI parity, and backward-compatible lazy migration.

## Context

After ADR 0003 and subsequent expansions (`reviewer`, `helper`), `orc` maintained 8 built-in roles in `settings['role_profiles']`. However, several LLM call sites still bypassed `RoleService` with isolated configuration keys or direct `getActiveProvider()` lookups:

1. **Main session** (`MainSessionRunner`) read `settings['ui_preferences'].mainBinding` and `mainReasoningEffort`.
2. **Decision Engine (7 scenarios)** (`DecisionService`) read `settings['decision_config'].binding` and `reasoningEffort`.
3. **User message summarizer** (`UserMessageSummarizer`) read `getActiveProvider()`, falling back to `ui_preferences.mainBinding`.
4. **Diagnostics self-evolution** (`DiagnosticsService.exploreSelfEvolution`) bypassed `RoleService` and resolved directly from `AgentService`.
5. **Bypass branches** in `SessionHandoffService` and `TaskHealthObserver` read `getActiveProvider()` directly when `DecisionService` was not supplied.
6. **Review execution** (`ReviewService.resolveTargetExecution`) checked only `roles.reviewer` directly rather than a scenario mapping.

Users therefore lacked a single source of truth for inspecting or overriding which role powers each LLM workload, and lightweight background tasks could not share fallback chains (`fallbacks[]`) uniformly.

## Decisions

### 1. Expand Built-in Roles from 8 to 10 (Without Polluting Layer 3 Specialists)

- **`ROLE_IDS` (10)**: add `main` (Layer 1 front-desk conversation, `workspace`, `defaultReasoningEffort: 'medium'`) and `decider` (lightweight read-only engine for routing, distillation, summarization, and default diagnostics, `readonly`, `defaultReasoningEffort: 'low'`).
- **`SINGLE_BINDING_ROLE_IDS` (9)**: includes `main` and `decider`, excludes multi-seat `council`.
- **`SPECIALIST_ROLE_IDS` (6)**: strictly unchanged (`explorer`, `oracle`, `reviewer`, `designer`, `fixer`, `helper`) so Layer 3 task dispatch and MCP tool surfaces remain unpolluted.
- **`READONLY_ROLE_IDS`**: includes `decider`, `explorer`, `oracle`, `reviewer`, and `council`.

### 2. Declarative Scenario-to-Role Mapping Table (`src/domain/scenarios.ts`)

Add `RoleProfilesConfig.scenarioRoles?: Readonly<Partial<Record<LlmScenarioId, SingleBindingRoleId>>>` covering 14 built-in LLM scenarios (compile-time asserted to include every `DecisionScenario`):

| Scenario ID | Default Role | Read-only Required | Override Allowed |
| --- | --- | --- | --- |
| `main_chat` | `@main` | No | Yes |
| `work_session` | `@orchestrator` | No | Yes |
| `work_session_quick` | `@helper` | No | Yes |
| `main_route` | `@decider` | Yes | Yes |
| `main_offload` | `@decider` | Yes | Yes |
| `handoff_distill` | `@decider` | Yes | Yes |
| `task_health` | `@decider` | Yes | Yes |
| `danger_guard` | `@decider` | Yes | Yes |
| `session_title` | `@decider` | Yes | Yes |
| `knowledge_query` | `@decider` | Yes | Yes |
| `user_message_summary` | `@decider` | Yes | Yes |
| `diagnostics_analyze` | `@decider` | Yes | Yes (e.g. `@oracle`) |
| `review` | `@reviewer` | Yes | Yes |
| `council` | `@council` | Yes | No (locked multi-seat) |

### 3. Read-Only Guardrails & Non-Overridable `council`

- `validateScenarioRoleOverride()` rejects:
  - Any override on scenarios with `allowOverride: false` (`council`).
  - Any attempt to assign `council` as a single-binding override for another scenario.
  - Non-readonly roles on scenarios with `readonlyRequired: true`.
- `RoleService.resolveScenarioExecution()` inspects the raw persisted `role_profiles.scenarioRoles[scenario]` value directly (before normalization strips invalid entries), so corrupted or invalid overrides deterministically downgrade to `defaultRole` and emit a structured warning via `onWarning` and `result.warning`.
- `readonlyRequired` scenarios force `callerPermissionMode: 'readonly'` regardless of caller settings.

### 4. Backward-Compatible Lazy Migration & Rollback Contract

- **SSOT**: `settings['role_profiles']` is the single source of truth for role bindings (`roles.main`, `roles.decider`, ...) and scenario overrides (`scenarioRoles`).
- **Lazy migration on read**: When `RoleService.getConfig()` reads `role_profiles`:
  - If `roles.main.binding` is absent and `settings['ui_preferences'].mainBinding` exists, it migrates it in memory (attaching `mainReasoningEffort` when not `'inherit'`).
  - If `roles.decider.binding` is absent and `settings['decision_config'].binding` exists, it migrates it in memory (attaching `reasoningEffort`).
- **Legacy keys preserved for rollback**: Reading via `RoleService.getConfig()` never deletes `ui_preferences.mainBinding` or `decision_config.binding`.
- **Bidirectional write sync**:
  - `OrcApp.updateUiPreferences()` syncs `mainBinding` / `mainReasoningEffort` updates into `roles.main` (preserving `fallbacks[]` and `systemPromptOverride`).
  - `DecisionService.updateConfig()` syncs `binding` / `reasoningEffort` updates into `roles.decider` (without touching `roles.decider` when only cycling `mode`).
  - `decision_config` retains policy fields (`enabled`, `mode`, `timeoutMs`, `minConfidence`, `auditEnabled`, `scenarios`, `safeHttpGetHosts`, `scenarioTimeouts`) and `mode='inherit'` semantics for un-overridden scenarios.

### 5. Call-Site Convergence & Management Surface Parity

- `DecisionService`, `MainSessionRunner`, `UserMessageSummarizer`, `DiagnosticsService`, `SessionHandoffService` (bypass branch), `TaskHealthObserver` (bypass branch), `ReviewService`, and `ChatService` (Layer 2 `work_session` / `work_session_quick` preserving `roleFailoverState` sticky switching) all resolve through `RoleService` scenario APIs, wired in `OrcApp`.
- CLI (`orc role list|show|scenarios|scenario set|scenario reset`, `orc main`, `orc decision`), REPL (`$role scenarios|scenario`), and TUI (`Settings → Agents → Roles & Council / Scenario Mappings` and `Role Studio`) expose all 10 roles and 14 scenario mappings with consistent read/write views.

## Verification

- `pnpm typecheck` passes with exit code 0 across all domain, app, CLI, and TUI changes.
- Covered by existing role/decision/handoff/summarizer/diagnostics/review suites (`s14`, `s48`, `s58`, `s140`, `s154`, `s172`, `s198`, `s206`, `s364`, `s27`, `s29`, `s31`, `s40`, `s53`, `s56`, `s61`, `s376`) and Phase 5 dedicated unit/regression tests.
