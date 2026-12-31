'use strict';

// SPDX-License-Identifier: MIT
// Dark OLED plugin marketplace: DSH-style structured blocks, clear install/enable/uninstall guidance,
// category filter tabs, summary KPIs, and unmistakable native .tool-btn action controls.
// Strictly uses existing TARS classes & CSS color tokens (zero bare hex, zero numeric rgba, zero innerHTML).

import { postWithWriteGate } from '../_shared/write-client.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function makeActionBtn(label, variant, fn) {
  const cls = variant ? ('tool-btn ' + variant) : 'tool-btn';
  const btn = el('span', cls, label);
  btn.setAttribute('role', 'button');
  btn.tabIndex = 0;
  btn.style.cursor = 'pointer';
  btn.style.userSelect = 'none';
  if (typeof fn === 'function') {
    btn.addEventListener('click', (e) => fn(e));
    btn.addEventListener('keydown', (e) => {
      if (!e || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      fn(e);
    });
  }
  return btn;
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

function makeBlock(title, rightText) {
  const block = el('div', 'block');
  const head = el('div', 'block-head');
  head.style.justifyContent = 'space-between';
  head.style.gap = '10px';
  head.style.flexWrap = 'wrap';
  head.appendChild(el('div', 'block-title', title));
  let rightEl = null;
  if (rightText !== undefined) {
    rightEl = el('span', 'block-sub', rightText);
    head.appendChild(rightEl);
  }
  const body = el('div', 'block-body');
  block.appendChild(head);
  block.appendChild(body);
  return { block, head, body, rightEl };
}

function buildKpiCard(label, value, toneClass) {
  const card = el('div', 'kpi-card' + (toneClass ? ' ' + toneClass : ''));
  card.appendChild(el('div', 'kpi-label', label));
  const num = el('div', 'kpi-num', String(value));
  card.appendChild(num);
  return { card, num };
}

function openHash(hash) {
  try {
    if (typeof location !== 'undefined') location.hash = hash;
  } catch { /* ignore navigation restrictions */ }
}

const PROTECTED_IDS = new Set(['plugins', 'marketplace', 'contract']);
const UPDATE_POLICY_LABELS = {
  manual: '手动核对',
  verified_zip: '受控ZIP更新',
  external_managed: '外部托管',
};

function safeHttpsUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function updatePolicyLabel(policy) {
  return UPDATE_POLICY_LABELS[policy] || UPDATE_POLICY_LABELS.manual;
}

const COMPOSITION_LABELS = {
  native: '原生',
  'mcp-stdio': 'MCP·stdio',
  'mcp-http': 'MCP·http',
  cli: 'CLI',
  sidecar: 'Sidecar',
  proxy: '代理',
  'ui-only': '纯界面',
};

function compositionLabel(comp) {
  return COMPOSITION_LABELS[comp] || comp;
}

function itemMatchesComposition(item, filter) {
  if (!filter || filter === 'all') return true;
  const list = Array.isArray(item && item.composition) ? item.composition : [];
  if (filter === 'mcp') return list.includes('mcp-stdio') || list.includes('mcp-http');
  return list.includes(filter);
}

const PAGE_HASH_MAP = {
  overview: '#overview',
  console: '#console',
  timeline: '#timeline',
  monitor: '#monitor',
  'low-power': '#low-power',
  handoff: '#handoff',
  anywhere: '#anywhere',
  chat: '#chat',
  vivian: '#vivian',
  bridge: '#bridge',
  snowluma: '#snowluma',
  satellite: '#satellite',
  see: '#see',
  'wd-tagger': '#wd-tagger',
  tts: '#tts',
  'mcp-bridge': '#mcp-bridge',
  archive: '#archive',
  entity: '#entity',
  knowledge: '#knowledge',
  gate: '#gate',
  plugins: '#plugins',
  marketplace: '#marketplace',
  contract: '#help',
  settings: '#settings',
  mood: '#mood',
  guardian: '#guardian',
};

function buildMarketplace(ctx) {
  const wrap = el('div', 'market-panel blocks');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '14px';

  // Block 1: Overview KPIs + clear 3-step guide
  const guideBlk = makeBlock('插件全局统计与版本监控', '注册表加载中…');
  const kpiRow = el('div', 'kpi-row');
  const kpiTotal = buildKpiCard('全部', '—', '');
  const kpiEnabled = buildKpiCard('已启用', '—', 'state-ok');
  const kpiDisabled = buildKpiCard('未启用', '—', 'state-degraded');
  const kpiAvailable = buildKpiCard('未安装', '—', '');
  const kpiUpdates = buildKpiCard('可升级', '—', 'state-degraded');
  const kpiLocal = buildKpiCard('本地独有', '—', '');
  const kpiWarn = buildKpiCard('异常/告警', '—', '');
  kpiRow.appendChild(kpiTotal.card);
  kpiRow.appendChild(kpiEnabled.card);
  kpiRow.appendChild(kpiDisabled.card);
  kpiRow.appendChild(kpiAvailable.card);
  kpiRow.appendChild(kpiUpdates.card);
  kpiRow.appendChild(kpiLocal.card);
  kpiRow.appendChild(kpiWarn.card);
  guideBlk.body.appendChild(kpiRow);

  const guideTable = el('div', 'readout');
  guideTable.style.marginTop = '12px';
  [
    ['启用 / 停用', '已安装插件直接点卡片底部「启用」或「停用」按钮，经写门校验后立即生效。'],
    ['安装 / 升级', '点上方「安装插件 ZIP」或「从 GitHub 安装」（填 owner/repo 或 Release ZIP 链接），自动校验 SHA-256 与权限后装入。'],
    ['第三方上游', '标注上游仓库与许可的插件遵循分层更新策略（手动核对 / 受控 ZIP / 外部托管），禁止盲跑 git pull 或 pip 升级。'],
    ['卸载移除', '停用后移出 plugins/<id>/ 目录并在左侧「插件」页点重扫即可卸载；核心组件受保护不可停用。'],
  ].forEach(([k, v]) => {
    const r = el('div', 'readout-row');
    r.style.height = 'auto';
    r.style.minHeight = '30px';
    r.style.alignItems = 'flex-start';
    r.style.padding = '7px 10px';
    const name = el('span', 'ro-name', k);
    name.style.whiteSpace = 'nowrap';
    name.style.flex = '0 0 100px';
    const val = el('span', 'ro-addr', v);
    val.style.flex = '1 1 auto';
    val.style.whiteSpace = 'normal';
    val.style.lineHeight = '1.5';
    r.appendChild(name);
    r.appendChild(val);
    guideTable.appendChild(r);
  });
  guideBlk.body.appendChild(guideTable);

  // Block 2: Filter toolbar + prominent primary actions
  const toolBlk = makeBlock('筛选与安装', '');
  const topRow = el('div', '');
  topRow.style.display = 'flex';
  topRow.style.flexWrap = 'wrap';
  topRow.style.alignItems = 'center';
  topRow.style.gap = '10px';

  const search = el('input', 'tars-input');
  search.type = 'search';
  search.placeholder = '搜索插件 id / 名称 / 描述…';
  search.style.flex = '1 1 240px';
  search.style.minWidth = '200px';

  const installInput = document.createElement('input');
  installInput.type = 'file';
  installInput.accept = '.zip,application/zip';
  installInput.style.display = 'none';

  const installBtn = makeActionBtn('安装插件 ZIP', 'is-active', () => { installInput.click(); });
  let ghRowOpen = false;
  const ghRow = el('div', '');
  ghRow.style.display = 'none';
  ghRow.style.flexWrap = 'wrap';
  ghRow.style.alignItems = 'center';
  ghRow.style.gap = '8px';
  ghRow.style.marginTop = '10px';
  ghRow.style.padding = '10px';
  ghRow.style.border = '1px solid var(--line)';
  ghRow.style.background = 'var(--bg-2)';

  const ghSourceInput = el('input', 'tars-input');
  ghSourceInput.type = 'text';
  ghSourceInput.placeholder = 'GitHub 仓库（owner/repo）或 Release .zip 链接…';
  ghSourceInput.style.flex = '2 1 280px';
  ghSourceInput.style.minWidth = '220px';

  const ghShaInput = el('input', 'tars-input');
  ghShaInput.type = 'text';
  ghShaInput.placeholder = '可选：64位 SHA-256 校验值';
  ghShaInput.style.flex = '1 1 200px';
  ghShaInput.style.minWidth = '180px';

  const ghGoBtn = makeActionBtn('拉取并安装', 'is-active', () => {
    void installFromGithub(ctx, {
      source: ghSourceInput.value.trim(),
      sha256: ghShaInput.value.trim(),
      buttonEl: ghGoBtn,
    });
  });

  ghRow.appendChild(ghSourceInput);
  ghRow.appendChild(ghShaInput);
  ghRow.appendChild(ghGoBtn);

  const ghToggleBtn = makeActionBtn('从 GitHub 安装', '', () => {
    ghRowOpen = !ghRowOpen;
    ghRow.style.display = ghRowOpen ? 'flex' : 'none';
    ghToggleBtn.classList.toggle('is-active', ghRowOpen);
    if (ghRowOpen) ghSourceInput.focus();
  });

  const checkUpdatesBtn = makeActionBtn('检查官方更新', '', () => { void checkOfficialUpdates(ctx, checkUpdatesBtn); });
  const rescanBtn = makeActionBtn('重新扫描', '', () => { void rescanPlugins(ctx, rescanBtn); });
  const refreshBtn = makeActionBtn('刷新列表', '', () => { void load(ctx); });
  const manageBtn = makeActionBtn('旧清单页', '', () => { openHash('#plugins'); });

  topRow.appendChild(search);
  topRow.appendChild(installBtn);
  topRow.appendChild(ghToggleBtn);
  topRow.appendChild(checkUpdatesBtn);
  topRow.appendChild(rescanBtn);
  topRow.appendChild(refreshBtn);
  topRow.appendChild(manageBtn);
  topRow.appendChild(installInput);

  const stateTabRow = el('div', '');
  stateTabRow.style.display = 'flex';
  stateTabRow.style.flexWrap = 'wrap';
  stateTabRow.style.gap = '8px';
  stateTabRow.style.marginTop = '10px';

  const tabRow = el('div', '');
  tabRow.style.display = 'flex';
  tabRow.style.flexWrap = 'wrap';
  tabRow.style.gap = '8px';
  tabRow.style.marginTop = '8px';

  const compTabRow = el('div', '');
  compTabRow.style.display = 'flex';
  compTabRow.style.flexWrap = 'wrap';
  compTabRow.style.gap = '8px';
  compTabRow.style.marginTop = '8px';

  const note = el('div', 'setting-hint', '正在读取全量插件清单与市场注册表…');
  note.style.marginTop = '10px';

  toolBlk.body.appendChild(topRow);
  toolBlk.body.appendChild(ghRow);
  toolBlk.body.appendChild(stateTabRow);
  toolBlk.body.appendChild(tabRow);
  toolBlk.body.appendChild(compTabRow);
  toolBlk.body.appendChild(note);

  // Container for categorized section blocks
  const sectionsHost = el('div', 'blocks');
  sectionsHost.style.display = 'flex';
  sectionsHost.style.flexDirection = 'column';
  sectionsHost.style.gap = '14px';

  wrap.appendChild(guideBlk.block);
  wrap.appendChild(toolBlk.block);
  wrap.appendChild(sectionsHost);

  let selectedCat = 'all';
  let selectedState = 'all';
  let selectedComp = 'all';
  let allCategories = [];
  let fullItems = [];
  let officialUpdates = new Map();

  const checkOfficialUpdates = async (activeCtx, btnEl) => {
    const c = activeCtx || ctx;
    if (!c || !c.api || typeof c.api.get !== 'function') {
      note.textContent = '接口通道未就绪';
      return;
    }
    const prev = btnEl ? btnEl.textContent : '';
    if (btnEl) btnEl.textContent = '检查中…';
    note.textContent = '正在读取官方 Release plugins-manifest.json 并比对版本与 SHA-256…';
    try {
      const data = await c.api.get('/api/plugins/updates/check');
      if (!data || data.ok === false) {
        note.textContent = '检查官方更新失败：' + ((data && data.error) || 'network_error');
        return;
      }
      officialUpdates = new Map();
      (Array.isArray(data.items) ? data.items : []).forEach((it) => {
        if (it && it.id) officialUpdates.set(it.id, it);
      });
      const avail = data.updatesAvailableCount || 0;
      note.textContent = `已核对 ${data.releaseTag || '最新'} 官方清单（${data.totalPackages || 0} 包）：${avail} 项有新版或可装。仅支持 SHA-256 核验的受控 ZIP 更新。`;
      renderSections();
    } catch (err) {
      note.textContent = '检查官方更新失败：' + (err && err.message ? err.message : String(err));
    } finally {
      if (btnEl && prev) btnEl.textContent = prev;
    }
  };

  const applyVerifiedUpdate = async (pkgInfo, btnEl) => {
    note.textContent = `正在下载并校验 ${pkgInfo.file} (sha256:${String(pkgInfo.sha256 || '').slice(0, 12)}…)`;
    const res = await postWithWriteGate(ctx, {
      pluginId: 'plugins',
      family: 'import',
      action: 'apply',
      url: '/api/plugins/updates/apply',
      body: {
        pluginId: pkgInfo.id,
        confirmVerifiedZip: pkgInfo.updatePolicy === 'manual',
      },
      buttonEl: btnEl,
      lockKey: 'market-update-' + pkgInfo.id,
      busyText: '校验更新中…',
    });
    if (res && res.ok) {
      const sha = res.data && res.data.sha256 ? String(res.data.sha256).slice(0, 12) : '';
      note.textContent = `受控更新完成：${pkgInfo.id} v${pkgInfo.latestVersion}${sha ? ' · sha256:' + sha : ''}（已自动备份旧版本）。`;
      await load(ctx);
    } else {
      note.textContent = '受控更新失败：' + ((res && res.error) || 'unknown');
    }
  };

  const rescanPlugins = async (activeCtx, btnEl) => {
    note.textContent = '正在重新扫描本地插件目录…';
    const res = await postWithWriteGate(activeCtx || ctx, {
      pluginId: 'plugins',
      family: 'rescan',
      action: 'rescan',
      url: '/api/plugins/rescan',
      body: {},
      buttonEl: btnEl,
      lockKey: 'market-rescan',
      busyText: '扫描中…',
    });
    if (res && res.ok) {
      note.textContent = '重新扫描完成，统计与版本状态已刷新。';
      await load(activeCtx || ctx);
    } else {
      note.textContent = '重扫失败：' + ((res && res.error) || 'unknown');
    }
  };

  const togglePlugin = async (item, btnEl) => {
    const nextEnabled = !item.enabled;
    note.textContent = (nextEnabled ? '正在启用 ' : '正在停用 ') + item.name + '…';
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
      note.textContent = item.name + (nextEnabled ? ' 已启用，可在左侧栏或「打开页面」进入。' : ' 已停用。如需彻底卸载请移出 plugins/' + item.id + '/ 后在「插件」页重扫。');
      if (ctx && typeof ctx.refresh === 'function') {
        await ctx.refresh();
      }
      await load(ctx);
    } else {
      note.textContent = '操作失败：' + (res.error || (item.id + ' 切换失败'));
    }
  };

  async function installFromGithub(c, opts) {
    const src = String(opts.source || '').trim();
    const pid = String(opts.pluginId || '').trim();
    const sha = String(opts.sha256 || '').trim();
    if (!src && !pid) {
      note.textContent = '请先输入 GitHub 仓库（owner/repo）或 Release .zip 链接。';
      return;
    }
    note.textContent = '正在从 GitHub 拉取并校验插件包：' + (src || pid) + '…';
    const res = await postWithWriteGate(c, {
      pluginId: 'plugins',
      family: 'import',
      action: 'import',
      url: '/api/plugins/install-github',
      body: {
        ...(src ? { source: src } : {}),
        ...(pid ? { pluginId: pid } : {}),
        ...(sha ? { sha256: sha } : {}),
      },
      buttonEl: opts.buttonEl || ghGoBtn,
      lockKey: 'market-install-github-' + (pid || 'custom'),
      busyText: '拉取安装中…',
      timeoutMs: 45_000,
    });
    if (res.ok) {
      const d = res.data || {};
      const installedId = d.id || pid || src;
      const shaTag = d.sha256 ? ' · sha256:' + String(d.sha256).slice(0, 12) + (d.verifiedSha256 ? ' (已核验)' : '') : '';
      note.textContent = 'GitHub 插件安装成功：' + installedId + (d.releaseTag ? ' (' + d.releaseTag + ')' : '') + shaTag + '。可在下方点击「启用」。';
      ghSourceInput.value = '';
      ghShaInput.value = '';
      await load(c);
    } else {
      const detail = res.data && res.data.detail ? '（' + res.data.detail + '）' : '';
      note.textContent = 'GitHub 安装失败：' + (res.error || 'unknown') + detail;
    }
  }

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
        action: 'import',
        url: '/api/plugins/install',
        body: { zipBase64 },
        buttonEl: installBtn,
        lockKey: 'market-install-zip',
        busyText: '安装中…',
      });
      if (res.ok) {
        const installedId = res.data && res.data.id ? res.data.id : file.name;
        note.textContent = '安装成功：' + installedId + (digest ? ' · sha256:' + digest.slice(0, 12) : '') + '。可在下方点击「启用」。';
        await load(ctx);
      } else {
        note.textContent = '安装失败：' + (res.error || 'unknown');
      }
    } catch (err) {
      note.textContent = '读取 ZIP 失败：' + (err && err.message ? err.message : String(err));
    }
  });

  const renderTabs = () => {
    stateTabRow.replaceChildren();
    const stateDefs = [
      { id: 'all', name: '全部状态 (' + fullItems.length + ')' },
      { id: 'installed', name: '已安装 (' + fullItems.filter((x) => x.installed).length + ')' },
      { id: 'uninstalled', name: '未安装 (' + fullItems.filter((x) => !x.installed).length + ')' },
      { id: 'update_available', name: '可升级 (' + fullItems.filter((x) => x.versionStatus === 'update_available').length + ')' },
      { id: 'upstream', name: '第三方上游 (' + fullItems.filter((x) => Boolean(x.upstream)).length + ')' },
      { id: 'local_only', name: '本地独有 (' + fullItems.filter((x) => x.source === 'local_only').length + ')' },
      { id: 'warn', name: '异常/告警 (' + fullItems.filter((x) => x.liveStatus === 'broken' || x.liveStatus === 'warn').length + ')' },
    ];
    stateDefs.forEach((d) => {
      const btn = makeActionBtn(d.name, d.id === selectedState ? 'is-active' : '', () => {
        selectedState = d.id;
        renderTabs();
        renderSections();
      });
      stateTabRow.appendChild(btn);
    });

    tabRow.replaceChildren();
    const counts = new Map();
    fullItems.forEach((it) => counts.set(it.category, (counts.get(it.category) || 0) + 1));

    const defs = [{ id: 'all', name: '全部分类 (' + fullItems.length + ')' }];
    allCategories.forEach((c) => {
      defs.push({ id: c.id, name: c.name + ' (' + (counts.get(c.id) || 0) + ')' });
    });

    defs.forEach((d) => {
      const btn = makeActionBtn(d.name, d.id === selectedCat ? 'is-active' : '', () => {
        selectedCat = d.id;
        renderTabs();
        renderSections();
      });
      tabRow.appendChild(btn);
    });

    compTabRow.replaceChildren();
    const compDefs = [
      { id: 'all', name: '全部构成 (' + fullItems.length + ')' },
      { id: 'native', name: '原生 (' + fullItems.filter((x) => itemMatchesComposition(x, 'native')).length + ')' },
      { id: 'mcp', name: 'MCP (' + fullItems.filter((x) => itemMatchesComposition(x, 'mcp')).length + ')' },
      { id: 'cli', name: 'CLI (' + fullItems.filter((x) => itemMatchesComposition(x, 'cli')).length + ')' },
      { id: 'sidecar', name: '子进程 Sidecar (' + fullItems.filter((x) => itemMatchesComposition(x, 'sidecar')).length + ')' },
      { id: 'proxy', name: '服务代理 (' + fullItems.filter((x) => itemMatchesComposition(x, 'proxy')).length + ')' },
      { id: 'ui-only', name: '纯界面 (' + fullItems.filter((x) => itemMatchesComposition(x, 'ui-only')).length + ')' },
    ];
    compDefs.forEach((d) => {
      const btn = makeActionBtn(d.name, d.id === selectedComp ? 'is-active' : '', () => {
        selectedComp = d.id;
        renderTabs();
        renderSections();
      });
      btn.dataset.compositionFilter = d.id;
      compTabRow.appendChild(btn);
    });
  };

  const renderCard = (item) => {
    const card = el('div', '');
    card.dataset.wf = 'frame';
    card.style.border = '1px solid var(--wf-border, var(--line))';
    card.style.padding = '14px';
    card.style.display = 'flex';
    card.style.flexDirection = 'column';
    card.style.justifyContent = 'space-between';
    card.style.gap = '10px';
    card.style.minWidth = '0';

    // Header: LED + Name + Status badge
    const head = el('div', '');
    head.style.display = 'flex';
    head.style.alignItems = 'center';
    head.style.justifyContent = 'space-between';
    head.style.gap = '8px';

    const left = el('div', '');
    left.style.display = 'flex';
    left.style.alignItems = 'center';
    left.style.gap = '8px';
    left.style.minWidth = '0';

    const ledCls = item.installed
      ? (item.enabled ? 'led state-ok is-lit' : 'led state-degraded')
      : 'led';
    left.appendChild(el('span', ledCls));
    const title = el('span', '', item.name);
    title.style.fontSize = '14px';
    title.style.color = 'var(--fg)';
    left.appendChild(title);

    const statusText = item.installed
      ? (item.enabled ? (item.core ? '已启用 · 核心' : '已启用') : '未启用')
      : '未安装';
    const statusEl = el('span', 'block-sub', statusText);
    statusEl.style.whiteSpace = 'nowrap';
    head.appendChild(left);
    head.appendChild(statusEl);

    // Meta line: id · version comparison · compat
    const compatLabel = item.compat && !item.compat.compatible ? '不兼容' : '兼容';
    const verStatusMap = {
      up_to_date: '已最新',
      update_available: '可升级',
      ahead: '本地较新',
      uninstalled: '未安装',
      local_only: '本地独有',
    };
    const verTag = verStatusMap[item.versionStatus] || '未知';
    const verText = item.installed
      ? (item.latestVersion
          ? `已装 v${item.installedVersion || item.version} / 市场 v${item.latestVersion} (${verTag})`
          : `已装 v${item.installedVersion || item.version} (${verTag})`)
      : `市场 v${item.latestVersion || item.version} (${verTag})`;
    const meta = el('div', 'setting-hint', `${item.id} · ${verText} · ${compatLabel}`);

    // Description
    const desc = el('div', '', item.description || '暂无说明');
    desc.style.fontSize = '12.5px';
    desc.style.lineHeight = '1.5';
    desc.style.color = 'var(--fg-2, var(--fg))';

    const compList = Array.isArray(item.composition) ? item.composition : [];
    const compRow = el('div', '');
    compRow.style.display = 'flex';
    compRow.style.flexWrap = 'wrap';
    compRow.style.gap = '6px';
    compList.forEach((c) => {
      const badge = el('span', 'tag', compositionLabel(c));
      badge.style.fontSize = '10.5px';
      badge.style.padding = '1px 6px';
      badge.style.border = '1px solid var(--line-strong)';
      badge.style.color = (c === 'mcp-stdio' || c === 'mcp-http')
        ? 'var(--led-hi)'
        : (c === 'cli' || c === 'sidecar')
          ? 'var(--warn)'
          : 'var(--fg-2)';
      compRow.appendChild(badge);
    });

    // Permissions + transparent installability & risk tier
    const riskLabel = item.riskTier === 'high' ? '高风险' : item.riskTier === 'medium' ? '中风险' : '低风险';
    const modeLabel = item.installMode === 'protected'
      ? '核心受保护'
      : item.installMode === 'bundled'
        ? '随发行包内置'
        : '可直装 ZIP';
    const permText = (item.permissions || []).length ? item.permissions.join(', ') : '无特殊权限';
    const distTag = item.distribution === 'full-bundle' ? ' · 完整版内置' : '';
    const compHintText = item.compositionHint ? ` · 构成提示：${item.compositionHint}` : '';
    const perms = el('div', 'setting-hint', `方式：${modeLabel}${distTag} · 风险：${riskLabel}${compHintText} · 权限：${permText}`);
    perms.style.wordBreak = 'break-all';

    const body = el('div', '');
    body.style.display = 'flex';
    body.style.flexDirection = 'column';
    body.style.gap = '6px';
    body.appendChild(head);
    body.appendChild(meta);
    if (compList.length > 0) body.appendChild(compRow);
    body.appendChild(desc);
    body.appendChild(perms);

    // Optional upstream attribution & safe update policy block (never bare shell auto-update)
    const upstream = item.upstream && typeof item.upstream === 'object' ? item.upstream : null;
    const safeRepo = upstream ? safeHttpsUrl(upstream.repo) : null;
    const policy = item.updatePolicy || 'manual';
    if (upstream) {
      const upBox = el('div', 'readout');
      upBox.style.marginTop = '4px';
      const parts = [upstream.name];
      if (upstream.version) parts.push('v' + upstream.version);
      if (upstream.license) parts.push(upstream.license);
      const upHead = el('div', 'readout-row');
      const upKey = el('span', 'ro-name', '上游来源');
      upKey.style.flex = '0 0 64px';
      const upVal = el('span', 'ro-addr', parts.join(' · '));
      upVal.style.flex = '1 1 auto';
      upVal.style.whiteSpace = 'normal';
      upHead.appendChild(upKey);
      upHead.appendChild(upVal);
      upBox.appendChild(upHead);

      const polRow = el('div', 'readout-row');
      const polKey = el('span', 'ro-name', '更新策略');
      polKey.style.flex = '0 0 64px';
      const polDetail = policy === 'external_managed'
        ? updatePolicyLabel(policy) + '（外部运行时独立维护，禁止控制台覆盖）'
        : policy === 'verified_zip'
          ? updatePolicyLabel(policy) + '（仅限校验 SHA-256 的官方 ZIP）'
          : updatePolicyLabel(policy) + '（人工比对上游变更后再同步）';
      const polVal = el('span', 'ro-addr', polDetail);
      polVal.style.flex = '1 1 auto';
      polVal.style.whiteSpace = 'normal';
      polRow.appendChild(polKey);
      polRow.appendChild(polVal);
      upBox.appendChild(polRow);

      if (upstream.notice) {
        const upNote = el('div', 'setting-hint', upstream.notice);
        upNote.style.padding = '4px 8px 2px';
        upNote.style.whiteSpace = 'normal';
        upBox.appendChild(upNote);
      }
      body.appendChild(upBox);
    }

    // Action bar with unmistakable native .tool-btn buttons
    const foot = el('div', '');
    foot.style.display = 'flex';
    foot.style.flexWrap = 'wrap';
    foot.style.alignItems = 'center';
    foot.style.gap = '8px';
    foot.style.paddingTop = '8px';
    foot.style.borderTop = '1px solid var(--line)';

    const isProtected = Boolean(item.core) || PROTECTED_IDS.has(item.id);
    if (item.installed) {
      if (item.enabled && isProtected) {
        const lockBtn = el('span', 'tool-btn', '核心受保护');
        lockBtn.setAttribute('aria-disabled', 'true');
        lockBtn.style.opacity = '0.6';
        foot.appendChild(lockBtn);
      } else {
        const toggleBtn = makeActionBtn(
          item.enabled ? '停用' : '启用',
          item.enabled ? '' : 'is-active',
          () => { void togglePlugin(item, toggleBtn); },
        );
        foot.appendChild(toggleBtn);
      }
      const targetHash = PAGE_HASH_MAP[item.id];
      if (item.enabled && targetHash && item.id !== 'marketplace') {
        foot.appendChild(makeActionBtn('打开页面', '', () => { openHash(targetHash); }));
      }
      if (safeRepo) {
        const repoLink = el('a', 'tool-btn', '上游项目');
        repoLink.href = safeRepo;
        repoLink.target = '_blank';
        repoLink.rel = 'noopener noreferrer';
        foot.appendChild(repoLink);
      }
      if (policy === 'verified_zip') {
        foot.appendChild(makeActionBtn('受控ZIP更新', '', () => { installInput.click(); }));
      }
      const offUp = officialUpdates.get(item.id);
      if (offUp && offUp.updateAvailable && !offUp.protected && offUp.updatePolicy !== 'external_managed') {
        const applyBtn = makeActionBtn(
          '校验更新 v' + offUp.latestVersion,
          '',
          () => { void applyVerifiedUpdate(offUp, applyBtn); },
        );
        foot.appendChild(applyBtn);
      }
      const dlLink = el('a', 'tool-btn', '下载 ZIP');
      dlLink.href = '/api/plugins/' + encodeURIComponent(item.id) + '/export';
      dlLink.download = item.id + '-v' + (item.installedVersion || item.version || '0.0.0') + '.zip';
      foot.appendChild(dlLink);
      if (!isProtected) {
        let confirmTimer = null;
        let armed = false;
        const uninstallBtn = makeActionBtn('卸载', '', async () => {
          if (!armed) {
            armed = true;
            uninstallBtn.textContent = '确认卸载';
            uninstallBtn.classList.add('is-danger');
            note.textContent = '再次点击「确认卸载」将停用并移入 user-data/plugin-trash/（可随时恢复）。';
            confirmTimer = setTimeout(() => {
              armed = false;
              uninstallBtn.textContent = '卸载';
              uninstallBtn.classList.remove('is-danger');
            }, 6000);
            return;
          }
          if (confirmTimer) clearTimeout(confirmTimer);
          armed = false;
          uninstallBtn.classList.remove('is-danger');
          const res = await postWithWriteGate(ctx, {
            pluginId: 'plugins',
            family: 'import',
            action: 'import',
            url: '/api/plugins/' + encodeURIComponent(item.id) + '/uninstall',
            body: {},
            buttonEl: uninstallBtn,
            lockKey: 'marketplace-uninstall-' + item.id,
            busyText: '卸载中…',
          });
          if (res.ok && res.data && res.data.ok) {
            note.textContent = '已卸载 ' + item.name + '（备份：' + (res.data.trashedTo || 'user-data/plugin-trash') + '）。';
            await inst.load(ctx);
          } else {
            uninstallBtn.textContent = '卸载';
            note.textContent = '卸载失败：' + (res.error || (res.data && res.data.error) || 'unknown');
          }
        });
        foot.appendChild(uninstallBtn);
      }
    } else if (item.installMode === 'protected') {
      const lockBtn = el('span', 'tool-btn', '核心受保护');
      lockBtn.setAttribute('aria-disabled', 'true');
      lockBtn.style.opacity = '0.6';
      foot.appendChild(lockBtn);
      foot.appendChild(el('span', 'setting-hint', '受保护组件，禁止 ZIP 覆盖'));
    } else if (item.installMode === 'bundled') {
      foot.appendChild(el('span', 'setting-hint', '随完整版内置（含脚本/sidecar），请使用官方发行包安装'));
      if (safeRepo) {
        const repoLink = el('a', 'tool-btn', '上游项目');
        repoLink.href = safeRepo;
        repoLink.target = '_blank';
        repoLink.rel = 'noopener noreferrer';
        foot.appendChild(repoLink);
      }
    } else {
      if (item.repo || item.downloadUrl) {
        const ghCardBtn = makeActionBtn('从 GitHub 安装', 'is-active', () => {
          void installFromGithub(ctx, { pluginId: item.id, buttonEl: ghCardBtn });
        });
        foot.appendChild(ghCardBtn);
      }
      foot.appendChild(makeActionBtn('导入 ZIP 安装', item.repo || item.downloadUrl ? '' : 'is-active', () => { installInput.click(); }));
      if (safeRepo) {
        const repoLink = el('a', 'tool-btn', '上游项目');
        repoLink.href = safeRepo;
        repoLink.target = '_blank';
        repoLink.rel = 'noopener noreferrer';
        foot.appendChild(repoLink);
      }
      foot.appendChild(el('span', 'setting-hint', '支持官方独立 ZIP 校验安装'));
    }

    card.appendChild(body);
    card.appendChild(foot);
    return card;
  };

  const renderSections = () => {
    const q = (search.value || '').trim().toLowerCase();
    const filtered = fullItems.filter((it) => {
      if (selectedCat !== 'all' && it.category !== selectedCat) return false;
      if (!itemMatchesComposition(it, selectedComp)) return false;
      if (selectedState === 'installed' && !it.installed) return false;
      if (selectedState === 'uninstalled' && it.installed) return false;
      if (selectedState === 'update_available' && it.versionStatus !== 'update_available') return false;
      if (selectedState === 'upstream' && !it.upstream) return false;
      if (selectedState === 'local_only' && it.source !== 'local_only') return false;
      if (selectedState === 'warn' && it.liveStatus !== 'broken' && it.liveStatus !== 'warn') return false;
      if (!q) return true;
      const upName = it.upstream && it.upstream.name ? it.upstream.name : '';
      const compText = Array.isArray(it.composition)
        ? it.composition.map((c) => c + ' ' + compositionLabel(c)).join(' ')
        : '';
      const hay = [it.id, it.name, it.description, it.category, it.versionStatus, upName, it.updatePolicy || '', compText].join(' ').toLowerCase();
      return hay.includes(q);
    });

    toolBlk.rightEl.textContent = '显示 ' + filtered.length + ' / ' + fullItems.length + ' 项';
    sectionsHost.replaceChildren();

    if (!filtered.length) {
      const emptyBlk = makeBlock('无匹配结果', '0 项');
      emptyBlk.body.appendChild(el('div', 'setting-hint', '没有符合当前关键词或分类的插件，请调整筛选条件。'));
      sectionsHost.appendChild(emptyBlk.block);
      return;
    }

    const grouped = new Map();
    filtered.forEach((it) => {
      const arr = grouped.get(it.category) || [];
      arr.push(it);
      grouped.set(it.category, arr);
    });

    const catOrder = allCategories.length
      ? allCategories
      : Array.from(grouped.keys()).map((id) => ({ id, name: id }));

    catOrder.forEach((cat) => {
      const items = grouped.get(cat.id);
      if (!items || !items.length) return;
      const onCount = items.filter((x) => x.installed && x.enabled).length;
      const blk = makeBlock(cat.name, onCount + ' / ' + items.length + ' 已启用');
      const grid = el('div', '');
      grid.style.display = 'grid';
      grid.style.gridTemplateColumns = 'repeat(auto-fill, minmax(320px, 1fr))';
      grid.style.gap = '12px';
      items.forEach((item) => grid.appendChild(renderCard(item)));
      blk.body.appendChild(grid);
      sectionsHost.appendChild(blk.block);
    });
  };

  const load = async (activeCtx) => {
    const c = activeCtx || ctx;
    if (!c || !c.api || typeof c.api.get !== 'function') {
      note.textContent = '接口通道未就绪';
      return;
    }
    try {
      const data = await c.api.get('/api/marketplace/index?category=all&q=');
      if (!data || data.ok === false) {
        note.textContent = (data && data.error) || '读取注册表失败';
        return;
      }
      allCategories = Array.isArray(data.categories) ? data.categories : [];
      fullItems = Array.isArray(data.items) ? data.items : [];
      const st = data.stats || {};

      const totalN = st.total ?? fullItems.length;
      const enabledN = st.enabled ?? fullItems.filter((x) => x.installed && x.enabled).length;
      const disabledN = st.disabled ?? fullItems.filter((x) => x.installed && !x.enabled).length;
      const availN = st.uninstalled ?? fullItems.filter((x) => !x.installed).length;
      const updateN = st.updateAvailable ?? fullItems.filter((x) => x.versionStatus === 'update_available').length;
      const localN = st.localOnly ?? fullItems.filter((x) => x.source === 'local_only').length;
      const warnN = st.brokenOrWarn ?? fullItems.filter((x) => x.liveStatus === 'broken' || x.liveStatus === 'warn').length;
      const upstreamN = st.upstreamBacked ?? fullItems.filter((x) => Boolean(x.upstream)).length;

      kpiTotal.num.textContent = String(totalN);
      kpiEnabled.num.textContent = String(enabledN);
      kpiDisabled.num.textContent = String(disabledN);
      kpiAvailable.num.textContent = String(availN);
      kpiUpdates.num.textContent = String(updateN);
      kpiLocal.num.textContent = String(localN);
      kpiWarn.num.textContent = String(warnN);
      guideBlk.rightEl.textContent = `总计 ${totalN} · 已装 ${enabledN + disabledN} · 未装 ${availN} · 可升级 ${updateN} · 上游 ${upstreamN} · 更新于 ${data.updatedAt || '-'}`;
      note.textContent = '已汇总所有市场登记与本地独有插件；支持按状态/分类筛选、版本对比、一键启停与重新扫描。';

      renderTabs();
      renderSections();
    } catch (err) {
      note.textContent = '加载失败：' + (err && err.message ? err.message : String(err));
    }
  };

  search.addEventListener('input', () => { renderSections(); });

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
