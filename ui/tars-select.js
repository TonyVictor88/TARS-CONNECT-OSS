/**
 * TARS-CONNECT · 全局定制下拉框（Progressive Enhancement）
 *
 * 目标：全站所有 <select>（含插件动态插入与运行期重建 option）自动同步为
 * 冷峻青蓝 LED 仪表风（0px 直角 / 1px 冷相暗线 / 青蓝几何尖角 / 暗色浮层菜单 / 键盘导航），
 * 彻底消除 Windows/Chromium 原生白底高亮弹出框，且不侵入任何插件现有的
 * `sel.value` / `sel.options` / `change` 事件契约。
 *
 * 退出增强：给单个 <select> 标 `data-tars-native="1"`，或使用 `multiple` / `size > 1`。
 * 卫生口径：零 innerHTML / 零裸 #hex / 零空 catch / 零全局单例（工厂函数返回句柄）。
 */

'use strict';

const BOUND_ATTR = 'data-tars-select-bound';
const OPT_OUT_ATTR = 'data-tars-native';
const WRAP_CLASS = 'tars-select-wrap';
const MENU_CLASS = 'tars-select-menu';

const VALUE_DESC = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
const INDEX_DESC = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');

function isEnhanceable(node) {
  if (!node || node.nodeType !== 1 || node.tagName !== 'SELECT') return false;
  if (node.getAttribute(OPT_OUT_ATTR) === '1') return false;
  if (node.getAttribute(BOUND_ATTR) === '1') return false;
  if (node.multiple) return false;
  if (Number(node.size || 0) > 1) return false;
  return true;
}

function getSelectedLabel(sel) {
  const idx = sel.selectedIndex;
  const opt = idx >= 0 ? sel.options[idx] : sel.options[0];
  return opt ? String(opt.textContent || opt.label || opt.value || '') : '—';
}

function syncWrapLayout(sel, wrap, trigger) {
  const inline = sel.style;
  const wantFull = inline.width === '100%' || sel.classList.contains('nav-grp-select');
  wrap.classList.toggle('is-full', wantFull);
  if (inline.flex) wrap.style.flex = inline.flex;
  else wrap.style.flex = '';
  if (inline.minWidth && inline.minWidth !== '0' && inline.minWidth !== '0px') {
    wrap.style.minWidth = inline.minWidth;
  } else {
    wrap.style.minWidth = wantFull ? '0' : '';
  }
  if (inline.maxWidth) wrap.style.maxWidth = inline.maxWidth;
  else wrap.style.maxWidth = '';
  if (inline.height) trigger.style.height = inline.height;
  else trigger.style.height = '';
  if (inline.fontSize) trigger.style.fontSize = inline.fontSize;
  else trigger.style.fontSize = '';
  if (inline.fontFamily) trigger.style.fontFamily = inline.fontFamily;
  else trigger.style.fontFamily = '';
  trigger.classList.toggle('is-disabled', Boolean(sel.disabled));
  trigger.setAttribute('aria-disabled', sel.disabled ? 'true' : 'false');
  trigger.tabIndex = sel.disabled ? -1 : 0;
}

function clearChildren(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/**
 * 创建全局定制下拉框控制器（应在控制台 boot() 中调用一次）。
 */
export function initGlobalTarsSelects(options) {
  const opts = options || {};
  const root = opts.root || document.body;
  if (!root || typeof MutationObserver !== 'function') {
    return { destroy() {}, enhance() {}, refresh() {}, close() {} };
  }

  /** @type {WeakMap<HTMLSelectElement, { wrap: HTMLElement, trigger: HTMLElement, labelEl: HTMLElement, mo: MutationObserver, sync: () => void, destroy: () => void }>} */
  const records = new WeakMap();
  /** @type {Set<HTMLSelectElement>} */
  const liveSelects = new Set();

  let menuEl = null;
  let activeSel = null;
  let activeIdx = -1;
  let optionRows = [];
  let bodyMo = null;
  let destroyed = false;

  function ensureMenu() {
    if (menuEl && menuEl.isConnected) return menuEl;
    menuEl = document.createElement('div');
    menuEl.className = MENU_CLASS;
    menuEl.setAttribute('role', 'listbox');
    menuEl.hidden = true;
    menuEl.addEventListener('pointerdown', (e) => {
      // 阻止触发 document pointerdown 关闭与 trigger blur
      e.stopPropagation();
    });
    document.body.appendChild(menuEl);
    return menuEl;
  }

  function closeMenu(returnFocus) {
    if (!activeSel) return;
    const prevSel = activeSel;
    const rec = records.get(prevSel);
    activeSel = null;
    activeIdx = -1;
    optionRows = [];
    if (menuEl) {
      menuEl.hidden = true;
      menuEl.classList.remove('is-flip-up');
      clearChildren(menuEl);
    }
    if (rec) {
      rec.trigger.classList.remove('is-open');
      rec.trigger.setAttribute('aria-expanded', 'false');
      rec.trigger.removeAttribute('aria-activedescendant');
      if (returnFocus && !prevSel.disabled) rec.trigger.focus({ preventScroll: true });
    }
  }

  function highlightIndex(nextIdx, scrollIntoView) {
    if (!optionRows.length) return;
    const max = optionRows.length - 1;
    let idx = Math.max(0, Math.min(max, nextIdx));
    // 跳过禁用项
    const dir = nextIdx >= activeIdx ? 1 : -1;
    let guard = 0;
    while (optionRows[idx] && optionRows[idx].disabled && guard < optionRows.length) {
      idx = (idx + dir + optionRows.length) % optionRows.length;
      guard += 1;
    }
    if (!optionRows[idx] || optionRows[idx].disabled) return;
    if (optionRows[activeIdx]) optionRows[activeIdx].el.classList.remove('is-active');
    activeIdx = idx;
    const cur = optionRows[activeIdx];
    cur.el.classList.add('is-active');
    const rec = activeSel ? records.get(activeSel) : null;
    if (rec) rec.trigger.setAttribute('aria-activedescendant', cur.el.id);
    if (scrollIntoView && typeof cur.el.scrollIntoView === 'function') {
      cur.el.scrollIntoView({ block: 'nearest' });
    }
  }

  function commitIndex(idx) {
    if (!activeSel || idx < 0 || idx >= optionRows.length) return;
    const row = optionRows[idx];
    if (!row || row.disabled) return;
    const sel = activeSel;
    const changed = sel.selectedIndex !== row.optIndex;
    if (INDEX_DESC && typeof INDEX_DESC.set === 'function') {
      INDEX_DESC.set.call(sel, row.optIndex);
    } else {
      sel.selectedIndex = row.optIndex;
    }
    const rec = records.get(sel);
    if (rec) rec.sync();
    closeMenu(true);
    if (changed) {
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function positionMenu(trigger, menu) {
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const gap = 3;
    const maxW = Math.max(120, vw - 16);
    const minW = Math.min(maxW, Math.max(120, Math.round(rect.width)));

    menu.style.minWidth = String(minW) + 'px';
    menu.style.maxWidth = String(maxW) + 'px';
    menu.style.left = '0px';
    menu.style.top = '0px';
    menu.style.maxHeight = '280px';
    menu.hidden = false;

    const spaceBelow = vh - rect.bottom - gap - 8;
    const spaceAbove = rect.top - gap - 8;
    const naturalH = Math.min(280, menu.scrollHeight || 0);
    const flipUp = spaceBelow < Math.min(naturalH, 160) && spaceAbove > spaceBelow;
    const availH = Math.max(96, Math.min(280, flipUp ? spaceAbove : spaceBelow));
    menu.style.maxHeight = String(Math.floor(availH)) + 'px';
    menu.classList.toggle('is-flip-up', flipUp);

    const actualH = Math.min(availH, menu.offsetHeight || naturalH);
    const actualW = menu.offsetWidth || minW;
    let left = Math.round(rect.left);
    if (left + actualW > vw - 8) left = Math.max(8, vw - 8 - actualW);
    if (left < 8) left = 8;
    const top = flipUp ? Math.max(8, Math.round(rect.top - gap - actualH)) : Math.round(rect.bottom + gap);

    menu.style.left = String(left) + 'px';
    menu.style.top = String(top) + 'px';
  }

  function openMenu(sel) {
    if (sel.disabled) return;
    if (activeSel === sel) {
      closeMenu(false);
      return;
    }
    closeMenu(false);
    const rec = records.get(sel);
    if (!rec) return;
    const menu = ensureMenu();
    clearChildren(menu);
    optionRows = [];
    activeSel = sel;
    activeIdx = -1;

    let optCounter = 0;
    let selectedRowIdx = -1;

    const appendOption = (opt) => {
      const myOptIdx = optCounter;
      optCounter += 1;
      const myRowIdx = optionRows.length;
      const row = document.createElement('div');
      row.className = 'tars-select-opt';
      row.setAttribute('role', 'option');
      row.id = 'tars-sel-opt-' + String(myRowIdx);
      const isSelected = myOptIdx === sel.selectedIndex;
      const isDisabled = Boolean(opt.disabled || (opt.parentElement && opt.parentElement.tagName === 'OPTGROUP' && opt.parentElement.disabled));
      row.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      if (isSelected) {
        row.classList.add('is-selected');
        selectedRowIdx = myRowIdx;
      }
      if (isDisabled) {
        row.classList.add('is-disabled');
        row.setAttribute('aria-disabled', 'true');
      }

      const txt = document.createElement('span');
      txt.className = 'tars-select-opt-text';
      txt.textContent = String(opt.textContent || opt.label || opt.value || '');
      row.appendChild(txt);

      if (isSelected) {
        const mark = document.createElement('span');
        mark.className = 'tars-select-opt-check';
        mark.setAttribute('aria-hidden', 'true');
        mark.textContent = '✓';
        row.appendChild(mark);
      }

      row.addEventListener('pointerenter', () => {
        if (!isDisabled) highlightIndex(myRowIdx, false);
      });
      row.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!isDisabled) commitIndex(myRowIdx);
      });

      optionRows.push({ el: row, optIndex: myOptIdx, disabled: isDisabled });
      menu.appendChild(row);
    };

    for (const child of Array.from(sel.children)) {
      if (child.tagName === 'OPTGROUP') {
        const grpLabel = document.createElement('div');
        grpLabel.className = 'tars-select-group-label';
        grpLabel.textContent = String(child.label || '');
        menu.appendChild(grpLabel);
        for (const opt of Array.from(child.children)) {
          if (opt.tagName === 'OPTION') appendOption(opt);
        }
      } else if (child.tagName === 'OPTION') {
        appendOption(child);
      }
    }

    if (optionRows.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'tars-select-empty';
      empty.textContent = '暂无可选项';
      menu.appendChild(empty);
    }

    rec.trigger.classList.add('is-open');
    rec.trigger.setAttribute('aria-expanded', 'true');
    positionMenu(rec.trigger, menu);
    if (selectedRowIdx >= 0) highlightIndex(selectedRowIdx, true);
    else highlightIndex(0, false);
  }

  function enhanceOne(sel) {
    if (!isEnhanceable(sel)) return;
    if (sel.closest('.' + WRAP_CLASS)) return;
    const parent = sel.parentNode;
    if (!parent) return;

    sel.setAttribute(BOUND_ATTR, '1');
    const wrap = document.createElement('span');
    wrap.className = WRAP_CLASS;

    const trigger = document.createElement('span');
    trigger.className = 'tars-select-trigger';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.tabIndex = sel.disabled ? -1 : 0;

    const labelEl = document.createElement('span');
    labelEl.className = 'tars-select-label';
    const caret = document.createElement('span');
    caret.className = 'tars-select-caret';
    caret.setAttribute('aria-hidden', 'true');
    trigger.append(labelEl, caret);

    // 保留原 <select> 于 DOM 中以兼容表单、事件与自动化测试
    parent.insertBefore(wrap, sel);
    sel.classList.add('tars-select-native');
    sel.tabIndex = -1;
    sel.setAttribute('aria-hidden', 'true');
    wrap.append(sel, trigger);

    let scheduled = false;
    const syncNow = () => {
      scheduled = false;
      syncWrapLayout(sel, wrap, trigger);
      const txt = getSelectedLabel(sel);
      labelEl.textContent = txt;
      trigger.title = txt;
      if (activeSel === sel) {
        const openStillValid = sel.isConnected && !sel.disabled;
        if (!openStillValid) closeMenu(false);
      }
    };
    const scheduleSync = () => {
      if (scheduled || destroyed) return;
      scheduled = true;
      queueMicrotask(syncNow);
    };

    // 仅在当前实例上包一层 setter，避免污染全局原型链
    if (VALUE_DESC && VALUE_DESC.get && VALUE_DESC.set) {
      Object.defineProperty(sel, 'value', {
        configurable: true,
        enumerable: true,
        get() { return VALUE_DESC.get.call(this); },
        set(v) {
          VALUE_DESC.set.call(this, v);
          scheduleSync();
        },
      });
    }
    if (INDEX_DESC && INDEX_DESC.get && INDEX_DESC.set) {
      Object.defineProperty(sel, 'selectedIndex', {
        configurable: true,
        enumerable: true,
        get() { return INDEX_DESC.get.call(this); },
        set(v) {
          INDEX_DESC.set.call(this, v);
          scheduleSync();
        },
      });
    }

    const onChange = () => scheduleSync();
    sel.addEventListener('change', onChange);
    sel.addEventListener('input', onChange);

    const onTriggerClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openMenu(sel);
    };
    const onTriggerKeydown = (e) => {
      if (sel.disabled) return;
      const isOpen = activeSel === sel;
      if (e.key === 'Escape') {
        if (isOpen) { e.preventDefault(); closeMenu(true); }
        return;
      }
      if (e.key === 'Tab') {
        if (isOpen) closeMenu(false);
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!isOpen) openMenu(sel);
        else highlightIndex(activeIdx + 1, true);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!isOpen) openMenu(sel);
        else highlightIndex(activeIdx - 1, true);
        return;
      }
      if (e.key === 'Home' && isOpen) {
        e.preventDefault();
        highlightIndex(0, true);
        return;
      }
      if (e.key === 'End' && isOpen) {
        e.preventDefault();
        highlightIndex(optionRows.length - 1, true);
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (isOpen) commitIndex(activeIdx);
        else openMenu(sel);
      }
    };
    trigger.addEventListener('click', onTriggerClick);
    trigger.addEventListener('keydown', onTriggerKeydown);

    const mo = new MutationObserver(() => scheduleSync());
    mo.observe(sel, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['disabled', 'selected', 'label', 'value', 'style', 'class'],
    });

    const destroyOne = () => {
      mo.disconnect();
      sel.removeEventListener('change', onChange);
      sel.removeEventListener('input', onChange);
      trigger.removeEventListener('click', onTriggerClick);
      trigger.removeEventListener('keydown', onTriggerKeydown);
      if (activeSel === sel) closeMenu(false);
      liveSelects.delete(sel);
    };

    records.set(sel, { wrap, trigger, labelEl, mo, sync: syncNow, destroy: destroyOne });
    liveSelects.add(sel);
    syncNow();
  }

  function enhanceSubtree(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.tagName === 'SELECT') enhanceOne(node);
    if (typeof node.querySelectorAll === 'function') {
      for (const sel of node.querySelectorAll('select')) enhanceOne(sel);
    }
  }

  function pruneDisconnected() {
    for (const sel of Array.from(liveSelects)) {
      if (!sel.isConnected) {
        const rec = records.get(sel);
        if (rec) rec.destroy();
      }
    }
  }

  const onDocPointerDown = (e) => {
    if (!activeSel) return;
    const rec = records.get(activeSel);
    if (rec && rec.wrap.contains(e.target)) return;
    if (menuEl && menuEl.contains(e.target)) return;
    closeMenu(false);
  };
  const onDocScroll = (e) => {
    if (!activeSel) return;
    if (menuEl && menuEl.contains(e.target)) return;
    closeMenu(false);
  };
  const onWinResize = () => {
    if (activeSel) closeMenu(false);
  };

  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('scroll', onDocScroll, true);
  window.addEventListener('resize', onWinResize);

  enhanceSubtree(root);

  bodyMo = new MutationObserver((mutations) => {
    let sawRemoved = false;
    for (const m of mutations) {
      for (const added of m.addedNodes) enhanceSubtree(added);
      if (m.removedNodes && m.removedNodes.length > 0) sawRemoved = true;
    }
    if (sawRemoved) pruneDisconnected();
  });
  bodyMo.observe(root, { childList: true, subtree: true });

  const tipCtrl = initGlobalTarsTips(root);

  return {
    enhance: enhanceSubtree,
    refresh() {
      for (const sel of liveSelects) {
        const rec = records.get(sel);
        if (rec) rec.sync();
      }
    },
    close() {
      closeMenu(false);
      tipCtrl.hide();
    },
    destroy() {
      destroyed = true;
      closeMenu(false);
      tipCtrl.destroy();
      if (bodyMo) bodyMo.disconnect();
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      document.removeEventListener('scroll', onDocScroll, true);
      window.removeEventListener('resize', onWinResize);
      for (const sel of Array.from(liveSelects)) {
        const rec = records.get(sel);
        if (rec) rec.destroy();
      }
      if (menuEl && menuEl.parentNode) menuEl.parentNode.removeChild(menuEl);
      menuEl = null;
    },
  };
}

/**
 * 全局悬停提示气泡（[data-tars-tip]）：
 * 把原本常驻占空间的解释小字收纳到 `?` 或控件悬停气泡中，保持全站界面克制清爽。
 */
export function initGlobalTarsTips(scopeRoot) {
  const root = scopeRoot || document.body;
  if (!root) return { hide() {}, destroy() {} };

  let tipEl = null;
  let activeHost = null;

  function ensureTip() {
    if (tipEl && tipEl.isConnected) return tipEl;
    tipEl = document.createElement('div');
    tipEl.className = 'tars-tip-pop';
    tipEl.setAttribute('role', 'tooltip');
    tipEl.hidden = true;
    document.body.appendChild(tipEl);
    return tipEl;
  }

  function hide() {
    activeHost = null;
    if (tipEl) {
      tipEl.hidden = true;
      tipEl.textContent = '';
    }
  }

  function showFor(host) {
    if (!host || !host.isConnected) return;
    const text = String(host.getAttribute('data-tars-tip') || '').trim();
    if (!text) return;
    const el = ensureTip();
    activeHost = host;
    el.textContent = text;
    el.style.left = '0px';
    el.style.top = '0px';
    el.hidden = false;

    const r = host.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const tw = el.offsetWidth || 200;
    const th = el.offsetHeight || 36;
    let left = Math.round(r.left + r.width / 2 - tw / 2);
    if (left < 8) left = 8;
    if (left + tw > vw - 8) left = Math.max(8, vw - 8 - tw);
    const flipUp = r.bottom + 8 + th > vh - 8 && r.top - 8 - th >= 8;
    const top = flipUp ? Math.round(r.top - 8 - th) : Math.round(r.bottom + 8);
    el.style.left = String(left) + 'px';
    el.style.top = String(top) + 'px';
  }

  const findHost = (target) => (target && target.closest ? target.closest('[data-tars-tip]') : null);

  const onOver = (e) => {
    const host = findHost(e.target);
    if (!host) return;
    if (host === activeHost) return;
    showFor(host);
  };
  const onOut = (e) => {
    if (!activeHost) return;
    const toHost = findHost(e.relatedTarget);
    if (toHost === activeHost) return;
    hide();
  };
  const onFocus = (e) => {
    const host = findHost(e.target);
    if (host) showFor(host);
  };
  const onBlur = () => hide();
  const onKey = (e) => { if (e.key === 'Escape') hide(); };

  root.addEventListener('pointerover', onOver, true);
  root.addEventListener('pointerout', onOut, true);
  root.addEventListener('focusin', onFocus, true);
  root.addEventListener('focusout', onBlur, true);
  document.addEventListener('scroll', hide, true);
  document.addEventListener('keydown', onKey);
  window.addEventListener('resize', hide);

  return {
    hide,
    destroy() {
      hide();
      root.removeEventListener('pointerover', onOver, true);
      root.removeEventListener('pointerout', onOut, true);
      root.removeEventListener('focusin', onFocus, true);
      root.removeEventListener('focusout', onBlur, true);
      document.removeEventListener('scroll', hide, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', hide);
      if (tipEl && tipEl.parentNode) tipEl.parentNode.removeChild(tipEl);
      tipEl = null;
    },
  };
}
