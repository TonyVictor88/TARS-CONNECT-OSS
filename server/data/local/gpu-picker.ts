/**
 * gpu-picker · 公共 Best-Fit 选卡模块（TTS / 低功耗独立小模型共用，全仓唯一 nvidia-smi 解析点）
 *
 * 选卡口径（KN-278）：在 free 放得下的卡里选余量最小的那张（best-fit，把大空卡留给大模型）；
 * 全不够阈值时回落 free 最大的卡保底能起；选卡对外传 GPU UUID，不传 nvidia-smi index。
 *
 * 安全边界：
 *  - nvidia-smi 仅本地 spawn，失败 / 超时一律回空数组，绝不抛；
 *  - 本模块不碰 HTTP 鉴权、不写任何状态文件；
 *  - env 可注入（deps.env），测试用 queryCards 桩替代真实 nvidia-smi。
 */
import { spawn } from 'node:child_process';

export type GpuMem = {
  index: string;
  uuid: string;
  name: string;
  total: number;
  used: number;
  free: number;
};

export type GpuPickInput = {
  needMiB: number;
  fallbackZero?: boolean;
  allowDisableEnv?: boolean;
};

export type GpuPickResult = {
  gpu: string;
  note: string;
  pickedCard?: GpuMem;
  cards: GpuMem[];
};

export type GpuPickerDeps = {
  queryCards?: () => Promise<GpuMem[]>;
  env?: Record<string, string | undefined>;
  /** 单测注入 spawn；生产默认 node:child_process.spawn。 */
  spawn?: typeof spawn;
};

/** nvidia-smi 等待超时（与原 tts-ops 口径一致）。 */
export const GPU_PICK_TIMEOUT_MS = 5000;

const UUID_RE = /^GPU-[0-9a-fA-F-]{8,}$/;
/** GUI / Electron 的 PATH 常不含 NVIDIA 目录：仅当没有显式 TARS_NVIDIA_SMI 时按这些绝对路径兜底。 */
const WINDOWS_SMI_FALLBACKS = [
  'C:\\Windows\\System32\\nvidia-smi.exe',
  'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
];

/**
 * 解析 nvidia-smi CSV 输出（`--format=csv,noheader,nounits`）为显卡数组。
 * N/A 行 / 数字非法 / uuid 不合法的行一律跳过，绝不猜 0。纯函数。
 */
export function parseGpuMemCsv(text: string): GpuMem[] {
  const rows: GpuMem[] = [];
  for (const line of String(text || '').replace(/\r/g, '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const parts = t.split(',').map((s) => s.trim());
    if (parts.length < 6) continue;
    const free = Number(parts[parts.length - 1]);
    const used = Number(parts[parts.length - 2]);
    const total = Number(parts[parts.length - 3]);
    const uuid = parts[1];
    if (!Number.isFinite(free) || !Number.isFinite(used) || !Number.isFinite(total)) continue;
    if (!UUID_RE.test(uuid)) continue;
    rows.push({
      index: parts[0],
      uuid,
      name: parts.slice(2, parts.length - 3).join(', ') || 'GPU',
      total,
      used,
      free,
    });
  }
  return rows;
}

/**
 * Best-Fit 排序口径（唯一实现处，纯函数）：
 *  - 有满足 free >= needMiB 的卡 ⇒ 按 free 升序，平手按 index 字典序升序，取余量最小者；
 *  - 全不够 ⇒ 按 free 降序，取余量最大者保底。
 */
export function pickFromCards(
  cards: GpuMem[],
  needMiB: number,
): { pickedCard?: GpuMem; cards: GpuMem[] } {
  const fit = cards.filter((c) => c.free >= needMiB);
  if (fit.length > 0) {
    fit.sort((a, b) => a.free - b.free || a.index.localeCompare(b.index));
    return { pickedCard: fit[0], cards };
  }
  const sorted = [...cards].sort((a, b) => b.free - a.free || a.index.localeCompare(b.index));
  return { pickedCard: sorted[0], cards };
}

/** 单次 nvidia-smi 调用；只有 ENOENT 才允许上层继续试绝对路径兜底。 */
function queryGpuMemOnce(
  exe: string,
  spawnImpl: typeof spawn,
): Promise<{ ok: boolean; enoent: boolean; cards: GpuMem[] }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnImpl(
        exe,
        ['--query-gpu=index,uuid,name,memory.total,memory.used,memory.free',
         '--format=csv,noheader,nounits'],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch {
      resolve({ ok: false, enoent: false, cards: [] });
      return;
    }

    let out = '';
    let settled = false;
    const done = (v: { ok: boolean; enoent: boolean; cards: GpuMem[] }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      try { if (child.exitCode === null) child.kill(); } catch { /* ignore */ }
      done({ ok: false, enoent: false, cards: [] });
    }, GPU_PICK_TIMEOUT_MS);

    child.stdout?.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    child.stderr?.on('data', () => { /* 必须消费 pipe，避免 stderr 阻塞子进程 */ });
    child.on('error', (error: NodeJS.ErrnoException) => {
      done({ ok: false, enoent: error?.code === 'ENOENT', cards: [] });
    });
    // W68：Windows 上 exit 可能早于 stdout 冲刷，必须等 close（stdout/stderr 都关闭）再解析。
    child.on('close', () => done({ ok: true, enoent: false, cards: parseGpuMemCsv(out) }));
  });
}

/** 查每张卡的显存。失败 / 超时一律回空数组，绝不抛。 */
export async function queryGpuMem(deps?: GpuPickerDeps): Promise<GpuMem[]> {
  const env = deps?.env ?? process.env;
  const spawnImpl = deps?.spawn ?? spawn;
  const primary = env.TARS_NVIDIA_SMI || 'nvidia-smi.exe';
  const candidates = [primary];
  // 显式 TARS_NVIDIA_SMI 是调用方指定路径：失败就回空，不擅自改试别的 exe。
  if (!env.TARS_NVIDIA_SMI) candidates.push(...WINDOWS_SMI_FALLBACKS);

  for (const exe of candidates) {
    const result = await queryGpuMemOnce(exe, spawnImpl);
    if (result.ok) return result.cards;
    if (!result.enoent) return [];
  }
  return [];
}

/**
 * Best-Fit 选卡编排：开关关闭 / 无卡 / 有 fit / 全不够 四条分支。
 * note 文案与历史 TTS 口径逐字对齐；gpu 字段成功时回 UUID，兜底时回 '0' 或空串。
 */
export async function pickBestFitGpu(
  input: GpuPickInput,
  deps?: GpuPickerDeps,
): Promise<GpuPickResult> {
  const env = deps?.env ?? process.env;
  const needMiB = input.needMiB;
  const fallbackZero = input.fallbackZero ?? false;

  // TARS_TTS_GPU_PICK=0：回退写死 0 号卡（allowDisableEnv !== false 时才认这个开关）。
  if (input.allowDisableEnv !== false && env.TARS_TTS_GPU_PICK === '0') {
    return { gpu: fallbackZero ? '0' : '', note: 'gpu: 固定 0 号卡（TARS_TTS_GPU_PICK=0）', cards: [] };
  }

  const cards = deps?.queryCards ? await deps.queryCards() : await queryGpuMem(deps);
  if (cards.length === 0) {
    return {
      gpu: fallbackZero ? '0' : '',
      note: fallbackZero ? 'gpu: 查询失败，回落 0' : 'gpu: 查询失败，无可用显卡',
      cards: [],
    };
  }

  const { pickedCard } = pickFromCards(cards, needMiB);
  const fit = cards.some((c) => c.free >= needMiB);
  const c = pickedCard as GpuMem;

  if (fit) {
    return {
      gpu: c.uuid,
      note: `gpu: ${c.name}(smi ${c.index}) free=${c.free}MiB 需>=${needMiB}MiB`,
      pickedCard: c,
      cards,
    };
  }
  return {
    gpu: c.uuid,
    note: `gpu: 无卡满足 ${needMiB}MiB，回落余量最大的 ${c.name}(smi ${c.index}) free=${c.free}MiB`,
    pickedCard: c,
    cards,
  };
}
