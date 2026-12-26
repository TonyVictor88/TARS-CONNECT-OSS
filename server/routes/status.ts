/**
 * GET /api/status —— 并发探测 TARGETS 全部目标（当前 8 个；SPEC §3.4；四档 ok/auth/degraded/down）
 */
import { TARGETS, resolveDshPortInfo, formatLocalTime, OVERALL_BUDGET_MS } from '../config.ts';
import type { ServiceTarget } from '../config.ts';
import { probeService } from '../probe.ts';
import type { ProbeResult, ProbeState } from '../probe.ts';
import { collectPluginServiceDecls } from '../plugins/runtime.ts';
import { getEngineSpec, loadPersistedTtsEngine } from '../core/tts-providers.ts';
import path from 'node:path';

export type ServiceStatus = {
  id: string;
  label: string;
  host: string;
  port: number;
  state: ProbeState;
  detail: string;
  latencyMs: number | null;
  httpStatus: number | null;
};

export type StatusSummary = {
  ok: number;
  auth: number;
  degraded: number;
  down: number;
  total: number;
};

export type StatusPayload = {
  ok: boolean;
  time: string;
  summary: StatusSummary;
  services: ServiceStatus[];
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

/** 解析某个目标的实际端口（'dynamic' → DSH 动态解析）。 */
function resolvePort(t: ServiceTarget): { port: number; dshNote: string | null } {
  if (t.port !== 'dynamic') return { port: t.port, dshNote: null };
  const info = resolveDshPortInfo();
  if (info.resolved) {
    return { port: info.port, dshNote: `DSH 端口动态解析自 qq-bridge/config.json：${info.port}` };
  }
  return {
    port: info.port,
    dshNote: `DSH 端口解析失败（${info.reason ?? '未知原因'}），已用默认端口 ${info.port}`,
  };
}

/* ------------------------------------------------------------------ */
/* 目标判定：全部走端口探测（DSH 桌面版进程探活已随目标一并移除）        */
/* ------------------------------------------------------------------ */

/** 从已挂载插件的自声明 service 中自动追加探测目标（去重，隔离测试异常安全兜底为空数组）。 */
export function collectDynamicPluginTargets(existingIds: Set<string>): ServiceTarget[] {
  const out: ServiceTarget[] = [];
  try {
    const decls = collectPluginServiceDecls();
    for (const d of decls) {
      if (!d || !d.pluginId || existingIds.has(d.pluginId)) continue;
      if (d.pluginId === 'vivian' && existingIds.has('dsh-web')) continue;
      const port = Array.isArray(d.ports) && d.ports.length > 0 && Number.isFinite(d.ports[0]) && d.ports[0] > 0
        ? d.ports[0]
        : null;
      if (port === null) continue;
      out.push({
        id: d.pluginId,
        label: d.label || d.pluginId,
        host: '127.0.0.1',
        port,
        mode: 'tcp',
      });
      existingIds.add(d.pluginId);
    }
  } catch {
    return [];
  }
  return out;
}

function resolveTtsTargetOverride(base: ServiceTarget): ServiceTarget | null {
  try {
    const repoRoot = process.env.TARS_REPO_ROOT ? path.resolve(process.env.TARS_REPO_ROOT) : process.cwd();
    const cfg = loadPersistedTtsEngine(path.join(repoRoot, 'user-data', 'tts-engine.json'));
    if (!cfg || cfg.provider === 'breeze') return null;
    if (cfg.provider === 'none') {
      return { ...base, label: 'TTS（已禁用）', port: 0 };
    }
    const parsed = new URL(cfg.endpoint);
    const num = Number(parsed.port);
    if (!Number.isInteger(num) || num <= 0 || num > 65535) return null;
    const spec = getEngineSpec(cfg.provider);
    return {
      ...base,
      label: spec ? spec.name : cfg.provider,
      host: parsed.hostname || base.host,
      port: num,
    };
  } catch {
    return null;
  }
}

/**
 * 并发探测全部目标（核心 TARGETS + 已挂载插件自声明动态目标），组装响应。
 * 任何单个探测失败都不影响其它服务，也不让接口 500。
 */
export async function handleStatus(): Promise<StatusPayload> {
  const baseTargets = TARGETS.map((t) => {
    if (t.id !== 'tts') return t;
    return resolveTtsTargetOverride(t) ?? t;
  }).filter((t) => !(t.id === 'tts' && t.port === 0));
  const existingIds = new Set(baseTargets.map((t) => t.id));
  const targets = [...baseTargets, ...collectDynamicPluginTargets(existingIds)];
  const results: ServiceStatus[] = new Array(targets.length);
  const notes: (string | null)[] = new Array(targets.length).fill(null);

  const jobs = targets.map(async (t, i) => {
    try {
      const { port, dshNote } = resolvePort(t);
      notes[i] = dshNote;
      const r: ProbeResult = await probeService(t, port);
      results[i] = {
        id: t.id,
        label: t.label,
        host: t.host,
        port,
        state: r.state,
        detail: r.detail,
        latencyMs: r.latencyMs,
        httpStatus: r.httpStatus,
      };
    } catch (err) {
      const msg = (err as Error)?.message || String(err);
      const port = t.port === 'dynamic' ? resolveDshPortInfo().port : t.port;
      results[i] = {
        id: t.id,
        label: t.label,
        host: t.host,
        port: typeof port === 'number' ? port : 0,
        state: 'down',
        detail: `探测异常：${msg}`,
        latencyMs: null,
        httpStatus: null,
      };
    }
  });

  // 整体预算 3 秒（SPEC §2.6）；超时后用已完成的补齐，未完成的记 down
  await Promise.race([Promise.all(jobs), sleep(OVERALL_BUDGET_MS)]);

  const services: ServiceStatus[] = targets.map((t, i) => {
    const r = results[i];
    if (r) {
      const note = notes[i];
      if (note && !r.detail.includes('DSH 端口')) {
        r.detail = `${r.detail} · ${note}`;
      }
      return r;
    }
    const port = t.port === 'dynamic' ? resolveDshPortInfo().port : t.port;
    return {
      id: t.id,
      label: t.label,
      host: t.host,
      port: typeof port === 'number' ? port : 0,
      state: 'down',
      detail: '探测超时（整体超过 3 秒预算）',
      latencyMs: null,
      httpStatus: null,
    };
  });

  const summary: StatusSummary = {
    ok: services.filter((s) => s.state === 'ok').length,
    auth: services.filter((s) => s.state === 'auth').length,
    degraded: services.filter((s) => s.state === 'degraded').length,
    down: services.filter((s) => s.state === 'down').length,
    total: services.length,
  };

  return {
    ok: summary.down === 0 && summary.degraded === 0,
    time: formatLocalTime(),
    summary,
    services,
  };
}
