import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveDailyOp, validateUploadFileRef } from '../qq-bridge/src/qq-daily-ops.mjs';

const OWNER = '100000001';

test('group_notice: list allowed in group, send/delete blocked from group and allowed from owner private', () => {
  const listRes = resolveDailyOp('group_notice', 'list', {}, { key: 'group:123456', ownerQQ: OWNER });
  assert.equal(listRes.ok, true);
  assert.equal(listRes.risk, 'read');
  assert.equal(listRes.onebotAction, '_get_group_notice');
  assert.deepEqual(listRes.onebotParams, { group_id: 123456 });

  const grpSend = resolveDailyOp('group_notice', 'send', { content: '测试公告' }, { key: 'group:123456', ownerQQ: OWNER });
  assert.equal(grpSend.ok, false);
  assert.equal(grpSend.status, 403);

  const ownerSend = resolveDailyOp('group_notice', 'send', { groupId: 123456, content: '测试公告', pinned: true }, { key: `private:${OWNER}`, ownerQQ: OWNER });
  assert.equal(ownerSend.ok, true);
  assert.equal(ownerSend.onebotAction, '_send_group_notice');
  assert.deepEqual(ownerSend.onebotParams, { group_id: 123456, content: '测试公告', pinned: 1 });

  const ownerDel = resolveDailyOp('group_notice', 'delete', { groupId: 123456, noticeId: 'n-1' }, { key: `private:${OWNER}`, ownerQQ: OWNER });
  assert.equal(ownerDel.ok, true);
  assert.deepEqual(ownerDel.onebotParams, { group_id: 123456, notice_id: 'n-1' });
});

test('group_file: read works in group; upload blocks sensitive paths and checks existsSync', () => {
  const root = resolveDailyOp('group_file', 'list_root', {}, { key: 'group:999', ownerQQ: OWNER });
  assert.equal(root.ok, true);
  assert.equal(root.onebotAction, 'get_group_root_files');

  const blockedEnv = validateUploadFileRef('J:\\AI PG\\TARS-CONNECT\\.env', { existsSync: () => true });
  assert.equal(blockedEnv.ok, false);
  const blockedCfg = validateUploadFileRef('J:\\AI PG\\TARS-CONNECT\\qq-bridge\\config.json', { existsSync: () => true });
  assert.equal(blockedCfg.ok, false);
  const blockedSys = validateUploadFileRef('C:\\Windows\\System32\\cmd.exe', { existsSync: () => true });
  assert.equal(blockedSys.ok, false);

  const okFile = resolveDailyOp(
    'group_file',
    'upload',
    { groupId: 999, file: 'E:\\Desktop\\demo.pdf', name: 'demo.pdf' },
    { key: `private:${OWNER}`, ownerQQ: OWNER, existsSync: () => true }
  );
  assert.equal(okFile.ok, true);
  assert.equal(okFile.onebotAction, 'upload_group_file');
  assert.equal(okFile.onebotParams.folder_id, '/');
});

test('qzone: post/comment/delete/ban require owner private; like allowed as write', () => {
  const grpPost = resolveDailyOp('qzone', 'post', { content: 'hi' }, { key: 'group:123', ownerQQ: OWNER });
  assert.equal(grpPost.ok, false);
  assert.equal(grpPost.status, 403);

  const ownerPost = resolveDailyOp('qzone', 'post', { content: '今天测试通过', ugcRight: 4 }, { key: `private:${OWNER}`, ownerQQ: OWNER });
  assert.equal(ownerPost.ok, true);
  assert.equal(ownerPost.onebotAction, 'send_qzone_msg');
  assert.deepEqual(ownerPost.onebotParams, { content: '今天测试通过', ugc_right: 4 });

  const grpLike = resolveDailyOp('qzone', 'like', { tid: 'tid123', targetUin: 12345 }, { key: 'group:123', ownerQQ: OWNER });
  assert.equal(grpLike.ok, true);
  assert.equal(grpLike.risk, 'write');
  assert.equal(grpLike.onebotAction, 'like_qzone');
});

test('social_manage: read/write/high risk gating and param clamping', () => {
  const emoji = resolveDailyOp('social_manage', 'emoji_likes', { messageId: '42' }, { key: 'group:123', ownerQQ: OWNER });
  assert.equal(emoji.ok, true);
  assert.equal(emoji.onebotAction, 'get_msg_emoji_likes');
  assert.deepEqual(emoji.onebotParams, { message_id: 42 });

  const sign = resolveDailyOp('social_manage', 'sign', {}, { key: 'group:123', ownerQQ: OWNER });
  assert.equal(sign.ok, true);
  assert.equal(sign.risk, 'write');
  assert.equal(sign.onebotAction, 'send_group_sign');

  const grpKick = resolveDailyOp('social_manage', 'kick', { userId: 777 }, { key: 'group:123', ownerQQ: OWNER });
  assert.equal(grpKick.ok, false);
  assert.equal(grpKick.status, 403);

  const ownerBan = resolveDailyOp('social_manage', 'ban', { groupId: 123, userId: 777, duration: 99999999 }, { key: `private:${OWNER}`, ownerQQ: OWNER });
  assert.equal(ownerBan.ok, true);
  assert.equal(ownerBan.onebotAction, 'set_group_ban');
  assert.equal(ownerBan.onebotParams.duration, 30 * 86400);

  const badDomain = resolveDailyOp('unknown', 'foo', {}, { key: `private:${OWNER}`, ownerQQ: OWNER });
  assert.equal(badDomain.ok, false);
  assert.equal(badDomain.status, 400);
});
