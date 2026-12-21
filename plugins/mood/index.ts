// mood · 五维情绪统计。本机直读影子样本 + config.json 判定，桥在线时直连 3100 取实时值；
// 本地源不可用返回固定离线形状，不回落老面板。POST /api/mood 由核心路由 routes/mood-ops.ts 实现。
//
// 架构边界（W122-B）：五维情绪属心智核心状态，其真源应为记忆服务 /api/memory/*
//   （GET /api/memory/health、POST /api/memory/query）；qq-bridge 3100 的
//   /api/socialV2/mood、/api/socialV2/config 仅为兼容降级读数，不是心智真源。
// 本插件只做只读透传，不在此层改写情绪状态；数据层离线时回落 state/social-v2.json 落盘值。
import { getMood, sanitizeInnerStateForMoodPanel } from '../../server/data/local/mood.ts';

export const pageMeta = { sub: '情绪统计 · P4 接入', icon: 'heart', stage: 'P4', featureIds: [] };

export default {
  async register(ctx) {
    ctx.addRoute('GET', '/api/mood', async (req, res, query) => {
      try {
        const r = await getMood(query);
        ctx.json(res, 200, r);
      } catch {
        // 契约：已有字段 ok/error/items 名与类型保持不变；degraded 为非必填降级原因说明。
        // 契约 B：整体失败时 innerState 仍按零值形状下发（source='none'），前端不必分支判空。
        ctx.json(res, 200, {
          ok: false,
          error: 'local_source_unavailable',
          items: [],
          degraded: 'memory 真源（/api/memory/*）未接入，桥 3100 socialV2/mood 兼容读数不可用',
          innerState: sanitizeInnerStateForMoodPanel(null, { source: 'none' }),
        });
      }
    }, { readOnly: true, cacheMs: 2500, timeoutMs: 8000 });
  }
};
