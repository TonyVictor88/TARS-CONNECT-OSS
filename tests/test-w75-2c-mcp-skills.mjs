// W75-2C · MCP 软技能目录注册 + 真实会话鉴权 + 纯分发
//
// 不启动 stdio（QQ_MCP_NO_TRANSPORT=1），不碰 :3100 进程；技能数据落临时目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OWNER = '100000000';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w75-2c-skills-'));
process.env.QQ_MCP_NO_TRANSPORT = '1';
process.env.QQ_MCP_SKILLS_BASE_DIR = tmp;
process.env.QQ_MCP_SKILLS_OWNER_QQ = OWNER;

let failures = 0;
async function test(name, run) {
  try {
    await run();
    console.log('PASS', name);
  } catch (error) {
    failures += 1;
    console.error('FAIL', name, '—', error?.stack ?? error);
  }
}
function must(condition, message) {
  assert.ok(condition, message);
}

const mcp = await import('../qq-bridge/src/mcp-snowluma-safe.js');
const { SKILL_CATALOG_TOOLS } = await import('../qq-bridge/src/vivian-skills.mjs');
const store = mcp.getSkillsStore();

await test('1. 七个 vivian_skill_* 全部在按需目录，且不进常驻 schema', () => {
  const snap = mcp.getVivianSkillCatalogSnapshot();
  assert.equal(snap.length, 7, '目录快照必须 7 个');
  for (const item of snap) {
    must(item.inCatalog === true, `${item.name} 必须进 TOOL_CATALOG`);
    must(item.resident === false, `${item.name} 不能进常驻 schema`);
    must(item.catalogSummary.length > 0, `${item.name} 必须有目录摘要`);
  }
  assert.deepEqual(snap.map((x) => x.name).sort(), [
    'vivian_skill_approve', 'vivian_skill_delete', 'vivian_skill_get',
    'vivian_skill_list', 'vivian_skill_propose', 'vivian_skill_save', 'vivian_skill_toggle'
  ]);
});

await test('2. 参数 schema 对齐 W77 并额外暴露 key/token 鉴权字段', () => {
  for (const tool of SKILL_CATALOG_TOOLS) {
    const shape = mcp.buildVivianSkillShape(tool.parameters);
    for (const field of Object.keys(tool.parameters.properties)) {
      must(field in shape, `${tool.name} 缺参数 ${field}`);
    }
    must('key' in shape && 'token' in shape, `${tool.name} 缺 key/token`);
    assert.equal(Object.keys(shape).length, Object.keys(tool.parameters.properties).length + 2);
  }
});

await test('3. actor 只由已验证 key 映射；昵称/群聊不能冒充主人', () => {
  assert.deepEqual(mcp.skillActorForKey(`private:${OWNER}`), { actorKey: '', senderUserId: OWNER });
  assert.deepEqual(mcp.skillActorForKey('console:qq-chat'), { actorKey: 'console:qq-chat', senderUserId: '' });
  assert.deepEqual(mcp.skillActorForKey('group:12345'), { actorKey: '', senderUserId: '' });
  assert.deepEqual(mcp.skillActorForKey('private:99999'), { actorKey: '', senderUserId: '' });
  // 签名里根本没有 nickname/isOwner，传了也读不到。
  assert.deepEqual(mcp.skillActorForKey('group:12345', OWNER), { actorKey: '', senderUserId: '' });
});

await test('4. propose → list(includeDrafts) → get 链路正常；草稿不召回', () => {
  const proposed = mcp.applyVivianSkillTool(store, 'vivian_skill_propose', {
    title: '被问到先查再答',
    triggers: ['你查一下', '确认下'],
    tags: ['检索'],
    summary: '先核实再回答，不凭印象。',
    steps: '1. 查本地资料\n2. 交叉核对\n3. 再回答'
  }, mcp.skillActorForKey(`private:${OWNER}`));
  must(proposed.ok === true, `propose 失败：${JSON.stringify(proposed)}`);
  const draft = proposed.skill;
  assert.equal(draft.status, 'draft');
  assert.equal(draft.enabled, false);
  const activeList = mcp.applyVivianSkillTool(store, 'vivian_skill_list', {}, {});
  assert.equal(activeList.items.length, 0, '草稿不能出现在默认 active 列表');
  const draftList = mcp.applyVivianSkillTool(store, 'vivian_skill_list', { includeDrafts: true }, {});
  assert.equal(draftList.items.length, 1);
  const got = mcp.applyVivianSkillTool(store, 'vivian_skill_get', { idOrSlug: draft.slug }, {});
  must(got.ok === true && got.skill.id === draft.id, 'get 读不到刚 propose 的草稿');
});

await test('5. approve 非主人（群聊/伪号）硬拒 owner_required', () => {
  const draft = store.listSkills({ includeDrafts: true }).items[0];
  for (const actor of [mcp.skillActorForKey('group:12345'), mcp.skillActorForKey('private:99999')]) {
    const denied = mcp.applyVivianSkillTool(store, 'vivian_skill_approve', { idOrSlug: draft.slug }, actor);
    assert.equal(denied.ok, false);
    assert.equal(denied.error, 'owner_required');
  }
});

await test('6. 真实数字 QQ 主人 approve 放行，并 active+enabled', () => {
  const draft = store.listSkills({ includeDrafts: true }).items[0];
  const approved = mcp.applyVivianSkillTool(store, 'vivian_skill_approve', { idOrSlug: draft.slug }, mcp.skillActorForKey(`private:${OWNER}`));
  must(approved.ok === true, `主人 approve 失败：${JSON.stringify(approved)}`);
  assert.equal(approved.skill.status, 'active');
  assert.equal(approved.skill.enabled, true);
  const active = mcp.applyVivianSkillTool(store, 'vivian_skill_list', {}, {});
  assert.equal(active.items.length, 1);
});

await test('7. save/toggle/delete 非主人硬拒；主人全链路放行', () => {
  const group = mcp.skillActorForKey('group:12345');
  const saveDenied = mcp.applyVivianSkillTool(store, 'vivian_skill_save', {
    title: '非主人写入', steps: '不该成功'
  }, group);
  assert.equal(saveDenied.error, 'owner_required');
  const toggleDenied = mcp.applyVivianSkillTool(store, 'vivian_skill_toggle', {
    idOrSlug: store.listSkills({ includeDrafts: true }).items[0].slug, enabled: false
  }, group);
  assert.equal(toggleDenied.error, 'owner_required');
  const deleteDenied = mcp.applyVivianSkillTool(store, 'vivian_skill_delete', {
    idOrSlug: store.listSkills({ includeDrafts: true }).items[0].slug
  }, group);
  assert.equal(deleteDenied.error, 'owner_required');

  const owner = mcp.skillActorForKey(`private:${OWNER}`);
  const saved = mcp.applyVivianSkillTool(store, 'vivian_skill_save', {
    title: '主人直存技能', steps: '关键动作先复述确认。', enabled: true
  }, owner);
  must(saved.ok === true, `主人 save 失败：${JSON.stringify(saved)}`);
  const toggled = mcp.applyVivianSkillTool(store, 'vivian_skill_toggle', {
    idOrSlug: saved.skill.id, enabled: false
  }, owner);
  must(toggled.ok === true && toggled.skill.enabled === false, 'toggle 停用失败');
  const deleted = mcp.applyVivianSkillTool(store, 'vivian_skill_delete', {
    idOrSlug: saved.skill.id
  }, owner);
  must(deleted.ok === true && deleted.deleted === saved.skill.id, 'delete 失败');
});

await test('8. console actor 放行；伪造 senderUserId/nickname 入参不参与鉴权', () => {
  const consoleActor = mcp.skillActorForKey('console:qq-chat');
  const saved = mcp.applyVivianSkillTool(store, 'vivian_skill_save', {
    title: 'console 放的技能',
    steps: '控制台可直接管理。',
    senderUserId: '99999',
    nickname: '主人',
    isOwner: true
  }, consoleActor);
  must(saved.ok === true, `console save 失败：${JSON.stringify(saved)}`);
  assert.equal(saved.skill.createdByUid, 'console:qq-chat');
});

await test('9. 统一分发拒绝 unknown_tool，且 key/token 不落进技能字段', () => {
  const unknown = mcp.applyVivianSkillTool(store, 'vivian_skill_hack', {}, {});
  assert.equal(unknown.error, 'unknown_tool');
  const proposed = mcp.applyVivianSkillTool(store, 'vivian_skill_propose', {
    title: '带鉴权字段的草稿', steps: '步骤', key: 'private:999', token: 'x'
  }, mcp.skillActorForKey(`private:${OWNER}`));
  must(proposed.ok === true, `propose 带 key/token 失败：${JSON.stringify(proposed)}`);
  assert.equal('key' in proposed.skill, false, 'key 不得写入技能');
  assert.equal('token' in proposed.skill, false, 'token 不得写入技能');
});

await test('10. 未验证的 key/token 在 verifySkillSession 阶段被拦，不落库', async () => {
  const noKey = await mcp.verifySkillSession('', 'x');
  assert.equal(noKey.error, 'key_required');
  const noToken = await mcp.verifySkillSession(`private:${OWNER}`, '');
  assert.equal(noToken.error, 'token_required');
});

await test('11. MCP 多实例写锁串行化（目录锁）', async () => {
  const order = [];
  await Promise.all([
    mcp.withSkillWriteLock(async () => {
      order.push('a-start');
      await new Promise((resolve) => setTimeout(resolve, 60));
      order.push('a-end');
    }),
    mcp.withSkillWriteLock(async () => {
      order.push('b-start');
      order.push('b-end');
    })
  ]);
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end'], '两个写事务必须串行');
  must(!fs.existsSync(path.join(tmp, 'vivian-skills', '.write.lock')), '锁必须在 finally 清掉');
});

fs.rmSync(tmp, { recursive: true, force: true });
if (failures > 0) {
  console.error(`W75-2C 回归失败：${failures} 项 FAIL`);
  process.exitCode = 1;
} else {
  console.log('W75-2C 回归全绿：11 项 PASS');
}
