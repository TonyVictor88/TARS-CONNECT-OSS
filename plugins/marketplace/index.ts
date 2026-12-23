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
  sub: '五大分类注册表 · 兼容与权限透明审查',
  icon: 'puzzle',
  stage: 'now',
  featureIds: [],
};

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
        const installed = new Map(loadPlugins().items.map((p) => [p.id, p]));
        const items = queryRegistry(reg, {
          category: query.get('category') || undefined,
          query: query.get('q') || undefined,
        }).map((entry) => {
          const local = installed.get(entry.id);
          const installMode = deriveInstallMode(entry);
          const riskTier = entry.riskTier ?? deriveRiskTier(entry.permissions);
          return {
            ...entry,
            installMode,
            riskTier,
            installed: Boolean(local),
            enabled: Boolean(local?.enabled),
            compat: checkEntryCompatibility(entry),
          };
        });
        ctx.json(res, 200, {
          ok: true,
          updatedAt: reg.updatedAt,
          categories: reg.categories,
          items,
        });
      } catch (err) {
        ctx.json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }, { readOnly: true });
  },
};
