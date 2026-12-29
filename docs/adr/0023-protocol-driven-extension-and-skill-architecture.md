# ADR 0023: Protocol-Driven Extension Microkernel & Progressive Skill Architecture

- **Date**: 2026-12-29
- **Status**: Proposed (extends ADR 0002, ADR 0021 & ADR 0022)

## Context

`orc` currently exposes internal capabilities through `AgentPluginRegistry` (`src/plugins/registry.ts`), statically wiring four built-in plugins (`orc-control`, `knowledge`, `session-tasks`, `work-sessions`) inside `OrcApp` (`src/app/orc-app.ts`). While this design works well for core orchestration primitives (ADR 0002) and the knowledge base abstraction layer (ADR 0021), four structural gaps block safe integration with external tools, secret vaults, knowledge backends, and notification endpoints:

1. **Static inline plugin registration**: Adding any external tool, secret backend, knowledge driver, or notification target requires modifying `orc` source code and rebuilding the CLI. There is no declarative, user-configured extension surface in `~/.orc/orc.db`.
2. **Cross-harness (`native` / `pi` / ACP) tool & permission fracture**: `native` and `pi` harnesses consume `RegisteredPluginTool[]` directly via `HarnixBridge` (`src/adapters/harnix/bridge.ts`), whereas ACP harnesses access `orc` tools through `OrcIpcServer` (`src/adapters/ipc/orc-ipc-server.ts`) and the loopback stdio bridge `orc mcp-bridge` (`src/adapters/ipc/mcp-bridge.ts`). Forwarding external `mcpServers` directly to ACP agents would bypass ADR 0022's unified policy kernel (`createPermissionPolicyHandler`, `dangerGuard`, `SessionApprovalStore`, `MainReadonlyGuard` in `src/domain/permission-policy.ts`) while leaving `native` and `pi` harnesses completely unable to use those tools.
3. **Open-source vs. private isolation boundary (ADR 0021)**: `orc` is an open-source repository (`github.com/sunzhenkai/orc`) and must never embed private product integrations, internal hostnames, CA bundle paths, or credentials in source code or defaults. Users nevertheless operate heterogeneous personal and team services—Streamable HTTP MCP services, local stdio MCP servers, webhook push endpoints, and external secret managers—that need first-class, isolated local integration.
4. **Polyglot ecosystem & synchronous hot-path coupling**: Real-world external tools are written in Go, TypeScript, Python, and Rust and already speak standard protocols (MCP over `stdio` or Streamable HTTP, CLI exec, HTTP JSON). Meanwhile, `FileSecretStore` (`src/adapters/secrets/secret-store.ts`) currently invokes `SenvProviderLoader.resolveCredentialSync` (`src/adapters/senv/senv-provider-loader.ts`) via blocking `execFileSync` on runtime hot paths. When an external secret vault is locked or slow, synchronous subprocess execution stalls the Node.js event loop and defeats `KnowledgeRetrievalService.runExternalKbSearch` (`src/app/knowledge-retrieval-service.ts`) `Promise.race` timeout guards.

## Decisions

### 1. Two-Layer Extension Architecture (Protocol Microkernel + Progressive Skill Layer)

`orc` adopts a **two-layer, zero-dynamic-runtime-JS extension architecture**: a **Protocol Microkernel** providing four orthogonal, declarative primitives for deterministic runtime integration, paired with a **Progressive Skill Layer** that governs prompt instructions and on-demand MCP tool activation without inflating baseline context.

#### Layer 1 — Protocol Microkernel (4 Orthogonal Primitives, Zero Dynamic Runtime JS)

1. **Built-in MCP Client Proxy (`src/adapters/mcp/` + `src/plugins/external-mcp-plugin.ts`)**:
   - Implement a built-in MCP client manager supporting both **`stdio`** and **Streamable HTTP** transports (with custom Root CA PEM merging against `tls.rootCertificates` and `SecretStore`-backed auth header injection).
   - Adapt allowlisted external MCP tools into standard `RegisteredPluginTool` entries (`src/plugins/types.ts`) inside `AgentPluginRegistry` (`src/plugins/registry.ts`), using deterministic server-namespaced identifiers (e.g., `ext_<serverId>__<toolName>`).
   - Because all proxied tools live inside `AgentPluginRegistry`, `native`, `pi`, and ACP harnesses share **one identical exposure path** (`HarnixBridge` for `native`/`pi`; `OrcIpcServer` + `orc mcp-bridge` for ACP) and **one identical ADR 0022 permission pipeline** (`PluginToolTier`, `dangerGuard`, `SessionApprovalStore`, `MainReadonlyGuard`, and paired redacted `permission.requested` / `permission.resolved` audit logs).
   - Manage upstream MCP sessions in a single `OrcApp`-owned lazy pool that maintains an in-memory tool catalog snapshot, ensuring `AgentPluginRegistry.resolve(ctx)` remains strictly synchronous.

2. **Async Generic Exec Credential Helper (`src/adapters/secrets/secret-store.ts`)**:
   - Extend `SecretStore` with an asynchronous resolution API (`resolveSecretAsync` / `resolveProviderApiKeyAsync`) and a user-configured `scheme -> exec` helper registry stored in `~/.orc/orc.db` (e.g., `vault:...`, `op:...`, or custom CLI helpers invoked via `execFile` with explicit argv templates and zero shell interpolation).
   - Replace blocking `execFileSync` calls on runtime hot paths (`HarnixBridge.resolveCredentials`, `KnowledgeService.buildRuntimeContext`, MCP proxy auth headers, and lifecycle hook headers) so `KnowledgeRetrievalService`'s `Promise.race` deadline and TUI rendering can never be stalled by a locked or unreachable vault.
   - Add bounded in-memory positive TTL caching paired with a **15-second negative circuit-breaker cache** so consecutive lookups against a locked vault fail fast without spawning repeated subprocesses.
   - Preserve lossless compatibility for existing `senv:` references (`senv:text:<group>/<key>`, `senv:env:<group>/<key>`, from open-source [`senv`](https://github.com/solo-kingdom/senv)) via a built-in default `senv` scheme resolver.

3. **Declarative Lifecycle Hooks (`src/app/lifecycle-hook-service.ts`)**:
   - Introduce a zero-LLM-token, asynchronous notification dispatcher wired to `WorkSessionRunner` (`src/app/work-session-runner.ts`), `SessionHandoffService` (`src/app/session-handoff-service.ts`), and interactive approval waits (`ChatService` / `OrcIpcServer` / TUI / REPL).
   - Support four core lifecycle events:
     - `handoff.created`: emitted when `SessionHandoffService` persists a new handoff.
     - `session.finished`: emitted when `WorkSessionRunner` completes, fails, or cancels a `WorkSession`.
     - `session.waiting`: emitted when a `WorkSession` transitions to awaiting user input or plan confirmation.
     - `permission.waiting`: emitted when an interactive approval prompt is surfaced to the user.
   - Support two declarative transports: **Webhook** (`http`/`https` JSON `POST`) and **Exec** (spawned executable receiving redacted JSON payload on `stdin` without a shell).
   - Enforce strict timeout isolation (bounded per-hook timeout and concurrency cap so hook errors never block or fail agent runs), custom Root CA PEM merging (`tls.rootCertificates`, never disabling TLS verification), and `SecretStore` auth header injection (enabling least-privilege, push-only tokens).

4. **Open `KnowledgeProviderKind` (`src/domain/knowledge.ts`, `src/app/knowledge-service.ts`)**:
   - Widen `KnowledgeProviderKind` from the closed union `'llmwiki' | 'local-markdown'` to an open string type (`BuiltinKnowledgeProviderKind | (string & {})`) while keeping `KNOWLEDGE_PROVIDER_KINDS` for built-in defaults.
   - Retain the built-in open-source `local-markdown` (`src/adapters/knowledge/local-markdown-adapter.ts`) and `llmwiki` (`src/adapters/knowledge/llmwiki-adapter.ts`) adapters intact—preserving 0-LLM preflight retrieval (`KnowledgeRetrievalService`), custom Root CA PEM merging, optimistic-locked `PATCH /content`, multi-space routing, and `preflightKnowledgeWrite` secret/public-write guardrails.
   - Preserve unrecognized `kind` entries **losslessly** during `KnowledgeService` read/write cycles (`normalizeStoredSource` / `saveRegistryConfig`) so unavailable or future adapters are never silently dropped when editing unrelated sources, surfacing a clear diagnostic state instead.
   - Add protocol-driven `KnowledgeAdapter` implementations—**`mcp-kb`** (delegating search/read/write to a configured MCP server via `McpClientManager`) and **`http-kb`** (declarative JSON/HTTP endpoints)—both routed through `preflightKnowledgeWrite` before any write.

#### Layer 2 — Progressive Skill Layer (`src/adapters/workspace/workspace-inspector.ts`, `src/app/workspace-service.ts`)

- Introduce user-global skill activation policies stored exclusively in `~/.orc/orc.db`:
  - **`loadMode: 'on-demand' | 'eager'`**: skills default to `on-demand` (listed in the `<available_skills>` index and expanded only on explicit `/skill-name` invocation). Explicitly configured `eager` skills are injected automatically at turn start under a strict bounded byte budget (enforced alongside `MAX_SKILL_FILE_BYTES` / `MAX_SKILL_TOTAL_BYTES` in `src/adapters/workspace/workspace-inspector.ts`) while preserving `NATIVE_SKILLS_ACP_AGENTS` deduplication (`src/app/workspace-service.ts`) so ACP agents with native skill discovery do not pay duplicate prompt overhead.
  - **`domains` & `modes` scoping**: restrict both `eager` prompt injection and profile activation to matching domain slugs and `AgentMode` (`'main' | 'work_session' | 'task_worker'`).
  - **Skill-driven MCP Profile activation**: allow a global skill policy to bind a skill to a curated external MCP tool profile (`mcpProfile`, referencing a named allowlisted tool subset from one or more configured MCP servers). Bound external MCP tools remain **unloaded (0 tools exposed, 0 schema tokens consumed)** until the skill is activated—either eagerly via a matching global policy or on-demand when the user invokes `/skill-name` in `ChatService` (`src/app/chat-service.ts`).

### 2. Mandatory Security & Engineering Invariants (Top 5 Hard Constraints)

All Phase 1 implementations must enforce the following five non-negotiable invariants:

1. **Deny-by-Default Tool Allowlist, Hard Session Cap (`<= 24`), & High-Sensitivity Read Denylist**:
   - External MCP servers expose **0 tools by default**. Every exposed tool must be explicitly allowlisted (by exact name or curated profile) in user-global `~/.orc/orc.db`.
   - Total active external MCP tools injected into any single session are hard-capped at **`<= 24`** across all servers and active profiles to bound prompt token cost and prevent tool-selection degradation against large upstream servers.
   - Maintain a built-in high-sensitivity read-tool denylist (blocking raw secret/credential/vault dump or unredacted secret-retrieval tool patterns by default) so external MCP servers—especially ones whose tools omit MCP `ToolAnnotations` (e.g., `senv`'s MCP surface)—cannot silently expose secret-exfiltration primitives under `readonly`.

2. **Fail-Closed Tier Mapping & Non-Cacheable Destructive Guardrails**:
   - Upstream MCP `ToolAnnotations` are treated as untrusted hints, never authority:
     - Only tools with explicit `readOnlyHint: true` **and** `destructiveHint !== true` **and** permitted by local server policy / not matching the sensitive read denylist may map to `PluginToolTier = 'readonly'`.
     - Any tool lacking `readOnlyHint: true` defaults **fail-closed** to `side_effect`.
     - Any tool marked `destructiveHint: true` (or flagged by local server policy, deterministic danger matchers, or grey-zone `DecisionService.decideDangerGuard`) **must** pass through `dangerGuard`, require per-call confirmation, and **never** enter `SessionApprovalStore`.
   - `SessionApprovalStore` caches `ask`-mode approvals for external MCP tools under server-isolated keys **`mcp:<serverId>:<tier>`** (scoped as `${workSessionId ?? sessionId ?? 'global'}:mcp:<serverId>:<tier>`). Approving one external server never grants implicit approval to another external server or to internal `orc_control` tools.
   - External `side_effect` tools remain fully governed by `MainReadonlyGuard` (triggering atomic worktree offload on Main) and `WorkSession` read-only phase gates.

3. **Global vs. Workspace Trust-Boundary Hard Isolation & Strict Transport Security**:
   - All privileged configuration—external MCP `command`/`args`/env, `url`, `secretRef`, `caCertPath`/`caCertEnv`, credential helper binaries, lifecycle hook URLs/commands, tool allowlists, and `eager` skill auto-elevation or MCP profile bindings—resides **exclusively in user-global `~/.orc/orc.db`** (with local secrets in `0600` `~/.orc/secrets.json`).
   - Workspace-local `.orc/` files are treated as untrusted repository input: they may only reference pre-registered global profile/skill IDs within workspace scope and can never declare executable commands, inject `secretRef`s, downgrade tool tiers, or auto-promote `eager` skills.
   - All outbound HTTPS transports (Streamable HTTP MCP, `http-kb`, webhooks) enforce `rejectUnauthorized: true`, merge optional user-configured PEM files with `tls.rootCertificates`, and **prohibit forwarding `Authorization` or secret headers across cross-origin HTTP redirects** (preferring explicit redirect rejection or header stripping on origin change).

4. **Non-Blocking Async Hot Paths, 15s Negative Circuit Breaker, & Synchronous Registry Snapshots**:
   - Runtime credential resolution and MCP transport I/O (`initialize`, `tools/list`, `tools/call`) are strictly asynchronous; no `execFileSync` on hot paths.
   - External credential helpers use bounded positive TTL caching plus a **15-second negative circuit-breaker cache** per `secretRef` to prevent lock-induced subprocess storms and preserve `KnowledgeRetrievalService`'s `Promise.race` timeouts.
   - `OrcApp` owns a single lazy `McpClientManager` pool (connecting servers only when an active profile/allowlist requires them, evicting idle clients, and tearing down cleanly in `OrcApp.close()`).
   - `AgentPluginRegistry.resolve(ctx)` (`src/plugins/registry.ts`) remains **strictly synchronous**, reading solely from an in-memory snapshot of discovered MCP tool descriptors—never performing network or subprocess I/O inside `resolve(ctx)` or `OrcIpcServer` `/tools` listing.

5. **Lossless Backward Compatibility for Existing `orc.db` State**:
   - Existing `senv:` secret refs (`senv:text:<group>/<key>`, `senv:env:<group>/<key>`), `senv-*` provider records (`src/app/agent-service.ts`), and `llmwiki` / `local-markdown` entries in `knowledge_registry` continue functioning with zero manual migration.
   - Unrecognized `KnowledgeProviderKind` records in `knowledge_registry` are preserved verbatim across read-modify-write operations.
   - All new state uses additive `SqliteStore` `settings` keys (`getSetting` / `setSetting` in `src/adapters/storage/sqlite-store.ts`), avoiding destructive schema migrations.

## Alternatives Considered

- **Route A — Direct ACP `mcpServers` Passthrough**: Rejected. Passing external MCP servers directly to ACP harnesses bypasses `AgentPluginRegistry`, `OrcIpcServer`, `createPermissionPolicyHandler`, `dangerGuard`, `SessionApprovalStore`, and `MainReadonlyGuard`; provides zero support for `native` and `pi` harnesses; dumps uncurated upstream schemas into context; and cannot enforce `mcp:<serverId>:<tier>` isolation or sensitive read denylists.
- **Route B — Full In-Process Dynamic ESM Plugin SDK (`import()`)**: Rejected. Loading untrusted or third-party JavaScript into `orc`'s main Node.js process allows plugins to bypass MCP-layer secret restrictions (e.g., invoking secret CLI binaries or reading process state directly), risks crashing the TUI/orchestrator on unhandled exceptions or native module ABI drift, creates cross-machine dependency management overhead, and forces Go/Python tools to maintain JS wrappers.
- **Route D — Out-of-Process Custom JSON-RPC Plugin Protocol**: Rejected. Reinvents MCP framing, schema discovery, and cancellation semantics; forces every external integration to build and cross-compile an `orc`-specific shim binary; and sacrifices compatibility with the existing MCP server ecosystem.
- **Route E — Minimal In-Process ESM Hooks + MCP Proxy**: Rejected for Phase 1. Reintroduces Route B's in-process trust, crash-isolation, and dependency-drift liabilities for marginal benefit over declarative Lifecycle Hooks + MCP Proxy + Progressive Skills. **Re-evaluation threshold**: revisit only if `orc` grows a broad third-party community ecosystem requiring stateful in-process UI renderers or custom orchestration loops that cannot be expressed through MCP, Exec/Webhook hooks, or Skills—and only behind an explicit opt-in isolated worker/sandbox boundary.

## Phase 1 Implementation Checklist & Verification Plan

Phase 1 is partitioned into five independently mergeable milestones (**M1–M5**). Each milestone preserves backward compatibility and must pass `pnpm typecheck && pnpm test && pnpm build` before merge.

### M1: Async Credential Resolution & Generic Exec Credential Helper

- **Modify**:
  - `src/adapters/secrets/secret-store.ts` (add `resolveSecretAsync` / `resolveProviderApiKeyAsync`, generic `scheme -> exec` dispatcher, positive TTL cache + 15s negative circuit-breaker cache, built-in `senv:` scheme compatibility)
  - `src/adapters/senv/senv-provider-loader.ts` (add `resolveCredentialAsync` backed by `runner.runAsync`; keep `resolveCredentialSync` only as deprecated non-hot-path fallback)
  - `src/adapters/harnix/bridge.ts` (switch `resolveCredentials` to async resolution)
  - `src/domain/knowledge.ts` (allow async `KnowledgeAdapterRuntimeContext.resolveSecret`)
  - `src/app/knowledge-service.ts` & `src/adapters/knowledge/llmwiki-adapter.ts` (await async secret resolution so `KnowledgeRetrievalService` `Promise.race` is never blocked)
  - `src/app/orc-app.ts` & `src/cli/bin.ts` (wire `SqliteStore`-backed helper config and CLI management)
- **New**:
  - `src/domain/credential-helper.ts` (helper config schema, validation, argv placeholder expansion without shell)
  - `tests/s167-m1-async-credential-helper.test.ts`
- **SQLite Setting & CLI Entry**:
  - Setting key: `credential_helpers` (global `~/.orc/orc.db`)
  - CLI: `orc secret helper list|add|remove|test`
- **Verification**:
  - Locked/hanging helper subprocess never blocks Node event loop; `KnowledgeRetrievalService` timeout guard fires within configured `timeoutMs`.
  - 15s negative circuit-breaker cache suppresses repeat helper spawns on failure; positive TTL cache serves warm lookups without subprocess calls.
  - Existing `senv:env:...` and `senv:text:...` refs resolve losslessly via the default `senv` helper.

### M2: Open `KnowledgeProviderKind` & Lossless Config Preservation (+ Protocol KB Adapters)

- **Modify**:
  - `src/domain/knowledge.ts` (widen `KnowledgeProviderKind` to open string, add `BuiltinKnowledgeProviderKind`, preserve `preflightKnowledgeWrite` and optional adapter config bag)
  - `src/app/knowledge-service.ts` (preserve unknown `kind` records losslessly in `normalizeStoredSource` / `saveRegistryConfig`; return clear diagnostic status in `healthCheck` & `getSanitizedConfigSnapshot`)
  - `src/plugins/knowledge-plugin.ts`, `src/cli/kb-wrap-commands.ts`, `src/cli/bin.ts` (expose non-builtin kinds cleanly in `$kb` / `orc kb` without breaking existing `llmwiki` / `local-markdown` UX)
- **New**:
  - `src/adapters/knowledge/http-kb-adapter.ts` (declarative REST/JSON KB adapter with custom Root CA PEM merging, `rejectUnauthorized: true`, and cross-origin redirect auth stripping)
  - `src/adapters/knowledge/mcp-kb-adapter.ts` (delegates `KnowledgeAdapter` operations to a configured MCP server; wired to `McpClientManager` in M3)
  - `tests/s167-m2-open-knowledge-kind.test.ts`
- **SQLite Setting & CLI Entry**:
  - Setting key: `knowledge_registry` (existing key, additive lossless format)
  - CLI / Slash: `orc kb add|list|check`, `$kb add|list|check`
- **Verification**:
  - Adding/updating/removing a known source preserves pre-existing unknown `kind` entries verbatim in `knowledge_registry`.
  - `llmwiki` and `local-markdown` regression suites pass unchanged; `http-kb` enforces `preflightKnowledgeWrite`, custom CA merging, and redirect header stripping.

### M3: Built-in MCP Client Proxy & ADR 0022 Policy Enforcement

- **Modify**:
  - `src/plugins/types.ts` (optional `externalServerId`, `approvalKind`, and `annotations` metadata on `RegisteredPluginTool`)
  - `src/plugins/registry.ts` (propagate external tool metadata while keeping `resolve(ctx)` strictly synchronous)
  - `src/domain/permission-policy.ts` (support server-isolated approval keys `mcp:<serverId>:<tier>`, fail-closed external tool tier resolution, and non-cacheable `destructiveHint` routing through `dangerGuard`)
  - `src/adapters/ipc/orc-ipc-server.ts` & `src/adapters/harnix/bridge.ts` (pass external tool metadata into `createPermissionPolicyHandler` / `evaluateIpcPluginPermission`)
  - `src/app/orc-app.ts` & `src/app/chat-service.ts` (own single lazy `McpClientManager`, register `createExternalMcpPlugin(this)`, pre-warm active server snapshots asynchronously before `plugins.resolve`, and close pool in `OrcApp.close()`)
  - `src/cli/bin.ts`, `src/cli/tui/commands.ts`, `src/cli/command-parity.ts` (add management subcommands)
- **New**:
  - `src/domain/external-mcp.ts` (server/profile config schema, deny-by-default allowlist, `<= 24` cap enforcement, sensitive read denylist, fail-closed tier mapper)
  - `src/adapters/mcp/stdio-transport.ts` & `src/adapters/mcp/http-transport.ts` (MCP `stdio` & Streamable HTTP clients with custom CA PEM merging and cross-origin redirect auth stripping)
  - `src/adapters/mcp/mcp-client-manager.ts` (single `OrcApp` lazy connection pool, in-memory tool catalog snapshot, idle eviction, `closeAll()`)
  - `src/plugins/external-mcp-plugin.ts` (`AgentPlugin` exposing allowlisted external tools synchronously from cached snapshots)
  - `tests/s167-m3-external-mcp-proxy.test.ts`
- **SQLite Setting & CLI Entry**:
  - Setting key: `external_mcp_servers` (global-only `~/.orc/orc.db`)
  - CLI / Slash: `orc mcp list|add|remove|probe|tools|profile`, `$setting mcp`
- **Verification**:
  - End-to-end tests with mock `stdio` and Streamable HTTP MCP servers verify identical tool exposure across `native`, `pi`, and ACP (`OrcIpcServer` + `orc mcp-bridge`).
  - Unallowlisted server exposes 0 tools; total exposed external tools never exceed 24; sensitive read denylist blocks credential-export tools even when `readOnlyHint: true`.
  - Unannotated tools default to `side_effect`; `destructiveHint: true` triggers `dangerGuard` and is rejected by `SessionApprovalStore.grant()`; approving `mcp:serverA:side_effect` does not approve `mcp:serverB:side_effect` or `orc_control`.
  - `MainReadonlyGuard` offloads Main session on external `side_effect` calls; `AgentPluginRegistry.resolve(ctx)` executes with zero async I/O.

### M4: Declarative Lifecycle Hooks

- **Modify**:
  - `src/app/orc-app.ts` (instantiate `LifecycleHookService`, subscribe to `WorkSessionRunner` & `SessionHandoffService`, close in `OrcApp.close()`)
  - `src/app/work-session-runner.ts` (emit explicit `waiting` transition signal if not already covered by `updated` events)
  - `src/app/session-handoff-service.ts`, `src/app/chat-service.ts`, `src/adapters/ipc/orc-ipc-server.ts`, `src/cli/tui/app.ts`, `src/cli/repl.ts` (emit `permission.waiting` notification when entering interactive approval wait)
  - `src/cli/bin.ts` (CLI management & dry-run testing)
- **New**:
  - `src/domain/lifecycle-hooks.ts` (hook schema, event enum, payload redaction, URL/redirect validation)
  - `src/app/lifecycle-hook-service.ts` (0-LLM async Webhook & Exec dispatcher with timeout isolation, bounded concurrency, custom Root CA PEM merging, and `SecretStore` header injection)
  - `tests/s167-m4-lifecycle-hooks.test.ts`
- **SQLite Setting & CLI Entry**:
  - Setting key: `lifecycle_hooks` (global-only `~/.orc/orc.db`)
  - CLI / Slash: `orc hook list|add|remove|enable|disable|test`, `$setting hook`
- **Verification**:
  - All 4 events (`handoff.created`, `session.finished`, `session.waiting`, `permission.waiting`) dispatch with 0 LLM tokens and redacted payloads.
  - Hung/failing webhook or exec hooks are isolated by per-hook timeouts and never throw into or delay `WorkSessionRunner`, `SessionHandoffService`, or permission resolution.
  - HTTPS webhooks honor custom Root CA PEM bundles with `rejectUnauthorized: true` and strip auth headers on cross-origin redirects.

### M5: Progressive Skill Activation Policies & Skill-Driven MCP Profile Linkage

- **Modify**:
  - `src/adapters/workspace/workspace-inspector.ts` (support bounded `eager` skill content loading alongside `MAX_SKILL_FILE_BYTES` / `MAX_SKILL_TOTAL_BYTES` and `formatAvailableSkillsPrompt`)
  - `src/app/workspace-service.ts` (apply global `skill_policies` filtering by `domains` and `modes`, preserve `NATIVE_SKILLS_ACP_AGENTS` deduplication, return active `eager` skills and bound MCP profile IDs in `RuntimeWorkspaceContext`)
  - `src/plugins/types.ts` (add optional `activeMcpProfiles?: readonly string[]` to `AgentPluginContext`)
  - `src/plugins/external-mcp-plugin.ts` & `src/app/chat-service.ts` (activate bound MCP profiles when a skill loads eagerly or via on-demand `/skill-name` expansion, pre-warming cached snapshots before `plugins.resolve`)
  - `src/app/orc-app.ts` & `src/cli/bin.ts` (wire `SqliteStore`-backed skill policies and CLI commands)
- **New**:
  - `src/domain/skill-policy.ts` (policy schema, `loadMode: 'on-demand' | 'eager'`, `domains`/`modes` matching, `mcpProfile` binding, trust-boundary validation)
  - `tests/s167-m5-skill-policy-mcp-profile.test.ts`
- **SQLite Setting & CLI Entry**:
  - Setting key: `skill_policies` (global-only `~/.orc/orc.db`)
  - CLI / Slash: `orc skill policy list|set|remove`, `$setting skill`
- **Verification**:
  - A skill bound to an MCP profile with `loadMode: 'on-demand'` exposes **0** profile tools until `/skill-name` is invoked, then activates only that profile's allowlisted tools (subject to the `<= 24` cap).
  - An `eager` skill loads only in matching `domains` and `modes`, respects byte budgets, and does not duplicate global skill indexes for `NATIVE_SKILLS_ACP_AGENTS`.
  - Workspace-local `.orc/` files cannot inject `eager` auto-promotion or define new privileged MCP servers.

### Phase 1 Non-Goals (Deferred to Phase 2 Cleanup)

The following cleanups are explicitly out of scope for Phase 1 to keep delivery focused and low-risk:

1. **Generalizing `senv` provider import (`src/adapters/senv/senv-provider-loader.ts`)**: Keep existing `senv` model/provider sync commands unchanged in Phase 1; extracting a multi-backend provider importer interface is deferred to Phase 2.
2. **Moving CLI-specific policy tables out of core domain (`src/domain/readonly-shell.ts`, `src/domain/danger-fastpath.ts`)**: Keep existing deterministic read-only shell and fast-path rule tables intact in Phase 1; migrating tool-specific subcommand rules into user-local policy overlays is deferred to Phase 2.
3. **Consolidating `herdr-reporter` (`src/adapters/herdr/herdr-reporter.ts`)**: Retain the dedicated local-socket reporter (with its debounce and `resume_argv` semantics) in Phase 1; evaluating convergence onto `LifecycleHookService` is deferred to Phase 2.

## Consequences

- `orc` gains a complete, protocol-first extension surface (MCP Proxy, Async Exec Credential Helpers, Declarative Lifecycle Hooks, Open `KnowledgeProviderKind`, and Skill-driven MCP Profiles) without executing arbitrary external JavaScript inside the host process.
- All three harness families (`native`, `pi`, ACP) share one tool catalog, one ADR 0022 permission engine, and one redacted audit trail.
- Context window overhead stays bounded by default (`0` unloaded tools for inactive skill profiles, `<= 24` hard cap for active external tools, `on-demand` default skill loading), while zero private endpoints or credentials ever enter the open-source codebase.
