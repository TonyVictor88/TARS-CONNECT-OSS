/**
 * 本机直读数据源 —— 路径与端口真源。
 *
 * 与老面板（<QQ_AGENT_ROOT>\gui\server.mjs）同口径：数据源根 ROOT = <QQ_AGENT_ROOT>，
 * 只读这些文件 / 只探本机回环端口，不写任何状态文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { REPO_ROOT } from './runtime-paths.ts';

/** TARS-CONNECT 本机根（所有活数据源真源）。 */
export const TARS_CONNECT_ROOT = path.resolve(REPO_ROOT);
export const ROOT = TARS_CONNECT_ROOT;

export const LOG_DIR = path.join(TARS_CONNECT_ROOT, 'logs');

/** 看守意图账本（只读快照，迁自老面板 gui/.watchdog.json）。 */
export const WD_FILE = path.join(TARS_CONNECT_ROOT, 'runtime', 'state', 'watchdog.json');

export const ARCHIVE_DIR = process.env.TARS_LEGACY_ARCHIVE_DIR
  ? path.resolve(process.env.TARS_LEGACY_ARCHIVE_DIR)
  : path.join(TARS_CONNECT_ROOT, 'legacy', 'archives');
export const ARCHIVE_EXPORT_DIR = path.join(ARCHIVE_DIR, 'exports');

/* ------------------------------------------------------------------ */
/* TARS-CONNECT · vivian 两档存档                                      */
/* ------------------------------------------------------------------ */

/** 桥运行根：由 TARS_CONNECT_ROOT 派生（2026-11-18 从 legacy ROOT 迁出）。 */
export const BRIDGE_DIR = path.join(TARS_CONNECT_ROOT, 'qq-bridge');
export const BRIDGE_LOG = path.join(BRIDGE_DIR, 'state', 'bridge.log');
export const MOOD_SHADOW_FILE = path.join(BRIDGE_DIR, 'state', 'mood-shadow.json');
export const MOOD_STATE_FILE = path.join(BRIDGE_DIR, 'state', 'social-v2.json');
export const BRIDGE_CONFIG = path.join(BRIDGE_DIR, 'config.json');

/**
 * 夹具镜像根：TARS_ARCHIVE_ROOT 把 vivian 源根与新归档根整体指向镜像目录（验收干跑用）；
 * 生产缺省即 TARS_CONNECT_ROOT。不影响 TARS_LEGACY_ARCHIVE_DIR 指定的旧批次只读根。
 */
const OPS_ROOT = process.env.TARS_ARCHIVE_ROOT
  ? path.resolve(process.env.TARS_ARCHIVE_ROOT)
  : TARS_CONNECT_ROOT;

/** vivian 人格包源根（restore 校验对照根；批次 manifest.root 与之比对）。 */
export const VIVIAN_ROOT = path.join(OPS_ROOT, 'vivian');

/** 新批次归档根（与 vivian 平级，新增目录）。 */
export const NEW_ARCHIVE_DIR = path.join(OPS_ROOT, 'archives');
/** 新批次导出 zip 落盘目录。 */
export const NEW_EXPORT_DIR = path.join(NEW_ARCHIVE_DIR, 'exports');

/** 旧批次归档根：只读列表，绝不迁移 / 写入 / 删除。 */
export const LEGACY_ARCHIVE_DIR = ARCHIVE_DIR;

export const TL_TOOL = path.join(BRIDGE_DIR, 'state', 'tool-calls.jsonl');
export const TL_ACTIVITY = path.join(BRIDGE_DIR, 'state', 'qq-activity.log');
export const TL_DSH = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'dsh-shell',
  'logs',
  'host.log',
);

export const SW_LIVE = BRIDGE_DIR;
export const SW_CAND = path.join(TARS_CONNECT_ROOT, 'qq-bridge-r2');
export const SW_LIVE_JS = path.join(SW_LIVE, 'src', 'bridge.js');
export const SW_CAND_JS = path.join(SW_CAND, 'src', 'bridge.js');
export const SW_LIVE_MERGE = path.join(SW_LIVE, '_MERGE-STATUS.md');
export const SW_RECORD = path.join(TARS_CONNECT_ROOT, 'runtime', 'state', 'bridge-switch.json');
export const SW_LOG = path.join(TARS_CONNECT_ROOT, 'runtime', 'logs', 'bridge-switch.log');

export const LAUNCHER_CONFIG = path.join(TARS_CONNECT_ROOT, 'launcher-config.json');

/** 单次 /api/logs 最多回这么多行（老面板 MAX_LINES=2000）。 */
export const MAX_LINES = 2000;

/** 日志文件名日期戳 yyyyMMdd。 */
export function todayStamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/** 去 BOM 后读 JSON；读不到 / 解析失败返回 null，绝不抛。 */
export function readJsonSafe<T = unknown>(file: string): T | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '').trim() || 'null') as T;
  } catch {
    return null;
  }
}

/**
 * 零重启热读 JSON 工厂：按 (mtimeMs, size) 缓存，文件未变不重复解析；
 * 写入中途残缺 / 解析失败 / 文件临时消失时保留上一次合法值（last-known-good），冷启失败回退 fallback。
 */
export function createHotJsonReader<T>(
  file: string,
  normalize: (raw: unknown) => T,
  fallback: T,
): () => T {
  let lastMtimeMs = -1;
  let lastSize = -1;
  let lastGood: T = fallback;
  let hasLoadedGood = false;

  return (): T => {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return hasLoadedGood ? lastGood : fallback;
    }
    if (st.mtimeMs === lastMtimeMs && st.size === lastSize) {
      return lastGood;
    }
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return hasLoadedGood ? lastGood : fallback;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, '').trim() || 'null');
    } catch {
      return hasLoadedGood ? lastGood : fallback;
    }
    try {
      lastGood = normalize(parsed);
      hasLoadedGood = true;
      lastMtimeMs = st.mtimeMs;
      lastSize = st.size;
      return lastGood;
    } catch {
      return hasLoadedGood ? lastGood : fallback;
    }
  };
}

export type Ports = {
  dsh: number;
  snowluma: number;
  onebotHttp: number;
  onebotWs: number;
  bridgeCtrl: number;
  localModel: number;
  tts: number;
};

const FALLBACK_PORTS: Ports = {
  dsh: 19387,
  snowluma: 5099,
  onebotHttp: 3000,
  onebotWs: 3001,
  bridgeCtrl: 3100,
  localModel: 8080,
  tts: 9881,
};

/** 与老面板 readPorts() 同口径：launcher-config.json 的 ports 段，非法值回兜底。 */
export function readPorts(): Ports {
  const pick = (v: unknown, d: number): number => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : d;
  };
  const cfg = readJsonSafe<{ ports?: Record<string, unknown> }>(LAUNCHER_CONFIG);
  const p = (cfg && cfg.ports) || {};
  return {
    dsh: FALLBACK_PORTS.dsh, // DSH 端口不在 config 里，固定
    snowluma: pick(p.snowluma, FALLBACK_PORTS.snowluma),
    onebotHttp: pick(p.onebotHttp, FALLBACK_PORTS.onebotHttp),
    onebotWs: pick(p.onebotWs, FALLBACK_PORTS.onebotWs),
    bridgeCtrl: pick(p.bridgeCtrl, FALLBACK_PORTS.bridgeCtrl),
    localModel: pick(p.localModel, FALLBACK_PORTS.localModel),
    tts: pick(p.tts, FALLBACK_PORTS.tts),
  };
}
