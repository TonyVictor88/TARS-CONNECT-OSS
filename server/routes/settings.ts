/**
 * 核心设置接口（设置中心后端；/api/settings 为核心保留前缀，由核心实现）
 *
 *  - GET  /api/settings   免 token（前端启动即读）：生效值 + 默认值 + 枚举；
 *      文件缺失 / 损坏 → 回落默认值，settings 与 defaults 一致，绝不 500。
 *  - POST /api/settings   一次性 token（绑 pluginId=settings / 动作族 settings）：
 *      body 二选一：{key, value} 单键 或 {settings:{...}} 多键合并；
 *      逐键过白名单枚举，非法 → 400 invalid_value（错误体带 {key, allowed}）；
 *      原子写：临时文件 + rename，写前 JSON.parse 校验；基线损坏拒绝覆写；
 *      失败 → 500 persist_failed，原文件不动。
 *  - 非 GET/POST → 405 + Allow: GET, POST；/api/settings/xxx → 404。
 *  - 不设缓存：Cache-Control: no-store。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, writeFile, rename, rm, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  SETTINGS_FILE,
  SETTINGS_SCHEMA,
  SETTINGS_PLUGIN_ID,
  SETTINGS_ACTION_FAMILY,
  formatLocalTime,
} from '../config.ts';
import type { SettingSchemaEntry } from '../config.ts';
import { handleWrite } from '../plugins/write-gate.ts';

type SettingValue = string | number | boolean;
type SettingsMap = Record<string, SettingValue>;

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

/** 默认值全量快照（白名单真源派生）。 */
function defaults(): SettingsMap {
  const out: SettingsMap = {};
  for (const [key, entry] of Object.entries(SETTINGS_SCHEMA)) out[key] = entry.default;
  return out;
}

/** 枚举全量快照（供 GET 回传）。 */
function enums(): Record<string, readonly SettingValue[]> {
  const out: Record<string, readonly SettingValue[]> = {};
  for (const [key, entry] of Object.entries(SETTINGS_SCHEMA)) out[key] = entry.allowed;
  return out;
}

/**
 * nav.groups 自定义分组 JSON 校验（非 freeform URL）：空串 = 回退默认分组；
 * 非空须为 1–16 组、每组 {id,title,ids}，组 id 唯一、页面 id 全局互斥。
 */
function isValidNavGroupsJson(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  if (v === '') return true;
  if (v.length > 4096) return false;
  let arr: unknown;
  try {
    arr = JSON.parse(v);
  } catch {
    return false;
  }
  if (!Array.isArray(arr) || arr.length < 1 || arr.length > 16) return false;
  const groupIds = new Set<string>();
  const pageSeen = new Set<string>();
  for (const item of arr) {
    if (!isPlainObject(item)) return false;
    const id = item.id;
    const title = item.title;
    const ids = item.ids;
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,32}$/.test(id) || groupIds.has(id)) return false;
    groupIds.add(id);
    if (typeof title !== 'string') return false;
    const t = title.trim();
    if (t.length < 1 || t.length > 24) return false;
    if (/[\u0000-\u001f\u007f]/.test(title)) return false;
    if (!Array.isArray(ids) || ids.length > 64) return false;
    for (const pid of ids) {
      if (typeof pid !== 'string' || !/^[a-z0-9-]{1,32}$/.test(pid) || pageSeen.has(pid)) return false;
      pageSeen.add(pid);
    }
  }
  return true;
}

/** 单值是否命中该键白名单（类型 + 枚举双重判定；不做自动纠正）。 */
function valueMatches(entry: SettingSchemaEntry, v: unknown): boolean {
  /* W189-A：布尔键 fail-closed 严校 —— 'true' / '1' / 1 / 0 / null / undefined 全部判否，
     不按 JS 真值语义放过（否则 theme.wireframeGlow 之类开关会被字符串静默打开）。 */
  if (entry.type === 'boolean') {
    if (typeof v !== 'boolean') return false;
    return entry.allowed.length === 0 ? true : entry.allowed.includes(v);
  }
  // 自定义分组 JSON：专属结构校验，绝不按 URL / idList 口径放过。
  if (entry.navGroups === true) return isValidNavGroupsJson(v);
  if (entry.type === 'number') {
    return typeof v === 'number' && Number.isInteger(v) && entry.allowed.includes(v);
  }
  // 页面 id 列表（idList）：空串允许；非空须为逗号分隔的合法页面 id（单 id 1–32 字符，
  // 最多 41 个；id 字符集与插件 id 正则一致）。不按 URL 形态校验。
  if (entry.idList === true) {
    if (typeof v !== 'string') return false;
    if (v.length === 0) return true;
    return /^[a-z0-9-]{1,32}(,[a-z0-9-]{1,32}){0,40}$/.test(v);
  }
  // 严格十六进制颜色（hexColor）：空串允许（回到默认冰蓝）；非空只接受 #RRGGBB，
  // 大小写不限，绝不放过 3 位缩写、alpha、rgb()/hsl() 或具名色。
  if (entry.hexColor === true) {
    if (typeof v !== 'string') return false;
    if (v.length === 0) return true;
    return /^#[0-9a-fA-F]{6}$/.test(v);
  }
  // 严格十六进制颜色（hexColor）：空串允许（回到默认冰蓝）；非空只接受 #RRGGBB，
  // 大小写不限，绝不放过 3 位缩写、alpha、rgb()/hsl() 或具名色。
  if (entry.hexColor === true) {
    if (typeof v !== 'string') return false;
    if (v.length === 0) return true;
    return /^#[0-9a-fA-F]{6}$/.test(v);
  }
  // 自由字符串（freeform）：非空时按 http(s) URL 形态校验；空串允许（清空）。
  if (entry.freeform === true) {
    if (typeof v !== 'string') return false;
    if (v.length === 0) return true;
    if (v.length > 2048 || v.includes('..')) return false;
    try {
      const u = new URL(v);
      return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.length > 0;
    } catch {
      return false;
    }
  }
  return typeof v === 'string' && entry.allowed.includes(v);
}

type StoredFile = { updatedAt: string | null; settings: SettingsMap };

/**
 * 读盘（GET 容错路径）：缺失 / 损坏 / 结构非法 / 存量值越界 → 回落默认，不抛错。
 * 导出供总览等只读路由复用同一宽松口径。
 */
export async function readStoredLenient(): Promise<StoredFile> {
  if (!existsSync(SETTINGS_FILE)) return { updatedAt: null, settings: defaults() };
  let raw: string;
  try {
    raw = await readFile(SETTINGS_FILE, 'utf8');
  } catch {
    return { updatedAt: null, settings: defaults() };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { updatedAt: null, settings: defaults() };
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.settings)) {
    return { updatedAt: null, settings: defaults() };
  }
  const stored = parsed.settings;
  const settings = defaults();
  for (const [key, entry] of Object.entries(SETTINGS_SCHEMA)) {
    const v = stored[key];
    if (valueMatches(entry, v)) settings[key] = v as SettingValue;
  }
  const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null;
  return { updatedAt, settings };
}

/**
 * 读盘（POST 严格路径）：文件缺失视为合法初始态（默认基线）；
 * 存在但损坏 / 结构非法 → 返回 null，调用方拒绝覆写、原文件不动。
 */
async function readStoredStrict(): Promise<StoredFile | null> {
  if (!existsSync(SETTINGS_FILE)) return { updatedAt: null, settings: defaults() };
  let raw: string;
  try {
    raw = await readFile(SETTINGS_FILE, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.settings)) return null;
  const stored = parsed.settings;
  const settings = defaults();
  for (const [key, entry] of Object.entries(SETTINGS_SCHEMA)) {
    const v = stored[key];
    if (valueMatches(entry, v)) settings[key] = v as SettingValue;
  }
  const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null;
  return { updatedAt, settings };
}

/**
 * 原子写：序列化 → 回解析校验 → 写临时文件 → 回解析临时文件 → rename 覆盖；
 * 任何失败路径尽力清理临时文件，原文件不动。
 */
async function persistSettings(next: SettingsMap, updatedAt: string): Promise<void> {
  const payload = { updatedAt, settings: next };
  const out = JSON.stringify(payload, null, 2);
  // 写前校验序列化产物可解析
  JSON.parse(out);

  await mkdir(dirname(SETTINGS_FILE), { recursive: true });
  const tmp = `${SETTINGS_FILE}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let wroteTmp = false;
  try {
    await writeFile(tmp, out, 'utf8');
    wroteTmp = true;
    JSON.parse(await readFile(tmp, 'utf8'));
    await rename(tmp, SETTINGS_FILE);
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

/** GET /api/settings（免 token）。 */
export async function handleSettingsGet(_req: IncomingMessage, res: ServerResponse): Promise<void> {
  const stored = await readStoredLenient();
  sendJson(res, 200, {
    ok: true,
    updatedAt: stored.updatedAt,
    settings: stored.settings,
    defaults: defaults(),
    enums: enums(),
  });
}

/** POST /api/settings（门链走 handleWrite；白名单校验 + 原子写在 handler 内）。 */
export async function handleSettingsPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: SETTINGS_PLUGIN_ID,
    tokenFamily: SETTINGS_ACTION_FAMILY,
    badJsonError: 'bad_request',
    handler: async ({ body }) => {
      // body 两种合法形态：{key, value} 单键；{settings:{...}} 多键合并。
      const patches: Record<string, unknown> = {};
      if (typeof body.key === 'string' && Object.prototype.hasOwnProperty.call(body, 'value')) {
        patches[body.key] = body.value;
      } else if (isPlainObject(body.settings)) {
        for (const [k, v] of Object.entries(body.settings)) patches[k] = v;
      } else {
        sendJson(res, 400, {
          ok: false,
          error: 'bad_request',
          detail: 'body 须为 {key, value} 或 {settings: {...}}',
        });
        return;
      }

      if (Object.keys(patches).length === 0) {
        sendJson(res, 400, { ok: false, error: 'bad_request', detail: 'settings 段为空' });
        return;
      }

      // 基线严格读：损坏 / 结构非法 → 拒绝覆写，原文件不动
      const baseline = await readStoredStrict();
      if (baseline === null) {
        sendJson(res, 500, {
          ok: false,
          error: 'persist_failed',
          detail: 'settings.json 已损坏，拒绝覆写',
        });
        return;
      }
      const next: SettingsMap = { ...baseline.settings };

      for (const [key, value] of Object.entries(patches)) {
        const entry = SETTINGS_SCHEMA[key];
        if (!entry) {
          sendJson(res, 400, { ok: false, error: 'invalid_value', key, allowed: [] });
          return;
        }
        if (!valueMatches(entry, value)) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_value',
            key,
            allowed: [...entry.allowed],
          });
          return;
        }
        next[key] = value as SettingValue;
      }

      const updatedAt = formatLocalTime();
      try {
        await persistSettings(next, updatedAt);
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          error: 'persist_failed',
          detail: (err as Error)?.message || String(err),
        });
        return;
      }

      sendJson(res, 200, { ok: true, updatedAt, settings: next });
    },
  });
}
