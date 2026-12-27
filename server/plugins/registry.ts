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

export type PluginInstallMode = 'direct' | 'bundled' | 'protected';
export type PluginRiskTier = 'low' | 'medium' | 'high';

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
  installMode?: PluginInstallMode;
  riskTier?: PluginRiskTier;
  sha256?: string;
  /** Community / external GitHub repository (`owner/repo`) hosting the plugin Release ZIP. */
  repo?: string;
  /** Optional direct HTTPS GitHub Release `.zip` URL (allowlisted GitHub hosts only). */
  downloadUrl?: string;
  /** Optional Release asset filename when a repo publishes multiple ZIPs. */
  assetName?: string;
  author?: string;
  license?: string;
}

const PROTECTED_REGISTRY_IDS = new Set(['plugins', 'contract']);
const BUNDLED_REGISTRY_IDS = new Set(['runtime-gemini-cli', 'vivian', 'see', 'wd-tagger']);

export function deriveInstallMode(entry: Pick<RegistryPluginEntry, 'id' | 'installMode'>): PluginInstallMode {
  if (entry.installMode === 'direct' || entry.installMode === 'bundled' || entry.installMode === 'protected') {
    return entry.installMode;
  }
  if (PROTECTED_REGISTRY_IDS.has(entry.id)) return 'protected';
  if (BUNDLED_REGISTRY_IDS.has(entry.id)) return 'bundled';
  return 'direct';
}

export function deriveRiskTier(permissions: readonly string[] = []): PluginRiskTier {
  if (permissions.some((p) => p === 'privacy:screen-read' || p === 'subprocess:cli-sandbox' || p.startsWith('desktop:') || p.startsWith('phone:'))) {
    return 'high';
  }
  if (permissions.some((p) => p === 'api:register:post' || p === 'legacy:proxy:post')) {
    return 'medium';
  }
  return 'low';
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
