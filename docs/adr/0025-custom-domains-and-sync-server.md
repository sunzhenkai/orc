# ADR 0025: Custom Multi-Domain Policy Model & Local-First `orc server` Sync Architecture

- **Date**: 2026-12-30
- **Status**: Accepted (Phase 1) · Proposed (Phases 2–3)
- **Scope**: Custom multi-domain lifecycle, per-domain sparse policy overrides (`DomainPolicy`), local/shared domain field decoupling (`local_domain_overrides`), and local-first multi-device sync (`orc server` + `orc sync`).

## Context

`orc` already stores domains in SQLite (`domains` table, schema v19) and exposes basic domain operations (`list`, `use`, `create`, `update`) via [DomainService](../../src/app/domain-service.ts). However, two structural gaps limit real-world multi-environment and multi-device workflows:

1. **Fixed built-in seeds and global-only workflow policies**:
   - [SqliteStore](../../src/adapters/storage/sqlite-store.ts) seeds two hardcoded domains (`personal` and `work`) on empty database initialization, and [LifecycleHookService](../../src/app/lifecycle-hook-service.ts) falls back to `'personal'` when emitting synthetic test events.
   - `Domain` currently stores only `defaultCwd`, `systemPrompt`, `defaultBinding`, `allowedProviders`, and `envPassthrough`. It lacks `show` / `delete` lifecycle operations and has **no per-domain behavioral, delivery, safety, review, or closeout policy fields**—settings such as `deliveryMode`, `permissionMode`, `dangerGuard`, `useWorktree`, `reviewPreferences`, and `postCompletion` exist only as global rows in the `settings` table.
   - Different workspaces (for example, open-source personal projects versus regulated team repositories) require distinct risk tolerances, merge/MR policies (direct local merge vs. mandatory MR + protected default branch), declarative release stages (merge, build, notify, canary, full rollout), and approval gates.

2. **Single-machine SQLite isolation**:
   - All `orc` configuration and session state reside in `<orcHome>/orc.db` (`node:sqlite` + WAL) with capability event logs in `<orcHome>/capability-ledger.db`, while plaintext secrets are already isolated in `<orcHome>/secrets.json` (`0600`) or external credential helpers (ADR 0023)—`providers` rows store only `api_key_env` or `secret_ref`.
   - Operating across multiple workstations currently requires manually recreating domains, providers, presets, role profiles, and knowledge registries on each machine, and leaves historical wrap-up knowledge trapped on a single host.

## Decisions

### 1. Custom Multi-Domain Lifecycle & Default Convergence (Zero-Breaking Upgrade)

- **Single `default` seed for fresh databases**: On an empty `domains` table, `seedDefaults()` creates only one domain (`slug: 'default'`, `name: 'Default'`, `is_active: 1`).
- **Zero-breaking upgrade for existing databases**: Existing non-empty `domains` tables are left completely untouched—legacy `personal`, `work`, or custom domains and all linked sessions, plans, wrap-ups, and handoffs remain intact. Hardcoded `'personal'` fallbacks in application code are replaced with the active domain slug (falling back to `'default'`).
- **Complete domain CRUD with safety guards**:
  - Add domain inspection (`show`) and deletion (`delete <slug> [--reassign-to <slug>] [--force]`).
  - Deleting the last remaining domain or the currently active domain is always blocked (switch active domain first).
  - Deleting a domain with linked `work_sessions` or `sessions` is blocked by default unless the caller explicitly passes `--reassign-to <targetSlug>` (atomically migrating all domain-scoped records to the target domain) or `--force` (explicit cascade delete).

### 2. Sparse Per-Domain Policy Overrides (`DomainPolicy`) & Preset Domain Scoping

Add `domains.policy_json TEXT` in SQLite migration v20. Unset fields inherit global defaults (`ui_preferences`, `role_profiles`, `review_preferences`, `post_completion_config`, `decision_config`, `knowledge_retrieval_config`); configured fields override behavior strictly within that domain (with full backward compatibility for existing v20 `policy_json` rows):

```ts
export type DomainDeliveryMode =
  | 'confirm_all'
  | 'auto_local_confirm_remote'
  | 'auto_all'
  | 'mr_required';

export type DomainMergeStrategy = 'direct_merge' | 'mr_only' | 'squash_mr';

export type DomainDangerGuardMode = 'strict' | 'standard' | 'off';

export interface DomainRoleOverride {
  readonly binding?: AgentBinding;
  readonly fallbacks?: readonly AgentBinding[];
  readonly systemPromptOverride?: string;
}

export interface DomainPolicy {
  /** Delivery, merge, branch protection, and declarative release stages */
  readonly delivery?: {
    readonly mode?: DomainDeliveryMode;
    readonly mergeStrategy?: DomainMergeStrategy;
    readonly protectDefaultBranch?: boolean;
    readonly releaseStages?: readonly string[];
    readonly approvalRequiredStages?: readonly string[];
  };
  /** Permission, safety guardrails, and domain-specific readonly script allowlist */
  readonly safety?: {
    readonly permissionMode?: PermissionMode; // 'readonly' | 'ask' | 'auto'
    readonly dangerGuard?: DomainDangerGuardMode;
    readonly useWorktree?: boolean;
    readonly safeReadonlyScripts?: readonly string[];
  };
  /** Code review preferences and pre-delivery gate */
  readonly review?: {
    readonly requiredBeforeDelivery?: boolean;
    readonly engine?: string;
    readonly saveByDefault?: boolean;
  };
  /** Closeout and tracker update requirements */
  readonly postCompletion?: {
    readonly enabled?: boolean;
    readonly requireTrackerUpdate?: boolean;
  };
  /** Per-domain session & interaction preferences (Main binding/effort, output mode, language, offload thresholds) */
  readonly session?: {
    readonly mainBinding?: AgentBinding;
    readonly mainReasoningEffort?: MainReasoningEffort;
    readonly reasoningEffort?: ReasoningEffort;
    readonly defaultSessionStyle?: SessionStyle;
    readonly outputMode?: OutputMode;
    readonly language?: LanguagePreference;
    readonly injectWorkspaceContext?: boolean;
    readonly mainOffloadMaxReadonlySteps?: number;
    readonly mainOffloadMaxElapsedMs?: number;
  };
  /** Per-domain single-binding role overrides (null-per-roleId clearing in patches; never weakens isReadOnlyRole) */
  readonly roles?: Readonly<Partial<Record<SingleBindingRoleId, DomainRoleOverride>>>;
  /** Per-domain sparse overrides of DecisionConfig (deep-merges scenarios & scenarioTimeouts) */
  readonly decision?: {
    readonly enabled?: boolean;
    readonly mode?: DecisionMode;
    readonly binding?: AgentBinding;
    readonly reasoningEffort?: ReasoningEffort;
    readonly timeoutMs?: number;
    readonly minConfidence?: DecisionConfidence;
    readonly auditEnabled?: boolean;
    readonly scenarios?: Readonly<Partial<Record<DecisionScenario, boolean>>>;
    readonly safeHttpGetHosts?: readonly string[];
    readonly scenarioTimeouts?: Readonly<Partial<Record<DecisionScenario, number>>>;
  };
  /** Per-domain sparse overrides of KnowledgeRetrievalConfig */
  readonly knowledgeRetrieval?: {
    readonly enabled?: boolean;
    readonly timeoutMs?: number;
    readonly maxWrapupHits?: number;
    readonly maxKbHits?: number;
    readonly maxContextChars?: number;
    readonly maxWorkerBriefChars?: number;
    readonly useDecisionQuery?: boolean;
    readonly includeQuickExternalKb?: boolean;
  };
  /** Additional domain-scoped behavioral guidelines injected into prompts */
  readonly guidelines?: string;
}
```

- **AgentPreset Domain Scoping (`agent_presets.domains`)**: Each saved `AgentPreset` accepts an optional `domains?: readonly string[]` allowlist (normalized lowercase unique domain slugs; omitted/empty means available across all domains). `AgentService` enforces domain allowlist checks during preset activation/listing (`isAgentPresetAllowedInDomain` / `filterAgentPresetsForDomain`), and cross-device sync preserves `AgentPreset.domains` alongside all expanded `DomainPolicy` sections while excluding machine-local fields and secrets.
- **Pure domain resolver (`src/domain/domain-policy.ts`)**: Provides strict write validation (`validateDomainPolicy`), resilient read normalization (`normalizeStoredDomainPolicy`), sparse patching (`mergeDomainPolicy`), and effective resolution (`resolveEffectiveDomainPolicy(globalDefaults, domainPolicy)`).
- **Safe defaults for `mr_required`**: When the effective delivery mode resolves to `mr_required` and `mergeStrategy` / `protectDefaultBranch` are not explicitly overridden, `resolveEffectiveDomainPolicy` defaults to `mergeStrategy: 'mr_only'` and `protectDefaultBranch: true`.
- **Runtime enforcement surfaces**:
  1. WorkSession creation and `session_complete` delivery wrap-up gates (blocking automatic local merges into protected default branches under `mr_required` and guiding branch push, MR creation, and `releaseStages` / `approvalRequiredStages` confirmation).
  2. Layer 1/2/3 system prompts, MainSessionRunner/ChatService session preferences (`session.*`), and Sage Context snapshots (including `guidelines` and release workflow directives).
  3. Permission engine defaults (`permissionMode`, `dangerGuard`, `useWorktree`, `safeReadonlyScripts`), `RoleService` role/scenario bindings (`roles.*` + `session.mainBinding`), `DecisionService` (`decision.*` without weakening deterministic `danger_guard` rules), `KnowledgeRetrievalService` (`knowledgeRetrieval.*`), review preferences, and post-completion quick actions.

### 3. Decoupling Shared vs. Machine-Local Domain Fields

To prepare domains for multi-device synchronization without leaking machine-specific filesystem paths or active-tab state:

- **Cross-device shared fields** (stored on `domains`): `slug`, `name`, `description`, `systemPrompt`, `defaultBinding`, `allowedProviders`, `envPassthrough`, `policy`.
- **Machine-local fields** (stored in new SQLite table `local_domain_overrides(domain_slug TEXT PRIMARY KEY, default_cwd TEXT, is_active INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`):
  - `default_cwd`: workspace directory paths differ across machines.
  - `is_active`: each machine maintains its own active domain selection.
- Migration v20 backfills `local_domain_overrides` from existing `domains` rows. Reads `LEFT JOIN local_domain_overrides` (preferring local override columns when present and falling back to `domains` columns for compatibility), while writes keep both `local_domain_overrides` and `domains` synchronized inside transactions.

### 4. Local-First `orc server` & Multi-Device Sync (Phases 2–3)

#### Architectural Principles

1. **Local-first (offline by default)**: Clients always read and write their local `<orcHome>/orc.db`. Network outages or an unreachable sync server never block local chat, orchestration, or CLI execution. Synchronization runs via explicit commands (`orc sync bootstrap|status|pull|push|conflicts`) and optional debounced background sync.
2. **In-repo lightweight server**: Implement `src/server/` inside the `orc` repository using Node.js built-ins (`node:http` and `node:sqlite` in WAL mode, zero external HTTP framework dependencies), launched via `orc serve --host 0.0.0.0 --port 8787 --data-dir ~/.orc-server` with an example container deployment template behind a reverse proxy for TLS termination.
3. **Strict credential exclusion**: Sync payloads carry only `providers.secret_ref` / `api_key_env` and `credential_helpers` definitions. **Plaintext API keys and `<orcHome>/secrets.json` are never transmitted or stored by the server.** Each host resolves secrets independently via its local `secrets.json` or configured external credential helper.
4. **Domain-level sync isolation**: Support configurable `syncScopes` (allowlist/denylist of domain slugs, and per-domain remote routing or local-only opt-out in Phase 3) so sensitive or private work domains never leave an authorized boundary.

#### Data Tier Boundaries

| Tier | Entities | Target Phase | Notes |
| --- | --- | --- | --- |
| **Tier 1 (Core Config)** | `domains` (excluding local `defaultCwd`/`isActive`), `providers` (references only), allowlisted `settings` (`role_profiles`, `agent_presets`, `decision_config`, `review_preferences`, `post_completion_config`, `knowledge_registry`, `external_mcp_servers`, `lifecycle_hooks`, `capability_bindings`, `skill_policies`, `credential_helpers`, non-local `ui_preferences`) | **Phase 2** | Solves cross-device config parity and one-command new-host bootstrap |
| **Tier 2 (Work Continuity)** | `work_sessions`, `session_tasks`, `session_plans`, `session_checkpoints`, `session_handoffs`, `session_wrapups`, `decision_logs` (filtered by domain scope; `messages` opt-in on demand) | **Phase 3** | Enables cross-device task tracking, wrap-up reuse, and session handoff |
| **Tier 3 (Never Synced)** | `secrets.json` plaintext secrets, `local_domain_overrides` (`defaultCwd`/`isActive`), `acp_session_id`, local worktree paths, `runs` / `run_events` telemetry, `capability-ledger.db` | **Never** | Host-bound runtime state or sensitive local credentials |

#### Sync Protocol & Conflict Handling

- **Server storage schema**:
  - `sync_devices(id, name, token_hash, created_at, last_seen_at)`
  - `sync_entities(entity_type, entity_id, domain_slug, version, payload_json, deleted_at, updated_at, updated_by_device_id)`
  - `sync_changelog(seq INTEGER PRIMARY KEY AUTOINCREMENT, entity_type, entity_id, domain_slug, version, op, payload_json, device_id, created_at)`
- **HTTP API (`/api/v1`, Bearer device token)**:
  - `GET /api/v1/healthz` — liveness probe (unauthenticated)
  - `POST /api/v1/devices/register` — register a device using an operator bootstrap token; returns a device-scoped Bearer token (server persists only its SHA-256 hash)
  - `GET /api/v1/sync/changes?since=<seq>&domains=<csv>&limit=<n>` — cursor-based incremental pull
  - `POST /api/v1/sync/push` — idempotent batch push `{ deviceId, changes: [{ entityType, entityId, baseVersion, op, payload }] }` returning `{ accepted, conflicts, latestSeq }`
- **Optimistic concurrency & conflict policies**:
  - Each entity carries a monotonic integer `version`; pushes validate `baseVersion` optimistically and return current remote state for any `conflicts[]`.
  - Support `lww` (remote wins, writing the overwritten local snapshot to `<orcHome>/sync-conflicts/` for recovery) and `manual` (mark conflicted entities for explicit resolution via `orc sync conflicts`).
- **One-command device bootstrap**:
  - `orc sync bootstrap --server https://orc-sync.example.com --token <bootstrap-token> --device <hostname>`
  - Registers the host, saves the device token reference via `SecretStore`, pulls Tier 1 domains/providers/settings, and reports missing machine-local `defaultCwd` bindings or unresolved secret references.

## Implementation Plan

| Phase | Scope | Acceptance Checks |
| --- | --- | --- |
| **Phase 1: Custom Domains & `DomainPolicy`** | Add `src/domain/domain-policy.ts`, SQLite migration v20 (`domains.policy_json`, `local_domain_overrides`, `default`-only empty seed, guarded `deleteDomain`), `DomainService` helpers, runtime/prompt/delivery-gate wiring, CLI/REPL/TUI/MCP `show`/`delete`/`policy` surfaces, and removal of hardcoded `'personal'` fallbacks. | Fresh DB seeds only `default`; legacy v19 DB upgrades losslessly with existing domains & sessions preserved; `mr_required` + `releaseStages` + `safety.permissionMode` take effect in WorkSession prompts and delivery gates; `pnpm typecheck && pnpm test` pass. |
| **Phase 2: `orc server` MVP & Tier 1 Sync** | Add `src/server/` (HTTP API, SHA-256 token auth, SQLite sync tables, changelog, conflict detection), `src/app/sync-service.ts`, `src/adapters/sync/http-sync-client.ts`, `orc serve` and `orc sync {init,bootstrap,status,pull,push,conflicts}`, plus container deployment examples. | Two simulated devices push/pull Tier 1 config through local `orc serve` with deterministic convergence; `secrets.json` and `defaultCwd` never appear in sync payloads; concurrent edits trigger conflict detection and backup. |
| **Phase 3: Tier 2 Continuity & Per-Domain Sync Routing** | Extend syncable entity set to `work_sessions`, `session_tasks`, `session_wrapups`, `session_checkpoints`, and `decision_logs`; support per-domain `syncRemote` routing and local-only opt-out. | Wrap-ups completed on Device A are searchable on Device B after sync; domains marked local-only are excluded from all push payloads. |

## Security & Privacy Boundaries

- Plaintext secrets never cross the sync boundary; devices authenticate with revocable per-device Bearer tokens stored hashed on the server.
- No private hostnames, internal network addresses, CA bundle paths, or external service tokens are embedded in defaults or source code.
- Rollback of Phase 1 is non-destructive: existing domains retain synchronized `default_cwd` and `is_active` columns, and empty `policy_json` falls back transparently to global settings.

## Alternatives Considered

- **Separate sync daemon repository**: Rejected because keeping `src/server/` in-repo allows direct reuse of `DomainPolicy` / settings schemas, shared TypeScript types, and zero-dependency Node.js (`node:http` + `node:sqlite`) packaging under a single `orc` binary.
- **Direct SQLite file replication (Litestream / Syncthing)**: Rejected because it conflates machine-local state (`defaultCwd`, `isActive`, `acp_session_id`, worktree paths, telemetry) with shared config, prevents per-domain sync isolation, and risks corrupting WAL state under concurrent multi-device writes.
- **Global-only policies with manual prompt overrides**: Rejected because copying behavioral rules into `systemPrompt` cannot mechanically enforce `permissionMode`, `useWorktree`, `dangerGuard`, or `mr_required` delivery gates.
