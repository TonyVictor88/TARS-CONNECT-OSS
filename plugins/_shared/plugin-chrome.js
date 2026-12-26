/**
 * Universal Plugin Control Chrome (`plugins/_shared/plugin-chrome.js`).
 * Mounted centrally by the shell (`ui/app.js`) above every business plugin page so all
 * 24+ built-in and third-party plugins inherit unified status, lifecycle, service, and
 * upstream/update controls without mutating the frozen 9-member PluginCtx or editing
 * each plugin's `ui.js`.
 *
 * Strict compliance:
 *  - Zero innerHTML / outerHTML / insertAdjacentHTML / document.write
 *  - Zero bare #hex / numeric rgba() / purple / empty catch {} / window.confirm
 *  - Zero raw /api/tokens calls (all write actions go through write-client.js)
 *  - Zero background polling (reuses shell state.plugins; fetches services/updates on demand)
 */

'use strict';

import { postWithWriteGate, createInlineConfirm } from './write-client.js';

export const SHELL_EXCLUDED_PLUGIN_IDS = new Set([
  'overview',
  'marketplace',
  'plugins',
  'contract',
  'console',
]);

/* 这些内置页面已原生通过 ctx.actions.render 自带完整的状态灯与服务启停条，
   顶栏不再重复画第二套启动/停止/重启按钮或重型状态框。 */
export const NATIVE_SERVICE_BAR_PLUGINS = new Set([
  'vivian',
  'snowluma',
  'monitor',
  'tts',
  'bridge',
  'guardian',
]);

export const UPDATE_POLICY_TEXT = Object.freeze({
  verified_zip: '官方校验 ZIP',
  external_managed: '外部托管',
  manual: '手动核对',
});

export function safeHttpsUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function shouldMountPluginChrome(pluginOrId) {
  if (pluginOrId && typeof pluginOrId === 'object') {
    const id = String(pluginOrId.id || '').trim();
    if (!id || SHELL_EXCLUDED_PLUGIN_IDS.has(id)) return false;
    if (pluginOrId.chrome && pluginOrId.chrome.hide === true) return false;
    return true;
  }
  const id = String(pluginOrId || '').trim();
  return Boolean(id) && !SHELL_EXCLUDED_PLUGIN_IDS.has(id);
}

/**
 * Pure capability descriptor derived strictly from plugin manifest metadata + optional live
 * service row from `/api/system/services`. Never invents fake buttons for undeclared actions.
 */
export function describePluginChromeModel(plugin, serviceRow = null) {
  const p = plugin && typeof plugin === 'object' ? plugin : {};
  const id = String(p.id || '').trim();
  const isProtected = p.protected === true || id === 'plugins' || id === 'contract';
  const enabled = p.enabled !== false;
  const status = String(p.status || (enabled ? 'ok' : 'disabled'));
  const version = String(p.version || '1.0.0');
  const updatePolicy = (p.updatePolicy === 'verified_zip' || p.updatePolicy === 'external_managed')
    ? p.updatePolicy
    : 'manual';

  const upRaw = p.upstream && typeof p.upstream === 'object' ? p.upstream : null;
  const upUrl = upRaw ? safeHttpsUrl(upRaw.repo) : null;
  const upstream = upRaw && upRaw.name
    ? {
      name: String(upRaw.name),
      version: upRaw.version ? String(upRaw.version) : '',
      license: upRaw.license ? String(upRaw.license) : '',
      notice: upRaw.notice ? String(upRaw.notice) : '',
      repoUrl: upUrl,
    }
    : null;

  const hasManagedService = Boolean(
    serviceRow
    && typeof serviceRow === 'object'
    && serviceRow.ownerPlugin === id
    && typeof serviceRow.tokenFamily === 'string'
    && serviceRow.tokenFamily
    && serviceRow.mode !== 'external',
  );

  const rawActions = serviceRow && Array.isArray(serviceRow.actions) ? serviceRow.actions : [];
  const actionPath = (actId) => {
    const found = rawActions.find((a) => a && a.id === actId && typeof a.path === 'string' && a.path);
    return found ? found.path : '';
  };
  const fallbackRoute = serviceRow && typeof serviceRow.route === 'string' && serviceRow.route ? serviceRow.route : '';
  const service = hasManagedService
    ? {
      id: String(serviceRow.id || id),
      up: serviceRow.up === true,
      port: serviceRow.port != null
        ? String(serviceRow.port)
        : (Array.isArray(serviceRow.ports) && serviceRow.ports.length ? serviceRow.ports.join('/') : ''),
      ownerPlugin: String(serviceRow.ownerPlugin),
      tokenFamily: String(serviceRow.tokenFamily),
      route: fallbackRoute || actionPath('start') || actionPath('stop') || actionPath('restart'),
      startPath: actionPath('start') || fallbackRoute,
      stopPath: actionPath('stop') || actionPath('shutdown') || fallbackRoute,
      restartPath: actionPath('restart') || fallbackRoute,
    }
    : null;
  const hasNativeServiceBar = Boolean(
    (p.chrome && p.chrome.nativeServiceBar === true)
    || NATIVE_SERVICE_BAR_PLUGINS.has(id),
  );

  return {
    id,
    name: String(p.name || id),
    version,
    enabled,
    status,
    isProtected,
    updatePolicy,
    updatePolicyLabel: UPDATE_POLICY_TEXT[updatePolicy] || UPDATE_POLICY_TEXT.manual,
    upstream,
    service,
    hasNativeServiceBar,
    showChromeServiceButtons: Boolean(service && service.route && !hasNativeServiceBar),
    canDisable: !isProtected && enabled,
    canReload: enabled,
    canCheckZipUpdate: !isProtected && updatePolicy === 'verified_zip',
  };
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
}

function noteWarn(scope, err) {
  if (typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn('[plugin-chrome:' + scope + ']', err && err.message ? err.message : String(err));
  }
}

export async function mountPluginChrome(hostEl, options) {
  const { plugin, ctx, onRefresh, onDisabled } = options || {};
  if (!hostEl || !plugin || !shouldMountPluginChrome(plugin)) return null;

  let serviceRow = null;
  try {
    if (ctx && ctx.api && typeof ctx.api.get === 'function') {
      const svcRes = await ctx.api.get('/api/system/services', { timeoutMs: 4000 });
      const rows = svcRes && Array.isArray(svcRes.services) ? svcRes.services : [];
      serviceRow = rows.find((s) => s && s.ownerPlugin === plugin.id) || null;
    }
  } catch (err) {
    noteWarn('services-probe', err);
  }

  const model = describePluginChromeModel(plugin, serviceRow);
  const bar = el('div', 'plugin-chrome-bar');
  bar.dataset.pluginId = model.id;

  const left = el('div', 'plugin-chrome-meta');
  if (!model.hasNativeServiceBar) {
    const ledCls = !model.enabled
      ? 'state-unknown'
      : (model.service
        ? (model.service.up ? 'state-ok' : 'state-degraded')
        : (model.status === 'ok' ? 'state-ok' : 'state-degraded'));
    const led = el('span', 'led ' + ledCls);
    const stateLabel = !model.enabled
      ? '已停用'
      : (model.service
        ? (model.service.up
          ? '运行中' + (model.service.port ? ' (:' + model.service.port + ')' : '')
          : '插件已启用 · 服务待命' + (model.service.port ? ' (:' + model.service.port + ')' : ''))
        : (model.isProtected ? '核心底座 · 受保护运行' : '插件已启用'));
    left.appendChild(led);
    left.appendChild(el('span', 'plugin-chrome-state', stateLabel));
  }
  const verEl = el('span', 'plugin-chrome-pill', 'v' + model.version);
  const polEl = el(
    'span',
    'plugin-chrome-pill',
    model.isProtected ? '核心保护' : model.updatePolicyLabel,
  );
  left.appendChild(verEl);
  left.appendChild(polEl);

  if (model.upstream) {
    const upParts = [model.upstream.name];
    if (model.upstream.version) upParts.push('v' + model.upstream.version);
    if (model.upstream.license) upParts.push(model.upstream.license);
    if (model.upstream.repoUrl) {
      const link = document.createElement('a');
      link.className = 'plugin-chrome-link';
      link.href = model.upstream.repoUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '上游：' + upParts.join(' · ') + ' ↗';
      left.appendChild(link);
    } else {
      left.appendChild(el('span', 'plugin-chrome-pill', '上游：' + upParts.join(' · ')));
    }
  }

  const right = el('div', 'plugin-chrome-actions');
  const notice = el('div', 'plugin-chrome-notice');
  notice.hidden = true;
  const noticeText = el('span', 'plugin-chrome-notice-text', '');
  const noticeClose = el('button', 'tool-btn', '收起');
  noticeClose.type = 'button';
  noticeClose.addEventListener('click', () => { notice.hidden = true; });
  notice.appendChild(noticeText);
  notice.appendChild(noticeClose);

  const showNotice = (text, tone) => {
    noticeText.textContent = String(text || '');
    notice.dataset.tone = tone || 'info';
    notice.hidden = false;
  };

  const confirmSlot = el('div', 'plugin-chrome-confirm');

  // 1. Service start / stop / restart (ONLY when plugin has a managed service and lacks its own native bar)
  if (model.showChromeServiceButtons && model.service) {
    const svc = model.service;
    const runSvc = async (action, urlPath, label, buttonEl) => {
      if (!urlPath) return;
      showNotice(label + '中…', 'info');
      const res = await postWithWriteGate(ctx, {
        pluginId: svc.ownerPlugin,
        family: svc.tokenFamily,
        action,
        url: urlPath,
        body: { action },
        buttonEl,
        lockKey: 'chrome:svc:' + svc.id + ':' + action,
        timeoutMs: 30_000,
        busyText: label + '中…',
      });
      if (!res.ok) {
        showNotice(label + '失败：' + (res.error || 'request_failed'), 'err');
        return;
      }
      showNotice(label + '已完成，正在刷新状态…', 'ok');
      if (typeof onRefresh === 'function') onRefresh();
    };

    if (!svc.up && svc.startPath) {
      const startBtn = el('button', 'tool-btn is-active', '启动服务');
      startBtn.type = 'button';
      startBtn.addEventListener('click', () => { void runSvc('start', svc.startPath, '启动服务', startBtn); });
      right.appendChild(startBtn);
    } else if (svc.up) {
      if (svc.restartPath) {
        const restartBtn = el('button', 'tool-btn', '重启服务');
        restartBtn.type = 'button';
        createInlineConfirm(restartBtn, { confirmText: '再点确认重启', ttlMs: 4000 }).onClick(() => {
          void runSvc('restart', svc.restartPath, '重启服务', restartBtn);
        });
        right.appendChild(restartBtn);
      }
      if (svc.stopPath) {
        const stopBtn = el('button', 'tool-btn is-danger', '停止服务');
        stopBtn.type = 'button';
        createInlineConfirm(stopBtn, { confirmText: '再点确认停止', ttlMs: 4000 }).onClick(() => {
          void runSvc('stop', svc.stopPath, '停止服务', stopBtn);
        });
        right.appendChild(stopBtn);
      }
    }
  }

  // 2. Controlled update / upstream policy button
  if (model.canCheckZipUpdate) {
    const updBtn = el('button', 'tool-btn', '检查更新');
    updBtn.type = 'button';
    updBtn.addEventListener('click', async () => {
      updBtn.disabled = true;
      confirmSlot.replaceChildren();
      showNotice('正在检查官方校验 ZIP 更新清单…', 'info');
      try {
        const chk = await ctx.api.get('/api/plugins/updates/check', { timeoutMs: 12_000 });
        const list = chk && Array.isArray(chk.plugins) ? chk.plugins : [];
        const hit = list.find((it) => it && it.id === model.id);
        if (!hit || !hit.updateAvailable) {
          showNotice('当前已是官方最新版本（v' + model.version + '）。', 'ok');
        } else {
          const row = el('div', 'plugin-chrome-notice');
          row.dataset.tone = 'info';
          row.appendChild(el('span', 'plugin-chrome-notice-text',
            '发现官方校验更新 v' + String(hit.latestVersion || '?') + '（自动备份并校验 SHA-256）'));
          const applyBtn = el('button', 'tool-btn is-active', '确认升级');
          applyBtn.type = 'button';
          applyBtn.addEventListener('click', async () => {
            const applyRes = await postWithWriteGate(ctx, {
              pluginId: 'plugins',
              family: 'plugins',
              action: 'install',
              url: '/api/plugins/updates/apply',
              body: { id: model.id },
              buttonEl: applyBtn,
              lockKey: 'chrome:update:' + model.id,
              timeoutMs: 45_000,
              busyText: '升级中…',
            });
            confirmSlot.replaceChildren();
            if (!applyRes.ok) {
              showNotice('升级失败：' + (applyRes.error || 'apply_failed'), 'err');
            } else {
              showNotice('已完成受控升级，正在刷新插件状态…', 'ok');
              if (typeof onRefresh === 'function') onRefresh();
            }
          });
          const cancelBtn = el('button', 'tool-btn', '取消');
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => { confirmSlot.replaceChildren(); });
          row.appendChild(applyBtn);
          row.appendChild(cancelBtn);
          confirmSlot.appendChild(row);
        }
      } catch (err) {
        noteWarn('update-check', err);
        showNotice('检查更新失败：' + (err && err.message ? err.message : 'network_error'), 'err');
      } finally {
        updBtn.disabled = false;
      }
    });
    right.appendChild(updBtn);
  } else if (model.upstream) {
    const polBtn = el('button', 'tool-btn', '更新策略');
    polBtn.type = 'button';
    polBtn.addEventListener('click', () => {
      const tip = model.updatePolicy === 'external_managed'
        ? '外部托管组件：由外部运行时独立维护，控制台禁止覆盖；请通过上游项目仓库按说明升级。'
        : '手动核对组件：请先核对上游变更与兼容说明，再通过官方检验渠道同步（禁止盲跑 git pull / pip -U）。';
      showNotice(model.upstream.notice ? (tip + ' ' + model.upstream.notice) : tip, 'info');
    });
    right.appendChild(polBtn);
  }

  // 3. Plugin hot reload (diagnostic read-only POST, matching plugins/plugins/ui.js)
  if (model.canReload) {
    const reloadBtn = el('button', 'tool-btn', '重载插件');
    reloadBtn.type = 'button';
    reloadBtn.addEventListener('click', async () => {
      reloadBtn.disabled = true;
      showNotice('正在热重载 ' + model.id + '…', 'info');
      try {
        const resp = await ctx.api.post('/api/plugins/' + encodeURIComponent(model.id) + '/reload', {}, {
          timeoutMs: 30_000,
          passthroughErrors: true,
        });
        if (!resp || resp.ok === false) {
          showNotice('重载失败：' + String((resp && (resp.detail || resp.error)) || 'reload_failed'), 'err');
        } else {
          showNotice('插件 ' + model.id + ' 已热重载。', 'ok');
          if (typeof onRefresh === 'function') onRefresh();
        }
      } catch (err) {
        noteWarn('reload', err);
        showNotice('重载异常：' + (err && err.message ? err.message : 'request_failed'), 'err');
      } finally {
        reloadBtn.disabled = false;
      }
    });
    right.appendChild(reloadBtn);
  }

  // 4. Disable (locked for protected core plugins)
  if (model.isProtected) {
    const lockBtn = el('button', 'tool-btn', '核心保护');
    lockBtn.type = 'button';
    lockBtn.disabled = true;
    lockBtn.title = '受保护核心底座，不可停用';
    right.appendChild(lockBtn);
  } else if (model.canDisable) {
    const disBtn = el('button', 'tool-btn', '停用');
    disBtn.type = 'button';
    createInlineConfirm(disBtn, { confirmText: '再点确认停用', ttlMs: 4000 }).onClick(async () => {
      const res = await postWithWriteGate(ctx, {
        pluginId: model.id,
        family: 'enabled',
        action: 'disable',
        url: '/api/plugins/' + encodeURIComponent(model.id) + '/enabled',
        body: { enabled: false },
        buttonEl: disBtn,
        lockKey: 'chrome:disable:' + model.id,
        timeoutMs: 20_000,
        busyText: '停用中…',
      });
      if (!res.ok) {
        showNotice('停用失败：' + (res.error || 'disable_failed'), 'err');
        return;
      }
      if (typeof onDisabled === 'function') onDisabled(model.id);
    });
    right.appendChild(disBtn);
  }

  const topRow = el('div', 'plugin-chrome-row');
  topRow.appendChild(left);
  topRow.appendChild(right);
  bar.appendChild(topRow);
  bar.appendChild(confirmSlot);
  bar.appendChild(notice);
  hostEl.replaceChildren(bar);
  return { bar, model };
}

export const __pure = {
  SHELL_EXCLUDED_PLUGIN_IDS,
  UPDATE_POLICY_TEXT,
  safeHttpsUrl,
  shouldMountPluginChrome,
  describePluginChromeModel,
};
