// guardian · 看守守护。GET /api/watchdog/health 真实探活披露；adopt 写开关走核心路由
// server/routes/guardian.ts（一次性绑定 token，族 watchdog）。默认 gateway / tts 均不接管。
import * as guardianStore from '../../server/data/local/guardian.ts';
import { setPluginRuntimeFlag, isPluginRuntimeFlagActive } from '../../server/core/plugin-runtime-flags.ts';

export const pageMeta = { sub: '看守兜底 · 接管/交还', icon: 'shield', stage: 'P3', featureIds: [] };

/** 插件运行态真源委托给宿主注册表，避免 ?t= 动态加载造成双份模块状态。 */
export function isGuardianActive(): boolean {
  return isPluginRuntimeFlagActive('guardian');
}

export default {
  async register(ctx) {
    guardianStore.startSupervisor();
    setPluginRuntimeFlag('guardian', true);
    ctx.addRoute(
      'GET',
      '/api/watchdog/health',
      async (req, res) => {
        if (!isPluginRuntimeFlagActive('guardian')) {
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
    setPluginRuntimeFlag('guardian', false);
    const stop = (guardianStore as { stopSupervisor?: () => void }).stopSupervisor;
    if (typeof stop === 'function') stop();
  },
};
