# ADR 0021: Knowledge Base Abstraction Layer & Optional Post-Completion Workflows

- **Status**: Accepted
- **Date**: 2026-12-27

## Context

`orc` already persists local `SessionWrapupRecord` summaries in SQLite (`session_wrapups`) and surfaces them in Sage context briefs. However, three practical gaps remained once a `WorkSession` reaches `done`:

1. **No optional post-completion shortcuts or commands**: completed handoffs in Session Inbox (`Ctrl+N`) and `$do` only exposed `ack`, `archive`, and `open`, with no structured on-demand way to run a closeout audit, distill reusable knowledge, or run a compound friction retrospective.
2. **No backend-agnostic knowledge base layer**: integrating external knowledge bases such as [LLMWiki](https://github.com/solo-kingdom/llmwiki) or local Markdown wikis required ad-hoc scripts outside `orc` rather than a unified, pluggable adapter interface.
3. **Open-source vs. private configuration boundary**: `orc` is an open-source repository and must never embed private hostnames, internal CA certificate paths, private workspace conventions, credentials, or personal ecosystem tools in source code, prompts, or defaults.

## Decision

### 1. Knowledge Base Abstraction Layer (`KnowledgeAdapter` + `KnowledgeService` + `knowledge` Plugin)

- Define a backend-agnostic `KnowledgeAdapter` contract (`src/domain/knowledge.ts`) covering `healthCheck`, `listSpaces`, `search`, `read`, and `write` (`create` | `append` | `patch` | `ingest`) with explicit `KnowledgeCapabilities`.
- Ship two built-in adapters with zero additional npm dependencies:
  - **`llmwiki`** (`src/adapters/knowledge/llmwiki-adapter.ts`): connects to any user-configured LLMWiki `/api/v1/*` server using Node's native `http`/`https`, supporting multi-space discovery/routing, `hybrid`/`keyword`/`semantic` search, optimistic-locked `PATCH /content`, text ingest jobs, and custom root CA PEM bundles merged with `tls.rootCertificates` (never disabling TLS verification).
  - **`local-markdown`** (`src/adapters/knowledge/local-markdown-adapter.ts`): reads, searches, and writes local Markdown directories with strict root containment (path-traversal protection).
- Register adapters through `KnowledgeService` (`src/app/knowledge-service.ts`), storing all source configs in user-local `~/.orc/orc.db` and credentials exclusively via `SecretStore` (`apiKeyEnv`, local `0600` `~/.orc/secrets.json`, or external refs such as `senv:env:<group>/<key>`).
- Expose backend-agnostic internal MCP tools via `src/plugins/knowledge-plugin.ts` (`kb_list_sources`, `kb_search`, `kb_read`, `kb_write`), manage sources via `$kb` / `orc kb`, and inject active domain sources into Sage context briefs.

### 2. Optional Post-Completion Workflows (`$wrap [check|memory|better]`)

- Implement three optional, 2-round (read-only audit/distillation/diagnosis first → user confirmation → execution) workflows in `src/domain/post-completion.ts` and `src/app/post-completion-service.ts`, unified under the single top-level `$wrap` command:
  - **`$wrap` / `$wrap check`** (`w:收尾核验`): completion & verification freshness check, Git/worktree delivery audit, workspace hygiene, open follow-up routing, and explicit closeout verdict.
  - **`$wrap memory`** (`s:沉淀知识`): full-session distillation of pitfalls, practices, decisions, and stale-knowledge corrections, requiring `kb_search` deduplication before persisting to `session_record_wrapup` and `kb_write`.
  - **`$wrap better`** (`b:复盘提效`): 4-dimension friction diagnosis and L1–L6 leverage-ladder improvement proposals with next-time verification signals.
- Surface `w`, `s`, `b` as optional quick actions on `done` handoffs in `Ctrl+N` Session Inbox and `$do` (keeping `m:标已读` as the default recommended action, toggleable via `$wrap quick on|off`), without auto-triggering LLM calls on session completion.

### 3. Open-Source & Private Isolation Guardrails

- Zero private URLs, CA paths, spaces, or private skills are hardcoded in `orc`.
- Users may bind per-domain visibility and space isolation (`domains`, `domainSpaces`, `visibility: private | shared | public`) and optional local skill/instruction hooks (`$wrap hook <action> --skill ... --extra ...`) strictly inside local `~/.orc/orc.db`.
- `preflightKnowledgeWrite` runs before every adapter write to block unredacted secrets (API keys, tokens, private keys, credential-bearing URLs) and require explicit `allowPublicWrite: true` for `visibility: 'public'` sources.

## Consequences

- Adding future knowledge backends (Obsidian, Notion, Outline, Confluence, custom HTTP) only requires implementing `KnowledgeAdapter` and registering it in `KnowledgeService`.
- Existing `done` flows stay non-intrusive: pressing Enter in Inbox still defaults to `标已读`, while power users can trigger `$wrap`, `$wrap memory`, or `$wrap better` in one keystroke (`w`/`s`/`b`) or command.
