#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const REQUIRED_MODEL_FILES = ['model.onnx', 'model.onnx_data', 'tokenizer.json'];

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--src' && argv[i + 1]) args.src = argv[++i];
    if (argv[i] === '--dest' && argv[i + 1]) args.dest = argv[++i];
    if (argv[i] === '--verify-only') args.verifyOnly = true;
  }
  return args;
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

export function verifyVendorAssets(destRoot) {
  const modelDir = path.join(destRoot, 'models', 'bge-small-zh-v1.5');
  const ortNode = path.join(destRoot, 'node_modules', 'onnxruntime-node');
  const ortCommon = path.join(destRoot, 'node_modules', 'onnxruntime-common');
  const missing = [];
  for (const f of REQUIRED_MODEL_FILES) {
    if (!fs.existsSync(path.join(modelDir, f))) missing.push(`models/bge-small-zh-v1.5/${f}`);
  }
  if (!fs.existsSync(ortNode)) missing.push('node_modules/onnxruntime-node');
  if (!fs.existsSync(ortCommon)) missing.push('node_modules/onnxruntime-common');
  return { ok: missing.length === 0, missing, modelDir, ortRoot: path.join(destRoot, 'node_modules') };
}

function main() {
  const { src, dest, verifyOnly } = parseArgs(process.argv);
  const destRoot = path.resolve(dest || path.join(process.cwd(), 'server', 'vendor', 'meow-memory'));
  if (!verifyOnly) {
    const srcRoot = src || process.env.MEOW_MIGRATE_SRC;
    if (!srcRoot || !fs.existsSync(srcRoot)) {
      console.error('[vendor-meow-memory] 请通过 --src 或 MEOW_MIGRATE_SRC 指定待迁移源目录');
      process.exit(1);
    }
    copyDirRecursive(path.join(srcRoot, 'models', 'bge-small-zh-v1.5'), path.join(destRoot, 'models', 'bge-small-zh-v1.5'));
    copyDirRecursive(path.join(srcRoot, 'node_modules', 'onnxruntime-node'), path.join(destRoot, 'node_modules', 'onnxruntime-node'));
    copyDirRecursive(path.join(srcRoot, 'node_modules', 'onnxruntime-common'), path.join(destRoot, 'node_modules', 'onnxruntime-common'));
  }
  const report = verifyVendorAssets(destRoot);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(2);
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}`) main();
