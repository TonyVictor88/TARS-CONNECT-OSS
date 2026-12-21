// 安全版 Web Search / Fetch MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 安全设计：
// - 只暴露只读搜索与抓取工具。
// - 不暴露任何本地文件、命令执行、写操作。
// - 查询词做基础清洗：去 CQ 码、控制字符、超长截断。
// - 搜索：优先走 **DSH 同一路 DeepSeek 联网搜索**（src/web-search.js：同一端点/模型/
//   服务端 web_search 工具，凭据取 config/env/DSH 的 .credentials.yaml），
//   不可用时回退 Bing（RSS 优先）。搜索词不再默认发给 Bing。
// - `web_fetch` 仅允许 http/https：
//   - 禁止 URL 内嵌凭据；
//   - 禁止 localhost / .local / 私有 IP / 环回 / 链路本地 / CGNAT 等内网地址；
//   - 域名会先做 DNS 解析并检查全部解析结果，避免解析到内网；
//   - 手动跟随重定向，每一跳都重新校验；
//   - 响应体按字节流限量读取，避免超大响应拖垮进程。
// - 搜索结果/抓取结果仅作为“候选解释”，最终是否入库仍由控制台人工确认。
import path from 'node:path';
import { safeFetch } from './safe-fetch.js';
import { webSearch } from './web-search.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

/**
 * 项目根目录（用于读 config.json 的 webSearch 段）。
 *
 * 不能用 `import.meta.url`：离线测试会把本文件塞进 vm 上下文执行（那里没有 import.meta，
 * 直接是语法错误）。DSH 以 `node <本文件绝对路径>` 启动 MCP，所以 argv[1] 就是本文件；
 * 取它的上一级 `src/` 的父目录即可。取不到时退回 cwd（测试环境正好从仓库根运行）。
 */
function projectRoot() {
  try {
    const entry = String(process.argv[1] ?? '');
    if (entry) {
      const dir = path.dirname(path.resolve(entry));
      if (path.basename(dir) === 'src') return path.dirname(dir);
    }
  } catch {}
  return process.cwd();
}

function sanitizeQuery(query) {
  return String(query ?? '')
    // 去掉 CQ 码（[CQ:xxx]）
    .replace(/\[CQ:[^\]]*\]/gi, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

// ── 时间上下文 / SPA 壳识别 / 真浏览器指引（2026-11-22 · W-EGO-UPGRADE）────────────
// 为什么这几段写在本文件里而不是 import：离线单测把本文件塞进 vm 上下文跑（见
// scripts/test-audit-security-mcp.mjs 的 loadWebTools），那里只注入 safeFetch/webSearch/
// McpServer/z 等少数几个标识符 —— 新增 import 会被当成未定义标识。所以自带实现。
const QQ_BROWSER_HINT = '如目标站需要 JS 渲染或反爬拦截，可改用真浏览器工具 qq_browser（通过 qq_tool_call 传 action:"open" / "read" 打开并读取该页面）。';

/** 本机时间戳（UTC+8，精确到分钟 + 星期）。固定 +8 换算，不依赖 Intl 与机器时区。 */
function localStamp(now = new Date()) {
  const shifted = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const y = shifted.getUTCFullYear();
  const mo = pad(shifted.getUTCMonth() + 1);
  const d = pad(shifted.getUTCDate());
  const hh = pad(shifted.getUTCHours());
  const mi = pad(shifted.getUTCMinutes());
  const wk = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][shifted.getUTCDay()];
  return {
    stamp: y + '-' + mo + '-' + d + ' ' + hh + ':' + mi + ' ' + wk,
    iso: y + '-' + mo + '-' + d + 'T' + hh + ':' + mi + ':00+08:00',
    timeZone: 'UTC+8'
  };
}

/** 剥掉 script/style/标签后的「有效正文长度」——用来判「抓回来的只是个壳」。 */
function stripTags(html) {
  return String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// SPA / 反爬壳的特征词：__NEXT_DATA__、__NUXT__、react-root、ng-version、id="app"、
// 以及「enable JavaScript / 请开启 JavaScript」这类无脚本提示。
const SPA_MARKERS = /__next_data__|__nuxt__|data-reactroot|react-root|ng-version|id=["']app["']|enable\s*javascript|请(?:先)?开启\s*javascript|requires?\s+javascript/i;

/**
 * 判断抓回来的东西「看着成功、其实读不了」。
 * 返回一句原因（给模型看），不是壳则返回空串。
 */
function detectThinShell(result) {
  const status = Number(result?.statusCode || 0);
  // 反爬/限流最常见四种码：403 拒绝、412 风控、429 限流、503 盾页
  if ([403, 412, 429, 503].includes(status)) return 'HTTP ' + status + '（多半是反爬/限流拦截，不是正文）';
  const body = String(result?.body ?? '');
  if (!body) return '响应体为空';
  const text = stripTags(body);
  const hasScript = /<script[\s>]/i.test(body);
  if (text.length < 200 && hasScript && SPA_MARKERS.test(body)) {
    return '正文只有 ' + text.length + ' 字，且带脚本/SPA 标记 —— 内容要等 JS 渲染后才有';
  }
  return '';
}

const server = new McpServer({ name: 'web-search-safe', version: '0.2.1-r1' });

server.tool(
  'web_search',
  '只读联网搜索：优先使用与 DSH 相同的 DeepSeek 联网搜索（结果更准、不把群里的词发给搜索引擎广告网络），不可用时自动回退 Bing。返回标题/URL/摘要，不执行任何本地操作。适合查网络用语、梗、事实性问题和热点。',
  { query: z.string().describe('要搜索确认的网络用语/黑话/梗/事实性问题') },
  async ({ query }) => {
    const clean = sanitizeQuery(query);
    if (!clean) {
      return { content: [{ type: 'text', text: '查询词为空，已拒绝。' }], isError: true };
    }
    try {
      const result = await webSearch(clean, { root: projectRoot() });
      // 顺手带「现在几点/今天星期几」：模型最容易错的是相对日期（「今年」「本周」），
      // 时间戳精确到分钟 + UTC+8，跨机一致。原结果字段一律不动，只加字段。
      const stamp = localStamp();
      const payload = Object.assign({}, result, {
        searchedAt: stamp.stamp,
        searchedAtISO: stamp.iso,
        searchedTimeZone: stamp.timeZone
      });
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `搜索失败：${error?.message ?? error}\n${QQ_BROWSER_HINT}` }],
        isError: true,
      };
    }
  }
);

server.tool(
  'web_fetch',
  '只读抓取 HTTP(S) 网页正文，返回纯文本/HTML 前 50000 字符。禁止访问内网/本机地址，不执行任何本地操作。',
  { url: z.string().describe('要抓取的 http(s) URL') },
  async ({ url }) => {
    try {
      const result = await safeFetch(url);
      const thin = detectThinShell(result);
      if (thin) {
        // 抓到了但是个壳：明确让模型换真浏览器，别把空页面当事实用（任务书 #2）
        return {
          content: [{ type: 'text', text: JSON.stringify(Object.assign({}, result, {
            renderingHint: thin,
            hint: QQ_BROWSER_HINT,
            fetchedAt: localStamp().stamp
          }), null, 2) }]
        };
      }
      return { content: [{ type: 'text', text: JSON.stringify(Object.assign({}, result, { fetchedAt: localStamp().stamp }), null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `抓取失败：${error?.message ?? error}\n${QQ_BROWSER_HINT}` }],
        isError: true,
      };
      return {
        content: [{ type: 'text', text: `抓取失败：${error?.message ?? error}` }],
        isError: true,
      };
    }
  }
);

server.tool(
  'web_image_search',
  '用关键词找 Wikimedia Commons 的公开图片，返回可用于 qq_image 的图片直链、来源页和许可。只传公开关键词，不发送聊天记录或个人资料。分享时保留来源页，并按其许可注明作者。',
  { query: z.string().describe('公开图片主题或关键词'), limit: z.number().int().min(1).max(5).optional() },
  async ({ query, limit = 4 }) => {
    try {
      const clean = sanitizeQuery(query);
      if (!clean) throw new Error('缺少图片关键词');
      const url = new URL('https://commons.wikimedia.org/w/api.php');
      url.search = new URLSearchParams({
        action: 'query', generator: 'search', gsrsearch: clean, gsrnamespace: '6', gsrlimit: String(limit),
        prop: 'imageinfo', iiprop: 'url|mime|size|extmetadata', iiurlwidth: '640',
        iiextmetadatafilter: 'LicenseShortName|LicenseUrl', format: 'json', formatversion: '2'
      });
      const response = await safeFetch(url.href);
      if (response.statusCode !== 200 || response.truncated) throw new Error('图片搜索服务未返回完整结果');
      const payload = JSON.parse(response.body);
      if (payload.error) throw new Error('图片搜索服务返回错误');
      const results = (payload.query?.pages ?? []).sort((a, b) => a.index - b.index).flatMap((page) => {
        const info = page.imageinfo?.[0];
        if (!info || !/^image\/(jpeg|png|gif|webp)$/.test(info.mime)) return [];
        const usable = (value) => {
          try {
            const parsed = new URL(value);
            return parsed.protocol === 'https:' && !parsed.port && !parsed.username && !parsed.password
              && ['upload.wikimedia.org', 'thumb.wikimedia.org'].includes(parsed.hostname);
          } catch { return false; }
        };
        const imageUrl = info.size <= 5 * 1024 * 1024 && usable(info.url) ? info.url : info.thumburl;
        if (!usable(imageUrl) || !Number.isSafeInteger(page.pageid) || page.pageid < 1) return [];
        return [{ title: page.title, imageUrl, sourcePage: `https://commons.wikimedia.org/?curid=${page.pageid}`,
          license: String(info.extmetadata?.LicenseShortName?.value ?? '').slice(0, 100) }];
      });
      return { content: [{ type: 'text', text: JSON.stringify({ results }) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `图片搜索失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

await server.connect(new StdioServerTransport());
