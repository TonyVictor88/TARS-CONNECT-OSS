'use strict';

// tts · 试听页：① 文本/音色/情绪/语速 + 合成  ② 结果与试听  ③ 引擎状态行。
// 数据走 ctx.api.get / ctx.api.post；DOM 只用 textContent 与 ui.el，无 HTML 字符串注入。
// 页面状态挂在 render 返回的 root 上（切页后旧节点随 #page-body 回收），不在模块级持有节点。
// 引擎探测 5 秒一轮，且只在页面可见（document.visibilityState === 'visible'）时跑。
//
// 数据口径：音色 / 情绪清单全部由后端接口下发，本页不写死任何情绪名；
// 情绪接口失败时下拉保底只剩「不指定情绪」。音色清单失败/为空时保留现有选项，
// 下一次 update 按健康探测节奏自愈重试。
//
// 样式口径：表单文字仍用 inline style 精确控制；引擎控制条走 tts.css，
// 外链不可达时由幂等注入的 TTS_INLINE_CSS 兜底。

import { makeBlock } from '../_shared/blocks.js';
import { createVuMeter, rollNumber } from '../_shared/micro-motion.js';
import { postWithWriteGate, createInlineConfirm } from '../_shared/write-client.js';

const PLUGIN_ID = 'tts';
/** 引擎单句 8~15s，长文本更久；请求超时给足（宿主侧另有 200s 兜底）。 */
const SYNTH_TIMEOUT_MS = 200_000;
const HEALTH_INTERVAL_MS = 5000;
/** 语速五档：滑动条吸附到最近档位；提交给 synth 的 speed 仍是数字。 */
const SPEED_STEPS = [0.8, 0.9, 1.0, 1.1, 1.2];
const SPEED_MIN = SPEED_STEPS[0];
const SPEED_MAX = SPEED_STEPS[SPEED_STEPS.length - 1];

const MONO = 'var(--font-mono)';
const DIM = 'var(--text-dim)';
const HI = 'var(--led-hi)';
const LED = 'var(--led)';

/** 可聚焦伪按钮（span[role=button][tabindex=0]）：click 与 Enter/Space 都触发；禁原生 button 元素。 */
function pseudoButton(ui, text, className, onClick) {
  const node = ui.el('span', className, text);
  node.role = 'button';
  node.tabIndex = 0;
  const fire = (e) => {
    e.preventDefault();
    onClick();
  };
  node.addEventListener('click', fire);
  node.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') fire(e);
  });
  return node;
}

/** 表单行：上方小标签 + 下方控件。 */
function field(ui, label, control) {
  const wrap = ui.el('div', 'tts-param-field');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '4px';
  const cap = ui.el('div', null, label);
  cap.style.fontSize = '11px';
  cap.style.lineHeight = '14px';
  cap.style.color = DIM;
  cap.style.fontFamily = MONO;
  cap.style.letterSpacing = '.04em';
  wrap.appendChild(cap);
  wrap.appendChild(control);
  return wrap;
}

/** 输入控件统一深色皮肤（壳层无该类，inline 落地）。 */
function skin(node, opts) {
  const o = opts || {};
  node.style.background = 'rgba(255,255,255,.02)';
  node.style.color = 'var(--fg)';
  node.style.border = '1px solid var(--line-strong)';
  node.style.borderRadius = '0';
  node.style.outline = 'none';
  node.style.fontFamily = MONO;
  node.style.fontSize = o.fontSize || '13px';
  node.style.padding = o.padding || '5px 8px';
  if (o.height) node.style.height = o.height;
  return node;
}

function baseName(p) {
  const s = String(p || '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
}

function fmtBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v < 1024) return String(v) + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  return (v / (1024 * 1024)).toFixed(2) + ' MB';
}

/**
 * 状态灯：在线亮灯芯（state-ok + is-lit），加载中琥珀，外来占用红，离线保持暗灯。
 * 只切 class，不写内联色值，OLED / M3 两套皮肤共用全站 .led 规则。
 */
function setLed(led, mode) {
  if (!led) return;
  led.className = 'led';
  if (mode === 'ready') {
    led.classList.add('state-ok', 'is-lit');
  } else if (mode === 'loading') {
    led.classList.add('state-degraded');
  } else if (mode === 'bad') {
    led.classList.add('state-down');
  }
}

/* ---------------------------------------------------------------- */
/* W214-P1 · 纯 DOM 辅助组件（状态/定时器/监听均在实例闭包内，随销毁清理） */
/* ---------------------------------------------------------------- */

function w214El(ui, tag, cls, text) {
  if (ui && typeof ui.el === 'function') return ui.el(tag, cls, text);
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
}

function setLedDot(dotEl, level) {
  const color = level === 'ok' ? 'var(--ok)' : level === 'warn' ? 'var(--warn)' : 'var(--bad)';
  dotEl.style.background = color;
}

/* ① 顶部 :9881 单行连通灯珠与探活 / 启停条 */
function createTtsHeaderBar(ui, ctx, onProbe) {
  const bar = w214El(ui, 'div', 'tts-head-bar');
  bar.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid var(--line);background:var(--bg);flex-wrap:wrap;';

  const left = w214El(ui, 'div', 'tts-head-left');
  left.style.cssText = 'display:flex;align-items:center;gap:8px;min-width:0;';

  const dot = w214El(ui, 'span', 'tts-led-dot');
  dot.style.cssText = 'width:8px;height:8px;border-radius:50%;display:inline-block;flex:0 0 auto;background:var(--warn);';
  const label = w214El(ui, 'span', 'tts-head-label', 'TTS · 探测中…');
  left.append(dot, label);

  const actions = w214El(ui, 'div', 'tts-head-actions');
  actions.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;';

  /* 服务启停写按钮：与 SnowLuma / VIVIAN 页对齐，优先由宿主 ctx.actions.render(family=service) 渲染。 */
  const actHost = w214El(ui, 'span', 'tts-head-service-actions');
  actHost.style.cssText = 'display:inline-flex;align-items:center;gap:6px;';
  if (ctx && ctx.actions && typeof ctx.actions.render === 'function') {
    ctx.actions.render(actHost, { selection: [], families: ['service'] });
  } else {
    const startBtn = pseudoButton(ui, '启动', 'opt-btn is-primary', () => {
      void postWithWriteGate(ctx, {
        pluginId: 'tts', family: 'service', action: 'tts-start', url: '/api/tts/start',
        body: {}, buttonEl: startBtn, lockKey: 'tts:service', timeoutMs: 210_000,
      }).then((res) => {
        label.textContent = res.ok ? 'TTS :9881 · 已触发启动' : `TTS :9881 · ${res.error || '启动失败'}`;
        setLedDot(dot, res.ok ? 'warn' : 'bad');
      });
    });
    const stopBtn = pseudoButton(ui, '停止', 'opt-btn is-danger', () => {});
    const confirmStop = createInlineConfirm(stopBtn, { confirmText: '再点确认停止', ttlMs: 3000 });
    confirmStop.onClick(async () => {
      const res = await postWithWriteGate(ctx, {
        pluginId: 'tts', family: 'service', action: 'tts-stop', url: '/api/tts/stop',
        body: {}, buttonEl: stopBtn, lockKey: 'tts:service', timeoutMs: 35_000,
      });
      label.textContent = res.ok ? 'TTS :9881 · 已停止' : `TTS :9881 · ${res.error || '停止失败'}`;
      setLedDot(dot, res.ok ? 'bad' : 'warn');
    });
    const restartBtn = pseudoButton(ui, '重启', 'opt-btn is-warn', () => {});
    const confirmRestart = createInlineConfirm(restartBtn, { confirmText: '再点确认重启', ttlMs: 3000 });
    confirmRestart.onClick(async () => {
      const res = await postWithWriteGate(ctx, {
        pluginId: 'tts', family: 'service', action: 'tts-restart', url: '/api/tts/restart',
        body: {}, buttonEl: restartBtn, lockKey: 'tts:service', timeoutMs: 210_000,
      });
      label.textContent = res.ok ? 'TTS :9881 · 已触发重启' : `TTS :9881 · ${res.error || '重启失败'}`;
      setLedDot(dot, res.ok ? 'warn' : 'bad');
    });
    actHost.append(startBtn, stopBtn, restartBtn);
  }

  const probeBtn = pseudoButton(ui, '探活', 'tool-btn', () => void onProbe(probeBtn));
  actions.append(actHost, probeBtn);
  bar.append(left, actions);

  return {
    el: bar,
    setStatus(ok, detail, activePort) {
      const tag = activePort ? `TTS :${activePort}` : 'TTS';
      setLedDot(dot, ok ? 'ok' : 'bad');
      label.textContent = ok ? `${tag} · 在线${detail ? ' (' + detail + ')' : ''}` : `${tag} · 离线${detail ? ' (' + detail + ')' : ''}`;
    },
  };
}

/* ② 输入区实时字数与超 500 字 var(--warn) 前置提示 */
function createCharCounterHint(ui, textareaEl) {
  const row = w214El(ui, 'div', 'tts-char-row');
  row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:4px;font-size:12px;color:var(--text-dim);font-family:var(--font-mono);font-variant-numeric:tabular-nums;';
  const countEl = w214El(ui, 'span', 'tts-char-count', '0 / 500 字');
  const warnEl = w214El(ui, 'span', 'tts-char-warn', '');
  row.append(countEl, warnEl);

  const sync = () => {
    const len = String(textareaEl?.value || '').length;
    countEl.textContent = `${len} / 500 字`;
    if (len > 500) {
      countEl.style.color = 'var(--warn)';
      warnEl.style.color = 'var(--warn)';
      warnEl.textContent = `超出 ${len - 500} 字，建议分段合成以防超时`;
    } else {
      countEl.style.color = 'var(--text-dim)';
      warnEl.style.color = 'var(--text-dim)';
      warnEl.textContent = '';
    }
  };
  const onInput = () => sync();
  if (textareaEl) {
    textareaEl.addEventListener('input', onInput);
    sync();
  }
  return {
    el: row,
    sync,
    dispose() {
      if (textareaEl) textareaEl.removeEventListener('input', onInput);
    },
  };
}

/* ③ 409 排队滚动条 + AbortController 取消等待按钮 */
function createQueueProgressBar(ui, onCancel) {
  const wrap = w214El(ui, 'div', 'tts-queue-bar');
  wrap.style.cssText = 'display:none;flex-direction:column;gap:6px;padding:8px 10px;border:1px solid var(--warn);background:var(--bg);';

  const top = w214El(ui, 'div', 'tts-queue-top');
  top.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;';
  const msg = w214El(ui, 'span', 'tts-queue-msg', '');
  const cancelBtn = pseudoButton(ui, '取消等待', 'opt-btn is-ghost', () => onCancel());
  top.append(msg, cancelBtn);

  const track = w214El(ui, 'div', 'tts-queue-track');
  track.style.cssText = 'width:100%;height:3px;border:1px solid var(--line);background:var(--bg);overflow:hidden;';
  const fill = w214El(ui, 'div', 'tts-queue-fill');
  fill.style.cssText = 'width:35%;height:100%;background:var(--warn);transition:transform 0.25s linear;';
  track.appendChild(fill);
  wrap.append(top, track);

  let step = 0;
  let timer = null;
  const stopAnim = () => {
    if (timer) { clearInterval(timer); timer = null; }
  };
  const startAnim = () => {
    stopAnim();
    timer = setInterval(() => {
      if (!wrap.isConnected) { stopAnim(); return; }
      if (document.hidden) return;
      step = (step + 1) % 4;
      fill.style.transform = `translateX(${step * 65}%)`;
    }, 260);
  };

  return {
    el: wrap,
    setBusy(active, text) {
      wrap.style.display = active ? 'flex' : 'none';
      msg.style.color = 'var(--text)';
      msg.textContent = text || '合成中…';
      cancelBtn.disabled = false;
      if (active) startAnim(); else stopAnim();
    },
    setQueued(text) {
      wrap.style.display = 'flex';
      msg.style.color = 'var(--warn)';
      msg.textContent = text;
      startAnim();
    },
    setIdle(text, level = 'ok') {
      stopAnim();
      wrap.style.display = text ? 'flex' : 'none';
      msg.style.color = level === 'bad' ? 'var(--bad)' : level === 'warn' ? 'var(--warn)' : 'var(--ok)';
      msg.textContent = text || '';
      cancelBtn.disabled = true;
    },
    dispose: stopAnim,
  };
}

/* ④ 底部定高 <audio controls> 试听槽 */
function createAudioPreviewSlot(ui) {
  const box = w214El(ui, 'div', 'tts-audio-slot');
  box.style.cssText = 'min-height:78px;display:flex;flex-direction:column;justify-content:space-between;gap:6px;padding:8px 10px;border:1px solid var(--line);background:var(--bg);';

  const audio = document.createElement('audio');
  audio.controls = true;
  audio.preload = 'metadata';
  audio.style.cssText = 'width:100%;height:36px;display:block;';

  const meta = w214El(ui, 'div', 'tts-audio-meta', '耗时 — ms · 时长 — s · 缓存 —');
  meta.style.cssText = 'font-size:12px;color:var(--text-dim);font-family:var(--font-mono);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';

  box.append(audio, meta);

  return {
    el: box,
    update({ src, latencyMs, durationSec, cacheHit }) {
      if (src) {
        audio.src = src;
        audio.load();
      }
      const lat = latencyMs != null ? `${latencyMs} ms` : '— ms';
      const dur = durationSec != null && Number.isFinite(Number(durationSec))
        ? `${Number(durationSec).toFixed(2)} s`
        : '— s';
      const hit = cacheHit ? '命中' : '未命中';
      meta.textContent = `耗时 ${lat} · 时长 ${dur} · 缓存 ${hit}`;
    },
  };
}

/**
 * 引擎控制条：状态头（LED + 状态词 + 摘要 / 右侧动作组）+ 结构化元信息 + 固定回执槽。
 * 所有皮肤走 tts.css / TTS_INLINE_CSS；本函数不写颜色，也不改全站 .opt-btn。
 */
function buildServiceBar(ui, ctx, st) {
  const panel = ui.el('div', 'tts-svc is-idle');
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', '引擎启停控制');
  st.svcPanel = panel;

  const head = ui.el('div', 'tts-svc-head');
  const ident = ui.el('div', 'tts-svc-ident');
  st.healthLed = ui.el('span', 'led');
  st.svcWord = ui.el('span', 'tts-svc-state', '探测中');
  st.svcSummary = ui.el('span', 'tts-svc-summary', '正在读取引擎状态…');
  ident.appendChild(st.healthLed);
  ident.appendChild(st.svcWord);
  ident.appendChild(st.svcSummary);

  const actions = ui.el('div', 'tts-svc-actions');
  ['start', 'stop', 'restart'].forEach((action) => {
    const btn = pseudoButton(ui, SVC_LABEL[action], 'tts-svc-btn opt-btn is-ghost', () => {
      void runServiceAction(ctx, st, action);
    });
    btn.setAttribute('aria-disabled', 'true');
    btn.tabIndex = -1;
    st.svcButtons[action] = btn;
    actions.appendChild(btn);
  });
  head.appendChild(ident);
  head.appendChild(actions);

  const foot = ui.el('div', 'tts-svc-foot');
  const meta = ui.el('div', 'tts-svc-meta');
  [
    ['pid', 'PID'],
    ['port', 'PORT'],
    ['latency', '延迟'],
    ['engine', '引擎'],
  ].forEach(([key, label]) => {
    const kv = ui.el('span', 'tts-svc-kv');
    const k = ui.el('span', 'tts-svc-k', label);
    const v = ui.el('span', 'tts-svc-v', '—');
    kv.appendChild(k);
    kv.appendChild(v);
    meta.appendChild(kv);
    st.svcMeta[key] = v;
  });

  st.svcHint = ui.el('div', 'tts-svc-slot', '· 待命');
  st.svcHint.setAttribute('aria-live', 'polite');
  foot.appendChild(meta);
  foot.appendChild(st.svcHint);

  panel.appendChild(head);
  panel.appendChild(foot);
  return panel;
}

/* ---------------------------------------------------------------- */
/* 语音通道与局域网控制（W95）                                       */
/* ---------------------------------------------------------------- */

/**
 * 桥语音总开关 / TTS 合成开关 / PC 9881 共享开关 / PC 回连地址。
 * GET 用于挂载与 5s 轮询；POST 一律先取 tts 写令牌。后端未就绪时整体只读降级，
 * 不捕获成页面崩溃，也不把错误状态写成可点击按钮。
 */
function buildVoiceControlPanel(ui, ctx, st) {
  const panel = ui.el('div', 'tts-ctl');
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', '语音通道与局域网控制');
  st.vcPanel = panel;
  st.vcRows = {};

  const list = ui.el('div', 'tts-ctl-list');
  const addRow = (key, label, desc) => {
    const row = ui.el('div', 'tts-ctl-row');
    const copy = ui.el('div', 'tts-ctl-copy');
    const name = ui.el('div', 'tts-ctl-name', label);
    const meta = ui.el('div', 'tts-ctl-meta', desc);
    copy.appendChild(name);
    copy.appendChild(meta);
    const act = ui.el('div', 'tts-ctl-act');
    const sw = pseudoButton(ui, '读取中', 'tts-ctl-switch', () => {
      void toggleVoiceControl(ctx, st, key);
    });
    sw.setAttribute('aria-disabled', 'true');
    sw.tabIndex = -1;
    act.appendChild(sw);
    row.appendChild(copy);
    row.appendChild(act);
    list.appendChild(row);
    st.vcRows[key] = { row, name, meta, sw, act, label };
    return st.vcRows[key];
  };

  addRow('voice', 'AI 语音总开关', '桥 socialV2.voice.enabled');
  addRow('tts', 'TTS 语音合成开关', '桥 socialV2.voice.tts.enabled');
  const lanRow = addRow('lan', '9881 局域网共享（PC 端）', '关=仅本机 127.0.0.1；开=0.0.0.0 全网段');

  st.vcRestartRow = ui.el('div', 'tts-ctl-warn');
  st.vcRestartRow.hidden = true;
  st.vcRestartText = ui.el('span', 'tts-ctl-warn-text', '需重启 9881 生效');
  st.vcRestartBtn = pseudoButton(ui, '立即重启 9881 生效', 'opt-btn is-warn tts-ctl-btn', () => {
    if (!st.voiceData || st.voiceBusy) return;
    void postVoiceControl(ctx, st, { applyRestart: true }, '立即重启 9881');
  });
  st.vcRestartBtn.setAttribute('aria-disabled', 'true');
  st.vcRestartBtn.tabIndex = -1;
  st.vcRestartRow.appendChild(st.vcRestartText);
  st.vcRestartRow.appendChild(st.vcRestartBtn);

  const urlRow = ui.el('div', 'tts-ctl-row tts-ctl-urlrow');
  const urlCopy = ui.el('div', 'tts-ctl-copy');
  urlCopy.appendChild(ui.el('div', 'tts-ctl-name', 'PC 回连地址'));
  urlCopy.appendChild(ui.el('div', 'tts-ctl-meta', '移动端/Android 用该地址回连 PC 9881；留空表示清除'));
  const urlFields = ui.el('div', 'tts-ctl-url');
  st.vcInput = ui.el('input', 'tars-input tts-ctl-input');
  st.vcInput.type = 'url';
  st.vcInput.inputMode = 'url';
  st.vcInput.autocomplete = 'off';
  st.vcInput.placeholder = 'http://192.168.3.50:9881';
  st.vcInput.setAttribute('aria-label', 'PC 回连地址');
  st.vcInput.addEventListener('input', () => { st.voicePcDirty = true; });
  st.vcInput.addEventListener('keydown', (e) => {
    if (e && e.key === 'Enter') {
      e.preventDefault();
      void savePcBaseUrl(ctx, st);
    }
  });
  st.vcSave = pseudoButton(ui, '保存回连地址', 'opt-btn is-primary tts-ctl-btn', () => {
    void savePcBaseUrl(ctx, st);
  });
  st.vcSave.setAttribute('aria-disabled', 'true');
  st.vcSave.tabIndex = -1;
  st.vcFill = pseudoButton(ui, '填入本机局域网地址', 'opt-btn is-ghost tts-ctl-btn', () => {
    const url = st.vcLanUrl;
    if (!url || st.voiceBusy) return;
    st.vcInput.value = url;
    st.voicePcDirty = true;
    st.vcInput.focus();
    setVoiceNote(st, '已填入 ' + url + '，确认后点保存', 'ok');
  });
  st.vcFill.setAttribute('aria-disabled', 'true');
  st.vcFill.tabIndex = -1;
  urlFields.appendChild(st.vcInput);
  urlFields.appendChild(st.vcSave);
  urlFields.appendChild(st.vcFill);
  urlRow.appendChild(urlCopy);
  urlRow.appendChild(urlFields);

  st.vcNote = ui.el('div', 'tts-ctl-note', '· 正在读取语音通道状态');
  st.vcNote.setAttribute('aria-live', 'polite');

  list.appendChild(st.vcRestartRow);
  list.appendChild(urlRow);
  list.appendChild(st.vcNote);
  panel.appendChild(list);
  applyVoiceControl(st, null);
  return panel;
}

function normalizeVoiceControl(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const engine = src.engine && typeof src.engine === 'object' ? src.engine : {};
  const bridge = src.bridge && typeof src.bridge === 'object' ? src.bridge : {};
  return {
    ok: src.ok !== false,
    platform: typeof src.platform === 'string' ? src.platform : 'pc',
    engine: {
      running: engine.running === true,
      ready: engine.ready === true,
      port: Number.isInteger(engine.port) ? engine.port : null,
      lanOpen: engine.lanOpen === true,
      configuredHost: typeof engine.configuredHost === 'string' ? engine.configuredHost : '',
      boundHost: typeof engine.boundHost === 'string' ? engine.boundHost : '',
      needsRestart: engine.needsRestart === true,
      lanUrl: typeof engine.lanUrl === 'string' ? engine.lanUrl : '',
      ownership: typeof engine.ownership === 'string' ? engine.ownership : '',
      detail: typeof engine.detail === 'string' ? engine.detail : '',
    },
    bridge: {
      reachable: bridge.reachable === true,
      voiceEnabled: bridge.voiceEnabled === true,
      ttsEnabled: bridge.ttsEnabled === true,
      provider: typeof bridge.provider === 'string' ? bridge.provider : '',
      pcBaseUrl: typeof bridge.pcBaseUrl === 'string' ? bridge.pcBaseUrl : '',
      degradeToText: bridge.degradeToText === true,
      error: typeof bridge.error === 'string' ? bridge.error : '',
    },
  };
}

function setVoiceSwitch(row, on, disabled, onLabel, offLabel) {
  if (!row) return;
  const text = on ? (onLabel || '开') : (offLabel || '关');
  row.sw.textContent = text;
  row.sw.className = 'tts-ctl-switch' + (on ? ' is-on' : '');
  row.sw.setAttribute('aria-label', row.label + '：当前' + text + (disabled ? '，只读' : '，点击切换'));
  row.sw.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  row.sw.tabIndex = disabled ? -1 : 0;
}

function setVoiceButton(btn, disabled) {
  if (!btn) return;
  btn.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  btn.tabIndex = disabled ? -1 : 0;
}

function setVoiceNote(st, text, tone) {
  if (!st.vcNote) return;
  const msg = String(text || '');
  st.vcNote.textContent = msg || '·';
  st.vcNote.className = 'tts-ctl-note' + (tone ? ' is-' + tone : '');
  st.vcNote.title = msg;
  st.voiceNoteTone = tone || '';
}

function applyVoiceControl(st, data) {
  const d = data && data.ok !== false ? normalizeVoiceControl(data) : null;
  st.voiceData = d;
  const online = !!d;
  const platform = d ? d.platform : 'pc';
  const bridge = d ? d.bridge : null;
  const engine = d ? d.engine : null;
  const reachable = !!(bridge && bridge.reachable);
  const busy = st.voiceBusy === true;
  const voiceRow = st.vcRows && st.vcRows.voice;
  const ttsRow = st.vcRows && st.vcRows.tts;
  const lanRow = st.vcRows && st.vcRows.lan;
  if (!voiceRow || !ttsRow || !lanRow) return;

  if (!online) {
    setVoiceSwitch(voiceRow, false, true, '只读', '只读');
    setVoiceSwitch(ttsRow, false, true, '只读', '只读');
    setVoiceSwitch(lanRow, false, true, '只读', '只读');
    voiceRow.meta.textContent = '控制接口未就绪 · 开关只读';
    ttsRow.meta.textContent = '控制接口未就绪 · 开关只读';
    lanRow.meta.textContent = '当前绑定：—';
    st.vcRestartRow.hidden = true;
    st.vcLanUrl = '';
    if (st.vcFill) { st.vcFill.hidden = true; setVoiceButton(st.vcFill, true); }
    setVoiceButton(st.vcSave, true);
    if (!st.voicePcDirty && st.vcInput) st.vcInput.value = '';
    return;
  }

  const voiceOn = bridge.voiceEnabled === true;
  const ttsOn = bridge.ttsEnabled === true;
  const voiceDis = busy || !reachable;
  const ttsDis = busy || !reachable;
  setVoiceSwitch(voiceRow, voiceOn, voiceDis);
  setVoiceSwitch(ttsRow, ttsOn, ttsDis);
  voiceRow.meta.textContent = reachable
    ? '桥 socialV2.voice.enabled · ' + (voiceOn ? '已开启' : '已关闭')
    : '本机桥 3100 离线 · 开关只读';
  ttsRow.meta.textContent = reachable
    ? '桥 socialV2.voice.tts.enabled · ' + (ttsOn ? '已开启' : '已关闭')
    : '本机桥 3100 离线 · 开关只读';
  if (bridge.error) ttsRow.meta.title = bridge.error;
  else ttsRow.meta.title = ttsRow.meta.textContent;

  const isAndroid = platform === 'android';
  const lanOn = engine.lanOpen === true;
  const bindHost = engine.boundHost || engine.configuredHost || '—';
  const port = engine.port || 9881;
  const lanDis = busy || isAndroid;
  setVoiceSwitch(lanRow, lanOn, lanDis);
  let lanMeta = '当前绑定：' + bindHost + ':' + port;
  if (isAndroid) lanMeta = '仅 PC 宿主侧生效 · ' + lanMeta;
  else if (lanOn && engine.lanUrl) lanMeta += ' · 局域网 ' + engine.lanUrl;
  lanRow.meta.textContent = lanMeta;
  lanRow.meta.title = lanMeta;

  st.vcLanUrl = isAndroid ? '' : engine.lanUrl;
  if (st.vcFill) {
    st.vcFill.hidden = !st.vcLanUrl;
    setVoiceButton(st.vcFill, busy || !st.vcLanUrl);
  }
  st.vcRestartRow.hidden = !(engine.needsRestart && !isAndroid);
  setVoiceButton(st.vcRestartBtn, busy);

  setVoiceButton(st.vcSave, busy);
  if (!st.voicePcDirty && st.vcInput && (typeof document === 'undefined' || document.activeElement !== st.vcInput)) {
    st.vcInput.value = bridge.pcBaseUrl || '';
  }
}

async function loadVoiceControl(ctx, st, force) {
  if (!st || st.voiceLoading || st.voiceBusy) return;
  const now = Date.now();
  if (!force && now - (st.lastVoiceAt || 0) < HEALTH_INTERVAL_MS - 250) return;
  st.voiceLoading = true;
  st.lastVoiceAt = now;
  try {
    const r = await ctx.api.get('/api/tts/voice-control');
    if (!r || r.ok === false) throw new Error(r && r.error ? String(r.error) : 'voice_control_unavailable');
    applyVoiceControl(st, r);
    if (!st.voiceNoteTone || st.voiceNoteTone === 'warn' || st.voiceNoteTone === 'err') {
      setVoiceNote(st, '语音通道状态已同步', 'ok');
    }
  } catch {
    applyVoiceControl(st, null);
    setVoiceNote(st, '控制接口暂不可用（后端未就绪或网络失败）', 'warn');
  } finally {
    st.voiceLoading = false;
  }
}

async function toggleVoiceControl(ctx, st, key) {
  if (!st || st.voiceBusy || st.voiceLoading || !st.voiceData) return;
  const d = st.voiceData;
  if (key === 'voice' || key === 'tts') {
    if (!d.bridge.reachable) {
      setVoiceNote(st, '本机桥 3100 离线，语音开关只读', 'warn');
      return;
    }
    const body = key === 'voice'
      ? { voiceEnabled: !d.bridge.voiceEnabled }
      : { ttsEnabled: !d.bridge.ttsEnabled };
    await postVoiceControl(ctx, st, body, key === 'voice' ? 'AI 语音开关' : 'TTS 合成开关');
    return;
  }
  if (key === 'lan') {
    if (d.platform === 'android') {
      setVoiceNote(st, '9881 共享开关仅在 PC 宿主侧生效', 'warn');
      return;
    }
    await postVoiceControl(ctx, st, { lanOpen: !d.engine.lanOpen }, '9881 局域网共享');
  }
}

async function savePcBaseUrl(ctx, st) {
  if (!st || st.voiceBusy || st.voiceLoading) return;
  if (!st.voiceData) {
    setVoiceNote(st, '控制接口未就绪，回连地址暂不可保存', 'warn');
    return;
  }
  const raw = String(st.vcInput ? st.vcInput.value : '').trim();
  if (raw !== '') {
    let url = null;
    try { url = new URL(raw); } catch { url = null; }
    if (!url || url.protocol !== 'http:' && url.protocol !== 'https:') {
      setVoiceNote(st, '回连地址需以 http:// 或 https:// 开头且不含空格', 'err');
      if (st.vcInput) st.vcInput.focus();
      return;
    }
  }
  const ok = await postVoiceControl(ctx, st, { pcBaseUrl: raw }, '保存回连地址');
  if (ok) st.voicePcDirty = false;
}

async function postVoiceControl(ctx, st, body, label) {
  if (!st || st.voiceBusy || st.voiceLoading) return false;
  st.voiceBusy = true;
  applyVoiceControl(st, st.voiceData);
  setVoiceNote(st, label + '中…', 'busy');
  let ok = false;
  let refresh = false;
  try {
    const res = await postWithWriteGate(ctx, {
      pluginId: PLUGIN_ID,
      family: 'tts',
      action: 'tts',
      url: '/api/tts/voice-control',
      body,
      lockKey: 'tts:voice-control',
      timeoutMs: 30_000,
      busyText: label + '中…',
    });
    if (!res.ok) {
      const msg = res.error || 'unknown_error';
      setVoiceNote(st, label + '失败：' + String(msg).slice(0, 240), 'err');
      return false;
    }
    const data = res.data || {};
    const base = st.voiceData || { platform: 'pc', engine: {}, bridge: {} };
    const merged = {
      ok: true,
      platform: data.platform || base.platform,
      engine: data.engine || base.engine,
      bridge: data.bridge || base.bridge,
    };
    applyVoiceControl(st, merged);
    refresh = !data.engine && !data.bridge;
    setVoiceNote(st, label + '成功' + (data.restart && data.restart.ok === false ? '；重启返回失败，请稍后重试' : ''), 'ok');
    ok = true;
  } finally {
    st.voiceBusy = false;
    if (st.voiceData) applyVoiceControl(st, st.voiceData);
    st.lastVoiceAt = Date.now();
  }
  if (refresh) {
    st.lastVoiceAt = 0;
    void loadVoiceControl(ctx, st, true);
  }
  return ok;
}

export default {
  stage: 'now',

  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'blocks');

    const st = {
      lastHealthAt: 0,
      busy: false,
      audioUrl: '',
      voicesStale: false,
      voicesFailCount: 0,
      emotions: [],
      lastVoiceAt: 0,
      voiceLoading: false,
      voiceBusy: false,
      voiceData: null,
      voiceNoteTone: '',
      voicePcDirty: false,
      vcLanUrl: '',
      synthAbort: null,
      queueBar: null,
      audioSlot: null,
      headerBar: null,
      charCounter: null,
    };

    /* --- 顶部连通灯珠 / 探活 · 启停条（W214-P1） --- */
    st.headerBar = createTtsHeaderBar(ui, ctx, () => { void probeHealth(ctx, st, true); });
    root.appendChild(st.headerBar.el);

    /* --- 引擎与模型热切块（Qwen3-TTS 1.7B/0.6B / Breeze TTS 2 / OpenAI 兼容） --- */
    const engineBlock = makeBlock(ui, '引擎与模型', { sub: '复用 refs.json · 热切落盘 user-data/tts-engine.json' });
    const engRowTop = ui.el('div');
    engRowTop.style.display = 'flex';
    engRowTop.style.flexWrap = 'wrap';
    engRowTop.style.gap = '10px';
    engRowTop.style.alignItems = 'flex-end';

    const engRowBot = ui.el('div');
    engRowBot.style.display = 'flex';
    engRowBot.style.flexWrap = 'wrap';
    engRowBot.style.gap = '10px';
    engRowBot.style.alignItems = 'flex-end';
    engRowBot.style.marginTop = '8px';

    const selectSingleLine = (el) => {
      el.style.width = '100%';
      el.style.boxSizing = 'border-box';
      el.style.height = '32px';
      el.style.lineHeight = '28px';
      el.style.whiteSpace = 'nowrap';
      el.style.overflow = 'hidden';
      el.style.textOverflow = 'ellipsis';
      el.style.paddingTop = '0';
      el.style.paddingBottom = '0';
      return el;
    };

    const engSelect = selectSingleLine(skin(ui.el('select'), { height: '32px' }));
    const engModelSelect = selectSingleLine(skin(ui.el('select'), { height: '32px' }));
    const engUrlInput = skin(ui.el('input'), { height: '32px' });
    engUrlInput.type = 'text';
    engUrlInput.placeholder = 'http://127.0.0.1:9888';
    engUrlInput.style.width = '100%';
    engUrlInput.style.boxSizing = 'border-box';
    engUrlInput.style.height = '32px';

    const engSpecLine = ui.el('div', null, '正在加载引擎与模型目录…');
    engSpecLine.style.fontSize = '11.5px';
    engSpecLine.style.fontFamily = MONO;
    engSpecLine.style.color = DIM;
    engSpecLine.style.marginTop = '6px';
    engSpecLine.style.lineHeight = '1.45';

    const engLink = ui.el('a', 'tars-link', '');
    engLink.target = '_blank';
    engLink.rel = 'noopener noreferrer';
    engLink.style.fontSize = '11.5px';
    engLink.style.fontFamily = MONO;
    engLink.style.display = 'none';

    const engStatusLine = ui.el('div', null, '');
    engStatusLine.style.fontSize = '11.5px';
    engStatusLine.style.fontFamily = MONO;
    engStatusLine.style.color = LED;

    let engineCatalog = [];
    let discoveredModels = [];
    let liveActiveProvider = '';
    let liveActiveModel = '';

    function populateModelOptions(selectedProvider, preferredModel) {
      const spec = engineCatalog.find((item) => item.id === selectedProvider);
      const useDiscovered =
        selectedProvider === liveActiveProvider &&
        Array.isArray(discoveredModels) &&
        discoveredModels.length > 0;
      const options = useDiscovered
        ? discoveredModels
        : spec && Array.isArray(spec.models) && spec.models.length > 0
          ? spec.models
          : [{ id: (spec && spec.defaultModel) || selectedProvider, label: (spec && spec.defaultModel) || selectedProvider }];

      while (engModelSelect.firstChild) engModelSelect.removeChild(engModelSelect.firstChild);
      for (const m of options) {
        const suffix = useDiscovered && m.active ? ' [已载入]' : '';
        const text = `${m.label || m.id}${suffix}`;
        const opt = ui.el('option', null, text);
        opt.value = m.id;
        opt.title = text;
        engModelSelect.appendChild(opt);
      }
      if (preferredModel && options.some((m) => m.id === preferredModel)) {
        engModelSelect.value = preferredModel;
      } else if (options.length > 0) {
        engModelSelect.value = options[0].id;
      }
      engModelSelect.disabled = selectedProvider === 'none' || options.length === 0;
    }

    function renderEngineSpec(selectedId) {
      const spec = engineCatalog.find((item) => item.id === selectedId);
      if (!spec) return;
      const modelHint = liveActiveModel && selectedId === liveActiveProvider ? `当前运行模型：${liveActiveModel} · ` : '';
      engSpecLine.textContent = `${modelHint}${spec.vramHint} · ${spec.latencyHint} — ${spec.summary}`;
      if (spec.repo && /^https:\/\//.test(spec.repo)) {
        engLink.href = spec.repo;
        engLink.textContent = `上游项目（${spec.license}）→`;
        engLink.style.display = '';
      } else {
        engLink.style.display = 'none';
      }
    }

    engSelect.addEventListener('change', () => {
      const spec = engineCatalog.find((item) => item.id === engSelect.value);
      if (spec && spec.defaultEndpoint) engUrlInput.value = spec.defaultEndpoint;
      populateModelOptions(engSelect.value, spec ? spec.defaultModel : '');
      renderEngineSpec(engSelect.value);
    });

    const engSaveBtn = pseudoButton(ui, '切换并保存', 'opt-btn is-primary', () => {
      const targetProvider = engSelect.value;
      const targetModel = engModelSelect.value || '';
      engStatusLine.textContent = `正在切换至 ${targetProvider}${targetModel ? ' / ' + targetModel : ''}…`;
      void postWithWriteGate(ctx, {
        pluginId: PLUGIN_ID,
        family: 'tts',
        action: 'engine',
        url: '/api/tts/engine',
        body: { provider: targetProvider, model: targetModel, endpoint: engUrlInput.value.trim() },
        buttonEl: engSaveBtn,
        lockKey: 'tts:engine-switch',
        timeoutMs: 95_000,
      }).then((res) => {
        if (!res.ok) {
          engStatusLine.textContent = '切换失败：' + humanize(res.error || 'unknown_error');
          return;
        }
        const d = res.data || {};
        const h = d.health;
        liveActiveProvider = (d.active && d.active.provider) || targetProvider;
        liveActiveModel = d.activeModel || (d.active && d.active.model) || targetModel;
        if (Array.isArray(d.discoveredModels)) discoveredModels = d.discoveredModels;
        populateModelOptions(liveActiveProvider, liveActiveModel);
        renderEngineSpec(liveActiveProvider);
        if (d.switchError) {
          engStatusLine.textContent = `已保存配置，但模型热切失败：${d.switchError}`;
        } else if (d.switched) {
          engStatusLine.textContent = `已热切模型为 ${liveActiveModel}（${d.switchMs || 0} ms · 在线）`;
        } else if (h && h.ready) {
          engStatusLine.textContent = `已切换至 ${liveActiveProvider} / ${liveActiveModel}（在线 · ${h.detail || 'ok'}）`;
        } else {
          engStatusLine.textContent = `已切换并保存 ${liveActiveProvider} / ${liveActiveModel}（当前端点未启动：${(h && h.detail) || 'offline'}）`;
        }
        void probeHealth(ctx, st, true);
      });
    });

    const engField = field(ui, '推理引擎', engSelect);
    engField.style.flex = '1 1 260px';
    engField.style.minWidth = '220px';
    const engModelField = field(ui, '模型', engModelSelect);
    engModelField.style.flex = '1 1 280px';
    engModelField.style.minWidth = '220px';
    engRowTop.append(engField, engModelField);

    const engUrlField = field(ui, '本机回环端点', engUrlInput);
    engUrlField.style.flex = '1 1 260px';
    engUrlField.style.minWidth = '200px';
    engSaveBtn.style.height = '32px';
    engSaveBtn.style.flex = '0 0 auto';
    engRowBot.append(engUrlField, engSaveBtn);

    const engMetaRow = ui.el('div');
    engMetaRow.style.display = 'flex';
    engMetaRow.style.alignItems = 'center';
    engMetaRow.style.justifyContent = 'space-between';
    engMetaRow.style.gap = '10px';
    engMetaRow.style.flexWrap = 'wrap';
    engMetaRow.append(engLink, engStatusLine);
    engineBlock.body.append(engRowTop, engRowBot, engSpecLine, engMetaRow);
    root.appendChild(engineBlock.block);

    void ctx.api.get('/api/tts/engines').then((res) => {
      if (!res || res.ok === false || !Array.isArray(res.catalog)) return;
      engineCatalog = res.catalog;
      discoveredModels = Array.isArray(res.discoveredModels) ? res.discoveredModels : [];
      liveActiveProvider = (res.active && res.active.provider) || '';
      liveActiveModel = res.activeModel || (res.active && res.active.model) || '';
      while (engSelect.firstChild) engSelect.removeChild(engSelect.firstChild);
      for (const spec of engineCatalog) {
        const opt = ui.el('option', null, `${spec.name}`);
        opt.value = spec.id;
        engSelect.appendChild(opt);
      }
      if (liveActiveProvider) {
        engSelect.value = liveActiveProvider;
        engUrlInput.value = (res.active && res.active.endpoint) || '';
        populateModelOptions(liveActiveProvider, liveActiveModel);
        renderEngineSpec(liveActiveProvider);
      }
    }).catch((err) => {
      engSpecLine.textContent = '引擎目录暂不可用：' + String((err && err.message) || 'offline');
    });

    /* --- ① 合成面板 ------------------------------------------------ */

    const synthBlock = makeBlock(ui, '语音合成', { sub: '多后端复用 refs.json 音色档案' });

    st.textInput = ui.el('textarea');
    st.textInput.rows = 5;
    st.textInput.placeholder = '要合成的文本（去空白后 1–500 字）';
    st.textInput.style.width = '100%';
    st.textInput.style.boxSizing = 'border-box';
    st.textInput.style.resize = 'vertical';
    st.textInput.style.lineHeight = '20px';
    skin(st.textInput, { fontSize: '13px', padding: '8px 10px' });

    st.voiceSelect = ui.el('select', 'tts-voice-select');
    const vDefault = ui.el('option', null, '默认音色');
    vDefault.value = '';
    st.voiceSelect.appendChild(vDefault);
    skin(st.voiceSelect, { height: '26px' });

    st.emotionSelect = ui.el('select', 'tts-emotion-select');
    const eNone = ui.el('option', null, '不指定情绪');
    eNone.value = '';
    st.emotionSelect.appendChild(eNone);
    skin(st.emotionSelect, { height: '26px' });
    st.emotionSelect.addEventListener('change', () => onEmotionChange(st));

    st.instructionInput = ui.el('input', 'tts-instruction-input');
    st.instructionInput.type = 'text';
    st.instructionInput.maxLength = 40;
    st.instructionInput.placeholder = '可选：覆盖默认语气（≤40字）';
    skin(st.instructionInput, { height: '26px', minWidth: '220px', fontSize: '12px', padding: '0 8px' });

    /* 语速：五档滑动条，吸附到最近档位；当前值在右侧小字回显。 */
    st.speedInput = ui.el('input', 'tts-speed-range');
    st.speedInput.type = 'range';
    st.speedInput.min = String(SPEED_MIN);
    st.speedInput.max = String(SPEED_MAX);
    st.speedInput.step = '0.1';
    st.speedInput.value = '1.0';
    st.speedInput.classList.add('tts-plugin-range');
    st.speedInput.style.accentColor = LED;
    st.speedInput.addEventListener('input', () => {
      const snapped = snapSpeed(st.speedInput.value);
      st.speedInput.value = String(snapped);
      if (st.speedValue) st.speedValue.textContent = snapped.toFixed(1);
    });

    st.speedValue = ui.el('span', null, '1.0');
    st.speedValue.style.fontFamily = MONO;
    st.speedValue.style.fontSize = '12px';
    st.speedValue.style.color = HI;
    st.speedValue.style.textShadow = '0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10)';

    const speedCaption = ui.el('div', null, '0.8 慢 · 1.0 正常 · 1.2 快');
    speedCaption.style.fontSize = '11px';
    speedCaption.style.lineHeight = '14px';
    speedCaption.style.color = DIM;
    speedCaption.style.fontFamily = MONO;

    const speedWrap = ui.el('div');
    speedWrap.style.display = 'flex';
    speedWrap.style.flexDirection = 'column';
    speedWrap.style.gap = '4px';
    const speedRow = ui.el('div');
    speedRow.style.display = 'flex';
    speedRow.style.alignItems = 'center';
    speedRow.style.gap = '8px';
    speedRow.appendChild(st.speedInput);
    speedRow.appendChild(st.speedValue);
    speedWrap.appendChild(speedRow);
    speedWrap.appendChild(speedCaption);

    st.synthBtn = pseudoButton(ui, '合成', 'opt-btn is-primary', () => runSynth(ctx, st));
    st.synthBtn.setAttribute('aria-disabled', 'false');
    st.synthBtn.style.minWidth = '76px';
    st.synthBtn.style.justifyContent = 'center';
    st.synthBtn.style.height = '26px';

    st.hint = ui.el('div');
    st.hint.style.minHeight = '16px';
    st.hint.style.fontSize = '12px';
    st.hint.style.lineHeight = '16px';
    st.hint.style.fontFamily = MONO;
    st.hint.style.color = DIM;

    const paramRow = ui.el('div', 'tts-param-row');
    paramRow.style.display = 'flex';
    paramRow.style.gap = '14px';
    paramRow.style.flexWrap = 'wrap';
    paramRow.style.alignItems = 'flex-end';
    paramRow.appendChild(field(ui, '音色', st.voiceSelect));
    paramRow.appendChild(field(ui, '情绪', st.emotionSelect));
    paramRow.appendChild(field(ui, '自定义语气', st.instructionInput));
    paramRow.appendChild(field(ui, '语速', speedWrap));
    paramRow.appendChild(field(ui, '操作', st.synthBtn));

    synthBlock.body.appendChild(field(ui, '文本', st.textInput));
    st.charCounter = createCharCounterHint(ui, st.textInput);
    synthBlock.body.appendChild(st.charCounter.el);
    const spacer = ui.el('div');
    spacer.style.height = '10px';
    synthBlock.body.appendChild(spacer);
    synthBlock.body.appendChild(paramRow);
    const spacer2 = ui.el('div');
    spacer2.style.height = '8px';
    synthBlock.body.appendChild(spacer2);
    synthBlock.body.appendChild(st.hint);
    root.appendChild(synthBlock.block);

    /* --- ② 结果区 -------------------------------------------------- */

    const resultBlock = makeBlock(ui, '结果', { sub: '落盘文件 · 试听' });
    st.resultBox = ui.el('div');
    st.resultBox.style.display = 'flex';
    st.resultBox.style.flexDirection = 'column';
    st.resultBox.style.gap = '2px';
    const empty = ui.el('div', null, '尚无合成结果');
    empty.style.fontSize = '12px';
    empty.style.color = DIM;
    empty.style.fontFamily = MONO;
    st.resultBox.appendChild(empty);

    st.audio = ui.el('audio');
    st.audio.controls = true;
    st.audio.style.width = '100%';
    st.audio.style.marginTop = '8px';
    st.audio.style.display = 'none';
    // 让浏览器原生播放器跟随深色主题（否则白底控件在灰域界面里很跳）
    st.audio.style.colorScheme = 'dark';

    st.playBtn = pseudoButton(ui, '试听', 'tool-btn tts-play-btn', () => {
      if (!st.audioUrl) return;
      st.audio.src = st.audioUrl;
      st.audio.style.display = '';
      const p = st.audio.play();
      if (p && typeof p.catch === 'function') p.catch(() => { /* 自动播放被拦，用户再点播放键 */ });
    });
    st.playBtn.style.opacity = '0.45';
    st.playBtn.style.flex = '0 0 auto';

    const playRow = ui.el('div', 'tts-actions');
    playRow.style.marginTop = '8px';
    playRow.appendChild(st.playBtn);

    resultBlock.body.appendChild(st.resultBox);

    /* 语速仪表（设计纲领 §五 S5）：合成结果的字/秒量化 + VU 快起慢落。
       只挂在结果区，不碰日志 TUI 区（那里保持零 transition / 零 animation）。 */
    st.rateBox = ui.el('div');
    st.rateBox.style.display = 'none';
    st.rateBox.style.marginTop = '10px';
    const rateCap = ui.el('div', null, '语速 · 字/秒（正常 5.5–6，<3 偏慢，>8 偏快）');
    rateCap.style.fontSize = '11px';
    rateCap.style.lineHeight = '14px';
    rateCap.style.color = DIM;
    rateCap.style.fontFamily = MONO;
    st.rateBox.appendChild(rateCap);
    st.rateMeter = createVuMeter(ui, { segments: 10 });
    st.rateValue = ui.el('span', null, '—');
    st.rateValue.style.fontFamily = MONO;
    st.rateValue.style.fontSize = '12px';
    st.rateValue.style.color = HI;
    st.rateValue.style.textShadow = '0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10)';
    const rateRow = ui.el('div');
    rateRow.style.display = 'flex';
    rateRow.style.alignItems = 'center';
    rateRow.style.gap = '10px';
    rateRow.style.marginTop = '4px';
    rateRow.appendChild(st.rateMeter.el);
    rateRow.appendChild(st.rateValue);
    st.rateBox.appendChild(rateRow);
    resultBlock.body.appendChild(st.rateBox);

    resultBlock.body.appendChild(playRow);
    resultBlock.body.appendChild(st.audio);

    st.queueBar = createQueueProgressBar(ui, () => {
      if (st.synthAbort) st.synthAbort.abort();
    });
    resultBlock.body.appendChild(st.queueBar.el);
    st.audioSlot = createAudioPreviewSlot(ui);
    resultBlock.body.appendChild(st.audioSlot.el);
    root.appendChild(resultBlock.block);

    /* --- ③ 引擎状态 / 启停控制条 ------------------------------------ */

    const statusBlock = makeBlock(ui, '引擎', { sub: 'TTS 推理服务 · 状态与启停' });
    st.svcBusy = false;
    st.svcActive = null;
    st.svcAvailability = { start: false, stop: false, restart: false };
    st.svcButtons = {};
    st.svcMeta = {};
    statusBlock.body.appendChild(buildServiceBar(ui, ctx, st));
    root.appendChild(statusBlock.block);

    /* --- ④ 语音通道与局域网控制 ------------------------------------ */

    const controlBlock = makeBlock(ui, '语音通道与局域网控制', {
      sub: 'AI 语音 / TTS 合成 / PC 9881 共享 / PC 回连',
    });
    controlBlock.body.appendChild(buildVoiceControlPanel(ui, ctx, st));
    root.appendChild(controlBlock.block);

    root.__ttsState = st;

    /* R-F6 实例隔离：切页/重建时调用，释放取消控制器、动画定时器与输入监听；
       状态与定时器均挂在本实例闭包内，模块级不持有可变单例。 */
    root.__ttsDispose = () => {
      if (st.synthAbort) { st.synthAbort.abort(); st.synthAbort = null; }
      if (st.queueBar) st.queueBar.dispose();
      if (st.charCounter) st.charCounter.dispose();
    };

    /* 首屏：音色清单 + 情绪清单 + 引擎状态（并发，失败各自降级，不互相拖） */
    ensureTtsStyle();
    loadVoices(ctx, st);
    loadEmotions(ctx, st);
    probeHealth(ctx, st, true);
    loadVoiceControl(ctx, st, true);

    return root;
  },

  async update(ctx, host) {
    const st = host && host.__ttsState;
    if (!st) return;
    // 只在页面可见时轮询；切走后台即停（回来时下一次 update 自然补上）
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const now = Date.now();
    if (!st.voiceBusy && now - (st.lastVoiceAt || 0) >= HEALTH_INTERVAL_MS - 250) {
      void loadVoiceControl(ctx, st, false);
    }
    if (now - st.lastHealthAt < HEALTH_INTERVAL_MS - 250) return;
    await probeHealth(ctx, st, false);
    // 音色清单上一轮失败/为空：按健康探测节奏在下一次 update 自愈重试，不每帧打。
    if (st.voicesStale) await loadVoices(ctx, st);
  },
};

/* ---------------------------------------------------------------- */
/* 引擎状态                                                          */
/* ---------------------------------------------------------------- */

async function probeHealth(ctx, st, force) {
  const now = Date.now();
  if (!force && now - st.lastHealthAt < HEALTH_INTERVAL_MS - 250) return;
  st.lastHealthAt = now;

  // 进程归属走 /api/tts/status，HTTP 就绪走 /api/tts/health；两路并发、各自降级。
  // 延迟只计 health 这一路的往返，避免被 status 的进程命令行走查拖长。
  let latencyMs = null;
  const healthReq = (async () => {
    const started = Date.now();
    try {
      const r = await ctx.api.get('/api/tts/health');
      latencyMs = Date.now() - started;
      return r;
    } catch {
      return null;
    }
  })();
  const statusReq = (async () => {
    try {
      return await ctx.api.get('/api/tts/status');
    } catch {
      return null;
    }
  })();
  const [healthR, statusR] = await Promise.all([healthReq, statusReq]);

  const ready = !!(healthR && healthR.ready === true) || !!(statusR && statusR.ready === true);
  const running = !!(statusR && statusR.running === true) || ready;
  const ownership = statusR && typeof statusR.ownership === 'string' ? statusR.ownership : '';
  const pid = statusR && Number.isInteger(statusR.pid) ? statusR.pid : null;
  const engine = healthR && typeof healthR.engine === 'string'
    ? healthR.engine
    : (statusR && typeof statusR.engine === 'string' ? statusR.engine : '—');
  const endpoint = statusR && typeof statusR.endpoint === 'string' && statusR.endpoint !== ''
    ? statusR.endpoint
    : (healthR && typeof healthR.endpoint === 'string' ? healthR.endpoint : '—');
  const port = statusR && Number.isInteger(statusR.port) ? statusR.port : portFromEndpoint(endpoint);
  const detail = healthR && typeof healthR.detail === 'string'
    ? healthR.detail
    : (statusR && typeof statusR.detail === 'string'
      ? statusR.detail
      : (statusR && typeof statusR.error === 'string' ? statusR.error : ''));

  const unreachable = !healthR && !statusR;
  const foreign = ownership === 'foreign';
  const unresolved = running && !foreign && ownership !== 'owned';
  const pidText = pid !== null ? String(pid) : '—';
  const portText = port !== null ? String(port) : '—';

  let word;
  let summary;
  let tone;
  let ledMode;
  if (unreachable) {
    word = '状态不可达';
    summary = '引擎探针无响应，5 秒后自动重试';
    tone = 'is-bad';
    ledMode = 'bad';
  } else if (foreign) {
    word = '端口被占用';
    summary = 'PID ' + pidText + ' · PORT ' + portText + ' 被非本引擎进程占用';
    tone = 'is-bad';
    ledMode = 'bad';
  } else if (unresolved) {
    word = '归属未确认';
    summary = detail || '监听进程不属于本引擎或无法确认归属';
    tone = 'is-bad';
    ledMode = 'bad';
  } else if (ready) {
    word = '引擎在线';
    summary = detail || '健康探针通过';
    tone = 'is-ready';
    ledMode = 'ready';
  } else if (running) {
    word = detail === 'loading' ? '引擎加载中' : '引擎未就绪';
    summary = detail || '端口已监听，健康探针尚未通过';
    tone = 'is-loading';
    ledMode = 'loading';
  } else {
    word = '引擎离线';
    summary = detail || '端口未监听';
    tone = 'is-idle';
    ledMode = 'off';
  }

  st.svcPanel.className = 'tts-svc ' + tone;
  setLed(st.healthLed, ledMode);
  st.svcWord.textContent = word;
  st.svcSummary.textContent = summary;
  st.svcSummary.title = summary;
  st.svcMeta.pid.textContent = pidText;
  st.svcMeta.port.textContent = portText;
  st.svcMeta.port.title = endpoint !== '—' ? endpoint : '';
  st.svcMeta.latency.textContent = healthR && latencyMs !== null ? String(latencyMs) + ' ms' : '—';
  st.svcMeta.engine.textContent = engine;
  st.svcMeta.engine.title = engine;

  st.svcSnapshot = { running, ready, ownership, pid, port, endpoint };
  applyServiceButtons(st);

  if (st.headerBar) st.headerBar.setStatus(ready, detail || undefined, port);
}

/** 从 http://127.0.0.1:9881 这类端点提取端口；解析不出返回 null。 */
function portFromEndpoint(endpoint) {
  const m = /:(\d{1,5})(?:\/|$)/.exec(String(endpoint || ''));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null;
}

/* ---------------------------------------------------------------- */
/* 引擎启停（start / stop / restart；进程动刀全在后端 tts-ops）        */
/* ---------------------------------------------------------------- */

const SVC_LABEL = { start: '启动', stop: '停止', restart: '重启' };
const SVC_BUSY_TEXT = { start: '启动中…', stop: '停止中…', restart: '重启中…' };
const SVC_ENABLED_STYLE = { start: 'is-primary', stop: 'is-danger', restart: 'is-warn' };

async function runServiceAction(ctx, st, action) {
  if (st.svcBusy) return;
  if (!st.svcAvailability || st.svcAvailability[action] !== true) return;
  const label = SVC_LABEL[action] || action;
  const timeoutMs = action === 'stop' ? 30_000 : 200_000;

  st.svcBusy = true;
  st.svcActive = action;
  applyServiceButtons(st);
  setSvcHint(st, SVC_BUSY_TEXT[action] || label + '中…', 'busy');

  try {
    const res = await postWithWriteGate(ctx, {
      pluginId: PLUGIN_ID,
      family: 'service',
      action: 'tts-' + action,
      url: '/api/tts/' + action,
      body: {},
      buttonEl: st.svcButtons[action],
      lockKey: 'tts:service:' + action,
      timeoutMs,
      busyText: SVC_BUSY_TEXT[action] || label + '中…',
    });

    if (!res.ok) {
      setSvcHint(st, label + '失败：' + (res.error || 'request_failed'), 'err');
      return;
    }

    const data = res.data || {};
    const already = data.already === true ? '（已在运行）' : '';
    const ms = typeof data.elapsedMs === 'number' ? ' · ' + String(data.elapsedMs) + ' ms' : '';
    setSvcHint(st, label + '完成' + already + ms, 'ok');
  } finally {
    // 刷新期间仍保持三键锁定，避免用旧状态重复触发；刷新完成后再解除。
    try {
      await probeHealth(ctx, st, true);
      await Promise.all([loadVoices(ctx, st), loadEmotions(ctx, st)]);
    } finally {
      st.svcActive = null;
      st.svcBusy = false;
      applyServiceButtons(st);
    }
  }
}

/**
 * 按最近一次 /api/tts/status 快照刷新三个伪按钮：
 * foreign / 归属未确认 → 全锁；已就绪 → 只留停止（danger）+ 重启（warn）；
 * 已停止 → 只留启动（primary）；执行中 → 三键全锁并给当前动作繁忙文案。
 */
function applyServiceButtons(st) {
  const snap = st.svcSnapshot || {};
  const running = !!snap.running;
  const ownership = typeof snap.ownership === 'string' ? snap.ownership : '';
  const busy = !!st.svcBusy;
  const foreign = ownership === 'foreign';
  const unresolved = running && !foreign && ownership !== 'owned';
  const locked = foreign || unresolved;

  const avail = { start: false, stop: false, restart: false };
  if (!busy && !locked) {
    if (running) {
      avail.stop = true;
      avail.restart = true;
    } else {
      avail.start = true;
    }
  }
  st.svcAvailability = avail;

  const portText = snap.port !== null && snap.port !== undefined ? String(snap.port) : '9881';
  const buttons = st.svcButtons || {};
  Object.keys(buttons).forEach((action) => {
    const btn = buttons[action];
    if (!btn) return;
    const enabled = avail[action] === true;
    btn.className = 'tts-svc-btn opt-btn ' + (enabled ? SVC_ENABLED_STYLE[action] : 'is-ghost');

    let title = '';
    if (busy) {
      title = '正在执行操作，请稍候';
    } else if (foreign) {
      title = portText + ' 被非本引擎进程占用，禁止启停';
    } else if (unresolved) {
      title = '监听进程归属未确认，禁止动刀';
    } else if (action === 'start' && running) {
      title = '引擎已在运行，无需启动';
    } else if (action === 'stop' && !running) {
      title = '引擎已离线，无需停止';
    } else if (action === 'restart' && !running) {
      title = '引擎离线时不能重启，请先启动';
    } else if (action === 'start') {
      title = '启动 ' + portText + ' 引擎';
    } else if (action === 'stop') {
      title = '停止当前引擎';
    } else {
      title = '重启当前引擎';
    }

    btn.setAttribute('aria-disabled', enabled ? 'false' : 'true');
    btn.tabIndex = enabled ? 0 : -1;
    btn.textContent = busy && st.svcActive === action ? SVC_BUSY_TEXT[action] : SVC_LABEL[action];
    btn.title = title;
  });
}

function setSvcHint(st, text, tone) {
  if (!st.svcHint) return;
  const body = String(text || '');
  st.svcHint.classList.remove('is-busy', 'is-ok', 'is-err');
  let prefix = '';
  if (tone === 'busy') {
    prefix = '· ';
    st.svcHint.classList.add('is-busy');
  } else if (tone === 'ok') {
    prefix = '✓ ';
    st.svcHint.classList.add('is-ok');
  } else if (tone === 'err') {
    prefix = '✕ ';
    st.svcHint.classList.add('is-err');
  }
  st.svcHint.textContent = body ? prefix + body : '';
  st.svcHint.title = body;
}

/* ---------------------------------------------------------------- */
/* 音色清单                                                          */
/* ---------------------------------------------------------------- */

/** option 节点：只做创建，不持有任何页面节点引用。 */
function makeOption(value, text) {
  const op = document.createElement('option');
  op.value = value;
  op.textContent = text;
  return op;
}

async function loadVoices(ctx, st) {
  const r = await ctx.api.get('/api/tts/voices');
  const items = r && Array.isArray(r.items) ? r.items : [];
  const sel = st.voiceSelect;
  if (!sel) return;
  const fetchedOk = !r || r.ok !== false;
  if (!fetchedOk || items.length === 0) {
    // 失败 / 空清单：保留已有 option（不清空、不重置选中），记失败标记，
    // 下一次 update 按健康探测节奏重试，不在每帧里打。
    st.voicesStale = true;
    st.voicesFailCount = (st.voicesFailCount || 0) + 1;
    return;
  }
  st.voicesStale = false;
  st.voicesFailCount = 0;
  const wanted = items
    .filter((it) => it && typeof it.id === 'string' && it.id !== '')
    .map((it) => ({
      id: it.id,
      label: typeof it.label === 'string' && it.label !== '' ? it.label : it.id,
    }));

  // upsert：已有 option 更新文案，新增的追加，消失的移除（不整块重建、不动当前选中）
  const seen = new Set();
  wanted.forEach((v) => {
    seen.add(v.id);
    const existing = Array.from(sel.options).find((o) => o.value === v.id);
    const text = v.label + ' · ' + v.id;
    if (existing) {
      if (existing.textContent !== text) existing.textContent = text;
    } else {
      sel.appendChild(makeOption(v.id, text));
    }
  });
  Array.from(sel.options).forEach((o) => {
    if (o.value !== '' && !seen.has(o.value)) o.remove();
  });
}

/* ---------------------------------------------------------------- */
/* 情绪清单（接口驱动；本页不写死任何情绪名）                          */
/* ---------------------------------------------------------------- */

async function loadEmotions(ctx, st) {
  const r = await ctx.api.get('/api/tts/emotions');
  const items = r && Array.isArray(r.items) ? r.items : [];
  const sel = st.emotionSelect;
  if (!sel) return;
  if (!r || r.ok === false || items.length === 0) {
    // 降级：下拉只留「不指定情绪」，已有选项不补不删。
    return;
  }
  st.emotions = items
    .filter((it) => it && typeof it.name === 'string' && it.name !== '')
    .map((it) => ({
      name: it.name,
      refId: typeof it.refId === 'string' ? it.refId : '',
      aliases: Array.isArray(it.aliases) ? it.aliases.filter((a) => typeof a === 'string') : [],
      instruction: typeof it.instruction === 'string' ? it.instruction : null,
      cfgScale: typeof it.cfgScale === 'number' ? it.cfgScale : null,
    }));

  // upsert：与音色同一套，不整块重建、不动当前选中。
  const seen = new Set();
  st.emotions.forEach((emo) => {
    seen.add(emo.name);
    const existing = Array.from(sel.options).find((o) => o.value === emo.name);
    const text = emo.name + ' · ' + (emo.refId || emo.name);
    if (existing) {
      if (existing.textContent !== text) existing.textContent = text;
    } else {
      sel.appendChild(makeOption(emo.name, text));
    }
  });
  Array.from(sel.options).forEach((o) => {
    if (o.value !== '' && !seen.has(o.value)) o.remove();
  });
}

function onEmotionChange(st) {
  const sel = st.emotionSelect;
  if (!sel) return;
  const name = sel.value;
  if (!name) {
    if (st.hint) st.hint.textContent = '';
    return;
  }
  const emo = (st.emotions || []).find((e) => e.name === name);
  const text = emo && emo.instruction ? emo.instruction : '无叠加指令';
  if (st.hint) {
    st.hint.textContent = text;
    st.hint.style.color = DIM;
  }
}

/* ---------------------------------------------------------------- */
/* 语速档位                                                          */
/* ---------------------------------------------------------------- */

/** 吸附到最近档位；非法值回落到默认档 1.0。 */
function snapSpeed(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  let best = SPEED_STEPS[0];
  let bestDist = Infinity;
  for (const step of SPEED_STEPS) {
    const d = Math.abs(n - step);
    if (d < bestDist) {
      bestDist = d;
      best = step;
    }
  }
  return best;
}

/* ---------------------------------------------------------------- */
/* 插件样式：优先外链插件 css；受控静态通道不下发插件根目录 css 时，回退内联 <style>。 */
/* ---------------------------------------------------------------- */

const TTS_INLINE_CSS = [
  '.tts-plugin-range { cursor: pointer; }',
  '.tts-param-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 14px; }',
  '.tts-param-field { display: flex; flex: 0 1 auto; flex-direction: column; gap: 4px; min-width: 0; }',
  '.tts-voice-select { min-width: 200px; max-width: 100%; }',
  '.tts-emotion-select { min-width: 150px; max-width: 100%; }',
  '.tts-speed-range { width: 160px; max-width: 100%; }',
  '.tts-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }',
  '.tts-play-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 28px; padding: 0 12px; border: 1px solid var(--line-strong); color: var(--fg); background: var(--surface); }',
  '.tts-ctl { display: flex; flex-direction: column; gap: 8px; min-width: 0; }',
  '.tts-ctl-list { display: flex; flex-direction: column; gap: 2px; min-width: 0; }',
  '.tts-ctl-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; min-width: 0; padding: 9px 0; border-bottom: 1px solid var(--line); }',
  '.tts-ctl-urlrow { align-items: flex-start; }',
  '.tts-ctl-copy { display: flex; flex: 1 1 240px; flex-direction: column; gap: 3px; min-width: 0; }',
  '.tts-ctl-name { color: var(--fg); font-size: 13px; line-height: 18px; }',
  '.tts-ctl-meta { min-width: 0; color: var(--text-dim); font: 11px/16px var(--font-mono); overflow-wrap: anywhere; }',
  '.tts-ctl-act { display: flex; flex: 0 0 auto; flex-wrap: wrap; align-items: center; gap: 8px; }',
  '.tts-ctl-switch { display: inline-flex; align-items: center; justify-content: center; min-width: 56px; min-height: 28px; padding: 0 10px; border: 1px solid var(--line-strong); background: var(--surface); color: var(--fg-2); font: 12px/26px var(--font-mono); cursor: pointer; }',
  '.tts-ctl-switch.is-on { border-color: var(--led); color: var(--led-hi); text-shadow: 0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10); }',
  '.tts-ctl-switch[aria-disabled="true"] { opacity: .38; pointer-events: none; cursor: default; }',
  '.tts-ctl-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 28px; padding: 0 12px; }',
  '.tts-ctl-input { flex: 1 1 280px; width: 100%; min-width: 0; max-width: 100%; box-sizing: border-box; height: 30px; padding: 0 10px; border: 1px solid var(--line-strong); background: var(--surface); color: var(--fg); font: 12px var(--font-mono); }',
  '.tts-ctl-input:focus { outline: 1px solid var(--led); outline-offset: 1px; }',
  '.tts-ctl-url { display: flex; flex: 1 1 320px; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; max-width: 100%; }',
  '.tts-ctl-warn { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 10px; border: 1px solid var(--warn); color: var(--warn); font: 11px/16px var(--font-mono); text-shadow: 0 0 5px rgba(var(--warn-rgb), .32), 0 0 14px rgba(var(--warn-rgb), .10); }',
  '.tts-ctl-warn-text { flex: 1 1 200px; min-width: 0; }',
  '.tts-ctl-note { min-height: 16px; color: var(--text-dim); font: 11px/16px var(--font-mono); overflow-wrap: anywhere; }',
  '.tts-ctl-note.is-ok { color: var(--led); text-shadow: 0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10); }',
  '.tts-ctl-note.is-warn { color: var(--warn); text-shadow: 0 0 5px rgba(var(--warn-rgb), .32), 0 0 14px rgba(var(--warn-rgb), .10); }',
  '.tts-ctl-note.is-err { color: var(--bad); text-shadow: 0 0 5px rgba(var(--bad-rgb), .32), 0 0 14px rgba(var(--bad-rgb), .10); }',
  '.tts-ctl-note.is-busy { color: var(--led-hi); text-shadow: 0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10); }',
  '.tts-plugin-range::-webkit-slider-thumb { border: 1px solid var(--line-strong); background: var(--fg); }',
  '.tts-plugin-range::-moz-range-thumb { border: 1px solid var(--line-strong); background: var(--fg); }',
  '.tts-svc { display: flex; flex-direction: column; gap: 9px; padding: 10px 12px 11px; border: 1px solid var(--line-strong); border-left: 2px solid var(--line-strong); background: var(--surface); }',
  '.tts-svc.is-ready { border-left-color: var(--led); }',
  '.tts-svc.is-loading { border-left-color: var(--warn); }',
  '.tts-svc.is-bad { border-left-color: var(--bad); }',
  '.tts-svc-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; min-width: 0; }',
  '.tts-svc-ident { display: flex; align-items: center; flex: 1 1 260px; gap: 8px; min-width: 0; }',
  '.tts-svc-ident .led { flex: none; margin-right: 0; }',
  '.tts-svc-state { flex: none; color: var(--fg-2); font-family: var(--font-strong); font-size: 13px; line-height: 18px; letter-spacing: .04em; white-space: nowrap; }',
  '.tts-svc.is-ready .tts-svc-state { color: var(--led-hi); text-shadow: 0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10); }',
  '.tts-svc.is-loading .tts-svc-state { color: var(--warn); text-shadow: 0 0 5px rgba(var(--warn-rgb), .32), 0 0 14px rgba(var(--warn-rgb), .10); }',
  '.tts-svc.is-bad .tts-svc-state { color: var(--bad); text-shadow: 0 0 5px rgba(var(--bad-rgb), .32), 0 0 14px rgba(var(--bad-rgb), .10); }',
  '.tts-svc-summary { min-width: 0; overflow: hidden; color: var(--text-dim); font: 11.5px/18px var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }',
  '.tts-svc-actions { display: flex; flex: 0 0 auto; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; margin-left: auto; }',
  '.tts-svc-btn { height: 28px; min-width: 72px; padding: 0 12px; justify-content: center; }',
  '.tts-svc-btn[aria-disabled="true"] { opacity: .38; pointer-events: none; cursor: default; }',
  '.tts-svc-foot { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 14px; min-width: 0; }',
  '.tts-svc-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 14px; min-width: 0; }',
  '.tts-svc-kv { display: inline-flex; align-items: baseline; gap: 5px; min-width: 0; white-space: nowrap; }',
  '.tts-svc-k { color: var(--text-faint); font: 10px/16px var(--font-mono); letter-spacing: .08em; }',
  '.tts-svc-v { overflow: hidden; color: var(--fg-2); font: 11.5px/16px var(--font-mono); font-variant-numeric: tabular-nums; text-overflow: ellipsis; }',
  '.tts-svc-slot { flex: 1 1 220px; min-width: 0; height: 18px; margin-left: auto; overflow: hidden; color: var(--text-dim); font: 11.5px/18px var(--font-mono); text-align: right; text-overflow: ellipsis; white-space: nowrap; }',
  '.tts-svc-slot.is-busy { color: var(--led-hi); text-shadow: 0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10); }',
  '.tts-svc-slot.is-ok { color: var(--led); text-shadow: 0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10); }',
  '.tts-svc-slot.is-err { color: var(--bad); text-shadow: 0 0 5px rgba(var(--bad-rgb), .32), 0 0 14px rgba(var(--bad-rgb), .10); }',
  '@media (max-width: 820px) {',
  '  .tts-param-row .tts-param-field { flex: 1 1 100%; width: 100%; }',
  '  .tts-voice-select, .tts-emotion-select, .tts-speed-range { width: 100%; min-width: 0; max-width: 100%; }',
  '  .tts-svc-actions, .tts-actions { flex-wrap: wrap; }',
  '  .tts-svc-actions { width: 100%; margin-left: 0; }',
  '  .tts-svc-slot { flex-basis: 100%; margin-left: 0; text-align: left; }',
  '  .tts-ctl-row { align-items: flex-start; }',
  '  .tts-ctl-copy { flex-basis: 100%; }',
  '  .tts-ctl-act, .tts-ctl-url { width: 100%; }',
  '  .tts-ctl-url { flex-basis: 100%; }',
  '  .tts-ctl-input { flex-basis: 100%; width: 100%; }',
  '  .tts-ctl-btn { width: auto; }',
  '  .tts-ctl-warn-text { flex-basis: 100%; }',
  '}',
].join('\n');

function ensureTtsStyle() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('tts-plugin-style') || document.getElementById('tts-plugin-style-inline')) return;
  const link = document.createElement('link');
  link.id = 'tts-plugin-style';
  link.rel = 'stylesheet';
  link.href = '/plugins/tts/assets/tts.css?v=20261223';
  link.onerror = () => {
    // 外链 404 / 不可达：幂等注入内联样式，不再重复插 link。
    if (document.getElementById('tts-plugin-style-inline')) return;
    const style = document.createElement('style');
    style.id = 'tts-plugin-style-inline';
    style.textContent = TTS_INLINE_CSS;
    document.head.appendChild(style);
  };
  document.head.appendChild(link);
}

/* ---------------------------------------------------------------- */
/* 合成                                                             */
/* ---------------------------------------------------------------- */

async function runSynth(ctx, st) {
  if (st.busy) return;
  const text = st.textInput && typeof st.textInput.value === 'string' ? st.textInput.value.trim() : '';
  if (text === '') {
    setHint(st, '请先输入文本', false);
    return;
  }
  const body = { text, format: 'wav' };
  if (st.voiceSelect && st.voiceSelect.value) body.voice = st.voiceSelect.value;
  if (st.emotionSelect && st.emotionSelect.value) body.emotion = st.emotionSelect.value;
  const customInstruction = st.instructionInput && typeof st.instructionInput.value === 'string'
    ? st.instructionInput.value.trim()
    : '';
  if (customInstruction) body.instruction = customInstruction;
  const speed = Number(st.speedInput && st.speedInput.value);
  if (Number.isFinite(speed) && speed > 0) body.speed = speed;

  st.busy = true;
  st.synthBtn.setAttribute('aria-disabled', 'true');
  st.synthBtn.style.opacity = '0.6';
  setHint(st, '正在合成，单句约 8~15 秒…', true);
  if (st.queueBar) st.queueBar.setBusy(true, '正在请求语音合成…');

  if (st.synthAbort) st.synthAbort.abort();
  const ctrl = new AbortController();
  st.synthAbort = ctrl;

  const t0 = performance.now();
  let res;
  try {
    res = await postWithWriteGate(ctx, {
      pluginId: PLUGIN_ID,
      family: 'tts',
      action: 'synth',
      url: '/api/tts/synth',
      body,
      buttonEl: st.synthBtn,
      lockKey: 'tts:synth',
      timeoutMs: SYNTH_TIMEOUT_MS,
      busyText: '合成中…',
      signal: ctrl.signal,
    });
  } catch (e) {
    res = { ok: false, status: 0, data: null, error: e && e.message ? String(e.message) : 'request_failed' };
  }
  if (st.synthAbort === ctrl) st.synthAbort = null;

  st.busy = false;
  st.synthBtn.setAttribute('aria-disabled', 'false');
  st.synthBtn.style.opacity = '1';
  st.synthBtn.textContent = '合成';

  if (ctrl.signal.aborted) {
    if (st.queueBar) st.queueBar.setIdle('已取消合成等待');
    setHint(st, '已取消合成等待', false);
    return;
  }
  if (res.status === 409) {
    if (st.queueBar) st.queueBar.setQueued('队列繁忙（409），请稍候或点击取消等待');
    setHint(st, res.error || '队列繁忙，请稍候重试', false);
    return;
  }
  if (!res.ok) {
    if (st.queueBar) st.queueBar.setIdle(res.error || '合成失败', 'bad');
    setHint(st, '合成失败：' + (res.error || 'unknown_error'), false);
    return;
  }

  const data = res.data || {};
  const clampedNote = data.clamped === true ? ' · 语速已钳到边界 ' + String(data.speed) : '';
  const cfgNote = data.cfgDegraded === true ? ' · 该情绪档位暂按默认强度合成' : '';
  setHint(st, '完成 · ' + String(data.ms) + ' ms' + clampedNote + cfgNote, true);
  if (st.queueBar) st.queueBar.setIdle('合成完成', 'ok');

  st.audioUrl = '/api/tts/audio?id=' + encodeURIComponent(String(data.id || ''));
  st.playBtn.style.opacity = '1';
  // 合成成功即把音源挂上并露出播放器：直接按播放键也能听，不必先点「试听」
  st.audio.src = st.audioUrl;
  st.audio.style.display = '';
  if (st.audioSlot) {
    st.audioSlot.update({
      src: data.audioUrl || data.url || st.audioUrl,
      latencyMs: Math.round(performance.now() - t0),
      durationSec: data.durationSec != null ? data.durationSec : data.duration,
      cacheHit: Boolean(data.cacheHit != null ? data.cacheHit : data.cached),
    });
  }

  renderResult(ctx, st, data);
}

function humanize(code) {
  const map = {
    text_empty: '文本为空',
    text_too_long: '文本超长（上限 500 字）',
    voice_unknown: '音色不存在',
    unsupported_format: '只支持 wav',
    engine_unavailable: '引擎离线，先起 9881 推理服务',
    engine_busy: '引擎忙（单请求锁），稍后重试',
    engine_rejected: '引擎拒绝请求（表单被拒）',
    engine_error: '引擎报错',
    ref_audio_unavailable: '参考音缺失',
    refs_unavailable: '参考音档案读不到',
    token_failed: '取写令牌失败',
    bad_json: '请求体不是合法 JSON',
    port_busy_foreign: '9881 被其它进程占用（不是本引擎），已拒绝',
    foreign_owner: '监听进程不属于本引擎，已拒绝动刀',
    op_in_flight: '另一个启停操作正在进行，请稍后重试',
    engine_limit_reached: '引擎实例已达上限（最多 2 个），先停掉一个',
    entry_missing: '启动守卫脚本不存在',
    lock_busy: '启动锁被占用，可能另一个实例正在启动',
    start_failed: '引擎启动失败（详见提示）',
    stop_failed: '引擎停止失败（详见提示）',
    provider_none: '当前为离线占位，未配置引擎',
    bad_endpoint: '引擎地址不合法（只允许本机回环）',
  };
  return map[code] || code;
}

function setHint(st, text, ok) {
  if (!st.hint) return;
  st.hint.textContent = text;
  st.hint.style.color = ok ? LED : DIM;
  st.hint.style.textShadow = ok ? '0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10)' : '';
}

/** 结果区 upsert：首次建行，之后只改 textContent。 */
function renderResult(ctx, st, res) {
  const ui = ctx.ui;
  const box = st.resultBox;
  if (!box) return;
  if (!st.resultRows) {
    box.textContent = '';
    st.resultRows = {};
    [
      ['file', '文件'],
      ['bytes', '字节'],
      ['ms', '耗时'],
      ['dur', '时长'],
      ['voice', '音色'],
      ['engine', '引擎'],
    ].forEach(([key, label]) => {
      const row = ui.el('div');
      row.style.display = 'flex';
      row.style.gap = '8px';
      row.style.fontSize = '12px';
      row.style.lineHeight = '18px';
      row.style.fontFamily = MONO;
      const name = ui.el('span', null, label);
      name.style.flex = '0 0 56px';
      name.style.color = DIM;
      const val = ui.el('span', null, '—');
      val.style.color = HI;
      val.style.textShadow = '0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10)';
      val.style.wordBreak = 'break-all';
      row.appendChild(name);
      row.appendChild(val);
      box.appendChild(row);
      st.resultRows[key] = val;
    });
  }
  const rows = st.resultRows;
  rows.file.textContent = baseName(res.file);
  rows.bytes.textContent = fmtBytes(res.bytes) + '（' + String(res.bytes) + '）';
  rows.ms.textContent = String(res.ms) + ' ms';
  rows.dur.textContent = (typeof res.durationSec === 'number' ? String(res.durationSec) : '—') + ' s';
  rows.voice.textContent = String(res.voice || '—');
  rows.engine.textContent = String(res.engine || '—');

  /* 字/秒量化（docs/omni-tts-ideas.md §1）：后端实测时长算出，前端逐位滚动 + VU 快起慢落。
     0–12 字/秒映射到 10 格；<3 偏慢 / 5.5–6 正常 / >8 偏快的阈值按该文档口径。 */
  const cps = typeof res.charsPerSecond === 'number' && Number.isFinite(res.charsPerSecond)
    ? res.charsPerSecond
    : null;
  if (st.rateBox) st.rateBox.style.display = '';
  if (st.rateMeter) st.rateMeter.setLevel(cps == null ? 0 : Math.max(0, Math.min(100, (cps / 12) * 100)));
  if (st.rateValue) {
    if (cps == null) st.rateValue.textContent = '—';
    else rollNumber(st.rateValue, cps, { decimals: 2 });
  }
}
