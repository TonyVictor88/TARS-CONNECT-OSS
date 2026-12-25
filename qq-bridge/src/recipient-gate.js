/**
 * 收件人闸（LLM）—— 2026-11-04 新增。
 *
 * 目的：外发之前先问一句「这句话是说给聊天里的某个人听的，还是她的内心话/观察笔记」。
 * 判成内心话就不发，并回她一句能看懂的话让她改口。
 *
 * 为什么必须是模型判：2026-11-03「继续潜水。」、11-04「不吭声了，看他们骂配件。」
 * 两句话漏进群里。词表和结构正则拦不住「换个说法」，因为**内心话是语用判断**
 * （这句话有没有收件人），不是词形特征 —— 只有读懂意思才能判。
 *
 * ── 三条铁律（与 relevance-gate.js 完全一致，顺序不能反）──────────────
 *   1. **失败即放行**。超时 / 没凭据 / HTTP 错 / 输出解析不出来，一律 recipient='other'
 *      （= 放行）。判断器挂掉绝不能把她变成哑巴；宁可漏一句，不可全哑。
 *   2. **影子优先**。shadow=true 时判定照跑、日志照写，但**一条都不真拦**。
 *      真拦只有 shadow=false 才会发生。
 *   3. **3 秒硬上限**。它是**外发路径上的阻塞调用**，等太久比判错一句更糟。
 *
 * 本模块不做 IO 状态、不做缓存、不认会话 —— 上下文由桥整理好传进来（recentMessages 尾巴）。
 * 这里只收「一句话 + 几句上下文」，回「self / other / why / latencyMs」。
 */
import https from 'node:https';
import { URL } from 'node:url';
import { resolveSafeAddresses } from './safe-fetch.js';
import { readDshCredential } from './web-search.js';
// 端点 / 模型 / 凭据三级回退与相关性闸门共用一套：那条路已实测通，不必再配一遍。
// 只借用「取 key 的方式」与默认值，**不读它的开关**（socialV2.relevanceGate.enabled 与本闸无关）。
import { resolveGateConfig, resolveGateKey } from './relevance-gate.js';

// ── 默认值 ────────────────────────────────────────────────────────────────
const DEFAULT_BASE_URL = 'https://api.deepseek.com/anthropic/v1';
const DEFAULT_MODEL = 'deepseek-v4-flash';
const DEFAULT_API_VERSION = '2023-06-01';
const DEFAULT_KEY_ENV = 'DEEPSEEK_API_KEY';
// 3 秒硬上限：这句话已经写好、正要出门，卡在这里超过 3 秒不如先放行。
const DEFAULT_TIMEOUT_MS = 3000;
// 输出只有一行小 JSON；给 200 足够（与相关性闸门同值，留出模型啰嗦的余量）。
const DEFAULT_MAX_TOKENS = 200;
const MAX_RESPONSE_BYTES = 64 * 1024;
// 待判句子截 300 字：内心话都是短句（实测 25~40 字），300 已远超需要。
const MAX_TEXT_CHARS = 300;
// 上下文：最多 6 条、每条 60 字、总长 600 字。再多只是烧钱，且容易把判据带偏。
const MAX_CONTEXT_MESSAGES = 6;
const MAX_CONTEXT_MSG_CHARS = 60;
const MAX_CONTEXT_TOTAL_CHARS = 600;

// ── 判定提示词 ────────────────────────────────────────────────────────────
// 判据的核心只有一条：**这句话有没有一个收件人**。
// 有 ⇒ other（放行）；像「写给自己看的」⇒ self（拦下）。
// 注意：这里刻意**不**给词表式例子堆砌，而是给「什么样的句子算哪类」的语用描述——
// 「继续潜水」「不冒泡了」这类换了说法也能判，靠的是理解而不是匹配。
// 🔴 提示词里不许写日期/时间等动态内容：那条断言（scripts/test-recipient-gate.mjs:83）是在防
//    「把今天的日期写进判据，慢慢变成过期规则」。补注一律写在模板外面的注释里。
// 2026-11-06 补：V 反馈「收尾完成」不该发给他 —— 纯动作播报归 self，见下。
// 2026-11-08 补：V 反馈「老毛病了，一问就端起来」被判内心话 —— 群里对某人某事的一句点评，
//    哪怕第三人称、哪怕十来个字，群就是听者，一律 other（原来「用第三人称描述聊天里的人」那条太宽了）。
export const RECIPIENT_SYSTEM_PROMPT = `你在判断一句话的性质：它是**说给聊天里的某个人听的**，还是这个人的**内心话**。

说给别人听（recipient=other）：
- 在回答别人问的问题、在接某个人的话
- 在邀请、反驳、分享、吐槽、问问题
- 有明显的对话对象（哪怕没点名）

内心话（recipient=self）：
- 宣布自己接下来的状态：「我不说话了」「继续潜水」「不吭声了」「先撤了」
- **纯旁观式**转述聊天里的人，不带任何态度、也不接谁的话（「看他们骂配件」）——注意：只要带了评价/情绪/调侃，就不再是这一类，见下面「最容易判错的」第 2 条
- 记观察笔记、自言自语、复述自己要做什么
- 对自己下指令、给自己打气、复盘

判据的核心：**这句话有没有一个收件人**。如果它更像"她写给自己看的"，就是 self。

下面三类**最容易判错，一律算说给别人听（other）**：
- 祈使、劝阻对方：「别吭声了」「你先别动」「咱走吧」—— 句子里有「你/别/咱」在指人
- 吐槽、点评、接梗：哪怕主语是「我」或一件东西（「主板躺焊台，这属于抢救了」），
  只要是说给在场的人听、等着人接话，就是 other
- **在一群人里对某人某事的一句点评**（「老毛病了，一问就端起来」「这套路我熟」「他就这样」）：
  哪怕只有十来个字、哪怕用第三人称、哪怕没点名，**群就是听者**，一律 other。
  判 self 要有「这话只有她自己需要看见」的理由，不能只是「没出现第二人称」。
- 刚打完一局 / 刚干完一件事的当场总结（「这波我记住了，下次这么打」）—— 是对队友说的，不是日记

但**纯动作状态播报**不算这一类：
- 「收尾完成」「搞定了」「处理完了」「已撤回」「好了」这种**只报告某个动作做完没**的短句，
  如果前面没有人在问她「弄好了吗」、后面也没有补充任何给对方的信息 ⇒ **一律 self**。
  它是她给自己记账，不是对谁汇报。
- 区分方法：这句话**换个人看会不会觉得是在对他说话**？
  「这波我记住了」——是对着队友说的；「收尾完成。」——是对着自己的活说的。前者 other，后者 self。
- 例外：对方刚问过进度/结果，或句子里带「你/回你/给你」，那才是 other。

只有**没有听者**的自我状态宣告、纯观察笔记、给自己的指令或复盘，才是 self。

待判的话："""
{text}
"""

最近的对话上下文（帮她理解这句话在接什么）：
{context}

只输出一行 JSON，别的什么都不要：{"recipient":"other"|"self","why":"不超过 12 个字"}`;

/**
 * 拼给模型的 user message（提示词模板本身固定，只替换 {text}/{context}）。
 * @param {string} text 待判的话
 * @param {Array<{sender?:string,text?:string,self?:boolean}>} context 最近的对话（正序）
 * @returns {string} 空串表示没有可判内容（调用方直接放行）
 */
export function buildRecipientUserMessage(text, context, opts = {}) {
  const body = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_CHARS);
  if (!body) return '';
  const rows = [];
  let total = 0;
  for (const m of (Array.isArray(context) ? context : [])) {
    if (rows.length >= MAX_CONTEXT_MESSAGES) break;
    const line = String(m?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!line) continue;
    const selfTag = opts?.selfName ? `${String(opts.selfName).trim()}（你自己）` : '你自己';
    const who = m?.self ? selfTag : (String(m?.sender ?? '').trim() || '某人');
    const cut = line.length > MAX_CONTEXT_MSG_CHARS ? `${line.slice(0, MAX_CONTEXT_MSG_CHARS)}…` : line;
    const row = `${who}：${cut}`;
    if (total + row.length > MAX_CONTEXT_TOTAL_CHARS) break;
    rows.push(row);
    total += row.length;
  }
  // 没有上下文也要能判（只凭句子本身）；这时显式告诉她「没有参考」，
  // 否则模型会误以为上下文为空是句子缺了一部分。
  const contextBlock = rows.length ? rows.join('\n') : '（没有上下文，只凭这句话本身判断）';
  // 待判文本里若有三引号会提前闭合模板，先压掉（不影响语义）。
  const safe = body.replace(/"{3,}/g, '"');
  // 用函数式替换：字符串替换里 `$&`/`$1` 有特殊含义，用户文本里出现就会被吃掉。
  return RECIPIENT_SYSTEM_PROMPT.replace('{text}', () => safe).replace('{context}', () => contextBlock);
}

// ── 解析 ──────────────────────────────────────────────────────────────────
function tryJson(text) {
  const s = String(text ?? '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch {}
  // 模型偶尔在 JSON 前后带一句话：取第一个 { 到最后一个 } 再试一次。
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i >= 0 && j > i) {
    try { return JSON.parse(s.slice(i, j + 1)); } catch {}
  }
  return null;
}

/** 把 self/other 的各种写法（大写、中文、内心/对人）归一。读不出来返回 null。 */
function recipientOf(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (!s) return null;
  if (['self', 'me', 'inner', 'monologue', '内心', '内心话', '自己', '自言自语'].includes(s)) return 'self';
  if (['other', 'them', 'audience', '对方', '对人', '说给别人', '他人'].includes(s)) return 'other';
  if (/self|内心|自己|自言自语/.test(s)) return 'self';
  if (/other|对方|对人|他人/.test(s)) return 'other';
  return null;
}

/**
 * 容错解析。任何坏输入都返回 null（不抛错），调用方据此判 failure='parse' 并**放行**。
 * 覆盖：代码围栏 / 前后带解释 / 字段名大小写不同 / 中文键 / 包了一层 result。
 */
export function parseRecipientOutput(text) {
  const obj = tryJson(text);
  if (obj && typeof obj === 'object') {
    const root = (obj.result && typeof obj.result === 'object') ? obj.result : obj;
    const raw = root.recipient ?? root.Recipient ?? root.RECIPIENT ?? root.收件人 ?? root.对象 ?? root.类型;
    const recipient = recipientOf(raw);
    if (recipient) {
      const why = String(root.why ?? root.reason ?? root.理由 ?? root.Reason ?? '').replace(/\s+/g, ' ').trim();
      return { recipient, why: why.slice(0, 60) };
    }
  }
  // JSON 抽不出来时的兜底：只在**整段输出很短**时按关键词判（避免长篇解释里随便提一句 self 就误判）。
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (flat && flat.length <= 60) {
    if (/"self"|\bself\b|内心话/.test(flat)) return { recipient: 'self', why: '按输出关键词判' };
    if (/"other"|\bother\b|说给别人/.test(flat)) return { recipient: 'other', why: '按输出关键词判' };
  }
  return null;
}

// ── 配置与凭据 ────────────────────────────────────────────────────────────
function boolOf(v, fallback) {
  if (v === true || v === false) return v;
  return fallback;
}
function numOf(v, fallback, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

/**
 * 配置解析。**默认关闭**：没在 config.json 里显式打开就什么都不做（行为与改动前逐字节一致）。
 *
 * shadow 缺省 **false**（= 启用后真的拦）：`enabled` 本身已经是显式动作，
 * 再叠一层「默认只观察」只会让人以为开了却没生效。观察期请显式写 shadow:true。
 */
export function resolveRecipientConfig(cfg) {
  const raw = cfg?.socialV2?.recipientGate;
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  // 模型/端点/凭据没配 ⇒ 跟 relevance-gate 用同一套（已实测通的默认值）。
  const base = resolveGateConfig(cfg);
  const model = typeof o.model === 'string' && o.model.trim() ? o.model.trim() : base.model;
  const baseURL = typeof o.baseURL === 'string' && o.baseURL.trim()
    ? o.baseURL.trim().replace(/\/+$/, '')
    : base.baseURL;
  return {
    enabled: boolOf(o.enabled, false) === true,
    shadow: boolOf(o.shadow, false) === true,
    timeoutMs: numOf(o.timeoutMs, DEFAULT_TIMEOUT_MS, 200, 20000),
    model,
    baseURL,
    // 凭据：本闸自己配了就用本闸的，没配就沿用相关性闸门那三级回退的入口。
    apiKey: typeof o.apiKey === 'string' && o.apiKey.trim() ? o.apiKey.trim() : base.apiKey,
    apiKeyEnv: typeof o.apiKeyEnv === 'string' && o.apiKeyEnv.trim() ? o.apiKeyEnv.trim() : base.apiKeyEnv,
    maxTokens: numOf(o.maxTokens, DEFAULT_MAX_TOKENS, 32, 500),
    temperature: numOf(o.temperature, 0, 0, 1)
  };
}

/** 凭据三级回退：config → 环境变量 → DSH 的 .credentials.yaml。key 永不落日志。 */
export function resolveRecipientKey(conf) {
  return resolveGateKey(conf ?? {});
}

// ── HTTP 出口（与 relevance-gate 同构，自带一份，不复用其内部函数）──────────
/**
 * 单地址 POST。端点必须先过 resolveSafeAddresses（https + 公网地址），
 * 拒绝重定向，响应体有上限，任何失败都只抛错不泄露请求头。
 */
function postJsonOnce(url, address, { headers, body, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let res;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => {
      const error = Object.assign(new Error('收件人闸请求已放弃'), { code: 'ABORTED' });
      finish(error);
      req?.destroy(error);
      res?.destroy();
    };
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener?.('abort', abort, { once: true });
    try {
      req = https.request({
        hostname: address,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: 'POST',
        headers: { ...headers, host: url.host, 'content-length': Buffer.byteLength(body) },
        servername: url.hostname,
        rejectUnauthorized: true,
        timeout: timeoutMs
      }, (response) => {
        res = response;
        const status = response.statusCode || 0;
        if (status >= 300 && status < 400) {
          finish(Object.assign(new Error(`端点返回重定向（HTTP ${status}），已拒绝跟随`), { code: 'REDIRECT' }));
          response.destroy();
          return;
        }
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            finish(Object.assign(new Error('响应体过大，已中止'), { code: 'TOO_LARGE' }));
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', (error) => finish(error));
        response.on('aborted', () => finish(Object.assign(new Error('响应中断'), { code: 'ABORTED' })));
        response.on('end', () => finish(null, { status, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('timeout', () => {
        const error = Object.assign(new Error('收件人闸请求超时'), { code: 'TIMEOUT' });
        finish(error);
        req.destroy(error);
        res?.destroy();
      });
      req.on('error', (error) => finish(error));
      req.end(body);
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

async function validateEndpoint(baseURL) {
  let url;
  try {
    url = new URL(String(baseURL ?? '').trim());
  } catch {
    throw Object.assign(new Error('recipientGate.baseURL 无效'), { code: 'BAD_URL' });
  }
  if (url.protocol !== 'https:') {
    throw Object.assign(new Error('recipientGate.baseURL 必须是 https（API key 只能发往加密端点）'), { code: 'BAD_URL' });
  }
  if (url.username || url.password) {
    throw Object.assign(new Error('recipientGate.baseURL 不能包含凭据'), { code: 'BAD_URL' });
  }
  const addresses = await resolveSafeAddresses(url.hostname);
  return { url, addresses };
}

async function defaultTransport({ baseURL, headers, body, timeoutMs, signal }) {
  const { url, addresses } = await validateEndpoint(baseURL);
  const endpoint = new URL(`${url.toString().replace(/\/+$/, '')}/messages`);
  const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean).slice(0, 2);
  let lastError = null;
  for (const address of list) {
    try {
      return await postJsonOnce(endpoint, address, { headers, body, timeoutMs, signal });
    } catch (error) {
      if (error?.code === 'TIMEOUT' || error?.code === 'ABORTED') throw error;
      lastError = error;
    }
  }
  throw lastError ?? new Error('收件人闸请求失败');
}

function withDeadline(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error(`判超时（${Math.round(ms / 1000)}s）`), { code: 'TIMEOUT' });
      try { onTimeout?.(); } catch {}
      reject(error);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Anthropic 兼容响应 → 纯文本（多个 text 块拼起来；thinking 块按 type 过滤掉）。 */
function textOfResponse(text) {
  const raw = String(text ?? '');
  try {
    const parsed = JSON.parse(raw);
    const blocks = Array.isArray(parsed?.content) ? parsed.content : [];
    const joined = blocks
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (joined) return joined;
  } catch {}
  return raw;
}

// 无凭据只记一次日志：每次外发都记一行会把 bridge.log 刷满。
let keylessLogged = false;

/**
 * 判一句话的收件人。**永不抛错**；失败一律 `recipient:'other'`（= 放行）。
 *
 * ctx:
 *   { text, key, recentMessages, cfg, conf, log, transport, timeoutMs, model }
 *   conf 可省略（内部按 cfg 解析）；传 conf 可以让桥避免重复解析。
 * 返回:
 *   { ok:true, recipient:'self'|'other', why, latencyMs, shadow }
 *   { ok:false, recipient:'other', why:'判断失败已放行（<原因>）',
 *     failure:'disabled'|'empty'|'nokey'|'timeout'|'http-xxx'|'parse'|'error', latencyMs, shadow }
 */
export async function judgeRecipient(ctx = {}) {
  const conf = ctx.conf && typeof ctx.conf === 'object' ? ctx.conf : resolveRecipientConfig(ctx.cfg);
  const shadow = conf.shadow === true;
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  // 总开关关掉 ⇒ 一个请求都不发（调用方也应据此完全跳过，见桥侧 canJudgeRecipient）。
  if (conf.enabled !== true) {
    return { ok: false, recipient: 'other', why: '闸门已关闭（放行）', failure: 'disabled', latencyMs: 0, shadow };
  }

  const userMessage = buildRecipientUserMessage(ctx.text, ctx.recentMessages);
  if (!userMessage) {
    return { ok: false, recipient: 'other', why: '判断失败已放行（没有可判的内容）', failure: 'empty', latencyMs: 0, shadow };
  }

  const { key: apiKey } = resolveRecipientKey(conf);
  if (!apiKey) {
    if (!keylessLogged) {
      keylessLogged = true;
      log('[recipient] 没有可用的 API 凭据（config / 环境变量 / .credentials.yaml 都没有），收件人闸自动放行');
    }
    return { ok: false, recipient: 'other', why: '判断失败已放行（无凭据）', failure: 'nokey', latencyMs: 0, shadow };
  }

  const timeoutMs = numOf(ctx.timeoutMs, conf.timeoutMs, 1, 60000);
  const startedAt = Date.now();
  const controller = new AbortController();
  const transport = typeof ctx.transport === 'function' ? ctx.transport : defaultTransport;
  const model = typeof ctx.model === 'string' && ctx.model.trim() ? ctx.model.trim() : conf.model;
  const baseURL = typeof ctx.baseURL === 'string' && ctx.baseURL.trim() ? ctx.baseURL.trim() : conf.baseURL;

  try {
    const body = JSON.stringify({
      model,
      max_tokens: conf.maxTokens,
      temperature: conf.temperature,
      // 本机实测：推理模型开思考慢 5~10 倍，这个任务只要一个二分类，关掉。
      thinking: { type: 'disabled' },
      system: RECIPIENT_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: userMessage }] }]
    });
    const call = transport({
      baseURL,
      url: `${baseURL}/messages`,
      timeoutMs,
      signal: controller.signal,
      body,
      headers: {
        'x-api-key': apiKey,
        authorization: `Bearer ${apiKey}`,
        'anthropic-version': DEFAULT_API_VERSION,
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'qq-bridge-recipient-gate/0.1.0'
      }
    });

    let res;
    try {
      res = await withDeadline(call, timeoutMs, () => controller.abort());
    } catch (error) {
      controller.abort();
      const latencyMs = Math.round(Date.now() - startedAt);
      const failure = (error?.code === 'TIMEOUT' || error?.code === 'ABORTED') ? 'timeout' : 'error';
      log(`[recipient] 判断失败（${failure}，${error?.message ?? error}），已放行`);
      return { ok: false, recipient: 'other', why: `判断失败已放行（${failure}）`, failure, latencyMs, shadow };
    }

    const latencyMs = Math.round(Date.now() - startedAt);
    const status = Number(res?.status) || 0;
    if (status < 200 || status >= 300) {
      log(`[recipient] 判断接口 HTTP ${status}，已放行`);
      return { ok: false, recipient: 'other', why: `判断失败已放行（http-${status}）`, failure: `http-${status}`, latencyMs, shadow };
    }
    const raw = textOfResponse(res?.text);
    const parsed = parseRecipientOutput(raw);
    if (!parsed) {
      log(`[recipient] 判断输出无法解析，已放行：${String(raw ?? '').slice(0, 80)}`);
      return { ok: false, recipient: 'other', why: '判断失败已放行（输出无法解析）', failure: 'parse', latencyMs, shadow };
    }
    return { ok: true, recipient: parsed.recipient, why: parsed.why, latencyMs, shadow, raw: String(raw ?? '').slice(0, 500) };
  } catch (error) {
    log(`[recipient] 判断异常（已放行）：${error?.message ?? error}`);
    return { ok: false, recipient: 'other', why: '判断失败已放行（异常）', failure: 'error', latencyMs: Math.round(Date.now() - startedAt), shadow };
  }
}
