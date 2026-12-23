// SPDX-License-Identifier: MIT
// Static plugin marketplace registry loader, compatibility checker, and SHA-256 verifier.

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const DEFAULT_REGISTRY_PATH = join(REPO_ROOT, 'registry', 'index.json');

export interface RegistryCategory {
  id: string;
  name: string;
}

export interface RegistryPluginEntry {
  id: string;
  name: string;
  category: string;
  version: string;
  tier: 1 | 2 | 3;
  core: boolean;
  requires: {
    node: string;
    os: string[];
    gpuVramMb: number;
  };
  permissions: string[];
  description: string;
  sha256?: string;
}

export interface RegistryIndex {
  schema: 'tars-registry-v1';
  updatedAt: string;
  categories: RegistryCategory[];
  plugins: RegistryPluginEntry[];
}

export interface CompatibilityReport {
  compatible: boolean;
  reasons: string[];
}

export function loadRegistry(registryPath = DEFAULT_REGISTRY_PATH): RegistryIndex {
  const raw = fs.readFileSync(registryPath, 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(raw) as RegistryIndex;
  if (parsed?.schema !== 'tars-registry-v1' || !Array.isArray(parsed.categories) || !Array.isArray(parsed.plugins)) {
    throw new Error('Invalid registry index format');
  }
  return parsed;
}

export function checkEntryCompatibility(
  entry: RegistryPluginEntry,
  env: { platform?: string; nodeMajor?: number; gpuVramMb?: number } = {},
): CompatibilityReport {
  const platform = env.platform ?? process.platform;
  const nodeMajor = env.nodeMajor ?? Number(process.versions.node.split('.')[0]);
  const gpuVramMb = env.gpuVramMb ?? 0;
  const reasons: string[] = [];

  if (Array.isArray(entry.requires?.os) && entry.requires.os.length > 0 && !entry.requires.os.includes(platform)) {
    reasons.push(`os_unsupported:${platform}`);
  }
  const minNodeMatch = String(entry.requires?.node ?? '').match(/>=\s*(\d+)/);
  if (minNodeMatch && nodeMajor < Number(minNodeMatch[1])) {
    reasons.push(`node_too_old:${nodeMajor}<${minNodeMatch[1]}`);
  }
  if (typeof entry.requires?.gpuVramMb === 'number' && entry.requires.gpuVramMb > 0 && gpuVramMb > 0 && gpuVramMb < entry.requires.gpuVramMb) {
    reasons.push(`vram_low:${gpuVramMb}<${entry.requires.gpuVramMb}`);
  }
  return { compatible: reasons.length === 0, reasons };
}

export function queryRegistry(
  registry: RegistryIndex,
  filter: { category?: string; query?: string } = {},
): RegistryPluginEntry[] {
  const cat = String(filter.category ?? '').trim().toLowerCase();
  const q = String(filter.query ?? '').trim().toLowerCase();
  return registry.plugins.filter((item) => {
    if (cat && cat !== 'all' && item.category.toLowerCase() !== cat) return false;
    if (q) {
      const hay = `${item.id} ${item.name} ${item.description} ${item.category}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function verifyArtifactSha256(bytes: Buffer, expectedHex: string): boolean {
  const expected = String(expectedHex ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) return false;
  return createHash('sha256').update(bytes).digest('hex') === expected;
}
