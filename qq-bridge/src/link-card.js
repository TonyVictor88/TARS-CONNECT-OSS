// QQ 分享卡片解析（纯函数，不引依赖、不联网）。
//
// 群里转网页/公众号/小程序时，QQ 不给你一句人话，只给一张卡片：
//   · XML     <msg serviceID="1" action="web" brief="[分享]标题" url="...">
//   · JSON    {"app":"com.tencent.structmsg","meta":{"news":{title,desc,jumpUrl,preview}}}
//   · 小程序  {"app":"com.tencent.miniapp_01","meta":{"detail_1":{title,qqdocurl,...}}}
//   · 有时外面再套一层 {"prompt":"[分享]xxx","meta":{...}}
// 这里把四种形态揉成统一结构，交给上层决定要不要去抓正文。
//
// 约定：
//   · 任何取不到的字段返回 ''（不是 undefined，避免调用方拼模板时出现 "undefined"）
//   · 既没 URL 也没标题 ⇒ null（纯噪声卡片，别浪费下游算力）
//   · 绝不抛异常：脏 JSON、二进制乱码、200KB 大包一律降级
const MAX_RAW = 64 * 1024;

const LIMITS = { title: 120, summary: 300, url: 2000, imageUrl: 2000, app: 64 };

/** 截断到 max 个字符，且绝不切开代理对（emoji 被切成半个会变 �）。 */
function clip(value, max) {
  const s = String(value ?? '');
  if (s.length <= max) return s;
  let cut = max;
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  if (cut <= 0) return '';
  return s.slice(0, cut);
}

function norm(value, max) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return clip(String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]+/g, ' ').trim(), max);
}

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function unescapeXml(s) {
  return String(s ?? '').replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos|nbsp);/g, (m, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return m;
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    return XML_ENTITIES[body] ?? m;
  });
}

/** 只认真正的网页地址；mqqapi:// / wxminiprogram:// / pages/index 之类的内部跳转没有抓取价值。 */
function asHttpUrl(value) {
  const s = norm(value, LIMITS.url);
  return /^https?:\/\//i.test(s) ? s : '';
}

/** 卡片标题常被塞进 brief/prompt，带 "[分享]"、"[链接]" 这类前缀。 */
function stripCardLabel(value, max) {
  let s = norm(value, LIMITS.url);
  s = s.replace(/^\s*[[【(（]\s*(?:分享|链接|网页|音乐|视频|小程序|文件|卡片|图文)\s*[\]】)）]\s*/u, '');
  // 摘要里常把 URL 也带一份，标题别被 URL 污染
  s = s.replace(/https?:\/\/\S+/gi, ' ');
  return clip(s.replace(/\s+/g, ' ').trim(), max);
}

function firstUrlInText(...values) {
  for (const value of values) {
    const m = String(value ?? '').match(/https?:\/\/[^\s"'<>\\]+/i);
    if (m) {
      // 句末标点/右括号通常是正文带出来的，不属于 URL
      const cleaned = m[0].replace(/[，。、；：）)】」』"'.,;:!?]+$/u, '');
      if (cleaned.length > 8) return clip(cleaned, LIMITS.url);
    }
  }
  return '';
}

// JSON 里同一语义在不同 app 下键名不一样，统一映射到五个桶。
// 值是"优先级组"，越小越先被采用。
const KEY_BUCKETS = {
  title: ['title', 'name'],
  summary: ['summary', 'desc', 'description', 'content', 'digest'],
  brief: ['brief'],
  prompt: ['prompt'],
  url: ['jumpurl', 'qqdocurl', 'url', 'href', 'link', 'weburl', 'sourceurl', 'redirecturl'],
  image: ['preview', 'cover', 'picture', 'thumb', 'thumbnail', 'icon', 'imageurl', 'picurl', 'image', 'img'],
  app: ['app'],
};

const KEY_LOOKUP = (() => {
  const map = new Map();
  for (const [bucket, keys] of Object.entries(KEY_BUCKETS)) {
    for (const k of keys) map.set(k, bucket);
  }
  return map;
})();

/**
 * 深度有限地遍历 JSON，按优先级收集第一个非空值。
 * 深度上限 6 足以覆盖 meta.news / meta.detail_1 / extra.xxx 这些已知嵌套，
 * 又能挡住畸形深链（递归爆栈）。
 */
function collectStrings(node, out, depth = 0) {
  if (!node || depth > 6) return out;
  if (Array.isArray(node)) {
    for (const item of node.slice(0, 12)) collectStrings(item, out, depth + 1);
    return out;
  }
  if (typeof node !== 'object') return out;
  let guard = 0;
  for (const [key, value] of Object.entries(node)) {
    if (++guard > 200) break; // 防超大对象拖死主线程
    const bucket = KEY_LOOKUP.get(String(key).toLowerCase());
    if (typeof value === 'string' || typeof value === 'number') {
      if (bucket && !out[bucket]) {
        const v = norm(value, bucket === 'url' ? LIMITS.url : bucket === 'summary' ? LIMITS.summary : LIMITS.url);
        if (v) out[bucket] = v;
      }
    } else if (value && typeof value === 'object') {
      collectStrings(value, out, depth + 1);
    }
  }
  return out;
}

/**
 * OneBot 段透传时常见两层包装：`{type:'json', data:{data:'{...}'}}`，
 * 内层那个字符串才是真卡片。外层对象里没有 title/url 时，把这段原文捞出来再解析一次。
 * 只认 data/content/xml/json/raw/payload/text 这几个键，且必须是 { 或 < 开头，
 * 避免把摘要正文（普通字符串）误当卡片。
 */
const PAYLOAD_KEYS = new Set(['data', 'content', 'xml', 'json', 'raw', 'payload', 'text']);

function embeddedPayload(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 4) return '';
  let guard = 0;
  for (const [key, value] of Object.entries(node)) {
    if (++guard > 100) break;
    if (typeof value === 'string') {
      const t = value.trim();
      if (PAYLOAD_KEYS.has(String(key).toLowerCase()) && (t[0] === '{' || t[0] === '<') && t.length <= MAX_RAW) return t;
    } else if (value && typeof value === 'object') {
      const found = embeddedPayload(value, depth + 1);
      if (found) return found;
    }
  }
  return '';
}

function pickJson(root) {
  if (!root || typeof root !== 'object') return null;
  const out = collectStrings(root, { title: '', summary: '', brief: '', prompt: '', url: '', image: '', app: '' });
  const title = clip(out.title || stripCardLabel(out.brief, LIMITS.title) || stripCardLabel(out.prompt, LIMITS.title), LIMITS.title);
  const url = asHttpUrl(out.url) || firstUrlInText(out.brief, out.prompt, out.summary, out.url);
  const summaryRaw = clip(
    out.summary || stripCardLabel(out.brief, LIMITS.summary) || stripCardLabel(out.prompt, LIMITS.summary),
    LIMITS.summary,
  );
  // brief/prompt 兜底出来的摘要常与标题一模一样，重复一遍只是白烧 token
  const summary = summaryRaw === title ? '' : summaryRaw;
  const app = clip(out.app, LIMITS.app);
  const imageUrl = asHttpUrl(out.image);
  if (!url && !title) return null;
  return { title, url, summary, app, imageUrl };
}

function attrMap(source) {
  const attrs = {};
  const re = /([a-zA-Z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  let guard = 0;
  while ((m = re.exec(source)) && guard++ < 400) {
    const key = m[1].toLowerCase();
    if (!(key in attrs)) attrs[key] = unescapeXml(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function pickXml(raw) {
  const text = String(raw);
  // 根标签的属性里就带着 brief / url（QQ 的 <msg> 一贯如此）
  const rootTag = text.match(/<\s*([a-zA-Z][\w:.-]*)\b([^>]*)>/);
  const attrs = rootTag ? attrMap(rootTag[2]) : {};

  const grab = (tag) => {
    const m = text.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]{0,4000}?)</${tag}\\s*>`, 'i'));
    return m ? unescapeXml(m[1]).replace(/<[^>]*>/g, ' ').trim() : '';
  };

  const xmlTitle = grab('title');
  const xmlSummary = grab('summary') || grab('brief') || grab('content');
  const picMatch = text.match(/<picture\b[^>]*\bcover\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const picture = picMatch ? unescapeXml(picMatch[1] ?? picMatch[2] ?? '') : '';

  // 有些模板把 url 放在 <item> / <source> 上，兜底全文档第一个 http 属性
  let url = asHttpUrl(attrs.url) || asHttpUrl(attrs.jumpurl) || asHttpUrl(attrs.qqdocurl);
  if (!url) {
    const anyUrl = text.match(/\b(?:url|jumpUrl|qqdocurl|href)\s*=\s*(?:"(https?:\/\/[^"]*)"|'(https?:\/\/[^']*)')/i);
    if (anyUrl) url = clip(unescapeXml(anyUrl[1] ?? anyUrl[2] ?? ''), LIMITS.url);
  }

  const brief = attrs.brief || attrs.prompt || '';
  const title = clip(xmlTitle || stripCardLabel(brief, LIMITS.title), LIMITS.title);
  const summaryRaw = clip(xmlSummary || stripCardLabel(brief, LIMITS.summary), LIMITS.summary);
  const summary = summaryRaw === title ? '' : summaryRaw; // 同上：别把标题当摘要再喂一遍
  if (!url) url = firstUrlInText(brief, xmlSummary, xmlTitle);
  const app = clip(attrs.app || (attrs.serviceid ? `qq.xml.serviceID=${attrs.serviceid}` : ''), LIMITS.app);
  const imageUrl = asHttpUrl(picture) || asHttpUrl(attrs.cover) || asHttpUrl(attrs.preview);

  if (!url && !title) return null;
  return { title, url, summary, app, imageUrl };
}

/**
 * 解析一条 QQ 卡片消息。
 * @param {string|object|null|undefined} raw XML 文本 / JSON 文本 / 已解析对象
 * @returns {{title:string,url:string,summary:string,app:string,imageUrl:string}|null}
 */
export function parseLinkCard(raw) {
  try {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'object') {
      // Buffer / Uint8Array 不是卡片结构，只有当它是普通对象时才复用 JSON 路径
      if (ArrayBuffer.isView(raw)) return parseLinkCard(Buffer.from(raw).toString('utf8'));
      const direct = pickJson(raw);
      if (direct) return direct;
      const payload = embeddedPayload(raw);
      return payload ? parseLinkCard(payload) : null;
    }
    if (typeof raw !== 'string') return null;
    if (raw.length > MAX_RAW) return null; // 大 payload 直接弃，别让正则去跑几十 MB
    const text = raw.trim();
    if (!text) return null;

    if (text[0] === '{' || text[0] === '[') {
      try {
        const parsed = JSON.parse(text);
        const result = pickJson(parsed);
        if (result) return result;
        // JSON 合法但结构不认识时，看看是不是把真卡片塞在 data/content 里
        const payload = embeddedPayload(parsed);
        if (payload) {
          const nested = parseLinkCard(payload);
          if (nested) return nested;
        }
        // 也可能 {"prompt":...,"meta":{"xml":"..."}} 这种，继续按 XML 试一遍
      } catch {
        // 落到 XML 分支
      }
    }
    if (text.includes('<')) return pickXml(text);
    // 既不是 JSON 也不是 XML：可能只是纯文本里带了链接
    const url = firstUrlInText(text);
    if (!url) return null;
    return { title: '', url, summary: clip(text, LIMITS.summary), app: '', imageUrl: '' };
  } catch {
    return null;
  }
}

export default parseLinkCard;
