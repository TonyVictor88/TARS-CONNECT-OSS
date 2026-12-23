'use strict';

// SPDX-License-Identifier: MIT
// Dark OLED 4-step interactive onboarding wizard:
// 1) Hardware/CLI probe  2) Lite API config  3) .tars-save slot init  4) One-click plugin checkboxes.
// Zero innerHTML, zero bare hex, zero empty catch blocks.

import { postWithWriteGate } from '../_shared/write-client.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return res.json();
}

function buildWizard(ctx, host) {
  const wrap = el('div', 'onboarding-panel');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '12px';

  // Step 1: Probe
  const s1 = el('div', 'card');
  s1.appendChild(el('div', 'card-title', '1. 环境与 CLI 自动体检'));
  const probeBody = el('div', 'muted', '体检中…');
  const reprobeBtn = el('button', 'btn-mini', '重新体检');
  reprobeBtn.style.marginTop = '8px';
  s1.appendChild(probeBody);
  s1.appendChild(reprobeBtn);

  // Step 2: Lite API config
  const s2 = el('div', 'card');
  s2.appendChild(el('div', 'card-title', '2. 推荐运行风味与 Lite 直连配置'));
  const flavorBody = el('div', 'muted', '等待体检结果…');
  const cfgRow = el('div', '');
  cfgRow.style.display = 'flex';
  cfgRow.style.flexWrap = 'wrap';
  cfgRow.style.gap = '8px';
  cfgRow.style.marginTop = '8px';
  const baseUrlInput = el('input', 'tars-input');
  baseUrlInput.placeholder = 'OpenAI 兼容 baseUrl (如 http://127.0.0.1:8080/v1)';
  baseUrlInput.style.minWidth = '260px';
  const modelInput = el('input', 'tars-input');
  modelInput.placeholder = '模型名 (如 gpt-4o-mini)';
  const apiKeyInput = el('input', 'tars-input');
  apiKeyInput.type = 'password';
  apiKeyInput.placeholder = 'API Key（本地模型可留空）';
  const saveCfgBtn = el('button', 'btn-mini', '保存 Lite 配置');
  const cfgNote = el('span', 'muted', '');
  cfgRow.appendChild(baseUrlInput);
  cfgRow.appendChild(modelInput);
  cfgRow.appendChild(apiKeyInput);
  cfgRow.appendChild(saveCfgBtn);
  cfgRow.appendChild(cfgNote);
  s2.appendChild(flavorBody);
  s2.appendChild(cfgRow);

  // Step 3: Save slot
  const s3 = el('div', 'card');
  s3.appendChild(el('div', 'card-title', '3. 创建并激活 .tars-save 存档槽'));
  const slotRow = el('div', '');
  slotRow.style.display = 'flex';
  slotRow.style.flexWrap = 'wrap';
  slotRow.style.gap = '8px';
  slotRow.style.marginTop = '6px';
  const slotInput = el('input', 'tars-input');
  slotInput.value = 'default';
  slotInput.placeholder = '存档槽 ID';
  const agentInput = el('input', 'tars-input');
  agentInput.placeholder = '伙伴名称';
  agentInput.value = 'AI 伙伴';
  const createSlotBtn = el('button', 'btn-mini', '创建并激活');
  const slotNote = el('span', 'muted', '');
  slotRow.appendChild(slotInput);
  slotRow.appendChild(agentInput);
  slotRow.appendChild(createSlotBtn);
  slotRow.appendChild(slotNote);
  s3.appendChild(slotRow);

  // Step 4: Checkbox plugin selector
  const s4 = el('div', 'card');
  s4.appendChild(el('div', 'card-title', '4. 勾选需要启用的插件'));
  const pluginBox = el('div', '');
  pluginBox.style.display = 'grid';
  pluginBox.style.gridTemplateColumns = 'repeat(auto-fill, minmax(220px, 1fr))';
  pluginBox.style.gap = '6px';
  pluginBox.style.marginTop = '6px';
  const applyRow = el('div', '');
  applyRow.style.display = 'flex';
  applyRow.style.gap = '8px';
  applyRow.style.marginTop = '8px';
  applyRow.style.alignItems = 'center';
  const applyBtn = el('button', 'btn-mini', '应用勾选');
  const applyNote = el('span', 'muted', '');
  applyRow.appendChild(applyBtn);
  applyRow.appendChild(applyNote);
  s4.appendChild(pluginBox);
  s4.appendChild(applyRow);

  wrap.appendChild(s1);
  wrap.appendChild(s2);
  wrap.appendChild(s3);
  wrap.appendChild(s4);
  host.replaceChildren(wrap);

  const FLAVOR_LABELS = {
    'local-api': '本地推理 API（检测到 Ollama / OpenAI 兼容服务）',
    'external-cli': 'Tier 2 外部 CLI 沙箱（检测到本地已安装 CLI）',
    'lite-cloud-api': 'Lite 零桥直连模式（任意 OpenAI 兼容云端 API）',
  };

  let checkboxes = [];

  const runProbe = async () => {
    if (!ctx || !ctx.api || typeof ctx.api.get !== 'function') {
      probeBody.textContent = '接口通道未就绪';
      return;
    }
    try {
      const [r, lc, mk] = await Promise.all([
        ctx.api.get('/api/onboarding/probe'),
        ctx.api.get('/api/onboarding/lite-config'),
        ctx.api.get('/api/marketplace/index'),
      ]);
      if (r && r.ok !== false) {
        const c = r.clis || {};
        const found = Object.keys(c).filter((k) => c[k]);
        probeBody.textContent = '系统: ' + r.platform + '/' + r.arch
          + ' · Node: ' + r.nodeVersion
          + ' · 内存: ' + r.totalMemGb + ' GB'
          + ' · CPU: ' + r.cpus + ' 核'
          + ' · 已检测工具: ' + (found.length ? found.join(', ') : '无');
        flavorBody.textContent = '推荐：' + (FLAVOR_LABELS[r.recommendedFlavor] || r.recommendedFlavor);
      }
      if (lc && lc.ok !== false) {
        baseUrlInput.value = lc.baseUrl || '';
        modelInput.value = lc.model || '';
        agentInput.value = lc.agentName || 'AI 伙伴';
        slotInput.value = lc.saveSlot || 'default';
        cfgNote.textContent = lc.configured ? ('已配置' + (lc.hasApiKey ? '（含密钥）' : '')) : '未配置';
      }
      if (mk && Array.isArray(mk.items)) {
        pluginBox.replaceChildren();
        checkboxes = [];
        for (const item of mk.items) {
          if (!item.installed || item.id === 'plugins') continue;
          const label = el('label', '');
          label.style.display = 'flex';
          label.style.gap = '6px';
          label.style.alignItems = 'center';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = Boolean(item.enabled);
          label.appendChild(cb);
          label.appendChild(el('span', '', item.name + ' (' + item.id + ')'));
          pluginBox.appendChild(label);
          checkboxes.push({ id: item.id, initial: Boolean(item.enabled), cb });
        }
      }
    } catch (err) {
      probeBody.textContent = '体检异常：' + (err && err.message ? err.message : String(err));
    }
  };

  saveCfgBtn.addEventListener('click', async () => {
    try {
      const res = await postJson('/api/onboarding/lite-config', {
        baseUrl: baseUrlInput.value.trim(),
        model: modelInput.value.trim(),
        apiKey: apiKeyInput.value.trim(),
        agentName: agentInput.value.trim() || 'AI 伙伴',
        saveSlot: slotInput.value.trim() || 'default',
      });
      apiKeyInput.value = '';
      cfgNote.textContent = res && res.ok ? '已保存（不回显密钥）' : ((res && res.error) || '保存失败');
    } catch (err) {
      cfgNote.textContent = '保存异常：' + (err && err.message ? err.message : String(err));
    }
  });

  createSlotBtn.addEventListener('click', async () => {
    const slotId = slotInput.value.trim() || 'default';
    const agentName = agentInput.value.trim() || 'AI 伙伴';
    try {
      const created = await postJson('/api/saves/slots', { slotId, agentName });
      const active = await postJson('/api/saves/active', { slotId });
      slotNote.textContent = active && active.ok
        ? ('已激活槽位 ' + slotId + (created && created.ok ? '（新建）' : '（复用既有）'))
        : ((active && active.error) || '激活失败');
    } catch (err) {
      slotNote.textContent = '建槽异常：' + (err && err.message ? err.message : String(err));
    }
  });

  applyBtn.addEventListener('click', async () => {
    const changed = checkboxes.filter((x) => x.cb.checked !== x.initial);
    if (!changed.length) {
      applyNote.textContent = '没有改动';
      return;
    }
    let okCount = 0;
    let failCount = 0;
    for (const item of changed) {
      const res = await postWithWriteGate(ctx, {
        pluginId: item.id,
        family: 'enabled',
        action: 'enabled',
        url: '/api/plugins/' + item.id + '/enabled',
        body: { enabled: item.cb.checked },
        lockKey: 'onboard-toggle-' + item.id,
      });
      if (res.ok) {
        item.initial = item.cb.checked;
        okCount += 1;
      } else {
        failCount += 1;
      }
    }
    applyNote.textContent = '已应用：成功 ' + okCount + ' 项，失败 ' + failCount + ' 项';
  });

  reprobeBtn.addEventListener('click', () => { void runProbe(); });
  void runProbe();
  return { refresh: runProbe };
}

const INSTANCES = new WeakMap();

export default {
  render(ctx, host) {
    INSTANCES.set(host, buildWizard(ctx, host));
  },
  update(ctx, host) {
    const inst = INSTANCES.get(host);
    if (inst) void inst.refresh();
    else INSTANCES.set(host, buildWizard(ctx, host));
  },
};
