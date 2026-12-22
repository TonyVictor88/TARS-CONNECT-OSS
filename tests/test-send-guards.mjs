import test from 'node:test';
import assert from 'node:assert/strict';
import { section, source, loadBlock } from './source-fixture.mjs';
const src = source('bridge.js');
export function fixture(onAudit = () => {}) {
  const leaseRuntime = { ready: true, role: 'active', cfg: { mode: 'auto' }, generation: 0 };
  const cfg = { socialV2: { actionGate: { send: true, voice: true } } };
  const calls = [];
  const api = loadBlock([
    'let sendChain = Promise.resolve()',
    section(src, 'function isActiveRole()', '// ── 单写者闸门'),
    section(src, 'function leaseApplyRole(', '/** 访问 peers'),
    section(src, '// 入队校验无法约束', '// 静默模式：除 owner'),
    section(src, 'function sendMessagesV2(', '\n  }\n') + '\n}',
    section(src, 'async function onebotSend(', '// ── 图片/表情字节解析'),
  ].join('\n'), '{ captureSendGuard, leaseApplyRole, sendMessagesV2 }', {
    leaseRuntime, cfg, log() {}, sessionPolicy: () => 'policy', state: { sessions: {} },
    isSessionAllowedInCurrentMode: () => true,
    gateCheck: (kind, gate) => ({ allowed: gate[kind], reason: 'revoked' }),
    bridgeSafetySupervisor: { audit: async () => onAudit(cfg, leaseRuntime) },
    KNOWN_AGENT_TOKENS: [], extractStickerTags: text => ({ text, names: [] }),
    breakerOpen: () => false, noteBreakerSuccess() {}, noteBreakerFailure() {},
    androidQqRef: { enabled: true, enqueue: event => { calls.push(event); return { ok: true, item: { queueId: 42 } }; } },
    fetch: assert.fail, sleep: async () => {},
  });
  return { ...api, gate: cfg.socialV2.actionGate, calls };
}

test('TARS-027 reject revoked queued messages before transport, including during audit', async () => {
  for (const timing of ['queued', 'auditing']) {
    const f = fixture(cfg => { if (timing === 'auditing') cfg.socialV2.actionGate.send = false; });
    const delivery = f.sendMessagesV2('group:42', ['hello'], [], null, null, 'send');
    if (timing === 'queued') f.gate.send = false;
    await assert.rejects(delivery, /revoked/);
    assert.equal(f.calls.length, 0);
  }
});

test('TARS-027 demotion and re-promotion invalidate prior jobs', async () => {
  const f = fixture();
  const queued = f.sendMessagesV2('private:42', ['a', 'b'], [1]);
  f.leaseApplyRole('standby');
  assert.throws(f.captureSendGuard('private:42'), /角色|待机/);
  f.leaseApplyRole('active');
  await assert.rejects(queued, /角色|待机/);
  assert.equal(f.calls.length, 0);
  await f.sendMessagesV2('private:42', ['new'], []);
  assert.equal(f.calls.length, 1);
});

test('TARS-027 keep action-specific checks separate from operator acknowledgments', () => {
  const f = fixture();
  const voice = f.captureSendGuard('private:42', 'voice');
  const text = f.captureSendGuard('private:42', 'send');
  const operator = f.captureSendGuard('private:42');
  f.gate.voice = false;
  assert.throws(voice, /revoked/);
  assert.doesNotThrow(text);
  f.gate.send = false;
  assert.throws(text, /revoked/);
  assert.doesNotThrow(operator);
});
