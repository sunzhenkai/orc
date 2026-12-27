# ADR 0001: CLI-First Architecture, `harnix` Runtime & Built-in `node:sqlite`

- **Date**: 2026-12-17
- **Status**: Accepted

## Context
`orc` needs to provide a zero-friction, open-source, chat-native multi-domain task orchestration workbench that drives heterogeneous mature coding agents per subtask without reinventing an underlying LLM/ACP runtime.

## Decisions
1. **CLI-First with Decoupled Core**: Ship a streaming native Node REPL + scriptable Commander CLI (`--json`) over a UI-agnostic `domain/` + `app/` + `adapters/` core, preserving terminal scrollback/copying/automation while allowing future TUI or Web shells with zero core rewrite.
2. **`harnix` via Self-Contained Vendor Tarballs**: Delegate all `native` / `pi` / `acp` execution, local ACP discovery, model switching, and pooling to `harnix` vendored under `vendor/harnix/*.tgz` with `overrides` so fresh GitHub clones install cleanly without registry publication.
3. **Node 22.13+ Built-in `node:sqlite`**: Persist domains, providers, sessions, tasks, plans, subtasks, and run logs in SQLite via `node:sqlite` (`DatabaseSync`), eliminating cross-platform native C++ addon compilation failures. The module landed in 22.5 behind `--experimental-sqlite` and became available without that flag in 22.13.
