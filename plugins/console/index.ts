// console · 日志流（只读）。本机直读 bridge / snowluma / watchdog 核心三源，
// 并动态发现现行链路与插件日志（service-ops / service-bridge / dsh / runtime/plugin-*.log / runtime/logs/service-*.log）；
// src=all 并发拉取全部分类 → 跨源去重 → 按行内时间戳排序 → 截断 MAX_LINES，回显 src=all；
// 各源响应统一附 sources[]（动态元数据）与 counts（去重前行数）供前端动态生成 chip；
// 本地源失败时返回固定离线形状（不回落老面板），一律 200 + ok:false 降级形状。
import fs from 'node:fs';
import path from 'node:path';
import { readLogs } from '../../server/data/local/logs.ts';
import { MAX_LINES, TARS_CONNECT_ROOT } from '../../server/data/local/paths.ts';

const CORE_IDS = ['bridge', 'snowluma', 'watchdog'] as const;
const TIME_RE = /^(\d{2}):(\d{2}):(\d{2})/;
const SNOW_FILE_RE = /^snowluma-\d{4}-\d{2}-\d{2}\.log$/;
const SNOW_LINE_RE = /^(\d{2}:\d{2}:\d{2})\s+([A-Z]+)\s+\[([^\]]+)\]\s?(.*)$/;
const WATCHDOG_FILE_RE = /^(?:tass-)?watchdog-\d{4}-?\d{2}-?\d{2}\.log$/i;
const DSH_WEB_LOG_RE = /^(?:vivian-web|dsh)[-\d]*\.log$/i;
const PLUGIN_LOG_RE = /^plugin-([a-z0-9_-]+)\.log$/i;
const SERVICE_LOG_RE = /^service-([a-z0-9_-]+)\.log$/i;
const ISO_PREFIX_RE = /^\[?(?:\d{4}-\d{2}-\d{2}[T\s])?(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z?\]?\s*(.*)$/;
const CURSOR_KEY_RE = /^[a-z0-9_-]+$/i;

const PLUGIN_LABELS: Record<string, string> = {
  'low-power': '态势感知',
  tts: '语音 TTS',
  see: '陪看视觉',
  monitor: '监看',
  snowluma: 'SnowLuma插件',
  guardian: '看守插件',
  vivian: 'DSH 主脑',
  entity: '实体',
  archive: '存档',
  knowledge: '知识库',
  bridge: '桥插件',
};

const SERVICE_LABELS: Record<string, string> = {
  ops: '服务启停',
  bridge: '桥启动',
  snowluma: 'SnowLuma启动',
  tts: 'TTS启动',
  vivian: 'DSH启动',
  monitor: '监看启动',
};

export type LogSourceKind = 'core' | 'service' | 'chain' | 'plugin';

export type LogSourceDescriptor = {
  id: string;
  label: string;
  tag: string;
  kind: LogSourceKind;
  file: string | null;
  exists: boolean;
};

type SourceReadResult = {
  ok: boolean;
  src: string;
  file: string | null;
  exists: boolean;
  offset: number;
  reset?: boolean;
  lines: string[];
};

type MultiOffsets = Record<string, number>;

/** 行内时间戳换算成当日秒数；无时间戳返回 null（按到达序保留）。 */
function secondsOf(line: string): number | null {
  const m = String(line).match(TIME_RE);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function latestMatchingFile(dir: string, re: RegExp): string | null {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  let best: string | null = null;
  let bestMtime = -Infinity;
  for (const n of names) {
    if (!re.test(n)) continue;
    const p = path.join(dir, n);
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

/** 取最新一份 snowluma-YYYY-MM-DD.log（按 mtime 新者优先）；目录 / 文件缺失返回 null。 */
function latestSnowFile(rootDir = TARS_CONNECT_ROOT): string | null {
  return latestMatchingFile(path.join(rootDir, 'SnowLuma', 'logs'), SNOW_FILE_RE);
}

/**
 * 现网 watchdog 日志真源：优先读 guardian 实际写入的 runtime/guardian.log，
 * 其次扫描 logs/ 下最新的 (tass-)watchdog-YYYY[-]MM[-]DD.log。
 */
function latestWatchdogFile(rootDir = TARS_CONNECT_ROOT): string | null {
  const liveFile = path.join(rootDir, 'runtime', 'guardian.log');
  if (isFile(liveFile)) return liveFile;
  return latestMatchingFile(path.join(rootDir, 'logs'), WATCHDOG_FILE_RE);
}

/** 探测现行 DSH 主脑日志（vivian/logs、dsh/logs 或 runtime/plugin-vivian.log）。 */
function latestDshFile(rootDir = TARS_CONNECT_ROOT): string | null {
  const candidates = [
    latestMatchingFile(path.join(rootDir, 'vivian', 'logs'), DSH_WEB_LOG_RE),
    latestMatchingFile(path.join(rootDir, 'dsh', 'logs'), DSH_WEB_LOG_RE),
    path.join(rootDir, 'runtime', 'plugin-vivian.log'),
  ].filter((p): p is string => Boolean(p) && isFile(p));
  if (!candidates.length) return null;
  let best: string | null = null;
  let bestMtime = -Infinity;
  for (const p of candidates) {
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

/**
 * 动态发现本机全部控制台日志源：
 * - 核心 3 源（bridge / snowluma / watchdog）常驻，确保兼容旧筛选与计数契约；
 * - 现行链路与运行期日志（service-ops / service-bridge / dsh / runtime/logs/service-*.log / runtime/plugin-*.log）
 *   按磁盘存在性实时发现并赋予清晰中文标签。
 */
export function discoverLogSources(rootDir = TARS_CONNECT_ROOT): LogSourceDescriptor[] {
  const bridgeFile = path.join(rootDir, 'qq-bridge', 'state', 'bridge.log');
  const snowFile = latestSnowFile(rootDir);
  const watchFile = latestWatchdogFile(rootDir);

  const sources: LogSourceDescriptor[] = [
    {
      id: 'bridge',
      label: 'QQ 桥',
      tag: '[bridge]',
      kind: 'core',
      file: isFile(bridgeFile) ? bridgeFile : null,
      exists: isFile(bridgeFile),
    },
    {
      id: 'snowluma',
      label: 'SnowLuma',
      tag: '[snowluma]',
      kind: 'core',
      file: snowFile,
      exists: Boolean(snowFile),
    },
    {
      id: 'watchdog',
      label: '看守',
      tag: '[watchdog]',
      kind: 'core',
      file: watchFile,
      exists: Boolean(watchFile),
    },
  ];

  const seenIds = new Set<string>(CORE_IDS);
  const claimedFiles = new Set<string>(
    sources.map((s) => (s.file ? path.resolve(s.file).toLowerCase() : '')).filter(Boolean),
  );

  // 1. DSH 主脑日志
  const dshFile = latestDshFile(rootDir);
  if (dshFile) {
    sources.push({
      id: 'dsh',
      label: 'DSH 主脑',
      tag: '[dsh]',
      kind: 'chain',
      file: dshFile,
      exists: true,
    });
    seenIds.add('dsh');
    claimedFiles.add(path.resolve(dshFile).toLowerCase());
  }

  // 2. runtime/logs/service-*.log（服务启停与桥启动优先排前）
  const svcLogsDir = path.join(rootDir, 'runtime', 'logs');
  const preferredSvc = ['ops', 'bridge'];
  let svcNames: string[] = [];
  try {
    svcNames = fs.readdirSync(svcLogsDir);
  } catch {
    svcNames = [];
  }
  const svcSlugs: string[] = [];
  for (const n of svcNames) {
    const m = n.match(SERVICE_LOG_RE);
    if (!m) continue;
    const slug = m[1].toLowerCase();
    const full = path.join(svcLogsDir, n);
    if (!isFile(full)) continue;
    svcSlugs.push(slug);
  }
  svcSlugs.sort((a, b) => {
    const ia = preferredSvc.indexOf(a);
    const ib = preferredSvc.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });
  for (const slug of svcSlugs) {
    const id = `service-${slug}`;
    const full = path.join(svcLogsDir, `service-${slug}.log`);
    const resolved = path.resolve(full).toLowerCase();
    if (seenIds.has(id) || claimedFiles.has(resolved)) continue;
    sources.push({
      id,
      label: SERVICE_LABELS[slug] || `服务·${slug}`,
      tag: `[${id}]`,
      kind: 'service',
      file: full,
      exists: true,
    });
    seenIds.add(id);
    claimedFiles.add(resolved);
  }

  // 3. runtime/plugin-*.log（态势感知、TTS、监看以及未来任何新插件自动纳入）
  const runtimeDir = path.join(rootDir, 'runtime');
  let runtimeNames: string[] = [];
  try {
    runtimeNames = fs.readdirSync(runtimeDir);
  } catch {
    runtimeNames = [];
  }
  const pluginEntries: Array<{ slug: string; full: string }> = [];
  for (const n of runtimeNames) {
    const m = n.match(PLUGIN_LOG_RE);
    if (!m) continue;
    const slug = m[1].toLowerCase();
    const full = path.join(runtimeDir, n);
    if (!isFile(full)) continue;
    pluginEntries.push({ slug, full });
  }
  pluginEntries.sort((a, b) => a.slug.localeCompare(b.slug));
  for (const { slug, full } of pluginEntries) {
    const resolved = path.resolve(full).toLowerCase();
    if (claimedFiles.has(resolved)) continue;
    const id = `plugin-${slug}`;
    if (seenIds.has(id)) continue;
    sources.push({
      id,
      label: PLUGIN_LABELS[slug] || slug,
      tag: `[${id}]`,
      kind: 'plugin',
      file: full,
      exists: true,
    });
    seenIds.add(id);
    claimedFiles.add(resolved);
  }

  return sources;
}

function splitLines(buf: Buffer): string[] {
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
    const lines = splitLines(buf);
    if (from === 0 && lines.length) lines[0] = lines[0].replace(/^\uFEFF/, '');
    return { exists: true, offset: size, reset, lines: lines.slice(-MAX_LINES) };
  }

  const lines = splitLines(buf.subarray(0, nl + 1));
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

/** 归一化任意动态源日志行，确保包含 `[id]` 来源标记便于前端筛选与三列渲染。 */
export function normalizeGenericLines(raw: string[], sourceId: string): string[] {
  const out: string[] = [];
  const escaped = sourceId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alreadyTaggedRe = new RegExp(`^\\d{2}:\\d{2}:\\d{2}\\s+\\[${escaped}\\]`, 'i');
  for (const rawLine of raw) {
    const s = String(rawLine ?? '').trim();
    if (!s) continue;
    if (alreadyTaggedRe.test(s)) {
      out.push(s);
      continue;
    }
    const m = s.match(ISO_PREFIX_RE);
    if (m) {
      const body = m[2].replace(new RegExp(`^\\[${escaped}\\]\\s*`, 'i'), '');
      out.push(`${m[1]} [${sourceId}] ${body}`);
    } else if (out.length) {
      out[out.length - 1] += ' ⏎ ' + s.replace(/\s+/g, ' ');
    } else {
      out.push(`[${sourceId}] ${s}`);
    }
  }
  return out;
}

/** 按描述子读取单个日志源（支持测试注入 rootDir）。 */
export function readSourceFromDescriptor(
  desc: LogSourceDescriptor,
  offsetRaw: unknown,
  useSharedLocalReader = true,
): SourceReadResult {
  const offset = Number(offsetRaw) || 0;

  if (desc.id === 'bridge' && useSharedLocalReader) {
    const res = readLogs('bridge', offsetRaw);
    const nextOffset = Number(res.offset) || 0;
    return {
      ok: res.ok !== false,
      src: 'bridge',
      file: res.file ? path.basename(String(res.file)) : null,
      exists: Boolean(res.exists),
      offset: nextOffset,
      reset: offset > 0 && nextOffset < offset,
      lines: Array.isArray(res.lines) ? res.lines : [],
    };
  }

  if (desc.id === 'snowluma') {
    if (!desc.file) {
      return { ok: true, src: 'snowluma', file: null, exists: false, offset: 0, reset: false, lines: [] };
    }
    const inc = readFileIncrement(desc.file, offset);
    return {
      ok: true,
      src: 'snowluma',
      file: path.basename(desc.file),
      exists: inc.exists,
      offset: inc.offset,
      reset: inc.reset,
      lines: normalizeSnowLines(inc.lines),
    };
  }

  if (desc.id === 'watchdog' && !desc.file && useSharedLocalReader) {
    const fallback = readLogs('watchdog', offsetRaw);
    const nextOffset = Number(fallback.offset) || 0;
    return {
      ok: fallback.ok !== false,
      src: 'watchdog',
      file: fallback.file ? path.basename(String(fallback.file)) : null,
      exists: Boolean(fallback.exists),
      offset: nextOffset,
      reset: offset > 0 && nextOffset < offset,
      lines: Array.isArray(fallback.lines) ? fallback.lines : [],
    };
  }

  if (!desc.file) {
    return { ok: true, src: desc.id, file: null, exists: false, offset: 0, reset: false, lines: [] };
  }

  const inc = readFileIncrement(desc.file, offset);
  return {
    ok: true,
    src: desc.id,
    file: path.basename(desc.file),
    exists: inc.exists,
    offset: inc.offset,
    reset: inc.reset,
    lines: normalizeGenericLines(inc.lines, desc.id),
  };
}

/**
 * 解析复合游标：兼容旧格式 `b=<n>,s=<n>,w=<n>` 及扩展动态键 `b=1,s=2,w=3,service-ops=4`。
 * 格式非法返回 null（回退全量尾部读，fail-closed）。
 */
export function parseCursor(raw: string | null): MultiOffsets | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const pairs = trimmed.split(',');
  const out: MultiOffsets = {};
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0) return null;
    const rawKey = pair.slice(0, eq).trim();
    const rawVal = pair.slice(eq + 1).trim();
    if (!CURSOR_KEY_RE.test(rawKey) || !/^\d+$/.test(rawVal)) return null;
    const key = rawKey === 'b' ? 'bridge' : rawKey === 's' ? 'snowluma' : rawKey === 'w' ? 'watchdog' : rawKey;
    out[key] = Number(rawVal);
  }
  if (!('bridge' in out) || !('snowluma' in out) || !('watchdog' in out)) return null;
  return out;
}

export function formatCursor(offsets: MultiOffsets): string {
  const head = [
    `b=${offsets.bridge ?? 0}`,
    `s=${offsets.snowluma ?? 0}`,
    `w=${offsets.watchdog ?? 0}`,
  ];
  const extras = Object.keys(offsets)
    .filter((k) => k !== 'bridge' && k !== 'snowluma' && k !== 'watchdog')
    .sort()
    .map((k) => `${k}=${offsets[k] ?? 0}`);
  return head.concat(extras).join(',');
}

/** 同步读全部已发现源；每源严格使用各自独立的字节偏移，绝不跨文件混用 offset。 */
function collectAll(sources: LogSourceDescriptor[], offsets: MultiOffsets = {}, useSharedLocalReader = true) {
  const parts = sources.map((desc) => readSourceFromDescriptor(desc, offsets[desc.id] ?? 0, useSharedLocalReader));
  const counts: Record<string, number> = {};
  const nextOffsets: MultiOffsets = {};
  const sourceSummaries = sources.map((desc, idx) => {
    const p = parts[idx];
    counts[desc.id] = p.lines.length;
    nextOffsets[desc.id] = p.offset;
    return {
      id: desc.id,
      label: desc.label,
      tag: desc.tag,
      kind: desc.kind,
      exists: p.exists,
      count: p.lines.length,
    };
  });
  return { parts, counts, nextOffsets, sourceSummaries };
}

/**
 * 合并全部已发现日志源：支持复合游标 `cursor` 精确增量读，
 * 任一源触发截断/轮转时返回 `reset: true` 并做全量重拉，通知前端重建窗口。
 */
function mergeAll(sources: LogSourceDescriptor[], cursorRaw: string | null = null, useSharedLocalReader = true) {
  const reqOffsets = parseCursor(cursorRaw);
  let { parts, counts, nextOffsets, sourceSummaries } = collectAll(sources, reqOffsets ?? {}, useSharedLocalReader);
  const anyReset = Boolean(reqOffsets && parts.some((p) => p.reset));
  if (anyReset) {
    ({ parts, counts, nextOffsets, sourceSummaries } = collectAll(sources, {}, useSharedLocalReader));
  }
  const seen = new Map<string, Set<string>>();
  const merged: string[] = [];
  parts.forEach((part, idx) => {
    const src = sources[idx].id;
    for (const line of part.lines) {
      const text = String(line ?? '');
      const srcs = seen.get(text);
      if (srcs) {
        if (!srcs.has(src)) continue; // 跨源重复跳过；内源重复保留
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
  const totalOffset = Object.values(nextOffsets).reduce((sum, n) => sum + (Number(n) || 0), 0);
  return {
    ok: true,
    src: 'all' as const,
    file: '(merged)',
    exists: parts.some((p) => p.exists),
    offset: totalOffset,
    offsets: nextOffsets,
    cursor: formatCursor(nextOffsets),
    mode: reqOffsets && !anyReset ? ('delta' as const) : ('full' as const),
    reset: anyReset || truncated,
    lines: merged,
    counts: { all: merged.length, ...counts },
    sources: sourceSummaries,
  };
}

export const pageMeta = { sub: '日志流 · 动态多源', icon: 'terminal', stage: 'P1', featureIds: [] };

export default {
  async register(ctx) {
    ctx.addRoute('GET', '/api/logs', async (req, res, query) => {
      const rawSrc = query.get('src') ?? 'all';
      const normalizedSrc = rawSrc === 'watch' ? 'watchdog' : rawSrc;
      const offsetRaw = query.get('offset');
      const cursorRaw = query.get('cursor');
      const offset = offsetRaw !== null && Number.isFinite(Number(offsetRaw)) ? Number(offsetRaw) : null;

      try {
        const sources = discoverLogSources(TARS_CONNECT_ROOT);
        const byId = new Map(sources.map((s) => [s.id, s]));
        let payload;
        if (normalizedSrc === 'all' || !byId.has(normalizedSrc)) {
          payload = mergeAll(sources, cursorRaw, true);
        } else {
          const { parts, counts, nextOffsets, sourceSummaries } = collectAll(sources, { [normalizedSrc]: offset ?? 0 }, true);
          const idx = sources.findIndex((s) => s.id === normalizedSrc);
          const single = parts[idx];
          const allCount = Object.values(counts).reduce((sum, n) => sum + n, 0);
          payload = {
            ...single,
            offsets: nextOffsets,
            cursor: formatCursor(nextOffsets),
            mode: offset && offset > 0 && !single.reset ? ('delta' as const) : ('full' as const),
            counts: { all: allCount, ...counts },
            sources: sourceSummaries,
          };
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
          sources: [],
          error: 'local_source_unavailable',
        });
      }
    }, { readOnly: true, timeoutMs: 8000 });
  },
};
