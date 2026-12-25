/**
 * 群聊相关性闸门（LLM）—— 2026-11-03 新增。
 *
 * 目的：概率 / 提问 / 主动机会这类**软触发**只说明「群里冒了新消息，可以抬头看一眼」，
 * 不说明「这话跟她有关」。她真正想要的是：先想一下大家在聊什么，**跟她无关的话题 95% 都跳过**。
 * 本模块只做一件事——看最近几条群消息，回答 `related: true|false`。
 *
 * ── 三条铁律（顺序不能反）────────────────────────────────────────────────
 *   1. **失败即放行**。判断超时 / 没凭据 / HTTP 错 / 输出解析不出来，一律 related=true。
 *      宁可让她多说一句无关的话，也不能让一个挂掉的判断器把她变成哑巴。
 *   2. **影子优先**。shadow=true（默认）时判定照跑、结果照记，但**一条都不真拦**。
 *      先看它判得准不准，再决定开不开。真拦只有 shadow=false 才会发生。
 *   3. **硬触发不过闸门**。@ / 名字 / 拍一拍 / 指定成员 / 手动唤醒 / 回复检查 一律直接放行，
 *      连模型都不调用（那些是「明确在叫她」，再判断只是白白多花一次调用和几秒钟）。
 *
 * 本模块不做 IO、不做缓存、不认会话状态 —— 那些都在桥里（见 gateAllowWakeV2）。
 * 这里只收「一段消息 + 一句人设」，回「related / why / latencyMs」。
 */
import https from 'node:https';
import { URL } from 'node:url';
import { resolveSafeAddresses } from './safe-fetch.js';
import { readDshCredential } from './web-search.js';

// ── 默认值 ────────────────────────────────────────────────────────────────
// 端点/模型/凭据与 mood-judge.js / web-search.js 同一套（那条路已实测通）。
const DEFAULT_BASE_URL = 'https://api.deepseek.com/anthropic/v1';
const DEFAULT_MODEL = 'deepseek-v4-flash';
const DEFAULT_API_VERSION = '2023-06-01';
const DEFAULT_KEY_ENV = 'DEEPSEEK_API_KEY';
// 3 秒硬上限：判断器是**唤醒路径上的阻塞调用**，等它超过 3 秒的代价比判错一句大得多。
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_MAX_MESSAGES = 10;
// max_tokens 给 200 就够（输出只有一个小 JSON）：推理模型开思考会把额度全烧在 thinking 上，
// 所以下面**一律带 thinking:{type:'disabled'}**（本机实测开思考慢 5~10 倍，且这个任务不需要）。
const DEFAULT_MAX_TOKENS = 200;
const MAX_RESPONSE_BYTES = 64 * 1024;
// 单条消息进提示词的长度上限：判断「在聊什么」不需要整段原文，截断还能压住成本。
const MAX_MESSAGE_CHARS = 140;

// ── 判定提示词 ────────────────────────────────────────────────────────────
// 判据只看一件事：这段话里有没有在说她 / 点她 / 问她，或者是一件她插嘴会有用的事。
// 最后一条「拿不准给 false」是刻意的默认偏置 —— 与「无关的 95% 跳过」是同一件事。
export function buildGateSystemPrompt(entity) {
  const name = String(entity?.displayName ?? '').trim();
  const nicks = Array.isArray(entity?.nicknames) ? entity.nicknames.map((n) => String(n || '').trim()).filter(Boolean) : [];
  const label = name ? `「${name}」` : '当前角色';
  const alias = nicks.length ? `（也叫「${nicks.join('」「')}」）` : '';
  const summary = String(entity?.personaSummary ?? '').trim();
  const whoLine = name
    ? `${name}${alias}，群里的常驻成员。${summary ? `${summary}` : ''}跟这些人已经熟了，会插话、会吐槽、会陪着聊，但不想每句都接。`
    : '当前配置的角色，群里的常驻成员。跟这些人已经熟了，会插话、会吐槽、会陪着聊，但不想每句都接。';
  return `你在判断一件事：QQ 群里刚冒出来的这几条消息，值不值得把${label}从后台叫醒。

【她是谁】
${whoLine}
她不在场的时候，群里照样在聊她听不懂或者不关心的事——那种时候她安静待着就好。

【只回答一个问题】
这些消息里，有没有「在说她、点她、问她」，或者「她插一句会有用 / 会让人高兴」的事？

related = true，只在这些情况：
- 有人叫她、@她、问她、提到她的名字；
- 有人接她刚说过的话、反驳或追问她；
- 话题正是她会、也能帮上忙的：有人在求建议 / 求解 / 明显在等人接一句；
- 群里的事跟她有关：她参与过的话题继续了，或者有人在转述她的话。

related = false，这些情况一律 false：
- 群友之间互相聊，话题跟她没关系；
- 纯玩梗、复读、刷屏、表情、感叹、无意义附和；
- 别人的私事 / 技术细节，她插不上嘴也不会被期待；
- 只是「有人吗」「在吗」「哈哈哈哈」这类空话。

拿不准的时候给 false。把她叫出来空说一句，比让她安静听着更糟。

【输出】只输出一个 JSON，不要解释，不要代码围栏，不要多余文字：
{"related": true, "why": "一句话理由（中文，20 字以内）"}`;
}

export const GATE_SYSTEM_PROMPT = buildGateSystemPrompt();

/**
 * 拼「要判断的这几条消息」。messages 由桥按时间正序整理好：
 *   [{ sender, text, self, at }]  self=true 表示这条是她自己发的。
 * 返回空串表示没有可判的内容（调用方应当直接放行）。
 */
export function buildGateUserMessage(messages, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const rows = [];
  const selfTag = opts?.selfName ? `${String(opts.selfName).trim()}（你自己）` : '你自己';
  for (const m of list) {
    const text = String(m?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const who = m?.self ? selfTag : (String(m?.sender ?? '').trim() || '某人');
    const body = text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
    rows.push(`${who}：${body}`);
  }
  if (!rows.length) return '';
  const note = String(opts?.note ?? '').trim();
  return `${note ? `${note}\n\n` : ''}群聊最近 ${rows.length} 条（从早到晚）：\n${rows.join('\n')}\n\n只输出那个 JSON。`;
}

// ── 解析 ──────────────────────────────────────────────────────────────────
function tryJson(text) {
  const s = String(text ?? '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch {}
  // 模型偶尔会在 JSON 前后带一句话：取第一个 { 到最后一个 } 再试一次。
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i >= 0 && j > i) {
    try { return JSON.parse(s.slice(i, j + 1)); } catch {}
  }
  return null;
}

/** 宽松地把各种「是/否」读成布尔。读不出来返回 null。 */
function booleanOf(value) {
  if (value === true || value === false) return value;
  if (typeof value === 'number') return value !== 0;
  const s = String(value ?? '').trim().toLowerCase();
  if (!s) return null;
  if (['true', '1', 'yes', 'y', '相关', '是', '有关', 'related'].includes(s)) return true;
  if (['false', '0', 'no', 'n', '无关', '否', '不相关', 'unrelated'].includes(s)) return false;
  return null;
}

/**
 * 容错解析。任何坏输入都返回 null（不抛错）。
 * 覆盖：代码围栏 / 前后带解释 / 字段名大小写不同 / 中文键 / 包了一层 result。
 */
export function parseGateOutput(text) {
  const obj = tryJson(text);
  if (!obj || typeof obj !== 'object') return null;
  const root = (obj.result && typeof obj.result === 'object') ? obj.result : obj;
  const relatedRaw = root.related ?? root.Related ?? root.RELATED ?? root.相关性 ?? root.相关;
  const related = booleanOf(relatedRaw);
  if (related === null) return null;
  const why = String(root.why ?? root.reason ?? root.理由 ?? root.Reason ?? '').replace(/\s+/g, ' ').trim();
  return { related, why: why.slice(0, 120) };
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

/** 配置解析。**默认关闭**：没在 config.json 里显式打开就什么都不做。 */
export function resolveGateConfig(cfg) {
  const raw = cfg?.socialV2?.relevanceGate;
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  return {
    enabled: boolOf(o.enabled, false) === true,
    // 影子默认**开**：配置里没写 shadow 就当 true（只记录不真拦）。
    shadow: boolOf(o.shadow, true) !== false,
    maxMessages: numOf(o.maxMessages, DEFAULT_MAX_MESSAGES, 3, 30),
    timeoutMs: numOf(o.timeoutMs, DEFAULT_TIMEOUT_MS, 200, 20000),
    model: typeof o.model === 'string' && o.model.trim() ? o.model.trim() : DEFAULT_MODEL,
    baseURL: typeof o.baseURL === 'string' && o.baseURL.trim() ? o.baseURL.trim().replace(/\/+$/, '') : DEFAULT_BASE_URL,
    apiKey: typeof o.apiKey === 'string' ? o.apiKey.trim() : '',
    apiKeyEnv: typeof o.apiKeyEnv === 'string' && o.apiKeyEnv.trim() ? o.apiKeyEnv.trim() : DEFAULT_KEY_ENV,
    maxTokens: numOf(o.maxTokens, DEFAULT_MAX_TOKENS, 32, 2000),
    temperature: numOf(o.temperature, 0, 0, 1)
  };
}

/** 凭据三级回退：config → 环境变量 → DSH 的 .credentials.yaml。key 永不落日志。 */
export function resolveGateKey(conf) {
  const literal = String(conf?.apiKey ?? '').trim();
  if (literal) return { key: literal, source: 'config' };
  const envName = String(conf?.apiKeyEnv || DEFAULT_KEY_ENV);
  const fromEnv = String(process.env?.[envName] ?? '').trim();
  if (fromEnv) return { key: fromEnv, source: 'env' };
  const fromDsh = readDshCredential(envName);
  if (fromDsh) return { key: fromDsh, source: 'dsh-credentials' };
  return { key: '', source: 'none' };
}

// ── HTTP 出口（自带，与 mood-judge 同构，不复用其内部函数） ────────────────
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
      const error = Object.assign(new Error('闸门请求已放弃'), { code: 'ABORTED' });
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
        const error = Object.assign(new Error('闸门请求超时'), { code: 'TIMEOUT' });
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
    throw Object.assign(new Error('relevanceGate.baseURL 无效'), { code: 'BAD_URL' });
  }
  if (url.protocol !== 'https:') {
    throw Object.assign(new Error('relevanceGate.baseURL 必须是 https（API key 只能发往加密端点）'), { code: 'BAD_URL' });
  }
  if (url.username || url.password) {
    throw Object.assign(new Error('relevanceGate.baseURL 不能包含凭据'), { code: 'BAD_URL' });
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
  throw lastError ?? new Error('闸门请求失败');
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

// 无凭据只记一次日志：每次唤醒都记一行会把 bridge.log 刷满。
let keylessLogged = false;

/**
 * 判一批消息。**永不抛错**；失败一律 `ok:false`，调用方据此**放行**。
 * ctx:
 *   { cfg, messages, note, log, transport, baseURL, timeoutMs, model }
 * 返回:
 *   { ok:true, related, why, latencyMs, raw }
 *   { ok:false, related:true, why:'判断失败已放行（<原因>）', failure:'disabled'|'nokey'|'timeout'|'http-xxx'|'parse'|'error', latencyMs }
 */
export async function judgeRelevance(ctx = {}) {
  const conf = resolveGateConfig(ctx.cfg);
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  const timeoutMs = numOf(ctx.timeoutMs, conf.timeoutMs, 1, 60000);
  const userMessage = buildGateUserMessage(ctx.messages, { note: ctx.note });
  if (!userMessage) return { ok: false, related: true, why: '判断失败已放行（没有可判的消息）', failure: 'empty', latencyMs: 0 };

  const { key: apiKey } = resolveGateKey(conf);
  if (!apiKey) {
    if (!keylessLogged) {
      keylessLogged = true;
      log('[gate] 没有可用的 API 凭据（config / 环境变量 / .credentials.yaml 都没有），相关性闸门自动放行');
    }
    return { ok: false, related: true, why: '判断失败已放行（无凭据）', failure: 'nokey', latencyMs: 0 };
  }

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
      system: GATE_SYSTEM_PROMPT,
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
        'user-agent': 'qq-bridge-relevance-gate/0.1.0'
      }
    });

    let res;
    try {
      res = await withDeadline(call, timeoutMs, () => controller.abort());
    } catch (error) {
      controller.abort();
      const latencyMs = Math.round(Date.now() - startedAt);
      const failure = (error?.code === 'TIMEOUT' || error?.code === 'ABORTED') ? 'timeout' : 'error';
      log(`[gate] 判断失败（${failure}，${error?.message ?? error}），已放行`);
      return { ok: false, related: true, why: `判断失败已放行（${failure}）`, failure, latencyMs };
    }

    const latencyMs = Math.round(Date.now() - startedAt);
    const status = Number(res?.status) || 0;
    if (status < 200 || status >= 300) {
      log(`[gate] 判断接口 HTTP ${status}，已放行`);
      return { ok: false, related: true, why: `判断失败已放行（http-${status}）`, failure: `http-${status}`, latencyMs };
    }
    const raw = textOfResponse(res?.text);
    const parsed = parseGateOutput(raw);
    if (!parsed) {
      log(`[gate] 判断输出无法解析，已放行：${String(raw ?? '').slice(0, 80)}`);
      return { ok: false, related: true, why: '判断失败已放行（输出无法解析）', failure: 'parse', latencyMs };
    }
    return { ok: true, related: parsed.related, why: parsed.why, latencyMs, raw: String(raw ?? '').slice(0, 500) };
  } catch (error) {
    log(`[gate] 判断异常（已放行）：${error?.message ?? error}`);
    return { ok: false, related: true, why: '判断失败已放行（异常）', failure: 'error', latencyMs: Math.round(Date.now() - startedAt) };
  }
}
