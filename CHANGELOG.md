# Changelog

All notable changes to `orc` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Settings **About** tab (`6` / `$setting about`) displaying orc version, runtime/install metadata, and Release Notes in both TUI (with scrolling and `r` refresh) and Plain REPL.
- `CHANGELOG.md` and `src/app/about-service.ts` with fallback to recent `git log` entries when `CHANGELOG.md` is unavailable.

## [0.1.0] - 2026-12-31

### Added
- Three-layer orchestration architecture (`Main` → `WorkSession` → `SessionTask`) backed by `node:sqlite` (WAL) with multi-domain `DomainPolicy` isolation and on-demand Git worktree management (`.worktrees/`).
- Multi-engine agent runtime powered by `harnix` (`native`, `pi`, and `acp`) with eight specialist roles, ordered primary/fallback bindings with session-sticky failover, `@council` multi-seat inquiry, and saved agent presets.
- Mission Deck terminal TUI built on `@mariozechner/pi-tui`, including the right Sessions sidebar, 3-tab Mission Board (`Sessions`, `Tasks`, `Archive`), Session Inbox (`Ctrl+N`) with recommended quick actions, disposition history (`Ctrl+Y`), tabbed Usage overlay (`$usage`), and fixed-size tabbed Settings modal (`$setting`).
- Converged `$setting` hub with bilingual `en-US` / `zh-CN` UI, top-level `$role` / `$preset` commands, external MCP proxy/profiles, declarative lifecycle hooks, skill activation policies, pluggable knowledge bases (`$kb`), and `orc sync`.
- Security and reliability controls: `DangerGuard`, unified permission policy engine, IPC grey-zone guard, async secret store, structured `orc-review-result` parsing, persistent `SessionHandoff` summaries, atomic dynamic DAG mutation, verification gates, and runtime error logging (`runtime-errors.jsonl`).
- Post-completion wrap workflow (`$wrap`), `orc update` self-update support, and Plain REPL / `--json` CLI interfaces.

### Changed
- Streamlined handoff distillation and inbox presentation to prefer structured summaries and quick actions over free-text regex parsing.
- Improved settings Overview layout with grouped sections, soft wrapping, hanging indents, and semantic styling.
- Deduplicated internal bindings, failover logic, tokenizers, and CLI helpers while pruning unused i18n keys.

### Fixed
- Hardened review verdict/finding parsing, verification evidence checks, delivery scope isolation, and asynchronous quick-action enrichment.
- Added help-flag support across slash commands, isolated `orc_exec_command` notices, and improved inbox disposition feedback.
