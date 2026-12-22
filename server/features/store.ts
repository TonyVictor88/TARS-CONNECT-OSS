/**
 * 功能开关持久化（runtime/features.json）
 *
 * 形状：{ updatedAt, features: { "<featureId>": { enabled: boolean, updatedAt } } }
 *
 * 口径：
 *  - 内存缓存优先：FeatureGetter 是同步签名，挂载期不能等文件 IO；
 *    首次读取时落一次盘快照，POST 写盘后同步更新缓存；
 *  - 原子写：临时文件 → fsync → rename；基线损坏拒绝覆写，原文件不动；
 *  - 本模块不认识默认值（纯存取），默认值与迁移口径在 registry / 启动层。
 */
import { readFile, writeFile, rename, rm, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { formatLocalTime } from '../config.ts';

const FEATURES_FILE = fileURLToPath(new URL('../../runtime/features.json', import.meta.url));

type StoredEntry = { enabled: boolean; updatedAt?: string };
type StoredFile = { updatedAt: string | null; features: Record<string, StoredEntry> };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

let cache: Record<string, boolean> | null = null;

/** 解析落盘文件为 override 映射；损坏 / 结构非法 → 空映射，不抛错。 */
function parseLenient(raw: string): Record<string, boolean> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isPlainObject(parsed)) return {};
  const features = parsed.features;
  if (!isPlainObject(features)) return {};
  const out: Record<string, boolean> = {};
  for (const [id, entry] of Object.entries(features)) {
    if (isPlainObject(entry) && typeof entry.enabled === 'boolean') {
      out[id] = entry.enabled;
    }
  }
  return out;
}

/** 读 override（同步走缓存；首次懒读盘）。 */
export function readOverrides(): Record<string, boolean> {
  if (cache) return { ...cache };
  let overrides: Record<string, boolean> = {};
  if (existsSync(FEATURES_FILE)) {
    try {
      const raw = readFileSync(FEATURES_FILE, 'utf8');
      overrides = parseLenient(raw);
    } catch {
      overrides = {};
    }
  }
  cache = overrides;
  return { ...cache };
}

/** 严格读盘（POST 基线）：缺失视为合法初始态；损坏 / 结构非法 → null，拒绝覆写。 */
async function readStrict(): Promise<StoredFile | null> {
  if (!existsSync(FEATURES_FILE)) return { updatedAt: null, features: {} };
  let raw: string;
  try {
    raw = await readFile(FEATURES_FILE, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.features)) return null;
  for (const entry of Object.values(parsed.features)) {
    if (!isPlainObject(entry) || typeof entry.enabled !== 'boolean') return null;
  }
  // 保留其他版本写入的扩展字段，避免一次改动抹掉无关数据。
  return { ...parsed, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    features: parsed.features as Record<string, StoredEntry> };
}

/** 原子写：序列化 → 回解析 → 临时文件 → rename；失败尽力清理临时文件。 */
async function persist(payload: StoredFile): Promise<void> {
  const out = JSON.stringify(payload, null, 2);
  JSON.parse(out);
  await mkdir(dirname(FEATURES_FILE), { recursive: true });
  const tmp = `${FEATURES_FILE}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let wroteTmp = false;
  try {
    await writeFile(tmp, out, { encoding: 'utf8', flush: true });
    wroteTmp = true;
    JSON.parse(await readFile(tmp, 'utf8'));
    await rename(tmp, FEATURES_FILE);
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

let pendingWrite = Promise.resolve();

/**
 * 写单项 override。成功后同步更新内存缓存。
 * 基线损坏 → { ok:false, error:'persist_failed' }，原文件不动。
 */
export function writeOverride(id: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
  // 串行化整个读改写，不能只给 rename 排队。
  const result = pendingWrite.then(() => applyOverride(id, enabled));
  pendingWrite = result.then(() => {}, () => {});
  return result;
}

async function applyOverride(id: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
  const baseline = await readStrict();
  if (baseline === null) return { ok: false, error: 'persist_failed', };
  const next: Record<string, StoredEntry> = { ...baseline.features };
  const updatedAt = formatLocalTime();
  next[id] = { ...next[id], enabled, updatedAt };
  try {
    await persist({ ...baseline, features: next, updatedAt });
  } catch (err) {
    return { ok: false, error: 'persist_failed', };
  }
  cache = Object.fromEntries(Object.entries(next).map(([k, v]) => [k, v.enabled]));
  return { ok: true };
}

/**
 * 兼容原迁移调用方。没有来源标记，无法区分旧默认值和用户主动关闭。
 * 只报告保留项，由注册表为缺项提供默认值，不改写文件、不覆盖历史备份。
 */
export async function migrateDefaults(defaultTrueIds: string[]): Promise<{
  backedUp: string | null;
  before: Record<string, boolean>;
  after: Record<string, boolean>;
  preservedDisabled: string[];
}> {
  const overrides = readOverrides();
  return {
    backedUp: null, before: {}, after: {},
    preservedDisabled: defaultTrueIds.filter(id => overrides[id] === false),
  };
}
