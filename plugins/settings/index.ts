// settings · 诊断自检（只读）+ 版本信息（只读）+ 手动检查远端更新（写门）。
// 自检走本机探活 + 看守账本直读；版本信息走 server/data/local/version.ts 唯一真源。
// 本地源不可用返回固定离线形状，不回落老代理。文案常量逐字保留，不改前端。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runSelfCheck } from '../../server/data/local/selfcheck.ts';
import { getVersionInfo, checkRemoteUpdates } from '../../server/data/local/version.ts';

export const pageMeta = { sub: '运行信息 · 接口 · 开关 · 诊断', icon: 'gear', stage: 'now', featureIds: [] };

/** vivian 本地包清单（只读、不联网）；与主仓版本分槽展示。 */
function readVivianVersion() {
  try {
    const pkgPath = fileURLToPath(new URL('../../vivian/plugins/dsh-superagent-vivian/package.json', import.meta.url));
    const raw = JSON.parse(readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || typeof raw !== 'object') return null;
    const packageName = typeof raw.name === 'string' ? raw.name : null;
    const version = typeof raw.version === 'string' ? raw.version : null;
    if (!packageName || !version) return null;
    return { name: 'dsh-superagent-vivian', packageName, version, available: true };
  } catch {
    return null;
  }
}

/** 版本源异常时的兜底形状：键位与 VersionPayload 对齐、值置空，前端按「未知」展示。 */
function versionUnavailable() {
  return {
    ok: false,
    error: 'version_unavailable',
    service: null,
    version: null,
    contractVersion: null,
    capabilities: [],
    bootShortCommit: null,
    bootCommit: null,
    bootAt: null,
    needsRestart: false,
    app: null,
    bridge: null,
    vivian: null,
    remote: null,
  };
}

export default {
  async register(ctx) {
    ctx.addRoute('GET', '/api/selfcheck', async (req, res) => {
      try {
        const r = await runSelfCheck();
        ctx.json(res, 200, r);
      } catch {
        ctx.json(res, 200, { ok: false, error: 'local_source_unavailable', items: [] });
      }
    }, { readOnly: true, cacheMs: 2500, timeoutMs: 8000 });

    // 版本信息：只读、不联网。git 失败由 version.ts 内部兜底成 available:false，本路由不因异常 500。
    ctx.addRoute('GET', '/api/version', async (req, res) => {
      try {
        const info = await getVersionInfo();
        ctx.json(res, 200, { ok: true, ...info, vivian: readVivianVersion() });
      } catch {
        ctx.json(res, 200, versionUnavailable());
      }
    }, { readOnly: true, cacheMs: 2500, timeoutMs: 5000 });

    // 手动检查更新：唯一联网出口（git fetch），只在用户显式点击时调；只做只读比对，不自动升级、不写盘。
    ctx.addRoute('POST', '/api/version/check', async (req, res) => {
      try {
        const info = await checkRemoteUpdates();
        ctx.json(res, 200, { ok: true, ...info, vivian: readVivianVersion() });
      } catch {
        ctx.json(res, 200, { ok: false, error: 'check_failed' });
      }
    }, { readOnly: false, timeoutMs: 12000 });
  }
};
