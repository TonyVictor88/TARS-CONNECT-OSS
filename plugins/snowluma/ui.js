/**
 * snowluma · SnowLuma WebUI 整页嵌入 + 自动设置抽屉。
 * 数据取自 /api/snowluma/status：
 *   upstream {port, up} / mirror {port, requestedPort, up, iframeUrl, reason?} /
 *   onebot {http:{port,up}, ws:{port,up}} / auto? {...自动设置状态}
 * 自动设置另走 GET /api/snowluma/auto（knownUins / processes / 状态回填）与
 * POST /api/snowluma/auto（{action:'save'|'run'}，一次性 token family=auto）。
 * R-F6：DOM 引用按页实例隔离（WeakMap，key = render 根节点）；复用缓存 DOM 的路径先查
 *   isConnected，孤儿节点一律重建。禁止模块级变量长期持有 DOM 节点。
 * update(ctx, host)：轮询增量，只原地改灯态/端口文案/空态/自动胶囊；签名未变 DOM 零变化；
 * 不调壳层整轮刷新入口，不整页重建，不发 fetch（取数只走 ctx.api.get/post）。
 *
 * 按钮声明化（契约 §2.1）：服务写动作（service-start/stop/restart）声明在 manifest.actions[]，
 * 本页只负责给 ctx.actions.render() 一个宿主；按 family 过滤只取 service 一族，确保顶部条
 * 永远只有「启动 / 停止 / 重启」，不与 family=auto 的 auto-save / auto-run 重复挂载。
 * 渲染器缺失时不画写按钮、console.warn 一次。
 * 本页自有的「刷新 / 重试」都是本地只读操作（重设 iframe src / 重取状态），不是写动作。
 * 自动设置抽屉内的保存 / 立即执行 / 同步 / 快捷胶囊均为 span 伪按钮
 * （role=button + tabIndex + onActivate），页内不新建 button 元素。
 */

'use strict';

import { postWithWriteGate, createInlineConfirm } from '../_shared/write-client.js';

const LOAD_TIMEOUT_MS = 6000;
const AUTO_SAVE_TIMEOUT_MS = 60_000;
const AUTO_RUN_TIMEOUT_MS = 120_000;

/* 顶部条只收服务族动作：auto-save / auto-run 归抽屉，不重复挂到 bar。 */
const BAR_ACTION_FAMILIES = ['service'];

/* 自动胶囊色调 → OLED 状态色变量（--bad 故障 / --warn 待填 / --led 点亮 / --text-dim 关）。 */
const AUTO_TONE = {
  bad: 'var(--bad)',
  warn: 'var(--warn)',
  dim: 'var(--text-dim)',
  led: 'var(--led)',
};

/* 渲染器缺失只警告一次；按契约不做老按钮兜底。 */
let actionsWarned = false;

/* 只读/本地动作按钮：span + tool-btn 承载（页内不新建 button 元素）。 */
function toolButton(ui, text) {
  return ui.el('span', 'tool-btn', text);
}

/* span 按钮的键盘可达：click + Enter/Space 同一处理。 */
function onActivate(node, fn) {
  node.tabIndex = 0;
  node.addEventListener('click', fn);
  node.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    fn();
  });
  return node;
}

/* span 伪按钮 + ARIA role（非元素面，不新建 button）。 */
function actionable(node) {
  node.setAttribute('role', 'button');
  return node;
}

/* 写按钮统一出口：声明动作交给宿主渲染器，body 由 manifest 声明给死。
   只挂 family=service 的三条，auto 族动作由抽屉自己的表单承载。 */
function mountActions(ctx, host) {
  const api = ctx && ctx.actions;
  if (!api || typeof api.render !== 'function') {
    if (!actionsWarned) {
      actionsWarned = true;
      console.warn('[snowluma] ctx.actions 不可用：服务按钮（启动 / 停止 / 重启）不渲染');
    }
    return null;
  }
  if (!host) return null;
  return api.render(host, { selection: [], families: BAR_ACTION_FAMILIES.slice() });
}

/** host(根节点) → 本页实例状态；切页后旧 root 出 DOM，state 随 WeakMap 回收。 */
const states = new WeakMap();

function createState(ctx) {
  return {
    ctx,
    root: null,
    bar: null,
    stage: null,
    portBar: null,
    iframeStage: null,
    lampUp: null,
    lampHttp: null,
    lampWs: null,
    portEl: null,
    emptyBox: null,
    notice: null,
    noticeText: null,
    noticeTab: null,
    actions: null,
    lastSig: '',
    /* ---- 自动设置 ---- */
    autoStatus: null,        // 最近一次 status.auto / GET /auto 的状态快照
    autoData: null,          // 最近一次 GET /api/snowluma/auto 全量（含 knownUins/processes）
    autoPill: null,          // 顶部自动模式指示胶囊
    autoBtn: null,           // 「自动设置」折叠按钮
    drawer: null,            // 折叠面板根
    drawerOpen: false,
    drawerDirty: false,      // 用户正在编辑未保存 → 轮询/开合不回填控件
    autoBusy: false,
    autoForm: {
      enabled: false,
      autoLogin: false,
      autoInject: false,
      clearPassword: false,
      targetUin: '',
      hasPassword: false,
    },
    autoSave: null,
    autoRun: null,
    autoPw: null,
    autoTarget: null,
    autoClear: null,
    autoEnabled: null,
    autoLogin: null,
    autoInject: null,
    autoChips: null,
    autoProcs: null,
    autoNote: null,
  };
}

/** 已注入的 QQ：优先后端 lastInjectedUin，退而查 processes 里 injected=true 的条目。 */
function injectedUin(auto) {
  const a = auto || {};
  if (a.lastInjectedUin != null && String(a.lastInjectedUin) !== '') return String(a.lastInjectedUin);
  const ps = Array.isArray(a.processes) ? a.processes : [];
  const hit = ps.filter((p) => p && p.injected === true && p.uin != null)[0];
  return hit ? String(hit.uin) : '';
}

/** auto 关键字段纳入签名：自动状态一变（开关/登录/注入/进程）就地刷新，不必整页重绘。 */
function signature(mr) {
  if (!mr || mr.ok === false) return 'off';
  const m = mr.mirror || {};
  const a = (mr && mr.auto) || {};
  const procs = Array.isArray(a.processes) ? a.processes : [];
  const procSig = procs.map((p) => [
    p && p.pid != null ? String(p.pid) : '',
    p && p.uin != null ? String(p.uin) : '',
    p && p.injected === true ? '1' : '0',
    p && p.status ? String(p.status) : '',
  ].join(':')).join(',');
  return [
    !!(mr.upstream && mr.upstream.up),
    !!(mr.onebot && mr.onebot.http && mr.onebot.http.up),
    !!(mr.onebot && mr.onebot.ws && mr.onebot.ws.up),
    m.up === true,
    m.port == null ? '' : String(m.port),
    m.reason || '',
    !!(mr.auth && mr.auth.configured),
    // 自动设置（服务端可选字段；缺省视为关闭，老后端签名只是多几个固定位）
    a.enabled === true ? '1' : '0',
    a.autoLogin === true ? '1' : '0',
    a.autoInject === true ? '1' : '0',
    a.targetUin == null ? '' : String(a.targetUin),
    a.hasPassword === true ? '1' : '0',
    a.loggedIn === true ? '1' : '0',
    a.authLocked === true ? '1' : '0',
    a.authError || '',
    a.lastInjectedUin == null ? '' : String(a.lastInjectedUin),
    a.lastInjectedPid == null ? '' : String(a.lastInjectedPid),
    a.lastError || '',
    procSig,
  ].join('|');
}

function makeLamp(ui, label) {
  const wrap = ui.el('span', 'sl-lamp');
  wrap.style.display = 'inline-flex';
  wrap.style.alignItems = 'center';
  wrap.style.gap = '6px';
  const led = ui.el('span', 'led state-down');
  const txt = ui.el('span', null, label);
  txt.style.fontSize = '12px';
  txt.style.whiteSpace = 'nowrap';
  wrap.appendChild(led);
  wrap.appendChild(txt);
  return { wrap, led, txt };
}

function setLamp(lamp, up) {
  if (!lamp) return;
  lamp.led.className = up === true ? 'led state-ok' : 'led state-down';
}

/* ------------------------------------------------------------------ */
/* 四口状态灯珠栏 + 容错定高 iframe 舞台（实例作用域，随 dispose 回收）   */
/* ------------------------------------------------------------------ */

function slEl(ui, tag, cls, text) {
  if (ui && typeof ui.el === 'function') return ui.el(tag, cls, text);
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
}

/* 四口探测位：静态配置（不可变），在线态由 applyStatus 轮询回填。 */
const SNOWLUMA_PORTS = [
  { id: 'snowluma', label: 'SnowLuma :5099' },
  { id: 'mirror', label: '镜像口 :3111/:5111' },
  { id: 'http', label: 'OneBot HTTP :3000' },
  { id: 'ws', label: 'OneBot WS :3001' },
];

/* ① 四口独立状态灯珠头栏。 */
function createFourPortStatusBar(ui) {
  const bar = slEl(ui, 'div', 'sl-port-bar');
  bar.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px;margin-bottom:8px;';

  const cells = new Map();
  for (const p of SNOWLUMA_PORTS) {
    const cell = slEl(ui, 'div', 'sl-port-cell');
    cell.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border:1px solid var(--line);background:var(--bg);';

    const left = slEl(ui, 'span', 'sl-port-name');
    left.style.cssText = 'display:flex;align-items:center;gap:6px;min-width:0;font-family:var(--font-mono);font-variant-numeric:tabular-nums;';
    const dot = slEl(ui, 'span', 'sl-led-dot');
    dot.style.cssText = 'width:8px;height:8px;border-radius:50%;display:inline-block;flex:0 0 auto;background:var(--warn);';
    const name = slEl(ui, 'span', null, p.label);
    left.appendChild(dot);
    left.appendChild(name);

    const stateText = slEl(ui, 'span', 'sl-port-state', '检测中');
    stateText.style.cssText = 'font-size:12px;color:var(--text-dim);font-family:var(--font-mono);font-variant-numeric:tabular-nums;';
    cell.appendChild(left);
    cell.appendChild(stateText);
    bar.appendChild(cell);
    cells.set(p.id, { dot, stateText });
  }

  return {
    el: bar,
    update(statusMap = {}) {
      for (const p of SNOWLUMA_PORTS) {
        const entry = cells.get(p.id);
        if (!entry) continue;
        const s = statusMap[p.id];
        const up = s === true || (s && s.ok === true) || (s && s.online === true) || (s && s.status === 'online');
        const down = s === false || (s && s.ok === false) || (s && s.online === false) || (s && s.status === 'offline');
        entry.dot.style.background = up ? 'var(--ok)' : down ? 'var(--bad)' : 'var(--warn)';
        entry.stateText.style.color = up ? 'var(--ok)' : down ? 'var(--bad)' : 'var(--text-dim)';
        entry.stateText.textContent = up ? '在线' : down ? '离线' : '未知';
      }
    },
  };
}

/* ② 容错定高 iframe 舞台：超时 / 上游异常自动切诊断卡，含重载与二次确认重启。 */
function createResilientIframeStage(ui, ctx, { initialSrc = '', timeoutMs = 8000, onReloaded } = {}) {
  const stage = slEl(ui, 'div', 'sl-iframe-stage');
  stage.style.cssText = 'position:relative;height:540px;border:1px solid var(--line);background:var(--bg);overflow:hidden;';

  const iframe = document.createElement('iframe');
  iframe.className = 'sl-stage-frame';
  iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:var(--bg);';
  iframe.setAttribute('referrerpolicy', 'no-referrer');

  const diag = slEl(ui, 'div', 'sl-stage-diag');
  diag.style.cssText = 'position:absolute;inset:0;display:none;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;background:var(--bg);border:1px solid var(--bad);text-align:center;';

  const title = slEl(ui, 'div', 'sl-diag-title', '镜像画面不可用');
  title.style.cssText = 'color:var(--bad);font-size:14px;';
  const reasonEl = slEl(ui, 'div', 'sl-diag-reason', '');
  reasonEl.style.cssText = 'color:var(--text-dim);font-size:12px;max-width:460px;overflow-wrap:anywhere;';

  const btnRow = slEl(ui, 'div', 'sl-diag-actions');
  btnRow.style.cssText = 'display:flex;align-items:center;gap:10px;';
  const reloadBtn = slEl(ui, 'button', 'btn is-ghost', '重载镜像');
  const restartBtn = slEl(ui, 'button', 'btn is-warn', '重启 SnowLuma');
  reloadBtn.type = 'button';
  restartBtn.type = 'button';
  btnRow.appendChild(reloadBtn);
  btnRow.appendChild(restartBtn);
  diag.appendChild(title);
  diag.appendChild(reasonEl);
  diag.appendChild(btnRow);

  stage.appendChild(iframe);
  stage.appendChild(diag);

  let loadTimer = null;
  let postTimer = null;
  let currentSrc = initialSrc || '';

  const clearLoadTimer = () => {
    if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
  };
  const clearPostTimer = () => {
    if (postTimer) { clearTimeout(postTimer); postTimer = null; }
  };

  const showDiag = (reason) => {
    clearLoadTimer();
    reasonEl.textContent = reason || '上游镜像连接超时或返回异常状态，请检查 :3111/:5111 与 :5099 进程。';
    diag.style.display = 'flex';
  };

  const hideDiag = () => {
    clearLoadTimer();
    diag.style.display = 'none';
  };

  const loadSrc = (url) => {
    if (!url) {
      showDiag('未配置镜像入口地址');
      return;
    }
    currentSrc = url;
    hideDiag();
    clearLoadTimer();
    loadTimer = setTimeout(() => {
      if (!stage.isConnected) return;
      showDiag(`镜像加载超时（>${Math.round(timeoutMs / 1000)}s），端口 :3111/:5111 可能未就绪。`);
    }, timeoutMs);
    const sep = url.includes('?') ? '&' : '?';
    iframe.src = `${url}${sep}_t=${Date.now()}`;
  };

  const reload = () => {
    if (currentSrc) loadSrc(currentSrc);
  };

  iframe.addEventListener('load', () => {
    if (!stage.isConnected) return;
    hideDiag();
  });
  iframe.addEventListener('error', () => {
    if (!stage.isConnected) return;
    showDiag('镜像 iframe 加载错误');
  });

  reloadBtn.addEventListener('click', () => {
    reload();
    if (typeof onReloaded === 'function') onReloaded();
  });

  const confirmRestart = createInlineConfirm(restartBtn, { confirmText: '再点确认重启', ttlMs: 3000 });
  confirmRestart.onClick(async () => {
    const res = await postWithWriteGate(ctx, {
      pluginId: 'snowluma',
      family: 'snowluma',
      action: 'auto',
      url: '/api/snowluma/service',
      body: { action: 'restart' },
      buttonEl: restartBtn,
      lockKey: 'snowluma:restart',
      timeoutMs: 20000,
      busyText: '重启中…',
    });
    if (!res.ok) {
      showDiag(`重启 SnowLuma 失败：${res.error || '未知错误'}`);
      return;
    }
    clearPostTimer();
    postTimer = setTimeout(() => {
      postTimer = null;
      if (stage.isConnected) reload();
    }, 1500);
  });

  const reset = () => {
    clearLoadTimer();
    clearPostTimer();
    diag.style.display = 'none';
    reasonEl.textContent = '';
    iframe.removeAttribute('src');
  };

  if (initialSrc) loadSrc(initialSrc);

  return {
    el: stage,
    loadSrc,
    reload,
    reset,
    currentSrc: () => currentSrc,
    markUpstreamDown: showDiag,
    dispose() {
      clearLoadTimer();
      clearPostTimer();
    },
  };
}

/* 舞台访问薄封装：空态 / 切页由现有流程调用，内部全部走实例舞台。 */
function ensureFrame(ui, st, url, attach) {
  if (!st.iframeStage) return;
  if (attach || st.iframeStage.currentSrc() !== url) st.iframeStage.loadSrc(url);
}

function removeFrame(st) {
  if (st.iframeStage) st.iframeStage.reset();
}

/** 轻刷一次镜像 iframe：加 ?t= 防缓存，让内嵌 WebUI 重新吃 bootstrap 脚本。 */
function reloadFrame(st) {
  if (st.iframeStage) st.iframeStage.reload();
}

function showEmpty(ui, st, title, hint, reason) {
  if (!st.emptyBox || !st.emptyBox.isConnected) {
    const emptyBox = ui.el('div', 'sl-empty');
    emptyBox.style.flex = '1 1 auto';
    emptyBox.style.minHeight = '0';
    emptyBox.style.display = 'flex';
    emptyBox.style.alignItems = 'center';
    emptyBox.style.justifyContent = 'center';
    st.stage.appendChild(emptyBox);
    st.emptyBox = emptyBox;
  }
  st.emptyBox.replaceChildren();
  const retry = toolButton(ui, '重试');
  onActivate(retry, () => { void refreshStatus(st); });
  const detail = reason ? `${hint}（原因：${reason}）` : hint;
  st.emptyBox.appendChild(ui.emptyState(title, null, detail, retry));
}

function hideEmpty(st) {
  if (st.emptyBox) {
    st.emptyBox.remove();
    st.emptyBox = null;
  }
}

function ensureNotice(ui, st) {
  if (st.notice && st.notice.isConnected) return st.notice;
  const notice = ui.el('div', 'sl-notice');
  notice.style.flex = 'none';
  notice.style.display = 'flex';
  notice.style.alignItems = 'center';
  notice.style.gap = '10px';
  notice.style.height = '28px';
  notice.style.padding = '0 8px';
  notice.style.borderBottom = '1px solid var(--line)';
  const text = ui.el('span', null, '需在嵌入页内输入一次访问令牌（会记住）');
  text.style.fontSize = '12px';
  text.style.color = 'var(--fg-3)';
  const tab = ui.el('a', 'tool-btn', '打开独立标签页');
  tab.setAttribute('target', '_blank');
  tab.setAttribute('rel', 'noopener');
  notice.appendChild(text);
  notice.appendChild(tab);
  st.stage.parentNode.insertBefore(notice, st.stage);
  st.notice = notice;
  st.noticeText = text;
  st.noticeTab = tab;
  return notice;
}

function showNotice(ui, st, url) {
  const notice = ensureNotice(ui, st);
  notice.style.display = 'flex';
  st.noticeTab.setAttribute('href', url);
}

function hideNotice(st) {
  if (st.notice) st.notice.style.display = 'none';
}

/* ------------------------------------------------------------------ */
/* 自动设置：顶部胶囊 + 折叠抽屉                                        */
/* ------------------------------------------------------------------ */

/** 胶囊文案：按 mr.auto 实时切档（认证锁定 > 关 > 待填密码 > 已注入 > 已登录 > 开）。 */
function setAutoPill(st, auto) {
  const pill = st.autoPill;
  if (!pill) return;
  const a = auto || {};
  const inj = injectedUin(a);
  let text;
  let tone;
  if (a.authLocked === true) {
    text = `自动: 认证锁定(${a.authError || '失败'})`;
    tone = 'bad';
  } else if (a.enabled !== true) {
    text = '自动: 关';
    tone = 'dim';
  } else if (a.hasPassword !== true && a.autoLogin === true) {
    text = '自动: 待填密码';
    tone = 'warn';
  } else if (inj) {
    text = `自动: 开 · 已注入 ${inj}`;
    tone = 'led';
  } else if (a.loggedIn === true) {
    text = '自动: 开 · 已登录';
    tone = 'led';
  } else {
    text = '自动: 开';
    tone = 'led';
  }
  pill.textContent = text;
  pill.style.color = AUTO_TONE[tone] || 'var(--text-dim)';
  pill.style.textShadow = tone === 'bad' ? '0 0 5px rgba(var(--bad-rgb), .32), 0 0 14px rgba(var(--bad-rgb), .10)'
    : tone === 'warn' ? '0 0 5px rgba(var(--warn-rgb), .32), 0 0 14px rgba(var(--warn-rgb), .10)'
    : tone === 'led' ? '0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10)'
    : '';
  pill.setAttribute('title', text);
}

/** 固定高度回执槽：成功/失败只换文案与色，不让抽屉高度抖。 */
function setAutoNote(st, ok, text) {
  const note = st.autoNote;
  if (!note) return;
  note.classList.toggle('is-ok', ok === true);
  note.classList.toggle('is-err', ok === false);
  const msg = text == null ? '' : String(text);
  note.textContent = msg;
  note.setAttribute('title', msg);
}

/** 保存 / 立即执行 互斥锁：忙时降透明度 + 掐掉指针，处理函数自己也会早退。 */
function applyAutoBusy(st) {
  const busy = st.autoBusy === true;
  [st.autoSave, st.autoRun].forEach((node) => {
    if (!node) return;
    node.style.opacity = busy ? '0.55' : '';
    node.style.pointerEvents = busy ? 'none' : '';
  });
}

/** 合并 knownUins 与 processes 里的真实 QQ；进程元数据优先（昵称 / 已注入 / 可加载）。
    状态快照优先，GET /auto 全量兜底（老后端 status.auto 可能不带 knownUins）。 */
function collectUins(st) {
  const primary = st.autoStatus || {};
  const fallback = st.autoData || {};
  const out = [];
  const seen = new Set();
  const push = (uin, tag) => {
    const u = uin == null ? '' : String(uin).trim();
    if (!/^\d+$/.test(u) || seen.has(u)) return;
    seen.add(u);
    out.push({ uin: u, tag: tag || '' });
  };
  const psA = Array.isArray(primary.processes) ? primary.processes : [];
  const psB = Array.isArray(fallback.processes) ? fallback.processes : [];
  psA.concat(psB).forEach((p) => {
    if (!p) return;
    const tag = p.injected === true ? '已注入' : (p.status || '可加载');
    push(p.uin, p.nickname ? String(p.nickname) : tag);
  });
  const known = Array.isArray(primary.knownUins) && primary.knownUins.length > 0
    ? primary.knownUins
    : (Array.isArray(fallback.knownUins) ? fallback.knownUins : []);
  known.forEach((u) => push(u, '可加载'));
  return out;
}

function dimText(ui, text, size) {
  const node = ui.el('span', null, text);
  node.style.fontSize = size || '11px';
  node.style.color = 'var(--text-dim)';
  node.style.whiteSpace = 'nowrap';
  return node;
}

function renderChips(st) {
  const host = st.autoChips;
  if (!host) return;
  const ui = st.ctx.ui;
  host.replaceChildren();
  const list = collectUins(st);
  if (list.length === 0) {
    host.appendChild(dimText(ui, '暂无已知 QQ', '11px'));
    return;
  }
  list.forEach((item) => {
    const wrap = ui.el('span');
    wrap.style.display = 'inline-flex';
    wrap.style.alignItems = 'center';
    wrap.style.gap = '4px';
    const chip = ui.el('span', 'opt-btn is-ghost', item.uin);
    chip.style.height = '20px';
    chip.style.padding = '0 6px';
    chip.style.fontSize = '11.5px';
    actionable(chip).setAttribute('aria-label', `填入 QQ ${item.uin}`);
    onActivate(chip, () => {
      if (!st.autoTarget) return;
      st.autoTarget.value = item.uin;
      st.autoForm.targetUin = item.uin;
      st.drawerDirty = true;
      setAutoNote(st, null, '已填入 ' + item.uin + '，记得保存');
    });
    wrap.appendChild(chip);
    if (item.tag) wrap.appendChild(dimText(ui, item.tag, '10.5px'));
    host.appendChild(wrap);
  });
}

function renderProcs(st) {
  const host = st.autoProcs;
  if (!host) return;
  const primary = st.autoStatus || {};
  const a = Array.isArray(primary.processes) ? primary : (st.autoData || {});
  const ps = Array.isArray(a.processes) ? a.processes : [];
  const parts = [];
  ps.forEach((p) => {
    if (!p) return;
    const bits = [];
    bits.push(p.uin != null ? String(p.uin) : (p.nickname || p.name || 'QQ'));
    if (p.pid != null) bits.push('PID ' + String(p.pid));
    bits.push(p.injected === true ? '已注入' : (p.status || '可用'));
    parts.push(bits.join(' · '));
  });
  if (parts.length === 0) {
    host.textContent = a.loggedIn === true ? '5099 在跑，未列出 QQ 进程' : '未发现 5099 QQ 进程';
  } else {
    host.textContent = parts.join('  ｜  ');
  }
  host.setAttribute('title', host.textContent);
}

/** 「清除密码」待清除态：不下发请求，下一次保存带 clearPassword:true。 */
function applyClearBtn(st) {
  const btn = st.autoClear;
  if (!btn) return;
  const on = st.autoForm.clearPassword === true;
  btn.textContent = on ? '待清除' : '清除密码';
  btn.classList.toggle('is-danger', on);
  btn.classList.toggle('is-ghost', !on);
}

/**
 * 把 auto 状态回填到抽屉控件。
 * force=true（保存后 / 显式同步）才覆盖用户正在填的内容；否则 drawerDirty 时只刷胶囊、
 * 快捷胶囊与进程小览，绝不动密码 / QQ 输入。
 */
function applyAutoState(st, data, force) {
  const a = data && typeof data === 'object' ? data : {};
  st.autoStatus = a;
  setAutoPill(st, a);
  renderChips(st);
  renderProcs(st);

  if (force === true) st.drawerDirty = false;
  if (st.drawerDirty && force !== true) return;

  const form = st.autoForm;
  form.enabled = a.enabled === true;
  form.autoLogin = a.autoLogin === true;
  form.autoInject = a.autoInject === true;
  form.hasPassword = a.hasPassword === true;
  form.clearPassword = false;
  form.targetUin = a.targetUin == null ? '' : String(a.targetUin);

  if (st.autoEnabled) st.autoEnabled.box.checked = form.enabled;
  if (st.autoLogin) st.autoLogin.box.checked = form.autoLogin;
  if (st.autoInject) st.autoInject.box.checked = form.autoInject;
  if (st.autoTarget) st.autoTarget.value = form.targetUin;
  if (st.autoPw) {
    st.autoPw.value = '';
    st.autoPw.placeholder = form.hasPassword ? '已保存密码（留空不改）' : '输入 SnowLuma WebUI 密码';
  }
  applyClearBtn(st);
}

/** 拉一次 GET /api/snowluma/auto（打开抽屉 / 显式同步）。force 才回填用户输入。 */
async function loadAuto(st, force) {
  if (!st || !st.ctx) return;
  let data = null;
  try {
    data = await st.ctx.api.get('/api/snowluma/auto');
  } catch {
    data = null;
  }
  if (!data || data.ok !== true) {
    setAutoNote(st, false, '✗ 拉取自动设置失败');
    return;
  }
  st.autoData = data;
  applyAutoState(st, data, force === true);
}

/** 保存（save）/ 立即执行（run）：统一走写闸签发一次性 token，passthroughErrors 透出业务错误码。 */
async function runAutoAction(st, mode) {
  if (!st || !st.ctx || st.autoBusy === true) return;
  const form = st.autoForm;
  st.autoBusy = true;
  applyAutoBusy(st);
  setAutoNote(st, null, mode === 'run' ? '执行中…' : '保存中…');
  try {
    let body;
    if (mode === 'run') {
      body = { action: 'run' };
    } else {
      body = {
        action: 'save',
        enabled: form.enabled === true,
        autoLogin: form.autoLogin === true,
        autoInject: form.autoInject === true,
        targetUin: form.targetUin,
      };
      const pw = st.autoPw ? String(st.autoPw.value || '') : '';
      // 二者互斥：有明文新密码就只发 password；留空才允许发 clearPassword。
      if (pw) body.password = pw;
      else if (form.clearPassword === true) body.clearPassword = true;
    }
    const triggerBtn = mode === 'run' ? st.autoRun : st.autoSave;
    const res = await postWithWriteGate(st.ctx, {
      pluginId: 'snowluma',
      family: 'snowluma',
      action: 'auto',
      url: '/api/snowluma/auto',
      body,
      buttonEl: triggerBtn,
      lockKey: 'snowluma:auto',
      timeoutMs: mode === 'run' ? AUTO_RUN_TIMEOUT_MS : AUTO_SAVE_TIMEOUT_MS,
      busyText: mode === 'run' ? '执行中…' : '保存中…',
    });
    if (!res.ok) {
      setAutoNote(st, false, '✗ ' + (res.error || 'SnowLuma 动作执行失败'));
      return;
    }

    const data = res.data && typeof res.data === 'object' ? res.data : {};
    st.drawerDirty = false;
    if (st.autoPw) st.autoPw.value = '';
    form.clearPassword = false;
    setAutoNote(st, true, mode === 'run' ? '✓ 已执行' : '✓ 已保存并执行');

    const next = data.auto && typeof data.auto === 'object' ? data.auto : null;
    if (next) applyAutoState(st, next, true);
    else await loadAuto(st, true);

    // 免密跳转：登录态刚就绪且舞台在场时轻刷一次，让内嵌 WebUI 立刻吃 bootstrap 脚本。
    const loggedIn = !!(st.autoStatus && st.autoStatus.loggedIn === true);
    if (loggedIn && st.iframeStage) reloadFrame(st);
  } catch (err) {
    const msg = err && err.message ? String(err.message) : '请求异常';
    setAutoNote(st, false, '✗ ' + msg);
  } finally {
    st.autoBusy = false;
    applyAutoBusy(st);
  }
}

async function toggleDrawer(st) {
  if (!st.drawer) return;
  st.drawerOpen = !st.drawerOpen;
  st.drawer.hidden = !st.drawerOpen;
  st.drawer.style.display = st.drawerOpen ? 'flex' : 'none';
  if (st.autoBtn) {
    st.autoBtn.textContent = st.drawerOpen ? '收起' : '自动设置';
    st.autoBtn.classList.toggle('is-active', st.drawerOpen);
    st.autoBtn.setAttribute('aria-expanded', st.drawerOpen ? 'true' : 'false');
  }
  if (st.drawerOpen) await loadAuto(st, false);
}

function flexRow(ui, gap) {
  const row = ui.el('div', 'sl-auto-row');
  row.style.display = 'flex';
  row.style.alignItems = 'center';
  row.style.gap = gap || '8px';
  row.style.flexWrap = 'wrap';
  row.style.minWidth = '0';
  return row;
}

function textInput(ui, type, placeholder) {
  const inp = ui.el('input', 'sl-auto-input');
  inp.type = type;
  inp.setAttribute('autocomplete', 'off');
  inp.setAttribute('spellcheck', 'false');
  inp.placeholder = placeholder || '';
  inp.style.background = 'var(--bg)';
  inp.style.color = 'var(--fg)';
  inp.style.border = '1px solid var(--line)';
  inp.style.fontFamily = 'var(--font-mono)';
  inp.style.fontSize = '12px';
  inp.style.height = '22px';
  inp.style.padding = '0 6px';
  inp.style.minWidth = '0';
  inp.style.outline = 'none';
  return inp;
}

function checkRow(ui, label, onChange) {
  const wrap = ui.el('label', 'sl-auto-check');
  wrap.style.display = 'inline-flex';
  wrap.style.alignItems = 'center';
  wrap.style.gap = '5px';
  wrap.style.fontSize = '12px';
  wrap.style.color = 'var(--fg)';
  wrap.style.cursor = 'pointer';
  wrap.style.whiteSpace = 'nowrap';
  const box = ui.el('input');
  box.type = 'checkbox';
  box.style.margin = '0';
  box.addEventListener('change', () => onChange(box.checked === true));
  wrap.appendChild(box);
  wrap.appendChild(ui.el('span', null, label));
  return { wrap, box };
}

function field(ui, label, control) {
  const wrap = ui.el('span', 'sl-auto-field');
  wrap.style.display = 'inline-flex';
  wrap.style.alignItems = 'center';
  wrap.style.gap = '6px';
  wrap.style.minWidth = '0';
  wrap.appendChild(dimText(ui, label, '11.5px'));
  wrap.appendChild(control);
  return wrap;
}

/** 折叠抽屉：3 开关 / 密码 / 注入 QQ / 快捷胶囊 / 进程小览 / 动作 + 固定回执槽，共 4 行。 */
function buildDrawer(ui, st) {
  const drawer = ui.el('div', 'sl-auto');
  drawer.hidden = true;
  drawer.style.display = 'none';
  drawer.style.flex = 'none';
  drawer.style.flexDirection = 'column';
  drawer.style.gap = '6px';
  drawer.style.padding = '8px 10px';
  drawer.style.background = 'var(--surface)';
  drawer.style.borderBottom = '1px solid var(--line)';
  drawer.style.maxHeight = '148px';
  drawer.style.overflowY = 'auto';
  drawer.style.overflowX = 'hidden';

  /* 行1：三开关 + 同步（显式刷新才覆盖用户正在填的内容）。 */
  const row1 = flexRow(ui, '14px');
  const cEnabled = checkRow(ui, '启用自动设置模式', (v) => {
    st.autoForm.enabled = v;
    st.drawerDirty = true;
  });
  const cLogin = checkRow(ui, '首次配密登录', (v) => {
    st.autoForm.autoLogin = v;
    st.drawerDirty = true;
  });
  const cInject = checkRow(ui, '自动注入指定 QQ', (v) => {
    st.autoForm.autoInject = v;
    st.drawerDirty = true;
  });
  row1.appendChild(cEnabled.wrap);
  row1.appendChild(cLogin.wrap);
  row1.appendChild(cInject.wrap);
  const row1Spacer = ui.el('span');
  row1Spacer.style.flex = '1 1 auto';
  row1.appendChild(row1Spacer);
  const syncBtn = ui.el('span', 'opt-btn is-ghost', '同步');
  syncBtn.style.height = '20px';
  syncBtn.style.padding = '0 8px';
  syncBtn.style.fontSize = '11.5px';
  actionable(syncBtn).setAttribute('title', '重新拉取服务端状态并覆盖当前输入');
  onActivate(syncBtn, () => { void loadAuto(st, true); });
  row1.appendChild(syncBtn);

  /* 行2：WebUI 密码 + 清除 + 注入 QQ + 保存 / 立即执行。 */
  const row2 = flexRow(ui, '8px');
  const pw = textInput(ui, 'password', '输入 SnowLuma WebUI 密码');
  pw.style.width = '190px';
  pw.addEventListener('input', () => {
    st.drawerDirty = true;
    // 一旦重新输入密码，取消「待清除」意图，避免同时下发 password 与 clearPassword。
    if (st.autoForm.clearPassword) {
      st.autoForm.clearPassword = false;
      applyClearBtn(st);
    }
  });
  const clearBtn = ui.el('span', 'opt-btn is-ghost', '清除密码');
  clearBtn.style.height = '20px';
  clearBtn.style.padding = '0 8px';
  clearBtn.style.fontSize = '11.5px';
  actionable(clearBtn);
  onActivate(clearBtn, () => {
    if (st.autoForm.clearPassword === true) {
      st.autoForm.clearPassword = false;
      applyClearBtn(st);
      setAutoNote(st, null, '已取消清除');
      return;
    }
    if (st.autoForm.hasPassword !== true) {
      setAutoNote(st, null, '当前没有已保存的密码');
      return;
    }
    // 清除动作同时丢弃输入框里未保存的新密码，避免 password 与 clearPassword 同时下发。
    if (st.autoPw) st.autoPw.value = '';
    st.autoForm.clearPassword = true;
    st.drawerDirty = true;
    applyClearBtn(st);
    setAutoNote(st, null, '下次保存将清空密码');
  });

  const target = textInput(ui, 'text', 'QQ 号');
  target.inputMode = 'numeric';
  target.style.width = '104px';
  target.addEventListener('input', () => {
    const digits = String(target.value || '').replace(/[^0-9]/g, '');
    if (digits !== target.value) target.value = digits;
    st.autoForm.targetUin = digits;
    st.drawerDirty = true;
  });

  const saveBtn = ui.el('span', 'opt-btn is-primary', '保存设置');
  saveBtn.style.height = '22px';
  saveBtn.style.padding = '0 10px';
  saveBtn.style.fontSize = '11.5px';
  actionable(saveBtn);
  onActivate(saveBtn, () => { void runAutoAction(st, 'save'); });

  const runBtn = ui.el('span', 'opt-btn is-ghost', '立即执行');
  runBtn.style.height = '22px';
  runBtn.style.padding = '0 10px';
  runBtn.style.fontSize = '11.5px';
  actionable(runBtn);
  onActivate(runBtn, () => { void runAutoAction(st, 'run'); });

  row2.appendChild(field(ui, 'WebUI 密码', pw));
  row2.appendChild(clearBtn);
  row2.appendChild(field(ui, '注入 QQ', target));
  row2.appendChild(saveBtn);
  row2.appendChild(runBtn);

  /* 行3：快捷胶囊 + 只读进程小览。 */
  const row3 = flexRow(ui, '8px');
  const chips = ui.el('span', 'sl-auto-chips');
  chips.style.display = 'inline-flex';
  chips.style.alignItems = 'center';
  chips.style.flexWrap = 'wrap';
  chips.style.gap = '6px';
  chips.style.minWidth = '0';
  chips.appendChild(dimText(ui, '暂无已知 QQ', '11px'));
  const procs = ui.el('span', 'sl-auto-procs');
  procs.style.fontFamily = 'var(--font-mono)';
  procs.style.fontSize = '11.5px';
  procs.style.color = 'var(--text-dim)';
  procs.style.whiteSpace = 'nowrap';
  procs.style.overflow = 'hidden';
  procs.style.textOverflow = 'ellipsis';
  procs.style.flex = '1 1 180px';
  procs.style.minWidth = '0';
  row3.appendChild(dimText(ui, '快捷', '11px'));
  row3.appendChild(chips);
  row3.appendChild(procs);

  /* 行4：固定高度回执槽（✓ 已保存并执行 / ✗ 失败原因）。 */
  const note = ui.el('span', 'setting-result sl-auto-note');
  note.style.display = 'block';
  note.style.height = '16px';
  note.style.lineHeight = '16px';
  note.style.fontSize = '11.5px';
  note.style.fontFamily = 'var(--font-mono)';
  note.style.whiteSpace = 'nowrap';
  note.style.overflow = 'hidden';
  note.style.textOverflow = 'ellipsis';
  note.style.margin = '0';

  drawer.appendChild(row1);
  drawer.appendChild(row2);
  drawer.appendChild(row3);
  drawer.appendChild(note);

  st.drawer = drawer;
  st.autoEnabled = cEnabled;
  st.autoLogin = cLogin;
  st.autoInject = cInject;
  st.autoPw = pw;
  st.autoClear = clearBtn;
  st.autoTarget = target;
  st.autoSave = saveBtn;
  st.autoRun = runBtn;
  st.autoChips = chips;
  st.autoProcs = procs;
  st.autoNote = note;
  return drawer;
}

/* ------------------------------------------------------------------ */
/* 状态应用 / 轮询                                                      */
/* ------------------------------------------------------------------ */

function applyStatus(ui, st, mr, attach) {
  if (!mr || mr.ok === false) {
    removeFrame(st);
    if (st.portBar) st.portBar.update({ snowluma: false, mirror: false, http: false, ws: false });
    showEmpty(ui, st, '接口未接入', '状态接口不可用，恢复后此处展示镜像与探活结果。', null);
    st.portEl.textContent = '镜像未起';
    hideNotice(st);
    setAutoPill(st, st.autoStatus);
    return;
  }

  const m = mr.mirror || {};
  const configured = !!(mr.auth && mr.auth.configured);
  const upstreamUp = !!(mr.upstream && mr.upstream.up);
  const mirrorUp = m.up === true;
  const httpUp = !!(mr.onebot && mr.onebot.http && mr.onebot.http.up);
  const wsUp = !!(mr.onebot && mr.onebot.ws && mr.onebot.ws.up);
  setLamp(st.lampUp, upstreamUp);
  setLamp(st.lampHttp, httpUp);
  setLamp(st.lampWs, wsUp);
  if (st.portBar) st.portBar.update({ snowluma: upstreamUp, mirror: mirrorUp, http: httpUp, ws: wsUp });

  // 自动设置随状态一起回填：只刷胶囊/胶囊/进程，控件受 drawerDirty 保护。
  if (mr.auto && typeof mr.auto === 'object') applyAutoState(st, mr.auto, false);
  else setAutoPill(st, st.autoStatus);

  if (mirrorUp && m.iframeUrl) {
    hideEmpty(st);
    ensureFrame(ui, st, m.iframeUrl, attach);
    st.portEl.textContent = `127.0.0.1:${m.port}`;
    // 未配置令牌：壳层提示一行 + 独立标签按钮；已配置或自动免密就绪则不显示。
    const a = st.autoStatus || {};
    const autoReady = a.enabled === true && a.autoLogin === true && a.loggedIn === true;
    if (!configured && !autoReady) showNotice(ui, st, m.iframeUrl);
    else hideNotice(st);
  } else {
    removeFrame(st);
    // :5099 或镜像口离线：0ms 内弹出舞台诊断卡。
    if (!upstreamUp || !mirrorUp) {
      if (st.iframeStage) st.iframeStage.markUpstreamDown('上游端口离线');
    }
    showEmpty(ui, st, '镜像源未起', '镜像监听未起，可点重试。', m.reason || null);
    st.portEl.textContent = '镜像未起';
    hideNotice(st);
  }
}

async function refreshStatus(st) {
  if (!st || !st.ctx) return;
  let mr;
  try {
    mr = await st.ctx.api.get('/api/snowluma/status');
  } catch {
    return;
  }
  st.lastSig = signature(mr);
  applyStatus(st.ctx.ui, st, mr, false);
}

export default {
  stage: 'P2',

  async render(ctx) {
    const ui = ctx.ui;
    const st = createState(ctx);

    const root = ui.el('div', 'snowluma-page');
    root.style.display = 'flex';
    root.style.flexDirection = 'column';
    root.style.flex = '1 1 auto';
    root.style.minHeight = '0';
    root.style.minWidth = '0';

    const bar = ui.el('div', 'sl-bar');
    bar.style.flex = 'none';
    bar.style.display = 'flex';
    bar.style.alignItems = 'center';
    bar.style.gap = '12px';
    bar.style.flexWrap = 'wrap';
    bar.style.height = '28px';
    bar.style.padding = '0 8px';
    bar.style.borderBottom = '1px solid var(--line)';

    const lampUp = makeLamp(ui, '5099 界面');
    const lampHttp = makeLamp(ui, '3000 OneBot');
    const lampWs = makeLamp(ui, '3001 WS');
    bar.appendChild(lampUp.wrap);
    bar.appendChild(lampHttp.wrap);
    bar.appendChild(lampWs.wrap);

    const portEl = ui.el('span', 'sl-port');
    portEl.style.fontFamily = 'var(--font-mono)';
    portEl.style.fontSize = '12px';
    portEl.style.color = 'var(--fg-3)';
    portEl.style.minWidth = '0';
    bar.appendChild(portEl);

    const spacer = ui.el('span');
    spacer.style.flex = '1 1 auto';
    bar.appendChild(spacer);

    /* 自动模式胶囊 + 折叠按钮：放在服务按钮之前，紧凑对齐右上操作区。 */
    const autoPill = ui.el('span', 'sl-auto-pill', '自动: 关');
    autoPill.style.display = 'inline-flex';
    autoPill.style.alignItems = 'center';
    autoPill.style.flex = 'none';
    autoPill.style.height = '20px';
    autoPill.style.padding = '0 8px';
    autoPill.style.border = '1px solid var(--line)';
    autoPill.style.background = 'var(--bg)';
    autoPill.style.fontFamily = 'var(--font-mono)';
    autoPill.style.fontSize = '11.5px';
    autoPill.style.whiteSpace = 'nowrap';
    autoPill.style.color = 'var(--text-dim)';
    bar.appendChild(autoPill);

    const autoBtn = ui.el('span', 'opt-btn is-ghost', '自动设置');
    autoBtn.style.height = '22px';
    autoBtn.style.padding = '0 9px';
    autoBtn.style.fontSize = '11.5px';
    autoBtn.style.flex = 'none';
    actionable(autoBtn).setAttribute('aria-expanded', 'false');
    onActivate(autoBtn, () => { void toggleDrawer(st); });
    bar.appendChild(autoBtn);

    /* 服务写按钮宿主：manifest.actions[] 的 service 族三条由渲染器挂进来。 */
    const actHost = ui.el('span');
    actHost.style.display = 'inline-flex';
    actHost.style.alignItems = 'center';
    actHost.style.gap = '6px';
    bar.appendChild(actHost);

    const refreshBtn = toolButton(ui, '刷新');
    onActivate(refreshBtn, () => { reloadFrame(st); });
    bar.appendChild(refreshBtn);

    const drawer = buildDrawer(ui, st);

    const portBar = createFourPortStatusBar(ui);
    const iframeStage = createResilientIframeStage(ui, ctx, { timeoutMs: LOAD_TIMEOUT_MS });
    const stage = iframeStage.el;
    stage.style.flex = '1 1 auto';
    stage.style.minHeight = '0';
    stage.style.minWidth = '0';

    root.appendChild(bar);
    root.appendChild(portBar.el);
    root.appendChild(drawer);
    root.appendChild(stage);

    st.root = root;
    st.bar = bar;
    st.stage = stage;
    st.portBar = portBar;
    st.iframeStage = iframeStage;
    st.lampUp = lampUp;
    st.lampHttp = lampHttp;
    st.lampWs = lampWs;
    st.portEl = portEl;
    st.autoPill = autoPill;
    st.autoBtn = autoBtn;
    root.__snowlumaState = st;
    states.set(root, st);
    st.actions = mountActions(ctx, actHost);

    let mr = null;
    try {
      mr = await ctx.api.get('/api/snowluma/status');
    } catch {
      mr = null;
    }
    st.lastSig = signature(mr);
    applyStatus(ui, st, mr, true);
    return root;
  },

  async update(ctx, host) {
    const st = states.get(host) || (host && host.__snowlumaState);
    if (!st) return;
    st.ctx = ctx;
    let mr;
    try {
      mr = await ctx.api.get('/api/snowluma/status');
    } catch {
      return;
    }
    const sig = signature(mr);
    if (sig === st.lastSig) return;
    st.lastSig = sig;
    applyStatus(ctx.ui, st, mr, false);
  },
};
