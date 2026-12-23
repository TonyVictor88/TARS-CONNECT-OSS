import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { rotateBridgeMasterSessions } from '../plugins/vivian/index.ts';

test('rotateBridgeMasterSessions 去重合并共享主会话并用 cascade=true 重置，含群会话且跳过非主人私聊', async () => {
  const resets = [];
  const res = await rotateBridgeMasterSessions({
    fetchSessions: async () => ({
      sessions: [
        {
          key: 'private:340354763',
          canonicalKey: 'private:340354763',
          sessionId: 'session-6ae5d78c-132e-4d41-aabb-d2f78e08483d',
          owner: true,
          isPrimary: true,
          memberKeys: ['private:340354763', 'console:owner', 'console:watch'],
        },
        {
          key: 'console:owner',
          canonicalKey: 'private:340354763',
          sessionId: 'session-6ae5d78c-132e-4d41-aabb-d2f78e08483d',
          owner: true,
          isPrimary: false,
          memberKeys: ['private:340354763', 'console:owner', 'console:watch'],
        },
        {
          key: 'group:751537649',
          canonicalKey: 'group:751537649',
          sessionId: 'session-group-1',
          owner: false,
          isPrimary: true,
          memberKeys: ['group:751537649'],
        },
        {
          key: 'private:999999999',
          canonicalKey: 'private:999999999',
          sessionId: 'session-non-owner-priv',
          owner: false,
          isPrimary: true,
          memberKeys: ['private:999999999'],
        },
      ],
    }),
    resetSession: async (key, cascade) => {
      resets.push({ key, cascade });
      return { ok: true, key, cascade };
    },
  });

  assert.equal(res.error, null);
  assert.deepEqual(resets, [
    { key: 'private:340354763', cascade: true },
    { key: 'group:751537649', cascade: false },
  ]);
  assert.equal(res.rotated.length, 2);
  assert.equal(res.rotated[0].roomKey, 'bridge:private:340354763');
  assert.equal(res.rotated[0].fromSessionId, 'session-6ae5d78c-132e-4d41-aabb-d2f78e08483d');
  assert.equal(res.rotated[1].roomKey, 'bridge:group:751537649');
  assert.equal(res.skipped.length, 0);
});

test('rotateBridgeMasterSessions 在桥离线或单个重置失败时优雅降级', async () => {
  const offline = await rotateBridgeMasterSessions({
    fetchSessions: async () => { throw new Error('ECONNREFUSED'); },
    resetSession: async () => ({ ok: true }),
  });
  assert.equal(offline.rotated.length, 0);
  assert.equal(offline.error, 'ECONNREFUSED');

  const partial = await rotateBridgeMasterSessions({
    fetchSessions: async () => ({
      sessions: [
        { key: 'private:100', canonicalKey: 'private:100', sessionId: 'sid-1', owner: true, isPrimary: true, memberKeys: ['private:100'] },
      ],
    }),
    resetSession: async () => { throw new Error('HTTP 409'); },
  });
  assert.equal(partial.rotated.length, 0);
  assert.equal(partial.skipped.length, 1);
  assert.equal(partial.skipped[0].reason, 'HTTP 409');
});

test('bridge.js 定时计划/复盘跳过黑话索引且无活跃主会话时不新建会话', () => {
  const bridge = fs.readFileSync(new URL('../qq-bridge/src/bridge.js', import.meta.url), 'utf8');
  assert.match(bridge, /isScheduledPrompt = \/\^【\(\?:每日计划\|每日复盘\|夜间反思\)】\//);
  assert.match(bridge, /if \(!state\.sessions\?\.\[key\]\)/);
  assert.match(bridge, /skipSlangIndex: true/);
  const leakCalls = bridge.match(/lintGroupEnglishLeaks\(messages\)/g) || [];
  assert.equal(leakCalls.length, 2, 'send-burst 和 send-message 两条群聊外发路径都必须接 lintGroupEnglishLeaks');
});

test('bridge.js sendAuthError 物理封死无 room token 的跨群直发与主会话串群', async () => {
  const { section, source, loadBlock } = await import('./source-fixture.mjs');
  const src = source('bridge.js');
  const block = section(src, 'const sendAuthError =', 'const roleGroupsReady =');
  const makeAuth = ({ headers = {}, allowOwnerCrossRoomSend = false, validTokenFor = {} } = {}) =>
    loadBlock(block, 'sendAuthError', {
      req: { headers },
      cfg: { socialV2: { allowOwnerCrossRoomSend } },
      currentMode: 'reserved2',
      tokenMatches: true,
      isDshSuperagentMode: () => true,
      v2SessionAllowed: () => true,
      canonicalV2Key: (k) => k,
      resolveOwnerIdV2: () => '340354763',
      agentTokenOk: (k, t) => validTokenFor[k] === t,
    });

  // 1. 合法群子会话带本群真实 token -> 放行
  assert.equal(
    makeAuth({ headers: { 'x-agent-call': '1', 'x-caller-key': 'group:751537649' }, validTokenFor: { 'group:751537649': 'tok-g' } })('group:751537649', 'tok-g'),
    '',
  );
  // 2. 主会话伪造 x-caller-key=group:751537649 但无 token -> 硬拦
  assert.match(
    makeAuth({ headers: { 'x-agent-call': '1', 'x-caller-key': 'group:751537649' } })('group:751537649', ''),
    /禁止无会话令牌跨房间发送/,
  );
  // 3. 主会话带自己 private token 却往群里发 -> 硬拦
  assert.match(
    makeAuth({ headers: { 'x-agent-call': '1', 'x-caller-key': 'private:340354763' }, validTokenFor: { 'private:340354763': 'tok-owner' } })('group:751537649', 'tok-owner'),
    /agent token 无效/,
  );
  // 4. 主会话（无 x-agent-call）默认仍禁止跨群直发，显式开开关才放行
  assert.match(
    makeAuth({ headers: { 'x-caller-key': 'private:340354763' } })('group:751537649', ''),
    /禁止跨会话或越权发送/,
  );
  assert.equal(
    makeAuth({ headers: { 'x-caller-key': 'private:340354763' }, allowOwnerCrossRoomSend: true })('group:751537649', ''),
    '',
  );
  // 5. 控制台管理端直接调用（无 x-agent-call、无 x-caller-key）-> 照常放行
  assert.equal(makeAuth({ headers: {} })('group:751537649', ''), '');
});
