/**
 * 动作闸写接口（核心路由，/api/gate · POST）
 *
 * 数据源权威：<QQ_AGENT_ROOT>\qq-bridge\config.json 的 socialV2.actionGate 段。
 *
 * 闸位顺序（与任务书一致）：
 *  ① 同源门 → ② Content-Type: application/json → ③ 一次性绑定 token（pluginId='gate'，族 'gate'）
 *
 * 入参校验：
 *  - body 只接受 9 个布尔键：enabled / lockAll / allowSend / allowVoice /
 *    allowFileWrite / allowExternalFile / allowMemoryWrite / allowPhone / allowDesktop；
 *  - 白名单外字段 → 400 invalid_field（响应带 field）；
 *  - 非布尔值     → 400 invalid_type（响应带 field）；
 *  - 空 body {}   → 400 bad_request。
 *
 * 落盘顺序（安全第一，缺一步不上）：
 *  ① 严格读基线：损坏 / 缺字段 → 500 config_corrupt，绝不覆盖；
 *  ② 先备份 config.json.bak-<yyyymmdd-hhmmss>（同目录）；备份失败整个操作中止；
 *  ③ 深合并 patch 到内存对象（只动 socialV2.actionGate 的已知键）；
 *  ④ 临时文件 config.json.tmp-<pid>-<hex> → fsync → rename 原子替换；
 *  ⑤ 临时文件校验、原件比对、替换后读回。冲突保留其它写入者的版本和本次备份；
 *  ⑥ 桥在线且提供 REST 时 POST /api/socialV2/config 热同步；失败 / 离线一律
 *    bridgeSynced:false，绝不假装同步成功。
 *
 * 安全边界：
 *  - 控制台令牌只在服务端读取与使用，绝不进响应体；
 *  - 错误响应不泄露服务端绝对路径；成功响应的 backup 为用户已授权配置文件的备份绝对路径；
 *  - 本路由不读环境变量、不接外部域名，出站只允许本机回环 3100。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, copyFile, rm } from 'node:fs/promises';
import { openSync, fsyncSync, closeSync, writeFileSync, readFileSync, existsSync, renameSync, constants } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { randomBytes } from 'node:crypto';
import { EXPLICIT_CONSENT } from '../../qq-bridge/src/action-gate.js';
import { BRIDGE_CONFIG } from '../config.ts';
import { probeTcp } from '../probe.ts';
import { handleWrite } from '../plugins/write-gate.ts';

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

const GATE_PLUGIN_ID = 'gate';

const GATE_KEYS = [
  'enabled',
  'lockAll',
  'allowSend',
  'allowVoice',
  'allowFileWrite',
  'allowExternalFile',
  'allowMemoryWrite',
  'allowPhone',
  'allowDesktop',
] as const;

type GateKey = (typeof GATE_KEYS)[number];
type GateMap = Record<GateKey, boolean>;

const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = 3100;
const BRIDGE_SYNC_PATH = '/api/socialV2/config';
const BRIDGE_TIMEOUT_MS = 4000;

/** 进程内串行锁：避免并发两次写同一基线造成 readback 竞态。 */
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

/** 本地时间戳 yyyymmdd-hhmmss（备份文件名用）。 */
function stampLocal(d: Date = new Date()): string {
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  );
}

/* ------------------------------------------------------------------ */
/* 基线严格读取                                                        */
/* ------------------------------------------------------------------ */

type Baseline = {
  original: string;
  obj: Record<string, unknown>;
  gate: GateMap;
};

/**
 * 严格读配置基线。任何损坏 / 缺段 / 缺键 / 类型不符都返回 null，
 * 调用方必须拒绝覆写，原文件一个字节都不动。
 */
async function readBaseline(): Promise<Baseline | null> {
  let raw: string;
  try {
    raw = await readFile(BRIDGE_CONFIG, 'utf8');
  } catch {
    return null;
  }
  const original = raw;
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const socialV2 = parsed.socialV2;
  if (!isPlainObject(socialV2)) return null;
  const actionGate = socialV2.actionGate;
  if (!isPlainObject(actionGate)) return null;

  const gate = {} as GateMap;
  for (const key of GATE_KEYS) {
    const v = actionGate[key];
    if (EXPLICIT_CONSENT.includes(key) && v === undefined) {
      gate[key] = false;
      continue;
    }
    if (typeof v !== 'boolean') return null;
    gate[key] = v;
  }
  return { obj: parsed, gate, original };
}

/* ------------------------------------------------------------------ */
/* 控制台令牌（只在服务端使用，不回传）                                  */
/* ------------------------------------------------------------------ */

function readConsoleToken(obj: Record<string, unknown>): string {
  const t = obj.consoleToken;
  if (typeof t === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(t.trim())) return t.trim();
  try {
    const fallback = join(dirname(BRIDGE_CONFIG), 'state', 'console-token');
    if (existsSync(fallback)) {
      const v = readFileSync(fallback, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{16,128}$/.test(v)) return v;
    }
  } catch {
    /* 读不到就不带令牌，交由桥侧判失败 */
  }
  return '';
}

/* ------------------------------------------------------------------ */
/* 桥 REST 热同步                                                      */
/* ------------------------------------------------------------------ */

/**
 * 桥在线则 POST /api/socialV2/config 从当前文件重读，禁止重放已过期的高权限快照。
 * 离线 / 超时 / 非 2xx / 桥报 ok:false 一律返回 false，不抛错、不假装成功。
 */
async function syncToBridge(nextGate: GateMap, obj: Record<string, unknown>): Promise<boolean> {
  if (Number(obj.consolePort ?? BRIDGE_PORT) !== BRIDGE_PORT) return false;
  const probe = await probeTcp(BRIDGE_HOST, BRIDGE_PORT, 800);
  if (!probe.up) return false;

  const token = readConsoleToken(obj);
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-tars-gate-sync': 'reload' };
  if (token) headers['x-console-token'] = token;

  let res: Response;
  try {
    res = await fetch(`http://${BRIDGE_HOST}:${BRIDGE_PORT}${BRIDGE_SYNC_PATH}`, {
      method: 'POST',
      headers,
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
    });
  } catch {
    return false;
  }
  if (!res.ok) return false;

  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    return false;
  }
  if (!isPlainObject(data) || data.ok !== true || data.gateReloaded !== true || !isPlainObject(data.config)) return false;
  const live = readbackGate({ socialV2: data.config });
  return live !== null && GATE_KEYS.every(key => live[key] === nextGate[key]);
}

/* ------------------------------------------------------------------ */
/* 落盘（备份 → 合并 → 原子写 → 读回比对 → 失败回滚）                    */
/* ------------------------------------------------------------------ */

type PersistOk = {
  applied: Partial<GateMap>;
  before: GateMap;
  readback: GateMap;
  backup: string;
  bridgeSynced: boolean;
};

type PersistResult =
  | { ok: true; value: PersistOk }
  | { ok: false; status: number; error: string; field?: string };

/** 从读回对象里取全部闸键；缺键 / 类型不符返回 null。 */
function readbackGate(obj: unknown): GateMap | null {
  if (!isPlainObject(obj)) return null;
  const socialV2 = obj.socialV2;
  if (!isPlainObject(socialV2)) return null;
  const actionGate = socialV2.actionGate;
  if (!isPlainObject(actionGate)) return null;
  const gate = {} as GateMap;
  for (const key of GATE_KEYS) {
    const v = actionGate[key];
    if (typeof v !== 'boolean') return null;
    gate[key] = v;
  }
  return gate;
}

async function persistGate(patch: Partial<Record<GateKey, boolean>>): Promise<PersistResult> {
  const baseline = await readBaseline();
  if (baseline === null) {
    return { ok: false, status: 500, error: 'config_corrupt' };
  }

  const before = baseline.gate;
  const next = { ...before };
  const applied: Partial<GateMap> = {};
  for (const [key, value] of Object.entries(patch) as [GateKey, boolean][]) {
    next[key] = value;
    if (value !== before[key]) applied[key] = value;
  }

  // ② 先备份：备份失败整个操作中止，原文件不动。
  const backup = join(dirname(BRIDGE_CONFIG), `${basename(BRIDGE_CONFIG)}.bak-${stampLocal()}-${randomBytes(4).toString('hex')}`);
  try {
    await copyFile(BRIDGE_CONFIG, backup, constants.COPYFILE_EXCL);
    if (await readFile(backup, 'utf8') !== baseline.original) {
      return { ok: false, status: 409, error: 'config_changed' };
    }
  } catch {
    return { ok: false, status: 500, error: 'backup_failed' };
  }

  // ③ 内存对象深合并（只动 socialV2.actionGate）。
  const outObj = baseline.obj;
  const socialV2 = outObj.socialV2;
  if (!isPlainObject(socialV2)) {
    return { ok: false, status: 500, error: 'config_corrupt' };
  }
  socialV2.actionGate = { ...(socialV2.actionGate as Record<string, unknown>), ...next };

  const outText = JSON.stringify(outObj, null, 2);
  JSON.parse(outText); // 序列化产物回解析校验

  // ④ 临时文件 → fsync → rename 原子替换。
  //    Windows 上对只读 fd 做 fsync 会 EPERM，故用 w 模式 fd 写入 + fsync。
  const tmp = `${BRIDGE_CONFIG}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let wroteTmp = false;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    wroteTmp = true;
    try {
      writeFileSync(fd, outText, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (readFileSync(tmp, 'utf8') !== outText) throw new Error('staged_readback_mismatch');
    // 与桥或编辑器发生冲突时，保留新版本。比较到替换之间不让出事件循环。
    if (readFileSync(BRIDGE_CONFIG, 'utf8') !== baseline.original) {
      return { ok: false, status: 409, error: 'config_changed' };
    }
    renameSync(tmp, BRIDGE_CONFIG);
    wroteTmp = false;
  } catch (err) {
    console.error('[gate] persist failed:', (err as NodeJS.ErrnoException).code || 'io_error');
    return { ok: false, status: 500, error: 'persist_failed' };
  } finally {
    if (wroteTmp) {
      try { await rm(tmp, { force: true }); }
      catch { console.error('[gate] temporary file cleanup failed'); }
    }
  }

  // ⑤ 已验证再替换。此后其他进程可能已撤权，不能用旧备份覆盖更新的状态。
  let readback: GateMap | null = null;
  try {
    const raw = await readFile(BRIDGE_CONFIG, 'utf8');
    if (raw !== outText) return { ok: false, status: 409, error: 'config_changed' };
    readback = readbackGate(JSON.parse(raw));
  } catch {
    return { ok: false, status: 500, error: 'readback_mismatch' };
  }
  if (!readback || GATE_KEYS.some(k => readback?.[k] !== next[k])) {
    return { ok: false, status: 500, error: 'readback_mismatch' };
  }

  // ⑥ 桥 REST 热同步（失败如实记 false）。
  const bridgeSynced = await syncToBridge(next, outObj);

  return {
    ok: true,
    value: { applied, before, readback, backup, bridgeSynced },
  };
}

/* ------------------------------------------------------------------ */
/* HTTP 入口                                                           */
/* ------------------------------------------------------------------ */

export async function handleGatePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: GATE_PLUGIN_ID,
    badJsonError: 'bad_request',
    handler: async ({ body }) => {
      const keys = Object.keys(body);
      if (keys.length === 0) {
        sendJson(res, 400, { ok: false, error: 'bad_request' });
        return;
      }

      // 白名单外字段 → invalid_field；类型不符 → invalid_type。
      const patch: Partial<Record<GateKey, boolean>> = {};
      for (const key of keys) {
        if (!(GATE_KEYS as readonly string[]).includes(key)) {
          sendJson(res, 400, { ok: false, error: 'invalid_field', field: key });
          return;
        }
        const value = body[key];
        if (typeof value !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'invalid_type', field: key });
          return;
        }
        patch[key as GateKey] = value;
      }

      if (writeBusy) {
        sendJson(res, 409, { ok: false, error: 'inflight' });
        return;
      }
      writeBusy = true;
      try {
        const result = await persistGate(patch);
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, error: result.error, field: result.field });
          return;
        }
        sendJson(res, 200, { ok: true, ...result.value });
      } finally {
        writeBusy = false;
      }
    },
  });
}
