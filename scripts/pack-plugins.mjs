// SPDX-License-Identifier: MIT
// Per-plugin standalone ZIP packager for TARS-CONNECT-OSS marketplace.
// Outputs release/plugins/<id>-v<ver>.zip and release/plugins/plugins-manifest.json
// with SHA-256 checksums derived strictly from committed HEAD files.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sha256File } from './updater.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const REGISTRY_PATH = path.join(ROOT, 'registry', 'index.json');
const OUT_DIR = path.join(ROOT, 'release', 'plugins');
const CORE_ZIP_ROOT_ALLOWLIST = new Set(['manifest.json', 'index.ts', 'ui.js', 'README.md']);
const CORE_ZIP_ASSET_EXT_ALLOWLIST = new Set(['.png', '.jpg', '.jpeg', '.gif', '.txt', '.css', '.woff2']);

function findCoreZipIncompatibleFiles(relPaths) {
  const bad = [];
  for (const rel of relPaths) {
    if (rel === 'assets' || rel.startsWith('assets/')) {
      const ext = path.extname(rel).toLowerCase();
      if (!CORE_ZIP_ASSET_EXT_ALLOWLIST.has(ext)) bad.push(rel);
      continue;
    }
    if (rel.includes('/') || !CORE_ZIP_ROOT_ALLOWLIST.has(rel)) {
      bad.push(rel);
    }
  }
  return bad;
}

function git(...args) {
  return execFileSync('git', ['--literal-pathspecs', ...args], { cwd: ROOT, encoding: 'utf8' });
}

export function packOfficialPlugins({ outDir = OUT_DIR, registryPath = REGISTRY_PATH } = {}) {
  const commit = git('rev-parse', '--verify', 'HEAD').trim();
  const commitTime = git('show', '-s', '--format=%cI', commit).trim();
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  const trackedFiles = git('ls-tree', '-rz', '--name-only', commit).split('\0').filter(Boolean);

  fs.mkdirSync(outDir, { recursive: true });
  const packages = [];

  for (const entry of registry.plugins || []) {
    const prefix = `plugins/${entry.id}/`;
    const members = trackedFiles.filter((f) => f.startsWith(prefix));
    if (!members.length) continue;

    const manifestFile = `plugins/${entry.id}/manifest.json`;
    if (!members.includes(manifestFile)) continue;

    const manifest = JSON.parse(git('show', `${commit}:${manifestFile}`));
    const version = String(manifest.version || entry.version || '1.0.0');
    const fileName = `${entry.id}-v${version}.zip`;
    const zipPath = path.join(outDir, fileName);

    // Wrap with `--prefix=<id>/` so plugins with both root files and `assets/*.css`
    // (e.g. tts, archive) satisfy importPluginZip's strict single-top-level-dir layout
    // without loosening ZIP_IMPORT_ALLOWLIST. Pin --mtime for reproducible SHA-256 digests.
    git('archive', '--format=zip', `--mtime=${commitTime}`, `--prefix=${entry.id}/`, '--output', zipPath, `${commit}:plugins/${entry.id}`);
    const sha256 = sha256File(zipPath);
    const sizeBytes = fs.statSync(zipPath).size;
    const relPaths = members.map((f) => f.slice(prefix.length));
    const incompatibleFiles = findCoreZipIncompatibleFiles(relPaths);
    const coreZipCompatible = incompatibleFiles.length === 0;
    const distribution = coreZipCompatible ? 'core-zip' : 'full-bundle';
    packages.push({
      id: entry.id,
      name: entry.name,
      category: entry.category,
      version,
      tier: entry.tier,
      core: Boolean(entry.core),
      distribution,
      coreZipCompatible,
      ...(incompatibleFiles.length ? { incompatibleFiles } : {}),
      file: fileName,
      sizeBytes,
      sha256,
      fileCount: members.length,
    });
  }

  const outManifest = {
    schema: 'tars-plugin-packages-v1',
    commit,
    createdAt: new Date().toISOString(),
    count: packages.length,
    packages,
  };
  const manifestOutPath = path.join(outDir, 'plugins-manifest.json');
  fs.writeFileSync(manifestOutPath, JSON.stringify(outManifest, null, 2) + '\n', 'utf8');
  return outManifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const result = packOfficialPlugins();
  console.log(JSON.stringify(result, null, 2));
}
