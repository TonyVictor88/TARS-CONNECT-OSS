// SPDX-License-Identifier: MIT
'use strict';

import { postWithWriteGate } from '../_shared/write-client.js';

/**
 * mcp-bridge · 标准 MCP Server 动态接入面板
 * 遵循 W214/W38 卫生门禁：零 innerHTML、零裸 #hex/rgba、零空 catch、零裸 /api/tokens。
 */

function makeBlock(ui, titleText) {
  const sec = ui.el('section', 'panel-block mcpb-block');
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

export default {
  stage: 'now',
  render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'mcpb-page');
    root.style.cssText = 'padding:12px 16px;color:var(--fg);font-size:12.5px;';

    const addBlock = makeBlock(ui, '接入标准 MCP Server（受动作闸与熔断保护）');
    const form = ui.el('div', 'mcpb-form');
    form.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;';
    const inId = ui.el('input', 'tars-input');
    inId.placeholder = 'id（如 fs-notes）';
    inId.style.cssText = 'width:120px;padding:5px 8px;';
    const inName = ui.el('input', 'tars-input');
    inName.placeholder = '显示名称';
    inName.style.cssText = 'width:120px;padding:5px 8px;';
    const selTrans = ui.el('select', 'sl-select');
    const optStdio = ui.el('option', '', 'stdio');
    optStdio.value = 'stdio';
    const optHttp = ui.el('option', '', 'http');
    optHttp.value = 'http';
    selTrans.appendChild(optStdio);
    selTrans.appendChild(optHttp);
    const inTarget = ui.el('input', 'tars-input');
    inTarget.placeholder = 'stdio 命令（如 npx -y @modelcontextprotocol/server-memory）或 https/loopback URL';
    inTarget.style.cssText = 'flex:1 1 260px;padding:5px 8px;';
    const btnAdd = makeBtn(ui, '添加并保存', true);
    const btnCorePreset = makeBtn(ui, '一键挂载内置 TARS Core MCP', false);
    btnCorePreset.style.borderColor = 'var(--led)';
    btnCorePreset.style.color = 'var(--led-hi)';
    form.appendChild(inId);
    form.appendChild(inName);
    form.appendChild(selTrans);
    form.appendChild(inTarget);
    form.appendChild(btnAdd);
    form.appendChild(btnCorePreset);
    addBlock.appendChild(form);
    root.appendChild(addBlock);

    const listBlock = makeBlock(ui, '已接入 MCP 服务与工具目录');
    const listWrap = ui.el('div', 'mcpb-list');
    listWrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;';
    listBlock.appendChild(listWrap);
    root.appendChild(listBlock);

    const statusLine = ui.el('div', 'mcpb-status', '');
    statusLine.style.cssText = 'font-size:11.5px;color:var(--fg-3);';
    root.appendChild(statusLine);

    async function callManage(body) {
      return postWithWriteGate(ctx, {
        pluginId: 'mcp-bridge',
        family: 'mcp-bridge',
        action: 'manage',
        url: '/api/mcp-bridge/manage',
        body,
      });
    }

    function paint(snap) {
      while (listWrap.firstChild) listWrap.removeChild(listWrap.firstChild);
      const servers = Array.isArray(snap && snap.servers) ? snap.servers : [];
      if (servers.length === 0) {
        const empty = ui.el('div', 'mcpb-empty', '尚未挂载任何 MCP Server。添加后自动按 read/write/exec/network 分级并受安全熔断管控。');
        empty.style.cssText = 'color:var(--fg-3);font-size:12px;';
        listWrap.appendChild(empty);
        return;
      }

      for (const st of servers) {
        const cfg = st.config;
        const card = ui.el('div', 'mcpb-card');
        card.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:10px 12px;border:1px solid var(--line);background:var(--bg);';
        const head = ui.el('div', 'mcpb-head');
        head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;';
        const title = ui.el('span', 'mcpb-name', (st.online ? '[在线] ' : '[待探测] ') + cfg.name + ' (' + cfg.id + ' · ' + cfg.transport + ')');
        title.style.color = st.online ? 'var(--ok)' : 'var(--fg-2)';

        const btns = ui.el('div', 'mcpb-btns');
        btns.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;';
        const btnProbe = makeBtn(ui, '探测工具', false);
        btnProbe.addEventListener('click', () => {
          statusLine.textContent = '正在探测 ' + cfg.id + '…';
          void callManage({ action: 'probe', id: cfg.id }).then(() => refresh()).catch((err) => {
            statusLine.textContent = '探测失败: ' + String(err && err.message ? err.message : err);
          });
        });
        const btnLock = makeBtn(ui, cfg.readOnlyOnly ? '已锁只读' : '允许写入', false);
        btnLock.style.borderColor = cfg.readOnlyOnly ? 'var(--ok)' : 'var(--warn)';
        btnLock.addEventListener('click', () => {
          void callManage({ action: 'toggle', id: cfg.id, readOnlyOnly: !cfg.readOnlyOnly }).then(() => refresh()).catch((err) => {
            statusLine.textContent = '切换失败: ' + String(err && err.message ? err.message : err);
          });
        });
        const btnExport = makeBtn(ui, '导出为插件', true);
        btnExport.addEventListener('click', () => {
          void callManage({ action: 'export-plugin', id: cfg.id }).then((res) => {
            const p = res && res.data ? res.data : res;
            statusLine.textContent = p && p.ok ? '已导出插件骨架: plugins/' + p.pluginId : '导出失败';
          }).catch((err) => {
            statusLine.textContent = '导出失败: ' + String(err && err.message ? err.message : err);
          });
        });
        const btnDel = makeBtn(ui, '移除', false);
        btnDel.style.borderColor = 'var(--err)';
        btnDel.style.color = 'var(--err)';
        btnDel.addEventListener('click', () => {
          void callManage({ action: 'remove', id: cfg.id }).then(() => refresh()).catch((err) => {
            statusLine.textContent = '移除失败: ' + String(err && err.message ? err.message : err);
          });
        });
        btns.appendChild(btnProbe);
        btns.appendChild(btnLock);
        btns.appendChild(btnExport);
        btns.appendChild(btnDel);
        head.appendChild(title);
        head.appendChild(btns);
        card.appendChild(head);

        const toolList = Array.isArray(st.tools) ? st.tools : [];
        const infoText = st.lastError
          ? '最近错误: ' + st.lastError
          : toolList.length > 0
            ? '工具 (' + toolList.length + '): ' + toolList.map((t) => t.name + '[' + t.risk + ']').join(', ')
            : '尚未拉取工具列表';
        const meta = ui.el('div', 'mcpb-meta', infoText);
        meta.style.cssText = 'font-size:11.5px;color:var(--fg-3);word-break:break-word;';
        card.appendChild(meta);
        listWrap.appendChild(card);
      }
    }

    async function refresh() {
      try {
        const data = ctx && ctx.api && typeof ctx.api.get === 'function'
          ? await ctx.api.get('/api/mcp-bridge/status')
          : await fetch('/api/mcp-bridge/status').then((r) => (r.ok ? r.json() : null));
        if (data && data.ok) {
          paint(data);
          statusLine.textContent = '当前全局熔断态: ' + data.circuit;
        }
      } catch (err) {
        statusLine.textContent = '读取失败: ' + String(err && err.message ? err.message : err);
      }
    }

    btnCorePreset.addEventListener('click', () => {
      statusLine.textContent = '正在挂载并探测内置 TARS Core MCP…';
      const preset = {
        action: 'add',
        id: 'tars-core',
        name: 'TARS Core MCP（存档/知识库/态势/时间线）',
        transport: 'stdio',
        command: 'node',
        args: ['server/mcp/tars-core-mcp.mjs'],
        readOnlyOnly: false,
      };
      void callManage(preset).then((res) => {
        const p = res && res.data ? res.data : res;
        if (p && p.ok === false && p.error !== 'already_exists' && p.error !== 'duplicate_id') {
          statusLine.textContent = '挂载失败: ' + (p.error || 'invalid');
          return null;
        }
        return callManage({ action: 'probe', id: 'tars-core' });
      }).then(() => {
        statusLine.textContent = '内置 TARS Core MCP 已挂载完成。';
        void refresh();
      }).catch((err) => {
        statusLine.textContent = '挂载异常: ' + String(err && err.message ? err.message : err);
      });
    });

    btnAdd.addEventListener('click', () => {
      const id = String(inId.value || '').trim().toLowerCase();
      const name = String(inName.value || '').trim() || id;
      const transport = selTrans.value === 'http' ? 'http' : 'stdio';
      const target = String(inTarget.value || '').trim();
      if (!id || !target) {
        statusLine.textContent = '请填写 id 与命令/URL。';
        return;
      }
      const payload = { action: 'add', id, name, transport, readOnlyOnly: true };
      if (transport === 'http') {
        payload.url = target;
      } else {
        const parts = target.split(/\s+/).filter(Boolean);
        payload.command = parts[0];
        payload.args = parts.slice(1);
      }
      void callManage(payload).then((res) => {
        const p = res && res.data ? res.data : res;
        if (p && p.ok === false) {
          statusLine.textContent = '添加被拒: ' + (p.error || 'invalid');
          return;
        }
        inId.value = '';
        inName.value = '';
        inTarget.value = '';
        void refresh();
      }).catch((err) => {
        statusLine.textContent = '添加失败: ' + String(err && err.message ? err.message : err);
      });
    });

    void refresh();
    return root;
  },
};
