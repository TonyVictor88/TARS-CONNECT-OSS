/**
 * VIVIAN 核心人设在线编辑（P1-2；/api/tars/persona）
 *
 *  - GET  /api/tars/persona/core
 *      读 `vivian-persona-core.md` 正文 + `vivian/state/prompt-history/` 快照列表（倒序，最多 30 份）。
 *      只读、免 token（与 /api/settings GET 同口径）。
 *  - POST /api/tars/persona/core  body {content, applyAndCompact?: boolean}
 *      ① content 必须非空，UTF-8 字节数 ≤ 32768；
 *      ② 保存前把旧版原子备份成 `prompt-history/<YYYYMMDDTHHMMSSZ>.md`（同秒冲突追加 `-<4hex>`），只留最近 30 份；
 *      ③ 原子写回人设正文；
 *      ④ applyAndCompact=true 时对 idle 会话触发 `/compact`：忙碌会话进 `skippedBusy[]`，失败进 `failed[]`，
 *         任何压缩异常都不回滚已保存的人设，也不把保存判失败。
 *  - POST /api/tars/persona/rollback  body {snapshotName}
 *      强校验 `/^\d{8}T\d{6}Z(?:-[a-z0-9]{4})?\.md$/` 防路径穿越；回滚前先把当前版本备份成新快照，再原子写回。
 *
 * 写门：沿用 `write-gate.ts` 的五道门。token 归属复用 `settings` 插件族 —— 该插件已在 manifest 声明
 * `family: settings`，面板现签的一次性 token（POST /api/tokens {pluginId:'settings', action:'settings'}）
 * 即可过门；不新增插件 id，也不改任何 manifest。
 *
 * 挂载：由主会话在 server/index.ts 统一挂载（本任务不改 index.ts）：
 *   GET/POST /api/tars/persona/core      → handlePersonaCore
 *   POST     /api/tars/persona/rollback  → handlePersonaRollback
 *
 * 安全边界：
 *  - 快照名只接受固定正则，且解析后的绝对路径必须仍在 history 目录内；
 *  - 响应不回传绝对路径，只回快照名与字节数；
 *  - DSH 令牌只从环境变量 / 本机 qq-bridge 配置读取，永不进响应体、不落日志；
 *  - 压缩调用只发本机回环，不留任何外部出口。
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, readdir, stat, mkdir, rename, rm } from 'node:fs/promises';
import { openSync, fsyncSync, closeSync, writeSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { BRIDGE_CONFIG } from '../config.ts';
import { handleWrite } from '../plugins/write-gate.ts';
import { resolvePersonaCoreOwnership } from '../core/cognitive-layers.mjs';

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** 人设正文真源：vivian 插件打包的 prompts 目录。 */
export const PERSONA_CORE_DEFAULT_PATH = join(
  REPO_ROOT,
  'vivian',
  'plugins',
  'dsh-superagent-vivian',
  'prompts',
  'vivian-persona-core.md',
);

/** 人设历史快照目录。 */
export const PERSONA_HISTORY_DEFAULT_DIR = join(REPO_ROOT, 'vivian', 'state', 'prompt-history');

/** 正文上限（UTF-8 字节）。 */
export const PERSONA_CONTENT_MAX_BYTES = 32768;

/** 快照保留份数。 */
export const PERSONA_SNAPSHOT_KEEP = 30;

/** 快照名强校验：`YYYYMMDDTHHMMSSZ.md`，同秒冲突允许 `-<4 位小写字母数字>`。 */
export const SNAPSHOT_NAME_RE = /^\d{8}T\d{6}Z(?:-[a-z0-9]{4})?\.md$/;

/** 写门归属：复用 settings 插件已声明的动作族，不新增插件 id（常量名刻意不含 token 字样）。 */
const PERSONA_GATE_PLUGIN = 'settings';
const PERSONA_GATE_FAMILY = 'settings';

/** DSH 侧「空闲」状态集合：其余一律视为忙碌，压缩时跳过。 */
const IDLE_STATES = new Set(['idle', 'ready', 'completed', 'inactive']);

/** 进程内串行锁：同一时刻只允许一个写/回滚编排，避免备份与写回交错。 */
let writeBusy = false;

/* ------------------------------------------------------------------ */
/* 响应小工具                                                          */
/* ------------------------------------------------------------------ */

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/* ------------------------------------------------------------------ */
/* 纯逻辑（单测直接覆盖）                                              */
/* ------------------------------------------------------------------ */

/** 快照名是否合法（同时用于回滚入参与列表过滤）。 */
export function isValidSnapshotName(name: unknown): name is string {
  return typeof name === 'string' && SNAPSHOT_NAME_RE.test(name);
}

/** 正文校验：非空 + 字节上限。 */
export type ContentCheck =
  | { ok: true; text: string; bytes: number }
  | { ok: false; error: 'invalid_content' | 'content_too_large'; bytes: number };

export function checkPersonaContent(content: unknown): ContentCheck {
  if (typeof content !== 'string') return { ok: false, error: 'invalid_content', bytes: 0 };
  const bytes = Buffer.byteLength(content, 'utf8');
  if (content.trim() === '') return { ok: false, error: 'invalid_content', bytes };
  if (bytes > PERSONA_CONTENT_MAX_BYTES) return { ok: false, error: 'content_too_large', bytes };
  return { ok: true, text: content, bytes };
}

/** UTC 快照主名：`YYYYMMDDTHHMMSSZ`。 */
export function utcSnapshotStamp(d: Date): string {
  return (
    `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  );
}

/** 生成不撞名的快照文件名：同秒已存在时追加 `-<4hex>`。 */
export function snapshotNameFor(d: Date, taken: ReadonlySet<string>, suffix?: string): string {
  const base = `${utcSnapshotStamp(d)}.md`;
  if (!taken.has(base)) return base;
  if (suffix !== undefined) return `${utcSnapshotStamp(d)}-${suffix}.md`;
  for (let i = 0; i < 32; i += 1) {
    const candidate = `${utcSnapshotStamp(d)}-${randomBytes(2).toString('hex')}.md`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${utcSnapshotStamp(d)}-${Date.now().toString(16).slice(-4)}.md`;
}

/** 快照列表：只留合法名，按时间倒序，截到 keep 份。 */
export function orderSnapshots(names: readonly string[], keep: number = PERSONA_SNAPSHOT_KEEP): string[] {
  const valid = names.filter((n) => isValidSnapshotName(n));
  valid.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  return valid.slice(0, Math.max(0, keep));
}

/** 快照名 → 绝对路径；越出 history 目录一律 null。 */
export function resolveSnapshotPath(historyDir: string, name: string): string | null {
  if (!isValidSnapshotName(name)) return null;
  const root = resolve(historyDir);
  const full = resolve(join(root, name));
  return dirname(full) === root ? full : null;
}

/* ------------------------------------------------------------------ */
/* 原子写                                                              */
/* ------------------------------------------------------------------ */

/** 临时文件 + fsync + rename 原子替换；任何失败路径清理临时文件，原文件不动。 */
async function atomicWriteFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let wroteTmp = false;
  try {
    const buf = Buffer.from(text, 'utf8');
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, buf, 0, buf.length, 0);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    wroteTmp = true;
    await rename(tmp, path);
    wroteTmp = false;
  } finally {
    if (wroteTmp) {
      try {
        await rm(tmp, { force: true });
      } catch {
        /* 尽力清理 */
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* DSH 压缩客户端（可注入；默认只连本机回环）                          */
/* ------------------------------------------------------------------ */

export interface SessionSnapshot {
  sessionId: string;
  status: string;
}

export interface CompactCallResult {
  sessionId: string;
  ok: boolean;
  error?: string;
}

export interface CompactSummary {
  /** 是否真的发起了压缩调用（未配置 / 无令牌时为 false）。 */
  attempted: boolean;
  compacted: string[];
  skippedBusy: Array<{ sessionId: string; status: string }>;
  failed: CompactCallResult[];
  /** 整体级失败原因（如 dsh_auth_required / dsh_unreachable）；单会话失败只进 failed[]。 */
  error?: string;
}

export interface PersonaOpsDeps {
  /** 人设正文绝对路径。 */
  personaPath?: string;
  /** 快照目录绝对路径。 */
  historyDir?: string;
  /** 保留份数，默认 30。 */
  keep?: number;
  /** 时钟注入（测试边界用）。 */
  now?: () => Date;
  /** 列出 DSH 会话；未注入时用默认本机客户端（可能因无令牌而失败）。 */
  listSessions?: () => Promise<SessionSnapshot[]>;
  /** 对单个会话触发压缩。 */
  compactSession?: (sessionId: string) => Promise<CompactCallResult>;
  /** DSH 目标覆盖：`null` = 明确无令牌（单测用）；缺省才去读环境变量 / 桥配置。 */
  dshTarget?: DshTarget | null;
}

type DshTarget = { baseUrl: string; token: string };

/**
 * 解析本机 DSH 目标：环境变量优先，其次 qq-bridge/config.json 的 dsh.baseUrl / dsh.authToken。
 * 没有令牌直接返回 null —— 3220 对无令牌请求回 401，本模块绝不假装压缩成功。
 */
function readDshTarget(): DshTarget | null {
  let baseUrl = (process.env.TARS_DSH_BASE_URL ?? '').trim();
  let token = (process.env.TARS_DSH_TOKEN ?? '').trim();
  if (baseUrl === '' || token === '') {
    try {
      const raw = readFileSync(BRIDGE_CONFIG, 'utf8');
      const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw) as {
        dsh?: { baseUrl?: unknown; authToken?: unknown };
      };
      if (baseUrl === '' && typeof parsed?.dsh?.baseUrl === 'string') baseUrl = parsed.dsh.baseUrl.trim();
      if (token === '' && typeof parsed?.dsh?.authToken === 'string') token = parsed.dsh.authToken.trim();
    } catch {
      /* 配置读不到按未配置处理 */
    }
  }
  if (token === '') return null;
  if (baseUrl === '') baseUrl = 'http://127.0.0.1:3220';
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token };
}

function authHeaders(token: string): Record<string, string> {
  return { 'content-type': 'application/json', authorization: `Bearer ${token}` };
}

/** 默认会话列表：GET {baseUrl}/api/sessions，兼容数组与 {sessions:[]} 两种形状。 */
async function defaultListSessions(target: DshTarget): Promise<SessionSnapshot[]> {
  const res = await fetch(`${target.baseUrl}/api/sessions`, {
    headers: authHeaders(target.token),
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`http_${res.status}`);
  const data: unknown = await res.json();
  const rows = Array.isArray(data)
    ? data
    : isPlainObject(data) && Array.isArray(data.sessions)
      ? data.sessions
      : [];
  const out: SessionSnapshot[] = [];
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    const id = row.sessionId ?? row.id;
    const status = row.status ?? row.state;
    if (typeof id !== 'string' || id === '') continue;
    out.push({ sessionId: id, status: typeof status === 'string' ? status : 'unknown' });
  }
  return out;
}

/** 默认单会话压缩：POST {baseUrl}/api/sessions/{id}/compact。 */
async function defaultCompactSession(target: DshTarget, sessionId: string): Promise<CompactCallResult> {
  try {
    const res = await fetch(`${target.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/compact`, {
      method: 'POST',
      headers: authHeaders(target.token),
      body: '{}',
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return { sessionId, ok: false, error: `http_${res.status}` };
    return { sessionId, ok: true };
  } catch (err) {
    return { sessionId, ok: false, error: (err as Error)?.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

/* ------------------------------------------------------------------ */
/* 人设读写编排                                                        */
/* ------------------------------------------------------------------ */

export interface PersonaSnapshotInfo {
  name: string;
  bytes: number;
  at: string | null;
}

export interface PersonaReadResult {
  ok: boolean;
  exists: boolean;
  content: string;
  bytes: number;
  updatedAt: string | null;
  slotId?: string;
  source?: string;
  targetPath?: string;
  activePath?: string;
  revision?: string;
  snapshots: PersonaSnapshotInfo[];
  legacySnapshots?: PersonaSnapshotInfo[];
  maxBytes: number;
  keep: number;
  error?: string;
}

export interface PersonaSaveResult {
  ok: boolean;
  bytes: number;
  updatedAt: string | null;
  snapshot: string | null;
  slotId?: string;
  targetPath?: string;
  revision?: string;
  /** 本次保存是否人设已落盘（压缩失败不影响）。 */
  saved: boolean;
  compact: CompactSummary;
  error?: string;
  activeSlotId?: string;
  expectedSlotId?: string;
  expectedRevision?: string;
  currentRevision?: string;
}

export interface PersonaRollbackResult {
  ok: boolean;
  restoredFrom: string;
  bytes: number;
  updatedAt: string | null;
  slotId?: string;
  targetPath?: string;
  revision?: string;
  /** 回滚前当前版本的备份快照名。 */
  snapshot: string | null;
  error?: string;
  activeSlotId?: string;
  expectedSlotId?: string;
  expectedRevision?: string;
  currentRevision?: string;
}

export interface PersonaOps {
  read(): Promise<PersonaReadResult>;
  save(content: unknown, opts?: {
    applyAndCompact?: boolean;
    expectedSlotId?: string;
    expectedRevision?: string;
    writeTarget?: 'slot' | 'legacy_dsh';
  }): Promise<PersonaSaveResult>;
  rollback(snapshotName: unknown, opts?: {
    expectedSlotId?: string;
    expectedRevision?: string;
    importLegacy?: boolean;
  }): Promise<PersonaRollbackResult>;
}

/** 列快照：目录不存在按空列表处理，不报错。 */
async function listSnapshotFiles(historyDir: string): Promise<Array<{ name: string; bytes: number; at: string | null }>> {
  let names: string[];
  try {
    names = await readdir(historyDir);
  } catch {
    return [];
  }
  const ordered = orderSnapshots(names);
  const rows: Array<{ name: string; bytes: number; at: string | null }> = [];
  for (const name of ordered) {
    try {
      const info = await stat(join(historyDir, name));
      rows.push({ name, bytes: info.size, at: info.mtime.toISOString() });
    } catch {
      rows.push({ name, bytes: 0, at: null });
    }
  }
  return rows;
}

/** 备份当前正文到快照目录，返回快照名；原文件不存在时不备份（返回 null）。 */
async function backupPersona(
  personaPath: string,
  historyDir: string,
  now: Date,
  keep: number,
): Promise<string | null> {
  let old: string;
  try {
    old = await readFile(personaPath, 'utf8');
  } catch {
    return null;
  }
  await mkdir(historyDir, { recursive: true });
  let existing: string[] = [];
  try {
    existing = await readdir(historyDir);
  } catch {
    existing = [];
  }
  const name = snapshotNameFor(now, new Set(existing));
  await atomicWriteFile(join(historyDir, name), old);
  // 只留最近 keep 份：删最旧的合法快照。
  const ordered = orderSnapshots([...existing, name], Number.MAX_SAFE_INTEGER);
  const stale = ordered.slice(keep);
  for (const item of stale) {
    const full = resolveSnapshotPath(historyDir, item);
    if (!full) continue;
    try {
      await rm(full, { force: true });
    } catch {
      /* 清理失败不影响本次保存 */
    }
  }
  return name;
}

/** 对 idle 会话触发压缩；忙碌进 skippedBusy，异常进 failed，绝不抛错。 */
export async function compactIdleSessions(
  deps: Pick<PersonaOpsDeps, 'listSessions' | 'compactSession' | 'dshTarget'>,
): Promise<CompactSummary> {
  const target = deps.dshTarget === undefined ? readDshTarget() : deps.dshTarget;
  const listSessions = deps.listSessions
    ?? (target ? () => defaultListSessions(target) : undefined);
  const compactSession = deps.compactSession
    ?? (target ? (id: string) => defaultCompactSession(target, id) : undefined);
  if (!listSessions || !compactSession) {
    return { attempted: false, compacted: [], skippedBusy: [], failed: [], error: 'dsh_auth_required' };
  }

  let sessions: SessionSnapshot[];
  try {
    sessions = await listSessions();
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unreachable';
    return { attempted: true, compacted: [], skippedBusy: [], failed: [], error: msg === '' ? 'dsh_unreachable' : msg };
  }

  const summary: CompactSummary = { attempted: true, compacted: [], skippedBusy: [], failed: [] };
  for (const session of sessions) {
    const status = String(session.status ?? '').toLowerCase();
    if (!IDLE_STATES.has(status)) {
      summary.skippedBusy.push({ sessionId: session.sessionId, status: status || 'unknown' });
      continue;
    }
    const result = await compactSession(session.sessionId);
    if (result.ok) summary.compacted.push(session.sessionId);
    else summary.failed.push({ sessionId: session.sessionId, ok: false, error: result.error ?? 'compact_failed' });
  }
  return summary;
}

function personaRevision(content: string, exists: boolean): string {
  if (!exists || content === '') return 'empty';
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}

/** 构造人设读写编排（依赖可注入，单测用临时目录 + 假压缩器）。 */
export function createPersonaOps(deps: PersonaOpsDeps = {}): PersonaOps {
  const isInjectedPath = deps.personaPath !== undefined;
  const isInjectedHistory = deps.historyDir !== undefined;
  const keep = deps.keep ?? PERSONA_SNAPSHOT_KEEP;
  const now = deps.now ?? (() => new Date());

  const resolveContext = (writeTarget?: 'slot' | 'legacy_dsh') => {
    if (isInjectedPath) {
      return {
        slotId: 'default',
        source: 'injected',
        readPath: deps.personaPath!,
        writePath: deps.personaPath!,
        targetPath: deps.personaPath!,
        activePath: deps.personaPath!,
        historyDir: isInjectedHistory ? deps.historyDir! : PERSONA_HISTORY_DEFAULT_DIR,
        legacyHistoryDir: null as string | null,
      };
    }
    const ownership = resolvePersonaCoreOwnership(REPO_ROOT);
    const slotAbs = join(REPO_ROOT, ownership.slotRelativePath);
    const activeAbs = join(REPO_ROOT, ownership.activeRelativePath);
    const useLegacyWrite = writeTarget === 'legacy_dsh';
    return {
      slotId: ownership.slotId,
      source: ownership.source,
      readPath: activeAbs,
      // 413-01: 保存默认只写当前槽自己的 L1-self/persona.md，绝不静默改写共享旧 DSH 文件。
      writePath: useLegacyWrite ? PERSONA_CORE_DEFAULT_PATH : slotAbs,
      targetPath: useLegacyWrite ? 'vivian/plugins/dsh-superagent-vivian/prompts/vivian-persona-core.md' : ownership.slotRelativePath,
      activePath: ownership.activeRelativePath,
      historyDir: isInjectedHistory
        ? deps.historyDir!
        : join(REPO_ROOT, 'user-data', 'saves', ownership.slotId, 'L1-self', 'history'),
      legacyHistoryDir: isInjectedHistory ? null : PERSONA_HISTORY_DEFAULT_DIR,
    };
  };

  const ops: PersonaOps = {
    async read(): Promise<PersonaReadResult> {
      const ctx = resolveContext();
      let content = '';
      let exists = false;
      let updatedAt: string | null = null;
      try {
        content = await readFile(ctx.readPath, 'utf8');
        exists = true;
        updatedAt = (await stat(ctx.readPath)).mtime.toISOString();
      } catch {
        exists = false;
      }
      const snapshots = await listSnapshotFiles(ctx.historyDir);
      const legacySnapshots = ctx.legacyHistoryDir ? await listSnapshotFiles(ctx.legacyHistoryDir) : [];
      return {
        ok: true,
        exists,
        content,
        bytes: Buffer.byteLength(content, 'utf8'),
        updatedAt,
        slotId: ctx.slotId,
        source: ctx.source,
        targetPath: ctx.targetPath,
        activePath: ctx.activePath,
        revision: personaRevision(content, exists),
        snapshots,
        ...(legacySnapshots.length > 0 ? { legacySnapshots } : {}),
        maxBytes: PERSONA_CONTENT_MAX_BYTES,
        keep,
      };
    },

    async save(content: unknown, opts: {
      applyAndCompact?: boolean;
      expectedSlotId?: string;
      expectedRevision?: string;
      writeTarget?: 'slot' | 'legacy_dsh';
    } = {}): Promise<PersonaSaveResult> {
      const ctx = resolveContext(opts.writeTarget);
      const compactEmpty: CompactSummary = { attempted: false, compacted: [], skippedBusy: [], failed: [] };
      const check = checkPersonaContent(content);
      if (!check.ok) {
        return { ok: false, bytes: check.bytes, updatedAt: null, snapshot: null, saved: false, compact: compactEmpty, error: check.error };
      }

      if (opts.expectedSlotId && opts.expectedSlotId !== ctx.slotId) {
        return {
          ok: false, bytes: check.bytes, updatedAt: null, snapshot: null, saved: false, compact: compactEmpty,
          error: 'slot_mismatch', activeSlotId: ctx.slotId, expectedSlotId: opts.expectedSlotId,
        };
      }
      let currentContent = '';
      let currentExists = false;
      try {
        currentContent = await readFile(ctx.readPath, 'utf8');
        currentExists = true;
      } catch {
        currentExists = false;
      }
      const currentRevision = personaRevision(currentContent, currentExists);
      if (opts.expectedRevision && opts.expectedRevision !== currentRevision) {
        return {
          ok: false, bytes: check.bytes, updatedAt: null, snapshot: null, saved: false, compact: compactEmpty,
          error: 'revision_conflict', activeSlotId: ctx.slotId, expectedRevision: opts.expectedRevision, currentRevision,
        };
      }

      const at = now();
      let snapshot: string | null = null;
      try {
        snapshot = await backupPersona(ctx.writePath, ctx.historyDir, at, keep);
        await atomicWriteFile(ctx.writePath, check.text);
      } catch {
        return { ok: false, bytes: check.bytes, updatedAt: null, snapshot, saved: false, compact: compactEmpty, error: 'persist_failed' };
      }
      let updatedAt: string | null = null;
      try {
        updatedAt = (await stat(ctx.writePath)).mtime.toISOString();
      } catch {
        updatedAt = at.toISOString();
      }
      const compact = opts.applyAndCompact === true
        ? await compactIdleSessions({
          listSessions: deps.listSessions,
          compactSession: deps.compactSession,
          dshTarget: deps.dshTarget,
        })
        : compactEmpty;
      return {
        ok: true,
        bytes: check.bytes,
        updatedAt,
        snapshot,
        slotId: ctx.slotId,
        targetPath: ctx.targetPath,
        revision: personaRevision(check.text, true),
        saved: true,
        compact,
      };
    },

    async rollback(snapshotName: unknown, opts: {
      expectedSlotId?: string;
      expectedRevision?: string;
      importLegacy?: boolean;
    } = {}): Promise<PersonaRollbackResult> {
      const ctx = resolveContext('slot');
      const empty = (error: string, extra: Partial<PersonaRollbackResult> = {}): PersonaRollbackResult =>
        ({ ok: false, restoredFrom: '', bytes: 0, updatedAt: null, snapshot: null, error, ...extra });
      if (!isValidSnapshotName(snapshotName)) return empty('invalid_snapshot');
      if (opts.expectedSlotId && opts.expectedSlotId !== ctx.slotId) {
        return empty('slot_mismatch', { activeSlotId: ctx.slotId, expectedSlotId: opts.expectedSlotId });
      }
      let currentContent = '';
      let currentExists = false;
      try {
        currentContent = await readFile(ctx.readPath, 'utf8');
        currentExists = true;
      } catch {
        currentExists = false;
      }
      const currentRevision = personaRevision(currentContent, currentExists);
      if (opts.expectedRevision && opts.expectedRevision !== currentRevision) {
        return empty('revision_conflict', { activeSlotId: ctx.slotId, expectedRevision: opts.expectedRevision, currentRevision });
      }

      const sourceDir = opts.importLegacy === true && ctx.legacyHistoryDir ? ctx.legacyHistoryDir : ctx.historyDir;
      const source = resolveSnapshotPath(sourceDir, snapshotName);
      if (source === null) return empty('invalid_snapshot');

      let text: string;
      try {
        text = await readFile(source, 'utf8');
      } catch {
        return empty('snapshot_not_found');
      }
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > PERSONA_CONTENT_MAX_BYTES) return empty('snapshot_too_large');

      const at = now();
      let snapshot: string | null = null;
      try {
        // 回滚前先备份当前版本，避免回滚本身不可逆。
        snapshot = await backupPersona(ctx.writePath, ctx.historyDir, at, keep);
        await atomicWriteFile(ctx.writePath, text);
      } catch {
        return empty('persist_failed');
      }
      let updatedAt: string | null = null;
      try {
        updatedAt = (await stat(ctx.writePath)).mtime.toISOString();
      } catch {
        updatedAt = at.toISOString();
      }
      return {
        ok: true,
        restoredFrom: snapshotName,
        bytes,
        updatedAt,
        slotId: ctx.slotId,
        targetPath: ctx.targetPath,
        revision: personaRevision(text, true),
        snapshot,
      };
    },
  };
  return ops;
}

/* ------------------------------------------------------------------ */
/* HTTP 入口（由 server/index.ts 挂载）                                */
/* ------------------------------------------------------------------ */

let defaultOps: PersonaOps | null = null;

function ops(): PersonaOps {
  if (defaultOps === null) defaultOps = createPersonaOps();
  return defaultOps;
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.writeHead(405, {
    'Content-Type': 'application/json; charset=utf-8',
    'Allow': allow,
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', allow }, null, 2));
}

/** GET /api/tars/persona/core（免 token）；POST 走写门后保存。`deps` 仅供单测注入临时目录。 */
export async function handlePersonaCore(
  req: IncomingMessage,
  res: ServerResponse,
  deps?: PersonaOpsDeps,
): Promise<void> {
  const opsFor = (): PersonaOps => (deps ? createPersonaOps(deps) : ops());
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    try {
      const result = await opsFor().read();
      sendJson(res, 200, result);
    } catch {
      sendJson(res, 500, { ok: false, error: 'read_failed' });
    }
    return;
  }
  if (method !== 'POST') {
    methodNotAllowed(res, 'GET, POST');
    return;
  }

  await handleWrite(req, res, {
    pluginId: PERSONA_GATE_PLUGIN,
    tokenFamily: PERSONA_GATE_FAMILY,
    badJsonError: 'bad_request',
    handler: async ({ body }) => {
      const check = checkPersonaContent(body.content);
      if (!check.ok) {
        sendJson(res, 400, {
          ok: false,
          error: check.error,
          bytes: check.bytes,
          maxBytes: PERSONA_CONTENT_MAX_BYTES,
        });
        return;
      }
      if (writeBusy) {
        sendJson(res, 409, { ok: false, error: 'inflight' });
        return;
      }
      writeBusy = true;
      try {
        const applyAndCompact = body.applyAndCompact === true;
        const expectedSlotId = typeof body.expectedSlotId === 'string' && body.expectedSlotId.trim() ? body.expectedSlotId.trim() : undefined;
        const expectedRevision = typeof body.expectedRevision === 'string' && body.expectedRevision.trim()
          ? body.expectedRevision.trim()
          : (typeof body.baseRevision === 'string' && body.baseRevision.trim() ? body.baseRevision.trim() : undefined);
        const writeTarget = body.writeTarget === 'legacy_dsh' ? 'legacy_dsh' : 'slot';
        const result = await opsFor().save(check.text, { applyAndCompact, expectedSlotId, expectedRevision, writeTarget });
        if (!result.ok) {
          const status = result.error === 'slot_mismatch' || result.error === 'revision_conflict' ? 409 : 500;
          sendJson(res, status, result);
          return;
        }
        sendJson(res, 200, result);
      } finally {
        writeBusy = false;
      }
    },
  });
}

/** POST /api/tars/persona/rollback。`deps` 仅供单测注入临时目录。 */
export async function handlePersonaRollback(
  req: IncomingMessage,
  res: ServerResponse,
  deps?: PersonaOpsDeps,
): Promise<void> {
  const opsFor = (): PersonaOps => (deps ? createPersonaOps(deps) : ops());
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'POST') {
    methodNotAllowed(res, 'POST');
    return;
  }

  await handleWrite(req, res, {
    pluginId: PERSONA_GATE_PLUGIN,
    tokenFamily: PERSONA_GATE_FAMILY,
    badJsonError: 'bad_request',
    handler: async ({ body }) => {
      if (!isValidSnapshotName(body.snapshotName)) {
        sendJson(res, 400, { ok: false, error: 'invalid_snapshot' });
        return;
      }
      if (writeBusy) {
        sendJson(res, 409, { ok: false, error: 'inflight' });
        return;
      }
      writeBusy = true;
      try {
        const expectedSlotId = typeof body.expectedSlotId === 'string' && body.expectedSlotId.trim() ? body.expectedSlotId.trim() : undefined;
        const expectedRevision = typeof body.expectedRevision === 'string' && body.expectedRevision.trim()
          ? body.expectedRevision.trim()
          : (typeof body.baseRevision === 'string' && body.baseRevision.trim() ? body.baseRevision.trim() : undefined);
        const importLegacy = body.importLegacy === true;
        const result = await opsFor().rollback(body.snapshotName, { expectedSlotId, expectedRevision, importLegacy });
        if (!result.ok) {
          const status = result.error === 'snapshot_not_found'
            ? 404
            : result.error === 'invalid_snapshot'
              ? 400
              : result.error === 'slot_mismatch' || result.error === 'revision_conflict'
                ? 409
                : 500;
          sendJson(res, status, result);
          return;
        }
        sendJson(res, 200, result);
      } finally {
        writeBusy = false;
      }
    },
  });
}

