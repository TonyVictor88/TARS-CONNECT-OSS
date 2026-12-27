// WD 图签器插件 · 本地 ONNX 二次元/梗图角色识别（按需热驻 + 空闲卸载 + dHash 缓存）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { WdTaggerWorkerClient } from './worker-client.ts';

export const service = {
  label: 'WD 图签器 Worker',
  root: 'plugins/wd-tagger',
  entry: 'worker.py',
  ports: [],
  healthPath: '/api/wd-tagger/status',
  mode: 'ondemand',
  includeInBatch: false,
  tokenAction: 'wd-tagger',
  customLifecycle: true,
  route: {
    start: '/api/wd-tagger/warmup',
    stop: '/api/wd-tagger/unload',
    restart: '/api/wd-tagger/restart',
    bodyShape: 'empty',
  },
  actionTimeouts: { start: 30_000, stop: 10_000, restart: 35_000 },
} as const;

export const pageMeta = {
  sub: '本地 ONNX 动漫/梗图角色图签器 · 辅助多模态看图',
  icon: 'tag',
  stage: 'P2',
  featureIds: [],
};

export const MODEL_CATALOG = {
  'wd-swinv2-tagger-v3': {
    label: 'WD SwinV2 v3（推荐 · 均衡）',
    repo: 'SmilingWolf/wd-swinv2-tagger-v3',
    approxSize: '~446 MB',
  },
  'wd-convnext-tagger-v3': {
    label: 'WD ConvNeXt v3（轻量 · CPU 极速）',
    repo: 'SmilingWolf/wd-convnext-tagger-v3',
    approxSize: '~370 MB',
  },
  'wd-eva02-large-tagger-v3': {
    label: 'WD EVA02 Large v3（高精度 · 较重）',
    repo: 'SmilingWolf/wd-eva02-large-tagger-v3',
    approxSize: '~1.2 GB',
  },
} as const;

export type ModelId = keyof typeof MODEL_CATALOG;

export interface WdTaggerConfig {
  enabled: boolean;
  modelId: ModelId;
  device: 'cpu' | 'auto' | 'cuda';
  characterThreshold: number;
  generalThreshold: number;
  maxGeneral: number;
  idleUnloadMinutes: number;
  hfMirror: string;
  injectWithoutCharacter: boolean;
}

const DEFAULT_CONFIG: WdTaggerConfig = {
  enabled: true,
  modelId: 'wd-swinv2-tagger-v3',
  device: 'cpu',
  characterThreshold: 0.65,
  generalThreshold: 0.45,
  maxGeneral: 12,
  idleUnloadMinutes: 10,
  hfMirror: 'https://hf-mirror.com',
  injectWithoutCharacter: false,
};

interface CacheEntry {
  modelId: string;
  sha256: string;
  dhash: string;
  at: number;
  rawCharacters: Array<{ name: string; raw?: string; work: string; score: number }>;
  rawCopyrights: Array<{ name: string; score: number }>;
  rawGenerals: Array<{ name: string; score: number }>;
  rating: string;
}

const MAX_CACHE_ENTRIES = 2000;

export function hammingHex64(a: string, b: string): number {
  if (!a || !b || a.length !== 16 || b.length !== 16) return 64;
  let x = BigInt('0x' + a) ^ BigInt('0x' + b);
  let dist = 0;
  while (x > 0n) {
    dist += Number(x & 1n);
    x >>= 1n;
  }
  return dist;
}

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function loadConfig(configPath: string): WdTaggerConfig {
  try {
    if (!fs.existsSync(configPath)) return { ...DEFAULT_CONFIG };
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Partial<WdTaggerConfig>;
    const modelId = raw.modelId && Object.hasOwn(MODEL_CATALOG, raw.modelId) ? raw.modelId : DEFAULT_CONFIG.modelId;
    const device = raw.device === 'auto' || raw.device === 'cuda' ? raw.device : 'cpu';
    return {
      enabled: raw.enabled !== false,
      modelId,
      device,
      characterThreshold: clampNum(raw.characterThreshold, DEFAULT_CONFIG.characterThreshold, 0.3, 0.95),
      generalThreshold: clampNum(raw.generalThreshold, DEFAULT_CONFIG.generalThreshold, 0.25, 0.95),
      maxGeneral: Math.trunc(clampNum(raw.maxGeneral, DEFAULT_CONFIG.maxGeneral, 1, 30)),
      idleUnloadMinutes: Math.trunc(clampNum(raw.idleUnloadMinutes, DEFAULT_CONFIG.idleUnloadMinutes, 1, 120)),
      hfMirror: typeof raw.hfMirror === 'string' && raw.hfMirror.trim() ? raw.hfMirror.trim().replace(/\/+$/, '') : DEFAULT_CONFIG.hfMirror,
      injectWithoutCharacter: raw.injectWithoutCharacter === true,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonBody(req: any, maxBytes = 12 * 1024 * 1024): Promise<Record<string, unknown>> {
  if (req && req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function filterEntryByConfig(entry: CacheEntry, cfg: WdTaggerConfig) {
  const characters = entry.rawCharacters.filter((c) => c.score >= cfg.characterThreshold).slice(0, 10);
  const copyrights = entry.rawCopyrights.filter((c) => c.score >= cfg.characterThreshold).slice(0, 5);
  const generals = entry.rawGenerals.filter((g) => g.score >= cfg.generalThreshold).slice(0, Math.max(10, cfg.maxGeneral));
  return {
    sha256: entry.sha256,
    dhash: entry.dhash,
    rating: entry.rating,
    characters,
    copyrights,
    generals,
  };
}

export default {
  register(ctx: any) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = ctx.root || path.resolve(here, '..', '..');
    const configPath = path.join(repoRoot, 'state', 'wd-tagger.json');
    const cachePath = path.join(repoRoot, 'state', 'wd-tagger-cache.json');
    const modelsRoot = path.join(repoRoot, 'runtime', 'models', 'wd-tagger');
    const pythonExe = process.env.WD_TAGGER_PYTHON || 'E:\\APPS\\PHP\\python.exe';
    const workerScript = path.join(here, 'tagger-worker.py');

    let config = loadConfig(configPath);
    let cacheEntries: CacheEntry[] = [];
    let cacheHits = 0;
    let cacheMisses = 0;
    try {
      if (fs.existsSync(cachePath)) {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (Array.isArray(parsed)) cacheEntries = parsed.slice(-MAX_CACHE_ENTRIES);
      }
    } catch {
      cacheEntries = [];
    }

    const modelPathsFor = (modelId: ModelId) => {
      const dir = path.join(modelsRoot, modelId);
      return {
        dir,
        modelPath: path.join(dir, 'model.onnx'),
        csvPath: path.join(dir, 'selected_tags.csv'),
      };
    };

    const isModelReady = (modelId: ModelId) => {
      const p = modelPathsFor(modelId);
      const onnxOk = fs.existsSync(p.modelPath) && fs.statSync(p.modelPath).size > 10_000_000;
      const csvOk = fs.existsSync(p.csvPath) && fs.statSync(p.csvPath).size > 10_000;
      return {
        ready: onnxOk && csvOk,
        onnxBytes: fs.existsSync(p.modelPath) ? fs.statSync(p.modelPath).size : 0,
        csvOk,
      };
    };

    const worker = new WdTaggerWorkerClient({
      pythonExe,
      workerScript,
      getModelPaths: () => {
        const p = modelPathsFor(config.modelId);
        return {
          modelPath: p.modelPath,
          csvPath: p.csvPath,
          device: config.device,
          idleUnloadMinutes: config.idleUnloadMinutes,
        };
      },
    });

    let downloadState: {
      state: 'idle' | 'downloading' | 'done' | 'error' | 'cancelled';
      modelId: ModelId | null;
      file: string;
      bytesDone: number;
      bytesTotal: number;
      progressPct: number;
      mirror: string;
      error: string | null;
      abort: AbortController | null;
    } = {
      state: 'idle',
      modelId: null,
      file: '',
      bytesDone: 0,
      bytesTotal: 0,
      progressPct: 0,
      mirror: config.hfMirror,
      error: null,
      abort: null,
    };

    const allowedImageRoots = [
      path.resolve(repoRoot, 'qq-bridge', 'temp'),
      path.resolve(repoRoot, 'qq-bridge', 'state'),
      path.resolve(repoRoot, 'vivian', 'temp'),
      path.resolve(repoRoot, 'state'),
    ];

    const isAllowedImagePath = (rawPath: string): string | null => {
      try {
        const resolved = fs.realpathSync(rawPath);
        const norm = resolved.toLowerCase();
        const ok = allowedImageRoots.some((r) => norm.startsWith(r.toLowerCase() + path.sep));
        return ok ? resolved : null;
      } catch {
        return null;
      }
    };

    ctx.addRoute('GET', '/api/wd-tagger/status', async (_req: any, res: any) => {
      const files = isModelReady(config.modelId);
      const modelsReady: Record<string, boolean> = {};
      for (const id of Object.keys(MODEL_CATALOG) as ModelId[]) {
        modelsReady[id] = isModelReady(id).ready;
      }
      ctx.json(res, 200, {
        ok: true,
        enabled: config.enabled,
        modelId: config.modelId,
        ready: files.ready,
        files,
        modelsReady,
        catalog: MODEL_CATALOG,
        worker: worker.snapshot(),
        download: {
          state: downloadState.state,
          modelId: downloadState.modelId,
          file: downloadState.file,
          bytesDone: downloadState.bytesDone,
          bytesTotal: downloadState.bytesTotal,
          progressPct: downloadState.progressPct,
          mirror: downloadState.mirror,
          error: downloadState.error,
        },
        cache: {
          entries: cacheEntries.length,
          hits: cacheHits,
          misses: cacheMisses,
        },
        config,
      });
    }, { readOnly: true });

    ctx.addRoute('POST', '/api/wd-tagger/config', async (req: any, res: any) => {
      const body = await readJsonBody(req);
      const prevModel = config.modelId;
      const prevDevice = config.device;
      const next: WdTaggerConfig = {
        enabled: body.enabled !== undefined ? body.enabled === true : config.enabled,
        modelId: typeof body.modelId === 'string' && Object.hasOwn(MODEL_CATALOG, body.modelId)
          ? (body.modelId as ModelId)
          : config.modelId,
        device: body.device === 'cpu' || body.device === 'auto' || body.device === 'cuda'
          ? body.device
          : config.device,
        characterThreshold: clampNum(body.characterThreshold, config.characterThreshold, 0.3, 0.95),
        generalThreshold: clampNum(body.generalThreshold, config.generalThreshold, 0.25, 0.95),
        maxGeneral: Math.trunc(clampNum(body.maxGeneral, config.maxGeneral, 0, 20)),
        idleUnloadMinutes: Math.trunc(clampNum(body.idleUnloadMinutes, config.idleUnloadMinutes, 1, 120)),
        hfMirror: typeof body.hfMirror === 'string' && body.hfMirror.trim()
          ? body.hfMirror.trim().replace(/\/+$/, '')
          : config.hfMirror,
        injectWithoutCharacter: body.injectWithoutCharacter !== undefined
          ? body.injectWithoutCharacter === true
          : config.injectWithoutCharacter,
      };
      config = next;
      saveJsonAtomic(configPath, config);
      if (prevModel !== next.modelId || prevDevice !== next.device || !next.enabled) {
        await worker.unload('config_changed');
      }
      ctx.json(res, 200, { ok: true, config });
    }, { readOnly: false });

    ctx.addRoute('POST', '/api/wd-tagger/warmup', async (_req: any, res: any) => {
      if (!isModelReady(config.modelId).ready) {
        ctx.json(res, 400, { ok: false, error: 'model_not_downloaded' });
        return;
      }
      await worker.ensureStarted();
      ctx.json(res, 200, { ok: true, worker: worker.snapshot() });
    }, { readOnly: false });

    ctx.addRoute('POST', '/api/wd-tagger/unload', async (_req: any, res: any) => {
      await worker.unload('manual');
      ctx.json(res, 200, { ok: true, worker: worker.snapshot() });
    }, { readOnly: false });

    ctx.addRoute('POST', '/api/wd-tagger/restart', async (_req: any, res: any) => {
      if (!isModelReady(config.modelId).ready) {
        ctx.json(res, 400, { ok: false, error: 'model_not_downloaded' });
        return;
      }
      await worker.unload('restart');
      await worker.ensureStarted();
      ctx.json(res, 200, { ok: true, worker: worker.snapshot() });
    }, { readOnly: false });

    ctx.addRoute('POST', '/api/wd-tagger/download', async (req: any, res: any) => {
      if (downloadState.state === 'downloading') {
        ctx.json(res, 409, { ok: false, error: 'download_in_flight' });
        return;
      }
      const body = await readJsonBody(req);
      const modelId: ModelId = typeof body.modelId === 'string' && Object.hasOwn(MODEL_CATALOG, body.modelId)
        ? (body.modelId as ModelId)
        : config.modelId;
      const mirror = (typeof body.hfMirror === 'string' && body.hfMirror.trim()
        ? body.hfMirror.trim()
        : config.hfMirror).replace(/\/+$/, '');
      const repo = MODEL_CATALOG[modelId].repo;
      const paths = modelPathsFor(modelId);
      fs.mkdirSync(paths.dir, { recursive: true });

      const abort = new AbortController();
      downloadState = {
        state: 'downloading',
        modelId,
        file: 'selected_tags.csv',
        bytesDone: 0,
        bytesTotal: 0,
        progressPct: 0,
        mirror,
        error: null,
        abort,
      };

      // Run async download in background so HTTP responds immediately
      void (async () => {
        try {
          for (const fname of ['selected_tags.csv', 'model.onnx'] as const) {
            downloadState.file = fname;
            downloadState.bytesDone = 0;
            downloadState.bytesTotal = 0;
            const url = `${mirror}/${repo}/resolve/main/${fname}`;
            const resp = await fetch(url, { signal: abort.signal, redirect: 'follow' });
            if (!resp.ok || !resp.body) {
              throw new Error(`HTTP ${resp.status} downloading ${fname}`);
            }
            const total = Number(resp.headers.get('content-length') || 0);
            downloadState.bytesTotal = total;
            const tmpPath = path.join(paths.dir, `${fname}.tmp`);
            const targetPath = path.join(paths.dir, fname);
            const reader = Readable.fromWeb(resp.body as any);
            reader.on('data', (chunk: Buffer) => {
              downloadState.bytesDone += chunk.length;
              if (total > 0) {
                downloadState.progressPct = Math.min(99, Math.round((downloadState.bytesDone / total) * 100));
              }
            });
            await pipeline(reader, createWriteStream(tmpPath));
            if (fname === 'selected_tags.csv') {
              const head = fs.readFileSync(tmpPath, 'utf8').slice(0, 128);
              if (!head.includes('tag_id') || !head.includes('category')) {
                fs.unlinkSync(tmpPath);
                throw new Error('invalid_selected_tags_csv');
              }
            }
            fs.renameSync(tmpPath, targetPath);
          }
          downloadState.state = 'done';
          downloadState.progressPct = 100;
          downloadState.abort = null;
        } catch (err: any) {
          downloadState.state = abort.signal.aborted ? 'cancelled' : 'error';
          downloadState.error = String(err?.message || err);
          downloadState.abort = null;
        }
      })();

      ctx.json(res, 200, { ok: true, started: true, modelId, mirror });
    }, { readOnly: false });

    ctx.addRoute('POST', '/api/wd-tagger/download/cancel', async (_req: any, res: any) => {
      if (downloadState.abort) {
        downloadState.abort.abort();
      }
      ctx.json(res, 200, { ok: true });
    }, { readOnly: false });

    ctx.addRoute('POST', '/api/wd-tagger/tag', async (req: any, res: any) => {
      if (!config.enabled) {
        ctx.json(res, 200, { ok: false, status: 'disabled', reason: 'wd_tagger_disabled' });
        return;
      }
      const files = isModelReady(config.modelId);
      if (!files.ready) {
        ctx.json(res, 200, { ok: false, status: 'not_ready', reason: 'model_not_downloaded' });
        return;
      }
      const body = await readJsonBody(req);
      let safePath: string | null = null;
      let sha256 = '';
      if (typeof body.imagePath === 'string' && body.imagePath.trim()) {
        safePath = isAllowedImagePath(body.imagePath.trim());
        if (!safePath) {
          ctx.json(res, 403, { ok: false, status: 'forbidden', reason: 'image_path_not_allowed' });
          return;
        }
        sha256 = crypto.createHash('sha256').update(fs.readFileSync(safePath)).digest('hex');
      } else if (typeof body.imageBase64 === 'string' && body.imageBase64.trim()) {
        sha256 = crypto.createHash('sha256').update(Buffer.from(body.imageBase64.trim(), 'base64')).digest('hex');
      } else {
        ctx.json(res, 400, { ok: false, status: 'bad_request', reason: 'missing_image' });
        return;
      }

      // Check exact sha256 cache first
      const hit = cacheEntries.find((e) => e.modelId === config.modelId && e.sha256 === sha256);
      if (hit) {
        cacheHits += 1;
        ctx.json(res, 200, { ok: true, status: 'ok', cached: 'sha256', ...filterEntryByConfig(hit, config) });
        return;
      }

      const waitIfCold = body.waitIfCold === true;
      if (!waitIfCold && !worker.isReady()) {
        // Warm up in background without blocking chat hot path
        void worker.ensureStarted().catch(() => {});
        ctx.json(res, 200, { ok: false, status: 'warming_up', reason: 'worker_cold_starting' });
        return;
      }

      cacheMisses += 1;
      try {
        const resp = await worker.tag({
          ...(safePath ? { imagePath: safePath } : { imageBase64: body.imageBase64 }),
          characterThreshold: config.characterThreshold,
          generalThreshold: config.generalThreshold,
          maxGeneral: config.maxGeneral,
        });
        if (resp.ok !== true || !resp.result || typeof resp.result !== 'object') {
          ctx.json(res, 500, { ok: false, status: 'error', reason: String(resp.error || 'tag_failed') });
          return;
        }
        const r = resp.result as Record<string, any>;
        const dhash = String(r.dhash || '');
        // Check if dHash matches an existing entry (<= 6 bits)
        const dhashHit = dhash
          ? cacheEntries.find((e) => e.modelId === config.modelId && hammingHex64(e.dhash, dhash) <= 6)
          : undefined;
        const entry: CacheEntry = dhashHit || {
          modelId: config.modelId,
          sha256: String(r.sha256 || sha256),
          dhash,
          at: Date.now(),
          rawCharacters: Array.isArray(r.rawCharacters) ? r.rawCharacters : [],
          rawCopyrights: Array.isArray(r.rawCopyrights) ? r.rawCopyrights : [],
          rawGenerals: Array.isArray(r.rawGenerals) ? r.rawGenerals : [],
          rating: String(r.rating || ''),
        };
        if (!dhashHit) {
          cacheEntries.push(entry);
          if (cacheEntries.length > MAX_CACHE_ENTRIES) {
            cacheEntries = cacheEntries.slice(-MAX_CACHE_ENTRIES);
          }
          saveJsonAtomic(cachePath, cacheEntries);
        }
        ctx.json(res, 200, {
          ok: true,
          status: 'ok',
          cached: dhashHit ? 'dhash' : false,
          provider: r.provider,
          elapsedMs: r.elapsedMs,
          ...filterEntryByConfig(entry, config),
        });
      } catch (err: any) {
        ctx.json(res, 500, { ok: false, status: 'error', reason: String(err?.message || err) });
      }
    }, { readOnly: false });
  },
};
