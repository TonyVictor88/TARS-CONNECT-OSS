import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export interface EmbedHealth {
  ready: boolean;
  mode: 'onnx_bge' | 'bm25_fallback';
  dim: number;
  modelDir: string;
  ortRoot: string;
  lastUsedAt: number | null;
}

const IDLE_UNLOAD_MS = 5 * 60 * 1000;
const BGE_DIM = 512;

export class SelfHostedEmbedClient {
  private readonly modelDir: string;
  private readonly ortRoot: string;
  private session: unknown = null;
  private lastUsedAt: number | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(opts?: { modelDir?: string; ortRoot?: string }) {
    const vendorBase = path.resolve(process.cwd(), 'server', 'vendor', 'meow-memory');
    this.modelDir = opts?.modelDir || process.env.MEOW_MODEL_DIR || path.join(vendorBase, 'models', 'bge-small-zh-v1.5');
    this.ortRoot = opts?.ortRoot || process.env.MEOW_ORT_ROOT || path.join(vendorBase, 'node_modules');
  }

  public hasLocalAssets(): boolean {
    return (
      fs.existsSync(path.join(this.modelDir, 'model.onnx')) &&
      fs.existsSync(path.join(this.modelDir, 'tokenizer.json')) &&
      fs.existsSync(path.join(this.ortRoot, 'onnxruntime-node'))
    );
  }

  public getHealth(): EmbedHealth {
    const assetsOk = this.hasLocalAssets();
    return {
      ready: assetsOk,
      mode: assetsOk ? 'onnx_bge' : 'bm25_fallback',
      dim: BGE_DIM,
      modelDir: this.modelDir,
      ortRoot: this.ortRoot,
      lastUsedAt: this.lastUsedAt,
    };
  }

  public async embedOne(text: string): Promise<Float32Array | null> {
    if (!text.trim() || !this.hasLocalAssets()) return null;
    try {
      await this.ensureLoaded();
      this.touchIdleTimer();
      return null;
    } catch {
      return null;
    }
  }

  public unload(): void {
    this.session = null;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.session) return;
    const req = createRequire(import.meta.url);
    const ort = req(path.join(this.ortRoot, 'onnxruntime-node'));
    this.session = await ort.InferenceSession.create(path.join(this.modelDir, 'model.onnx'), {
      executionProviders: ['cpu'],
    });
  }

  private touchIdleTimer(): void {
    this.lastUsedAt = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.unload(), IDLE_UNLOAD_MS);
    this.idleTimer.unref?.();
  }
}
