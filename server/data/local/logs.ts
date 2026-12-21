/**
 * M1 /api/logs —— 本机直读三源日志，形状与老面板 serveLogs 逐字段一致。
 *
 * 三源（老面板按 src 切换，不自创第四种）：
 *  - bridge    : qq-bridge/state/bridge.log
 *  - snowluma  : logs/snowluma-<yyyyMMdd>.out.log
 *  - watchdog  : logs/tass-watchdog-<yyyyMMdd>.log
 */
import fs from 'node:fs';
import path from 'node:path';
import { BRIDGE_LOG, LOG_DIR, MAX_LINES, todayStamp } from './paths.ts';

export type LogSource = 'bridge' | 'snowluma' | 'watchdog';

export type LogPayload = {
  ok: true;
  src: LogSource;
  file: string;
  exists: boolean;
  offset: number;
  lines: string[];
};

type Increment = {
  exists: boolean;
  lines: string[];
  offset: number;
};

function splitLines(buf: Buffer): string[] {
  return buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
}

/** 从字节偏移 offset 读新增片段；只吐完整行（绝不劈开多字节汉字），跨天轮转从头读。 */
function readIncrement(file: string, offset: number): Increment {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { exists: false, lines: [], offset: 0 };
  }
  let from = Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0;
  if (from > size) from = 0; // 文件被截断 / 轮转了 → 从头读
  if (from === size) return { offset: from, lines: [], exists: true };

  const len = size - from;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, len, from); } finally { fs.closeSync(fd); }

  const nl = buf.lastIndexOf(0x0a);
  if (nl < 0) {
    // 只有半行：等它写完；除非积了 64KB 还没换行（异常日志），整段吐出去。
    if (buf.length < 64 * 1024) return { offset: from, lines: [], exists: true };
    let lines = splitLines(buf);
    if (from === 0 && lines.length) lines[0] = lines[0].replace(/^\uFEFF/, '');
    return { offset: size, lines: lines.slice(-MAX_LINES), exists: true };
  }

  let lines = splitLines(buf.subarray(0, nl + 1));
  const nextOffset = from + nl + 1;
  if (from === 0 && lines.length) lines[0] = lines[0].replace(/^\uFEFF/, '');
  if (lines.length > MAX_LINES) lines = lines.slice(lines.length - MAX_LINES);
  return { offset: nextOffset, lines, exists: true };
}

/** 按 src 选文件并读取；offset 为前端上次记下的字节偏移（0 = 整文件尾部）。 */
export function readLogs(src: LogSource, offsetRaw: unknown): LogPayload {
  const stamp = todayStamp();
  const file =
    src === 'bridge'
      ? BRIDGE_LOG
      : src === 'snowluma'
        ? path.join(LOG_DIR, `snowluma-${stamp}.out.log`)
        : path.join(LOG_DIR, `tass-watchdog-${stamp}.log`);
  const offset = Number(offsetRaw) || 0;
  const inc = readIncrement(file, offset);
  return { ok: true, src, file, exists: inc.exists, offset: inc.offset, lines: inc.lines };
}

/** 三源文件名解析（供调试 / 比对，不参与响应形状）。 */
export function logsFileFor(src: LogSource): string {
  const stamp = todayStamp();
  return src === 'bridge'
    ? BRIDGE_LOG
    : src === 'snowluma'
      ? path.join(LOG_DIR, `snowluma-${stamp}.out.log`)
      : path.join(LOG_DIR, `tass-watchdog-${stamp}.log`);
}
