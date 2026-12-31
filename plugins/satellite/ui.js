// SPDX-License-Identifier: MIT
'use strict';

import { postWithWriteGate } from '../_shared/write-client.js';

/**
 * satellite · 跨端卫星网关管理面板
 * 遵循 W214/W38 卫生门禁：零 innerHTML、零裸 #hex/rgba、零空 catch、零裸 /api/tokens。
 */

function makeBlock(ui, titleText) {
  const sec = ui.el('section', 'panel-block sat-block');
  sec.style.cssText = 'display:flex;flex-direction:column;gap:10px;padding:14px 16px;margin-bottom:12px;background:var(--bg-2);border:1px solid var(--line);';
  const title = ui.el('div', 'block-title', titleText);
  title.style.cssText = 'font-size:12px;font-weight:600;color:var(--led-hi);letter-spacing:0.06em;';
  sec.appendChild(title);
  return sec;
}

function makeBtn(ui, label, accent) {
  const btn = ui.el('button', 'sl-btn', label);
  btn.type = 'button';
  btn.style.cssText = accent
    ? 'padding:4px 10px;font-size:12px;cursor:pointer;border:1px solid var(--led);background:color-mix(in srgb, var(--led) 14%, transparent);color:var(--led-hi);'
    : 'padding:4px 10px;font-size:12px;cursor:pointer;border:1px solid var(--line);background:var(--bg);color:var(--fg);';
  return btn;
}

function fmtTime(ts) {
  if (!ts) return '—';
  try {
    return new Date(Number(ts)).toLocaleTimeString('zh-CN', { hour12: false });
  } catch (err) {
    void err;
    return '—';
  }
}

export default {
  stage: 'now',
  render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'sat-page');
    root.style.cssText = 'padding:12px 16px;color:var(--fg);font-size:12.5px;';

    const pairBlock = makeBlock(ui, '卫星配对与跨端接入');
    const rowTop = ui.el('div', 'sat-pair-row');
    rowTop.style.cssText = 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;';
    const btnMint = makeBtn(ui, '生成 6 位配对码', true);
    const codeBadge = ui.el('span', 'sat-code', '暂无有效配对码');
    codeBadge.style.cssText = 'padding:3px 8px;border:1px solid var(--line);background:var(--bg);color:var(--fg-2);font-family:monospace;';
    const linkPwa = ui.el('a', 'see-jump-chat', '打开本机 PWA 菱形浮窗');
    linkPwa.href = '/satellite.html';
    linkPwa.target = '_blank';
    linkPwa.rel = 'noopener noreferrer';
    linkPwa.style.cssText = 'color:var(--led);text-decoration:none;font-size:12px;';
    rowTop.appendChild(btnMint);
    rowTop.appendChild(codeBadge);
    rowTop.appendChild(linkPwa);
    pairBlock.appendChild(rowTop);

    const hintEl = ui.el('div', 'sat-hint', '');
    hintEl.style.cssText = 'font-size:11.5px;color:var(--fg-3);font-family:monospace;white-space:pre-wrap;word-break:break-all;';
    pairBlock.appendChild(hintEl);
    root.appendChild(pairBlock);

    const listBlock = makeBlock(ui, '已配对卫星终端');
    const listWrap = ui.el('div', 'sat-list');
    listWrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;';
    listBlock.appendChild(listWrap);
    root.appendChild(listBlock);

    const statusLine = ui.el('div', 'sat-status', '');
    statusLine.style.cssText = 'font-size:11.5px;color:var(--fg-3);';
    root.appendChild(statusLine);

    async function callAdmin(body) {
      return postWithWriteGate(ctx, {
        pluginId: 'satellite',
        family: 'satellite',
        action: 'admin',
        url: '/api/satellite/admin',
        body,
      });
    }

    function paint(snap) {
      const pairing = snap && snap.pairing;
      if (pairing && pairing.active && pairing.code) {
        codeBadge.textContent = '配对码: ' + pairing.code + ' (至 ' + fmtTime(pairing.expiresAt) + ')';
        codeBadge.style.borderColor = 'var(--ok)';
        codeBadge.style.color = 'var(--ok)';
      } else {
        codeBadge.textContent = '暂无有效配对码';
        codeBadge.style.borderColor = 'var(--line)';
        codeBadge.style.color = 'var(--fg-2)';
      }

      const lanText = Array.isArray(snap && snap.lanUrls) && snap.lanUrls.length > 0
        ? '局域网/组网 PWA: ' + snap.lanUrls.join('  |  ')
        : '局域网/组网 PWA: ' + (snap && snap.localUrl ? snap.localUrl : '/satellite.html');
      const cliText = snap && snap.cliHint ? '\nMac/Win CLI: ' + snap.cliHint : '';
      hintEl.textContent = lanText + cliText;

      while (listWrap.firstChild) listWrap.removeChild(listWrap.firstChild);
      const sats = Array.isArray(snap && snap.satellites) ? snap.satellites : [];
      if (sats.length === 0) {
        const empty = ui.el('div', 'sat-empty', '尚未配对任何卫星端。在办公室 Mac 或手机浏览器打开上方链接输入配对码即可接入家里主脑。');
        empty.style.cssText = 'color:var(--fg-3);font-size:12px;';
        listWrap.appendChild(empty);
        return;
      }

      for (const sat of sats) {
        const card = ui.el('div', 'sat-card');
        card.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:10px 12px;border:1px solid var(--line);background:var(--bg);';
        const head = ui.el('div', 'sat-card-head');
        head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;';
        const title = ui.el('span', 'sat-name', (sat.online ? '[在线] ' : '[离线] ') + sat.name + ' (' + sat.platform + ')');
        title.style.color = sat.online ? 'var(--ok)' : 'var(--fg-2)';
        const btnRevoke = makeBtn(ui, '吊销', false);
        btnRevoke.style.borderColor = 'var(--err)';
        btnRevoke.style.color = 'var(--err)';
        btnRevoke.addEventListener('click', () => {
          void callAdmin({ action: 'revoke', id: sat.id }).then(() => refresh()).catch((err) => {
            statusLine.textContent = '吊销失败: ' + String(err && err.message ? err.message : err);
          });
        });
        head.appendChild(title);
        head.appendChild(btnRevoke);
        card.appendChild(head);

        const meta = ui.el('div', 'sat-meta', '活跃窗口: ' + (sat.activeApp ? sat.activeApp + ' — ' : '') + (sat.activeWindow || '未上报') + ' · 最近心跳 ' + fmtTime(sat.lastSeenAt));
        meta.style.cssText = 'font-size:11.5px;color:var(--fg-3);';
        card.appendChild(meta);

        const permsRow = ui.el('div', 'sat-perms');
        permsRow.style.cssText = 'display:flex;gap:12px;flex-wrap:wrap;font-size:11.5px;color:var(--fg-2);';
        for (const [key, label] of [
          ['chat', '对话'],
          ['hud', '浮窗同步'],
          ['screenPush', '允许推屏'],
          ['timelinePush', '记入时间轴'],
        ]) {
          const lbl = ui.el('label', 'sat-perm-item');
          lbl.style.cssText = 'display:inline-flex;align-items:center;gap:4px;cursor:pointer;';
          const chk = ui.el('input');
          chk.type = 'checkbox';
          chk.checked = Boolean(sat.permissions && sat.permissions[key]);
          chk.addEventListener('change', () => {
            const patch = {};
            patch[key] = chk.checked;
            void callAdmin({ action: 'set-permissions', id: sat.id, permissions: patch }).then(() => refresh()).catch((err) => {
              statusLine.textContent = '更新权限失败: ' + String(err && err.message ? err.message : err);
            });
          });
          lbl.appendChild(chk);
          lbl.appendChild(document.createTextNode(label));
          permsRow.appendChild(lbl);
        }
        card.appendChild(permsRow);
        listWrap.appendChild(card);
      }
    }

    async function refresh() {
      try {
        const data = ctx && ctx.api && typeof ctx.api.get === 'function'
          ? await ctx.api.get('/api/satellite/status')
          : await fetch('/api/satellite/status').then((r) => (r.ok ? r.json() : null));
        if (data && data.ok) {
          paint(data);
          statusLine.textContent = '已刷新 · 时间轴状态: ' + (data.timelineEnabled ? '已开启 (' + data.timelineCount + ' 条)' : '默认关闭');
        }
      } catch (err) {
        statusLine.textContent = '读取卫星状态失败: ' + String(err && err.message ? err.message : err);
      }
    }

    btnMint.addEventListener('click', () => {
      statusLine.textContent = '正在生成配对码…';
      void callAdmin({ action: 'mint-code' }).then(() => refresh()).catch((err) => {
        statusLine.textContent = '生成失败: ' + String(err && err.message ? err.message : err);
      });
    });

    void refresh();
    return root;
  },
};
