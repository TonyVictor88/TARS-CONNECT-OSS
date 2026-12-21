/**
 * 受控服务看守（契约 §12.5）
 *
 * 分档口径：
 *  - 退避重试**只对期望态 `up` 的目标**生效：resident（bridge / snowluma）恒期望 up；
 *    ondemand（monitor）仅在用户手动拉起、进程内期望被抬到 up 后才接管；
 *    external 不在本看守范围（不在自声明规格内，天然排除）。
 *  - 期望 idle 的目标**绝不自动拉起**，也不产出「异常退出 / 看守在重试」类日志。
 *
 * 状态全部在内存：进程重启即复位，不写 .watchdog.json / guardian.json，不落盘持久化。
 * 编排复用 service-ops.ts 的自声明规格 + runService，本模块不另写启停逻辑。
 */
import { getServiceSpec, listManagedServiceIds, runService, logServiceOp, readyTargetsOf } from './service-ops.ts';
import type { ServicePluginId, ServiceSpec } from './service-ops.ts';
import { probePort } from './bridge-client.ts';
import { modeOf, resolveDesired, isSuspended } from './service-mode.ts';

const TICK_MS = 10_000;
const SETTLE_MS = 10_000;
const MIN_GAP_MS = 10_000;
const GROWTH_CAP = 4;
const MAX_PER_HOUR = 6;
const HEALTHY_UPTIME_MS = 5 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PROBE_TIMEOUT = 700;

type WatchState = {
  spawnAt: number;
  lastAt: number;
  tries: number;
  events: number[];
  gaveUp: boolean;
  upSince: number;
};

const runtime = new Map<ServicePluginId, WatchState>();

function stateOf(id: ServicePluginId): WatchState {
  let rt = runtime.get(id);
  if (!rt) {
    rt = { spawnAt: 0, lastAt: 0, tries: 0, events: [], gaveUp: false, upSince: 0 };
    runtime.set(id, rt);
  }
  return rt;
}

type Decision = { action: 'spawn' | 'skip'; reason: string };

/** 纯决策：抑制态 / 期望 idle / 已在跑 / 未过退避窗口 / 达小时上限 → skip。 */
function decide(id: ServicePluginId, rt: WatchState, desired: 'up' | 'idle' | 'down', alive: boolean, now: number): Decision {
  if (isSuspended(id)) return { action: 'skip', reason: 'suspended' };
  if (desired !== 'up') return { action: 'skip', reason: 'idle' };
  if (alive) return { action: 'skip', reason: 'alive' };
  if (rt.spawnAt && now - rt.spawnAt < SETTLE_MS) return { action: 'skip', reason: 'settle' };
  if (rt.gaveUp) return { action: 'skip', reason: 'gave_up' };

  rt.events = rt.events.filter((t) => now - t < HOUR_MS);
  if (rt.events.length >= MAX_PER_HOUR) {
    rt.gaveUp = true;
    return { action: 'skip', reason: 'hourly_cap' };
  }

  const gap = MIN_GAP_MS * Math.pow(2, Math.min(rt.tries, GROWTH_CAP));
  if (rt.lastAt && now - rt.lastAt < gap) return { action: 'skip', reason: 'gap' };
  return { action: 'spawn', reason: 'down' };
}

/**
 * 就绪判据：直接复用 service-ops.ts 的 readyTargetsOf（判据单一真源）；
 * **任一**在听即 alive（some 语义，附属端口未开不拖累主判据，如 SnowLuma 未登录时的 3000/3001）。
 */
async function portsAlive(spec: ServiceSpec): Promise<boolean> {
  const targets = readyTargetsOf(spec);
  const results = await Promise.all(targets.map((p) => probePort(p, PROBE_TIMEOUT)));
  return results.some(Boolean);
}

async function evaluate(id: ServicePluginId, now: number = Date.now()): Promise<Decision> {
  const spec = getServiceSpec(id);
  if (!spec) return { action: 'skip', reason: 'no_decl' };
  const rt = stateOf(id);
  const alive = await portsAlive(spec);
  const desired = resolveDesired(id, alive);
  const decision = decide(id, rt, desired, alive, now);

  if (alive) {
    rt.tries = 0;
    rt.gaveUp = false;
    rt.spawnAt = 0;
    if (!rt.upSince) rt.upSince = now;
    if (now - rt.upSince >= HEALTHY_UPTIME_MS) rt.events = [];
  } else {
    rt.upSince = 0;
  }

  if (decision.action === 'spawn') {
    rt.tries += 1;
    rt.spawnAt = now;
    rt.lastAt = now;
    rt.events.push(now);
    const why = rt.tries === 1 ? '端口未监听（看守首试）' : `端口仍未监听（第 ${rt.tries} 次尝试）`;
    try {
      const res = await runService(spec, 'start');
      logServiceOp(
        id,
        'watchdog-start',
        res.pid,
        res.ok ? 'up' : (res.error || 'start_failed'),
        `reason=${why}`,
      );
    } catch (err) {
      logServiceOp(id, 'watchdog-start', null, 'plugin_error', `reason=${why} err=${(err as Error).message || String(err)}`);
    }
  }
  return decision;
}

let timer: ReturnType<typeof setInterval> | null = null;

/** 单例启动看守；定时器 unref，不阻止进程退出。重复调用幂等。 */
export function startServiceWatchdog(): void {
  if (timer) return;
  timer = setInterval(() => {
    for (const id of listManagedServiceIds()) {
      void evaluate(id).catch(() => undefined);
    }
  }, TICK_MS);
  timer.unref();
}

/** 测试钩子：清内存态（不进 HTTP 路由）。 */
export const __test = {
  reset(): void {
    runtime.clear();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  },
  decide,
  evaluate,
  modeOf,
  portsAlive,
};
