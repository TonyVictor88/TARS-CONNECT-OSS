// SPDX-License-Identifier: MIT
// Magpie gateway plugin UI: endpoint config, local service control, rate limiting,
// model picker, 1-click Web UI link, and upstream system-prompt purity probe.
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
  const hd = el('div', 'block-head');
  hd.appendChild(el('span', 'block-title', title));
  const actions = el('div', 'block-actions');
  const metaEl = el('span', 'setting-hint', meta || '');
  actions.appendChild(metaEl);
  hd.appendChild(actions);
  const bd = el('div', 'block-body');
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

function makeNumField(labelText, value, min, max) {
  const wrap = el('label', '');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '4px';
  wrap.style.flex = '1 1 140px';
  const lbl = el('span', 'setting-hint', labelText);
  const inp = el('input', 'tars-input');
  inp.type = 'number';
  inp.min = String(min);
  inp.max = String(max);
  inp.value = String(value);
  wrap.appendChild(lbl);
  wrap.appendChild(inp);
  return { wrap, inp };
}

function buildMagpiePage(ctx) {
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
  modelInput.placeholder = '默认模型 ID（如 provider/model）';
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
  const restartBtn = makeBtn('重启本机网关', '', () => { void doService('restart', restartBtn); });
  const activateBrainBtn = makeBtn('设为当前 TARS 大脑', '', () => { void activateAsBrain(); });
  const openUiLink = el('a', 'tool-btn', '打开 Magpie 界面');
  openUiLink.target = '_blank';
  openUiLink.rel = 'noopener noreferrer';
  openUiLink.href = 'http://127.0.0.1:3425';

  btnRow.appendChild(saveBtn);
  btnRow.appendChild(refreshBtn);
  btnRow.appendChild(startBtn);
  btnRow.appendChild(stopBtn);
  btnRow.appendChild(restartBtn);
  btnRow.appendChild(openUiLink);
  btnRow.appendChild(activateBrainBtn);

  const note = el('div', 'setting-hint', '');
  note.style.marginTop = '8px';

  cfgBlk.body.appendChild(statusLine);
  cfgBlk.body.appendChild(row1);
  cfgBlk.body.appendChild(btnRow);
  cfgBlk.body.appendChild(note);

  const rlBlk = makeBlock('反代频率限制', '控制并发、间隔与配额');
  const rlStatsLine = el('div', 'setting-hint', '当前用法：并发 0 · 近 1 分钟 0 次 · 今日 0 次');
  rlStatsLine.style.marginBottom = '10px';

  const rlRow = el('div', '');
  rlRow.style.display = 'flex';
  rlRow.style.flexWrap = 'wrap';
  rlRow.style.gap = '10px';

  const fConc = makeNumField('最大并发（1-8）', 1, 1, 8);
  const fInterval = makeNumField('最小间隔 ms', 1500, 0, 60000);
  const fPerMin = makeNumField('每分钟上限', 12, 1, 300);
  const fPerDay = makeNumField('每日上限', 200, 1, 50000);
  rlRow.appendChild(fConc.wrap);
  rlRow.appendChild(fInterval.wrap);
  rlRow.appendChild(fPerMin.wrap);
  rlRow.appendChild(fPerDay.wrap);

  const rlHint = el('div', 'setting-hint', '受控代理入口：/api/magpie/v1/chat/completions（超限返回 HTTP 429）。改完点上方「保存配置」生效。');
  rlHint.style.marginTop = '8px';

  rlBlk.body.appendChild(rlStatsLine);
  rlBlk.body.appendChild(rlRow);
  rlBlk.body.appendChild(rlHint);

  const probeBlk = makeBlock('系统提示词纯净度探针', '检测上游是否注入隐藏提示词或内置工具');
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
  wrap.appendChild(rlBlk.root);
  wrap.appendChild(probeBlk.root);
  wrap.appendChild(modelsBlk.root);

  function renderModels(list) {
    modelsHost.replaceChildren();
    if (!Array.isArray(list) || list.length === 0) {
      modelsHost.appendChild(el('span', 'setting-hint', '暂未发现模型（请先点「打开 Magpie 界面」完成登录并添加渠道）。'));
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
      const rl = cfg.rateLimit || {};
      const st = d.rateLimitStats || {};
      epInput.value = cfg.endpoint || 'http://127.0.0.1:3425';
      modelInput.value = cfg.defaultModel || '';
      keyInput.placeholder = cfg.hasApiKey ? '已保存 API Key（留空保持不变）' : '可选：API Key';
      if (rl.maxConcurrent != null) fConc.inp.value = String(rl.maxConcurrent);
      if (rl.minIntervalMs != null) fInterval.inp.value = String(rl.minIntervalMs);
      if (rl.maxPerMinute != null) fPerMin.inp.value = String(rl.maxPerMinute);
      if (rl.maxPerDay != null) fPerDay.inp.value = String(rl.maxPerDay);
      rlStatsLine.textContent = '当前用法：并发 ' + (st.inFlight || 0) + ' · 近 1 分钟 ' + (st.usedLastMinute || 0) + '/' + (rl.maxPerMinute || 12) + ' · 今日 ' + (st.usedToday || 0) + '/' + (rl.maxPerDay || 200);
      const online = Boolean(svc.reachable);
      openUiLink.href = svc.webUrl || cfg.endpoint || 'http://127.0.0.1:3425';
      cfgBlk.meta.textContent = online ? '在线 · ' + (d.models ? d.models.length : 0) + ' 模型' : (svc.owned ? '运行中（待登录/鉴权）' : '离线');
      statusLine.textContent = online
        ? 'Magpie 网关在线：' + cfg.endpoint + (svc.owned ? '（本机托管 PID ' + svc.pid + '）' : '（外部运行）')
        : (svc.owned
            ? 'Magpie 进程运行中（PID ' + svc.pid + '），接口暂未返回模型（' + (svc.error || 'auth/timeout') + '），请先点「打开 Magpie 界面」登录并添加渠道。'
            : 'Magpie 网关未运行 · 本机二进制：' + (cfg.binaryFound ? '已就绪' : '未检测到'));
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
        rateLimit: {
          maxConcurrent: Number(fConc.inp.value) || 1,
          minIntervalMs: Number(fInterval.inp.value) || 0,
          maxPerMinute: Number(fPerMin.inp.value) || 12,
          maxPerDay: Number(fPerDay.inp.value) || 200,
        },
      },
      buttonEl: saveBtn,
      lockKey: 'magpie-config',
      busyText: '保存中…',
    });
    if (res.ok) {
      keyInput.value = '';
      note.textContent = res.data && res.data.persisted === false
        ? '配置已临时生效，但落盘失败。'
        : 'Magpie 与限流配置已保存。';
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
      ? '【干净透传】未检测到上游隐藏提示词或额外工具泄漏'
      : '【检测到污染/异常】命中特征：' + ((d.matchedLeaks && d.matchedLeaks.length) ? d.matchedLeaks.join(', ') : '未按探针指令应答');
    probeOut.textContent = verdict + '\n模型：' + (d.model || targetModel) + ' · 耗时：' + (d.ms || 0) + ' ms\n\n回复正文：\n' + (d.reply || '（空）');
  }

  return { wrap, refresh };
}

export default {
  stage: 'P1',
  async render(ctx) {
    const { wrap, refresh } = buildMagpiePage(ctx);
    await refresh();
    return wrap;
  },
};
