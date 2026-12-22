# Changelog

## 0.1.5

- Added persistent **History Ledger** (`~/.local/share/ai-usage/history.json`, configurable via `aiUsage.historyFile`) to preserve all-time tokens, cost, active time, and session counts even after Claude Code or Antigravity cleans up/deletes old session logs.
- Displayed archived session count in the Detail Panel badge and Status Bar tooltip when archived sessions exist.

## 0.1.4

- Added VS Code Marketplace link and badge to `README.md`.
- Filtered out zero-token `<synthetic>` Claude entries.
- Inherited active conversation model for Antigravity `CHECKPOINT` steps missing `model`.

## 0.1.3

- Added **Active Time** tracking per repository and per tool (idle-gap capped, configurable via `aiUsage.idleTimeoutMinutes`).

## 0.1.2

- Fixed VSIX packaging in release workflow (`--packagePath` and `.vscodeignore`).

## 0.1.1

- Updated extension icon to a clean, minimalist usage meter design.

## 0.1.0

- Initial release of **AI Usage Tracker**.
- Realtime Status Bar indicator (`tokens` + estimated `USD cost`) scoped to the active repository.
- Support for **Claude Code** (`~/.claude/projects`) and **Antigravity** (`~/.gemini/antigravity`), plus extensible **Codex** placeholder.
- High-speed **Rust sidecar (`ai-usage-core`)** with parallel parsing, incremental byte-offset caching, and native SQLite WAL support (with TypeScript fallback).
- Interactive **AI Usage Breakdown** Webview panel with per-tool and per-model breakdown, per-1M token rates, and **Sync Pricing** from remote catalog.
