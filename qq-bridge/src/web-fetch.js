// 抓网页正文（纯模块，只依赖 node 内置能力）。
//
// 用途：QQ 里有人甩链接时，上层把 URL 丢进来换一段**纯文本正文**，
// 这样 agent 不需要"眼睛"也能读到网页内容。
//
// 安全红线（顺序即实现顺序，缺一条就等于开了后门）：
//   1. 只允许 http/https —— file: / javascript: / data: 一律拒
//   2. SSRF：先查主机名字面量（环回 / 私有 / 链路本地 / CGNAT / .local / 裸主机名），
//      再对域名做 DNS 解析，**所有** A/AAAA 记录一起校验（防"域名指向内网"）
//   3. 重定向自己跟（redirect:'manual'），每一跳都重新过 1、2（含重新解析 DNS），最多 3 跳
//   4. 大小与时间双上限：流式读取按字节截断，AbortSignal.timeout 兜总时长
//   5. 只收文本类型；图片/视频/PDF 直接拒
//   6. 永不返回原始 HTML —— 一定走正文抽取
//
// 已知边界（有意接受）：解析结果只用于**校验**，没有钉给 socket（Node 内置 fetch 做不到，
// 要换 undici Agent 才能 pin）。所以"解析 → 校验 → 真正连接"之间存在 TOCTOU 窗口，
// 理论上 DNS rebinding 仍可绕过。本工具面向"群友在群里发链接"这一场景，接受该残余风险。
import dns from 'node:dns';
import net from 'node:net';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const TEXT_TYPES = new Set(['text/plain', 'application/json']);
const MAX_REDIRECTS = 3;
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) qq-bridge-link-preview/1.0';

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 从 ::ffff:7f00:1 这类 IPv4-mapped 写法里还原出点分十进制，否则返回 null。 */
function embeddedV4(host) {
  const dotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const n = (parseInt(hex[1], 16) << 16) + parseInt(hex[2], 16);
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }
  return null;
}

function stripBrackets(hostname) {
  const raw = String(hostname || '').toLowerCase();
  return raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
}

/**
 * 判定**单个 IP 字面量**（IPv4 / IPv6）。字面量入参与 DNS 解析结果共用这一套规则，
 * 避免两条判定路径各写一份、日后只改一边。
 * @returns {string|null} 拒绝原因；null 表示是公网地址
 *
 * allowLoopback 是**测试专用**的逃生门：只放行 127.0.0.0/8、::1，
 * 私有/链路本地/CGNAT 段即使开着也照样拒 —— 否则一次测试开关就能扒内网。
 */
export function checkAddress(ip, { allowLoopback = false } = {}) {
  const host = stripBrackets(ip);
  if (!host) return '地址为空';

  const family = net.isIP(host);
  if (family === 4) {
    const p = host.split('.').map(Number);
    if (p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return '非法 IPv4 地址';
    if (p[0] === 127) return allowLoopback ? null : '禁止访问环回地址';
    if (p[0] === 10) return '禁止访问私有地址';
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return '禁止访问私有地址';
    if (p[0] === 192 && p[1] === 168) return '禁止访问私有地址';
    if (p[0] === 0) return '禁止访问保留地址';
    if (p[0] === 169 && p[1] === 254) return '禁止访问链路本地地址';
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return '禁止访问运营商级 NAT 地址';
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return '禁止访问保留地址';
    if (p[0] >= 224) return '禁止访问保留地址';
    return null;
  }

  if (family === 6) {
    if (host === '::1') return allowLoopback ? null : '禁止访问环回地址';
    if (host === '::') return '禁止访问 IPv6 未指定地址';
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return '禁止访问 IPv6 唯一本地地址';
    if (/^fe[89ab][0-9a-f]:/.test(host)) return '禁止访问 IPv6 链路本地地址';
    const mapped = embeddedV4(host);
    if (mapped) return checkAddress(mapped, { allowLoopback });
    return null;
  }

  return '非法 IP 地址';
}

/** 主机名是否已经是 IP 字面量（是的话不需要浪费一次 DNS 查询）。 */
function isIpLiteral(hostname) {
  return net.isIP(stripBrackets(hostname)) !== 0;
}

/**
 * 主机名的**字面量**判定（不发 DNS）。
 * @returns {string|null} 拒绝原因；null 表示"字面量没问题，还需解析再判一次"
 */
function checkHostLiteral(hostname, allowLoopback) {
  const raw = String(hostname || '').toLowerCase();
  if (!raw) return '主机名为空';
  const host = stripBrackets(raw);

  if (net.isIP(host) !== 0) return checkAddress(host, { allowLoopback });

  // 非 IP 字面量：剩下的是域名
  if (host === 'localhost' || host.endsWith('.localhost')) return allowLoopback ? null : '禁止访问 localhost';
  if (host.endsWith('.local')) return '禁止访问 .local 域名';
  if (!host.includes('.')) return '禁止访问裸主机名';
  return null;
}

/** 协议 + 主机字面量双重校验。返回 { error } 或 { url, hostname, isIp }；DNS 校验由调用方补。 */
export function inspectUrl(input, { allowLoopback = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(input ?? ''));
  } catch {
    return { error: '非法 URL' };
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return { error: `不支持的协议: ${parsed.protocol.replace(':', '')}` };
  if (parsed.username || parsed.password) return { error: '不允许带认证信息的 URL' };
  const hostError = checkHostLiteral(parsed.hostname, allowLoopback);
  if (hostError) return { error: hostError };
  return { url: parsed.toString(), hostname: parsed.hostname, isIp: isIpLiteral(parsed.hostname) };
}

/** 让 DNS 查询也受总超时约束（dns.promises 不接受 AbortSignal，只能 race）。 */
function raceWithSignal(promise, signal) {
  if (!signal || typeof signal.addEventListener !== 'function') return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * 解析域名并校验**每一条** A/AAAA 记录。
 * @returns {Promise<string|null>} 拒绝原因；null 表示所有记录都是公网地址
 *
 * 只校验不钉住的说明见文件头。这里 `all: true` 是必须的：一条域名同时挂公网与 192.168.x
 * 时，只查第一条就等于给内网留了后门。
 *
 * 导出给 video.js 复用（yt-dlp 那条 SSRF 判据）：那边只做字符串判断，域名解析到
 * 127.0.0.1 就能穿过，等于第二份会漂移的实现 —— 所以宁可 export 出来共用一套。
 */
export async function resolveAndCheck(hostname, allowLoopback, signal) {
  const host = stripBrackets(hostname);
  let records;
  try {
    records = await raceWithSignal(dns.promises.lookup(host, { all: true, verbatim: true }), signal);
  } catch (err) {
    const name = err?.name || '';
    if (name === 'TimeoutError' || name === 'AbortError') return '域名解析失败: 请求超时';
    const code = err?.code || err?.message || '未知错误';
    return `域名解析失败: ${String(code).slice(0, 120)}`;
  }
  const list = Array.isArray(records) ? records : (records ? [records] : []);
  if (!list.length) return '域名解析失败: 无 A/AAAA 记录';
  for (const record of list) {
    const address = String(record?.address || '');
    if (!address) return '域名解析失败: 记录缺少地址';
    const denied = checkAddress(address, { allowLoopback });
    if (denied) {
      // 统一口径：调用方只关心"这个域名最终指向了不该去的地方"
      return `目标域名解析到内网地址(${address})`;
    }
  }
  return null;
}

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos|nbsp|ensp|emsp|middot|hellip|mdash|ndash|ldquo|rdquo|lsquo|rsquo|copy|reg|trade);/g, (m, body) => {
      const named = {
        amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ',
        middot: '·', hellip: '…', mdash: '—', ndash: '–', ldquo: '“', rdquo: '”',
        lsquo: '‘', rsquo: '’', copy: '©', reg: '®', trade: '™',
      };
      if (body[0] === '#') {
        const hex = body[1] === 'x' || body[1] === 'X';
        const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ' ';
        try { return String.fromCodePoint(code); } catch { return ' '; }
      }
      return named[body] ?? m;
    });
}

/** 从 HTML 里抽标题（<title> 优先，退到 og:title）。 */
function extractTitle(html) {
  const t = html.match(/<title\b[^>]*>([\s\S]{0,2000}?)<\/title\s*>/i);
  if (t) {
    const s = decodeEntities(t[1].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (s) return s.slice(0, 300);
  }
  const og = html.match(/<meta\b[^>]*property\s*=\s*["']og:title["'][^>]*content\s*=\s*["']([^"']{1,500})["']/i)
    || html.match(/<meta\b[^>]*content\s*=\s*["']([^"']{1,500})["'][^>]*property\s*=\s*["']og:title["']/i);
  return og ? decodeEntities(og[1]).replace(/\s+/g, ' ').trim().slice(0, 300) : '';
}

/**
 * HTML → 纯文本正文。
 * 顺序：先摘 title → 砍掉 script/style 等不可读段 → 优先 article/main，退化 body → 剥标签 → 折叠空白。
 * 之所以先摘 title：砍 script/style 时不会误伤，但 body 范围从 html 里取，title 在 head 里，必须提前拿。
 */
export function htmlToText(html, maxChars = 8000) {
  const src = String(html ?? '');
  const title = extractTitle(src);

  let s = src.replace(/<!--[\s\S]*?-->/g, ' ');
  // script/style/noscript/svg/iframe/template 整段丢弃（含未闭合的尾巴）
  s = s.replace(/<(script|style|noscript|svg|iframe|template|canvas|object)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<(script|style|noscript|svg|iframe|template)\b[^>]*>[\s\S]*$/gi, ' ');

  const region = (tag) => {
    const m = s.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}\\s*>`, 'i'));
    return m ? m[1] : '';
  };
  let main = region('article') || region('main');
  if (!main) {
    // 退化到 body 时先剥掉成片的导航/侧栏/页眉页脚，否则正文全被菜单淹没
    main = (region('body') || s).replace(/<(nav|aside|header|footer|form)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  }

  // 块级标签转行，避免整页被压成一坨
  let text = main
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|ul|ol|tr|td|th|h[1-6]|section|article|main|header|footer|blockquote|pre|figure|table)\s*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n');
  text = text.replace(/<[^>]*>/g, ' ');
  text = decodeEntities(text);
  text = text
    .replace(/[\t\f\v\r\u00a0\u2000-\u200b\u3000]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .replace(/ {2,}/g, ' ')
    .trim();

  const limit = Math.max(1, Math.floor(maxChars));
  if (text.length > limit) {
    let cut = limit;
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // 别切半个 emoji
    return { title, text: text.slice(0, cut), truncated: true };
  }
  return { title, text, truncated: false };
}

function charsetOf(contentType) {
  const m = String(contentType || '').match(/charset\s*=\s*"?([\w.:-]+)/i);
  return m ? m[1].toLowerCase() : 'utf-8';
}

function decodeBody(buffer, contentType) {
  const charset = charsetOf(contentType);
  try {
    return new TextDecoder(charset, { fatal: false }).decode(buffer);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  }
}

/** 流式读取，最多 maxBytes 字节；返回 { buffer, clipped }。 */
async function readCapped(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    const clipped = buf.length > maxBytes;
    return { buffer: clipped ? buf.subarray(0, maxBytes) : buf, clipped };
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let clipped = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      const room = maxBytes - total;
      if (value.byteLength > room) {
        chunks.push(Buffer.from(value.subarray(0, Math.max(0, room))));
        total += Math.max(0, room);
        clipped = true;
        break;
      }
      chunks.push(Buffer.from(value));
      total += value.byteLength;
      if (total >= maxBytes) {
        // 刚好读满：再探一次才知道后面还有没有字节（否则会把"正好等长"误报成截断）
        const next = await reader.read();
        if (!next.done && next.value && next.value.byteLength) clipped = true;
        break;
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* 已经读完/已断开 */ }
  }
  return { buffer: Buffer.concat(chunks, total), clipped };
}

async function discardBody(response) {
  try {
    if (response.body && typeof response.body.cancel === 'function') await response.body.cancel();
    else if (response.body && typeof response.body.getReader === 'function') await response.body.getReader().cancel();
  } catch { /* 忽略：只是为了尽快释放连接 */ }
}

/**
 * 抓一个网页并返回正文纯文本。**永不抛异常**。
 * @param {string} url
 * @param {{maxChars?:number,timeoutMs?:number,maxBytes?:number,allowLoopback?:boolean}} opts
 *   allowLoopback 仅供本地测试（127.0.0.1 / ::1 / localhost），生产调用方一律不要传。
 * @returns {Promise<{ok:true,url:string,finalUrl:string,status:number,title:string,text:string,truncated:boolean,contentType:string}|{ok:false,error:string}>}
 */
export async function fetchPageText(url, opts = {}) {
  const maxChars = positiveInt(opts.maxChars, 8000);
  const timeoutMs = positiveInt(opts.timeoutMs, 12000);
  const maxBytes = positiveInt(opts.maxBytes, 2_000_000);
  const allowLoopback = opts.allowLoopback === true;
  const original = String(url ?? '').trim();
  if (!original) return { ok: false, error: '缺少 URL' };

  // 整条链路共用一个超时信号：重定向 + 读响应体都在预算内，避免"每跳 12s"叠成 48s。
  const signal = AbortSignal.timeout(timeoutMs);
  const timeoutError = () => ({ ok: false, error: `请求超时(${timeoutMs}ms)` });
  const netError = (err) => {
    const name = err?.name || '';
    if (name === 'TimeoutError' || name === 'AbortError') return timeoutError();
    const msg = String(err?.cause?.message || err?.message || err || '未知错误').slice(0, 200);
    return { ok: false, error: `请求失败: ${msg}` };
  };

  let current = original;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const checked = inspectUrl(current, { allowLoopback });
      if (checked.error) return { ok: false, error: checked.error };
      current = checked.url;

      // 域名要解析后再判一次：字面量干净不代表 A 记录干净（群友可以把域名指向 192.168.x）
      if (!checked.isIp) {
        const dnsDenied = await resolveAndCheck(checked.hostname, allowLoopback, signal);
        if (dnsDenied) return { ok: false, error: dnsDenied };
      }

      let response;
      try {
        response = await globalThis.fetch(current, {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers: {
            'user-agent': DEFAULT_UA,
            accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.1',
            'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          },
        });
      } catch (err) {
        return netError(err);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await discardBody(response);
        if (!location) return { ok: false, error: `HTTP ${response.status} 重定向缺少 Location` };
        if (hop === MAX_REDIRECTS) return { ok: false, error: `重定向次数超过 ${MAX_REDIRECTS}` };
        let next;
        try {
          next = new URL(location, current).toString();
        } catch {
          return { ok: false, error: '重定向目标非法' };
        }
        // 下一跳在循环顶部重新过协议 + 主机校验
        current = next;
        continue;
      }

      if (response.status < 200 || response.status >= 300) {
        await discardBody(response);
        return { ok: false, error: `HTTP ${response.status}` };
      }

      const contentType = String(response.headers.get('content-type') || '').trim();
      const mime = contentType.split(';')[0].trim().toLowerCase();
      // 缺 content-type 的站点不少，交给正文抽取兜底；明确声明了非文本类型的直接拒。
      if (mime && !HTML_TYPES.has(mime) && !TEXT_TYPES.has(mime)) {
        await discardBody(response);
        return { ok: false, error: `不支持的内容类型: ${mime}` };
      }

      const { buffer, clipped } = await readCapped(response, maxBytes);
      if (!buffer.length) return { ok: false, error: '响应内容为空' };
      const body = decodeBody(buffer, contentType);

      if (HTML_TYPES.has(mime) || (!mime && /<html|<body|<title/i.test(body))) {
        const { title, text, truncated } = htmlToText(body, maxChars);
        return {
          ok: true,
          url: original,
          finalUrl: current,
          status: response.status,
          title,
          text,
          truncated: truncated || clipped,
          contentType,
        };
      }

      // text/plain、application/json：正文本身就是文本，只做长度截断
      let text = body.trim();
      let truncated = clipped;
      if (text.length > maxChars) {
        text = text.slice(0, maxChars);
        truncated = true;
      }
      return {
        ok: true,
        url: original,
        finalUrl: current,
        status: response.status,
        title: '',
        text,
        truncated,
        contentType,
      };
    }
    return { ok: false, error: `重定向次数超过 ${MAX_REDIRECTS}` };
  } catch (err) {
    return netError(err);
  }
}

export default fetchPageText;
