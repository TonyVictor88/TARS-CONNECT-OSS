/**
 * GET /api/system/bot —— VIVIAN / QQ 机器人状态只读聚合（契约 § 系统面板）。
 *
 * 数据源（真实 schema，禁止臆造字段）：
 *  1. bridge `GET http://127.0.0.1:3100/api/status`：
 *     mode / roleMode / dshReady / ownerQQ / allowGroups / allowPrivate /
 *     socialV2Paused / snowluma{connected, accountOnline, ...} / activity …
 *  2. `<repo>/qq-bridge/state/social-v2.json，真源见 data/local/paths.ts`：
 *     顶层 `paused` / `conversations` / `catchphraseStats` / `moodGlobal`；
 *     `conversations[<group:xxx|private:xxx>].unread` 是消息对象数组（按长度计未读），
 *     时间戳 `lastIncomingAt`（收）/ `lastActionAt`、`lastAiReplyAt`（发）。
 *
 * 只读：不走写门链、不要 token；bridge 不可达回 200 + `ok:false,error:'bridge_unreachable'`，绝不抛 500。
 */
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { findListenerPid } from '../data/local/proc.ts';
import { MOOD_STATE_FILE as SOCIAL_V2_PATH, BRIDGE_CONFIG as BRIDGE_CONFIG_PATH } from '../data/local/paths.ts';

/** bridge 上游主机/端口写死，不接受 query/body 派生（防 SSRF）。 */
const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = 3100;
const BRIDGE_STATUS_URL = `http://${BRIDGE_HOST}:${BRIDGE_PORT}/api/status`;
const BRIDGE_TIMEOUT_MS = 3000;
/** 取进程创建时间的 PowerShell（隐藏窗口；与 proc.ts 同源保底路径）。 */
const PS_EXE =
  process.env.TARS_PWSH || 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const PS_TIMEOUT_MS = 5_000;

/** 端点对外载荷；缺源字段一律 null，不编造。 */
export type BotStatusPayload = {
  ok: boolean;
  error: string | null;
  nickname: string | null;
  online: boolean | null;
  wsConnected: boolean | null;
  dshReady: boolean | null;
  paused: boolean | null;
  roleMode: string | null;
  groups: string[] | null;
  privateAllowed: string[] | null;
  uptimeMs: number | null;
  pid: number | null;
  unread: Record<string, number> | null;
  lastRecvAt: number | null;
  lastSendAt: number | null;
};

/** 读 JSON 状态文件；坏文件/读失败回 null，不抛。 */
async function readJsonFile(path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/** 读 social-v2.json；坏文件/读失败回 null，不抛。 */
async function readSocialV2(): Promise<Record<string, unknown> | null> {
  return readJsonFile(SOCIAL_V2_PATH);
}

/** 读 bridge config.json；坏文件/读失败回 null，不抛。 */
async function readBridgeConfig(): Promise<Record<string, unknown> | null> {
  return readJsonFile(BRIDGE_CONFIG_PATH);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function asStringArray(value: unknown): string[] | null {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  return null;
}

/** 字符串规范化：非字符串或去空白后为空 ⇒ null（空串一律不许冒充有值）。 */
function normalizeString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** 显式「机器人名」候选键（仅取真名字段，不拿 preset slug / workspace 标题顶替）。 */
const NAME_KEYS = ['nickname', 'botName', 'selfName', 'displayName', 'alias', 'name'];

/** 从一条记录里挑首个非空名字字段；都没有回 null。 */
function pickDisplayName(rec: Record<string, unknown> | null): string | null {
  if (!rec) return null;
  for (const key of NAME_KEYS) {
    const name = normalizeString(rec[key]);
    if (name !== null) return name;
  }
  return null;
}

/**
 * 昵称真源顺序：bridge config.json（顶层 / socialV2 / role）→ social-v2.json 顶层。
 * 两处都没有显式名字字段则返回 null；agentPreset 是预设 slug、workspaceTitle 是面板标题，
 * 都不是机器人显示名，不用来顶替。
 */
function resolveNickname(
  cfg: Record<string, unknown> | null,
  social: Record<string, unknown> | null,
): string | null {
  if (cfg) {
    const direct = pickDisplayName(cfg);
    if (direct !== null) return direct;
    const socialCfg = asRecord(cfg.socialV2);
    const fromSocialCfg = pickDisplayName(socialCfg);
    if (fromSocialCfg !== null) return fromSocialCfg;
    const roleCfg = asRecord(cfg.role);
    const fromRoleCfg = pickDisplayName(roleCfg);
    if (fromRoleCfg !== null) return fromRoleCfg;
  }
  return pickDisplayName(social);
}

/** 聚合 social-v2 的未读数与最近收发时间戳。 */
function summarizeSocial(social: Record<string, unknown> | null): {
  unread: Record<string, number> | null;
  lastRecvAt: number | null;
  lastSendAt: number | null;
} {
  if (!social) return { unread: null, lastRecvAt: null, lastSendAt: null };
  const conversations = asRecord(social.conversations);
  if (!conversations) return { unread: null, lastRecvAt: null, lastSendAt: null };

  const unread: Record<string, number> = {};
  let lastRecvAt: number | null = null;
  let lastSendAt: number | null = null;

  for (const [convKey, convRaw] of Object.entries(conversations)) {
    const conv = asRecord(convRaw);
    if (!conv) continue;
    unread[convKey] = Array.isArray(conv.unread) ? conv.unread.length : 0;

    const incoming = asNumber(conv.lastIncomingAt);
    if (incoming !== null && (lastRecvAt === null || incoming > lastRecvAt)) lastRecvAt = incoming;

    const action = asNumber(conv.lastActionAt);
    const reply = asNumber(conv.lastAiReplyAt);
    const send = Math.max(...[action, reply].filter((v): v is number => v !== null));
    if (Number.isFinite(send) && (lastSendAt === null || send > lastSendAt)) lastSendAt = send;
  }

  return { unread, lastRecvAt, lastSendAt };
}

/** 拉 bridge /api/status；超时/连接失败/坏 JSON 都回 null，由调用方归类。 */
async function fetchBridgeStatus(): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BRIDGE_TIMEOUT_MS);
  try {
    const res = await fetch(BRIDGE_STATUS_URL, {
      method: 'GET',
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return asRecord(body);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 跑一段 PowerShell：windowsHide 不弹窗；脚本以 UTF-16LE base64（EncodedCommand）传入，
 * 免引号转义与控制台代码页乱码；超时杀掉子进程。失败回 code=-1，不抛。
 */
function runPs(script: string, timeoutMs: number = PS_TIMEOUT_MS): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(
      PS_EXE,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64],
      { windowsHide: true },
    );
    let out = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: out });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: out });
    });
  });
}

/**
 * 取进程创建时间（毫秒时间戳）。主路 Get-Process.StartTime，失败回落 CIM
 * Win32_Process.CreationDate；两路都失败/解析不出/时间异常 ⇒ null，不用本地时间瞎算。
 */
async function readProcessStartMs(pid: number | null): Promise<number | null> {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return null;
  const script =
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue\n` +
    `if ($p) { Write-Output $p.StartTime.ToString('o'); exit 0 }\n` +
    `$c = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue\n` +
    `if ($c) { Write-Output ([datetime]$c.CreationDate).ToString('o') }`;
  try {
    const res = await runPs(script);
    const line = res.stdout
      .trim()
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (!line) return null;
    const start = new Date(line).getTime();
    if (!Number.isFinite(start) || start <= 0) return null;
    const now = Date.now();
    if (start > now) return null;
    return now - start;
  } catch {
    return null;
  }
}

/**
 * 只读聚合 handler（无参，返回载荷；接线由 index.ts 另一单元负责）。
 * bridge 不可达时回 200 载荷 `{ok:false,error:'bridge_unreachable'}`，不抛异常。
 */
export async function handleSystemBot(): Promise<BotStatusPayload> {
  const status = await fetchBridgeStatus();

  if (!status) {
    return {
      ok: false,
      error: 'bridge_unreachable',
      nickname: null,
      online: null,
      wsConnected: null,
      dshReady: null,
      paused: null,
      roleMode: null,
      groups: null,
      privateAllowed: null,
      uptimeMs: null,
      pid: null,
      unread: null,
      lastRecvAt: null,
      lastSendAt: null,
    };
  }

  const snowluma = asRecord(status.snowluma);
  const social = await readSocialV2();
  const cfg = await readBridgeConfig();
  const { unread, lastRecvAt, lastSendAt } = summarizeSocial(social);

  // paused：bridge 状态优先，缺省回落 social-v2 顶层 paused。
  const paused =
    asBoolean(status.socialV2Paused) ??
    (social ? asBoolean(social.paused) : null);

  // pid 走 netstat 现取；uptimeMs = 当前时间 − bridge 进程创建时间，取不到给 null。
  const pid = await findListenerPid(BRIDGE_PORT);
  const uptimeMs = await readProcessStartMs(pid);

  return {
    ok: true,
    error: null,
    nickname: resolveNickname(cfg, social),
    online: asBoolean(snowluma?.accountOnline),
    wsConnected: asBoolean(snowluma?.connected),
    dshReady: asBoolean(status.dshReady),
    paused,
    roleMode: normalizeString(status.roleMode),
    groups: asStringArray(status.allowGroups),
    privateAllowed: asStringArray(status.allowPrivate),
    uptimeMs,
    pid,
    unread,
    lastRecvAt,
    lastSendAt,
  };
}
