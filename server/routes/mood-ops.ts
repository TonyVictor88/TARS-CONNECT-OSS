/**
 * POST /api/mood —— 情绪记录语义判定开关（核心路由）
 *
 * 数据源权威：<QQ_AGENT_ROOT>\qq-bridge\config.json 的 socialV2.mood.judge.enabled / .shadow
 * （GET /api/mood 的 judge.file / judge.enabled 字段同源同口径，不另猜落点）。
 *
 * 闸位顺序（与 gate.ts 同套四道门）：
 *  ① 同源门 → ② Content-Type: application/json → ③ 一次性绑定 token
 *     （pluginId='mood'，族 'mood'，单次有效）。
 *
 * 三档模式（纯函数 modeToFlags 映射，断言在探针里覆盖）：
 *  - off    → judge.enabled=false, judge.shadow=false（判定关闭）；
 *  - shadow → judge.enabled=true,  judge.shadow=true （判定开，只记影子不进 prompt）；
 *  - live   → judge.enabled=true,  judge.shadow=false（判定真写回心情、进 prompt）。
 *
 * 入参校验：body 顶层键必须恰好是 ['mode'] 或恰好 ['enabled']；
 *  - {mode:'off'|'shadow'|'live'} 新形态；{enabled:boolean} 旧形态兼容
 *    （false≡off、true≡live，不产生第三种解释，见 enabledToMode）；
 *  - mode/enabled 混传或白名单外键 → 400 invalid_field；枚举越界 / 非布尔 → 400 invalid_value。
 *
 * 落盘顺序（安全第一，缺一步不上）：
 *  ① 严格读基线：judge.enabled 与 judge.shadow 都必须是 boolean；损坏 / 缺段 / 缺键 / 类型不符 → 500 config_corrupt，绝不覆盖；
 *  ② 先备份 config.json.bak-<yyyymmdd-hhmmss>-<rand>（同目录，随机后缀避免同秒互相覆盖）；备份失败整个操作中止；
 *  ③ 内存对象合并，仅改 socialV2.mood.judge.enabled 与 judge.shadow；其余字段逐字段比对，有差异拒绝写入；
 *  ④ 临时文件 → fsync → rename 原子替换；
 *  ⑤ 重新读盘比对两键；任一不符 → 500 readback_mismatch，并把备份恢复回去；
 *  ⑥ 桥在线则 POST /api/socialV2/config 发整段 mood 热同步；离线 / 失败如实记 bridgeSynced:false。
 *
 * 安全边界：控制台令牌只在服务端读取使用，绝不进响应体；响应不泄露其余配置值。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, rename, copyFile, rm } from 'node:fs/promises';
import { openSync, fsyncSync, closeSync, writeSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { randomBytes } from 'node:crypto';
import { BRIDGE_CONFIG, readPorts } from '../data/local/paths.ts';
import { bridgeApi, probePort } from '../data/local/bridge-client.ts';
import { handleWrite } from '../plugins/write-gate.ts';

const MOOD_PLUGIN_ID = 'mood';

/** 进程内串行锁：避免并发两次写同一基线造成 readback 竞态。 */
let writeBusy = false;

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

function stampLocal(d: Date = new Date()): string {
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  );
}

/** 三档模式字面量；off=判定关闭，shadow=只记影子不进 prompt，live=真写回并进 prompt。 */
export type MoodMode = 'off' | 'shadow' | 'live';

/** 三档 → judge 两键标志（纯函数）；非法 / 未知 / 大小写不符一律返回 null，便于断言。 */
export function modeToFlags(mode: unknown): { enabled: boolean; shadow: boolean } | null {
  if (mode === 'off') return { enabled: false, shadow: false };
  if (mode === 'shadow') return { enabled: true, shadow: true };
  if (mode === 'live') return { enabled: true, shadow: false };
  return null;
}

/** 旧入参 {enabled} 兼容映射（纯函数）：false≡off、true≡live；非布尔返回 null。 */
export function enabledToMode(enabled: unknown): MoodMode | null {
  if (enabled === false) return 'off';
  if (enabled === true) return 'live';
  return null;
}

type JudgeFlags = { enabled: boolean; shadow: boolean };

type Baseline = {
  obj: Record<string, unknown>;
  before: JudgeFlags;
};

/** 严格读基线：judge.enabled 与 judge.shadow 都必须是 boolean；任何损坏 / 缺段 / 类型不符返回 null。 */
async function readBaseline(): Promise<Baseline | null> {
  let raw: string;
  try {
    raw = await readFile(BRIDGE_CONFIG, 'utf8');
  } catch {
    return null;
  }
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
  const mood = socialV2.mood;
  if (!isPlainObject(mood)) return null;
  const judge = mood.judge;
  if (!isPlainObject(judge)) return null;
  if (typeof judge.enabled !== 'boolean') return null;
  if (typeof judge.shadow !== 'boolean') return null;
  return { obj: parsed, before: { enabled: judge.enabled, shadow: judge.shadow } };
}

/** 深拷贝后剥掉目标两键（judge.enabled / judge.shadow），便于比对「除这两键外是否还有字段被改动」。 */
export function stripTarget(obj: unknown): unknown {
  const copy = JSON.parse(JSON.stringify(obj)) as unknown;
  if (isPlainObject(copy) && isPlainObject(copy.socialV2) && isPlainObject(copy.socialV2.mood) &&
      isPlainObject(copy.socialV2.mood.judge)) {
    delete copy.socialV2.mood.judge.enabled;
    delete copy.socialV2.mood.judge.shadow;
  }
  return copy;
}

type PersistOk = {
  mode: MoodMode;
  enabled: boolean;
  shadow: boolean;
  before: JudgeFlags;
  readback: boolean;
  backup: string;
  bridgeOnline: boolean;
  bridgeSynced: boolean;
  bridgeNote: string;
};

type PersistResult =
  | { ok: true; value: PersistOk }
  | { ok: false; status: number; error: string };

async function persistMood(target: { mode: MoodMode } & JudgeFlags): Promise<PersistResult> {
  const baseline = await readBaseline();
  if (baseline === null) {
    return { ok: false, status: 500, error: 'config_corrupt' };
  }

  const before = baseline.before;
  const outObj = baseline.obj;
  const socialV2 = outObj.socialV2;
  if (!isPlainObject(socialV2)) return { ok: false, status: 500, error: 'config_corrupt' };
  const mood = socialV2.mood;
  if (!isPlainObject(mood)) return { ok: false, status: 500, error: 'config_corrupt' };
  const judge = mood.judge;
  if (!isPlainObject(judge)) return { ok: false, status: 500, error: 'config_corrupt' };

  // ② 先备份：备份失败整个操作中止，原文件不动。时间戳 + 随机后缀，避免同秒两次写互相覆盖备份。
  const backup = join(dirname(BRIDGE_CONFIG), `${basename(BRIDGE_CONFIG)}.bak-${stampLocal()}-${randomBytes(3).toString('hex')}`);
  try {
    await copyFile(BRIDGE_CONFIG, backup);
  } catch {
    return { ok: false, status: 500, error: 'backup_failed' };
  }

  // ③ 内存合并 + 除目标两键外不得有任何差异（变更前先剥目标两键快照）。
  const beforeStrip = JSON.stringify(stripTarget(baseline.obj));
  judge.enabled = target.enabled;
  judge.shadow = target.shadow;
  const outText = JSON.stringify(outObj, null, 2);
  let reparsed: unknown;
  try {
    reparsed = JSON.parse(outText);
  } catch {
    return { ok: false, status: 500, error: 'config_corrupt' };
  }
  if (JSON.stringify(stripTarget(reparsed)) !== beforeStrip) {
    return { ok: false, status: 500, error: 'config_changed_outside_target' };
  }

  // ④ 临时文件 → fsync → rename 原子替换（Windows 只读 fd 调 fsync 会 EPERM，故 w 模式 fd 写入）。
  const tmp = `${BRIDGE_CONFIG}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let wroteTmp = false;
  try {
    const buf = Buffer.from(outText, 'utf8');
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, buf, 0, buf.length, 0);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    wroteTmp = true;
    await rename(tmp, BRIDGE_CONFIG);
    wroteTmp = false;
  } catch (err) {
    console.error('[mood] persist tmp/rename failed:', err && (err as NodeJS.ErrnoException).code,
      err && (err as Error).message);
    if (wroteTmp) {
      try {
        await rm(tmp, { force: true });
      } catch {
        /* 尽力清理 */
      }
    }
    return { ok: false, status: 500, error: 'persist_failed' };
  }

  // ⑤ 重新读盘比对两键；任一不符或读不到 → 回滚备份并报 readback_mismatch。
  let readback: JudgeFlags | null = null;
  try {
    const rbRaw = await readFile(BRIDGE_CONFIG, 'utf8');
    let rbParsed: unknown;
    try {
      rbParsed = JSON.parse(rbRaw.charCodeAt(0) === 0xfeff ? rbRaw.slice(1) : rbRaw);
    } catch {
      rbParsed = null;
    }
    if (isPlainObject(rbParsed) && isPlainObject(rbParsed.socialV2) &&
        isPlainObject(rbParsed.socialV2.mood) && isPlainObject(rbParsed.socialV2.mood.judge)) {
      const rbJudge = rbParsed.socialV2.mood.judge;
      if (typeof rbJudge.enabled === 'boolean' && typeof rbJudge.shadow === 'boolean') {
        readback = { enabled: rbJudge.enabled, shadow: rbJudge.shadow };
      }
    }
  } catch {
    readback = null;
  }

  if (readback === null || readback.enabled !== target.enabled || readback.shadow !== target.shadow) {
    try {
      await copyFile(backup, BRIDGE_CONFIG);
    } catch {
      /* 回滚失败也不再二次覆写 */
    }
    return { ok: false, status: 500, error: 'readback_mismatch' };
  }

  // ⑥ 桥热同步（发整段 mood，浅合并会洗掉其余字段）；离线 / 失败如实记 false。
  const ports = readPorts();
  const online = await probePort(ports.bridgeCtrl).catch(() => false);
  let bridgeSynced = false;
  let bridgeNote = '';
  if (!online) {
    bridgeNote = `已写入配置；桥没在监听 ${ports.bridgeCtrl}，下次启动时生效。`;
  } else {
    try {
      const fullMood = (reparsed as Record<string, unknown>).socialV2;
      const moodSeg = isPlainObject(fullMood) && isPlainObject(fullMood.mood) ? fullMood.mood : null;
      if (moodSeg) {
        await bridgeApi('/api/socialV2/config', { method: 'POST', body: { mood: moodSeg }, timeoutMs: 6000 });
        bridgeSynced = true;
        bridgeNote = '已写入配置并热生效（桥已重载 socialV2.mood.judge，不用重启）。';
      }
    } catch (e) {
      bridgeNote = `已写入配置；热同步失败：${String((e as Error).message || e)}，重启桥后生效。`;
    }
  }

  return {
    ok: true,
    value: {
      mode: target.mode,
      enabled: target.enabled,
      shadow: target.shadow,
      before,
      readback: true,
      backup,
      bridgeOnline: online,
      bridgeSynced,
      bridgeNote,
    },
  };
}

/** POST /api/mood：新形态 { mode: 'off'|'shadow'|'live' }；旧形态 { enabled: boolean } 兼容（false≡off、true≡live）。 */
export async function handleMoodPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: MOOD_PLUGIN_ID,
    badJsonError: 'bad_request',
    handler: async ({ body }) => {
      const keys = Object.keys(body);
      const illegal = keys.find((k) => k !== 'mode' && k !== 'enabled');
      if (illegal !== undefined) {
        sendJson(res, 400, { ok: false, error: 'invalid_field', field: illegal });
        return;
      }
      if (keys.length === 0) {
        sendJson(res, 400, { ok: false, error: 'invalid_field', field: 'enabled' });
        return;
      }
      if (keys.length > 1) {
        // mode 与 enabled 两套口径混传：第二个键即冗余非法键。
        sendJson(res, 400, { ok: false, error: 'invalid_field', field: keys[1] });
        return;
      }

      let mode: MoodMode;
      if (keys[0] === 'mode') {
        const flags = modeToFlags(body.mode);
        if (flags === null) {
          sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'mode' });
          return;
        }
        mode = body.mode as MoodMode;
      } else {
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'enabled' });
          return;
        }
        const mapped = enabledToMode(body.enabled);
        if (mapped === null) {
          sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'enabled' });
          return;
        }
        mode = mapped;
      }

      const want = modeToFlags(mode);
      if (want === null) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'mode' });
        return;
      }

      if (writeBusy) {
        sendJson(res, 409, { ok: false, error: 'inflight' });
        return;
      }
      writeBusy = true;
      try {
        const result = await persistMood({ mode, ...want });
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, error: result.error });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          mode: result.value.mode,
          enabled: result.value.enabled,
          shadow: result.value.shadow,
          path: BRIDGE_CONFIG,
          readback: true,
          backup: result.value.backup,
          was: { enabled: result.value.before.enabled, shadow: result.value.before.shadow },
          wasEnabled: result.value.before.enabled,
          wasShadow: result.value.before.shadow,
          bridge: { online: result.value.bridgeOnline, applied: result.value.bridgeSynced, note: result.value.bridgeNote },
        });
      } finally {
        writeBusy = false;
      }
    },
  });
}
