'use strict';

import { renderSettingsPanel } from '../_shared/settings-panel.js';
import { makeBlock } from '../_shared/blocks.js';

/*
 * settings · 设置页薄壳（#settings 旧路径保留可用）
 *
 * 面板实现只留一份：plugins/_shared/settings-panel.js 导出 renderSettingsPanel(ctx, host)。
 * 本壳只挂插件生命周期：render 建容器并把面板挂进去，update 转发给面板句柄；
 * 外观 / 数据与刷新 / 运行与连接 / 关于 / 页面排序与可见性 / 诊断全部分区都在 shared 层。
 *
 * P1-2 追加：本壳尾挂「VIVIAN 核心人设」编辑块（不改 shared 面板，设置原功能零变化）——
 *   - 正文真源 vivian/plugins/dsh-superagent-vivian/prompts/vivian-persona-core.md；
 *   - GET  /api/tars/persona/core（免 token）读正文 + 快照列表；
 *   - POST /api/tars/persona/core 保存（自动留底）或「保存并空闲压缩换装」；
 *   - POST /api/tars/persona/rollback 回滚到指定快照。
 * 写接口走五道门，token 现签：POST /api/tokens {pluginId:'settings', action:'settings'}（复用设置插件族），
 * 只活在本次点击的闭包里，不落 localStorage、不写入 DOM 属性。
 */

const PERSONA_CORE_PATH = '/api/tars/persona/core';
const PERSONA_ROLLBACK_PATH = '/api/tars/persona/rollback';
const TOKEN_PATH = '/api/tokens';
const TOKEN_PLUGIN = 'settings';
const TOKEN_ACTION = 'settings';
const PERSONA_MAX_BYTES = 32768;

/* ------------------------------ 小工具 ------------------------------ */

function encodeBytes(text) {
  try {
    return new TextEncoder().encode(String(text)).length;
  } catch (err) {
    return String(text).length;
  }
}

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] != null && obj[k] !== '') return obj[k];
  }
  return undefined;
}

function fmtTime(value) {
  if (value == null || value === '') return '';
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) return String(value);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* 动作控件：span + role=button（壳层 .opt-btn 负责静止/选中/悬停态）。 */
function actionBtn(ui, label, variant, opts) {
  const o = opts || {};
  const node = ui.el('span', 'opt-btn' + (variant ? ' ' + variant : ''));
  node.setAttribute('role', 'button');
  node.tabIndex = 0;
  node.setAttribute('aria-label', o.aria || label);
  node.appendChild(ui.el('span', null, label));
  if (o.disabled === true) node.setAttribute('aria-disabled', 'true');
  const fire = (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (node.getAttribute('aria-disabled') === 'true') return;
    if (typeof o.onActivate === 'function') o.onActivate();
  };
  node.addEventListener('click', fire);
  node.addEventListener('keydown', (e) => {
    if (e && (e.key === 'Enter' || e.key === ' ')) fire(e);
  });
  node.style.width = 'auto';
  node.style.flex = '0 0 auto';
  return node;
}

function hintRow(ui, text) {
  const node = ui.el('div', 'action-hint');
  node.textContent = text == null ? '' : String(text);
  return node;
}

function actionRow(ui) {
  const row = ui.el('div', 'action-row');
  row.style.display = 'flex';
  row.style.flexWrap = 'wrap';
  row.style.alignItems = 'center';
  row.style.gap = '8px';
  return row;
}

function setResult(node, text, ok) {
  if (!node) return;
  node.textContent = text == null ? '' : String(text);
  node.classList.toggle('is-ok', ok === true);
  node.classList.toggle('is-err', ok === false);
}

function humanizeWriteError(res) {
  const code = res && typeof res === 'object' && typeof res.error === 'string' ? res.error : '';
  if (code === 'token_failed') return '鉴权失败（未取到一次性令牌）';
  if (code === 'token_invalid') return '令牌无效或已被使用，请重试';
  if (code === 'content_too_large') return '正文超过 32 KB 上限';
  if (code === 'invalid_content') return '正文不能为空';
  if (code === 'invalid_snapshot') return '快照名不合法（只接受服务器留底名）';
  if (code === 'snapshot_not_found') return '该快照已不存在，刷新列表再试';
  if (code === 'persist_failed') return '写盘失败，人设未被改动';
  if (code === 'inflight') return '上一次保存还没结束，稍后再试';
  if (code === 'method_not_allowed') return '接口未挂载（需主会话在 server/index.ts 挂载 /api/tars/persona）';
  if (code === 'not_found') return '接口未挂载（需主会话在 server/index.ts 挂载 /api/tars/persona）';
  if (code) return '操作失败 · ' + code;
  return '失败（后端未返回错误码）';
}

function humanizeCompactError(code) {
  if (code === 'dsh_auth_required') return '未配置 DSH 令牌，压缩未执行（人设已保存）';
  if (code === 'unreachable') return 'DSH 不可达，压缩未执行（人设已保存）';
  if (code === 'timeout') return 'DSH 超时，压缩未执行（人设已保存）';
  return '压缩未完成 · ' + String(code);
}

/* ------------------------------ 数据 ------------------------------ */

function normalizePersona(raw) {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const ok = data.ok !== false;
  const snapshotsRaw = Array.isArray(data.snapshots) ? data.snapshots : [];
  const snapshots = snapshotsRaw
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const name = typeof row.name === 'string' ? row.name : '';
      if (!name) return null;
      return { name, bytes: Number(row.bytes) || 0, at: typeof row.at === 'string' ? row.at : null };
    })
    .filter(Boolean);
  return {
    ok,
    error: typeof data.error === 'string' ? data.error : '',
    slotId: typeof data.slotId === 'string' ? data.slotId : '',
    revision: typeof data.revision === 'string' ? data.revision : '',
    exists: data.exists === true,
    content: typeof data.content === 'string' ? data.content : '',
    bytes: Number(data.bytes) || 0,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
    snapshots,
    maxBytes: Number(data.maxBytes) > 0 ? Number(data.maxBytes) : PERSONA_MAX_BYTES,
    keep: Number(data.keep) > 0 ? Number(data.keep) : 30,
  };
}

async function loadPersona(ctx) {
  let res;
  try {
    res = await ctx.api.get(PERSONA_CORE_PATH, { passthroughErrors: true });
  } catch (err) {
    res = { ok: false, error: err && err.message ? err.message : 'fetch_failed' };
  }
  return normalizePersona(res);
}

async function issueToken(ctx) {
  const res = await ctx.api.post(TOKEN_PATH, { pluginId: TOKEN_PLUGIN, action: TOKEN_ACTION }, { passthroughErrors: true });
  if (res && res.ok === true && typeof res.token === 'string' && res.token !== '') return res.token;
  return null;
}

async function postWithToken(ctx, path, body) {
  let token = null;
  try {
    token = await issueToken(ctx);
    if (!token) return { ok: false, error: 'token_failed' };
    return await ctx.api.post(path, body, { token, timeoutMs: 60000, passthroughErrors: true });
  } finally {
    token = null;
  }
}

/* ------------------------------ 区块 ------------------------------ */

function buildPersonaBlock(ui, ctx, initial) {
  const block = makeBlock(ui, 'VIVIAN 核心人设', { sub: '全端唯一真源 · 保存自动留底 30 份 · 可回滚 · 可选「保存并空闲压缩换装」' });
  const body = block.body;
  const state = { busy: false, confirmRollback: '', confirmTimer: null };

  const meta = ui.el('div', 'action-hint');
  const editor = ui.el('textarea', 'persona-editor');
  editor.setAttribute('spellcheck', 'false');
  editor.setAttribute('aria-label', 'VIVIAN 核心人设正文');
  editor.rows = 16;
  editor.style.width = '100%';
  editor.style.boxSizing = 'border-box';
  editor.style.minHeight = '260px';
  editor.style.resize = 'vertical';
  editor.style.fontFamily = 'var(--font-mono, ui-monospace, Consolas, monospace)';
  editor.style.fontSize = '12px';
  editor.style.lineHeight = '1.55';
  editor.style.whiteSpace = 'pre-wrap';

  const counter = ui.el('div', 'action-hint');
  const snapshotRow = actionRow(ui);
  const select = ui.el('select', 'persona-snapshot');
  select.setAttribute('aria-label', '历史快照');
  select.style.minWidth = '220px';
  select.style.maxWidth = '100%';
  const rollbackBtn = actionBtn(ui, '回滚到此快照', 'is-warn', { aria: '回滚到选中的历史快照', onActivate: () => onRollback() });
  const refreshBtn = actionBtn(ui, '刷新快照', 'is-ghost', { aria: '重新读取人设与快照列表', onActivate: () => void reload() });
  snapshotRow.appendChild(select);
  snapshotRow.appendChild(rollbackBtn);
  snapshotRow.appendChild(refreshBtn);

  const saveRow = actionRow(ui);
  const saveBtn = actionBtn(ui, '保存', 'is-primary', { aria: '保存人设（自动留底）', onActivate: () => void submit(false) });
  const saveCompactBtn = actionBtn(ui, '保存并空闲压缩换装', 'is-primary', { aria: '保存人设并对空闲会话触发压缩', onActivate: () => void submit(true) });
  saveRow.appendChild(saveBtn);
  saveRow.appendChild(saveCompactBtn);

  const result = ui.el('div', 'action-hint');

  body.appendChild(meta);
  body.appendChild(editor);
  body.appendChild(counter);
  body.appendChild(hintRow(ui, '历史快照（最新在前，最多 30 份）：选中一份可回滚；回滚前当前版本也会自动留底，可再回滚回来。'));
  body.appendChild(snapshotRow);
  body.appendChild(hintRow(ui, '保存 = 只写正文；保存并空闲压缩换装 = 写正文后对当前空闲会话触发 /compact，忙碌会话自动跳过、不打断回复。'));
  body.appendChild(saveRow);
  body.appendChild(result);

  function paintMeta(d) {
    const parts = [];
    if (!d.ok) {
      parts.push('读取失败：' + (humanizeWriteError(d) || d.error));
    } else {
      parts.push(d.exists ? '正文已就绪' : '正文文件尚不存在（首次保存会创建）');
      if (d.updatedAt) parts.push('改动于 ' + fmtTime(d.updatedAt));
      parts.push('快照 ' + d.snapshots.length + ' / ' + d.keep);
    }
    meta.textContent = parts.join(' · ');
    meta.classList.toggle('is-err', d.ok !== true);
  }

  function paintCounter() {
    const bytes = encodeBytes(editor.value);
    const over = bytes > PERSONA_MAX_BYTES;
    counter.textContent = bytes + ' / ' + PERSONA_MAX_BYTES + ' 字节（UTF-8）' + (over ? ' · 超限，保存会被拒绝' : '');
    counter.classList.toggle('is-err', over);
    saveBtn.setAttribute('aria-disabled', over || state.busy ? 'true' : 'false');
    saveCompactBtn.setAttribute('aria-disabled', over || state.busy ? 'true' : 'false');
  }

  function paintSnapshots(d) {
    select.replaceChildren();
    if (!d.snapshots.length) {
      const opt = ui.el('option', null, '暂无历史快照');
      opt.value = '';
      select.appendChild(opt);
      select.disabled = true;
      rollbackBtn.setAttribute('aria-disabled', 'true');
      return;
    }
    select.disabled = false;
    rollbackBtn.setAttribute('aria-disabled', 'false');
    d.snapshots.forEach((snap) => {
      const at = fmtTime(snap.at);
      const label = snap.name + (at ? ' · ' + at : '') + ' · ' + Math.max(0, Math.round(snap.bytes / 1024 * 10) / 10) + ' KB';
      const opt = ui.el('option', null, label);
      opt.value = snap.name;
      select.appendChild(opt);
    });
  }

  function applyLoaded(d) {
    state.loaded = d;
    if (d.ok) editor.value = d.content;
    paintMeta(d);
    paintSnapshots(d);
    paintCounter();
  }

  async function reload() {
    const d = await loadPersona(ctx);
    applyLoaded(d);
  }

  function setBusy(on) {
    state.busy = on;
    paintCounter();
    refreshBtn.setAttribute('aria-disabled', on ? 'true' : 'false');
  }

  async function submit(applyAndCompact) {
    if (state.busy) return;
    const content = editor.value;
    if (content.trim() === '') {
      setResult(result, '保存失败：正文不能为空', false);
      return;
    }
    if (encodeBytes(content) > PERSONA_MAX_BYTES) {
      setResult(result, '保存失败：正文超过 32 KB 上限', false);
      return;
    }
    state.busy = true;
    paintCounter();
    setResult(result, (applyAndCompact ? '保存并压缩中…' : '保存中…'), null);
    let res;
    try {
      res = await postWithToken(ctx, PERSONA_CORE_PATH, {
        content,
        applyAndCompact: applyAndCompact === true,
        ...(state.loaded && state.loaded.slotId ? { expectedSlotId: state.loaded.slotId } : {}),
        ...(state.loaded && state.loaded.revision ? { expectedRevision: state.loaded.revision } : {}),
      });
    } catch (err) {
      res = { ok: false, error: err && err.message ? err.message : 'invoke_failed' };
    } finally {
      setBusy(false);
    }
    if (!res || res.ok !== true) {
      setResult(result, '保存失败：' + humanizeWriteError(res), false);
      return;
    }
    const parts = ['已保存 ' + res.bytes + ' 字节'];
    parts.push(res.snapshot ? '旧版留底 ' + res.snapshot : '首次保存（无旧版可留底）');
    const c = res.compact && typeof res.compact === 'object' ? res.compact : null;
    if (applyAndCompact === true) {
      if (c && c.attempted === true) {
        const compacted = Array.isArray(c.compacted) ? c.compacted.length : 0;
        const skippedBusy = Array.isArray(c.skippedBusy) ? c.skippedBusy : [];
        const failed = Array.isArray(c.failed) ? c.failed.length : 0;
        parts.push('压缩 ' + compacted + ' 个');
        parts.push('跳过忙碌 ' + skippedBusy.length + ' 个');
        if (failed) parts.push('压缩失败 ' + failed + ' 个');
        if (skippedBusy.length) {
          const names = skippedBusy.slice(0, 5).map((s) => (s && s.sessionId ? s.sessionId : '?'));
          parts.push('（跳过：' + names.join('、') + (skippedBusy.length > 5 ? ' 等' : '') + '）');
        }
      } else if (c && typeof c.error === 'string' && c.error !== '') {
        parts.push(humanizeCompactError(c.error));
      } else {
        parts.push('压缩未执行');
      }
    }
    setResult(result, parts.join(' · '), true);
    // 保存/回滚后刷新快照列表与元信息（正文以编辑框为准，不回灌，免得覆盖用户刚改的字）。
    const d = await loadPersona(ctx);
    state.loaded = d;
    paintMeta(d);
    paintSnapshots(d);
  }

  async function onRollback() {
    if (state.busy) return;
    const name = select.value;
    if (!name) return;
    if (state.confirmRollback !== name) {
      state.confirmRollback = name;
      rollbackBtn.querySelector('span').textContent = '确认回滚？';
      setResult(result, '再点一次确认回滚到 ' + name + '（当前版本会先自动留底）', null);
      if (state.confirmTimer) clearTimeout(state.confirmTimer);
      state.confirmTimer = setTimeout(() => {
        state.confirmRollback = '';
        rollbackBtn.querySelector('span').textContent = '回滚到此快照';
      }, 5000);
      return;
    }
    state.confirmRollback = '';
    rollbackBtn.querySelector('span').textContent = '回滚到此快照';
    if (state.confirmTimer) clearTimeout(state.confirmTimer);
    setBusy(true);
    setResult(result, '回滚中…', null);
    let res;
    try {
      res = await postWithToken(ctx, PERSONA_ROLLBACK_PATH, {
        snapshotName: name,
        ...(state.loaded && state.loaded.slotId ? { expectedSlotId: state.loaded.slotId } : {}),
        ...(state.loaded && state.loaded.revision ? { expectedRevision: state.loaded.revision } : {}),
      });
    } catch (err) {
      res = { ok: false, error: err && err.message ? err.message : 'invoke_failed' };
    } finally {
      setBusy(false);
    }
    if (!res || res.ok !== true) {
      setResult(result, '回滚失败：' + humanizeWriteError(res), false);
      return;
    }
    setResult(result, '已回滚到 ' + res.restoredFrom + ' · 回滚前版本留底 ' + (res.snapshot || '（无）'), true);
    const d = await loadPersona(ctx);
    applyLoaded(d);
  }

  editor.addEventListener('input', paintCounter);
  applyLoaded(initial);
  return block.block;
}

/* ------------------------ W175：外观 · 辉光强度 ------------------------
   用户口径：磷光发光要「柔和」，约为参考强度的 1/10~1/20，并且能给个滑块自己调。
   实现：真源 localStorage['tars_glow_strength']（百分数 0~100，步进 2，默认 8）；
   拖动时实时写 <html> 的 --glow-strength，CSS 侧所有 text-shadow 都由该变量驱动。 */
const GLOW_KEY = 'tars_glow_strength';
const GLOW_DEFAULT_PCT = 8;
const GLOW_STEP = 2;

function clampGlowPct(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return GLOW_DEFAULT_PCT;
  const step = Math.round(n / GLOW_STEP) * GLOW_STEP;
  return Math.min(100, Math.max(0, step));
}

function readGlowPct() {
  try {
    const raw = localStorage.getItem(GLOW_KEY);
    if (raw == null || raw === '') return GLOW_DEFAULT_PCT;
    return clampGlowPct(raw);
  } catch (err) {
    return GLOW_DEFAULT_PCT;
  }
}

function applyGlowPct(pct) {
  const v = clampGlowPct(pct);
  try {
    document.documentElement.style.setProperty('--glow-strength', String(v / 100));
  } catch (err) {
    /* 无 document（纯测试环境）时静默降级，不影响面板渲染 */
  }
  return v;
}

function saveGlowPct(pct) {
  try {
    localStorage.setItem(GLOW_KEY, String(pct));
  } catch (err) {
    /* 隐私模式 / 配额满：本次会话内仍生效，只是不持久化 */
  }
}

function bindActivate(node, fn) {
  node.addEventListener('click', fn);
  node.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      fn();
    }
  });
}

function buildGlowBlock(ui) {
  const made = makeBlock(ui, '外观 · 辉光强度', {
    sub: '磷光发光强度：默认 8%（约 1/12 柔和微光），拖动即时生效；0 关闭发光，100 为强磷光',
  });
  const row = ui.el('div', 'glow-row');

  const slider = ui.el('input', 'glow-slider');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '100';
  slider.step = String(GLOW_STEP);
  slider.setAttribute('aria-label', '辉光强度（百分比）');

  const value = ui.el('span', 'glow-slider-val');
  const reset = ui.el('span', 'tool-btn', '重置默认微光');
  reset.setAttribute('role', 'button');
  reset.setAttribute('tabindex', '0');
  reset.setAttribute('aria-label', '辉光强度恢复默认 8%');

  const paint = (pct) => {
    const v = applyGlowPct(pct);
    slider.value = String(v);
    value.textContent = v + '%';
    return v;
  };

  slider.addEventListener('input', () => {
    const v = paint(slider.value);
    saveGlowPct(v);
  });
  bindActivate(reset, () => {
    const v = paint(GLOW_DEFAULT_PCT);
    saveGlowPct(v);
  });

  row.appendChild(slider);
  row.appendChild(value);
  row.appendChild(reset);
  made.body.appendChild(row);

  const hint = ui.el('div', 'setting-hint', '发光只作用于标题 / KPI 数字 / 状态字这类 LED 字符；正文与表格始终无光，保证可读。');
  made.body.appendChild(hint);

  const initial = paint(readGlowPct());
  saveGlowPct(initial);
  return made.block;
}

export default {
  stage: 'now',

  async render(ctx) {
    const root = ctx.ui.el('div', 'blocks');
    const handle = await renderSettingsPanel(ctx, root);
    root.__settingsPanelHandle = handle;
    // P1-2：核心人设编辑块挂在设置面板之后；读失败也不影响设置页其余功能。
    let initial;
    try {
      initial = await loadPersona(ctx);
    } catch (err) {
      initial = normalizePersona({ ok: false, error: err && err.message ? err.message : 'fetch_failed' });
    }
    try {
      root.appendChild(buildPersonaBlock(ctx.ui, ctx, initial));
    } catch (err) {
      const warn = ctx.ui.el('div', 'action-hint is-err');
      warn.textContent = '核心人设编辑块渲染失败：' + (err && err.message ? err.message : 'unknown');
      root.appendChild(warn);
    }
    // W175：外观 · 辉光强度滑块（追加在本壳，不改 shared 面板）
    try {
      root.appendChild(buildGlowBlock(ctx.ui));
    } catch (err) {
      const warn = ctx.ui.el('div', 'action-hint is-err');
      warn.textContent = '辉光强度滑块渲染失败：' + (err && err.message ? err.message : 'unknown');
      root.appendChild(warn);
    }
    return root;
  },

  async update(ctx, host) {
    const handle = host && host.__settingsPanelHandle;
    if (handle && typeof handle.update === 'function') {
      await handle.update(ctx, host);
    }
  },
};
