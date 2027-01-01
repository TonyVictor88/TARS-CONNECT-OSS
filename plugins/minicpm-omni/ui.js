// SPDX-License-Identifier: MIT
'use strict';

import { postWithWriteGate } from '../_shared/write-client.js';

/**
 * minicpm-omni · 全模态直连（收纳于「自主陪伴」分段子视图）
 * 设计原则：单行主控条 + 纯净陪伴舞台 + 渐进披露折叠抽屉（性能调优 / 路径与日志）。
 * 遵循 W214/W38 卫生门禁：零 innerHTML、零裸 #hex/rgba、零空 catch、零裸 /api/tokens。
 */

function makeBtn(ui, label, variant) {
  const btn = ui.el('button', 'sl-btn', label);
  btn.type = 'button';
  if (variant === 'primary') {
    btn.style.cssText = 'padding:6px 14px;font-size:12px;font-weight:500;cursor:pointer;border:1px solid var(--led);background:color-mix(in srgb, var(--led) 16%, transparent);color:var(--led-hi);';
  } else if (variant === 'danger') {
    btn.style.cssText = 'padding:6px 12px;font-size:12px;cursor:pointer;border:1px solid var(--err);background:color-mix(in srgb, var(--err) 10%, transparent);color:var(--err);';
  } else {
    btn.style.cssText = 'padding:6px 12px;font-size:12px;cursor:pointer;border:1px solid var(--line);background:var(--bg);color:var(--fg-2);';
  }
  return btn;
}

function makeChip(ui, text) {
  const chip = ui.el('span', 'omni-chip', text);
  chip.style.cssText = 'display:inline-flex;align-items:center;padding:3px 8px;font-size:11.5px;color:var(--fg-2);background:var(--bg);border:1px solid var(--line);';
  return chip;
}

function makeField(ui, labelText, control) {
  const wrap = ui.el('label', 'omni-field');
  wrap.style.cssText = 'display:flex;flex-direction:column;gap:4px;min-width:130px;flex:1 1 150px;';
  const lbl = ui.el('span', 'omni-field-label', labelText);
  lbl.style.cssText = 'font-size:11px;color:var(--fg-3);';
  wrap.appendChild(lbl);
  wrap.appendChild(control);
  return wrap;
}

function makeSelect(ui, options) {
  const sel = ui.el('select', 'sl-select');
  sel.style.cssText = 'padding:5px 8px;font-size:12px;background:var(--bg);color:var(--fg);border:1px solid var(--line);';
  for (const item of options) {
    const opt = ui.el('option', '', item.label);
    opt.value = String(item.value);
    sel.appendChild(opt);
  }
  return sel;
}

function makeInput(ui, placeholder, type) {
  const inp = ui.el('input', 'tars-input');
  inp.type = type || 'text';
  inp.placeholder = placeholder || '';
  inp.style.cssText = 'padding:5px 8px;font-size:12px;background:var(--bg);color:var(--fg);border:1px solid var(--line);';
  return inp;
}

function makeCheck(ui, labelText) {
  const wrap = ui.el('label', 'omni-check');
  wrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--fg-2);cursor:pointer;user-select:none;';
  const box = ui.el('input', '');
  box.type = 'checkbox';
  const span = ui.el('span', '', labelText);
  wrap.appendChild(box);
  wrap.appendChild(span);
  return { wrap, box };
}

function makeDrawer(ui, titleText) {
  const det = ui.el('details', 'omni-drawer');
  det.style.cssText = 'background:var(--bg-2);border:1px solid var(--line);margin-top:10px;';
  const sum = ui.el('summary', 'omni-drawer-sum', titleText);
  sum.style.cssText = 'padding:10px 14px;font-size:12px;font-weight:500;color:var(--fg-2);cursor:pointer;user-select:none;letter-spacing:0.03em;';
  const body = ui.el('div', 'omni-drawer-body');
  body.style.cssText = 'display:flex;flex-direction:column;gap:12px;padding:12px 14px 14px 14px;border-top:1px solid var(--line);';
  det.appendChild(sum);
  det.appendChild(body);
  return { det, body };
}

function encodeWav16k(float32Samples, srcSampleRate) {
  const targetRate = 16000;
  const ratio = srcSampleRate / targetRate;
  const outLen = Math.max(1, Math.floor(float32Samples.length / ratio));
  const buffer = new ArrayBuffer(44 + outLen * 2);
  const view = new DataView(buffer);
  const writeStr = (offset, s) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + outLen * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, outLen * 2, true);
  for (let i = 0; i < outLen; i += 1) {
    const idx = Math.min(float32Samples.length - 1, Math.floor(i * ratio));
    const s = Math.max(-1, Math.min(1, float32Samples[idx]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export default {
  stage: 'now',
  render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'omni-page');
    root.style.cssText = 'padding:4px 4px 16px 4px;color:var(--fg);font-size:12.5px;max-width:1120px;';

    let lastSnap = null;
    let sse = null;
    let screenStream = null;
    let screenVideo = null;
    let screenCanvas = null;
    let micStream = null;
    let micCtx = null;
    let micProcessor = null;
    let micChunks = [];
    let captureTimer = null;
    let audioCtxOut = null;
    let nextPlayTime = 0;
    let activeSources = [];
    let liveStreamLine = null;
    let formHydrated = false;

    async function callWrite(action, url, body) {
      return postWithWriteGate(ctx, {
        pluginId: 'minicpm-omni',
        family: 'minicpm-omni',
        action,
        url,
        body,
      });
    }

    // ── 1. 顶部极简主控条（状态胶囊 + 2 个主操作） ─────────────────────────────
    const topBar = ui.el('div', 'omni-topbar');
    topBar.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 14px;background:var(--bg-2);border:1px solid var(--line);margin-bottom:10px;';

    const topLeft = ui.el('div', 'omni-top-left');
    topLeft.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
    const stateDot = ui.el('span', 'omni-dot', '');
    stateDot.style.cssText = 'width:8px;height:8px;display:inline-block;background:var(--fg-3);';
    const stateText = ui.el('span', 'omni-state-text', '引擎离线');
    stateText.style.cssText = 'font-size:13px;font-weight:600;color:var(--fg);margin-right:4px;';
    const chipGpu = makeChip(ui, 'GPU 1 · 检测中');
    const chipSlot = makeChip(ui, '实体 · -');
    const chipModel = makeChip(ui, 'Q3 · 4K');
    topLeft.appendChild(stateDot);
    topLeft.appendChild(stateText);
    topLeft.appendChild(chipGpu);
    topLeft.appendChild(chipSlot);
    topLeft.appendChild(chipModel);

    const topRight = ui.el('div', 'omni-top-right');
    topRight.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
    const btnPower = makeBtn(ui, '启动引擎', 'primary');
    const btnSession = makeBtn(ui, '开始陪伴', 'ghost');
    topRight.appendChild(btnPower);
    topRight.appendChild(btnSession);

    topBar.appendChild(topLeft);
    topBar.appendChild(topRight);
    root.appendChild(topBar);

    // ── 2. 纯净陪伴舞台 ────────────────────────────────────────────────────────
    const stage = ui.el('section', 'omni-stage');
    stage.style.cssText = 'display:flex;flex-direction:column;gap:10px;padding:14px;background:var(--bg-2);border:1px solid var(--line);';

    const stageHead = ui.el('div', 'omni-stage-head');
    stageHead.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;';
    const mediaGroup = ui.el('div', 'omni-media-group');
    mediaGroup.style.cssText = 'display:flex;align-items:center;gap:6px;';
    const btnScreen = makeBtn(ui, '屏幕', 'ghost');
    const btnMic = makeBtn(ui, '麦克风', 'ghost');
    const btnBreak = makeBtn(ui, '打断', 'danger');
    mediaGroup.appendChild(btnScreen);
    mediaGroup.appendChild(btnMic);
    mediaGroup.appendChild(btnBreak);

    const metricsBadge = ui.el('span', 'omni-metrics', '');
    metricsBadge.style.cssText = 'font-size:11.5px;color:var(--fg-3);font-family:var(--font-mono, monospace);';
    stageHead.appendChild(mediaGroup);
    stageHead.appendChild(metricsBadge);
    stage.appendChild(stageHead);

    const transcriptBox = ui.el('div', 'omni-transcript');
    transcriptBox.style.cssText = 'min-height:170px;max-height:300px;overflow-y:auto;padding:12px 14px;background:var(--bg);border:1px solid var(--line);display:flex;flex-direction:column;gap:8px;font-size:12.5px;';
    stage.appendChild(transcriptBox);

    const inputRow = ui.el('div', 'omni-input-row');
    inputRow.style.cssText = 'display:flex;gap:8px;align-items:center;';
    const inHubMsg = makeInput(ui, '对 Vivian 说一句话，或交由信息中枢处理…', 'text');
    inHubMsg.style.flex = '1 1 auto';
    const selSendMode = makeSelect(ui, [
      { value: 'hub', label: '发往信息中枢' },
      { value: 'front', label: '前台播报提醒' },
    ]);
    const btnSend = makeBtn(ui, '发送', 'primary');
    inputRow.appendChild(inHubMsg);
    inputRow.appendChild(selSendMode);
    inputRow.appendChild(btnSend);
    stage.appendChild(inputRow);

    const toastLine = ui.el('div', 'omni-toast', '');
    toastLine.style.cssText = 'font-size:11.5px;color:var(--fg-3);min-height:16px;';
    stage.appendChild(toastLine);
    root.appendChild(stage);

    // ── 3. 折叠抽屉 A：性能与模型调优（默认收起） ──────────────────────────────
    const perfDrawer = makeDrawer(ui, '性能与模型调优（量化 · 上下文 · Batch · Flash Attn · KV · MoE · 音色）');
    const perfRow1 = ui.el('div', 'omni-grid');
    perfRow1.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;';
    const selQuant = makeSelect(ui, [
      { value: 'q3_single_gpu', label: 'Q3 单卡极速 (14.4GB)' },
      { value: 'q4km_single_gpu', label: 'Q4_K_M 高精度 (19.7GB)' },
      { value: 'custom', label: '自定义权重' },
    ]);
    const selCtx = makeSelect(ui, [
      { value: '4096', label: '4096（推荐）' },
      { value: '8192', label: '8192' },
      { value: '16384', label: '16384' },
    ]);
    const selBatch = makeSelect(ui, [
      { value: '4096', label: '4096（最优）' },
      { value: '2048', label: '2048' },
    ]);
    const selUbatch = makeSelect(ui, [
      { value: '2048', label: '2048（最优）' },
      { value: '1024', label: '1024' },
      { value: '512', label: '512' },
    ]);
    const selFa = makeSelect(ui, [
      { value: 'on', label: 'on' },
      { value: 'auto', label: 'auto' },
      { value: 'off', label: 'off' },
    ]);
    perfRow1.appendChild(makeField(ui, '权重档位', selQuant));
    perfRow1.appendChild(makeField(ui, '上下文 (-c)', selCtx));
    perfRow1.appendChild(makeField(ui, 'Batch (-b)', selBatch));
    perfRow1.appendChild(makeField(ui, 'UBatch (-ub)', selUbatch));
    perfRow1.appendChild(makeField(ui, 'Flash Attn', selFa));
    perfDrawer.body.appendChild(perfRow1);

    const perfRow2 = ui.el('div', 'omni-grid');
    perfRow2.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;';
    const selCtk = makeSelect(ui, [
      { value: 'f16', label: 'f16' },
      { value: 'q8_0', label: 'q8_0' },
      { value: 'q4_0', label: 'q4_0' },
    ]);
    const selCtv = makeSelect(ui, [
      { value: 'f16', label: 'f16' },
      { value: 'q8_0', label: 'q8_0' },
      { value: 'q4_0', label: 'q4_0' },
    ]);
    const inNgl = makeInput(ui, '99', 'number');
    const inThreads = makeInput(ui, '8', 'number');
    const selFps = makeSelect(ui, [
      { value: '0.5', label: '0.5 fps' },
      { value: '1', label: '1.0 fps' },
      { value: '2', label: '2.0 fps' },
    ]);
    const selSlice = makeSelect(ui, [
      { value: '1', label: '1（极速）' },
      { value: '2', label: '2（高清）' },
    ]);
    perfRow2.appendChild(makeField(ui, 'KV K (-ctk)', selCtk));
    perfRow2.appendChild(makeField(ui, 'KV V (-ctv)', selCtv));
    perfRow2.appendChild(makeField(ui, 'GPU 层数', inNgl));
    perfRow2.appendChild(makeField(ui, 'CPU 线程', inThreads));
    perfRow2.appendChild(makeField(ui, '视觉帧率', selFps));
    perfRow2.appendChild(makeField(ui, '高清切片', selSlice));
    perfDrawer.body.appendChild(perfRow2);

    const perfRow3 = ui.el('div', 'omni-grid');
    perfRow3.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;';
    const inMoeKPre = makeInput(ui, '默认', 'number');
    const inMoeKDec = makeInput(ui, '默认', 'number');
    const inLes2 = makeInput(ui, 'auto', 'text');
    const selVoice = makeSelect(ui, [{ value: '', label: '默认音色' }]);
    perfRow3.appendChild(makeField(ui, 'MoE Prefill K', inMoeKPre));
    perfRow3.appendChild(makeField(ui, 'MoE Decode K', inMoeKDec));
    perfRow3.appendChild(makeField(ui, 'LES 2.0', inLes2));
    perfRow3.appendChild(makeField(ui, 'Vivian 音色 WAV', selVoice));
    perfDrawer.body.appendChild(perfRow3);

    const toggleRow = ui.el('div', 'omni-toggles');
    toggleRow.style.cssText = 'display:flex;gap:16px;flex-wrap:wrap;align-items:center;';
    const chkMoePred = makeCheck(ui, 'MoE Predictor');
    const chkTts = makeCheck(ui, '24kHz 语音直出');
    const chkFc = makeCheck(ui, '信息中枢工具 (FC)');
    const chkAutoMem = makeCheck(ui, '结束自动写记忆');
    const btnSavePerf = makeBtn(ui, '保存配置', 'primary');
    btnSavePerf.style.marginLeft = 'auto';
    toggleRow.appendChild(chkMoePred.wrap);
    toggleRow.appendChild(chkTts.wrap);
    toggleRow.appendChild(chkFc.wrap);
    toggleRow.appendChild(chkAutoMem.wrap);
    toggleRow.appendChild(btnSavePerf);
    perfDrawer.body.appendChild(toggleRow);
    root.appendChild(perfDrawer.det);

    // ── 4. 折叠抽屉 B：路径、信息中枢与日志（默认收起） ────────────────────────
    const sysDrawer = makeDrawer(ui, '引擎路径、信息中枢记录与运行日志');
    const pathRow = ui.el('div', 'omni-grid');
    pathRow.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;';
    const inServerBin = makeInput(ui, 'llama-omni-server.exe', 'text');
    const inModelDir = makeInput(ui, '模型目录', 'text');
    const inVoiceDir = makeInput(ui, '音色目录', 'text');
    const inGpuIdx = makeInput(ui, '1', 'number');
    inGpuIdx.style.width = '70px';
    const inPort = makeInput(ui, '19095', 'number');
    inPort.style.width = '90px';
    pathRow.appendChild(makeField(ui, '引擎程序', inServerBin));
    pathRow.appendChild(makeField(ui, '模型目录', inModelDir));
    pathRow.appendChild(makeField(ui, '音色目录', inVoiceDir));
    pathRow.appendChild(makeField(ui, 'GPU', inGpuIdx));
    pathRow.appendChild(makeField(ui, '端口', inPort));
    sysDrawer.body.appendChild(pathRow);

    const busList = ui.el('div', 'omni-bus-list');
    busList.style.cssText = 'display:flex;flex-direction:column;gap:4px;font-size:11.5px;color:var(--fg-3);';
    const logPre = ui.el('pre', 'omni-logs', '');
    logPre.style.cssText = 'margin:0;padding:8px 10px;max-height:140px;overflow:auto;background:var(--bg);border:1px solid var(--line);font-size:11px;color:var(--fg-3);white-space:pre-wrap;';
    sysDrawer.body.appendChild(busList);
    sysDrawer.body.appendChild(logPre);
    root.appendChild(sysDrawer.det);

    // ── Audio Playback ─────────────────────────────────────────────────────────
    function stopAudioPlayback() {
      for (const src of activeSources) {
        try { src.stop(); } catch (err) { void err; }
      }
      activeSources = [];
      if (audioCtxOut) nextPlayTime = audioCtxOut.currentTime;
    }

    async function playAudioDeltaBase64(b64) {
      if (!b64) return;
      try {
        if (!audioCtxOut) {
          const AC = window.AudioContext || window.webkitAudioContext;
          audioCtxOut = new AC();
        }
        if (audioCtxOut.state === 'suspended') await audioCtxOut.resume();
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        const audioBuf = await audioCtxOut.decodeAudioData(bytes.buffer.slice(0));
        const src = audioCtxOut.createBufferSource();
        src.buffer = audioBuf;
        src.connect(audioCtxOut.destination);
        const startAt = Math.max(audioCtxOut.currentTime, nextPlayTime);
        src.start(startAt);
        nextPlayTime = startAt + audioBuf.duration;
        activeSources.push(src);
        src.onended = () => {
          activeSources = activeSources.filter((s) => s !== src);
        };
      } catch (err) {
        void err;
      }
    }

    // ── Screen + Mic Capture Loop ──────────────────────────────────────────────
    function stopCaptureMedia() {
      if (captureTimer) {
        clearInterval(captureTimer);
        captureTimer = null;
      }
      if (screenStream) {
        for (const t of screenStream.getTracks()) t.stop();
        screenStream = null;
        btnScreen.textContent = '屏幕';
      }
      if (micProcessor) {
        try { micProcessor.disconnect(); } catch (err) { void err; }
        micProcessor = null;
      }
      if (micCtx) {
        void micCtx.close().catch((err) => { void err; });
        micCtx = null;
      }
      if (micStream) {
        for (const t of micStream.getTracks()) t.stop();
        micStream = null;
        btnMic.textContent = '麦克风';
      }
      micChunks = [];
    }

    function ensureCaptureLoop() {
      if (captureTimer) return;
      const fps = Number(selFps.value) || 1;
      const intervalMs = Math.max(250, Math.round(1000 / fps));
      captureTimer = setInterval(() => {
        if (document.hidden && !micStream && !screenStream) return;
        if (!lastSnap || !lastSnap.session || !lastSnap.session.active) return;
        let videoFrameBase64 = '';
        if (screenStream && screenVideo && screenVideo.videoWidth > 0) {
          if (!screenCanvas) screenCanvas = document.createElement('canvas');
          const scale = Math.min(1, 960 / screenVideo.videoWidth);
          screenCanvas.width = Math.max(1, Math.round(screenVideo.videoWidth * scale));
          screenCanvas.height = Math.max(1, Math.round(screenVideo.videoHeight * scale));
          const c2d = screenCanvas.getContext('2d');
          if (c2d) {
            c2d.drawImage(screenVideo, 0, 0, screenCanvas.width, screenCanvas.height);
            const dataUrl = screenCanvas.toDataURL('image/jpeg', 0.72);
            const comma = dataUrl.indexOf(',');
            videoFrameBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
          }
        }
        let audioBase64 = '';
        if (micChunks.length > 0 && micCtx) {
          const totalLen = micChunks.reduce((n, a) => n + a.length, 0);
          const merged = new Float32Array(totalLen);
          let off = 0;
          for (const chunk of micChunks) {
            merged.set(chunk, off);
            off += chunk.length;
          }
          micChunks = [];
          audioBase64 = encodeWav16k(merged, micCtx.sampleRate);
        }
        if (!videoFrameBase64 && !audioBase64) return;
        void callWrite('frame', '/api/minicpm-omni/frame', {
          audioBase64: audioBase64 || undefined,
          videoFrameBase64: videoFrameBase64 || undefined,
          sampleRate: 16000,
        }).catch((err) => {
          toastLine.textContent = '推帧失败: ' + String(err && err.message ? err.message : err);
        });
      }, intervalMs);
    }

    function appendTranscriptRow(role, text) {
      const row = ui.el('div', 'omni-turn');
      row.style.cssText = 'line-height:1.55;color:' + (role === 'hub' ? 'var(--led-hi)' : role === 'user' ? 'var(--ok)' : 'var(--fg)') + ';';
      const prefix = role === 'hub' ? '中枢 · ' : role === 'user' ? '你 · ' : 'Vivian · ';
      row.textContent = prefix + text;
      transcriptBox.appendChild(row);
      transcriptBox.scrollTop = transcriptBox.scrollHeight;
      return row;
    }

    function paint(snap) {
      lastSnap = snap;
      const srv = snap.server || {};
      const gpu = snap.gpu || {};
      const sess = snap.session || {};
      const hub = snap.hub || {};
      const cfg = snap.config || {};
      const perf = cfg.perf || {};

      const running = Boolean(srv.running || srv.healthy);
      const active = Boolean(sess.active);

      const phaseLabel = {
        offline: '引擎离线',
        starting: '启动中…',
        ready: '引擎就绪',
        listening: '全双工监听中',
        speaking: 'Vivian 播报中',
        hub_busy: '信息中枢处理中',
      };
      stateText.textContent = phaseLabel[sess.phase] || (srv.healthy ? '引擎就绪' : '引擎离线');
      stateDot.style.background = active ? 'var(--ok)' : srv.healthy ? 'var(--led)' : srv.running ? 'var(--warn)' : 'var(--fg-3)';

      btnPower.textContent = running ? '释放显存' : '启动引擎';
      btnSession.textContent = active ? '结束并记入' : '开始陪伴';
      btnSession.disabled = !srv.healthy && !active;
      btnBreak.disabled = !active;

      const targetGpu = (Array.isArray(gpu.list) ? gpu.list : []).find((g) => g.index === gpu.selectedIndex);
      if (targetGpu) {
        const freeGb = (targetGpu.freeMiB / 1024).toFixed(1);
        chipGpu.textContent = 'GPU ' + targetGpu.index + ' · 空余 ' + freeGb + 'G';
        chipGpu.style.borderColor = gpu.guardOk ? 'var(--line)' : 'var(--warn)';
        chipGpu.style.color = gpu.guardOk ? 'var(--fg-2)' : 'var(--warn)';
      } else {
        chipGpu.textContent = 'GPU ' + (cfg.gpuIndex ?? 1);
      }

      chipSlot.textContent = '中枢 · ' + (hub.activeSlotId || 'default');
      chipModel.textContent = (perf.quantPreset === 'q4km_single_gpu' ? 'Q4_K_M' : perf.quantPreset === 'custom' ? '自定义' : 'Q3')
        + ' · ' + Math.round((perf.ctxSize || 4096) / 1024) + 'K'
        + (snap.modelExists ? '' : ' · 缺权重');

      const m = sess.metrics;
      metricsBadge.textContent = m
        ? 'LLM ' + Math.round(m.costLlmMs) + 'ms · TTS ' + Math.round(m.costTtsMs) + 'ms · KV ' + m.kvCacheLength
        : '';

      // Voices dropdown
      const voices = Array.isArray(snap.availableVoices) ? snap.availableVoices : [];
      while (selVoice.firstChild) selVoice.removeChild(selVoice.firstChild);
      const optNone = ui.el('option', '', '默认音色');
      optNone.value = '';
      selVoice.appendChild(optNone);
      for (const v of voices) {
        const full = cfg.voiceRefDir ? cfg.voiceRefDir.replace(/[\\/]+$/, '') + '\\' + v : v;
        const opt = ui.el('option', '', v);
        opt.value = full;
        selVoice.appendChild(opt);
      }
      if (cfg.voiceRefPath) {
        const exists = Array.from(selVoice.options).some((o) => o.value === cfg.voiceRefPath);
        if (!exists) {
          const curOpt = ui.el('option', '', cfg.voiceRefPath);
          curOpt.value = cfg.voiceRefPath;
          selVoice.appendChild(curOpt);
        }
        selVoice.value = cfg.voiceRefPath;
      }

      if (!formHydrated) {
        formHydrated = true;
        selQuant.value = perf.quantPreset || 'q3_single_gpu';
        selCtx.value = String(perf.ctxSize || 4096);
        selBatch.value = String(perf.batchSize || 4096);
        selUbatch.value = String(perf.ubatchSize || 2048);
        selFa.value = perf.flashAttn || 'on';
        selCtk.value = perf.cacheTypeK || 'f16';
        selCtv.value = perf.cacheTypeV || 'f16';
        inNgl.value = String(perf.gpuLayers ?? 99);
        inThreads.value = String(perf.threads ?? 8);
        selFps.value = String(perf.visionFps ?? 1);
        selSlice.value = String(perf.maxSliceNums ?? 1);
        inMoeKPre.value = perf.moeKPrefill ? String(perf.moeKPrefill) : '';
        inMoeKDec.value = perf.moeKDecode ? String(perf.moeKDecode) : '';
        inLes2.value = perf.les2Profile || 'auto';
        chkMoePred.box.checked = Boolean(perf.moePredictor);
        chkTts.box.checked = perf.useTts !== false;
        chkFc.box.checked = perf.fcDuplex !== false;
        chkAutoMem.box.checked = cfg.autoWriteMemory !== false;
        inServerBin.value = cfg.serverBin || '';
        inModelDir.value = cfg.modelDir || '';
        inVoiceDir.value = cfg.voiceRefDir || '';
        inGpuIdx.value = String(cfg.gpuIndex ?? 1);
        inPort.value = String(cfg.port ?? 19095);
      }

      if (transcriptBox.childNodes.length === 0) {
        const recent = Array.isArray(sess.recentTurns) ? sess.recentTurns : [];
        if (recent.length === 0) {
          const hint = ui.el('div', 'omni-empty', '平时不占显存。点击右上「启动引擎 → 开始陪伴」即可开启本地全双工，结束自动回写记忆。');
          hint.style.cssText = 'color:var(--fg-3);font-size:12px;';
          transcriptBox.appendChild(hint);
        } else {
          for (const t of recent) appendTranscriptRow(t.role, t.text);
        }
      }

      while (busList.firstChild) busList.removeChild(busList.firstChild);
      const busEvents = Array.isArray(hub.agentBusEvents) ? hub.agentBusEvents : [];
      if (busEvents.length === 0) {
        busList.appendChild(ui.el('div', '', '信息中枢暂无转发记录'));
      } else {
        for (const ev of busEvents.slice().reverse()) {
          busList.appendChild(ui.el('div', '', '[' + ev.topic + '] ' + ev.summary));
        }
      }

      const logs = Array.isArray(srv.recentLogs) ? srv.recentLogs : [];
      logPre.textContent = (srv.lastError ? '[ERR] ' + srv.lastError + '\n' : '') + (logs.length ? logs.join('\n') : '(无日志)');
    }

    async function refresh() {
      try {
        const res = await ctx.api.get('/api/minicpm-omni/status');
        if (res && res.ok) paint(res);
      } catch (err) {
        toastLine.textContent = '刷新失败: ' + String(err && err.message ? err.message : err);
      }
    }

    function connectSse() {
      if (sse) return;
      try {
        sse = new EventSource('/api/minicpm-omni/events');
        sse.addEventListener('phase', () => { void refresh(); });
        sse.addEventListener('text_delta', (e) => {
          try {
            const d = JSON.parse(e.data);
            if (!liveStreamLine) liveStreamLine = appendTranscriptRow('assistant', '');
            liveStreamLine.textContent += String(d.text || '');
            transcriptBox.scrollTop = transcriptBox.scrollHeight;
          } catch (err) { void err; }
        });
        sse.addEventListener('audio_delta', (e) => {
          try {
            const d = JSON.parse(e.data);
            if (d && d.audio) void playAudioDeltaBase64(d.audio);
          } catch (err) { void err; }
        });
        sse.addEventListener('response_done', () => { liveStreamLine = null; });
        sse.addEventListener('barge_in', () => {
          stopAudioPlayback();
          liveStreamLine = null;
        });
        sse.addEventListener('metrics', (e) => {
          try {
            const m = JSON.parse(e.data);
            metricsBadge.textContent = 'LLM ' + Math.round(m.costLlmMs) + 'ms · TTS ' + Math.round(m.costTtsMs) + 'ms · KV ' + m.kvCacheLength;
          } catch (err) { void err; }
        });
        sse.addEventListener('agentbus', () => { void refresh(); });
      } catch (err) { void err; }
    }

    // ── Event Handlers ─────────────────────────────────────────────────────────
    btnPower.addEventListener('click', () => {
      const running = Boolean(lastSnap && lastSnap.server && (lastSnap.server.running || lastSnap.server.healthy));
      if (running) {
        stopCaptureMedia();
        stopAudioPlayback();
        toastLine.textContent = '正在停止引擎并释放显存…';
        void callWrite('server', '/api/minicpm-omni/server', { action: 'stop' }).then(() => {
          toastLine.textContent = '已释放显存';
          return refresh();
        }).catch((err) => {
          toastLine.textContent = '停止失败: ' + String(err && err.message ? err.message : err);
        });
        return;
      }
      toastLine.textContent = '正在检查 GPU 显存并启动引擎…';
      void callWrite('server', '/api/minicpm-omni/server', { action: 'start' }).then((r) => {
        const d = r && r.data ? r.data : r;
        toastLine.textContent = d && d.ok ? '引擎已启动' : '启动被拦截: ' + (d && d.error ? d.error : '未知错误');
        return refresh();
      }).catch((err) => {
        toastLine.textContent = '启动失败: ' + String(err && err.message ? err.message : err);
      });
    });

    btnSession.addEventListener('click', () => {
      const active = Boolean(lastSnap && lastSnap.session && lastSnap.session.active);
      if (active) {
        stopCaptureMedia();
        stopAudioPlayback();
        toastLine.textContent = '正在结束并回写记忆…';
        void callWrite('session', '/api/minicpm-omni/session', { action: 'stop' }).then((r) => {
          const d = r && r.data ? r.data : r;
          toastLine.textContent = d && d.memoryWritten ? '已结束，记忆已同步到信息中枢' : '会话已结束';
          return refresh();
        }).catch((err) => {
          toastLine.textContent = '结束失败: ' + String(err && err.message ? err.message : err);
        });
        return;
      }
      toastLine.textContent = '正在加载 Vivian 人设、记忆与音色…';
      void callWrite('session', '/api/minicpm-omni/session', { action: 'start' }).then((r) => {
        const d = r && r.data ? r.data : r;
        toastLine.textContent = d && d.ok ? '全双工陪伴已就绪' : '建立会话失败: ' + (d && d.error ? d.error : '未知错误');
        if (d && d.ok) {
          while (transcriptBox.firstChild) transcriptBox.removeChild(transcriptBox.firstChild);
          liveStreamLine = null;
        }
        return refresh();
      }).catch((err) => {
        toastLine.textContent = '建立会话失败: ' + String(err && err.message ? err.message : err);
      });
    });

    btnBreak.addEventListener('click', () => {
      stopAudioPlayback();
      void callWrite('session', '/api/minicpm-omni/session', { action: 'break' }).then(() => {
        toastLine.textContent = '已打断当前播报';
      }).catch((err) => {
        toastLine.textContent = '打断失败: ' + String(err && err.message ? err.message : err);
      });
    });

    btnScreen.addEventListener('click', () => {
      if (screenStream) {
        for (const t of screenStream.getTracks()) t.stop();
        screenStream = null;
        btnScreen.textContent = '屏幕';
        return;
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
        toastLine.textContent = '当前环境不支持屏幕共享';
        return;
      }
      void navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 2 }, audio: false }).then((stream) => {
        screenStream = stream;
        screenVideo = document.createElement('video');
        screenVideo.srcObject = stream;
        screenVideo.muted = true;
        void screenVideo.play();
        btnScreen.textContent = '停止屏幕';
        ensureCaptureLoop();
      }).catch((err) => {
        toastLine.textContent = '屏幕共享已取消: ' + String(err && err.message ? err.message : err);
      });
    });

    btnMic.addEventListener('click', () => {
      if (micStream) {
        for (const t of micStream.getTracks()) t.stop();
        micStream = null;
        if (micProcessor) {
          try { micProcessor.disconnect(); } catch (err) { void err; }
          micProcessor = null;
        }
        if (micCtx) {
          void micCtx.close().catch((err) => { void err; });
          micCtx = null;
        }
        micChunks = [];
        btnMic.textContent = '麦克风';
        return;
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        toastLine.textContent = '当前环境不支持麦克风采集';
        return;
      }
      void navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
        micStream = stream;
        const AC = window.AudioContext || window.webkitAudioContext;
        micCtx = new AC();
        const src = micCtx.createMediaStreamSource(stream);
        micProcessor = micCtx.createScriptProcessor(4096, 1, 1);
        micProcessor.onaudioprocess = (ev) => {
          micChunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
        };
        src.connect(micProcessor);
        micProcessor.connect(micCtx.destination);
        btnMic.textContent = '闭麦';
        ensureCaptureLoop();
      }).catch((err) => {
        toastLine.textContent = '麦克风授权失败: ' + String(err && err.message ? err.message : err);
      });
    });

    function handleSend() {
      const txt = inHubMsg.value.trim();
      if (!txt) return;
      inHubMsg.value = '';
      const forwardToHub = selSendMode.value === 'hub';
      void callWrite('notify', '/api/minicpm-omni/notify', { summary: txt, forwardToHub }).then(() => {
        appendTranscriptRow(forwardToHub ? 'user' : 'hub', txt);
        return refresh();
      }).catch((err) => {
        toastLine.textContent = '发送失败: ' + String(err && err.message ? err.message : err);
      });
    }

    btnSend.addEventListener('click', handleSend);
    inHubMsg.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
    });

    btnSavePerf.addEventListener('click', () => {
      const payload = {
        serverBin: inServerBin.value.trim(),
        modelDir: inModelDir.value.trim(),
        voiceRefDir: inVoiceDir.value.trim(),
        voiceRefPath: selVoice.value,
        gpuIndex: Number(inGpuIdx.value),
        port: Number(inPort.value),
        autoWriteMemory: chkAutoMem.box.checked,
        perf: {
          quantPreset: selQuant.value,
          ctxSize: Number(selCtx.value),
          batchSize: Number(selBatch.value),
          ubatchSize: Number(selUbatch.value),
          flashAttn: selFa.value,
          cacheTypeK: selCtk.value,
          cacheTypeV: selCtv.value,
          gpuLayers: Number(inNgl.value),
          threads: Number(inThreads.value),
          visionFps: Number(selFps.value),
          maxSliceNums: Number(selSlice.value),
          moeKPrefill: inMoeKPre.value.trim() ? Number(inMoeKPre.value) : null,
          moeKDecode: inMoeKDec.value.trim() ? Number(inMoeKDec.value) : null,
          les2Profile: inLes2.value.trim() || 'auto',
          moePredictor: chkMoePred.box.checked,
          useTts: chkTts.box.checked,
          fcDuplex: chkFc.box.checked,
        },
      };
      void callWrite('config', '/api/minicpm-omni/config', payload).then(() => {
        toastLine.textContent = '配置已保存（重启引擎生效）';
        formHydrated = false;
        return refresh();
      }).catch((err) => {
        toastLine.textContent = '保存失败: ' + String(err && err.message ? err.message : err);
      });
    });

    connectSse();
    void refresh();

    const cleanup = () => {
      stopCaptureMedia();
      stopAudioPlayback();
      if (sse) {
        sse.close();
        sse = null;
      }
    };
    if (typeof ctx.onCleanup === 'function') {
      ctx.onCleanup(cleanup);
    } else if (typeof ctx.onDestroy === 'function') {
      ctx.onDestroy(cleanup);
    }
    return root;
  },
};
