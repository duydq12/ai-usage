import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { HistoryLedger, ModelSnapshot } from '../ledger';
import {
  calculateCostUsd,
  computeActiveTimeMs,
  emptyTokenCounts,
  resolveModelPricing,
  sumTokenCounts,
} from '../pricing';
import {
  ModelPricing,
  ModelUsage,
  TokenCounts,
  ToolUsage,
  UsageProvider,
} from '../types';

const execFileAsync = promisify(execFile);

interface StepEntry {
  model: string;
  tokens: TokenCounts;
  timestamp?: string;
}

interface FileCache {
  byteOffset: number;
  mtimeMs: number;
  remainder: string;
  entries: Map<string, StepEntry>;
  timestampsMs: number[];
  lastModel?: string;
  lastTimestamp?: string;
}

interface ConversationRow {
  conversation_id: string;
  workspace_uris: string;
  parent_conversation_id: string;
}

export class AntigravityProvider implements UsageProvider {
  public readonly id = 'antigravity' as const;
  public readonly displayName = 'Antigravity';

  private readonly fileCache = new Map<string, FileCache>();
  private dbCache: { signature: string; rows: ConversationRow[] } | null = null;
  private antigravityDirOverride = '';
  private customPricing: Record<string, Partial<ModelPricing>> = {};
  private idleCapMs = 5 * 60 * 1000;

  public configure(options: {
    antigravityDir?: string;
    customPricing?: Record<string, Partial<ModelPricing>>;
    idleTimeoutMinutes?: number;
  }): void {
    const nextDir = (options.antigravityDir || '').trim();
    if (nextDir !== this.antigravityDirOverride) {
      this.antigravityDirOverride = nextDir;
      this.fileCache.clear();
      this.dbCache = null;
    }
    this.customPricing = options.customPricing ?? {};
    if (typeof options.idleTimeoutMinutes === 'number' && options.idleTimeoutMinutes >= 1) {
      this.idleCapMs = options.idleTimeoutMinutes * 60 * 1000;
    }
  }

  private getBaseDir(): string {
    if (this.antigravityDirOverride) {
      return this.antigravityDirOverride;
    }
    return path.join(os.homedir(), '.gemini', 'antigravity');
  }

  private getDbPath(): string {
    return path.join(this.getBaseDir(), 'conversation_summaries.db');
  }

  private getTranscriptPath(conversationId: string): string {
    return path.join(
      this.getBaseDir(),
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );
  }

  private async getDbSignature(dbPath: string): Promise<string | null> {
    try {
      const st = await fs.promises.stat(dbPath);
      let walMtime = 0;
      let walSize = 0;
      try {
        const walSt = await fs.promises.stat(`${dbPath}-wal`);
        walMtime = walSt.mtimeMs;
        walSize = walSt.size;
      } catch {
        // No WAL file
      }
      return `${st.mtimeMs}:${st.size}:${walMtime}:${walSize}`;
    } catch {
      return null;
    }
  }

  private async loadConversationRows(): Promise<ConversationRow[]> {
    const dbPath = this.getDbPath();
    const signature = await this.getDbSignature(dbPath);
    if (!signature) {
      return [];
    }

    if (this.dbCache && this.dbCache.signature === signature) {
      return this.dbCache.rows;
    }

    const rows = await this.queryConversationDb(dbPath);
    this.dbCache = { signature, rows };
    return rows;
  }

  private async queryConversationDb(dbPath: string): Promise<ConversationRow[]> {
    const sql =
      'SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries;';

    // Prefer sqlite3 CLI, fallback to python3 stdlib sqlite3
    try {
      const { stdout } = await execFileAsync(
        'sqlite3',
        ['-readonly', '-json', dbPath, sql],
        { timeout: 5000, maxBuffer: 10 * 1024 * 1024 }
      );
      const parsed = JSON.parse(stdout || '[]');
      if (Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Fallback to python3
    }

    try {
      const pyScript = `
import json, sqlite3, sys
db_path = sys.argv[1]
conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=3.0)
conn.row_factory = sqlite3.Row
rows = [dict(r) for r in conn.execute("SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries")]
print(json.dumps(rows))
`;
      const { stdout } = await execFileAsync('python3', ['-c', pyScript, dbPath], {
        timeout: 5000,
        maxBuffer: 10 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout || '[]');
      if (Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Neither sqlite3 nor python3 succeeded
    }

    return [];
  }

  private async findMatchingConversationIdsWithWs(
    workspacePaths: string[]
  ): Promise<Array<{ id: string; wsKey: string }>> {
    const rows = await this.loadConversationRows();
    if (rows.length === 0) return [];

    const normalizedWorkspaces = workspacePaths.map((w) => path.resolve(w));
    const matched = new Map<string, string>();

    for (const row of rows) {
      if (!row.workspace_uris) continue;
      let uris: string[];
      try {
        uris = JSON.parse(row.workspace_uris);
      } catch {
        continue;
      }
      if (!Array.isArray(uris)) continue;

      for (const uri of uris) {
        const localPath = uriToLocalPath(uri);
        if (!localPath) continue;
        const resolved = path.resolve(localPath);
        const ws = normalizedWorkspaces.find(
          (w) => resolved === w || resolved.startsWith(w + path.sep)
        );
        if (ws) {
          matched.set(row.conversation_id, ws);
          break;
        }
      }
    }

    // Include child/subagent conversations whose parent is in the workspace
    let added = true;
    while (added) {
      added = false;
      for (const row of rows) {
        if (
          row.parent_conversation_id &&
          !matched.has(row.conversation_id)
        ) {
          const parentWs = matched.get(row.parent_conversation_id);
          if (parentWs) {
            matched.set(row.conversation_id, parentWs);
            added = true;
          }
        }
      }
    }

    return Array.from(matched.entries()).map(([id, wsKey]) => ({ id, wsKey }));
  }

  private async updateFileCache(filePath: string): Promise<FileCache | null> {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      this.fileCache.delete(filePath);
      return null;
    }

    let cache = this.fileCache.get(filePath);
    if (cache && cache.byteOffset === stat.size && cache.mtimeMs === stat.mtimeMs) {
      return cache;
    }

    if (!cache || stat.size < cache.byteOffset) {
      cache = {
        byteOffset: 0,
        mtimeMs: stat.mtimeMs,
        remainder: '',
        entries: new Map(),
        timestampsMs: [],
      };
      this.fileCache.set(filePath, cache);
    }

    if (stat.size > cache.byteOffset) {
      const chunk = await readRange(filePath, cache.byteOffset, stat.size - 1);
      const combined = cache.remainder + chunk;
      const lines = combined.split('\n');
      cache.remainder = lines.pop() ?? '';

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        this.parseLine(line, cache, `${cache.byteOffset}:${i}`);
      }

      cache.byteOffset = stat.size;
      cache.mtimeMs = stat.mtimeMs;
    }

    return cache;
  }

  private parseLine(line: string, cache: FileCache, fallbackId: string): void {
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }

    const hasTokens =
      typeof obj.input_tokens === 'number' ||
      typeof obj.output_tokens === 'number' ||
      typeof obj.cache_read_tokens === 'number';

    if (!hasTokens) {
      return;
    }

    const explicitModel =
      typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined;
    if (explicitModel) {
      cache.lastModel = explicitModel;
    }
    const model = explicitModel ?? cache.lastModel ?? 'unknown';
    const key =
      typeof obj.step_index === 'number' ? String(obj.step_index) : fallbackId;

    const tokens: TokenCounts = {
      input: Number(obj.input_tokens) || 0,
      output: Number(obj.output_tokens) || 0,
      cacheRead: Number(obj.cache_read_tokens) || 0,
      cacheWrite: 0,
    };

    const timestamp = typeof obj.created_at === 'string' ? obj.created_at : undefined;
    if (timestamp) {
      const ms = Date.parse(timestamp);
      if (!Number.isNaN(ms)) {
        cache.timestampsMs.push(ms);
      }
      if (!cache.lastTimestamp || timestamp > cache.lastTimestamp) {
        cache.lastTimestamp = timestamp;
      }
    }

    cache.entries.set(key, { model, tokens, timestamp });
  }

  public async getWatchPaths(workspacePaths: string[]): Promise<string[]> {
    const paths: string[] = [];
    const baseDir = this.getBaseDir();
    if (fs.existsSync(baseDir)) {
      paths.push(baseDir);
    }
    const items = await this.findMatchingConversationIdsWithWs(workspacePaths);
    for (const { id } of items) {
      const transcriptDir = path.dirname(this.getTranscriptPath(id));
      if (fs.existsSync(transcriptDir)) {
        paths.push(transcriptDir);
      }
    }
    return paths;
  }

  public async getUsage(
    workspacePaths: string[],
    ledger?: HistoryLedger
  ): Promise<ToolUsage> {
    const wsKeys = new Set(workspacePaths.map((w) => path.resolve(w)));
    const items = await this.findMatchingConversationIdsWithWs(workspacePaths);
    const models: Record<string, ModelUsage> = {};
    const totals = emptyTokenCounts();
    const liveFilePaths = new Set<string>();
    let sessionsWithUsage = 0;
    let archivedSessions = 0;
    let archivedActiveTimeMs = 0;
    const allTimestamps: number[] = [];
    let lastUpdatedAt: string | undefined;

    for (const { id, wsKey } of items) {
      const transcriptPath = this.getTranscriptPath(id);
      const cache = await this.updateFileCache(transcriptPath);
      if (!cache) continue;
      liveFilePaths.add(transcriptPath);

      if (cache.timestampsMs.length > 0) {
        allTimestamps.push(...cache.timestampsMs);
      }

      const needSnapshot =
        ledger !== undefined &&
        !ledger.isUpToDate(this.id, transcriptPath, cache.byteOffset, cache.mtimeMs);
      const snapModels: Record<string, ModelSnapshot> | undefined = needSnapshot
        ? {}
        : undefined;

      if (cache.entries.size > 0) {
        sessionsWithUsage += 1;
        if (cache.lastTimestamp && (!lastUpdatedAt || cache.lastTimestamp > lastUpdatedAt)) {
          lastUpdatedAt = cache.lastTimestamp;
        }

        for (const entry of cache.entries.values()) {
          let m = models[entry.model];
          if (!m) {
            m = {
              model: entry.model,
              tokens: emptyTokenCounts(),
              totalTokens: 0,
              costUsd: 0,
              requests: 0,
            };
            models[entry.model] = m;
          }

          m.tokens.input += entry.tokens.input;
          m.tokens.output += entry.tokens.output;
          m.tokens.cacheRead += entry.tokens.cacheRead;
          m.tokens.cacheWrite += entry.tokens.cacheWrite;
          m.requests += 1;

          if (snapModels) {
            const s = (snapModels[entry.model] ??= {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              requests: 0,
            });
            s.input += entry.tokens.input;
            s.output += entry.tokens.output;
            s.cacheRead += entry.tokens.cacheRead;
            s.cacheWrite += entry.tokens.cacheWrite;
            s.requests += 1;
          }
        }
      }

      if (ledger && snapModels) {
        ledger.upsert({
          tool: this.id,
          projectKey: wsKey,
          filePath: transcriptPath,
          isTopLevel: true,
          size: cache.byteOffset,
          mtimeMs: cache.mtimeMs,
          models: snapModels,
          activeTimeMs:
            cache.timestampsMs.length > 0
              ? computeActiveTimeMs(cache.timestampsMs, this.idleCapMs)
              : 0,
          lastTimestamp: cache.lastTimestamp,
          deleted: false,
        });
      }
    }

    if (ledger) {
      const archived = ledger.syncAndGetArchived(this.id, wsKeys, liveFilePaths);
      for (const snap of archived) {
        if (Object.keys(snap.models).length > 0) {
          archivedSessions += 1;
          archivedActiveTimeMs += snap.activeTimeMs || 0;
        }
        if (snap.lastTimestamp && (!lastUpdatedAt || snap.lastTimestamp > lastUpdatedAt)) {
          lastUpdatedAt = snap.lastTimestamp;
        }
        for (const [modelName, ms] of Object.entries(snap.models)) {
          let m = models[modelName];
          if (!m) {
            m = {
              model: modelName,
              tokens: emptyTokenCounts(),
              totalTokens: 0,
              costUsd: 0,
              requests: 0,
            };
            models[modelName] = m;
          }
          m.tokens.input += ms.input;
          m.tokens.output += ms.output;
          m.tokens.cacheRead += ms.cacheRead;
          m.tokens.cacheWrite += ms.cacheWrite;
          m.requests += ms.requests;
        }
      }
    }

    let totalCostUsd = 0;
    for (const m of Object.values(models)) {
      m.totalTokens = sumTokenCounts(m.tokens);
      const pricing = resolveModelPricing(m.model, this.customPricing);
      m.costUsd = calculateCostUsd(m.tokens, pricing);
      m.pricing = pricing;

      totals.input += m.tokens.input;
      totals.output += m.tokens.output;
      totals.cacheRead += m.tokens.cacheRead;
      totals.cacheWrite += m.tokens.cacheWrite;
      totalCostUsd += m.costUsd;
    }

    return {
      tool: this.id,
      displayName: this.displayName,
      enabled: true,
      available: fs.existsSync(this.getDbPath()) || archivedSessions > 0,
      sessions: sessionsWithUsage + archivedSessions,
      archivedSessions,
      models,
      totals,
      totalTokens: sumTokenCounts(totals),
      totalCostUsd,
      activeTimeMs:
        computeActiveTimeMs(allTimestamps, this.idleCapMs) + archivedActiveTimeMs,
      lastUpdatedAt,
    };
  }

  public dispose(): void {
    this.fileCache.clear();
    this.dbCache = null;
  }
}

function uriToLocalPath(uri: string): string | null {
  if (!uri) return null;
  if (uri.startsWith('file://')) {
    try {
      return fileURLToPath(uri);
    } catch {
      return decodeURIComponent(uri.replace(/^file:\/\//, ''));
    }
  }
  return uri;
}

function readRange(filePath: string, start: number, end: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}
