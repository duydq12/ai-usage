# AI Usage Repo Tracker

[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/duydq12.ai-usage-repo-tracker?label=VS%20Code%20Marketplace&logo=visual-studio-code)](https://marketplace.visualstudio.com/items?itemName=duydq12.ai-usage-repo-tracker)

Realtime VS Code extension that tracks **AI token consumption, estimated USD cost, and active time** per repository across AI coding tools: **Claude Code**, **Antigravity**, and **Codex** (upcoming).

**Install from VS Code Marketplace**: [AI Usage Repo Tracker](https://marketplace.visualstudio.com/items?itemName=duydq12.ai-usage-repo-tracker)

## Features

- **Realtime Status Bar**: Displays total tokens and estimated cost (`$(pulse) 2.52M tok · $1.12`) for the currently open repository, with a hover tooltip summarizing tools and top models.
- **Detailed Breakdown Panel**: Click the status bar item to open **AI Usage Breakdown**:
  - Per-tool and per-model breakdown (`Requests`, `Input`, `Output`, `Cache Read`, `Cache Write`, `Total`, `Cost`).
  - Per-1M token rate column (`Rate ($/1M: In / Out / CR / CW)`) with `Custom` / `Remote` / `Fallback` badges.
  - Collapsible **Model Pricing Reference** sorted by vendor with newest models first.
- **Auto-Sync Model Pricing**: Periodically syncs pricing for Anthropic (Claude), Google (Gemini), and OpenAI (Codex/GPT) models from a remote JSON catalog (`aiUsage.pricingSourceUrl`), with local caching and one-click **Sync Pricing**.
- **Rust Core Sidecar (`ai-usage-core`)**: Parallel JSONL parsing (`rayon`), incremental byte-offset tailing, and read-only SQLite WAL support (`rusqlite`) for sub-millisecond warm updates—even on 400MB+ session logs.

## Extension Settings

- `aiUsage.enabledTools`: Enable/disable `claude`, `antigravity`, and `codex`.
- `aiUsage.refreshIntervalMs`: Fallback polling interval in milliseconds (default `5000`).
- `aiUsage.statusBarAlignment`: `"left"` or `"right"` (default `"right"`).
- `aiUsage.showCost`: Show estimated USD cost in the status bar (default `true`).
- `aiUsage.modelPricing`: Custom pricing overrides per 1M tokens (`{ input, output, cacheRead, cacheWrite }`).
- `aiUsage.autoSyncPricing`: Automatically sync remote model pricing (default `true`).
- `aiUsage.pricingSourceUrl`: Remote pricing JSON URL (defaults to LiteLLM's catalog).
- `aiUsage.pricingSyncIntervalHours`: Cache TTL in hours (default `24`).

## Building from Source

```bash
npm install
npm run build:rust   # builds bin/ai-usage-core
npm run build        # bundles dist/extension.js
npm test             # runs unit tests
```
