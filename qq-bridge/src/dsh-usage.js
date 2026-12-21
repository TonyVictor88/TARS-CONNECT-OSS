// src/dsh-usage.js
//
// 只读数据层：把 DSH 桌面版「余额挂件」的两个本地 JSON 读成结构化结果。
//
//   1. <DSH_USAGE_DIR>/provider-snapshots.json  —— 各 provider 快照，余额只在 deepseek-official
//   2. <DSH_USAGE_DIR>/usage-ledger.json        —— days[YYYY-MM-DD][provider][model] 用量账本
//
// 设计铁律：
//   * 纯只读。本模块不含任何写文件调用（无 writeFile / appendFile / mkdir / rm）。
//   * 永不抛异常。任何 IO / JSON / 类型问题都降级成 ok:false、null 字段或 0，并写进 note。
//   * balance.total 原样透出字符串（DSH 自己的规范：原始字符串保持不变，绝不 parseFloat 再回格式化）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE_SNAPSHOTS = 'provider-snapshots.json';
const FILE_LEDGER = 'usage-ledger.json';
const FILE_WIDGET = '.dshw-usage.json';
const WIDGET_RELATIVE = '../../vivian/home/.dshw-usage.json';
const BALANCE_PROVIDER = 'deepseek-official';
const MAX_BY_MODEL = 5;
const VALID_PERIODS = new Set(['session', 'today', '24h', '7d']);

/** DSH 用量目录：<homedir>/.dsh/dsh-usage。可用环境变量 DSH_USAGE_DIR 覆盖（测试用）。 */
export const DSH_USAGE_DIR = (() => {
  const fromEnv = String(process.env.DSH_USAGE_DIR || '').trim();
  if (fromEnv) {
    try {
      return path.resolve(fromEnv);
    } catch {
      /* 落回默认 */
    }
  }
  return path.join(os.homedir(), '.dsh', 'dsh-usage');
})();

// ---------------------------------------------------------------- 小工具

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 任意值 → 非负有限数字。脏数据一律 0，不抛错。 */
function toNum(v) {
  const n = typeof v === 'string' ? Number(v.trim()) : Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

function emptyTokens() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  };
}

/** 本地时区的 YYYY-MM-DD */
function localDateKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 从 now 往回取 n 天的本地日期键（新 → 旧），用本地构造器逐日回退以避开 DST 的 24h 偏差。 */
function dayKeysBack(n, nowMs) {
  const base = new Date(nowMs);
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push(localDateKey(new Date(base.getFullYear(), base.getMonth(), base.getDate() - i)));
  }
  return out;
}

/** 只读读取 + 解析指定文件路径。返回 { ok, value, error }，绝不抛。 */
function readJsonPath(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const code = err && err.code ? err.code : '';
    if (code === 'ENOENT') return { ok: false, value: null, error: '不存在', file, errorKind: 'missing' };
    return { ok: false, value: null, error: (err && err.message) || String(err), file, errorKind: 'io' };
  }
  try {
    const value = JSON.parse(text);
    if (!isPlainObject(value)) {
      return { ok: false, value: null, error: '顶层不是对象', file, errorKind: 'shape' };
    }
    return { ok: true, value, error: '', file, errorKind: '' };
  } catch (err) {
    return { ok: false, value: null, error: (err && err.message) || String(err), file, errorKind: 'json' };
  }
}

/** 只读读取 + 解析目录里的文件。 */
function readJsonFile(dir, name) {
  return readJsonPath(path.join(dir, name));
}

// ---------------------------------------------------------------- 余额

/** 从 snapshots 里取 deepseek-official 的余额；类型不对一律 null。 */
function extractBalance(snapshots) {
  const providers = snapshots && isPlainObject(snapshots.providers) ? snapshots.providers : null;
  if (!providers) return null;
  const entry = providers[BALANCE_PROVIDER];
  if (!isPlainObject(entry)) return null;
  const bal = entry.balance;
  if (!isPlainObject(bal)) return null;

  // totalBalance 必须是非空字符串。是数字说明格式变了，宁可 null 也不擅自格式化。
  const total = bal.totalBalance;
  if (typeof total !== 'string' || !total.trim()) return null;

  const currency = typeof bal.currency === 'string' && bal.currency.trim() ? bal.currency : '';
  const updatedAt = Number.isFinite(Number(bal.updatedAt))
    ? Number(bal.updatedAt)
    : Number.isFinite(Number(entry.updatedAt))
      ? Number(entry.updatedAt)
      : 0;

  return { total, currency, updatedAt };
}

/** VIVIAN 嵌入式 DSH 写下的实时余额文件 → 统一 balance 形状；坏数据返回 null。 */
function extractWidgetBalance(widget, file) {
  if (!isPlainObject(widget)) return null;
  const accounting = isPlainObject(widget.accounting) ? widget.accounting : {};
  const activeName = typeof accounting.active === 'string' ? accounting.active.trim() : '';
  const books = isPlainObject(accounting.books) ? accounting.books : {};
  const activeBook = activeName && isPlainObject(books[activeName]) ? books[activeName] : null;
  const days = activeBook && isPlainObject(activeBook.days) ? activeBook.days : {};

  const dayKeys = Object.keys(days)
    .filter((key) => /^\d{4}-\d{2}-\d{2}$/.test(key))
    .sort();
  const declaredDate = typeof widget.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(widget.date) ? widget.date : '';
  const dayKey = declaredDate && isPlainObject(days[declaredDate])
    ? declaredDate
    : (dayKeys.length ? dayKeys[dayKeys.length - 1] : '');
  const day = dayKey && isPlainObject(days[dayKey]) ? days[dayKey] : null;

  let total = '';
  const lastBalance = Number(widget.lastBalance);
  if (Number.isFinite(lastBalance) && lastBalance >= 0) {
    total = lastBalance.toFixed(2);
  } else if (day) {
    const lastUnits = Number(day.lastUnits);
    if (Number.isFinite(lastUnits) && lastUnits >= 0) total = (lastUnits / 1e8).toFixed(2);
  }
  if (!total) return null;

  const currency = activeBook && typeof activeBook.currency === 'string' && activeBook.currency.trim()
    ? activeBook.currency.trim()
    : 'CNY';

  const rawUpdatedAt = [
    Number(activeBook && activeBook.lastAt),
    Number(day && day.lastAt)
  ].find((n) => Number.isFinite(n) && n > 0) || 0;
  let updatedAt = rawUpdatedAt;
  if (!updatedAt) {
    try {
      updatedAt = Number(fs.statSync(file).mtimeMs) || 0;
    } catch {
      updatedAt = 0;
    }
  }

  let todaySpendCNY = null;
  const todayUsage = Number(widget.todayUsage);
  if (Number.isFinite(todayUsage) && todayUsage >= 0) {
    todaySpendCNY = todayUsage;
  } else if (day) {
    const debitUnits = Number(day.debitUnits);
    if (Number.isFinite(debitUnits) && debitUnits >= 0) todaySpendCNY = Number((debitUnits / 1e8).toFixed(2));
  }

  return {
    total,
    currency,
    updatedAt,
    todaySpendCNY,
    date: declaredDate || dayKey
  };
}

/** 实时余额候选路径：显式 env 优先；生产默认才探测 VIVIAN 与 homedir 两处。 */
function resolveWidgetCandidates() {
  const fromEnv = String(process.env.DSH_WIDGET_USAGE_FILE || '').trim();
  if (fromEnv) {
    try {
      return [path.resolve(fromEnv)];
    } catch {
      return [];
    }
  }
  if (String(process.env.DSH_USAGE_DIR || '').trim()) return [];
  const out = [];
  try {
    out.push(path.resolve(path.dirname(fileURLToPath(import.meta.url)), WIDGET_RELATIVE));
  } catch {
    /* 路径解析失败就只试 homedir */
  }
  out.push(path.join(os.homedir(), '.dsh', FILE_WIDGET));
  return out;
}

function readWidgetBalance(file) {
  const read = readJsonPath(file);
  if (!read.ok) return { read, balance: null };
  return { read, balance: extractWidgetBalance(read.value, file) };
}

// ---------------------------------------------------------------- 账本

/**
 * 聚合若干天的账本。
 * @returns {{ totals: object, models: Array<object>, dayHits: number, entries: number }}
 */
function aggregateDays(days, keys) {
  const totals = emptyTokens();
  const modelMap = new Map();
  let dayHits = 0;
  let entries = 0;

  for (const key of keys) {
    const day = days[key];
    if (!isPlainObject(day)) continue;
    let touched = false;

    for (const provider of Object.keys(day)) {
      const models = day[provider];
      if (!isPlainObject(models)) continue;

      for (const model of Object.keys(models)) {
        const rec = models[model];
        if (!isPlainObject(rec)) continue;

        const inputTokens = toNum(rec.inputTokens);
        const outputTokens = toNum(rec.outputTokens);
        const cacheReadTokens = toNum(rec.cacheReadTokens);

        totals.inputTokens += inputTokens;
        totals.outputTokens += outputTokens;
        totals.cacheReadTokens += cacheReadTokens;
        totals.cacheWriteTokens += toNum(rec.cacheWriteTokens);
        totals.reasoningTokens += toNum(rec.reasoningTokens);
        entries += 1;
        touched = true;

        const id = `${provider}\u0000${model}`;
        const prev = modelMap.get(id);
        if (prev) {
          prev.inputTokens += inputTokens;
          prev.outputTokens += outputTokens;
          prev.cacheReadTokens += cacheReadTokens;
        } else {
          modelMap.set(id, { provider, model, inputTokens, outputTokens, cacheReadTokens });
        }
      }
    }

    if (touched) dayHits += 1;
  }

  const models = Array.from(modelMap.values())
    .sort((a, b) => {
      const sa = a.inputTokens + a.outputTokens;
      const sb = b.inputTokens + b.outputTokens;
      if (sb !== sa) return sb - sa;
      // 同分时稳定排序：先 provider 再 model，避免输出顺序抖动
      const pa = `${a.provider}/${a.model}`;
      const pb = `${b.provider}/${b.model}`;
      return pa < pb ? -1 : pa > pb ? 1 : 0;
    })
    .slice(0, MAX_BY_MODEL);

  return { totals, models, dayHits, entries };
}

function periodKeys(period, nowMs) {
  switch (period) {
    case '24h':
      // 按天边界近似：今天 + 昨天
      return dayKeysBack(2, nowMs);
    case '7d':
      return dayKeysBack(7, nowMs);
    case 'session':
    case 'today':
    default:
      return dayKeysBack(1, nowMs);
  }
}

// ---------------------------------------------------------------- 主入口

/**
 * 读取 DSH 用量与余额。永不抛异常。
 *
 * @param {{
 *   period?: 'session'|'today'|'24h'|'7d',  // 统计窗口，默认 'today'
 *   now?: number,                            // 时间基准（ms），默认 Date.now()
 *   dir?: string                             // 覆盖 DSH_USAGE_DIR（测试/备用）
 * }} [opts]
 * @returns {{
 *   ok: boolean,
 *   balance: { total: string, currency: string, updatedAt: number } | null,
 *   today: { inputTokens:number, outputTokens:number, cacheReadTokens:number,
 *            cacheWriteTokens:number, reasoningTokens:number } | null,
 *   byModel: Array<{ provider:string, model:string, inputTokens:number, outputTokens:number,
 *                    cacheReadTokens:number }>,
 *   periodTokens: number,
 *   period: string,
 *   note: string
 * }}
 */
export function readDshUsage(opts = {}) {
  const o = isPlainObject(opts) ? opts : {};

  const periodRaw = typeof o.period === 'string' ? o.period.trim() : '';
  const period = VALID_PERIODS.has(periodRaw) ? periodRaw : 'today';

  const nowMs = Number.isFinite(Number(o.now)) ? Number(o.now) : Date.now();
  const todayKey = localDateKey(new Date(nowMs));

  let dir = DSH_USAGE_DIR;
  if (typeof o.dir === 'string' && o.dir.trim()) {
    dir = path.resolve(o.dir.trim());
  }

  const notes = [];

  // ---- 余额
  let balance = null;
  let snapshotsOk = false;
  let widgetUsed = false;
  const snapshotsRead = readJsonFile(dir, FILE_SNAPSHOTS);
  if (snapshotsRead.ok) {
    snapshotsOk = true;
    balance = extractBalance(snapshotsRead.value);
    if (!balance) {
      notes.push(`${FILE_SNAPSHOTS} 里没有可用的 ${BALANCE_PROVIDER} 余额`);
    }
  } else if (snapshotsRead.errorKind === 'missing') {
    notes.push(`${FILE_SNAPSHOTS} 不存在，无余额信息`);
  } else if (snapshotsRead.errorKind === 'json') {
    notes.push(`${FILE_SNAPSHOTS} 解析失败：${snapshotsRead.error}`);
  } else {
    notes.push(`${FILE_SNAPSHOTS} 读取失败：${snapshotsRead.error}`);
  }

  // ---- VIVIAN 嵌入式 DSH 的实时余额（只读；显式 dir/DSH_USAGE_DIR 隔离时完全不探测）
  const explicitWidget = Boolean(String(process.env.DSH_WIDGET_USAGE_FILE || '').trim());
  const probeWidget = explicitWidget || (!(typeof o.dir === 'string' && o.dir.trim())
    && !String(process.env.DSH_USAGE_DIR || '').trim());
  let widget = null;
  if (probeWidget) {
    for (const file of resolveWidgetCandidates()) {
      const result = readWidgetBalance(file);
      if (result.balance) {
        widget = { ...result.balance, file };
        break;
      }
      if (explicitWidget && result.read && !result.read.ok && result.read.errorKind !== 'missing') {
        notes.push(`${FILE_WIDGET} 读取失败：${result.read.error}`);
      }
    }
  }
  if (widget) {
    if (!balance || balance.updatedAt <= 0 || widget.updatedAt > balance.updatedAt) {
      balance = { total: widget.total, currency: widget.currency, updatedAt: widget.updatedAt };
      widgetUsed = true;
      const spend = widget.date === todayKey && Number.isFinite(widget.todaySpendCNY)
        ? `，今日花费 ${widget.todaySpendCNY.toFixed(2)} ${widget.currency}`
        : '';
      notes.push(`余额来自实时文件 ${FILE_WIDGET}（${widget.total} ${widget.currency}${spend}）`);
    } else {
      notes.push(`${FILE_WIDGET} 余额较旧（${widget.updatedAt} <= ${balance.updatedAt}），沿用 ${FILE_SNAPSHOTS}`);
    }
  }
  const todaySpendCNY = widgetUsed && widget.date === todayKey && Number.isFinite(widget.todaySpendCNY)
    ? widget.todaySpendCNY
    : null;

  // ---- 账本
  let ledgerOk = false;
  let today = null;
  let byModel = [];
  let periodTokens = 0;
  let periodHitDays = 0;
  let periodTotals = null;

  const ledgerRead = readJsonFile(dir, FILE_LEDGER);
  if (ledgerRead.ok) {
    const days = isPlainObject(ledgerRead.value.days) ? ledgerRead.value.days : null;
    if (!days) {
      notes.push(`${FILE_LEDGER} 缺少 days 对象`);
    } else {
      ledgerOk = true;

      // today 永远是「本机今天」，与 period 无关
      const todayAgg = aggregateDays(days, [todayKey]);
      today = todayAgg.totals;
      if (todayAgg.dayHits === 0) {
        notes.push('DSH 用量账本：今天无记录');
      }

      const keys = periodKeys(period, nowMs);
      const agg = period === 'today' || period === 'session' ? todayAgg : aggregateDays(days, keys);
      byModel = agg.models;
      periodTokens = agg.totals.inputTokens + agg.totals.outputTokens;
      periodHitDays = agg.dayHits;
      periodTotals = agg.totals;
    }
  } else if (ledgerRead.errorKind === 'missing') {
    notes.push(`${FILE_LEDGER} 不存在，仅返回余额`);
  } else if (ledgerRead.errorKind === 'json') {
    notes.push(`${FILE_LEDGER} 解析失败：${ledgerRead.error}`);
  } else if (ledgerRead.errorKind === 'shape') {
    notes.push(`${FILE_LEDGER} 解析失败：${ledgerRead.error}`);
  } else {
    notes.push(`${FILE_LEDGER} 读取失败：${ledgerRead.error}`);
  }

  // ---- 正常路径下给一句有信息量的说明
  if (ledgerOk) {
    const windowLabel = period === '24h' ? '近24小时' : period === '7d' ? '近7天' : '今天';
    const parts = [];
    if (periodHitDays > 0 && periodTotals) {
      parts.push(
        `${windowLabel} ${periodTokens} tokens（输入 ${periodTotals.inputTokens} / 输出 ${periodTotals.outputTokens}）`,
      );
    }
    if (balance) {
      parts.push(`余额 ${balance.total} ${balance.currency}`.trim());
    }
    if (parts.length) notes.unshift(`DSH 用量账本：${parts.join('，')}`);
  }

  const ok = snapshotsOk || ledgerOk || widgetUsed;

  return {
    ok,
    balance,
    today,
    byModel,
    periodTokens,
    period,
    todaySpendCNY,
    note: notes.length ? notes.join('；') : 'DSH 用量账本：读取成功',
  };
}

export default readDshUsage;
