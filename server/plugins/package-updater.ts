// SPDX-License-Identifier: MIT
// Controlled plugin ZIP updater backed by official `plugins-manifest.json` + exact size & SHA-256 verification.
// Never runs bare `git pull` or `pip install -U`; refuses overwriting `protected` or `external_managed` plugins.

import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { IMPORT_ADMIN_PLUGIN_ID, ZIP_IMPORT_MAX_BYTES } from '../config.ts';
import { loadPlugins, type PluginRecord, type PluginUpdatePolicy } from './loader.ts';
import { loadRegistry } from './registry.ts';
import { importPluginZip, isProtectedPlugin, type FeatureGetter } from './runtime.ts';
import { handleWrite } from './write-gate.ts';

export const DEFAULT_PLUGIN_RELEASE_REPO = 'TonyVictor88/TARS-CONNECT-OSS';
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export interface OfficialPluginPackage {
  id: string;
  name: string;
  version: string;
  file: string;
  sizeBytes: number;
  sha256: string;
}

export interface OfficialPluginsManifest {
  schema: 'tars-plugin-packages-v1';
  version?: string;
  packages: OfficialPluginPackage[];
}

export interface PluginUpdatePlanItem {
  id: string;
  name: string;
  installedVersion: string | null;
  latestVersion: string;
  file: string;
  sizeBytes: number;
  sha256: string;
  updatePolicy: PluginUpdatePolicy;
  protected: boolean;
  updateAvailable: boolean;
  canApply: boolean;
  blockedReason: string | null;
}

export function comparePluginSemver(a: string, b: string): number {
  const parse = (v: string) =>
    String(v || '0')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => {
        const num = Number(n);
        return Number.isFinite(num) ? num : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da < db) return -1;
    if (da > db) return 1;
  }
  return 0;
}

const GITHUB_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type ParsedGithubPluginSource =
  | { kind: 'repo'; repo: string; tag?: string; assetName?: string }
  | { kind: 'zip_url'; url: string; repo?: string; assetName?: string };

/**
 * Pure parser for community GitHub plugin sources.
 * Accepts:
 *   - `owner/repo`
 *   - `https://github.com/owner/repo` (with optional `.git`, `/releases`, `/releases/tag/<tag>`)
 *   - Direct HTTPS GitHub Release `.zip` URLs (allowlisted GitHub hosts only, no credentials)
 */
export function parseGithubPluginSource(raw: string): ParsedGithubPluginSource | null {
  const s = String(raw || '').trim();
  if (!s || s.length > 512) return null;

  if (GITHUB_SLUG_RE.test(s) && !s.includes('..')) {
    return { kind: 'repo', repo: s };
  }

  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (!ALLOWED_DOWNLOAD_HOSTS.has(host)) return null;

  const segments = u.pathname.split('/').filter(Boolean);
  if (host === 'release-assets.githubusercontent.com' || host === 'objects.githubusercontent.com') {
    if (!u.pathname.toLowerCase().endsWith('.zip')) return null;
    const assetName = segments[segments.length - 1];
    return { kind: 'zip_url', url: u.toString(), assetName };
  }

  if (host === 'github.com' && segments.length >= 2) {
    const owner = segments[0];
    const repoName = segments[1].replace(/\.git$/i, '');
    const slug = `${owner}/${repoName}`;
    if (!GITHUB_SLUG_RE.test(slug) || slug.includes('..')) return null;

    // Direct release download ZIP: /owner/repo/releases/download/<tag>/<file>.zip
    // or /owner/repo/releases/latest/download/<file>.zip
    if (segments[2] === 'releases' && u.pathname.toLowerCase().endsWith('.zip')) {
      const assetName = decodeURIComponent(segments[segments.length - 1] || '');
      return { kind: 'zip_url', url: u.toString(), repo: slug, assetName };
    }

    // Specific release tag page: /owner/repo/releases/tag/<tag>
    if (segments[2] === 'releases' && segments[3] === 'tag' && segments[4]) {
      return { kind: 'repo', repo: slug, tag: decodeURIComponent(segments[4]) };
    }

    return { kind: 'repo', repo: slug };
  }

  return null;
}

export function validateReleaseDownloadUrl(raw: string, allowedHosts: ReadonlySet<string> = ALLOWED_DOWNLOAD_HOSTS): string | null {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    if (!allowedHosts.has(u.hostname.toLowerCase())) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function verifyPackageBytes(bytes: Buffer, pkg: Pick<OfficialPluginPackage, 'sizeBytes' | 'sha256'>): { ok: boolean; error?: string; actualSha256: string } {
  const expectedSha = String(pkg.sha256 || '').trim().toLowerCase();
  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
    return { ok: false, error: 'invalid_expected_sha256', actualSha256 };
  }
  if (!Number.isInteger(pkg.sizeBytes) || pkg.sizeBytes <= 0 || bytes.length !== pkg.sizeBytes) {
    return { ok: false, error: 'size_mismatch', actualSha256 };
  }
  if (bytes.length > ZIP_IMPORT_MAX_BYTES) {
    return { ok: false, error: 'too_large', actualSha256 };
  }
  if (actualSha256 !== expectedSha) {
    return { ok: false, error: 'sha256_mismatch', actualSha256 };
  }
  return { ok: true, actualSha256 };
}

export function parseOfficialPluginsManifest(raw: unknown): OfficialPluginsManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_plugins_manifest');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== 'tars-plugin-packages-v1' || !Array.isArray(obj.packages)) {
    throw new Error('invalid_plugins_manifest_schema');
  }
  const packages: OfficialPluginPackage[] = [];
  for (const item of obj.packages) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const p = item as Record<string, unknown>;
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    const file = typeof p.file === 'string' ? p.file.trim() : '';
    const version = typeof p.version === 'string' ? p.version.trim() : '';
    const sha256 = typeof p.sha256 === 'string' ? p.sha256.trim().toLowerCase() : '';
    const sizeBytes = Number(p.sizeBytes);
    if (!id || !file || file.includes('/') || file.includes('\\') || file.includes('..') || !file.endsWith('.zip')) continue;
    if (!version || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(sizeBytes) || sizeBytes <= 0) continue;
    packages.push({
      id,
      name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : id,
      version,
      file,
      sizeBytes,
      sha256,
    });
  }
  return {
    schema: 'tars-plugin-packages-v1',
    version: typeof obj.version === 'string' ? obj.version : undefined,
    packages,
  };
}

/** Pure planner: evaluates which packages from `plugins-manifest.json` can be safely updated via verified ZIP. */
export function planPluginUpdates(
  manifest: OfficialPluginsManifest,
  installed: ReadonlyArray<Pick<PluginRecord, 'id' | 'version' | 'protected' | 'updatePolicy'>>,
): PluginUpdatePlanItem[] {
  const byId = new Map(installed.map((p) => [p.id, p]));
  return manifest.packages.map((pkg) => {
    const local = byId.get(pkg.id);
    const installedVersion = local ? String(local.version || '0.0.0') : null;
    const updatePolicy: PluginUpdatePolicy = local?.updatePolicy ?? 'manual';
    const isProt = isProtectedPlugin(pkg.id, Boolean(local?.protected));
    const updateAvailable = installedVersion === null || comparePluginSemver(installedVersion, pkg.version) < 0;

    let blockedReason: string | null = null;
    if (isProt) {
      blockedReason = 'protected_plugin';
    } else if (updatePolicy === 'external_managed') {
      blockedReason = 'external_managed_runtime';
    } else if (local && updatePolicy === 'manual') {
      blockedReason = 'manual_policy_requires_review';
    }
    return {
      id: pkg.id,
      name: pkg.name,
      installedVersion,
      latestVersion: pkg.version,
      file: pkg.file,
      sizeBytes: pkg.sizeBytes,
      sha256: pkg.sha256,
      updatePolicy,
      protected: isProt,
      updateAvailable,
      canApply: blockedReason === null,
      blockedReason,
    };
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-cache',
  });
  res.end(payload);
}

type ReleaseAsset = { name?: string; browser_download_url?: string };
type ReleasePayload = { tag_name?: string; html_url?: string; assets?: ReleaseAsset[] };

export interface PluginUpdaterDeps {
  repo?: string;
  fetchImpl?: typeof fetch;
  loadInstalled?: () => PluginRecord[];
  importZip?: typeof importPluginZip;
}

export function createPluginUpdaterHandlers(deps: PluginUpdaterDeps = {}) {
  const repo = deps.repo ?? DEFAULT_PLUGIN_RELEASE_REPO;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const loadInstalled = deps.loadInstalled ?? (() => loadPlugins().items);
  const importZip = deps.importZip ?? importPluginZip;

  async function fetchLatestReleaseAndManifest() {
    const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
    const rResp = await fetchImpl(apiUrl, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'tars-connect-plugin-updater' },
      signal: AbortSignal.timeout(10_000),
    });
    if (rResp.ok) {
      const release = (await rResp.json()) as ReleasePayload;
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const manifestAsset = assets.find((a) => a.name === 'plugins-manifest.json');
      const manifestUrl = manifestAsset?.browser_download_url
        ? validateReleaseDownloadUrl(manifestAsset.browser_download_url)
        : null;
      if (!manifestUrl) throw new Error('plugins_manifest_missing');
      const mResp = await fetchImpl(manifestUrl, { signal: AbortSignal.timeout(10_000) });
      if (!mResp.ok) throw new Error(`manifest_fetch_http_${mResp.status}`);
      const manifest = parseOfficialPluginsManifest(await mResp.json());
      return { release, assets, manifest };
    }
    // Fallback for unauthenticated GitHub REST API rate limits (403/429): use direct release redirect URL.
    if (rResp.status === 403 || rResp.status === 429) {
      const directManifestUrl = `https://github.com/${repo}/releases/latest/download/plugins-manifest.json`;
      const mResp = await fetchImpl(directManifestUrl, {
        redirect: 'follow',
        headers: { 'User-Agent': 'tars-connect-plugin-updater' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!mResp.ok) throw new Error(`release_fetch_http_${rResp.status}`);
      const manifest = parseOfficialPluginsManifest(await mResp.json());
      const tagMatch = /\/releases\/download\/([^/]+)\//i.exec(mResp.url || '');
      const tag = tagMatch ? decodeURIComponent(tagMatch[1]) : (manifest.version ? `v${manifest.version}` : null);
      const release: ReleasePayload = {
        tag_name: tag ?? undefined,
        html_url: tag
          ? `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`
          : `https://github.com/${repo}/releases/latest`,
        assets: manifest.packages.map((p) => ({
          name: p.file,
          browser_download_url: tag
            ? `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(p.file)}`
            : `https://github.com/${repo}/releases/latest/download/${encodeURIComponent(p.file)}`,
        })),
      };
      return { release, assets: release.assets ?? [], manifest };
    }
    throw new Error(`release_fetch_http_${rResp.status}`);
  }

  async function handleCheck(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    try {
      const { release, manifest } = await fetchLatestReleaseAndManifest();
      const plan = planPluginUpdates(manifest, loadInstalled());
      const updatesAvailable = plan.filter((p) => p.updateAvailable);
      sendJson(res, 200, {
        ok: true,
        repo,
        releaseTag: release.tag_name ?? null,
        releaseUrl: release.html_url ?? null,
        totalPackages: plan.length,
        updatesAvailableCount: updatesAvailable.length,
        items: plan,
      });
    } catch (err) {
      sendJson(res, 502, {
        ok: false,
        error: 'update_check_failed',
        detail: String((err as Error)?.message ?? err),
      });
    }
  }

  async function handleApply(req: IncomingMessage, res: ServerResponse, features: FeatureGetter): Promise<void> {
    await handleWrite(req, res, {
      pluginId: IMPORT_ADMIN_PLUGIN_ID,
      tokenFamily: 'import',
      actionFrom: 'pathTail',
      allowedActions: ['apply'],
      handler: async ({ body }) => {
        const pluginId = typeof body.pluginId === 'string' ? body.pluginId.trim() : '';
        if (!pluginId) {
          sendJson(res, 400, { ok: false, error: 'missing_plugin_id' });
          return;
        }
        const allowManualReview = body.confirmVerifiedZip === true;
        try {
          const { release, assets, manifest } = await fetchLatestReleaseAndManifest();
          const pkg = manifest.packages.find((p) => p.id === pluginId);
          if (!pkg) {
            sendJson(res, 404, { ok: false, error: 'package_not_found', pluginId });
            return;
          }
          const [planItem] = planPluginUpdates({ ...manifest, packages: [pkg] }, loadInstalled());
          if (planItem.protected) {
            sendJson(res, 403, { ok: false, error: 'protected_plugin', pluginId });
            return;
          }
          if (planItem.updatePolicy === 'external_managed') {
            sendJson(res, 403, { ok: false, error: 'external_managed_runtime', pluginId });
            return;
          }
          if (!planItem.canApply && !allowManualReview) {
            sendJson(res, 409, { ok: false, error: planItem.blockedReason || 'update_blocked', pluginId });
            return;
          }
          const asset = assets.find((a) => a.name === pkg.file);
          const zipUrl = asset?.browser_download_url ? validateReleaseDownloadUrl(asset.browser_download_url) : null;
          if (!zipUrl) {
            sendJson(res, 404, { ok: false, error: 'package_asset_missing', pluginId, file: pkg.file });
            return;
          }
          const zResp = await fetchImpl(zipUrl, { signal: AbortSignal.timeout(30_000) });
          if (!zResp.ok) {
            sendJson(res, 502, { ok: false, error: `download_http_${zResp.status}`, pluginId });
            return;
          }
          const bytes = Buffer.from(await zResp.arrayBuffer());
          const verified = verifyPackageBytes(bytes, pkg);
          if (!verified.ok) {
            sendJson(res, 422, { ok: false, error: verified.error, pluginId, sha256: verified.actualSha256 });
            return;
          }
          const outcome = await importZip(bytes, features, { force: planItem.installedVersion !== null });
          if (!outcome.ok) {
            sendJson(res, outcome.status, { ok: false, error: outcome.error, pluginId, ...(outcome.detail ?? {}) });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            pluginId: outcome.id,
            releaseTag: release.tag_name ?? null,
            version: pkg.version,
            sha256: verified.actualSha256,
            registered: outcome.registered,
            warnings: outcome.warnings,
          });
        } catch (err) {
          sendJson(res, 502, {
            ok: false,
            error: 'update_apply_failed',
            detail: String((err as Error)?.message ?? err),
          });
        }
      },
    });
  }

  async function handleInstallFromGithub(req: IncomingMessage, res: ServerResponse, features: FeatureGetter): Promise<void> {
    await handleWrite(req, res, {
      pluginId: IMPORT_ADMIN_PLUGIN_ID,
      tokenFamily: 'import',
      actionFrom: 'pathTail',
      allowedActions: ['install-github', 'import'],
      handler: async ({ body }) => {
        let sourceRaw = typeof body.source === 'string' ? body.source.trim() : '';
        let expectedSha = typeof body.sha256 === 'string' ? body.sha256.trim().toLowerCase() : '';
        let wantedAsset = typeof body.assetName === 'string' ? body.assetName.trim() : '';
        const wantedPluginId = typeof body.pluginId === 'string' ? body.pluginId.trim() : '';
        const force = body.force === true;

        // If a registry pluginId is supplied without an explicit source, resolve from registry/index.json.
        if (!sourceRaw && wantedPluginId) {
          try {
            const reg = loadRegistry();
            const entry = reg.plugins.find((p) => p.id === wantedPluginId);
            if (!entry) {
              sendJson(res, 404, { ok: false, error: 'registry_plugin_not_found', pluginId: wantedPluginId });
              return;
            }
            sourceRaw = entry.downloadUrl || entry.repo || '';
            if (!expectedSha && entry.sha256) expectedSha = entry.sha256.trim().toLowerCase();
            if (!wantedAsset && entry.assetName) wantedAsset = entry.assetName.trim();
          } catch (err) {
            sendJson(res, 500, { ok: false, error: 'registry_load_failed', detail: String((err as Error)?.message ?? err) });
            return;
          }
        }

        if (expectedSha && !/^[0-9a-f]{64}$/.test(expectedSha)) {
          sendJson(res, 400, { ok: false, error: 'invalid_sha256' });
          return;
        }

        const parsed = parseGithubPluginSource(sourceRaw);
        if (!parsed) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_github_source',
            detail: '仅支持 owner/repo、https://github.com/owner/repo 或 GitHub Release .zip 链接',
          });
          return;
        }

        try {
          let zipUrl: string | null = null;
          let releaseTag: string | null = null;
          let resolvedRepo: string | null = parsed.repo ?? null;
          let resolvedAssetName: string | null = parsed.assetName ?? null;
          let manifestExpectedSize: number | null = null;

          if (parsed.kind === 'zip_url') {
            zipUrl = validateReleaseDownloadUrl(parsed.url);
          } else {
            const apiUrl = parsed.tag
              ? `https://api.github.com/repos/${parsed.repo}/releases/tags/${encodeURIComponent(parsed.tag)}`
              : `https://api.github.com/repos/${parsed.repo}/releases/latest`;
            const rResp = await fetchImpl(apiUrl, {
              headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'tars-connect-plugin-installer' },
              signal: AbortSignal.timeout(10_000),
            });
            if (!rResp.ok) {
              sendJson(res, 502, {
                ok: false,
                error: `github_release_http_${rResp.status}`,
                repo: parsed.repo,
              });
              return;
            }
            const release = (await rResp.json()) as ReleasePayload;
            releaseTag = release.tag_name ?? null;
            const assets = Array.isArray(release.assets) ? release.assets : [];

            // Prefer official/community plugins-manifest.json if attached to the release for exact SHA-256 verification.
            const manifestAsset = assets.find((a) => a.name === 'plugins-manifest.json');
            if (manifestAsset?.browser_download_url) {
              const mUrl = validateReleaseDownloadUrl(manifestAsset.browser_download_url);
              if (mUrl) {
                const mResp = await fetchImpl(mUrl, { signal: AbortSignal.timeout(10_000) });
                if (mResp.ok) {
                  try {
                    const manifest = parseOfficialPluginsManifest(await mResp.json());
                    const pkg = wantedPluginId
                      ? manifest.packages.find((p) => p.id === wantedPluginId)
                      : (wantedAsset
                          ? manifest.packages.find((p) => p.file === wantedAsset)
                          : (manifest.packages.length === 1 ? manifest.packages[0] : undefined));
                    if (pkg) {
                      const a = assets.find((x) => x.name === pkg.file);
                      zipUrl = a?.browser_download_url ? validateReleaseDownloadUrl(a.browser_download_url) : null;
                      resolvedAssetName = pkg.file;
                      if (!expectedSha) expectedSha = pkg.sha256;
                      manifestExpectedSize = pkg.sizeBytes;
                    }
                  } catch {
                    /* ignore non-matching manifest and fall back to release zip asset discovery */
                  }
                }
              }
            }

            if (!zipUrl) {
              const zipAssets = assets.filter((a) => typeof a.name === 'string' && a.name.toLowerCase().endsWith('.zip'));
              let chosen: ReleaseAsset | undefined;
              if (wantedAsset) {
                chosen = zipAssets.find((a) => a.name === wantedAsset);
              } else if (zipAssets.length === 1) {
                chosen = zipAssets[0];
              } else if (wantedPluginId) {
                const low = wantedPluginId.toLowerCase();
                chosen = zipAssets.find((a) => String(a.name || '').toLowerCase().includes(low));
              } else {
                const repoLeaf = parsed.repo.split('/')[1]?.toLowerCase() || '';
                chosen = zipAssets.find((a) => String(a.name || '').toLowerCase().includes(repoLeaf)) ?? zipAssets[0];
              }
              if (!chosen?.browser_download_url) {
                sendJson(res, 404, {
                  ok: false,
                  error: 'release_zip_not_found',
                  repo: parsed.repo,
                  releaseTag,
                  availableAssets: zipAssets.map((a) => a.name),
                });
                return;
              }
              zipUrl = validateReleaseDownloadUrl(chosen.browser_download_url);
              resolvedAssetName = chosen.name ?? null;
            }
          }

          if (!zipUrl) {
            sendJson(res, 400, { ok: false, error: 'download_url_not_allowed' });
            return;
          }

          const zResp = await fetchImpl(zipUrl, {
            redirect: 'follow',
            headers: { 'User-Agent': 'tars-connect-plugin-installer' },
            signal: AbortSignal.timeout(30_000),
          });
          if (!zResp.ok) {
            sendJson(res, 502, { ok: false, error: `download_http_${zResp.status}` });
            return;
          }
          const bytes = Buffer.from(await zResp.arrayBuffer());
          if (bytes.length === 0 || bytes.length > ZIP_IMPORT_MAX_BYTES) {
            sendJson(res, 422, { ok: false, error: bytes.length === 0 ? 'empty_zip' : 'too_large', sizeBytes: bytes.length });
            return;
          }

          const actualSha256 = createHash('sha256').update(bytes).digest('hex');
          if (manifestExpectedSize !== null && bytes.length !== manifestExpectedSize) {
            sendJson(res, 422, { ok: false, error: 'size_mismatch', actualSize: bytes.length, expectedSize: manifestExpectedSize });
            return;
          }
          if (expectedSha && actualSha256 !== expectedSha) {
            sendJson(res, 422, { ok: false, error: 'sha256_mismatch', expectedSha256: expectedSha, actualSha256 });
            return;
          }

          const outcome = await importZip(bytes, features, { force });
          if (!outcome.ok) {
            sendJson(res, outcome.status, { ok: false, error: outcome.error, ...(outcome.detail ?? {}) });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            id: outcome.id,
            source: sourceRaw,
            repo: resolvedRepo,
            releaseTag,
            assetName: resolvedAssetName,
            sha256: actualSha256,
            verifiedSha256: Boolean(expectedSha),
            registered: outcome.registered,
            warnings: outcome.warnings,
          });
        } catch (err) {
          sendJson(res, 502, {
            ok: false,
            error: 'github_install_failed',
            detail: String((err as Error)?.message ?? err),
          });
        }
      },
    });
  }

  return { handleCheck, handleApply, handleInstallFromGithub };
}
