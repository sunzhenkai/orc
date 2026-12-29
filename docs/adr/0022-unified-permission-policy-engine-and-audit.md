# ADR 0022: Unified Permission Policy Engine, Shared Approval Cache & Redacted Audit Persistence

- **Date**: 2026-12-29
- **Status**: Accepted (refines ADR 0013, ADR 0015 & ADR 0017)

## Context
Following the Phase 1–2 permission hardening (`tests/s129-permission-model-hardening.test.ts`), four structural gaps remained across `orc`'s two permission enforcement channels:
1. **Dual-track policy drift**: `src/adapters/harnix/bridge.ts` (`buildPermissionHandler`) and `src/adapters/ipc/orc-ipc-server.ts` (`OrcIpcServer.checkPermission`) each maintained independent gate sequences (`MainReadonlyGuard`, `readonly`, `phaseGate`, `dangerGuard`, `auto`/`ask`), causing repeated divergence when adding or tightening rules.
2. **Split `ask` approval cache semantics**: `bridge.ts` kept `allowedKinds` in a per-execution closure (reset every turn), whereas `OrcIpcServer` kept `sessionAllowedTiers` across turns in process memory, with inconsistent kind keys (`orc_control` vs `side_effect`).
3. **Missing IPC grey-zone auditing**: `OrcIpcServer.checkPermission` ran only deterministic `assessDangerousAction` and did not wire `DecisionService.decideDangerGuard` tighten-only grey-zone auditing (unlike `ChatService`).
4. **Incomplete audit trail**: `ChatService` persisted `permission.resolved` to `run_events` without persisting `permission.requested`, leaving post-mortem inspection (`$issue`/`$logs`) unable to see which tool or command triggered a denial.

## Decisions
1. **Single Pure Policy Kernel (`src/domain/permission-policy.ts`)**:
   - Extract `createPermissionPolicyHandler`, `evaluateIpcPluginPermission`, `resolveEffectivePluginToolRequest`, and `SessionApprovalStore` into a zero-I/O domain module.
   - Both `bridge.ts` (`buildPermissionHandler`) and `OrcIpcServer` (`checkPermission`) delegate to `createPermissionPolicyHandler`, preserving monotonic strictest-wins layering (`readonly` → `MainReadonlyGuard` → `phaseGate` with `agentMode === 'main'` `MAIN_ALLOWED_CONTROL_PLUGINS` passthrough → `isOrchestrationOnly` → `dangerGuard` → `auto`/`ask`) and existing public signatures / IPC error messages.
   - Preserve `permissionMode` as authoritative over `acp.defaults.readonlyOnly` (commit `47c61e0`) and keep `s11` `tracking` plugin classification unchanged.
2. **Bounded Shared `SessionApprovalStore` (`OrcApp.permissionApprovals`)**:
   - Scope keys as `${workSessionId ?? sessionId ?? 'global'}:${kind}` (unifying internal `side_effect` plugins under `'orc_control'` across both `bridge` and IPC) with a hard capacity cap (`MAX_SESSION_APPROVAL_ENTRIES = 1024`, FIFO eviction).
   - Enforce defense-in-depth: dangerous kinds (`danger:*`) are downgraded from `allow_kind` to `allow_once` in `promptDangerousAction` and rejected inside `SessionApprovalStore.grant()`.
   - Wire `OrcApp.permissionApprovals` into `ChatService`, `DelegationService`, and `OrcIpcServer` across `cli/tui/app.ts`, `cli/repl.ts`, and `cli/bin.ts`; clear on permission-mode changes and WorkSession cancel/finish/archive/delete (even when `ipcServer` is inactive). Standalone `buildPermissionHandler()` calls without `approvalStore` create an isolated local store for backward compatibility.
3. **IPC Grey-Zone Auditing (`createIpcGreyZoneDangerAssessor`)**:
   - Wire `DecisionService.decideDangerGuard` into `OrcIpcServer` across TUI, REPL, and CLI via `src/adapters/ipc/ipc-scope-policy.ts`, forwarding per-request `AbortSignal` so client disconnects cancel pending grey-zone checks. Routine IPC calls short-circuit in 0ms on `DecisionService`'s `fastPath`; deterministic danger rules always execute first and cannot be downgraded.
4. **Redacted Paired Audit Persistence (`buildRedactedPermissionRequestedPayload`)**:
   - Persist `permission.requested` alongside `permission.resolved` in `run_events` (zero SQLite schema changes), strictly excluding raw `request.input` values and storing only `requestId`, `toolName`, `toolKind`, redacted/clipped summaries (`≤160` chars), top-level `inputKeys` (`≤16`), and `optionKinds` (`≤8`).
   - Add dedicated `permission.requested` and `permission.resolved` branches to `IssueLogService.summarizeRunEventPayload` so `$issue` and `$logs` display readable paired audit summaries.

## Alternatives Considered
- **Keep dual tracks and patch locally**: Rejected because two parallel gate implementations were the direct root cause of prior bypasses and drift; consolidating into `src/domain/permission-policy.ts` removes ~690 lines of duplicated logic while guaranteeing single-point policy updates.

## Verification
- Covered by `tests/s130-permission-policy-engine.test.ts` (5 test groups covering `SessionApprovalStore` bounds/isolation, bridge↔IPC parity & cross-turn/cross-channel cache sharing, `dangerGuard` non-caching, IPC grey-zone auditing/fault isolation/abort, redacted paired `run_events` persistence, and `IssueLogService` summaries) plus full `pnpm typecheck && pnpm test && pnpm build` (97/97 files, 507/507 tests passing with non-git `TMPDIR`).
