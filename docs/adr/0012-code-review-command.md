# ADR 0012: First-Class Read-Only Code Review (`builtin` + ACP Native Review)

- **Date**: 2026-12-25
- **Status**: Accepted

## Context
`orc` previously lacked a dedicated code review workflow covering read-only Git scope detection, repository guideline enforcement, structured `P0–P3` findings reporting, and native ACP review slash commands (`/review`, `/review-branch`, `/review-commit`, `/code-review`). Additionally, `harnix`'s `AcpClient` only consumes `session/update` notifications during active `prompt()` turns, dropping `available_commands_update` emitted right after `session/new`, and `native`/`pi` harnesses in `readonly` mode only receive `read_file` and `list_dir`.

## Decisions
1. **Unified Review Core & Pure Read-Only Git Adapter (`src/domain/review.ts`, `src/adapters/git/git-review-adapter.ts`, `src/app/review-service.ts`)**: Expose `$review` (TUI/REPL) and `orc review` (CLI `--json`) over one `ReviewService` enforcing `permissionMode='readonly'`, strict disambiguation when both uncommitted and branch commits exist (`ask`), lockfile/binary/generated filtering, ref-accurate guideline loading, isolated ephemeral sessions, and optional persistence to `docs/reviews/YYYY-MM-DD/<change-name>/` plus `INDEX.md`. For `native`/`pi` builtin reviews, inject read-only `git_review_diff`, `git_show_file`, and `git_grep` tools via `extraTools` + `toolTierResolver`.
2. **Dual Engine (`builtin` + `acp` Native Protocol Probe) Without Patching `vendor/harnix` (`src/adapters/acp/acp-review.ts`, `src/adapters/harnix/bridge.ts`)**: Cache live `agent.commands_updated` events in `HarnixBridge` and probe initial `available_commands_update` via `harnix`-exported `spawnAcpProcess`/`JsonRpcConn`/`decodeSessionUpdate`, combined with known native adapter mappings (`codex`, `claude-code`) only when live advertisement is empty. Reject `--engine acp` explicitly when the target ACP agent lacks native review support instead of silently downgrading, and preserve unparsed free-form ACP prose verbatim (`structuredParsed: false`) so findings are never misreported as `No findings.`.
3. **Zero-Migration Preferences & Full-Surface Ergonomics**: Persist `{ defaultEngine, saveByDefault }` in SQLite `settings['review_preferences']` (no secrets, no schema migration), and wire chained Scope → Engine `FuzzyPickerModal` flows and autocomplete into Mission Deck TUI.

## Verification
- Covered by `tests/s40-review-command.test.ts` plus full regression (`pnpm typecheck && pnpm test && pnpm build`).
