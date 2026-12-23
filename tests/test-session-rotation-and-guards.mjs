import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { rotateBridgeMasterSessions } from '../plugins/vivian/index.ts';

test('rotateBridgeMasterSessions 去重合并共享主会话并用 cascade=true 重置', async () => {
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
          isPrimary: false,
          memberKeys: ['group:751537649'],
        },
      ],
    }),
    resetSession: async (key, cascade) => {
      resets.push({ key, cascade });
      return { ok: true, key, cascade };
    },
  });

  assert.equal(res.error, null);
  assert.deepEqual(resets, [{ key: 'private:340354763', cascade: true }]);
  assert.equal(res.rotated.length, 1);
  assert.equal(res.rotated[0].roomKey, 'bridge:private:340354763');
  assert.equal(res.rotated[0].fromSessionId, 'session-6ae5d78c-132e-4d41-aabb-d2f78e08483d');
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
