// SPDX-License-Identifier: MIT
// Magpie gateway plugin UI: endpoint config, local service control, model picker,
// and 1-click upstream system-prompt purity probe.
// Strictly uses TARS tokens (zero bare hex, zero numeric rgba, zero innerHTML, zero empty catch).

import { postWithWriteGate } from '../_shared/write-client.js';

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function makeBlock(title, meta) {
  const blk = el('section', 'block');
  const hd = el('div', 'block-hd');
  hd.appendChild(el('span', 'block-title', title));
  const metaEl = el('span', 'block-meta', meta || '');
  hd.appendChild(metaEl);
  const bd = el('div', 'block-bd');
  blk.appendChild(hd);
  blk.appendChild(bd);
  return { root: blk, body: bd, meta: metaEl };
}

function makeBtn(label, extraClass, onClick) {
  const b = el('button', 'tool-btn' + (extraClass ? ' ' + extraClass : ''), label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

export function render(root, ctx) {
  root.replaceChildren();
  const wrap = el('div', 'blocks');

  const cfgBlk = makeBlock('Magpie 聚合网关', '连接与服务状态');
  const statusLine = el('div', 'setting-hint', '正在探测本地 Magpie 网关…');
  statusLine.style.marginBottom = '10px';

  const row1 = el('div', '');
  row1.style.display = 'flex';
  row1.style.flexWrap = 'wrap';
  row1.style.gap = '8px';
  row1.style.alignItems = 'center';

  const epInput = el('input', 'tars-input');
  epInput.type = 'text';
  epInput.placeholder = '网关地址（默认 http://127.0.0.1:3425）';
  epInput.style.flex = '2 1 240px';

  const keyInput = el('input', 'tars-input');
  keyInput.type = 'password';
  keyInput.placeholder = '可选：API Key（留空保持原值）';
  keyInput.style.flex = '1 1 180px';

  const modelInput = el('input', 'tars-input');
  modelInput.type = 'text';
  modelInput.placeholder = '默认模型 ID（如 workbuddy/deepseek-v4）';
  modelInput.style.flex = '1 1 220px';

  row1.appendChild(epInput);
  row1.appendChild(keyInput);
  row1.appendChild(modelInput);

  const btnRow = el('div', '');
  btnRow.style.display = 'flex';
  btnRow.style.flexWrap = 'wrap';
  btnRow.style.gap = '8px';
  btnRow.style.marginTop = '10px';

  const saveBtn = makeBtn('保存配置', 'is-active', () => { void doSave(); });
  const refreshBtn = makeBtn('刷新状态与模型', '', () => { void refresh(); });
  const startBtn = makeBtn('启动本机网关', '', () => { void doService('start', startBtn); });
  const stopBtn = makeBtn('停止本机网关', '', () => { void doService('stop', stopBtn); });
  const activateBrainBtn = makeBtn('设为当前 TARS 大脑', '', () => { void activateAsBrain(); });
  const openUiLink = el('a', 'tool-btn', '打开 Magpie 界面');
  openUiLink.target = '_blank';
  openUiLink.rel = 'noopener noreferrer';
  openUiLink.href = 'http://127.0.0.1:3425';

  btnRow.appendChild(saveBtn);
  btnRow.appendChild(refreshBtn);
  btnRow.appendChild(startBtn);
  btnRow.appendChild(stopBtn);
  btnRow.appendChild(openUiLink);
  btnRow.appendChild(activateBrainBtn);

  const note = el('div', 'setting-hint', '');
  note.style.marginTop = '8px';

  cfgBlk.body.appendChild(statusLine);
  cfgBlk.body.appendChild(row1);
  cfgBlk.body.appendChild(btnRow);
  cfgBlk.body.appendChild(note);

  const probeBlk = makeBlock('系统提示词纯净度探针', '检测上游是否注入 WorkBuddy / 豆包隐藏提示词');
  const probeRow = el('div', '');
  probeRow.style.display = 'flex';
  probeRow.style.flexWrap = 'wrap';
  probeRow.style.gap = '8px';
  probeRow.style.alignItems = 'center';

  const probeModelInput = el('input', 'tars-input');
  probeModelInput.type = 'text';
  probeModelInput.placeholder = '输入要测试的模型 ID（留空用上方默认模型）';
  probeModelInput.style.flex = '1 1 260px';

  const probeBtn = makeBtn('运行纯净度探针', 'is-active', () => { void runProbe(); });
  probeRow.appendChild(probeModelInput);
  probeRow.appendChild(probeBtn);

  const probeOut = el('pre', 'setting-hint', '点击「运行纯净度探针」后，这里会显示上游模型真实回复与纯净度判定。');
  probeOut.style.marginTop = '10px';
  probeOut.style.whiteSpace = 'pre-wrap';
  probeOut.style.wordBreak = 'break-word';
  probeOut.style.padding = '8px';
  probeOut.style.border = '1px solid var(--line)';
  probeOut.style.background = 'var(--bg-2)';

  probeBlk.body.appendChild(probeRow);
  probeBlk.body.appendChild(probeOut);

  const modelsBlk = makeBlock('已发现模型', '点选即可填入默认模型');
  const modelsHost = el('div', '');
  modelsHost.style.display = 'flex';
  modelsHost.style.flexWrap = 'wrap';
  modelsHost.style.gap = '6px';
  modelsBlk.body.appendChild(modelsHost);

  wrap.appendChild(cfgBlk.root);
  wrap.appendChild(probeBlk.root);
  wrap.appendChild(modelsBlk.root);
  root.appendChild(wrap);

  function renderModels(list) {
    modelsHost.replaceChildren();
    if (!Array.isArray(list) || list.length === 0) {
      modelsHost.appendChild(el('span', 'setting-hint', '暂未发现模型（请先启动 Magpie 网关并在其中添加 WorkBuddy / 订阅渠道）。'));
      return;
    }
    list.forEach((m) => {
      const chip = makeBtn(m, modelInput.value.trim() === m ? 'is-active' : '', () => {
        modelInput.value = m;
        probeModelInput.value = m;
        renderModels(list);
      });
      modelsHost.appendChild(chip);
    });
  }

  async function refresh() {
    try {
      const d = await ctx.api.get('/api/magpie/status');
      const cfg = (d && d.config) || {};
      const svc = (d && d.service) || {};
      epInput.value = cfg.endpoint || 'http://127.0.0.1:3425';
      modelInput.value = cfg.defaultModel || '';
      keyInput.placeholder = cfg.hasApiKey ? '已保存 API Key（留空保持不变）' : '可选：API Key';
      const online = Boolean(svc.reachable);
      openUiLink.href = svc.webUrl || cfg.endpoint || 'http://127.0.0.1:3425';
      cfgBlk.meta.textContent = online ? '在线 · ' + (d.models ? d.models.length : 0) + ' 模型' : '离线';
      statusLine.textContent = online
        ? 'Magpie 网关在线：' + cfg.endpoint + (svc.owned ? '（本机托管 PID ' + svc.pid + '）' : '（外部运行）')
        : 'Magpie 网关未响应（' + (svc.error || 'offline') + '）· 本机二进制：' + (cfg.binaryFound ? '已就绪' : '未检测到');
      renderModels(d.models || []);
    } catch (err) {
      statusLine.textContent = '读取 Magpie 状态失败：' + (err && err.message ? err.message : String(err));
    }
  }

  async function doSave() {
    const res = await postWithWriteGate(ctx, {
      pluginId: 'magpie',
      family: 'magpie',
      action: 'config',
      url: '/api/magpie/config',
      body: {
        endpoint: epInput.value.trim(),
        apiKey: keyInput.value.trim() ? keyInput.value.trim() : '__KEEP__',
        defaultModel: modelInput.value.trim(),
      },
      buttonEl: saveBtn,
      lockKey: 'magpie-config',
      busyText: '保存中…',
    });
    if (res.ok) {
      keyInput.value = '';
      note.textContent = res.data && res.data.persisted === false
        ? '配置已临时生效，但落盘失败。'
        : 'Magpie 配置已保存。';
      await refresh();
    } else {
      note.textContent = '保存失败：' + (res.error || 'unknown');
    }
  }

  async function doService(action, btnEl) {
    const res = await postWithWriteGate(ctx, {
      pluginId: 'magpie',
      family: 'magpie',
      action: 'service',
      url: '/api/magpie/service',
      body: { action },
      buttonEl: btnEl,
      lockKey: 'magpie-service',
      busyText: action === 'start' ? '启动中…' : '停止中…',
    });
    if (res.ok) {
      note.textContent = action === 'start' ? '已请求启动本机 Magpie 网关。' : '已停止本机托管的 Magpie 网关。';
      setTimeout(() => { void refresh(); }, 1000);
    } else {
      const detail = res.data && res.data.detail ? '（' + res.data.detail + '）' : '';
      note.textContent = '操作失败：' + (res.error || 'unknown') + detail;
    }
  }

  async function activateAsBrain() {
    const model = modelInput.value.trim();
    const res = await postWithWriteGate(ctx, {
      pluginId: 'settings',
      family: 'settings',
      action: 'active',
      url: '/api/brains/active',
      body: { brainId: 'magpie-gateway', ...(model ? { model } : {}) },
      buttonEl: activateBrainBtn,
      lockKey: 'magpie-activate-brain',
      busyText: '切换中…',
    });
    if (res.ok) {
      note.textContent = '已将当前 TARS 大脑切换为 Magpie 聚合网关' + (model ? '（' + model + '）' : '') + '。';
    } else {
      note.textContent = '切换大脑失败：' + (res.error || 'unknown');
    }
  }

  async function runProbe() {
    const targetModel = probeModelInput.value.trim() || modelInput.value.trim();
    if (!targetModel) {
      probeOut.textContent = '请先填写或点选一个模型 ID。';
      return;
    }
    probeOut.textContent = '正在向 ' + targetModel + ' 发送系统提示词纯净度探针…';
    const res = await postWithWriteGate(ctx, {
      pluginId: 'magpie',
      family: 'magpie',
      action: 'probe',
      url: '/api/magpie/probe',
      body: { model: targetModel },
      buttonEl: probeBtn,
      lockKey: 'magpie-probe',
      busyText: '探测中…',
      timeoutMs: 30_000,
    });
    if (!res.ok) {
      probeOut.textContent = '探针失败：' + (res.error || 'unknown');
      return;
    }
    const d = res.data || {};
    const verdict = d.clean
      ? '【干净透传】未检测到 WorkBuddy / 豆包等上游隐藏提示词泄漏'
      : '【检测到污染/异常】命中特征：' + ((d.matchedLeaks && d.matchedLeaks.length) ? d.matchedLeaks.join(', ') : '未按探针指令应答');
    probeOut.textContent = verdict + '\n模型：' + (d.model || targetModel) + ' · 耗时：' + (d.ms || 0) + ' ms\n\n回复正文：\n' + (d.reply || '（空）');
  }

  void refresh();
}
