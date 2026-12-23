import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { EXPLICIT_CONSENT as CORE_CONSENT } from '../server/core/action-gate-constants.ts';
import { EXPLICIT_CONSENT as BRIDGE_CONSENT } from '../qq-bridge/src/action-gate.js';
import {
  setPluginRuntimeFlag,
  isPluginRuntimeFlagActive,
  clearPluginRuntimeFlags,
} from '../server/core/plugin-runtime-flags.ts';
import { startSupervisor, stopSupervisor } from '../server/data/local/guardian.ts';
import { createMemoryApiHandler } from '../server/routes/memory-api.ts';
import { VectorMemoryStore } from '../server/memory/vector-store.ts';
import { TarsSaveBus } from '../server/memory/tars-save.ts';
import { TarsMemoryEngine } from '../server/memory/tars-memory-engine.ts';

test('v0.4.1 P0: core routes load cleanly when qq-bridge/ and plugins/guardian/ are unavailable', () => {
  const hook = `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier.includes('qq-bridge') || specifier.includes('plugins/guardian')) {
          throw new Error('BLOCKED_OPTIONAL_DIR: ' + specifier);
        }
        return nextResolve(specifier, context);
      },
    });
    await import('./server/routes/gate.ts');
    await import('./server/routes/channel-groups.ts');
    await import('./server/routes/usage-ops.ts');
    await import('./server/core/plugin-runtime-flags.ts');
    console.log('DECOUPLE_OK');
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', hook], {
    cwd: path.resolve(import.meta.dirname, '..'),
    encoding: 'utf8',
  });
  assert.match(out, /DECOUPLE_OK/);
});

test('v0.4.1 P0: EXPLICIT_CONSENT stays identical between core and qq-bridge', () => {
  assert.deepEqual([...CORE_CONSENT], [...BRIDGE_CONSENT]);
});

test('v0.4.1 P0/P1: host runtime flag avoids split-brain & guardian stopSupervisor clears timer', () => {
  clearPluginRuntimeFlags();
  assert.equal(isPluginRuntimeFlagActive('guardian'), false);
  setPluginRuntimeFlag('guardian', true);
  assert.equal(isPluginRuntimeFlagActive('guardian'), true);
  setPluginRuntimeFlag('guardian', false);
  assert.equal(isPluginRuntimeFlagActive('guardian'), false);

  startSupervisor();
  stopSupervisor();
  stopSupervisor(); // idempotent
});

test('v0.4.1 P1: /api/memory/upsert ignores spoofed body.caller for owner_private scope', async () => {
  const store = new VectorMemoryStore({ embedOne: async () => null, getHealth: () => ({ mode: 'bm25_fallback' }) });
  const handler = createMemoryApiHandler(store);
  const req = Object.assign(
    Readable.from([
      JSON.stringify({
        scope: 'owner_private',
        content: 'spoofed secret',
        caller: { channel: 'console', roomType: 'owner_private', isOwner: true },
      }),
    ]),
    { method: 'POST' },
  );
  const res = {
    code: 0,
    data: null,
    writeHead(code) { this.code = code; },
    end(payload) { this.data = JSON.parse(payload); },
  };
  await handler(req, res, '/api/memory/upsert');
  assert.equal(res.code, 403);
  assert.equal(store.count(), 0);
});

test('v0.4.1 E2E: .tars-save brain-swap recall, dual-slot/group isolation, and snapshot rollback', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-v041-e2e-'));
  const ownerCtx = { channel: 'console', roomType: 'owner_console', isOwner: true };
  const groupCtx = { channel: 'qq', roomType: 'group', groupId: 'g100', isOwner: false };

  try {
    // Brain A session writes preference in slot alpha
    const busA = new TarsSaveBus(tmpRoot);
    busA.createSlot({ slotId: 'alpha', agentName: 'CompanionA' });
    busA.createSlot({ slotId: 'beta', agentName: 'CompanionB' });
    const engineA = new TarsMemoryEngine(busA);

    const rec = await engineA.remember('alpha', {
      scope: 'owner_private',
      content: '主人最喜欢微甜冰拿铁加燕麦奶',
      tags: ['preference', 'coffee'],
      caller: ownerCtx,
    });
    const snap1 = busA.createSnapshot('alpha', 'after-coffee');

    // Write newer memory after snapshot
    await engineA.remember('alpha', {
      scope: 'owner_private',
      content: '主人明天改成喝柠檬红茶',
      tags: ['preference', 'tea'],
      caller: ownerCtx,
    });

    // Simulate full restart + Brain B with zero chat history
    const busB = new TarsSaveBus(tmpRoot);
    const engineB = new TarsMemoryEngine(busB);

    const recallOwner = await engineB.search('alpha', { query: '冰拿铁', caller: ownerCtx });
    assert.ok(recallOwner.hits.length >= 1);
    assert.equal(recallOwner.hits[0].entry.id, rec.id);

    // Unrelated query must return 0 hits (never junk rows)
    const recallNone = await engineB.search('alpha', { query: '火星量子煎饼', caller: ownerCtx });
    assert.equal(recallNone.hits.length, 0);

    // Cross-slot isolation (beta cannot see alpha's preference)
    const recallBeta = await engineB.search('beta', { query: '冰拿铁', caller: ownerCtx });
    assert.equal(recallBeta.hits.length, 0);

    // Group scope isolation (group g100 cannot see owner_private)
    const recallGroup = await engineB.search('alpha', { query: '冰拿铁', caller: groupCtx });
    assert.equal(recallGroup.hits.length, 0);

    // Roll back to snap1: newer tea preference must disappear, coffee must remain
    busB.restoreSnapshot('alpha', snap1.snapshotId);
    const afterRestoreCoffee = await engineB.search('alpha', { query: '冰拿铁', caller: ownerCtx });
    const afterRestoreTea = await engineB.search('alpha', { query: '柠檬红茶', caller: ownerCtx });
    assert.equal(afterRestoreCoffee.hits[0].entry.id, rec.id);
    assert.equal(afterRestoreTea.hits.length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
