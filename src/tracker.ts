import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AntigravityProvider } from './providers/antigravityProvider';
import { ClaudeProvider } from './providers/claudeProvider';
import { CodexProvider } from './providers/codexProvider';
import { defaultLedgerPath, HistoryLedger } from './ledger';
import { emptyTokenCounts } from './pricing';
import { RustSidecarClient } from './rustClient';
import { ModelPricing, RepoUsageSummary, ToolId, ToolUsage } from './types';

export class UsageTracker implements vscode.Disposable {
  private readonly claude = new ClaudeProvider();
  private readonly antigravity = new AntigravityProvider();
  private readonly codex = new CodexProvider();
  private readonly rustClient = new RustSidecarClient(path.resolve(__dirname, '..'));
  private ledgerPath = defaultLedgerPath();
  private ledger = new HistoryLedger(this.ledgerPath);
  private remotePricing: Record<string, ModelPricing> = {};

  public setRemotePricing(remote: Record<string, ModelPricing>): void {
    this.remotePricing = remote;
    this.applyConfiguration();
  }

  private readonly _onDidUpdate = new vscode.EventEmitter<RepoUsageSummary>();
  public readonly onDidUpdate = this._onDidUpdate.event;

  private watchers: fs.FSWatcher[] = [];
  private watchedPathsKey = '';
  private pollTimer: NodeJS.Timeout | undefined;
  private debounceTimer: NodeJS.Timeout | undefined;
  private refreshInFlight: Promise<RepoUsageSummary> | null = null;
  private lastSummary: RepoUsageSummary | null = null;

  public getLastSummary(): RepoUsageSummary | null {
    return this.lastSummary;
  }

  public applyConfiguration(): void {
    const cfg = vscode.workspace.getConfiguration('aiUsage');
    const customPricing = cfg.get<Record<string, Partial<ModelPricing>>>('modelPricing', {});
    const mergedPricing: Record<string, Partial<ModelPricing>> = {
      ...this.remotePricing,
      ...customPricing,
    };
    const claudeDir = cfg.get<string>('claudeProjectsDir', '');
    const antigravityDir = cfg.get<string>('antigravityDir', '');
    const idleTimeoutMinutes = Math.max(1, cfg.get<number>('idleTimeoutMinutes', 5));

    this.claude.configure({
      projectsDir: claudeDir,
      customPricing: mergedPricing,
      idleTimeoutMinutes,
    });
    this.antigravity.configure({
      antigravityDir,
      customPricing: mergedPricing,
      idleTimeoutMinutes,
    });

    this.restartPollTimer();
  }

  private getWorkspacePaths(): string[] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders.map((f) => f.uri.fsPath);
  }

  private getEnabledTools(): Record<ToolId, boolean> {
    const cfg = vscode.workspace.getConfiguration('aiUsage');
    const enabled = cfg.get<Partial<Record<ToolId, boolean>>>('enabledTools', {});
    return {
      claude: enabled.claude !== false,
      antigravity: enabled.antigravity !== false,
      codex: enabled.codex === true,
    };
  }

  public async refresh(): Promise<RepoUsageSummary> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    this.refreshInFlight = this.doRefresh().finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  private async doRefresh(): Promise<RepoUsageSummary> {
    const workspacePaths = this.getWorkspacePaths();
    const enabled = this.getEnabledTools();
    const cfg = vscode.workspace.getConfiguration('aiUsage');
    const customPricing = cfg.get<Record<string, Partial<ModelPricing>>>('modelPricing', {});
    const mergedPricing: Record<string, Partial<ModelPricing>> = {
      ...this.remotePricing,
      ...customPricing,
    };
    const claudeDir = cfg.get<string>('claudeProjectsDir', '');
    const antigravityDir = cfg.get<string>('antigravityDir', '');
    const historyFile = (cfg.get<string>('historyFile', '') || '').trim() || defaultLedgerPath();
    if (historyFile !== this.ledgerPath) {
      this.ledgerPath = historyFile;
      this.ledger = new HistoryLedger(this.ledgerPath);
    }
    const idleTimeoutMinutes = Math.max(1, cfg.get<number>('idleTimeoutMinutes', 5));

    if (this.rustClient.isAvailable()) {
      try {
        const rustSummary = await this.rustClient.query({
          workspaces: workspacePaths,
          claudeDir,
          antigravityDir,
          historyFile,
          enableClaude: enabled.claude,
          enableAntigravity: enabled.antigravity,
          enableCodex: enabled.codex,
          idleTimeoutMinutes,
          pricing: mergedPricing,
        });
        this.lastSummary = rustSummary;
        this.onDidUpdateEmitterFire(rustSummary);
        await this.syncWatchersFromList(rustSummary.watchPaths ?? []);
        return rustSummary;
      } catch {
        // Fallback to TypeScript providers if Rust sidecar fails
      }
    }

    const [claudeUsage, agUsage, codexUsage] = await Promise.all([
      enabled.claude
        ? this.claude.getUsage(workspacePaths, this.ledger)
        : disabledTool('claude', 'Claude Code'),
      enabled.antigravity
        ? this.antigravity.getUsage(workspacePaths, this.ledger)
        : disabledTool('antigravity', 'Antigravity'),
      enabled.codex
        ? this.codex.getUsage()
        : disabledTool('codex', 'Codex'),
    ]);
    this.ledger.saveIfDirty();

    const tools: Record<ToolId, ToolUsage> = {
      claude: claudeUsage,
      antigravity: agUsage,
      codex: codexUsage,
    };

    let totalTokens = 0;
    let totalCostUsd = 0;
    let activeTimeMs = 0;
    for (const tool of Object.values(tools)) {
      if (tool.enabled) {
        totalTokens += tool.totalTokens;
        totalCostUsd += tool.totalCostUsd;
        activeTimeMs += tool.activeTimeMs;
      }
    }

    const summary: RepoUsageSummary = {
      workspacePaths,
      tools,
      totalTokens,
      totalCostUsd,
      activeTimeMs,
      updatedAt: Date.now(),
    };

    this.lastSummary = summary;
    this.onDidUpdateEmitterFire(summary);
    await this.syncWatchers(workspacePaths, enabled);
    return summary;
  }

  private onDidUpdateEmitterFire(summary: RepoUsageSummary): void {
    this._onDidUpdate.fire(summary);
  }

  private async syncWatchers(
    workspacePaths: string[],
    enabled: Record<ToolId, boolean>
  ): Promise<void> {
    const paths: string[] = [];
    if (enabled.claude) {
      paths.push(...(await this.claude.getWatchPaths(workspacePaths)));
    }
    if (enabled.antigravity) {
      paths.push(...(await this.antigravity.getWatchPaths(workspacePaths)));
    }
    await this.syncWatchersFromList(paths);
  }

  private async syncWatchersFromList(paths: string[]): Promise<void> {
    const unique = Array.from(new Set(paths)).sort();
    const key = unique.join('|');
    if (key === this.watchedPathsKey) {
      return;
    }

    this.clearWatchers();
    this.watchedPathsKey = key;

    for (const target of unique) {
      try {
        const watcher = fs.watch(target, { persistent: false }, () => {
          this.scheduleDebouncedRefresh();
        });
        watcher.on('error', () => {
          // Ignore transient watcher errors
        });
        this.watchers.push(watcher);
      } catch {
        // Ignore non-watchable paths
      }
    }
  }

  private scheduleDebouncedRefresh(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.refresh();
    }, 400);
  }

  private restartPollTimer(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
    }
    const cfg = vscode.workspace.getConfiguration('aiUsage');
    const interval = Math.max(1000, cfg.get<number>('refreshIntervalMs', 5000));
    this.pollTimer = setInterval(() => {
      void this.refresh();
    }, interval);
  }

  private clearWatchers(): void {
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    this.watchers = [];
    this.watchedPathsKey = '';
  }

  public dispose(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.clearWatchers();
    this.rustClient.dispose();
    this.claude.dispose();
    this.antigravity.dispose();
    this.codex.dispose();
    this._onDidUpdate.dispose();
  }
}

function disabledTool(tool: ToolId, displayName: string): ToolUsage {
  return {
    tool,
    displayName,
    enabled: false,
    available: false,
    sessions: 0,
    models: {},
    totals: emptyTokenCounts(),
    totalTokens: 0,
    totalCostUsd: 0,
    activeTimeMs: 0,
  };
}
