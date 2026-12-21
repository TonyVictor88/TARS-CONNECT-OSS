/**
 * 版本 / 契约 / 仓库状态 —— 版本信息唯一真源。
 *
 * 约束：
 *  - 零第三方依赖，只用 node:child_process 调本机 git；
 *  - 只读：一律 `git --no-optional-locks -C <dir> <cmd>`，超时 1200ms；
 *  - 绝不执行 git pull / reset / checkout 等任何改盘操作；
 *  - 唯一联网动作是 checkRemoteUpdates() 里的 `git fetch`（timeout 8000ms），
 *    只在显式手动触发时调用，getVersionInfo() 绝不自动联网。
 *
 * 性能：/api/health 走 getVersionSummarySync()，带 3s TTL 内存缓存，
 *      缓存命中不做任何 spawn git。
 */
import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_DIR } from './paths.ts';
import { CONTRACT_VERSION, SERVICE_NAME, SERVICE_VERSION, formatLocalTime } from '../../config.ts';

export { CONTRACT_VERSION };

/** 本端能力清单（契约 v1.1；前端 / 桥据此判能力，不要自行猜测）。 */
export const CLIENT_CAPABILITIES: string[] = [
  'direct-chat',
  'lmc-detect',
  'external-file-gate',
  'plugin-contract-v1.1',
  'mobile-responsive-ready',
];

export type RepoGitStatus = {
  available: boolean;
  branch: string | null;
  commit: string | null;
  shortCommit: string | null;
  commitTime: string | null;
  commitSubject: string | null;
  tag: string | null;
  dirty: boolean;
  dirtyCount: number;
};

export type RemoteCheckStatus = {
  checkedAt: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  upToDate: boolean;
  latestRemoteCommit: string | null;
  latestRemoteSubject: string | null;
  canFastForward: boolean;
  error: string | null;
};

export type VersionPayload = {
  ok: true;
  service: string;
  version: string;
  contractVersion: string;
  capabilities: string[];
  bootShortCommit: string | null;
  bootCommit: string | null;
  bootAt: string;
  needsRestart: boolean;
  app: RepoGitStatus;
  bridge: RepoGitStatus;
  remote: RemoteCheckStatus;
};

/** 主仓根：server/data/local/version.ts → ../../../ */
export const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));

const GIT_TIMEOUT_MS = 1200;
const FETCH_TIMEOUT_MS = 8000;
const SUMMARY_TTL_MS = 3000;
const REMOTE_DEBOUNCE_MS = 10000;

function unavailable(): RepoGitStatus {
  return {
    available: false,
    branch: null,
    commit: null,
    shortCommit: null,
    commitTime: null,
    commitSubject: null,
    tag: null,
    dirty: false,
    dirtyCount: 0,
  };
}

function emptyRemote(): RemoteCheckStatus {
  return {
    checkedAt: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    upToDate: true,
    latestRemoteCommit: null,
    latestRemoteSubject: null,
    canFastForward: false,
    error: null,
  };
}

/** 同步跑一条只读 git 命令；失败 / 超时 / 无 git 一律 null，绝不抛。 */
function gitSync(cwd: string, args: string[], timeoutMs: number = GIT_TIMEOUT_MS): string | null {
  try {
    const out = execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
      timeout: timeoutMs,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return String(out).trim();
  } catch {
    return null;
  }
}

/** 异步跑一条只读 git 命令；失败 / 超时 / 无 git 一律 null，绝不抛。 */
function gitAsync(cwd: string, args: string[], timeoutMs: number = GIT_TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['--no-optional-locks', '-C', cwd, ...args],
      { timeout: timeoutMs, encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) resolve(null);
        else resolve(String(stdout || '').trim());
      },
    );
  });
}

/** 从 `git status --porcelain --branch` 的输出里取 branch / dirty。 */
function parseStatus(out: string | null): { branch: string | null; dirty: boolean; dirtyCount: number } {
  if (out === null) return { branch: null, dirty: false, dirtyCount: 0 };
  const lines = out.split(/\r?\n/).filter((l) => l.trim() !== '');
  let branch: string | null = null;
  let dirtyCount = 0;
  for (const line of lines) {
    if (line.startsWith('##')) {
      const name = line.slice(2).trim().split('...')[0].split(' ')[0];
      branch = name && name !== 'HEAD' ? name : null;
      continue;
    }
    dirtyCount += 1;
  }
  return { branch, dirty: dirtyCount > 0, dirtyCount };
}

/** 解析 `git log -1 --format=%H%x1f%h%x1f%cI%x1f%s` 的四段。 */
function parseHead(out: string | null): {
  commit: string | null;
  shortCommit: string | null;
  commitTime: string | null;
  commitSubject: string | null;
} {
  if (out === null) {
    return { commit: null, shortCommit: null, commitTime: null, commitSubject: null };
  }
  const parts = out.split('\x1f');
  const pick = (i: number): string | null => {
    const v = parts[i];
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
  };
  return { commit: pick(0), shortCommit: pick(1), commitTime: pick(2), commitSubject: pick(3) };
}

function readRepoStatusSync(dir: string): RepoGitStatus {
  const head = parseHead(gitSync(dir, ['log', '-1', '--format=%H%x1f%h%x1f%cI%x1f%s']));
  if (!head.commit) return unavailable();
  const st = parseStatus(gitSync(dir, ['status', '--porcelain', '--branch']));
  const tag = gitSync(dir, ['describe', '--tags', '--exact-match', 'HEAD']);
  return {
    available: true,
    branch: st.branch,
    commit: head.commit,
    shortCommit: head.shortCommit,
    commitTime: head.commitTime,
    commitSubject: head.commitSubject,
    tag: tag && tag !== '' ? tag : null,
    dirty: st.dirty,
    dirtyCount: st.dirtyCount,
  };
}

async function readRepoStatus(dir: string): Promise<RepoGitStatus> {
  const head = parseHead(await gitAsync(dir, ['log', '-1', '--format=%H%x1f%h%x1f%cI%x1f%s']));
  if (!head.commit) return unavailable();
  const st = parseStatus(await gitAsync(dir, ['status', '--porcelain', '--branch']));
  const tag = await gitAsync(dir, ['describe', '--tags', '--exact-match', 'HEAD']);
  return {
    available: true,
    branch: st.branch,
    commit: head.commit,
    shortCommit: head.shortCommit,
    commitTime: head.commitTime,
    commitSubject: head.commitSubject,
    tag: tag && tag !== '' ? tag : null,
    dirty: st.dirty,
    dirtyCount: st.dirtyCount,
  };
}

/* ------------------------------------------------------------------ */
/* 启动快照（模块加载时同步采集一次，此后不再变）                        */
/* ------------------------------------------------------------------ */

const bootApp = readRepoStatusSync(REPO_ROOT);
const bootCommit: string | null = bootApp.commit;
const bootShortCommit: string | null = bootApp.shortCommit;
const bootAt: string = formatLocalTime();

/* ------------------------------------------------------------------ */
/* 3s TTL 汇总缓存（/api/health 专用）                                  */
/* ------------------------------------------------------------------ */

let summaryCache: { at: number; app: RepoGitStatus; bridge: RepoGitStatus } = {
  at: Date.now(),
  app: bootApp,
  bridge: readRepoStatusSync(BRIDGE_DIR),
};

function readSummary(force = false): { app: RepoGitStatus; bridge: RepoGitStatus } {
  if (!force && Date.now() - summaryCache.at < SUMMARY_TTL_MS) return summaryCache;
  summaryCache = {
    at: Date.now(),
    app: readRepoStatusSync(REPO_ROOT),
    bridge: readRepoStatusSync(BRIDGE_DIR),
  };
  return summaryCache;
}

/** 最近一次手动检查的远端状态（未检查过 = checkedAt null）；进程内缓存。 */
let remoteCache: RemoteCheckStatus = emptyRemote();

function buildPayload(app: RepoGitStatus, bridge: RepoGitStatus, remote: RemoteCheckStatus): VersionPayload {
  return {
    ok: true,
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    contractVersion: CONTRACT_VERSION,
    capabilities: [...CLIENT_CAPABILITIES],
    bootShortCommit,
    bootCommit,
    bootAt,
    needsRestart: Boolean(bootCommit && app.commit && bootCommit !== app.commit),
    app,
    bridge,
    remote,
  };
}

/**
 * 快速同步汇总（/api/health 用）：3s 缓存命中不打 git；不联网。
 */
export function getVersionSummarySync(): VersionPayload {
  const { app, bridge } = readSummary();
  return buildPayload(app, bridge, remoteCache);
}

/**
 * 完整版本信息：并行读主仓 + 桥接仓，附启动快照与最近一次远端检查缓存。
 * 绝不自动 fetch —— remote.checkedAt 为 null 表示本次进程还没手动检查过。
 */
export async function getVersionInfo(): Promise<VersionPayload> {
  const [app, bridge] = await Promise.all([readRepoStatus(REPO_ROOT), readRepoStatus(BRIDGE_DIR)]);
  return buildPayload(app, bridge, remoteCache);
}

/* ------------------------------------------------------------------ */
/* 远端检查（只在显式手动触发时联网）                                    */
/* ------------------------------------------------------------------ */

let remoteBusy: Promise<VersionPayload> | null = null;
let remoteLastAt = 0;

async function doCheckRemoteUpdates(): Promise<VersionPayload> {
  const checkedAt = formatLocalTime();
  const app = await readRepoStatus(REPO_ROOT);
  const fetched = await gitAsync(REPO_ROOT, ['fetch', '--quiet', 'origin'], FETCH_TIMEOUT_MS);

  if (fetched === null) {
    remoteCache = {
      ...emptyRemote(),
      checkedAt,
      upstream: 'origin',
      error: 'git fetch 失败或超时（8s）',
    };
    remoteLastAt = Date.now();
    const bridge = await readRepoStatus(BRIDGE_DIR);
    return buildPayload(app, bridge, remoteCache);
  }

  const upstream =
    (await gitAsync(REPO_ROOT, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])) || 'origin/main';

  const counts = await gitAsync(REPO_ROOT, ['rev-list', '--left-right', '--count', `HEAD...${upstream}`]);
  let ahead = 0;
  let behind = 0;
  let error: string | null = null;
  if (counts === null) {
    error = `读取 ${upstream} 差异失败`;
  } else {
    const nums = counts.split(/\s+/).map((n) => Number(n));
    ahead = Number.isFinite(nums[0]) ? nums[0] : 0;
    behind = Number.isFinite(nums[1]) ? nums[1] : 0;
  }

  const latest = parseHead(await gitAsync(REPO_ROOT, ['log', '-1', '--format=%H%x1f%h%x1f%cI%x1f%s', upstream]));

  remoteCache = {
    checkedAt,
    upstream,
    ahead,
    behind,
    upToDate: error === null && ahead === 0 && behind === 0,
    latestRemoteCommit: latest.commit,
    latestRemoteSubject: latest.commitSubject,
    canFastForward: error === null && behind > 0 && ahead === 0 && !app.dirty,
    error,
  };
  remoteLastAt = Date.now();

  const bridge = await readRepoStatus(BRIDGE_DIR);
  return buildPayload(app, bridge, remoteCache);
}

/**
 * 手动触发远端检查：`git fetch --quiet origin`（8s 超时）后读 ahead / behind。
 * 10s 防抖 + 单飞锁：连点不会叠多次 fetch，直接回当前缓存视图。
 */
export async function checkRemoteUpdates(): Promise<VersionPayload> {
  if (remoteBusy) return remoteBusy;
  if (Date.now() - remoteLastAt < REMOTE_DEBOUNCE_MS) return getVersionInfo();

  remoteBusy = doCheckRemoteUpdates().finally(() => {
    remoteBusy = null;
  });
  return remoteBusy;
}
