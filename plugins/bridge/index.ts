// bridge · QQ 脊椎渠道状态与启停。GET 聚合本机盘点与 /api/channels/groups 分组状态；
// POST /api/bridge/switch 的多桥切换写占位已标为 deprecated（410），仅保留 plan 只读兼容。
// 桥启停（restart 隐藏启动+自检 / hide 只隐藏不杀）编排在 server/data/local/proc.ts，
// HTTP 入口在 server/routes/bridge-ops.ts（核心路由直连，一次性 token 族 bridge）；本文件不回退脱钩逻辑。
import { readBridgeConsoleToken } from '../../server/data/local/bridge-client.ts';
import { readPorts } from '../../server/data/local/paths.ts';
import { getSwitchStatus } from '../../server/data/local/switchStatus.ts';

export const pageMeta = { sub: 'QQ 脊椎渠道 · 分组状态与启停', icon: 'swap', stage: 'P2', featureIds: ['bridgeSwitch'] };

const CHANNEL_GROUPS_TIMEOUT_MS = 1500;

/** 只读聚合桥侧 /api/channels/groups 分组摘要；桥离线或超时返回 null，绝不抛错。 */
async function fetchChannelGroupsSummary(): Promise<Record<string, unknown> | null> {
  let port = 3100;
  try {
    const p = readPorts().bridgeCtrl;
    if (Number.isInteger(p) && p > 0 && p < 65536) port = p;
  } catch { /* 回退 3100 */ }
  let token = '';
  try { token = readBridgeConsoleToken(); } catch { /* ignore */ }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/channels/groups`, {
      method: 'GET',
      headers: token ? { 'x-console-token': token, 'x-vivian-csrf': '1' } : { 'x-vivian-csrf': '1' },
      signal: AbortSignal.timeout(CHANNEL_GROUPS_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

export default {
  async register(ctx) {
    ctx.addRoute('GET', '/api/bridge/switch', async (req, res) => {
      try {
        const [r, channelGroups] = await Promise.all([
          Promise.resolve(getSwitchStatus() as Record<string, unknown>),
          fetchChannelGroupsSummary(),
        ]);
        ctx.json(res, 200, { ...r, switchDeprecated: true, channelGroups });
      } catch {
        ctx.json(res, 200, { ok: false, error: 'local_source_unavailable', switchDeprecated: true, channelGroups: null, items: [] });
      }
    }, { readOnly: true, timeoutMs: 8000 });

    ctx.addRoute('POST', '/api/bridge/switch', async (req, res) => {
      const body = (req as { body?: Record<string, unknown> }).body;
      const action = typeof body?.action === 'string' ? body.action : undefined;
      res.setHeader('Deprecation', 'true');

      if (action === 'plan') {
        // 只读计划：数据来自本机盘点，取不到则空步骤 + 离线提示，不编造桥名或端口。
        try {
          const [r, channelGroups] = await Promise.all([
            Promise.resolve(getSwitchStatus() as Record<string, unknown>),
            fetchChannelGroupsSummary(),
          ]);
          ctx.json(res, 200, {
            ok: true,
            action: 'plan',
            deprecated: true,
            channelGroups,
            plan: { current: r.current ?? null, target: null, steps: [] }
          });
        } catch {
          ctx.json(res, 200, {
            ok: true,
            action: 'plan',
            deprecated: true,
            channelGroups: null,
            plan: { steps: [], note: '本地源不可用，计划为空' }
          });
        }
        return;
      }

      ctx.json(res, 410, {
        ok: false,
        deprecated: true,
        error: 'bridge_switch_deprecated',
        message: '多桥切换占位已废弃；桥启停请调用 /api/bridge/service，渠道分组状态请读取 /api/channels/groups',
        replacement: '/api/channels/groups',
        serviceRoute: '/api/bridge/service',
        pluginId: 'bridge',
        action: action ?? null
      });
    }, {
      readOnly: false,
      featureId: 'bridgeSwitch',
      gate: 'perAction',
      readonlyActions: ['plan'],
      requiresToken: true
    });
  }
};

/** 本插件拥有的本机服务：由 server 插件运行时收集，不在中央常量表写死。 */
export const service = {
  root: 'qq-bridge',
  entry: 'src/bridge.js',
  ports: [3100],
  locatePorts: [3100],
  cmdlineKeywords: ['bridge.js'],
  label: 'QQ 桥',
  route: { start: '/api/bridge/service', stop: '/api/bridge/service', restart: '/api/bridge/service', bodyShape: 'action' },
} as const;
