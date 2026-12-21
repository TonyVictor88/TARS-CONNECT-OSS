// timeline · 事件脉络（只读）。本机直读六源归轮（含 DSH orchestrator.sqlite）；limit 夹到 1–200，其余参数原样透传。
// 本地源不可用返回固定离线形状，不回落老面板。
import { handleTimeline } from '../../server/data/local/timeline.ts';

export const pageMeta = { sub: '事件脉络 · 按时间排列', icon: 'clock', stage: 'P1', featureIds: [] };

export default {
  async register(ctx) {
    ctx.addRoute('GET', '/api/timeline', async (req, res, query) => {
      let limit = 50;
      const limitRaw = query.get('limit');
      if (limitRaw !== null) {
        const n = Number(limitRaw);
        if (Number.isFinite(n)) limit = Math.min(200, Math.max(1, Math.round(n)));
      }

      try {
        const r = handleTimeline({
          key: query.get('key') ?? undefined,
          round: query.get('round') ?? undefined,
          q: query.get('q') ?? undefined,
          src: query.get('src') ?? undefined,
          limit: String(limit),
        });
        ctx.json(res, r.status, r.body);
      } catch {
        ctx.json(res, 200, { ok: false, error: 'local_source_unavailable', items: [] });
      }
    }, { readOnly: true, cacheMs: 2500, timeoutMs: 8000 });
  }
};
