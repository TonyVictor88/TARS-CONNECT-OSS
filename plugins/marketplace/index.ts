// SPDX-License-Identifier: MIT
import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadPlugins } from '../../server/plugins/loader.ts';
import {
  checkEntryCompatibility,
  deriveInstallMode,
  deriveRiskTier,
  loadRegistry,
  queryRegistry,
} from '../../server/plugins/registry.ts';

export const pageMeta = {
  title: '插件市场',
  sub: '全量已装/未装插件 · 版本管理 · 统计监控',
  icon: 'puzzle',
  stage: 'now',
  featureIds: [],
};

type VersionStatus = 'up_to_date' | 'update_available' | 'ahead' | 'uninstalled' | 'local_only';

/** Compare dotted numeric semver strings (ignoring optional leading `v`). Returns -1, 0, or 1. */
export function compareVersions(a: string, b: string): number {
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

type Ctx = {
  addRoute: (
    method: 'GET' | 'POST',
    path: string,
    handler: (req: IncomingMessage, res: ServerResponse, query: URLSearchParams) => void | Promise<void>,
    opts?: { readOnly?: boolean },
  ) => void;
  json: (res: ServerResponse, status: number, body: unknown) => void;
};

export default {
  register(ctx: Ctx) {
    ctx.addRoute('GET', '/api/marketplace/index', (_req, res, query) => {
      try {
        const reg = loadRegistry();
        const loadedItems = loadPlugins().items;
        const installedMap = new Map(loadedItems.map((p) => [p.id, p]));
        const qCat = query.get('category') || undefined;
        const qText = (query.get('q') || '').trim().toLowerCase();

        const registryIds = new Set(reg.plugins.map((e) => e.id));
        const mergedRegistry = queryRegistry(reg, { category: qCat, query: qText || undefined }).map((entry) => {
          const local = installedMap.get(entry.id);
          const installMode = deriveInstallMode(entry);
          const riskTier = entry.riskTier ?? deriveRiskTier(entry.permissions);
          const installedVersion = local ? String(local.version || '0.0.0') : null;
          const latestVersion = String(entry.version || '0.0.0');
          let versionStatus: VersionStatus = 'uninstalled';
          if (local && installedVersion) {
            const cmp = compareVersions(installedVersion, latestVersion);
            versionStatus = cmp < 0 ? 'update_available' : cmp > 0 ? 'ahead' : 'up_to_date';
          }
          return {
            ...entry,
            installMode,
            riskTier,
            source: 'registry' as const,
            installed: Boolean(local),
            enabled: Boolean(local?.enabled),
            liveStatus: local ? String(local.status || (local.enabled ? 'ok' : 'disabled')) : 'uninstalled',
            installedVersion,
            latestVersion,
            versionStatus,
            upstream: local?.upstream ?? null,
            updatePolicy: local?.updatePolicy ?? 'manual',
            compat: checkEntryCompatibility(entry),
          };
        });

        // Include every installed plugin that is NOT in the static registry so nothing escapes version/stats tracking.
        const localOnlyItems = loadedItems
          .filter((p) => !registryIds.has(p.id))
          .filter((p) => {
            if (qCat && qCat !== 'all' && qCat !== 'local') return false;
            if (!qText) return true;
            return [p.id, p.name, p.description || ''].join(' ').toLowerCase().includes(qText);
          })
          .map((p) => ({
            id: p.id,
            name: p.name || p.id,
            version: String(p.version || '0.0.0'),
            category: 'local',
            tier: p.kind === 'builtin' ? 1 : 2,
            description: p.description || '本地/核心组件（不在远端市场清单内）',
            permissions: Array.isArray(p.permissions) ? p.permissions : [],
            core: p.kind === 'builtin',
            installMode: p.kind === 'builtin' ? ('bundled' as const) : ('direct' as const),
            riskTier: deriveRiskTier(Array.isArray(p.permissions) ? p.permissions : []),
            source: 'local_only' as const,
            installed: true,
            enabled: Boolean(p.enabled),
            liveStatus: String(p.status || (p.enabled ? 'ok' : 'disabled')),
            installedVersion: String(p.version || '0.0.0'),
            latestVersion: null,
            versionStatus: 'local_only' as const,
            upstream: p.upstream ?? null,
            updatePolicy: p.updatePolicy ?? 'manual',
            compat: { compatible: true, reasons: [] },
          }));

        const items = [...mergedRegistry, ...localOnlyItems];
        const stats = {
          total: items.length,
          installed: items.filter((x) => x.installed).length,
          enabled: items.filter((x) => x.installed && x.enabled).length,
          disabled: items.filter((x) => x.installed && !x.enabled).length,
          uninstalled: items.filter((x) => !x.installed).length,
          updateAvailable: items.filter((x) => x.versionStatus === 'update_available').length,
          localOnly: items.filter((x) => x.source === 'local_only').length,
          brokenOrWarn: items.filter((x) => x.liveStatus === 'broken' || x.liveStatus === 'warn').length,
          highRisk: items.filter((x) => x.riskTier === 'high').length,
          core: items.filter((x) => x.core).length,
          upstreamBacked: items.filter((x) => Boolean(x.upstream)).length,
          updatePolicies: {
            manual: items.filter((x) => (x.updatePolicy || 'manual') === 'manual').length,
            verified_zip: items.filter((x) => x.updatePolicy === 'verified_zip').length,
            external_managed: items.filter((x) => x.updatePolicy === 'external_managed').length,
          },
        };

        const categories = localOnlyItems.length > 0 && !reg.categories.some((c) => c.id === 'local')
          ? [...reg.categories, { id: 'local', name: '本地 / 核心独有' }]
          : reg.categories;

        ctx.json(res, 200, {
          ok: true,
          updatedAt: reg.updatedAt,
          categories,
          stats,
          items,
        });
      } catch (err) {
        ctx.json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }, { readOnly: true });
  },
};
