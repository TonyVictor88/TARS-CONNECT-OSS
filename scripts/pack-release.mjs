// TARS-CONNECT-OSS 发行打包脚本：
//   --flavor full (默认): 生成 release/tars-connect-oss-v<ver>.zip 与 manifest.json（含 QQ 桥源码与全量插件）
//   --flavor core        : 生成 release/tars-connect-oss-core-v<ver>.zip 与 manifest-core.json（纯网页核心，零 qq-bridge/）
//   --portable           : 额外把 Node 24 可执行文件打进 runtime/node/node.exe（配合 start-app.vbs 零环境依赖双击启动）
//   --node-bin <path>    : 配合 --portable 指定自定义 Node 24 二进制路径（默认取当前 process.execPath）
// 只从本地已提交的 HEAD 构建，运行数据和工作区改动不属于发行物。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readZipEntries } from '../server/plugins/zip.ts';
import { sha256File, PROTECTED_PATHS, isProtectedRelPath } from './updater.mjs';
import crypto from 'node:crypto';

function normalizedBlobHash(buf, relName) {
  const textExt = /\.(?:mjs|cjs|js|ts|json|md|css|html|ps1|bat|yml|yaml|txt)$/i.test(relName);
  const payload = textExt ? Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8') : buf;
  return crypto.createHash('sha256').update(payload).digest('hex');
}

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const vIdx = args.indexOf('--version');
const fIdx = args.indexOf('--flavor');
const flavor = fIdx >= 0 ? String(args[fIdx + 1] || 'full').trim().toLowerCase() : 'full';
if (flavor !== 'full' && flavor !== 'core') {
  throw new Error(`无效发行风味 --flavor ${flavor}（仅支持 full | core）`);
}
const isCore = flavor === 'core';
const isPortable = args.includes('--portable');
const nbIdx = args.indexOf('--node-bin');
const nodeBinPath = isPortable
  ? path.resolve(nbIdx >= 0 && args[nbIdx + 1] ? args[nbIdx + 1] : process.execPath)
  : '';
if (isPortable && (!fs.existsSync(nodeBinPath) || !fs.statSync(nodeBinPath).isFile())) {
  throw new Error(`便携包缺少 Node 可执行文件：${nodeBinPath}`);
}

const git = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], { cwd: ROOT, encoding: 'utf8' });
const realpath = (p) => {
  const resolved = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
if (realpath(git('rev-parse', '--show-toplevel').trim()) !== realpath(ROOT)) {
  throw new Error('请在独立的 TARS Git 仓库中打包');
}
const commit = git('rev-parse', '--verify', 'HEAD').trim();
const pkg = JSON.parse(git('show', commit + ':package.json'));
const version = vIdx >= 0 ? (args[vIdx + 1] || '').replace(/^v/, '') : pkg.version;
if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) throw new Error('发行版本号无效');

const coreRequired = [
  'package.json', 'AGENT-SETUP.md', 'scripts/doctor.mjs', 'scripts/setup.ps1', 'scripts/updater.mjs',
  'server/index.ts', 'user-data/persona/instructions.example.md',
];
const required = isCore
  ? coreRequired
  : [...coreRequired, 'qq-bridge/src/bridge.js', 'qq-bridge/config.example.json', 'qq-bridge/package.json'];

const corePlugins = new Set([
  '_shared', '_template', 'archive', 'chat', 'console', 'contract',
  'entity', 'gate', 'knowledge', 'marketplace', 'monitor', 'overview', 'plugins',
  'settings', 'timeline',
]);
const bundledPlugins = isCore ? corePlugins : new Set([
  '_shared', '_template', 'anywhere', 'archive', 'bridge', 'chat', 'console', 'contract', 'entity', 'gate',
  'guardian', 'handoff', 'knowledge', 'low-power', 'magpie', 'marketplace', 'monitor', 'mood', 'overview',
  'plugins', 'see', 'settings', 'snowluma', 'timeline', 'tts',
  'vivian', 'wd-tagger',
]);
const publicRoots = new Set(['.github', 'assets', 'bin', 'docs', 'eval', 'registry', 'scripts', 'server', 'tests', 'ui']);
const publicFiles = new Set([
  ...required, '.gitignore', 'CHANGELOG.md', 'CONTRIBUTING.md', 'LICENSE', 'README.md', 'README_EN.md', 'start.bat', 'start-app.vbs', 'stop.bat',
  'tools/verify/plugin-rules.json',
  ...(isCore ? [] : ['qq-bridge/scripts/patch-snowluma-sdk.mjs']),
]);
function publishable(name) {
  if (isCore && (name.startsWith('qq-bridge/') || name === 'qq-bridge')) return false;
  if (publicFiles.has(name)) return true;
  const parts = name.split('/');
  if (parts[0] === 'server' && parts[1] === 'runtime' && /\.(?:ts|mjs|js|json)$/i.test(name)) {
    return true;
  }
  if (!isCore && parts[0] === 'plugins' && parts[1] === 'snowluma' && parts.length === 3 && /^(?:index\.ts|manifest\.json|ui\.js)$/i.test(parts[2])) {
    return true;
  }
  if (parts.some(p => /^(?:__pycache__|\.git|\.rollback|\.env(?:\..*)?|node_modules|state|logs|archives|runtime|user-data|persona|config\.json|dsh|snowluma|release|tools)$/i.test(p))) return false;
  if (/\.(?:py[co]|key|pem|token|credentials.*|bak.*|log|tmp|gguf|onnx|safetensors|bin)$/i.test(name)) return false;
  return publicRoots.has(parts[0])
    || (parts[0] === 'plugins' && bundledPlugins.has(parts[1]))
    || (!isCore && name.startsWith('qq-bridge/src/'));
}

const members = [];
for (const record of git('ls-tree', '-rz', commit).split('\0')) {
  if (!record) continue;
  const name = record.slice(record.indexOf('\t') + 1);
  if (!publishable(name)) continue;
  if (!/^100(?:644|755) blob /.test(record)) throw new Error('不支持链接或子模块：' + name);
  members.push(name);
}
for (const name of required) if (!members.includes(name)) throw new Error('提交缺少发行必需文件：' + name);
if (isCore && members.some((m) => m.startsWith('qq-bridge/'))) {
  throw new Error('core 发行包不允许包含 qq-bridge/ 文件');
}

const variant = isCore
  ? (isPortable ? 'core-portable' : 'core')
  : (isPortable ? 'full-portable' : 'full');
const officialFiles = {};
for (const rel of members) {
  if (isProtectedRelPath(rel)) continue;
  const blob = execFileSync('git', ['--literal-pathspecs', 'show', `${commit}:${rel}`], {
    cwd: ROOT,
    maxBuffer: 64 * 1024 * 1024,
  });
  officialFiles[rel] = normalizedBlobHash(blob, rel);
}
const officialHashesPayload = JSON.stringify({
  schema: 'tars-official-hashes-v1',
  version,
  variant,
  commit,
  files: officialFiles,
}, null, 2) + '\n';

const relDir = path.join(ROOT, 'release');
fs.mkdirSync(relDir, { recursive: true });
const fileName = isCore
  ? `tars-connect-oss-core${isPortable ? '-portable' : ''}-v${version}.zip`
  : `tars-connect-oss${isPortable ? '-portable' : ''}-v${version}.zip`;
const manifestFileName = isCore
  ? `manifest-core${isPortable ? '-portable' : ''}.json`
  : `manifest${isPortable ? '-portable' : ''}.json`;
const zipPath = path.join(relDir, fileName);
const staging = fs.mkdtempSync(path.join(relDir, 'pack-'));
try {
  const tmp = path.join(staging, fileName);
  git('archive', '--format=zip', '--output=' + tmp, commit, '--', ...members);
  const hashFile = path.join(staging, 'official-hashes.json');
  fs.writeFileSync(hashFile, officialHashesPayload, 'utf8');
  const commitIso = git('show', '-s', '--format=%cI', commit).trim();
  const q = (s) => s.replace(/'/g, "''");
  const psLines = [
    'Add-Type -AssemblyName System.IO.Compression',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `$stamp = [System.DateTimeOffset]::Parse('${q(commitIso)}')`,
    `$zip = [System.IO.Compression.ZipFile]::Open('${q(tmp)}', [System.IO.Compression.ZipArchiveMode]::Update)`,
    'try {',
    "  $oldHash = $zip.GetEntry('official-hashes.json'); if ($oldHash) { $oldHash.Delete() }",
    "  $hEntry = [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, '" + q(hashFile) + "', 'official-hashes.json', [System.IO.Compression.CompressionLevel]::Optimal)",
    '  $hEntry.LastWriteTime = $stamp',
  ];
  if (isPortable) {
    const nodeEntry = `runtime/node/${path.basename(nodeBinPath)}`;
    psLines.push(
      `  $oldNode = $zip.GetEntry('${q(nodeEntry)}'); if ($oldNode) { $oldNode.Delete() }`,
      `  $nEntry = [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, '${q(nodeBinPath)}', '${q(nodeEntry)}', [System.IO.Compression.CompressionLevel]::Optimal)`,
      '  $nEntry.LastWriteTime = $stamp',
    );
  }
  psLines.push('} finally { $zip.Dispose() }');
  execFileSync('powershell', ['-NoProfile', '-Command', psLines.join('; ')], { stdio: 'inherit' });
  if (!isPortable) {
    const entries = readZipEntries(fs.readFileSync(tmp), {
      maxEntries: 16000, maxBytes: 128 * 1024 * 1024, maxUnzipped: 256 * 1024 * 1024,
    });
    const expected = new Set([...members, 'official-hashes.json']);
    for (const entry of entries) {
      if (!entry.isDirectory && !expected.delete(entry.name)) throw new Error('未批准的发行成员：' + entry.name);
    }
    if (expected.size) throw new Error('缺少发行成员：' + [...expected].join(', '));
  }
  fs.renameSync(tmp, zipPath);
} finally {
  await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 2 });
}

const sha256 = sha256File(zipPath);
const sizeBytes = fs.statSync(zipPath).size;
const manifest = {
  schema: 'tars-oss-manifest-v1',
  flavor,
  variant,
  ...(isPortable ? { portable: true, bundledNode: path.basename(nodeBinPath), nodeVersion: process.version } : {}),
  version,
  commit,
  channel: 'stable',
  file: fileName,
  sizeBytes,
  sha256,
  officialBaselineFile: 'official-hashes.json',
  createdAt: new Date().toISOString(),
  protectedPaths: [...PROTECTED_PATHS],
};
fs.writeFileSync(path.join(relDir, manifestFileName), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log(JSON.stringify(manifest, null, 2));
