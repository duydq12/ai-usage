import * as fs from 'fs';
import * as https from 'https';
import * as http from 'http';
import * as path from 'path';
import * as vscode from 'vscode';
import { parseRemotePricingCatalog } from './pricing';
import { ModelPricing } from './types';

export interface PricingSyncStatus {
  modelCount: number;
  lastSyncedAt: number | null;
  sourceUrl: string;
  lastError?: string;
}

interface CachedPricingFile {
  fetchedAt: number;
  sourceUrl: string;
  models: Record<string, ModelPricing>;
}

export class PricingSyncService {
  private readonly cachePath: string;
  private cachedModels: Record<string, ModelPricing> = {};
  private lastSyncedAt: number | null = null;
  private lastError: string | undefined;
  private syncInFlight: Promise<boolean> | null = null;

  constructor(storageDir: string) {
    this.cachePath = path.join(storageDir, 'pricing-cache.json');
    this.loadFromDisk();
  }

  public getRemotePricing(): Record<string, ModelPricing> {
    return this.cachedModels;
  }

  public getStatus(): PricingSyncStatus {
    const cfg = vscode.workspace.getConfiguration('aiUsage');
    const sourceUrl = cfg.get<string>('pricingSourceUrl', '');
    return {
      modelCount: Object.keys(this.cachedModels).length,
      lastSyncedAt: this.lastSyncedAt,
      sourceUrl,
      lastError: this.lastError,
    };
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.cachePath)) return;
      const raw = fs.readFileSync(this.cachePath, 'utf8');
      const parsed = JSON.parse(raw) as CachedPricingFile;
      if (parsed && typeof parsed.models === 'object') {
        this.cachedModels = parseRemotePricingCatalog(parsed.models);
        this.lastSyncedAt = typeof parsed.fetchedAt === 'number' ? parsed.fetchedAt : null;
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  private saveToDisk(data: CachedPricingFile): void {
    try {
      fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
      fs.writeFileSync(this.cachePath, JSON.stringify(data), 'utf8');
    } catch {
      // Ignore disk write error
    }
  }

  public isStale(): boolean {
    const cfg = vscode.workspace.getConfiguration('aiUsage');
    const autoSync = cfg.get<boolean>('autoSyncPricing', true);
    if (!autoSync) return false;
    if (!this.lastSyncedAt) return true;
    const hours = Math.max(1, cfg.get<number>('pricingSyncIntervalHours', 24));
    const maxAgeMs = hours * 3600 * 1000;
    return Date.now() - this.lastSyncedAt > maxAgeMs;
  }

  public async syncNow(force = false): Promise<boolean> {
    if (!force && !this.isStale()) {
      return false;
    }
    if (this.syncInFlight) {
      return this.syncInFlight;
    }

    this.syncInFlight = this.doSync().finally(() => {
      this.syncInFlight = null;
    });
    return this.syncInFlight;
  }

  private async doSync(): Promise<boolean> {
    const cfg = vscode.workspace.getConfiguration('aiUsage');
    const url = cfg.get<string>('pricingSourceUrl', '').trim();
    if (!url) {
      return false;
    }

    try {
      const body = await fetchText(url, 15000);
      const parsedJson = JSON.parse(body);
      const models = parseRemotePricingCatalog(parsedJson);
      if (Object.keys(models).length === 0) {
        throw new Error('No valid model pricing entries found in remote catalog');
      }

      const now = Date.now();
      this.cachedModels = models;
      this.lastSyncedAt = now;
      this.lastError = undefined;
      this.saveToDisk({ fetchedAt: now, sourceUrl: url, models });
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }
}

function fetchText(url: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https://') ? https : http;
    const req = client.get(
      url,
      { headers: { 'User-Agent': 'ai-usage-tracker-vscode' } },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          fetchText(res.headers.location, timeoutMs).then(resolve, reject);
          return;
        }
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode ?? 'unknown'}`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Request timed out'));
    });
    req.on('error', reject);
  });
}
