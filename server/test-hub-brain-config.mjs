// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyHubBrainUpdate,
  createHubBrainStore,
  createInitialHubBrainState,
  extractLegacyDshSelection,
  normalizeHubBrainSource,
} from './core/hub-brain-config.ts';

test('normalizeHubBrainSource allows known channels and defaults unknown to api', () => {
  assert.equal(normalizeHubBrainSource('qq-slash'), 'qq-slash');
  assert.equal(normalizeHubBrainSource('CONSOLE'), 'console');
  assert.equal(normalizeHubBrainSource('hud'), 'hud');
  assert.equal(normalizeHubBrainSource('bogus'), 'api');
});

test('applyHubBrainUpdate enforces optimistic lock baseRev and records provenance', () => {
  const init = createInitialHubBrainState({
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
    privateReasoningEffort: 'high',
    baseUrl: 'http://127.0.0.1:3220',
    fallbackModel: '',
    localModel: '',
  }, 1000);

  const conflict = applyHubBrainUpdate(init, {
    model: 'deepseek-reasoner',
    source: 'console',
    baseRev: 99,
  }, 2000);
  assert.equal(conflict.ok, false);
  if (!conflict.ok) {
    assert.equal(conflict.status, 409);
    assert.equal(conflict.error, 'rev_conflict');
    assert.equal(conflict.currentRev, 1);
  }

  const noop = applyHubBrainUpdate(init, {
    model: 'deepseek-flash',
    source: 'console',
    baseRev: 1,
  }, 2000);
  assert.equal(noop.ok, true);
  if (noop.ok) {
    assert.equal(noop.changed, false);
    assert.equal(noop.state.rev, 1);
  }

  const ok = applyHubBrainUpdate(init, {
    provider: 'google',
    model: 'gemini-2.5-pro',
    reasoningEffort: 'medium',
    source: 'qq-slash',
    actor: 'qq:private:123',
    reason: '/model pro',
    baseRev: 1,
  }, 3000);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.changed, true);
    assert.equal(ok.state.rev, 2);
    assert.equal(ok.state.source, 'qq-slash');
    assert.equal(ok.state.actor, 'qq:private:123');
    assert.equal(ok.state.selection.model, 'gemini-2.5-pro');
    assert.equal(ok.state.history.length, 2);
    assert.equal(ok.state.history[0].prev?.model, 'deepseek-flash');
    assert.equal(ok.state.history[0].next.model, 'gemini-2.5-pro');
  }
});

test('applyHubBrainUpdate rejects control chars and invalid baseUrl', () => {
  const init = createInitialHubBrainState(extractLegacyDshSelection({}), 1000);
  const badModel = applyHubBrainUpdate(init, { model: 'bad\nmodel' }, 2000);
  assert.equal(badModel.ok, false);
  if (!badModel.ok) assert.equal(badModel.error, 'invalid_model');

  const badUrl = applyHubBrainUpdate(init, { baseUrl: 'javascript:alert(1)' }, 2000);
  assert.equal(badUrl.ok, false);
  if (!badUrl.ok) assert.equal(badUrl.error, 'invalid_base_url');
});

test('createHubBrainStore seeds from legacy bridge config and mirrors one-way', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-hub-brain-'));
  try {
    const legacyFile = path.join(dir, 'config.json');
    const stateFile = path.join(dir, 'hub-brain-config.json');
    fs.writeFileSync(legacyFile, JSON.stringify({
      keepMe: 42,
      dsh: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        reasoningEffort: 'high',
        baseUrl: 'http://127.0.0.1:3220',
      },
    }, null, 2));

    const store = createHubBrainStore({
      stateFile,
      legacyBridgeConfigFile: legacyFile,
      mirrorToLegacyByDefault: true,
      now: () => 5000,
    });

    const seeded = store.get();
    assert.equal(seeded.rev, 1);
    assert.equal(seeded.selection.provider, 'deepseek-official');
    assert.equal(seeded.selection.model, 'deepseek-flash');

    const upd = store.update({
      model: 'deepseek-v3',
      source: 'console',
      actor: 'console:local',
      reason: 'panel switch',
    });
    assert.equal(upd.ok, true);
    if (upd.ok) {
      assert.equal(upd.changed, true);
      assert.equal(upd.mirrored, true);
    }

    const legacyAfter = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    assert.equal(legacyAfter.keepMe, 42);
    assert.equal(legacyAfter.dsh.model, 'deepseek-v3');
    assert.equal(legacyAfter.dsh.provider, 'deepseek-official');

    const noMirror = store.update({
      model: 'deepseek-r1',
      source: 'qq-slash',
      actor: 'qq:owner',
      reason: '/model r1',
      mirrorLegacy: false,
    });
    assert.equal(noMirror.ok, true);
    if (noMirror.ok) assert.equal(noMirror.mirrored, false);
    const legacyUnchanged = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    assert.equal(legacyUnchanged.dsh.model, 'deepseek-v3');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
