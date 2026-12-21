/**
 * 服务控制自定义分组 · 持久化与校验层（契约 C1）
 *
 * - 落盘文件：`runtime/state/service-groups.json`（`.gitignore` 已忽略 `runtime/*`，不进 git）；
 *   可用环境变量 `TARS_SERVICE_GROUPS_FILE` 覆盖（离线测试隔离用）。
 * - JSON 形态：
 *   ```json
 *   { "version": 1, "updatedAt": "2026-11-19T18:20:00+08:00",
 *     "groups": [ { "id": "g-3f9a2c", "name": "语音", "order": 0, "members": ["tts", "vivian"] } ] }
 *   ```
 * - 初始 / 空态：`{ version: 1, updatedAt: null, groups: [] }`，不预设任何业务分组。
 *
 * 读写范式对齐 `server/routes/settings.ts`：
 *  - 去 UTF-8 BOM；
 *  - 宽松读（`readGroupsLenient`，供 GET）：缺失 / 损坏 / schema 非法 → 过滤脏项或回落空表，绝不 500；
 *  - 严格读（`readGroupsStrict`，供 POST 写前基线）：缺失视为合法空初始态；损坏 / 非对象 /
 *    `version !== 1` 返回 `null`，调用方拒绝覆写坏基线；
 *  - 原子写：序列化 → 回解析自检 → `mkdir({recursive:true})` → `.tmp-<pid>-<rand4>` → 回读 tmp 再
 *    `JSON.parse` 校验 → `rename` → 失败尽力清理临时文件；`updatedAt` 用 `config.ts` 的 `formatLocalTime()`。
 *
 * 校验口径：
 *  - `version` 必须为 `1`；
 *  - `id` 由服务端生成，匹配 `/^g-[a-z0-9]{4,28}$/`（前端只读）；
 *  - `name`：trim 后 1–24 字符，无控制字符，表内不重名；
 *  - `order`：归一化为连续 `0..n-1`；
 *  - `members`：必须 ∈ 调用方现算传入的 `validIds` 集合；`tars` 始终不可入组；单组去重；
 *    全局互斥——每个服务最多归属 1 个组，跨组重复先出现者保留；
 *  - 上限：最多 32 个组、每组最多 64 个成员。
 *
 * 本模块不硬编码任何服务清单：受控服务池由路由层结合插件自声明现算后传入。
 */
import { readFile, writeFile, rename, rm, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { formatLocalTime } from '../../config.ts';

/** 分组记录（持久化形态，order 由存储层归一化）。 */
export interface ServiceGroup {
  id: string;
  name: string;
  order: number;
  members: string[];
}

/** 落盘文件形态。 */
export interface GroupsFile {
  version: 1;
  updatedAt: string | null;
  groups: ServiceGroup[];
}

/** 最多分组数。 */
export const MAX_GROUPS = 32;
/** 每组最多成员数。 */
export const MAX_MEMBERS_PER_GROUP = 64;

/** 分组 id 形态：`g-` + 4–28 位小写十六进制字符。 */
export const GROUP_ID_RE = /^g-[a-z0-9]{4,28}$/;
/** 名称控制字符（U+0000–U+001F）。 */
const CONTROL_CHAR_RE = /[\u0000-\u001f]/;
/** 名称长度上下限（trim 后）。 */
const NAME_MIN = 1;
const NAME_MAX = 24;

/** 落盘路径：`server/data/local/service-groups.ts` -> ../../../ => <repo>/runtime/state/。 */
const GROUPS_FILE =
  process.env.TARS_SERVICE_GROUPS_FILE ||
  fileURLToPath(new URL('../../../runtime/state/service-groups.json', import.meta.url));

/** 合法空初始态。 */
function emptyFile(): GroupsFile {
  return { version: 1, updatedAt: null, groups: [] };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 生成服务端分组 id：`g-` + 4 字节随机十六进制。 */
export function generateGroupId(): string {
  return `g-${randomBytes(4).toString('hex')}`;
}

/**
 * 校验分组名：trim 后 1–24 字符、不含控制字符；合法返回 trim 后名称，非法返回 null。
 */
export function validateGroupName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (name.length < NAME_MIN || name.length > NAME_MAX) return null;
  if (CONTROL_CHAR_RE.test(name)) return null;
  return name;
}

/**
 * 规整成员入参：类型非法返回 null；合法返回去重保序的字符串数组（不做成员池合法性判定，
 * 成员池校验由调用方结合 `validIds` 完成）。
 */
export function normalizeMemberList(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of raw) {
    if (typeof m !== 'string') return null;
    if (m.length === 0 || seen.has(m)) continue;
    seen.add(m);
    out.push(m);
  }
  return out;
}

/** 按 trim 后名称查找分组；可排除指定 id（改名自检时排除自身）。 */
export function findGroupByName(
  groups: ServiceGroup[],
  name: string,
  excludeId?: string,
): ServiceGroup | undefined {
  return groups.find((g) => g.name === name && g.id !== excludeId);
}

/** 查找某成员当前归属的分组；可排除指定 id（改成员自检时排除自身）。 */
export function findMemberOwner(
  groups: ServiceGroup[],
  member: string,
  excludeId?: string,
): ServiceGroup | undefined {
  return groups.find((g) => g.id !== excludeId && g.members.includes(member));
}

/**
 * 逐组清洗：成员必须 ∈ `validIds`，`tars` 一律剔除；单组去重；跨组重复先出现者保留；
 * 非法组丢弃。返回按原顺序保留、已归一化 order 的分组列表。
 */
function sanitizeGroups(
  parsed: Record<string, unknown>,
  validIds: Set<string>,
): ServiceGroup[] {
  const rawGroups = parsed.groups;
  if (!Array.isArray(rawGroups)) return [];

  const usedNames = new Set<string>();
  const usedMembers = new Set<string>();
  const cleaned: ServiceGroup[] = [];

  for (const raw of rawGroups) {
    if (!isPlainObject(raw)) continue;
    const id = raw.id;
    if (typeof id !== 'string' || !GROUP_ID_RE.test(id)) continue;

    const name = validateGroupName(raw.name);
    if (name === null || usedNames.has(name)) continue;

    const rawMembers = Array.isArray(raw.members) ? raw.members : [];
    const members: string[] = [];
    for (const m of rawMembers) {
      if (typeof m !== 'string' || m === 'tars') continue;
      if (!validIds.has(m)) continue;
      if (usedMembers.has(m) || members.includes(m)) continue;
      if (members.length >= MAX_MEMBERS_PER_GROUP) break;
      usedMembers.add(m);
      members.push(m);
    }

    usedNames.add(name);
    cleaned.push({ id, name, order: cleaned.length, members });
  }

  return cleaned.slice(0, MAX_GROUPS);
}

/** 读取并解析原始文件；文件缺失返回 `'__missing__'` 标记，损坏返回 null。 */
async function readRawFile(): Promise<string | null | '__missing__'> {
  if (!existsSync(GROUPS_FILE)) return '__missing__';
  let raw: string;
  try {
    raw = await readFile(GROUPS_FILE, 'utf8');
  } catch {
    return null;
  }
  return raw.replace(/^\uFEFF/, '');
}

/**
 * 宽松读（GET 容错路径）：缺失 / 损坏 / 结构非法 → 回落空表；存量脏项逐键过滤，绝不抛 500。
 */
export async function readGroupsLenient(validIds: Iterable<string>): Promise<GroupsFile> {
  const valid = new Set(validIds);
  const raw = await readRawFile();
  if (raw === '__missing__' || raw === null) return emptyFile();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyFile();
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.groups)) {
    return emptyFile();
  }
  const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null;
  return { version: 1, updatedAt, groups: sanitizeGroups(parsed, valid) };
}

/**
 * 严格读（POST 写前基线）：文件缺失视为合法空初始态；存在但损坏 / 非对象 / `version !== 1` /
 * `groups` 非数组 → 返回 null，调用方拒绝覆写、原文件不动。
 */
export async function readGroupsStrict(validIds: Iterable<string>): Promise<GroupsFile | null> {
  const valid = new Set(validIds);
  const raw = await readRawFile();
  if (raw === '__missing__') return emptyFile();
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.groups)) {
    return null;
  }
  const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null;
  return { version: 1, updatedAt, groups: sanitizeGroups(parsed, valid) };
}

/**
 * 原子写：序列化 → 回解析自检 → 建目录 → 写 `.tmp-<pid>-<rand4>` → 回读 tmp 再解析校验 →
 * `rename` 覆盖；任何失败路径尽力清理临时文件，原文件不动。返回落盘后的时间戳与分组快照。
 */
export async function writeGroupsAtomic(
  groups: ServiceGroup[],
): Promise<{ updatedAt: string; groups: ServiceGroup[] }> {
  const updatedAt = formatLocalTime();
  const payload: GroupsFile = { version: 1, updatedAt, groups };
  const out = JSON.stringify(payload, null, 2);
  // 写前校验序列化产物可解析
  JSON.parse(out);

  await mkdir(dirname(GROUPS_FILE), { recursive: true });
  const tmp = `${GROUPS_FILE}.tmp-${process.pid}-${randomBytes(2).toString('hex')}`;
  let wroteTmp = false;
  try {
    await writeFile(tmp, out, 'utf8');
    wroteTmp = true;
    JSON.parse(await readFile(tmp, 'utf8'));
    await rename(tmp, GROUPS_FILE);
    wroteTmp = false;
  } finally {
    if (wroteTmp) {
      try {
        await rm(tmp, { force: true });
      } catch {
        /* 尽力清理临时文件 */
      }
    }
  }
  return { updatedAt, groups };
}
