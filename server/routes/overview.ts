/**
 * GET /api/overview —— 全局视图：进程自述（health）+ 服务探测（status）+ 功能汇总（registry）
 *
 * 只做组装与字段映射，不自己 probeService、不遍历 TARGETS、不另写探测或预算逻辑：
 *  - 自述字段直接复用 handleHealth()
 *  - 服务列表与 summary 直接复用 handleStatus()（其内部已有 3 秒预算与兜底）
 *  - 这里再包一层 try/catch，任何异常都返回 200 + 空兜底，绝不 500，
 *    也不把异常抛到 index.ts 的 500 分支。
 */
import { handleHealth } from './health.ts';
import { handleStatus } from './status.ts';
import type { ServiceStatus, StatusSummary } from './status.ts';
import { formatLocalTime } from '../config.ts';
import { featureSummary } from '../features/registry.ts';
import { readOverrides } from '../features/store.ts';
import { readStoredLenient } from './settings.ts';

type OverviewState = 'ok' | 'auth' | 'degraded' | 'down';

type OverviewService = {
  id: string;
  label: string;
  host: string;
  port: number;
  state: OverviewState;
  detail: string;
  http: number | null;
  /** 原键保留，兼容现有前端渲染；与 http 同值 */
  httpStatus: number | null;
  latencyMs: number | null;
  lastProbe: string;
  /** dsh-web 行「打开」入口（指向本仓 DSH 运行面，当前 3220）：配了带 token 的 URL 才可用；未配给禁用原因。 */
  openUrl?: string | null;
  openDisabledReason?: string | null;
};

type OverviewSummary = { ok: number; auth: number; degraded: number; down: number; total: number };

type OverviewFeatures = { total: number; enabled: number; disabled: number };

export type OverviewPayload = {
  ok: boolean;
  service: string;
  version: string;
  pid: number;
  node: string;
  port: number;
  uptime: number;
  uptimeText: string;
  time: string;
  timeZone: string;
  summary: OverviewSummary;
  services: OverviewService[];
  features: OverviewFeatures;
  generatedAt: string;
};

function numOr(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function emptySummary(): OverviewSummary {
  return { ok: 0, auth: 0, degraded: 0, down: 0, total: 0 };
}

export async function handleOverview(): Promise<OverviewPayload> {
  const health = handleHealth();
  // 本次采集时刻：对所有服务是同一个值，lastProbe 与 generatedAt 同源同格式。
  const generatedAt = formatLocalTime();

  try {
    const status = await handleStatus();

    const rawSummary: Partial<StatusSummary> = status.summary ?? {};
    // auth（需凭据）单列计数，不计入 degraded / broken 汇总。
    const summary: OverviewSummary = {
      ok: numOr(rawSummary.ok),
      auth: numOr(rawSummary.auth),
      degraded: numOr(rawSummary.degraded),
      down: numOr(rawSummary.down),
      total: numOr(rawSummary.total),
    };

    // dsh-web 的「打开」入口（本仓 DSH 运行面，当前 3220）：URL 来自设置页 dshWebUrl
    // （带 token 的一次性粘贴值），不在此自动抓 token；未配置时给禁用原因，前端据此置灰。
    let dshWebUrl = '';
    try {
      const stored = await readStoredLenient();
      const v = stored.settings['dshWebUrl'];
      if (typeof v === 'string') dshWebUrl = v;
    } catch {
      dshWebUrl = '';
    }

    // http = httpStatus 的键名映射（不是新探测）；httpStatus 原键保留兼容现有前端渲染。
    // latencyMs 保持 number | null，不强转 0。
    const services: OverviewService[] = (status.services ?? []).map(
      (s: ServiceStatus): OverviewService => {
        const out: OverviewService = {
          id: s.id,
          label: s.label,
          host: s.host,
          port: s.port,
          state: s.state,
          detail: s.detail,
          http: s.httpStatus,
          httpStatus: s.httpStatus,
          latencyMs: s.latencyMs,
          lastProbe: generatedAt,
        };
        if (s.id === 'dsh-web') {
          out.openUrl = dshWebUrl || null;
          out.openDisabledReason = dshWebUrl ? null : '未配置 dsh web URL';
        }
        return out;
      },
    );

    const fs = featureSummary(readOverrides());
    const features: OverviewFeatures = {
      total: fs.total,
      enabled: fs.enabled,
      disabled: fs.total - fs.enabled,
    };

    return { ...health, summary, services, features, generatedAt };
  } catch {
    // 兜底：services 为空、summary 全 0；features 仍取注册表静态汇总。
    const fs = featureSummary(readOverrides());
    return {
      ...health,
      ok: false,
      summary: emptySummary(),
      services: [],
      features: { total: fs.total, enabled: fs.enabled, disabled: fs.total - fs.enabled },
      generatedAt,
    };
  }
}

