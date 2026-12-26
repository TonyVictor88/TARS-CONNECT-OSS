/**
 * 服务控制聚合块（总览页与设置页共用同一个 renderer，禁止两份 DOM 代码）。
 *
 * 交互模型（2026-11-18 重设计）：
 *  - 每行一个主按钮 + 一个 ⋯ 菜单：up→停止（危险色）；down/idle→启动（免确认）；
 *    mode:external→无按钮，只显「外部管理」+ 端口。重启收进 ⋯ 菜单（低频），菜单仅「重启 / 查看日志」。
 *  - 确认：启动、全部启动免确认；停止、重启、全部重启弹层确认一次；主按钮写明确动词，不写「确认」；
 *    点一次即执行，禁止双击同一按钮。「全部停止」入口整体移除（避免把面板自身 3210 停掉）。
 *  - 状态约束按钮可用性：不可用动作直接 disabled，不靠点了报错提示。
 *  - 批量：顶部只留「全部启动 / 全部重启」；执行时逐行写成功/跳过/失败进度，不只一个 toast。
 *
 * 数据：GET /api/system/services —— 纯聚合；每行 ownerPlugin / tokenFamily / actions[] 由后端下发。
 * 前端不维护属主、模式、动作的静态兜底表：行、按钮、token 族全部跟随接口实时列表，
 * 插件启停导致的行增删或 managed/external 结构变化都会在下一轮轮询对齐。
 *
 * token 归属：按行下发的 ownerPlugin + tokenFamily 签一次性绑定 token（system/system · bridge/service ·
 * snowluma/service · monitor/service · vivian/vivian · tts/tts），绝不一个 system token 打全部。
 * token 仅存于当次执行局部变量，执行完置 null，不进存储。
 *
 * 生命周期：进页每 3s 轮询；切页 / 节点脱离文档后 interval 自停并置空句柄。
 * 接口异常 / ok!==true / services 非数组 → body 换灰条「服务状态接口未就绪」，不崩；恢复后重渲染。
 * 安全：无 HTML 字符串注入 / eval / document.write / new Function；DOM 全走 ui.el。
 * 样式：既有菜单 / 弹层样式由本模块幂等注入一条内联 <style>；分组区样式落在 ui/styles.css
 * 的 .svc-group* 命名空间；颜色一律复用既有 CSS 变量，不新增硬编码状态色值。
 */

'use strict';

import { makeBlock } from './blocks.js';
import { makeReadoutHead, makeReadoutRow } from './readout.js';

const POLL_MS = 3_000;

/** mode 分派：只认后端声明；未知按 external（不猜模式）。 */
export function modeOf(svc) {
  return (svc && svc.mode) || 'external';
}

/** 状态分派：up→RUN；resident 停→ERR（判坏）；ondemand/external 停→IDLE（待命，中性灰，不判坏）。 */
function deriveState(svc) {
  if (svc.up) return { word: 'RUN', title: '运行中', led: 'state-ok', blade: 'ok', lit: true };
  if (modeOf(svc) === 'resident') return { word: 'ERR', title: '不可达', led: 'state-down', blade: 'down', lit: false };
  return { word: 'IDLE', title: '待命', led: 'state-unknown', blade: 'idle', lit: false };
}

/**
 * token 绑定：后端行直接下发 ownerPlugin + tokenFamily（如 bridge/service、tts/tts、vivian/vivian）；
 * tars 是 system 门链特例。无属主 / 无族的行不可执行，不猜静态表。
 */
function bindOf(svc) {
  if (!svc) return null;
  if (svc.id === 'tars') {
    return { tokenPlugin: 'system', tokenFamily: svc.tokenFamily || 'system' };
  }
  if (typeof svc.ownerPlugin === 'string' && svc.ownerPlugin
    && typeof svc.tokenFamily === 'string' && svc.tokenFamily) {
    return { tokenPlugin: svc.ownerPlugin, tokenFamily: svc.tokenFamily };
  }
  return null;
}

/** 弹层后果文案（用户实测口径，按服务 × 动作定制）；缺省回退空串，由调用方补通用说明。 */
const CONSEQUENCES = {
  tars: {
    stop: '停止后面板消失，需重新双击 TARS-CONNECT.exe；重启短暂断连自动恢复。',
    restart: '重启短暂断连自动恢复。',
  },
  bridge: {
    stop: '停止后 Vivian 在 QQ 侧不再收发；重启离线片刻。',
    restart: '重启离线片刻后恢复。',
  },
  snowluma: {
    stop: '停止后协议层断开、桥报 snowluma.connected=false；重启到 connected=true 实测 60–90 秒。',
    restart: '重启到 connected=true 实测 60–90 秒。',
  },
  monitor: {
    stop: '停止即停止抓帧；重启立即恢复。',
    restart: '重启立即恢复抓帧。',
  },
  vivian: {
    stop: '停止只影响运行面，不影响 QQ 桥；重启画面短暂断开。',
    restart: '重启画面短暂断开后恢复。',
  },
  tts: {
    stop: '停止后将关闭 Breeze TTS 2（9881），网页试听与 VIVIAN 语音暂不可用，可随时重启。',
    restart: '重启 Breeze TTS 2（9881），加载模型约需 15~60 秒。',
  },
  'low-power': {
    stop: '停止后低功耗巡检与 VRR 小脑暂停（切为 off），可随时再启。',
    restart: '重置调度并立即跑一跳低功耗巡检。',
  },
};

/* ---- 总控：只留「全部启动 / 全部重启」；stop-all 入口整体移除（避免误停面板自身 3210）。
   后端 POST /api/system/services {action:'start-all'|'restart-all'} 编排 includeInBatch!==false 的受控服务，
   期望响应 {ok, results:[{id,ok,pid?,elapsedMs?,already?,error?}], elapsedMs}；tars 自身不纳入批量。
   接口未就绪（res.ok!==true / 404 / 405）→ 行内红字错误码，不假报成功、不写死「已完成」。 */
const BULK_PATH = '/api/system/services';
const BULK_ACTIONS = [
  {
    id: 'start-all', label: '全部启动', style: 'ghost', action: 'start-all', confirm: false,
    head: '将依次启动全部可批量服务；已在跑的服务会跳过。',
  },
  {
    id: 'restart-all', label: '全部重启', style: 'warn', action: 'restart-all', confirm: true,
    head: '将依次重启全部可批量服务（约 10–30 秒），期间服务短暂不可用。',
  },
];
const BULK_STYLE = { ghost: 'is-start-outline', warn: 'is-warn', danger: 'is-danger' };

/**
 * 受控 + 只读统一排序：服务控制块与总览「探测明细」共用这一份，顺序完全一致；
 * 未列入的 id 保持后端返回的相对顺序，追加到末尾（不截断新增插件）。总览页从本模块引用。
 */
export const SERVICE_ORDER = ['tars', 'bridge', 'snowluma', 'monitor', 'vivian', 'tts', 'lmc', 'box'];

function orderedServices(services) {
  const rank = new Map(SERVICE_ORDER.map((id, i) => [id, i]));
  return [...(Array.isArray(services) ? services : [])].sort((a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id) : SERVICE_ORDER.length;
    const rb = rank.has(b.id) ? rank.get(b.id) : SERVICE_ORDER.length;
    return ra - rb;
  });
}

/** 批量目标完全由当前行推导：受控 + includeInBatch !== false；tars / tts / vivian 被后端标 false。 */
function bulkTargets(state) {
  return orderedServices(Object.values((state && state.svcMap) || {}))
    .filter((svc) => svc && svc.managed === true && svc.includeInBatch !== false && svc.id !== 'tars');
}

function portsText(svc) {
  const ports = Array.isArray(svc.ports) ? svc.ports : [];
  if (svc.host && svc.host !== '127.0.0.1' && svc.host !== 'localhost') {
    return svc.host + ':' + ports.join('/');
  }
  /* 无端口插件（如 low-power）：内建逻辑服务，端口列统一显示 INTERNAL。 */
  if (ports.length === 0) return 'INTERNAL';
  return ':' + ports.join('/');
}

/** 延迟单位是毫秒：<1000 → n ms；≥1000 → 秒（一位小数）；非有限数 → —。 */
function fmtMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return ms + 'ms';
  return (ms / 1000).toFixed(1) + 's';
}

function lastLine(log) {
  if (Array.isArray(log)) log = log.filter((l) => typeof l === 'string' && l.trim() !== '').pop();
  if (typeof log !== 'string' || log.trim() === '') return '';
  const lines = log.split(/\r?\n/).filter((l) => l.trim() !== '');
  return lines.length ? lines[lines.length - 1].trim() : '';
}

/** 日志末行截 120 字，避免长日志把回执撑爆。 */
function clip120(s) {
  if (typeof s !== 'string') return '';
  return s.length > 120 ? s.slice(0, 120) + '…' : s;
}

/**
 * 错误码说人话：已知码给中文说明并保留原始码可追溯；未知有码 → 「操作失败 · <原始码>」；
 * 无 error 字段 → 「失败（后端未返回错误码）」，永不出现 unknown_error。日志末行只留一行且截 120 字。
 * svcId 仅用于区分 SnowLuma 专属的 QQ 会话绑定提示。
 */
function humanizeError(res, svcId) {
  const raw = res && typeof res === 'object' && typeof res.error === 'string' ? res.error : null;
  const missing = Array.isArray(res && res.missing) && res.missing.length ? res.missing.join(',') : '';
  const ports = Array.isArray(res && res.ports) && res.ports.length ? res.ports.join(',') : missing;
  const tail = clip120(lastLine(res && res.log));
  let desc;
  if (raw === 'start_timeout') {
    const upPorts = Array.isArray(res && res.upPorts) ? res.upPorts
      : (Array.isArray(res && res.up) ? res.up : []);
    if (upPorts.includes(5099)) {
      desc = '界面(5099)已起，QQ 未登录导致 3000/3001 未开';
    } else {
      desc = ports ? `启动超时（${ports} 未起）` : '启动超时';
      if (svcId === 'snowluma') {
        desc += '；3000/3001 需 QQ 会话 started 后才绑定，账号离线时起不来';
      }
    }
  } else if (raw === 'inflight' || raw === 'op_in_flight') {
    desc = '上一次操作仍在进行中，请稍候';
    if (typeof res.elapsedMs === 'number' && Number.isFinite(res.elapsedMs)) {
      const inFlightSec = Math.max(1, Math.round(res.elapsedMs / 1000));
      desc += `（已进行 ${inFlightSec} 秒）`;
    }
  } else if (raw === 'port_busy') {
    desc = ports ? `端口被占用，未释放（${ports}）` : '端口被占用，未释放';
  } else if (raw === 'stop_timeout') {
    desc = '停止超时（进程可能仍在）';
  } else if (raw === 'request_timeout') {
    desc = '请求超时（后端未返回）';
  } else if (raw === 'invalid_group') {
    desc = '分组参数不合法';
  } else if (raw === 'group_not_found') {
    desc = '分组不存在';
  } else if (raw === 'group_exists') {
    desc = '分组名称已存在';
  } else if (raw === 'group_member_conflict') {
    desc = '服务已归属其他分组';
  } else if (raw) {
    desc = `操作失败 · ${raw}`;
  } else {
    desc = '失败（后端未返回错误码）';
  }
  if (tail) desc += ' · 日志末行: ' + tail;
  return desc;
}

function stopPolling(state) {
  if (state.timer != null) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

/**
 * 硬超时兜底：即便底层 fetch 挂住不回，到点也 resolve 失败对象，保证调用链 finally 复位 busy，
 * 按钮不会永久禁用。error='request_timeout' 由 humanizeError 译成「请求超时（后端未返回）」。
 */
function withHardTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: 'request_timeout' }), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** 回执：成功按 resultKeys 白名单逐项取字段（存在才显示）；失败回错误码 + 日志末行。 */
function resultText(svc, decl, res) {
  const label = svc.label || svc.id;
  if (res && res.ok === true) {
    if (res.already === true) return decl.id === 'stop' || decl.id === 'shutdown' ? '已停止' : '已在运行';
    const parts = [decl.label + ' ' + label];
    const keys = Array.isArray(decl.resultKeys) ? decl.resultKeys : [];
    keys.forEach((k) => {
      if (res[k] == null) return;
      if (k === 'elapsedMs') { parts.push(fmtMs(res[k])); return; }
      parts.push(String(res[k]));
    });
    return parts.join(' → ');
  }
  return humanizeError(res, svc.id);
}

/** 固定状态槽写入：槽常驻占位、单行省略；多段回执并入 title 全文，槽内只显最新主串。
    ok=true 成功 ✓ / false 失败 ✕ / null 执行中 ·；text==null 清空槽与历史段。 */
function writeStatusSlot(slot, parts, ok, text) {
  if (!slot) return;
  if (text == null) {
    parts.length = 0;
    slot.classList.remove('is-ok', 'is-err', 'is-busy');
    slot.textContent = '';
    slot.title = '';
    return;
  }
  const seg = String(text);
  if (ok == null) {
    /* 执行中：临时态，不并入历史全文。 */
    slot.classList.remove('is-ok', 'is-err');
    slot.classList.add('is-busy');
    slot.textContent = '· ' + seg;
    slot.title = seg;
    return;
  }
  if (!parts.includes(seg)) parts.push(seg);
  slot.classList.remove('is-busy');
  slot.classList.toggle('is-ok', ok === true);
  slot.classList.toggle('is-err', ok === false);
  slot.textContent = (ok === true ? '✓ ' : '✕ ') + seg;
  slot.title = parts.join(' · ');
}

/** 行回执：写入动作列内常驻固定槽（不另起一行、不挤动下方行）；同元素复用，不重复新建。 */
function setRowResult(state, id, ok, text) {
  const slot = state.resultEls && state.resultEls[id];
  if (!slot) return;
  state.resultParts = state.resultParts || {};
  const parts = state.resultParts[id] || (state.resultParts[id] = []);
  writeStatusSlot(slot, parts, ok, text);
}

function updateLatMeter(ref, svc) {
  if (!ref || !Array.isArray(ref.latCells)) return;
  const ms = svc && svc.up && typeof svc.latencyMs === 'number' && Number.isFinite(svc.latencyMs) ? svc.latencyMs : null;
  let level = 0;
  let tone = '';
  if (!svc || !svc.up) {
    if (modeOf(svc) === 'resident') {
      level = 1;
      tone = 'is-on-down';
    }
  } else if (ms != null) {
    if (ms > 300) { level = 4; tone = 'is-on-warn'; }
    else if (ms > 100) { level = 3; tone = 'is-on-cyan'; }
    else if (ms > 15) { level = 2; tone = 'is-on-ok'; }
    else { level = 1; tone = 'is-on-ok'; }
  }
  ref.latCells.forEach((cell, idx) => {
    cell.className = 'svc-lat-cell' + (idx < level && tone ? ' ' + tone : '');
  });
  if (ref.latVal) {
    ref.latVal.textContent = ms != null ? fmtMs(ms) : '—';
    ref.latVal.className = 'svc-lat-val' + (ms != null && ms > 300 ? ' is-warn' : (ms == null ? ' is-idle' : ''));
  }
}

function renderStatus(ref, svc) {
  const st = deriveState(svc);
  ref.led.classList.remove('state-ok', 'state-down', 'state-degraded', 'state-unknown');
  ref.led.classList.add(st.led);
  ref.led.classList.toggle('is-lit', st.lit);
  ref.stateText.textContent = st.word;
  ref.stateText.title = st.title || '';
  if (ref.row && ref.row.classList) {
    ref.row.classList.toggle('is-blade-ok', st.blade === 'ok');
    ref.row.classList.toggle('is-blade-down', st.blade === 'down');
    ref.row.classList.toggle('is-blade-idle', st.blade === 'idle');
  }
  /* 延迟只在 up 时显示；down / idle 一律 —（连接被拒的耗时不冒充延迟）。 */
  if (ref.latVal) {
    updateLatMeter(ref, svc);
  } else {
    ref.lat.textContent = svc.up && typeof svc.latencyMs === 'number' ? fmtMs(svc.latencyMs) : '—';
  }
}

/**
 * 动作声明：完全取后端 actions[]，只做形状过滤与 style 缺省；不再从静态 fallback 补齐。
 * 后端不下发可执行声明时，该行按钮保持 disabled，而不是猜路径。
 */
function resolveDecls(svcActions) {
  const remote = Array.isArray(svcActions) ? svcActions : [];
  return remote
    .filter((d) => d && typeof d === 'object' && typeof d.id === 'string' && typeof d.path === 'string')
    .map((d) => ({ ...d, style: d.style || 'ghost' }));
}

/* ------------------------------------------------------------------ */
/* 样式注入：仓内无 _shared CSS 通道，幂等挂一条内联 <style>；颜色只取既有变量。 */
/* ------------------------------------------------------------------ */

const SVC_CSS = [
  '/* 服务控制重设计（2026-11-18）：单主按钮 + ⋯ 菜单 + 弹层；不写 ui/styles.css。 */',
  '.svc-row-actions { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }',
  '.svc-menu { position: relative; flex: none; display: inline-flex; }',
  '.ro-action .svc-menu-btn { width: 26px; padding: 0 4px; flex: none; }',
  '.svc-menu-pop {',
  '  position: absolute; right: 0; top: calc(100% + 6px); z-index: 30; min-width: 124px;',
  '  padding: 4px 0; border: 1px solid var(--line-strong); background: var(--surface);',
  '  box-shadow: none;',
  '}',
  '.svc-menu-pop[hidden] { display: none; }',
  '.svc-menu:has(.svc-menu-pop:not([hidden])) { z-index: 40; }',
  '.readout-row:has(.svc-menu-pop:not([hidden])) { position: relative; z-index: 40; }',
  '.svc-menu-item {',
  '  display: block; width: 100%; height: 30px; padding: 0 12px; border: 0; background: none;',
  '  color: var(--text); font: 12px/20px var(--font-mono); text-align: left; cursor: pointer;',
  '}',
  '.svc-menu-item + .svc-menu-item { border-top: 1px solid var(--line); }',
  '.svc-menu-item:hover:not(:disabled) { background: var(--hover); color: var(--led-hi); }',
  '.svc-menu-item:disabled { color: var(--fg-3); cursor: default; }',
  '.svc-modal-backdrop {',
  '  position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center;',
  '  padding: 24px; background: rgba(0,0,0,.55);',
  '}',
  '.svc-modal {',
  '  width: min(380px, 100%); border: 1px solid var(--line-strong); border-left: 2px solid var(--led);',
  '  background: var(--surface); padding: 16px;',
  '}',
  '.svc-modal.is-danger { border-left-color: var(--bad); }',
  '.svc-modal-title { font-family: var(--font-strong); letter-spacing: .04em; color: var(--fg); margin-bottom: 8px; }',
  '.svc-modal-conseq { font: 12px/1.6 var(--font-mono); color: var(--fg-2); margin-bottom: 14px; }',
  '.svc-modal-actions { display: flex; justify-content: flex-end; gap: 8px; }',
  '.svc-slow-tag { color: var(--warn); font: 11px/1 var(--font-mono); margin-left: 6px; }',
  '.svc-warn-tag { color: var(--warn); font: 11px/1 var(--font-mono); margin-left: auto; padding-right: 8px; white-space: nowrap; }',
  '.svc-card-head { flex-wrap: wrap; gap: 8px; }',
  '.svc-card-body { overflow-x: auto; }',
  '.ro-action .setting-hint { white-space: nowrap; flex-shrink: 0; }',
].join('\n');

function ensureSvcStyle() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('svc-control-style')) return;
  const style = document.createElement('style');
  style.id = 'svc-control-style';
  style.textContent = SVC_CSS;
  document.head.appendChild(style);
}

/* ------------------------------------------------------------------ */
/* 弹层确认：标题 + 按服务定制的后果文案 + 明确动词主按钮 + 取消；点一次即执行。 */
/* ------------------------------------------------------------------ */

/**
 * 打开确认弹层，resolve(true)=确认执行，resolve(false)=取消（取消零请求）。
 * 主按钮文案是明确动词（停止 / 重启），不写「确认」；settled 闸门保证一次点击只 resolve 一次。
 */
function openModal(state, { title, conseq, verb, danger }) {
  ensureSvcStyle();
  const ui = state.ctx.ui;
  const backdrop = ui.el('div', 'svc-modal-backdrop');
  const box = ui.el('div', 'svc-modal' + (danger ? ' is-danger' : ''));
  const titleEl = ui.el('div', 'svc-modal-title', title);
  const conseqEl = ui.el('div', 'svc-modal-conseq', conseq || '');
  const actions = ui.el('div', 'svc-modal-actions');
  const cancelBtn = ui.el('button', 'opt-btn is-ghost', '取消');
  cancelBtn.type = 'button';
  const okBtn = ui.el('button', 'opt-btn ' + (danger ? 'is-danger' : 'is-primary'), verb);
  okBtn.type = 'button';
  actions.appendChild(cancelBtn);
  actions.appendChild(okBtn);
  box.appendChild(titleEl);
  box.appendChild(conseqEl);
  box.appendChild(actions);
  backdrop.appendChild(box);
  document.body.appendChild(backdrop);

  return new Promise((resolve) => {
    let settled = false;
    const close = (val) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      resolve(val);
    };
    const onKey = (e) => {
      if (e && e.key === 'Escape') close(false);
    };
    okBtn.addEventListener('click', () => close(true));
    cancelBtn.addEventListener('click', () => close(false));
    backdrop.addEventListener('mousedown', (e) => {
      if (e && e.target === backdrop) close(false);
    });
    document.addEventListener('keydown', onKey);
    okBtn.focus();
  });
}

function consequenceFor(svcId, action) {
  const entry = CONSEQUENCES[svcId];
  return (entry && entry[action]) || '';
}

/* ------------------------------------------------------------------ */
/* 行渲染：主按钮 + ⋯ 菜单；状态约束可用性；慢 / 期望态标签。 */
/* ------------------------------------------------------------------ */

function closeMenu(state, ref) {
  if (ref && ref.pop) ref.pop.hidden = true;
  if (state.openMenu === ref) state.openMenu = null;
}

function toggleMenu(state, ref) {
  const willOpen = ref.pop.hidden;
  closeMenu(state, null);
  ref.pop.hidden = !willOpen;
  if (willOpen) state.openMenu = ref;
}

function applyTags(ref, svc) {
  /* up 但延迟缺失或 >1000ms → 状态词后补「· 慢」；状态令牌仍走既有 state-* 类，不新增色值。 */
  const slow = !!svc.up && (typeof svc.latencyMs !== 'number' || svc.latencyMs > 1000);
  ref.slowTag.textContent = slow ? '· 慢' : '';
  ref.slowTag.title = slow ? '延迟缺失或超过 1000ms' : '';
  /* 期望态与现状不一致：desired=down 但仍 up → 行尾 ⚠ 期望=down。 */
  const warn = svc.desired === 'down' && !!svc.up;
  ref.warnTag.textContent = warn ? `⚠ 期望=${svc.desired}` : '';
  ref.warnTag.title = warn ? '期望态与运行态不一致' : '';
}

/** 按最新快照刷新行内按钮可用性与文案；busy 期间整行禁用。external 行无按钮，只刷状态标签。 */
function applyRow(state, ref, svc) {
  ref.svcUp = !!svc.up;
  renderStatus(ref, svc);
  applyTags(ref, svc);
  if (!ref.primary) return;

  const up = !!svc.up;
  const decl = up
    ? (ref.declById.get('stop') || ref.declById.get('shutdown'))
    : ref.declById.get('start');
  const rowBusy = !!ref.busy || !!state.busyAll;

  ref.primary.textContent = up ? '停止' : '启动';
  ref.primary.className = 'opt-btn ' + (up ? 'is-danger' : 'is-start-outline');
  if (ref.actionsBox && ref.actionsBox.classList) {
    ref.actionsBox.classList.toggle('is-stop', up);
    ref.actionsBox.classList.toggle('is-start', !up);
  }
  ref.primary.disabled = !decl || rowBusy;
  ref.primary.title = ref.primary.disabled ? '当前状态不可用该动作' : '';

  const restartDecl = ref.declById.get('restart');
  ref.restartItem.disabled = !restartDecl || !up || rowBusy;
}

function buildRow(state, svc) {
  const ui = state.ctx.ui;
  const ref = makeReadoutRow(ui);
  ref.name.textContent = svc.label || svc.id;
  ref.addr.textContent = portsText(svc);
  ref.svcUp = !!svc.up;
  ref.busy = false;

  /* 延迟列升级为 A2 5 格微刻度延迟尺 + 等宽毫秒值（零 HTML 拼接）。 */
  const meter = ui.el('span', 'svc-lat-meter');
  const latCells = [];
  for (let i = 0; i < 5; i++) {
    const c = ui.el('span', 'svc-lat-cell');
    meter.appendChild(c);
    latCells.push(c);
  }
  const latVal = ui.el('span', 'svc-lat-val', '—');
  ref.lat.textContent = '';
  ref.lat.appendChild(meter);
  ref.lat.appendChild(latVal);
  ref.latCells = latCells;
  ref.latVal = latVal;

  /* 状态列：LED + 状态词 + 慢标签；期望警示标签挂动作列尾部。 */
  ref.slowTag = ui.el('span', 'svc-slow-tag');
  ref.stateCell.appendChild(ref.slowTag);
  ref.warnTag = ui.el('span', 'svc-warn-tag');

  if (svc.managed === false || modeOf(svc) === 'external') {
    /* 只读行：只显示状态 + 小字「外部管理」，不渲染按钮、不占回执槽。 */
    ref.actions.appendChild(ui.el('span', 'setting-hint', '外部管理'));
    ref.actions.appendChild(ref.warnTag);
  } else {
    const bind = bindOf(svc);
    const decls = resolveDecls(svc.actions);
    ref.declById = new Map(decls.map((d) => [d.id, d]));
    ref.bind = bind;

    const actionsBox = ui.el('span', 'svc-row-actions is-split is-start');
    ref.actionsBox = actionsBox;

    const primary = ui.el('button', 'opt-btn is-ghost', '启动');
    primary.type = 'button';
    actionsBox.appendChild(primary);
    ref.primary = primary;

    const menuWrap = ui.el('span', 'svc-menu');
    const menuBtn = ui.el('button', 'svc-menu-btn opt-btn is-ghost', '⋯');
    menuBtn.type = 'button';
    menuBtn.title = '更多操作';
    const pop = ui.el('span', 'svc-menu-pop');
    pop.hidden = true;
    const restartItem = ui.el('button', 'svc-menu-item', '重启');
    restartItem.type = 'button';
    const logItem = ui.el('button', 'svc-menu-item', '查看日志');
    logItem.type = 'button';
    pop.appendChild(restartItem);
    pop.appendChild(logItem);
    menuWrap.appendChild(menuBtn);
    menuWrap.appendChild(pop);
    actionsBox.appendChild(menuWrap);
    ref.pop = pop;
    ref.restartItem = restartItem;

    ref.actions.appendChild(actionsBox);

    const slot = ui.el('span', 'svc-status');
    slot.setAttribute('aria-live', 'polite');
    ref.actions.appendChild(slot);
    ref.actions.appendChild(ref.warnTag);
    state.resultEls[svc.id] = slot;

    primary.addEventListener('click', () => void onPrimaryClick(state, ref));
    menuBtn.addEventListener('click', (e) => {
      if (e) e.stopPropagation();
      toggleMenu(state, ref);
    });
    restartItem.addEventListener('click', () => void onRestartClick(state, ref));
    logItem.addEventListener('click', () => openLog(state));
  }

  /* 行不直接挂顶层 body：由 placeRow 放进宿主卡 / 分组卡 / 分区卡。 */
  return ref;
}

/** 行结构指纹：managed/mode/属主/token 族/动作声明变化时整行重建，避免沿用旧按钮或旧 token 绑定。 */
function rowSignature(svc) {
  return JSON.stringify({
    label: svc.label || null,
    host: svc.host || null,
    ports: Array.isArray(svc.ports) ? svc.ports : [],
    managed: svc.managed !== false,
    mode: svc.mode || null,
    ownerPlugin: svc.ownerPlugin || null,
    tokenFamily: svc.tokenFamily || null,
    includeInBatch: svc.includeInBatch !== false,
    actions: Array.isArray(svc.actions) ? svc.actions : [],
  });
}

/** 移除已不在 services[] 或结构已变的行，同时清掉其回执缓存与菜单句柄。 */
function dropRow(state, id) {
  const ref = state.rows[id];
  if (!ref) return;
  if (state.openMenu === ref) state.openMenu = null;
  try { ref.row.remove(); } catch { /* DOM 已脱离也不阻断 */ }
  delete state.rows[id];
  if (state.resultEls) delete state.resultEls[id];
  if (state.resultParts) delete state.resultParts[id];
}

function upsertRow(state, svc) {
  const signature = rowSignature(svc);
  let ref = state.rows[svc.id];
  if (ref && ref.signature !== signature) {
    dropRow(state, svc.id);
    ref = null;
  }
  if (!ref) {
    ref = buildRow(state, svc);
    ref.signature = signature;
    state.rows[svc.id] = ref;
  }
  ref.svc = svc;
  applyRow(state, ref, svc);
}

/** 行集合与 services[] 严格对齐：删除消失行、重建结构变化行、按统一顺序重排 DOM。 */
function syncRows(state, services) {
  const ordered = orderedServices(services);
  const live = new Set(ordered.map((svc) => svc.id));
  Object.keys(state.rows).forEach((id) => {
    if (!live.has(id)) dropRow(state, id);
  });
  ordered.forEach((svc) => upsertRow(state, svc));
  /* appendChild 对已存在节点是移动：按顺序逐个追加到所属分组容器（或 loose 区）尾部。 */
  ordered.forEach((svc) => {
    const ref = state.rows[svc.id];
    if (ref) placeRow(state, ref, svc, ordered);
  });
}

/* ------------------------------------------------------------------ */
/* 自定义分组：分区渲染、组级一键操作、分组写操作与编辑弹层（C5/C6）。
   归属关系纯前端 join：groups[].members × services[].id；组级目标刻意忽略
   includeInBatch（显式归组的 tts/vivian 可随组），硬排除 tars 与 managed===false。 */
/* ------------------------------------------------------------------ */

function orderedGroups(groups) {
  return [...(Array.isArray(groups) ? groups : [])].sort((a, b) => {
    const oa = Number.isFinite(Number(a.order)) ? Number(a.order) : 0;
    const ob = Number.isFinite(Number(b.order)) ? Number(b.order) : 0;
    return oa - ob;
  });
}

function rebuildMemberOf(state) {
  state.memberOf = new Map();
  orderedGroups(state.groups).forEach((g) => {
    (Array.isArray(g.members) ? g.members : []).forEach((m) => {
      if (typeof m === 'string' && m !== 'tars' && !state.memberOf.has(m)) state.memberOf.set(m, g.id);
    });
  });
}

/** 组级目标：成员映射到当前行，只留受控且非 tars；忽略 includeInBatch。 */
function groupTargets(state, group) {
  return (Array.isArray(group.members) ? group.members : [])
    .map((id) => state.svcMap[id])
    .filter((svc) => svc && svc.managed === true && svc.id !== 'tars');
}

function declForSvc(state, svc, ref, action) {
  const declById = ref && ref.declById
    ? ref.declById
    : new Map(resolveDecls(svc.actions).map((d) => [d.id, d]));
  if (action === 'start') return declById.get('start');
  if (action === 'stop') return declById.get('stop') || declById.get('shutdown');
  if (action === 'restart') return declById.get('restart');
  return null;
}

function placeRow(state, ref, svc, orderedList) {
  /* A 方案：tars 进宿主卡；组内进行分组卡；其余按受控 / 外部只读分进两张分区卡。 */
  let parent;
  if (svc.id === 'tars') {
    parent = state.hostCard ? state.hostCard.body : state.body;
  } else {
    const gid = state.memberOf.get(svc.id);
    if (gid && state.groupWrap[gid]) {
      parent = state.groupWrap[gid].body;
    } else {
      const external = svc.managed === false || modeOf(svc) === 'external';
      const target = external ? state.externalWrap : state.controlledWrap;
      parent = target ? target.body : state.body;
    }
  }
  /* 仅在父节点或相对顺序变化时才移动 DOM，防止 3s 轮询反复重挂载节点导致闪动与无谓重排。 */
  if (ref.row.parentNode !== parent) {
    parent.appendChild(ref.row);
    return;
  }
  if (Array.isArray(orderedList) && parent.children) {
    const curRows = Array.from(parent.children).filter((c) => c && c.classList && c.classList.contains('readout-row'));
    const curIdx = curRows.indexOf(ref.row);
    const sameParentSvc = orderedList.filter((s) => {
      if (s.id === 'tars') return parent === (state.hostCard ? state.hostCard.body : state.body);
      const gid = state.memberOf.get(s.id);
      if (gid && state.groupWrap[gid]) return parent === state.groupWrap[gid].body;
      const ext = s.managed === false || modeOf(s) === 'external';
      return parent === ((ext ? state.externalWrap : state.controlledWrap)?.body || state.body);
    });
    const desiredIdx = sameParentSvc.findIndex((s) => s.id === svc.id);
    if (curIdx !== desiredIdx && desiredIdx >= 0) {
      parent.appendChild(ref.row);
    }
  }
}

/* ------------------------------------------------------------------ */
/* A 方案（2026-11-23）：分层卡片容器 ----------------------------------
   body 顺序固定：宿主卡（tars）→ 自定义分组卡 → 受控散落分区 → 外部接入分区；
   每张卡自带列头（宿主卡不放列头），tars 行绝不插到任何 readout-head 之上。 */
/* ------------------------------------------------------------------ */

function cardHead(ui, spec) {
  const head = ui.el('div', 'svc-card-head');
  const idBox = ui.el('span', 'svc-card-id');
  const led = ui.el('span', 'led state-unknown');
  const name = ui.el('span', 'svc-card-title', spec && spec.title ? spec.title : '');
  const meta = ui.el('span', 'svc-card-meta');
  idBox.appendChild(led);
  idBox.appendChild(name);
  idBox.appendChild(meta);
  head.appendChild(idBox);
  const actions = ui.el('span', 'svc-card-actions');
  head.appendChild(actions);
  return { head, led, name, meta, actions };
}

/** 卡头汇总徽章：全 up → 绿灯；其余灰灯；计数文本 n/N up。 */
function setCardTally(card, up, total) {
  if (!card || !card.refs || !card.refs.led) return;
  const n = Number(total) || 0;
  const u = Number(up) || 0;
  const ok = n > 0 && u === n;
  card.refs.led.classList.remove('state-ok', 'state-down', 'state-unknown');
  card.refs.led.classList.add(ok ? 'state-ok' : 'state-unknown');
  card.refs.led.classList.toggle('is-lit', ok);
  card.refs.meta.textContent = u + '/' + n + ' up';
}

/** 宿主卡：TARS 面板 3210 自成一条顶部卡片，不参与列头对齐，也不与任何表头倒挂。 */
function createHostCard(state) {
  const ui = state.ctx.ui;
  const wrap = ui.el('div', 'svc-card svc-host-card');
  const panelPort = (typeof window !== 'undefined' && window.location && window.location.port) ? window.location.port : '3210';
  const h = cardHead(ui, { title: '控制台宿主 · TARS 面板 :' + panelPort });
  h.meta.textContent = '宿主自身 · 不参与批量';
  h.meta.title = '3210 是本控制台端口；停止即面板退出';
  const body = ui.el('div', 'svc-card-body svc-host-body');
  wrap.appendChild(h.head);
  wrap.appendChild(body);
  return { wrap, head: h.head, body, refs: { led: h.led, name: h.name, meta: h.meta } };
}

/** 分区卡：受控散落服务 / 外部只读探活各一张；0 项时由 syncLooseWraps 整卡摘除。 */
function createSectionCard(state, kind) {
  const ui = state.ctx.ui;
  const external = kind === 'external';
  const wrap = ui.el('div', 'svc-card svc-section svc-section--' + kind);
  const h = cardHead(ui, { title: external ? '外部接入（只读探活）' : '按需 / 独立受控服务' });
  if (external) {
    const tag = ui.el('span', 'svc-card-tag', '外部管理 · 只读');
    tag.title = '由外部进程或远端主机管理，面板只探活、不启停';
    h.head.appendChild(tag);
  }
  const body = ui.el('div', 'svc-card-body svc-section-body');
  body.appendChild(makeReadoutHead(ui));
  wrap.appendChild(h.head);
  wrap.appendChild(body);
  return { wrap, head: h.head, body, kind, refs: { led: h.led, name: h.name, meta: h.meta } };
}

/** 分组卡：卡头只露 启动/停止/重启 + ⋯ 管理菜单 + 固定回执槽；卡体自带列头。 */
function createGroupWrap(state, group) {
  const ui = state.ctx.ui;
  const wrap = ui.el('div', 'svc-card svc-group');
  const h = cardHead(ui, { title: group.name });
  const actionsBox = ui.el('span', 'svc-group-actions');
  const slot = ui.el('span', 'svc-status');
  slot.setAttribute('aria-live', 'polite');

  const mkBtn = (label, cls) => {
    const b = ui.el('button', 'opt-btn ' + cls, label);
    b.type = 'button';
    actionsBox.appendChild(b);
    return b;
  };
  const startBtn = mkBtn('启动', 'is-start-outline');
  const stopBtn = mkBtn('停止', 'is-danger');
  const restartBtn = mkBtn('重启', 'is-warn');

  const menuWrap = ui.el('span', 'svc-menu svc-group-menu');
  const menuBtn = ui.el('button', 'svc-menu-btn opt-btn is-ghost', '⋯');
  menuBtn.type = 'button';
  menuBtn.title = '分组管理：编辑 / 上移 / 下移 / 删除';
  const pop = ui.el('span', 'svc-menu-pop');
  pop.hidden = true;
  const mkItem = (label) => {
    const b = ui.el('button', 'svc-menu-item', label);
    b.type = 'button';
    pop.appendChild(b);
    return b;
  };
  const editItem = mkItem('编辑');
  const upItem = mkItem('上移');
  const downItem = mkItem('下移');
  const delItem = mkItem('删除');
  menuWrap.appendChild(menuBtn);
  menuWrap.appendChild(pop);
  actionsBox.appendChild(menuWrap);
  actionsBox.appendChild(slot);
  h.actions.appendChild(actionsBox);

  const body = ui.el('div', 'svc-card-body svc-group-body');
  body.appendChild(makeReadoutHead(ui));
  wrap.appendChild(h.head);
  wrap.appendChild(body);

  const card = {
    wrap, head: h.head, body, parts: [], busy: false, pop,
    refs: {
      led: h.led, name: h.name, meta: h.meta, count: h.meta, slot, startBtn, stopBtn, restartBtn,
      menuBtn, pop, editItem, upItem, downItem, delItem,
    },
  };

  menuBtn.addEventListener('click', (e) => {
    if (e) e.stopPropagation();
    toggleMenu(state, card);
  });
  startBtn.addEventListener('click', () => { closeMenu(state, card); void invokeGroupAction(state, group.id, 'start'); });
  stopBtn.addEventListener('click', () => { closeMenu(state, card); void invokeGroupAction(state, group.id, 'stop'); });
  restartBtn.addEventListener('click', () => { closeMenu(state, card); void invokeGroupAction(state, group.id, 'restart'); });
  editItem.addEventListener('click', () => { closeMenu(state, card); openGroupEditor(state, group); });
  upItem.addEventListener('click', () => { closeMenu(state, card); void moveGroup(state, group.id, -1); });
  downItem.addEventListener('click', () => { closeMenu(state, card); void moveGroup(state, group.id, 1); });
  delItem.addEventListener('click', () => { closeMenu(state, card); void deleteGroup(state, group.id); });

  return card;
}

function setGroupSlot(state, groupId, ok, text) {
  const w = state.groupWrap[groupId];
  if (!w) return;
  state.groupParts[groupId] = state.groupParts[groupId] || [];
  writeStatusSlot(w.refs.slot, state.groupParts[groupId], ok, text);
}

function refreshGroupHead(state, group) {
  const w = state.groupWrap[group.id];
  if (!w) return;
  const groups = orderedGroups(state.groups);
  const idx = groups.findIndex((g) => g.id === group.id);
  const targets = groupTargets(state, group);
  const up = targets.filter((t) => t.up).length;
  w.refs.name.textContent = group.name;
  setCardTally(w, up, targets.length);
  const busy = w.busy || !!state.busyAll;
  const empty = targets.length === 0;
  w.refs.startBtn.disabled = busy || empty;
  w.refs.stopBtn.disabled = busy || empty;
  w.refs.restartBtn.disabled = busy || empty;
  w.refs.menuBtn.disabled = busy;
  w.refs.editItem.disabled = busy;
  w.refs.delItem.disabled = busy;
  w.refs.upItem.disabled = busy || idx <= 0;
  w.refs.downItem.disabled = busy || idx < 0 || idx >= groups.length - 1;
  if (empty && !state.groupParts[group.id]) {
    w.refs.slot.textContent = '无可操作受控服务';
    w.refs.slot.title = '组内没有受控且可执行的服务';
  }
}

function setGroupBusy(state, groupId, busy) {
  const w = state.groupWrap[groupId];
  if (!w) return;
  w.busy = busy;
  if (busy) state.groupBusy.add(groupId); else state.groupBusy.delete(groupId);
  const group = state.groups.find((g) => g.id === groupId);
  if (group) refreshGroupHead(state, group);
}

function syncGroupWraps(state) {
  closeMenu(state, null);
  const groups = orderedGroups(state.groups);
  const known = new Set(groups.map((g) => g.id));
  Object.keys(state.groupWrap).forEach((id) => {
    if (!known.has(id)) {
      try { state.groupWrap[id].wrap.remove(); } catch { /* 已脱离 */ }
      delete state.groupWrap[id];
      delete state.groupParts[id];
    }
  });
  groups.forEach((g) => {
    let w = state.groupWrap[g.id];
    if (!w) {
      w = createGroupWrap(state, g);
      state.groupWrap[g.id] = w;
    }
    refreshGroupHead(state, g);
  });
}

/** 未分组服务分两张卡：受控（可启停）与外部只读探活；某张 0 项时整卡摘除，不留空卡。 */
function syncLooseWraps(state, services) {
  const grouped = new Set(state.memberOf.keys());
  const list = Array.isArray(services) ? services : [];
  const loose = list.filter((s) => s && s.id !== 'tars' && !grouped.has(s.id));
  const isExternal = (s) => s.managed === false || modeOf(s) === 'external';
  const external = loose.filter((s) => isExternal(s));
  const controlled = loose.filter((s) => !isExternal(s));

  const ensure = (key, kind, entries) => {
    if (entries.length === 0) {
      const cur = state[key];
      if (cur) {
        try { cur.wrap.remove(); } catch { /* 已脱离文档也照常清引用 */ }
        state[key] = null;
      }
      return;
    }
    if (!state[key]) state[key] = createSectionCard(state, kind);
    setCardTally(state[key], entries.filter((s) => s.up).length, entries.length);
  };
  ensure('controlledWrap', 'controlled', controlled);
  ensure('externalWrap', 'external', external);
}
/** 宿主卡徽章跟随 tars 行实时状态（tars 行缺失时按 0/0 灰灯）。 */
function refreshHostCard(state) {
  if (!state.hostCard) return;
  const tars = state.svcMap && state.svcMap.tars;
  setCardTally(state.hostCard, tars && tars.up ? 1 : 0, tars ? 1 : 0);
}

function syncLayout(state, services) {
  syncGroupWraps(state);
  syncLooseWraps(state, services);
  syncRows(state, services);
  /* 卡序统一：宿主卡 → 分组卡（按 order）→ 受控分区 → 外部接入分区。
     行在各自卡体内移动，不影响卡序；tars 行不再被插到任何列头之上。 */
  const order = [];
  if (state.hostCard) order.push(state.hostCard.wrap);
  orderedGroups(state.groups).forEach((g) => {
    const w = state.groupWrap[g.id];
    if (w) order.push(w.wrap);
  });
  if (state.controlledWrap) order.push(state.controlledWrap.wrap);
  if (state.externalWrap) order.push(state.externalWrap.wrap);
  order.forEach((el, idx) => {
    if (!state.body.children || state.body.children[idx] !== el) {
      state.body.appendChild(el);
    }
  });
  refreshHostCard(state);
}
/** 分组写操作：签 system/system 一次性 token → POST /api/system/service-groups，业务码透传；token 不落存储。 */
async function postGroupWrite(state, payload) {
  let token = null;
  try {
    const tok = await withHardTimeout(
      state.ctx.api.post('/api/tokens', { pluginId: 'system', action: 'system' }, { passthroughErrors: true }),
      45_000,
    );
    if (!tok || tok.ok === false || !tok.token) return { ok: false, error: 'token_failed' };
    token = tok.token;
    return await state.ctx.api.post('/api/system/service-groups', payload, {
      token, timeoutMs: 20_000, passthroughErrors: true,
    });
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'invoke_failed' };
  } finally {
    token = null;
  }
}

/** 写成功后仅以后端回包 groups 对齐本地快照；失败保留快照不动。 */
function applyGroupsSnapshot(state, res) {
  if (res && res.ok === true && Array.isArray(res.groups)) state.groups = res.groups;
}

async function invokeGroupAction(state, groupId, action) {
  const group = state.groups.find((g) => g.id === groupId);
  if (!group) return;
  const targets = groupTargets(state, group);
  const actionable = targets.filter((svc) => (action === 'start' ? !svc.up : !!svc.up));
  const verb = action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启';

  if (actionable.length === 0) {
    const msg = action === 'start' ? '✓ 均已在运行' : '✓ 均未运行';
    setGroupSlot(state, groupId, true, msg);
    return;
  }

  if (action !== 'start') {
    const names = actionable.map((s) => s.label || s.id).join('、');
    const allowed = await openModal(state, {
      title: `组「${group.name}」${verb} ${actionable.length} 个服务？`,
      conseq: `将依次${verb}：${names}`,
      verb,
      danger: action === 'stop',
    });
    if (!allowed) return;
  }

  setGroupBusy(state, groupId, true);
  let okCount = 0;
  const failures = [];
  for (let i = 0; i < actionable.length; i++) {
    const svc = actionable[i];
    const label = svc.label || svc.id;
    setGroupSlot(state, groupId, null, `执行中 (${i + 1}/${actionable.length}) ${label}`);
    const ref = state.rows[svc.id];
    const decl = declForSvc(state, svc, ref, action);
    if (!decl) {
      failures.push({ label, text: '无可执行声明' });
      continue;
    }
    const bind = bindOf(svc);
    const res = await invokeAction(state, svc, decl, bind, ref);
    if (res && res.ok === true) okCount++;
    else failures.push({ label, text: (res && res.text) || '失败' });
  }
  const total = actionable.length;
  if (failures.length === 0) {
    setGroupSlot(state, groupId, true, `${okCount}/${total} 成功`);
  } else {
    const failDesc = failures.map((f) => `${f.label} 失败：${f.text}`).join(' · ');
    setGroupSlot(state, groupId, false, `${okCount}/${total} 成功 · ${failDesc}`);
  }
  setGroupBusy(state, groupId, false);
}

async function deleteGroup(state, groupId) {
  const group = state.groups.find((g) => g.id === groupId);
  if (!group) return;
  const allowed = await openModal(state, {
    title: `删除分组「${group.name}」？`,
    conseq: '组内服务将回到各组下方的其他服务区，不会停止任何服务。',
    verb: '删除',
    danger: true,
  });
  if (!allowed) return;
  const res = await postGroupWrite(state, { action: 'delete', id: groupId });
  if (res && res.ok === true) {
    applyGroupsSnapshot(state, res);
    void refresh(state);
  } else {
    setGroupSlot(state, groupId, false, humanizeError(res));
  }
}

async function moveGroup(state, groupId, dir) {
  const groups = orderedGroups(state.groups);
  const idx = groups.findIndex((g) => g.id === groupId);
  const to = idx + dir;
  if (idx < 0 || to < 0 || to >= groups.length) return;
  closeMenu(state, null);
  const swapped = groups.slice();
  const tmp = swapped[idx]; swapped[idx] = swapped[to]; swapped[to] = tmp;
  const res = await postGroupWrite(state, { action: 'reorder', order: swapped.map((g) => g.id) });
  if (!(res && res.ok === true)) {
    showBulkNote(state, false, humanizeError(res));
    return;
  }
  applyGroupsSnapshot(state, res);
  void refresh(state);
}

/** 新建/编辑分组弹层：挂 document.body；打开期间 state.editing=true，轮询不销毁、不重置表单。 */
function openGroupEditor(state, existing) {
  if (state.editing) return;
  state.editing = true;
  const ui = state.ctx.ui;
  closeMenu(state, null);

  const backdrop = ui.el('div', 'svc-modal-backdrop');
  const box = ui.el('div', 'svc-modal svc-group-editor');
  const titleEl = ui.el('div', 'svc-modal-title', existing ? `编辑分组「${existing.name}」` : '新建分组');
  const nameLabel = ui.el('div', 'svc-group-editor-label', '分组名');
  const nameInput = ui.el('input', 'svc-group-editor-name-input');
  nameInput.type = 'text';
  nameInput.maxLength = '24';
  if (existing) nameInput.value = existing.name;

  const list = ui.el('div', 'svc-group-editor-list');
  const availIds = (Array.isArray(state.available) ? state.available : []).filter((id) => {
    const svc = state.svcMap[id];
    return svc && svc.managed === true && svc.id !== 'tars';
  });
  const otherGroupOf = new Map();
  state.groups.forEach((g) => {
    if (existing && g.id === existing.id) return;
    (Array.isArray(g.members) ? g.members : []).forEach((m) => otherGroupOf.set(m, g.name));
  });
  const checked = new Set(existing ? (Array.isArray(existing.members) ? existing.members : []) : []);
  const editorRows = availIds.map((id) => {
    const svc = state.svcMap[id];
    const row = ui.el('div', 'svc-group-editor-row');
    const chk = ui.el('input');
    chk.type = 'checkbox';
    chk.checked = checked.has(id);
    const name = ui.el('span', 'svc-group-editor-name', svc.label || id);
    const note = ui.el('span', 'svc-group-editor-note');
    const other = otherGroupOf.get(id);
    if (other) note.textContent = `现属：${other}，勾选将移入`;
    row.appendChild(chk); row.appendChild(name); row.appendChild(note);
    list.appendChild(row);
    return { id, chk, other };
  });

  const errEl = ui.el('div', 'svc-group-editor-error');
  const actions = ui.el('div', 'svc-modal-actions');
  const cancelBtn = ui.el('button', 'opt-btn is-ghost', '取消');
  cancelBtn.type = 'button';
  const saveBtn = ui.el('button', 'opt-btn is-primary', existing ? '保存' : '创建');
  saveBtn.type = 'button';
  actions.appendChild(cancelBtn);
  actions.appendChild(saveBtn);
  box.appendChild(titleEl);
  box.appendChild(nameLabel);
  box.appendChild(nameInput);
  box.appendChild(list);
  box.appendChild(errEl);
  box.appendChild(actions);
  backdrop.appendChild(box);
  document.body.appendChild(backdrop);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
    state.editing = false;
  };
  const onKey = (e) => { if (e && e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
  cancelBtn.addEventListener('click', close);
  nameInput.focus();

  saveBtn.addEventListener('click', () => void save());

  async function save() {
    const name = (nameInput.value || '').trim();
    if (!name) { errEl.textContent = '分组名不能为空'; return; }
    const members = editorRows.filter((r) => r.chk.checked).map((r) => r.id);
    const reassign = editorRows.some((r) => r.chk.checked && r.other);
    const payload = existing
      ? { action: 'update', id: existing.id, name, members, reassign }
      : { action: 'create', name, members, reassign };
    saveBtn.disabled = true;
    const res = await postGroupWrite(state, payload);
    if (res && res.ok === true) {
      applyGroupsSnapshot(state, res);
      close();
      void refresh(state);
      return;
    }
    saveBtn.disabled = false;
    let msg = humanizeError(res);
    if (Array.isArray(res && res.conflicts) && res.conflicts.length) {
      msg += '：' + res.conflicts.map((c) => `${c.member}（${c.groupName}）`).join('、');
    }
    errEl.textContent = msg;
  }
}

/** 查看日志：跳到控制台页（ctx.go 由壳层注入；缺失则不动作）。 */
function openLog(state) {
  if (state.openMenu) closeMenu(state, state.openMenu);
  if (state.ctx && typeof state.ctx.go === 'function') {
    try { state.ctx.go('console'); } catch { /* 导航失败不阻断 */ }
  }
}

async function onPrimaryClick(state, ref) {
  if (ref.busy || state.busyAll) return;
  const svc = ref.svc || {};
  const up = !!svc.up;
  const decl = up
    ? (ref.declById.get('stop') || ref.declById.get('shutdown'))
    : ref.declById.get('start');
  if (!decl) return;

  /* 启动免确认；停止弹层确认一次。 */
  if (up) {
    const allowed = await openModal(state, {
      title: `停止 ${svc.label || svc.id}？`,
      conseq: consequenceFor(svc.id, 'stop'),
      verb: '停止',
      danger: true,
    });
    if (!allowed) return;
  }
  await invokeAction(state, svc, decl, ref.bind, ref);
}

async function onRestartClick(state, ref) {
  if (ref.busy || state.busyAll) return;
  const svc = ref.svc || {};
  const decl = ref.declById.get('restart');
  if (!decl || !svc.up) return;
  closeMenu(state, ref);
  const allowed = await openModal(state, {
    title: `重启 ${svc.label || svc.id}？`,
    conseq: consequenceFor(svc.id, 'restart'),
    verb: '重启',
    danger: false,
  });
  if (!allowed) return;
  await invokeAction(state, svc, decl, ref.bind, ref);
}

/** 执行：先签一次性 token，再打声明端点；真判 res.ok===false → 外挂红字错误码，绝不无条件报成功。 */
async function invokeAction(state, svc, decl, bind, ref) {
  if (ref) ref.busy = true;
  setRowResult(state, svc.id, null, decl.busyLabel || '执行中…');
  if (ref) applyRow(state, ref, svc);
  if (!bind || !decl.path) {
    const text = 'endpoint_not_declared';
    setRowResult(state, svc.id, false, text);
    if (ref) { ref.busy = false; applyRow(state, ref, svc); }
    return { ok: false, text };
  }
  let token = null;
  try {
    /* 动作超时与后端声明对齐：后端 actionTimeouts 经路由下发 timeoutMs（如 TTS 冷启动 210s）；
       缺省/非法兜底 45s，且不低于 45s 保险丝。api.post 与外层 withHardTimeout 同一阈值，
       保证慢启动期间按钮持续「执行中」禁用，不在 45s 假超时后重放点击撞 inflight。 */
    const actionTimeoutMs = Math.max(45_000, Number(decl.timeoutMs) || 45_000);
    /* token 族按属主门链绑定（bind.tokenFamily），不采用动作声明里可能错配的 family。 */
    const family = bind.tokenFamily;
    const tok = await withHardTimeout(
      state.ctx.api.post(
        '/api/tokens',
        { pluginId: bind.tokenPlugin, action: family },
        { passthroughErrors: true },
      ),
      45_000,
    );
    if (!tok || tok.ok === false || !tok.token) {
      const text = resultText(svc, decl, tok || { error: 'token_failed' });
      setRowResult(state, svc.id, false, text);
      return { ok: false, text };
    }
    token = tok.token;
    /* 服务类动作后端真耗时可达 20s+（启动探活端口），超时取 actionTimeoutMs；
       passthroughErrors:true 让 502/4xx 的业务错误体原样透出，不被压成通用 HTTP 状态。
       withHardTimeout 是第二层兜底：fetch 万一挂住不回，到点也释放 busy，不永久禁用。 */
    const res = await withHardTimeout(
      state.ctx.api.post(decl.path, decl.body || {}, {
        token,
        timeoutMs: actionTimeoutMs,
        passthroughErrors: true,
      }),
      actionTimeoutMs,
    );
    const ok = !!(res && res.ok === true);
    const text = resultText(svc, decl, res);
    setRowResult(state, svc.id, ok, text);

    /* tars 停止即本进程退出：不再排后续轮询，行内直接置 down，避免死页面上幽灵空转。 */
    if (svc.id === 'tars' && (decl.id === 'shutdown') && ok) {
      svc.up = false;
      refStop(state, svc.id);
    }
    return { ok, text };
  } catch (err) {
    const text = (err && err.message) || 'invoke_failed';
    setRowResult(state, svc.id, false, text);
    return { ok: false, text };
  } finally {
    token = null;
    if (ref) { ref.busy = false; applyRow(state, ref, svc); }
  }
}

/* ---- 总控：全部启动 / 全部重启；逐行进度，不只一个 toast ---- */

/** 回执：全成功逐家列 pid · 耗时；部分失败列成功数 + 每家错误码；接口未就绪回错误码。 */
function bulkResultText(decl, res) {
  if (!res || res.ok !== true) {
    return humanizeError(res);
  }
  const results = Array.isArray(res.results) ? res.results : [];
  if (!results.length) return decl.label + '：无结果';
  const okList = results.filter((r) => r && r.ok === true);
  const failList = results.filter((r) => !(r && r.ok === true));
  if (failList.length === 0) {
    const parts = results.map((r) => {
      const seg = [String(r.id)];
      if (r.pid != null) seg.push('pid ' + r.pid);
      if (r.elapsedMs != null) seg.push(fmtMs(r.elapsedMs));
      if (r.already === true) seg.push('跳过');
      return seg.join(' ');
    });
    return decl.label + ' ' + okList.length + '/' + results.length + ' · ' + parts.join(' ｜ ');
  }
  const failDesc = failList.map((r) => String(r.id) + ' 失败：' + humanizeError(r, r.id));
  return okList.length + '/' + results.length + ' 成功 · ' + failDesc.join(' · ');
}

function showBulkNote(state, ok, text) {
  const slot = state.bulkNote;
  if (!slot) return;
  state.bulkParts = state.bulkParts || [];
  writeStatusSlot(slot, state.bulkParts, ok, text);
}

/** 批量执行中：总控按钮 + 各行主按钮 / 菜单项整组禁用。 */
function setBulkBusy(state, busy, note) {
  state.busyAll = busy;
  (state.bulkButtons || []).forEach((btn) => { btn.disabled = busy; });
  Object.values(state.rows || {}).forEach((ref) => {
    if (ref.primary) applyRow(state, ref, ref.svc || {});
  });
  Object.keys(state.groupWrap || {}).forEach((id) => {
    const group = (state.groups || []).find((g) => g.id === id);
    if (group) refreshGroupHead(state, group);
  });
  if (note != null) showBulkNote(state, null, note);
}

/** 批量逐项落槽：成功 ✓ / 跳过（already）/ 失败 ✕，逐行可见进度。 */
function writeBulkRowResults(state, results, targets) {
  const list = Array.isArray(results) ? results : [];
  (Array.isArray(targets) ? targets : []).forEach((t) => {
    const r = list.find((x) => x && x.id === t.id);
    if (!r) {
      setRowResult(state, t.id, false, '无结果');
      return;
    }
    if (r.already === true) {
      setRowResult(state, t.id, null, '已在运行 · 跳过');
    } else if (r.ok === true) {
      const tail = r.elapsedMs != null ? ' · ' + fmtMs(r.elapsedMs) : '';
      setRowResult(state, t.id, true, '成功' + tail);
    } else {
      setRowResult(state, t.id, false, humanizeError(r, t.id));
    }
  });
}

async function invokeBulk(state, decl) {
  if (state.busyAll) return;

  const targets = bulkTargets(state);
  if (targets.length === 0) {
    showBulkNote(state, false, '没有可批量操作的服务');
    return;
  }

  /* 全部启动免确认；全部重启弹层确认一次。 */
  if (decl.confirm) {
    const allowed = await openModal(state, {
      title: `${decl.label}？`,
      conseq: decl.head,
      verb: '重启',
      danger: false,
    });
    if (!allowed) return; // 取消 = 零请求
  }

  setBulkBusy(state, true, '执行中…');
  targets.forEach((t) => setRowResult(state, t.id, null, '· 执行中…'));

  let token = null;
  try {
    const tok = await withHardTimeout(
      state.ctx.api.post('/api/tokens', { pluginId: 'system', action: 'system' }, { passthroughErrors: true }),
      45_000,
    );
    if (!tok || tok.ok === false || !tok.token) {
      showBulkNote(state, false, bulkResultText(decl, tok || { error: 'token_failed' }));
      return;
    }
    token = tok.token;
    const res = await withHardTimeout(
      state.ctx.api.post(BULK_PATH, { action: decl.action }, {
        token,
        timeoutMs: 45_000,
        passthroughErrors: true,
      }),
      45_000,
    );
    writeBulkRowResults(state, res && res.results, targets);
    const ok = !!(res && res.ok === true);
    showBulkNote(state, ok, bulkResultText(decl, res));
  } catch (err) {
    showBulkNote(state, false, (err && err.message) || 'invoke_failed');
  } finally {
    token = null;
    setBulkBusy(state, false);
  }
}

function refStop(state, id) {
  stopPolling(state);
  const ref = state.rows[id];
  if (ref) {
    ref.svcUp = false;
    renderStatus(ref, state.svcMap[id] || {});
  }
}

/** 接口未就绪：body 换灰条提示，不崩；定时器保留，下一轮恢复后正常渲染。 */
function showUnavailable(state) {
  state.rows = {};
  state.svcMap = {};
  state.resultEls = {};
  state.resultParts = {};
  state.bulkParts = [];
  state.busyAll = false;
  state.groups = [];
  state.available = [];
  state.groupWrap = {};
  state.controlledWrap = null;
  state.externalWrap = null;
  state.groupParts = {};
  state.groupBusy = new Set();
  state.memberOf = new Map();
  if (state.hostCard && state.hostCard.body) state.hostCard.body.replaceChildren();
  state.body.replaceChildren();
  state.body.appendChild(state.ctx.ui.el('div', 'setting-hint', '服务状态接口未就绪'));
  state.unavailable = true;
}

async function refresh(state) {
  /* 重叠闸门：慢请求未回时下一轮直接让出，不叠第二套取数与渲染。 */
  if (state.inflightRefresh) return;
  state.inflightRefresh = true;
  try {
    const [svcRes, grpRes] = await Promise.allSettled([
      /* 聚合端口探活后端实测可达 15s+，GET 超时放宽到 20s，避免首轮误判未就绪。 */
      state.ctx.api.get('/api/system/services', { timeoutMs: 20_000 }),
      state.ctx.api.get('/api/system/service-groups', { timeoutMs: 20_000 }),
    ]);
    const res = svcRes && svcRes.status === 'fulfilled' ? svcRes.value : null;
    if (!res || res.ok !== true || !Array.isArray(res.services)) {
      showUnavailable(state);
      return;
    }

    /* 分组接口失败 / 404 / 超时 → 降级平铺 loose 视图，绝不把整块服务控制置灰。 */
    const gRes = grpRes && grpRes.status === 'fulfilled' ? grpRes.value : null;
    if (gRes && gRes.ok === true && Array.isArray(gRes.groups)) {
      state.groups = gRes.groups;
      state.available = Array.isArray(gRes.available) ? gRes.available : [];
    } else {
      state.groups = [];
      state.available = [];
    }

    const services = res.services;
    if (state.unavailable) {
      state.unavailable = false;
      state.rows = {};
      state.resultEls = {};
      state.resultParts = {};
      state.body.replaceChildren();
    }
    state.svcMap = {};
    services.forEach((svc) => { state.svcMap[svc.id] = svc; });
    rebuildMemberOf(state);
    syncLayout(state, services);
  } finally {
    state.inflightRefresh = false;
  }
}

/**
 * 渲染服务控制块并挂到 root 下；总览 / 设置两处都走这一个函数。
 * 返回内部 state（含定时器句柄）。
 */
export function buildServiceControlBlock(ctx, root) {
  const ui = ctx.ui;
  ensureSvcStyle();

  /* 块头右侧总控按钮（.bulk-actions 包裹；高度/间距由 CSS 负责，不写 inline 高度）。 */
  const bulkActions = ui.el('div', 'bulk-actions');
  const bulkButtons = BULK_ACTIONS.map((decl) => {
    const btn = ui.el('button', 'opt-btn ' + (BULK_STYLE[decl.style] || 'is-ghost'), decl.label);
    btn.type = 'button';
    btn.addEventListener('click', () => void invokeBulk(state, decl));
    bulkActions.appendChild(btn);
    return btn;
  });
  const newGroupBtn = ui.el('button', 'opt-btn is-ghost', '新建分组');
  newGroupBtn.type = 'button';
  newGroupBtn.addEventListener('click', () => openGroupEditor(state, null));
  bulkActions.appendChild(newGroupBtn);

  const { block, body } = makeBlock(ui, '服务控制', { actions: [bulkActions] });
  body.classList.add('svc-readout');

  const state = {
    ctx, root, body, rows: {}, svcMap: {}, resultEls: {}, resultParts: {}, bulkParts: [],
    timer: null, unavailable: false, busyAll: false, openMenu: null,
    bulkButtons, bulkNote: null,
    groups: [], available: [], groupWrap: {}, groupParts: {},
    groupBusy: new Set(), memberOf: new Map(), editing: false, inflightRefresh: false,
    hostCard: null, controlledWrap: null, externalWrap: null, escapeClose: null,
  };
  root.__svcControl = state;

  state.bulkNote = ui.el('span', 'svc-status bulk-status');
  state.bulkNote.setAttribute('aria-live', 'polite');
  /* A 方案：宿主卡置顶，下面是分组卡与受控/外部两张分区卡；顶层不挂全局列头。 */
  state.hostCard = createHostCard(state);
  body.appendChild(state.hostCard.wrap);

  /* 菜单外部点击关闭：一次委托，点到 .svc-menu 之外即收起当前弹出项。 */
  state.outsideClick = (e) => {
    if (!state.openMenu) return;
    const wrap = state.openMenu.pop && state.openMenu.pop.closest('.svc-menu');
    if (wrap && wrap.contains(e.target)) return;
    closeMenu(state, state.openMenu);
  };
  document.addEventListener('pointerdown', state.outsideClick);
  /* Esc 收起任一打开的行 / 组菜单（与 pointerdown 共用 state.openMenu 互斥句柄）。 */
  state.escapeClose = (e) => {
    if (e && e.key === 'Escape' && state.openMenu) closeMenu(state, state.openMenu);
  };
  document.addEventListener('keydown', state.escapeClose);

  root.appendChild(block);

  void refresh(state);
  state.timer = setInterval(() => {
    if (!state.root || !state.root.isConnected) {
      stopPolling(state);
      return;
    }
    void refresh(state);
  }, POLL_MS);

  return state;
}

/** 离开页面时主动停轮询（防御性；定时器自身也会在节点脱离后自停）。 */
export function stopServiceControlPolling(root) {
  const state = root && root.__svcControl;
  if (state) {
    stopPolling(state);
    if (state.outsideClick) document.removeEventListener('pointerdown', state.outsideClick);
    if (state.escapeClose) document.removeEventListener('keydown', state.escapeClose);
  }
}
