'use strict';

// SPDX-License-Identifier: MIT
// Dark OLED plugin marketplace browser (zero innerHTML, zero bare hex, zero empty catch).

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function buildMarketplace(ctx, host) {
  const wrap = el('div', 'market-panel');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '12px';

  const bar = el('div', 'card');
  bar.style.display = 'flex';
  bar.style.flexWrap = 'wrap';
  bar.style.gap = '8px';
  bar.style.alignItems = 'center';

  const search = el('input', 'tars-input');
  search.type = 'search';
  search.placeholder = '搜索插件 id / 名称 / 描述…';
  search.style.minWidth = '220px';

  const catSelect = el('select', 'tars-input');
  catSelect.appendChild(Object.assign(el('option', '', '全部分类'), { value: 'all' }));

  const refreshBtn = el('button', 'btn-mini', '刷新');
  const note = el('span', 'muted', '加载中…');
  bar.appendChild(search);
  bar.appendChild(catSelect);
  bar.appendChild(refreshBtn);
  bar.appendChild(note);

  const list = el('div', '');
  list.style.display = 'grid';
  list.style.gridTemplateColumns = 'repeat(auto-fill, minmax(260px, 1fr))';
  list.style.gap = '10px';

  wrap.appendChild(bar);
  wrap.appendChild(list);
  host.replaceChildren(wrap);

  let categoriesLoaded = false;

  const load = async () => {
    if (!ctx || !ctx.api || typeof ctx.api.get !== 'function') {
      note.textContent = '接口通道未就绪';
      return;
    }
    try {
      const cat = catSelect.value || 'all';
      const q = (search.value || '').trim();
      const url = '/api/marketplace/index?category=' + encodeURIComponent(cat) + '&q=' + encodeURIComponent(q);
      const data = await ctx.api.get(url);
      if (!data || data.ok === false) {
        note.textContent = (data && data.error) || '读取注册表失败';
        return;
      }
      if (!categoriesLoaded && Array.isArray(data.categories)) {
        categoriesLoaded = true;
        for (const c of data.categories) {
          catSelect.appendChild(Object.assign(el('option', '', c.name), { value: c.id }));
        }
      }
      const items = Array.isArray(data.items) ? data.items : [];
      note.textContent = '共 ' + items.length + ' 项 · 更新于 ' + (data.updatedAt || '-');
      list.replaceChildren();
      for (const item of items) {
        const card = el('div', 'card');
        card.style.display = 'flex';
        card.style.flexDirection = 'column';
        card.style.gap = '6px';
        const head = el('div', '', item.name + '  [Tier ' + item.tier + ']');
        const badges = [];
        badges.push(item.installed ? (item.enabled ? '已启用' : '已安装') : '未安装');
        if (item.core) badges.push('核心');
        if (item.compat && !item.compat.compatible) badges.push('不兼容');
        card.appendChild(head);
        card.appendChild(el('div', 'muted', item.id + ' · ' + item.category + ' · ' + badges.join(' / ')));
        card.appendChild(el('div', '', item.description || ''));
        card.appendChild(el('div', 'muted', '权限: ' + ((item.permissions || []).join(', ') || '无')));
        list.appendChild(card);
      }
      if (!items.length) {
        list.appendChild(el('div', 'muted', '没有匹配的插件'));
      }
    } catch (err) {
      note.textContent = '加载失败：' + (err && err.message ? err.message : String(err));
    }
  };

  refreshBtn.addEventListener('click', () => { void load(); });
  catSelect.addEventListener('change', () => { void load(); });
  search.addEventListener('input', () => { void load(); });
  void load();
  return { load };
}

const INSTANCES = new WeakMap();

export default {
  render(ctx, host) {
    INSTANCES.set(host, buildMarketplace(ctx, host));
  },
  update(ctx, host) {
    const inst = INSTANCES.get(host);
    if (inst) void inst.load();
    else INSTANCES.set(host, buildMarketplace(ctx, host));
  },
};
