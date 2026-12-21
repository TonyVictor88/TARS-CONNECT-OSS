/**
 * M2 /api/timeline —— 本机直读六源（bridge / tool / activity / watchdog / dsh / superagent）并归轮。
 *
 * 忠实移植老面板 getTimeline() / handleTimeline() 的解析与归轮语义；响应字段集一个字不改。
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { BRIDGE_LOG, LOG_DIR, ROOT, TL_TOOL, TL_ACTIVITY, TL_DSH } from './paths.ts';

const TL_TAIL_BYTES = 4 * 1024 * 1024;
const TL_GAP_MS = 90 * 1000;
const TL_MAX_EVENTS = 20000;
const TL_CACHE_MS = 2500;
const SUPERAGENT_SQLITE_LIMIT = 1000;
const require = createRequire(import.meta.url);

const TL_FILES = {
  bridge: BRIDGE_LOG,
  tool: TL_TOOL,
  activity: TL_ACTIVITY,
  dsh: TL_DSH,
};

const KEY_RE = /(private:\d+|group:\d+)/;
/** 令牌脱敏：覆盖「【会话令牌】xxx」与 agent_token / x-agent-token 赋值形态。 */
const TOKEN_REDACT_RE = /(【会话令牌】\S+|(?:agent_?token|x-agent-token)["']?\s*[:=]\s*["']?[A-Za-z0-9._-]+)/gi;

/** DecisionKind 中文标签（accept 接单 / reopen 重开 / stop 停止 / ignore 忽略 / unavailable 未完成）。 */
const DECISION_LABEL: Record<string, string> = {
  accept: '接单',
  reopen: '重开',
  stop: '停止',
  ignore: '忽略',
  unavailable: '未完成',
};

function redactTimelineText(s: unknown): string {
  return String(s == null ? '' : s).replace(TOKEN_REDACT_RE, '[REDACTED_TOKEN]');
}

/** 定位 DSH superagent 的 orchestrator.sqlite（env 最高优先；未设 env 时回退 ROOT 下相对段，不写死盘符）。 */
function resolveOrchestratorDbPath(): string | null {
  const env = process.env.DSH_ORCHESTRATOR_DB;
  if (env && env.trim()) {
    // env 显式指定：缺失即按该路径降级，不再回退相对候选。
    try {
      if (fs.statSync(env).isFile()) return env;
    } catch {
      /* 不存在 */
    }
    return null;
  }
  const rels = [
    path.join(ROOT, 'vivian', 'state', 'superagent', 'orchestrator.sqlite'),
    path.join(ROOT, 'vivian', 'home', 'profiles', 'vivian', 'superagent', 'orchestrator.sqlite'),
    path.join(ROOT, 'vivian', 'plugins', 'dsh-superagent-vivian', 'data', 'orchestrator.sqlite'),
  ];
  for (const p of rels) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* 不存在继续 */
    }
  }
  return null;
}

function parseEpochMs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
  if (typeof v === 'string' && v.trim()) {
    const asNum = Number(v);
    if (Number.isFinite(asNum)) return asNum > 1e12 ? asNum : asNum * 1000;
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function parseJsonSafe(v: unknown): Record<string, unknown> | null {
  if (v == null) return null;
  if (typeof v === 'object') return v as Record<string, unknown>;
  if (typeof v !== 'string' || !v.trim()) return null;
  try {
    const o = JSON.parse(v);
    return o && typeof o === 'object' ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 从行内列 / value JSON 的 meta.roomKey、channel.address.roomKey、threadKey、thread、key、threads[] 抓 key。 */
function extractSuperagentKey(row: Record<string, unknown>, val: Record<string, unknown> | null): string | null {
  const strs: string[] = [];
  const push = (x: unknown) => {
    if (typeof x === 'string' && x) strs.push(x);
  };
  push(row.key);
  push(row.thread);
  if (val) {
    push(val.threadKey);
    push(val.thread);
    const meta = parseJsonSafe(val.meta);
    if (meta) push(meta.roomKey);
    const ch = parseJsonSafe(val.channel);
    if (ch) {
      push(ch.thread);
      const addr = parseJsonSafe(ch.address);
      if (addr) push(addr.roomKey);
    }
    if (Array.isArray(val.threads)) {
      for (const th of val.threads) {
        const o = parseJsonSafe(th);
        if (o) push(o.id);
      }
    }
  }
  for (const s of strs) {
    const m = KEY_RE.exec(s);
    if (m) return m[1];
  }
  return null;
}

function superagentRowTime(row: Record<string, unknown>, val: Record<string, unknown> | null): number | null {
  const raw =
    row.at ?? row.created_at ?? row.updated_at ?? row.sent_at ?? row.received_at ?? row.finished_at ?? row.ts;
  let t = parseEpochMs(raw);
  if (t === null && val) t = parseEpochMs(val.at ?? val.createdAt ?? val.lastAt);
  return t;
}

function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n);
}
function hhmmss(t: number): string {
  const d = new Date(t);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
function ymd(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function clip(s: unknown, n: number): string {
  const str = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return str.length > n ? str.slice(0, n) + '…' : str;
}
function dayStartOf(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

type Tail = { exists: boolean; lines: string[]; size: number; mtimeMs: number; from: number };

/** 只读文件尾部 maxBytes；返回完整行（丢掉被截断的第一行）。 */
function readTail(file: string, maxBytes: number): Tail {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return { exists: false, lines: [], size: 0, mtimeMs: 0, from: 0 };
  }
  if (!st.isFile()) return { exists: false, lines: [], size: 0, mtimeMs: 0, from: 0 };
  const from = Math.max(0, st.size - maxBytes);
  const len = st.size - from;
  let text = '';
  if (len > 0) {
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buf, 0, len, from);
    } finally {
      fs.closeSync(fd);
    }
    text = buf.toString('utf8');
  }
  if (from > 0) {
    const nl = text.indexOf('\n');
    text = nl < 0 ? '' : text.slice(nl + 1);
  }
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  return { exists: true, lines, size: st.size, mtimeMs: st.mtimeMs, from };
}

type DateBreak = { line: number; prevTod: number; tod: number; dayIndex: number; date: string | null };
type Row = { lineNo: number; tod: number; body: string; raw: string; key?: string; t: number; day: number };

/** 给「只有 HH:MM:SS」的行补日期：时间倒退即跨天，末段用 mtime 锚定。 */
function assignLocalDates(rows: Row[], mtimeMs: number): { breaks: DateBreak[]; anchorDayStart: number | null; maxDay: number } {
  const breaks: DateBreak[] = [];
  if (!rows.length) return { breaks, anchorDayStart: null, maxDay: 0 };
  let day = 0;
  let prev: number | null = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (prev !== null && r.tod < prev - 2) {
      day++;
      breaks.push({ line: r.lineNo, prevTod: prev, tod: r.tod, dayIndex: day, date: null });
    }
    r.day = day;
    prev = r.tod;
  }
  let anchorDayStart = dayStartOf(mtimeMs);
  const anchorTod = (mtimeMs - anchorDayStart) / 1000;
  const last = rows[rows.length - 1];
  if (last.tod > anchorTod + 120) anchorDayStart -= 86400000;
  const maxDay = last.day;
  for (const r of rows) r.t = anchorDayStart - (maxDay - r.day) * 86400000 + r.tod * 1000;
  for (const b of breaks) {
    const firstAfter = rows.find((r) => r.lineNo === b.line);
    if (firstAfter) b.date = ymd(firstAfter.t);
  }
  return { breaks, anchorDayStart, maxDay };
}

type Event = {
  t: number;
  src: string;
  key: string | null;
  kind: string;
  text: string;
  ok: boolean | null;
  raw: string;
  tool?: string;
  _orphan?: boolean;
};

function bridgeKind(body: string): string {
  if (/\[fallback\]/.test(body)) return 'fallback';
  if (/\[gate\]|⛔|回复被安全策略拦截|拒绝回退到 DSH|拒绝为 |不在 QQ 桥接白名单内/.test(body)) return 'blocked';
  if (/工具统一发送|工具已发送消息|跳过自动转发/.test(body)) return 'send';
  if (/^\[[^\]]*\]\s*唤醒\s+(?:private|group):/.test(body) || /^唤醒\s+(?:private|group):/.test(body)) return 'wake';
  if (/桥接已启动|控制台已启动|DSH 已就绪|SnowLuma 已连接|桥接模式已确定|恢复了进行中的回合/.test(body)) return 'service';
  return 'other';
}

function activityKind(body: string): string {
  if (/\[fallback\]/.test(body) || /已代发/.test(body)) return 'fallback';
  if (/被拦截|拦截（疑似敏感信息）/.test(body)) return 'blocked';
  if (/消息已入未读：/.test(body)) return 'recv';
  if (/工具统一发送：/.test(body)) return 'send';
  return 'other';
}

/** 日志轮转：桥重启时把 bridge.log 挪成 bridge.log.1。旧→新拼成一条链，缺哪个少哪段。 */
function logChain(base: string): string[] {
  const out: string[] = [];
  for (const p of [base + '.1', base]) {
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.size > 0) out.push(p);
    } catch {
      /* 不存在跳过 */
    }
  }
  return out.length ? out : [base];
}

type FileDiag = {
  file: string;
  exists: boolean;
  size: number;
  tailFrom: number;
  mtime: string | null;
  rows: number;
  anchorDate: string | null;
  breaks: DateBreak[];
};

function parseBridge(): { events: Event[]; diag: { files: FileDiag[]; rows: number; breaks: DateBreak[] } } {
  const events: Event[] = [];
  const files: FileDiag[] = [];
  const breaks: DateBreak[] = [];
  let rowsTotal = 0;
  for (const f of logChain(BRIDGE_LOG)) {
    const tail = readTail(f, TL_TAIL_BYTES);
    const rows: Row[] = [];
    tail.lines.forEach((raw, i) => {
      const m = /^(\d{2}):(\d{2}):(\d{2})\s+\[bridge\]\s?(.*)$/.exec(raw);
      if (!m) return;
      rows.push({ lineNo: i, tod: (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]), body: m[4], raw, t: 0, day: 0 });
    });
    const dates = assignLocalDates(rows, tail.mtimeMs || Date.now());
    for (const b of dates.breaks) breaks.push(Object.assign({ file: f }, b));
    rowsTotal += rows.length;
    for (const r of rows) {
      const km = KEY_RE.exec(r.body);
      const kind = bridgeKind(r.body);
      events.push({
        t: r.t,
        src: 'bridge',
        key: km ? km[1] : null,
        kind,
        text: clip(r.body.replace(/^\[[^\]]*\]\s*/, ''), 200),
        ok: kind === 'fallback' || kind === 'blocked' ? false : null,
        raw: r.raw,
      });
    }
    files.push({
      file: f,
      exists: tail.exists,
      size: tail.size,
      tailFrom: tail.from,
      mtime: tail.mtimeMs ? new Date(tail.mtimeMs).toISOString() : null,
      rows: rows.length,
      anchorDate: dates.anchorDayStart ? ymd(dates.anchorDayStart) : null,
      breaks: dates.breaks,
    });
  }
  return { events, diag: { files, rows: rowsTotal, breaks } };
}

function parseActivity(): { events: Event[]; diag: { files: FileDiag[]; rows: number } } {
  const events: Event[] = [];
  const files: FileDiag[] = [];
  for (const f of logChain(TL_ACTIVITY)) {
    const tail = readTail(f, TL_TAIL_BYTES);
    const rows: Row[] = [];
    tail.lines.forEach((raw, i) => {
      const m = /^\[(\d{2}):(\d{2}):(\d{2})\]\s+(private:\d+|group:\d+)\s+(.*)$/.exec(raw);
      if (!m) return;
      rows.push({ lineNo: i, tod: (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]), key: m[4], body: m[5], raw, t: 0, day: 0 });
    });
    const dates = assignLocalDates(rows, tail.mtimeMs || Date.now());
    for (const r of rows) {
      const kind = activityKind(r.body);
      let text = r.body.replace(/^\[[^\]]*\]\s*/, '');
      if (kind === 'recv') text = text.replace(/^消息已入未读：/, '收：');
      if (kind === 'send') text = text.replace(/^工具统一发送：/, '发：');
      if (kind === 'fallback') text = text.replace(/^\[fallback\]\s*/, '兜底代发：');
      if (kind === 'blocked') text = text.replace(/^agent /, '');
      events.push({
        t: r.t,
        src: 'activity',
        key: r.key || null,
        kind,
        text: clip(text, 200),
        ok: kind === 'fallback' || kind === 'blocked' ? false : kind === 'recv' || kind === 'send' ? true : null,
        raw: r.raw,
      });
    }
    files.push({
      file: f,
      exists: tail.exists,
      size: tail.size,
      tailFrom: tail.from,
      mtime: tail.mtimeMs ? new Date(tail.mtimeMs).toISOString() : null,
      rows: rows.length,
      anchorDate: dates.anchorDayStart ? ymd(dates.anchorDayStart) : null,
      breaks: dates.breaks,
    });
  }
  return { events, diag: { files, rows: events.length } };
}

/** 从 args JSON 里挑「人看得懂的那几个字段」。发送的正文一定要露出来。 */
function toolArgSummary(tool: string, argsStr: string): string {
  let a: unknown = null;
  try {
    a = JSON.parse(argsStr);
  } catch {
    a = null;
  }
  if (!a || typeof a !== 'object') return clip(argsStr || '', 120);
  const o = a as Record<string, unknown>;
  if (o.messages !== undefined) {
    const arr = Array.isArray(o.messages) ? o.messages : [o.messages];
    return clip(arr.join(' / '), 160);
  }
  if (typeof o.message === 'string') return clip(o.message, 160);
  const bits: string[] = [];
  if (o.purpose != null) bits.push('purpose=' + String(o.purpose));
  if (o.timeoutMs != null) bits.push('timeout=' + String(o.timeoutMs));
  if (o.quietMs != null) bits.push('quiet=' + String(o.quietMs));
  if (o.throughSeq != null) bits.push('throughSeq=' + String(o.throughSeq));
  if (o.config && typeof o.config === 'object' && (o.config as Record<string, unknown>).mode) bits.push('mode=' + String((o.config as Record<string, unknown>).mode));
  if (o.remark != null) bits.push('备注=' + clip(String(o.remark), 30));
  if (o.messageId != null) bits.push('msgId=' + String(o.messageId));
  if (o.target != null) bits.push('target=' + String(o.target));
  return bits.length ? bits.join(' ') : clip(argsStr, 120);
}

function parseTool(): { events: Event[]; diag: { file: string; exists: boolean; size: number; mtime: string | null; rows: number; badLines: number } } {
  const f = TL_TOOL;
  const tail = readTail(f, TL_TAIL_BYTES);
  const events: Event[] = [];
  let bad = 0;
  for (const raw of tail.lines) {
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      bad++;
      continue;
    }
    const t = Date.parse(String(o.time));
    if (!Number.isFinite(t)) {
      bad++;
      continue;
    }
    const tool = String(o.tool || '?').replace(/^mcp__snowluma__/, '');
    if (o.type === 'call') {
      events.push({
        t,
        src: 'tool',
        key: typeof o.key === 'string' ? o.key : null,
        kind: 'tool-call',
        tool,
        text: clip(tool + ' · ' + toolArgSummary(tool, String(o.args ?? '')), 220),
        ok: null,
        raw,
      });
    } else {
      const err = o.ok === false ? String(o.error || '失败').replace(/^"?Error:\s*/, '').replace(/"$/, '') : '';
      const gate = o.ok === false && /白名单|拒绝|被拦截|不在|not allowed|不允许/.test(err);
      events.push({
        t,
        src: 'tool',
        key: typeof o.key === 'string' ? o.key : null,
        kind: gate ? 'blocked' : 'tool-result',
        tool,
        text: o.ok === false ? clip(tool + ' 失败 · ' + err, 220) : clip(tool + ' 成功', 120),
        ok: o.ok !== false,
        raw,
      });
    }
  }
  return {
    events,
    diag: {
      file: f,
      exists: tail.exists,
      size: tail.size,
      mtime: tail.mtimeMs ? new Date(tail.mtimeMs).toISOString() : null,
      rows: events.length,
      badLines: bad,
    },
  };
}

function watchdogFiles(): string[] {
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(LOG_DIR)
      .filter((n) => /^tass-watchdog-\d{8}\.log$/.test(n))
      .sort();
  } catch {
    names = [];
  }
  return names.slice(-3).map((n) => path.join(LOG_DIR, n));
}

function parseWatchdog(): { events: Event[]; diag: { files: { file: string; size: number; mtime: string | null; day: string | null }[]; rows: number } } {
  const events: Event[] = [];
  const files: { file: string; size: number; mtime: string | null; day: string | null }[] = [];
  for (const f of watchdogFiles()) {
    const m = /tass-watchdog-(\d{4})(\d{2})(\d{2})\.log$/.exec(f);
    const dayStart = m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : null;
    const tail = readTail(f, TL_TAIL_BYTES);
    files.push({ file: f, size: tail.size, mtime: tail.mtimeMs ? new Date(tail.mtimeMs).toISOString() : null, day: m ? `${m[1]}-${m[2]}-${m[3]}` : null });
    for (const raw of tail.lines) {
      const mm = /^(\d{2}):(\d{2}):(\d{2})\s+\[watchdog\]\s?(.*)$/.exec(raw);
      if (!mm || dayStart === null) continue;
      const body = mm[4];
      const t = dayStart + ((+mm[1]) * 3600 + (+mm[2]) * 60 + (+mm[3])) * 1000;
      const kind = /已拉起|已恢复|看守已开启|看守已接管|gateway-start/.test(body) ? 'service' : 'other';
      events.push({
        t,
        src: 'watchdog',
        key: null,
        kind,
        text: clip(body, 200),
        ok: /失败|退出 [1-9]/.test(body) ? false : kind === 'service' ? true : null,
        raw,
      });
    }
  }
  return { events, diag: { files, rows: events.length } };
}

function parseDsh(): { events: Event[]; diag: { file: string; exists: boolean; size: number; mtime: string | null; rows: number } } {
  const f = TL_DSH;
  const tail = readTail(f, TL_TAIL_BYTES);
  const events: Event[] = [];
  for (const raw of tail.lines) {
    const m = /^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\]\s+\[([^\]]+)\]\s?(.*)$/.exec(raw);
    if (!m) continue;
    const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
    if (!Number.isFinite(t)) continue;
    const body = m[8];
    events.push({
      t,
      src: 'dsh',
      key: (KEY_RE.exec(body) || [null])[0],
      kind: /FAILED|ERROR|失败|exited/.test(body) ? 'other' : 'service',
      text: clip(`[${m[7]}] ${body}`, 200),
      ok: /FAILED|ERROR|失败|exited/.test(body) ? false : /(已启动|已监听|ready|gateway)/.test(body) ? true : null,
      raw,
    });
  }
  return { events, diag: { file: f, exists: tail.exists, size: tail.size, mtime: tail.mtimeMs ? new Date(tail.mtimeMs).toISOString() : null, rows: events.length } };
}

/**
 * 第六源：只读读取 DSH superagent 的 orchestrator.sqlite（触发 / 决策 / 出站 / 效果）。
 * 表名、列名一律经 sqlite_master / PRAGMA table_info 动态探测，兼容真实 schema 与文档假设的老 schema；
 * 文件缺失、锁冲突或运行环境无 node:sqlite 时静默降级为空事件，绝不阻塞主链路。
 */
function parseSuperagentSqlite(): {
  events: Event[];
  diag: { file: string | null; exists: boolean; tables: string[]; rows: number; skipped: number; error: string | null };
} {
  const dbPath = resolveOrchestratorDbPath();
  if (!dbPath) {
    return { events: [], diag: { file: null, exists: false, tables: [], rows: 0, skipped: 0, error: null } };
  }

  let DatabaseSync: new (
    p: string,
    opts?: Record<string, unknown>,
  ) => {
    exec(sql: string): void;
    prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[] };
    close(): void;
  };
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    return { events: [], diag: { file: dbPath, exists: true, tables: [], rows: 0, skipped: 0, error: 'node_sqlite_unavailable' } };
  }

  const events: Event[] = [];
  let skipped = 0;
  let db: InstanceType<typeof DatabaseSync> | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000');
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => String(r.name || ''));
    const tableSet = new Set(tables);

    const colsOf = (t: string): Set<string> =>
      new Set(db!.prepare(`PRAGMA table_info("${t}")`).all().map((c) => String(c.name || '')));

    /** 表名来自 sqlite_master、列名来自 PRAGMA table_info，均为库内白名单；LIMIT 走参数绑定。 */
    const readRecent = (table: string): Record<string, unknown>[] => {
      if (!tableSet.has(table)) return [];
      const cols = colsOf(table);
      const orderCol =
        ['created_at', 'updated_at', 'sent_at', 'received_at', 'finished_at', 'at', 'ts', 'rowid'].find(
          (c) => c === 'rowid' || cols.has(c),
        ) || 'rowid';
      return db!
        .prepare(`SELECT * FROM "${table}" ORDER BY "${orderCol}" DESC LIMIT ?`)
        .all(SUPERAGENT_SQLITE_LIMIT);
    };

    // 1) trigger：进站触发 / 唤醒（老 schema 表名 triggers，列名直挂 text/source）。
    // 人类普通入站（activity「收：」/ bridge 唤醒行已覆盖同一事件）去重跳过，只保留 system / softwake / 非人类触发。
    for (const row of [...readRecent('trigger'), ...readRecent('triggers')]) {
      const val = parseJsonSafe(row.value);
      const t = superagentRowTime(row, val);
      if (t === null) continue;
      const meta = parseJsonSafe(val?.meta);
      const human = val?.human ?? meta?.human;
      const senderName = String(meta?.senderName ?? '');
      const messageId = String(meta?.messageId ?? '');
      const dupHuman = human === true && senderName !== 'system' && !messageId.startsWith('softwake');
      if (dupHuman) {
        skipped++;
        continue;
      }
      const key = extractSuperagentKey(row, val);
      const body = redactTimelineText(val?.text ?? row.text ?? row.body ?? '');
      events.push({
        t,
        src: 'superagent',
        key,
        kind: 'wake',
        text: clip(`[触发] ${body || '子代理被触发'}`, 200),
        ok: true,
        raw: redactTimelineText(JSON.stringify({ table: 'trigger', id: row.id, source: val?.source, key })),
      });
    }

    // 2) decision：决策是过程元信息，一律 other / ok=null，不参与 status 与 failed 计算，不映射成 send。
    for (const row of readRecent('decision')) {
      const val = parseJsonSafe(row.value);
      const t = superagentRowTime(row, val);
      if (t === null) continue;
      const key = extractSuperagentKey(row, val);
      const kindRaw = String(val?.kind ?? row.kind ?? '').toLowerCase();
      const label = DECISION_LABEL[kindRaw] || kindRaw || 'unknown';
      const reason = Array.isArray(val?.reason)
        ? val.reason
            .map((r) => parseJsonSafe(r)?.code ?? String(r))
            .filter(Boolean)
            .join(',')
        : '';
      events.push({
        t,
        src: 'superagent',
        key,
        kind: 'other',
        text: clip(`[决策·${kindRaw || 'unknown'}] ${label}${reason ? ` · ${reason}` : ''}`, 200),
        ok: null,
        raw: redactTimelineText(
          JSON.stringify({ table: 'decision', id: row.id, thread: row.thread, kind: kindRaw, strength: val?.strength, key }),
        ),
      });
    }

    // 3) outbox / replies：出站回复；有 error 或 failed/error 状态记为失败。
    for (const row of [...readRecent('outbox'), ...readRecent('replies')]) {
      const val = parseJsonSafe(row.value);
      const t = superagentRowTime(row, val);
      if (t === null) continue;
      const key = extractSuperagentKey(row, val);
      const statusRaw = String(row.status ?? val?.status ?? '').toLowerCase();
      const failed =
        statusRaw === 'failed' || statusRaw === 'error' || Boolean(row.error) || Boolean(val?.error);
      const body = redactTimelineText(val?.text ?? val?.content ?? row.text ?? row.body ?? row.content ?? '');
      events.push({
        t,
        src: 'superagent',
        key,
        kind: failed ? 'other' : 'send',
        text: clip(failed ? `[出站失败] ${String(row.error ?? val?.error ?? body)}` : `[出站] ${body || '已发送'}`, 200),
        ok: !failed,
        raw: redactTimelineText(JSON.stringify({ table: 'outbox', id: row.id, status: statusRaw, key })),
      });
    }

    // 4) effect：落库效果；attempts / error 非空记为失败。
    for (const row of readRecent('effect')) {
      const val = parseJsonSafe(row.value);
      const t = superagentRowTime(row, val);
      if (t === null) continue;
      const key = extractSuperagentKey(row, val);
      const attempts = Number(row.attempts ?? val?.attempts ?? 0) || 0;
      const err = redactTimelineText(row.error ?? val?.error ?? '');
      const failed = Boolean(err) || attempts > 0;
      events.push({
        t,
        src: 'superagent',
        key,
        kind: failed ? 'other' : 'tool-result',
        text: clip(`[效果] ${err || `attempts=${attempts}` || '已落库'}`, 200),
        ok: !failed,
        raw: redactTimelineText(JSON.stringify({ table: 'effect', kind: row.kind, key, attempts, error: err })),
      });
    }

    // 5) 老 schema 兼容：runs / events 表（房间子代理与主脑执行记录）。
    for (const tbl of ['runs', 'events']) {
      for (const row of readRecent(tbl)) {
        const val = parseJsonSafe(row.value);
        const t = superagentRowTime(row, val);
        if (t === null) continue;
        const key = extractSuperagentKey(row, val);
        const sid = String(row.session_id ?? row.sessionId ?? row.role ?? 'subagent');
        const status = String(row.status ?? row.kind ?? val?.kind ?? '').toLowerCase();
        const failed = status === 'failed' || status === 'error' || Boolean(row.error) || Boolean(val?.error);
        const msg = redactTimelineText(row.summary ?? row.message ?? row.error ?? val?.summary ?? status);
        events.push({
          t,
          src: 'superagent',
          key,
          kind: failed ? 'other' : 'tool-result',
          tool: sid,
          text: clip(`[${sid}] ${msg || '执行完成'}`, 200),
          ok: !failed,
          raw: redactTimelineText(JSON.stringify({ table: tbl, id: row.id, session: sid, status, key })),
        });
      }
    }

    return { events, diag: { file: dbPath, exists: true, tables, rows: events.length, skipped, error: null } };
  } catch (err) {
    return {
      events: [],
      diag: {
        file: dbPath,
        exists: true,
        tables: [],
        rows: 0,
        skipped: 0,
        error: err instanceof Error ? err.message : String(err),
      },
    };
  } finally {
    try {
      db?.close();
    } catch {
      /* 关闭忽略 */
    }
  }
}

type Round = {
  key: string;
  start: number;
  lastT: number;
  events: Event[];
};

/** 归轮：按 key 分组，遇到 wake 或间隔 > 90s 就切新轮；无 key 的行挂到时间上最近的轮。 */
function buildRounds(events: Event[]): Round[] {
  const byKey = new Map<string, Event[]>();
  const orphans: Event[] = [];
  for (const e of events) {
    if (!e.key) {
      orphans.push(e);
      continue;
    }
    if (!byKey.has(e.key)) byKey.set(e.key, []);
    byKey.get(e.key)!.push(e);
  }
  const rounds: Round[] = [];
  for (const [key, list] of byKey) {
    list.sort((a, b) => a.t - b.t);
    let cur: Round | null = null;
    for (const ev of list) {
      if (!cur || ev.kind === 'wake' || ev.t - cur.lastT > TL_GAP_MS) {
        cur = { key, start: ev.t, lastT: ev.t, events: [] };
        rounds.push(cur);
      }
      cur.events.push(ev);
      cur.lastT = ev.t;
    }
  }
  for (const ev of orphans) {
    let best: Round | null = null;
    let bestD = Infinity;
    for (const r of rounds) {
      if (ev.t < r.start - 120000 || ev.t > r.lastT + 180000) continue;
      const d = ev.t < r.start ? r.start - ev.t : ev.t > r.lastT ? ev.t - r.lastT : 0;
      if (d < bestD) {
        bestD = d;
        best = r;
      }
    }
    if (best) best.events.push(ev);
    else ev._orphan = true;
  }
  return rounds;
}

/** 桥/活动日志里的「发送成功」行是元信息，不是正文；能拿到工具里的 messages 就用正文。 */
function cleanSendText(s: string): string {
  return String(s || '')
    .replace(/^发：/, '')
    .replace(/^工具统一发送\s*(?:private|group):\d+\s*[:：]\s*/, '')
    .replace(/^工具已发送消息，跳过自动转发\s*\((?:private|group):\d+\)\s*/, '工具代发（跳过自动转发） ')
    .replace(/^工具统一发送\s*/, '');
}

type FinalRound = {
  id: string;
  key: string;
  start: number;
  end: number;
  date: string;
  from: string;
  to: string;
  durMs: number;
  count: number;
  status: string;
  ok: boolean;
  hasFallback: boolean;
  hasBlocked: boolean;
  failed: number;
  recvCount: number;
  sendCount: number;
  summary: string;
  events: { t: number; at: string; src: string; key: string | null; kind: string; text: string; ok: boolean | null; raw: string; tool: string | null }[];
};

function finalizeRound(r: Round): FinalRound {
  const evs = r.events.sort((a, b) => a.t - b.t);
  const start = evs[0].t;
  const end = evs[evs.length - 1].t;
  const hasFallback = evs.some((e) => e.kind === 'fallback');
  const hasBlocked = evs.some((e) => e.kind === 'blocked');
  const sends = evs.filter((e) => e.kind === 'send');
  const recvs = evs.filter((e) => e.kind === 'recv');
  const failed = evs.filter((e) => e.ok === false && e.kind !== 'blocked' && e.kind !== 'fallback').length;
  const toolSend = evs.filter((e) => e.kind === 'tool-call' && /send_message|qq_reply|qq_send/.test(e.tool || ''));
  const saidDirect = toolSend.length
    ? clip(String(toolSend[toolSend.length - 1].text).split(' · ').slice(1).join(' · '), 70)
    : '';
  const saidMeta = sends.length ? cleanSendText(sends[sends.length - 1].text) : '';
  const said = saidDirect || saidMeta;
  let status = 'idle';
  if (hasBlocked) status = 'blocked';
  else if (hasFallback) status = 'fallback';
  else if (sends.length || toolSend.length) status = 'ok';
  else if (failed) status = 'fail';
  const got = recvs.length ? recvs[recvs.length - 1].text : '';

  let say: string;
  if (hasBlocked && hasFallback) say = '被拦 + 兜底代发';
  else if (hasBlocked) say = '被拦';
  else if (hasFallback) say = '兜底代发';
  else if (said) say = `发「${clip(said, 46)}」`;
  else if (sends.length) say = '已发送';
  else say = '无发送';
  const summary = [got ? `收「${clip(got.replace(/^收：/, ''), 46)}」` : '', say].filter(Boolean).join(' → ');
  return {
    id: `${r.key}@${start}`,
    key: r.key,
    start,
    end,
    date: ymd(start),
    from: hhmmss(start),
    to: hhmmss(end),
    durMs: end - start,
    count: evs.length,
    status,
    ok: status === 'ok',
    hasFallback,
    hasBlocked,
    failed,
    recvCount: recvs.length,
    sendCount: sends.length,
    summary: summary || clip(evs[0].text, 80),
    events: evs.map((e) => ({
      t: e.t,
      at: hhmmss(e.t),
      src: e.src,
      key: e.key,
      kind: e.kind,
      text: e.text,
      ok: e.ok,
      raw: e.raw,
      tool: e.tool || null,
    })),
  };
}

type TimelineData = {
  rounds: FinalRound[];
  events: Event[];
  diag: {
    builtAt: string;
    tailBytes: number;
    gapMs: number;
    files: Record<string, unknown>;
    counts: {
      events: number;
      rounds: number;
      bySrc: Record<string, number>;
      byKind: Record<string, number>;
      orphans: number;
    };
    monotonic: boolean;
  };
};

let tlCache: { sig: string; at: number; data: TimelineData | null } = { sig: '', at: 0, data: null };

function timelineSig(): string {
  const files = [...logChain(BRIDGE_LOG), ...logChain(TL_ACTIVITY), TL_TOOL, TL_DSH, ...watchdogFiles()];
  const base = files
    .map((f) => {
      try {
        const s = fs.statSync(f);
        return `${f}:${s.size}:${Math.floor(s.mtimeMs)}`;
      } catch {
        return `${f}:-`;
      }
    })
    .join('|');
  // 第六源：可解析到 orchestrator.sqlite 时把 size+mtime 纳入签名；解析不到则该段为空、不报错。
  let sa = '';
  try {
    const p = resolveOrchestratorDbPath();
    if (p) {
      const s = fs.statSync(p);
      sa = `|sa:${p}:${s.size}:${Math.floor(s.mtimeMs)}`;
    }
  } catch {
    sa = '';
  }
  return base + sa;
}

function getTimeline(): TimelineData {
  const sig = timelineSig();
  const now = Date.now();
  if (tlCache.data && tlCache.sig === sig && now - tlCache.at < TL_CACHE_MS) return tlCache.data;

  const parts = {
    bridge: parseBridge(),
    tool: parseTool(),
    activity: parseActivity(),
    watchdog: parseWatchdog(),
    dsh: parseDsh(),
  };
  const sa = parseSuperagentSqlite();
  let events: Event[] = [];
  for (const k of Object.keys(parts)) events = events.concat(parts[k as keyof typeof parts].events);
  events = events.concat(sa.events);
  events.sort((a, b) => a.t - b.t);
  if (events.length > TL_MAX_EVENTS) events = events.slice(-TL_MAX_EVENTS);

  const rounds = buildRounds(events).map(finalizeRound);
  rounds.sort((a, b) => b.start - a.start);

  const monotonic = ((): boolean => {
    for (const k of ['bridge', 'activity', 'tool', 'dsh', 'watchdog'] as const) {
      const list = parts[k].events;
      for (let i = 1; i < list.length; i++) if (list[i].t < list[i - 1].t) return false;
    }
    return true;
  })();

  const data: TimelineData = {
    rounds,
    events,
    diag: {
      builtAt: new Date(now).toISOString(),
      tailBytes: TL_TAIL_BYTES,
      gapMs: TL_GAP_MS,
      files: {
        bridge: parts.bridge.diag,
        tool: parts.tool.diag,
        activity: parts.activity.diag,
        watchdog: parts.watchdog.diag,
        dsh: parts.dsh.diag,
        superagent: sa.diag,
      },
      counts: {
        events: events.length,
        rounds: rounds.length,
        bySrc: ['bridge', 'tool', 'activity', 'watchdog', 'dsh', 'superagent'].reduce(
          (o, s) => ((o[s] = events.filter((e) => e.src === s).length), o),
          {} as Record<string, number>,
        ),
        byKind: events.reduce((o, e) => ((o[e.kind] = (o[e.kind] || 0) + 1), o), {} as Record<string, number>),
        orphans: events.filter((e) => e._orphan).length,
      },
      monotonic,
    },
  };
  tlCache = { sig, at: now, data };
  return data;
}

type RoundLite = {
  id: string;
  key: string;
  start: number;
  end: number;
  date: string;
  from: string;
  to: string;
  durMs: number;
  count: number;
  status: string;
  ok: boolean;
  hasFallback: boolean;
  hasBlocked: boolean;
  failed: number;
  recvCount: number;
  sendCount: number;
  summary: string;
};

function roundLite(r: FinalRound): RoundLite {
  return {
    id: r.id,
    key: r.key,
    start: r.start,
    end: r.end,
    date: r.date,
    from: r.from,
    to: r.to,
    durMs: r.durMs,
    count: r.count,
    status: r.status,
    ok: r.ok,
    hasFallback: r.hasFallback,
    hasBlocked: r.hasBlocked,
    failed: r.failed,
    recvCount: r.recvCount,
    sendCount: r.sendCount,
    summary: r.summary,
  };
}

export type TimelineQuery = { key?: string; round?: string; q?: string; src?: string; limit?: string };

export type TimelineResult = { status: number; body: Record<string, unknown> };

/** /api/timeline 查询分派（列表 / 单轮 / 关键词），返回状态码与响应体。 */
export function handleTimeline(query: TimelineQuery): TimelineResult {
  let data: TimelineData;
  try {
    data = getTimeline();
  } catch (e) {
    return { status: 500, body: { ok: false, error: String((e as Error)?.message || e) } };
  }
  const key = String(query.key || '').trim();
  const roundId = String(query.round || '').trim();
  const q = String(query.q || '').trim();
  const src = String(query.src || '').trim();
  const lim = Math.min(500, Math.max(1, Number(query.limit) || 50) || 50);
  const matchSrc = (r: FinalRound): boolean => !src || r.events.some((e) => e.src === src);

  if (roundId) {
    const r = data.rounds.find((x) => x.id === roundId);
    if (!r) return { status: 404, body: { ok: false, error: '没有这一轮（可能已滚出窗口）', round: roundId } };
    if (src && !r.events.some((e) => e.src === src)) {
      return { status: 404, body: { ok: false, error: '这一轮不含该来源事件', round: roundId, src } };
    }
    return { status: 200, body: { ok: true, round: r, diag: { counts: data.diag.counts } } };
  }

  const keys = [...new Set(data.rounds.map((r) => r.key))].sort();

  if (q) {
    const needle = q.toLowerCase();
    const hits = data.rounds
      .filter((r) => (key ? r.key === key : true))
      .filter(matchSrc)
      .map((r) => ({
        r,
        evs: r.events.filter(
          (e) =>
            (!src || e.src === src) &&
            ((e.text || '').toLowerCase().includes(needle) || (e.raw || '').toLowerCase().includes(needle)),
        ),
      }))
      .filter((x) => x.evs.length > 0);
    return {
      status: 200,
      body: {
        ok: true,
        q,
        key: key || null,
        total: hits.length,
        rounds: hits.slice(0, lim).map((x) =>
          Object.assign(roundLite(x.r), {
            matched: x.evs.slice(0, 5).map((e) => ({ at: e.at, src: e.src, kind: e.kind, text: clip(e.text, 160) })),
          }),
        ),
        diag: { counts: data.diag.counts },
      },
    };
  }

  const list = data.rounds.filter((r) => (key ? r.key === key : true)).filter(matchSrc).slice(0, lim);
  return {
    status: 200,
    body: {
      ok: true,
      key: key || null,
      limit: lim,
      total: data.rounds.filter((r) => (key ? r.key === key : true)).filter(matchSrc).length,
      keys,
      rounds: list.map(roundLite),
      diag: data.diag,
    },
  };
}
