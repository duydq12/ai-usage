import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { emptyTokenCounts } from '../pricing';
import { ToolUsage, UsageProvider } from '../types';

/**
 * Placeholder provider for OpenAI Codex CLI (~/.codex/sessions).
 * Ready to be implemented when Codex session logs are needed.
 */
export class CodexProvider implements UsageProvider {
  public readonly id = 'codex' as const;
  public readonly displayName = 'Codex';

  public async getWatchPaths(): Promise<string[]> {
    return [];
  }

  public async getUsage(): Promise<ToolUsage> {
    const codexDir = path.join(os.homedir(), '.codex', 'sessions');
    return {
      tool: this.id,
      displayName: this.displayName,
      enabled: false,
      available: fs.existsSync(codexDir),
      sessions: 0,
      models: {},
      totals: emptyTokenCounts(),
      totalTokens: 0,
      totalCostUsd: 0,
      activeTimeMs: 0,
    };
  }

  public dispose(): void {
    // No-op
  }
}
