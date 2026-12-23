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
import { sha256File, PROTECTED_PATHS } from './updater.mjs';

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
  'marketplace', 'monitor', 'overview', 'plugins', 'safety-supervisor',
  'settings', 'timeline',
]);
const bundledPlugins = isCore ? corePlugins : new Set([
  '_shared', '_template', 'anywhere', 'archive', 'bridge', 'chat', 'console', 'contract', 'gate',
  'guardian', 'handoff', 'low-power', 'marketplace', 'monitor', 'mood', 'overview',
  'plugins', 'safety-supervisor', 'see', 'settings', 'snowluma', 'timeline', 'tts',
  'vivian', 'wd-tagger',
]);
const publicRoots = new Set(['.github', 'assets', 'bin', 'docs', 'registry', 'scripts', 'server', 'tests', 'ui']);
const publicFiles = new Set([
  ...required, '.gitignore', 'CHANGELOG.md', 'LICENSE', 'README.md', 'start.bat', 'start-app.vbs', 'stop.bat',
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
  if (isPortable) {
    const extDir = path.join(staging, 'ext');
    fs.mkdirSync(extDir, { recursive: true });
    execFileSync('powershell', [
      '-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${tmp.replace(/'/g, "''")}' -DestinationPath '${extDir.replace(/'/g, "''")}' -Force`,
    ], { stdio: 'inherit' });
    const nodeDstDir = path.join(extDir, 'runtime', 'node');
    fs.mkdirSync(nodeDstDir, { recursive: true });
    fs.copyFileSync(nodeBinPath, path.join(nodeDstDir, path.basename(nodeBinPath)));
    fs.unlinkSync(tmp);
    execFileSync('powershell', [
      '-NoProfile', '-Command',
      `Compress-Archive -LiteralPath (Get-ChildItem -LiteralPath '${extDir.replace(/'/g, "''")}' | ForEach-Object { $_.FullName }) -DestinationPath '${tmp.replace(/'/g, "''")}' -Force`,
    ], { stdio: 'inherit' });
  } else {
    const entries = readZipEntries(fs.readFileSync(tmp), {
      maxEntries: 16000, maxBytes: 128 * 1024 * 1024, maxUnzipped: 256 * 1024 * 1024,
    });
    const expected = new Set(members);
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
  ...(isPortable ? { portable: true, bundledNode: path.basename(nodeBinPath), nodeVersion: process.version } : {}),
  version,
  commit,
  channel: 'stable',
  file: fileName,
  sizeBytes,
  sha256,
  createdAt: new Date().toISOString(),
  protectedPaths: [...PROTECTED_PATHS],
};
fs.writeFileSync(path.join(relDir, manifestFileName), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log(JSON.stringify(manifest, null, 2));
