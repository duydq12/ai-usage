import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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

  private async findMatchingProjectDirs(workspacePaths: string[]): Promise<string[]> {
    const projectsDir = this.getProjectsDir();
    if (!fs.existsSync(projectsDir)) {
      return [];
    }

    const candidates = new Set<string>();
    for (const ws of workspacePaths) {
      const normalized = path.resolve(ws);
      // Claude Code encodes paths by replacing non-alphanumeric/non-hyphen chars with '-'
      const encoded1 = normalized.replace(/[^a-zA-Z0-9-]/g, '-');
      const encoded2 = normalized.replace(/\//g, '-');
      for (const enc of [encoded1, encoded2]) {
        const full = path.join(projectsDir, enc);
        if (fs.existsSync(full)) {
          candidates.add(full);
        }
      }
    }
    return Array.from(candidates);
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
      return dirs;
    }
    const projectsDir = this.getProjectsDir();
    return fs.existsSync(projectsDir) ? [projectsDir] : [];
  }

  public async getUsage(workspacePaths: string[]): Promise<ToolUsage> {
    const projectDirs = await this.findMatchingProjectDirs(workspacePaths);
    const models: Record<string, ModelUsage> = {};
    const totals = emptyTokenCounts();
    const sessionFiles = new Set<string>();
    const allTimestamps: number[] = [];
    let lastUpdatedAt: string | undefined;

    for (const dir of projectDirs) {
      const files = await this.collectJsonlFiles(dir);
      for (const file of files) {
        const cache = await this.updateFileCache(file);
        if (!cache) continue;
        if (cache.timestampsMs.length > 0) {
          allTimestamps.push(...cache.timestampsMs);
        }
        if (cache.entries.size === 0) continue;

        // Top-level session files are directly under projectDir; subagents are nested
        const rel = path.relative(dir, file);
        if (!rel.includes(path.sep)) {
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
      available: projectDirs.length > 0 || fs.existsSync(this.getProjectsDir()),
      sessions: sessionFiles.size,
      models,
      totals,
      totalTokens: sumTokenCounts(totals),
      totalCostUsd,
      activeTimeMs: computeActiveTimeMs(allTimestamps, this.idleCapMs),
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
