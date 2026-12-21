// TARS-CONNECT-OSS 发行打包脚本：生成 release/tars-connect-oss-v<ver>.zip 与 manifest.json
// 用法：node scripts/pack-release.mjs [--version 0.2.0]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sha256File, PROTECTED_PATHS } from './updater.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const vIdx = args.indexOf('--version');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = (vIdx >= 0 && args[vIdx + 1]) ? String(args[vIdx + 1]).replace(/^v/, '') : String(pkg.version || '0.2.0');

const relDir = path.join(ROOT, 'release');
fs.mkdirSync(relDir, { recursive: true });
const fileName = `tars-connect-oss-v${version}.zip`;
const zipPath = path.join(relDir, fileName);
if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

const exclude = new Set(['release', '.git', 'node_modules', '.rollback', 'logs', 'state', 'qq-bridge/state', 'qq-bridge/config.json']);
const items = fs.readdirSync(ROOT)
  .filter((name) => !exclude.has(name))
  .map((name) => path.join(ROOT, name));

execFileSync('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-Command',
  `$items = @(${items.map((p) => `'${p.replace(/'/g, "''")}'`).join(',')}); Compress-Archive -Path $items -DestinationPath '${zipPath.replace(/'/g, "''")}' -CompressionLevel Optimal`,
], { stdio: 'inherit' });

const sha256 = sha256File(zipPath);
const sizeBytes = fs.statSync(zipPath).size;
const manifest = {
  schema: 'tars-oss-manifest-v1',
  version,
  channel: 'stable',
  file: fileName,
  sizeBytes,
  sha256,
  createdAt: new Date().toISOString(),
  protectedPaths: [...PROTECTED_PATHS],
};
fs.writeFileSync(path.join(relDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log(JSON.stringify(manifest, null, 2));
