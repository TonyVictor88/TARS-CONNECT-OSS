/**
 * 声明驱动按钮组（P0-3 渲染内核）：消费 actions[] 声明渲染按钮，统一处理
 * 可用性求值、两段确认（confirm / confirm2 最多三段）、执行中整组禁用、回执展示。
 * 插件不再各写一套按钮流程。
 *
 * actions[] schema 真源：docs/action-registry-audit.md §4.1 + loader.ts validateActions()。
 * 约束：无 innerHTML / eval / document.write / new Function；DOM 全走 ui.el。
 * body / path 由调用方按属主映射给死字面量，本模块不拼路径、不发明 DSL。
 *
 * token 安全：默认执行路径自签一次性 token，只存在该次执行的局部变量里，
 * 用完 finally 置 null；不进 localStorage / sessionStorage / 模块级变量。
 */

'use strict';

const CONFIRM_MS = 10_000;

/**
 * style 枚举 → §23 变体类；只认 primary|ghost|warn|danger，非法值（null/未知/拼错）回退 ghost。
 * 基础类 opt-btn 承载高度/描边/底/字色，变体走组合选择器 .opt-btn.is-*；高度/描边/底/字色
 * 一律由 CSS 负责，渲染器不写 inline 覆盖。
 */
const STYLE_MODIFIER = {
  primary: 'is-primary',
  ghost: 'is-ghost',
  warn: 'is-warn',
  danger: 'is-danger',
};

function buttonClass(decl) {
  const modifier = STYLE_MODIFIER[decl.style] || 'is-ghost';
  return 'opt-btn ' + modifier;
}

/** enableWhen 枚举白名单；不在表内的值按 always 处理，求值一律经 ctx.resolve。 */
const ENABLE_WHEN_RE = /^(always|selected|service:[^:]+:up|feature:[^:]+:on)$/;

/** 取日志末行（容错非字符串 / 空行）。 */
function lastLine(log) {
  if (typeof log !== 'string' || log.trim() === '') return '';
  const lines = log.split(/\r?\n/).filter((l) => l.trim() !== '');
  return lines.length ? lines[lines.length - 1].trim() : '';
}

/** 日志末行截 120 字，避免回执被长日志撑爆。 */
function clip120(text) {
  const s = String(text || '');
  return s.length > 120 ? s.slice(0, 120) + '…' : s;
}

/**
 * 错误码说人话（与 service-control 同口径）：已知码给中文说明；未知有码 → 「操作失败 · <原始码>」；
 * 无 error 字段 → 「失败（后端未返回错误码）」，永不出现 unknown_error。日志末行只留一行且截 120 字。
 */
function humanizeError(res) {
  const raw = res && typeof res === 'object' && typeof res.error === 'string' ? res.error : null;
  const detail = res && typeof res === 'object' && typeof res.detail === 'string' ? res.detail.trim() : '';
  const tail = clip120(lastLine(res && res.log));
  let desc;
  if (raw === 'request_timeout') desc = '请求超时（后端未返回）';
  else if (raw === 'token_failed') desc = '鉴权失败（未取到令牌）';
  else if (raw === 'confirm_required') desc = '缺少确认位 confirm:true';
  else if (raw === 'lock_busy') desc = '目标被占用，稍后重试';
  else if (raw === 'start_timeout') desc = '启动超时';
  else if (raw === 'port_busy') desc = '端口被占用，未释放';
  else if (raw === 'stop_timeout') desc = '停止超时（进程可能仍在）';
  else if (raw) desc = `操作失败 · ${raw}`;
  else desc = '失败（后端未返回错误码）';
  if (detail) desc += ' · ' + clip120(detail);
  if (tail) desc += ' · 日志末行: ' + tail;
  return desc;
}

/** 硬超时兜底：即便底层请求挂住不回，到点也 resolve 失败对象，保证执行链复位 busy。 */
function withHardTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: 'request_timeout' }), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** 旧签名兼容：按旧 ctx {selected, serviceUp, featureOn} 解析枚举（不查全局状态）。 */
function legacyEnabled(decl, oldCtx) {
  const ew = (decl && decl.enableWhen) || 'always';
  if (ew === 'always') return true;
  if (ew === 'selected') return !!(oldCtx && oldCtx.selected);
  if (ew.startsWith('service:')) {
    const parts = ew.split(':');
    return !!(oldCtx && parts[1] && oldCtx.serviceUp && oldCtx.serviceUp(parts[1]));
  }
  if (ew.startsWith('feature:')) {
    const parts = ew.split(':');
    return !!(oldCtx && parts[1] && oldCtx.featureOn && oldCtx.featureOn(parts[1]));
  }
  return true;
}

/** 回执文案：成功按 resultKeys 白名单逐项取字段；失败回错误码 + 日志末行。 */
function composeResultText(res, decl, ctx) {
  if (ctx && typeof ctx.resultRender === 'function') {
    try { return String(ctx.resultRender(res, decl)); } catch { /* 落兜底 */ }
  }
  const ok = !!(res && res.ok === true);
  if (ok) {
    const keys = Array.isArray(decl.resultKeys) ? decl.resultKeys : [];
    if (keys.length === 0) return '完成';
    const parts = [];
    keys.forEach((k) => {
      if (res[k] == null) return;
      parts.push(k + ': ' + String(res[k]));
    });
    return parts.length ? parts.join(' · ') : '完成';
  }
  return humanizeError(res);
}

/** 签一次性 token；失败返回 null。token 不落任何持久化或模块级存储。 */
async function fetchToken(ctx, family) {
  try {
    const tokenRes = await fetch('/api/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: ctx.tokenPlugin, action: family }),
      cache: 'no-store',
    });
    let json = null;
    try { json = await tokenRes.json(); } catch { json = null; }
    if (!tokenRes.ok || !json || json.ok === false || !json.token) return null;
    return json.token;
  } catch {
    return null;
  }
}

/** 动作超时：与总览页同口径，45s 下限；声明更大时（如 snowluma restart 60s）足额等待。 */
function actionTimeoutMs(decl) {
  return Math.max(45_000, Number(decl && decl.timeoutMs) || 45_000);
}

/** 带 token 打业务端点；优先 ctx.api.post，回退 fetch；硬超时兜底；非 2xx / 异常 resolve 为 {ok:false,error}，不抛。 */
async function postWithToken(decl, token, body, ctx, timeoutMs) {
  const timeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 45_000;
  const invoke = async () => {
    if (ctx && ctx.api && typeof ctx.api.post === 'function') {
      return ctx.api.post(decl.path, body || {}, {
        method: decl.method || 'POST',
        token: String(token),
        timeoutMs: timeout,
        passthroughErrors: true,
      });
    }
    const res = await fetch(decl.path, {
      method: decl.method || 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TARS-Token': String(token) },
      body: JSON.stringify(body || {}),
      cache: 'no-store',
    });
    let parsed = null;
    try { parsed = await res.json(); } catch { parsed = null; }
    if (!res.ok) {
      return parsed && typeof parsed === 'object' ? parsed : { ok: false, error: 'HTTP ' + res.status };
    }
    return parsed && typeof parsed === 'object' ? parsed : { ok: true };
  };
  try {
    const parsed = await withHardTimeout(invoke(), timeout);
    return parsed && typeof parsed === 'object' ? parsed : { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'invoke_failed' };
  }
}

/**
 * 默认执行路径：先签一次性 token，再带 X-TARS-Token 打 decl.path。
 * token 仅为本函数局部变量，finally 置 null；不写入任何持久化或模块级存储。
 */
async function defaultInvoke(decl, ctx) {
  const family = decl.family || ctx.tokenFamily;
  const timeoutMs = actionTimeoutMs(decl);
  let token = null;
  try {
    token = await fetchToken(ctx, family);
    if (!token) return { ok: false, error: 'token_failed' };
    return await postWithToken(decl, token, decl.body || {}, ctx, timeoutMs);
  } finally {
    token = null;
  }
}

/**
 * 声明驱动渲染一组动作按钮。
 * @param {HTMLElement} container 动作列容器（.ro-action 或任意块级容器）
 * @param {Array<object>} actions 动作声明 [{id,family,label,style,method,path,body,confirm,confirm2,busyLabel,enableWhen,resultKeys,disabledReason}]
 * @param {object} ctx { ui, tokenPlugin, tokenFamily, resolve, guard?, invoke?, resultRender?, onNote?, onArmReset? }
 * @param {(enableWhen: string, decl: object) => boolean} ctx.resolve 可用性求值（第二参传 decl 本体）
 * @param {(decl: object) => Promise<boolean>} [ctx.guard] 执行前闸门；返 false 则取消，不发请求/不进 busy/不写回执
 * @param {(ok: boolean|null, text: string) => void} [ctx.onNote] 提示文案转发外层常驻固定槽（确认态提示 / 执行回执）
 * @param {() => void} [ctx.onArmReset] 确认态 disarm 后清外层槽（仅清本组件写入的确认提示）
 * @returns {{ refresh: () => void, setNote: (ok: boolean|null, text: string) => void, dispose: () => void }}
 */
export function renderActions(container, actions, ctx) {
  const ui = ctx.ui;
  const decls = Array.isArray(actions) ? actions : [];
  const state = {
    busy: false,
    armed: new Map(), // decl.id → 确认阶段 1 / 2
    armTimer: null,
    buttons: [],
    disposed: false,
    noteOwned: false, // 提示文案是否由本组件确认态写入（决定 disarm 时能否清槽）
  };

  const box = ui.el('span', 'actions-box');

  const resultEl = ui.el('span', 'setting-result');

  /**
   * 提示文案写入：优先转发给外层常驻状态槽（ctx.onNote），由外层固定槽承载；
   * 未提供回调时回退内部隐藏节点（.setting-result，CSS 隐藏，不占布局）。
   */
  function setNote(ok, text) {
    if (ctx && typeof ctx.onNote === 'function') {
      try { ctx.onNote(ok, text == null ? '' : String(text)); } catch { /* 槽回调失败不影响按钮 */ }
    }
    resultEl.classList.toggle('is-ok', ok === true);
    resultEl.classList.toggle('is-err', ok !== true);
    resultEl.textContent = text == null ? '' : String(text);
  }

  function resolveEnabled(decl) {
    const ew = decl.enableWhen || 'always';
    if (!ENABLE_WHEN_RE.test(ew)) return true; // 未知枚举按 always
    if (!ctx || typeof ctx.resolve !== 'function') return true;
    try { return ctx.resolve(ew, decl) !== false; } catch { return true; }
  }

  /** 统一禁用态：整组 busy 或 resolve 返 false 时禁用，并把 disabledReason 写进 title；可用时清空。 */
  function applyState(btn, decl) {
    const disabled = state.busy || !resolveEnabled(decl);
    btn.disabled = disabled;
    btn.title = disabled ? (decl.disabledReason || '') : '';
  }

  function resetArm() {
    const wasArmed = state.armed.size > 0;
    state.armed.clear();
    if (state.armTimer) { clearTimeout(state.armTimer); state.armTimer = null; }
    state.buttons.forEach(({ btn, decl }) => {
      btn.classList.remove('is-armed');
      btn.textContent = decl.label || '';
    });
    /* 仅当提示是本组件确认态写入的，disarm 才清外层槽；执行回执不由这里抹掉。 */
    if (state.noteOwned) {
      state.noteOwned = false;
      if (wasArmed && ctx && typeof ctx.onArmReset === 'function') {
        try { ctx.onArmReset(); } catch { /* 清槽失败不阻断复原 */ }
      }
    }
  }

  function refresh() {
    if (state.busy || state.disposed) return;
    state.buttons.forEach(({ btn, decl }) => applyState(btn, decl));
  }

  function armResetTimer() {
    if (state.armTimer) clearTimeout(state.armTimer);
    state.armTimer = setTimeout(() => {
      if (!state.disposed && container.isConnected) resetArm();
    }, CONFIRM_MS);
  }

  async function run(decl, btn) {
    /* 前置闸门：等待用户在确认条上的选择。等待期间不进 busy、不禁用整组、不改文案——
       这段不是执行中。guard 返 false（或抛错）⇒ 取消：不发请求、不进 busy、不写回执。 */
    if (typeof ctx.guard === 'function') {
      let allowed = true;
      try { allowed = await ctx.guard(decl) !== false; } catch { allowed = false; }
      if (!allowed) { resetArm(); return; }
    }

    state.busy = true;
    state.noteOwned = false;
    state.buttons.forEach(({ btn: b, decl: d }) => applyState(b, d));
    /* busy 文案只由外层常驻槽承载（ctx.invoke 进入前已写槽）；本组件不再重复转发，
       按钮文案保持原 label 不变，避免「启动中」在按钮与槽两处重复出现。 */
    try {
      const invoker = typeof ctx.invoke === 'function' ? ctx.invoke : (d) => defaultInvoke(d, ctx);
      const res = await invoker(decl);
      setNote(!!(res && res.ok === true), composeResultText(res, decl, ctx));
    } catch (err) {
      setNote(false, (err && err.message) || 'invoke_failed');
    } finally {
      state.busy = false;
      resetArm();
      refresh();
    }
  }

  function onClick(decl, btn) {
    if (state.busy || state.disposed) return;
    const stage = state.armed.get(decl.id) || 0;
    const hasConfirm = typeof decl.confirm === 'string' && decl.confirm.trim() !== '';
    // confirm2 按真值判定：schema 允许布尔 true（archive manifest）或非空字符串，两种写法都认。
    const hasConfirm2 = decl.confirm2 === true
      || (typeof decl.confirm2 === 'string' && decl.confirm2.trim() !== '');

    if (!hasConfirm) { void run(decl, btn); return; }

    if (stage === 0) {
      state.armed.set(decl.id, 1);
      /* 等待二次点击的 armed 态只加 is-armed，不借用选中态类：选中态类承载「选中项反相发光」语义，
         套在 ghost 动作按钮上会让它在 10s 确认窗内误亮成已选中。视觉规则由 ui/styles.css 的
         .opt-btn.is-armed 单独承载（W29-1），与选中态互不污染。 */
      btn.classList.add('is-armed');
      btn.textContent = '再次确认';
      setNote(null, decl.confirm);
      state.noteOwned = true;
      armResetTimer();
      return;
    }
    if (stage === 1) {
      if (hasConfirm2) {
        state.armed.set(decl.id, 2);
        btn.textContent = '最后确认';
        /* confirm2 为布尔 true 时只有"需二次确认"的语义、没有文案；槽文本回退首段 confirm，不许把 true 写进槽。 */
        const c2text = (typeof decl.confirm2 === 'string' && decl.confirm2.trim()) ? decl.confirm2 : decl.confirm;
        setNote(null, c2text);
        state.noteOwned = true;
        armResetTimer();
        return;
      }
      void run(decl, btn);
      return;
    }
    // stage 2：第三次点击才执行
    void run(decl, btn);
  }

  decls.forEach((decl) => {
    if (!decl || typeof decl !== 'object') return;
    const btn = ui.el('button', buttonClass(decl), decl.label);
    btn.type = 'button';
    applyState(btn, decl);
    btn.addEventListener('click', () => onClick(decl, btn));
    box.appendChild(btn);
    state.buttons.push({ btn, decl });
  });

  container.appendChild(box);
  container.appendChild(resultEl);

  function dispose() {
    state.disposed = true;
    if (state.armTimer) { clearTimeout(state.armTimer); state.armTimer = null; }
    state.buttons.forEach(({ btn }) => { btn.disabled = true; });
    container.replaceChildren();
  }

  return { refresh, setNote, dispose };
}

/**
 * @deprecated 旧签名薄封装：内部转调 renderActions，仅供尚未迁移的调用方使用。
 * 新代码请直接使用 renderActions(container, actions, ctx)。
 *
 * @param {object} ui 壳层 helper
 * @param {HTMLElement} actionsCell 动作列容器（.ro-action）
 * @param {object} deps { svc, decls, ctx, rowGate, invoke }
 * @returns {{ refreshEnabled: () => void, setResult: (ok: boolean|null, text: string) => void,
 *             disarm: () => void, refresh: () => void, setNote: Function, dispose: () => void }}
 */
export function createActionGroup(ui, actionsCell, deps) {
  const oldDeps = deps || {};
  const oldCtx = oldDeps.ctx;
  const rowGate = oldDeps.rowGate;

  const wrapperCtx = {
    ui,
    tokenPlugin: null,
    tokenFamily: null,
    resolve: (ew, decl) => legacyEnabled({ enableWhen: ew }, oldCtx)
      && (!rowGate || !decl || rowGate(decl)),
    invoke: async (decl) => {
      const legacyRes = await oldDeps.invoke(decl);
      return { ok: !!(legacyRes && legacyRes.ok === true), text: legacyRes && legacyRes.text };
    },
    resultRender: (res) => (res && res.text != null ? res.text : ''),
  };

  const group = renderActions(actionsCell, oldDeps.decls || [], wrapperCtx);

  return {
    refresh: group.refresh,
    refreshEnabled: group.refresh,
    setNote: group.setNote,
    setResult: group.setNote,
    disarm: group.refresh,
    dispose: group.dispose,
  };
}

/**
 * R1 动作渲染工厂（契约 plugin-contract.md §2.1 v1.3，字段已冻结）。
 * 按 manifest actions[] 声明渲染写动作：四档样式、selected/single 禁用、multi 逐条串行、
 * 点前确认条、执行中禁用、逐条结果汇总；不读页面自造按钮。
 *
 * @param {object} ctx 至少 { ui, api, tokenPlugin }；可选 featureEnabled(featureId)
 * @param {object} [opts] { getDecls?, getSelection?, getTargets?, decls? }
 *   - getDecls(): 动作声明数组；getSelection(): 选中 id 数组；
 *   - getTargets(selection): 目标详情 [{ id, kind, size }]
 * @returns {{ render: (host: HTMLElement, opts?: {
 *     selection?: string[], families?: string[], ids?: string[] }) =>
 *   { buttons: HTMLElement[], setSelection: (ids: string[]) => void,
 *     setBusy: (actionId: string|null) => void, onAction: (fn: Function) => void } }}
 *
 * 渲染过滤（v1.5 向后兼容扩展）：renderOpts.families / renderOpts.ids 任一为非空数组时，
 * 按白名单裁剪声明；都不传（或传空数组）保持全量渲染，其它插件的调用零影响。
 */
export function createActionsApi(ctx, opts) {
  const options = opts || {};
  const ui = ctx.ui;
  let selection = [];
  let busyActionId = null;
  const actionListeners = [];
  let rendered = null;

  function resolveDecls() {
    if (typeof options.getDecls === 'function') {
      const d = options.getDecls();
      return Array.isArray(d) ? d : [];
    }
    return Array.isArray(options.decls) ? options.decls : [];
  }

  function resolveTargets(sel) {
    if (typeof options.getTargets === 'function') {
      const t = options.getTargets(sel);
      return Array.isArray(t) ? t : [];
    }
    return sel.map((id) => ({ id }));
  }

  /**
   * 声明白名单裁片：families / ids 各自独立，先按 family 再按 id；都传 = 交集。
   * 只读 rOpts，不改 options 上的原始声明，渲染下一轮仍是全量。
   */
  function filterDecls(all, rOpts) {
    let list = Array.isArray(all) ? all : [];
    if (Array.isArray(rOpts.families) && rOpts.families.length > 0) {
      const families = rOpts.families;
      list = list.filter((decl) => families.includes(decl && decl.family));
    }
    if (Array.isArray(rOpts.ids) && rOpts.ids.length > 0) {
      const ids = rOpts.ids;
      list = list.filter((decl) => ids.includes(decl && decl.id));
    }
    return list;
  }

  /** primary 全组只允许一个实心按钮；第二条起降级 ghost。 */
  function resolvedStyle(decl, decls) {
    if (decl.style !== 'primary') return STYLE_MODIFIER[decl.style] ? decl.style : 'ghost';
    const primaries = decls.filter((d) => d.style === 'primary');
    return primaries.indexOf(decl) > 0 ? 'ghost' : 'primary';
  }

  function availability(decl, sel) {
    if (decl.enableWhen === 'selected' && sel.length === 0) {
      return { disabled: true, reason: '请先选择目标' };
    }
    if (decl.multi === 'single' && sel.length > 1) {
      const reason = decl.disabledReason || `${decl.label || '该动作'} 一次只针对 1 条`;
      return { disabled: true, reason };
    }
    if (decl.featureId && typeof ctx.featureEnabled === 'function'
      && ctx.featureEnabled(decl.featureId) !== true) {
      return { disabled: true, reason: '功能未启用' };
    }
    return { disabled: false, reason: '' };
  }

  function refreshAvailability() {
    if (!rendered) return;
    rendered.state.forEach((st) => {
      const av = availability(st.decl, selection);
      st.btn.disabled = busyActionId != null || av.disabled;
      st.btn.title = busyActionId != null ? '' : av.reason;
    });
  }

  function setSelection(ids) {
    selection = Array.isArray(ids) ? ids.slice() : [];
    refreshAvailability();
  }

  function setBusy(actionId) {
    busyActionId = actionId == null ? null : actionId;
    refreshAvailability();
  }

  function notifyListeners(decl, target, res) {
    actionListeners.forEach((fn) => {
      try { fn({ action: decl.id, target, ok: !!(res && res.ok === true), res }); } catch { /* 监听异常不阻断 */ }
    });
  }

  /** 单条结果回调 ctx.onResult(item)：插件用于 delete 后剪枝选中、create 后高亮 flash。 */
  function notifyResult(decl, target, res, ok) {
    if (ctx && typeof ctx.onResult === 'function') {
      try { ctx.onResult({ action: decl.id, target, ok, res }); } catch { /* 回调异常不阻断主流程 */ }
    }
  }

  /** 组合请求 body：decl.body 原样展开；confirmInBody 时补 confirm:true（body 自带不覆盖）；目标加 id。 */
  function composeBody(decl, target) {
    const body = { ...(decl.body || {}) };
    if (decl.confirmInBody === true && body.confirm == null) body.confirm = true;
    if (target && target.id != null) body.id = target.id;
    return body;
  }

  /** 业务回执明细：有 ctx.resultRender 就按插件格式化原始 res，没有则留空走通用汇总。 */
  function formatDetail(decl, res, targetId) {
    if (ctx && typeof ctx.resultRender === 'function') {
      try {
        const t = ctx.resultRender(res, decl, targetId);
        return t == null ? '' : String(t);
      } catch { return ''; }
    }
    return '';
  }

  /** 可聚焦伪按钮（span[role=button][tabindex=0]）：click 与 Enter/Space 都触发。 */
  function bindActionable(el, onActivate) {
    el.role = 'button';
    el.tabIndex = 0;
    el.addEventListener('click', onActivate);
    el.addEventListener('keydown', (e) => {
      if (e && (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar')) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        onActivate();
      }
    });
  }

  /** 点前确认条；resolve(true) 确认，resolve(false) 取消（取消不发任何请求）。 */
  function openConfirm(decl, targets) {
    const box = ui.el('div', 'act-confirm');
    if (decl.style === 'danger') box.classList.add('is-danger');
    const head = ui.el('div', 'head', targets.length
      ? `将对 ${targets.length} 条执行「${decl.label}」：`
      : `将执行「${decl.label}」：`);
    rendered.confirmHead = head;
    // 警示行：head 与 targets 之间；{n} 占位替换为选中条数。
    const noteText = typeof decl.confirmNote === 'string' && decl.confirmNote.trim() !== ''
      ? decl.confirmNote.replace(/\{n\}/g, String(targets.length))
      : null;
    const noteEl = noteText ? ui.el('div', 'act-note', noteText) : null;
    const targetsEl = ui.el('div', 'targets');
    targets.forEach((t) => {
      targetsEl.appendChild(ui.el('div', null, `${t.id} · ${t.kind || '—'} · ${t.size || '—'}`));
    });
    const spacer = ui.el('span', 'spacer');
    const confirmModifier = STYLE_MODIFIER[decl.confirmStyle] || 'is-primary';
    const okBtn = ui.el('span', 'opt-btn ' + confirmModifier, '确认执行');
    const cancelBtn = ui.el('span', 'opt-btn is-ghost', '取消');
    box.appendChild(head);
    if (noteEl) box.appendChild(noteEl);
    box.appendChild(targetsEl);
    box.appendChild(spacer);
    box.appendChild(okBtn);
    box.appendChild(cancelBtn);
    rendered.confirmEl.replaceChildren(box);

    return new Promise((resolve) => {
      const close = () => {
        rendered.confirmEl.replaceChildren();
        rendered.confirmHead = null;
      };
      bindActionable(okBtn, () => { close(); resolve(true); });
      bindActionable(cancelBtn, () => { close(); resolve(false); });
    });
  }

  function updateConfirmProgress(n, total) {
    if (rendered && rendered.confirmHead) {
      rendered.confirmHead.textContent = `执行中 ${n}/${total}…`;
    }
  }

  function writeSummary(results, total) {
    const okList = results.filter((r) => r.ok);
    const failList = results.filter((r) => !r.ok);
    const okDetails = okList.map((r) => r.detail).filter((d) => d);
    let text;
    if (failList.length === 0) {
      text = `${okList.length}/${total} 成功`;
      if (okDetails.length) text += `（${okDetails.join('；')}）`;
    } else {
      const fails = failList.map((f) => `${f.id} 失败：${humanizeError(f.res)}`).join('；');
      text = `${okList.length}/${total} 成功，${fails}`;
    }
    rendered.resultEl.classList.toggle('is-ok', failList.length === 0);
    rendered.resultEl.classList.toggle('is-err', failList.length > 0);
    rendered.resultEl.textContent = text;
  }

  /** 单目标请求：签 token → 打端点（复用公共核心）；超时可配，body 由 composeBody 组合。 */
  async function postOne(decl, target) {
    const family = decl.family || ctx.tokenFamily;
    const timeoutMs = actionTimeoutMs(decl);
    let token = null;
    try {
      token = await fetchToken(ctx, family);
      if (!token) return { ok: false, error: 'token_failed' };
      const body = composeBody(decl, target);
      return await postWithToken(decl, token, body, ctx, timeoutMs);
    } finally {
      token = null;
    }
  }

  async function onAct(st) {
    if (busyActionId != null) return;
    const decl = st.decl;
    const av = availability(decl, selection);
    if (av.disabled) return;

    // always：单次执行，不查 selection、body 不加 id；selected：要求选中 ≥1 并按目标串行。
    const isSelected = (decl.enableWhen || 'always') === 'selected';
    const targets = isSelected ? resolveTargets(selection) : [];
    if (isSelected && targets.length === 0) return;

    const confirmed = await openConfirm(decl, targets);
    if (!confirmed) return; // 取消：不发任何请求

    busyActionId = decl.id;
    refreshAvailability();
    const results = [];
    const total = Math.max(targets.length, 1);
    if (targets.length === 0) {
      const res = await postOne(decl, null);
      const ok = !!(res && res.ok === true);
      results.push({ id: '', ok, res, detail: formatDetail(decl, res, null) });
      notifyListeners(decl, null, res);
      notifyResult(decl, null, res, ok);
    } else {
      for (let i = 0; i < targets.length; i++) {
        updateConfirmProgress(i + 1, total);
        const res = await postOne(decl, targets[i]);
        const ok = !!(res && res.ok === true);
        results.push({ id: targets[i].id, ok, res, detail: formatDetail(decl, res, targets[i].id) });
        notifyListeners(decl, targets[i], res);
        notifyResult(decl, targets[i], res, ok);
      }
    }
    writeSummary(results, total);
    busyActionId = null;
    refreshAvailability();
  }

  function render(host, renderOpts) {
    const rOpts = renderOpts || {};
    if (Array.isArray(rOpts.selection)) selection = rOpts.selection.slice();
    else if (typeof options.getSelection === 'function') selection = options.getSelection() || [];

    // 过滤后的声明集同时喂给样式解析：primary 唯一性只在当前渲染面内计算。
    const decls = filterDecls(resolveDecls(), rOpts);
    host.replaceChildren();

    const state = decls.map((decl) => {
      const style = resolvedStyle(decl, decls);
      const btn = ui.el('button', 'opt-btn ' + STYLE_MODIFIER[style], decl.label);
      btn.type = 'button';
      const st = { decl, btn, style };
      btn.addEventListener('click', () => void onAct(st));
      host.appendChild(btn);
      return st;
    });

    const confirmEl = ui.el('div');
    const resultEl = ui.el('span', 'setting-result');
    resultEl.style.display = 'block';
    host.appendChild(confirmEl);
    host.appendChild(resultEl);

    rendered = { host, state, confirmEl, resultEl, confirmHead: null, decls };
    refreshAvailability();

    return {
      buttons: state.map((st) => st.btn),
      setSelection,
      setBusy,
      onAction(fn) { if (typeof fn === 'function') actionListeners.push(fn); },
    };
  }

  return { render };
}
