import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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

interface RequestEntry {
  model: string;
  tokens: TokenCounts;
  timestamp?: string;
}

interface FileCache {
  byteOffset: number;
  mtimeMs: number;
  remainder: string;
  entries: Map<string, RequestEntry>;
  timestampsMs: number[];
  lastTimestamp?: string;
}

export class ClaudeProvider implements UsageProvider {
  public readonly id = 'claude' as const;
  public readonly displayName = 'Claude Code';

  private readonly fileCache = new Map<string, FileCache>();
  private projectsDirOverride = '';
  private customPricing: Record<string, Partial<ModelPricing>> = {};
  private idleCapMs = 5 * 60 * 1000;

  public configure(options: {
    projectsDir?: string;
    customPricing?: Record<string, Partial<ModelPricing>>;
    idleTimeoutMinutes?: number;
  }): void {
    const nextDir = (options.projectsDir || '').trim();
    if (nextDir !== this.projectsDirOverride) {
      this.projectsDirOverride = nextDir;
      this.fileCache.clear();
    }
    this.customPricing = options.customPricing ?? {};
    if (typeof options.idleTimeoutMinutes === 'number' && options.idleTimeoutMinutes >= 1) {
      this.idleCapMs = options.idleTimeoutMinutes * 60 * 1000;
    }
  }

  private getProjectsDir(): string {
    if (this.projectsDirOverride) {
      return this.projectsDirOverride;
    }
    return path.join(os.homedir(), '.claude', 'projects');
  }

  private getCandidateProjectKeys(workspacePaths: string[]): Set<string> {
    const keys = new Set<string>();
    for (const ws of workspacePaths) {
      const normalized = path.resolve(ws);
      keys.add(normalized.replace(/[^a-zA-Z0-9-]/g, '-'));
      keys.add(normalized.replace(/\//g, '-'));
    }
    return keys;
  }

  private async findMatchingProjectDirs(
    workspacePaths: string[]
  ): Promise<Array<{ key: string; dir: string }>> {
    const projectsDir = this.getProjectsDir();
    if (!fs.existsSync(projectsDir)) {
      return [];
    }

    const candidates = new Map<string, string>();
    for (const enc of this.getCandidateProjectKeys(workspacePaths)) {
      const full = path.join(projectsDir, enc);
      if (fs.existsSync(full)) {
        candidates.set(enc, full);
      }
    }
    return Array.from(candidates.entries()).map(([key, dir]) => ({ key, dir }));
  }

  private async collectJsonlFiles(dir: string): Promise<string[]> {
    const results: string[] = [];
    const stack = [dir];

    while (stack.length > 0) {
      const current = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(fullPath);
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          results.push(fullPath);
        }
      }
    }

    return results;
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

    const msg = obj?.message;
    const usage = msg?.usage;
    if (!usage || typeof usage !== 'object') {
      return;
    }

    const model = typeof msg.model === 'string' ? msg.model : 'unknown';
    if (model === '<synthetic>') {
      return;
    }
    const msgId = typeof msg.id === 'string' ? msg.id : '';
    const reqId = typeof obj.requestId === 'string' ? obj.requestId : '';
    const key = msgId || reqId ? `${msgId}:${reqId}` : (obj.uuid || fallbackId);

    const tokens: TokenCounts = {
      input: Number(usage.input_tokens) || 0,
      output: Number(usage.output_tokens) || 0,
      cacheRead: Number(usage.cache_read_input_tokens) || 0,
      cacheWrite: Number(usage.cache_creation_input_tokens) || 0,
    };

    if (sumTokenCounts(tokens) === 0) {
      return;
    }

    const timestamp = typeof obj.timestamp === 'string' ? obj.timestamp : undefined;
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
    const dirs = await this.findMatchingProjectDirs(workspacePaths);
    if (dirs.length > 0) {
      return dirs.map((d) => d.dir);
    }
    const projectsDir = this.getProjectsDir();
    return fs.existsSync(projectsDir) ? [projectsDir] : [];
  }

  public async getUsage(
    workspacePaths: string[],
    ledger?: HistoryLedger
  ): Promise<ToolUsage> {
    const projectKeys = this.getCandidateProjectKeys(workspacePaths);
    const projectDirs = await this.findMatchingProjectDirs(workspacePaths);
    const models: Record<string, ModelUsage> = {};
    const totals = emptyTokenCounts();
    const sessionFiles = new Set<string>();
    const liveFilePaths = new Set<string>();
    const allTimestamps: number[] = [];
    let archivedSessions = 0;
    let archivedActiveTimeMs = 0;
    let lastUpdatedAt: string | undefined;

    for (const { key: projectKey, dir } of projectDirs) {
      const files = await this.collectJsonlFiles(dir);
      for (const file of files) {
        const cache = await this.updateFileCache(file);
        if (!cache) continue;
        liveFilePaths.add(file);

        if (cache.timestampsMs.length > 0) {
          allTimestamps.push(...cache.timestampsMs);
        }

        // Top-level session files are directly under projectDir; subagents are nested
        const rel = path.relative(dir, file);
        const isTopLevel = !rel.includes(path.sep);
        const needSnapshot =
          ledger !== undefined &&
          !ledger.isUpToDate(this.id, file, cache.byteOffset, cache.mtimeMs);
        const snapModels: Record<string, ModelSnapshot> | undefined = needSnapshot
          ? {}
          : undefined;

        if (cache.entries.size > 0) {
          if (isTopLevel) {
            sessionFiles.add(file);
          }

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
            projectKey,
            filePath: file,
            isTopLevel,
            size: cache.byteOffset,
            mtimeMs: cache.mtimeMs,
            models: snapModels,
            activeTimeMs:
              isTopLevel && cache.timestampsMs.length > 0
                ? computeActiveTimeMs(cache.timestampsMs, this.idleCapMs)
                : 0,
            lastTimestamp: cache.lastTimestamp,
            deleted: false,
          });
        }
      }
    }

    if (ledger) {
      const archived = ledger.syncAndGetArchived(this.id, projectKeys, liveFilePaths);
      for (const snap of archived) {
        if (snap.isTopLevel && Object.keys(snap.models).length > 0) {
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
      available:
        projectDirs.length > 0 ||
        archivedSessions > 0 ||
        fs.existsSync(this.getProjectsDir()),
      sessions: sessionFiles.size + archivedSessions,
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
  }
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
