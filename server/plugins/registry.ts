// SPDX-License-Identifier: MIT
// Static plugin marketplace registry loader, compatibility checker, and SHA-256 verifier.

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_COMPOSITIONS, type PluginComposition } from './loader.ts';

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
  composition?: PluginComposition[];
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

export function deriveComposition(
  entry: Pick<RegistryPluginEntry, 'composition' | 'permissions'>,
): PluginComposition[] {
  if (Array.isArray(entry.composition) && entry.composition.length > 0) {
    const out: PluginComposition[] = [];
    const seen = new Set<PluginComposition>();
    for (const raw of entry.composition) {
      if ((PLUGIN_COMPOSITIONS as readonly string[]).includes(raw) && !seen.has(raw)) {
        seen.add(raw);
        out.push(raw);
      }
    }
    if (out.length > 0) return out;
  }
  if (Array.isArray(entry.permissions) && entry.permissions.includes('subprocess:cli-sandbox')) {
    return ['cli'];
  }
  return ['native'];
}

export function deriveRiskTier(
  permissions: readonly string[] = [],
  composition: readonly PluginComposition[] = [],
): PluginRiskTier {
  if (permissions.some((p) => p === 'privacy:screen-read' || p === 'subprocess:cli-sandbox' || p.startsWith('desktop:') || p.startsWith('phone:'))) {
    return 'high';
  }
  if (
    permissions.some((p) => p === 'api:register:post' || p === 'legacy:proxy:post')
    || composition.includes('cli')
    || composition.includes('sidecar')
  ) {
    return 'medium';
  }
  return 'low';
}

export function buildCompositionHint(
  composition: readonly PluginComposition[],
  requires?: { gpuVramMb?: number },
): string {
  const hints: string[] = [];
  if (composition.includes('mcp-stdio') || composition.includes('mcp-http')) {
    hints.push('受 MCP 生态桥只读/写闸与熔断管控');
  }
  if (composition.includes('cli')) {
    hints.push('调用本机外部 CLI 子进程');
  }
  if (composition.includes('sidecar')) {
    const vram = typeof requires?.gpuVramMb === 'number' && requires.gpuVramMb > 0
      ? `（建议显存 ≥${Math.round(requires.gpuVramMb / 1024)}GB）`
      : '';
    hints.push(`依赖本地子进程/Python/ONNX 服务${vram}`);
  }
  if (composition.includes('proxy')) {
    hints.push('代理上游外部服务端口');
  }
  if (composition.includes('ui-only') && hints.length === 0) {
    hints.push('纯前端视图壳（复用核心接口）');
  }
  if (hints.length === 0) {
    hints.push('纯 Node/TS 原生插件');
  }
  return hints.join('；');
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
      const compText = Array.isArray(item.composition) ? item.composition.join(' ') : '';
      const hay = `${item.id} ${item.name} ${item.description} ${item.category} ${compText}`.toLowerCase();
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
