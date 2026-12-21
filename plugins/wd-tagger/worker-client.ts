/**
 * 按需热驻 Python JSONL Worker 管理器（零全局单例，由插件实例持有）。
 * 支持冷启超时保护、串行请求队列、空闲自动卸载释放内存/显存。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';

export interface WorkerClientOptions {
  pythonExe: string;
  workerScript: string;
  getModelPaths: () => { modelPath: string; csvPath: string; device: string; idleUnloadMinutes: number };
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface WorkerStatusSnapshot {
  state: 'stopped' | 'starting' | 'ready' | 'error';
  pid: number | null;
  providerUsed: string;
  lastUsedAt: number | null;
  idleUnloadMs: number;
  error: string | null;
}

interface PendingReq {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class WdTaggerWorkerClient {
  private readonly opts: WorkerClientOptions;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private state: 'stopped' | 'starting' | 'ready' | 'error' = 'stopped';
  private providerUsed = '';
  private lastUsedAt: number | null = null;
  private lastError: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private startPromise: Promise<void> | null = null;
  private pending = new Map<string, PendingReq>();
  private seq = 0;

  constructor(opts: WorkerClientOptions) {
    this.opts = opts;
  }

  snapshot(): WorkerStatusSnapshot {
    const { idleUnloadMinutes } = this.opts.getModelPaths();
    return {
      state: this.state,
      pid: this.proc?.pid ?? null,
      providerUsed: this.providerUsed,
      lastUsedAt: this.lastUsedAt,
      idleUnloadMs: Math.max(1, idleUnloadMinutes) * 60_000,
      error: this.lastError,
    };
  }

  isReady(): boolean {
    return this.state === 'ready' && this.proc !== null && !this.proc.killed;
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const { idleUnloadMinutes } = this.opts.getModelPaths();
    const ms = Math.max(1, idleUnloadMinutes) * 60_000;
    this.idleTimer = setTimeout(() => {
      void this.unload('idle_timeout');
    }, ms);
    this.idleTimer.unref?.();
  }

  async ensureStarted(): Promise<void> {
    if (this.isReady()) return;
    if (this.startPromise) return this.startPromise;

    const { modelPath, csvPath, device } = this.opts.getModelPaths();
    this.state = 'starting';
    this.lastError = null;

    this.startPromise = new Promise<void>((resolve, reject) => {
      const startupTimeoutMs = this.opts.startupTimeoutMs ?? 30_000;
      let settled = false;
      const child = spawn(this.opts.pythonExe, ['-u', this.opts.workerScript], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          WD_TAGGER_MODEL_PATH: modelPath,
          WD_TAGGER_CSV_PATH: csvPath,
          WD_TAGGER_DEVICE: device,
          PYTHONIOENCODING: 'utf-8',
        },
      });
      this.proc = child;
      const rl = readline.createInterface({ input: child.stdout });
      this.rl = rl;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.lastError = 'worker_startup_timeout';
        this.state = 'error';
        void this.unload('startup_timeout');
        reject(new Error('worker_startup_timeout'));
      }, startupTimeoutMs);

      let stderrBuf = '';
      child.stderr.on('data', (chunk) => {
        stderrBuf = (stderrBuf + String(chunk)).slice(-1000);
      });

      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (msg.ok === true && msg.ready === true) {
            this.state = 'ready';
            this.providerUsed = String(msg.provider || device);
            this.lastUsedAt = Date.now();
            this.resetIdleTimer();
            resolve();
          } else {
            this.state = 'error';
            this.lastError = String(msg.error || stderrBuf || 'worker_init_failed');
            void this.unload('init_failed');
            reject(new Error(this.lastError));
          }
          return;
        }
        const id = typeof msg.id === 'string' ? msg.id : '';
        const waiter = this.pending.get(id);
        if (waiter) {
          this.pending.delete(id);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        }
      });

      child.on('exit', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.state = 'error';
          this.lastError = stderrBuf || `worker_exited_${code ?? 'unknown'}`;
          reject(new Error(this.lastError));
        } else {
          this.state = 'stopped';
        }
        this.cleanupProcessRefs();
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.state = 'error';
          this.lastError = err.message;
          reject(err);
        }
        this.cleanupProcessRefs();
      });
    }).finally(() => {
      this.startPromise = null;
    });

    return this.startPromise;
  }

  private cleanupProcessRefs(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.rl?.close();
    this.rl = null;
    this.proc = null;
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('worker_closed'));
      this.pending.delete(id);
    }
  }

  async tag(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensureStarted();
    const proc = this.proc;
    if (!proc || !proc.stdin.writable) {
      throw new Error('worker_stdin_unavailable');
    }
    const id = `tag-${++this.seq}`;
    const timeoutMs = this.opts.requestTimeoutMs ?? 15_000;
    this.lastUsedAt = Date.now();
    this.resetIdleTimer();

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('worker_tag_timeout'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      proc.stdin.write(JSON.stringify({ id, op: 'tag', ...payload }) + '\n');
    });
  }

  async unload(_reason = 'manual'): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const proc = this.proc;
    if (proc && !proc.killed) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    this.state = 'stopped';
    this.providerUsed = '';
    this.cleanupProcessRefs();
  }
}
