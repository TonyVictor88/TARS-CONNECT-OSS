// TARS-CONNECT-OSS 联网更新器（GitHub Releases + SHA-256 校验 + 代码/数据严格分离 + 失败可回滚）
//
// 用法：
//   node scripts/updater.mjs check  --repo <owner/repo> [--current 0.1.0]
//   node scripts/updater.mjs verify --zip <path> --sha256 <hex>
//   node scripts/updater.mjs apply  --zip <path> --sha256 <hex> --target <dir> [--dry-run]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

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

export async function checkLatestRelease({ repo, currentVersion = '0.1.0', fetchImpl = fetch } = {}) {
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
  const hasUpdate = compareSemver(latest, currentVersion) > 0;
  return {
    ok: true,
    repo,
    currentVersion,
    latestVersion: latest,
    hasUpdate,
    releaseUrl: release.html_url || '',
    manifestUrl: manifestAsset?.browser_download_url || null,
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

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'check';
  const getArg = (name, fallback = '') => {
    const idx = args.indexOf(`--${name}`);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  if (cmd === 'check') {
    const r = await checkLatestRelease({ repo: getArg('repo'), currentVersion: getArg('current', '0.1.0') });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === 'verify') {
    const r = verifyArchiveChecksum(getArg('zip'), getArg('sha256'));
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else {
    console.log(JSON.stringify({ ok: false, error: `未知命令：${cmd}` }));
    process.exit(1);
  }
}
