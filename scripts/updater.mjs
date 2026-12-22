// TARS-CONNECT-OSS 联网更新器（GitHub Releases 更新包 + manifest.json + SHA-256 校验 + 代码/数据严格分离 + 自动备份/回滚）
//
// 用法：
//   node scripts/updater.mjs check    --repo <owner/repo> [--current 0.2.2]
//   node scripts/updater.mjs upgrade  --repo <owner/repo> [--current 0.2.2] [--target <dir>] [--dry-run]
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

export function isProtectedRelPath(relPath) {
  const norm = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  return PROTECTED_PATHS.some((p) => norm === p || norm.startsWith(p + '/'));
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

export async function checkLatestRelease({ repo, currentVersion = '0.2.0', fetchImpl = fetch } = {}) {
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return { ok: false, error: 'repo 必须是 owner/name 格式' };
  }
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  const res = await fetchImpl(url, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'tars-connect-oss-updater' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return { ok: false, error: `GitHub API HTTP ${res.status}` };
  const release = await res.json();
  const latest = String(release.tag_name || '').replace(/^v/, '');
  const manifestAsset = (release.assets || []).find((a) => a.name === 'manifest.json');
  const zipAsset = (release.assets || []).find((a) => String(a.name || '').endsWith('.zip'));
  const hasUpdate = compareSemver(latest, currentVersion) > 0;
  return {
    ok: true,
    repo,
    currentVersion,
    latestVersion: latest,
    hasUpdate,
    releaseUrl: release.html_url || '',
    manifestUrl: manifestAsset?.browser_download_url || null,
    zipUrl: zipAsset?.browser_download_url || null,
    notes: String(release.body || '').slice(0, 600),
  };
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
export function readCurrentVersion(targetDir = process.cwd(), fallback = '0.2.2') {
  try {
    const pkgPath = path.join(targetDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.version) return String(pkg.version).replace(/^v/, '');
    }
  } catch { /* ignore */ }
  return String(fallback).replace(/^v/, '');
}

/** 按更新包清单（manifest.json）校验并拉取远程更新包，再安全应用 */
export async function upgradeFromRelease({
  repo,
  currentVersion = null,
  targetDir = process.cwd(),
  dryRun = false,
  backupRoot = null,
  fetchImpl = fetch,
  extractImpl = extractZip,
} = {}) {
  const curVer = currentVersion ? String(currentVersion).replace(/^v/, '') : readCurrentVersion(targetDir);
  const info = await checkLatestRelease({ repo, currentVersion: curVer, fetchImpl });
  if (!info.ok) return info;
  if (!info.hasUpdate) {
    return { ok: true, upToDate: true, currentVersion: curVer, latestVersion: info.latestVersion, releaseUrl: info.releaseUrl };
  }
  if (!info.manifestUrl || !info.zipUrl) {
    return {
      ok: false,
      error: '最新 Release 缺少 manifest.json 或 .zip 更新包附件',
      latestVersion: info.latestVersion,
      releaseUrl: info.releaseUrl,
    };
  }
  const mRes = await fetchImpl(info.manifestUrl, {
    headers: { Accept: 'application/json', 'User-Agent': 'tars-connect-oss-updater' },
    signal: AbortSignal.timeout(15000),
  });
  if (!mRes.ok) return { ok: false, error: `下载 manifest.json 失败：HTTP ${mRes.status}` };
  const manifest = await mRes.json();
  if (!manifest?.sha256) return { ok: false, error: 'manifest.json 缺少 sha256 字段' };

  const tmpDir = path.join(os.tmpdir(), `tars-oss-pkg-${Date.now()}`);
  const zipName = path.basename(String(manifest.file || `tars-connect-oss-v${info.latestVersion}.zip`));
  const zipPath = path.join(tmpDir, zipName);
  const extDir = path.join(tmpDir, 'extracted');
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const zRes = await fetchImpl(info.zipUrl, {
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
    return {
      ...applied,
      fromVersion: curVer,
      toVersion: info.latestVersion,
      packageFile: zipName,
      sha256: chk.sha256,
      releaseUrl: info.releaseUrl,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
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

/** 从已解压的目录安全应用更新（纯目录拷贝，便于单测），跳过一切受保护路径并留存回滚备份 */
export function applyExtractedDir({ extractedDir, targetDir, dryRun = false, backupRoot = null } = {}) {
  if (!extractedDir || !fs.existsSync(extractedDir)) return { ok: false, error: 'extractedDir 不存在' };
  if (!targetDir || !fs.existsSync(targetDir)) return { ok: false, error: 'targetDir 不存在' };
  const relFiles = listFilesRecursive(extractedDir);
  const willUpdate = [];
  const skippedProtected = [];
  for (const rel of relFiles) {
    if (isProtectedRelPath(rel)) skippedProtected.push(rel);
    else willUpdate.push(rel);
  }
  if (dryRun) {
    return { ok: true, dryRun: true, updatedCount: willUpdate.length, skippedProtected };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(backupRoot || path.join(targetDir, '.rollback'), stamp);
  fs.mkdirSync(backupDir, { recursive: true });
  for (const rel of willUpdate) {
    const dst = path.join(targetDir, rel);
    const src = path.join(extractedDir, rel);
    if (fs.existsSync(dst)) {
      const bak = path.join(backupDir, rel);
      fs.mkdirSync(path.dirname(bak), { recursive: true });
      fs.copyFileSync(dst, bak);
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  // 幂等补齐配置默认值（不覆盖用户已有值）
  const exCfg = path.join(targetDir, 'qq-bridge', 'config.example.json');
  const curCfg = path.join(targetDir, 'qq-bridge', 'config.json');
  if (fs.existsSync(exCfg) && fs.existsSync(curCfg)) {
    try {
      const defaults = JSON.parse(fs.readFileSync(exCfg, 'utf8'));
      const current = JSON.parse(fs.readFileSync(curCfg, 'utf8'));
      const merged = migrateConfigDefaults(current, defaults);
      fs.writeFileSync(curCfg, JSON.stringify(merged, null, 2) + '\n', 'utf8');
    } catch { /* 保留原配置不破坏 */ }
  }
  return { ok: true, dryRun: false, updatedCount: willUpdate.length, skippedProtected, backupDir };
}

export function rollbackFromBackup({ backupDir, targetDir } = {}) {
  if (!backupDir || !fs.existsSync(backupDir)) return { ok: false, error: 'backupDir 不存在' };
  if (!targetDir || !fs.existsSync(targetDir)) return { ok: false, error: 'targetDir 不存在' };
  const files = listFilesRecursive(backupDir);
  let restored = 0;
  for (const rel of files) {
    if (isProtectedRelPath(rel)) continue;
    const src = path.join(backupDir, rel);
    const dst = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    restored += 1;
  }
  return { ok: true, restoredCount: restored };
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
    ], { stdio: 'pipe' });
  } else {
    execFileSync('unzip', ['-oq', zipPath, '-d', destDir], { stdio: 'pipe' });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'check';
  const getArg = (name, fallback = '') => {
    const idx = args.indexOf(`--${name}`);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  if (cmd === 'check') {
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
    const chk = verifyArchiveChecksum(zipPath, sha);
    if (!chk.ok) {
      console.log(JSON.stringify(chk, null, 2));
      process.exit(1);
    }
    const tmpDir = path.join(os.tmpdir(), `tars-oss-update-${Date.now()}`);
    try {
      extractZip(zipPath, tmpDir);
      const r = applyExtractedDir({ extractedDir: tmpDir, targetDir, dryRun });
      console.log(JSON.stringify(r, null, 2));
      process.exit(r.ok ? 0 : 1);
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  } else if (cmd === 'rollback') {
    const r = rollbackFromBackup({ backupDir: path.resolve(getArg('backup')), targetDir: path.resolve(getArg('target', process.cwd())) });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else {
    console.log(JSON.stringify({ ok: false, error: `未知命令：${cmd}` }));
    process.exit(1);
  }
}
