// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dispatchTarsCli, runCli } from '../server/cli.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('UI hub consolidation keeps 10 core entries (DSH and SnowLuma separated), no save plaque, non-shrinking subtabs, and zero innerHTML', () => {
  const app = fs.readFileSync(path.join(ROOT, 'ui', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'ui', 'styles.css'), 'utf8');
  const mcpUi = fs.readFileSync(path.join(ROOT, 'plugins', 'mcp-bridge', 'ui.js'), 'utf8');

  assert.match(app, /const HUB_FAMILIES\s*=/);
  assert.match(app, /id:\s*'archive\/memory'/);
  assert.doesNotMatch(app, /ensureSavePlaque|save-plaque/);
  assert.match(app, /function buildHubSubtabs\(/);
  assert.match(app, /function buildArchiveMemoryPanel\(/);
  assert.match(app, /hubParentId\(curId\)/);
  assert.match(app, /'entity',\s*'knowledge'/);
  assert.match(app, /'satellite'/);
  const suppressedMatch = app.match(/const NAV_SUPPRESSED\s*=\s*new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(suppressedMatch, 'NAV_SUPPRESSED should exist');
  assert.doesNotMatch(suppressedMatch[1], /'snowluma'/);
  const vivianFamMatch = app.match(/vivian:\s*\[([\s\S]*?)\]/);
  assert.ok(vivianFamMatch, 'HUB_FAMILIES.vivian should exist');
  assert.doesNotMatch(vivianFamMatch[1], /'snowluma'/);
  assert.doesNotMatch(app, /\.innerHTML\s*=/);
  assert.doesNotMatch(css, /\.save-plaque\b/);
  assert.match(css, /\.hub-subtabs\s*\{[\s\S]*?flex:\s*0 0 auto;/);
  assert.match(css, /:not\(\.hub-subtabs\)/);
  assert.match(mcpUi, /tars-core-mcp\.mjs/);
  assert.match(mcpUi, /一键挂载内置 TARS Core MCP/);
});

test('tarsctl save works offline with factKey superseding, locked entries, and snapshots', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-cli-save-'));
  t.after(() => fs.promises.rm(tmpRoot, { recursive: true, force: true }));

  const slots0 = await dispatchTarsCli(['save', 'slots'], { rootDir: tmpRoot });
  assert.equal(slots0.ok, true);
  assert.equal(slots0.command, 'save:slots');
  assert.ok(Array.isArray(slots0.slots) && slots0.slots.length >= 1);

  const rem1 = await runCli(
    ['save', 'remember', '办公机目前用传送盘同步', '--fact-key', 'office-sync', '--json'],
    { rootDir: tmpRoot },
  );
  assert.equal(rem1.ok, true);

  const rem2 = await runCli(
    ['save', 'remember', '办公机改成组网优先同步，传送盘兜底', '--fact-key', 'office-sync', '--locked', '--json'],
    { rootDir: tmpRoot },
  );
  assert.equal(rem2.ok, true);

  const searchActive = await dispatchTarsCli(['save', 'search', '办公机', '同步', '--limit', '10'], { rootDir: tmpRoot });
  assert.equal(searchActive.ok, true);
  const activeHits = Array.isArray(searchActive.hits) ? searchActive.hits : [];
  assert.equal(activeHits.length, 1);
  assert.ok(String(activeHits[0].entry.content).includes('组网优先'));
  assert.equal(activeHits[0].entry.locked, true);

  const searchAll = await dispatchTarsCli(
    ['save', 'search', '办公机', '同步', '--include-superseded', '--limit', '10'],
    { rootDir: tmpRoot },
  );
  assert.equal(searchAll.ok, true);
  assert.ok(Array.isArray(searchAll.hits) && searchAll.hits.length >= 2);

  const snap = await dispatchTarsCli(['save', 'snapshot', 'test-label'], { rootDir: tmpRoot });
  assert.equal(snap.ok, true);
  assert.equal(snap.command, 'save:snapshot');

  const snaps = await dispatchTarsCli(['save', 'snapshots'], { rootDir: tmpRoot });
  assert.equal(snaps.ok, true);
  assert.ok(Array.isArray(snaps.snapshots) && snaps.snapshots.length >= 1);
});

test('tarsctl mood, events, and handoff read expected HTTP endpoints', async () => {
  const seen = [];
  const fakeFetch = async (url) => {
    const u = String(url);
    seen.push(u);
    if (u.endsWith('/api/mood')) return new Response(JSON.stringify({ ok: true, mood: 'calm' }), { status: 200 });
    if (u.endsWith('/api/timeline')) {
      return new Response(
        JSON.stringify({ ok: true, items: [{ id: 1, msg: 'boot' }, { id: 2, msg: 'snapshot saved' }] }),
        { status: 200 },
      );
    }
    if (u.endsWith('/api/see/timeline')) {
      return new Response(JSON.stringify({ ok: true, items: [{ id: 9, msg: 'window change' }] }), { status: 200 });
    }
    if (u.endsWith('/api/handoff')) return new Response(JSON.stringify({ ok: true, mode: 'primary' }), { status: 200 });
    if (u.endsWith('/api/watchdog/health')) return new Response(JSON.stringify({ ok: true, healthy: true }), { status: 200 });
    return new Response(JSON.stringify({ ok: false }), { status: 404 });
  };

  const moodRes = await dispatchTarsCli(['mood'], { baseUrl: 'http://127.0.0.1:3999', fetchImpl: fakeFetch });
  assert.equal(moodRes.ok, true);
  assert.equal(moodRes.data.mood, 'calm');

  const evRes = await dispatchTarsCli(['events', '--query', 'snapshot', '--limit', '5'], {
    baseUrl: 'http://127.0.0.1:3999',
    fetchImpl: fakeFetch,
  });
  assert.equal(evRes.ok, true);
  assert.equal(evRes.total, 1);

  const passiveRes = await dispatchTarsCli(['events', '--passive'], {
    baseUrl: 'http://127.0.0.1:3999',
    fetchImpl: fakeFetch,
  });
  assert.equal(passiveRes.ok, true);
  assert.equal(passiveRes.source, '/api/see/timeline');

  const hoRes = await dispatchTarsCli(['handoff'], { baseUrl: 'http://127.0.0.1:3999', fetchImpl: fakeFetch });
  assert.equal(hoRes.ok, true);
  assert.equal(hoRes.handoff.mode, 'primary');
  assert.equal(hoRes.guardian.healthy, true);
  assert.ok(seen.some((u) => u.endsWith('/api/handoff')));
  assert.ok(seen.some((u) => u.endsWith('/api/watchdog/health')));
});

test('tars-core-mcp stdio server exposes 6 tools and handles initialize/tools/call', async (t) => {
  const srv = http.createServer((req, res) => {
    const url = req.url || '/';
    res.setHeader('Content-Type', 'application/json');
    if (url === '/api/overview') return res.end(JSON.stringify({ ok: true, version: '0.4.13' }));
    if (url === '/api/health') return res.end(JSON.stringify({ ok: true }));
    if (url === '/api/saves/slots') return res.end(JSON.stringify({ ok: true, activeSlotId: 'default', slots: [{ slotId: 'default' }] }));
    if (url === '/api/mood') return res.end(JSON.stringify({ ok: true, mood: 'focused' }));
    if (url === '/api/gate') return res.end(JSON.stringify({ ok: true, circuit: 'NORMAL' }));
    if (url === '/api/bridge/switch') return res.end(JSON.stringify({ ok: true, active: 'qq-bridge' }));
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  const origin = `http://127.0.0.1:${addr.port}`;
  t.after(() => new Promise((resolve) => srv.close(resolve)));

  const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'mcp', 'tars-core-mcp.mjs')], {
    env: { ...process.env, TARS_ORIGIN: origin, TARS_ROOT: ROOT },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  t.after(() => { try { proc.kill(); } catch (err) { void err; } });

  const responses = new Map();
  let buf = '';
  const waiters = new Map();
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line);
        responses.set(msg.id, msg);
        const w = waiters.get(msg.id);
        if (w) { waiters.delete(msg.id); w(msg); }
      }
      nl = buf.indexOf('\n');
    }
  });

  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`rpc_timeout:${method}`)), 5000);
    waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const init = await rpc(1, 'initialize', {});
  assert.equal(init.result.serverInfo.name, 'tars-core');

  const list = await rpc(2, 'tools/list', {});
  const names = list.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    'tars_status_overview',
    'tars_save_manage',
    'tars_knowledge_ops',
    'tars_mood_and_timeline',
    'tars_bridge_and_handoff',
    'tars_safety_gate',
  ]);

  const callStatus = await rpc(3, 'tools/call', { name: 'tars_status_overview', arguments: {} });
  assert.equal(callStatus.result.isError, false);
  const statusJson = JSON.parse(callStatus.result.content[0].text);
  assert.equal(statusJson.saves.activeSlotId, 'default');

  const callMood = await rpc(4, 'tools/call', { name: 'tars_mood_and_timeline', arguments: { action: 'mood' } });
  assert.equal(callMood.result.isError, false);
  assert.equal(JSON.parse(callMood.result.content[0].text).mood, 'focused');

  const callBridge = await rpc(5, 'tools/call', { name: 'tars_bridge_and_handoff', arguments: { action: 'bridge' } });
  assert.equal(callBridge.result.isError, false);
  assert.equal(JSON.parse(callBridge.result.content[0].text).active, 'qq-bridge');

  const callGate = await rpc(6, 'tools/call', { name: 'tars_safety_gate', arguments: { action: 'gate' } });
  assert.equal(callGate.result.isError, false);
  assert.equal(JSON.parse(callGate.result.content[0].text).circuit, 'NORMAL');
});
