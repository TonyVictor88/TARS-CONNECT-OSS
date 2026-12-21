// guardian · 看守守护。GET /api/watchdog/health 真实探活披露；adopt 写开关走核心路由
// server/routes/guardian.ts（一次性绑定 token，族 watchdog）。默认 gateway / tts 均不接管。
import * as guardianStore from '../../server/data/local/guardian.ts';

export const pageMeta = { sub: '看守兜底 · 接管/交还', icon: 'shield', stage: 'P3', featureIds: [] };

/** 插件运行态真源：供核心 adopt 路由联动校验，停用后 fail-closed 拒绝写操作。 */
let guardianActive = false;

export function isGuardianActive(): boolean {
  return guardianActive;
}

export default {
  async register(ctx) {
    guardianStore.startSupervisor();
    guardianActive = true;
    ctx.addRoute(
      'GET',
      '/api/watchdog/health',
      async (req, res) => {
        if (!guardianActive) {
          ctx.json(res, 403, { ok: false, error: 'plugin_disabled', items: [] });
          return;
        }
        try {
          const r = await guardianStore.getHealth();
          ctx.json(res, 200, r);
        } catch {
          ctx.json(res, 200, { ok: false, error: 'guardian_unavailable', items: [] });
        }
      },
      { readOnly: true, timeoutMs: 8000 },
    );
  },
  async onDisable() {
    guardianActive = false;
    const stop = (guardianStore as { stopSupervisor?: () => void }).stopSupervisor;
    if (typeof stop === 'function') stop();
  },
};
