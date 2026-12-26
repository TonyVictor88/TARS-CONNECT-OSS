// SPDX-License-Identifier: MIT
'use strict';

import { postWithWriteGate } from '../_shared/write-client.js';

/**
 * live-hud · Skydive 风格实时伴随字幕浮窗 & 开源语音/视觉引用面板
 * 严守 W38 / W214：零 innerHTML、零裸 #hex/rgba、零紫色、零 border-radius 非零硬编码、零空 catch、零 setInterval。
 */

const MODE_LABEL = {
  companion: '伴随只读（锁输入）',
  control: '准星操控（授权）',
  passive: '静默旁观',
};

const CATEGORY_LABEL = {
  asr: 'CPU 语音识别',
  tts: '轻量语音合成',
  overlay: '浮窗 / 采集参考',
};

function pad2(n) {
  return n < 10 ? '0' + String(n) : String(n);
}

function fmtTime(ts) {
  if (!ts || !Number.isFinite(Number(ts))) return '--:--:--';
  const d = new Date(Number(ts));
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function safeHttpsUrl(url) {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function makeActionBtn(ui, label, variant, onClick) {
  const btn = ui.el('button', 'opt-btn', label);
  btn.type = 'button';
  btn.style.borderRadius = '0';
  btn.style.cursor = 'pointer';
  btn.style.padding = '5px 10px';
  btn.style.fontSize = '12px';
  btn.style.fontFamily = 'var(--font-mono)';
  if (variant === 'primary') {
    btn.style.border = '1px solid color-mix(in srgb, var(--led) 55%, transparent)';
    btn.style.background = 'color-mix(in srgb, var(--led) 12%, transparent)';
    btn.style.color = 'var(--led-hi)';
  } else if (variant === 'danger') {
    btn.style.border = '1px solid color-mix(in srgb, var(--bad) 55%, transparent)';
    btn.style.background = 'color-mix(in srgb, var(--bad) 12%, transparent)';
    btn.style.color = 'var(--bad)';
  } else if (variant === 'warn') {
    btn.style.border = '1px solid color-mix(in srgb, var(--warn) 55%, transparent)';
    btn.style.background = 'color-mix(in srgb, var(--warn) 10%, transparent)';
    btn.style.color = 'var(--warn)';
  } else {
    btn.style.border = '1px solid var(--line-strong)';
    btn.style.background = 'var(--bg)';
    btn.style.color = 'var(--fg)';
  }
  btn.addEventListener('click', onClick);
  return btn;
}

function makePanelBlock(ui, titleText, subText) {
  const sec = ui.el('section', 'panel-block live-hud-block');
  sec.style.display = 'flex';
  sec.style.flexDirection = 'column';
  sec.style.gap = '10px';
  sec.style.padding = '12px 14px';
  sec.style.marginBottom = '10px';
  sec.style.background = 'var(--bg-2)';
  sec.style.border = '1px solid var(--line)';
  const head = ui.el('div', 'live-hud-head');
  head.style.display = 'flex';
  head.style.alignItems = 'baseline';
  head.style.justifyContent = 'space-between';
  head.style.gap = '10px';
  head.style.flexWrap = 'wrap';
  const title = ui.el('div', 'block-title', titleText);
  title.style.fontSize = '13px';
  title.style.fontWeight = '600';
  title.style.color = 'var(--fg)';
  title.style.borderLeft = '2px solid var(--led)';
  title.style.paddingLeft = '8px';
  head.appendChild(title);
  if (subText) {
    const sub = ui.el('span', 'live-hud-sub', subText);
    sub.style.fontSize = '11.5px';
    sub.style.color = 'var(--fg-2)';
    sub.style.fontFamily = 'var(--font-mono)';
    head.appendChild(sub);
  }
  sec.appendChild(head);
  return sec;
}

function styleControl(el) {
  el.style.background = 'var(--bg)';
  el.style.color = 'var(--fg)';
  el.style.border = '1px solid var(--line-strong)';
  el.style.borderRadius = '0';
  el.style.padding = '6px 8px';
  el.style.fontSize = '12.5px';
  el.style.fontFamily = 'var(--font-mono)';
  el.style.boxSizing = 'border-box';
  return el;
}

function openMiniHudWindow(stateRef, onBargeIn, onQuickSend) {
  const win = window.open('', 'tars_live_hud_mini', 'width=520,height=320,menubar=no,toolbar=no,location=no,status=no');
  if (!win) return null;
  const doc = win.document;
  doc.title = 'TARS · 实时伴随浮窗';
  while (doc.head.firstChild) doc.head.removeChild(doc.head.firstChild);
  while (doc.body.firstChild) doc.body.removeChild(doc.body.firstChild);

  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.href = '/styles.css';
  doc.head.appendChild(link);

  doc.body.style.margin = '0';
  doc.body.style.padding = '10px';
  doc.body.style.background = 'var(--bg)';
  doc.body.style.color = 'var(--fg)';
  doc.body.style.display = 'flex';
  doc.body.style.flexDirection = 'column';
  doc.body.style.height = '100vh';
  doc.body.style.boxSizing = 'border-box';
  doc.body.style.gap = '8px';

  const top = doc.createElement('div');
  top.style.display = 'flex';
  top.style.alignItems = 'center';
  top.style.justifyContent = 'space-between';
  top.style.borderBottom = '1px solid var(--line)';
  top.style.paddingBottom = '6px';

  const title = doc.createElement('span');
  title.textContent = 'LIVE HUD · 伴随字幕浮窗';
  title.style.fontFamily = 'var(--font-mono)';
  title.style.fontSize = '12px';
  title.style.color = 'var(--led-hi)';

  const stopBtn = doc.createElement('button');
  stopBtn.type = 'button';
  stopBtn.textContent = '一键打断';
  stopBtn.style.border = '1px solid color-mix(in srgb, var(--bad) 55%, transparent)';
  stopBtn.style.background = 'color-mix(in srgb, var(--bad) 12%, transparent)';
  stopBtn.style.color = 'var(--bad)';
  stopBtn.style.fontFamily = 'var(--font-mono)';
  stopBtn.style.fontSize = '11px';
  stopBtn.style.padding = '3px 8px';
  stopBtn.style.cursor = 'pointer';
  stopBtn.addEventListener('click', () => onBargeIn());

  top.append(title, stopBtn);

  const feed = doc.createElement('div');
  feed.style.flex = '1 1 auto';
  feed.style.overflowY = 'auto';
  feed.style.display = 'flex';
  feed.style.flexDirection = 'column';
  feed.style.gap = '6px';
  feed.style.padding = '6px';
  feed.style.border = '1px solid var(--line)';
  feed.style.background = 'var(--bg-2)';

  const inputRow = doc.createElement('div');
  inputRow.style.display = 'flex';
  inputRow.style.gap = '6px';

  const inp = doc.createElement('input');
  inp.type = 'text';
  inp.placeholder = '输入字幕/对话，回车直发…';
  inp.style.flex = '1 1 auto';
  styleControl(inp);

  const sendBtn = doc.createElement('button');
  sendBtn.type = 'button';
  sendBtn.textContent = '发送';
  sendBtn.style.border = '1px solid color-mix(in srgb, var(--led) 55%, transparent)';
  sendBtn.style.background = 'color-mix(in srgb, var(--led) 12%, transparent)';
  sendBtn.style.color = 'var(--led-hi)';
  sendBtn.style.fontFamily = 'var(--font-mono)';
  sendBtn.style.padding = '4px 10px';
  sendBtn.style.cursor = 'pointer';

  const triggerSend = () => {
    const val = inp.value.trim();
    if (!val) return;
    inp.value = '';
    onQuickSend(val);
  };
  sendBtn.addEventListener('click', triggerSend);
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') triggerSend();
  });

  inputRow.append(inp, sendBtn);
  doc.body.append(top, feed, inputRow);

  const renderLines = (items) => {
    while (feed.firstChild) feed.removeChild(feed.firstChild);
    const tail = Array.isArray(items) ? items.slice(-12) : [];
    if (tail.length === 0) {
      const empty = doc.createElement('div');
      empty.textContent = '等待实时字幕流…';
      empty.style.color = 'var(--fg-2)';
      empty.style.fontSize = '12px';
      feed.appendChild(empty);
      return;
    }
    for (const it of tail) {
      const row = doc.createElement('div');
      row.style.fontSize = '12.5px';
      row.style.lineHeight = '1.45';
      const who = doc.createElement('span');
      who.textContent = `[${it.speaker || it.role}] `;
      who.style.fontFamily = 'var(--font-mono)';
      who.style.color = it.role === 'assistant' ? 'var(--led-hi)' : it.role === 'user' ? 'var(--ok)' : 'var(--warn)';
      const txt = doc.createElement('span');
      txt.textContent = String(it.text || '');
      row.append(who, txt);
      feed.appendChild(row);
    }
    feed.scrollTop = feed.scrollHeight;
  };

  renderLines(stateRef.subtitles);
  return { win, renderLines };
}

export default {
  render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'live-hud-page');
    root.style.display = 'flex';
    root.style.flexDirection = 'column';
    root.style.gap = '4px';

    const state = {
      config: null,
      subtitles: [],
      ecosystem: [],
      probes: { asr: null, tts: null },
      generation: 0,
      es: null,
      miniHud: null,
      audioEl: null,
      speechRec: null,
      listening: false,
      destroyed: false,
    };

    /* 1. 顶部实时态势与快捷控制 */
    const bar = makePanelBlock(ui, '实时伴随浮窗 · 控制条', 'SSE 实时字幕 + 600ms 语音打断 + 独立悬浮窗');
    const statusRow = ui.el('div', 'live-hud-status-row');
    statusRow.style.display = 'flex';
    statusRow.style.alignItems = 'center';
    statusRow.style.justifyContent = 'space-between';
    statusRow.style.gap = '10px';
    statusRow.style.flexWrap = 'wrap';

    const badgeWrap = ui.el('div', 'live-hud-badges');
    badgeWrap.style.display = 'flex';
    badgeWrap.style.alignItems = 'center';
    badgeWrap.style.gap = '10px';
    badgeWrap.style.flexWrap = 'wrap';
    badgeWrap.style.fontFamily = 'var(--font-mono)';
    badgeWrap.style.fontSize = '12px';

    const modeBadge = ui.el('span', 'live-hud-mode-badge', '模式：加载中…');
    const asrBadge = ui.el('span', 'live-hud-asr-badge', 'ASR：探测中…');
    const ttsBadge = ui.el('span', 'live-hud-tts-badge', 'TTS：探测中…');
    const genBadge = ui.el('span', 'live-hud-gen-badge', '代次 #0');
    genBadge.style.color = 'var(--fg-2)';
    badgeWrap.append(modeBadge, asrBadge, ttsBadge, genBadge);

    const btnWrap = ui.el('div', 'live-hud-btn-wrap');
    btnWrap.style.display = 'flex';
    btnWrap.style.gap = '6px';
    btnWrap.style.flexWrap = 'wrap';

    const statusLine = ui.el('div', 'live-hud-msg', '');
    statusLine.style.fontSize = '12px';
    statusLine.style.fontFamily = 'var(--font-mono)';
    statusLine.style.color = 'var(--fg-2)';

    function setMsg(text, isErr) {
      statusLine.textContent = text || '';
      statusLine.style.color = isErr ? 'var(--bad)' : 'var(--fg-2)';
    }

    function stopLocalAudio() {
      if (state.audioEl) {
        try {
          state.audioEl.pause();
          state.audioEl.currentTime = 0;
        } catch {
          /* ignore media element state */
        }
      }
      if (typeof window !== 'undefined' && window.speechSynthesis) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          /* ignore speechSynthesis errors */
        }
      }
    }

    async function doInterrupt() {
      stopLocalAudio();
      const res = await postWithWriteGate(ctx, {
        pluginId: 'live-hud',
        family: 'live-hud',
        action: 'interrupt',
        url: '/api/live-hud/interrupt',
        body: { reason: 'ui_barge_in' },
      });
      if (res.ok) {
        setMsg(`已执行语音打断（新代次 #${res.data?.generation ?? '?'}）`, false);
      } else {
        setMsg(`打断失败：${res.error || 'unknown'}`, true);
      }
    }

    async function doSetMode(nextMode) {
      const res = await postWithWriteGate(ctx, {
        pluginId: 'live-hud',
        family: 'live-hud',
        action: 'mode',
        url: '/api/live-hud/mode',
        body: { mode: nextMode },
      });
      if (res.ok) {
        state.config = res.data?.config || state.config;
        renderMeta();
        setMsg(`已切换到：${MODE_LABEL[nextMode] || nextMode}`, false);
      } else {
        setMsg(`切换模式失败：${res.error || 'unknown'}`, true);
      }
    }

    const companionBtn = makeActionBtn(ui, '伴随只读', 'primary', () => void doSetMode('companion'));
    const controlBtn = makeActionBtn(ui, '准星操控', 'warn', () => void doSetMode('control'));
    const interruptBtn = makeActionBtn(ui, '一键打断 (600ms)', 'danger', () => void doInterrupt());
    const popoutBtn = makeActionBtn(ui, '弹出独立伴随浮窗', 'ghost', () => {
      const handle = openMiniHudWindow(state, () => void doInterrupt(), (txt) => void sendUtterance(txt));
      if (!handle) {
        setMsg('浏览器拦截了弹窗，请允许本机弹窗后重试。', true);
        return;
      }
      state.miniHud = handle;
      setMsg('已弹出独立伴随浮窗，字幕实时同步。', false);
    });

    btnWrap.append(companionBtn, controlBtn, interruptBtn, popoutBtn);
    statusRow.append(badgeWrap, btnWrap);
    bar.append(statusRow, statusLine);
    root.appendChild(bar);

    /* 2. 实时字幕流与语音/文字交互 */
    const subBlock = makePanelBlock(ui, '实时伴随字幕流', '伴随看视频 / 语音聊天 / 自动短句朗读');
    const feedBox = ui.el('div', 'live-hud-feed');
    feedBox.style.minHeight = '160px';
    feedBox.style.maxHeight = '260px';
    feedBox.style.overflowY = 'auto';
    feedBox.style.padding = '10px';
    feedBox.style.border = '1px solid var(--line)';
    feedBox.style.background = 'var(--bg)';
    feedBox.style.display = 'flex';
    feedBox.style.flexDirection = 'column';
    feedBox.style.gap = '6px';

    const audioEl = ui.el('audio');
    audioEl.controls = false;
    audioEl.style.display = 'none';
    state.audioEl = audioEl;

    const sendRow = ui.el('div', 'live-hud-send-row');
    sendRow.style.display = 'flex';
    sendRow.style.gap = '6px';
    sendRow.style.flexWrap = 'wrap';

    const inputEl = styleControl(ui.el('input'));
    inputEl.type = 'text';
    inputEl.placeholder = '说一句话或输入想聊的内容（回车发给当前激活主脑并生成伴随字幕）…';
    inputEl.style.flex = '1 1 280px';

    const pttBtn = makeActionBtn(ui, '按住说话 (浏览器识别)', 'ghost', () => toggleBrowserMic());
    const sendBtn = makeActionBtn(ui, '发送伴随字幕', 'primary', () => {
      const val = inputEl.value.trim();
      if (!val) return;
      inputEl.value = '';
      void sendUtterance(val);
    });
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const val = inputEl.value.trim();
        if (!val) return;
        inputEl.value = '';
        void sendUtterance(val);
      }
    });

    sendRow.append(inputEl, pttBtn, sendBtn);
    subBlock.append(feedBox, sendRow, audioEl);
    root.appendChild(subBlock);

    /* 3. 本机回环 ASR & 轻量 TTS 端点配置 */
    const cfgBlock = makePanelBlock(ui, '本机回环语音链路配置', '落盘 user-data/live-hud.json（更新器永不覆盖）');
    const cfgGrid = ui.el('div', 'live-hud-cfg-grid');
    cfgGrid.style.display = 'grid';
    cfgGrid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(220px, 1fr))';
    cfgGrid.style.gap = '10px';

    function makeField(labelText, el) {
      const wrap = ui.el('label', 'live-hud-field');
      wrap.style.display = 'flex';
      wrap.style.flexDirection = 'column';
      wrap.style.gap = '4px';
      const lbl = ui.el('span', null, labelText);
      lbl.style.fontSize = '11.5px';
      lbl.style.color = 'var(--fg-2)';
      lbl.style.fontFamily = 'var(--font-mono)';
      wrap.append(lbl, el);
      return wrap;
    }

    const asrSelect = styleControl(ui.el('select'));
    [
      ['sherpa-onnx-sensevoice', 'sherpa-onnx + SenseVoice（推荐·纯 CPU）'],
      ['whisper-cpp', 'whisper.cpp HTTP（零 Python）'],
      ['browser-webspeech', '浏览器原生 Web Speech API'],
      ['custom-http', '自定义回环 HTTP ASR'],
    ].forEach(([val, text]) => {
      const opt = ui.el('option', null, text);
      opt.value = val;
      asrSelect.appendChild(opt);
    });
    const asrUrlInput = styleControl(ui.el('input'));
    asrUrlInput.type = 'text';
    asrUrlInput.placeholder = 'http://127.0.0.1:6006';

    const ttsSelect = styleControl(ui.el('select'));
    [
      ['auto-tars-tts', '跟随 TARS 语音插件（/api/tts）'],
      ['zipvoice-sherpa', 'ZipVoice-Distill（0GB CPU / <1GB GPU）'],
      ['genie-tts', 'Genie-TTS ONNX（0GB CPU）'],
      ['qwen3-tts', 'Qwen3-TTS-0.6B（~3GB GPU 流式）'],
      ['breeze', 'Breeze TTS 2（:9881）'],
      ['browser-speech', '浏览器内置朗读兜底'],
    ].forEach(([val, text]) => {
      const opt = ui.el('option', null, text);
      opt.value = val;
      ttsSelect.appendChild(opt);
    });
    const ttsUrlInput = styleControl(ui.el('input'));
    ttsUrlInput.type = 'text';
    ttsUrlInput.placeholder = 'http://127.0.0.1:9886';

    const autoSpeakChk = ui.el('input');
    autoSpeakChk.type = 'checkbox';
    const autoSpeakWrap = ui.el('label');
    autoSpeakWrap.style.display = 'flex';
    autoSpeakWrap.style.alignItems = 'center';
    autoSpeakWrap.style.gap = '6px';
    autoSpeakWrap.style.fontSize = '12px';
    autoSpeakWrap.append(autoSpeakChk, ui.el('span', null, '收到回复时自动播报首句语音'));

    const saveCfgBtn = makeActionBtn(ui, '保存回环语音配置', 'primary', () => void saveConfig());

    cfgGrid.append(
      makeField('语音识别后端（ASR）', asrSelect),
      makeField('ASR 本机回环端点', asrUrlInput),
      makeField('语音合成后端（TTS）', ttsSelect),
      makeField('轻量 TTS 本机端点', ttsUrlInput),
    );
    const cfgFoot = ui.el('div');
    cfgFoot.style.display = 'flex';
    cfgFoot.style.alignItems = 'center';
    cfgFoot.style.justifyContent = 'space-between';
    cfgFoot.style.gap = '10px';
    cfgFoot.style.flexWrap = 'wrap';
    cfgFoot.append(autoSpeakWrap, saveCfgBtn);
    cfgBlock.append(cfgGrid, cfgFoot);
    root.appendChild(cfgBlock);

    /* 4. 上游开源项目引用卡片 */
    const ecoBlock = makePanelBlock(ui, '上游开源生态引用目录（external_managed）', '点击项目链接查看上游仓库，或一键套用本机回环端点');
    const ecoGrid = ui.el('div', 'live-hud-eco-grid');
    ecoGrid.style.display = 'grid';
    ecoGrid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(260px, 1fr))';
    ecoGrid.style.gap = '8px';
    ecoBlock.appendChild(ecoGrid);
    root.appendChild(ecoBlock);

    function renderMeta() {
      const c = state.config;
      if (!c) return;
      modeBadge.textContent = `模式：${MODE_LABEL[c.mode] || c.mode}`;
      modeBadge.style.color = c.mode === 'control' ? 'var(--warn)' : 'var(--led-hi)';
      const asrOk = Boolean(state.probes.asr?.reachable);
      asrBadge.textContent = `ASR(${c.asrBackend})：${asrOk ? '就绪' : (state.probes.asr?.detail || '未启动')}`;
      asrBadge.style.color = asrOk ? 'var(--ok)' : 'var(--fg-2)';
      const ttsOk = Boolean(state.probes.tts?.reachable);
      ttsBadge.textContent = `TTS(${c.ttsBackend})：${ttsOk ? '就绪' : (state.probes.tts?.detail || '待命')}`;
      ttsBadge.style.color = ttsOk ? 'var(--ok)' : 'var(--fg-2)';
      genBadge.textContent = `代次 #${state.generation}`;

      asrSelect.value = c.asrBackend;
      asrUrlInput.value = c.asrEndpoint;
      ttsSelect.value = c.ttsBackend;
      ttsUrlInput.value = c.ttsEndpoint;
      autoSpeakChk.checked = Boolean(c.autoSpeakReplies);
    }

    function renderSubtitles() {
      while (feedBox.firstChild) feedBox.removeChild(feedBox.firstChild);
      if (state.subtitles.length === 0) {
        const empty = ui.el('div', null, '暂无伴随字幕。你可以在下方输入或开启语音识别，也可点击右上角「弹出独立伴随浮窗」。');
        empty.style.color = 'var(--fg-2)';
        empty.style.fontSize = '12px';
        feedBox.appendChild(empty);
      } else {
        for (const item of state.subtitles.slice(-40)) {
          const row = ui.el('div', 'live-hud-sub-item');
          row.style.fontSize = '12.5px';
          row.style.lineHeight = '1.5';
          row.style.borderBottom = '1px solid var(--line)';
          row.style.paddingBottom = '4px';

          const tsEl = ui.el('span', null, `[${fmtTime(item.ts)}] `);
          tsEl.style.fontFamily = 'var(--font-mono)';
          tsEl.style.fontSize = '11px';
          tsEl.style.color = 'var(--fg-2)';

          const whoEl = ui.el('span', null, `${item.speaker || item.role}: `);
          whoEl.style.fontFamily = 'var(--font-mono)';
          whoEl.style.fontWeight = '600';
          whoEl.style.color =
            item.role === 'assistant' ? 'var(--led-hi)' : item.role === 'user' ? 'var(--ok)' : 'var(--warn)';

          const txtEl = ui.el('span', null, String(item.text || ''));
          row.append(tsEl, whoEl, txtEl);
          feedBox.appendChild(row);
        }
        feedBox.scrollTop = feedBox.scrollHeight;
      }
      if (state.miniHud && state.miniHud.win && !state.miniHud.win.closed) {
        state.miniHud.renderLines(state.subtitles);
      }
    }

    function renderEcosystem() {
      while (ecoGrid.firstChild) ecoGrid.removeChild(ecoGrid.firstChild);
      for (const proj of state.ecosystem) {
        const card = ui.el('div', 'live-hud-eco-card');
        card.style.display = 'flex';
        card.style.flexDirection = 'column';
        card.style.gap = '6px';
        card.style.padding = '10px';
        card.style.border = '1px solid var(--line)';
        card.style.background = 'var(--bg)';

        const topLine = ui.el('div');
        topLine.style.display = 'flex';
        topLine.style.justifyContent = 'space-between';
        topLine.style.alignItems = 'center';
        topLine.style.gap = '6px';

        const nameEl = ui.el('span', null, proj.name);
        nameEl.style.fontWeight = '600';
        nameEl.style.fontSize = '12.5px';
        nameEl.style.color = 'var(--fg)';

        const tagEl = ui.el('span', null, `${CATEGORY_LABEL[proj.category] || proj.category} · ${proj.license}`);
        tagEl.style.fontSize = '10.5px';
        tagEl.style.fontFamily = 'var(--font-mono)';
        tagEl.style.color = 'var(--led-hi)';
        topLine.append(nameEl, tagEl);

        const specEl = ui.el('div', null, `${proj.vramHint} · ${proj.latencyHint}`);
        specEl.style.fontSize = '11px';
        specEl.style.fontFamily = 'var(--font-mono)';
        specEl.style.color = 'var(--ok)';

        const roleEl = ui.el('div', null, proj.role);
        roleEl.style.fontSize = '12px';
        roleEl.style.color = 'var(--fg-2)';
        roleEl.style.lineHeight = '1.45';

        const foot = ui.el('div');
        foot.style.display = 'flex';
        foot.style.alignItems = 'center';
        foot.style.justifyContent = 'space-between';
        foot.style.gap = '8px';
        foot.style.marginTop = 'auto';

        const safeUrl = safeHttpsUrl(proj.repo);
        if (safeUrl) {
          const link = ui.el('a', 'tars-link', '上游仓库 →');
          link.href = safeUrl;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.style.fontSize = '11.5px';
          link.style.fontFamily = 'var(--font-mono)';
          foot.appendChild(link);
        }

        if (proj.applyKind && proj.applyBackend && proj.defaultEndpoint) {
          const applyBtn = makeActionBtn(ui, '套用本机端点', 'ghost', () => {
            if (proj.applyKind === 'asr') {
              asrSelect.value = proj.applyBackend;
              asrUrlInput.value = proj.defaultEndpoint;
            } else {
              ttsSelect.value = proj.applyBackend;
              ttsUrlInput.value = proj.defaultEndpoint;
            }
            void saveConfig();
          });
          applyBtn.style.padding = '3px 8px';
          applyBtn.style.fontSize = '11px';
          foot.appendChild(applyBtn);
        }

        card.append(topLine, specEl, roleEl, foot);
        ecoGrid.appendChild(card);
      }
    }

    async function speakFirstChunk(chunks) {
      if (!state.config?.autoSpeakReplies || !Array.isArray(chunks) || chunks.length === 0) return;
      const first = chunks[0];
      const text = String(first?.text || '').trim();
      if (!text) return;
      if (state.config.ttsBackend === 'browser-speech') {
        if (typeof window !== 'undefined' && window.speechSynthesis) {
          try {
            window.speechSynthesis.cancel();
            const u = new SpeechSynthesisUtterance(text);
            u.lang = 'zh-CN';
            window.speechSynthesis.speak(u);
          } catch {
            /* browser speech synthesis unavailable */
          }
        }
        return;
      }
      const res = await postWithWriteGate(ctx, {
        pluginId: 'tts',
        family: 'tts',
        action: 'synth',
        url: '/api/tts/synth',
        body: { text },
        timeoutMs: 30_000,
      });
      if (res.ok && res.data?.id && state.audioEl && !state.destroyed) {
        state.audioEl.src = '/api/tts/audio?id=' + encodeURIComponent(String(res.data.id));
        try {
          await state.audioEl.play();
        } catch {
          /* autoplay may require user gesture */
        }
      }
    }

    async function sendUtterance(text) {
      setMsg('已发送字幕，等待当前激活主脑响应…', false);
      const res = await postWithWriteGate(ctx, {
        pluginId: 'live-hud',
        family: 'live-hud',
        action: 'utterance',
        url: '/api/live-hud/utterance',
        body: { text, forwardToBrain: true },
        timeoutMs: 120_000,
      });
      if (!res.ok) {
        setMsg(`发送失败：${res.error || 'unknown'}`, true);
        return;
      }
      if (res.data?.interrupted) {
        setMsg('该轮回复已被打断取消。', false);
        return;
      }
      setMsg('伴随对话完成。', false);
      if (Array.isArray(res.data?.speechChunks) && res.data.speechChunks.length > 0) {
        void speakFirstChunk(res.data.speechChunks);
      }
    }

    async function saveConfig() {
      const payload = {
        asrBackend: asrSelect.value,
        asrEndpoint: asrUrlInput.value.trim(),
        ttsBackend: ttsSelect.value,
        ttsEndpoint: ttsUrlInput.value.trim(),
        autoSpeakReplies: Boolean(autoSpeakChk.checked),
      };
      const res = await postWithWriteGate(ctx, {
        pluginId: 'live-hud',
        family: 'live-hud',
        action: 'config',
        url: '/api/live-hud/config',
        body: payload,
      });
      if (!res.ok) {
        setMsg(`配置校验失败：${res.error || 'bad_config'}`, true);
        return;
      }
      state.config = res.data?.config || state.config;
      await refreshState();
      setMsg('配置已原子保存到 user-data/live-hud.json。', false);
    }

    function toggleBrowserMic() {
      const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SpeechRec) {
        setMsg('当前浏览器不支持原生 Web Speech API，请使用下方输入框或本机 sherpa-onnx 服务端。', true);
        return;
      }
      if (state.listening && state.speechRec) {
        try {
          state.speechRec.stop();
        } catch {
          /* ignore stop race */
        }
        state.listening = false;
        pttBtn.textContent = '按住说话 (浏览器识别)';
        return;
      }
      const rec = new SpeechRec();
      rec.lang = 'zh-CN';
      rec.interimResults = false;
      rec.onresult = (ev) => {
        const text = ev?.results?.[0]?.[0]?.transcript || '';
        if (text.trim()) void sendUtterance(text.trim());
      };
      rec.onerror = (ev) => {
        setMsg(`浏览器语音识别出错：${ev?.error || 'unknown'}`, true);
      };
      rec.onend = () => {
        state.listening = false;
        pttBtn.textContent = '按住说话 (浏览器识别)';
      };
      state.speechRec = rec;
      state.listening = true;
      pttBtn.textContent = '正在聆听…（点击停止）';
      try {
        rec.start();
      } catch (err) {
        state.listening = false;
        pttBtn.textContent = '按住说话 (浏览器识别)';
        setMsg(`无法启动麦克风：${String(err?.message || err)}`, true);
      }
    }

    async function refreshState() {
      try {
        const res = await ctx.api.get('/api/live-hud/state');
        if (!res || res.ok === false || state.destroyed) return;
        state.config = res.config || state.config;
        state.subtitles = Array.isArray(res.subtitles) ? res.subtitles : state.subtitles;
        state.ecosystem = Array.isArray(res.ecosystem) ? res.ecosystem : state.ecosystem;
        state.probes = res.probes || state.probes;
        state.generation = Number(res.generation || 0);
        renderMeta();
        renderSubtitles();
        renderEcosystem();
      } catch (err) {
        setMsg(`加载状态失败：${String(err?.message || err)}`, true);
      }
    }

    function connectStream() {
      if (typeof EventSource === 'undefined') return;
      const es = new EventSource('/api/live-hud/stream');
      state.es = es;
      es.addEventListener('init', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          state.config = data.config || state.config;
          state.subtitles = Array.isArray(data.subtitles) ? data.subtitles : state.subtitles;
          state.generation = Number(data.generation || 0);
          renderMeta();
          renderSubtitles();
        } catch {
          /* ignore malformed init frame */
        }
      });
      es.addEventListener('subtitle', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data.item) {
            state.subtitles.push(data.item);
            if (state.subtitles.length > 60) state.subtitles.shift();
            renderSubtitles();
          }
        } catch {
          /* ignore malformed subtitle frame */
        }
      });
      es.addEventListener('interrupt', (ev) => {
        stopLocalAudio();
        try {
          const data = JSON.parse(ev.data);
          state.generation = Number(data.generation || state.generation + 1);
          renderMeta();
        } catch {
          /* ignore malformed interrupt frame */
        }
      });
      es.addEventListener('mode', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (state.config && data.mode) {
            state.config = { ...state.config, mode: data.mode };
            renderMeta();
          }
        } catch {
          /* ignore malformed mode frame */
        }
      });
    }

    root.cleanup = () => {
      state.destroyed = true;
      stopLocalAudio();
      if (state.es) {
        try {
          state.es.close();
        } catch {
          /* ignore close error */
        }
        state.es = null;
      }
      if (state.speechRec) {
        try {
          state.speechRec.stop();
        } catch {
          /* ignore mic stop error */
        }
        state.speechRec = null;
      }
    };

    void refreshState();
    connectStream();
    return root;
  },
};
