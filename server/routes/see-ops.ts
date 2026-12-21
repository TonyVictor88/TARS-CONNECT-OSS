/**
 * POST /api/see/* —— 陪看写路由（核心路由）
 *
 * 四条（路径由 server/index.ts 分发，本文件只实现 handler）：
 *   POST /api/see             单次抓帧 / 局域网屏预览 / 屏源清单 / 新增对端屏
 *   POST /api/see/watch       开始一轮连续陪看（可指定 source=局域网对端屏）
 *   POST /api/see/watch/stop  结束当前轮
 *   POST /api/see/ask         陪看中问一句（可带 source 说明问的是哪块屏）
 *
 * 闸位顺序：统一走 `plugins/write-gate.ts` 的五道门，本文件不另写一套：
 *  ① 同源门 → ② Content-Type: application/json → ③ 合法 JSON 对象
 *  ④ 一次性绑定 token（pluginId='see'，族 'see'，单次有效）→ ⑤ 动作白名单（本端点不收 action）
 *
 * 业务语义（照老面板 handleSee*）：真正拿帧 / 调模型 / 发私聊 / 落 config 的是桥 3100，
 * 本服务只做受控代理。**控制台令牌只在服务端携带**（见 bridge-client.ts 的 bridgeApi /
 * bridgeRaw 统一注入），本文件的任何响应体、错误文案都不含 token、也不含对端的原始 url。
 * 桥不在听 → 503 see_unavailable（带 reason），不许 501；桥业务报错 → 502，
 * 409（已在跑 / 未在进行）原样传回页面。
 *
 * 局域网对端屏（W35-P3-A）：控制台页面只有这四条 POST 可达，所以「列屏 / 预览 / 新增对端 /
 * 用某块屏看」都收敛进 `POST /api/see` 的受控子命令（body.want / body.source / body.peer），
 * 不新开未声明的路由（manifest 与 index.ts 不在本卡写入域，也不该为一次改动去动）。
 *   · want:'sources' → 桥 GET /api/see/sources（逐个剥成公开五字段）
 *   · want:'preview' → 桥 GET /api/see/shot?source=<id>（字节转 data URL 回给页面）
 *   · peer:{id,name,url,token?} → 先本地过局域网白名单，再交桥 POST /api/see/peers
 *   · source:'<id>' → 转发给 look / watch / ask
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename } from 'node:path';
import { bridgeApi, bridgeRaw, bridgeStream, probePort } from '../data/local/bridge-client.ts';
import { activateStandaloneForVrr, validateStandalonePort } from './low-power-ops.ts';
import { readPorts } from '../data/local/paths.ts';
import { handleWrite } from '../plugins/write-gate.ts';

const SEE_PLUGIN_ID = 'see';

/**
 * W46：本地多模态（8084/8085）与首帧 WGC 抓取都要时间，单次看屏 / 提问放宽到 60s 上限，
 * 避免「模型还在出字、这边已经判超时」。409 / 502 / 503 口径不变。
 */
const LOOK_TIMEOUT_MS = 60000;
const WATCH_TIMEOUT_MS = 10000;
const ASK_TIMEOUT_MS = 60000;
const SOURCES_TIMEOUT_MS = 10000;
const PREVIEW_TIMEOUT_MS = 10000;
const PEER_WRITE_TIMEOUT_MS = 10000;
const CINEMA_WRITE_TIMEOUT_MS = 20000;

/** 陪看时长（与桥侧 SEE_WATCH_DEFAULT_MS / SEE_WATCH_MAX_MS 同口径）。 */
const WATCH_DEFAULT_DURATION_MS = 5_400_000;  // 缺省 90 分钟
const WATCH_MAX_DURATION_MS = 7_200_000;       // 上限 2 小时；0 = 持续陪看

/** 与 qq-bridge/src/see.js 的 SOURCE_ID_RE 同口径；id 只当标识符，绝不拼进路径命令。 */
const SOURCE_ID_RE = /^[a-z][a-z0-9_-]{0,23}$/;
const REGION_NAME_RE = /^[a-z][a-z0-9_-]{0,15}$/;
const PEER_NAME_MAX = 20;            // 桥侧 seePeerParse 的上限；这里先卡，免得「这里收、那边拒」
const PEER_TOKEN_MAX = 200;
const PREVIEW_MAX_BYTES = 8 * 1024 * 1024;

/* W46 · Cinema 本地片源（与 peer 同级收敛进 POST /api/see 的 body.cinema）。 */
const CINEMA_ID_RE = /^[a-z][a-z0-9._-]{0,23}$/;
const CINEMA_NAME_MAX = 24;
const CINEMA_PATH_MAX = 260;
const CINEMA_MEDIA_RE = /\.(mp4|mkv|mov|avi|webm|m4v|ts)$/i;
const CINEMA_SUB_RE = /\.(srt|ass|ssa|vtt)$/i;
const CINEMA_MAX_POSITION_MS = 12 * 60 * 60 * 1000;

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

type BridgeError = Error & { statusCode?: number };

/** 桥离线 → 503 see_unavailable；返回 true 表示已写响应。 */
async function rejectIfOffline(res: ServerResponse): Promise<boolean> {
  const ports = readPorts();
  const online = await probePort(ports.bridgeCtrl).catch(() => false);
  if (online) return false;
  sendJson(res, 503, {
    ok: false,
    error: 'see_unavailable',
    reason: `桥未连接（${ports.bridgeCtrl} 上没有进程在监听），陪看判定能力不可用`,
  });
  return true;
}

/** 桥业务错误映射：409 原样传回，其余 502。 */
function bridgeErrorStatus(e: unknown): number {
  const code = (e as BridgeError).statusCode;
  return code === 409 ? 409 : 502;
}

/** 屏幕源 id：缺省 → ''；形状不合法 → null（调用方回 400，不静默退回本机看错屏）。 */
function cleanSourceId(value: unknown): string | null {
  const id = String(value ?? '').trim();
  if (!id) return '';
  return SOURCE_ID_RE.test(id) ? id : null;
}

/** 区域名：缺省 → ''；形状不合法 → null。 */
function cleanRegionName(value: unknown): string | null {
  const name = String(value ?? '').trim().toLowerCase();
  if (!name) return '';
  return REGION_NAME_RE.test(name) ? name : null;
}

/** 捕获目标类型：缺省 monitor；只认 monitor / window，非法 → null（调用方回 400）。 */
function cleanTargetKind(value: unknown): string | null {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return 'monitor';
  return v === 'monitor' || v === 'window' ? v : null;
}

/** 显示器序号：缺省 null；必须是非负整数，非法 → null。 */
function cleanMonitorIndex(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

/** 窗口标题：兼收 title 别名；压空白、截断 200 字。 */
function cleanWindowTitle(value: unknown): string {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
}

/** 窗口 hwnd：缺省 0；必须是非负整数。 */
function cleanHwnd(value: unknown): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** 汇总白名单后的捕获目标字段（只放桥侧认得的键，不透传任何多余值）。 */
function seeTargetFields(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const kind = cleanTargetKind(body.targetKind);
  if (kind) out.targetKind = kind;
  const monitorIndex = cleanMonitorIndex(body.monitorIndex);
  if (monitorIndex !== null) out.monitorIndex = monitorIndex;
  const windowTitle = cleanWindowTitle(body.windowTitle ?? body.title);
  if (windowTitle) out.windowTitle = windowTitle;
  const hwnd = cleanHwnd(body.hwnd);
  if (hwnd > 0) out.hwnd = hwnd;
  return out;
}

/**
 * 局域网/回环地址白名单（与 qq-bridge/src/see.js `validateLanUrl` 同口径）。
 * 为什么不 import 桥的 see.js：控制台进程不该因为桥侧模块（js-yaml 等）而改变启动依赖；
 * 这里只需要「拿 URL 判地址」，十几行足够，且规则与单测里的 see.js 版本逐条对齐。
 * @returns {{ok:true,url:string} | {ok:false,error:string}}
 */
function validateLanUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, error: 'url 不能为空（例：http://192.168.3.50:3100）' };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false, error: 'url 不是合法地址（要形如 http://192.168.3.50:3100）' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'url 只接受 http:// 或 https://' };
  if (!u.host) return { ok: false, error: 'url 缺少主机名' };
  if (u.username || u.password) return { ok: false, error: 'url 不能带用户名/密码（令牌请填 token 字段）' };
  if (u.search) return { ok: false, error: 'url 不能带 query（?…）' };
  if (u.hash) return { ok: false, error: 'url 不能带 #（锚点）' };
  if (u.pathname !== '' && u.pathname !== '/') return { ok: false, error: 'url 只能是根地址，不能带路径' };
  if (!isLanHost(u.hostname)) {
    return { ok: false, error: 'url 只能是局域网/回环地址（禁止公网地址：画面与凭据不外发）' };
  }
  return { ok: true, url: `${u.protocol}//${u.host}` };
}

function isLanHost(hostRaw: string): boolean {
  const raw = String(hostRaw ?? '').trim().toLowerCase();
  if (!raw) return false;
  const host = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.includes(':')) {
    if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    if (/^fe[89ab][0-9a-f]:/.test(host)) return true;
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;
    return false;
  }
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const octets = m.slice(1).map((s) => Number(s));
    if (octets.some((n) => n < 0 || n > 255)) return false;
    const [a, b] = octets;
    if (a === 127 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (!host.includes('.')) return true;
  return /\.(?:local|lan|home|internal|localhost)$/.test(host);
}

/** 校验「新增/覆盖一台局域网屏」的请求体，形状与桥侧 POST /api/see/peers 一致。 */
function parsePeerInput(raw: unknown):
  | { ok: true; peer: { id: string; name: string; url: string; token: string } }
  | { ok: false; error: string; field: string } {
  if (!isPlainObject(raw)) return { ok: false, error: 'peer 必须是对象：{ id, name?, url, token? }', field: 'peer' };
  const id = String(raw.id ?? '').trim();
  if (!SOURCE_ID_RE.test(id)) {
    return { ok: false, error: 'id 不合法：必须小写字母开头，只含小写字母/数字/_/-，1~24 位', field: 'id' };
  }
  if (id === 'local') return { ok: false, error: 'id 不能是 local（本机屏保留）', field: 'id' };
  const name = String(raw.name ?? '').replace(/\s+/g, ' ').trim().slice(0, PEER_NAME_MAX) || id;
  const urlCheck = validateLanUrl(raw.url);
  if (!urlCheck.ok) return { ok: false, error: urlCheck.error, field: 'url' };
  const token = String(raw.token ?? '').trim();
  if (token.length > PEER_TOKEN_MAX) return { ok: false, error: `token 太长（最多 ${PEER_TOKEN_MAX} 位）`, field: 'token' };
  return { ok: true, peer: { id, name, url: urlCheck.url, token } };
}

/**
 * 本地文件路径校验（Cinema 片源 / 字幕）：
 *  - 只收盘符绝对路径（`J:\…` / `J:/…`），拒一切协议头（http(s)://、file://、ftp://…）；
 *  - 拒 `..` 穿越、控制字符、超长、空串；UNC / 相对路径一律不认（画面只从本机盘读，不外发）；
 *  - 按用途卡扩展名：片源 .mp4/.mkv/.mov/.avi/.webm/.m4v/.ts，字幕 .srt/.ass/.ssa/.vtt。
 */
function validateLocalFilePath(
  raw: unknown,
  kind: 'media' | 'subtitle',
): { ok: true; path: string } | { ok: false; error: string } {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, error: kind === 'media' ? '片源路径不能为空' : '字幕路径不能为空' };
  if (text.length > CINEMA_PATH_MAX) return { ok: false, error: `路径太长（最多 ${CINEMA_PATH_MAX} 字）` };
  if (/[\u0000-\u001f]/.test(text)) return { ok: false, error: '路径不能含控制字符 / 换行' };
  if (/[a-z][a-z0-9+.-]*:\/\//i.test(text)) return { ok: false, error: '只接受本机文件路径（禁止 http(s) / file:// 等协议头）' };
  if (!/^[A-Za-z]:[\\/]/.test(text)) return { ok: false, error: '必须是盘符绝对路径（如 J:\\影库\\电影.mkv）' };
  if (/(^|[\\/])\.\.([\\/]|$)/.test(text)) return { ok: false, error: '路径不能含 .. 穿越' };
  const extOk = kind === 'media' ? CINEMA_MEDIA_RE.test(text) : CINEMA_SUB_RE.test(text);
  if (!extOk) {
    return {
      ok: false,
      error: kind === 'media' ? '片源只支持 mp4 / mkv / mov / avi / webm / m4v / ts' : '字幕只支持 srt / ass / ssa / vtt',
    };
  }
  return { ok: true, path: text };
}

/** 校验「挂载本地电影（Cinema 模式）」的请求体，形状与桥侧 /api/see/cinema 一致。 */
function parseCinemaInput(raw: unknown):
  | { ok: true; cinema: { id: string; name: string; kind: 'cinema'; file: string; subtitle?: string; positionMs?: number } }
  | { ok: false; error: string; field: string } {
  if (!isPlainObject(raw)) return { ok: false, error: 'cinema 必须是对象：{ file, name?, subtitle?, positionMs? }', field: 'cinema' };
  const fileCheck = validateLocalFilePath(raw.file, 'media');
  if (!fileCheck.ok) return { ok: false, error: fileCheck.error, field: 'file' };

  const idRaw = String(raw.id ?? '').trim().toLowerCase();
  const id = idRaw || 'cinema';
  if (!CINEMA_ID_RE.test(id)) {
    return { ok: false, error: 'id 不合法：小写字母开头，只含小写字母/数字/._-，1~24 位', field: 'id' };
  }
  if (id === 'local') return { ok: false, error: 'id 不能是 local（本机屏保留）', field: 'id' };

  const fallbackName = basename(fileCheck.path).replace(/\.(mp4|mkv|mov|avi|webm|m4v|ts)$/i, '');
  const name = String(raw.name ?? '').replace(/\s+/g, ' ').trim().slice(0, CINEMA_NAME_MAX) || fallbackName.slice(0, CINEMA_NAME_MAX) || id;

  const cinema: { id: string; name: string; kind: 'cinema'; file: string; subtitle?: string; positionMs?: number } = {
    id,
    name,
    kind: 'cinema',
    file: fileCheck.path,
  };

  if (raw.subtitle !== undefined && String(raw.subtitle ?? '').trim() !== '') {
    const subCheck = validateLocalFilePath(raw.subtitle, 'subtitle');
    if (!subCheck.ok) return { ok: false, error: subCheck.error, field: 'subtitle' };
    cinema.subtitle = subCheck.path;
  }

  if (raw.positionMs !== undefined && raw.positionMs !== null && raw.positionMs !== '') {
    const n = Number(raw.positionMs);
    if (!Number.isFinite(n) || n < 0 || n > CINEMA_MAX_POSITION_MS) {
      return { ok: false, error: 'positionMs 必须是 0 ~ 12 小时内的整数（毫秒）', field: 'positionMs' };
    }
    cinema.positionMs = Math.round(n);
  }
  return { ok: true, cinema };
}

/** 桥回来的源对象 → 公开五字段；token / 原始 url / 本地绝对路径即使桥侧将来多给也一律剥掉。 */
function publicSourceOf(raw: unknown): { id: string; name: string; kind: string; urlSafe: string; alive: boolean } {
  const src = isPlainObject(raw) ? raw : {};
  const kindRaw = String(src.kind ?? 'peer').trim().toLowerCase();
  const kind = kindRaw === 'local' ? 'local' : kindRaw === 'cinema' ? 'cinema' : 'peer';
  // urlSafe 只保留协议+主机（去掉凭据/query/路径），解析失败给空串，绝不回显原串。
  let urlSafe = '';
  const rawUrl = String(src.urlSafe ?? src.url ?? '').trim();
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      urlSafe = `${u.protocol}//${u.host}`;
    } catch {
      urlSafe = '';
    }
  }
  return {
    id: String(src.id ?? ''),
    name: String(src.name ?? ''),
    kind,
    urlSafe,
    alive: src.alive === true,
  };
}

/** 桥回来的显示器目标 → 公开几何字段；凭据/路径即使桥侧多给也一律剥掉。 */
function publicMonitorOf(raw: unknown): Record<string, unknown> {
  const m = isPlainObject(raw) ? raw : {};
  return {
    id: String(m.id ?? ''),
    index: Number.isInteger(Number(m.index)) ? Number(m.index) : null,
    name: String(m.name ?? ''),
    primary: m.primary === true,
    x: Number(m.x) || 0,
    y: Number(m.y) || 0,
    width: Number(m.width) || 0,
    height: Number(m.height) || 0,
  };
}

/** 桥回来的窗口目标 → 公开几何字段；只留标题/进程名/矩形/hwnd，绝不回显 url/token/路径。 */
function publicWindowOf(raw: unknown): Record<string, unknown> {
  const w = isPlainObject(raw) ? raw : {};
  return {
    id: String(w.id ?? ''),
    hwnd: Number(w.hwnd) || 0,
    title: String(w.title ?? ''),
    processName: String(w.processName ?? w.process ?? ''),
    x: Number(w.x) || 0,
    y: Number(w.y) || 0,
    width: Number(w.width) || 0,
    height: Number(w.height) || 0,
    minimized: w.minimized === true,
  };
}

/* ── W222-B：二进制 JPEG 预览直通 + 同目标 In-Flight 单飞 ─────────────────────────
 * 目的：免掉每次预览都换一次性 token 的 POST 往返与 Base64 JSON 膨胀。
 * 桥侧 /api/see/shot 对不认识的 query（preview / maxWidth）不报 400，属安全空转提示位。
 * 只读 GET，不经写闸；控制台令牌仍由 bridge-client 统一注入，本文件不碰令牌。
 */
const PREVIEW_FAST_TIMEOUT_MS = 8000;

type PreviewBinaryResult = {
  ok: boolean;
  status: number;
  buf?: Buffer;
  contentType?: string;
  error?: string;
};

const previewBinaryInFlight = new Map<string, Promise<PreviewBinaryResult>>();

/** 页面 query → 桥侧 shot query：source 先卡形状，maxWidth 夹到 320–1920，其余白名单透传。 */
export function buildBridgePreviewQuery(params: URLSearchParams): URLSearchParams {
  const source = String(params.get('source') ?? '').trim() || 'local';
  if (!SOURCE_ID_RE.test(source)) throw new Error('invalid_source');

  const q = new URLSearchParams();
  q.set('source', source);
  q.set('preview', '1');
  const rawW = Number(params.get('maxWidth') ?? '');
  const maxWidth = Number.isFinite(rawW) && rawW > 0 ? Math.min(1920, Math.max(320, Math.round(rawW))) : 960;
  q.set('maxWidth', String(maxWidth));
  for (const key of ['monitorIndex', 'hwnd', 'targetKind', 'crop', 'dir', 'n']) {
    const val = String(params.get(key) ?? '').trim();
    if (val !== '') q.set(key, val);
  }
  return q;
}

/** 单次桥抓帧：HTTP 层异常转成结果对象；传输层异常向上抛，由外层统一转 504。 */
async function runPreviewBinaryJob(coalesceKey: string): Promise<PreviewBinaryResult> {
  const raw = await bridgeRaw(`/api/see/shot?${coalesceKey}`, { timeoutMs: PREVIEW_FAST_TIMEOUT_MS });
  if (raw.status !== 200) {
    return { ok: false, status: raw.status === 410 ? 410 : 502, error: `bridge_http_${raw.status}` };
  }
  const contentType = String(raw.contentType || '').split(';')[0].trim().toLowerCase();
  if (!contentType.startsWith('image/')) {
    return { ok: false, status: 502, error: 'preview_not_image' };
  }
  if (!raw.buffer.length || raw.buffer.length > PREVIEW_MAX_BYTES) {
    return { ok: false, status: 502, error: 'preview_frame_empty_or_oversize' };
  }
  return { ok: true, status: 200, buf: raw.buffer, contentType };
}

/**
 * GET /api/see/preview（兼容 GET /api/see?want=preview）：二进制 JPEG 直通。
 * 同目标并发只打一次桥，其余复用同一 Promise（x-see-cache: server-coalesced）。
 */
export async function handleSeePreviewBinary(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  try {
    const coalesceKey = buildBridgePreviewQuery(url.searchParams).toString();
    let job = previewBinaryInFlight.get(coalesceKey);
    const coalesced = Boolean(job);
    if (!job) {
      job = runPreviewBinaryJob(coalesceKey).finally(() => {
        previewBinaryInFlight.delete(coalesceKey);
      });
      previewBinaryInFlight.set(coalesceKey, job);
    }
    const result = await job;
    if (!result.ok || !result.buf) {
      sendJson(res, result.status === 410 ? 410 : 502, { ok: false, error: result.error || 'preview_failed' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': result.contentType || 'image/jpeg',
      'Content-Length': String(result.buf.length),
      'Cache-Control': 'no-store, max-age=0',
      'X-See-Cache': coalesced ? 'server-coalesced' : 'miss',
    });
    res.end(result.buf);
  } catch (err) {
    if (err instanceof Error && err.message === 'invalid_source') {
      sendJson(res, 400, { ok: false, error: 'invalid_source', field: 'source' });
      return;
    }
    const reason = err instanceof Error && err.message ? err.message : 'bridge_unreachable';
    if (!res.headersSent) {
      sendJson(res, 504, { ok: false, error: 'preview_failed', reason: `预览流失败：${reason}` });
    } else {
      res.end();
    }
  }
}

/** 页面 query → 桥侧 stream query：source 先卡形状，maxWidth 夹 320–1920，fps 夹 5–20，其余白名单透传。 */
export function buildBridgeStreamQuery(params: URLSearchParams): URLSearchParams {
  const source = String(params.get('source') ?? '').trim() || 'local';
  if (!SOURCE_ID_RE.test(source)) throw new Error('invalid_source');

  const q = new URLSearchParams();
  q.set('source', source);
  const rawW = Number(params.get('maxWidth') ?? '');
  const maxWidth = Number.isFinite(rawW) && rawW > 0 ? Math.min(1920, Math.max(320, Math.round(rawW))) : 960;
  q.set('maxWidth', String(maxWidth));
  const rawFps = Number(params.get('fps') ?? '');
  const fps = Number.isFinite(rawFps) && rawFps > 0 ? Math.min(20, Math.max(5, Math.round(rawFps))) : 15;
  q.set('fps', String(fps));
  for (const key of ['monitorIndex', 'hwnd', 'targetKind', 'crop']) {
    const val = String(params.get(key) ?? '').trim();
    if (val !== '') q.set(key, val);
  }
  return q;
}

/** 读取有界错误体（≤maxBytes），超出立即 stop，绝不把长流读进内存。 */
function readCappedText(stream: NodeJS.ReadableStream, maxBytes: number): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    stream.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
      if (size >= maxBytes) {
        finish();
        (stream as unknown as { destroy?: () => void }).destroy?.();
      }
    });
    stream.on('end', finish);
    stream.on('error', finish);
    stream.on('close', finish);
  });
}

/**
 * GET /api/see/stream：桥侧 MJPEG / 长流直通（零整包缓冲）。
 * 上游非 2xx 时把状态码与 ≤8KB 错误体原样回传，并透传 `x-see-stream-fallback`，
 * 供前端对非流源静默降级到 150ms 的 /api/see/preview。
 */
export async function handleSeeStream(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const ac = new AbortController();
  let closed = false;
  const onClose = (): void => {
    if (closed) return;
    closed = true;
    ac.abort();
  };
  req.on('close', onClose);
  res.on('close', onClose);
  try {
    const q = buildBridgeStreamQuery(url.searchParams);
    const upstream = await bridgeStream(`/api/see/stream?${q.toString()}`, { signal: ac.signal, connectTimeoutMs: 6000 });
    if (closed) {
      upstream.stream?.destroy();
      return;
    }
    if (!upstream.ok || !upstream.stream) {
      let raw = '';
      if (upstream.stream) {
        try {
          raw = await readCappedText(upstream.stream, 8 * 1024);
        } catch {
          raw = '';
        }
        upstream.stream.destroy();
      }
      const fallback = String(upstream.headers['x-see-stream-fallback'] ?? '').trim();
      const payload: Record<string, unknown> = {
        ok: false,
        error: 'stream_failed',
        reason: upstream.error || `bridge_http_${upstream.status}`,
      };
      const trimmed = raw.trim();
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            Object.assign(payload, parsed as Record<string, unknown>);
          }
        } catch {
          /* 非 JSON 错误体：只回状态码与原因，绝不回显原文 */
        }
      }
      if (fallback) res.setHeader('x-see-stream-fallback', fallback);
      sendJson(res, upstream.status >= 400 ? upstream.status : 502, payload);
      return;
    }

    const backendHdr = String(upstream.headers['x-see-backend'] ?? '').trim();
    res.writeHead(200, {
      'Content-Type': upstream.contentType || 'multipart/x-mixed-replace; boundary=see-obs-frame',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Pragma': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Accel-Buffering': 'no',
      ...(backendHdr ? { 'X-See-Backend': backendHdr } : {}),
    });
    upstream.stream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    res.on('error', () => {
      upstream.stream?.destroy();
      ac.abort();
    });
    res.on('close', () => {
      upstream.stream?.destroy();
      ac.abort();
    });
    upstream.stream.pipe(res);
  } catch (err) {
    if (err instanceof Error && err.message === 'invalid_source') {
      sendJson(res, 400, { ok: false, error: 'invalid_source', field: 'source' });
      return;
    }
    if (!res.headersSent) {
      sendJson(res, 502, { ok: false, error: 'stream_failed', reason: '预览流失败' });
    } else {
      res.end();
    }
    ac.abort();
  }
}

/** POST /api/see：抓帧；也承载局域网屏的受控子命令（sources / preview / peer）。 */
export async function handleSeeLook(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // W222-B：只读二进制预览直通；W229-C 起已在 index.ts 正式挂载 GET /api/see/preview 与
  // GET /api/see?want=preview，此处保留 GET 分支只为兼容旧的 POST 路由入口，不影响既有 POST 行为。
  if (req.method === 'GET') {
    const u = new URL(req.url || '/', 'http://localhost');
    if (u.pathname === '/api/see/preview' || (u.pathname === '/api/see' && u.searchParams.get('want') === 'preview')) {
      await handleSeePreviewBinary(req, res, u);
      return;
    }
  }
  await handleWrite(req, res, {
    pluginId: SEE_PLUGIN_ID,
    badJsonError: 'bad_request',
    handler: async ({ body }) => {
      const want = String(body.want ?? '').trim().toLowerCase();
      const sourceRaw = cleanSourceId(body.source);
      if (sourceRaw === null) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'source' });
        return;
      }

      if (await rejectIfOffline(res)) return;

      try {
        // ── 屏源清单（只读，但页面只有 POST 可达；仍走同一条五道门 + 一次性 token）──
        if (want === 'sources') {
          const data = await bridgeApi('/api/see/sources', { method: 'GET', timeoutMs: SOURCES_TIMEOUT_MS });
          const list = Array.isArray((data as Record<string, unknown>).sources)
            ? ((data as Record<string, unknown>).sources as unknown[]).map(publicSourceOf)
            : [];
          const active = typeof (data as Record<string, unknown>).active === 'string'
            ? String((data as Record<string, unknown>).active)
            : '';
          sendJson(res, 200, { ok: true, sources: list, active });
          return;
        }

        // ── W65-A：OBS 式捕获目标枚举（显示器 / 窗口）；只回公开几何字段，绝不带 url/token ──
        if (want === 'targets') {
          const data = await bridgeApi('/api/see/targets', { method: 'GET', timeoutMs: SOURCES_TIMEOUT_MS });
          const monitors = Array.isArray((data as Record<string, unknown>).monitors)
            ? ((data as Record<string, unknown>).monitors as unknown[]).map(publicMonitorOf)
            : [];
          const windows = Array.isArray((data as Record<string, unknown>).windows)
            ? ((data as Record<string, unknown>).windows as unknown[]).map(publicWindowOf)
            : [];
          const defaultTarget = isPlainObject((data as Record<string, unknown>).defaultTarget)
            ? (data as Record<string, unknown>).defaultTarget
            : null;
          sendJson(res, 200, { ok: true, monitors, windows, defaultTarget });
          return;
        }

        // ── 局域网屏预览：取一块屏的当前帧，转 data URL 回页面（不落盘、不进日志）──
        if (want === 'preview') {
          const target = sourceRaw || 'local';
          const query = new URLSearchParams({ source: target });
          // W65-A：OBS 式目标字段（显示器 / 锁定窗口）白名单透传；region 缺省 full。
          for (const [k, v] of Object.entries(seeTargetFields(body))) query.set(k, String(v));
          const regionCheck = cleanRegionName(body.region ?? body.screen);
          if (regionCheck === null) {
            sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'region' });
            return;
          }
          query.set('region', regionCheck || 'full');
          // W222-B：桥侧忽略未知 query（不报 400）；此处只补预览提示位，返回结构（dataUrl/bytes/contentType）原样不变。
          query.set('preview', '1');
          query.set('maxWidth', '960');
          const raw = await bridgeRaw(`/api/see/shot?${query.toString()}`, {
            timeoutMs: PREVIEW_TIMEOUT_MS,
          });
          const contentType = String(raw.contentType || '').split(';')[0].trim().toLowerCase();
          if (raw.status !== 200 || !contentType.startsWith('image/')) {
            sendJson(res, 502, { ok: false, error: 'preview_failed', reason: `对端 HTTP ${raw.status}` });
            return;
          }
          if (!raw.buffer.length || raw.buffer.length > PREVIEW_MAX_BYTES) {
            sendJson(res, 502, { ok: false, error: 'preview_failed', reason: '帧为空或超过 8 MB' });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            source: target,
            contentType,
            bytes: raw.buffer.length,
            dataUrl: `data:${contentType};base64,${raw.buffer.toString('base64')}`,
          });
          return;
        }

        // ── 安全新增/覆盖一台局域网对端屏：先本地过局域网白名单，再交桥落 config ──
        if (body.peer !== undefined) {
          const parsed = parsePeerInput(body.peer);
          if (!parsed.ok) {
            sendJson(res, 400, { ok: false, error: parsed.error, field: parsed.field });
            return;
          }
          const data = await bridgeApi('/api/see/peers', {
            method: 'POST',
            body: parsed.peer,
            timeoutMs: PEER_WRITE_TIMEOUT_MS,
          });
          const echoed = isPlainObject((data as Record<string, unknown>).peer)
            ? publicSourceOf((data as Record<string, unknown>).peer)
            : publicSourceOf({ id: parsed.peer.id, name: parsed.peer.name, kind: 'peer', urlSafe: parsed.peer.url });
          sendJson(res, 200, { ok: true, source: echoed });
          return;
        }

        // ── W46 · 挂载/更新本地片源（Cinema 模式）：只认盘符绝对路径，校验后交桥登记 kind:'cinema' ──
        if (body.cinema !== undefined) {
          const parsed = parseCinemaInput(body.cinema);
          if (!parsed.ok) {
            sendJson(res, 400, { ok: false, error: parsed.error, field: parsed.field });
            return;
          }
          try {
            // 桥侧 /api/see/cinema 只认 action:'status'|'set'|'seek'|'clear'，缺省会落回 status（不挂载），
            // 所以挂载必须显式带 action:'set'。
            const data = await bridgeApi('/api/see/cinema', {
              method: 'POST',
              body: { action: 'set', ...parsed.cinema },
              timeoutMs: CINEMA_WRITE_TIMEOUT_MS,
            });
            const srcRaw = isPlainObject((data as Record<string, unknown>).source)
              ? (data as Record<string, unknown>).source
              : { id: parsed.cinema.id, name: parsed.cinema.name, kind: 'cinema' };
            const echoed = publicSourceOf(srcRaw);
            const cinemaState = isPlainObject((data as Record<string, unknown>).cinema)
              ? (data as Record<string, unknown>).cinema
              : {};
            sendJson(res, 200, {
              ok: true,
              source: echoed,
              cinema: {
                id: echoed.id,
                name: echoed.name,
                positionMs: Number((cinemaState as Record<string, unknown>).positionMs) || parsed.cinema.positionMs || 0,
                subtitle: parsed.cinema.subtitle ? '已挂字幕' : '无字幕',
              },
            });
          } catch (e) {
            const code = (e as BridgeError).statusCode;
            // 桥侧还没实现该子命令 ⇒ 明确告诉页面「等桥升级」，不要伪装成抓屏失败。
            if (code === 404 || code === 405) {
              sendJson(res, 502, {
                ok: false,
                error: 'cinema_unsupported',
                reason: '桥侧尚未提供 /api/see/cinema（等桥升级后重启桥再挂载）',
              });
              return;
            }
            throw e;
          }
          return;
        }

        // ── 默认：起一次抓帧（可指定局域网屏）──
        const payload: Record<string, unknown> = {};
        if (sourceRaw) payload.source = sourceRaw;
        const region = cleanRegionName(body.region ?? body.screen);
        if (region === null) {
          sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'region' });
          return;
        }
        payload.region = region || 'full';
        // W65-A：OBS 式目标字段（显示器 / 锁定窗口）白名单透传。
        Object.assign(payload, seeTargetFields(body));
        const data = await bridgeApi('/api/see/look', { method: 'POST', body: payload, timeoutMs: LOOK_TIMEOUT_MS });
        sendJson(res, 200, { ok: true, ...(isPlainObject(data) ? data : {}) });
      } catch (e) {
        sendJson(res, bridgeErrorStatus(e), { ok: false, error: String((e as Error).message || e) });
      }
    },
  });
}

/** 拉一次桥内陪看快照（GET /api/see/watch）；取不到回空对象，不抛。 */
async function watchSnapshot(): Promise<Record<string, unknown>> {
  try {
    const data = await bridgeApi('/api/see/watch', { method: 'GET', timeoutMs: WATCH_TIMEOUT_MS });
    return isPlainObject(data) ? data : {};
  } catch {
    return {};
  }
}

/** POST /api/see/watch { durationMs?, intervalMs?, source? }：开始一轮连续陪看。 */
export async function handleSeeWatchStart(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: SEE_PLUGIN_ID,
    badJsonError: 'bad_request',
    handler: async ({ body }) => {
      const payload: Record<string, unknown> = {};
      for (const name of ['durationMs', 'intervalMs'] as const) {
        const n = Number(body[name]);
        if (Number.isFinite(n)) payload[name] = Math.round(n);
      }
      // 局域网屏切换：看哪块屏由 source 决定（省略 ⇒ local，老行为逐字节不变）。
      const source = cleanSourceId(body.source);
      if (source === null) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'source' });
        return;
      }
      if (source) payload.source = source;
      const region = cleanRegionName(body.region ?? body.screen);
      if (region === null) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'region' });
        return;
      }
      payload.region = region || 'full';
      // W65-A：OBS 式目标字段（显示器 / 锁定窗口）白名单透传；非法 targetKind / monitorIndex 直接 400。
      const targetKind = cleanTargetKind(body.targetKind);
      if (targetKind === null) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'targetKind' });
        return;
      }
      // monitorIndex 缺省（undefined/null/''）直接放行；只有显式给了值才校验必须是非负整数。
      if (body.monitorIndex !== undefined && body.monitorIndex !== null && body.monitorIndex !== ''
        && cleanMonitorIndex(body.monitorIndex) === null) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'monitorIndex' });
        return;
      }
      Object.assign(payload, seeTargetFields(body));

      if (await rejectIfOffline(res)) return;

      try {
        const data = await bridgeApi('/api/see/watch', { method: 'POST', body: payload, timeoutMs: WATCH_TIMEOUT_MS });
        const snap = await watchSnapshot();
        const watching = typeof snap.running === 'boolean' ? snap.running : true;
        sendJson(res, 200, { ok: true, watching, ...(isPlainObject(data) ? data : {}), ...snap });
      } catch (e) {
        sendJson(res, bridgeErrorStatus(e), { ok: false, error: String((e as Error).message || e) });
      }
    },
  });
}

/** POST /api/see/watch/stop：立即停止当前轮，返回统计。纯桥代理，不落本地文件。 */
export async function handleSeeWatchStop(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: SEE_PLUGIN_ID,
    badJsonError: 'bad_request',
    handler: async () => {
      if (await rejectIfOffline(res)) return;

      try {
        const data = await bridgeApi('/api/see/watch/stop', { method: 'POST', body: {}, timeoutMs: WATCH_TIMEOUT_MS });
        const snap = await watchSnapshot();
        const watching = typeof snap.running === 'boolean' ? snap.running : false;
        sendJson(res, 200, { ok: true, watching, ...(isPlainObject(data) ? data : {}), ...snap });
      } catch (e) {
        sendJson(res, bridgeErrorStatus(e), { ok: false, error: String((e as Error).message || e) });
      }
    },
  });
}

/** POST /api/see/ask { question, source? }：陪看中问一句（45s）。 */
export async function handleSeeAsk(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: SEE_PLUGIN_ID,
    badJsonError: 'bad_request',
    handler: async ({ body }) => {
      const question = String(body.question ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!question) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'question' });
        return;
      }
      // 问的是哪块屏：桥按当前陪看轮的 source 取「眼前那一帧」，这里只做形状校验与透传，
      // 方便排查「答的是另一块屏」这类问题；不带也不改变老行为。
      const source = cleanSourceId(body.source);
      if (source === null) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'source' });
        return;
      }
      const payload: Record<string, unknown> = { question };
      if (source) payload.source = source;

      if (await rejectIfOffline(res)) return;

      try {
        const data = await bridgeApi('/api/see/ask', { method: 'POST', body: payload, timeoutMs: ASK_TIMEOUT_MS });
        sendJson(res, 200, { ok: true, ...(isPlainObject(data) ? data : {}) });
      } catch (e) {
        sendJson(res, bridgeErrorStatus(e), { ok: false, error: String((e as Error).message || e) });
      }
    },
  });
}

/* ------------------------------------------------------------------ */
/* W51 · POST /api/see/vrr —— 陪看页「启动并接管 VRR」                */
/* 与其它 /api/see/* 同一套五道门：pluginId / tokenFamily 均为 see，   */
/* 动作取路径尾段 'vrr'（动作白名单 ['vrr']）；空 body 允许（取默认    */
/* 模型/端口），也可带 { modelId?, port? }。业务委托 low-power-ops 的  */
/* activateStandaloneForVrr：起独立小模型（8084/8085/8090）并把低功耗  */
/* 端点切到它（mode='vrr'）。响应不回传 token；400/409/502 原样透出。  */
/* ------------------------------------------------------------------ */
export async function handleSeeVrr(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: SEE_PLUGIN_ID,
    tokenFamily: SEE_PLUGIN_ID,
    allowedActions: ['vrr'],
    actionFrom: 'pathTail',
    badJsonError: 'bad_request',
    // 允许空 body（拉起默认模型）：不要求 JSON 对象，Content-Type 仍是 application/json
    requireJsonBody: false,
    handler: async ({ body }) => {
      const modelRaw = typeof body.modelId === 'string'
        ? body.modelId
        : typeof body.model === 'string' ? body.model : '';
      const modelId = modelRaw.trim().slice(0, 64);
      const portCheck = validateStandalonePort(body.port);
      if (!portCheck.ok) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'port', allowed: ['8084', '8085', '8090'] });
        return;
      }
      // W52：一键路径默认同时开陪看；只拉起模型/接管 VRR 时必须显式 startWatch:false。
      const startWatch = body.startWatch === undefined ? true : body.startWatch;
      if (typeof startWatch !== 'boolean') {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'startWatch' });
        return;
      }
      const source = cleanSourceId(body.source);
      if (source === null) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'source' });
        return;
      }
      // 时长：durationMs 优先（0=持续陪看；>0 夹到 1..7_200_000）；minutes 仅兼容（1..120 分钟）；
      // 都没给 ⇒ 缺省 5_400_000（90 分钟）。非法值直接 400，不静默改成 minutes、不改用户意图。
      let durationMs: number;
      if (body.durationMs !== undefined && body.durationMs !== null && body.durationMs !== '') {
        const n = Number(body.durationMs);
        if (!Number.isFinite(n) || n < 0) {
          sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'durationMs', allowed: ['0 (持续陪看)', `1..${WATCH_MAX_DURATION_MS}`] });
          return;
        }
        durationMs = n === 0 ? 0 : Math.min(WATCH_MAX_DURATION_MS, Math.max(1, Math.round(n)));
      } else if (body.minutes !== undefined && body.minutes !== null && body.minutes !== '') {
        const n = Number(body.minutes);
        if (!Number.isFinite(n) || n < 1 || n > 120) {
          sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'minutes', allowed: [1, 120] });
          return;
        }
        durationMs = Math.round(n * 60000);
      } else {
        durationMs = WATCH_DEFAULT_DURATION_MS;
      }

      const out = await activateStandaloneForVrr({ modelId: modelId || undefined, port: portCheck.port });
      if (out.ok !== true) {
        sendJson(res, out.status, {
          ok: false,
          error: out.error,
          ...(out.detail ? { detail: out.detail } : {}),
          ...(Array.isArray(out.logTail) && out.logTail.length ? { logTail: out.logTail } : {}),
          ...(out.offloadHint ? { offloadHint: out.offloadHint } : {}),
        });
        return;
      }

      // ② 陪看启动：走既有 bridge-client 安全通道（服务端注入控制台令牌，不自拼 URL）。
      //    失败只降级成 watchStarted:false + watchError，不推翻已成功的模型启动/接管。
      let watchStarted = false;
      let watchError = '';
      let watch: unknown = null;
      if (startWatch) {
        const payload: Record<string, unknown> = {};
        if (source) payload.source = source;
        payload.durationMs = durationMs;
        try {
          const data = await bridgeApi('/api/see/watch', { method: 'POST', body: payload, timeoutMs: WATCH_TIMEOUT_MS });
          if (isPlainObject(data) && data.ok === false) {
            watchError = String(data.error ?? 'watch_failed').slice(0, 160);
          } else {
            watch = isPlainObject(data) ? data : null;
            let running = true;
            try {
              const snap = await watchSnapshot();
              if (typeof snap.running === 'boolean') running = snap.running;
            } catch {
              // 快照读不到不改变桥已回 ok 的事实
            }
            watchStarted = running;
            if (!running) watchError = 'watch_not_running';
          }
        } catch (e) {
          watchError = String((e as Error)?.message || e).slice(0, 160) || 'watch_unavailable';
        }
      }

      sendJson(res, 200, {
        ok: true,
        started: out.started,
        port: out.port,
        modelId: out.modelId,
        localModel: out.localModel,
        mode: 'vrr',
        activation: out.activation,
        watchStarted,
        ...(watchError ? { watchError } : {}),
        ...(watch !== null ? { watch } : {}),
      });
    },
  });
}
