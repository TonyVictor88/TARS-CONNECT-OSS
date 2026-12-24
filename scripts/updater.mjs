// TARS-CONNECT-OSS 联网更新器（GitHub Releases 更新包 + manifest.json + SHA-256 校验 + 代码/数据严格分离 + 自动备份/回滚）
//
// 用法：
//   node scripts/updater.mjs check    --repo <owner/repo> [--current 0.4.1]
//   node scripts/updater.mjs upgrade  --repo <owner/repo> [--current 0.4.1] [--target <dir>] [--dry-run]
//   node scripts/updater.mjs verify   --zip <path> --sha256 <hex>
//   node scripts/updater.mjs apply    --zip <path> --sha256 <hex> --target <dir> [--dry-run]
//   node scripts/updater.mjs rollback --backup <dir> --target <dir>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** 受保护的用户数据路径：更新器永不覆盖或删除 */
export const PROTECTED_PATHS = Object.freeze([
  'qq-bridge/config.json',
  'qq-bridge/state',
  'qq-bridge/runtime-hints.json',
  'launcher-config.json',
  'plugins/custom',
  'user-data/plugins',
  'user-data',
  'state',
  'logs',
  'archives',
  'persona',
  'runtime',
  '.env',
  'dsh',
  'SnowLuma',
  'tools',
  '.rollback',
  '.git',
]);

/** 可选的组件跳过 / 路径保留策略文件（位于受保护的 user-data/ 下） */
export const UPDATE_POLICY_PATH = 'user-data/update-policy.json';

function normalizePolicyPath(raw) {
  if (typeof raw !== 'string') throw new Error('update-policy 路径必须为字符串');
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed.startsWith('/') || /[:\\\0]/.test(trimmed)) {
    throw new Error('update-policy 含非法路径：' + raw);
  }
  const parts = trimmed.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) {
    throw new Error('update-policy 含非法路径：' + raw);
  }
  return parts.join('/');
}

function normalizeRelList(value, field) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`update-policy.${field} 必须为字符串数组`);
  return [...new Set(value.map(normalizePolicyPath))];
}

function matchesRelPrefix(relPath, list) {
  if (!list.length) return false;
  const norm = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  const key = norm.toLowerCase();
  return list.some(p => {
    const target = p.toLowerCase();
    return key === target || key.startsWith(target + '/');
  });
}

/** 读取 user-data/update-policy.json；缺失时返回空策略，损坏或含越界路径时抛错中止更新 */
export function loadUpdatePolicy(targetDir) {
  const policyFile = checkedPath(targetDir, UPDATE_POLICY_PATH);
  if (!fs.existsSync(policyFile)) {
    return { exists: false, skipComponents: [], preservePaths: [] };
  }
  const obj = readObject(policyFile);
  return {
    exists: true,
    skipComponents: normalizeRelList(obj.skipComponents, 'skipComponents'),
    preservePaths: normalizeRelList(obj.preservePaths, 'preservePaths'),
  };
}

export function isPolicySkippedRelPath(relPath, policy) {
  if (!policy) return false;
  return matchesRelPrefix(relPath, policy.skipComponents || [])
    || matchesRelPrefix(relPath, policy.preservePaths || []);
}

export function isProtectedRelPath(relPath) {
  return matchesRelPrefix(relPath, PROTECTED_PATHS);
}

export function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

export function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

/** 幂等配置迁移：只补新字段默认值，绝不覆盖用户已有值 */
export function migrateConfigDefaults(current = {}, defaults = {}) {
  const out = { ...(current && typeof current === 'object' ? current : {}) };
  for (const [k, v] of Object.entries(defaults || {})) {
    if (!(k in out) || out[k] === undefined) {
      out[k] = structuredClone(v);
    } else if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = migrateConfigDefaults(out[k], v);
    }
  }
  return out;
}

export const VARIANT_SPECS = Object.freeze({
  full: { manifest: 'manifest.json', zipPrefix: 'tars-connect-oss-v' },
  core: { manifest: 'manifest-core.json', zipPrefix: 'tars-connect-oss-core-v' },
  'full-portable': { manifest: 'manifest-portable.json', zipPrefix: 'tars-connect-oss-portable-v' },
  'core-portable': { manifest: 'manifest-core-portable.json', zipPrefix: 'tars-connect-oss-core-portable-v' },
});

/** Detect installation flavor (`full` | `core` | `full-portable` | `core-portable`). */
export function detectInstallVariant(targetDir = process.cwd()) {
  try {
    const pkgPath = path.join(targetDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const explicit = String(pkg?.tarsVariant || '').trim().toLowerCase();
      if (explicit && Object.prototype.hasOwnProperty.call(VARIANT_SPECS, explicit)) return explicit;
    }
  } catch { /* fall through */ }
  for (const rel of [OFFICIAL_HASHES_REL, 'official-hashes.json']) {
    try {
      const p = path.join(targetDir, rel);
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      const v = String(raw?.variant || '').trim().toLowerCase();
      if (v && Object.prototype.hasOwnProperty.call(VARIANT_SPECS, v)) return v;
    } catch { /* ignore */ }
  }
  const hasPortableNode = fs.existsSync(path.join(targetDir, 'runtime', 'node', 'node.exe'));
  const hasBridge = fs.existsSync(path.join(targetDir, 'qq-bridge'));
  if (hasBridge && hasPortableNode) return 'full-portable';
  if (!hasBridge && hasPortableNode) return 'core-portable';
  if (hasBridge) return 'full';
  return 'core';
}

export async function checkLatestRelease({ repo, currentVersion = '0.2.0', variant = 'full', fetchImpl = fetch } = {}) {
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return { ok: false, error: 'repo 必须是 owner/name 格式' };
  }
  const spec = VARIANT_SPECS[variant] || null;
  if (!spec) {
    return { ok: false, error: `未知安装形态 variant=${String(variant)}` };
  }
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  const res = await fetchImpl(url, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'tars-connect-oss-updater' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return { ok: false, error: `GitHub API HTTP ${res.status}` };
  const release = await res.json();
  const latest = String(release.tag_name || '').replace(/^v/, '');
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const manifestAsset = assets.find((a) => a.name === spec.manifest);
  const expectedMainZip = `${spec.zipPrefix}${latest}.zip`;
  // Strictly match requested variant — never silently fall back from core to full.
  const zipAsset = assets.find((a) => a.name === expectedMainZip);
  const hasUpdate = compareSemver(latest, currentVersion) > 0;
  return {
    ok: true,
    repo,
    variant,
    currentVersion,
    latestVersion: latest,
    hasUpdate,
    releaseUrl: release.html_url || '',
    manifestName: spec.manifest,
    manifestUrl: manifestAsset?.browser_download_url || null,
    zipName: expectedMainZip,
    zipUrl: zipAsset?.browser_download_url || null,
    assets: assets.map((a) => ({ name: a.name, url: a.browser_download_url, size: a.size })),
    notes: String(release.body || '').slice(0, 600),
  };
}

/** Generate a concise, secret-free prompt for handing off a paused auto-update to an AI Agent. */
export function buildAgentInterventionPrompt({
  currentVersion = 'unknown',
  latestVersion = 'unknown',
  reason = 'update_paused',
  detail = '',
  conflicts = [],
  divergedFiles = [],
  backupDir = null,
  releaseUrl = '',
} = {}) {
  const lines = [
    `请帮我处理 TARS-CONNECT 的一次自动更新异常（系统已安全暂停，未覆盖我的用户数据）。`,
    ``,
    `- 当前版本：v${String(currentVersion).replace(/^v/, '')}`,
    `- 目标版本：v${String(latestVersion).replace(/^v/, '')}`,
    `- 暂停原因：${reason}${detail ? `（${detail}）` : ''}`,
  ];
  if (releaseUrl) lines.push(`- 发行页：${releaseUrl}`);
  if (backupDir) lines.push(`- 备份目录：${backupDir}`);
  if (Array.isArray(divergedFiles) && divergedFiles.length > 0) {
    lines.push(`- 检测到疑似本地定制/分叉文件（请先比对再决定合并，严禁直接覆盖）：`);
    for (const f of divergedFiles.slice(0, 12)) lines.push(`  - ${f}`);
  }
  if (Array.isArray(conflicts) && conflicts.length > 0) {
    lines.push(`- 冲突文件：`);
    for (const f of conflicts.slice(0, 12)) lines.push(`  - ${f}`);
  }
  lines.push(
    ``,
    `请按以下步骤安全处理：`,
    `1. 先只读检查当前仓库改动与目标更新包差异（严禁读取/输出 .env、API Key、config.json 密钥）。`,
    `2. 保护用户数据与本地定制（qq-bridge/config.json、vivian/、user-data/、state/、persona/、runtime/、plugins/custom/）。`,
    `3. 合并所需更新前先备份，改完跑 node --check 与离线 doctor（node scripts/doctor.mjs --offline --json）。`,
    `4. 如需回滚，使用 scripts/updater.mjs rollback --backup <备份目录> --target .。`,
  );
  return lines.join('\n');
}

/**
 * Pure preflight classifier deciding whether an update can apply fully automatically
 * or must pause and show an Agent intervention prompt.
 */
export function classifyAutoUpdatePreflight({
  dryRunResult,
  divergedFiles = [],
  currentVersion = '0.0.0',
  targetVersion = '0.0.0',
  releaseUrl = '',
  modifiedFiles = [],
  hasBaseline = true,
  requireBaseline = false,
} = {}) {
  if (!dryRunResult || dryRunResult.ok === false) {
    const reason = String(dryRunResult?.error || 'preflight_failed');
    return {
      action: 'needs_agent',
      reason,
      agentPrompt: buildAgentInterventionPrompt({
        currentVersion,
        latestVersion: targetVersion,
        reason,
        detail: String(dryRunResult?.detail || ''),
        conflicts: dryRunResult?.conflicts || [],
        divergedFiles,
        backupDir: dryRunResult?.backupDir || null,
        releaseUrl: dryRunResult?.releaseUrl || releaseUrl,
      }),
    };
  }
  if (dryRunResult.upToDate) {
    return { action: 'up_to_date', reason: 'already_latest', agentPrompt: null };
  }
  const conflicts = Array.isArray(dryRunResult.conflicts) ? dryRunResult.conflicts : [];
  if (conflicts.length > 0) {
    return {
      action: 'needs_agent',
      reason: 'file_conflicts',
      agentPrompt: buildAgentInterventionPrompt({
        currentVersion,
        latestVersion: targetVersion,
        reason: 'file_conflicts',
        conflicts,
        divergedFiles,
        backupDir: dryRunResult.backupDir || null,
        releaseUrl,
      }),
    };
  }
  const replaced = Array.isArray(dryRunResult.replaced) ? dryRunResult.replaced : [];
  const hitDiverged = divergedFiles.filter((f) => replaced.includes(f));
  if (hitDiverged.length > 0) {
    return {
      action: 'needs_agent',
      reason: 'local_fork_diverged',
      affectedFiles: hitDiverged,
      agentPrompt: buildAgentInterventionPrompt({
        currentVersion,
        latestVersion: targetVersion,
        reason: 'local_fork_diverged',
        detail: '更新包将替换存在本地定制的文件，为防丢失已自动暂停',
        divergedFiles: hitDiverged,
        releaseUrl,
      }),
    };
  }
  const hitModified = Array.isArray(modifiedFiles) && modifiedFiles.length > 0
    ? modifiedFiles
    : (Array.isArray(dryRunResult.modifiedFiles) ? dryRunResult.modifiedFiles : []);
  if (hitModified.length > 0) {
    return {
      action: 'needs_agent',
      reason: 'local_file_modified',
      affectedFiles: hitModified,
      agentPrompt: buildAgentInterventionPrompt({
        currentVersion,
        latestVersion: targetVersion,
        reason: 'local_file_modified',
        detail: '检测到即将被覆盖的文件存在相对官方基线的本地改动，为防丢失已自动暂停',
        divergedFiles: hitModified,
        releaseUrl,
      }),
    };
  }
  const effectiveHasBaseline = dryRunResult.hasBaseline === false ? false : hasBaseline;
  if (requireBaseline && !effectiveHasBaseline && replaced.length > 0) {
    return {
      action: 'needs_agent',
      reason: 'baseline_unverified',
      affectedFiles: replaced.slice(0, 12),
      agentPrompt: buildAgentInterventionPrompt({
        currentVersion,
        latestVersion: targetVersion,
        reason: 'baseline_unverified',
        detail: '当前安装缺少官方文件哈希基线（runtime/official-hashes.json），无法确认待覆盖文件是否存在本地定制；请核对后由 CLI 或 Agent 确认更新',
        releaseUrl,
      }),
    };
  }
  return { action: 'auto_safe', reason: 'clean_fast_forward', agentPrompt: null };
}

export function verifyArchiveChecksum(zipPath, expectedSha256) {
  if (!fs.existsSync(zipPath)) return { ok: false, error: `找不到更新包：${zipPath}` };
  const actual = sha256File(zipPath);
  const expected = String(expectedSha256 || '').trim().toLowerCase();
  if (!expected || actual !== expected) {
    return { ok: false, error: 'SHA-256 校验失败，已中止更新', actual, expected };
  }
  return { ok: true, sha256: actual };
}

/** 读取本机当前版本号（优先 package.json） */
export function readCurrentVersion(targetDir = process.cwd(), fallback = '0.4.1') {
  try {
    const pkgPath = path.join(targetDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.version) return String(pkg.version).replace(/^v/, '');
    }
  } catch { /* ignore */ }
  return String(fallback).replace(/^v/, '');
}

/** Normalize CRLF/LF text endings before hashing so Windows line endings do not trigger false edits. */
export function normalizedFileHash(filePath) {
  const buf = fs.readFileSync(filePath);
  const textExt = /\.(?:mjs|cjs|js|ts|json|md|css|html|ps1|bat|yml|yaml|txt)$/i.test(filePath);
  if (textExt) {
    const normalized = Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
    return hash(normalized);
  }
  return hash(buf);
}

const OFFICIAL_HASHES_REL = 'runtime/official-hashes.json';

export function loadOfficialHashes(targetDir) {
  for (const rel of [OFFICIAL_HASHES_REL, 'official-hashes.json']) {
    try {
      const p = path.join(targetDir, rel);
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (raw && typeof raw === 'object' && raw.files && typeof raw.files === 'object') return raw.files;
    } catch { /* try next baseline location */ }
  }
  return null;
}

export function saveOfficialHashes(targetDir, version, variant, filesMap) {
  const p = path.join(targetDir, OFFICIAL_HASHES_REL);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ schema: 'tars-official-hashes-v1', version, variant, updatedAt: new Date().toISOString(), files: filesMap }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
}

/** 按更新包清单（manifest*.json）校验并拉取远程更新包，严格锁死安装形态与预检哈希 */
export async function upgradeFromRelease({
  repo,
  currentVersion = null,
  variant = null,
  expectedVersion = null,
  expectedSha256 = null,
  targetDir = process.cwd(),
  dryRun = false,
  backupRoot = null,
  fetchImpl = fetch,
  extractImpl = extractZip,
} = {}) {
  const curVer = currentVersion ? String(currentVersion).replace(/^v/, '') : readCurrentVersion(targetDir);
  const resolvedVariant = variant || detectInstallVariant(targetDir);
  const info = await checkLatestRelease({ repo, currentVersion: curVer, variant: resolvedVariant, fetchImpl });
  if (!info.ok) return info;
  if (expectedVersion && String(info.latestVersion || '') !== String(expectedVersion).replace(/^v/, '')) {
    return {
      ok: false,
      error: 'release_changed_since_preflight',
      expectedVersion: String(expectedVersion).replace(/^v/, ''),
      latestVersion: info.latestVersion,
      variant: resolvedVariant,
      releaseUrl: info.releaseUrl,
    };
  }
  if (!info.hasUpdate) {
    return { ok: true, upToDate: true, currentVersion: curVer, latestVersion: info.latestVersion, variant: resolvedVariant, releaseUrl: info.releaseUrl };
  }
  if (!info.manifestUrl || !info.zipUrl) {
    return {
      ok: false,
      error: 'variant_asset_missing',
      detail: `最新 Release 缺少 ${info.manifestName || 'manifest.json'} 或 ${info.zipName || '对应安装包'}`,
      variant: resolvedVariant,
      latestVersion: info.latestVersion,
      releaseUrl: info.releaseUrl,
    };
  }
  const mRes = await fetchImpl(info.manifestUrl, {
    headers: { Accept: 'application/json', 'User-Agent': 'tars-connect-oss-updater' },
    signal: AbortSignal.timeout(15000),
  });
  if (!mRes.ok) return { ok: false, error: `下载 ${info.manifestName || 'manifest.json'} 失败：HTTP ${mRes.status}` };
  const manifest = await mRes.json();
  if (!manifest?.sha256) return { ok: false, error: `${info.manifestName || 'manifest.json'} 缺少 sha256 字段` };
  if (expectedSha256 && String(manifest.sha256).trim().toLowerCase() !== String(expectedSha256).trim().toLowerCase()) {
    return {
      ok: false,
      error: 'release_changed_since_preflight',
      expectedSha256: String(expectedSha256).trim().toLowerCase(),
      latestSha256: String(manifest.sha256).trim().toLowerCase(),
      variant: resolvedVariant,
      latestVersion: info.latestVersion,
      releaseUrl: info.releaseUrl,
    };
  }

  const manifestFile = manifest.file ? path.basename(String(manifest.file)) : '';
  if (manifestFile && manifestFile !== info.zipName) {
    return { ok: false, error: 'variant_manifest_mismatch', detail: `期望 ${info.zipName}，清单指向 ${manifestFile}`, variant: resolvedVariant };
  }
  const resolvedZipUrl = info.zipUrl;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-oss-pkg-'));
  const zipName = info.zipName || manifestFile || `tars-connect-oss-v${info.latestVersion}.zip`;
  const zipPath = path.join(tmpDir, zipName);
  const extDir = path.join(tmpDir, 'extracted');
  try {
    const zRes = await fetchImpl(resolvedZipUrl, {
      headers: { 'User-Agent': 'tars-connect-oss-updater' },
      signal: AbortSignal.timeout(180000),
    });
    if (!zRes.ok) return { ok: false, error: `下载更新包失败：HTTP ${zRes.status}` };
    const buf = Buffer.from(await zRes.arrayBuffer());
    if (Number.isFinite(Number(manifest.sizeBytes)) && Number(manifest.sizeBytes) > 0 && buf.length !== Number(manifest.sizeBytes)) {
      return { ok: false, error: `更新包大小不一致（期望 ${manifest.sizeBytes} 字节，实收 ${buf.length} 字节）` };
    }
    fs.writeFileSync(zipPath, buf);
    const chk = verifyArchiveChecksum(zipPath, manifest.sha256);
    if (!chk.ok) return chk;
    extractImpl(zipPath, extDir);
    const applied = applyExtractedDir({ extractedDir: extDir, targetDir, dryRun, backupRoot });
    if (applied.ok && !dryRun) {
      try {
        const nextHashes = {};
        for (const rel of listFilesRecursive(extDir)) {
          if (isProtectedRelPath(rel)) continue;
          const src = checkedPath(extDir, rel);
          nextHashes[rel] = normalizedFileHash(src);
        }
        saveOfficialHashes(targetDir, info.latestVersion, resolvedVariant, nextHashes);
      } catch { /* non-fatal: backup & apply already succeeded */ }
    }
    return {
      ...applied,
      fromVersion: curVer,
      toVersion: info.latestVersion,
      variant: resolvedVariant,
      packageFile: zipName,
      sha256: chk.sha256,
      releaseUrl: info.releaseUrl,
    };
  } finally {
    await cleanupUpdateDir(tmpDir);
  }
}

function listFilesRecursive(dir, base = dir, acc = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) listFilesRecursive(p, base, acc);
    else acc.push(path.relative(base, p).replace(/\\/g, '/'));
  }
  return acc;
}

const CONFIG = 'qq-bridge/config.json';
const DEFAULTS = 'qq-bridge/config.example.json';
const JOURNAL = 'transaction.json';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const digest = file => fs.existsSync(file) ? sha256File(file) : null;

function checkedPath(root, rel) {
  let p = root;
  for (const part of rel.split('/')) {
    if (!part || part === '.' || part === '..' || /[:\\\0]/.test(part)) throw new Error('无效更新路径');
    p = path.join(p, part);
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('更新路径含链接：' + rel);
  }
  return p;
}

function readObject(file) {
  const obj = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('配置必须为 JSON 对象');
  return obj;
}

// 备份、日志和替换文件都先独占创建，关闭后逐字节复核。
// Node 24 权限模式允许限定目录读写，但禁用 fsync。仅此情形报告降级，其他 I/O 错误中止。
function writeVerified(file, bytes, mode, sync) {
  finishExclusiveWrite(file, bytes, fs.openSync(file, 'wx', mode), sync);
}

function finishExclusiveWrite(file, bytes, fd, sync) {
  try {
    fs.writeFileSync(fd, bytes);
    try {
      fs.fsyncSync(fd);
      sync.fileSync ??= 'fsync';
    } catch (err) {
      if (!process.permission || err.code !== 'ERR_ACCESS_DENIED') throw err;
      sync.fileSync = 'verified-readback';
      sync.syncWarning = 'Node 权限模式禁用 fsync，已回读校验。断电时不保证写入持久化。';
    }
  } finally {
    fs.closeSync(fd);
  }
  if (!fs.readFileSync(file).equals(bytes)) throw new Error('写入后校验失败');
}

// 同目录替换，保留既有文件的权限。目标已变化时不覆盖。
function replaceFile(dst, bytes, expected, mode, sync) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = dst + '.tmp-' + crypto.randomUUID();
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    finishExclusiveWrite(tmp, bytes, fd, sync);
    if (digest(dst) !== expected) throw new Error('目标已变化：' + path.basename(dst));
    fs.renameSync(tmp, dst);
  } catch (error) {
    // 只有 wx 独占创建成功才会进入这里。用 unlink 清理中文路径下的单个文件。
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    throw error;
  }
}

/** 先完成预检和全量原件备份，再替换文件。配置只做既有的补缺迁移。 */
export function applyExtractedDir({ extractedDir, targetDir, dryRun = false, backupRoot = null } = {}) {
  if (!extractedDir || !fs.existsSync(extractedDir)) return { ok: false, error: 'extractedDir 不存在' };
  if (!targetDir || !fs.existsSync(targetDir)) return { ok: false, error: 'targetDir 不存在' };
  let backupDir;
  let prepared = false;
  try {
    const policy = loadUpdatePolicy(targetDir);
    const files = listFilesRecursive(extractedDir);
    const skippedProtected = files.filter(isProtectedRelPath);
    const skippedPolicy = files.filter(rel => !isProtectedRelPath(rel) && isPolicySkippedRelPath(rel, policy));
    const update = files.filter(rel => !isProtectedRelPath(rel) && !isPolicySkippedRelPath(rel, policy));
    const plan = update.map(rel => {
      const dst = checkedPath(targetDir, rel);
      const src = checkedPath(extractedDir, rel);
      return { rel, before: digest(dst), after: sha256File(src), mode: fs.statSync(fs.existsSync(dst) ? dst : src).mode & 0o777 };
    });
    const skipConfigMigration = isPolicySkippedRelPath(CONFIG, policy);
    const cfg = checkedPath(targetDir, CONFIG);
    const ex = checkedPath(update.includes(DEFAULTS) ? extractedDir : targetDir, DEFAULTS);
    let migration;
    if (!skipConfigMigration && fs.existsSync(ex) && fs.existsSync(cfg)) {
      const before = digest(cfg);
      const current = readObject(cfg);
      const merged = migrateConfigDefaults(current, readObject(ex));
      if (JSON.stringify(merged) !== JSON.stringify(current)) {
        migration = Buffer.from(JSON.stringify(merged, null, 2) + '\n');
        plan.push({ rel: CONFIG, before, after: hash(migration), mode: fs.statSync(cfg).mode & 0o777 });
      }
    }
    const replacedRels = plan.filter(f => f.before !== null && f.rel !== CONFIG).map(f => f.rel);
    const baseline = loadOfficialHashes(targetDir);
    const hasBaseline = Boolean(baseline);
    const modifiedFiles = hasBaseline
      ? replacedRels.filter((rel) => {
          const expected = baseline[rel];
          if (!expected) return false;
          try { return normalizedFileHash(checkedPath(targetDir, rel)) !== expected; } catch { return true; }
        })
      : [];
    const summary = {
      ok: true, dryRun, updatedCount: update.length, skippedProtected, skippedPolicy,
      created: plan.filter(f => f.before === null).map(f => f.rel),
      replaced: replacedRels,
      hasBaseline,
      modifiedFiles,
      migrateConfig: !!migration,
    };
    if (dryRun) return summary;

    const sync = {};
    const base = backupRoot || checkedPath(targetDir, '.rollback');
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    backupDir = fs.mkdtempSync(path.join(base, 'txn-' + new Date().toISOString().replace(/[:.]/g, '-') + '-'));
    for (const { rel, before } of plan) {
      if (before === null) continue;
      const bak = path.join(backupDir, 'original', rel);
      fs.mkdirSync(path.dirname(bak), { recursive: true });
      const bytes = fs.readFileSync(checkedPath(targetDir, rel));
      if (hash(bytes) !== before) throw new Error('备份源已变化：' + rel);
      writeVerified(bak, bytes, 0o600, sync);
    }
    writeVerified(path.join(backupDir, JOURNAL), Buffer.from(JSON.stringify({ version: 1, plan })), 0o600, sync);
    prepared = true;
    for (const { rel, before, after, mode } of plan) {
      if (before === after) continue;
      const bytes = rel === CONFIG ? migration : fs.readFileSync(checkedPath(extractedDir, rel));
      if (hash(bytes) !== after) throw new Error('更新源已变化：' + rel);
      replaceFile(checkedPath(targetDir, rel), bytes, before, mode, sync);
    }
    return { ...summary, backupDir, ...sync };
  } catch (err) {
    const rollback = prepared ? rollbackFromBackup({ backupDir, targetDir }) : undefined;
    return { ok: false, error: '升级失败：' + (err.code || err.name), backupDir, rollback };
  }
}

export function rollbackFromBackup({ backupDir, targetDir } = {}) {
  if (!backupDir || !fs.existsSync(backupDir)) return { ok: false, error: 'backupDir 不存在' };
  if (!targetDir || !fs.existsSync(targetDir)) return { ok: false, error: 'targetDir 不存在' };
  const conflicts = [];
  const sync = {};
  let restoredCount = 0;
  try {
    // 选错层级时不能把工作目录、事务容器或原件目录当成无日志旧备份。
    const backup = fs.realpathSync(backupDir);
    const toTarget = path.relative(backup, fs.realpathSync(targetDir));
    const containsTarget = !path.isAbsolute(toTarget) && toTarget !== '..' && !toTarget.startsWith('..' + path.sep);
    if (containsTarget || path.basename(backup).toLowerCase() === '.rollback' ||
        (path.basename(backup).toLowerCase() === 'original' && fs.existsSync(path.join(path.dirname(backup), JOURNAL)))) {
      return { ok: false, error: '请指定更新结果中的单次备份目录 backupDir' };
    }
    if (!path.basename(backup).startsWith('txn-') && !fs.existsSync(path.join(backupDir, JOURNAL))) {
      // 兼容旧备份。旧版没有新增清单，不能推断哪些文件可删。
      const policy = loadUpdatePolicy(targetDir);
      for (const rel of listFilesRecursive(backupDir)) {
        if (isProtectedRelPath(rel) || isPolicySkippedRelPath(rel, policy)) continue;
        const dst = checkedPath(targetDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(checkedPath(backupDir, rel), dst);
        restoredCount++;
      }
      return { ok: true, restoredCount, legacy: true };
    }
    const { version, plan } = readObject(checkedPath(backupDir, JOURNAL));
    if (version !== 1 || !Array.isArray(plan)) throw new Error('无法识别更新日志');
    for (const { rel, before, after, mode } of plan.reverse()) {
      if (rel !== CONFIG && isProtectedRelPath(rel)) throw new Error('非法备份路径');
      const dst = checkedPath(targetDir, rel);
      if (before === after) continue;
      try {
        const current = digest(dst);
        if (current === before) continue; // 尚未应用，或已经恢复。
        if (current !== after) { conflicts.push(rel); continue; }
        if (before === null && rel !== CONFIG) {
          fs.unlinkSync(dst);
        } else {
          const bytes = fs.readFileSync(checkedPath(backupDir, 'original/' + rel));
          if (hash(bytes) !== before) { conflicts.push(rel); continue; }
          replaceFile(dst, bytes, after, mode, sync);
        }
        restoredCount++;
      } catch {
        conflicts.push(rel);
      }
    }
    return { ok: !conflicts.length, restoredCount, conflicts, ...sync };
  } catch (err) {
    return { ok: false, error: '回滚失败：' + (err.code || err.name), restoredCount, conflicts };
  }
}

async function cleanupUpdateDir(tmpDir) {
  try {
    await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  } catch (error) {
    console.warn('[updater] 未清理临时目录', path.basename(tmpDir), error.message);
  }
}

async function applyLocalArchive(zipPath, sha, targetDir, dryRun) {
  let tmpDir;
  try {
    const chk = verifyArchiveChecksum(zipPath, sha);
    if (!chk.ok) return chk;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-oss-update-'));
    extractZip(zipPath, tmpDir);
    return applyExtractedDir({ extractedDir: tmpDir, targetDir, dryRun });
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    if (tmpDir) await cleanupUpdateDir(tmpDir);
  }
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
    ], { stdio: 'pipe' });
  } else {
    execFileSync('unzip', ['-oq', zipPath, '-d', destDir], { stdio: 'pipe' });
  }
}

// 写命令不能把拼错的预演、缺值或重复参数当成默认操作。未传 --target 时仍使用工作目录。
function writeArgumentError(cmd, args) {
  if (!['apply', 'upgrade', 'rollback'].includes(cmd)) return;
  const required = cmd === 'rollback' ? ['--backup'] : cmd === 'apply' ? ['--zip', '--sha256'] : ['--repo'];
  const valid = new Set([...required, '--target']);
  if (cmd === 'upgrade') valid.add('--current');
  if (cmd !== 'rollback') valid.add('--dry-run');
  const seen = new Set();
  for (let i = 1; i < args.length; i++) {
    const key = args[i];
    if (!valid.has(key) || seen.has(key)) return '未知或重复的更新参数，请检查命令及 --dry-run 支持范围';
    seen.add(key);
    if (key !== '--dry-run' && (!args[++i]?.trim() || args[i].startsWith('--'))) return key + ' 缺少值';
  }
  const missing = required.find(key => !seen.has(key));
  if (missing) return '缺少更新参数 ' + missing;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'check';
  const getArg = (name, fallback = '') => {
    const idx = args.indexOf(`--${name}`);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const usageError = writeArgumentError(cmd, args);
  if (usageError) {
    console.log(JSON.stringify({ ok: false, error: usageError }));
    process.exitCode = 1;
  } else if (cmd === 'check') {
    const targetDir = path.resolve(getArg('target', process.cwd()));
    const r = await checkLatestRelease({
      repo: getArg('repo'),
      currentVersion: getArg('current', readCurrentVersion(targetDir)),
    });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === 'upgrade') {
    const targetDir = path.resolve(getArg('target', process.cwd()));
    const r = await upgradeFromRelease({
      repo: getArg('repo'),
      currentVersion: getArg('current', '') || null,
      targetDir,
      dryRun: args.includes('--dry-run'),
    });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === 'verify') {
    const r = verifyArchiveChecksum(getArg('zip'), getArg('sha256'));
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === 'apply') {
    const zipPath = getArg('zip');
    const sha = getArg('sha256');
    const targetDir = path.resolve(getArg('target', process.cwd()));
    const dryRun = args.includes('--dry-run');
    const r = await applyLocalArchive(zipPath, sha, targetDir, dryRun);
    console.log(JSON.stringify(r, null, 2));
    process.exitCode = r.ok ? 0 : 1;
  } else if (cmd === 'rollback') {
    const r = rollbackFromBackup({ backupDir: path.resolve(getArg('backup')), targetDir: path.resolve(getArg('target', process.cwd())) });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else {
    console.log(JSON.stringify({ ok: false, error: `未知命令：${cmd}` }));
    process.exit(1);
  }
}
