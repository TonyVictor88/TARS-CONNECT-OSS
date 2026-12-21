// 接梗 WIKI（GengWiki）黑话词典只读查询。
//
// 定位：slang（黑话）研究的第一优先级数据源。研究一个候选词条时先在这里查，
// 命中就直接落解释，不再调 LLM / 联网搜索；未命中才退回原有 web_search 流程。
//
// 约束：
// - 只读、无副作用：不写任何文件、不调任何写接口。
// - Key 只从 process.env.GENGWIKI_API_KEY 读，绝不落日志/报错/状态文件。
// - 任何网络/超时/解析错误都收敛成 { hit:false, reason }，绝不向上抛异常。

const GENGWIKI_BASE = 'https://api.gengwiki.com/v1';

function normalizeTerm(term) {
  return String(term ?? '').trim();
}

function slugOf(item) {
  return String(item?.slug ?? item?.title ?? '').trim();
}

function aliasList(item) {
  return Array.isArray(item?.aliases) ? item.aliases.map((a) => String(a ?? '').trim()).filter(Boolean) : [];
}

// 标题或别名与词条完全相等（精确匹配，优先）。
function isExactMatch(item, term) {
  const title = String(item?.title ?? '').trim();
  return title === term || aliasList(item).includes(term);
}

// 标题或别名包含词条（包含匹配，兜底）。
function isLooseMatch(item, term) {
  const title = String(item?.title ?? '').trim();
  return title.includes(term) || aliasList(item).some((a) => a.includes(term));
}

function shapeHit(item, term) {
  const slug = slugOf(item) || term;
  // 接口没有稳定的独立示例字段：example / quote / usage_example / examples 都探一遍，
  // 都拿不到就留空串，绝不编造。
  const rawExample = item.example ?? item.quote ?? item.usage_example ?? item.examples ?? '';
  const example = Array.isArray(rawExample) ? rawExample.map(String) : String(rawExample ?? '').trim();
  return {
    hit: true,
    source: `gengwiki:${slug}`,
    meaning: String(item.summary ?? '').trim(),
    usage: String(item.usage_scenario ?? '').trim(),
    example,
    categories: Array.isArray(item.categories) ? item.categories.map(String) : [],
    heat: Number(item.heat) || 0,
    sources: [`gengwiki:${slug}`],
  };
}

async function fetchJson(url, token, timeoutMs) {
  const res = await fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function toList(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.items)) return data.items;
  return [];
}

/**
 * 查询单个黑话/梗词条。
 *
 * @param {string} term 候选词条
 * @param {{ limit?:number, timeoutMs?:number }} [options]
 * @returns {Promise<{hit:true,source:string,meaning:string,usage:string,example:(string|string[]),categories:string[],heat:number,sources:string[]}
 *          | {hit:false,reason:string}>}
 *
 * 判定顺序：
 *  1. /v1/memes/search?q=...：命中取 heat 最高的一条。该搜索只覆盖 Key 关联的梗，
 *     当前组合为 0 梗时恒返回 []，这是预期行为，不算失败。
 *  2. 第一段为空或异常：回退 /v1/trending?limit=20，标题/别名精确匹配优先、包含匹配兜底。
 *  3. 两路都未命中 → { hit:false, reason:'not-found' }；网络/超时 → { hit:false, reason:'error:<msg>' }。
 */
export async function lookupGengWiki(term, { limit = 3, timeoutMs = 8000 } = {}) {
  const normalized = normalizeTerm(term);
  if (!normalized) return { hit: false, reason: 'not-found' };

  const token = String(process.env.GENGWIKI_API_KEY ?? '').trim();
  if (!token) return { hit: false, reason: 'error:no-api-key' };

  // 第一段：Key 关联梗范围内检索。
  let searchFailed = false;
  try {
    const qs = new URLSearchParams({ q: normalized, limit: String(limit) });
    const data = await fetchJson(`${GENGWIKI_BASE}/memes/search?${qs}`, token, timeoutMs);
    const list = toList(data);
    if (list.length) {
      const best = [...list].sort((a, b) => (Number(b?.heat) || 0) - (Number(a?.heat) || 0))[0];
      return shapeHit(best, normalized);
    }
  } catch {
    searchFailed = true; // 检索段异常不中断，继续 trending 兜底
  }

  // 第二段：全站热门榜兜底。
  try {
    const data = await fetchJson(`${GENGWIKI_BASE}/trending?limit=20`, token, timeoutMs);
    const list = toList(data);
    const exact = list.filter((it) => isExactMatch(it, normalized));
    const pool = exact.length ? exact : list.filter((it) => isLooseMatch(it, normalized));
    if (pool.length) {
      const best = [...pool].sort((a, b) => (Number(b?.heat) || 0) - (Number(a?.heat) || 0))[0];
      return shapeHit(best, normalized);
    }
    return { hit: false, reason: 'not-found' };
  } catch (error) {
    const msg = error?.message ?? String(error ?? 'unknown');
    return { hit: false, reason: `error:${msg}` };
  }
}
