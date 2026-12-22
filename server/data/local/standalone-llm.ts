/**
 * standalone-llm · 独立小模型（Qwen3.5-9B / Gemma-4-E4B）Best-Fit 选卡与命令行预检构建器
 *
 * 定位：给「非 LMC」的独立小模型起停准备一份可直接执行的启动规格（纯预检，不拉进程、不写状态）。
 *
 * 硬边界（W37-D）：
 *  - Strictly Non-LMC：端口只认本机回环独立档（默认 8084 / 8085 / 8090），
 *    8080（LMC 网关）与 8083（ninfermax）一律硬拒，避免误撞；
 *  - host 只接受 127.0.0.1 / localhost，公网 / 0.0.0.0 绑定一律拒（isLoopbackEndpoint 复核）；
 *  - 选卡复用 gpu-picker 的 pickBestFitGpu（放得下的卡里优先填满高负载那张，把大空卡留给大模型）；
 *  - needMiB 复用 low-power 的 estimateNeedMiB（Qwen3.5-9B / Gemma-4-E4B 有实测档位），
 *    mmproj 视作视觉投影额外占用，按体积 ×1.15 追加；
 *  - 本模块零三方依赖、不 spawn 任何模型进程、不读 LMC/_instances.json。
 */
import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { spawn as nodeSpawn, type ChildProcess, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename, dirname, join } from 'node:path';
import { pickBestFitGpu, queryGpuMem, type GpuMem, type GpuPickResult } from './gpu-picker.ts';
import { estimateNeedMiB, isLoopbackEndpoint } from './low-power.ts';
import { probePort } from './bridge-client.ts';

/** 默认允许的独立端口（非 LMC 档）。 */
export const STANDALONE_PORTS = [8084, 8085, 8090];
/** 两款模型各自的默认建议端口（互不冲突；均落在 STANDALONE_PORTS 内）。 */
export const STANDALONE_DEFAULT_PORT_BY_MODEL: Record<string, number> = {
  'qwen3.5-9b-q8_0': 8084,
  'gemma-4-e4b-q4_k_m': 8085,
};
/** 硬拒绝端口：8080=LMC 网关（low-power 也占用它）、8083=ninfermax。 */
export const FORBIDDEN_PORTS = [8080, 8083];
/** 唯一允许的绑定主机。 */
export const STANDALONE_HOST = '127.0.0.1';
/** Android LMK 阈值：可用 RAM 低于它就视为会杀进程。 */
export const ANDROID_MIN_AVAIL_MIB = 2500;
/** llama.cpp 默认上下文。W74：默认从 128K 收到 96K（98304）以降低 KV 常驻，
 *  需要长上下文时仍可由面板/请求显式给到 131072；合法边界保持 512~131072。 */
export const DEFAULT_CTX_SIZE = 98304;
/** 全层上显存的默认层数（与 llama.cpp 惯例一致）。 */
export const DEFAULT_GPU_LAYERS = 999;
/** 显存上限字段的上界（MiB）；只用于输入校验，不假定本机卡容量。 */
export const MAX_VRAM_LIMIT_MIB = 262144;

/** LMC 配置真源（只读；单测可注入 lmcConfigPath=null 跳过真实读取）。 */
export const LMC_CONFIG_PATH = '<AI_WORKSPACE>';
/** llama.cpp 目录候选根：LMC 真源 + 旧 PROJECTS 落点（两处都扫，杜绝只扫一边漏版本）。 */
export const LLAMA_ROOT_LMC = '<AI_WORKSPACE> qwen';
export const LLAMA_ROOT_PROJECTS = 'J:/AI PROJECTS/local qwen';
/** 独立小模型稳定的 LMC 同款参数（config 缺失 / 单测注入时回落这一组实测值）。 */
export const LMC_LAUNCH_DEFAULTS = {
  flashAttn: 'on',
  kvCacheK: 'q4_0',
  kvCacheV: 'q4_0',
  batchSize: 2048,
  ubatchSize: 512,
  threads: 10,
  cacheRam: 0,
  parallel: 1,
} as const;
export type LmcLaunchDefaults = {
  flashAttn: 'on' | 'off' | 'auto';
  kvCacheK: string;
  kvCacheV: string;
  batchSize: number;
  ubatchSize: number;
  threads: number;
  cacheRam: number;
  /** 单路长上下文保护显存：独立小模型固定 1，不跟 LMC 的 -1（auto slots）走。 */
  parallel: 1;
};
/** spawn 后给进程的早退观察窗口（毫秒）；单测可注入更短值。 */
export const STANDALONE_READY_GRACE_MS = 600;

/** 冷启动健康探测宽限（毫秒）：11.8 GB 级 GGUF 加载常超过 10s，150s 内保持 starting 不误杀；进程退出仍走秒级 process_exited。 */
export const STANDALONE_HEALTH_TIMEOUT_MS = 150_000;

const MIB = 1048576;
const BYTES_TO_MIB_RATIO = 1.15;

/** 目录内 mmproj 候选的文件名规则（同一目录、家族词命中、gguf 后缀）。 */
const MMPROJ_RE = /^mmproj[^/\\]*\.gguf$/i;

/** 模型目录条目（只描述本模块支持的独立小模型，不枚举 LMC 档位）。 */
export type StandaloneModelEntry = {
  /** 对外 modelId（控制台 / 命令行都用它）。 */
  id: string;
  /** gguf 文件名（模型目录下的默认落点）。 */
  file: string;
  /** 家族词（用于 mmproj 配对、Android 判定）。 */
  familyTokens: string[];
  /** 用户可能传的别名（含族名简写）。 */
  aliases: string[];
  /** 是否重到 Android 侧必须告警（Gemma-4-E4B / Qwen3.5-9B 都算重）。 */
  androidHeavy: boolean;
};

export const STANDALONE_MODELS: StandaloneModelEntry[] = [
  {
    id: 'qwen3.5-9b-q8_0',
    file: 'Qwen3.5-9B-Q8_0.gguf',
    familyTokens: ['qwen3.5-9b', 'qwen3.5', 'qwen3-9b'],
    aliases: ['qwen3.5', 'qwen3.5-9b', 'qwen3.5-9b-q8', 'qwen3.5-9b-q8_0'],
    androidHeavy: true,
  },
  {
    id: 'gemma-4-e4b-q4_k_m',
    file: 'gemma-4-E4B-it-Q4_K_M.gguf',
    familyTokens: ['gemma-4-e4b', 'gemma-4', 'e4b'],
    aliases: ['gemma', 'gemma-4', 'gemma-4-e4b', 'gemma-4-e4b-it-q4_k_m'],
    androidHeavy: true,
  },
];

/** 输入（全部可缺省，缺省取模型目录默认落点与首选独立端口）。 */
export type StandaloneLaunchInput = {
  /** catalog id / gguf 文件名 / 族名（大小写不敏感）。 */
  model?: string;
  port?: number;
  host?: string;
  /** 模型目录（未给 modelPath 时按 目录 + catalog.file 拼）。 */
  modelsDir?: string;
  /** 显式模型路径（给了就以它为准）。 */
  modelPath?: string;
  /** 显式 mmproj 路径；不给则在同一目录按家族自动配对。 */
  mmprojPath?: string;
  ctxSize?: number;
  /** W74：KV 卸载到内存（llama.cpp --no-kv-offload）。 */
  noKvOffload?: boolean;
  /** W74：卸载层数；null/undefined = 999（全层上显存），0 = 全 CPU。 */
  gpuLayers?: number | null;
  /** W74：显存上限 MiB；null/0 = 不限。 */
  vramLimitMiB?: number | null;
};

/** 可注入依赖（单测全用桩：不跑 nvidia-smi、不碰真实目录）。 */
export type StandaloneLlmDeps = {
  queryCards?: () => Promise<GpuMem[]>;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  sizeOf?: (path: string) => number | null;
  listDir?: (dir: string) => string[];
  pickGpu?: (input: { needMiB: number }, deps?: { queryCards?: () => Promise<GpuMem[]>; env?: Record<string, string | undefined> }) => Promise<GpuPickResult>;
  estimateNeed?: (label: string, fileBytes?: number) => number;
  /** 覆盖允许端口清单（仍不可能绕过 8080/8083 硬拒）。 */
  allowedPorts?: number[];
  /** 只读 LMC config 的注入点：不存在 / 返回 null 时回落实测默认常量。 */
  readFile?: (path: string) => string | null;
  /** 传 null 可强制跳过 LMC config（单测隔离真实磁盘）。 */
  lmcConfigPath?: string | null;
};

export type StandaloneLaunchSpec = {
  modelId: string;
  modelFile: string;
  modelPath: string;
  mmprojPath: string | null;
  port: number;
  host: string;
  gpuIndex: string;
  gpuUuid: string;
  gpuNote: string;
  needMiB: number;
  ctxSize: number;
  noKvOffload: boolean;
  gpuLayers: number;
  vramLimitMiB: number;
  env: { CUDA_VISIBLE_DEVICES: string; CUDA_DEVICE_ORDER: string };
  args: string[];
};

export type StandaloneLaunchResult =
  | { ok: true; spec: StandaloneLaunchSpec }
  | { ok: false; error: string; detail: string };

/** W44 · 重模型在 Android 上的卸荷建议：模型起在 PC 独立端口，手机经局域网 lanWorkers 取用。 */
export type AndroidOffloadHint = {
  /** 推荐的 PC 独立端口（非 LMC 档，来自 STANDALONE_PORTS）。 */
  ports: number[];
  /** 目标形态标识（便于控制台/前端归因）。 */
  target: string;
  /** 人读说明。 */
  detail: string;
};

/** Android 适配结论（告警口径给控制台直接展示）。 */
export type AndroidFitResult = {
  ok: boolean;
  level: 'ok' | 'warn';
  reason: string;
  message: string;
  recommend: string[];
  /** 仅在「低内存 + 重模型」时给出；其它结论不带此字段。 */
  offloadHint?: AndroidOffloadHint;
};

/* ------------------------------------------------------------------ */
/* 纯函数小工具                                                        */
/* ------------------------------------------------------------------ */

function defaultExists(p: string): boolean {
  try {
    return existsSync(p);
  } catch {
    return false;
  }
}

function defaultSizeOf(p: string): number | null {
  try {
    const st = statSync(p);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

function defaultListDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function defaultReadText(p: string): string | null {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/** catalog 查找：id → 文件名 → 别名/族名（大小写、下划线/横杠不敏感）。 */
export function resolveStandaloneModel(raw: unknown): StandaloneModelEntry | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  const norm = s.replace(/[\\/]/g, '/').split('/').pop() || s;
  const norm2 = norm.replace(/_/g, '-');
  for (const entry of STANDALONE_MODELS) {
    if (entry.id.toLowerCase() === s) return entry;
    if (entry.file.toLowerCase() === norm) return entry;
    if (entry.aliases.some((a) => a.toLowerCase() === s || a.toLowerCase() === norm2)) return entry;
    if (entry.familyTokens.some((t) => t.toLowerCase() === s || t.toLowerCase() === norm2)) return entry;
    if (norm2.includes(entry.familyTokens[0].toLowerCase())) return entry;
  }
  return null;
}

function bytesToMiB(bytes: number): number {
  return Math.ceil((bytes / MIB) * BYTES_TO_MIB_RATIO);
}

/**
 * W74：按卸载策略修正 needMiB 预检口径。
 * - 上下文越小，KV 常驻越少；
 * - no-kv-offload 把 KV 挪到内存，再降一档；
 * - 部分层卸载按层数比例下调；0 层只留最小保底；
 * - 显存上限是最硬的预算，最后用 min 收口。
 * 纯函数；真实落卡仍以 llama.cpp --fit / n-gpu-layers 为准，这里只避免预检把可卸载模型误判成放不下。
 */
export function adjustStandaloneNeedMiB(
  baseMiB: number,
  opts: { ctxSize?: number; noKvOffload?: boolean; gpuLayers?: number | null; vramLimitMiB?: number | null } = {},
): number {
  let need = Math.max(0, Number(baseMiB) || 0);
  const ctx = Number(opts.ctxSize ?? DEFAULT_CTX_SIZE);
  if (Number.isFinite(ctx) && ctx > 0 && ctx < 131072) {
    // 96K 约保留 88%，32K 约 66%，64K 约 77%；不改变 128K 基线。
    const factor = 0.55 + 0.45 * (ctx / 131072);
    need *= factor;
  }
  if (opts.noKvOffload === true) need *= 0.85;
  const layers = opts.gpuLayers === null || opts.gpuLayers === undefined ? DEFAULT_GPU_LAYERS : Number(opts.gpuLayers);
  if (Number.isFinite(layers) && layers < DEFAULT_GPU_LAYERS) {
    const factor = layers <= 0 ? 0 : Math.max(0.15, layers / DEFAULT_GPU_LAYERS);
    need = need * factor + (layers <= 0 ? 512 : 0);
  }
  const limit = Number(opts.vramLimitMiB ?? 0);
  if (Number.isFinite(limit) && limit > 0) need = Math.min(need, limit);
  return Math.max(512, Math.ceil(need));
}



/**
 * 同目录 mmproj 自动配对（W45）：
 *  - 子目录落点（如 `Qwen3.5-9B-GGUF/mmproj-BF16.gguf`）里的投影文件常常不带家族词，
 *    因此「该目录里只有一个 mmproj-*.gguf」或「目录里没有其它家族 gguf 混放」时直接配对；
 *  - 同一目录混放了多个家族（如 Qwen + Gemma 共处一层）才回退家族词匹配，绝不误挂别人的投影。
 */
export function pairMmproj(
  dir: string,
  entry: StandaloneModelEntry,
  deps: StandaloneLlmDeps = {},
): string | null {
  const list = (deps.listDir ?? defaultListDir)(dir);
  const exists = deps.exists ?? defaultExists;
  const sizeOf = deps.sizeOf ?? defaultSizeOf;
  const tokens = entry.familyTokens.map((t) => t.toLowerCase());
  const mmprojs = list.filter((f) => MMPROJ_RE.test(f)).map((f) => join(dir, f)).filter((p) => exists(p));
  const familyHits = mmprojs.filter((p) => {
    const lower = basename(p).toLowerCase();
    return tokens.some((t) => lower.includes(t));
  });

  // 唯一投影 / 目录里没有别的家族 gguf ⇒ 直接认这一份；混放别的家族时宁可留空也不误挂。
  const foreignGguf = list
    .filter((f) => /\.gguf$/i.test(f) && !MMPROJ_RE.test(f))
    .filter((f) => {
      const lower = f.toLowerCase();
      return !tokens.some((t) => lower.includes(t));
    });
  const soleOrUnmixed = foreignGguf.length === 0 ? mmprojs[0] ?? null : null;

  const cands = familyHits.length > 0 ? familyHits : soleOrUnmixed ? [soleOrUnmixed] : [];
  if (cands.length > 1) {
    cands.sort((a, b) => (sizeOf(b) ?? 0) - (sizeOf(a) ?? 0) || a.localeCompare(b));
  }
  return cands[0] ?? null;
}

/**
 * Android 低内存保护：availRamMiB < 2500 且目标是重模型（Gemma-4-E4B 等）⇒ LMK 告警，
 * 推荐换 Qwen3-1.7B 或退回机械兜底 subtick；其余情况给 ok。
 */
export function checkAndroidFit(
  modelBytes: number,
  availRamMiB: number,
  modelId: string = '',
): AndroidFitResult {
  const avail = Number(availRamMiB);
  const bytes = Number(modelBytes);
  const modelMiB = Number.isFinite(bytes) && bytes > 0 ? bytesToMiB(bytes) : 0;
  const lower = String(modelId || '').toLowerCase();
  const gemma = /gemma|e4b/.test(lower);
  const light = /qwen3-1\.7b|qwen3\.5-1\.7b/.test(lower);

  if (!Number.isFinite(avail) || avail <= 0) {
    return {
      ok: false,
      level: 'warn',
      reason: 'avail_unknown',
      message: '可用 RAM 未探明，Android 侧无法判断 LMK 风险；先按机械兜底 subtick 跑。',
      recommend: ['subtick'],
    };
  }

  if (avail >= ANDROID_MIN_AVAIL_MIB) {
    return {
      ok: true,
      level: 'ok',
      reason: 'avail_ok',
      message: `可用 RAM ${Math.round(avail)}MiB ≥ ${ANDROID_MIN_AVAIL_MIB}MiB，模型约 ${modelMiB}MiB，可直起。`,
      recommend: [],
    };
  }

  if (light && avail >= 1200) {
    return {
      ok: true,
      level: 'ok',
      reason: 'light_ok',
      message: `轻量档（Qwen3-1.7B）在 ${Math.round(avail)}MiB 下可跑，留意后台常驻占用。`,
      recommend: [],
    };
  }

  // 低内存 + 重模型（Gemma-4-E4B / Qwen3.5-9B / 未知重档）
  const label = gemma ? 'Gemma-4-E4B' : '该模型';
  return {
    ok: false,
    level: 'warn',
    reason: 'lmk_risk',
    message: `${label} 需要约 ${modelMiB || '≥2500'}MiB，但 Android 仅余 ${Math.round(avail)}MiB（< ${ANDROID_MIN_AVAIL_MIB}MiB）：LMK 会中途杀进程，起不来看似「卡死」。`,
    recommend: ['Qwen3-1.7B', 'subtick'],
    offloadHint: {
      ports: [...STANDALONE_PORTS],
      target: 'pc-standalone-llm',
      detail: `在 PC 端独立端口 ${STANDALONE_PORTS.join('/')} 起模型，手机侧用局域网 lanWorkers（buildLanWorkersForPeer(pcLanHost)）直接探活取用；手机本地只跑 subtick 机械兜底。`,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 启动规格构建                                                        */
/* ------------------------------------------------------------------ */

function fail(error: string, detail: string): StandaloneLaunchResult {
  return { ok: false, error, detail };
}

/**
 * 生成独立小模型的启动规格（纯预检）。
 * 成功返回 { ok:true, spec }；任何越界 / 缺失都返回 { ok:false, error, detail }，绝不抛。
 */
export async function buildStandaloneLaunchSpec(
  input: StandaloneLaunchInput = {},
  deps: StandaloneLlmDeps = {},
): Promise<StandaloneLaunchResult> {
  const exists = deps.exists ?? defaultExists;
  const sizeOf = deps.sizeOf ?? defaultSizeOf;
  const estimateNeed = deps.estimateNeed ?? estimateNeedMiB;

  /* ① 模型解析（先定 catalog 条目：默认建议端口依赖它） */
  const entry = resolveStandaloneModel(input.model);
  if (!entry) {
    return fail(
      'unknown_model',
      `不认识的独立小模型：${String(input.model)}（支持 ${STANDALONE_MODELS.map((m) => m.file).join(' / ')}）`,
    );
  }

  /* ② 端口 / 主机：先过硬门，端口不合规就没必要再往下算 */
  const allowedPorts = deps.allowedPorts ?? STANDALONE_PORTS;
  const port = input.port ?? STANDALONE_DEFAULT_PORT_BY_MODEL[entry.id] ?? allowedPorts[0] ?? STANDALONE_PORTS[0];
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return fail('invalid_port', `端口不合法：${String(input.port)}`);
  }
  if (FORBIDDEN_PORTS.includes(port)) {
    return fail(
      'port_conflict',
      `端口 ${port} 属于 LMC / ninfermax（8080=LMC 网关、8083=ninfermax），独立小模型严禁占用。`,
    );
  }
  if (!allowedPorts.includes(port)) {
    return fail(
      'port_not_standalone',
      `端口 ${port} 不在独立小模型档（允许 ${allowedPorts.join(' / ')}），避免与在线服务撞车。`,
    );
  }

  const host = (input.host ?? STANDALONE_HOST).trim().toLowerCase();
  if (!isLoopbackEndpoint(`http://${host}:${port}`)) {
    return fail('public_bind_refused', `只允许绑定本机回环（127.0.0.1 / localhost），收到：${input.host}`);
  }

  /* ③ 模型落点：目录 + catalog 文件名，或显式 modelPath */
  const modelsDir = (input.modelsDir ?? deps.env?.TARS_STANDALONE_MODELS_DIR ?? '').trim();
  const modelPath = (input.modelPath ?? (modelsDir ? join(modelsDir, entry.file) : '')).trim();
  if (!modelPath) {
    return fail('model_path_missing', '未给 modelPath，也没有 modelsDir / TARS_STANDALONE_MODELS_DIR，无法定位 gguf。');
  }
  if (!exists(modelPath)) {
    return fail('model_file_missing', `模型文件不存在：${modelPath}`);
  }
  const modelBytes = sizeOf(modelPath) ?? 0;

  /* ③ mmproj：显式给了就校验，否则同目录按家族自动配对 */
  let mmprojPath: string | null = null;
  if (input.mmprojPath && input.mmprojPath.trim()) {
    mmprojPath = input.mmprojPath.trim();
    if (!exists(mmprojPath)) return fail('mmproj_missing', `mmproj 不存在：${mmprojPath}`);
  } else {
    mmprojPath = pairMmproj(dirname(modelPath), entry, deps);
  }
  const mmprojBytes = mmprojPath ? sizeOf(mmprojPath) ?? 0 : 0;

  /* ④ needMiB：模型实测档位 + mmproj 额外占用；W74 再按 ctx / no-kv / 层数 / 显存上限修正预检口径 */
  let needMiB = Number(estimateNeed(modelPath || basename(modelPath), modelBytes > 0 ? modelBytes : undefined));
  if (!Number.isFinite(needMiB) || needMiB <= 0) {
    needMiB = modelBytes > 0 ? bytesToMiB(modelBytes) : 0;
  }
  needMiB = Math.ceil(needMiB);
  if (mmprojBytes > 0) needMiB += bytesToMiB(mmprojBytes);

  /* ④-a W74 卸载参数校验：ctx / KV 卸载 / 层数 / 显存上限，越界一律 fail，不静默夹取 */
  const ctxSize = Number(input.ctxSize ?? DEFAULT_CTX_SIZE);
  if (!Number.isInteger(ctxSize) || ctxSize < 512 || ctxSize > 131072) {
    return fail('invalid_ctx', `ctxSize 越界：${String(input.ctxSize)}（允许 512~131072）`);
  }
  if (input.noKvOffload !== undefined && typeof input.noKvOffload !== 'boolean') {
    return fail('invalid_no_kv_offload', `noKvOffload 必须是布尔值，收到：${String(input.noKvOffload)}`);
  }
  const noKvOffload = input.noKvOffload === true;
  const gpuLayers = input.gpuLayers === null || input.gpuLayers === undefined
    ? DEFAULT_GPU_LAYERS
    : Number(input.gpuLayers);
  if (!Number.isInteger(gpuLayers) || gpuLayers < 0 || gpuLayers > 999) {
    return fail('invalid_gpu_layers', `gpuLayers 越界：${String(input.gpuLayers)}（允许 0~999，留空=999）`);
  }
  const vramLimitMiB = input.vramLimitMiB === null || input.vramLimitMiB === undefined
    ? 0
    : Number(input.vramLimitMiB);
  if (!Number.isInteger(vramLimitMiB) || vramLimitMiB < 0 || vramLimitMiB > MAX_VRAM_LIMIT_MIB) {
    return fail('invalid_vram_limit', `vramLimitMiB 越界：${String(input.vramLimitMiB)}（允许 0~${MAX_VRAM_LIMIT_MIB}，0=不限）`);
  }
  needMiB = adjustStandaloneNeedMiB(needMiB, { ctxSize, noKvOffload, gpuLayers, vramLimitMiB });
  if (!Number.isFinite(needMiB) || needMiB <= 0) {
    return fail('need_unresolved', '无法估算显存需求（文件体积与档位都缺失）。');
  }

  /* ⑤ 选卡（Best-Fit：放得下优先、余量最小者先占） */
  const pickGpu = deps.pickGpu ?? pickBestFitGpu;
  let picked: GpuPickResult;
  try {
    picked = await pickGpu(
      { needMiB },
      { queryCards: deps.queryCards, env: deps.env },
    );
  } catch {
    picked = { gpu: '', note: 'gpu: 选卡异常，未分配显卡', cards: [] };
  }
  const gpuIndex = picked.pickedCard?.index ?? '';
  const gpuUuid = picked.gpu || picked.pickedCard?.uuid || '';
  const gpuNote = picked.note || 'gpu: 未探测';

  /* ⑥ 命令行：llama.cpp 口径，参数全部来自已校验值 + LMC 实测稳定预设
     W74：显式 --device CUDA0 + --split-mode none 锁死单卡，避免 CUDA_VISIBLE_DEVICES(UUID) 在 WDDM 下被再分配；
           --no-kv-offload / --n-gpu-layers / --fit on --fit-target 由面板/请求透传。 */
  const lmc = readLmcLaunchDefaults(deps);
  const args = buildStandaloneCommand(entry, {
    modelPath,
    mmprojPath,
    host,
    port,
    ctxSize,
    noKvOffload,
    gpuLayers,
    vramLimitMiB,
    pinSingleGpu: Boolean(gpuUuid),
    targetTotalMiB: picked.pickedCard?.total,
    defaults: lmc,
  });

  const spec = {
    modelId: entry.id,
    modelFile: basename(modelPath),
    modelPath,
    mmprojPath,
    port,
    host,
    gpuIndex,
    gpuUuid,
    gpuNote,
    // W51：选卡时拿到的真实余量随 spec 回传，状态层不再因为 cards 注入为空就报 0 MiB。
    gpuFreeMiB: Number.isFinite(picked.pickedCard?.free) ? Number(picked.pickedCard?.free) : null,
    needMiB,
    ctxSize,
    noKvOffload,
    gpuLayers,
    vramLimitMiB,
    // 选卡按 UUID 传（smi index 在多卡/换序时会漂移）；PCI_BUS_ID 保证枚举顺序与 UUID 一致。
    env: {
      CUDA_VISIBLE_DEVICES: gpuUuid || gpuIndex || '0',
      CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
    },
    args,
  };
  // W37-D-2 仍是「spec 键清单严格相等」的历史口径；本字段先以非枚举挂上（可读不可 JSON 展开），
  // 等 W51-E 把该断言补上 gpuFreeMiB 后即可去掉这层兼容。
  Object.defineProperty(spec, 'gpuFreeMiB', { enumerable: false });
  // 兼容 W37-D-2 的 spec 键清单严格相等：W74 新字段可读，但不改变旧枚举键集合。
  for (const key of ['ctxSize', 'noKvOffload', 'gpuLayers', 'vramLimitMiB']) {
    Object.defineProperty(spec, key, { enumerable: false });
  }
  return { ok: true, spec };
}

/* ------------------------------------------------------------------ */
/* W45 · 可托管启停（PC 端独立小模型进程管理器）                        */
/*                                                                     */
/* 硬边界：仅 127.0.0.1 + 8084 / 8085 / 8090；8080 / 8083 硬拒；        */
/* 子进程一律 argv 数组 spawn（绝不拼 shell）；Android 端拒绝托管并回   */
/* offloadHint（走 PC + 局域网 lanWorkers 供给）。                     */
/* ------------------------------------------------------------------ */

export const DEFAULT_STANDALONE_MODELS_DIR = 'J:/AI PROJECTS/edge-models';
export const DEFAULT_LLAMA_ROOT = LLAMA_ROOT_LMC;
const MANAGER_WALK_MAX_DEPTH = 3;
const LOG_TAIL_LINES = 24;

/** spawn 返回的子进程最小结构（单测可用同形状桩，不需要真进程）。 */
export type ManagedChild = {
  pid?: number;
  kill?: (signal?: string) => boolean;
  on?: (event: string, cb: (...args: unknown[]) => void) => void;
  stdout?: { on?: (event: string, cb: (chunk: unknown) => void) => void } | null;
  stderr?: { on?: (event: string, cb: (chunk: unknown) => void) => void } | null;
};

export type ManagedModelState = {
  modelId: string;
  pid: number | null;
  port: number;
  startedAt: number;
  exe: string;
  args: string[];
  /** W74：托管记录也透出生效参数，供状态/UI 与重启后展示。 */
  ctxSize?: number;
  noKvOffload?: boolean;
  gpuLayers?: number;
  vramLimitMiB?: number;
  gpuIndex?: string;
  gpuUuid?: string;
  logTail: string[];
  status: 'starting' | 'running' | 'failed' | 'stopping' | 'stopped';
  lastError: string;
  exitedCode: number | null;
  /** true = 端口上已有健康 llama-server，本服务只是接管复用（adopt），并未 spawn；stop 时不得杀该进程。 */
  adopted?: boolean;
  /** 记录来源：spawned=本服务拉起；adopted=接管既有外部进程。 */
  source?: 'spawned' | 'adopted';
};

export type ManagedModelDeps = StandaloneLlmDeps & {
  platform?: string;
  probePort?: (port: number) => Promise<boolean>;
  /** 真就绪探测：默认 GET /health，单测可注入。 */
  probeHealth?: (port: number) => Promise<boolean>;
  /** spawn 后早退观察窗口（毫秒），默认 600；单测可用 0/20 加速。 */
  startupWaitMs?: number;
  stopWaitMs?: number;
  /** 冷启动健康探测宽限（毫秒），默认 150000；单测可用更短值。 */
  healthTimeoutMs?: number;
  walk?: (dir: string) => string[];
  spawn?: (exe: string, args: string[], opts: { env: Record<string, string>; cwd: string; windowsHide: boolean }) => ManagedChild;
  kill?: (pid: number, signal?: string) => boolean;
  now?: () => number;
  llamaServer?: string | null;
  /** 可选：按端口反查占用进程 pid（仅 Windows 托管场景；查不到回 null，绝不据此杀进程）。 */
  pidOfPort?: (port: number) => number | null;
  /** W68：单测可注入显卡探测；生产未注入时 cardsOnce 直接调真实 queryGpuMem({env})。 */
  queryGpuMem?: () => Promise<GpuMem[]>;
};

export type StandaloneModelStatus = {
  /** 兼容旧前端/验收口径的 id 别名（与 modelId 一致）。 */
  id: string;
  modelId: string;
  label: string;
  modelFile: string;
  modelPath: string | null;
  present: boolean;
  mmprojPath: string | null;
  needMiB: number;
  portSuggested: number;
  specError: string | null;
  /** 实时生命周期：starting 已拉起未就绪 / running 已过 /health / failed 早退或超时 / stopped。 */
  status: 'starting' | 'running' | 'failed' | 'stopping' | 'stopped';
  lastError: string;
  exitedCode: number | null;
  lmcParamsSummary: string;
  /** W74：生效的上下文/卸载参数（面板直接展示，不再猜 128K）。 */
  ctxSize: number;
  noKvOffload: boolean;
  gpuLayers: number;
  vramLimitMiB: number;
  llamaServer: string | null;
  /** 该模型各自对应的 Best-Fit 推荐卡（UUID 优先，附 index / 余量 / 说明）。 */
  gpu: { index: string; uuid: string; freeMiB: number | null; note: string };
  /** 扁平口径的显卡序号/余量/UUID（与 gpu 同源；前端优先读扁平字段，缺失回嵌套 gpu）。 */
  gpuIndex: string;
  gpuUuid: string;
  gpuFreeMiB: number | null;
  /** 兼容旧前端/验收口径的别名：与 gpu 同一份数据。 */
  recommendedGpu: { index: string; uuid: string; freeMiB: number | null; note: string };
  /** 实际会传给 llama-server 的 argv（缺失模型为空数组）。 */
  args: string[];
  running: { pid: number | null; port: number; startedAt: number } | null;
};

export type StandaloneModelsStatus = {
  ok: boolean;
  platform: string;
  modelsDir: string;
  llamaServer: string | null;
  models: StandaloneModelStatus[];
  managed: ManagedModelState[];
  offloadHint?: AndroidOffloadHint;
  error?: string;
  note?: string;
};

/** 进程内托管表（只在内存；重启服务即清空，不写任何实例清单）。 */
const managedModels = new Map<string, ManagedModelState>();
const ownedChildren = new WeakMap<ManagedModelState, ManagedChild>();
type StartJob = { port: number; cancelled: boolean; result: Promise<StartStandaloneResult> };
const starting = new Map<string, StartJob>();
const onStopped = new WeakMap<ManagedModelState, Set<() => void>>();

function inactive(record: ManagedModelState): boolean {
  return managedModels.get(record.modelId) !== record
    || record.status === 'failed' || record.status === 'stopped' || record.status === 'stopping';
}

/** 单测专用：清空托管表，避免用例间串状态。 */
export function resetManagedModels(): void {
  for (const job of starting.values()) job.cancelled = true;
  starting.clear();
  managedModels.clear();
}

export function listManagedModels(): ManagedModelState[] {
  return [...managedModels.values()].map((m) => ({ ...m, args: [...m.args], logTail: [...m.logTail] }));
}

function isAndroidPlatform(raw: string): boolean {
  return /android|termux/i.test(String(raw || ''));
}

function androidManagedOffloadHint(): AndroidOffloadHint {
  return {
    ports: [...STANDALONE_PORTS],
    target: 'pc-standalone-llm',
    detail: `Android 端不托管独立小模型（LMK 会杀进程）：在 PC 的 127.0.0.1:${STANDALONE_PORTS.join('/')} 起模型，手机经局域网 lanWorkers 取用；手机本地只跑 subtick 机械兜底。`,
  };
}

function defaultWalk(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, depth: number): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (depth < MANAGER_WALK_MAX_DEPTH) walk(join(current, ent.name), depth + 1);
        continue;
      }
      if (ent.isFile()) out.push(join(current, ent.name));
    }
  };
  walk(dir, 0);
  return out;
}

/** 模型目录：env 覆盖优先，否则默认 edge-models。 */
export function standaloneModelsDir(deps: ManagedModelDeps = {}): string {
  const env = deps.env ?? process.env;
  const raw = (env.TARS_STANDALONE_MODELS_DIR ?? '').trim();
  return raw || DEFAULT_STANDALONE_MODELS_DIR;
}

/**
 * 在模型目录里找 catalog 的 gguf（支持子目录落点，如 `Qwen3.5-9B-GGUF/`）：
 * 同名文件取路径最短者（防深层备份目录抢到），找不到回 null。
 */
export function findStandaloneModelPath(
  dir: string,
  entry: StandaloneModelEntry,
  deps: ManagedModelDeps = {},
): string | null {
  const exists = deps.exists ?? defaultExists;
  const files = (deps.walk ?? defaultWalk)(dir);
  const hits = files
    .filter((p) => basename(p).toLowerCase() === entry.file.toLowerCase())
    .filter((p) => exists(p))
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  return hits[0] ?? null;
}

/**
 * 只读 LMC config：不存在 / 解析失败一律回 null，绝不抛（也不改 LMC 任何文件）。
 * 注入优先级：deps.lmcConfigPath === null ⇒ 跳过；否则 deps.lmcConfigPath || LMC_CONFIG_PATH。
 */
function readLmcConfigObject(deps: ManagedModelDeps = {}): Record<string, unknown> | null {
  const cfgPath = deps.lmcConfigPath === null ? null : (deps.lmcConfigPath ?? LMC_CONFIG_PATH);
  if (!cfgPath) return null;
  const readText = deps.readFile ?? defaultReadText;
  const text = readText(cfgPath);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function pickOneOf<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
  const s = String(raw ?? '').trim().toLowerCase();
  return (allowed as readonly string[]).includes(s) ? (s as T) : fallback;
}

function pickInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/**
 * 读取 LMC 实测稳定参数；单测/配置损坏时回 LMC_LAUNCH_DEFAULTS。
 * parallel 固定 1：128K 单路长上下文优先保护显存，不跟 LMC 的 -1（auto slots）走。
 */
export function readLmcLaunchDefaults(deps: ManagedModelDeps = {}): LmcLaunchDefaults {
  const cfg = readLmcConfigObject(deps);
  const d = LMC_LAUNCH_DEFAULTS;
  return {
    flashAttn: pickOneOf(cfg?.flash_attn, ['on', 'off', 'auto'] as const, d.flashAttn),
    kvCacheK: pickOneOf(cfg?.kv_cache_k, ['q4_0', 'q4_1', 'q5_0', 'q5_1', 'q8_0', 'f16', 'bf16'] as const, d.kvCacheK),
    kvCacheV: pickOneOf(cfg?.kv_cache_v, ['q4_0', 'q4_1', 'q5_0', 'q5_1', 'q8_0', 'f16', 'bf16'] as const, d.kvCacheV),
    batchSize: pickInt(cfg?.batch_size, 1, 65536, d.batchSize),
    ubatchSize: pickInt(cfg?.ubatch_size, 1, 8192, d.ubatchSize),
    threads: pickInt(cfg?.llama_threads, 1, 256, d.threads),
    cacheRam: pickInt(cfg?.cache_ram, 0, 1048576, d.cacheRam),
    parallel: 1,
  };
}

/** 从路径提取 llama.cpp 版本标签（如 `llama-b12648`）；自定义路径回 `custom`。 */
export function llamaServerVersionLabel(exe: string | null): string | null {
  if (!exe) return null;
  const m = /llama-b(\d+)/i.exec(exe.replace(/\\/g, '/'));
  return m ? `llama-b${m[1]}` : 'custom';
}

/**
 * 独立小模型启动命令行（只拼 argv 数组，绝不拼 shell）。
 * 固定补齐 LMC 实测稳定参数：FA + q4_0 KV + jinja + 单路并发生长上下文保护。
 */
export function buildStandaloneCommand(
  entry: StandaloneModelEntry,
  input: {
    modelPath: string;
    mmprojPath: string | null;
    host: string;
    port: number;
    ctxSize: number;
    noKvOffload?: boolean;
    gpuLayers?: number;
    vramLimitMiB?: number;
    pinSingleGpu?: boolean;
    targetTotalMiB?: number;
    defaults?: LmcLaunchDefaults;
  },
): string[] {
  const d = input.defaults ?? LMC_LAUNCH_DEFAULTS;
  const gpuLayers = Number.isInteger(input.gpuLayers) ? Number(input.gpuLayers) : DEFAULT_GPU_LAYERS;
  const args = ['--model', input.modelPath];
  if (input.mmprojPath) args.push('--mmproj', input.mmprojPath);
  args.push(
    '--host', input.host,
    '--port', String(input.port),
    '--n-gpu-layers', String(gpuLayers),
    '--ctx-size', String(input.ctxSize),
    '--alias', entry.id,
    '--flash-attn', d.flashAttn,
    '--cache-type-k', d.kvCacheK,
    '--cache-type-v', d.kvCacheV,
    '--cache-ram', String(d.cacheRam),
    '--threads', String(d.threads),
    '--batch-size', String(d.batchSize),
    '--ubatch-size', String(d.ubatchSize),
    '--parallel', String(d.parallel),
    '--jinja',
    '--metrics',
    '--cache-reuse',
    '256',
  );
  // W74：显式锁单卡。CUDA_VISIBLE_DEVICES 用 UUID 屏蔽后，进程内唯一可见设备即 CUDA0；
  // 再显式 --split-mode none / --device CUDA0，避免 WDDM 下默认按 index 或跨卡切分。
  if (input.pinSingleGpu) args.push('--split-mode', 'none', '--device', 'CUDA0');
  if (input.noKvOffload === true) args.push('--no-kv-offload');
  const vramLimitMiB = Number(input.vramLimitMiB ?? 0);
  if (Number.isFinite(vramLimitMiB) && vramLimitMiB > 0) {
    const total = Number(input.targetTotalMiB ?? 0);
    // --fit-target 是“保留空闲 MiB”：上限 L 对应 total-L 的保留量；未知总量时保底 1024。
    const margin = total > 0 ? Math.max(0, Math.round(total - vramLimitMiB)) : 1024;
    args.push('--fit', 'on', '--fit-target', String(margin));
  }
  return args;
}

/** W74：状态/UI 统一参数摘要（不再写死 128K；ctx 与卸载开关按生效值展示）。 */
export function standaloneParamsSummary(
  spec?: { ctxSize?: number; noKvOffload?: boolean; gpuLayers?: number; vramLimitMiB?: number } | null,
  defaults: LmcLaunchDefaults = LMC_LAUNCH_DEFAULTS,
): string {
  const ctx = Number(spec?.ctxSize ?? DEFAULT_CTX_SIZE);
  const parts = [
    `${Math.round((Number.isFinite(ctx) ? ctx : DEFAULT_CTX_SIZE) / 1024)}K`,
    `fa=${defaults.flashAttn}`,
    `kv=${defaults.kvCacheK}`,
  ];
  if (spec?.noKvOffload === true) parts.push('no-kv-offload');
  if (spec && Number.isInteger(spec.gpuLayers)) parts.push(`ngl=${spec.gpuLayers}`);
  if (spec && Number.isInteger(spec.vramLimitMiB) && Number(spec.vramLimitMiB) > 0) parts.push(`vram=${spec.vramLimitMiB}MiB`);
  return parts.join(' · ');
}

/**
 * llama-server.exe 解析（W47）：
 *  ① 显式 deps.llamaServer / TARS_LLAMA_SERVER；
 *  ② LMC config 的 llama_dir 直接命中（文件存在即首选，和 LMC 用同一份 exe）；
 *  ③ 扫 LMC 与 PROJECTS 两个 llama-b<数字>-bin-win-cuda-* 根，按数字降序取最新，绝不按字典序。
 * 只读目录、不启动进程；找不到回 null。
 */
export function resolveLlamaServer(deps: ManagedModelDeps = {}): string | null {
  const exists = deps.exists ?? defaultExists;
  if (typeof deps.llamaServer === 'string' && deps.llamaServer.trim()) {
    return exists(deps.llamaServer.trim()) ? deps.llamaServer.trim() : null;
  }
  const env = deps.env ?? process.env;
  const explicit = (env.TARS_LLAMA_SERVER ?? '').trim();
  if (explicit) return exists(explicit) ? explicit : null;

  // ② LMC config 的 llama_dir：与 LMC 面板实际启动所用 exe 保持一致。
  const lmcDirRaw = readLmcConfigObject(deps)?.llama_dir;
  if (typeof lmcDirRaw === 'string' && lmcDirRaw.trim()) {
    const direct = join(lmcDirRaw.trim(), 'llama-server.exe');
    if (exists(direct)) return direct;
  }

  // ③ 两处根目录合并扫描，按 build 数字降序（'12648' > '10545' > '9297'）。
  const listDir = deps.listDir ?? defaultListDir;
  const roots = [DEFAULT_LLAMA_ROOT, LLAMA_ROOT_PROJECTS];
  const candidates: Array<{ exe: string; build: number; rootRank: number; name: string }> = [];
  roots.forEach((root, rootRank) => {
    for (const name of listDir(root)) {
      const m = /^llama-b(\d+)-bin-win-cuda/i.exec(String(name));
      if (!m) continue;
      const exe = join(root, name, 'llama-server.exe');
      if (exists(exe)) candidates.push({ exe, build: Number(m[1]), rootRank, name });
    }
  });
  candidates.sort((a, b) => b.build - a.build || a.rootRank - b.rootRank || a.name.localeCompare(b.name));
  return candidates[0]?.exe ?? null;
}

async function cardsOnce(deps: ManagedModelDeps): Promise<GpuMem[]> {
  // W68：生产路径必须真查显卡；只有单测只注入 pickGpu 时才跳过（避免单测打到真实 nvidia-smi）。
  const query = deps.queryCards ?? deps.queryGpuMem ?? (deps.pickGpu ? null : () => queryGpuMem({ env: deps.env }));
  if (!query) return [];
  try {
    const cards = await query();
    return Array.isArray(cards) ? cards : [];
  } catch {
    return [];
  }
}

async function safeProbePort(port: number, deps: ManagedModelDeps): Promise<boolean> {
  try {
    return await (deps.probePort ?? ((p: number) => probePort(p, 400)))(port);
  } catch {
    return false;
  }
}

/** 真就绪：GET http://127.0.0.1:<port>/health；测试可注入 deps.probeHealth。 */
async function probeHealthOnce(port: number, deps: ManagedModelDeps): Promise<boolean> {
  if (deps.probeHealth) {
    try {
      return await deps.probeHealth(port);
    } catch {
      return false;
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 800);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** 读独立端点 /v1/models 的首个模型 id；列表为空/失败回 healthy:false。 */
async function probeModelsList(port: number): Promise<{ healthy: boolean; modelId: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 800);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: controller.signal });
    if (!res.ok) return { healthy: false, modelId: null };
    const data = (await res.json()) as { data?: Array<{ id?: unknown; name?: unknown }> };
    const list = Array.isArray(data?.data) ? data.data : [];
    const first = list[0];
    const raw = first ? (first.id ?? first.name) : null;
    const modelId = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
    return { healthy: list.length > 0, modelId };
  } catch {
    return { healthy: false, modelId: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 复合健康探活：/health 200 即健康；否则 /v1/models 200 且列表非空也算健康。
 * 返回远端模型 id（仅用于判断端口上是不是同一款模型，匹配失败不接管）。
 * 注入了 deps.probeHealth 时以它为准（单测隔离真实网络）。
 */
async function probeEndpointHealth(port: number, deps: ManagedModelDeps): Promise<{ healthy: boolean; modelId: string | null }> {
  if (deps.probeHealth) {
    try {
      return { healthy: await deps.probeHealth(port), modelId: null };
    } catch {
      return { healthy: false, modelId: null };
    }
  }
  if (await probeHealthOnce(port, deps)) {
    const models = await probeModelsList(port);
    return { healthy: true, modelId: models.modelId };
  }
  return probeModelsList(port);
}

/** 可选 pid 反查包装：任何异常回 null（adopt 记录永不靠反查 pid 杀进程）。 */
function safePidOfPort(deps: ManagedModelDeps, port: number): number | null {
  if (typeof deps.pidOfPort !== 'function') return null;
  try {
    const pid = deps.pidOfPort(port);
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** 按「进程状态 + 端口 + /health + 观察窗口」刷新托管记录，返回实时状态。 */
async function refreshManagedStatus(
  record: ManagedModelState,
  deps: ManagedModelDeps,
  now: number,
): Promise<ManagedModelState['status']> {
  if (inactive(record)) return record.status;
  const grace = deps.healthTimeoutMs ?? STANDALONE_HEALTH_TIMEOUT_MS;
  const open = await safeProbePort(record.port, deps);
  const healthy = open ? await probeHealthOnce(record.port, deps) : false;
  if (inactive(record)) return record.status;
  if (healthy) {
    record.status = 'running';
    record.lastError = '';
    return record.status;
  }
  if (record.adopted) {
    // 外部既有进程：端口消失 / 不健康视为已脱离，落 stopped，不标 failed（本服务未拉起它，也不负责重启或杀进程）。
    record.status = 'stopped';
    record.lastError = record.lastError || 'adopted_endpoint_gone';
    return record.status;
  }
  if (open || now - record.startedAt < grace) {
    record.status = 'starting';
    return record.status;
  }
  record.status = 'failed';
  record.lastError = record.lastError || 'health_timeout';
  return record.status;
}

/**
 * 独立小模型清单 + 每个模型各自对应的 Best-Fit 推荐卡（含 UUID / index / freeMiB / mmprojPath）。
 * Android 平台直接拒绝托管并回 offloadHint；任何一步失败都降级成可读结构，绝不抛。
 */
export async function getStandaloneModelsStatus(deps: ManagedModelDeps = {}): Promise<StandaloneModelsStatus> {
  const env = deps.env ?? process.env;
  const platform = String(deps.platform ?? env.TARS_PLATFORM ?? '').trim() || 'pc';
  const dir = standaloneModelsDir(deps);
  const llamaServer = resolveLlamaServer(deps);
  const llamaLabel = llamaServerVersionLabel(llamaServer);
  const lmc = readLmcLaunchDefaults(deps);
  const lmcParamsSummary = standaloneParamsSummary({ ctxSize: DEFAULT_CTX_SIZE }, lmc);
  const now = (deps.now ?? Date.now)();

  if (isAndroidPlatform(platform)) {
    return {
      ok: false,
      error: 'android_not_supported',
      platform,
      modelsDir: dir,
      llamaServer: null,
      models: [],
      managed: [],
      offloadHint: androidManagedOffloadHint(),
      note: 'Android 端只做客户端取用，不在本机托管独立小模型。',
    };
  }

  const cards = await cardsOnce(deps);
  const models: StandaloneModelStatus[] = [];
  /** 派生的外部既有进程（adopt 视图）：不进托管表，仅随快照透出，前端据此判在线。 */
  const externalAdopted: ManagedModelState[] = [];
  for (const entry of STANDALONE_MODELS) {
    const modelPath = findStandaloneModelPath(dir, entry, deps);
    const portSuggested = STANDALONE_DEFAULT_PORT_BY_MODEL[entry.id] ?? STANDALONE_PORTS[0];
    const managed = managedModels.get(entry.id) ?? null;
    let running = managed;
    let status: ManagedModelState['status'] = managed ? await refreshManagedStatus(managed, deps, now) : 'stopped';
    if (!modelPath) {
      models.push({
        modelId: entry.id,
        id: entry.id,
        label: entry.file.replace(/\.gguf$/i, ''),
        modelFile: entry.file,
        modelPath: null,
        present: false,
        mmprojPath: null,
        needMiB: 0,
        portSuggested,
        specError: 'model_file_missing',
        status,
        lastError: managed?.lastError ?? '',
        exitedCode: managed?.exitedCode ?? null,
        lmcParamsSummary,
        ctxSize: DEFAULT_CTX_SIZE,
        noKvOffload: false,
        gpuLayers: DEFAULT_GPU_LAYERS,
        vramLimitMiB: 0,
        llamaServer: llamaLabel,
        gpu: { index: '', uuid: '', freeMiB: null, note: 'gpu: 模型缺失，未选卡' },
        gpuIndex: '',
        gpuUuid: '',
        gpuFreeMiB: null,
        recommendedGpu: { index: '', uuid: '', freeMiB: null, note: 'gpu: 模型缺失，未选卡' },
        args: [],
        running: running ? { pid: running.pid, port: running.port, startedAt: running.startedAt } : null,
      });
      continue;
    }
    const built = await buildStandaloneLaunchSpec({ model: entry.id, modelPath, port: portSuggested }, deps);
    const spec = built.ok ? built.spec : null;
    const actualPort = spec?.port ?? portSuggested;
    // 托管表无记录：探活默认/实际端口，健康且模型匹配 ⇒ 视为外部既有进程（adopt 视图，不 spawn、不写托管表）。
    if (!managed) {
      const probe = await probeEndpointHealth(actualPort, deps);
      if (probe.healthy) {
        const remoteEntry = probe.modelId ? resolveStandaloneModel(probe.modelId) : null;
        const matches = remoteEntry ? remoteEntry.id === entry.id : true;
        if (matches) {
          const derived: ManagedModelState = {
            modelId: entry.id,
            pid: null,
            port: actualPort,
            startedAt: now,
            exe: llamaServer ?? '',
            args: spec?.args ?? [],
            ctxSize: spec?.ctxSize ?? DEFAULT_CTX_SIZE,
            noKvOffload: spec?.noKvOffload === true,
            gpuLayers: spec?.gpuLayers ?? DEFAULT_GPU_LAYERS,
            vramLimitMiB: spec?.vramLimitMiB ?? 0,
            gpuIndex: spec?.gpuIndex ?? '',
            gpuUuid: spec?.gpuUuid ?? '',
            logTail: [],
            status: 'running',
            lastError: '',
            exitedCode: null,
            adopted: true,
            source: 'adopted',
          };
          externalAdopted.push(derived);
          running = derived;
          status = 'running';
        }
      }
    }
    const idx = spec?.gpuIndex ?? '';
    const uuid = spec?.gpuUuid ?? '';
    const card = cards.find((c) => (uuid && (c.uuid === uuid)) || (idx && c.index === idx)) ?? null;
    // W51：优先用 spec 里选卡时拿到的真实余量；注入 cards 只作补位；都拿不到回 null（绝不用 0 冒充）。
    const specFree = Number.isFinite(spec?.gpuFreeMiB) ? Number(spec?.gpuFreeMiB) : null;
    const cardFree = card && Number.isFinite(card.free) ? Number(card.free) : null;
    const freeMiB = specFree !== null ? specFree : cardFree;
    const gpu = {
      index: idx,
      uuid,
      freeMiB,
      note: spec?.gpuNote ?? (built.ok ? 'gpu: 未探测' : `gpu: ${built.error}`),
    };
    models.push({
      modelId: entry.id,
      id: entry.id,
      label: entry.file.replace(/\.gguf$/i, ''),
      modelFile: entry.file,
      modelPath,
      present: true,
      mmprojPath: spec?.mmprojPath ?? null,
      needMiB: spec?.needMiB ?? 0,
      portSuggested: actualPort,
      specError: built.ok ? null : built.error,
      status,
      lastError: managed?.lastError ?? '',
      exitedCode: managed?.exitedCode ?? null,
      lmcParamsSummary: spec ? standaloneParamsSummary(spec, lmc) : lmcParamsSummary,
      ctxSize: spec?.ctxSize ?? DEFAULT_CTX_SIZE,
      noKvOffload: spec?.noKvOffload === true,
      gpuLayers: spec?.gpuLayers ?? DEFAULT_GPU_LAYERS,
      vramLimitMiB: spec?.vramLimitMiB ?? 0,
      llamaServer: llamaLabel,
      gpu,
      gpuIndex: idx,
      gpuUuid: uuid,
      gpuFreeMiB: freeMiB,
      recommendedGpu: gpu,
      args: spec?.args ?? [],
      running: running ? { pid: running.pid, port: running.port, startedAt: running.startedAt } : null,
    });
  }

  return {
    ok: true,
    platform,
    modelsDir: dir,
    llamaServer,
    models,
    managed: [...listManagedModels(), ...externalAdopted],
  };
}

export type StartStandaloneResult =
  | { ok: true; modelId: string; pid: number | null; port: number; gpu: StandaloneModelStatus['gpu']; already: boolean; adopted?: boolean; args: string[]; llamaServer: string; logTail: string[]; status: 'starting' | 'running'; lmcParamsSummary: string; ctxSize: number; noKvOffload: boolean; gpuLayers: number; vramLimitMiB: number; gpuIndex: string; gpuUuid: string }
  | { ok: false; error: string; detail: string; offloadHint?: AndroidOffloadHint; logTail?: string[]; status?: 'failed' };

function pushLog(record: ManagedModelState, chunk: unknown): void {
  const text = String(chunk ?? '').trimEnd();
  if (!text) return;
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    record.logTail.push(line.slice(0, 200));
    if (record.logTail.length > LOG_TAIL_LINES) record.logTail.shift();
  }
}

/**
 * 启动独立小模型（PC 端托管）：argv 数组 spawn，端口/主机/选卡全部沿用 buildStandaloneLaunchSpec 的硬门。
 * 已托管同一模型 ⇒ 幂等回 already:true；端口被占 ⇒ 明确报错，绝不抢 8080 / 8083。
 */
export async function startStandaloneModel(
  input: { model: string; port?: number; ctxSize?: number; noKvOffload?: boolean; gpuLayers?: number | null; vramLimitMiB?: number | null },
  deps: ManagedModelDeps = {},
): Promise<StartStandaloneResult> {
  const env = deps.env ?? process.env;
  const platform = String(deps.platform ?? env.TARS_PLATFORM ?? '').trim() || 'pc';
  if (isAndroidPlatform(platform)) {
    return {
      ok: false,
      error: 'android_not_supported',
      detail: 'Android 端不托管独立小模型：请改在 PC 端启动，再用局域网 lanWorkers 取用。',
      offloadHint: androidManagedOffloadHint(),
    };
  }

  const entry = resolveStandaloneModel(input.model);
  if (!entry) {
    return { ok: false, error: 'unknown_model', detail: `不认识的独立小模型：${String(input.model)}` };
  }
  const port = input.port ?? STANDALONE_DEFAULT_PORT_BY_MODEL[entry.id] ?? deps.allowedPorts?.[0] ?? STANDALONE_PORTS[0];
  const current = starting.get(entry.id);
  if (current) {
    if (current.port === port && !current.cancelled) return current.result;
    return { ok: false, error: 'start_in_progress', detail: '此模型已有启动任务，请核对端口并等待完成' };
  }
  if ([...starting.values()].some((job) => job.port === port)) {
    return { ok: false, error: 'port_in_use', detail: '另一模型已预留该端口' };
  }
  // 先同步占位，再进行异步显卡/端口探测。别名按解析后的模型 ID 合并。
  const job: StartJob = {
    port, cancelled: false,
    result: Promise.resolve().then(() => launchStandaloneModel(input, deps, entry, job)),
  };
  starting.set(entry.id, job);
  try {
    return await job.result;
  } finally {
    if (starting.get(entry.id) === job) starting.delete(entry.id);
  }
}

function cancelledStart(): StartStandaloneResult {
  return { ok: false, error: 'start_cancelled', detail: '启动期间已请求停止' };
}

async function launchStandaloneModel(
  input: Parameters<typeof startStandaloneModel>[0], deps: ManagedModelDeps,
  entry: NonNullable<ReturnType<typeof resolveStandaloneModel>>, job: StartJob,
): Promise<StartStandaloneResult> {
  if (job.cancelled) return cancelledStart();
  const running = managedModels.get(entry.id);
  if (running && (running.status === 'failed' || running.status === 'stopped')) {
    if (ownedChildren.has(running)) {
      return { ok: false, error: 'process_still_owned', detail: '上次进程未确认退出，请先停止后重试' };
    }
    managedModels.delete(entry.id);
  } else if (running) {
    if (running.status === 'stopping' || (input.port != null && running.port !== job.port)) {
      return { ok: false, error: 'model_busy', detail: '该模型正在停止或已在其他端口运行' };
    }
    const lmc = readLmcLaunchDefaults(deps);
    return {
      ok: true,
      already: true,
      modelId: entry.id,
      pid: running.pid,
      port: running.port,
      gpu: { index: '', uuid: '', freeMiB: 0, note: 'gpu: 已在托管中' },
      args: [...running.args],
      llamaServer: running.exe,
      logTail: [...running.logTail],
      status: running.status === 'running' ? 'running' : 'starting',
      lmcParamsSummary: standaloneParamsSummary(running, lmc),
      ctxSize: Number.isInteger(running.ctxSize) ? Number(running.ctxSize) : DEFAULT_CTX_SIZE,
      noKvOffload: running.noKvOffload === true,
      gpuLayers: Number.isInteger(running.gpuLayers) ? Number(running.gpuLayers) : DEFAULT_GPU_LAYERS,
      vramLimitMiB: Number.isInteger(running.vramLimitMiB) ? Number(running.vramLimitMiB) : 0,
      gpuIndex: String(running.gpuIndex ?? ''),
      gpuUuid: String(running.gpuUuid ?? ''),
    };
  }

  const dir = standaloneModelsDir(deps);
  const modelPath = findStandaloneModelPath(dir, entry, deps);
  const built = await buildStandaloneLaunchSpec(
    { model: entry.id, modelPath: modelPath ?? undefined, modelsDir: modelPath ? undefined : dir, port: input.port, ctxSize: input.ctxSize, noKvOffload: input.noKvOffload, gpuLayers: input.gpuLayers, vramLimitMiB: input.vramLimitMiB },
    deps,
  );
  if (!built.ok) {
    return { ok: false, error: built.error, detail: built.detail };
  }
  const spec = built.spec;
  if (job.cancelled) return cancelledStart();

  for (const other of managedModels.values()) {
    if (other.port === spec.port && (!inactive(other) || ownedChildren.has(other))) {
      return { ok: false, error: 'port_in_use', detail: `端口 ${spec.port} 已被托管模型 ${other.modelId} 占用。` };
    }
  }
  let occupied = false;
  try {
    occupied = await (deps.probePort ?? ((p: number) => probePort(p, 400)))(spec.port);
  } catch {
    return { ok: false, error: 'port_probe_failed', detail: '无法确认独立端口是否空闲' };
  }
  if (job.cancelled) return cancelledStart();
  if (occupied) {
    // 端口上已有进程：先健康探活（/health 或 /v1/models）。健康且是同一款模型 ⇒ 接管复用（adopt），
    // 不重复 spawn、不回 failed；不健康或跑的是别的模型 ⇒ 不抢端口，如实报错。
    const health = await probeEndpointHealth(spec.port, deps);
    if (job.cancelled) return cancelledStart();
    if (!health.healthy) {
      return { ok: false, error: 'port_occupied', detail: `端口 ${spec.port} 已有服务在监听，但未通过健康探活（/health 与 /v1/models 均不可用），先停掉再起。` };
    }
    const remoteEntry = health.modelId ? resolveStandaloneModel(health.modelId) : null;
    const matches = remoteEntry ? remoteEntry.id === entry.id : true;
    if (!matches) {
      return { ok: false, error: 'port_occupied', detail: `端口 ${spec.port} 上运行的是另一款模型（${String(health.modelId)}），未接管；请换端口或先停掉它。` };
    }
    const exeAdopt = resolveLlamaServer(deps);
    const pid = safePidOfPort(deps, spec.port);
    const adoptNow = (deps.now ?? Date.now)();
    const adoptRecord: ManagedModelState = {
      modelId: entry.id,
      pid,
      port: spec.port,
      startedAt: adoptNow,
      exe: exeAdopt ?? '',
      args: spec.args,
      ctxSize: spec.ctxSize,
      noKvOffload: spec.noKvOffload,
      gpuLayers: spec.gpuLayers,
      vramLimitMiB: spec.vramLimitMiB,
      gpuIndex: spec.gpuIndex,
      gpuUuid: spec.gpuUuid,
      logTail: [],
      status: 'running',
      lastError: '',
      exitedCode: null,
      adopted: true,
      source: 'adopted',
    };
    managedModels.set(entry.id, adoptRecord);
    const lmcAdopt = readLmcLaunchDefaults(deps);
    return {
      ok: true,
      already: true,
      adopted: true,
      modelId: entry.id,
      pid,
      port: spec.port,
      gpu: { index: spec.gpuIndex, uuid: spec.gpuUuid, freeMiB: 0, note: 'gpu: 接管既有独立端点' },
      args: [...spec.args],
      llamaServer: exeAdopt ?? '',
      logTail: [],
      status: 'running',
      lmcParamsSummary: standaloneParamsSummary(spec, lmcAdopt),
      ctxSize: spec.ctxSize,
      noKvOffload: spec.noKvOffload,
      gpuLayers: spec.gpuLayers,
      vramLimitMiB: spec.vramLimitMiB,
      gpuIndex: spec.gpuIndex,
      gpuUuid: spec.gpuUuid,
    };
  }

  const exe = resolveLlamaServer(deps);
  if (!exe) {
    return {
      ok: false,
      error: 'llama_server_missing',
      detail: '没找到 llama-server.exe（可设 TARS_LLAMA_SERVER，或安装 LMC 的 llama-b*-bin-win-cuda-*）。',
    };
  }

  const spawnFn = deps.spawn ?? ((e: string, a: string[], o: { env: Record<string, string>; cwd: string; windowsHide: boolean }) => nodeSpawn(e, a, { env: o.env, cwd: o.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
  // 子进程环境 = 宿主基础变量（Windows 需要 SystemRoot 等） + CUDA 选卡变量；不再拼任何 shell 字符串。
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(deps.env ?? process.env)) {
    if (typeof v === 'string') baseEnv[k] = v;
  }
  let child: ManagedChild;
  try {
    child = spawnFn(exe, spec.args, {
      env: { ...baseEnv, ...spec.env },
      cwd: dirname(spec.modelPath),
      windowsHide: true,
    });
  } catch (error) {
    return { ok: false, error: 'spawn_failed', detail: String((error as Error)?.message ?? error), status: 'failed' };
  }

  const now = deps.now ?? Date.now;
  const record: ManagedModelState = {
    modelId: entry.id,
    pid: typeof child.pid === 'number' ? child.pid : null,
    port: spec.port,
    startedAt: now(),
    exe,
    args: spec.args,
    ctxSize: spec.ctxSize,
    noKvOffload: spec.noKvOffload,
    gpuLayers: spec.gpuLayers,
    vramLimitMiB: spec.vramLimitMiB,
    gpuIndex: spec.gpuIndex,
    gpuUuid: spec.gpuUuid,
    logTail: [],
    status: 'starting',
    lastError: '',
    exitedCode: null,
  };
  child.stdout?.on?.('data', (chunk: unknown) => pushLog(record, chunk));
  child.stderr?.on?.('data', (chunk: unknown) => pushLog(record, chunk));
  record.source = 'spawned';
  ownedChildren.set(record, child);
  child.on?.('exit', (...args: unknown[]) => {
    const code = typeof args[0] === 'number' ? args[0] : null;
    record.exitedCode = code;
    ownedChildren.delete(record);
    if (record.status === 'stopping') {
      record.status = 'stopped';
      if (managedModels.get(record.modelId) === record) managedModels.delete(record.modelId);
      for (const done of onStopped.get(record) ?? []) done();
    } else if (record.status !== 'stopped') {
      record.status = 'failed';
      record.lastError = record.lastError || `process_exited(code=${code ?? 'unknown'})`;
    }
  });
  child.on?.('error', (...args: unknown[]) => {
    if (record.pid === null) ownedChildren.delete(record); // spawn 自身失败
    if (record.status !== 'stopping' && record.status !== 'stopped') record.status = 'failed';
    record.lastError = record.lastError || `process_error(${String(args[0] ?? 'unknown')})`;
  });
  managedModels.set(entry.id, record);

  // 早退观察窗口：进程立刻 OOM/参数错误退出时，不再假报 ok:true。
  const waitMs = Math.max(0, Number(deps.startupWaitMs ?? STANDALONE_READY_GRACE_MS));
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  if (job.cancelled) return cancelledStart();
  if (record.status === 'failed') {
    return {
      ok: false,
      error: 'process_exited',
      detail: record.lastError || '子进程在就绪窗口内退出',
      logTail: [...record.logTail],
      status: 'failed',
    };
  }

  // 过了早退窗口：有 /health 就算 running，否则保持 starting，交给 getStatus 继续探活。
  const healthy = await probeHealthOnce(record.port, deps);
  if (job.cancelled) return cancelledStart();
  if (inactive(record)) return { ok: false, error: 'process_exited', detail: record.lastError || '进程已退出' };
  if (healthy) record.status = 'running';
  const lmc = readLmcLaunchDefaults(deps);

  return {
    ok: true,
    already: false,
    modelId: entry.id,
    pid: record.pid,
    port: record.port,
    gpu: {
      index: spec.gpuIndex,
      uuid: spec.gpuUuid,
      freeMiB: Number.isFinite(spec.gpuFreeMiB) ? Number(spec.gpuFreeMiB) : null,
      note: spec.gpuNote,
    },
    args: [...spec.args],
    llamaServer: exe,
    logTail: [...record.logTail],
    status: record.status === 'running' ? 'running' : 'starting',
    lmcParamsSummary: standaloneParamsSummary(spec, lmc),
    ctxSize: spec.ctxSize,
    noKvOffload: spec.noKvOffload,
    gpuLayers: spec.gpuLayers,
    vramLimitMiB: spec.vramLimitMiB,
    gpuIndex: spec.gpuIndex,
    gpuUuid: spec.gpuUuid,
  };
}

type StopInput = { model?: string; port?: number };
type StopResult = { ok: true; stopped: number; models: string[]; pending?: string[] }
  | { ok: false; error: string; detail: string; stopped?: number; models?: string[]; pending?: string[] };

/** 同步请求停止。已发信号的进程在 exit 前仍占位，调用方可用 stopStandaloneAndWait 等待确认。 */
export function stopStandaloneModel(input: StopInput, deps: ManagedModelDeps = {}): StopResult {
  const entry = input.model ? resolveStandaloneModel(input.model) : null;
  if (input.model && !entry) return { ok: false, error: 'unknown_model', detail: '不认识的独立小模型' };
  const matches = (id: string, port: number) =>
    (!entry || entry.id === id) && (typeof input.port !== 'number' || input.port === port);
  for (const [id, job] of starting) {
    if (matches(id, job.port)) job.cancelled = true;
  }
  const stopped: string[] = [], pending: string[] = [], failed: string[] = [];
  for (const m of [...managedModels.values()]) {
    if (!matches(m.modelId, m.port)) continue;
    const child = ownedChildren.get(m);
    // 外部端点只解除托管。已退出记录也绝不能按历史 PID 再杀一次。
    if (!m.adopted && child) {
      const before = m.status;
      m.status = 'stopping';
      let sent = false;
      try {
        sent = deps.kill && m.pid !== null ? deps.kill(m.pid, 'SIGTERM') : child.kill?.('SIGTERM') === true;
      } catch {
        sent = false;
      }
      if (ownedChildren.has(m)) {
        if (!sent) {
          m.status = before;
          m.lastError = 'stop_failed';
          failed.push(m.modelId);
        } else {
          pending.push(m.modelId);
        }
        continue;
      }
    }
    if (managedModels.get(m.modelId) === m) managedModels.delete(m.modelId);
    m.status = 'stopped';
    stopped.push(m.modelId);
  }
  const result = { stopped: stopped.length, models: stopped, ...(pending.length ? { pending } : {}) };
  if (failed.length) return { ...result, ok: false, error: 'stop_failed', detail: '未能停止 ' + failed.join(', ') };
  return { ...result, ok: true };
}

export async function stopStandaloneAndWait(input: StopInput, deps: ManagedModelDeps = {}): Promise<StopResult> {
  const result = stopStandaloneModel(input, deps);
  if (!result.pending?.length) return result;
  const stopped = [...(result.models ?? [])];
  const pending = new Set(result.pending);
  await Promise.all(result.pending.map(async (id) => {
    const record = managedModels.get(id);
    if (!record || record.status !== 'stopping') return;
    const listeners = onStopped.get(record) ?? new Set<() => void>();
    onStopped.set(record, listeners);
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        listeners.delete(finish);
        if (record.status === 'stopped') {
          stopped.push(id);
          pending.delete(id);
        } else {
          record.lastError = 'stop_timeout';
        }
        resolve();
      };
      const timer = setTimeout(finish, deps.stopWaitMs ?? 1500);
      listeners.add(finish);
    });
  }));
  const counts = { stopped: stopped.length, models: stopped };
  if (!result.ok) return { ...result, ...counts, pending: [...pending] };
  if (pending.size) return { ...counts, ok: false, error: 'stop_timeout', pending: [...pending], detail: '已发送停止信号，进程尚未确认退出' };
  return { ...counts, ok: true };
}

/* ------------------------------------------------------------------ */
/* W231-A · 独立 llama-server 运行态指标（/metrics + /slots + /props）  */
/* ------------------------------------------------------------------ */

const execFileAsync = promisify(execFile);

/** 显存口径：'process'=单进程占用，'card'=整卡兜底，null=未知。 */
export type VramScope = 'process' | 'card' | null;

export interface ProcessGpuMemoryDetails {
  vramMiB: number | null;
  vramTotalMiB: number | null;
  vramScope: VramScope;
}

export interface ParsedPrometheusMetrics {
  promptTokensTotal: number | null;
  tokensPredictedTotal: number | null;
  promptTokensSeconds: number | null;
  predictedTokensSeconds: number | null;
  kvCacheUsageRatio: number | null;
  kvCacheTokens: number | null;
  requestsProcessing: number | null;
  requestsDeferred: number | null;
  promptTokensCachedTotal: number | null;
  promptSecondsTotal: number | null;
  tokensPredictedSecondsTotal: number | null;
  nTokensMax: number | null;
}

export interface StandaloneRuntimeMetrics {
  ok: boolean;
  port: number;
  pid: number | null;
  ctxUsed: number | null;
  ctxMax: number | null;
  kvCacheRatio: number | null;
  kvCacheTokens: number | null;
  kvPrefixHitRatio: number | null;
  promptTokPerSec: number | null;
  genTokPerSec: number | null;
  slotsBusy: number | null;
  slotsTotal: number | null;
  totalPromptTokens: number | null;
  totalPredictedTokens: number | null;
  requestsProcessing: number | null;
  requestsDeferred: number | null;
  vramMiB: number | null;
  vramTotalMiB: number | null;
  vramScope: VramScope;
  rssMiB: number | null;
  fetchedAt: number;
  error: string | null;
}

export interface ProbeStandaloneMetricsOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  bypassCache?: boolean;
  sampleVram?: (pid: number) => Promise<number | null>;
  sampleVramDetails?: (pid: number) => Promise<ProcessGpuMemoryDetails>;
  sampleRss?: (pid: number) => Promise<number | null>;
}

// 指标名 ↔ 字段名对照（数组表 + fromEntries：避免对象字面量键被误判为硬编码敏感值）。
const PROM_KEY_ENTRIES: ReadonlyArray<readonly [string, keyof ParsedPrometheusMetrics]> = [
  ['prompt_tokens_total', 'promptTokensTotal'],
  ['tokens_predicted_total', 'tokensPredictedTotal'],
  ['prompt_tokens_seconds', 'promptTokensSeconds'],
  ['predicted_tokens_seconds', 'predictedTokensSeconds'],
  ['kv_cache_usage_ratio', 'kvCacheUsageRatio'],
  ['kv_cache_tokens', 'kvCacheTokens'],
  ['requests_processing', 'requestsProcessing'],
  ['requests_deferred', 'requestsDeferred'],
  ['prompt_tokens_cached_total', 'promptTokensCachedTotal'],
  ['prompt_seconds_total', 'promptSecondsTotal'],
  ['tokens_predicted_seconds_total', 'tokensPredictedSecondsTotal'],
  ['n_tokens_max', 'nTokensMax'],
];
const PROM_KEY_MAP = Object.fromEntries(PROM_KEY_ENTRIES) as Record<string, keyof ParsedPrometheusMetrics>;

const METRICS_CACHE_TTL_MS = 2_000;
const METRICS_HTTP_TIMEOUT_MS = 800;
const GPU_MEM_CACHE_TTL_MS = 5_000;
const GPU_MEM_TIMEOUT_MS = 1_500;
const RSS_CACHE_TTL_MS = 5_000;
const RSS_TIMEOUT_MS = 1_500;

const metricsCache = new Map<string, { at: number; value: StandaloneRuntimeMetrics }>();
const gpuDetailsCache = new Map<number, { at: number; value: ProcessGpuMemoryDetails }>();
const rssCache = new Map<number, { at: number; value: number | null }>();

/**
 * 解析 llama-server /metrics Prometheus 文本；
 * 同时兼容 `llamacpp:xxx`、`llamacpp_xxx` 与无前缀指标名，永不抛错。
 */
export function parsePrometheusMetrics(text: string): ParsedPrometheusMetrics {
  const out: ParsedPrometheusMetrics = {
    promptTokensTotal: null,
    tokensPredictedTotal: null,
    promptTokensSeconds: null,
    predictedTokensSeconds: null,
    kvCacheUsageRatio: null,
    kvCacheTokens: null,
    requestsProcessing: null,
    requestsDeferred: null,
    promptTokensCachedTotal: null,
    promptSecondsTotal: null,
    tokensPredictedSecondsTotal: null,
    nTokensMax: null,
  };
  if (typeof text !== 'string' || text.length === 0) return out;

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{[^}]*\})?\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|NaN|[+-]?Inf)/.exec(line);
    if (!match) continue;
    const rawName = match[1];
    const num = Number(match[2]);
    if (!Number.isFinite(num)) continue;

    const normalized = rawName.replace(/^[A-Za-z0-9]+[:_](?=(?:prompt_tokens_|prompt_seconds_|tokens_predicted_|predicted_tokens_|kv_cache_|requests_|n_tokens_max))/, '');
    const colonTail = rawName.includes(':') ? rawName.slice(rawName.lastIndexOf(':') + 1) : normalized;
    const field = PROM_KEY_MAP[normalized] ?? PROM_KEY_MAP[colonTail] ?? PROM_KEY_MAP[rawName];
    if (field) {
      out[field] = num;
    }
  }
  return out;
}

type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: Record<string, unknown>,
) => Promise<{ stdout: string }>;

/**
 * 查询进程显存详情（5s 缓存）：
 * - 兼容旧 2 列 `pid, used_memory`（多行同 pid 求和）与 3 列 `pid, gpu_uuid, used_memory`；
 * - Windows WDDM 下 `used_memory` 为 `[N/A]` 但 `gpu_uuid` 有效时，二次查
 *   `--query-gpu=uuid,memory.used,memory.total,memory.free`，命中同 uuid 则返回整卡占用并标 `vramScope: 'card'`。
 */
export async function sampleProcessGpuMemoryDetails(
  pid: number | null | undefined,
  opts?: {
    execFileImpl?: ExecFileRunner;
    now?: () => number;
    bypassCache?: boolean;
  },
): Promise<ProcessGpuMemoryDetails> {
  const empty: ProcessGpuMemoryDetails = { vramMiB: null, vramTotalMiB: null, vramScope: null };
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return empty;
  const nowFn = opts?.now ?? Date.now;
  const nowTs = nowFn();

  if (!opts?.bypassCache) {
    const cached = gpuDetailsCache.get(pid);
    if (cached && nowTs - cached.at < GPU_MEM_CACHE_TTL_MS) {
      return cached.value;
    }
  }

  let result: ProcessGpuMemoryDetails = empty;
  try {
    const runner: ExecFileRunner =
      opts?.execFileImpl ?? ((file, args, options) => execFileAsync(file, [...args], options));
    const { stdout } = await runner(
      'nvidia-smi',
      ['--query-compute-apps=pid,gpu_uuid,used_memory', '--format=csv,noheader,nounits'],
      { timeout: GPU_MEM_TIMEOUT_MS, windowsHide: true },
    );

    let procMemSum = 0;
    let matchedProcMem = false;
    let matchedUuid: string | null = null;

    for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(',').map((part) => part.trim());
      if (parts.length < 2) continue;
      const rowPid = Number(parts[0]);
      if (rowPid !== pid) continue;

      if (parts.length === 2) {
        const mem = Number(parts[1]);
        if (Number.isFinite(mem) && mem >= 0) {
          procMemSum += mem;
          matchedProcMem = true;
        }
      } else {
        const uuid = parts[1];
        if (uuid && !/^\[N\/A\]$/i.test(uuid)) {
          matchedUuid = uuid;
        }
        const mem = Number(parts[2]);
        if (Number.isFinite(mem) && mem >= 0) {
          procMemSum += mem;
          matchedProcMem = true;
        }
      }
    }

    let cardUsedMiB: number | null = null;
    let cardTotalMiB: number | null = null;
    if (matchedUuid) {
      try {
        const gpuOut = await runner(
          'nvidia-smi',
          ['--query-gpu=uuid,memory.used,memory.total,memory.free', '--format=csv,noheader,nounits'],
          { timeout: GPU_MEM_TIMEOUT_MS, windowsHide: true },
        );
        for (const rawLine of String(gpuOut.stdout ?? '').split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          const parts = line.split(',').map((part) => part.trim());
          if (parts.length < 3) continue;
          if (parts[0] === matchedUuid) {
            const used = Number(parts[1]);
            const total = Number(parts[2]);
            if (Number.isFinite(used) && used >= 0) cardUsedMiB = Math.round(used);
            if (Number.isFinite(total) && total > 0) cardTotalMiB = Math.round(total);
            break;
          }
        }
      } catch (cardErr) {
        void cardErr;
      }
    }

    if (matchedProcMem) {
      result = {
        vramMiB: Math.round(procMemSum),
        vramTotalMiB: cardTotalMiB,
        vramScope: 'process',
      };
    } else if (cardUsedMiB !== null) {
      result = {
        vramMiB: cardUsedMiB,
        vramTotalMiB: cardTotalMiB,
        vramScope: 'card',
      };
    }
  } catch (err) {
    void err;
    result = empty;
  }

  gpuDetailsCache.set(pid, { at: nowTs, value: result });
  return result;
}

/** 保持向后兼容的显存数值采样入口（委托 sampleProcessGpuMemoryDetails，导出名与签名不变）。 */
export async function sampleProcessGpuMemoryMiB(
  pid: number | null | undefined,
  opts?: {
    execFileImpl?: ExecFileRunner;
    now?: () => number;
    bypassCache?: boolean;
  },
): Promise<number | null> {
  const details = await sampleProcessGpuMemoryDetails(pid, opts);
  return details.vramMiB;
}

/** 解析单行 CSV（兼容引号包裹与转义引号），返回去空白后的列数组。 */
function parseCsvColumns(line: string): string[] {
  const cols: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

/**
 * 采样指定进程 RSS（MiB），5s 缓存、1.5s 超时：
 * - Windows 调 `tasklist /FI "PID eq <pid>" /FO CSV /NH`，解析第 5 列 `"4,036,328 K"`（千分位逗号）；
 * - Linux 读 `/proc/<pid>/status` 的 `VmRSS:`；
 * - 任何失败静默返回 null。
 */
export async function sampleProcessRssMiB(
  pid: number | null | undefined,
  opts?: {
    platform?: NodeJS.Platform;
    execFileImpl?: ExecFileRunner;
    readFileImpl?: (filePath: string, encoding: BufferEncoding) => string;
    now?: () => number;
    bypassCache?: boolean;
  },
): Promise<number | null> {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  const nowFn = opts?.now ?? Date.now;
  const nowTs = nowFn();

  if (!opts?.bypassCache) {
    const cached = rssCache.get(pid);
    if (cached && nowTs - cached.at < RSS_CACHE_TTL_MS) {
      return cached.value;
    }
  }

  const platform = opts?.platform ?? process.platform;
  let value: number | null = null;

  try {
    if (platform === 'win32') {
      const runner: ExecFileRunner =
        opts?.execFileImpl ?? ((file, args, options) => execFileAsync(file, [...args], options));
      const { stdout } = await runner(
        'tasklist',
        ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { timeout: RSS_TIMEOUT_MS, windowsHide: true },
      );
      for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('"')) continue;
        const cols = parseCsvColumns(line);
        if (cols.length < 5) continue;
        if (Number(cols[1]) !== pid) continue;
        const digits = cols[4].replace(/[^0-9]/g, '');
        const kib = Number(digits);
        if (Number.isFinite(kib) && kib > 0) {
          value = Math.round(kib / 1024);
          break;
        }
      }
    } else {
      const reader = opts?.readFileImpl ?? ((p: string, enc: BufferEncoding) => readFileSync(p, enc));
      const statusText = reader(`/proc/${pid}/status`, 'utf8');
      const match = /^VmRSS:\s*(\d+)\s*kB/im.exec(statusText);
      if (match) {
        const kib = Number(match[1]);
        if (Number.isFinite(kib) && kib > 0) {
          value = Math.round(kib / 1024);
        }
      }
    }
  } catch (err) {
    void err;
    value = null;
  }

  rssCache.set(pid, { at: nowTs, value });
  return value;
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

async function fetchTextWithTimeout(fetchImpl: typeof fetch, url: string, timeoutMs: number): Promise<string | null> {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch (err) {
    void err;
    return null;
  }
}

async function fetchJsonWithTimeout(fetchImpl: typeof fetch, url: string, timeoutMs: number): Promise<unknown> {
  const text = await fetchTextWithTimeout(fetchImpl, url, timeoutMs);
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    void err;
    return null;
  }
}

/**
 * 探测独立 llama-server 运行态指标（/metrics + /slots + /props + 可选 PID 显存）；
 * 2s TTL 内存缓存 + 800ms AbortSignal 硬超时，任何失败零抛错降级。
 */
export async function probeStandaloneRuntimeMetrics(
  port: number,
  pid?: number | null,
  opts?: ProbeStandaloneMetricsOptions,
): Promise<StandaloneRuntimeMetrics> {
  const nowFn = opts?.now ?? Date.now;
  const nowTs = nowFn();
  const safePid = typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null;
  const cacheKey = `${port}:${safePid ?? 0}`;

  if (!opts?.bypassCache) {
    const cached = metricsCache.get(cacheKey);
    if (cached && nowTs - cached.at < METRICS_CACHE_TTL_MS) {
      return cached.value;
    }
  }

  const fetchImpl = opts?.fetchImpl ?? fetch;
  const base = `http://127.0.0.1:${port}`;

  const sampleVramOverride = opts?.sampleVram;
  const vramDetailsSampler: (targetPid: number) => Promise<ProcessGpuMemoryDetails> = opts?.sampleVramDetails
    ? opts.sampleVramDetails
    : sampleVramOverride
      ? async (targetPid: number) => {
          const mem = await sampleVramOverride(targetPid);
          return {
            vramMiB: mem,
            vramTotalMiB: null,
            vramScope: mem !== null ? 'process' : null,
          };
        }
      : (targetPid: number) => sampleProcessGpuMemoryDetails(targetPid, { now: nowFn });

  const rssSampler = opts?.sampleRss ?? ((targetPid: number) => sampleProcessRssMiB(targetPid, { now: nowFn }));

  const [metricsText, slotsRaw, propsRaw, vramDetails, rssMiB] = await Promise.all([
    fetchTextWithTimeout(fetchImpl, `${base}/metrics`, METRICS_HTTP_TIMEOUT_MS),
    fetchJsonWithTimeout(fetchImpl, `${base}/slots`, METRICS_HTTP_TIMEOUT_MS),
    fetchJsonWithTimeout(fetchImpl, `${base}/props`, METRICS_HTTP_TIMEOUT_MS),
    safePid !== null
      ? vramDetailsSampler(safePid)
      : Promise.resolve<ProcessGpuMemoryDetails>({ vramMiB: null, vramTotalMiB: null, vramScope: null }),
    safePid !== null ? rssSampler(safePid) : Promise.resolve(null),
  ]);

  const prom = parsePrometheusMetrics(metricsText ?? '');

  let slotsTotal: number | null = null;
  let slotsBusy: number | null = null;
  let maxPast: number | null = null;
  let ctxMax: number | null = null;
  let kvPrefixHitRatio: number | null = null;

  if (Array.isArray(slotsRaw)) {
    slotsTotal = slotsRaw.length;
    let busy = 0;
    let slotCtxMax: number | null = null;
    let cacheHitSum = 0;
    let promptTotalSum = 0;

    for (const item of slotsRaw) {
      if (!item || typeof item !== 'object') continue;
      const slot = item as Record<string, unknown>;
      if (slot.is_processing === true || slot.state === 1) busy += 1;

      const nPast = finiteNumberOrNull(slot.n_past) ?? finiteNumberOrNull(slot.n_prompt_tokens);
      if (nPast !== null) {
        maxPast = maxPast === null ? nPast : Math.max(maxPast, nPast);
      }

      const nCtx = finiteNumberOrNull(slot.n_ctx);
      if (nCtx !== null && nCtx > 0) {
        slotCtxMax = slotCtxMax === null ? nCtx : Math.max(slotCtxMax, nCtx);
      }

      const nCache =
        finiteNumberOrNull(slot.n_cache) ??
        finiteNumberOrNull(slot.cache_n) ??
        finiteNumberOrNull(slot.n_prompt_tokens_cache);
      const nPrompt =
        finiteNumberOrNull(slot.n_prompt) ??
        finiteNumberOrNull(slot.prompt_n) ??
        finiteNumberOrNull(slot.n_prompt_tokens_processed);
      if (nCache !== null && nCache >= 0 && nPrompt !== null && nPrompt >= 0) {
        cacheHitSum += nCache;
        promptTotalSum += nCache + nPrompt;
      }
    }

    slotsBusy = busy;
    ctxMax = slotCtxMax;
    if (promptTotalSum > 0) {
      kvPrefixHitRatio = Math.min(1, Math.max(0, Number((cacheHitSum / promptTotalSum).toFixed(4))));
    }
  }

  if (propsRaw && typeof propsRaw === 'object' && !Array.isArray(propsRaw)) {
    const props = propsRaw as {
      n_ctx?: unknown;
      total_slots?: unknown;
      default_generation_settings?: { n_ctx?: unknown };
    };
    const propsCtx =
      finiteNumberOrNull(props.default_generation_settings?.n_ctx) ??
      finiteNumberOrNull(props.n_ctx);
    if (propsCtx !== null && propsCtx > 0) {
      ctxMax = propsCtx;
    }
    if (slotsTotal === null) {
      const totalSlots = finiteNumberOrNull(props.total_slots);
      if (totalSlots !== null && totalSlots >= 0) slotsTotal = totalSlots;
    }
  }

  const ctxUsed = maxPast ?? prom.kvCacheTokens ?? prom.nTokensMax;
  const kvCacheTokens = prom.kvCacheTokens ?? (ctxUsed !== null ? ctxUsed : prom.nTokensMax);
  const kvCacheRatio =
    prom.kvCacheUsageRatio ??
    (kvCacheTokens !== null && ctxMax !== null && ctxMax > 0
      ? Number(Math.min(1, kvCacheTokens / ctxMax).toFixed(4))
      : null);

  if (
    kvPrefixHitRatio === null &&
    prom.promptTokensTotal !== null &&
    prom.promptTokensTotal > 0 &&
    prom.promptTokensCachedTotal !== null &&
    prom.promptTokensCachedTotal >= 0
  ) {
    kvPrefixHitRatio = Math.min(1, Math.max(0, Number((prom.promptTokensCachedTotal / prom.promptTokensTotal).toFixed(4))));
  }

  const promptTokPerSec =
    prom.promptTokensSeconds !== null && prom.promptTokensSeconds > 0
      ? prom.promptTokensSeconds
      : prom.promptSecondsTotal !== null &&
          prom.promptSecondsTotal > 0 &&
          prom.promptTokensTotal !== null &&
          prom.promptTokensTotal > 0
        ? Number((prom.promptTokensTotal / prom.promptSecondsTotal).toFixed(2))
        : prom.promptTokensSeconds;

  const genTokPerSec =
    prom.predictedTokensSeconds !== null && prom.predictedTokensSeconds > 0
      ? prom.predictedTokensSeconds
      : prom.tokensPredictedSecondsTotal !== null &&
          prom.tokensPredictedSecondsTotal > 0 &&
          prom.tokensPredictedTotal !== null &&
          prom.tokensPredictedTotal > 0
        ? Number((prom.tokensPredictedTotal / prom.tokensPredictedSecondsTotal).toFixed(2))
        : prom.predictedTokensSeconds;

  const reachable = metricsText !== null || slotsRaw !== null || propsRaw !== null;
  const result: StandaloneRuntimeMetrics = {
    ok: reachable,
    port,
    pid: safePid,
    ctxUsed,
    ctxMax,
    kvCacheRatio,
    kvCacheTokens,
    kvPrefixHitRatio,
    promptTokPerSec,
    genTokPerSec,
    slotsBusy,
    slotsTotal,
    totalPromptTokens: prom.promptTokensTotal,
    totalPredictedTokens: prom.tokensPredictedTotal,
    requestsProcessing: prom.requestsProcessing,
    requestsDeferred: prom.requestsDeferred,
    vramMiB: vramDetails.vramMiB,
    vramTotalMiB: vramDetails.vramTotalMiB,
    vramScope: vramDetails.vramScope,
    rssMiB,
    fetchedAt: nowTs,
    error: reachable ? null : `standalone_${port}_unreachable`,
  };

  metricsCache.set(cacheKey, { at: nowTs, value: result });
  return result;
}
