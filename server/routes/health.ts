/**
 * GET /api/health —— 进程自述（SPEC §3.3）
 *
 * 字段只增不减：原有 10 个字段逐字保留，新增 contractVersion / capabilities / git。
 * git 段走 getVersionSummarySync()（3s TTL 缓存），本路由不联网、不因 git 异常失败。
 */
import { SERVICE_NAME, SERVICE_VERSION, SELF_PORT, formatLocalTime, localTimeZone, formatUptime } from '../config.ts';
import { getVersionSummarySync } from '../data/local/version.ts';

export type HealthGitPayload = {
  shortCommit: string | null;
  bootShortCommit: string | null;
  branch: string | null;
  tag: string | null;
  dirty: boolean;
  needsRestart: boolean;
  bridgeShortCommit: string | null;
};

export type HealthPayload = {
  ok: true;
  service: string;
  version: string;
  pid: number;
  node: string;
  port: number;
  uptime: number;
  uptimeText: string;
  time: string;
  timeZone: string;
  contractVersion: string;
  capabilities: string[];
  git: HealthGitPayload;
};

export function handleHealth(): HealthPayload {
  const uptime = process.uptime();
  const v = getVersionSummarySync();
  return {
    ok: true,
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    pid: process.pid,
    node: process.version,
    port: SELF_PORT,
    uptime: Math.round(uptime * 1000) / 1000,
    uptimeText: formatUptime(uptime),
    time: formatLocalTime(),
    timeZone: localTimeZone(),
    contractVersion: v.contractVersion,
    capabilities: v.capabilities,
    git: {
      shortCommit: v.app.shortCommit,
      bootShortCommit: v.bootShortCommit,
      branch: v.app.branch,
      tag: v.app.tag,
      dirty: v.app.dirty,
      needsRestart: v.needsRestart,
      bridgeShortCommit: v.bridge.shortCommit,
    },
  };
}
