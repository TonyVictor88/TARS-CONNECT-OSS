import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSatelliteHub } from '../server/core/satellite-hub.ts';
import { createPassiveTimelineStore } from '../server/core/passive-timeline.ts';
import {
  buildExportedPluginFiles,
  classifyMcpToolRisk,
  createMcpBridgeManager,
  evaluateMcpActionGate,
  isAllowedMcpCommand,
  isSafeMcpHttpUrl,
} from '../server/mcp/mcp-client-bridge.ts';

test('SAT-1: Satellite pairing code exchange, token isolation, timeline hook, and SSE broadcast', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-sat-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));

  const timeline = createPassiveTimelineStore({
    config: { enabled: true, minIntervalMs: 1000 },
  });
  const hub = createSatelliteHub({
    storePath: path.join(root, 'satellites.json'),
    timeline,
  });

  const minted = hub.mintPairingCode();
  assert.match(minted.code, /^\d{6}$/);

  const bad = hub.exchangePairingCode({ code: '000000', name: 'Bad', platform: 'darwin' });
  assert.equal(bad.ok, false);

  const ok = hub.exchangePairingCode({ code: minted.code, name: 'Office Mac', platform: 'darwin' });
  assert.equal(ok.ok, true);
  assert.ok(ok.satToken.startsWith('sat_'));
  assert.equal(ok.satellite.permissions.desktopAct, false);
  // Single-use pairing code cannot be replayed
  const replay = hub.exchangePairingCode({ code: minted.code, name: 'Replay', platform: 'darwin' });
  assert.equal(replay.ok, false);

  assert.equal(hub.authenticate('sat_invalid_token_123456'), null);
  const auth = hub.authenticate(ok.satToken);
  assert.equal(auth?.id, ok.satellite.id);

  // Screen push blocked until owner enables it
  assert.equal(hub.pushFrame(ok.satellite.id, { base64: 'AAAA' }).ok, false);
  hub.setPermissions(ok.satellite.id, { screenPush: true, timelinePush: true });
  assert.equal(hub.pushFrame(ok.satellite.id, { base64: 'AAAA' }).ok, true);

  // Heartbeat writes active window to passive timeline when timelinePush is enabled
  hub.heartbeat(ok.satellite.id, { app: 'VS Code', windowTitle: 'tars-save.ts' });
  const tlHits = timeline.query({ query: 'tars-save' });
  assert.equal(tlHits.length, 1);
  assert.equal(tlHits[0].source, 'sat:Office Mac');

  // SSE event fanout
  const seen = [];
  const unsub = hub.subscribe((evt) => seen.push(evt));
  hub.setHudState('thinking', '分析中');
  unsub();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].kind, 'hud');
  assert.equal(seen[0].data.mood, 'thinking');

  assert.equal(hub.revoke(ok.satellite.id), true);
  assert.equal(hub.authenticate(ok.satToken), null);
});

test('MCP-1: executable allowlist, URL safety, risk classification, ActionGate circuit, and plugin export', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-mcp-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));

  assert.equal(isAllowedMcpCommand('npx').ok, true);
  assert.equal(isAllowedMcpCommand('node').ok, true);
  assert.equal(isAllowedMcpCommand('cmd.exe').ok, false);
  assert.equal(isAllowedMcpCommand('powershell').ok, false);

  assert.equal(isSafeMcpHttpUrl('http://127.0.0.1:8080/mcp'), true);
  assert.equal(isSafeMcpHttpUrl('https://example.com/mcp'), true);
  assert.equal(isSafeMcpHttpUrl('http://192.168.1.99/mcp'), false);
  assert.equal(isSafeMcpHttpUrl('file:///etc/passwd'), false);

  assert.equal(classifyMcpToolRisk('read_note', 'Read a note'), 'read');
  assert.equal(classifyMcpToolRisk('delete_file', 'Remove file'), 'write');
  assert.equal(classifyMcpToolRisk('run_shell', 'Execute command'), 'exec');
  assert.equal(classifyMcpToolRisk('fetch_url', 'Download page'), 'network');

  const manager = createMcpBridgeManager({
    storePath: path.join(root, 'mcp.json'),
    transport: {
      async listTools() {
        return [
          { name: 'read_doc', description: 'Read local document' },
          { name: 'write_doc', description: 'Write local document' },
        ];
      },
      async callTool(_srv, toolName, args) {
        return { toolName, args, ok: true };
      },
    },
  });

  const bad = manager.addServer({ id: 'bad', name: 'Bad', transport: 'stdio', command: 'bash', args: ['-c', 'id'] });
  assert.equal(bad.ok, false);

  const added = manager.addServer({ id: 'notes', name: 'Notes MCP', transport: 'stdio', command: 'npx', args: ['-y', 'demo-mcp'] });
  assert.equal(added.ok, true);
  const probed = await manager.probeServer('notes');
  assert.equal(probed?.online, true);
  assert.equal(probed?.tools.length, 2);

  // Default readOnlyOnly=true permits read, blocks write
  const rOk = await manager.callServerTool({ serverId: 'notes', toolName: 'read_doc', circuit: 'NORMAL' });
  assert.equal(rOk.ok, true);
  const wBlocked = await manager.callServerTool({ serverId: 'notes', toolName: 'write_doc', circuit: 'NORMAL' });
  assert.equal(wBlocked.ok, false);
  assert.equal(wBlocked.error, 'server_readonly_locked');

  // ISOLATED blocks even read tools
  const iso = await manager.callServerTool({ serverId: 'notes', toolName: 'read_doc', circuit: 'ISOLATED' });
  assert.equal(iso.ok, false);
  assert.equal(iso.error, 'circuit_isolated');

  // CAUTIOUS blocks mutations even after readOnlyOnly is unlocked
  manager.toggleServer('notes', { readOnlyOnly: false });
  const gate = evaluateMcpActionGate({
    server: manager.listStatuses()[0].config,
    toolRisk: 'write',
    circuit: 'CAUTIOUS',
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.reason, 'circuit_cautious_blocks_mutation');

  // Export valid TARS plugin scaffold
  const files = buildExportedPluginFiles(manager.listStatuses()[0].config);
  assert.equal(files.pluginId, 'mcp-notes');
  const exp = manager.exportPlugin('notes', path.join(root, 'plugins'));
  assert.equal(exp.ok, true);
  assert.equal(fs.existsSync(path.join(exp.dir, 'manifest.json')), true);
  assert.equal(fs.existsSync(path.join(exp.dir, 'index.ts')), true);
});
