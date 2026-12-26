// SPDX-License-Identifier: MIT
// Unit & integration tests for the pluggable BrainRegistry and /api/brains routes.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { BrainRegistry } from '../server/runtime/brain-registry.ts';
import { registerBuiltinBrains } from '../server/runtime/builtin-brains.ts';
import { createBrainsApiHandler } from '../server/routes/brains-api.ts';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-brain-reg-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('BrainRegistry registers builtins, isolates plugin ownership, and dispatches turns', async () => {
  const registry = new BrainRegistry();
  registerBuiltinBrains(registry);
  const ids = registry.list().map((b) => b.id);
  assert.ok(ids.includes('openai-compat'));
  assert.ok(ids.includes('gemini-cli'));
  assert.ok(ids.includes('codex-cli'));
  assert.ok(ids.includes('claude-cli'));

  // Plugin scoped view registers its own brain
  const viewA = registry.createPluginScopedView('plugin-a');
  viewA.register({
    id: 'custom-agy',
    label: 'Custom AGY',
    tier: 2,
    capabilities: { tier: 2, streaming: false, mcpTools: true, multimodalImage: false, kvPrefixSlotControl: false },
    create: () => ({
      id: 'custom-agy',
      label: 'Custom AGY',
      capabilities: { tier: 2, streaming: false, mcpTools: true, multimodalImage: false, kvPrefixSlotControl: false },
      health: async () => ({ ok: true, detail: 'mock-ok' }),
      generate: async (req) => ({ ok: true, text: `echo:${req.userText}`, model: req.model || 'agy-1' }),
    }),
  });
  assert.ok(registry.get('custom-agy'));

  // Another plugin cannot overwrite or delete plugin-a's brain
  const viewB = registry.createPluginScopedView('plugin-b');
  assert.throws(() => viewB.register({
    id: 'custom-agy',
    label: 'Hijack',
    tier: 2,
    capabilities: { tier: 2, streaming: false, mcpTools: false, multimodalImage: false, kvPrefixSlotControl: false },
    create: () => { throw new Error('nope'); },
  }), /already registered/);
  assert.equal(viewB.unregister('custom-agy'), false);

  // Dispatch and health work through the single registry entry point
  const reply = await registry.dispatch({
    systemPrompt: 'sys',
    history: [],
    userText: 'hello',
  }, { brainId: 'custom-agy', model: 'agy-test' });
  assert.equal(reply.ok, true);
  assert.equal(reply.text, 'echo:hello');
  assert.equal(reply.model, 'agy-test');

  const h = await registry.health('custom-agy');
  assert.equal(h.ok, true);
  assert.equal(h.detail, 'mock-ok');

  // Plugin unmount cleans up registered brains
  const removed = registry.unregisterByPlugin('plugin-a');
  assert.equal(removed, 1);
  assert.equal(registry.get('custom-agy'), null);
});

test('GET /api/brains returns registered metadata without secrets', async (t) => {
  const dir = makeTempDir(t);
  const registry = new BrainRegistry();
  registerBuiltinBrains(registry);
  const handler = createBrainsApiHandler({
    registry,
    selectionFile: path.join(dir, 'brain-selection.json'),
  });

  const server = http.createServer(async (req, res) => {
    const handled = await handler(req, res, new URL(req.url || '/', 'http://127.0.0.1').pathname);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { port } = server.address();

  const res = await fetch(`http://127.0.0.1:${port}/api/brains`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.activeBrainId, 'openai-compat');
  assert.ok(Array.isArray(body.brains) && body.brains.length >= 4);
  assert.ok(body.brains.some((b) => b.id === 'codex-cli'));
  assert.ok(!JSON.stringify(body).includes('apiKey'));
});
