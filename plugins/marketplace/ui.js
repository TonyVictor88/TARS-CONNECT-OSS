'use strict';

// SPDX-License-Identifier: MIT
// Dark OLED plugin marketplace: browse categories, check compatibility & permissions,
// toggle installed plugins via write gate, and install plugin ZIP packages with SHA-256 display.
// Implements TARS plugin UI contract: async render(ctx) -> Element, update(ctx, host).
// Zero innerHTML, zero bare hex, zero empty catch blocks.

import { postWithWriteGate } from '../_shared/write-client.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function sha256Hex(bytes) {
  if (!globalThis.crypto || !globalThis.crypto.subtle) return null;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function buildMarketplace(ctx) {
  const wrap = el('div', 'market-panel blocks');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '12px';

  const bar = el('div', 'block');
  bar.style.padding = '12px';
  bar.style.display = 'flex';
  bar.style.flexWrap = 'wrap';
  bar.style.gap = '8px';
  bar.style.alignItems = 'center';

  const search = el('input', 'tars-input');
  search.type = 'search';
  search.placeholder = '搜索插件 id / 名称 / 描述…';
  search.style.minWidth = '200px';

  const catSelect = el('select', 'tars-input');
  catSelect.appendChild(Object.assign(el('option', '', '全部分类'), { value: 'all' }));

  const refreshBtn = el('button', 'btn-mini', '刷新');
  const installInput = document.createElement('input');
  installInput.type = 'file';
  installInput.accept = '.zip,application/zip';
  installInput.style.display = 'none';
  const installBtn = el('button', 'btn-mini', '安装插件 ZIP');
  const note = el('span', 'muted', '加载中…');

  bar.appendChild(search);
  bar.appendChild(catSelect);
  bar.appendChild(refreshBtn);
  bar.appendChild(installBtn);
  bar.appendChild(installInput);
  bar.appendChild(note);

  const list = el('div', '');
  list.style.display = 'grid';
  list.style.gridTemplateColumns = 'repeat(auto-fill, minmax(260px, 1fr))';
  list.style.gap = '10px';

  wrap.appendChild(bar);
  wrap.appendChild(list);

  let categoriesLoaded = false;

  const togglePlugin = async (item, btnEl) => {
    const nextEnabled = !item.enabled;
    const res = await postWithWriteGate(ctx, {
      pluginId: item.id,
      family: 'enabled',
      action: 'enabled',
      url: '/api/plugins/' + item.id + '/enabled',
      body: { enabled: nextEnabled },
      buttonEl: btnEl,
      lockKey: 'market-toggle-' + item.id,
      busyText: nextEnabled ? '启用中…' : '停用中…',
    });
    if (res.ok) {
      note.textContent = item.id + (nextEnabled ? ' 已启用' : ' 已停用');
      await load(ctx);
    } else {
      note.textContent = res.error || (item.id + ' 切换失败');
    }
  };

  installBtn.addEventListener('click', () => { installInput.click(); });
  installInput.addEventListener('change', async () => {
    const file = installInput.files && installInput.files[0];
    installInput.value = '';
    if (!file) return;
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const digest = await sha256Hex(buf);
      const zipBase64 = bytesToBase64(buf);
      note.textContent = '正在校验并安装 ' + file.name + (digest ? ' (sha256:' + digest.slice(0, 12) + '…)' : '');
      const res = await postWithWriteGate(ctx, {
        pluginId: 'plugins',
        family: 'import',
        action: 'install',
        url: '/api/plugins/install',
        body: { zipBase64 },
        buttonEl: installBtn,
        lockKey: 'market-install-zip',
        busyText: '安装中…',
      });
      if (res.ok) {
        const installedId = res.data && res.data.id ? res.data.id : file.name;
        note.textContent = '安装成功：' + installedId + (digest ? ' · sha256:' + digest.slice(0, 12) : '');
        await load(ctx);
      } else {
        note.textContent = '安装失败：' + (res.error || 'unknown');
      }
    } catch (err) {
      note.textContent = '读取 ZIP 失败：' + (err && err.message ? err.message : String(err));
    }
  });

  const load = async (activeCtx) => {
    const c = activeCtx || ctx;
    if (!c || !c.api || typeof c.api.get !== 'function') {
      note.textContent = '接口通道未就绪';
      return;
    }
    try {
      const cat = catSelect.value || 'all';
      const q = (search.value || '').trim();
      const url = '/api/marketplace/index?category=' + encodeURIComponent(cat) + '&q=' + encodeURIComponent(q);
      const data = await c.api.get(url);
      if (!data || data.ok === false) {
        note.textContent = (data && data.error) || '读取注册表失败';
        return;
      }
      if (!categoriesLoaded && Array.isArray(data.categories)) {
        categoriesLoaded = true;
        for (const catItem of data.categories) {
          catSelect.appendChild(Object.assign(el('option', '', catItem.name), { value: catItem.id }));
        }
      }
      const items = Array.isArray(data.items) ? data.items : [];
      note.textContent = '共 ' + items.length + ' 项 · 更新于 ' + (data.updatedAt || '-');
      list.replaceChildren();
      for (const item of items) {
        const card = el('div', 'block');
        card.style.padding = '12px';
        card.style.display = 'flex';
        card.style.flexDirection = 'column';
        card.style.gap = '6px';
        card.appendChild(el('div', 'block-head', item.name + '  [Tier ' + item.tier + ']'));
        const badges = [];
        badges.push(item.installed ? (item.enabled ? '已启用' : '已安装') : '未安装');
        if (item.core) badges.push('核心');
        if (item.compat && !item.compat.compatible) badges.push('不兼容');
        card.appendChild(el('div', 'muted', item.id + ' · ' + item.category + ' · ' + badges.join(' / ')));
        card.appendChild(el('div', '', item.description || ''));
        card.appendChild(el('div', 'muted', '权限: ' + ((item.permissions || []).join(', ') || '无')));

        const footer = el('div', '');
        footer.style.display = 'flex';
        footer.style.gap = '8px';
        footer.style.marginTop = '4px';
        if (item.installed) {
          const btn = el('button', 'btn-mini', item.enabled ? '停用' : '启用');
          if (item.id === 'plugins' && item.enabled) btn.disabled = true;
          btn.addEventListener('click', () => { void togglePlugin(item, btn); });
          footer.appendChild(btn);
        } else {
          footer.appendChild(el('span', 'muted', '可通过上方「安装插件 ZIP」导入独立包'));
        }
        card.appendChild(footer);
        list.appendChild(card);
      }
      if (!items.length) {
        list.appendChild(el('div', 'muted', '没有匹配的插件'));
      }
    } catch (err) {
      note.textContent = '加载失败：' + (err && err.message ? err.message : String(err));
    }
  };

  refreshBtn.addEventListener('click', () => { void load(ctx); });
  catSelect.addEventListener('change', () => { void load(ctx); });
  search.addEventListener('input', () => { void load(ctx); });

  const inst = { load };
  wrap.__marketInst = inst;
  return { wrap, inst };
}

export default {
  async render(ctx) {
    const { wrap, inst } = buildMarketplace(ctx);
    await inst.load(ctx);
    return wrap;
  },
  async update(ctx, host) {
    const inst = host && host.__marketInst;
    if (inst) await inst.load(ctx);
  },
};
