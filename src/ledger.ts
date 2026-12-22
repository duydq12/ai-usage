import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ToolId } from './types';

export interface ModelSnapshot {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  requests: number;
}

export interface FileSnapshot {
  tool: ToolId;
  projectKey: string;
  filePath: string;
  isTopLevel: boolean;
  size: number;
  mtimeMs: number;
  models: Record<string, ModelSnapshot>;
  activeTimeMs: number;
  lastTimestamp?: string;
  deleted: boolean;
}

interface LedgerFile {
  version: number;
  files: Record<string, FileSnapshot>;
}

export function defaultLedgerPath(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim();
  const base =
    process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support')
      : process.platform === 'win32'
        ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
        : xdg || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'ai-usage', 'history.json');
}

function entryKey(tool: ToolId, filePath: string): string {
  return `${tool}::${filePath}`;
}

export class HistoryLedger {
  private files: Record<string, FileSnapshot> = {};
  private dirty = false;

  constructor(private readonly filePath?: string) {
    if (filePath) {
      this.load(filePath);
    }
  }

  private load(filePath: string): void {
    try {
      if (!fs.existsSync(filePath)) return;
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as LedgerFile;
      if (parsed && parsed.files && typeof parsed.files === 'object') {
        this.files = parsed.files;
      }
    } catch {
      this.files = {};
    }
  }

  public isUpToDate(tool: ToolId, filePath: string, size: number, mtimeMs: number): boolean {
    const existing = this.files[entryKey(tool, filePath)];
    if (!existing || existing.deleted) return false;
    return existing.size === size && existing.mtimeMs === Math.floor(mtimeMs);
  }

  public upsert(snapshot: FileSnapshot): void {
    if (Object.keys(snapshot.models).length === 0 && snapshot.activeTimeMs === 0) {
      return;
    }
    const key = entryKey(snapshot.tool, snapshot.filePath);
    const normalized: FileSnapshot = {
      ...snapshot,
      mtimeMs: Math.floor(snapshot.mtimeMs),
    };
    const existing = this.files[key];
    if (existing && JSON.stringify(existing) === JSON.stringify(normalized)) {
      return;
    }
    this.files[key] = normalized;
    this.dirty = true;
  }

  public syncAndGetArchived(
    tool: ToolId,
    projectKeys: Set<string>,
    liveFilePaths: Set<string>
  ): FileSnapshot[] {
    const archived: FileSnapshot[] = [];
    for (const snap of Object.values(this.files)) {
      if (snap.tool !== tool || !projectKeys.has(snap.projectKey)) {
        continue;
      }
      if (!liveFilePaths.has(snap.filePath)) {
        if (!snap.deleted) {
          snap.deleted = true;
          this.dirty = true;
        }
        archived.push(snap);
      }
    }
    return archived;
  }

  public saveIfDirty(): void {
    if (!this.dirty || !this.filePath) {
      this.dirty = false;
      return;
    }
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp`;
      const payload: LedgerFile = { version: 1, files: this.files };
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, this.filePath);
      this.dirty = false;
    } catch {
      // Ignore transient disk write error
    }
  }
}
