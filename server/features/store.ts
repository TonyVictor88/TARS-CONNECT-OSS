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

type StoredEntry = { enabled: boolean; updatedAt: string };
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
  const features: Record<string, StoredEntry> = {};
  for (const [id, entry] of Object.entries(parsed.features)) {
    if (isPlainObject(entry) && typeof entry.enabled === 'boolean') {
      features[id] = { enabled: entry.enabled, updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : '' };
    }
  }
  return { updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null, features };
}

/** 原子写：序列化 → 回解析 → 临时文件 → rename；失败尽力清理临时文件。 */
async function persist(next: Record<string, StoredEntry>, updatedAt: string): Promise<void> {
  const payload: StoredFile = { updatedAt, features: next };
  const out = JSON.stringify(payload, null, 2);
  JSON.parse(out);
  await mkdir(dirname(FEATURES_FILE), { recursive: true });
  const tmp = `${FEATURES_FILE}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let wroteTmp = false;
  try {
    await writeFile(tmp, out, 'utf8');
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

/**
 * 写单项 override。成功后同步更新内存缓存。
 * 基线损坏 → { ok:false, error:'persist_failed' }，原文件不动。
 */
export async function writeOverride(id: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
  const baseline = await readStrict();
  if (baseline === null) return { ok: false, error: 'persist_failed', };
  const next: Record<string, StoredEntry> = { ...baseline.features };
  next[id] = { enabled, updatedAt: formatLocalTime() };
  try {
    await persist(next, formatLocalTime());
  } catch (err) {
    return { ok: false, error: 'persist_failed', };
  }
  cache = Object.fromEntries(Object.entries(next).map(([k, v]) => [k, v.enabled]));
  return { ok: true };
}

/**
 * 启动期迁移：默认已开启的功能，落盘里若残留旧的 false 覆盖，
 * 一律按新默认 true 走（先备份原文件，打印改前/改后）。
 * 返回迁移报告（无文件 / 无需迁移时为空）。
 */
export async function migrateDefaults(defaultTrueIds: string[]): Promise<{
  backedUp: string | null;
  before: Record<string, boolean>;
  after: Record<string, boolean>;
}> {
  const report: { backedUp: string | null; before: Record<string, boolean>; after: Record<string, boolean> } = {
    backedUp: null,
    before: {},
    after: {},
  };
  if (!existsSync(FEATURES_FILE)) return report;

  const baseline = await readStrict();
  if (baseline === null) return report;

  const before: Record<string, boolean> = {};
  const next: Record<string, StoredEntry> = { ...baseline.features };
  let changed = false;
  for (const id of defaultTrueIds) {
    const entry = next[id];
    if (entry && entry.enabled === false) {
      before[id] = false;
      entry.enabled = true;
      entry.updatedAt = formatLocalTime();
      changed = true;
    }
  }
  if (!changed) return report;

  // 备份原文件（同目录 .bak-<时间戳>），备份失败中止迁移、不覆写。
  const stamp = formatLocalTime().replace(/[:.]/g, '-');
  const backup = `${FEATURES_FILE}.bak-${stamp}`;
  try {
    const { copyFile } = await import('node:fs/promises');
    await copyFile(FEATURES_FILE, backup);
    report.backedUp = backup;
  } catch {
    return report;
  }

  await persist(next, formatLocalTime());
  cache = Object.fromEntries(Object.entries(next).map(([k, v]) => [k, v.enabled]));
  report.after = Object.fromEntries(Object.entries(next).map(([k, v]) => [k, v.enabled]));
  return report;
}
