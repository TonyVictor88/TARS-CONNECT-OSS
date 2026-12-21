// archive · 存档。GET 本机直读归档目录；本地源不可用返回固定离线形状，不回落老面板。
// 写动作（备份 / 校验 / 恢复 / 删除 / 导出）统一由核心路由 POST /api/archive 接管，此处不再挂占位 501。
import { __w12Test, getArchiveList } from '../../server/data/local/archive.ts';

export const pageMeta = { sub: '持续备份 · P3 接入', icon: 'archive', stage: 'P3', featureIds: ['continuityBackup'] };

/**
 * W180-B：范围清单取「人格档真实拷贝计划的聚合」，不另建白名单。
 * 真源仍是 server/data/local/archive.ts 的 PERSONA_DIR_SOURCES / PERSONA_FILE_SOURCES：
 * 新增插件目录自动出现在清单里，这里只做分组与展示，不重复定义范围。
 */
const SCOPE_LABELS: Record<string, { label: string; type: 'dir' | 'file' }> = {
  persona: { label: '人格设定', type: 'dir' },
  home: { label: '主页数据（情绪 / 角色 / 语音 / 配置）', type: 'dir' },
  state: { label: '运行状态', type: 'dir' },
  refs: { label: '引用资料', type: 'dir' },
  plugins: { label: '插件', type: 'dir' },
  workspace: { label: '工作区技能', type: 'dir' },
  VIVIAN: { label: '人格入口配置', type: 'file' },
};

/** 范围扫描要 stat 整棵插件树，按 TTL 缓存，避免面板轮询把事件循环拖住。 */
const SCOPE_CACHE_TTL_MS = 5 * 60 * 1000;

type ScopeRow = {
  id: string;
  label: string;
  type: 'dir' | 'file';
  files: number;
  bytes: number;
  /** 落在 node_modules 下的件数与体积：人格档当前不做依赖剔除，单列出来让用户看得见。 */
  depsFiles: number;
  depsBytes: number;
};

let scopeCache: { at: number; value: Record<string, unknown> } | null = null;

function buildScopeSummary(): Record<string, unknown> {
  const nowMs = Date.now();
  if (scopeCache && nowMs - scopeCache.at < SCOPE_CACHE_TTL_MS) return scopeCache.value;

  const { entries, skipped, excluded } = __w12Test.collectPersonaEntries();
  const rows = new Map<string, ScopeRow>();
  for (const entry of entries) {
    const name = String(entry.name || '');
    const slash = name.indexOf('/');
    const head = slash === -1 ? name.replace(/\.[^./]+$/, '') : name.slice(0, slash);
    const meta = SCOPE_LABELS[head] || { label: head, type: slash === -1 ? 'file' as const : 'dir' as const };
    const row = rows.get(head) || {
      id: head,
      label: meta.label,
      type: meta.type,
      files: 0,
      bytes: 0,
      depsFiles: 0,
      depsBytes: 0,
    };
    const size = Number(entry.size) || 0;
    row.files += 1;
    row.bytes += size;
    if (name.includes('/node_modules/')) {
      row.depsFiles += 1;
      row.depsBytes += size;
    }
    rows.set(head, row);
  }

  const items = [...rows.values()].sort((a, b) => (b.bytes - a.bytes) || (b.files - a.files));
  const totals = {
    modules: items.length,
    files: entries.length,
    bytes: items.reduce((n, it) => n + it.bytes, 0),
    depsFiles: items.reduce((n, it) => n + it.depsFiles, 0),
    depsBytes: items.reduce((n, it) => n + it.depsBytes, 0),
  };

  const value = {
    ok: true,
    // 清单来源：人格档（默认轻量档）白名单 + 单文件源的真实拷贝计划。
    source: 'persona',
    /* W180-A 的服务端字段未就绪时由本文件兜底聚合，标记出来便于对照两处口径。 */
    fallback: true,
    at: new Date(nowMs).toISOString(),
    totals,
    items,
    skipped: skipped.length,
    credentialsExcluded: excluded.filter((x) => x.reason === 'credential_excluded').length,
  };
  scopeCache = { at: nowMs, value };
  return value;
}

/** 范围清单失败不能拖垮批次列表：退回 `ok:false`，前端按「旧响应缺省」处理。 */
function safeScopeSummary(): Record<string, unknown> {
  try {
    return buildScopeSummary();
  } catch {
    return { ok: false, error: 'scope_unavailable', items: [] };
  }
}

export default {
  async register(ctx) {
    ctx.addRoute('GET', '/api/archive', async (req, res) => {
      try {
        const r = getArchiveList();
        /* W180-A 在 archive.ts 落 discoveredScopes 后以服务端为准；此处只做缺失兜底，
           避免同一语义两处真源：上游一有就整段透传，不再本地拼。 */
        const upstream = r && typeof r.discoveredScopes === 'object' && r.discoveredScopes !== null
          ? r.discoveredScopes as Record<string, unknown>
          : null;
        ctx.json(res, 200, { ...r, discoveredScopes: upstream || safeScopeSummary() });
      } catch {
        ctx.json(res, 200, { ok: false, error: 'local_source_unavailable', items: [] });
      }
    }, { readOnly: true, timeoutMs: 8000 });
  }
};
