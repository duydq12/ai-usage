import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { ModelPricing, RepoUsageSummary } from './types';

export interface RustQueryRequest {
  workspaces: string[];
  claudeDir?: string;
  antigravityDir?: string;
  historyFile?: string;
  enableClaude: boolean;
  enableAntigravity: boolean;
  enableCodex: boolean;
  idleTimeoutMinutes?: number;
  pricing: Record<string, Partial<ModelPricing>>;
}

export type RustSummary = RepoUsageSummary & { watchPaths?: string[] };

export class RustSidecarClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (s: RustSummary) => void; reject: (err: Error) => void }
  >();
  private binaryPath: string | null = null;

  constructor(private readonly extensionRoot: string) {
    this.binaryPath = this.resolveBinaryPath();
  }

  public isAvailable(): boolean {
    return this.binaryPath !== null;
  }

  private resolveBinaryPath(): string | null {
    const exe = process.platform === 'win32' ? 'ai-usage-core.exe' : 'ai-usage-core';
    const candidates = [
      path.join(this.extensionRoot, 'bin', exe),
      path.join(this.extensionRoot, 'core', 'target', 'release', exe),
      path.join(this.extensionRoot, 'core', 'target', 'debug', exe),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        return c;
      }
    }
    return null;
  }

  private ensureStarted(): boolean {
    if (this.proc && !this.proc.killed) {
      return true;
    }
    if (!this.binaryPath) {
      this.binaryPath = this.resolveBinaryPath();
    }
    if (!this.binaryPath) {
      return false;
    }

    const proc = spawn(this.binaryPath, ['serve'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;

    const rl = readline.createInterface({ input: proc.stdout });
    this.rl = rl;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as { id?: number; summary?: RustSummary };
        if (typeof msg.id === 'number' && msg.summary) {
          const waiter = this.pending.get(msg.id);
          if (waiter) {
            this.pending.delete(msg.id);
            waiter.resolve(msg.summary);
          }
        }
      } catch {
        // Ignore malformed line
      }
    });

    proc.on('exit', () => {
      this.cleanupProcess(new Error('Rust sidecar exited'));
    });

    proc.on('error', (err) => {
      this.cleanupProcess(err);
    });

    return true;
  }

  private cleanupProcess(err: Error): void {
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    this.proc = null;
    for (const [, waiter] of this.pending) {
      waiter.reject(err);
    }
    this.pending.clear();
  }

  public query(req: RustQueryRequest): Promise<RustSummary> {
    if (!this.ensureStarted() || !this.proc) {
      return Promise.reject(new Error('Rust sidecar binary not available'));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error('Rust sidecar request timed out'));
        }
      }, 10000);

      this.pending.set(id, {
        resolve: (s) => {
          clearTimeout(timer);
          resolve(s);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      const payload = JSON.stringify({ id, ...req }) + '\n';
      this.proc!.stdin.write(payload);
    });
  }

  public dispose(): void {
    if (this.proc && !this.proc.killed) {
      this.proc.kill();
    }
    this.cleanupProcess(new Error('Disposed'));
  }
}
