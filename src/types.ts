export type ToolId = 'claude' | 'antigravity' | 'codex';

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelPricing {
  /** USD per 1M input (non-cached) tokens */
  input: number;
  /** USD per 1M output tokens */
  output: number;
  /** USD per 1M cache-read tokens */
  cacheRead: number;
  /** USD per 1M cache-creation/write tokens */
  cacheWrite: number;
}

export interface ModelUsage {
  model: string;
  tokens: TokenCounts;
  totalTokens: number;
  costUsd: number;
  requests: number;
  pricing?: ModelPricing;
}

export interface ToolUsage {
  tool: ToolId;
  displayName: string;
  enabled: boolean;
  available: boolean;
  sessions: number;
  archivedSessions?: number;
  models: Record<string, ModelUsage>;
  totals: TokenCounts;
  totalTokens: number;
  totalCostUsd: number;
  activeTimeMs: number;
  lastUpdatedAt?: string;
}

export interface RepoUsageSummary {
  workspacePaths: string[];
  tools: Record<ToolId, ToolUsage>;
  totalTokens: number;
  totalCostUsd: number;
  activeTimeMs: number;
  updatedAt: number;
}

export interface UsageProvider {
  readonly id: ToolId;
  readonly displayName: string;
  /** Scan/refresh usage for the given workspace root paths */
  getUsage(workspacePaths: string[]): Promise<ToolUsage>;
  /** Return filesystem paths to watch for realtime updates for these workspaces */
  getWatchPaths(workspacePaths: string[]): Promise<string[]>;
  dispose(): void;
}
