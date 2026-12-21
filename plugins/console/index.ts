// console · 日志流（只读）。本机直读 bridge / snowluma / watchdog 三源；
// src=all 并发拉三源 → 跨源去重 → 按行内时间戳排序 → 截断 MAX_LINES，回显 src=all；
// 各源响应统一附 counts（去重前行数）供前端 chip 计数；
// 本地源失败时返回固定离线形状（不回落老面板），一律 200 + ok:false 降级形状。
import fs from 'node:fs';
import path from 'node:path';
import { readLogs } from '../../server/data/local/logs.ts';
import { MAX_LINES, TARS_CONNECT_ROOT } from '../../server/data/local/paths.ts';

const SINGLE = new Set(['bridge', 'snowluma', 'watchdog']);
const ALL_SRC = ['bridge', 'snowluma', 'watchdog'] as const;
type LogSrc = (typeof ALL_SRC)[number];

const TIME_RE = /^(\d{2}):(\d{2}):(\d{2})/;

/** 行内时间戳换算成当日秒数；无时间戳返回 null（按到达序保留）。 */
function secondsOf(line: string): number | null {
  const m = String(line).match(TIME_RE);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/* ---------- SnowLuma 本地源 ----------
 * 真实日志：TARS_CONNECT_ROOT/SnowLuma/logs/snowluma-YYYY-MM-DD.log（ISO 日期、按天轮转）。
 * 与 bridge 源同构：尾部增量读（记录字节 offset，只读新增完整行，绝不劈开多字节汉字）；
 * 跨天 / 截断 / 文件被换时从头读；文件暂时不增长也能回显历史行。
 * 行归一化：`HH:mm:ss LEVEL [组件] 正文` → `HH:mm:ss [snowluma] LEVEL [组件] 正文`，
 * 前端 LINE_RE 取首括号为来源列，正文保留组件位；续行（栈帧 / 无时间戳行）并入上一条。 */
const SNOW_DIR = path.join(TARS_CONNECT_ROOT, 'SnowLuma', 'logs');
const SNOW_FILE_RE = /^snowluma-\d{4}-\d{2}-\d{2}\.log$/;
const SNOW_LINE_RE = /^(\d{2}:\d{2}:\d{2})\s+([A-Z]+)\s+\[([^\]]+)\]\s?(.*)$/;
const WATCHDOG_LIVE_FILE = path.join(TARS_CONNECT_ROOT, 'runtime', 'guardian.log');
const LOGS_DIR = path.join(TARS_CONNECT_ROOT, 'logs');
const WATCHDOG_FILE_RE = /^(?:tass-)?watchdog-\d{4}-?\d{2}-?\d{2}\.log$/i;
const ISO_PREFIX_RE = /^(?:\d{4}-\d{2}-\d{2}[T\s])?(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z?\s*(.*)$/;

type SourceReadResult = {
  ok: boolean;
  src: LogSrc;
  file: string | null;
  exists: boolean;
  offset: number;
  reset?: boolean;
  lines: string[];
};

/** 取最新一份 snowluma-YYYY-MM-DD.log（按 mtime 新者优先）；目录 / 文件缺失返回 null。 */
function latestSnowFile(): string | null {
  let names: string[] = [];
  try {
    names = fs.readdirSync(SNOW_DIR);
  } catch {
    return null;
  }
  let best: string | null = null;
  let bestMtime = -Infinity;
  for (const n of names) {
    if (!SNOW_FILE_RE.test(n)) continue;
    const p = path.join(SNOW_DIR, n);
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      continue;
    }
    if (st.isFile() && st.mtimeMs > bestMtime) {
      bestMtime = st.mtimeMs;
      best = p;
    }
  }
  return best;
}

/**
 * 现网 watchdog 日志真源：优先读 guardian 实际写入的 runtime/guardian.log，
 * 其次扫描 logs/ 下最新的 (tass-)watchdog-YYYY[-]MM[-]DD.log。
 */
function latestWatchdogFile(): string | null {
  try {
    if (fs.statSync(WATCHDOG_LIVE_FILE).isFile()) return WATCHDOG_LIVE_FILE;
  } catch {
    /* 继续探测 logs 目录 */
  }
  let names: string[] = [];
  try {
    names = fs.readdirSync(LOGS_DIR);
  } catch {
    return null;
  }
  let best: string | null = null;
  let bestMtime = -Infinity;
  for (const n of names) {
    if (!WATCHDOG_FILE_RE.test(n)) continue;
    const p = path.join(LOGS_DIR, n);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.mtimeMs > bestMtime) {
        bestMtime = st.mtimeMs;
        best = p;
      }
    } catch {
      continue;
    }
  }
  return best;
}

function splitSnowLines(buf: Buffer): string[] {
  return buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
}

/** 从字节偏移 offset 读新增片段；只吐完整行（绝不劈开多字节汉字），轮转 / 截断从头读。 */
function readFileIncrement(file: string, offset: number): { exists: boolean; offset: number; reset: boolean; lines: string[] } {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { exists: false, offset: 0, reset: offset > 0, lines: [] };
  }
  let from = Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0;
  const reset = from > size;
  if (reset) from = 0; // 文件被截断 / 换天轮转 → 从头读并通知前端重建窗口
  if (from === size) return { exists: true, offset: from, reset: false, lines: [] };

  const len = size - from;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, len, from);
  } finally {
    fs.closeSync(fd);
  }

  const nl = buf.lastIndexOf(0x0a);
  if (nl < 0) {
    // 只有半行：等它写完；积满 64KB 还没换行（异常日志）整段吐出去。
    if (buf.length < 64 * 1024) return { exists: true, offset: from, reset, lines: [] };
    const lines = splitSnowLines(buf);
    if (from === 0 && lines.length) lines[0] = lines[0].replace(/^\uFEFF/, '');
    return { exists: true, offset: size, reset, lines: lines.slice(-MAX_LINES) };
  }

  const lines = splitSnowLines(buf.subarray(0, nl + 1));
  const nextOffset = from + nl + 1;
  if (from === 0 && lines.length) lines[0] = lines[0].replace(/^\uFEFF/, '');
  return { exists: true, offset: nextOffset, reset, lines: lines.slice(-MAX_LINES) };
}

/** 归一化为控制台规范行；无时间戳的续行并入上一条正文。 */
function normalizeSnowLines(raw: string[]): string[] {
  const out: string[] = [];
  for (const rawLine of raw) {
    const m = String(rawLine ?? '').match(SNOW_LINE_RE);
    if (m) {
      const [, time, level, comp, body] = m;
      const lv = level === 'ERROR' ? 'ERR' : level;
      out.push(`${time} [snowluma] ${lv} [${comp}] ${body}`);
    } else if (out.length) {
      out[out.length - 1] += ' ⏎ ' + String(rawLine).replace(/\s+/g, ' ').trim();
    }
  }
  return out;
}

/** 归一化 watchdog/guardian 行，确保含 [watchdog] 来源标记便于前端 chip 筛选。 */
function normalizeWatchdogLines(raw: string[]): string[] {
  const out: string[] = [];
  for (const rawLine of raw) {
    const s = String(rawLine ?? '').trim();
    if (!s) continue;
    if (/^\d{2}:\d{2}:\d{2}\s+\[watchdog\]/i.test(s)) {
      out.push(s);
      continue;
    }
    const m = s.match(ISO_PREFIX_RE);
    if (m) {
      out.push(`${m[1]} [watchdog] ${m[2]}`);
    } else if (out.length) {
      out[out.length - 1] += ' ⏎ ' + s.replace(/\s+/g, ' ');
    } else {
      out.push(`[watchdog] ${s}`);
    }
  }
  return out;
}

/** 读 SnowLuma 源；offset 为前端上次记下的字节偏移（0 = 整文件尾部）。 */
function readSnowluma(offsetRaw: unknown): SourceReadResult {
  const file = latestSnowFile();
  if (!file) {
    return { ok: true, src: 'snowluma', file: null, exists: false, offset: 0, reset: false, lines: [] };
  }
  const offset = Number(offsetRaw) || 0;
  const inc = readFileIncrement(file, offset);
  const lines = normalizeSnowLines(inc.lines);
  return { ok: true, src: 'snowluma', file: path.basename(file), exists: inc.exists, offset: inc.offset, reset: inc.reset, lines };
}

/** 读 watchdog 源：优先现网 runtime/guardian.log 或 logs/(tass-)watchdog-*.log，缺失时回退共享 reader。 */
function readWatchdog(offsetRaw: unknown): SourceReadResult {
  const file = latestWatchdogFile();
  if (file) {
    const offset = Number(offsetRaw) || 0;
    const inc = readFileIncrement(file, offset);
    const lines = normalizeWatchdogLines(inc.lines);
    return { ok: true, src: 'watchdog', file: path.basename(file), exists: inc.exists, offset: inc.offset, reset: inc.reset, lines };
  }
  const fallback = readLogs('watchdog', offsetRaw);
  const reqOffset = Number(offsetRaw) || 0;
  return {
    ok: fallback.ok !== false,
    src: 'watchdog',
    file: fallback.file ? path.basename(String(fallback.file)) : null,
    exists: Boolean(fallback.exists),
    offset: Number(fallback.offset) || 0,
    reset: reqOffset > 0 && (Number(fallback.offset) || 0) < reqOffset,
    lines: Array.isArray(fallback.lines) ? fallback.lines : [],
  };
}

/** 按源分派：snowluma / watchdog 走本地增量读取器；bridge 沿用共享读取器并规范化 file/reset。 */
function readSource(src: LogSrc, offsetRaw: unknown): SourceReadResult {
  if (src === 'snowluma') return readSnowluma(offsetRaw);
  if (src === 'watchdog') return readWatchdog(offsetRaw);
  const res = readLogs('bridge', offsetRaw);
  const reqOffset = Number(offsetRaw) || 0;
  const nextOffset = Number(res.offset) || 0;
  return {
    ok: res.ok !== false,
    src: 'bridge',
    file: res.file ? path.basename(String(res.file)) : null,
    exists: Boolean(res.exists),
    offset: nextOffset,
    reset: reqOffset > 0 && nextOffset < reqOffset,
    lines: Array.isArray(res.lines) ? res.lines : [],
  };
}

type MultiOffsets = Record<LogSrc, number>;

/** 解析复合游标 `b=<n>,s=<n>,w=<n>`；格式非法返回 null（回退全量尾部读，fail-closed）。 */
function parseCursor(raw: string | null): MultiOffsets | null {
  if (!raw) return null;
  const m = raw.trim().match(/^b=(\d+),s=(\d+),w=(\d+)$/);
  if (!m) return null;
  return { bridge: Number(m[1]), snowluma: Number(m[2]), watchdog: Number(m[3]) };
}

function formatCursor(offsets: MultiOffsets): string {
  return `b=${offsets.bridge},s=${offsets.snowluma},w=${offsets.watchdog}`;
}

/**
 * 同步读三源原始行；每源严格使用各自独立的字节偏移，绝不跨文件混用 offset。
 */
function collect(offsets: Partial<MultiOffsets> = {}) {
  const parts = ALL_SRC.map((src) => readSource(src, offsets[src] ?? 0));
  const counts = {
    bridge: parts[0].lines.length,
    snowluma: parts[1].lines.length,
    watchdog: parts[2].lines.length,
  };
  const nextOffsets: MultiOffsets = {
    bridge: parts[0].offset,
    snowluma: parts[1].offset,
    watchdog: parts[2].offset,
  };
  return { parts, counts, nextOffsets };
}

/**
 * 合并三源：支持复合游标 `cursor` 精确增量读，彻底消除满窗同签名丢行；
 * 任一源触发截断/轮转时返回 `reset: true` 并做全量重拉，通知前端重建窗口。
 */
function mergeAll(cursorRaw: string | null = null) {
  const reqOffsets = parseCursor(cursorRaw);
  let { parts, counts, nextOffsets } = collect(reqOffsets ?? {});
  const anyReset = Boolean(reqOffsets && parts.some((p) => p.reset));
  if (anyReset) {
    // 任一源发生轮转/截断：回退全量尾部读并置 reset=true，禁止前端用旧签名增量拼接
    ({ parts, counts, nextOffsets } = collect({}));
  }
  const seen = new Map<string, Set<string>>(); // text -> 已出现的来源集合
  const merged: string[] = [];
  parts.forEach((part, idx) => {
    const src = ALL_SRC[idx];
    for (const line of part.lines) {
      const text = String(line ?? '');
      const srcs = seen.get(text);
      if (srcs) {
        if (srcs.has(src)) {
          // 内源重复：时序记录，保留
        } else {
          continue; // 跨源重复：跳过
        }
      } else {
        seen.set(text, new Set([src]));
      }
      merged.push(text);
    }
  });
  merged.sort((a, b) => {
    const ta = secondsOf(a);
    const tb = secondsOf(b);
    if (ta == null && tb == null) return 0;
    if (ta == null) return 1;
    if (tb == null) return -1;
    return ta - tb;
  });
  const truncated = merged.length > MAX_LINES;
  if (merged.length > MAX_LINES) merged.splice(0, merged.length - MAX_LINES);
  return {
    ok: true,
    src: 'all' as const,
    file: '(merged)',
    exists: parts.some((p) => p.exists),
    offset: nextOffsets.bridge + nextOffsets.snowluma + nextOffsets.watchdog,
    offsets: nextOffsets,
    cursor: formatCursor(nextOffsets),
    mode: reqOffsets && !anyReset ? ('delta' as const) : ('full' as const),
    reset: anyReset || truncated,
    lines: merged,
    counts: { all: merged.length, ...counts },
  };
}

export const pageMeta = { sub: '日志流 · 三源筛选', icon: 'terminal', stage: 'P1', featureIds: [] };

export default {
  async register(ctx) {
    ctx.addRoute('GET', '/api/logs', async (req, res, query) => {
      const rawSrc = query.get('src') ?? 'all';
      const offsetRaw = query.get('offset');
      const cursorRaw = query.get('cursor');
      const offset = offsetRaw !== null && Number.isFinite(Number(offsetRaw)) ? Number(offsetRaw) : null;

      try {
        let payload;
        if (rawSrc === 'all') {
          payload = mergeAll(cursorRaw);
        } else if (SINGLE.has(rawSrc)) {
          const targetSrc = rawSrc as LogSrc;
          // 仅读一次目标源，避免重复 IO 与计数漂移；其余两源按各自全量尾部读以维持 chip 计数准确。
          const { parts, counts, nextOffsets } = collect({ [targetSrc]: offset ?? 0 });
          const single = parts[ALL_SRC.indexOf(targetSrc)];
          payload = {
            ...single,
            offsets: nextOffsets,
            cursor: formatCursor(nextOffsets),
            mode: offset && offset > 0 && !single.reset ? ('delta' as const) : ('full' as const),
            counts: { all: counts.bridge + counts.snowluma + counts.watchdog, ...counts },
          };
        } else {
          // 未知 src 回「全部」，不再假回落 bridge（避免 all 与 bridge 字节级一致）。
          payload = mergeAll(cursorRaw);
        }
        ctx.json(res, 200, payload);
      } catch {
        ctx.json(res, 200, {
          ok: false,
          src: rawSrc,
          file: null,
          exists: false,
          offset: 0,
          cursor: null,
          reset: false,
          lines: [],
          counts: null,
          error: 'local_source_unavailable'
        });
      }
    }, { readOnly: true, timeoutMs: 8000 });
  }
};
