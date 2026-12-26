'use strict';

/**
 * low-power · 态势感知（P4，原「低功耗常驻」）前端页
 *
 * 只读数据：GET /api/low-power（插件 runtime → server/data/local/low-power.ts）
 *   - 桥 3100 实时状态 / 本机 LMC 8080 探活（detectedModels / activeModel）/ config.json 离线兜底
 *   - GET /api/system/services：只取 bridge 行（id:'bridge'）与 lmc 行，行内动作、token 族全部跟随接口
 * 写动作：一律走 _shared/write-client 的 postWithWriteGate——它内部现签一次性 token（按
 *   pluginId + action 族）再打目标写口，并负责进程内防连点锁与按钮过渡态恢复；
 *   本文件不再自签 token、不接触任何 token 字符串。
 *   低功耗档位写打 POST /api/low-power；桥启停按行 ownerPlugin/tokenFamily 签后再打行内 act.path；
 *   小模型写打 POST /api/low-power/standalone。
 *
 * 渲染约束（契约 §八硬边界）：只用 ui.el / textContent，禁用 HTML 字符串注入类接口；
 * 按钮用 span + role=button，不写 el('button') 字面量；笔记按签名整体重绘（≤30 条，代价可控）。
 */

import { makeBlock } from '../_shared/blocks.js';
import { postWithWriteGate } from '../_shared/write-client.js';
import { createPollGuard } from '../_shared/poll-guard.js';

const PLUGIN_ID = 'low-power';
const ACTION_FAMILY = 'low-power';
const NOTE_LIMIT = 30;
const POLL_MS = 3000;

const MODE_TEXT = { off: '关闭', subtick: '0 模型机械模式', vrr: 'LMC 动态常驻', standalone: '小模型模式' };
const MODE_SHORT = { off: '关闭', subtick: '机械模式', vrr: 'LMC 动态', standalone: '小模型模式' };
const PROFILE_TEXT = { off: '关闭', mechanical: '0 模型机械模式', standalone: '小模型模式', lmc: 'LMC 动态常驻' };
const PROFILE_SHORT = { off: '关闭', mechanical: '机械模式', standalone: '小模型模式', lmc: 'LMC 动态' };
const TIER_TEXT = { high: '高刷', standby: '平稳', night: '夜间休眠', subtick: '机械档', off: '关闭', offline: '离线兜底' };

const NUM_FIELDS = [
  ['highIntervalMs', '高刷间隔', 15000, 600000],
  ['standbyIntervalMs', '平稳间隔', 60000, 3600000],
  ['nightIntervalMs', '夜间间隔', 300000, 7200000],
  ['softWakeCooldownMs', '软唤醒冷却', 60000, 7200000],
];

const SERVICE_LABEL = { start: '已启动', stop: '已停止', restart: '已重启' };

/* ---------- 纯工具 ---------- */

function text(v, max = 200) {
  const s = v == null ? '' : String(v);
  return s.length > max ? s.slice(0, max) : s;
}

function fmtInterval(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '未返回';
  const sec = Math.round(n / 1000);
  if (sec < 60) return sec + ' 秒';
  const min = Math.round(sec / 60);
  if (min < 60) return min + ' 分钟';
  const hours = min / 60;
  return (Number.isInteger(hours) ? String(hours) : hours.toFixed(1)) + ' 小时';
}

function fmtClock(at) {
  const n = Number(at);
  if (!Number.isFinite(n) || n <= 0) return '未返回';
  const d = new Date(n);
  const p = (x) => (x < 10 ? '0' + x : String(x));
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function scopeLabel(scope) {
  const s = text(scope, 40);
  if (s === 'owner_private') return '私聊';
  if (s.indexOf('group:') === 0) return '群聊';
  return '未知域';
}

function modeLabel(mode) {
  return MODE_TEXT[mode] || '未返回';
}

function tierLabel(tier) {
  return TIER_TEXT[tier] || '未返回';
}

/* 错误码 → 人话（后端 errors、写门与本页服务写门错误码同口径）。 */
function humanizeCode(res) {
  const code = res && typeof res.error === 'string' ? res.error : '';
  const field = res && res.field ? '（' + text(res.field, 32) + '）' : '';
  switch (code) {
    case 'token_failed': return '鉴权失败：没有取到一次性令牌';
    case 'token_invalid': return '令牌失效：请刷新页面后重试';
    case 'token_expired': return '令牌已过期：请刷新页面后重试';
    case 'token_scope': return '令牌作用域不符：请刷新页面后重试';
    case 'origin_mismatch': return '同源校验未通过';
    case 'content_type': return '请求头不是 JSON';
    case 'bad_request': return '请求体不是合法 JSON';
    case 'invalid_field': return '有白名单外的字段' + field + '（baseURL 固定本机，不可改）';
    case 'invalid_value': return '参数取值不合法' + field;
    case 'config_corrupt': return 'config.json 损坏，已拒绝写入';
    case 'backup_failed': return '备份失败，已中止';
    case 'persist_failed': return '落盘失败';
    case 'readback_mismatch': return '回读校验失败，已回滚';
    case 'inflight': return '上一次写入尚未结束，稍后重试';
    case 'op_in_flight': return '上一次操作仍在进行中，请稍候';
    case 'bridge_offline': return '桥离线：已走本地落盘兜底';
    case 'request_timeout': return '请求超时';
    case 'action_not_allowed': return '该动作不在服务写门白名单内';
    case 'service_decl_missing': return '服务清单里没有这一行（或未声明可写）';
    case 'start_timeout': return '启动超时：端口迟迟未就绪';
    case 'port_busy': return '端口被占用：先查占用进程';
    case 'stop_timeout': return '停止超时：进程未在时限内退出';
    case 'entry_missing': return '启动入口缺失（entry 文件不存在）';
    default: return code ? '操作失败 · ' + code : '操作失败（后端未返回错误码）';
  }
}

/* 失败回执：保留业务码原文，并透传后端 detail（错误体已 passthroughErrors）。 */
function humanize(res) {
  const base = humanizeCode(res);
  const detail = res && typeof res.detail === 'string' ? text(res.detail, 160) : '';
  return detail ? base + ' · ' + detail : base;
}

/* 回执文案：优先后端 note；桥透传/本地兜底两条路径分开说人话。 */
function composeReceipt(res) {
  if (!res || res.ok === false) return { ok: false, msg: humanize(res) };
  const parts = [];
  const mode = (res.profile && PROFILE_SHORT[res.profile]) || MODE_SHORT[res.mode] || text(res.mode, 16) || '';
  parts.push(mode ? '已切到 ' + mode : '操作已提交');
  if (res.resolvedModel) parts.push('模型 ' + text(res.resolvedModel, 32));
  if (res.via === 'bridge') parts.push('已透传 3100 热生效');
  else if (res.via === 'config') parts.push('桥离线，已落盘（重启桥后生效）');
  const bridge = res.bridge && typeof res.bridge === 'object' ? res.bridge : null;
  if (bridge && typeof bridge.note === 'string' && bridge.note) parts.push(text(bridge.note, 120));
  if (Array.isArray(res.rejected) && res.rejected.length > 0) parts.push('被拒字段：' + res.rejected.join(', '));
  return { ok: true, msg: parts.join(' · ') };
}

/* 独立小模型失败回执：不吞错，依次透传后端 error / detail / logTail / message。 */
function saErrorText(res) {
  if (!res || typeof res !== 'object') return '';
  const parts = [];
  if (typeof res.error === 'string' && res.error) parts.push(res.error);
  if (typeof res.detail === 'string' && res.detail) parts.push(res.detail);
  const tailRaw = res.logTail;
  const tail = Array.isArray(tailRaw) ? tailRaw.slice(-1)[0] : tailRaw;
  if (typeof tail === 'string' && tail) parts.push('日志尾：' + tail);
  if (typeof res.message === 'string' && res.message) parts.push(res.message);
  return parts.filter(Boolean).slice(0, 3).join(' · ');
}

/* W47：独立小模型托管表（standaloneManaged）—— 生命周期与失败原因的唯一真源之一。
   GET /api/low-power 透出的是数组（老形状 { running_qwen: bool } 也兼容）。 */
function managedList(s) {
  const src = s && typeof s === 'object' ? s : {};
  const raw = src.standaloneManaged;
  if (Array.isArray(raw)) return raw.filter((m) => m && typeof m === 'object');
  if (raw && typeof raw === 'object') {
    const out = [];
    Object.keys(raw).forEach((key) => {
      const m = raw[key];
      if (!m || typeof m !== 'object') return;
      out.push({ modelId: m.modelId || key, port: Number(m.port) || 0, status: m.status, lastError: m.lastError });
    });
    return out;
  }
  return [];
}

function managedSignature(s) {
  return managedList(s).map((m) => [text(m.modelId, 40), Number(m.port) || 0, text(m.status, 12), text(m.lastError, 60)].join(':')).join('|');
}


/* 当前实际接管低功耗的端点：独立小模型优先看「选中/在跑」，否则 LMC 8080。
   W47 核心：不再因为 8080 离线就断定「0 模型机械模式」——:8084/:8085 在跑就是在跑。 */
function endpointView(s) {
  const src = s && typeof s === 'object' ? s : {};
  const cfg = src.config && typeof src.config === 'object' ? src.config : {};
  const base = text(src.activeEndpointBaseURL || cfg.baseURL || '', 120);
  const basePort = (function () {
    const m = /:([0-9]{2,5})(?:\/|$)/.exec(base);
    return m ? Number(m[1]) : 8080;
  })();
  const onlineRaw = src.activeEndpointOnline;
  const lmcUp = onlineRaw === true || ((onlineRaw === undefined || onlineRaw === null) && src.lmcOnline === true);
  const managed = managedList(src);
  const sel = text(src.localModel, 80);
  const selPort = /^standalone:([0-9]+)$/.test(sel) ? Number(sel.slice('standalone:'.length)) : null;
  const selected = selPort !== null
    ? managed.find((m) => Number(m.port) === selPort) || null
    : (sel ? managed.find((m) => text(m.modelId, 80) === sel) || null : null);
  const byState = (state) => managed.find((m) => text(m.status, 12) === state) || null;
  const portLabel = (m) => ':' + (Number(m.port) || 0);

  if (selected) {
    const status = text(selected.status, 12);
    if (status === 'stopping') return { state: 'stopping', label: '停止待确认', detail: '等待独立模型退出 ' + portLabel(selected), port: Number(selected.port) || 0 };
    if (status === 'starting') {
      return { state: 'starting', label: '启动加载中…', detail: '独立模型 ' + portLabel(selected) + ' 正在加载权重并探 /health', port: Number(selected.port) || 0, modelId: text(selected.modelId, 80) };
    }
    if (status === 'failed') {
      return { state: 'failed', label: '启动失败', detail: text(selected.lastError, 160) || '独立模型未起来：看日志尾与端口占用', port: Number(selected.port) || 0, modelId: text(selected.modelId, 80) };
    }
    if (status === 'running') {
      return { state: 'standalone', label: '在线 · 独立模型 ' + portLabel(selected), detail: '低功耗实际调用 ' + (text(selected.modelId, 60) || '独立端点'), port: Number(selected.port) || 0, modelId: text(selected.modelId, 80) };
    }
  }
  if (lmcUp) return { state: 'lmc', label: '在线 · LMC :' + (basePort || 8080), detail: base || '127.0.0.1:8080/v1', port: basePort };
  const running = byState('running');
  if (running) {
    return { state: 'standalone', label: '在线 · 独立模型 ' + portLabel(running), detail: 'LMC 8080 离线，独立端点仍在跑', port: Number(running.port) || 0, modelId: text(running.modelId, 80) };
  }
  const starting = byState('starting');
  if (starting) {
    return { state: 'starting', label: '启动加载中…', detail: '独立模型 ' + portLabel(starting) + ' 正在加载权重', port: Number(starting.port) || 0, modelId: text(starting.modelId, 80) };
  }
  const failed = byState('failed');
  if (failed) {
    return { state: 'failed', label: '启动失败', detail: text(failed.lastError, 160) || '独立模型未起来：看日志尾与端口占用', port: Number(failed.port) || 0, modelId: text(failed.modelId, 80) };
  }
  return { state: 'offline', label: '离线 · 机械模式', detail: '8080 无模型、独立端点均未启动', port: 0 };
}

/* W51：四模式主控口径 —— 服务端 profile 优先，缺省时按 endpointView 推导。 */
function profileView(s) {
  const st = s && typeof s === 'object' ? s : {};
  const p = typeof st.profile === 'string' ? st.profile : '';
  if (Object.prototype.hasOwnProperty.call(PROFILE_TEXT, p)) return p;
  if (st.mode === 'off') return 'off';
  if (st.mode === 'subtick') return 'mechanical';
  const ep = endpointView(st);
  if (ep.state === 'standalone' || ep.state === 'starting') return 'standalone';
  if (ep.state === 'lmc') return 'lmc';
  return 'mechanical';
}
function profileText(s) {
  return PROFILE_TEXT[profileView(s)] || '未返回';
}

/* W64：轮询只认服务端会把「小模型模式」抢回 LMC；用户点了就先用本地意图态顶住，
   直到主动切到机械 / LMC / 关闭才清。服务端真实 standalone 仍优先保持。 */
function modeUiActive(st, s) {
  if (st && st.wantStandalone === true) return 'standalone';
  const src = s && typeof s === 'object' ? s : {};
  if (src.profile === 'standalone' || src.profile === 'starting') return 'standalone';
  return profileView(s);
}

/* 态势感知快照防御归一化：字段缺失一律取默认值，绝不抛异常。 */
function asNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function asStr(v) {
  return v == null ? '' : String(v);
}

/* 动作通道缺失时的兜底节点：不走 ui.el 也不抛错。 */
function emptyNode(ui, host, cls, text) {
  if (ui && typeof ui.el === 'function') return ui.el('div', cls, text);
  const n = host.ownerDocument.createElement('div');
  n.className = cls;
  n.textContent = text;
  return n;
}

function readAwareness(s) {
  const root = s && typeof s === 'object' ? s : {};
  const present = root.awareness && typeof root.awareness === 'object';
  const aw = present ? root.awareness : root;

  let gear = aw.gear || aw.gearName || root.gear || '';
  let gearSource = 'awareness';
  if (gear !== 'sleep' && gear !== 'ambient' && gear !== 'active') {
    gearSource = 'inferred';
    const mode = root.mode || '';
    gear = mode === 'off' ? 'sleep' : (mode === 'vrr' ? 'active' : 'ambient');
  }

  let reason = aw.reason || aw.reasonText || root.gearReason || '';
  if (!reason && gearSource === 'inferred') reason = '按当前运行模式推断（态势接口未就绪）';

  const policyRaw = aw.gearPolicy || aw.policy || root.gearPolicy;
  const policy = policyRaw === 'manual' ? 'manual' : 'auto';

  const memory = aw.memory && typeof aw.memory === 'object' ? aw.memory : {};
  const prefetch = aw.prefetch && typeof aw.prefetch === 'object' ? aw.prefetch : {};
  // 现行快照真源：awareness.telemetry.{writesTotal,dedupDropped,forwardPreExpandedCount,mediaPreResolvedCount}；
  // 老快照（或早期面板自造形状）回落到 memoryWrites / prefetchForwards 等平铺字段。
  const tele = aw.telemetry && typeof aw.telemetry === 'object'
    ? aw.telemetry
    : (root.telemetry && typeof root.telemetry === 'object' ? root.telemetry : {});
  const memoryWrites = asNum(tele.writesTotal != null ? tele.writesTotal
    : (aw.memoryWrites != null ? aw.memoryWrites : (memory.writes != null ? memory.writes : root.memoryWrites)));
  const memoryDedup = asNum(tele.dedupDropped != null ? tele.dedupDropped
    : (aw.memoryDedup != null ? aw.memoryDedup : (memory.dedup != null ? memory.dedup : root.memoryDedup)));
  const prefetchForwards = asNum(tele.forwardPreExpandedCount != null ? tele.forwardPreExpandedCount
    : (aw.prefetchForwards != null ? aw.prefetchForwards : prefetch.forwards));
  const prefetchedImages = asNum(tele.mediaPreResolvedCount != null ? tele.mediaPreResolvedCount
    : (aw.prefetchedImages != null ? aw.prefetchedImages : prefetch.images));

  // W179 只读遥测增量：现行真源 awareness.telemetry.*，老快照回落到 awareness/根平铺字段，全缺省 0。
  const pickTele = (key) => (tele[key] != null ? tele[key] : (aw[key] != null ? aw[key] : root[key]));
  const rawPending = pickTele('pendingThoughtsCount');
  const rawSpontaneous = pickTele('spontaneousSentToday');
  const rawDropped = pickTele('subconsciousDropped');
  const rawRotations = pickTele('sessionRotationsTotal');
  const rawCircuit = pickTele('lmcCircuitState');
  // 上游是否真的给了这批字段：都没给说明 :3220 未升级，界面不能把 0 兜底冒充成真实读数。
  const telemetryW179 = [rawPending, rawSpontaneous, rawDropped, rawRotations, rawCircuit]
    .some((v) => v != null);
  const pendingThoughts = asNum(rawPending);
  const spontaneousSentToday = asNum(rawSpontaneous);
  const subconsciousDropped = asNum(rawDropped);
  const sessionRotationsTotal = asNum(rawRotations);
  // 熔断状态白名单：只认 open，其余（缺失/大小写/脏值）一律 closed。
  const lmcCircuitState = asStr(rawCircuit).trim().toLowerCase() === 'open' ? 'open' : 'closed';

  const lmcRaw = aw.lmcOnline != null ? aw.lmcOnline : root.lmcOnline;
  const lmcOnline = typeof lmcRaw === 'boolean' ? lmcRaw : null;

  const degSrc = Array.isArray(aw.degradedFlags) ? aw.degradedFlags : (Array.isArray(aw.degraded) ? aw.degraded : []);
  const degradedFlags = [];
  degSrc.forEach((f) => {
    const t = asStr(f).trim();
    if (t && degradedFlags.indexOf(t) < 0 && degradedFlags.length < 6) degradedFlags.push(t);
  });

  const itemSrc = Array.isArray(aw.recentItems) ? aw.recentItems
    : (Array.isArray(aw.items) ? aw.items : (Array.isArray(root.recentItems) ? root.recentItems : []));
  const items = [];
  itemSrc.slice(0, 8).forEach((it) => {
    if (!it || typeof it !== 'object') return;
    const room = asStr(it.roomKey || it.room || it.scope).trim();
    const atRaw = it.at != null ? it.at : it.time;
    // 服务端 recentItems 的 at 可能是 ISO / "HH:MM" 字符串，也可能是毫秒数字。
    const at = typeof atRaw === 'number' ? atRaw : asStr(atRaw).trim().slice(0, 16);
    const summary = text(it.summary || it.text || it.preview, 80);
    if (!room && !summary) return;
    items.push({ room, at, summary });
  });

  // 活跃时间：现行字段是 lastActiveAt；老快照兼容 sinceAt / gearSinceAt。
  const lastActiveAt = asNum(aw.lastActiveAt != null ? aw.lastActiveAt
    : (aw.sinceAt != null ? aw.sinceAt : (aw.since != null ? aw.since : root.gearSinceAt)));
  const sleepPhase = asStr(aw.sleepPhase || aw.phase || '').trim().slice(0, 24);
  const gearEpoch = asNum(aw.gearEpoch != null ? aw.gearEpoch : root.gearEpoch);

  return {
    present, gear, gearSource, reason, sinceAt: lastActiveAt, lastActiveAt, sleepPhase, gearEpoch, policy,
    memoryWrites, memoryDedup, prefetchForwards, prefetchedImages,
    pendingThoughts, spontaneousSentToday, subconsciousDropped, sessionRotationsTotal, lmcCircuitState,
    telemetryW179,
    lmcOnline, degradedFlags, items,
  };
}

/* W188-A：态势感知区的轻量快照签名 —— 只挑会写进 DOM 的字段。
   签名没变就不重建感知 DOM（每轮轮询都会走 renderAwareness，绝大多数轮次这些值原样）。 */
function awarenessSignature(aw, trust) {
  const a = aw && typeof aw === 'object' ? aw : {};
  const t = trust && typeof trust === 'object' ? trust : {};
  const items = Array.isArray(a.items) ? a.items : [];
  const flags = Array.isArray(a.degradedFlags) ? a.degradedFlags : [];
  return JSON.stringify([
    a.present === true ? 1 : 0, a.gear || '', a.gearSource || '', a.policy || '',
    a.sleepPhase || '', Number(a.lastActiveAt) || 0, text(a.reason, 80),
    Number(a.memoryWrites) || 0, Number(a.memoryDedup) || 0,
    Number(a.prefetchForwards) || 0, Number(a.prefetchedImages) || 0,
    Number(a.pendingThoughts) || 0, Number(a.spontaneousSentToday) || 0,
    Number(a.subconsciousDropped) || 0, Number(a.sessionRotationsTotal) || 0,
    a.lmcCircuitState || '', a.telemetryW179 === true ? 1 : 0,
    a.lmcOnline === null || a.lmcOnline === undefined ? '' : (a.lmcOnline ? 1 : 0),
    flags.join('|'),
    items.map((i) => [i && i.room, i && i.at, i && i.summary].join('|')).join(';'),
    /* W232-B：独立端点在线上/下线会改写降级文案与卡片标题，必须进签名。 */
    t.isStandaloneOnline === true ? 1 : 0, t.teleTrusted === true ? 1 : 0,
    (Array.isArray(t.effectiveFlags) ? t.effectiveFlags.join('|') : ''), t.lmcCardLabel || '',
  ]);
}

/* 状态签名：只挑会变的字段，避免每轮都对 DOM 动手。 */
function signatureOf(s) {
  const st = s && typeof s === 'object' ? s : {};
  const stats = st.stats && typeof st.stats === 'object' ? st.stats : {};
  const notes = Array.isArray(st.notes) ? st.notes.slice(0, 3).map((n) => text(n.at, 20) + '|' + text(n.scope, 20)) : [];
  const localModelsSig = Array.isArray(st.localModels)
    ? st.localModels.map((m) => [m && m.id, m && m.source, m && m.available === true ? 1 : 0, Number(m && m.needMiB) || 0].join(':')).join('|')
    : '';
  const gpuSel = st.gpuSelection && typeof st.gpuSelection === 'object' ? st.gpuSelection : null;
  const gpuSig = gpuSel ? JSON.stringify([gpuSel.pickedIndex, gpuSel.pickedName, Number(gpuSel.freeMiB) || 0, Number(gpuSel.needMiB) || 0]) : '';
  return JSON.stringify([
    st.bridgeOnline === true, st.lmcOnline === true, st.mode || '', st.tier || '',
    Number(st.refreshIntervalMs) || 0, Number(st.heartbeatIntervalMs) || 0, st.model || '', st.resolvedModel || '',
    st.localModel || '',
    st.profile || '', Number(st.standalonePort) || 0,
    Array.isArray(st.detectedModels) ? st.detectedModels.join(',') : '', st.activeModel || '',
    text(st.activeEndpointBaseURL, 80), st.activeEndpointOnline === true ? 1 : (st.activeEndpointOnline === false ? 0 : ''),
    managedSignature(st),
    localModelsSig, gpuSig,
    Number(st.lastTickAt) || 0, Number(st.lastLlmAt) || 0, text(st.lastError, 60),
    Number(stats.ticks) || 0, Number(stats.gateSkipped) || 0, Number(stats.llmCalls) || 0,
    Number(stats.softWakes) || 0, Number(stats.heartbeats) || 0, Number(stats.errors) || 0,
    notes.join(';'), Array.isArray(st.warnings) ? st.warnings.join('|') : '',
    (() => {
      const a = readAwareness(st);
      return [
        a.gear, a.policy, a.memoryWrites, a.memoryDedup, a.prefetchForwards, a.prefetchedImages,
        a.pendingThoughts, a.spontaneousSentToday, a.subconsciousDropped, a.sessionRotationsTotal, a.lmcCircuitState,
        a.telemetryW179 ? 1 : 0,
        a.lmcOnline === null ? '' : (a.lmcOnline ? 1 : 0),
        a.degradedFlags.join('|'),
        a.items.map((i) => i.room + '|' + i.at + '|' + i.summary).join(';'),
      ].join('~');
    })(),
    /* W231-D：runtime / pipeline / sparks 必须进签名，否则刷新会被旧签名整轮吞掉。 */
    w231Signature(st),
  ]);
}

/* 服务清单签名：只关心本页三行，动作集合 + 上下线状态。 */
function servicesSignature(list) {
  const arr = Array.isArray(list) ? list : [];
  const pick = (id) => {
    const row = arr.find((x) => x && x.id === id) || null;
    if (!row) return id + ':missing';
    const acts = Array.isArray(row.actions) ? row.actions.map((a) => (a && a.id) || '').join(',') : '';
    return [row.up === true, row.pid || 0, Number(row.latencyMs) || 0, row.mode || '', acts].join('|');
  };
  return pick('bridge') + '#' + pick('lmc');
}

/* 省流率：Gate 0 拦截 / 总巡检跳数（0 跳时给 0）。 */
function savingRate(stats) {
  const s = stats && typeof stats === 'object' ? stats : {};
  const ticks = Number(s.ticks) || 0;
  const skipped = Number(s.gateSkipped) || 0;
  if (ticks <= 0) return '0%';
  return Math.max(0, Math.min(100, Math.round((skipped / ticks) * 100))) + '%';
}

/* ---------- 注入样式（.lp-* 命名空间；只补 styles.css 没有的类） ---------- */

const LP_CSS = [
  '.lp-page { display: flex; flex-direction: column; gap: 12px; min-width: 0; }',
  '.lp-hero { position: relative; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 14px;',
  '  align-items: center; padding: 14px 16px 14px 20px; border: 1px solid var(--line-strong);',
  '  background: var(--surface); }',
  '.lp-hero::after { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 3px; background: var(--led);',
  '  box-shadow: var(--rule-glow-led); }',
  '.lp-hero.is-degraded::after { background: var(--warn); box-shadow: none; }',
  '.lp-hero.is-off::after { background: var(--line-strong); box-shadow: none; }',
  '.lp-mode { font-family: var(--font-strong); font-size: 22px; line-height: 1.1; color: var(--fg); }',
  '.lp-hero-sub { margin-top: 6px; font-size: 12px; color: var(--text-dim); display: flex; gap: 10px; flex-wrap: wrap; }',
  '.lp-hero-sub em { font-style: normal; color: var(--fg-2); font-family: var(--font-mono); }',
  '.lp-hero-leds { display: flex; gap: 14px; flex-wrap: wrap; justify-content: flex-end; }',
  '.lp-mini { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--text-faint); }',
  '.lp-mini-v { color: var(--fg-2); font-family: var(--font-mono); }',
  '.lp-warnline { grid-column: 1 / -1; font-size: 12px; color: var(--warn); border-top: 1px solid var(--line-soft); padding-top: 8px; }',
  '.lp-warnline.is-empty { display: none; }',
  '.lp-svc-head, .lp-row-main { display: grid; gap: 10px; align-items: center;',
  '  grid-template-columns: minmax(0, 1.35fr) 118px minmax(0, 1.2fr) auto; }',
  '.lp-svc-head { font-size: 10px; letter-spacing: .14em; text-transform: uppercase; color: var(--text-faint);',
  '  border-bottom: 1px solid var(--wf-hairline-soft, var(--line)); padding-bottom: 6px; }',
  '.lp-svc-head span:last-child { text-align: right; }',
  '.lp-row { border-bottom: 1px solid var(--line-soft); padding: 10px 0; }',
  '.lp-row:last-child { border-bottom: 0; padding-bottom: 0; }',
  '.lp-name { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; }',
  '.lp-name-t { font-size: 13px; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
  '.lp-badge { font-size: 9px; letter-spacing: .08em; line-height: 15px; padding: 0 5px; white-space: nowrap; flex-shrink: 0;',
  '  border: 1px solid var(--line-strong); color: var(--text-dim); text-transform: uppercase; }',
  '.lp-badge.is-live { border-color: var(--led-dim); color: var(--led); }',
  '.lp-badge.is-ro { border-color: var(--line-soft); color: var(--text-faint); }',
  '.lp-read { font-family: var(--font-mono); font-size: 12px; color: var(--fg-2); display: flex; flex-direction: column; gap: 2px; }',
  '.lp-read small { font-family: inherit; font-size: 10px; color: var(--text-faint); }',
  '.lp-state { display: flex; flex-direction: column; gap: 2px; font-size: 12px; min-width: 0; }',
  '.lp-state-v { color: var(--fg); }',
  '.lp-state-v.is-ok { color: var(--ok); }',
  '.lp-state-v.is-warn { color: var(--warn); }',
  '.lp-state-v.is-dim { color: var(--text-dim); }',
  '.lp-state-s { font-size: 11px; color: var(--text-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
  '.lp-act { display: flex; align-items: center; justify-content: flex-end; gap: 6px; flex-wrap: wrap; }',
  '.lp-menu-wrap { position: relative; }',
  '.lp-menu { position: absolute; right: 0; top: calc(100% + 6px); min-width: 200px; z-index: 60; display: none;',
  '  padding: 6px; background: var(--surface); border: 1px solid var(--line-strong);',
  '  box-shadow: none; }',
  '.lp-menu.is-open { display: block; }',
  '.lp-menu-item { display: flex; justify-content: space-between; gap: 8px; padding: 7px 9px; font-size: 12px;',
  '  color: var(--fg); cursor: pointer; }',
  '.lp-menu-item:hover { background: var(--hover); color: var(--led); }',
  '.lp-menu-item.is-danger { color: var(--bad); }',
  '.lp-menu-item.is-danger:hover { background: rgba(191, 99, 99, .16); color: var(--bad); }',
  '.lp-menu-item[aria-disabled="true"] { opacity: .42; cursor: not-allowed; background: transparent; color: var(--text-faint); }',
  '.lp-menu-hint { font-size: 10px; color: var(--text-faint); }',
  '.opt-btn[aria-disabled="true"] { opacity: .42; cursor: not-allowed; pointer-events: none; }',
  '.lp-receipt { grid-column: 1 / -1; display: none; margin-top: 6px; padding-left: 10px; font-size: 12px;',
  '  border-left: 2px solid var(--line-strong); color: var(--text-faint); }',
  '.lp-receipt.is-ok { display: block; border-left-color: var(--ok); color: var(--ok); }',
  '.lp-receipt.is-err { display: block; border-left-color: var(--bad); color: var(--bad-fg, var(--bad)); }',
  '.lp-receipt.is-busy { display: block; border-left-color: var(--led); color: var(--led-hi); }',
  '.lp-card { display: flex; flex-direction: column; gap: 10px; min-width: 0; padding: 12px;',
  '  border: 1px solid var(--line); background: var(--bg); }',
  '.lp-card-t { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 10px;',
  '  letter-spacing: .14em; text-transform: uppercase; color: var(--text-faint); }',
  '.lp-seg { display: flex; gap: 6px; flex-wrap: wrap; }',
  '.lp-model { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
  '.lp-select { padding: 4px 6px; font-family: var(--font-mono); font-size: 12px; color: var(--fg);',
  '  background: var(--bg); border: 1px solid var(--line-strong); }',
  '.lp-select:focus-visible { outline: 1px solid var(--focus); }',
  '.lp-meta { display: flex; flex-direction: column; gap: 3px; font-size: 11px; color: var(--text-faint); }',
  '.lp-kv-label { display: flex; align-items: center; gap: 6px; min-height: 22px; flex-direction: row; white-space: nowrap; }',
  '.lp-kv-check { width: 14px; height: 14px; margin: 0; flex: 0 0 auto; accent-color: var(--led); }',
  '.lp-meta em { font-style: normal; font-family: var(--font-mono); color: var(--fg-2); }',
  '.lp-meta.is-bad { color: var(--bad); }',
  '.lp-meta.is-dim { color: var(--text-faint); }',
  '.lp-meta.is-bad { color: var(--bad); }',
  '.lp-meta.is-dim { color: var(--text-faint); }',
  '.lp-stat-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }',
  '.lp-stat-grid .kpi-card { padding: 8px 10px; }',
  '.lp-param { display: flex; flex-direction: column; gap: 5px; min-width: 0; padding: 10px;',
  '  border: 1px solid var(--line-soft); background: var(--bg); }',
  '.lp-param-h { display: flex; justify-content: space-between; gap: 8px; align-items: baseline; font-size: 12px; color: var(--fg); }',
  '.lp-param-r { font-size: 10px; color: var(--text-faint); }',
  '.lp-param-i { display: flex; align-items: center; gap: 6px; }',
  '.lp-num { width: 100%; min-width: 0; padding: 5px 7px; font-family: var(--font-mono); font-size: 13px;',
  '  color: var(--fg); background: var(--bg); border: 1px solid var(--line-strong); }',
  '.lp-num:focus-visible { outline: 1px solid var(--focus); }',
  '.lp-num.is-invalid { border-color: var(--bad); }',
  '.lp-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 12px; }',
  '.lp-timeline { display: flex; flex-direction: column; }',
  '.lp-note { position: relative; padding: 0 0 14px 14px; border-left: 1px solid var(--line-strong); }',
  '.lp-note:last-child { padding-bottom: 0; }',
  '.lp-note::before { content: ""; position: absolute; left: -4px; top: 4px; width: 7px; height: 7px;',
  '  background: var(--bg); border: 1px solid var(--line-strong); }',
  '.lp-note.is-llm::before { border-color: var(--led); background: var(--led); box-shadow: var(--rule-glow-led); }',
  '.lp-note-h { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11px; color: var(--text-faint); }',
  '.lp-note-t { font-family: var(--font-mono); color: var(--fg-2); }',
  '.lp-note-rows { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 2px 10px; margin-top: 5px; font-size: 12px; }',
  '.lp-note-k { color: var(--text-faint); white-space: nowrap; }',
  '.lp-note-v { color: var(--fg-2); word-break: break-word; }',
  '.lp-note-v.is-own { color: var(--fg); }',
  '.lp-empty { padding: 10px; font-size: 12px; color: var(--text-faint); border: 1px dashed var(--line-strong); }',
  '.lp-modal { position: fixed; inset: 0; z-index: 90; display: flex; align-items: center; justify-content: center;',
  '  padding: 20px; background: rgba(var(--bg-rgb), .86); }',
  '.lp-modal-card { width: min(460px, 92vw); display: flex; flex-direction: column; gap: 12px; padding: 16px;',
  '  background: var(--surface); border: 1px solid var(--line-strong); box-shadow: none; }',
  '.lp-modal-t { font-family: var(--font-strong); font-size: 14px; color: var(--fg); }',
  '.lp-modal-b { font-size: 12px; line-height: 1.65; color: var(--text-dim); }',
  '.lp-modal-a { display: flex; justify-content: flex-end; gap: 8px; }',
  /* W172：态势感知面板（挡位徽章 / 锁挡警示 / 四格遥测 / 跨房态势流） */
  /* W173：着色文字统一 LED 发光 + text-shadow；W174-A：全部改走 :root 变量，零裸 hex / 零数值 rgba（不用 box-shadow 模拟选中态）。 */
  '.gear-overview { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; }',
  '.gear-overview-main { display: flex; flex-direction: column; gap: 4px; }',
  '.gear-badge { display: inline-flex; align-items: center; align-self: flex-start; border: 2px solid var(--line-strong);',
  '  padding: 2px 8px; font-family: var(--font-mono); font-size: 12px; letter-spacing: .04em; }',
  '.gear-badge-sleep { color: var(--led); border-color: rgba(var(--led-rgb), .6);',
  '  text-shadow: 0 0 6px rgba(var(--led-rgb), .35); }',
  '.gear-badge-ambient { color: var(--led-dot-warn); border-color: rgba(var(--warn-rgb), .75); background: var(--surface);',
  '  text-shadow: 0 0 8px rgba(var(--warn-rgb), .55); }',
  '.gear-badge-active { color: var(--led-dot-ok); border-color: rgba(var(--ok-rgb), .75); background: var(--surface);',
  '  text-shadow: 0 0 8px rgba(var(--ok-rgb), .55); }',
  '.gear-reason { color: var(--led-hi); font-size: 12.5px; text-shadow: 0 0 8px rgba(var(--led-rgb), .35); }',
  '.gear-since { color: var(--text-dim); font-size: 12px; text-shadow: 0 0 6px rgba(var(--led-rgb), .28); }',
  '.gear-source-tag { color: var(--led-dot-warn); font-size: 11px; font-family: var(--font-mono);',
  '  border: 1px dashed rgba(var(--warn-rgb), .75); padding: 1px 6px;',
  '  text-shadow: 0 0 8px rgba(var(--warn-rgb), .45); }',
  '.gear-lock-warn { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;',
  '  margin-bottom: 10px; padding: 8px 12px; border: 1px solid var(--warn); border-left-width: 3px;',
  '  color: var(--led-dot-warn); font-size: 12.5px; text-shadow: 0 0 8px rgba(var(--warn-rgb), .5); }',
  '.gear-lock-actions, .gear-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }',
  '.gear-actions-empty { color: var(--text-dim); font-size: 12px; border: 1px dashed var(--line-strong);',
  '  padding: 6px 10px; text-shadow: 0 0 6px rgba(var(--led-rgb), .25); }',
  '.gear-actions-note { color: var(--text-faint); font-size: 11.5px; margin-top: 6px;',
  '  text-shadow: 0 0 6px rgba(var(--led-rgb), .22); }',
  '.lp-telemetry-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }',
  '.lp-telemetry-grid-w179 { grid-template-columns: repeat(5, minmax(0, 1fr)); margin-top: 10px; }',
  '.lp-telemetry-card { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px;',
  '  border: 1px solid var(--line-strong); background: var(--bg); }',
  '.lp-telemetry-k { color: var(--text-dim); font-size: 10px; letter-spacing: .12em; text-transform: uppercase;',
  '  text-shadow: 0 0 6px rgba(var(--led-rgb), .28); }',
  '.lp-telemetry-v { font-family: var(--font-mono); font-size: 22px; line-height: 1.1; color: var(--led-hi);',
  '  text-shadow: 0 0 8px rgba(var(--led-rgb), .45); }',
  '.lp-telemetry-v.is-ok { color: var(--led-dot-ok); text-shadow: 0 0 8px rgba(var(--ok-rgb), .55); }',
  '.lp-telemetry-v.is-warn { color: var(--led-dot-warn); text-shadow: 0 0 8px rgba(var(--warn-rgb), .55); }',
  '.lp-telemetry-v.is-bad { color: var(--led-dot-bad); text-shadow: 0 0 8px rgba(var(--bad-rgb), .55); }',
  '.lp-telemetry-sub { color: var(--text-faint); font-size: 11px; text-shadow: 0 0 6px rgba(var(--led-rgb), .22); }',
  '.gear-degraded { color: var(--led-dot-bad); font-size: 11.5px; margin-top: 8px;',
  '  text-shadow: 0 0 8px rgba(var(--bad-rgb), .5); }',
  '.lp-awareness-flow { margin-top: 10px; }',
  '.lp-aw-list { display: flex; flex-direction: column; }',
  '.lp-aw-item { display: grid; grid-template-columns: 86px 64px minmax(0, 1fr); gap: 6px;',
  '  padding: 5px 0; border-top: 1px solid var(--line-strong); font-size: 12px; }',
  '.lp-aw-room { color: var(--led); font-family: var(--font-mono); font-size: 11px;',
  '  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;',
  '  text-shadow: 0 0 8px rgba(var(--led-rgb), .55); }',
  '.lp-aw-time { color: var(--text-dim); font-family: var(--font-mono); font-size: 11px;',
  '  text-shadow: 0 0 6px rgba(var(--led-rgb), .25); }',
  '.lp-aw-text { color: var(--text); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;',
  '  text-shadow: 0 0 6px rgba(var(--led-rgb), .3); }',
  '.lp-aw-empty { color: var(--text-faint); font-size: 12px; padding: 6px 0;',
  '  text-shadow: 0 0 6px rgba(var(--led-rgb), .2); }',
  '@media (max-width: 820px) {',
  '  .lp-telemetry-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }',
  '  .lp-hero { grid-template-columns: minmax(0, 1fr); }',
  '  .lp-hero-leds { justify-content: flex-start; }',
  '  .lp-svc-head { display: none; }',
  '  .lp-row-main { grid-template-columns: minmax(0, 1fr); }',
  '  .lp-act { justify-content: flex-start; }',
  '  .lp-stat-grid { grid-template-columns: minmax(0, 1fr); }',
  '}',
  /* W231-D：运行时实况 / 四段闭环 / 思考流。只用 :root 变量着色，零裸 hex、零数值 rgba、零圆角与阴影。 */
  '.lp-w231-runtime-head { display: flex; align-items: center; justify-content: space-between; gap: 8px;',
  '  margin-bottom: 8px; font-family: var(--font-mono); font-size: 11px; color: var(--text-dim); }',
  '.lp-w231-runtime-id { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.lp-w231-badge { display: inline-flex; align-items: center; gap: 6px; padding: 2px 6px;',
  '  border: 1px solid var(--line-strong); background: var(--surface); color: var(--fg-2);',
  '  font-family: var(--font-mono); font-size: 11px; }',
  '.lp-w231-badge.is-ok { border-color: var(--ok); color: var(--ok); }',
  '.lp-w231-badge.is-warn { border-color: var(--warn); color: var(--warn); }',
  '.lp-w231-badge.is-bad { border-color: var(--bad); color: var(--bad); }',
  '.lp-w231-dot { display: inline-block; width: 6px; height: 6px; background: var(--text-faint); }',
  '.lp-w231-dot.is-ok { background: var(--led-dot-ok); }',
  '.lp-w231-dot.is-warn { background: var(--led-dot-warn); }',
  '.lp-w231-dot.is-bad { background: var(--led-dot-bad); }',
  '.lp-w231-cell-sub { margin-top: 2px; font-family: var(--font-mono); font-size: 10px; color: var(--text-faint); }',
  '.lp-w231-stage-strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-bottom: 8px; }',
  '@media (max-width: 960px) { .lp-w231-stage-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); } }',
  '.lp-w231-stage-card { padding: 8px 10px; border: 1px solid var(--line); background: var(--surface); }',
  '.lp-w231-stage-card.is-ok { border-color: var(--ok); }',
  '.lp-w231-stage-card.is-warn { border-color: var(--warn); }',
  '.lp-w231-stage-card.is-bad { border-color: var(--bad); }',
  '.lp-w231-stage-title { font-family: var(--font-mono); font-size: 11px; color: var(--text-dim); margin-bottom: 4px; }',
  '.lp-w231-stage-val { font-family: var(--font-mono); font-size: 12px; color: var(--fg); word-break: break-word; }',
  '.lp-w231-cache-banner { padding: 6px 10px; margin-bottom: 8px; border: 1px solid var(--warn);',
  '  background: var(--bg); color: var(--warn); font-family: var(--font-mono); font-size: 11px; }',
  '.lp-w231-spark-list { display: flex; flex-direction: column; gap: 6px; }',
  '.lp-w231-spark-row { padding: 6px 8px; border: 1px solid var(--line); background: var(--surface);',
  '  display: flex; flex-direction: column; gap: 3px; }',
  '.lp-w231-spark-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px;',
  '  font-family: var(--font-mono); font-size: 11px; color: var(--text-dim); }',
  '.lp-w231-spark-text { font-size: 12px; color: var(--fg-2); line-height: 1.45; }',
  '.lp-w231-empty { padding: 8px 10px; border: 1px dashed var(--line); color: var(--text-faint);',
  '  font-family: var(--font-mono); font-size: 11px; }',
  /* W233-C：主脑盯梢指令只读区（全部复用既有令牌，零裸色 / 零圆角）。 */
  '.lp-w231-dir-wrap { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--line); }',
  '.lp-w231-dir-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }',
  '.lp-w231-dir-title { font-family: var(--font-mono); font-size: 11px; color: var(--text-dim); }',
  '.lp-w231-dir-empty { padding: 4px 0; color: var(--text-faint); font-size: 11px; }',
  '.lp-w231-dir-row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding: 4px 0; }',
  '.lp-w231-dir-main { min-width: 0; flex: 1 1 auto; }',
  '.lp-w231-dir-tag { font-family: var(--font-mono); font-size: 11px; margin-right: 6px; }',
  '.lp-w231-dir-tag.is-ok { color: var(--ok); }',
  '.lp-w231-dir-tag.is-led { color: var(--led); }',
  '.lp-w231-dir-tag.is-warn { color: var(--warn); }',
  '.lp-w231-dir-tag.is-muted { color: var(--text-faint); }',
  '.lp-w231-dir-text { font-size: 12px; color: var(--fg-2); line-height: 1.45; }',
  '.lp-w231-dir-text.is-muted { color: var(--text-faint); }',
  '.lp-w231-dir-rem { font-family: var(--font-mono); font-size: 11px; color: var(--text-dim); white-space: nowrap; }',
  '.lp-w231-override-note { margin-top: 6px; font-family: var(--font-mono); font-size: 11px; color: var(--warn); }',
].join('\n');

function ensureLpStyle() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById('lp-page-style')) return;
  const style = document.createElement('style');
  style.id = 'lp-page-style';
  style.textContent = LP_CSS;
  document.head.appendChild(style);
}

/* ---------- W231-D：独立小模型运行时实况 + 四段式闭环 + Recent Sparks ----------
 * 纯视图模型（build*View）只吃快照、不碰 DOM，供沙箱单测直接验证；
 * 渲染器一律 ui.el + textContent，零 HTML 字符串、零裸色。
 * 数据源仍是 GET /api/low-power：后端没升到带 runtime/pipeline 的版本时，
 * 这里全部降级成「—」/ 空态，不渲染任何假数。 */

/* W232-B：Number(null) === 0 是假零的根源。所有数字读数先过这道闸：
   null / undefined / '' / boolean 一律「没有值」，绝不当成 0 渲染。 */
function lpHasNum(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return false;
  if (typeof val === 'string' && val.trim() === '') return false;
  return Number.isFinite(Number(val));
}

function lpFmtInt(val) {
  if (!lpHasNum(val)) return '—';
  return String(Math.round(Number(val)));
}

function lpFmtRate(val) {
  if (!lpHasNum(val)) return '—';
  return Number(val).toFixed(1) + ' t/s';
}

function lpFmtPct(ratio) {
  if (!lpHasNum(ratio)) return '—';
  const n = Number(ratio);
  const pct = n <= 1 ? n * 100 : n;
  return pct.toFixed(1) + '%';
}

function lpFmtCompactTok(val) {
  if (!lpHasNum(val)) return '—';
  const n = Number(val);
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(Math.round(n));
}

function lpFmtMmSs(ms) {
  if (!lpHasNum(ms)) return '00:00';
  const n = Number(ms);
  if (n <= 0) return '00:00';
  const totalSec = Math.ceil(n / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return String(min).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
}

function lpFmtClock(ts) {
  if (!lpHasNum(ts)) return '--:--';
  const n = Number(ts);
  if (n <= 0) return '--:--';
  const d = new Date(n);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/* W232-B：真正阻断 :3220 W179 遥测的降级标记只有这四个；lmc_offline 是「8080 没开」，
   独立小模型在跑时它不代表遥测不可信，所以不在这里。 */
const W179_TELEMETRY_BLOCKING_FLAGS = new Set([
  'vivian_offline',
  'bridge_offline',
  'awareness_probe_failed',
  'awareness_bad_payload',
]);

/**
 * 态势遥测的可信度裁决（纯函数，供 renderAwareness / Hero 迷你灯复用）。
 * - standalone 在线时从 degradedFlags 里剔除 lmc_offline，消除「LMC 8080 在线」与「降级: lmc_offline」自相矛盾；
 * - 只有核心阻断标记才让 W179 五卡降级成「—」；其余降级标记不误杀遥测。
 */
function resolveAwarenessTrustView(snapshot, aw) {
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const awObj = aw && typeof aw === 'object' ? aw : {};
  const rt = s.runtime && typeof s.runtime === 'object' ? s.runtime : null;
  const rawFlags = Array.isArray(awObj.degradedFlags)
    ? awObj.degradedFlags.filter((f) => typeof f === 'string' && f)
    : [];
  const isStandaloneOnline = Boolean(
    (s.profile === 'standalone' || (rt && rt.profile === 'standalone'))
    && (s.activeEndpointOnline === true || (rt && rt.status === 'running')),
  );
  const effectiveFlags = isStandaloneOnline
    ? rawFlags.filter((flag) => flag !== 'lmc_offline')
    : rawFlags.slice();
  const hasBlockingFlag = effectiveFlags.some((flag) => W179_TELEMETRY_BLOCKING_FLAGS.has(flag));
  const teleTrusted = Boolean(awObj.present && awObj.telemetryW179 && !hasBlockingFlag);
  const portRaw = Number(s.standalonePort);
  const port = Number.isFinite(portRaw) && portRaw > 0 ? portRaw : 8085;
  return {
    isStandaloneOnline,
    effectiveFlags,
    hasBlockingFlag,
    teleTrusted,
    degradedText: effectiveFlags.length ? '降级：' + effectiveFlags.join(' · ') : '无降级',
    lmcCardLabel: isStandaloneOnline ? '独立端点 :' + port : 'LMC 8080',
    lmcValue: isStandaloneOnline ? '在线' : (awObj.lmcOnline === true ? '在线' : (awObj.lmcOnline === false ? '离线' : '未知')),
    lmcValueLevel: isStandaloneOnline ? 'is-ok' : (awObj.lmcOnline === true ? 'is-ok' : (awObj.lmcOnline === false ? 'is-warn' : '')),
  };
}


/* standalone 停机时后端会落 lmc_offline_backoff 做退避标记：那不是故障原因，不该冒到面板上。 */
function lpSanitizeRuntimeError(profile, err) {
  const raw = text(err, 120).trim();
  if (!raw) return '';
  if (profile === 'standalone' && raw.indexOf('lmc_offline_backoff') >= 0) return '';
  return raw;
}

/** 纯视图模型 1：独立小模型运行时实况（8 格读数卡）。 */
function buildRuntimeMetricsView(snapshot) {
  const rt = snapshot && typeof snapshot.runtime === 'object' && snapshot.runtime ? snapshot.runtime : {};
  const profile = rt.profile === 'standalone' ? 'standalone' : 'lmc';
  const status = rt.status === 'running' ? 'running' : (rt.status === 'degraded' ? 'degraded' : 'stopped');
  const tone = status === 'running' ? 'is-ok' : (status === 'degraded' ? 'is-warn' : 'is-bad');
  const safeError = lpSanitizeRuntimeError(profile, rt.activeError);

  const vramVal = lpHasNum(rt.vramMiB)
    ? (lpHasNum(rt.vramTotalMiB)
      ? Math.round(Number(rt.vramMiB)) + ' / ' + Math.round(Number(rt.vramTotalMiB)) + ' MiB'
      : Math.round(Number(rt.vramMiB)) + ' MiB')
    : '—';
  const isCardScope = rt.vramScope === 'card';
  const vramSub = lpHasNum(rt.rssMiB)
    ? 'RSS ' + Math.round(Number(rt.rssMiB)) + ' MiB' + (isCardScope ? ' · 卡显存' : '')
    : (isCardScope ? '卡显存' : 'RSS —');

  const ctxVal = (lpHasNum(rt.ctxUsed) && lpHasNum(rt.ctxMax))
    ? Math.round(Number(rt.ctxUsed)) + ' / ' + Math.round(Number(rt.ctxMax))
    : (lpHasNum(rt.ctxMax) ? '— / ' + Math.round(Number(rt.ctxMax)) : '—');
  const ctxSub = lpHasNum(rt.kvCacheTokens)
    ? 'KV ' + Math.round(Number(rt.kvCacheTokens)) + ' tok'
    : 'KV —';

  const kvRatioStr = lpFmtPct(rt.kvCacheRatio);
  const kvHitStr = lpHasNum(rt.kvPrefixHitRatio)
    ? Math.round(Number(rt.kvPrefixHitRatio) <= 1 ? Number(rt.kvPrefixHitRatio) * 100 : Number(rt.kvPrefixHitRatio)) + '%'
    : '—';
  const kvVal = (kvRatioStr === '—' && kvHitStr === '—') ? '—' : kvRatioStr + ' · ' + kvHitStr;

  const slotVal = (lpHasNum(rt.slotsBusy) && lpHasNum(rt.slotsTotal))
    ? Math.round(Number(rt.slotsBusy)) + ' / ' + Math.round(Number(rt.slotsTotal))
    : '—';

  const tokTotalVal = (lpHasNum(rt.totalPromptTokens) || lpHasNum(rt.totalPredictedTokens))
    ? lpFmtCompactTok(rt.totalPromptTokens) + ' / ' + lpFmtCompactTok(rt.totalPredictedTokens)
    : '—';

  const pidPrefix = lpHasNum(rt.pid)
    ? 'PID ' + Math.round(Number(rt.pid))
    : (status === 'running' ? '运行中' : '已停止');
  let procDiag = pidPrefix + ' · 正常';
  if (status === 'stopped') {
    procDiag = safeError ? '已停止 · ' + safeError : '已停止 · 等待拉起';
  } else if (status === 'degraded') {
    procDiag = safeError ? pidPrefix + ' · ' + safeError : pidPrefix + ' · 降级';
  } else if (safeError) {
    procDiag = pidPrefix + ' · ' + safeError;
  }

  return {
    profile, status, tone, activeError: safeError,
    endpointId: text(rt.endpointId || rt.baseURL || '未配置', 80),
    model: text(rt.model || '—', 60),
    cards: [
      { key: 'vram', label: 'VRAM 显存', value: vramVal, sub: vramSub },
      { key: 'ctx', label: 'Context 上下文', value: ctxVal, sub: ctxSub },
      { key: 'kv', label: 'KV 缓存 / 命中', value: kvVal, sub: '占比 · 前缀命中' },
      { key: 'slots', label: '槽位负载', value: slotVal, sub: '忙碌 / 总槽位' },
      { key: 'prompt_tps', label: 'Prompt 速度', value: lpFmtRate(rt.promptTokPerSec), sub: '预处理吞吐' },
      { key: 'gen_tps', label: '生成速度', value: lpFmtRate(rt.genTokPerSec), sub: '解码吞吐' },
      { key: 'tokens', label: '累计 Tokens', value: tokTotalVal, sub: 'Prompt / 生成' },
      { key: 'proc', label: '进程与诊断', value: procDiag, sub: lpHasNum(rt.uptimeSec) ? '运行 ' + Math.round(Number(rt.uptimeSec) / 60) + 'm' : '', tone },
    ],
  };
}

/** 时间戳兼容：数字毫秒，或 :3100 给的 ISO / 日期串。拿不到就是 NaN（不当 0）。 */
function lpToMs(val) {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return NaN;
    const t = Date.parse(trimmed);
    if (Number.isFinite(t)) return t;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : NaN;
  }
  return lpHasNum(val) ? Number(val) : NaN;
}

/* W233-C：主脑盯梢指令（directives）与临时控档覆盖（controlOverride）只读视图。
   纯函数只吃快照、不碰 DOM；渲染器一律 ui.el + textContent，零 HTML 字符串、零裸色。 */
const DIRECTIVE_STATUS_META = Object.freeze({
  active: { label: '盯梢中', tone: 'is-ok', rank: 0 },
  matched: { label: '已命中', tone: 'is-led', rank: 1 },
  triggered: { label: '已触发', tone: 'is-led', rank: 1 },
  completed: { label: '已完成', tone: 'is-muted', rank: 2 },
  expired: { label: '已过期', tone: 'is-muted', rank: 3 },
  cancelled: { label: '已取消', tone: 'is-muted', rank: 4 },
  canceled: { label: '已取消', tone: 'is-muted', rank: 4 },
});

/** 截止时间的人话倒计时：<1h 用 MM:SS，<24h 用 NhMm，再长用 Nh；无截止时间 = 长期。 */
function lpFormatRemaining(targetTs, nowMs) {
  if (!lpHasNum(targetTs)) return '长期';
  const ts = Number(targetTs);
  const now = lpHasNum(nowMs) ? Number(nowMs) : Date.now();
  const diffMs = ts - now;
  if (diffMs <= 0) return '已到期';
  if (diffMs < 60 * 60 * 1000) return lpFmtMmSs(diffMs);
  const totalMin = Math.ceil(diffMs / 60000);
  if (totalMin < 24 * 60) {
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return m > 0 ? h + 'h' + m + 'm' : h + 'h';
  }
  return Math.ceil(totalMin / 60) + 'h';
}

function lpPriorityLabel(priority) {
  if (!lpHasNum(priority)) return '常规(P1)';
  const n = Math.round(Number(priority));
  if (n >= 3) return '高(P' + n + ')';
  if (n === 2) return '中(P2)';
  return '常规(P' + Math.max(0, n) + ')';
}

/**
 * 纯视图模型 4：主脑盯梢指令 + 控档覆盖。
 * 排序：active 优先 → 优先级降序 → 截止时间升序 → id 字典序。
 */
function buildDirectivesView(snapshot, nowMs) {
  const now = lpHasNum(nowMs) ? Number(nowMs) : Date.now();
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const pipe = s.pipeline && typeof s.pipeline === 'object' && s.pipeline ? s.pipeline : null;
  const rawList = Array.isArray(pipe?.directives)
    ? pipe.directives
    : (Array.isArray(s.directives) ? s.directives : []);
  const rawOverride = pipe?.controlOverride !== undefined ? pipe.controlOverride : (s.controlOverride ?? null);

  const items = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const id = text(raw.id || '', 80);
    const instruction = text(raw.instruction || '', 240);
    if (!id || !instruction) continue;

    const expiresAt = lpHasNum(raw.expiresAt) && Number(raw.expiresAt) > 0 ? Number(raw.expiresAt) : null;
    const lastMatchedAt = lpHasNum(raw.lastMatchedAt) && Number(raw.lastMatchedAt) > 0 ? Number(raw.lastMatchedAt) : null;
    const rawStatus = String(raw.status || 'active').trim().toLowerCase() || 'active';
    const effectiveStatus = rawStatus === 'active' && expiresAt !== null && expiresAt <= now ? 'expired' : rawStatus;
    const meta = DIRECTIVE_STATUS_META[effectiveStatus] || { label: effectiveStatus, tone: 'is-muted', rank: 5 };
    const priStr = typeof raw.priority === 'string' ? raw.priority.trim().toLowerCase() : '';
    const priority = priStr === 'high' ? 3 : (priStr === 'medium' || priStr === 'med' ? 2 : (priStr === 'low' ? 0 : (lpHasNum(raw.priority) ? Math.round(Number(raw.priority)) : 1)));

    items.push({
      id,
      roomKey: text(raw.roomKey || '', 80) || '全局',
      instruction,
      once: raw.once === true,
      priority,
      priorityLabel: lpPriorityLabel(priority),
      status: effectiveStatus,
      statusLabel: meta.label,
      statusTone: meta.tone,
      statusRank: meta.rank,
      expiresAt,
      remainingText: effectiveStatus === 'active' ? lpFormatRemaining(expiresAt, now) : meta.label,
      lastMatchedAt,
    });
  }

  items.sort((a, b) => {
    if (a.statusRank !== b.statusRank) return a.statusRank - b.statusRank;
    if (b.priority !== a.priority) return b.priority - a.priority;
    const aExp = a.expiresAt === null ? Number.MAX_SAFE_INTEGER : a.expiresAt;
    const bExp = b.expiresAt === null ? Number.MAX_SAFE_INTEGER : b.expiresAt;
    if (aExp !== bExp) return aExp - bExp;
    return a.id.localeCompare(b.id);
  });

  const controlOverride = rawOverride && typeof rawOverride === 'object'
    ? {
      paused: rawOverride.paused === true,
      boosted: rawOverride.boosted === true,
      pauseUntil: lpHasNum(rawOverride.pauseUntil) && Number(rawOverride.pauseUntil) > 0 ? Number(rawOverride.pauseUntil) : null,
      pulseOverrideUntil: lpHasNum(rawOverride.pulseOverrideUntil) && Number(rawOverride.pulseOverrideUntil) > 0
        ? Number(rawOverride.pulseOverrideUntil)
        : null,
      pauseReason: text(rawOverride.pauseReason || '', 160) || null,
    }
    : null;

  let overrideBadge = null;
  if (controlOverride && controlOverride.paused === true) {
    const rem = controlOverride.pauseUntil ? lpFormatRemaining(controlOverride.pauseUntil, now) : '';
    const parts = [rem && rem !== '长期' ? '剩余 ' + rem : '', controlOverride.pauseReason || ''].filter(Boolean);
    overrideBadge = {
      kind: 'paused',
      label: parts.length > 0 ? '主脑暂停中（' + parts.join(' · ') + '）' : '主脑暂停中',
      shortLabel: '主脑暂停中',
      tone: 'is-warn',
    };
  } else if (controlOverride && controlOverride.boosted === true) {
    const rem = controlOverride.pulseOverrideUntil ? lpFormatRemaining(controlOverride.pulseOverrideUntil, now) : '';
    overrideBadge = {
      kind: 'boosted',
      label: rem && rem !== '长期' ? '主脑 5s 脉冲盯梢（剩余 ' + rem + '）' : '主脑 5s 脉冲盯梢',
      shortLabel: '主脑 5s 脉冲盯梢',
      tone: 'is-led',
    };
  }

  const activeCount = items.filter((item) => item.status === 'active').length;
  const sigParts = [
    overrideBadge
      ? overrideBadge.kind + ':' + (controlOverride.pauseUntil || 0) + ':' + (controlOverride.pulseOverrideUntil || 0) + ':' + (controlOverride.pauseReason || '')
      : 'no-override',
    String(activeCount),
    ...items.map((it) => it.id + '@' + it.status + '@' + it.priority + '@' + (it.once ? 1 : 0) + '@' + (it.expiresAt || 0) + '@' + (it.lastMatchedAt || 0) + '@' + it.instruction),
  ];

  return {
    items,
    activeCount,
    totalCount: items.length,
    emptyText: '主脑暂未下发额外盯梢指令',
    controlOverride,
    overrideBadge,
    summarySig: sigParts.join('|'),
  };
}

/** 只读渲染：主脑盯梢指令紧凑列表（空态也给出明确文案）。 */
function renderDirectivesBlock(ui, view) {
  const wrap = ui.el('div', 'lp-w231-dir-wrap');
  const head = ui.el('div', 'lp-w231-dir-head');
  head.appendChild(ui.el('span', 'lp-w231-dir-title',
    view.activeCount > 0
      ? '主脑盯梢指令（活跃 ' + view.activeCount + ' / 共 ' + view.totalCount + '）'
      : '主脑盯梢指令'));
  if (view.overrideBadge) {
    head.appendChild(ui.el('span', 'lp-w231-dir-tag ' + view.overrideBadge.tone, view.overrideBadge.shortLabel));
  }
  wrap.appendChild(head);

  if (view.items.length === 0) {
    wrap.appendChild(ui.el('div', 'lp-w231-dir-empty', view.emptyText));
    return wrap;
  }
  view.items.forEach((item) => {
    const row = ui.el('div', 'lp-w231-dir-row');
    const main = ui.el('div', 'lp-w231-dir-main');
    main.appendChild(ui.el('span', 'lp-w231-dir-tag ' + item.statusTone, '[' + item.statusLabel + ']'));
    main.appendChild(ui.el('span', 'lp-w231-dir-tag is-muted', item.priorityLabel + (item.once ? '·单次' : '')));
    main.appendChild(ui.el('span', 'lp-w231-dir-tag is-muted', item.roomKey));
    main.appendChild(ui.el('span', 'lp-w231-dir-text' + (item.status === 'active' ? '' : ' is-muted'), item.instruction));
    row.appendChild(main);
    row.appendChild(ui.el('span', 'lp-w231-dir-rem', item.remainingText));
    wrap.appendChild(row);
  });
  return wrap;
}

/** 纯视图模型 2：四段闭环 + 动态心率（5s 脉冲 ↔ 20s 稳态）。 */
function buildPipelineLoopView(snapshot, nowMs) {
  const now = lpHasNum(nowMs) ? Number(nowMs) : Date.now();
  const pl = snapshot && typeof snapshot.pipeline === 'object' && snapshot.pipeline ? snapshot.pipeline : {};
  const hb = pl.heartbeat && typeof pl.heartbeat === 'object' ? pl.heartbeat : {};
  const sch = pl.schedule && typeof pl.schedule === 'object' ? pl.schedule : {};
  const cnt = pl.counters && typeof pl.counters === 'object' ? pl.counters : {};

  /* mode 缺省时按稳态；明确 pulse 就必须认成 pulse（哪怕 pulseRemainingMs 没传，也显示 剩 00:00）。 */
  const rawMode = text(hb.mode || 'steady', 16);
  const hbMode = (rawMode === 'pulse' || rawMode === 'sleep') ? rawMode : 'steady';
  const hbRate = lpHasNum(hb.rateSec)
    ? Math.round(Number(hb.rateSec))
    : (hbMode === 'pulse' ? 5 : (hbMode === 'sleep' ? 60 : 20));
  let hbText = hbRate + 's 稳态';
  let hbTone = 'is-neutral';
  if (hbMode === 'pulse') {
    hbText = hbRate + 's 脉冲 · 剩 ' + lpFmtMmSs(hb.pulseRemainingMs);
    hbTone = 'is-ok';
  } else if (hbMode === 'sleep') {
    hbText = hbRate + 's 休眠';
    hbTone = 'is-warn';
  }
  /* W233-C：主脑临时控档覆盖直接在阶段①点名，避免「心率看着正常，其实被主脑按住」。 */
  const ovRaw = pl.controlOverride && typeof pl.controlOverride === 'object' ? pl.controlOverride : null;
  if (ovRaw && ovRaw.paused === true) {
    hbText = hbText + ' · 主脑暂停中';
    hbTone = 'is-warn';
  } else if (ovRaw && ovRaw.boosted === true) {
    hbText = hbText + ' · 主脑 5s 脉冲盯梢';
    hbTone = 'is-ok';
  }

  /* W245 / M0 / #08：DSH 旁路时绝不伪造 60s 稳态或 30:00 假倒计时 */
  const isPassive = pl.passiveOnly === true || hb.passiveOnly === true || hb.mode === 'passive';
  if (isPassive) {
    hbText = '桥仅采集（由 DSH 主调度）';
    hbTone = 'is-neutral';
  }

  const nextReason = text(sch.nextReason || '待命', 40);
  const nextTickRaw = lpToMs(sch.nextTickAt);
  /* 兼容 :3100 快照：只有非旁路且无显式 nextTickAt 时才按 lastActivityAt 外推，旁路绝不外推假倒计时。 */
  const lastActiveRaw = lpToMs(hb.lastActivityAt);
  const nextTickAt = isPassive
    ? NaN
    : (Number.isFinite(nextTickRaw)
      ? nextTickRaw
      : (Number.isFinite(lastActiveRaw) ? lastActiveRaw + hbRate * 1000 : NaN));
  const remainNext = Number.isFinite(nextTickAt) && nextTickAt > now ? lpFmtMmSs(nextTickAt - now) : '00:00';
  const schedText = isPassive
    ? '桥仅采集 · DSH 未报告下次检查时间'
    : (Number.isFinite(nextTickAt)
      ? '距下次感知 ' + remainNext + ' · ' + nextReason
      : '待命 · ' + nextReason);

  const preText = text(sch.conversationState || 'ongoing', 24) + ' · Gate0 拦截 ' + lpFmtInt(cnt.gateSkipped == null ? 0 : cnt.gateSkipped);

  const softWakes = lpFmtInt(cnt.softWakes == null ? 0 : cnt.softWakes);
  const suppressedCount = lpFmtInt(sch.suppressedThemesCount == null ? 0 : sch.suppressedThemesCount);
  const wakeText = '软唤醒 ' + softWakes + ' / 抑制主题 ' + suppressedCount;

  const showDiskCacheBanner = pl.statsSource === 'disk_cache' && pl.bridgeOnline === false;
  return {
    bridgeOnline: pl.bridgeOnline !== false,
    statsSource: text(pl.statsSource || 'live', 20),
    showDiskCacheBanner,
    diskCacheMessage: showDiskCacheBanner ? 'QQ 桥 :3100 离线 · 显示磁盘最近快照（非虚假 0）' : '',
    stages: [
      { key: 'heartbeat', title: '① 动态心率', value: hbText, tone: hbTone },
      { key: 'schedule', title: '② 自动调度', value: schedText, tone: 'is-neutral' },
      { key: 'prejudge', title: '③ 前置判断', value: preText, tone: 'is-neutral' },
      { key: 'spark', title: '④ 小脑思考与唤醒', value: wakeText, tone: Number(cnt.softWakes) > 0 ? 'is-ok' : 'is-neutral' },
    ],
  };
}

/** 纯视图模型 3：小脑最近思考流（≤5 条，兼容 W231 结构化 spark 与旧 note / saw / feeling / topic / branch）。 */
function buildRecentSparksView(snapshot) {
  const pl = snapshot && typeof snapshot.pipeline === 'object' && snapshot.pipeline ? snapshot.pipeline : {};
  const list = Array.isArray(pl.recentSparks) ? pl.recentSparks : [];
  const items = list.slice(0, 5).map((sp) => {
    const item = sp && typeof sp === 'object' ? sp : {};
    const legacyText = item.note || item.saw || item.feeling || item.branch || '';
    const verdict = text(item.verdict || (legacyText && !item.sparkSummary ? 'legacy_note' : 'stay_quiet'), 32);
    const conf = lpHasNum(item.confidence) ? Math.round(Number(item.confidence) * 100) + '%' : '';
    const summary = item.sparkSummary || legacyText || item.topic || '（无摘要）';
    return {
      timeText: lpFmtClock(item.at),
      verdict,
      confidenceText: conf,
      themeKey: text(item.themeKey || item.topic || item.branch || '', 32),
      conversationState: text(item.conversationState || '', 24),
      summary: text(summary, 200),
    };
  });
  return { isEmpty: items.length === 0, emptyText: '暂无小脑念头记录', items };
}

function renderRuntimeMetricsSection(ui, snapshot) {
  const view = buildRuntimeMetricsView(snapshot);
  const wrap = ui.el('div', 'lp-w231-runtime-wrap');

  const head = ui.el('div', 'lp-w231-runtime-head');
  head.appendChild(ui.el('span', 'lp-w231-runtime-id', view.endpointId + ' · ' + view.model));
  const badge = ui.el('span', 'lp-w231-badge ' + view.tone);
  badge.appendChild(ui.el('span', 'lp-w231-dot ' + view.tone));
  badge.appendChild(ui.el('span', null, view.status === 'running' ? '运行中' : (view.status === 'degraded' ? '降级' : '已停止')));
  head.appendChild(badge);
  wrap.appendChild(head);

  const grid = ui.el('div', 'lp-telemetry-grid');
  view.cards.forEach((card) => {
    // 复用已定义的 .lp-telemetry-card（完整边框与内边距），不引入未定义类。
    const cell = ui.el('div', 'lp-telemetry-card');
    cell.appendChild(ui.el('div', 'lp-telemetry-k', card.label));
    cell.appendChild(ui.el('div', 'lp-telemetry-v' + (card.tone ? ' ' + card.tone : ''), card.value));
    if (card.sub) cell.appendChild(ui.el('div', 'lp-w231-cell-sub', card.sub));
    grid.appendChild(cell);
  });
  wrap.appendChild(grid);
  return wrap;
}

function renderPipelineLoopSection(ui, snapshot, nowMs) {
  const view = buildPipelineLoopView(snapshot, nowMs);
  const wrap = ui.el('div', 'lp-w231-pipeline-wrap');
  if (view.showDiskCacheBanner) {
    wrap.appendChild(ui.el('div', 'lp-w231-cache-banner', view.diskCacheMessage));
  }
  const strip = ui.el('div', 'lp-w231-stage-strip');
  view.stages.forEach((stg) => {
    const card = ui.el('div', 'lp-w231-stage-card ' + stg.tone);
    card.appendChild(ui.el('div', 'lp-w231-stage-title', stg.title));
    card.appendChild(ui.el('div', 'lp-w231-stage-val', stg.value));
    strip.appendChild(card);
  });
  wrap.appendChild(strip);
  /* W233-C：底部只读「主脑盯梢指令」区（空态也给文案，不动 ①–④ 四段既有断言）。 */
  wrap.appendChild(renderDirectivesBlock(ui, buildDirectivesView(snapshot, nowMs)));
  return wrap;
}

function renderRecentSparksSection(ui, snapshot) {
  const view = buildRecentSparksView(snapshot);
  const wrap = ui.el('div', 'lp-w231-spark-list');
  if (view.isEmpty) {
    wrap.appendChild(ui.el('div', 'lp-w231-empty', view.emptyText));
    return wrap;
  }
  view.items.forEach((item) => {
    const row = ui.el('div', 'lp-w231-spark-row');
    const meta = ui.el('div', 'lp-w231-spark-meta');
    const leftText = [item.timeText, item.verdict, item.confidenceText].filter(Boolean).join(' · ');
    const rightText = [item.themeKey, item.conversationState].filter(Boolean).join(' · ');
    meta.appendChild(ui.el('span', null, leftText));
    if (rightText) meta.appendChild(ui.el('span', null, rightText));
    row.appendChild(meta);
    row.appendChild(ui.el('div', 'lp-w231-spark-text', item.summary));
    wrap.appendChild(row);
  });
  return wrap;
}

/* 轮询只刷新内容：宿主容器在 render() 里建一次，这里先清空再挂新节点。 */
function replaceSection(host, node) {
  if (!host) return;
  host.textContent = '';
  host.appendChild(node);
}

/**
 * W231-D 的轻量签名：runtime / pipeline / sparks 任何一项变化都要让刷新落地。
 * 不并进签名 => 旧签名相同会被 refresh() 整轮吞掉，画面停在首帧（本卡最容易漏的一坑）。
 */
function w231Signature(s) {
  const st = s && typeof s === 'object' ? s : {};
  const rt = st.runtime && typeof st.runtime === 'object' ? st.runtime : {};
  const pl = st.pipeline && typeof st.pipeline === 'object' ? st.pipeline : {};
  const hb = pl.heartbeat && typeof pl.heartbeat === 'object' ? pl.heartbeat : {};
  const sch = pl.schedule && typeof pl.schedule === 'object' ? pl.schedule : {};
  const cnt = pl.counters && typeof pl.counters === 'object' ? pl.counters : {};
  const sparks = Array.isArray(pl.recentSparks)
    ? pl.recentSparks.slice(0, 5).map((sp) => {
      const x = sp && typeof sp === 'object' ? sp : {};
      return [Number(x.at) || 0, x.verdict || '', x.note || '', Number(x.confidence) || 0,
        x.themeKey || '', x.conversationState || '', x.sparkSummary || '',
        x.saw || '', x.feeling || '', x.topic || '', x.branch || ''].join('~');
    }).join(';')
    : '';
  return JSON.stringify([
    rt.profile || '', rt.endpointId || '', rt.baseURL || '', rt.model || '', rt.status || '',
    Number(rt.pid) || 0, Number(rt.uptimeSec) || 0,
    Number(rt.vramMiB) || 0, Number(rt.vramTotalMiB) || 0, Number(rt.rssMiB) || 0,
    rt.vramScope || '', Number(rt.ctxUsed) || 0, Number(rt.ctxMax) || 0,
    Number(rt.kvCacheRatio) || 0, Number(rt.kvCacheTokens) || 0, Number(rt.kvPrefixHitRatio) || 0,
    Number(rt.promptTokPerSec) || 0, Number(rt.genTokPerSec) || 0,
    Number(rt.slotsBusy) || 0, Number(rt.slotsTotal) || 0,
    Number(rt.totalPromptTokens) || 0, Number(rt.totalPredictedTokens) || 0,
    text(rt.activeError, 60),
    hb.mode || '', Number(hb.rateSec) || 0, Number(hb.pulseRemainingMs) || 0, Number(hb.lastActivityAt) || 0,
    Number(sch.nextTickAt) || 0, sch.nextReason || '', sch.conversationState || '',
    Number(sch.suppressedThemesCount) || 0,
    Number(cnt.gateSkipped) || 0, Number(cnt.softWakes) || 0,
    pl.statsSource || '', pl.bridgeOnline === true ? 1 : 0,
    buildDirectivesView(st).summarySig,
    sparks,
  ]);
}

function renderW231Sections(ctx, st, s) {
  if (!st || !st.runtimeBox || !st.pipelineBox || !st.sparksBox) return;
  const sig = w231Signature(s);
  if (sig === st.w231Sig) return;
  st.w231Sig = sig;
  const ui = ctx.ui;
  replaceSection(st.runtimeBox, renderRuntimeMetricsSection(ui, s));
  replaceSection(st.pipelineBox, renderPipelineLoopSection(ui, s, Date.now()));
  replaceSection(st.sparksBox, renderRecentSparksSection(ui, s));
}

if (typeof globalThis !== 'undefined') {
  globalThis.__LOW_POWER_UI_W231__ = {
    buildRuntimeMetricsView,
    buildPipelineLoopView,
    buildRecentSparksView,
    buildDirectivesView,
    renderDirectivesBlock,
    renderRuntimeMetricsSection,
    renderPipelineLoopSection,
    renderRecentSparksSection,
    renderW231Sections,
    w231Signature,
    /* W232-B：假零闸 + 态势可信度裁决，供沙箱单测直接验证。 */
    lpHasNum,
    resolveAwarenessTrustView,
    W179_TELEMETRY_BLOCKING_FLAGS,
  };
}

/* ---------- 基础控件 ---------- */

/* 通用 span 按钮（role=button；不写 el('button') 字面量）。 */
function btn(ui, label, opts) {
  const o = opts || {};
  const node = ui.el('span', 'opt-btn' + (o.cls ? ' ' + o.cls : ''));
  node.setAttribute('role', 'button');
  node.tabIndex = 0;
  node.setAttribute('aria-label', o.aria || label);
  if (o.title) node.title = o.title;
  node.appendChild(ui.el('span', null, text(label, 18)));
  const fire = (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (node.getAttribute('aria-busy') === 'true') return;
    if (node.getAttribute('aria-disabled') === 'true') return;
    if (typeof o.onClick === 'function') o.onClick(e);
  };
  node.addEventListener('click', fire);
  node.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') fire(e);
  });
  return node;
}

function setBusy(node, busy) {
  if (!node) return;
  node.setAttribute('aria-busy', busy ? 'true' : 'false');
  node.classList.toggle('is-busy', busy === true);
}

function setDisabled(node, off) {
  if (!node) return;
  node.setAttribute('aria-disabled', off ? 'true' : 'false');
  node.tabIndex = off ? -1 : 0;
}

function chip(ui, label, onClick, ariaLabel) {
  const node = btn(ui, label, { cls: 'is-ghost', aria: ariaLabel || label, onClick });
  return node;
}

function setLed(led, stateName, lit, label) {
  if (!led) return;
  led.className = 'led' + (stateName ? ' state-' + stateName : '') + (lit ? ' is-lit' : '');
  led.setAttribute('aria-label', label || '状态灯');
  led.setAttribute('title', label || '');
}

function setReceipt(node, kind, msg) {
  if (!node) return;
  node.classList.remove('is-ok', 'is-err', 'is-busy');
  node.textContent = msg || '';
  if (kind === 'ok') node.classList.add('is-ok');
  else if (kind === 'err') node.classList.add('is-err');
  else if (kind === 'busy') node.classList.add('is-busy');
}

/* ---------- 降级诊断（不留空 catch：被吞的异常一律留痕） ---------- */

/**
 * 记录一次降级：st.diagLog 上限 20、diagCount 累计、受控 console.warn。
 * st 可能尚未初始化诊断字段，这里惰性补齐，不改调用方。
 */
function noteDegrade(st, scope, err) {
  if (!st) return null;
  if (!Array.isArray(st.diagLog)) st.diagLog = [];
  if (!Number.isFinite(st.diagCount)) st.diagCount = 0;
  st.diagCount += 1;
  const msg = err && err.message != null ? String(err.message) : String(err == null ? '' : err);
  const row = { at: Date.now(), scope: text(scope || 'unknown', 60), err: text(msg, 200) };
  st.diagLog.push(row);
  if (st.diagLog.length > 20) st.diagLog.splice(0, st.diagLog.length - 20);
  if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
    console.warn('[low-power] ' + row.scope + ': ' + row.err);
  }
  return row;
}

/* ---------- 写动作（统一走 _shared/write-client 写闸） ---------- */

/** 把写闸回包摊平成业务体：成功透传 data，失败归一出 { ok:false, error, status }。 */
function fromWriteGate(res) {
  if (res && res.ok === true) {
    const data = res.data;
    if (data && typeof data === 'object') return data;
    return { ok: true, data: data == null ? null : data };
  }
  return {
    ok: false,
    error: (res && res.error) ? String(res.error) : 'request_failed',
    status: res ? Number(res.status) || 0 : 0,
  };
}

async function postLowPower(ctx, body) {
  const res = await postWithWriteGate(ctx, {
    pluginId: PLUGIN_ID,
    family: ACTION_FAMILY,
    action: ACTION_FAMILY,
    url: '/api/low-power',
    method: 'POST',
    body: body || {},
    lockKey: 'low-power:gear',
    timeoutMs: 20000,
  });
  return fromWriteGate(res);
}

/* 服务行写：ownerPlugin + tokenFamily 全部跟随行数据，绝不复用 low-power 的族。 */
async function postService(ctx, svc, act) {
  const owner = svc && typeof svc.ownerPlugin === 'string' ? svc.ownerPlugin : '';
  const family = svc && typeof svc.tokenFamily === 'string' ? svc.tokenFamily : '';
  if (!owner || !family) return { ok: false, error: 'token_scope' };
  const url = act && typeof act.path === 'string' ? act.path : '';
  if (!url) return { ok: false, error: 'action_path_missing' };
  const res = await postWithWriteGate(ctx, {
    pluginId: owner,
    family,
    action: family,
    url,
    method: 'POST',
    body: (act && act.body) || {},
    lockKey: 'low-power:svc:' + family + ':' + url,
    timeoutMs: Math.max(45_000, Number(act && act.timeoutMs) || 45_000),
  });
  return fromWriteGate(res);
}

/* ---------- 二次确认弹层 ---------- */

function confirmAction(ctx, st, opts) {
  return new Promise((resolve) => {
    if (typeof document === 'undefined' || !document.body) {
      resolve(false);
      return;
    }
    if (st.modal) st.modal.remove();
    const overlay = ctx.ui.el('div', 'lp-modal');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    const card = ctx.ui.el('div', 'lp-modal-card');
    card.appendChild(ctx.ui.el('div', 'lp-modal-t', opts.title || '请确认'));
    const bodyEl = ctx.ui.el('div', 'lp-modal-b', opts.body || '');
    card.appendChild(bodyEl);
    const acts = ctx.ui.el('div', 'lp-modal-a');
    const keyHandler = (e) => {
      if (e.key === 'Escape') done(false);
    };
    const done = (v) => {
      overlay.remove();
      document.removeEventListener('keydown', keyHandler);
      st.modal = null;
      resolve(v);
    };
    acts.appendChild(btn(ctx.ui, '取消', { cls: 'is-ghost', aria: '取消本次操作', onClick: () => done(false) }));
    acts.appendChild(btn(ctx.ui, opts.confirmLabel || '确认', {
      cls: opts.danger ? 'is-danger' : 'is-primary',
      aria: opts.confirmLabel || '确认',
      onClick: () => done(true),
    }));
    card.appendChild(acts);
    overlay.appendChild(card);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) done(false);
    });
    document.addEventListener('keydown', keyHandler);
    document.body.appendChild(overlay);
    st.modal = overlay;
  });
}

/* ---------- 行控件骨架 ---------- */

function buildRow(ui, name, tagText) {
  const node = ui.el('div', 'lp-row');
  const main = ui.el('div', 'lp-row-main');
  const nameCell = ui.el('div', 'lp-name');
  const led = ui.el('span', 'led');
  const nameT = ui.el('span', 'lp-name-t', name);
  const tag = ui.el('span', 'lp-badge', tagText);
  nameCell.appendChild(led);
  nameCell.appendChild(nameT);
  nameCell.appendChild(tag);
  const read = ui.el('div', 'lp-read');
  const readMain = ui.el('span', null, '—');
  const readSub = ui.el('span', 'lp-read-sub', '');
  readSub.style.fontSize = '10px';
  readSub.style.color = 'var(--text-faint)';
  readSub.style.fontFamily = 'var(--font-mono)';
  read.appendChild(readMain);
  read.appendChild(readSub);
  const state = ui.el('div', 'lp-state');
  const stateV = ui.el('span', 'lp-state-v', '—');
  const stateS = ui.el('span', 'lp-state-s', '—');
  state.appendChild(stateV);
  state.appendChild(stateS);
  const act = ui.el('div', 'lp-act');
  main.appendChild(nameCell);
  main.appendChild(read);
  main.appendChild(state);
  main.appendChild(act);
  const receipt = ui.el('div', 'lp-receipt', '');
  node.appendChild(main);
  node.appendChild(receipt);
  return { node, led, tag, readMain, readSub, stateV, stateS, act, receipt };
}

/* ⋯ 菜单：每个行一个，点外关闭。 */
function buildMenu(ui, st, items) {
  const wrap = ui.el('div', 'lp-menu-wrap');
  const menu = ui.el('div', 'lp-menu');
  menu.setAttribute('role', 'menu');
  const more = btn(ui, '⋯', {
    cls: 'is-ghost',
    aria: '更多操作',
    onClick: () => {
      const open = menu.classList.contains('is-open');
      closeMenus(st);
      if (!open) {
        menu.classList.add('is-open');
        st.openedMenu = menu;
      }
    },
  });
  more.classList.add('more-btn');
  items.forEach((it) => {
    const item = ui.el('span', 'lp-menu-item' + (it.danger ? ' is-danger' : ''));
    item.setAttribute('role', 'menuitem');
    item.tabIndex = 0;
    item.appendChild(ui.el('span', null, it.label));
    if (it.hint) item.appendChild(ui.el('span', 'lp-menu-hint', it.hint));
    const fire = (e) => {
      if (e && e.preventDefault) e.preventDefault();
      if (item.getAttribute('aria-disabled') === 'true') return;
      closeMenus(st);
      it.onPick();
    };
    item.addEventListener('click', fire);
    item.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') fire(e);
    });
    menu.appendChild(item);
  });
  wrap.appendChild(more);
  wrap.appendChild(menu);
  st.menuWraps.push(wrap);
  return wrap;
}

function closeMenus(st) {
  if (!st || !Array.isArray(st.menuWraps)) return;
  st.menuWraps.forEach((w) => {
    const m = w.querySelector('.lp-menu');
    if (m) m.classList.remove('is-open');
  });
  st.openedMenu = null;
}

/* ---------- 数据获取 ---------- */

/* W45：独立本地小模型（Qwen3.5-9B / Gemma-4-E4B）手动托管区。
   服务端 GET /api/low-power 若已带 standaloneManaged / standaloneSpecs 就按它渲染；
   尚未透出时用默认端口兜底（只保证两款模型始终可见，不臆造显存与显卡）。 */
const SA_DEFAULT_PORTS = [
  { key: 'qwen', label: 'Qwen3.5-9B', port: 8084 },
  { key: 'gemma', label: 'Gemma-4-E4B', port: 8085 },
];

/* 后端 specs / managed 都缺 modelId 时的本地兜底：按端口对应已知 GGUF 文件名，
   保证下拉项永远能解析出非空 modelId，不被「缺少 modelId」挡在配置态之外。 */
const SA_FALLBACK_MODEL_ID = {
  qwen: 'Qwen3.5-9B-Q8_0',
  gemma: 'gemma-4-E4B-it-Q4_K_M',
};

const SA_PARAMS = '96K · fa=on · kv=q4_0';
const SA_CTX_CHOICES = [32768, 65536, 98304, 131072];
const SA_DEFAULT_CTX = 98304;

/* 每款模型的合并视图：spec（静态能力）+ managed（实时生命周期）+ localModels（探活）三者取真。
   W47 关键：status 不再只靠 available，而是 starting / running / failed / stopped 四态；
   失败必须带出 lastError + 日志尾，禁止 silent fail。 */
function standaloneSnapshot(s) {
  const managedRaw = s && typeof s === 'object' ? s.standaloneManaged : null;
  const managedObj = managedRaw && !Array.isArray(managedRaw) && typeof managedRaw === 'object' ? managedRaw : {};
  const managed = managedList(s);
  const specsRaw = Array.isArray(s && s.standaloneSpecs) ? s.standaloneSpecs
    : (Array.isArray(managedObj.specs) ? managedObj.specs
      : (Array.isArray(managedObj.models) ? managedObj.models : []));
  const locals = Array.isArray(s && s.localModels) ? s.localModels : [];
  const saLocals = locals.filter((m) => m && m.source === 'standalone');
  const android = s && (s.platform === 'android' || s.hostPlatform === 'android' || managedObj.android === true || managedObj.hostPlatform === 'android');
  const models = SA_DEFAULT_PORTS.map((d) => {
    const spec = specsRaw.find((x) => x && (
      Number(x.port || x.portSuggested) === d.port
      || String(x.modelId || x.id || '').toLowerCase().includes(d.key)
      || String(x.file || x.model || x.name || '').toLowerCase().includes(d.key))) || null;
    const live = saLocals.find((m) => m && String(m.id) === 'standalone:' + d.port) || null;
    const managedEntry = managed.find((m) => m && (
      Number(m.port) === d.port
      || (spec && spec.modelId && text(m.modelId, 80) === text(spec.modelId, 80))
      || (String(m.modelId || '').toLowerCase().includes(d.key)))) || null;
    const managedStatus = managedEntry ? text(managedEntry.status, 12) : '';
    const runningRaw = managedObj['running_' + d.key] !== undefined ? managedObj['running_' + d.key]
      : (live ? live.available === true : null);
    let status = 'stopped';
    if (managedStatus === 'stopping' || managedStatus === 'starting' || managedStatus === 'running' || managedStatus === 'failed' || managedStatus === 'stopped') status = managedStatus;
    else if (runningRaw === true) status = 'running';
    else if (runningRaw === false) status = 'stopped';
    const logTail = managedEntry && Array.isArray(managedEntry.logTail) ? managedEntry.logTail.slice(-1) : [];
    return {
      key: d.key,
      port: d.port,
      id: 'standalone:' + d.port,
      modelId: text((spec && (spec.modelId || spec.id)) || (managedEntry && managedEntry.modelId) || SA_FALLBACK_MODEL_ID[d.key] || '', 80),
      label: text((spec && (spec.label || spec.name || spec.model)) || d.label, 40),
      needMiB: Number((spec && (spec.needMiB ?? spec.need)) || (live && live.needMiB) || 0),
      mmproj: spec ? (spec.mmproj === true || spec.hasMmproj === true || spec.mmproj === 'yes' || !!spec.mmprojPath) : null,
      mmprojPath: spec && typeof spec.mmprojPath === 'string' ? text(spec.mmprojPath, 120) : '',
      gpuIndex: spec && (spec.gpuIndex != null || (spec.gpu && spec.gpu.index != null))
        ? String(spec.gpuIndex != null ? spec.gpuIndex : spec.gpu.index) : '',
      gpuFreeMiB: spec && Number.isFinite(Number(spec.gpuFreeMiB ?? (spec.gpu && spec.gpu.freeMiB))) ? Number(spec.gpuFreeMiB ?? spec.gpu.freeMiB) : null,
      gpuNote: text((spec && (spec.gpuNote || (spec.gpu && spec.gpu.note))) || '', 60),
      fitOk: spec ? spec.fit !== false : null,
      present: spec ? spec.present !== false : null,
      specError: text((spec && spec.specError) || '', 60),
      status,
      lastError: text((managedEntry && managedEntry.lastError) || (spec && spec.lastError) || '', 160),
      logLine: text((logTail[0] || (spec && Array.isArray(spec.logTail) ? spec.logTail.slice(-1)[0] : '') || ''), 160),
      params: text((spec && spec.lmcParamsSummary) || SA_PARAMS, 80),
      ctxSize: Number((spec && spec.ctxSize) ?? (managedEntry && managedEntry.ctxSize) ?? SA_DEFAULT_CTX),
      noKvOffload: spec ? spec.noKvOffload === true : (managedEntry ? managedEntry.noKvOffload === true : false),
      gpuLayers: Number((spec && spec.gpuLayers) ?? (managedEntry && managedEntry.gpuLayers) ?? 999),
      vramLimitMiB: Number((spec && spec.vramLimitMiB) ?? (managedEntry && managedEntry.vramLimitMiB) ?? 0),
      gpuUuid: spec && typeof spec.gpuUuid === 'string' ? text(spec.gpuUuid, 60) : '',
      pid: managedEntry && managedEntry.pid ? managedEntry.pid : (live && live.pid ? live.pid : 0),
      running: status === 'running',
    };
  });
  return { models, android: !!android };
}

/* W74：把服务端 config 的卸载参数回填到面板控件（默认 96K / 不卸载 KV / 999 层 / 显存不限）。 */
function applySaOptions(st, s) {
  if (!st || !st.saCtx) return;
  const cfg = s && typeof s === 'object' && s.config && typeof s.config === 'object' ? s.config : {};
  const rawCtx = Number(cfg.standaloneCtxSize);
  const ctx = Number.isInteger(rawCtx) && rawCtx >= 512 && rawCtx <= 131072 ? rawCtx : SA_DEFAULT_CTX;
  st.saCtx.value = String(ctx);
  st.saNoKv.checked = cfg.standaloneNoKvOffload === true;
  const layers = Number(cfg.standaloneGpuLayers);
  st.saNgl.value = Number.isInteger(layers) && layers >= 0 && layers <= 999 ? String(layers) : '999';
  const vram = Number(cfg.standaloneVramLimitMiB);
  st.saVram.value = Number.isInteger(vram) && vram > 0 ? String(vram) : '0';
  if (st.saOptMeta) {
    st.saOptMeta.textContent = String(Math.round(ctx / 1024)) + 'K · '
      + (st.saNoKv.checked ? 'no-kv-offload · ' : '')
      + 'ngl=' + st.saNgl.value
      + (Number(st.saVram.value) > 0 ? ' · vram=' + st.saVram.value + 'MiB' : ' · vram=不限');
  }
}

/* 读取面板控件；返回启动/保存两套同源字段。越界不提交，交给服务端再做最后一道。 */
function readSaOptions(st) {
  const ctx = Number(st.saCtx.value);
  if (!Number.isInteger(ctx) || ctx < 512 || ctx > 131072) {
    return { ok: false, error: '上下文窗口需为 512~131072 的整数' };
  }
  const layers = st.saNgl.value.trim() === '' ? 999 : Number(st.saNgl.value);
  if (!Number.isInteger(layers) || layers < 0 || layers > 999) {
    return { ok: false, error: '层数需为 0~999 的整数，留空=999' };
  }
  const vram = st.saVram.value.trim() === '' ? 0 : Number(st.saVram.value);
  if (!Number.isInteger(vram) || vram < 0 || vram > 262144) {
    return { ok: false, error: '显存上限需为 0~262144 MiB，0/留空=不限' };
  }
  return {
    ok: true,
    start: { ctxSize: ctx, noKvOffload: !!st.saNoKv.checked, gpuLayers: layers, vramLimitMiB: vram },
    patch: {
      standaloneCtxSize: ctx,
      standaloneNoKvOffload: !!st.saNoKv.checked,
      standaloneGpuLayers: layers,
      standaloneVramLimitMiB: vram,
    },
  };
}

async function postStandalone(ctx, body) {
  const res = await postWithWriteGate(ctx, {
    pluginId: PLUGIN_ID,
    family: ACTION_FAMILY,
    action: ACTION_FAMILY,
    url: '/api/low-power/standalone',
    method: 'POST',
    body: body || {},
    lockKey: 'low-power:standalone',
    timeoutMs: 20000,
  });
  return fromWriteGate(res);
}

/* W71：离开小模型模式时统一收回本页托管的独立小模型。
   只对运行、启动或等待停止的模型发 stop；真正是否 kill 由后端 stopStandaloneModel 的
   adopted 守卫决定——接管来的外部进程只摘表，绝不杀。 */
async function stopRunningStandalone(ctx, st) {
  const snap = standaloneSnapshot((st && st.status) || {});
  let stopped = 0;
  for (const m of snap.models) {
    if (m.status !== 'running' && m.status !== 'starting' && m.status !== 'stopping') continue;
    const res = await postStandalone(ctx, { action: 'stop', modelId: m.modelId, port: m.port });
    if (res && res.ok === true) stopped += Number(res.stopped) || 0;
  }
  if (st && st.saLine) st.saLine.style.display = 'none';
  if (st && st.saMeta) {
    st.saMeta.textContent = '';
    st.saMeta.classList.remove('is-warn');
  }
  return stopped;
}

async function fetchState(ctx) {
  let lowPower = null;
  let services = null;
  try {
    lowPower = await ctx.api.get('/api/low-power');
  } catch {
    lowPower = null;
  }
  try {
    services = await ctx.api.get('/api/system/services');
  } catch {
    services = null;
  }
  return {
    lowPower: lowPower && typeof lowPower === 'object' ? lowPower : null,
    services: services && Array.isArray(services.services) ? services.services : null,
  };
}

function serviceRow(st, id) {
  const list = Array.isArray(st.services) ? st.services : [];
  return list.find((x) => x && x.id === id) || null;
}

/* ---------- 渲染：Hero 状态带 ---------- */

function renderHero(st, s) {
  if (!st.hero) return;
  const running = s.mode === 'vrr' || s.mode === 'subtick';
  const degraded = s.mechanicalFallback === true || s.tier === 'offline';
  st.hero.classList.toggle('is-off', s.mode === 'off');
  st.hero.classList.toggle('is-degraded', degraded && s.mode !== 'off');
  if (!st.takeoverNote && st.hero && st.hero.parentNode) {
    const note = st.hero.ownerDocument.createElement('div');
    note.className = 'lp-takeover-note';
    note.style.cssText = 'display:none;margin:0 0 8px 0;padding:6px 10px;border:1px solid var(--ok);color:var(--ok);background:var(--bg);font-size:12px;';
    st.hero.parentNode.insertBefore(note, st.hero);
    st.takeoverNote = note;
  }
  if (st.takeoverNote) {
    const tk = s && s.takeover && s.takeover.active === true;
    if (tk) {
      const tierTxt = s.takeover.tier ? ' (' + String(s.takeover.tier).toUpperCase() + ')' : '';
      st.takeoverNote.textContent = '大小脑合一模式：已随 VIVIAN 本地 LMC CHAT (:8080)' + tierTxt + ' 全接管切入 LMC 档位（退出后自动恢复大小脑分离）';
      st.takeoverNote.style.display = 'block';
    } else {
      st.takeoverNote.style.display = 'none';
    }
  }
  st.heroMode.textContent = profileText(s);
  st.heroSubTier.textContent = tierLabel(s.tier);
  st.heroSubCycle.textContent = fmtInterval(s.refreshIntervalMs);
  if (st.heroSubBeat) st.heroSubBeat.textContent = fmtInterval(s.heartbeatIntervalMs);
  const model = typeof s.model === 'string' && s.model ? s.model : 'auto';
  const resolved = typeof s.resolvedModel === 'string' && s.resolvedModel ? s.resolvedModel : '';
  st.heroSubModel.textContent = model === 'auto'
    ? 'auto → ' + (resolved || '未探测')
    : model + (resolved && resolved !== model ? '（实测 ' + resolved + '）' : '');

  const schedState = s.mode === 'off' ? '' : (degraded ? 'degraded' : 'ok');
  setLed(st.ledSched, schedState, running, '低功耗调度：' + (running ? '运行中' : '已关闭'));
  st.ledSched.textContent = '';
  st.ledSchedV.textContent = running ? (degraded ? '机械降级' : '运行中') : '已关闭';

  const bridgeUp = s.bridgeOnline === true;
  setLed(st.ledBridge, bridgeUp ? 'ok' : 'down', bridgeUp, 'QQ 桥 3100：' + (bridgeUp ? '在线' : '离线'));
  st.ledBridgeV.textContent = bridgeUp ? '在线' : '离线';

  /* W232-B：独立端点在跑时 8080 没开不等于「离线」——标题与读数一起切到独立端点，
     避免「LMC 8080 在线」与「降级: lmc_offline」同屏打架。 */
  const heroTrust = resolveAwarenessTrustView(s, { lmcOnline: s.lmcOnline });
  if (st.ledLmcT) st.ledLmcT.textContent = heroTrust.lmcCardLabel;
  const lmcUp = s.lmcOnline === true || heroTrust.isStandaloneOnline;
  setLed(st.ledLmc, lmcUp ? 'ok' : 'degraded', lmcUp,
    heroTrust.lmcCardLabel + '：' + (lmcUp ? '在线' : '离线'));
  st.ledLmcV.textContent = heroTrust.lmcValue;

  /* W47：顶部必须回答「低功耗现在到底在调谁」，而不是一律按 8080 判死。 */
  const ep = endpointView(s);
  if (st.ledEndpoint) {
    const lit = ep.state === 'lmc' || ep.state === 'standalone' || ep.state === 'starting';
    const ledState = ep.state === 'failed' ? 'degraded' : (lit ? 'ok' : 'down');
    setLed(st.ledEndpoint, ledState, lit, '当前接管端点：' + ep.label);
    st.ledEndpointV.textContent = ep.label;
    st.ledEndpointV.className = 'lp-mini-v' + (ep.state === 'failed' ? ' is-warn' : '');
  }

  const lines = [];
  const pushLine = (v) => {
    const t = text(v, 180).trim();
    if (!t) return;
    // 同义告警去重：后端文案与本地兜底文案括注不同，按前 20 字判同源。
    const key = t.slice(0, 20);
    if (lines.some((x) => x.slice(0, 20) === key || x.indexOf(t) >= 0 || t.indexOf(x) >= 0)) return;
    lines.push(t);
  };
  if (ep.state === 'starting') pushLine('独立小模型正在启动加载（' + (ep.port ? ':' + ep.port : '独立端点') + '），加载完成前不要重复点启动');
  if (ep.state === 'failed') pushLine('独立小模型启动失败：' + (ep.detail || '看日志尾与端口占用'));
  if (ep.state === 'offline' && s.mode !== 'off') {
    pushLine('本机无可用模型端点（8080 无模型、独立端点未启动）：动态刷新率已回归 0 模型机械模式（只做 Gate 0 门控）');
  }
  if (Array.isArray(s.warnings)) {
    s.warnings.slice(0, 3).forEach((w) => pushLine(w));
  }
  if (typeof s.bridgeError === 'string' && s.bridgeError) pushLine('桥接口异常：' + s.bridgeError);
  if (typeof s.lastError === 'string' && s.lastError) pushLine('最近错误：' + s.lastError);
  st.heroWarn.textContent = lines.join('　|　');
  st.heroWarn.classList.toggle('is-empty', lines.length === 0);
}

/* 态势感知面板：挡位徽章 / 锁挡警示 / 四格遥测 / 跨房态势流。 */
function renderAwareness(ctx, st, s) {
  if (!st || !st.gearBadge) return;
  const aw = readAwareness(s);
  /* W232-B：可信度裁决集中到纯函数，独立端点在跑时 lmc_offline 不再误杀 W179 五卡。 */
  const trust = resolveAwarenessTrustView(s, aw);
  /* W188-A：签名未变且用户没刚交互（st.awSig 非空）就跳过整块重建；
     切挡 / 点按钮时页内点击监听已把 st.awSig 清空，下一轮必走全量重绘。 */
  const awSig = awarenessSignature(aw, trust);
  if (awSig === st.awSig) return;
  st.awSig = awSig;

  st.gearBadge.classList.remove('gear-badge-sleep', 'gear-badge-ambient', 'gear-badge-active');
  st.gearBadge.classList.add('gear-badge-' + aw.gear);
  st.gearBadge.textContent = aw.gear === 'sleep' ? '休眠静默' : (aw.gear === 'active' ? '活跃直连' : '旁观轻感知');

  st.gearReason.textContent = aw.present ? aw.reason : ('态势接口未就绪 · ' + aw.reason);
  const activeText = aw.lastActiveAt ? '活跃时间 ' + fmtClock(aw.lastActiveAt) : '活跃时间 —';
  st.gearSince.textContent = aw.sleepPhase && aw.sleepPhase !== 'unknown'
    ? activeText + ' · 睡眠相位 ' + aw.sleepPhase
    : activeText;

  if (aw.gearSource === 'inferred') {
    st.gearSourceTag.textContent = '旧快照推断';
    st.gearSourceTag.style.display = '';
  } else {
    st.gearSourceTag.textContent = '';
    st.gearSourceTag.style.display = 'none';
  }

  st.gearLockWarn.style.display = aw.policy === 'manual' ? '' : 'none';
  if (aw.policy === 'manual' && !st.gearLockBuilt) {
    mountGearPolicy(ctx, st);
    st.gearLockBuilt = true;
  }

  const tele = st.tele;
  tele.memory.v.textContent = String(aw.memoryWrites);
  tele.memory.sub.textContent = '去重 ' + aw.memoryDedup + ' 条';
  tele.forwards.v.textContent = String(aw.prefetchForwards);
  tele.forwards.sub.textContent = '预展开命中';
  tele.images.v.textContent = String(aw.prefetchedImages);
  tele.images.sub.textContent = '预落盘';
  if (tele.lmc) {
    if (tele.lmc.k && trust.lmcCardLabel) tele.lmc.k.textContent = trust.lmcCardLabel;
    tele.lmc.v.classList.remove('is-ok', 'is-warn', 'is-bad');
    tele.lmc.v.textContent = trust.lmcValue;
    if (trust.lmcValueLevel) tele.lmc.v.classList.add(trust.lmcValueLevel);
    tele.lmc.sub.textContent = trust.effectiveFlags.length ? ('降级 ' + trust.effectiveFlags.length + ' 项') : '无降级';
  }

  /* W179 · 只读遥测增量：卡片缺失（老 DOM）就静默跳过，绝不抛。
     态势接口降级时这五个值只是 0 兜底，不能当成「真的 0 / 真的正常」，如实显示「未知」。 */
  const setTeleCard = (key, value, sub, level) => {
    const card = tele[key];
    if (!card) return;
    card.v.classList.remove('is-ok', 'is-warn', 'is-bad');
    card.v.textContent = value;
    if (level) card.v.classList.add(level);
    card.sub.textContent = sub;
  };
  const teleTrusted = trust.teleTrusted;
  if (teleTrusted) {
    setTeleCard('thoughts', String(aw.pendingThoughts),
      aw.pendingThoughts > 0 ? '潜意识队列积压' : '队列空');
    setTeleCard('spontaneous', String(aw.spontaneousSentToday), '今日自发发送');
    setTeleCard('dropped', String(aw.subconsciousDropped),
      aw.subconsciousDropped > 0 ? '被闸门挡掉' : '无丢弃');
    setTeleCard('rotations', String(aw.sessionRotationsTotal), '累计轮转');
    if (aw.lmcCircuitState === 'open') setTeleCard('circuit', '熔断', '分诊已停', 'is-bad');
    else setTeleCard('circuit', '正常', '分诊放行', 'is-ok');
  } else {
    /* 只有核心阻断才把五卡判成不可信；其余降级如实显示具体旗标。 */
    const why = !aw.present ? '接口未就绪'
      : (trust.hasBlockingFlag ? ('遥测阻断：' + trust.effectiveFlags.filter((f) => W179_TELEMETRY_BLOCKING_FLAGS.has(f)).join(' · '))
        : (aw.telemetryW179 ? '遥测降级' : ':3220 未升级'));
    setTeleCard('thoughts', '—', why);
    setTeleCard('spontaneous', '—', why);
    setTeleCard('dropped', '—', why);
    setTeleCard('rotations', '—', why);
    setTeleCard('circuit', '未知', why);
  }

  if (trust.effectiveFlags.length) {
    st.gearDegraded.textContent = trust.degradedText;
    st.gearDegraded.style.display = '';
  } else {
    st.gearDegraded.style.display = 'none';
  }

  st.gearFlowList.replaceChildren();
  aw.items.forEach((item) => {
    const row = ctx.ui.el('div', 'lp-aw-item');
    row.appendChild(ctx.ui.el('span', 'lp-aw-room', item.room || '未知域'));
    // 服务端 at 可能是 ISO / "HH:MM" 字符串；数字才走时钟格式化。
    const atText = typeof item.at === 'number' ? (item.at > 0 ? fmtClock(item.at) : '—') : (item.at || '—');
    row.appendChild(ctx.ui.el('span', 'lp-aw-time', atText));
    row.appendChild(ctx.ui.el('span', 'lp-aw-text', text(item.summary, 80)));
    st.gearFlowList.appendChild(row);
  });
  st.gearFlowEmpty.style.display = aw.items.length ? 'none' : '';
}

/* 挡位动作区：复用现有一次性 token 通道；清单未声明或通道缺失时优雅降级为说明行。 */
function mountGearActions(ctx, st) {
  const host = st && st.gearActionHost;
  if (!host) return;
  const ui = ctx && ctx.ui;
  if (!ctx || !ctx.actions || typeof ctx.actions.render !== 'function') {
    host.replaceChildren();
    host.appendChild(emptyNode(ui, host, 'gear-actions-empty', '动作通道不可用'));
    return;
  }
  let res = null;
  try {
    res = ctx.actions.render(host, { families: ['low-power'], ids: ['gear-sleep', 'gear-ambient', 'gear-active'] });
  } catch (e) {
    res = null;
  }
  if (!res || !Array.isArray(res.buttons) || res.buttons.length === 0) {
    host.replaceChildren();
    host.appendChild(emptyNode(ui, host, 'gear-actions-empty', '插件清单未声明挡位动作（需 manifest 声明 gear-sleep / gear-ambient / gear-active），请用下方四档模式切换'));
  }
}

/* 手动锁挡恢复自动：只在首次进入手动挡时挂一次。 */
function mountGearPolicy(ctx, st) {
  const host = st && st.gearLockHost;
  if (!host) return;
  const ui = ctx && ctx.ui;
  if (!ctx || !ctx.actions || typeof ctx.actions.render !== 'function') {
    host.replaceChildren();
    host.appendChild(emptyNode(ui, host, 'gear-actions-empty', '动作通道不可用，请手动到模式区切回自动'));
    return;
  }
  let res = null;
  try {
    res = ctx.actions.render(host, { families: ['low-power'], ids: ['policy-auto'] });
  } catch (e) {
    res = null;
  }
  if (!res || !Array.isArray(res.buttons) || res.buttons.length === 0) {
    host.replaceChildren();
    host.appendChild(emptyNode(ui, host, 'gear-actions-empty', '插件清单未声明 policy-auto，请手动到模式区切回自动'));
  }
}

/* ---------- 渲染：三行服务控件 ---------- */

function setRowState(row, level, primary, secondary) {
  row.stateV.className = 'lp-state-v' + (level ? ' is-' + level : '');
  row.stateV.textContent = primary;
  row.stateS.textContent = secondary;
}

function renderLowPowerRow(ctx, st, s) {
  const row = st.rows.lowPower;
  if (!row) return;
  const mode = typeof s.mode === 'string' ? s.mode : '';
  const running = mode === 'vrr' || mode === 'subtick';
  const ep = endpointView(s);
  const degraded = ep.state === 'offline';

  row.readMain.textContent = MODE_SHORT[mode] || mode || '—';
  row.readSub.textContent = running ? '周期 ' + fmtInterval(s.refreshIntervalMs) : '不巡检';
  row.tag.textContent = MODE_SHORT[mode] || '未返回';
  row.tag.className = 'lp-badge' + (running ? ' is-live' : '');

  if (mode === 'off') {
    setLed(row.led, '', false, '低功耗调度：已关闭');
    setRowState(row, 'dim', '已关闭', '不巡检、不产笔记；点启动回到上一次有效模式');
  } else if (ep.state === 'starting') {
    setLed(row.led, 'ok', true, '低功耗调度：独立小模型启动加载中');
    setRowState(row, 'warn', '运行中 · 启动加载中…', '独立端点 ' + (ep.port ? ':' + ep.port : '') + ' 正在探 /health，加载完自动接上');
  } else if (ep.state === 'failed') {
    setLed(row.led, 'degraded', true, '低功耗调度：独立小模型启动失败');
    setRowState(row, 'warn', '运行中 · 启动失败', ep.detail || '看独立小模型卡片的 lastError 与日志尾');
  } else if (degraded) {
    setLed(row.led, 'degraded', true, '低功耗调度：机械降级运行中');
    setRowState(row, 'warn', '运行中 · 机械降级', '8080 无模型、独立端点均未启动，只做 Gate 0 门控');
  } else {
    setLed(row.led, 'ok', true, '低功耗调度：运行中');
    const who = ep.state === 'standalone' ? ep.label : ('在线 · ' + (MODE_SHORT[mode] || mode));
    setRowState(row, 'ok', '运行中 · ' + who, '档位 ' + tierLabel(s.tier) + ' · 最近巡检 ' + fmtClock(s.lastTickAt));
  }

  const sig = mode + '|' + ep.state + '|' + (ep.port || 0) + '|' + (degraded ? 1 : 0);
  if (sig === st.rowSig.lowPower) return;
  st.rowSig.lowPower = sig;
  row.act.replaceChildren();

  const receiptKey = 'lowPower';
  const runMode = async (target) => {
    setReceipt(st.receipts[receiptKey], 'busy', '提交中…');
    if (target === 'off' || target === 'subtick') {
      st.wantStandalone = false;
      await stopRunningStandalone(ctx, st);
    }
    const res = await postLowPower(ctx, { mode: target });
    const r = composeReceipt(res);
    setReceipt(st.receipts[receiptKey], r.ok ? 'ok' : 'err', (r.ok ? 'OK · ' : 'ERR · ') + r.msg);
    if (r.ok && target !== 'off') st.lastWorkMode = target;
    if (r.ok) await refresh(ctx, st, true);
  };

  const canModel = s.lmcOnline === true || ep.state === 'standalone';
  if (mode === 'off') {
    const startMode = st.lastWorkMode === 'vrr' && canModel ? 'vrr' : (st.lastWorkMode === 'vrr' ? 'subtick' : (st.lastWorkMode || (canModel ? 'vrr' : 'subtick')));
    row.act.appendChild(btn(ctx.ui, '启动', {
      cls: 'is-primary',
      aria: '启动态势感知（' + (MODE_SHORT[startMode] || startMode) + '）',
      title: '启动免确认，回到上一次有效模式',
      onClick: () => { void runMode(startMode); },
    }));
  } else {
    row.act.appendChild(btn(ctx.ui, '重启', {
      cls: 'is-ghost',
      aria: '重启态势感知（立即巡检一跳）',
      title: '不改变模式，只立即触发一跳巡检',
      onClick: async () => {
        setReceipt(st.receipts[receiptKey], 'busy', '提交中…');
        const res = await postLowPower(ctx, { triggerNow: true });
        const r = composeReceipt(res);
        setReceipt(st.receipts[receiptKey], r.ok ? 'ok' : 'err', (r.ok ? 'OK · 已触发一跳巡检' : 'ERR · ' + r.msg));
        if (r.ok) await refresh(ctx, st, true);
      },
    }));
    row.act.appendChild(btn(ctx.ui, '停止', {
      cls: 'is-danger',
      aria: '停止态势感知',
      title: '停止需二次确认',
      onClick: async () => {
        const okGo = await confirmAction(ctx, st, {
          title: '停止态势感知巡检',
          body: '停止后不再有 Gate 0 门控，也不再产生任何小脑笔记；配置与模型选择保持不变。',
          confirmLabel: '停止巡检',
          danger: true,
        });
        if (okGo) void runMode('off');
      },
    }));
  }

  const menuItems = [
    {
      label: '立即巡检一跳',
      hint: 'triggerNow',
      onPick: async () => {
        setReceipt(st.receipts[receiptKey], 'busy', '提交中…');
        const res = await postLowPower(ctx, { triggerNow: true });
        const r = composeReceipt(res);
        setReceipt(st.receipts[receiptKey], r.ok ? 'ok' : 'err', (r.ok ? 'OK · 已触发一跳巡检' : 'ERR · ' + r.msg));
        if (r.ok) await refresh(ctx, st, true);
      },
    },
    {
      label: '切到 0 模型机械模式',
      hint: 'subtick',
      onPick: () => { void runMode('subtick'); },
    },
    {
      label: '切到 LMC 动态常驻',
      hint: canModel ? (ep.state === 'standalone' ? 'vrr · 独立端点' : 'vrr') : '无可用模型端点',
      disabled: !canModel,
      onPick: () => { void runMode('vrr'); },
    },
    {
      label: '关闭巡检',
      hint: 'off',
      danger: true,
      onPick: async () => {
        const okGo = await confirmAction(ctx, st, {
          title: '关闭态势感知巡检',
          body: '关闭后不再有 Gate 0 门控与任何小脑笔记；需要时再点启动。',
          confirmLabel: '关闭巡检',
          danger: true,
        });
        if (okGo) void runMode('off');
      },
    },
  ];
  row.menuItems = menuItems;
  const wrap = buildMenu(ctx.ui, st, menuItems);
  row.act.appendChild(wrap);
  // disabled 状态在菜单建完后统一打（菜单项节点由 buildMenu 保留在 wrap 内）
  if (!canModel) {
    const items = wrap.querySelectorAll('.lp-menu-item');
    if (items[2]) items[2].setAttribute('aria-disabled', 'true');
  }
}

function renderBridgeRow(ctx, st, s) {
  const row = st.rows.bridge;
  if (!row) return;
  const svc = serviceRow(st, 'bridge');
  const up = svc ? svc.up === true : s.bridgeOnline === true;
  const ports = svc && Array.isArray(svc.ports) ? svc.ports.join('/') : '3100';
  const mode = svc && svc.mode ? svc.mode : 'resident';

  row.readMain.textContent = ports;
  row.readSub.textContent = mode;
  row.tag.textContent = 'QQ 桥';
  row.tag.className = 'lp-badge' + (up ? ' is-live' : '');

  if (!svc) {
    setLed(row.led, up ? 'ok' : 'down', up, 'QQ 桥 3100：' + (up ? '在线' : '离线'));
    setRowState(row, up ? 'ok' : 'dim', up ? '在线' : '离线', '服务清单未返回该行，仅按低功耗快照判断');
  } else {
    setLed(row.led, up ? 'ok' : 'down', up, 'QQ 桥 3100：' + (up ? '在线' : '离线'));
    const lat = Number.isFinite(Number(svc.latencyMs)) && Number(svc.latencyMs) > 0 ? ' · 延迟 ' + Number(svc.latencyMs) + 'ms' : '';
    const pid = svc.pid ? 'pid ' + svc.pid : '无进程';
    setRowState(row, up ? 'ok' : 'dim', up ? '在线（常驻调度）' : '离线', pid + lat + ' · token 族 ' + (svc.tokenFamily || '—'));
  }

  const acts = svc && Array.isArray(svc.actions) ? svc.actions : [];
  const actSig = up + '|' + (svc && svc.pid ? svc.pid : '') + '|' + acts.map((a) => (a && a.id) || '').join(',');
  if (actSig === st.rowSig.bridge) return;
  st.rowSig.bridge = actSig;
  row.act.replaceChildren();

  const runAct = async (act) => {
    if (!svc || !act) return;
    const key = 'bridge';
    const needConfirm = act.confirm2 || act.confirm;
    if (needConfirm) {
      const okGo = await confirmAction(ctx, st, {
        title: text(act.label || act.id, 24) + ' · QQ 桥',
        body: text(act.confirm2 || act.confirm, 300),
        confirmLabel: text(act.label || act.id, 16),
        danger: act.id !== 'start',
      });
      if (!okGo) return;
    }
    setBusy(row.act.__main || null, true);
    setReceipt(st.receipts[key], 'busy', (act.busyLabel || '处理中') + '…');
    const res = await postService(ctx, svc, act);
    if (res.ok !== false) {
      const head = SERVICE_LABEL[act.id] || '操作完成';
      const extra = [];
      if (res.pid) extra.push('pid ' + res.pid);
      if (Number.isFinite(Number(res.latencyMs)) && Number(res.latencyMs) > 0) extra.push(Number(res.latencyMs) + 'ms');
      setReceipt(st.receipts[key], 'ok', 'OK · ' + head + (extra.length ? ' · ' + extra.join(' · ') : ''));
    } else {
      setReceipt(st.receipts[key], 'err', 'ERR · ' + humanize(res));
    }
    await refresh(ctx, st, true);
  };

  const findAct = (id) => acts.find((a) => a && a.id === id) || null;
  const startAct = findAct('start');
  const stopAct = findAct('stop');
  const restartAct = findAct('restart');

  if (up) {
    if (stopAct) {
      const b = btn(ctx.ui, '停止', {
        cls: 'is-danger',
        aria: '停止 QQ 桥 3100',
        title: '停止需二次确认',
        onClick: () => { void runAct(stopAct); },
      });
      setDisabled(b, stopAct.enableWhen === 'service:bridge:up' && !up);
      row.act.__main = b;
      row.act.appendChild(b);
    }
  } else if (startAct) {
    const b = btn(ctx.ui, '启动', {
      cls: 'is-primary',
      aria: '启动 QQ 桥 3100',
      title: '启动免确认',
      onClick: () => { void runAct(startAct); },
    });
    row.act.__main = b;
    row.act.appendChild(b);
  } else {
    const b = btn(ctx.ui, '不可用', { cls: 'is-ghost', aria: '该服务未声明启动动作' });
    setDisabled(b, true);
    row.act.appendChild(b);
  }

  const menuItems = [];
  if (restartAct) {
    menuItems.push({
      label: '重启服务',
      hint: 'restart',
      disabled: restartAct.enableWhen === 'service:bridge:up' && !up,
      onPick: () => { void runAct(restartAct); },
    });
  }
  menuItems.push({
    label: '查看状态',
    hint: '只读',
    onPick: () => {
      const portsText = svc && Array.isArray(svc.ports) ? svc.ports.join('/') : '3100';
      const parts = [
        'up=' + (up ? 'true' : 'false'),
        'ports=' + portsText,
        'mode=' + (svc && svc.mode ? svc.mode : '—'),
        'pid=' + (svc && svc.pid ? svc.pid : '—'),
        'latencyMs=' + (svc && Number.isFinite(Number(svc.latencyMs)) ? svc.latencyMs : '—'),
        'owner=' + (svc && svc.ownerPlugin ? svc.ownerPlugin : '—'),
        'token=' + (svc && svc.tokenFamily ? svc.tokenFamily : '—'),
      ];
      setReceipt(st.receipts.bridge, '', parts.join(' · '));
    },
  });
  if (!menuItems.length) return;
  const wrap = buildMenu(ctx.ui, st, menuItems);
  row.act.appendChild(wrap);
  const items = wrap.querySelectorAll('.lp-menu-item');
  menuItems.forEach((it, i) => {
    if (it.disabled && items[i]) items[i].setAttribute('aria-disabled', 'true');
  });
}

function renderLmcRow(ctx, st, s) {
  const row = st.rows.lmc;
  if (!row) return;
  const svc = serviceRow(st, 'lmc');
  const up = s.lmcOnline === true || (svc && svc.up === true);
  const baseURL = typeof s.baseURL === 'string' && s.baseURL ? s.baseURL : 'http://127.0.0.1:8080/v1';
  const model = typeof s.model === 'string' && s.model ? s.model : 'auto';
  const resolved = typeof s.resolvedModel === 'string' && s.resolvedModel ? s.resolvedModel : (typeof s.activeModel === 'string' ? s.activeModel : '');
  const models = Array.isArray(s.detectedModels) ? s.detectedModels.filter((m) => typeof m === 'string' && m) : [];
  const active = typeof s.activeModel === 'string' && s.activeModel ? s.activeModel : '';

  row.readMain.textContent = baseURL.replace('http://', '');
  row.readSub.textContent = model === 'auto' ? 'auto（开啥用啥）' : model;
  row.tag.textContent = '外部管理';
  row.tag.className = 'lp-badge is-ro';

  setLed(row.led, up ? 'ok' : 'degraded', up, '本机 LMC 8080：' + (up ? '在线' : '离线'));
  if (!up) {
    setRowState(row, 'warn', '离线 · 外部管理', '低功耗已回归 0 模型机械模式（不写死端口，只读）');
  } else {
    setRowState(row, 'ok', '在线 · 外部管理', '活跃模型 ' + (active || '—') + ' · 已探测 ' + models.length + ' 个');
  }
  if (st.rowSig.lmc === up + '|' + model + '|' + resolved) return;
  st.rowSig.lmc = up + '|' + model + '|' + resolved;
  row.act.replaceChildren();
  row.act.appendChild(ctx.ui.el('span', 'lp-badge is-ro', '只读'));
}

/* ---------- 渲染：Bento 双栏 ---------- */

function renderModeCard(ctx, st, s) {
  if (!st.segRow) return;
  const uiActive = modeUiActive(st, s);
  const chips = st.segRow.querySelectorAll('.opt-btn');
  chips.forEach((c) => {
    const on = c.dataset.profile === uiActive;
    c.classList.toggle('is-active', on);
    c.setAttribute('aria-checked', on ? 'true' : 'false');
  });

  const models = Array.isArray(s.detectedModels) ? s.detectedModels.filter((m) => typeof m === 'string' && m) : [];
  const stored = typeof s.model === 'string' && s.model ? s.model : 'auto';
  const resolved = typeof s.resolvedModel === 'string' && s.resolvedModel ? s.resolvedModel : (typeof s.activeModel === 'string' ? s.activeModel : '');

  /* 本机独立小模型 / GGUF 预设（Strict Non-LMC；清单由服务端探测并透传，前端只读分组）。 */
  const localModels = Array.isArray(s.localModels) ? s.localModels.filter((m) => m && typeof m === 'object') : [];
  const standalone = localModels.filter((m) => m.source === 'standalone');
  const ggufPresets = localModels.filter((m) => m.source === 'gguf-preset');
  const localSelected = typeof s.localModel === 'string' && s.localModel ? s.localModel : '';
  const localEntry = localSelected ? localModels.find((m) => m.id === localSelected) || null : null;
  const localSig = localModels.map((m) => [m.id, m.source, m.available === true ? 1 : 0, Number(m.needMiB) || 0, m.label || ''].join(':')).join('|');

  const sel = st.modelSelect;
  const modelSig = (s.lmcOnline === true ? '1' : '0') + '|' + stored + '|' + models.join(',') + '|' + localSelected + '|' + localSig;
  if (sel) {
    if (st.modelSig !== modelSig) {
      // 模型清单变化：按 LMC / 独立小模型 / GGUF 预设三组重建选项（auto 恒在 LMC 组首位）。
      st.modelSig = modelSig;
      sel.replaceChildren();
      const mkOption = (value, label, title) => {
        const o = ctx.ui.el('option', null, label);
        o.value = value;
        if (title) o.title = title;
        return o;
      };

      const gLmc = ctx.ui.el('optgroup');
      gLmc.setAttribute('label', 'LMC（:8080）');
      gLmc.appendChild(mkOption('auto', 'auto（开啥用啥）'));
      models.forEach((m) => gLmc.appendChild(mkOption(m, m)));
      sel.appendChild(gLmc);

      const gStandalone = ctx.ui.el('optgroup');
      gStandalone.setAttribute('label', '独立本地小模型（不进 LMC）');
      standalone.forEach((m) => {
        const label = typeof m.label === 'string' && m.label ? m.label : text(m.id, 40);
        const labelText = m.available === false ? label + ' · 离线' : label;
        gStandalone.appendChild(mkOption('local:' + m.id, labelText, '本机回环端点，不进 LMC'));
      });
      sel.appendChild(gStandalone);

      const gGguf = ctx.ui.el('optgroup');
      gGguf.setAttribute('label', 'GGUF 预设（本机直跑）');
      ggufPresets.forEach((m) => {
        const label = typeof m.label === 'string' && m.label ? m.label : text(m.id, 40);
        const needMiB = Number(m.needMiB);
        const tail = Number.isFinite(needMiB) && needMiB > 0 ? ' · ' + needMiB + ' MiB' : '';
        gGguf.appendChild(mkOption('local:' + m.id, label + tail));
      });
      sel.appendChild(gGguf);
    }
    if (document.activeElement !== sel) {
      if (localEntry) sel.value = 'local:' + localSelected;
      else if (stored === 'auto' || models.indexOf(stored) >= 0) sel.value = stored;
      else sel.value = 'auto';
    }
    // LMC 离线但仍有独立小模型 / GGUF 预设时，下拉框必须保持可选（Strict Non-LMC 路径不依赖 8080）。
    sel.disabled = models.length === 0 && standalone.length === 0 && ggufPresets.length === 0;
  }

  /* W51：主控区小模型下拉（数据源 standaloneSpecs + standaloneManaged，value=standalone:<port>）。 */
  if (st.saSel) {
    const snapSa = standaloneSnapshot(s);
    const saSig = (snapSa.android ? 'a' : 'p') + '|' + snapSa.models.map((m) => [m.port, m.modelId, m.status, m.label, m.present].join(':')).join('|');
    if (st.saSig2 !== saSig) {
      st.saSig2 = saSig;
      const keep = st.saSel.value;
      st.saSel.replaceChildren();
      snapSa.models.forEach((m) => {
        const tail = m.status === 'stopping' ? '停止待确认' : m.status === 'running' ? '运行中' : (m.status === 'starting' ? '启动中' : (m.status === 'failed' ? '启动失败' : '已停止'));
        const o = ctx.ui.el('option', null, m.label + ' · :' + m.port + ' · ' + tail);
        o.value = m.id;
        o.dataset.modelId = m.modelId || '';
        o.title = m.modelId ? 'modelId=' + m.modelId : '缺少 modelId';
        st.saSel.appendChild(o);
      });
      if (keep) st.saSel.value = keep;
      const selLocal = typeof s.localModel === 'string' ? s.localModel : '';
      if (/^standalone:[0-9]+$/.test(selLocal)) st.saSel.value = selLocal;
    }
    st.saSel.disabled = snapSa.android || snapSa.models.length === 0;
    if (st.saMeta) {
      st.saMeta.textContent = snapSa.android ? '当前宿主为 Android：重模型不能手机直跑'
        : (snapSa.models.length ? '' : '未返回小模型清单');
      st.saMeta.classList.toggle('is-warn', snapSa.android === true);
    }
    if (st.saGoB) {
      const snapGo = standaloneSnapshot(s);
      const picked = st.saSel && st.saSel.value ? st.saSel.value : '';
      const cur = snapGo.models.find((x) => x.id === picked) || snapGo.models[0] || null;
      const running = !!cur && cur.status === 'running';
      const goLabel = running ? '立即接管' : '启动并切入';
      if (st.saGoB.textContent !== goLabel) st.saGoB.textContent = goLabel;
      st.saGoB.setAttribute('aria-label', goLabel + '所选小模型');
      st.saGoB.setAttribute('title', running
        ? '所选小模型已在运行：直接切到小模型模式接管'
        : '启动所选小模型并切入小模型模式');
    }
    if (st.saLine) st.saLine.style.display = uiActive === 'standalone' ? '' : 'none';
    if (st.saOptLine) st.saOptLine.style.display = uiActive === 'standalone' ? '' : 'none';
  }

  let valueText;
  if (localEntry) {
    const label = typeof localEntry.label === 'string' && localEntry.label ? localEntry.label : localSelected;
    valueText = label + '（不进 LMC）';
  } else {
    valueText = stored === 'auto'
      ? 'auto → ' + (resolved || '未探测到已加载模型')
      : stored + (resolved && resolved !== stored ? '（实测 ' + resolved + '）' : '');
  }
  const ep = endpointView(s);
  st.modelValueText.textContent = valueText;
  st.modelMeta.textContent = models.length
    ? '已探测 ' + models.length + ' 个 LMC 模型 · 活跃 ' + (typeof s.activeModel === 'string' && s.activeModel ? s.activeModel : '—')
    : (standalone.length > 0
      ? 'LMC 8080 未探测到模型 · 独立端点 ' + standalone.length + ' 个可用（在跑 ' + standalone.filter((m) => m.available === true).length + ' 个）'
      : '未探测到本地模型（8080 未起或 /v1/models 未暴露）');
  st.modelFallback.textContent = s.mechanicalFallback === true && ep.state === 'offline'
    ? '机械回退生效：Gate 0 放行也不调模型'
    : 'Gate 0 放行时调用 ' + ep.label;
  st.modelFallback.classList.toggle('is-warn', s.mechanicalFallback === true);

  /* Best-Fit 选卡副行：服务端按候选模型最大 needMiB 推荐一张卡；缺字段回落 —，不报错。 */
  const gpu = s.gpuSelection && typeof s.gpuSelection === 'object' ? s.gpuSelection : null;
  if (st.modelGpu) {
    if (!gpu) {
      st.modelGpu.textContent = '—';
      st.modelGpu.title = '';
    } else if (gpu.pickedName) {
      const pickedIndex = typeof gpu.pickedIndex === 'string' && gpu.pickedIndex ? gpu.pickedIndex : '—';
      const freeMiB = Number(gpu.freeMiB);
      const freeText = Number.isFinite(freeMiB) ? String(freeMiB) : '—';
      st.modelGpu.textContent = '推荐填高负载卡 GPU ' + pickedIndex + ' · free=' + freeText + ' MiB';
      const noteParts = [String(gpu.pickedName || '')];
      if (typeof gpu.note === 'string' && gpu.note) noteParts.push(gpu.note);
      st.modelGpu.title = noteParts.filter(Boolean).join(' · ');
    } else {
      const needMiB = Number(gpu.needMiB);
      const needText = Number.isFinite(needMiB) && needMiB > 0 ? String(needMiB) : '—';
      st.modelGpu.textContent = '未探测到可用显卡 · 需 ' + needText + ' MiB';
      st.modelGpu.title = typeof gpu.note === 'string' && gpu.note ? gpu.note : '';
    }
  }
}

function renderStatCard(st, s) {
  if (!st.statCards) return;
  const stats = s.stats && typeof s.stats === 'object' ? s.stats : {};
  const values = [
    [String(Number(stats.ticks) || 0), 'Sub-Tick 累计'],
    [String(Number(stats.gateSkipped) || 0), 'Gate 0 拦截省流'],
    [String(Number(stats.llmCalls) || 0), 'LMC 实际调用'],
    [String(Number(stats.softWakes) || 0), '软唤醒次数'],
  ];
  values.forEach(([v, label], i) => {
    const card = st.statCards[i];
    if (!card) return;
    const num = card.querySelector('.kpi-num');
    if (num && num.textContent !== v) num.textContent = v;
    const lbl = card.querySelector('.kpi-label');
    if (lbl && lbl.textContent !== label) lbl.textContent = label;
  });
  st.savingLine.textContent = '省流率 ' + savingRate(stats)
    + '（拦截 ' + (Number(stats.gateSkipped) || 0) + ' / 总 ' + (Number(stats.ticks) || 0) + '）'
    + ' · 心跳承接 ' + (Number(stats.heartbeats) || 0) + ' 次';
  st.clockLine.textContent = '最近巡检 ' + fmtClock(s.lastTickAt) + ' · 最近模型调用 ' + fmtClock(s.lastLlmAt);
  const errText = typeof s.lastError === 'string' && s.lastError ? '最近错误 ' + text(s.lastError, 120) : '错误计数 ' + (Number(stats.errors) || 0);
  st.errorLine.textContent = errText;
}

/* ---------- 渲染：2×2 参数栅格 ---------- */

function renderParams(st, s) {
  if (!st.paramInputs) return;
  const cfg = s.config && typeof s.config === 'object' ? s.config : {};
  const off = s.mode === 'off';
  NUM_FIELDS.forEach(([key]) => {
    const inp = st.paramInputs[key];
    if (!inp) return;
    const v = Number(cfg[key]);
    if (Number.isFinite(v) && v > 0 && document.activeElement !== inp) inp.value = String(Math.round(v));
    const read = st.paramReads[key];
    if (read) {
      const now = Number(inp.value);
      read.textContent = '现值 ' + (Number.isFinite(now) && now > 0 ? fmtInterval(now) : '—') + (off ? ' · 当前关闭' : '');
    }
  });
}

/* ---------- 渲染：三行时间线笔记 ---------- */

function noteMatches(n, filter) {
  if (filter === 'all') return true;
  const scope = text(n && n.scope, 40);
  if (filter === 'owner') return scope === 'owner_private';
  if (filter === 'group') return scope.indexOf('group:') === 0;
  return true;
}

function renderNotes(ctx, st) {
  if (!st.noteBox) return;
  const all = Array.isArray(st.notes) ? st.notes : [];
  const list = all.filter((n) => noteMatches(n, st.noteFilter)).slice(0, NOTE_LIMIT);
  st.noteBox.replaceChildren();
  if (st.noteFilterChips) {
    st.noteFilterChips.forEach((c) => {
      const on = c.dataset.filter === st.noteFilter;
      c.classList.toggle('is-active', on);
      c.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  if (list.length === 0) {
    const hint = all.length === 0
      ? '还没有被动感知笔记：机械模式不调用模型；LMC 在线且 Gate 0 放行、或心跳节律到点后，才会留下时间与节奏体感。'
      : '当前过滤条件下没有笔记，切到「全部」看看。';
    st.noteBox.appendChild(ctx.ui.el('div', 'lp-empty', hint));
    return;
  }
  list.forEach((n) => {
    const item = ctx.ui.el('div', 'lp-note');
    const isLlm = text(n.tier, 20) !== 'subtick';
    if (isLlm) item.classList.add('is-llm');
    const head = ctx.ui.el('div', 'lp-note-h');
    head.appendChild(ctx.ui.el('span', 'lp-note-t', fmtClock(n.at)));
    head.appendChild(ctx.ui.el('span', 'lp-badge', scopeLabel(n.scope)));
    head.appendChild(ctx.ui.el('span', 'lp-badge', tierLabel(n.tier)));
    if (!isLlm) head.appendChild(ctx.ui.el('span', 'lp-badge is-ro', 'Gate 0'));
    item.appendChild(head);
    const rows = ctx.ui.el('div', 'lp-note-rows');
    [
      ['看到了什么', text(n.saw, 200) || '—', false],
      ['节奏直觉', text(n.feeling, 200) || '—', false],
      ['记一笔', text(n.note, 200) || '—', true],
    ].forEach(([k, v, own]) => {
      rows.appendChild(ctx.ui.el('span', 'lp-note-k', k));
      rows.appendChild(ctx.ui.el('span', 'lp-note-v' + (own ? ' is-own' : ''), v));
    });
    item.appendChild(rows);
    st.noteBox.appendChild(item);
  });
}

/* ---------- 渲染入口与轮询 ---------- */

/* 进程状态显示 */
function stateLabel(status) {
  if (status === 'stopping') return '停止待确认';
  if (status === 'running') return '运行中';
  if (status === 'starting') return '启动加载中';
  if (status === 'failed') return '启动失败';
  return '未启动';
}

function applyStatus(ctx, st, s) {
  st.status = s;
  st.notes = Array.isArray(s.notes) ? s.notes.slice(0, NOTE_LIMIT) : [];
  renderHero(st, s);
  renderAwareness(ctx, st, s);
  renderW231Sections(ctx, st, s);
  renderLowPowerRow(ctx, st, s);
  renderBridgeRow(ctx, st, s);
  renderLmcRow(ctx, st, s);
  renderModeCard(ctx, st, s);
  if (st.saCtx) applySaOptions(st, s);
  renderStatCard(st, s);
  renderParams(st, s);
  const noteSig = JSON.stringify(st.notes.map((n) => [
    text(n && n.at, 20), text(n && n.scope, 20), text(n && n.saw, 60),
    text(n && n.feeling, 40), text(n && n.note, 60), text(n && n.tier, 12),
  ]));
  if (noteSig !== st.noteSig) {
    st.noteSig = noteSig;
    renderNotes(ctx, st);
  }
}

async function refresh(ctx, st, force) {
  const got = await fetchState(ctx);
  if (!st.root || !st.root.isConnected) {
    stopPolling(st);
    return;
  }
  if (got.services && got.services !== st.services) {
    st.services = got.services;
    st.svcSig = servicesSignature(got.services);
  }
  if (!got.lowPower) {
    if (!st.status) setReceipt(st.receipts.lowPower, 'err', 'ERR · GET /api/low-power 取不到数据，稍后自动重试');
    return;
  }
  if (typeof st.refreshPolicy === 'function') void st.refreshPolicy();
  const sig = signatureOf(got.lowPower) + '#' + st.svcSig;
  if (!force && sig === st.lastSig) return;
  st.lastSig = sig;
  applyStatus(ctx, st, got.lowPower);
}

/* 轮询统一交给 createPollGuard：后台标签页零请求、上一轮未回不重叠、root 脱离文档自停、
   切回前台且间隔够则补刷一次——本层不再自管定时器，也不自己判 document.hidden。 */
function startPolling(ctx, st) {
  if (st.poller) return;
  st.poller = createPollGuard({
    root: st.root,
    intervalMs: POLL_MS,
    task: () => refresh(ctx, st, false),
    onError: (err) => { noteDegrade(st, 'poll', err); },
  });
  st.poller.start();
}

function stopPolling(st) {
  if (st.poller) {
    st.poller.stop();
    st.poller = null;
  }
}

/* ---------- 页面入口 ---------- */

export default {
  stage: 'P4',

  /* 纯逻辑钩子：供单测取用，生产路径不依赖。 */
  __pure: {
    modeLabel, tierLabel, fmtInterval, fmtClock, scopeLabel, humanize, composeReceipt, signatureOf,
    endpointView, standaloneSnapshot, stateLabel, modeUiActive, readAwareness,
  },

  async render(ctx) {
    ensureLpStyle();
    const ui = ctx.ui;
    const root = ui.el('div', 'blocks lp-page');
    const st = {
      root,
      lastSig: '',
      /* W188-A：感知区签名（空 = 待重绘）。 */
      awSig: '',
      svcSig: '',
      status: null,
      wantStandalone: false,
      services: null,
      notes: [],
      noteFilter: 'all',
      lastWorkMode: 'subtick',
      timer: null,
      modal: null,
      openedMenu: null,
      menuWraps: [],
      rows: {},
      receipts: {},
      rowSig: { lowPower: '', bridge: '', lmc: '' },
      modelSig: '',
      noteSig: '',
      statCards: [],
    };
    root.__lowPowerState = st;
    /* W188-A：页内任何点击（切挡、动作按钮、开菜单）都算「用户刚交互」——作废签名，
       让下一轮 renderAwareness 不因签名相同而吃掉这次状态变化。 */
    root.addEventListener('click', () => {
      st.awSig = '';
      st.lastSig = '';
    }, true);

    /* ---- 头图：Hero 状态带 ---- */
    const hero = ui.el('div', 'lp-hero');
    const heroMain = ui.el('div', 'lp-hero-main');
    st.heroMode = ui.el('div', 'lp-mode', '读取中…');
    heroMain.appendChild(st.heroMode);
    const heroSub = ui.el('div', 'lp-hero-sub');
    st.heroSubTier = ui.el('em', null, '—');
    st.heroSubCycle = ui.el('em', null, '—');
    st.heroSubBeat = ui.el('em', null, '—');
    st.heroSubModel = ui.el('em', null, '—');
    heroSub.appendChild(ui.el('span', null, '档位'));
    heroSub.appendChild(st.heroSubTier);
    heroSub.appendChild(ui.el('span', null, '· 刷新周期'));
    heroSub.appendChild(st.heroSubCycle);
    heroSub.appendChild(ui.el('span', null, '· 心跳节奏'));
    heroSub.appendChild(st.heroSubBeat);
    heroSub.appendChild(ui.el('span', null, '· 模型'));
    heroSub.appendChild(st.heroSubModel);
    heroMain.appendChild(heroSub);
    hero.appendChild(heroMain);

    const leds = ui.el('div', 'lp-hero-leds');
    const mkMini = (key) => {
      const box = ui.el('div', 'lp-mini');
      const led = ui.el('span', 'led');
      const t = ui.el('span', null, key);
      const v = ui.el('span', 'lp-mini-v', '—');
      box.appendChild(led);
      box.appendChild(t);
      box.appendChild(v);
      return { box, led, t, v };
    };
    const mSched = mkMini('调度');
    const mBridge = mkMini('QQ 桥 3100');
    const mLmc = mkMini('LMC 8080');
    const mEndpoint = mkMini('接管端点');
    st.ledSched = mSched.led;
    st.ledSchedV = mSched.v;
    st.ledBridge = mBridge.led;
    st.ledBridgeV = mBridge.v;
    st.ledLmc = mLmc.led;
    st.ledLmcT = mLmc.t;
    st.ledLmcV = mLmc.v;
    st.ledEndpoint = mEndpoint.led;
    st.ledEndpointV = mEndpoint.v;
    leds.appendChild(mSched.box);
    leds.appendChild(mBridge.box);
    leds.appendChild(mLmc.box);
    leds.appendChild(mEndpoint.box);
    hero.appendChild(leds);

    st.heroWarn = ui.el('div', 'lp-warnline is-empty', '');
    hero.appendChild(st.heroWarn);
    st.hero = hero;
    root.appendChild(hero);

    /* ---- W231-D：三个实况区块（只在 render 建一次；轮询只换 body 内容） ---- */
    const runtimeBlock = makeBlock(ui, '独立小模型运行时实况（对等 LMC 仪表阵列）', {
      sub: 'GET /api/low-power → runtime · VRAM / Context / KV / 槽位 / tok·s；后端未提供时显示 —',
    });
    st.runtimeBox = ui.el('div', 'lp-w231-runtime-wrap');
    runtimeBlock.body.appendChild(st.runtimeBox);
    root.appendChild(runtimeBlock.block);

    const pipelineBlock = makeBlock(ui, '四段式态势感知闭环 & 动态心率条', {
      sub: '动态心率（5s 脉冲 ↔ 20s 稳态）· 自动调度 · 前置判断 · 思考与唤醒',
    });
    st.pipelineBox = ui.el('div', 'lp-w231-pipeline-wrap');
    pipelineBlock.body.appendChild(st.pipelineBox);
    root.appendChild(pipelineBlock.block);

    const sparksBlock = makeBlock(ui, '小脑最近思考流（Recent Sparks）', {
      sub: '最近 5 条小脑判断：时间 · 分支 · 置信度 · 主题 · 摘要',
    });
    st.sparksBox = ui.el('div', 'lp-w231-spark-list');
    sparksBlock.body.appendChild(st.sparksBox);
    root.appendChild(sparksBlock.block);

    /* ---- 区块：态势感知总览 ---- */
    const awBlock = makeBlock(ui, '态势感知总览', {
      sub: '三挡位自动切挡 · 感知遥测 · 跨房脱敏态势流（数据源 GET /api/low-power → awareness）',
    });
    const awBody = awBlock.body;
    root.appendChild(awBlock.block);

    const gearOverview = ui.el('div', 'gear-overview');
    const gearMain = ui.el('div', 'gear-overview-main');
    st.gearBadge = ui.el('span', 'gear-badge gear-badge-ambient', '旁观轻感知');
    st.gearReason = ui.el('div', 'gear-reason', '读取中…');
    st.gearSince = ui.el('div', 'gear-since', '活跃时间 —');
    st.gearSourceTag = ui.el('span', 'gear-source-tag', '');
    st.gearSourceTag.style.display = 'none';
    gearMain.appendChild(st.gearBadge);
    gearMain.appendChild(st.gearReason);
    gearMain.appendChild(st.gearSince);
    gearOverview.appendChild(gearMain);
    gearOverview.appendChild(st.gearSourceTag);
    awBody.appendChild(gearOverview);

    st.gearLockWarn = ui.el('div', 'gear-lock-warn');
    st.gearLockWarn.appendChild(ui.el('span', null, '手动锁挡中：挡位不会随环境自动切换'));
    st.gearLockHost = ui.el('div', 'gear-lock-actions');
    st.gearLockWarn.appendChild(st.gearLockHost);
    st.gearLockWarn.style.display = 'none';
    awBody.appendChild(st.gearLockWarn);

    st.tele = {};
    const addTeleCards = (host, defs) => {
      defs.forEach(([key, label]) => {
        const card = ui.el('div', 'lp-telemetry-card');
        const k = ui.el('div', 'lp-telemetry-k', label);
        card.appendChild(k);
        const v = ui.el('div', 'lp-telemetry-v', '—');
        const sub = ui.el('div', 'lp-telemetry-sub', '');
        card.appendChild(v);
        card.appendChild(sub);
        host.appendChild(card);
        /* W232-B：k 节点也存下来，独立端点在跑时标题要从「LMC 8080」切成「独立端点 :<port>」。 */
        st.tele[key] = { k, v, sub };
      });
    };
    const tele = ui.el('div', 'lp-telemetry-grid');
    addTeleCards(tele, [
      ['memory', '工作记忆写入'],
      ['forwards', '预展开转发'],
      ['images', '预落盘图片'],
      ['lmc', 'LMC 8080'],
    ]);
    awBody.appendChild(tele);

    /* W179 · 只读遥测增量（Wave 1）：独立一行五卡，缺省即 0 / closed，:3220 未升级也照常渲染。 */
    const teleW179 = ui.el('div', 'lp-telemetry-grid lp-telemetry-grid-w179');
    addTeleCards(teleW179, [
      ['thoughts', '待处理思考'],
      ['spontaneous', '今日自发'],
      ['dropped', '分诊丢弃'],
      ['rotations', '会话轮转'],
      ['circuit', '分诊熔断'],
    ]);
    awBody.appendChild(teleW179);

    st.gearDegraded = ui.el('div', 'gear-degraded', '');
    st.gearDegraded.style.display = 'none';
    awBody.appendChild(st.gearDegraded);

    const flow = ui.el('div', 'lp-awareness-flow');
    st.gearFlowList = ui.el('div', 'lp-aw-list');
    st.gearFlowEmpty = ui.el('div', 'lp-aw-empty', '暂无跨房态势（旧快照或感知未启用）');
    flow.appendChild(st.gearFlowList);
    flow.appendChild(st.gearFlowEmpty);
    awBody.appendChild(flow);

    st.gearActionHost = ui.el('div', 'gear-actions');
    awBody.appendChild(st.gearActionHost);
    awBody.appendChild(ui.el('div', 'gear-actions-note', '三挡位切换绑定插件清单 manifest.actions，走一次性 x-tars-token；手动锁挡时可在上方警示条一键恢复自动切挡'));

    /* ---- 区块 1：通用启停与依赖控制 ---- */
    const svcBlock = makeBlock(ui, '通用启停与依赖控制', {
      sub: '态势感知调度 / QQ 桥 3100 / 本机 LMC 8080 · 启动免确认，停止与重启需二次确认 · 行内动作与 token 族全量跟随 GET /api/system/services',
    });
    const svcBody = svcBlock.body;
    const head = ui.el('div', 'lp-svc-head');
    ['服务', '端口 / 模式', '状态', '操作'].forEach((t) => head.appendChild(ui.el('span', null, t)));
    svcBody.appendChild(head);

    const rowLow = buildRow(ui, '态势感知调度', '待读取');
    const rowBridge = buildRow(ui, 'QQ 桥', 'QQ 桥');
    const rowLmc = buildRow(ui, '本机 LMC', '外部');
    st.rows.lowPower = rowLow;
    st.rows.bridge = rowBridge;
    st.rows.lmc = rowLmc;
    [rowLow, rowBridge, rowLmc].forEach((r) => svcBody.appendChild(r.node));
    st.receipts.lowPower = rowLow.receipt;
    st.receipts.bridge = rowBridge.receipt;
    st.receipts.lmc = rowLmc.receipt;
    root.appendChild(svcBlock.block);

    /* ---- 区块 2：Bento 双栏 ---- */
    const bento = makeBlock(ui, '模式与节流观察', {
      sub: 'Bento 双栏 · 左：四档模式 / 模型选择；右：省流统计',
      grid: 2,
    });
    const left = ui.el('div', 'lp-card');
    const leftHead = ui.el('div', 'lp-card-t');
    leftHead.appendChild(ui.el('span', null, '四档模式 / 模型选择'));
    left.appendChild(leftHead);

    st.segRow = ui.el('div', 'lp-seg');

    const goLowPower = async (body) => {
      setReceipt(st.receipts.model, 'busy', '提交中…');
      const res = await postLowPower(ctx, body);
      const r = composeReceipt(res);
      setReceipt(st.receipts.model, r.ok ? 'ok' : 'err', (r.ok ? 'OK · ' : 'ERR · ') + r.msg);
      if (r.ok && body.mode && body.mode !== 'off') st.lastWorkMode = body.mode;
      if (r.ok) await refresh(ctx, st, true);
      return r.ok;
    };

    /* 小模型模式：选中项已运行 → 直接切 VRR 接管，不重新 spawn；
       未运行 → 一键拉起并接管（activate:true）；starting 不重复提交；failed 透出原因并允许重试。 */
    const runSa = async () => {
      st.wantStandalone = true;
      renderModeCard(ctx, st, st.status || {});
      const snapNow = standaloneSnapshot(st.status || {});
      // 下拉当前值为空 / 已失效时兜底选中第一款，避免配置态卡死在「未探测到定义」。
      if (!st.saSel.value && snapNow.models.length > 0) st.saSel.value = snapNow.models[0].id;
      const m = snapNow.models.find((x) => x.id === st.saSel.value) || snapNow.models[0] || null;
      if (!m) { setReceipt(st.receipts.model, 'err', 'ERR · 未探测到小模型定义，请刷新页面重试'); return; }
      if (st.saMeta) st.saMeta.textContent = m.params || '';
      if (snapNow.android) { setReceipt(st.receipts.model, 'err', 'ERR · 当前宿主为 Android，重模型不能手机直跑'); return; }
      if (m.status === 'stopping') {
        setReceipt(st.receipts.model, 'busy', '等待上次进程退出，请稍后查询状态');
        return;
      }
      if (m.status === 'starting') {
        setReceipt(st.receipts.model, 'busy', '启动加载中：' + m.label + ' 正在拉起并探活，加载完成前请勿重复提交');
        return;
      }
      if (m.status === 'failed') {
        const why = m.lastError || m.specError || '未返回 lastError';
        const tail = m.logLine ? ' · 日志尾：' + m.logLine : '';
        setReceipt(st.receipts.model, 'err', 'ERR · ' + m.label + ' 上次启动失败：' + why + tail + '；可重新选择后重试');
      }
      setReceipt(st.receipts.model, 'busy', m.status === 'running' ? '切到小模型模式（VRR 接管）…' : '启动 ' + m.label + ' 并接管…');
      let res;
      if (m.status === 'running') {
        res = await postLowPower(ctx, { mode: 'vrr', localModel: m.id, model: 'auto' });
      } else {
        // 逐阶段反馈：取一次性令牌 → 提交启动请求（拉起 llama-server）→ 等待健康检查 → 切入。
        setReceipt(st.receipts.model, 'busy', '已取一次性令牌，正在提交启动请求…');
        const saOpts = readSaOptions(st);
        if (!saOpts.ok) {
          setReceipt(st.receipts.model, 'err', 'ERR · ' + saOpts.error);
          return;
        }
        res = await postStandalone(ctx, {
          action: 'start', modelId: m.modelId, port: m.port, activate: true, ...saOpts.start,
        });
        setReceipt(st.receipts.model, 'busy', '启动请求已提交，等待 llama-server 健康检查…');
      }
      const r = composeReceipt(res);
      if (r.ok) {
        const note = res && res.activation && typeof res.activation.note === 'string' && res.activation.note ? ' · ' + res.activation.note : '';
        setReceipt(st.receipts.model, 'ok', 'OK · ' + m.label + ' 已切入小模型模式' + note);
        st.lastWorkMode = 'vrr';
        await refresh(ctx, st, true);
      } else {
        const detail = saErrorText(res);
        setReceipt(st.receipts.model, 'err', 'ERR · ' + m.label + ' 失败：' + r.msg + (detail ? ' · ' + detail : ''));
      }
    };

    const segDefs = [
      ['mechanical', '机械模式', '0 模型 · 只做 Gate 0 门控'],
      ['standalone', '小模型模式', '选独立小模型 · 未运行则一键启动并接管'],
      ['lmc', 'LMC 动态', 'Gate 0 放行才调本机 LMC'],
      ['off', '关闭', '不巡检 · 不产笔记'],
    ];
    segDefs.forEach(([profileKey, label, hint]) => {
      const b = btn(ui, label, {
        cls: 'is-ghost',
        aria: '切到 ' + label + '（' + hint + '）',
        title: hint,
        onClick: async () => {
          if (profileKey === 'off') {
            const okGo = await confirmAction(ctx, st, {
              title: '关闭态势感知巡检',
              body: '关闭后不再有 Gate 0 门控与任何小脑笔记；需要时再点启动。',
              confirmLabel: '关闭巡检',
              danger: true,
            });
            if (!okGo) return;
            st.wantStandalone = false;
            renderModeCard(ctx, st, st.status || {});
            await stopRunningStandalone(ctx, st);
            await goLowPower({ mode: 'off' });
            return;
          }
          if (profileKey === 'mechanical') {
            st.wantStandalone = false;
            renderModeCard(ctx, st, st.status || {});
            await stopRunningStandalone(ctx, st);
            await goLowPower({ mode: 'subtick' });
            return;
          }
          if (profileKey === 'lmc') {
            st.wantStandalone = false;
            renderModeCard(ctx, st, st.status || {});
            const now = st.status && typeof st.status === 'object' ? st.status : {};
            if (now.lmcOnline !== true) {
              setReceipt(st.receipts.model, 'err', 'ERR · LMC :8080 未在线：先起 LMC，或改用「小模型模式」');
              return;
            }
            /* W71：切回 LMC 时先停掉本页托管的独立小模型，再把模型复位 auto（LMC :8080），
               避免配置残留在离线 :8084。统一走 stopRunningStandalone，不在此重复循环。 */
            await stopRunningStandalone(ctx, st);
            await goLowPower({ mode: 'vrr', localModel: '', model: 'auto' });
            return;
          }
          st.wantStandalone = true;
          renderModeCard(ctx, st, st.status || {});
          st.saLine.style.display = '';
          st.saSel.focus();
          const snapBtn = standaloneSnapshot(st.status || {});
          const current = snapBtn.models.find((x) => x.id === st.saSel.value) || snapBtn.models[0] || null;
          // 已在运行的款：直接切 VRR 接管，不重新 spawn；否则先落配置态，等用户在下拉里选完再一键启动。
          if (current && current.status === 'running') {
            await runSa();
          } else {
            setReceipt(st.receipts.model, 'busy', '小模型配置已展开：在下拉里选择一款，选中后一键启动并接管；当前未检测到正在运行的独立小模型。');
          }
        },
      });
      b.dataset.profile = profileKey;
      st.segRow.appendChild(b);
    });
    left.appendChild(st.segRow);

    /* W51：主控区小模型下拉（standaloneSpecs + standaloneManaged 合流；value=standalone:<port>）。 */
    st.saLine = ui.el('div', 'lp-model');
    st.saLine.appendChild(ui.el('span', 'info-label', '小模型'));
    st.saSel = ui.el('select', 'lp-select');
    st.saSel.setAttribute('aria-label', '选择独立小模型：运行中直接切入，未运行则一键启动并接管');
    st.saLine.appendChild(st.saSel);
    st.saGoB = btn(ui, '启动并切入', {
      aria: '启动并切入所选小模型',
      title: '启动所选小模型并切入小模型模式',
      onClick: () => { void runSa(); },
    });
    st.saLine.appendChild(st.saGoB);
    st.saMeta = ui.el('span', 'lp-meta is-dim', '');
    st.saLine.appendChild(st.saMeta);
    st.saLine.style.display = 'none';
    left.appendChild(st.saLine);
    st.saSel.addEventListener('change', () => { void runSa(); });

    /* W74：独立小模型卸载参数（96K 默认 / KV 内存 / 层数 / 显存上限）。
       与上方同一份状态；保存走 /api/low-power 落 config.json，启动时再显式覆盖到 /standalone。 */
    st.saOptLine = ui.el('div', 'lp-model');
    st.saOptLine.appendChild(ui.el('span', 'info-label', '上下文'));
    st.saCtx = ui.el('input', 'lp-num');
    st.saCtx.type = 'number';
    st.saCtx.min = '512';
    st.saCtx.max = '131072';
    st.saCtx.step = '1024';
    st.saCtx.value = String(SA_DEFAULT_CTX);
    st.saCtx.setAttribute('aria-label', '独立小模型上下文窗口（512~131072，默认 98304=96K）');
    st.saCtx.setAttribute('list', 'lp-sa-ctx-list');
    const ctxList = ui.el('datalist');
    ctxList.id = 'lp-sa-ctx-list';
    SA_CTX_CHOICES.forEach((n) => {
      const opt = ui.el('option');
      opt.value = String(n);
      opt.label = String(Math.round(n / 1024)) + 'K';
      ctxList.appendChild(opt);
    });
    st.saOptLine.appendChild(st.saCtx);
    st.saOptLine.appendChild(ctxList);

    const kvLabel = ui.el('label', 'lp-meta lp-kv-label');
    st.saNoKv = ui.el('input', 'lp-kv-check');
    st.saNoKv.type = 'checkbox';
    st.saNoKv.setAttribute('aria-label', 'KV 卸载到内存（--no-kv-offload）');
    kvLabel.appendChild(st.saNoKv);
    kvLabel.appendChild(ui.el('span', null, 'KV 卸载到内存'));
    st.saOptLine.appendChild(kvLabel);

    st.saNgl = ui.el('input', 'lp-num');
    st.saNgl.type = 'number';
    st.saNgl.min = '0';
    st.saNgl.max = '999';
    st.saNgl.placeholder = '999';
    st.saNgl.title = '层数卸载（--n-gpu-layers），留空=999 全量';
    st.saNgl.setAttribute('aria-label', '层数卸载 0~999，留空=999 全量');
    st.saOptLine.appendChild(st.saNgl);

    st.saVram = ui.el('input', 'lp-num');
    st.saVram.type = 'number';
    st.saVram.min = '0';
    st.saVram.max = '262144';
    st.saVram.placeholder = '0';
    st.saVram.title = '显存上限 MiB，0/留空=不限';
    st.saVram.setAttribute('aria-label', '显存上限 MiB，0 或留空=不限');
    st.saOptLine.appendChild(st.saVram);

    const saveSaOpts = btn(ui, '保存卸载参数', {
      cls: 'is-ghost',
      aria: '保存独立小模型上下文与显存卸载参数',
      title: '落盘到 config.json 的 socialV2.lowPower；启动时再带入 /api/low-power/standalone',
      onClick: async () => {
        const v = readSaOptions(st);
        if (!v.ok) {
          setReceipt(st.receipts.saOpts, 'err', 'ERR · ' + v.error);
          return;
        }
        setBusy(saveSaOpts, true);
        setReceipt(st.receipts.saOpts, 'busy', '提交中…');
        const res = await postLowPower(ctx, v.patch);
        setBusy(saveSaOpts, false);
        const r = composeReceipt(res);
        setReceipt(st.receipts.saOpts, r.ok ? 'ok' : 'err', (r.ok ? 'OK · ' : 'ERR · ') + '卸载参数 ' + (r.ok ? '已保存' : r.msg));
        if (r.ok) await refresh(ctx, st, true);
      },
    });
    st.saOptLine.appendChild(saveSaOpts);
    st.saOptMeta = ui.el('span', 'lp-meta is-dim', '');
    st.saOptLine.appendChild(st.saOptMeta);
    st.saOptLine.style.display = 'none';
    st.receipts.saOpts = ui.el('div', 'lp-receipt', '');
    st.saOptLine.appendChild(st.receipts.saOpts);
    left.appendChild(st.saOptLine);

    const modelLine = ui.el('div', 'lp-model');
    modelLine.appendChild(ui.el('span', 'info-label', '模型（LMC / 独立）'));
    st.modelSelect = ui.el('select', 'lp-select');
    st.modelSelect.setAttribute('aria-label', '切换本机模型后端（LMC / 独立小模型）');
    const optAuto = ui.el('option', null, 'auto（开啥用啥）');
    optAuto.value = 'auto';
    st.modelSelect.appendChild(optAuto);
    st.modelSelect.addEventListener('change', async () => {
      const picked = st.modelSelect.value || 'auto';
      st.modelSelect.disabled = true;
      setReceipt(st.receipts.model, 'busy', '提交中…');
      const isLocal = picked.indexOf('local:') === 0;
      // 切回 LMC 模型时一并清空独立端点选择，避免 GET 里残留的 localModel 又把选择器拉回本地组。
      const body = isLocal ? { localModel: picked.slice('local:'.length) } : { model: picked, localModel: '' };
      const res = await postLowPower(ctx, body);
      st.modelSelect.disabled = false;
      const r = composeReceipt(res);
      const pickedLabel = isLocal ? body.localModel : picked;
      setReceipt(st.receipts.model, r.ok ? 'ok' : 'err', (r.ok ? 'OK · ' : 'ERR · ') + '模型 ' + pickedLabel + ' ' + (r.ok ? '已生效' : r.msg));
      if (r.ok) await refresh(ctx, st, true);
    });
    modelLine.appendChild(st.modelSelect);
    modelLine.appendChild(chip(ui, '重新探测', async () => {
      setReceipt(st.receipts.model, 'busy', '重新探测 8080 模型清单…');
      await refresh(ctx, st, true);
      setReceipt(st.receipts.model, 'ok', 'OK · 已按最新探测结果刷新');
    }, '重新探测本机 LMC 模型清单'));
    left.appendChild(modelLine);

    st.modelValue = ui.el('div', 'lp-meta');
    st.modelValueText = ui.el('span', null, '读取中…');
    st.modelMeta = ui.el('span', null, '');
    st.modelFallback = ui.el('span', null, '');
    st.modelGpu = ui.el('span', null, '');
    st.modelValue.appendChild(st.modelValueText);
    st.modelValue.appendChild(st.modelMeta);
    st.modelValue.appendChild(st.modelFallback);
    st.modelValue.appendChild(st.modelGpu);
    left.appendChild(st.modelValue);

    st.receipts.model = ui.el('div', 'lp-receipt', '');
    left.appendChild(st.receipts.model);

    const right = ui.el('div', 'lp-card');
    const rightHead = ui.el('div', 'lp-card-t');
    rightHead.appendChild(ui.el('span', null, '节流与省流统计'));
    right.appendChild(rightHead);
    const statGrid = ui.el('div', 'lp-stat-grid');
    const statLabels = ['Sub-Tick 累计', 'Gate 0 拦截省流', 'LMC 实际调用', '软唤醒次数'];
    statLabels.forEach((label) => {
      const card = ui.kpiCard('0', label);
      st.statCards.push(card);
      statGrid.appendChild(card);
    });
    right.appendChild(statGrid);
    st.savingLine = ui.el('div', 'lp-meta', '省流率 0%');
    st.clockLine = ui.el('div', 'lp-meta', '最近巡检 —');
    st.errorLine = ui.el('div', 'lp-meta', '错误计数 0');
    right.appendChild(st.savingLine);
    right.appendChild(st.clockLine);
    right.appendChild(st.errorLine);
    bento.grid.appendChild(left);
    bento.grid.appendChild(right);
    root.appendChild(bento.block);

    /* ---- 区块 3：2×2 参数栅格 ---- */
    const paramBlock = makeBlock(ui, '动态刷新率周期参数', {
      sub: '毫秒输入 · 服务端按白名单与区间校验（baseURL 固定本机不可改）',
      grid: 2,
    });
    st.paramInputs = {};
    st.paramReads = {};
    NUM_FIELDS.forEach(([key, label, min, max]) => {
      const cell = ui.el('div', 'lp-param');
      const h = ui.el('div', 'lp-param-h');
      h.appendChild(ui.el('span', null, label));
      h.appendChild(ui.el('span', 'lp-param-r', fmtInterval(min) + ' ~ ' + fmtInterval(max)));
      cell.appendChild(h);
      const line = ui.el('div', 'lp-param-i');
      const inp = ui.el('input', 'lp-num');
      inp.type = 'number';
      inp.min = String(min);
      inp.max = String(max);
      inp.step = '1000';
      inp.dataset.key = key;
      inp.setAttribute('aria-label', label + '（毫秒，' + min + ' ~ ' + max + '）');
      inp.addEventListener('input', () => {
        const v = Number(inp.value);
        const ok = Number.isFinite(v) && v >= min && v <= max;
        inp.classList.toggle('is-invalid', inp.value !== '' && !ok);
        if (st.paramReads[key]) st.paramReads[key].textContent = '现值 ' + (ok ? fmtInterval(v) : '越界（' + min + ' ~ ' + max + ' ms）');
      });
      line.appendChild(inp);
      line.appendChild(ui.el('span', 'lp-param-r', 'ms'));
      cell.appendChild(line);
      const read = ui.el('div', 'lp-param-r', '现值 —');
      st.paramReads[key] = read;
      cell.appendChild(read);
      st.paramInputs[key] = inp;
      paramBlock.grid.appendChild(cell);
    });

    const toolbar = ui.el('div', 'lp-toolbar');
    const applyBtn = btn(ui, '应用保存', {
      cls: 'is-primary',
      aria: '应用刷新率参数',
      onClick: async () => {
        const body = {};
        let bad = null;
        NUM_FIELDS.forEach(([key, , min, max]) => {
          const inp = st.paramInputs[key];
          if (!inp || inp.value === '') return;
          const raw = Number(inp.value);
          if (!Number.isFinite(raw) || raw < min || raw > max) bad = key;
          else body[key] = Math.round(raw);
        });
        if (bad) {
          setReceipt(st.receipts.params, 'err', 'ERR · 参数越界：' + bad + '（见各格范围）');
          return;
        }
        if (Object.keys(body).length === 0) {
          setReceipt(st.receipts.params, 'err', 'ERR · 没有填写任何参数');
          return;
        }
        setBusy(applyBtn, true);
        setReceipt(st.receipts.params, 'busy', '提交中…');
        const res = await postLowPower(ctx, body);
        setBusy(applyBtn, false);
        const r = composeReceipt(res);
        setReceipt(st.receipts.params, r.ok ? 'ok' : 'err', (r.ok ? 'OK · ' : 'ERR · ') + '已保存 ' + Object.keys(body).join('/') + (r.ok ? ' · ' + r.msg : ' · ' + r.msg));
        if (r.ok) await refresh(ctx, st, true);
      },
    });
    toolbar.appendChild(applyBtn);
    const tickBtn = btn(ui, '立即巡检一跳', {
      cls: 'is-ghost',
      aria: '立即触发一跳巡检',
      onClick: async () => {
        setBusy(tickBtn, true);
        setReceipt(st.receipts.params, 'busy', '提交中…');
        const res = await postLowPower(ctx, { triggerNow: true });
        setBusy(tickBtn, false);
        const r = composeReceipt(res);
        setReceipt(st.receipts.params, r.ok ? 'ok' : 'err', (r.ok ? 'OK · 已触发一跳巡检' : 'ERR · ' + r.msg));
        if (r.ok) await refresh(ctx, st, true);
      },
    });
    toolbar.appendChild(tickBtn);
    st.receipts.params = ui.el('div', 'lp-receipt', '');
    toolbar.appendChild(st.receipts.params);
    paramBlock.body.appendChild(toolbar);
    paramBlock.body.appendChild(ui.el('div', 'lp-meta', '配置落点 qq-bridge/config.json → socialV2.lowPower（baseURL 固定本机；triggerNow 不落盘）'));
    root.appendChild(paramBlock.block);

    /* W61：下方「独立小模型（仅启动给看图/外用）」整块已按用户反馈下线；上方主控四档与小模型模式保留。 */

    /* ---- 区块 5：三行笔记时间线 + 过滤 ---- */
    const filterBar = ui.el('div', 'lp-seg');
    const filters = [
      ['all', '全部'],
      ['owner', '仅私聊'],
      ['group', '仅群聊'],
    ];
    st.noteFilterChips = [];
    filters.forEach(([key, label]) => {
      const c = btn(ui, label, {
        cls: 'is-ghost',
        aria: '只看' + label + '笔记',
        onClick: () => {
          st.noteFilter = key;
          renderNotes(ctx, st);
        },
      });
      c.dataset.filter = key;
      st.noteFilterChips.push(c);
      filterBar.appendChild(c);
    });
    const notesBlock = makeBlock(ui, '被动感知与心跳笔记', {
      sub: '按时间倒序 · 最近 ' + NOTE_LIMIT + ' 条 · 只记录时间与节奏体感（心跳承接），不替主脑生成情绪与回复 · 只透出观察域，不含 QQ 号与正文',
      actions: [filterBar],
    });
    st.noteBox = ui.el('div', 'lp-timeline');
    notesBlock.body.appendChild(st.noteBox);
    root.appendChild(notesBlock.block);

    /* ---- 统一收口首屏（GPT 三问题首页 + Vivian 显存/费用/原因信号 + ui-style-guide.md 规范） ---- */
    const mkCollapsible = (num, titleText, startOpen) => {
      const head = ui.el('div', 'help-section-head' + (startOpen ? ' is-open' : ''));
      head.setAttribute('role', 'button');
      head.tabIndex = 0;
      head.setAttribute('aria-expanded', String(Boolean(startOpen)));
      const idxEl = ui.el('span', 'help-section-index', num);
      idxEl.style.flex = '0 0 auto';
      idxEl.style.fontSize = '12px';
      idxEl.style.color = startOpen ? 'var(--led)' : 'var(--text-faint)';
      const titleEl = ui.el('span', 'help-section-title', titleText);
      const spacer = ui.el('span', 'help-section-spacer', '');
      spacer.style.flex = '1 1 auto';
      const arrow = ui.el('span', 'help-section-arrow', startOpen ? '收起' : '展开');
      head.appendChild(idxEl);
      head.appendChild(titleEl);
      head.appendChild(spacer);
      head.appendChild(arrow);
      const body = ui.el('div', 'help-section-body');
      body.hidden = !startOpen;
      const toggle = () => {
        const nextOpen = body.hidden;
        body.hidden = !nextOpen;
        head.classList.toggle('is-open', nextOpen);
        head.setAttribute('aria-expanded', String(nextOpen));
        idxEl.style.color = nextOpen ? 'var(--led)' : 'var(--text-faint)';
        arrow.textContent = nextOpen ? '收起' : '展开';
      };
      head.addEventListener('click', toggle);
      head.addEventListener('keydown', (e) => {
        if (e && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(); }
      });
      return { head, body };
    };

    const existingKids = Array.from(root.childNodes || []);
    existingKids.forEach((node) => { if (node && node.parentNode === root) root.removeChild(node); });

    const companionDeck = ui.el('div', 'block');
    const cHead = ui.el('div', 'block-head');
    const cTitle = ui.el('div', 'block-title', '陪伴状态与热度');
    const cPauseBtn = ui.el('span', 'tool-btn', '暂停主动 1 小时');
    cPauseBtn.setAttribute('role', 'button');
    cPauseBtn.tabIndex = 0;
    const cActions = ui.el('div', 'block-actions');
    cActions.appendChild(cPauseBtn);
    cHead.appendChild(cTitle);
    cHead.appendChild(cActions);
    companionDeck.appendChild(cHead);

    const cBody = ui.el('div', 'block-body');
    cBody.style.display = 'flex';
    cBody.style.flexDirection = 'column';
    cBody.style.gap = '12px';

    const stateLine = ui.el('div', '', '正在读取 DSH 醒睡状态与主动策略…');
    stateLine.style.fontSize = '15px';
    stateLine.style.fontWeight = '600';
    stateLine.style.color = 'var(--fg)';
    const schedLine = ui.el('div', 'setting-hint', '调度核对中（桥仅采集时绝不显示假倒计时）');
    cBody.appendChild(stateLine);
    cBody.appendChild(schedLine);

    const whyBox = ui.el('div', '');
    whyBox.style.padding = '10px 14px';
    whyBox.style.borderLeft = '3px solid var(--led)';
    whyBox.style.background = 'var(--surface)';
    const whyLabel = ui.el('div', 'setting-hint', '为什么没说话 / 当前状态');
    whyLabel.style.color = 'var(--led)';
    whyLabel.style.marginBottom = '4px';
    const whyText = ui.el('div', '', '等待首次同步…');
    whyText.style.color = 'var(--fg)';
    whyText.style.fontSize = '13px';
    whyBox.appendChild(whyLabel);
    whyBox.appendChild(whyText);
    cBody.appendChild(whyBox);

    const heatHead = ui.el('div', '');
    heatHead.style.display = 'flex';
    heatHead.style.flexWrap = 'wrap';
    heatHead.style.alignItems = 'center';
    heatHead.style.justifyContent = 'space-between';
    heatHead.style.gap = '8px';
    const heatTitle = ui.el('span', 'block-title', '陪伴热度');
    const scopeSel = ui.el('select', 'tars-input');
    scopeSel.style.width = 'auto';
    [
      ['owner_private', '主人私聊（独立）'],
      ['global', '全局默认'],
    ].forEach(([val, lbl]) => {
      const opt = ui.el('option', '', lbl);
      opt.value = val;
      scopeSel.appendChild(opt);
    });
    const inheritBtn = ui.el('span', 'tool-btn', '跟随默认');
    inheritBtn.setAttribute('role', 'button');
    const scopeWrap = ui.el('div', '');
    scopeWrap.style.display = 'flex';
    scopeWrap.style.alignItems = 'center';
    scopeWrap.style.gap = '8px';
    scopeWrap.appendChild(inheritBtn);
    scopeWrap.appendChild(scopeSel);
    heatHead.appendChild(heatTitle);
    heatHead.appendChild(scopeWrap);
    cBody.appendChild(heatHead);

    const heatBtnsRow = ui.el('div', '');
    heatBtnsRow.style.display = 'flex';
    heatBtnsRow.style.flexWrap = 'wrap';
    heatBtnsRow.style.gap = '8px';
    const HEAT_DEFS = [
      ['quiet', '安静'],
      ['normal', '日常'],
      ['active', '活跃'],
      ['realtime', '近实时（30 分钟）'],
    ];
    const heatBtnMap = new Map();
    let policyState = null;
    let previewLevel = null;
    let policyBusy = false;
    let policyReqSeq = 0;

    const heatReadout = ui.el('div', 'setting-hint', '读取策略中…');
    const saveRow = ui.el('div', '');
    saveRow.style.display = 'flex';
    saveRow.style.flexWrap = 'wrap';
    saveRow.style.alignItems = 'center';
    saveRow.style.gap = '8px';
    const savePolicyBtn = ui.el('span', 'tool-btn', '保存热度设置');
    savePolicyBtn.setAttribute('role', 'button');
    const groupToggleBtn = ui.el('span', 'tool-btn', '群主动与看一眼：—');
    groupToggleBtn.setAttribute('role', 'button');
    groupToggleBtn.tabIndex = 0;
    const saveNote = ui.el('span', 'setting-hint', '提示：选档先预览，点保存生效；自动回云时主动付费预算强制归 0。');
    saveRow.appendChild(savePolicyBtn);
    saveRow.appendChild(groupToggleBtn);
    saveRow.appendChild(saveNote);

    const evidenceSummary = ui.el('div', 'setting-hint', '调度与费用边界：加载中…');

    const renderPolicyDeck = () => {
      if (!policyState || !policyState.ok) {
        heatReadout.textContent = '主动策略接口暂不可用（保持只读安全状态）';
        return;
      }
      const rt = policyState.runtime || {};
      const eff = policyState.effective || {};
      const pol = policyState.policy || {};
      const rcpt = policyState.schedulerReceipt || {};
      const paused = policyState.paused === true;
      const scope = scopeSel.value;
      const space = (rt.profile === 'cloud_manual' || rt.profile === 'cloud_auto_fallback') ? 'cloud' : 'local';
      const ov = (pol.overrides && pol.overrides[space] && pol.overrides[space][scope]) || null;
      const baseLvl = scope === 'global'
        ? (space === 'cloud' ? pol.cloudDefault : pol.localDefault)
        : (ov ? ov.level : (space === 'cloud' ? pol.cloudDefault : pol.localDefault));
      const nowMs = Date.now();
      const inheritedGlobalBoost = (space === 'local' && scope !== 'global' && !ov && pol.localBoost && pol.localBoost.expiresAt > nowMs)
        ? pol.localBoost
        : null;
      const activeBoost = space === 'local'
        ? (scope === 'global'
            ? (pol.localBoost && pol.localBoost.expiresAt > nowMs ? pol.localBoost : null)
            : (ov && ov.boost && ov.boost.expiresAt > nowMs ? ov.boost : inheritedGlobalBoost))
        : null;
      const shownLvl = previewLevel || (activeBoost ? activeBoost.level : baseLvl) || 'normal';

      heatBtnMap.forEach((btn, id) => {
        btn.className = id === shownLvl ? 'tool-btn is-active' : 'tool-btn';
        btn.setAttribute('aria-pressed', id === shownLvl ? 'true' : 'false');
      });
      inheritBtn.hidden = scope === 'global' || !ov;
      cPauseBtn.textContent = paused ? '恢复主动活动' : '暂停主动 1 小时';
      cPauseBtn.style.borderColor = paused ? 'var(--warn)' : 'var(--line-strong)';
      cPauseBtn.style.color = paused ? 'var(--warn)' : 'var(--fg)';
      const grpOn = pol.globalGroupsEnabled === true;
      groupToggleBtn.className = grpOn ? 'tool-btn is-active' : 'tool-btn';
      groupToggleBtn.textContent = grpOn ? '群主动与看一眼：开' : '群主动与看一眼：关';
      groupToggleBtn.setAttribute('aria-pressed', grpOn ? 'true' : 'false');

      const awakeLabel = rt.dshAwake === true
        ? '醒着，正在听'
        : (rt.dshAwake === false ? '休息中' : '醒睡未知（DSH 未响应）');
      const ownerLabel = rt.schedulerConfirmed ? 'DSH 已接管调度' : '桥仅采集，调度待确认';
      stateLine.textContent = awakeLabel + ' · ' + ownerLabel;
      const receiptHint = rcpt.applied === true
        ? '调度已确认 r' + String(rcpt.appliedRevision || pol.revision || 1)
        : '已保存，等待调度器确认 r' + String(pol.revision || 1);
      schedLine.textContent = paused
        ? '已手动暂停主动至 ' + fmtClock(policyState.pauseUntil) + '（不影响被动回复 @ 或私聊）'
        : (rt.schedulerConfirmed ? '有新消息即时评估 · 零空转模型轮询 · ' + receiptHint : '当前不展示假倒计时 · ' + receiptHint);

      if (eff.blocked && eff.reasonText) {
        whyLabel.textContent = '为什么没说话（' + text(eff.reasonCode || 'blocked', 32) + '）';
        whyLabel.style.color = eff.reasonCode === 'state_unknown' || eff.reasonCode === 'no_cloud_budget' ? 'var(--warn)' : 'var(--led)';
        whyText.textContent = eff.reasonText;
      } else {
        whyLabel.textContent = '当前允许参与陪伴';
        whyLabel.style.color = 'var(--ok)';
        whyText.textContent = '生效档：' + text(eff.spec && eff.spec.label ? eff.spec.label : eff.effectiveLevel, 32)
          + ' · 原话题接话 ' + String((eff.spec && eff.spec.joinPct) || 0) + '% · 空闲开场 '
          + String((eff.spec && eff.spec.idlePct) || 0) + '%';
      }

      const spec = eff.spec || {};
      const boostNote = activeBoost
        ? ' · 临时近实时至 ' + fmtClock(activeBoost.expiresAt) + '（到期恢复 ' + text(baseLvl, 16) + (inheritedGlobalBoost ? ' · 继承自全局' : '') + '）'
        : '';
      const migNote = policyState.legacyRealtimeMigrated && policyState.migrationNotice
        ? ' · ' + text(policyState.migrationNotice, 120)
        : '';
      heatReadout.textContent = '环境 ' + text(rt.profile || 'unverified', 24)
        + ' · 最短间隔 ' + String(spec.coolMin || 0) + ' 分钟'
        + ' · 每小时最多 ' + String(spec.hourCap || 0) + ' 条'
        + ' · 24h 最多 ' + String(spec.dayCap || 0) + ' 条'
        + (eff.paidCallsAllowed ? ' · 云端已授权' : ' · 主动付费 calls=0')
        + boostNote
        + migNote;
      const gpuTag = rt.targetGpuIndex != null ? ('GPU' + String(rt.targetGpuIndex)) : '全卡';
      evidenceSummary.textContent = '真源：DSH(:3220) 唯一醒睡真源 · 策略版本 r' + String(pol.revision || 1)
        + '（' + receiptHint + '）'
        + ' · 群主动总开关：' + (pol.globalGroupsEnabled ? '开' : '关（默认收紧）')
        + ' · 显卡占用让路（' + gpuTag + '）：' + (rt.gpuBusy ? ('降档中（' + (Array.isArray(rt.gpuReasons) && rt.gpuReasons.length ? rt.gpuReasons.join('/') : 'busy') + (rt.gpuFreeMiB != null ? ' · 余 ' + String(rt.gpuFreeMiB) + ' MiB' : '') + '）') : ('空闲' + (rt.gpuFreeMiB != null ? '（余 ' + String(rt.gpuFreeMiB) + ' MiB）' : '')))
        + ' · 费用边界：' + (rt.profile === 'cloud_auto_fallback' ? '自动回云已冻结主动付费' : (eff.paidCallsAllowed ? '手动云端受限' : '纯本地 / 零自动付费'));
    };

    const loadPolicy = async () => {
      const seq = ++policyReqSeq;
      const scope = scopeSel.value;
      try {
        const res = await ctx.api.get('/api/low-power/activity-policy?scope=' + encodeURIComponent(scope));
        if (seq !== policyReqSeq) return;
        if (res && res.ok) {
          policyState = res;
          renderPolicyDeck();
        }
      } catch (err) {
        if (seq !== policyReqSeq) return;
        noteDegrade(st, 'activity-policy-load', err);
        heatReadout.textContent = '读取主动策略失败：' + text(err && err.message ? err.message : err, 80);
      }
    };
    st.refreshPolicy = loadPolicy;

    HEAT_DEFS.forEach(([id, label]) => {
      const btn = ui.el('span', 'tool-btn', label);
      btn.setAttribute('role', 'button');
      btn.tabIndex = 0;
      const pick = () => {
        previewLevel = id;
        renderPolicyDeck();
        saveNote.textContent = '已预览「' + label + '」，点击「保存热度设置」后生效。';
      };
      btn.addEventListener('click', pick);
      btn.addEventListener('keydown', (e) => { if (e && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); pick(); } });
      heatBtnMap.set(id, btn);
      heatBtnsRow.appendChild(btn);
    });
    cBody.appendChild(heatBtnsRow);
    cBody.appendChild(heatReadout);
    cBody.appendChild(saveRow);
    companionDeck.appendChild(cBody);

    scopeSel.addEventListener('change', () => {
      previewLevel = null;
      renderPolicyDeck();
      void loadPolicy();
    });

    const savePolicy = async (extra) => {
      if (policyBusy || !policyState) return;
      policyBusy = true;
      try {
        const rt = policyState.runtime || {};
        const space = (rt.profile === 'cloud_manual' || rt.profile === 'cloud_auto_fallback') ? 'cloud' : 'local';
        const res = await postWithWriteGate(ctx, {
          pluginId: PLUGIN_ID,
          family: ACTION_FAMILY,
          action: ACTION_FAMILY,
          url: '/api/low-power/activity-policy',
          body: {
            space,
            scopeRef: scopeSel.value,
            expectedRevision: policyState.policy ? policyState.policy.revision : undefined,
            ...(extra || {}),
          },
          lockKey: 'lp-activity-policy',
        });
        if (!res.ok) {
          saveNote.textContent = '保存未成功：' + text(res.error || 'conflict_or_error', 80);
          if (res.status === 409 || res.httpStatus === 409) void loadPolicy();
          return;
        }
        policyState = res.data || policyState;
        previewLevel = null;
        renderPolicyDeck();
        saveNote.textContent = '已保存（版本 r' + String(policyState.policy ? policyState.policy.revision : '?') + '），不会改写白名单或自动切云。';
      } catch (err) {
        noteDegrade(st, 'activity-policy-save', err);
        saveNote.textContent = '保存异常：' + text(err && err.message ? err.message : err, 80);
      } finally {
        policyBusy = false;
      }
    };
    groupToggleBtn.addEventListener('click', () => {
      if (!policyState || !policyState.policy) return;
      const next = policyState.policy.globalGroupsEnabled !== true;
      void savePolicy({ globalGroupsEnabled: next });
    });
    groupToggleBtn.addEventListener('keydown', (e) => {
      if (!e || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      if (!policyState || !policyState.policy) return;
      const next = policyState.policy.globalGroupsEnabled !== true;
      void savePolicy({ globalGroupsEnabled: next });
    });
    savePolicyBtn.addEventListener('click', () => {
      if (!previewLevel) {
        saveNote.textContent = '请先点选一个热度档位再保存。';
        return;
      }
      void savePolicy({ level: previewLevel });
    });
    inheritBtn.addEventListener('click', () => {
      void savePolicy({ inherit: true });
    });
    cPauseBtn.addEventListener('click', () => {
      if (policyBusy || !policyState) return;
      policyBusy = true;
      void (async () => {
        try {
          const resuming = policyState.paused === true;
          const res = await postWithWriteGate(ctx, {
            pluginId: PLUGIN_ID,
            family: ACTION_FAMILY,
            action: ACTION_FAMILY,
            url: '/api/low-power/activity-pause',
            body: {
              ...(resuming ? { resume: true } : { minutes: 60 }),
              expectedRevision: policyState.policy ? policyState.policy.revision : undefined,
            },
            lockKey: 'lp-activity-pause',
          });
          if (!res.ok) {
            saveNote.textContent = '暂停/恢复失败：' + text(res.error || 'error', 80);
            return;
          }
          policyState = res.data || policyState;
          renderPolicyDeck();
          saveNote.textContent = resuming ? '已恢复主动活动（仍受冷却与上限约束）。' : '已暂停主动 1 小时（不影响被动回复）。';
        } catch (err) {
          noteDegrade(st, 'activity-pause', err);
          saveNote.textContent = '操作异常：' + text(err && err.message ? err.message : err, 80);
        } finally {
          policyBusy = false;
        }
      })();
    });

    const secEvidence = mkCollapsible('01', '本次判断依据与最近记录', false);
    secEvidence.body.appendChild(evidenceSummary);
    secEvidence.body.appendChild(sparksBlock.block);

    const secAdvanced = mkCollapsible('02', '高级设置与服务诊断', false);
    existingKids.forEach((node) => {
      if (node !== sparksBlock.block) secAdvanced.body.appendChild(node);
    });

    const secExplore = mkCollapsible('03', '桌面探索与失效技能（随上方热度联动）', false);
    const expSummary = ui.el('div', 'setting-hint', '读取中…');
    const expStale = ui.el('div', 'setting-hint', '');
    const expBrief = ui.el('div', 'setting-hint', '');
    const expRefresh = ui.el('span', 'tool-btn', '刷新探索状态');
    expRefresh.setAttribute('role', 'button');
    secExplore.body.appendChild(expSummary);
    secExplore.body.appendChild(expStale);
    secExplore.body.appendChild(expBrief);
    secExplore.body.appendChild(expRefresh);
    const loadExplore = async () => {
      try {
        const er = await ctx.api.get('/api/desktop/explore');
        if (!er || !er.ok) {
          expSummary.textContent = '桌面探索状态暂不可用（桥离线或未响应）。';
          return;
        }
        const al = er.allowance || {};
        expSummary.textContent = '当前档位：' + text(al.level || 'off', 16)
          + '（跟随热度 ' + text(al.heatLevel || 'normal', 16) + '）'
          + ' · 自发探索：' + (al.allowed ? '允许' : ('拦截 · ' + text(al.reason || 'blocked', 32)))
          + (al.idleOk ? (' · 键鼠空闲 ' + String(al.idleSec || 0) + 's') : '');
        const stale = Array.isArray(er.staleSkills) ? er.staleSkills : [];
        expStale.textContent = stale.length
          ? ('待重新探索技能（' + stale.length + '）：' + stale.map((x) => text(x.slug, 32)).join(' / '))
          : '待重新探索技能：无（所有已用技能状态正常）';
        expBrief.textContent = er.awarenessBrief ? text(er.awarenessBrief, 220) : '当前无进行中的桌面探索任务。';
      } catch (err) {
        noteDegrade(st, 'desktop-explore-load', err);
        expSummary.textContent = '读取失败：' + text(err && err.message ? err.message : err, 60);
      }
    };
    expRefresh.addEventListener('click', () => { void loadExplore(); });
    void loadExplore();

    root.appendChild(companionDeck);
    root.appendChild(secEvidence.head);
    root.appendChild(secEvidence.body);
    root.appendChild(secAdvanced.head);
    root.appendChild(secAdvanced.body);
    root.appendChild(secExplore.head);
    root.appendChild(secExplore.body);
    void loadPolicy();

    /* ---- 首次取数 ---- */
    const got = await fetchState(ctx);
    if (!got.lowPower) {
      root.appendChild(ui.emptyState(
        '态势感知面板未取到数据',
        'GET /api/low-power',
        '本地数据层异常时也会回离线形状；这里取不到，请检查 3210 是否正常（页面每 3 秒自动重试）。',
      ));
      mountGearActions(ctx, st);
      startPolling(ctx, st);
      return root;
    }
    st.services = got.services;
    st.svcSig = servicesSignature(got.services);
    applyStatus(ctx, st, got.lowPower);
    st.lastSig = signatureOf(got.lowPower) + '#' + st.svcSig;
    mountGearActions(ctx, st);
    if (got.lowPower.mode === 'vrr' || got.lowPower.mode === 'subtick') st.lastWorkMode = got.lowPower.mode;

    // 点空白关菜单 + 页面卸载自停
    st.docClick = (e) => {
      if (!e || !e.target || typeof e.target.closest !== 'function') return;
      if (!e.target.closest('.lp-menu-wrap')) closeMenus(st);
    };
    document.addEventListener('click', st.docClick);
    startPolling(ctx, st);
    return root;
  },

  async update(ctx, host) {
    const st = host && host.__lowPowerState;
    if (!host || !st || !st.hero || !st.rows.lowPower) return;
    if (!st.hero.isConnected) {
      stopPolling(st);
      if (st.docClick) {
        document.removeEventListener('click', st.docClick);
        st.docClick = null;
      }
      return;
    }
    await refresh(ctx, st, false);
  },
};
