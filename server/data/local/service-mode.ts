/**
 * 服务行模式 / 期望态（契约 §12.1–§12.5，server 侧统一口径）
 *
 * - `mode`：resident 必须常驻 / ondemand 按需停着正常 / external 外部管理本面板不管；
 * - `desired`：`up` / `idle` / `down`；`down` 仅表示被用户手动 stop 抑制（持久化）；
 * - `idle`：便捷位，`desired === 'idle' && !up`；抑制行 `idle=false`；
 * - 手动覆盖（manualUp）只存内存；**抑制态持久化到磁盘**，进程重启后依旧生效，
 *   只有用户手动 start / restart 才清除。
 *
 * 本模块只做纯口径计算与期望态读写，不探活、不发起启停；探活在 system-ops 聚合层，重试在 service-watchdog。
 */
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  fsyncSync,
  writeSync,
  renameSync,
  rmSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type ServiceMode = 'resident' | 'ondemand' | 'external';
export type DesiredState = 'up' | 'idle' | 'down';

/** §12.2 现行分配（用户 2026-11-16 定稿）。 */
const MODE_BY_ID: Record<string, ServiceMode> = {
  tars: 'resident',
  bridge: 'resident',
  snowluma: 'resident',
  monitor: 'ondemand',
  vivian: 'ondemand',
  lmc: 'external',
  tts: 'external',
  dsh: 'external',
  box: 'external',
};

/** 仓库根：server/data/local/service-mode.ts -> ../../../ => <repo>。 */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const STATE_DIR = join(REPO_ROOT, 'runtime', 'state');
/** 抑制态账本：`{ "<pluginId>": { "at": <epochMs> } }`，UTF-8 无 BOM，临时文件 + rename 原子写。 */
const SUSPEND_FILE = join(STATE_DIR, 'service-suspend.json');

/** 进程内手动期望覆盖：用户手动 start 成功后置 up；stop 清除；重启进程即清空。 */
const manualUp = new Set<string>();

type SuspendEntry = { at: number };

/** 从磁盘加载抑制表；读不到 / 解析失败一律回空表，绝不抛。 */
function loadSuspend(): Record<string, SuspendEntry> {
  if (!existsSync(SUSPEND_FILE)) return {};
  let parsed: unknown;
  try {
    const text = readFileSync(SUSPEND_FILE, 'utf8').replace(/^\uFEFF/, '').trim();
    parsed = text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, SuspendEntry> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    const at = Number((v as SuspendEntry | null)?.at);
    if (Number.isFinite(at) && at > 0) out[k] = { at };
  }
  return out;
}

/** 抑制表内存副本。 */
let suspended: Record<string, SuspendEntry> = loadSuspend();

/** 原子落盘：写 `.tmp-<pid>-<rand>` → fsync → rename 覆盖；失败清理临时文件。 */
function persistSuspend(): void {
  const tmp = `${SUSPEND_FILE}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 6)}`;
  let wroteTmp = false;
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    const body = `${JSON.stringify(suspended, null, 2)}\n`;
    const buf = Buffer.from(body, 'utf8');
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, buf, 0, buf.length, 0);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    wroteTmp = true;
    renameSync(tmp, SUSPEND_FILE);
  } catch (err) {
    if (wroteTmp) rmSync(tmp, { force: true });
    throw err;
  }
}

/** 未知 id 一律按 external（外部管理，不判故障、不自动拉起）。 */
export function modeOf(id: string): ServiceMode {
  return MODE_BY_ID[id] ?? 'external';
}

/** 是否处于手动 stop 抑制态（看守不得复拉）。 */
export function isSuspended(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(suspended, id);
}

/** 持久文件路径（供排查 / 报告引用，路由不依赖该字面量）。 */
export function suspendFile(): string {
  return SUSPEND_FILE;
}

/** 手动 start 成功后登记：本次进程内期望 up，看守可接管；同时清除抑制。 */
export function setManualUp(id: string): void {
  manualUp.add(id);
  clearSuspend(id);
}

/** 手动 stop 成功后登记：清除进程内 up 覆盖，并写入持久抑制态。 */
export function suspendAndClear(id: string): void {
  manualUp.delete(id);
  suspended[id] = { at: Date.now() };
  persistSuspend();
}

/** 清除抑制态（手动 start / restart 成功）；不落盘失败时仍更新内存，下一次写入会补齐。 */
export function clearSuspend(id: string): void {
  if (!Object.prototype.hasOwnProperty.call(suspended, id)) return;
  delete suspended[id];
  persistSuspend();
}

/** 手动 stop 成功后清除进程内 up 覆盖（保留兼容旧调用名；不写抑制）。 */
export function clearManual(id: string): void {
  manualUp.delete(id);
}

/**
 * 期望态：
 *  - 抑制中 ⇒ `down`（停止就是停，看守不复拉）；
 *  - 手动覆盖 up，或当前在跑 ⇒ up；
 *  - 否则 resident ⇒ up（必须常驻），ondemand/external ⇒ idle（待命）。
 */
export function resolveDesired(id: string, up: boolean): DesiredState {
  if (isSuspended(id)) return 'down';
  if (manualUp.has(id) || up) return 'up';
  return modeOf(id) === 'resident' ? 'up' : 'idle';
}

/** 待命便捷位：期望 idle 且当前未在跑。 */
export function idleOf(id: string, up: boolean): boolean {
  return resolveDesired(id, up) === 'idle' && !up;
}
