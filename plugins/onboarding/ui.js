'use strict';

// SPDX-License-Identifier: MIT
// Dark OLED 4-step onboarding wizard (zero innerHTML, zero bare hex, zero empty catch).

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function buildWizard(ctx, host) {
  const wrap = el('div', 'onboarding-panel');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '12px';

  const s1 = el('div', 'card');
  s1.appendChild(el('div', 'card-title', '1. 环境与 CLI 自动体检'));
  const probeBody = el('div', 'muted', '体检中…');
  const reprobeBtn = el('button', 'btn-mini', '重新体检');
  reprobeBtn.style.marginTop = '8px';
  s1.appendChild(probeBody);
  s1.appendChild(reprobeBtn);

  const s2 = el('div', 'card');
  s2.appendChild(el('div', 'card-title', '2. 推荐运行风味'));
  const flavorBody = el('div', 'muted', '等待体检结果…');
  s2.appendChild(flavorBody);

  const s3 = el('div', 'card');
  s3.appendChild(el('div', 'card-title', '3. 准备 .tars-save 存档槽'));
  s3.appendChild(el('div', 'muted', '前往「记忆与存档」新建空白伙伴槽，或随时使用 S/L 快照回滚。'));

  const s4 = el('div', 'card');
  s4.appendChild(el('div', 'card-title', '4. 按需启用插件并开聊'));
  s4.appendChild(el('div', 'muted', 'Lite 模式只需配置 user-data/lite-chat.json（或 OPENAI_BASE_URL + OPENAI_MODEL）即可直接在「对话」页开聊；进阶能力可在「插件市场」按需了解。'));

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

  const runProbe = async () => {
    if (!ctx || !ctx.api || typeof ctx.api.get !== 'function') {
      probeBody.textContent = '接口通道未就绪';
      return;
    }
    try {
      const r = await ctx.api.get('/api/onboarding/probe');
      if (!r || r.ok === false) {
        probeBody.textContent = '体检失败';
        return;
      }
      const c = r.clis || {};
      const found = Object.keys(c).filter((k) => c[k]);
      probeBody.textContent = '系统: ' + r.platform + '/' + r.arch
        + ' · Node: ' + r.nodeVersion
        + ' · 内存: ' + r.totalMemGb + ' GB'
        + ' · CPU: ' + r.cpus + ' 核'
        + ' · 已检测工具: ' + (found.length ? found.join(', ') : '无');
      flavorBody.textContent = '推荐：' + (FLAVOR_LABELS[r.recommendedFlavor] || r.recommendedFlavor);
    } catch (err) {
      probeBody.textContent = '体检异常：' + (err && err.message ? err.message : String(err));
    }
  };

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
