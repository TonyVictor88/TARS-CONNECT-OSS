/**
 * TARS-CONNECT /api/archive · vivian 两档存档。
 *
 * 档一 persona（默认轻量档）：人格包白名单（persona / VIVIAN.json / 情绪·角色·语音 /
 *  profiles 配置三件 / state / refs / plugins），总字节 ≤ 50MB，excluded 为空数组。
 * 档二 full（全量瘦身档）：整棵 vivian 树，node_modules / logs / 可下载二进制不复制，
 *  在 manifest.excluded 里写来源说明；其余原样拷贝。
 *
 * 读侧：新批次（NEW_ARCHIVE_DIR）group=current，旧批次（LEGACY_ARCHIVE_DIR，E:\qq-agent）
 * group=legacy，旧批次只读、不迁移、不写入、不删除。
 * 恢复保护：批次 manifest.root 与当前 vivian 源根不一致 → 直接拒绝（root_mismatch）。
 *
 * 路由闸口在 server/routes/archive-ops.ts；本模块只管文件系统操作。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  mkdir,
  readFile,
  writeFile,
  rename,
  rm,
  copyFile,
} from 'node:fs/promises';
import { openSync, fsyncSync, closeSync } from 'node:fs';
import { execFile } from 'node:child_process';
import {
  LAUNCHER_CONFIG,
  BRIDGE_DIR,
  BRIDGE_CONFIG,
  readJsonSafe,
  createHotJsonReader,
  VIVIAN_ROOT,
  NEW_ARCHIVE_DIR,
  NEW_EXPORT_DIR,
  LEGACY_ARCHIVE_DIR,
} from './paths.ts';

/* ------------------------------------------------------------------ */
/* 批次 id 形状：新档 persona-<ts> / snap-<ts>；旧档 \d{8}-\d{6} 仍可读。 */
/* ------------------------------------------------------------------ */

const PERSONA_ID_RE = /^persona-\d{8}-\d{6}$/;
const SNAP_ID_RE = /^snap-\d{8}-\d{6}$/;
const LEGACY_ID_RE = /^\d{8}-\d{6}$/;

const KEEP_MAX = 200;
const KEEP_FALLBACK = 20;

function isKnownArchiveId(n: string): boolean {
  return PERSONA_ID_RE.test(n) || SNAP_ID_RE.test(n) || LEGACY_ID_RE.test(n);
}

/** 新批次归档根 / 导出目录（夹具镜像由 paths.ts 派生）。 */
const OPS_ARCHIVE_DIR = NEW_ARCHIVE_DIR;
const OPS_EXPORT_DIR = NEW_EXPORT_DIR;

/** W180-A：开发产物/依赖目录——persona 档与 scope 统计默认跳过（不进包、不计量）。 */
const DEV_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'tests', '__pycache__', 'coverage', '.turbo', '.cache', '.next', '.venv']);
/** W180-A：大媒体缓存目录（现场当前没有，保留以应变）。 */
const MEDIA_CACHE_DIRS = new Set(['media-cache', 'media_cache', 'recordings', 'thumbs']);
/** W180-A：瞬时/易失文件——日志、临时、SQLite WAL/SHM 不能单独恢复，留着只会让 restore 出坏库。 */
const DEV_SKIP_FILE_RE = /(?:\.log|\.tmp|\.sqlite-wal|\.sqlite-shm|\.db-wal|\.db-shm)$/i;

const PERSONA_SKIP_DIRS = new Set(['_staged', 'benchmarks', '_tmp', '%SystemDrive%']);
const PERSONA_SKIP_FILE_RE = /(?:^|\/)(?:orchestrator\.sqlite|token-ledger\.jsonl|memory-cards-archive\.jsonl|tmp_[^/]+)$|\.map$/i;
const PERSONA_MAX_BYTES = 50 * 1024 * 1024;

/** 热读 launcher-config.json 的 archive.{personaMaxBytes,personaSkipDirs,personaSkipFileRe}，按 mtime+size 缓存，坏值回退上一份好值，零重启生效。 */
const DEFAULT_PERSONA_POLICY = {
  maxBytes: PERSONA_MAX_BYTES,
  skipDirs: PERSONA_SKIP_DIRS as ReadonlySet<string>,
  skipFileRe: PERSONA_SKIP_FILE_RE,
};

const loadPersonaPolicy = createHotJsonReader(
  LAUNCHER_CONFIG,
  (raw) => {
    const cfg = (raw && typeof raw === 'object') ? (raw as Record<string, unknown>) : null;
    const archiveCfg = (cfg && typeof cfg.archive === 'object' && cfg.archive !== null)
      ? (cfg.archive as Record<string, unknown>)
      : null;
    let maxBytes = DEFAULT_PERSONA_POLICY.maxBytes;
    const rawMax = Number(archiveCfg?.personaMaxBytes);
    if (Number.isFinite(rawMax) && rawMax >= 1024 * 1024 && rawMax <= 512 * 1024 * 1024) {
      maxBytes = Math.floor(rawMax);
    }
    const skipDirs = new Set(PERSONA_SKIP_DIRS);
    if (Array.isArray(archiveCfg?.personaSkipDirs)) {
      for (const d of archiveCfg.personaSkipDirs) {
        if (typeof d === 'string' && d.trim()) skipDirs.add(d.trim());
      }
    }
    let skipFileRe = PERSONA_SKIP_FILE_RE;
    if (typeof archiveCfg?.personaSkipFileRe === 'string' && archiveCfg.personaSkipFileRe.trim()) {
      try {
        skipFileRe = new RegExp(archiveCfg.personaSkipFileRe.trim(), 'i');
      } catch {
        skipFileRe = PERSONA_SKIP_FILE_RE;
      }
    }
    return { maxBytes, skipDirs, skipFileRe };
  },
  DEFAULT_PERSONA_POLICY,
);

function walkFiles(
  root: string,
  base = '',
  opts: {
    skipDev?: boolean;
    extraSkipDirs?: ReadonlySet<string>;
    extraSkipFileRe?: RegExp;
    onExcludedDir?: (relDir: string) => void;
    onExcludedFile?: (relFile: string) => void;
  } = {},
): string[] {
  const skipDev = opts.skipDev !== false; // 默认 true：默认跳过开发产物
  const here = base ? path.join(root, base) : root;
  let ents: fs.Dirent[] = [];
  try {
    ents = fs.readdirSync(here, { withFileTypes: true });
  } catch {
    return [];
  }
  const rel = (n: string): string => (base ? `${base}/${n}` : n);
  const out: string[] = [];
  for (const name of ents.filter((d) => d.isFile()).map((d) => d.name).sort()) {
    const r = rel(name);
    if ((skipDev && DEV_SKIP_FILE_RE.test(name)) || opts.extraSkipFileRe?.test(r)) {
      opts.onExcludedFile?.(r);
      continue;
    }
    out.push(r);
  }
  for (const d of ents.filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    if ((skipDev && (DEV_SKIP_DIRS.has(d) || MEDIA_CACHE_DIRS.has(d))) || opts.extraSkipDirs?.has(d)) {
      opts.onExcludedDir?.(rel(d));
      continue;
    }
    out.push(...walkFiles(root, rel(d), opts));
  }
  return out;
}

function readManifestAt(dir: string): Record<string, unknown> | null {
  const file = path.join(dir, 'manifest.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 在新根与旧根里定位批次目录；返回所在根与分组，找不到返回 null。 */
function locateBatch(rawId: string): { dir: string; group: 'current' | 'legacy' } | null {
  if (!isKnownArchiveId(rawId)) return null;
  const roots: Array<{ dir: string; group: 'current' | 'legacy' }> = [
    { dir: OPS_ARCHIVE_DIR, group: 'current' },
    { dir: LEGACY_ARCHIVE_DIR, group: 'legacy' },
  ];
  for (const r of roots) {
    const root = path.resolve(r.dir);
    const dir = path.resolve(root, rawId);
    if (dir !== root && !dir.startsWith(root + path.sep)) continue;
    if (fs.existsSync(dir)) return { dir, group: r.group };
  }
  return null;
}

function manifestEntries(mf: Record<string, unknown>): ManifestEntry[] {
  const files = Array.isArray(mf.files) ? mf.files : [];
  const out: ManifestEntry[] = [];
  for (const f of files) {
    if (f && typeof f === 'object') {
      const name = (f as Record<string, unknown>).name;
      const bytes = Number((f as Record<string, unknown>).bytes);
      const sha256 = (f as Record<string, unknown>).sha256;
      if (typeof name === 'string' && Number.isFinite(bytes) && typeof sha256 === 'string') {
        out.push({ name, bytes, sha256 });
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 读侧：GET /api/archive 列表（新根 current + 旧根 legacy）             */
/* ------------------------------------------------------------------ */

type ArchiveItem = {
  id: string;
  at: number | null;
  atIso: string | null;
  kind: string;
  bytes: number;
  files: number;
  redacted: number;
  missing: number;
  path: string;
  exportZip: string | null;
  manifestOk: boolean;
  group: 'current' | 'legacy';
};

function scanArchiveRoot(dir: string, group: 'current' | 'legacy'): ArchiveItem[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const items: ArchiveItem[] = [];
  for (const id of names) {
    if (!isKnownArchiveId(id)) continue;
    const batchDir = path.join(dir, id);
    let isDir = false;
    try {
      isDir = fs.statSync(batchDir).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;

    const mf = readManifestAt(batchDir);
    const totals = mf && mf.totals && typeof mf.totals === 'object'
      ? (mf.totals as Record<string, unknown>)
      : {};
    let bytes = Number(totals.bytes);
    /* manifest 无可靠字节数时才回退逐文件遍历（大快照下遍历很慢）。 */
    if (!(Number.isFinite(bytes) && bytes > 0)) {
      bytes = 0;
      try {
        /* W180-A：归档批次内的 tests/ dist/ 是历史数据本身，不是开发产物——此处必须全量，保持向后兼容。 */
        for (const n of walkFiles(batchDir, '', { skipDev: false })) {
          try {
            bytes += fs.statSync(path.join(batchDir, n)).size;
          } catch {
            /* 单文件读不到跳过 */
          }
        }
      } catch {
        /* 目录扫不动跳过 */
      }
    }
    const zip = path.join(OPS_EXPORT_DIR, `${id}.zip`);
    const redacted = mf && mf.redacted && typeof mf.redacted === 'object'
      ? (mf.redacted as Record<string, unknown>)
      : {};
    const kindRaw = mf && typeof mf.kind === 'string' ? mf.kind : '';
    const kind = kindRaw || (SNAP_ID_RE.test(id) ? 'snapshot' : 'persona');
    items.push({
      id,
      at: (mf && typeof mf.createdAtMs === 'number' ? mf.createdAtMs : null) as number | null,
      atIso: (mf && typeof mf.createdAt === 'string' ? mf.createdAt : null) as string | null,
      kind,
      bytes,
      files: (Number(totals.files) || 0) as number,
      redacted: (Number(redacted.total) || 0) as number,
      missing: (mf && Array.isArray(mf.missing) ? mf.missing.length : 0) as number,
      path: batchDir,
      exportZip: fs.existsSync(zip) ? zip : null,
      manifestOk: !!mf,
      group,
    });
  }
  return items.sort((a, b) => (a.at && b.at ? b.at - a.at : a.id.localeCompare(b.id)));
}

/** 保留份数：热读 TARS_CONNECT_ROOT/launcher-config.json 的 archives.keep，按 mtime+size 缓存，非法回兜底 20。 */
const readArchiveKeep = createHotJsonReader(
  LAUNCHER_CONFIG,
  (raw) => {
    const cfg = (raw && typeof raw === 'object') ? (raw as { archives?: { keep?: unknown } }) : null;
    const n = Number(cfg && cfg.archives && cfg.archives.keep);
    return Number.isInteger(n) && n >= 1 && n <= KEEP_MAX ? n : KEEP_FALLBACK;
  },
  KEEP_FALLBACK,
);

/* ------------------------------------------------------------------ */
/* W180-A：只读 scope 发现（persona / state / config，不写盘）           */
/* ------------------------------------------------------------------ */

export type DiscoveredScope = {
  id: string;
  label: string;
  files: number;
  bytes: number;
  kind: 'persona' | 'state' | 'config';
  paths?: string[];
  truncated?: boolean;
};

/** 目录 scope 统计（walkFiles 默认跳过开发产物/易失文件）；超 MAX_FILES 截断并保留已统计部分。 */
function scanScopeDir(dir: string): { files: number; bytes: number; truncated: boolean; paths: string[] } {
  const relFiles = walkFiles(dir, '', {});
  const paths: string[] = [];
  let files = 0;
  let bytes = 0;
  let truncated = false;
  for (const rel of relFiles) {
    const full = path.join(dir, ...rel.split('/'));
    files += 1;
    try {
      bytes += fs.statSync(full).size;
    } catch {
      /* 单件读不到按 0 */
    }
    paths.push(full);
    if (files > MAX_FILES) {
      truncated = true;
      break;
    }
  }
  return { files, bytes, truncated, paths };
}

/** 单文件 scope 统计；不存在或非文件（目录/链接）返回 null。 */
function statScopeFile(full: string): { files: number; bytes: number; paths: string[] } | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(full);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  return { files: 1, bytes: st.size, paths: [full] };
}

/**
 * 校验插件 archiveScope 声明路径（相对插件目录）：
 * ① 字面层拒绝对路径与含 .. 段；② 先落在插件目录内，再二次校验在对应根（OPS_ROOT / VIVIAN_ROOT）内。
 */
function safePluginPath(pluginDir: string, root: string, rel: string): string | null {
  if (typeof rel !== 'string' || rel.trim() === '') return null;
  if (path.isAbsolute(rel)) return null;
  if (rel.split('/').some((s) => s === '..')) return null;
  const full = safeJoinInside(pluginDir, rel);
  if (!full) return null;
  if (!safeJoinInside(root, path.relative(root, full))) return null;
  return full;
}

/**
 * W180-A：只读发现归档 scope。任何单条 scope 出错只丢该条，函数本身绝不抛；
 * 顶层再包一层 catch，整体异常返回 []。
 */
export function discoverArchiveScopes(): DiscoveredScope[] {
  try {
    const OPS_ROOT = path.dirname(VIVIAN_ROOT);
    const scopes: DiscoveredScope[] = [];
    const add = (scope: DiscoveredScope): void => { scopes.push(scope); };

    /* ---- 基础项（缺件跳过，不报错） ---- */
    try {
      const dirRes = scanScopeDir(path.join(VIVIAN_ROOT, 'persona'));
      const fileRes = statScopeFile(path.join(VIVIAN_ROOT, 'VIVIAN.json'));
      const paths = [...dirRes.paths];
      let files = dirRes.files;
      let bytes = dirRes.bytes;
      const truncated = dirRes.truncated;
      if (fileRes) {
        files += fileRes.files;
        bytes += fileRes.bytes;
        paths.push(...fileRes.paths);
      }
      if (files > 0) {
        add({ id: 'persona-core', label: 'persona-core', files: truncated ? -1 : files, bytes, kind: 'persona', paths, ...(truncated ? { truncated: true } : {}) });
      }
    } catch { /* 单条失败丢弃 */ }

    try {
      const dirRes = scanScopeDir(path.join(VIVIAN_ROOT, 'state'));
      if (dirRes.files > 0) {
        add({ id: 'state', label: 'state', files: dirRes.truncated ? -1 : dirRes.files, bytes: dirRes.bytes, kind: 'state', paths: dirRes.paths, ...(dirRes.truncated ? { truncated: true } : {}) });
      }
    } catch { /* 单条失败丢弃 */ }

    try {
      const dirRes = scanScopeDir(path.join(VIVIAN_ROOT, 'refs'));
      if (dirRes.files > 0) {
        add({ id: 'refs', label: 'refs', files: dirRes.truncated ? -1 : dirRes.files, bytes: dirRes.bytes, kind: 'persona', paths: dirRes.paths, ...(dirRes.truncated ? { truncated: true } : {}) });
      }
    } catch { /* 单条失败丢弃 */ }

    try {
      const cfgFiles = ['home/profiles/vivian/cordis.yml', 'home/profiles/vivian/cordis.patch.yml', 'home/profiles/vivian/package.json'];
      const paths: string[] = [];
      let files = 0;
      let bytes = 0;
      for (const rel of cfgFiles) {
        const r = statScopeFile(path.join(VIVIAN_ROOT, ...rel.split('/')));
        if (r) {
          files += r.files;
          bytes += r.bytes;
          paths.push(...r.paths);
        }
      }
      if (files > 0) {
        add({ id: 'profiles-config', label: 'profiles-config', files, bytes, kind: 'config', paths });
      }
    } catch { /* 单条失败丢弃 */ }

    /* ---- 动态 plugin scope：OPS_ROOT/plugins 下各目录 manifest.json 与 VIVIAN_ROOT/plugins 下各目录 package.json ---- */
    const pluginRoots: Array<{ base: string; manifest: 'manifest.json' | 'package.json' }> = [
      { base: OPS_ROOT, manifest: 'manifest.json' },
      { base: VIVIAN_ROOT, manifest: 'package.json' },
    ];
    for (const { base, manifest } of pluginRoots) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(path.join(base, 'plugins'));
      } catch {
        continue;
      }
      for (const dirName of entries) {
        try {
          const pluginDir = path.join(base, 'plugins', dirName);
          let parsed: Record<string, unknown> | null = null;
          try {
            parsed = JSON.parse(fs.readFileSync(path.join(pluginDir, manifest), 'utf8').replace(/^\uFEFF/, '').trim() || 'null') as Record<string, unknown>;
          } catch {
            continue;
          }
          if (!parsed || typeof parsed !== 'object') continue;
          const scopeRaw = parsed.archiveScope;
          if (!scopeRaw || typeof scopeRaw !== 'object') continue;
          const scopeObj = scopeRaw as Record<string, unknown>;
          const relPaths = Array.isArray(scopeObj.paths)
            ? scopeObj.paths.filter((p): p is string => typeof p === 'string')
            : [];
          if (relPaths.length === 0) continue;
          const validPaths: string[] = [];
          let pFiles = 0;
          let pBytes = 0;
          for (const rel of relPaths) {
            const full = safePluginPath(pluginDir, base, rel);
            if (!full) continue;
            const fileRes = statScopeFile(full);
            if (fileRes) {
              pFiles += fileRes.files;
              pBytes += fileRes.bytes;
              validPaths.push(...fileRes.paths);
            } else if (fs.existsSync(full)) {
              const sub = scanScopeDir(full);
              pFiles += sub.files;
              pBytes += sub.bytes;
              validPaths.push(...sub.paths);
            }
          }
          if (validPaths.length === 0) continue;
          const label = typeof scopeObj.label === 'string' && scopeObj.label
            ? scopeObj.label
            : typeof parsed.name === 'string' && parsed.name
              ? parsed.name
              : typeof parsed.displayName === 'string' && parsed.displayName
                ? parsed.displayName
                : dirName;
          const kindRaw = scopeObj.kind;
          const kind = kindRaw === 'persona' || kindRaw === 'state' || kindRaw === 'config' ? kindRaw : 'config';
          add({ id: `plugin:${dirName}`, label, files: pFiles, bytes: pBytes, kind, paths: validPaths });
        } catch { /* 单插件失败丢弃 */ }
      }
    }

    /* ---- 已知状态件候选（存在才收；缺件静默跳过、不出 scope、不抛） ---- */
    const knownStatePaths: string[] = [];
    const knownConfigPaths: string[] = [];
    const collectCandidate = (full: string, bucket: string[]): void => {
      const r = statScopeFile(full);
      if (r) bucket.push(...r.paths);
    };
    try {
      collectCandidate(path.join(VIVIAN_ROOT, 'plugins/dsh-superagent-vivian/state/entity-inner-state.json'), knownStatePaths);
    } catch { /* 缺件跳过 */ }
    try {
      const ringDir = path.join(VIVIAN_ROOT, 'plugins/dsh-superagent-vivian/state');
      for (const name of fs.readdirSync(ringDir)) {
        if (name.endsWith('.json') && name.includes('ring')) collectCandidate(path.join(ringDir, name), knownStatePaths);
      }
    } catch { /* 目录缺失跳过 */ }
    try {
      if (!isCredentialRel('qq-bridge/config.json')) {
        collectCandidate(path.join(OPS_ROOT, 'qq-bridge/config.json'), knownConfigPaths);
      }
    } catch { /* 跳过 */ }
    try {
      const walkLowPower = (dir: string, depth: number): void => {
        let ents: fs.Dirent[];
        try {
          ents = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of ents) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            if (depth < 2) walkLowPower(full, depth + 1);
            continue;
          }
          if (e.isFile() && /^config.*\.json$/i.test(e.name)) knownConfigPaths.push(full);
        }
      };
      walkLowPower(path.join(OPS_ROOT, 'plugins/low-power'), 0);
      walkLowPower(path.join(VIVIAN_ROOT, 'plugins/low-power'), 0);
    } catch { /* 跳过 */ }

    const flushKnown = (id: string, label: string, kind: DiscoveredScope['kind'], paths: string[]): void => {
      if (paths.length === 0) return;
      let kBytes = 0;
      for (const p of paths) {
        try {
          kBytes += fs.statSync(p).size;
        } catch { /* 0 */ }
      }
      add({ id, label, files: paths.length, bytes: kBytes, kind, paths: [...new Set(paths)] });
    };
    flushKnown('known-state', '已知状态件', 'state', knownStatePaths);
    flushKnown('known-config', '已知配置件', 'config', knownConfigPaths);

    /* ---- 去重排序：按 id 升序；同一 paths 内绝对路径只计一次（先出现者为准） ---- */
    const seenIds = new Set<string>();
    const out: DiscoveredScope[] = [];
    for (const s of scopes.sort((a, b) => a.id.localeCompare(b.id))) {
      if (seenIds.has(s.id)) continue;
      seenIds.add(s.id);
      if (s.paths) s.paths = [...new Set(s.paths)];
      out.push(s);
    }
    return out;
  } catch {
    return [];
  }
}

/** 归档清单：新批次 current、旧批次 legacy；单个文件读不到不拖垮整份列表。 */
export function getArchiveList(): Record<string, unknown> {
  const current = scanArchiveRoot(OPS_ARCHIVE_DIR, 'current');
  const legacy = scanArchiveRoot(LEGACY_ARCHIVE_DIR, 'legacy');
  let discoveredScopes: DiscoveredScope[] = [];
  let discoveredTotals = { scopes: 0, files: 0, bytes: 0 };
  let discoveredError: string | undefined;
  try {
    discoveredScopes = discoverArchiveScopes();
    let files = 0;
    let bytes = 0;
    for (const s of discoveredScopes) {
      files += s.files < 0 ? 0 : s.files; /* truncated scope 的 files=-1 不计入汇总，bytes 按已统计部分 */
      bytes += s.bytes;
    }
    discoveredTotals = { scopes: discoveredScopes.length, files, bytes };
  } catch (err) {
    discoveredScopes = [];
    discoveredTotals = { scopes: 0, files: 0, bytes: 0 };
    discoveredError = String(err);
  }
  return {
    ok: true,
    dir: OPS_ARCHIVE_DIR,
    target: OPS_ARCHIVE_DIR,
    legacyDir: LEGACY_ARCHIVE_DIR,
    keep: readArchiveKeep(),
    sourceRoot: VIVIAN_ROOT,
    testRoot: !!process.env.TARS_ARCHIVE_ROOT,
    items: [...current, ...legacy],
    groups: { current: current.length, legacy: legacy.length },
    discoveredScopes,
    discoveredTotals,
    ...(discoveredError !== undefined ? { discoveredError } : {}),
  };
}

/**
 * 批次详情（只读）：先在新根、再在旧根定位；id 过形状正则，resolve 确认仍在归档根之内。
 * 返回 items 为 manifest.files[] 原样（name / bytes / sha256），不二次 stat 磁盘。
 */
export function getArchiveDetail(rawId: string): OpsResult {
  const loc = locateBatch(rawId);
  if (!loc) return { ok: false, status: 400, error: 'path_escape' };
  if (!fs.existsSync(loc.dir)) return { ok: false, status: 404, error: 'archive_not_found' };
  const mf = readManifestAt(loc.dir);
  if (!mf) return { ok: false, status: 500, error: 'manifest_missing' };

  const totalsRaw = mf.totals && typeof mf.totals === 'object' ? (mf.totals as Record<string, unknown>) : {};
  const redactedRaw = mf.redacted && typeof mf.redacted === 'object' ? (mf.redacted as Record<string, unknown>) : {};
  const items = manifestEntries(mf).map((f) => ({ name: f.name, bytes: f.bytes, sha256: f.sha256 }));
  return {
    ok: true,
    value: {
      id: rawId,
      group: loc.group,
      createdAt: typeof mf.createdAt === 'string' ? mf.createdAt : null,
      kind: typeof mf.kind === 'string' ? mf.kind : 'unknown',
      label: typeof mf.label === 'string' ? mf.label : '',
      root: typeof mf.root === 'string' ? mf.root : null,
      sourceRoot: typeof mf.sourceRoot === 'string' ? mf.sourceRoot : null,
      target: typeof mf.target === 'string' ? mf.target : null,
      redacted: Number(redactedRaw.total) || 0,
      totals: {
        files: Number(totalsRaw.files) || items.length,
        bytes: Number(totalsRaw.bytes) || 0,
      },
      items,
    },
  };
}

/* ================================================================== */
/* 写层基础工具                                                         */
/* ================================================================== */

export type OpsOk<T> = { ok: true; value: T };
export type OpsFail = { ok: false; status: number; error: string; detail?: string };
export type OpsResult<T = Record<string, unknown>> = OpsOk<T> | OpsFail;

/** create 单飞锁；inFlight 记正在写盘的批次 id，delete 不许碰。 */
let createBusy = false;
const inFlight = new Set<string>();

type ManifestEntry = { name: string; bytes: number; sha256: string };

function sha256Buf(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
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

/** 同一秒连打两份时秒往后借，保证 id 不撞。 */
function nextId(prefix: string): string {
  const base = Date.now();
  for (let i = 0; i < 600; i += 1) {
    const id = `${prefix}-${stampLocal(new Date(base + i * 1000))}`;
    if (!fs.existsSync(path.join(OPS_ARCHIVE_DIR, id))) return id;
  }
  throw new Error('十分钟内拿不到空闲的存档 id（时钟异常？）');
}

/** 校验归档内相对名解析后仍在批次目录之内。 */
function safeJoinInside(baseDir: string, rel: string): string | null {
  const resolved = path.resolve(baseDir, ...rel.split('/'));
  const root = path.resolve(baseDir);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

/** 校验恢复目标解析后仍在 vivian 源根之内。 */
function safeTargetInVivian(rel: string): string | null {
  const root = path.resolve(VIVIAN_ROOT);
  const target = path.resolve(root, ...rel.split('/'));
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return target;
}

function tryParseJson(buf: Buffer): unknown | null {
  try {
    return JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '').trim() || 'null');
  } catch {
    return null;
  }
}

/**
 * 脱敏键名正则：保留复合 key 名与 token/secret/password/credential；
 * 去掉裸 `^key$` —— 整根遍历下 state 字典数组里的 `key` 是标签，不是密钥。
 */
const SECRET_KEY_RE = /token|secret|password|credential|api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key/i;
/** `*Env / *EnvName / *EnvVar` 存的是环境变量名，保留原值。 */
const SECRET_KEEP_KEY_RE = /env(?:s|name|names|var|vars)?$/i;
const REDACTED = '<redacted>';

/** 递归脱敏（不改入参）；acc 累计命中字段数与路径。 */
function redactTree(value: unknown, prefix: string, acc: { count: number; paths: string[] }): unknown {
  if (Array.isArray(value)) {
    return value.map((v, i) => redactTree(v, `${prefix}[${i}]`, acc));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (SECRET_KEY_RE.test(k) && !SECRET_KEEP_KEY_RE.test(k) && typeof v === 'string' && v !== '') {
        out[k] = REDACTED;
        acc.count += 1;
        if (acc.paths.length < 40) acc.paths.push(p);
        continue;
      }
      out[k] = redactTree(v, p, acc);
    }
    return out;
  }
  return value;
}

/**
 * 回滚合并：`<redacted>` / 空串 ⇒ 保留现场值（否则 token 一还原就废）；
 * 对象只保留存档里有的键；数组按下标对齐。
 */
function mergeRedacted(live: unknown, restored: unknown): unknown {
  if (restored === REDACTED) return live;
  if (restored === '') return live;
  if (Array.isArray(restored)) {
    const liveArr = Array.isArray(live) ? live : [];
    return restored.map((v, i) => mergeRedacted(liveArr[i], v));
  }
  if (restored && typeof restored === 'object') {
    const liveObj = live && typeof live === 'object' && !Array.isArray(live)
      ? (live as Record<string, unknown>)
      : {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(restored as Record<string, unknown>)) {
      out[k] = mergeRedacted(liveObj[k], v);
    }
    return out;
  }
  return restored;
}

function randomHex(n: number): string {
  return createHash('sha256').update(`${process.pid}-${Date.now()}-${Math.random()}`).digest('hex').slice(0, n * 2);
}

/** 临时文件 → fsync → rename 原子替换（Windows 只读 fd 调 fsync 会 EPERM，用 w 模式 fd）。 */
async function writeAtomic(dest: string, buf: Buffer): Promise<void> {
  const tmp = `${dest}.tmp-${process.pid}-${randomHex(4)}`;
  let wroteTmp = false;
  try {
    await mkdir(path.dirname(dest), { recursive: true });
    const fd = openSync(tmp, 'wx', 0o600);
    wroteTmp = true;
    try {
      fs.writeFileSync(fd, buf);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    await rename(tmp, dest);
  } catch (err) {
    if (wroteTmp) {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
    throw err;
  }
}

/** 读回比对：清单条目与磁盘逐一对得上（存在 / 字节数 / sha256），磁盘文件数一致。 */
function readbackCompare(tmpDir: string, entries: ManifestEntry[]): { ok: boolean; detail?: string } {
  const disk = new Map<string, { size: number; sha256: string }>();
  const stack: string[] = [tmpDir];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return { ok: false, detail: `读不回目录 ${dir}` };
    }
    for (const d of ents) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!d.isFile()) continue;
      const rel = path.relative(tmpDir, full).split(path.sep).join('/');
      if (rel === 'manifest.json') continue;
      try {
        const buf = fs.readFileSync(full);
        disk.set(rel, { size: buf.length, sha256: sha256Buf(buf) });
      } catch {
        return { ok: false, detail: `读不回文件 ${rel}` };
      }
    }
  }
  if (disk.size !== entries.length) {
    return { ok: false, detail: `文件数不一致：清单 ${entries.length} / 磁盘 ${disk.size}` };
  }
  for (const f of entries) {
    const onDisk = disk.get(f.name);
    if (!onDisk) return { ok: false, detail: `磁盘缺文件 ${f.name}` };
    if (onDisk.size !== f.bytes || onDisk.sha256 !== f.sha256) {
      return { ok: false, detail: `内容不一致 ${f.name}` };
    }
  }
  return { ok: true };
}

/** 清单级 sha256：对排序后的 `name:bytes:sha256` 行串做摘要。 */
function manifestDigest(files: ManifestEntry[]): string {
  const lines = files
    .map((f) => `${f.name}:${f.bytes}:${f.sha256}`)
    .sort()
    .join('\n');
  return createHash('sha256').update(lines, 'utf8').digest('hex');
}

/* ================================================================== */
/* 档一 · persona 人格备份（默认轻量档，≤50MB）                          */
/* ================================================================== */

/** 人格档整目录源（包内相对名 = vivian 相对名）。 */
const PERSONA_DIR_SOURCES = [
  'persona',
  'home/feiyu-mood',
  'home/whale-roles',
  'home/whale-audio',
  'state',
  'refs',
  'plugins',
  'workspace/vivian-skills',
  'vivian-skills',
];

/** 人格档单文件源（包内相对名 = vivian 相对名；redact 对 JSON 过脱敏树）。 */
const PERSONA_FILE_SOURCES: Array<{ rel: string; redact: boolean }> = [
  { rel: 'VIVIAN.json', redact: true },
  { rel: 'home/profiles/vivian/cordis.patch.yml', redact: false },
  { rel: 'home/profiles/vivian/cordis.yml', redact: false },
  { rel: 'home/profiles/vivian/package.json', redact: true },
];

/** 单次 create 文件数上限。 */
const MAX_FILES = 20000;

type CollectedEntry = {
  name: string;
  source: string;
  size: number;
  redact: boolean;
};
type SkippedItem = { name: string; reason: string };

/** 白名单逐个 stat：缺件记 skipped 不拖垮整包；目录源递归展开。 */
function collectPersonaEntries(): { entries: CollectedEntry[]; skipped: SkippedItem[]; excluded: ExcludedItem[] } {
  const policy = loadPersonaPolicy();
  const entries: CollectedEntry[] = [];
  const skipped: SkippedItem[] = [];
  const excluded: ExcludedItem[] = [];

  for (const relDir of PERSONA_DIR_SOURCES) {
    const dirFull = path.join(VIVIAN_ROOT, ...relDir.split('/'));
    let st: fs.Stats;
    try {
      st = fs.statSync(dirFull);
    } catch {
      skipped.push({ name: relDir, reason: 'missing' });
      continue;
    }
    if (!st.isDirectory()) {
      skipped.push({ name: relDir, reason: 'missing' });
      continue;
    }
    const excludedDirs: string[] = [];
    const excludedFiles: string[] = [];
    for (const relFile of walkFiles(dirFull, '', {
      extraSkipDirs: policy.skipDirs,
      extraSkipFileRe: policy.skipFileRe,
      onExcludedDir: (r) => excludedDirs.push(r),
      onExcludedFile: (r) => excludedFiles.push(r),
    })) {
      const full = path.join(dirFull, ...relFile.split('/'));
      let size = 0;
      try {
        size = fs.statSync(full).size;
      } catch {
        skipped.push({ name: `${relDir}/${relFile}`, reason: 'stat_failed' });
        continue;
      }
      if (isCredentialRel(relFile)) {
        excluded.push({
          path: relDir + '/' + relFile,
          reason: 'credential_excluded',
          source: '明文凭据，绝不进包；恢复后需在原机重新登录或重新注入',
          kind: 'file',
          files: 1,
          bytes: size,
        });
        skipped.push({ name: relDir + '/' + relFile, reason: 'credential_excluded' });
        continue;
      }
      entries.push({
        name: `${relDir}/${relFile}`,
        source: full,
        size,
        redact: /\.json$/i.test(relFile),
      });
    }

    /* W180-A：被跳过的开发/缓存目录每目录聚合一条；易失文件（log/tmp/wal/shm）整源合并一条，不逐条堆进 skipped。 */
    for (const relExDir of excludedDirs) {
      const dirExFull = path.join(dirFull, ...relExDir.split('/'));
      const dst = statExcludedDir(dirExFull);
      excluded.push({
        path: relDir + '/' + relExDir,
        reason: 'dev_or_cache_excluded',
        source: '开发/缓存/易失文件，不进包；恢复后由 npm install 或运行时重建',
        kind: 'dir',
        files: dst.files,
        bytes: dst.bytes,
      });
    }
    if (excludedFiles.length > 0) {
      let volBytes = 0;
      for (const relExFile of excludedFiles) {
        try {
          volBytes += fs.statSync(path.join(dirFull, ...relExFile.split('/'))).size;
        } catch {
          /* stat 失败按 0 */
        }
      }
      excluded.push({
        path: relDir + '/*',
        reason: 'dev_or_cache_excluded',
        source: '开发/缓存/易失文件，不进包；恢复后由 npm install 或运行时重建',
        kind: 'file',
        files: excludedFiles.length,
        bytes: volBytes,
      });
    }
  }

  for (const src of PERSONA_FILE_SOURCES) {
    const full = path.join(VIVIAN_ROOT, ...src.rel.split('/'));
    let st: fs.Stats;
    try {
      st = fs.statSync(full);
    } catch {
      skipped.push({ name: src.rel, reason: 'missing' });
      continue;
    }
    if (!st.isFile()) {
      skipped.push({ name: src.rel, reason: 'missing' });
      continue;
    }
    if (isCredentialRel(src.rel)) {
      excluded.push({
        path: src.rel,
        reason: 'credential_excluded',
        source: '明文凭据，绝不进包；恢复后需在原机重新登录或重新注入',
        kind: 'file',
        files: 1,
        bytes: st.size,
      });
      skipped.push({ name: src.rel, reason: 'credential_excluded' });
      continue;
    }
    entries.push({ name: src.rel, source: full, size: st.size, redact: src.redact });
  }

  return { entries, skipped, excluded };
}

/** 包内 README：来源清单、恢复后重启步骤、凭据与可再生件说明。 */
function buildPersonaReadme(id: string, entries: CollectedEntry[], skipped: SkippedItem[], excluded: ExcludedItem[]): string {
  const lines: string[] = [];
  lines.push('TARS-CONNECT · VIVIAN 人格档（persona）');
  lines.push(`批次 id: ${id}`);
  lines.push(`生成时间: ${new Date().toISOString()}`);
  lines.push(`来源根: ${VIVIAN_ROOT}`);
  lines.push('');
  lines.push('包内清单:');
  for (const e of entries) lines.push(`- ${e.name}  ← ${e.source}`);
  if (excluded.length > 0) {
    lines.push('');
    lines.push('已排除凭据（绝不进包）:');
    for (const x of excluded) lines.push('- ' + x.path + ' · ' + x.reason + ' · ' + x.source);
  }
  if (skipped.length > 0) {
    lines.push('');
    lines.push('缺件（未进包，不影响其余文件）:');
    for (const s of skipped) lines.push(`- ${s.name} (${s.reason})`);
  }
  lines.push('');
  lines.push('恢复后必须:');
  lines.push('1. 重启 3210 本服务；');
  lines.push('2. 重启 vivian（DSH 桌面版）与 3100 桥。');
  lines.push('');
  return lines.join('\n');
}

/** create（persona 档）：按白名单拷贝到 archives/persona-<ts>；JSON 脱敏；缺件记 skipped。 */
export async function createArchive(): Promise<OpsResult> {
  if (createBusy) return { ok: false, status: 409, error: 'inflight' };

  const { entries, skipped, excluded } = collectPersonaEntries();
  if (entries.length === 0) {
    return { ok: false, status: 500, error: 'source_unavailable', detail: 'persona whitelist empty' };
  }
  const totalBytes = entries.reduce((n, e) => n + e.size, 0);
  if (entries.length > MAX_FILES) {
    return {
      ok: false,
      status: 413,
      error: 'archive_too_large',
      detail: `files=${entries.length} > limit=${MAX_FILES}`,
    };
  }
  const policy = loadPersonaPolicy();
  if (totalBytes > policy.maxBytes) {
    return {
      ok: false,
      status: 413,
      error: 'persona_too_large',
      detail: `bytes=${totalBytes} > limit=${policy.maxBytes}`,
    };
  }

  createBusy = true;
  const id = nextId('persona');
  const tmpDir = path.join(OPS_ARCHIVE_DIR, `.tmp-${id}-${process.pid}-${randomHex(8)}`);
  const redacted = { total: 0, byFile: {} as Record<string, number>, paths: [] as string[] };
  const files: ManifestEntry[] = [];

  try {
    await mkdir(OPS_ARCHIVE_DIR, { recursive: true });
    await mkdir(tmpDir, { mode: 0o700 });
    const acl = await hardenArchiveAcl(tmpDir);
    if (!acl.ok) {
      await rm(tmpDir, { recursive: true, force: true });
      return { ok: false, status: 500, error: 'acl_harden_failed', detail: acl.detail };
    }

    for (const e of entries) {
      const dest = safeJoinInside(tmpDir, e.name);
      if (!dest) {
        skipped.push({ name: e.name, reason: 'escape' });
        continue;
      }
      let archived: Buffer;
      const buf = await readFile(e.source);
      archived = buf;
      if (e.redact) {
        const parsed = tryParseJson(buf);
        if (parsed !== null) {
          const acc = { count: 0, paths: [] as string[] };
          const safe = redactTree(parsed, '', acc);
          archived = Buffer.from(JSON.stringify(safe, null, 2) + '\n', 'utf8');
          if (acc.count > 0) {
            redacted.total += acc.count;
            redacted.byFile[e.name] = acc.count;
            for (const p of acc.paths) {
              if (redacted.paths.length < 40) redacted.paths.push(`${e.name}:${p}`);
            }
          }
        }
      }
      await writeAtomic(dest, archived);
      files.push({ name: e.name, bytes: archived.length, sha256: sha256Buf(archived) });
    }

    const readmeBuf = Buffer.from(buildPersonaReadme(id, entries, skipped, excluded), 'utf8');
    const readmeDest = safeJoinInside(tmpDir, 'README.txt');
    if (readmeDest) {
      await writeAtomic(readmeDest, readmeBuf);
      files.push({ name: 'README.txt', bytes: readmeBuf.length, sha256: sha256Buf(readmeBuf) });
    }

    const manifest: Record<string, unknown> = {
      formatVersion: 7,
      tass: 'TARS-CONNECT /api/archive',
      id,
      kind: 'persona',
      label: 'VIVIAN 人格档',
      createdAt: new Date().toISOString(),
      createdAtMs: Date.now(),
      root: VIVIAN_ROOT,
      target: OPS_ARCHIVE_DIR,
      sourceRoot: VIVIAN_ROOT,
      host: { platform: process.platform, pid: process.pid, node: process.version },
      files,
      totals: {
        bytes: files.reduce((n, f) => n + f.bytes, 0),
        files: files.length,
        contentFiles: files.length,
      },
      excluded,
      skipped,
      missing: [],
      redacted,
    };
    const manifestPath = path.join(tmpDir, 'manifest.json');
    let manifestText = JSON.stringify(manifest, null, 2) + '\n';
    await writeFile(manifestPath, manifestText, 'utf8');
    manifest.totals.bytes = Number(manifest.totals.bytes) + Buffer.byteLength(manifestText, 'utf8');
    manifest.sha256 = manifestDigest(files);
    manifestText = JSON.stringify(manifest, null, 2) + '\n';
    await writeFile(manifestPath, manifestText, 'utf8');

    const rb = readbackCompare(tmpDir, files);
    if (!rb.ok) {
      await rm(tmpDir, { recursive: true, force: true });
      return { ok: false, status: 500, error: 'readback_mismatch', detail: rb.detail };
    }

    await mkdir(OPS_ARCHIVE_DIR, { recursive: true });
    inFlight.add(id);
    await rename(tmpDir, path.join(OPS_ARCHIVE_DIR, id));

    const pruned = await pruneAfterCreate();

    const items = files
      .slice()
      .sort((a, b) => b.bytes - a.bytes)
      .map((f) => ({ name: f.name, bytes: f.bytes }));
    return {
      ok: true,
      value: {
        id,
        kind: 'persona',
        path: path.join(OPS_ARCHIVE_DIR, id),
        fileCount: files.length,
        files: files.length,
        contentFiles: files.length,
        bytes: Number(manifest.totals.bytes),
        items,
        skipped,
        redacted: redacted.total,
        acl: acl.detail === 'non_windows_skip' ? 'mode_0700' : 'hardened',
        pruned: pruned.removed,
        pruneOk: pruned.ok,
        pruneFailed: pruned.failed,
      },
    };
  } catch (err) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    return {
      ok: false,
      status: 500,
      error: 'persist_failed',
      detail: String((err as Error).message || err),
    };
  } finally {
    createBusy = false;
    inFlight.delete(id);
  }
}

/* ================================================================== */
/* 安全硬化 · W12：凭据排除 / 归档目录 ACL / 桥状态脱敏随档 / 真轮转     */
/* ================================================================== */

/** 明文凭据文件名（任意层级命中即排除，绝不进包）。 */
const CREDENTIAL_BASENAME_RE = /^(?:\.?credentials\.(?:env|yaml|yml)|console-token|agent-tokens\.json)$/i;

/** 相对路径（任意层级）是否命中明文凭据文件名。 */
function isCredentialRel(rel: string): boolean {
  const base = rel.split('/').pop() || '';
  return CREDENTIAL_BASENAME_RE.test(base);
}

/** 对全新空暂存目录操作。先显式授予本进程 SID，再移除继承，最后验证实际读写。 */
export async function hardenArchiveAcl(dirPath: string): Promise<{ ok: boolean; detail: string }> {
  if (process.platform !== 'win32') return { ok: true, detail: 'non_windows_skip' };
  const run = (name: string, args: string[]) => new Promise<string>((resolve, reject) => {
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name + '.exe');
    execFile(exe, args, { windowsHide: true, timeout: 10000, encoding: 'utf8' }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
  let changed = false;
  try {
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.readdirSync(dirPath).length) {
      return { ok: false, detail: 'empty_staging_directory_required' };
    }
    const user = await run('whoami', ['/user', '/fo', 'csv', '/nh']);
    const sid = /,"(S-1-\d+(?:-\d+)+)"\s*$/i.exec(user)?.[1];
    if (!sid) return { ok: false, detail: 'current_sid_unavailable' };
    changed = true;
    await run('icacls', [dirPath, '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*' + sid + ':(OI)(CI)F']);
    await run('icacls', [dirPath, '/inheritance:r']);
    const name = '.acl-probe-' + randomHex(8);
    const probe = path.join(dirPath, name);
    fs.writeFileSync(probe, 'check', { flag: 'wx' });
    try {
      if (!fs.readdirSync(dirPath).includes(name) || fs.readFileSync(probe, 'utf8') !== 'check') throw Error('acl_readback');
    } finally { fs.unlinkSync(probe); }
    return { ok: true, detail: 'acl_hardened' };
  } catch (error) {
    let detail = String((error as Error)?.message ?? error).slice(0, 240);
    if (changed) {
      try { await run('icacls', [dirPath, '/reset']); }
      catch { detail += ' (acl_reset_failed)'; }
    }
    return { ok: false, detail };
  }
}

/** 桥状态源目录（测试可用 TARS_BRIDGE_STATE_DIR 指向夹具；只读，不写回）。 */
const BRIDGE_STATE_SRC = process.env.TARS_BRIDGE_STATE_DIR
  ? path.resolve(process.env.TARS_BRIDGE_STATE_DIR)
  : path.join(BRIDGE_DIR, 'state');
/** 桥配置源（测试可用 TARS_BRIDGE_CONFIG_FILE 指向夹具）。 */
const BRIDGE_CONFIG_SRC = process.env.TARS_BRIDGE_CONFIG_FILE
  ? path.resolve(process.env.TARS_BRIDGE_CONFIG_FILE)
  : BRIDGE_CONFIG;

/** 跟随归档的桥状态件：源名 → 包内名。agent-tokens / console-token 永不复制。 */
const BRIDGE_STATE_FOLLOW: Array<{ src: string; as: string }> = [
  { src: 'social-v2.json', as: 'state-social-v2.json' },
  { src: 'sessions.json', as: 'sessions.json' },
  { src: 'mode.json', as: 'mode.json' },
  { src: 'slang-session.json', as: 'slang-session.json' },
  { src: 'slang.json', as: 'slang.json' },
  { src: 'direct-chat.json', as: 'direct-chat.json' },
  { src: 'plan-schedule.json', as: 'plan-schedule.json' },
  { src: 'mood-shadow.json', as: 'mood-shadow.json' },
  { src: 'vivian-self-memory.json', as: 'vivian-self-memory.json' },
  { src: 'stickers.json', as: 'stickers.json' },
  { src: 'subagent-bindings.json', as: 'subagent-bindings.json' },
  { src: 'current-role.json', as: 'current-role.json' },
  { src: 'low-power.json', as: 'low-power.json' },
  { src: 'idle-heartbeat.json', as: 'idle-heartbeat.json' },
  { src: 'community-patrol.json', as: 'community-patrol.json' },
  { src: 'android-qq.json', as: 'android-qq.json' },
  { src: 'active-turn-context.json', as: 'active-turn-context.json' },
  { src: 'voice-status.json', as: 'voice-status.json' },
  { src: 'phone-notify.json', as: 'phone-notify.json' },
];

/** 把桥状态（config 已脱敏）收进快照 bridge-state/；返回实际入包清单。 */
async function collectBridgeState(
  tmpDir: string,
  files: ManifestEntry[],
  skipped: SkippedItem[],
  redacted: { total: number; byFile: Record<string, number>; paths: string[] },
): Promise<string[]> {
  const copied: string[] = [];
  const destDir = path.join(tmpDir, 'bridge-state');
  await mkdir(destDir, { recursive: true });
  for (const item of BRIDGE_STATE_FOLLOW) {
    const src = path.join(BRIDGE_STATE_SRC, item.src);
    if (!fs.existsSync(src)) continue;
    try {
      const dest = path.join(destDir, item.as);
      await copyFile(src, dest);
      const h = await hashFileStream(dest);
      files.push({ name: 'bridge-state/' + item.as, bytes: h.size, sha256: h.sha256 });
      copied.push(item.as);
    } catch {
      skipped.push({ name: 'bridge-state/' + item.as, reason: 'bridge_state_copy_failed' });
    }
  }
  if (fs.existsSync(BRIDGE_CONFIG_SRC)) {
    try {
      const buf = await readFile(BRIDGE_CONFIG_SRC);
      const parsed = tryParseJson(buf);
      const acc = { count: 0, paths: [] as string[] };
      const safe = parsed === null ? { note: 'config_unparseable_raw_omitted' } : redactTree(parsed, '', acc);
      const dest = path.join(destDir, 'config.redacted.json');
      const body = JSON.stringify(safe, null, 2) + '\n';
      await writeAtomic(dest, Buffer.from(body, 'utf8'));
      const h = await hashFileStream(dest);
      files.push({ name: 'bridge-state/config.redacted.json', bytes: h.size, sha256: h.sha256 });
      copied.push('config.redacted.json');
      if (acc.count > 0) {
        redacted.total += acc.count;
        redacted.byFile['bridge-state/config.redacted.json'] = acc.count;
        for (const p of acc.paths) {
          if (redacted.paths.length < 40) redacted.paths.push('bridge-state/config.redacted.json:' + p);
        }
      }
    } catch {
      skipped.push({ name: 'bridge-state/config.redacted.json', reason: 'bridge_state_copy_failed' });
    }
  }
  for (const cred of ['agent-tokens.json', 'console-token']) {
    if (fs.existsSync(path.join(BRIDGE_STATE_SRC, cred))) {
      skipped.push({ name: 'bridge-state/' + cred, reason: 'credential_excluded' });
    }
  }
  const tarsStateDir = path.resolve(BRIDGE_DIR, '..', 'state');
  for (const tarsFile of ['vivian-brain-route.json', 'wd-tagger.json']) {
    const src = path.join(tarsStateDir, tarsFile);
    if (!fs.existsSync(src)) continue;
    try {
      const dest = path.join(destDir, 'tars-' + tarsFile);
      await copyFile(src, dest);
      const h = await hashFileStream(dest);
      files.push({ name: 'bridge-state/tars-' + tarsFile, bytes: h.size, sha256: h.sha256 });
      copied.push('tars-' + tarsFile);
    } catch {
      skipped.push({ name: 'bridge-state/tars-' + tarsFile, reason: 'tars_state_copy_failed' });
    }
  }
  return copied;
}

/** 批次 id 的时间序（snap-/persona- 的 yyyyMMdd-HHmmss）；非法返回 0。 */
function archiveIdTime(id: string): number {
  const m = /^(?:snap|persona)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(id);
  if (!m) return 0;
  return Date.parse(m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + m[6]);
}

/**
 * 轮转：只动 OPS_ARCHIVE_DIR 下 snap-/persona- 形状的旧批次，合计保留最近 keepCount 份；
 * 每类型至少留最新 1 份；pre-restore-* / .tmp-* / legacy / inFlight 一律不删。
 */
type PruneResult = { ok: boolean; keep: number; removed: string[]; kept: string[]; failed: string[] };

function planPrune(keepCount: number) {
  const keep = Number.isInteger(keepCount) && keepCount >= 1 ? Math.min(keepCount, KEEP_MAX) : KEEP_FALLBACK;
  const result: PruneResult = { ok: true, keep, removed: [], kept: [], failed: [] };
  let names: string[] = [];
  try {
    names = fs.readdirSync(OPS_ARCHIVE_DIR);
  } catch (error) {
    result.ok = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return { result, drop: [] as string[] };
  }
  const candidates: Array<{ id: string; kind: 'snap' | 'persona'; at: number }> = [];
  for (const id of names) {
    const kind = SNAP_ID_RE.test(id) ? 'snap' : PERSONA_ID_RE.test(id) ? 'persona' : null;
    if (!kind) continue;
    if (inFlight.has(id)) continue;
    try {
      if (!fs.lstatSync(path.join(OPS_ARCHIVE_DIR, id)).isDirectory()) continue;
    } catch {
      result.ok = false;
      result.failed.push(id);
      continue;
    }
    candidates.push({ id, kind, at: archiveIdTime(id) });
  }
  candidates.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  const keptSet = new Set<string>();
  for (const c of candidates.slice(0, keep)) keptSet.add(c.id);
  for (const kind of ['snap', 'persona'] as const) {
    const newest = candidates.find((c) => c.kind === kind);
    if (newest && !keptSet.has(newest.id)) keptSet.add(newest.id);
  }
  result.kept = candidates.filter(c => keptSet.has(c.id)).map(c => c.id);
  return { result, drop: candidates.filter(c => !keptSet.has(c.id)).map(c => c.id) };
}

function recordPrune(result: PruneResult, id: string, success: boolean) {
  if (success) result.removed.push(id);
  else {
    result.ok = false;
    result.failed.push(id);
  }
}

// Node 24.13 在 Windows 上对含中文路径的 rmSync 可能静默无效。
// 仅供旧同步接口处理已经列入轮转计划的目录。拒绝越出本批次或经过目录链接。
function removeLocalizedBatch(dir: string, parent: string): void {
  const real = fs.realpathSync(dir);
  if (path.dirname(real) !== parent || !fs.lstatSync(dir).isDirectory()) {
    throw new Error('archive_directory_changed');
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) removeLocalizedBatch(child, real);
    else if (entry.isFile()) fs.unlinkSync(child);
    else throw new Error('unexpected_archive_entry');
  }
  fs.rmdirSync(dir);
}

// 保持原有同步调用契约。删除结果以文件系统复核为准。
export function pruneOldArchives(keepCount = readArchiveKeep()): PruneResult {
  const { result, drop } = planPrune(keepCount);
  for (const id of drop) {
    const dir = path.join(OPS_ARCHIVE_DIR, id);
    try {
      if (process.platform === 'win32' && /[^\x00-\x7f]/.test(dir)) {
        removeLocalizedBatch(dir, fs.realpathSync(OPS_ARCHIVE_DIR));
      } else {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      recordPrune(result, id, !fs.lstatSync(dir, { throwIfNoEntry: false }));
    } catch {
      recordPrune(result, id, false);
    }
  }
  return result;
}

// 创建完成后按原策略串行轮转。部分目录被占用时新存档仍然有效。
async function pruneAfterCreate(): Promise<PruneResult> {
  const { result, drop } = planPrune(readArchiveKeep());
  for (const id of drop) {
    const dir = path.join(OPS_ARCHIVE_DIR, id);
    if (inFlight.has(id)) { recordPrune(result, id, false); continue; }
    inFlight.add(id);
    try {
      await rm(dir, { recursive: true, force: true });
      recordPrune(result, id, !fs.lstatSync(dir, { throwIfNoEntry: false }));
    } catch {
      recordPrune(result, id, false);
    } finally {
      inFlight.delete(id);
    }
  }
  return result;
}

/* ================================================================== */
/* 档二 · full 全量瘦身档：整棵 vivian 树，可复原项进 excluded 并标来源   */
/* ================================================================== */

/** 快照排除目录名（自指归档 / 轮换备份目录）。 */
const SNAP_SKIP_DIRS = new Set(['archives', 'exports', 'sealed', 'temp', 'tmp', '.cache']);
/** 可下载二进制扩展名（bin 内命中则进 excluded，不整包复制）。 */
const SNAP_BIN_BINARY_RE = /\.(exe|dll|so|dylib|node|wasm)$/i;
/** 源体积 >16 GB 拒；开跑前剩余 <20 GB 拒；运行中跌破 10 GB 中止回滚。 */
const SNAP_MAX_SOURCE_BYTES = 16 * 1024 * 1024 * 1024;
const SNAP_PRE_MIN_FREE = 20 * 1024 * 1024 * 1024;
const SNAP_ABORT_FREE = 10 * 1024 * 1024 * 1024;
/** 校验时单文件超过该阈值只比对大小，不整文件读入算哈希（防大文件 OOM）。 */
const VERIFY_HASH_LIMIT = 256 * 1024 * 1024;

type ExcludedItem = {
  path: string;
  reason: string;
  source: string;
  kind: 'dir' | 'file';
  files: number;
  bytes: number;
};

function diskFreeBytes(p: string): number | null {
  try {
    const s = fs.statfsSync(p);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/** 流式算文件大小与 sha256（不整文件读入内存）。 */
async function hashFileStream(file: string): Promise<{ size: number; sha256: string }> {
  const size = fs.statSync(file).size;
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const rs = fs.createReadStream(file, { highWaterMark: 64 * 1024 });
    rs.on('data', (chunk: Buffer) => hash.update(chunk));
    rs.on('end', () => resolve());
    rs.on('error', (err) => reject(err));
  });
  return { size, sha256: hash.digest('hex') };
}

/** 统计一个被排除目录的文件数与字节（只读统计，不复制）。 */
function statExcludedDir(dirFull: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const stack: string[] = [dirFull];
  while (stack.length > 0) {
    const d = stack.pop() as string;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      break;
    }
    for (const e of ents) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile()) {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          /* 单件读不到跳过 */
        }
      }
    }
  }
  return { files, bytes };
}

/**
 * 遍历 vivian 源目录出拷贝计划；node_modules / logs / 自指目录 / 符号链接不进包，
 * 可下载二进制进 excluded 并标来源；读不动记 skipped。
 */
function planSnapshot(): {
  files: Array<{ rel: string; source: string; size: number }>;
  skipped: SkippedItem[];
  excluded: ExcludedItem[];
  totalBytes: number;
} {
  const files: Array<{ rel: string; source: string; size: number }> = [];
  const skipped: SkippedItem[] = [];
  const excluded: ExcludedItem[] = [];
  const stack: Array<{ dir: string; rel: string }> = [{ dir: VIVIAN_ROOT, rel: '' }];

  while (stack.length > 0) {
    const { dir, rel } = stack.pop() as { dir: string; rel: string };
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      skipped.push({ name: rel || '.', reason: 'unreadable_dir' });
      continue;
    }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) {
        skipped.push({ name: childRel, reason: 'symlink_skip' });
        continue;
      }
      if (e.isDirectory()) {
        // 任意深度的 node_modules：可由锁文件复原，不复制；不再同步递归 stat 几万个小文件以免卡死主线程。
        if (e.name === 'node_modules') {
          excluded.push({
            path: childRel,
            reason: '可复原依赖',
            source: 'pnpm install（package.json + pnpm-lock.yaml）',
            kind: 'dir',
            files: 0,
            bytes: 0,
          });
          continue;
        }
        // 根级 logs：运行期重生成且含票据；同样免同步全量 stat。
        if (rel === '' && e.name === 'logs') {
          excluded.push({
            path: 'logs',
            reason: '运行期重生成且含票据',
            source: 'vivian 运行时重新生成',
            kind: 'dir',
            files: 0,
            bytes: 0,
          });
          continue;
        }
        if (SNAP_SKIP_DIRS.has(e.name)) continue;
        if (e.name.startsWith('.tmp-') || e.name.endsWith('.restore-bak')) continue;
        stack.push({ dir: full, rel: childRel });
        continue;
      }
      if (!e.isFile()) continue;

      // 明文凭据（任意层级）：绝不进包，只记清单让恢复方知道要重新注入。
      if (isCredentialRel(childRel)) {
        let credSize = 0;
        try {
          credSize = fs.statSync(full).size;
        } catch {
          credSize = 0;
        }
        excluded.push({
          path: childRel,
          reason: 'credential_excluded',
          source: '明文凭据，绝不进包；恢复后需在原机重新登录或重新注入',
          kind: 'file',
          files: 1,
          bytes: credSize,
        });
        continue;
      }

      // bin 内可下载二进制：保留清单与来源，不复制；脚本 / 配置 / 文本整包保留。
      if (rel === 'bin' && SNAP_BIN_BINARY_RE.test(e.name)) {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          size = 0;
        }
        excluded.push({
          path: childRel,
          reason: '可下载二进制',
          source: '保留文件名与大小，可按来源重新获取；未确认可复现性的二进制默认整包保留在档内',
          kind: 'file',
          files: 1,
          bytes: size,
        });
        continue;
      }

      let size = 0;
      try {
        size = fs.statSync(full).size;
      } catch {
        skipped.push({ name: childRel, reason: 'stat_failed' });
        continue;
      }
      files.push({ rel: childRel, source: full, size });
    }
  }
  return { files, skipped, excluded, totalBytes: files.reduce((n, f) => n + f.size, 0) };
}

/** 快照读回只比对文件数与大小（体量兜底，不逐文件重读哈希；分批让出事件循环）。 */
async function snapshotReadback(tmpDir: string, entries: ManifestEntry[]): Promise<{ ok: boolean; detail?: string }> {
  const disk = new Map<string, number>();
  const stack: string[] = [tmpDir];
  let dirs = 0;
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    dirs += 1;
    if (dirs % 32 === 0) await new Promise<void>((r) => setImmediate(r));
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return { ok: false, detail: `读不回目录 ${dir}` };
    }
    for (const d of ents) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) { stack.push(full); continue; }
      if (!d.isFile()) continue;
      const rel = path.relative(tmpDir, full).split(path.sep).join('/');
      if (rel === 'manifest.json') continue;
      try {
        disk.set(rel, fs.statSync(full).size);
      } catch {
        return { ok: false, detail: `读不回文件 ${rel}` };
      }
    }
  }
  if (disk.size !== entries.length) {
    return { ok: false, detail: `文件数不一致：清单 ${entries.length} / 磁盘 ${disk.size}` };
  }
  for (const f of entries) {
    const onDisk = disk.get(f.name);
    if (onDisk == null) return { ok: false, detail: `磁盘缺文件 ${f.name}` };
    if (onDisk !== f.bytes) return { ok: false, detail: `大小不一致 ${f.name}` };
  }
  return { ok: true };
}

function buildSnapshotReadme(id: string, planned: { totalBytes: number; files: number }, excluded: ExcludedItem[]): string {
  const lines: string[] = [];
  lines.push('TARS-CONNECT · 全量档（full）');
  lines.push(`批次 id: ${id}`);
  lines.push(`生成时间: ${new Date().toISOString()}`);
  lines.push(`源根: ${VIVIAN_ROOT}`);
  lines.push(`计划字节: ${planned.totalBytes} · 文件数: ${planned.files}`);
  lines.push('');
  lines.push('未进包（manifest.excluded 记来源）:');
  for (const x of excluded) lines.push(`- ${x.path} · ${x.reason} · ${x.source}`);
  lines.push('');
  lines.push('其余原样拷贝（sessions / attachments / storages / profiles 配置 / 情绪 / 语音…），不做脱敏。');
  lines.push('');
  return lines.join('\n');
}

/** snapshot（full 档）：逐文件拷贝到 archives/snap-<stamp>；空间安全阀前置 + 运行中巡检。 */
export async function createSnapshot(): Promise<OpsResult> {
  if (createBusy) return { ok: false, status: 409, error: 'inflight' };
  const started = Date.now();

  const planned = planSnapshot();
  if (planned.files.length === 0) {
    return { ok: false, status: 500, error: 'source_unavailable', detail: 'snapshot plan empty' };
  }
  const freePre = diskFreeBytes(VIVIAN_ROOT);
  if (freePre != null && freePre < SNAP_PRE_MIN_FREE) {
    return { ok: false, status: 413, error: 'space_guard', detail: `free ${freePre} < ${SNAP_PRE_MIN_FREE}` };
  }
  if (planned.totalBytes > SNAP_MAX_SOURCE_BYTES) {
    return { ok: false, status: 413, error: 'space_guard', detail: `source ${planned.totalBytes} > 16GB` };
  }

  createBusy = true;
  const id = nextId('snap');
  const tmpDir = path.join(OPS_ARCHIVE_DIR, `.tmp-${id}-${process.pid}-${randomHex(8)}`);
  const files: ManifestEntry[] = [];
  const skipped = planned.skipped;
  let aborted = false;
  let abortDetail = '';
  let timer: NodeJS.Timeout | null = null;

  try {
    await mkdir(OPS_ARCHIVE_DIR, { recursive: true });
    await mkdir(tmpDir, { mode: 0o700 });
    const acl = await hardenArchiveAcl(tmpDir);
    if (!acl.ok) {
      await rm(tmpDir, { recursive: true, force: true });
      return { ok: false, status: 500, error: 'acl_harden_failed', detail: acl.detail };
    }

    timer = setInterval(() => {
      const free = diskFreeBytes(VIVIAN_ROOT);
      if (free != null && free < SNAP_ABORT_FREE) {
        aborted = true;
        abortDetail = `free ${free} < ${SNAP_ABORT_FREE}`;
      }
    }, 500);

    for (const f of planned.files) {
      if (aborted) break;
      const dest = safeJoinInside(tmpDir, f.rel);
      if (!dest) {
        skipped.push({ name: f.rel, reason: 'escape' });
        continue;
      }
      await mkdir(path.dirname(dest), { recursive: true });
      try {
        await copyFile(f.source, dest);
        const h = await hashFileStream(dest);
        files.push({ name: f.rel, bytes: h.size, sha256: h.sha256 });
      } catch {
        skipped.push({ name: f.rel, reason: 'copy_failed' });
      }
    }
    if (aborted) throw new Error(abortDetail || 'space_abort');

    const readmeBuf = Buffer.from(buildSnapshotReadme(id, { totalBytes: planned.totalBytes, files: planned.files.length }, planned.excluded), 'utf8');
    const readmeDest = safeJoinInside(tmpDir, 'README.txt');
    if (readmeDest) {
      await writeAtomic(readmeDest, readmeBuf);
      files.push({ name: 'README.txt', bytes: readmeBuf.length, sha256: sha256Buf(readmeBuf) });
    }

    const redacted = { total: 0, byFile: {} as Record<string, number>, paths: [] as string[] };
    const bridgeState = await collectBridgeState(tmpDir, files, skipped, redacted);
    if (bridgeState.length === 0) skipped.push({ name: 'bridge-state', reason: 'bridge_state_missing' });

    const manifest: Record<string, unknown> = {
      formatVersion: 7,
      tass: 'TARS-CONNECT /api/archive',
      id,
      kind: 'full',
      label: '全量档',
      createdAt: new Date().toISOString(),
      createdAtMs: Date.now(),
      root: VIVIAN_ROOT,
      target: OPS_ARCHIVE_DIR,
      sourceRoot: VIVIAN_ROOT,
      host: { platform: process.platform, pid: process.pid, node: process.version },
      files,
      totals: {
        bytes: files.reduce((n, f) => n + f.bytes, 0),
        files: files.length,
        contentFiles: files.length,
      },
      excluded: planned.excluded,
      skipped,
      missing: [],
      sha256: manifestDigest(files),
      redacted,
    };
    const manifestPath = path.join(tmpDir, 'manifest.json');
    let manifestText = JSON.stringify(manifest, null, 2) + '\n';
    await writeFile(manifestPath, manifestText, 'utf8');
    manifest.totals.bytes = Number(manifest.totals.bytes) + Buffer.byteLength(manifestText, 'utf8');
    manifestText = JSON.stringify(manifest, null, 2) + '\n';
    await writeFile(manifestPath, manifestText, 'utf8');

    const rb = await snapshotReadback(tmpDir, files);
    if (!rb.ok) {
      await rm(tmpDir, { recursive: true, force: true });
      return { ok: false, status: 500, error: 'readback_mismatch', detail: rb.detail };
    }

    await mkdir(OPS_ARCHIVE_DIR, { recursive: true });
    inFlight.add(id);
    await rename(tmpDir, path.join(OPS_ARCHIVE_DIR, id));

    const pruned = await pruneAfterCreate();

    const items = files
      .slice()
      .sort((a, b) => b.bytes - a.bytes)
      .map((f) => ({ name: f.name, bytes: f.bytes }));
    return {
      ok: true,
      value: {
        id,
        kind: 'full',
        path: path.join(OPS_ARCHIVE_DIR, id),
        fileCount: files.length,
        files: files.length,
        contentFiles: files.length,
        bytes: Number(manifest.totals.bytes),
        excluded: planned.excluded,
        elapsedMs: Date.now() - started,
        items,
        skipped,
        redacted,
        bridgeState: bridgeState.length,
        acl: acl.detail === 'non_windows_skip' ? 'mode_0700' : 'hardened',
        pruned: pruned.removed,
        pruneOk: pruned.ok,
        pruneFailed: pruned.failed,
      },
    };
  } catch (err) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    if (aborted) {
      return { ok: false, status: 413, error: 'space_guard', detail: abortDetail || 'aborted' };
    }
    return {
      ok: false,
      status: 500,
      error: 'persist_failed',
      detail: String((err as Error).message || err),
    };
  } finally {
    if (timer) clearInterval(timer);
    createBusy = false;
    inFlight.delete(id);
  }
}

/* ================================================================== */
/* 校验 / 恢复（root 保护）/ 删除 / 导出                                 */
/* ================================================================== */

/** verify：清单 vs 现存文件，返 missing / changed / ok，不写盘。 */
export async function verifyArchive(rawId: string): Promise<OpsResult> {
  const loc = locateBatch(rawId);
  if (!loc) return { ok: false, status: 400, error: 'path_escape' };
  if (!fs.existsSync(loc.dir)) return { ok: false, status: 404, error: 'archive_not_found' };
  const mf = readManifestAt(loc.dir);
  if (!mf) return { ok: false, status: 500, error: 'manifest_missing' };

  const entries = manifestEntries(mf);
  const missing: string[] = [];
  const changed: Array<{ name: string; reason: string }> = [];
  for (const f of entries) {
    const full = safeJoinInside(loc.dir, f.name);
    if (!full) {
      changed.push({ name: f.name, reason: 'escape' });
      continue;
    }
    if (!fs.existsSync(full)) {
      missing.push(f.name);
      continue;
    }
    /* 大文件只比大小，不整文件读入算哈希。 */
    if (f.bytes > VERIFY_HASH_LIMIT) {
      let st: fs.Stats;
      try {
        st = fs.statSync(full);
      } catch {
        changed.push({ name: f.name, reason: 'unreadable' });
        continue;
      }
      if (st.size !== f.bytes) changed.push({ name: f.name, reason: 'size' });
      continue;
    }
    let buf: Buffer;
    try {
      buf = await readFile(full);
    } catch {
      changed.push({ name: f.name, reason: 'unreadable' });
      continue;
    }
    if (buf.length !== f.bytes || sha256Buf(buf) !== f.sha256) {
      changed.push({ name: f.name, reason: 'hash_or_size' });
    }
  }
  return {
    ok: true,
    value: {
      id: rawId,
      ok: missing.length === 0 && changed.length === 0,
      missing,
      changed,
      files: entries.length,
    },
  };
}

/** 批次记录的来源根（root 优先，旧批次回退 sourceRoot）。 */
function batchRecordedRoot(mf: Record<string, unknown>): string {
  if (typeof mf.root === 'string' && mf.root.trim()) return mf.root.trim();
  if (typeof mf.sourceRoot === 'string' && mf.sourceRoot.trim()) return mf.sourceRoot.trim();
  return '';
}

/**
 * 恢复保护：批次记录的来源根必须与当前 vivian 源根一致；
 * 旧批次（无 root / E:\qq-agent / multi）直接拒绝，返回原因字符串。
 */
function rootGuard(mf: Record<string, unknown>): OpsFail | null {
  const want = path.resolve(VIVIAN_ROOT);
  const got = batchRecordedRoot(mf);
  if (!got) {
    return {
      ok: false,
      status: 403,
      error: 'root_mismatch',
      detail: `批次未记录来源根，当前目标根 ${want} 与批次不一致，拒绝恢复（旧批次不允许写回）`,
    };
  }
  if (path.resolve(got) !== want) {
    return {
      ok: false,
      status: 403,
      error: 'root_mismatch',
      detail: `批次 root=${got} 与当前目标根 ${want} 不一致，拒绝恢复`,
    };
  }
  return null;
}

type RestoreItem = ManifestEntry & {
  archived: string; target: string; redacted: boolean;
  before: string | null; after: string; backup: string;
};

// 恢复和预演共用校验。不存在与无权读取必须分开，不能跟随目录联接写到别处。
function regularPath(root: string, name: string): boolean {
  const parts = name.split('/');
  let at = root;
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) at = path.join(at, parts[i]);
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!st) return false;
    if (i === parts.length - 1 ? !st.isFile() : !st.isDirectory()) throw Error('invalid path: ' + name);
  }
  return true;
}

async function checkedRestore(rawId: string): Promise<OpsResult<RestoreItem[]>> {
  const loc = locateBatch(rawId);
  if (!loc) return { ok: false, status: 400, error: 'path_escape' };
  if (!regularPath(loc.dir, 'manifest.json')) return { ok: false, status: 500, error: 'manifest_missing' };
  const mf = readManifestAt(loc.dir);
  if (!mf) return { ok: false, status: 500, error: 'manifest_missing' };
  const guard = rootGuard(mf);
  if (guard) return guard;

  const entries = manifestEntries(mf);
  if (!Array.isArray(mf.files) || mf.files.length !== entries.length ||
      (mf.sha256 !== undefined && mf.sha256 !== manifestDigest(entries))) throw Error('manifest_invalid');
  const byFile = (mf.redacted as { byFile?: Record<string, number> } | undefined)?.byFile;
  const seen = new Set<string>();
  const items: RestoreItem[] = [];
  for (const f of entries) {
    const archived = safeJoinInside(loc.dir, f.name);
    const target = safeTargetInVivian(f.name);
    if (!target || !archived || /[\\:\0]/.test(f.name) || f.name.split('/').some(p => !p || p === '.' || p === '..')) {
      return { ok: false, status: 400, error: 'path_escape', detail: f.name };
    }
    const key = process.platform === 'win32' ? target.toLowerCase() : target;
    if (seen.has(key)) throw Error('duplicate: ' + f.name);
    seen.add(key);
    if (!regularPath(loc.dir, f.name)) throw Error('存档内缺文件 ' + f.name);
    const content = await hashFileStream(archived);
    if (content.size !== f.bytes || content.sha256 !== f.sha256) throw Error('hash_or_size: ' + f.name);
    if (f.name === 'README.txt') continue;
    const before = regularPath(VIVIAN_ROOT, f.name) ? (await hashFileStream(target)).sha256 : null;
    items.push({ ...f, archived, target, before, after: f.sha256, backup: '',
      redacted: !!byFile && Object.prototype.hasOwnProperty.call(byFile, f.name) });
  }
  if (!items.length) throw Error('empty_restore');
  return { ok: true, value: items };
}

export async function planRestore(rawId: string): Promise<OpsResult> {
  try {
    const checked = await checkedRestore(rawId);
    if (!checked.ok) return checked;
    const files = checked.value.map(({ name, target, bytes, before }) =>
      ({ name, target, bytes, action: before === null ? 'create' : 'overwrite' }));
    const willCreate = files.filter(f => f.action === 'create').length;
    return { ok: true, value: { id: rawId, dryRun: true, willOverwrite: files.length - willCreate, willCreate, files } };
  } catch (err) {
    return { ok: false, status: 500, error: 'restore_failed', detail: String(err) };
  }
}

async function requireLive(item: RestoreItem, expected: string | null): Promise<void> {
  const current = regularPath(VIVIAN_ROOT, item.name) ? (await hashFileStream(item.target)).sha256 : null;
  if (current !== expected) throw Error('目标已变化 ' + item.name);
}

async function replaceChecked(item: RestoreItem, source: string, before: string | null, after: string) {
  const tmp = item.target + '.tmp-' + randomHex(8);
  let staged = false;
  try {
    await copyFile(source, tmp, fs.constants.COPYFILE_EXCL);
    staged = true;
    if ((await hashFileStream(tmp)).sha256 !== after) throw Error('staged hash: ' + item.name);
    const handle = await fs.promises.open(tmp, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
    await requireLive(item, before);
    await rename(tmp, item.target);
    staged = false;
  } finally {
    if (staged) await rm(tmp, { force: true });
  }
}

/** 共用创建锁。先备份并记录全量计划，逐文件发布，以摘要区分本次写入与外部变更。 */
export async function executeRestore(rawId: string): Promise<OpsResult> {
  if (createBusy || inFlight.has(rawId)) return { ok: false, status: 409, error: 'inflight' };
  createBusy = true;
  inFlight.add(rawId);
  const applied: RestoreItem[] = [];
  const madeDirs = new Set<string>();
  let txn = '';
  try {
    const checked = await checkedRestore(rawId);
    if (!checked.ok) return checked;
    const items = checked.value;
    txn = path.join(OPS_ARCHIVE_DIR, rawId + '.' + randomHex(8) + '.restore-bak');
    await mkdir(OPS_ARCHIVE_DIR, { recursive: true });
    await mkdir(txn, { mode: 0o700 });
    const acl = await hardenArchiveAcl(txn);
    if (!acl.ok) throw Error('acl_harden_failed: ' + acl.detail);
    const backupDir = path.join(txn, 'original');
    await mkdir(backupDir);
    for (const item of items) {
      if (item.before !== null) {
        item.backup = path.join(backupDir, item.name);
        await mkdir(path.dirname(item.backup), { recursive: true });
        await requireLive(item, item.before);
        await copyFile(item.target, item.backup, fs.constants.COPYFILE_EXCL);
        if ((await hashFileStream(item.backup)).sha256 !== item.before) throw Error('backup hash: ' + item.name);
      }
      if (item.redacted) {
        const raw = await readFile(item.archived);
        if (sha256Buf(raw) !== item.sha256) throw Error('archive changed: ' + item.name);
        const json = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
        const live = item.backup ? JSON.parse((await readFile(item.backup, 'utf8')).replace(/^\uFEFF/, '')) : null;
        const buf = Buffer.from(JSON.stringify(mergeRedacted(live, json), null, 2) + '\n');
        item.archived = path.join(txn, 'merged', item.name);
        await writeAtomic(item.archived, buf);
        item.after = sha256Buf(buf);
      }
    }
    const journal = items.map(({ name, before, after }) => ({ name, before, after }));
    await writeAtomic(path.join(txn, 'plan.json'), Buffer.from(JSON.stringify({ id: rawId, root: VIVIAN_ROOT, journal })));
    for (const item of items) {
      await requireLive(item, item.before);
      let parent = VIVIAN_ROOT;
      for (const part of ['', ...item.name.split('/').slice(0, -1)]) {
        parent = path.join(parent, part);
        try {
          await mkdir(parent);
          madeDirs.add(parent);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !fs.lstatSync(parent).isDirectory()) throw error;
        }
      }
      await replaceChecked(item, item.archived, item.before, item.after);
      applied.push(item);
      await requireLive(item, item.after);
    }
    return { ok: true, value: { id: rawId, restored: applied.length,
      backedUp: items.filter(i => i.backup).length, backupDir, files: applied.map(i => i.name) } };
  } catch (err) {
    const failed: string[] = [];
    for (const item of applied.reverse()) {
      try {
        if (item.before === null) {
          await requireLive(item, item.after);
          await fs.promises.unlink(item.target);
        } else {
          await replaceChecked(item, item.backup, item.after, item.before);
        }
        await requireLive(item, item.before);
      } catch { failed.push(item.name); }
    }
    for (const d of [...madeDirs].sort((a, b) => b.length - a.length)) {
      try { await fs.promises.rmdir(d); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed.push(d); }
    }
    const rollback = failed.length ? 'incomplete ' + failed.join(', ') : applied.length ? 'complete' : 'not_started';
    return { ok: false, status: 500, error: 'restore_failed',
      detail: String(err) + ' rollback=' + rollback + (txn ? ' backup=' + txn : '') };
  } finally {
    inFlight.delete(rawId);
    createBusy = false;
  }
}

/** delete：新批次可删；旧批次（E:\qq-agent）只读，403 legacy_readonly；在写批次禁删。 */
export async function deleteArchive(rawId: string): Promise<OpsResult> {
  const loc = locateBatch(rawId);
  if (!loc) return { ok: false, status: 400, error: 'path_escape' };
  if (!fs.existsSync(loc.dir)) return { ok: false, status: 404, error: 'archive_not_found' };
  if (loc.group === 'legacy') {
    return { ok: false, status: 403, error: 'legacy_readonly', detail: '旧批次位于只读归档根，不迁移、不写入、不删除' };
  }
  if (inFlight.has(rawId)) return { ok: false, status: 409, error: 'archive_inflight' };

  await rm(loc.dir, { recursive: true, force: true });
  const zip = path.join(OPS_EXPORT_DIR, `${rawId}.zip`);
  let removedZip = false;
  try {
    await rm(zip, { force: true });
    removedZip = !fs.existsSync(zip);
  } catch {
    removedZip = false;
  }
  return { ok: true, value: { id: rawId, removedZip } };
}

/** export：把批次目录打成 STORE zip 落到新 exports/，返路径与字节数。 */
export async function exportArchive(rawId: string): Promise<OpsResult> {
  const loc = locateBatch(rawId);
  if (!loc) return { ok: false, status: 400, error: 'path_escape' };
  if (!fs.existsSync(loc.dir)) return { ok: false, status: 404, error: 'archive_not_found' };
  await mkdir(OPS_EXPORT_DIR, { recursive: true });
  const out = path.join(OPS_EXPORT_DIR, `${rawId}.zip`);
  const info = writeZipStore(loc.dir, out);
  return { ok: true, value: { id: rawId, path: out, bytes: info.bytes, files: info.files } };
}

/* ------------------------------------------------------------------ */
/* 零依赖 STORE zip（与老面板 writeZipStore 同口径，不压缩、不引依赖）  */
/* ------------------------------------------------------------------ */

const ZIP_CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function zipCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = ZIP_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function zipDosDateTime(d: Date): { time: number; date: number } {
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | (Math.floor(d.getSeconds() / 2) & 31);
  const date = (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date };
}

function writeZipStore(dir: string, outFile: string): { bytes: number; files: number } {
  const names: string[] = [];
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const d = stack.pop() as string;
    const ents = fs.readdirSync(d, { withFileTypes: true });
    for (const e of ents) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile()) {
        names.push(path.relative(dir, full).split(path.sep).join('/'));
      }
    }
  }
  names.sort();

  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const full = path.join(dir, ...name.split('/'));
    const data = fs.readFileSync(full);
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zipCrc32(data);
    const { time, date } = zipDosDateTime(fs.statSync(full).mtime);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6); // 文件名 UTF-8
    lh.writeUInt16LE(0, 8); // STORE
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    chunks.push(lh, nameBuf, data);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt32LE(0, 32);
    ch.writeUInt32LE(0, 34);
    ch.writeUInt32LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + data.length;
  }

  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt32LE(0, 20);
  fs.writeFileSync(outFile, Buffer.concat([...chunks, cd, eocd]));
  return { bytes: fs.statSync(outFile).size, files: names.length };
}

/* W12 测试钩子：仅供 server/test-archive-harden.mjs 复用纯函数，不改变生产路径。 */
export const __w12Test = {
  isCredentialRel,
  planSnapshot,
  buildSnapshotReadme,
  buildPersonaReadme,
  collectPersonaEntries,
  collectBridgeState,
  pruneOldArchives,
  hardenArchiveAcl,
  redactTree,
  readArchiveKeep,
  walkFiles,
  discoverArchiveScopes,
  DEV_SKIP_DIRS,
  MEDIA_CACHE_DIRS,
  DEV_SKIP_FILE_RE,
  statExcludedDir,
  getArchiveList,
};
