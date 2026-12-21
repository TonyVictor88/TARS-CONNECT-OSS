// 只读 HTTP(S) 安全抓取工具：供 qq-bridge / MCP 共用。
// 设计目标与 mcp-web-search-safe 一致：
// - 仅 http/https
// - 禁止 localhost / .local / 私有 IP / 环回 / 链路本地 / CGNAT 等内网地址
// - 域名先 DNS 解析并检查全部解析结果，避免 DNS rebinding
// - 手动跟随重定向，每一跳重新校验
// - 响应体限量读取，每次请求有包含响应体的总时限
import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { StringDecoder } from 'node:string_decoder';

// 解析器/公网核验器做成可替换的两处，单测才能完全离线跑（绝不靠真实外网）。
let dnsLookup = dns.promises.lookup;
let verifyPublicDnsFn = null;

/** 测试专用：替换本地 DNS 解析器；传 null 恢复真实解析。 */
export function _setDnsLookupForTest(fn) {
  dnsLookup = typeof fn === 'function' ? fn : dns.promises.lookup;
}

/** 测试专用：替换「上游公共 DNS 核验」实现；传 null 恢复默认 DoH。 */
export function _setUpstreamDnsVerifierForTest(fn) {
  verifyPublicDnsFn = typeof fn === 'function' ? fn : null;
}

/** 兼容别名（任务书里的名字）。 */
export const _setPublicDnsVerifierForTest = _setUpstreamDnsVerifierForTest;

/** 严格模式：显式 TARS_SAFE_FETCH_STRICT_FAKE_IP=1 时退回旧的「纯白名单」口径。 */
function strictFakeIpMode() {
  return String(process.env.TARS_SAFE_FETCH_STRICT_FAKE_IP || '').trim() === '1';
}

// 压缩响应的兜底通道。请求头已显式要求 `accept-encoding: identity`，但实测 B 站这类
// 站点会**无视**它照旧回 gzip —— 所以必须能自己解，否则拿到的是压缩字节当 UTF-8 解出的乱码。
const MAX_ENCODED_BYTES = 8 * 1024 * 1024;
const MAX_DECODED_BYTES = 16 * 1024 * 1024;

function decompressOnce(buffer, encoding) {
  const options = { maxOutputLength: MAX_DECODED_BYTES };
  if (encoding === 'gzip' || encoding === 'x-gzip') return zlib.gunzipSync(buffer, options);
  if (encoding === 'br') return zlib.brotliDecompressSync(buffer, { maxOutputLength: MAX_DECODED_BYTES });
  if (encoding === 'deflate') {
    try {
      return zlib.inflateSync(buffer, options);
    } catch {
      // 有的服务器把 raw deflate 也标成 deflate（少了 zlib 头），再试一次裸流解压。
      return zlib.inflateRawSync(buffer, options);
    }
  }
  throw new Error(`不支持的 content-encoding: ${encoding}`);
}

/**
 * 按 `Content-Encoding` 解压响应体；多个编码按逗号拆开**逆序**解（`gzip, br` = 先 br 再 gzip）。
 * 失败绝不抛：退回原始 buffer（至少还有原文可看），并在 stderr 记一条日志。
 * 日志必须走 stderr —— MCP server 的 stdout 是协议通道，写日志会毁掉会话。
 * @param {Buffer} buffer 原始响应体
 * @param {string} contentEncoding 响应头 content-encoding
 * @returns {{ buffer: Buffer, decoded: boolean }}
 */
export function decodeResponseBody(buffer, contentEncoding) {
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  const header = String(contentEncoding ?? '').trim().toLowerCase();
  const encodings = header.split(',').map((part) => part.trim()).filter((part) => part && part !== 'identity');
  if (!encodings.length) return { buffer: raw, decoded: false };
  let body = raw;
  try {
    for (let i = encodings.length - 1; i >= 0; i -= 1) body = decompressOnce(body, encodings[i]);
    return { buffer: body, decoded: true };
  } catch (error) {
    try {
      process.stderr.write(`[web] 解压失败 encoding=${header}：${error?.message ?? error}\n`);
    } catch {}
    return { buffer: raw, decoded: false };
  }
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function ipv4FromLast32(lower) {
  const parts = String(lower || '').split(':');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(last)) return last;
  if (/^[0-9a-f]{1,4}$/.test(secondLast) && /^[0-9a-f]{1,4}$/.test(last)) {
    const num = (parseInt(secondLast, 16) << 16) + parseInt(last, 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function parseEmbeddedIpv4(h) {
  const lower = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower.includes(':')) return null;
  const dotted = lower.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const m = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const num = (parseInt(m[1], 16) << 16) + parseInt(m[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  // 兼容 ::ffff:0:7f00:1、::ffff:0:c0a8:101、::c0a8:101 等非规范 IPv4-mapped/compatible 写法。
  if (lower.startsWith('::ffff:') || lower.startsWith('::')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  // NAT64 前缀（64:ff9b::/96 与 64:ff9b:1::/48）内嵌 IPv4，例如 64:ff9b::c0a8:101 -> 192.168.1.1
  if (lower.startsWith('64:ff9b')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  const nat64 = lower.match(/^64:ff9b:(?:::)?(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i);
  if (nat64) {
    if (nat64[3]) return nat64[3];
    const num = (parseInt(nat64[1], 16) << 16) + parseInt(nat64[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

/**
 * 本机代理是全局 TUN（2026-11-18 实测：api.deepseek.com / QQ CDN / baidu / example.com 全部解析到
 * 198.18.0.x）。198.18.0.0/15 是 Fake-IP 的落点，**不是**内网；但它同时是 RFC 2544 保留段，
 * 所以只对「受信上游域名」放行，其余域名照旧拦。
 *
 * 为什么这不引入 SSRF 洞：
 *  · 名单是代码常量 + 环境变量，**请求方控制不到**；
 *  · 真内网段一条没放开：10/8、127/8、0/8、169.254/16、172.16/12、192.168/16、100.64/10、
 *    192.0.0/24、224/4、::1、fc00::/7、fe80::/10 仍由 isPrivateIp 拦；
 *  · IP 字面量形式（http://198.18.0.50/）不可能是「受信域名」，单独拦；
 *  · 非受信域名即使被 DNS 投毒成 198.18.x 也拦 —— 攻击者能控域名，控不到这张表。
 */
const DEFAULT_TRUSTED_UPSTREAM_HOSTS = [
  'api.deepseek.com',
  // QQ 图片 / 表情 / 媒体 CDN（本机 TUN Fake-IP 198.18.0.x 下同样需要放行域名解析结果）
  'multimedia.nt.qq.com.cn',
  'nt.qq.com.cn',
  'gxh.vip.qq.com',
  'qpic.cn',
  'qlogo.cn',
  'gtimg.cn',
];
const COMMONS_PUBLIC_HOSTS = new Set(['commons.wikimedia.org', 'upload.wikimedia.org', 'thumb.wikimedia.org']);
const TRUSTED_UPSTREAM_HOSTS = (() => {
  const extra = String(process.env.TARS_TRUSTED_UPSTREAM_HOSTS || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return new Set(DEFAULT_TRUSTED_UPSTREAM_HOSTS.concat(extra));
})();

/** 是不是本机代理的 Fake-IP 段（198.18.0.0/15）。纯函数，便于自测。 */
export function isFakeIpAddress(ip) {
  const h = String(ip || '').trim();
  if (net.isIP(h) !== 4) return false;
  const parts = h.split('.').map(Number);
  return parts[0] === 198 && parts[1] >= 18 && parts[1] <= 19;
}

/** 域名是否在受信上游名单（精确匹配，或该域名的子域）。纯函数，便于自测。 */
export function isTrustedUpstreamHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return false;
  for (const entry of TRUSTED_UPSTREAM_HOSTS) {
    if (h === entry || h.endsWith('.' + entry)) return true;
  }
  return false;
}

export function isPrivateIp(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const family = net.isIP(h);
  // DNS 返回值也必须是有效 IP；不能把非法地址当成公网地址。
  if (!family || h.includes('%')) return true;
  if (family === 6) h = new URL(`http://[${h}]/`).hostname.slice(1, -1);

  if (net.isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    // 198.18.0.0/15 交给 isFakeIpAddress + 受信名单判（见 resolveSafeAddresses），不再算私网。
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true;
    if (parts[0] >= 224) return true;
    return false;
  }

  if (net.isIP(h) === 6) {
    if (h === '::' || h === '::1') return true;
    if (h.startsWith('fc') || h.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(h)) return true;
    if (h.startsWith('fec') || h.startsWith('fed') || h.startsWith('fee') || h.startsWith('fef')) return true;
    // 本地 NAT64 前缀的 IPv4 位布局不等同 /96；整个本地前缀均不可供公网抓取。
    if (h.startsWith('64:ff9b:1:')) return true;
    const embedded = parseEmbeddedIpv4(h);
    if (embedded) return isPrivateIp(embedded);
    if (h.startsWith('2001:db8')) return true;
    if (h.startsWith('2001:2:') || h.startsWith('2001:10:') || h.startsWith('2001:20:')) return true;
    const sixth4 = h.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/i);
    if (sixth4) {
      const num = (parseInt(sixth4[1], 16) << 16) + parseInt(sixth4[2], 16);
      const ipv4 = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
      if (isPrivateIp(ipv4)) return true;
    }
    if (h.startsWith('ff')) return true;
    return false;
  }

  return true;
}

/**
 * 把校验过的地址排成「尝试顺序」。
 *
 * 为什么不能只取第一个：DNS 返回顺序是**轮转/不确定**的，而本机常常只有 IPv4 出口。
 * QQ 的表情 CDN（gxh.vip.qq.com / p.qpic.cn / multimedia.nt.qq.com.cn）和
 * raw.githubusercontent.com 都同时有 AAAA/A 记录 —— 抢到第一个 AAAA 的那次请求会一路
 * 连到 20 秒超时，其余请求正常，于是表现为「**部分**表情包/图片/网页时好时坏」。
 * 这里优先 IPv4，并把两个族交替排布：v4 全部不可用时还能试 v6（v6-only 主机同理）。
 * @param {{address: string, family: number}[]} addresses
 * @returns {string[]} 地址字符串（已按尝试顺序排列）
 */
function orderAddresses(addresses) {
  const v4 = addresses.filter((item) => Number(item?.family) === 4).map((item) => item.address);
  const v6 = addresses.filter((item) => Number(item?.family) === 6).map((item) => item.address);
  const ordered = [];
  const max = Math.max(v4.length, v6.length);
  for (let i = 0; i < max; i += 1) {
    if (v4[i]) ordered.push(v4[i]);
    if (v6[i]) ordered.push(v6[i]);
  }
  return ordered;
}

// ── 上游公共 DNS（DoH）核验 ────────────────────────────────────────────────────
// 为什么需要：全局 TUN 代理把**所有**域名都解析到 198.18.0.x。只按「受信域名白名单」放行，
// 等于把绝大多数公网网页（东方财富 / 雪球 / aastocks / itiger …）全部误拦。
// 正确口径：本地看到的是 Fake-IP 时，拿真实公共 DNS 再核一遍 —— 上游只要解析出**合法公网 IP**
// 且没有任何内网/Fake-IP，就放行本地 Fake-IP（实际流量走 TUN 隧道）；上游失败则 fail-closed。
const DOH_QUERY_TIMEOUT_MS = 2500;
const DOH_TOTAL_TIMEOUT_MS = 6000;
const DOH_ENDPOINTS = [
  // 阿里公共 DNS：优先 IP 直连（证书带 223.5.5.5 SAN），失败再用域名入口。
  { hostname: '223.5.5.5', servername: 'dns.alidns.com' },
  { hostname: 'dns.alidns.com', servername: 'dns.alidns.com' },
];

function dohQueryOnce(endpoint, name, type) {
  const pathq = `/resolve?name=${encodeURIComponent(name)}&type=${type}`;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const fail = (error) => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } };
    const timer = setTimeout(() => { fail(new Error(`DoH 超时(${DOH_QUERY_TIMEOUT_MS}ms)`)); req?.destroy(); }, DOH_QUERY_TIMEOUT_MS);
    const req = https.request({
      hostname: endpoint.hostname,
      port: 443,
      path: pathq,
      method: 'GET',
      servername: endpoint.servername,
      headers: { accept: 'application/dns-json', 'user-agent': 'tars-safe-fetch/1.0' },
      rejectUnauthorized: true,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; if (body.length > 512 * 1024) { fail(new Error('DoH 响应过大')); req.destroy(); } });
      res.on('end', () => {
        if ((res.statusCode || 0) !== 200) { fail(new Error(`DoH HTTP ${res.statusCode}`)); return; }
        let json;
        try { json = JSON.parse(body); } catch { fail(new Error('DoH 响应不是 JSON')); return; }
        if (Number(json?.Status) !== 0) { fail(new Error(`DoH Status=${json?.Status}`)); return; }
        done(Array.isArray(json.Answer) ? json.Answer : []);
      });
      res.on('error', fail);
    });
    req.on('error', fail);
    req.on('timeout', () => { fail(new Error(`DoH 超时(${DOH_QUERY_TIMEOUT_MS}ms)`)); req.destroy(); });
    req.end();
  });
}

/** 用公共 DoH 取该域名的真实解析结果（A / AAAA 各试一遍，端点失败自动换）。 */
async function resolvePublicAddressesViaDoh(hostname) {
  const answers = [];
  let lastError = null;
  for (const type of ['A', 'AAAA']) {
    for (const endpoint of DOH_ENDPOINTS) {
      try {
        const list = await dohQueryOnce(endpoint, hostname, type);
        for (const item of list) {
          const ip = String(item?.data || '').trim();
          if (Number(item?.type) !== 1 && Number(item?.type) !== 28) continue;
          if (net.isIP(ip)) answers.push(ip);
        }
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
      }
    }
  }
  if (!answers.length) throw lastError || new Error('DoH 没有任何应答');
  return answers;
}

/**
 * 本地解析到了 Fake-IP 时，向公共 DNS 核验该域名真实落点。
 * 任何内网 / Fake-IP 结果、无有效公网结果、超时/断网 → 一律抛错（fail-closed）。
 */
async function verifyPublicDnsForFakeIp(hostname) {
  let answers;
  try {
    answers = await withTimeout(
      verifyPublicDnsFn ? Promise.resolve(verifyPublicDnsFn(hostname)) : resolvePublicAddressesViaDoh(hostname),
      DOH_TOTAL_TIMEOUT_MS,
      `上游公共 DNS 核验 ${hostname}`
    );
  } catch (error) {
    throw new Error(`上游公共 DNS 核验失败（${hostname}），已阻止访问本机代理 Fake-IP：${error?.message ?? error}`);
  }
  const usable = [];
  for (const rawIp of Array.isArray(answers) ? answers : []) {
    const ip = String(rawIp || '').trim();
    if (!net.isIP(ip)) continue;
    if (isFakeIpAddress(ip)) throw new Error(`上游公共 DNS 也返回 Fake-IP(${ip})，疑似 DNS 投毒，已阻止`);
    if (isPrivateIp(ip)) throw new Error(`上游公共 DNS 解析到内网/本机地址(${ip})，已阻止`);
    usable.push(ip);
  }
  if (!usable.length) throw new Error(`上游公共 DNS 没有解析出有效公网 IP（${hostname}），已阻止访问本机代理 Fake-IP`);
  return usable;
}

/** 解析主机名并校验**全部**解析结果，返回可尝试的地址列表（IPv4 优先）。 */
export async function resolveSafeAddresses(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) throw new Error('主机名为空');
  // IP 字面量先判（含公网 IPv6：它没有点，不能被下面的「单标签」规则误伤）。
  if (net.isIP(h)) {
    if (isPrivateIp(h)) throw new Error('禁止访问内网/本机地址');
    // Fake-IP 段只对「解析结果」放行；字面量写死 198.18.x 不属于受信域名的解析，照样拦。
    if (isFakeIpAddress(h)) throw new Error('禁止访问本机代理的 Fake-IP 段');
    return [h];
  }
  // 单标签主机名（intranet / myhost）在局域网里常见，TUN 下同样会被解析成 Fake-IP，
  // 不能靠「Fake-IP 二次核验」放行 —— 它根本没有公网含义，直接拒。
  if (!h.includes('.')) throw new Error('禁止访问单标签内网主机名');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')
    || h.endsWith('.lan') || h.endsWith('.home') || h.endsWith('.corp') || h.endsWith('.arpa')) {
    throw new Error('禁止访问内网/本机地址');
  }
  let addresses;
  try {
    addresses = await withTimeout(dnsLookup(h, { all: true, verbatim: true }), 5000, `DNS 解析 ${h}`);
  } catch (error) {
    throw new Error(`域名解析失败：${error?.message ?? error}`);
  }
  if (!addresses.length) throw new Error('域名没有解析结果');
  const fakeAddresses = [];
  for (const { address } of addresses) {
    if (isPrivateIp(address)) {
      throw new Error('域名解析到内网/本机地址，已阻止');
    }
    if (isFakeIpAddress(address)) fakeAddresses.push(address);
  }
  if (fakeAddresses.length && !isTrustedUpstreamHost(h) && !COMMONS_PUBLIC_HOSTS.has(h)) {
    if (strictFakeIpMode()) {
      throw new Error(`域名解析到本机代理的 Fake-IP 段(${fakeAddresses[0]})，该域名不在受信上游名单，已阻止`);
    }
    // 默认：拿公共 DNS 核真实落点。失败/内网/无公网结果 → 这里抛错，绝不盲目放行。
    await verifyPublicDnsForFakeIp(h);
  }
  const ordered = orderAddresses(addresses);
  return ordered.length ? ordered : [addresses[0].address];
}

export async function resolveSafeHost(hostname) {
  const [first] = await resolveSafeAddresses(hostname);
  return first;
}

export async function validateFetchUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('URL 无效');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅允许 http/https');
  if (url.username || url.password) throw new Error('URL 不能包含凭据');
  if (COMMONS_PUBLIC_HOSTS.has(url.hostname.toLowerCase().replace(/\.$/, '')) && (url.protocol !== 'https:' || url.port)) {
    throw new Error('Wikimedia Commons 只允许标准端口的 HTTPS');
  }
  const addresses = await resolveSafeAddresses(url.hostname);
  return { url, ip: addresses[0], addresses };
}

const REQUEST_TIMEOUT_MS = 20000;
// 多地址时的单次尝试预算：够一次 TCP+TLS+首字节，又不至于让「第一个地址是坏的 IPv6」
// 把整个 20 秒总预算耗光。
const ATTEMPT_TIMEOUT_MS = 8000;
const MAX_ADDRESS_ATTEMPTS = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const IMAGE_RATE_LIMIT_DEFAULT_SECONDS = 60;
const IMAGE_RATE_LIMIT_MAX_HOSTS = 256;
const imageRetryAtByHost = new Map();

function imageRetryDeadline(value, now) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (/^\d{1,12}$/.test(text)) return now + Math.max(1, Number(text)) * 1000;
  // Accept the standard HTTP-date format, not arbitrary strings Date.parse happens to accept.
  if (/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) {
    const at = Date.parse(text);
    if (Number.isFinite(at)) return Math.max(now + 1000, at);
  }
  return now + IMAGE_RATE_LIMIT_DEFAULT_SECONDS * 1000;
}

function imageRateLimitError(retryAt) {
  const retryAfterSeconds = Math.max(1, Math.ceil((retryAt - Date.now()) / 1000));
  return Object.assign(new Error(`图片来源站限流（HTTP 429），请至少等待 ${retryAfterSeconds} 秒；冷却期间不要换同站图片重试。`), {
    code: 'IMAGE_UPSTREAM_RATE_LIMIT', retryAfterSeconds,
  });
}

function rememberImageRateLimit(host, retryAfter) {
  const now = Date.now();
  const retryAt = Math.max(imageRetryAtByHost.get(host) ?? 0, imageRetryDeadline(retryAfter, now));
  for (const [name, until] of imageRetryAtByHost) {
    if (until <= now) imageRetryAtByHost.delete(name);
  }
  imageRetryAtByHost.delete(host);
  if (imageRetryAtByHost.size >= IMAGE_RATE_LIMIT_MAX_HOSTS) {
    imageRetryAtByHost.delete(imageRetryAtByHost.keys().next().value);
  }
  imageRetryAtByHost.set(host, retryAt);
  return retryAt;
}

function validateLimit(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} 必须为正整数`);
}

/**
 * 用**一个**已校验的地址发起一次尝试，保留原始 Host/SNI（禁止重新解析 DNS）。
 * 返回 `{ok:true,result}` 或 `{ok:false,error,retryable}`；retryable 只标记网络层失败
 * （连接失败/超时/正文中断），大小与图片签名等策略性拒绝不重试。
 */
function attemptOnce(url, address, limit, binary, budgetMs) {
  return new Promise((resolve) => {
    let settled = false;
    let req;
    let response;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const fail = (error, retryable) => settle({ ok: false, error, retryable: retryable === true });
    const done = (result) => settle({ ok: true, result });
    const timer = setTimeout(() => {
      const error = new Error(`请求超时：${url.hostname}`);
      fail(error, true);
      req?.destroy(error);
      response?.destroy();
    }, budgetMs);
    const mod = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    try {
      req = mod.request({
        hostname: address,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'GET',
        headers: {
          host: url.host,
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
          accept: binary ? 'image/*,*/*;q=0.8' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9',
          // 首选不压缩：拿不到压缩字节就没有解码问题。无视它的站点由下面的兜底解压兜住。
          'accept-encoding': 'identity',
        },
        servername: url.protocol === 'https:' && !net.isIP(hostname) ? hostname : undefined,
        rejectUnauthorized: url.protocol === 'https:',
        timeout: budgetMs,
      }, (res) => {
        response = res;
        res.on('error', (error) => fail(error, true));
        res.on('aborted', () => fail(new Error('响应体读取中断'), true));
        res.on('close', () => {
          if (!res.complete) fail(new Error('响应体读取中断'), true);
        });
        if (settled) { res.destroy(); return; }
        const statusCode = res.statusCode || 0;
        if (binary && statusCode === 429) {
          done({ statusCode, retryAfter: res.headers['retry-after'] });
          res.destroy();
          return;
        }
        if (REDIRECT_STATUSES.has(statusCode)) {
          done({ statusCode, redirect: String(res.headers.location || '') });
          // 不下载重定向正文：攻击者可以发送无限正文消耗连接和带宽。
          res.destroy();
          return;
        }
        const encodingHeader = String(res.headers['content-encoding'] || '').trim();
        // 有些站点无视 accept-encoding: identity 照样压缩（实测 bilibili 恒回 gzip）。
        // 这种响应只能整块收下来再解压 —— 边收边按字符截断会把压缩流切坏。
        const encoded = !!encodingHeader && encodingHeader.toLowerCase() !== 'identity';
        const streamText = !binary && !encoded;
        const chunks = [];
        const decoder = streamText ? new StringDecoder('utf8') : null;
        const byteLimit = binary ? limit : MAX_ENCODED_BYTES;
        let size = 0;
        const appendText = (text) => {
          const points = Array.from(text);
          const remaining = limit - size;
          chunks.push(points.slice(0, remaining).join(''));
          size += Math.min(points.length, remaining);
          if (size >= limit) {
            done({ statusCode, body: chunks.join(''), truncated: true });
            res.destroy();
          }
        };
        res.on('data', (chunk) => {
          if (settled) return;
          if (streamText) { appendText(decoder.write(chunk)); return; }
          size += chunk.length;
          if (size > byteLimit) {
            fail(new Error(binary ? `图片超过大小限制（${limit} 字节）` : `压缩响应体超过大小限制（${byteLimit} 字节）`), false);
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          if (streamText) {
            appendText(decoder.end());
            done({ statusCode, body: chunks.join(''), truncated: false });
            return;
          }
          // 解压失败时 decodeResponseBody 会退回原始字节，这里不抛错（宁可给乱码也别给"抓取失败"）。
          const buffer = decodeResponseBody(Buffer.concat(chunks), encodingHeader).buffer;
          if (binary) {
            if (buffer.length > limit) fail(new Error(`图片超过大小限制（${limit} 字节）`), false);
            else done({ statusCode, buffer });
            return;
          }
          const text = buffer.toString('utf8');
          const points = Array.from(text);
          const truncated = points.length > limit;
          done({ statusCode, body: truncated ? points.slice(0, limit).join('') : text, truncated });
        });
      });
      req.on('timeout', () => {
        const error = new Error(`请求超时：${url.hostname}`);
        fail(error, true);
        req.destroy(error);
        response?.destroy();
      });
      req.on('error', (error) => fail(error, true));
      req.end();
    } catch (error) {
      fail(error, true);
      req?.destroy();
    }
  });
}

/**
 * 依次尝试已校验的地址（IPv4 优先，见 orderAddresses）。
 *
 * 单地址时沿用原来的「整个 20 秒总预算」，多地址时才启用单次尝试预算与失败切换：
 * 这样「只有一个地址、对方慢慢滴流」仍然会等满总时限（由总 deadline 兜底），
 * 而「第一个地址是坏的 IPv6」不会再白等 20 秒。
 * 所有地址都失败时抛最后一个错误（保留原始错误文案，便于日志排查）。
 */
async function requestOnce(url, addresses, limit, binary = false) {
  const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean);
  if (!list.length) throw new Error(`没有可用地址：${url.hostname}`);
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  let lastError = null;
  const attempts = Math.min(list.length, MAX_ADDRESS_ATTEMPTS);
  for (let i = 0; i < attempts; i += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 250) break;
    const budget = list.length === 1
      ? REQUEST_TIMEOUT_MS
      : Math.min(ATTEMPT_TIMEOUT_MS, remaining);
    const outcome = await attemptOnce(url, list[i], limit, binary, budget);
    if (outcome.ok) return outcome.result;
    lastError = outcome.error;
    if (!outcome.retryable) throw outcome.error;
    if (i < attempts - 1) {
      // 换地址重试：只换连接目标，Host/SNI/路径全部不变（同一个站点）。
      continue;
    }
  }
  if (lastError && attempts > 1) {
    lastError.message = `${lastError.message}（已尝试 ${attempts} 个地址）`;
  }
  throw lastError ?? new Error(`请求失败：${url.hostname}`);
}

export async function safeFetch(urlString, maxChars = 50000) {
  validateLimit(maxChars, 'maxChars');
  const MAX_REDIRECTS = 5;
  let { url, addresses } = await validateFetchUrl(urlString);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxChars);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateFetchUrl(next));
      continue;
    }
    const body = result.body || '';
    return {
      url: url.toString(),
      statusCode: result.statusCode,
      truncated: result.truncated,
      body,
    };
  }
  throw new Error('重定向次数过多，已停止');
}

/** 仅接受 DSH 支持的四种图片格式：PNG/JPEG/GIF/WebP。 */
export function looksLikeImageBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return true;
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true;
  return false;
}

/** 抓取图片字节并返回 Buffer（带 SSRF 防护，且校验确实为图片）。 */
export async function safeFetchBuffer(urlString, maxBytes = 8 * 1024 * 1024) {
  validateLimit(maxBytes, 'maxBytes');
  const MAX_REDIRECTS = 5;
  let { url, addresses } = await validateFetchUrl(urlString);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    const retryAt = imageRetryAtByHost.get(host);
    if (retryAt > Date.now()) throw imageRateLimitError(retryAt);
    if (retryAt !== undefined) imageRetryAtByHost.delete(host);
    const result = await requestOnce(url, addresses, maxBytes, true);
    if (result.statusCode === 429) throw imageRateLimitError(rememberImageRateLimit(host, result.retryAfter));
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateFetchUrl(next));
      continue;
    }
    if (result.statusCode < 200 || result.statusCode >= 300) {
      throw new Error(`图片抓取失败：HTTP ${result.statusCode}`);
    }
    if (!looksLikeImageBuffer(result.buffer)) {
      throw new Error(`抓取内容不是有效图片（PNG/JPEG/GIF/WebP）`);
    }
    return { url: url.toString(), statusCode: result.statusCode, buffer: result.buffer };
  }
  throw new Error('重定向次数过多，已停止');
}
