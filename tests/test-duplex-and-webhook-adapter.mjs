// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  splitTtsSentences,
  evaluateEarlyTurnDecision,
  createInterruptibleSpeechQueue,
} from '../server/core/duplex-voice.ts';
import { createWebhookChannelAdapter } from '../server/adapters/webhook-channel-adapter.ts';
import { createSkillLifecycleManager } from '../qq-bridge/src/desktop-explorer.mjs';
import { DiscoveryRegistry, GrantTable, formatResourceKey } from '../server/core/entity-bridge.ts';

test('3A: duplex voice splits fast first chunk, evaluates early turns, and cancels cleanly on interrupt', () => {
  const chunks = splitTtsSentences('好的，我马上帮你打开计算器。然后顺便帮你检查一下今天的消息和未读提醒，最后再整理一份简要总结。');
  assert.ok(chunks.length >= 2);
  assert.ok(chunks[0].length <= 38, 'first chunk must stay compact for low latency');

  assert.equal(evaluateEarlyTurnDecision({ partialText: '', silenceMs: 500 }).decision, 'wait_more');
  assert.equal(evaluateEarlyTurnDecision({ partialText: '打开计算器', silenceMs: 350, hasVisualTarget: true }).decision, 'act_now');
  assert.equal(evaluateEarlyTurnDecision({ partialText: '不对，改成打开记事本', silenceMs: 50, hasActiveAction: true }).decision, 'abort_and_revise');
  assert.equal(evaluateEarlyTurnDecision({ partialText: '帮我看一下。', silenceMs: 0 }).decision, 'act_now');

  const q = createInterruptibleSpeechQueue();
  q.enqueueText('第一句马上说。第二句接着说。第三句最后说。', { firstChunkMaxChars: 8, chunkMaxChars: 10 });
  const first = q.next();
  assert.ok(first?.text.includes('第一句'));
  const intRes = q.interrupt();
  assert.equal(intRes.generation, 1);
  assert.ok(intRes.cancelled.length >= 1);
  assert.equal(q.next(), null);
});

test('3B: webhook adapter shares Entity-First hub with zero cross-platform collision and zero body leak', () => {
  const discovery = new DiscoveryRegistry();
  const grants = new GrantTable();
  const adapter = createWebhookChannelAdapter({ discovery, grants });

  // Same nativeId "12345" on telegram vs discord must produce distinct canonical keys!
  const tgDenied = adapter.handleIncoming({
    platform: 'telegram',
    accountId: 'bot1',
    kind: 'group',
    nativeId: '12345',
    eventId: 'evt-tg-1',
    principal: 'owner',
    audience: 'group_public',
    mentioned: true,
    text: 'secret-never-forward',
    nowMs: 10_000,
  });
  assert.equal(tgDenied.decision.state, 'ask');
  assert.equal(tgDenied.discoveryAccepted, true);
  assert.equal(tgDenied.forwardedText, null, 'unauthorized input must NEVER forward body');
  assert.equal(tgDenied.route.llmCalls, 0);

  // Grant ONLY discord:bot1:group:12345:0 — telegram must stay blocked!
  const discordKey = formatResourceKey({ platform: 'discord', accountId: 'bot1', kind: 'group', nativeId: '12345', generation: 0 });
  grants.issue({
    grantRef: 'g-discord-1',
    principal: 'owner',
    resource: discordKey,
    action: 'reply',
    audience: 'group_public',
    intent: 'channel_reply',
    expiresAt: 60_000,
    maxUses: 2,
  });

  const discordOk = adapter.handleIncoming({
    platform: 'discord',
    accountId: 'bot1',
    kind: 'group',
    nativeId: '12345',
    eventId: 'evt-dc-1',
    principal: 'owner',
    audience: 'group_public',
    mentioned: true,
    text: 'hello discord',
    nowMs: 12_000,
  });
  assert.equal(discordOk.decision.state, 'allow');
  assert.equal(discordOk.forwardedText, 'hello discord');
  assert.equal(discordOk.route.lane, 'domain_single_hop');
  assert.equal(discordOk.route.llmCalls, 1);

  const tgStillDenied = adapter.handleIncoming({
    platform: 'telegram',
    accountId: 'bot1',
    kind: 'group',
    nativeId: '12345',
    eventId: 'evt-tg-2',
    principal: 'owner',
    audience: 'group_public',
    mentioned: true,
    text: 'still blocked',
    nowMs: 13_000,
  });
  assert.equal(tgStillDenied.decision.state, 'ask');
  assert.equal(tgStillDenied.forwardedText, null);
});

test('3C: skill lifecycle enforces draft -> replay verification -> promote -> 1-click Undo', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-skill-life-'));
  try {
    const mgr = createSkillLifecycleManager({ baseDir: tmp });
    const d1 = mgr.registerDraft('calc-add', { steps: ['click 2', 'click +', 'click 3'] });
    assert.equal(d1.ok, true);
    assert.equal(d1.entry.status, 'draft');

    // Cannot promote without replay verification!
    const denied = mgr.promoteSkill('calc-add');
    assert.equal(denied.ok, false);
    assert.equal(denied.error, 'replay_verification_required');

    // Verify replay then promote
    const v1 = mgr.recordReplayVerification('calc-add', { passed: true, note: 'result=5 verified' });
    assert.equal(v1.entry.status, 'verified');
    const p1 = mgr.promoteSkill('calc-add');
    assert.equal(p1.ok, true);
    assert.equal(p1.entry.status, 'active');

    // Register bad draft v2 and undo back to active v1!
    const d2 = mgr.registerDraft('calc-add', { steps: ['click wrong'] });
    assert.equal(d2.entry.version, 2);
    const undone = mgr.undoPromotion('calc-add');
    assert.equal(undone.ok, true);
    assert.equal(undone.entry.status, 'active');
    assert.deepEqual(undone.entry.payload.steps, ['click 2', 'click +', 'click 3']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
