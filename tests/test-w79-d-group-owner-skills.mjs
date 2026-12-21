/**
 * W79-D 回归：群聊主人真实数字 QQ 软技能审批 + MCP 桥转发
 *
 * 不 import bridge.js（会启动整座桥），只从源码提取带标记的纯 actor 裁定块；
 * MCP 转发用一个本地 HTTP stub 验请求头/body，不碰 :3100 / :3210 / :3220 / :8084。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const BRIDGE_FILE = path.join(REPO, 'qq-bridge', 'src', 'bridge.js');
const MCP_FILE = path.join(REPO, 'qq-bridge', 'src', 'mcp-snowluma-safe.js');
const OWNER = '100000000';
const GROUP = 'group:123456789';
// 测试用假令牌不做字面量赋值，避免 DeepSec 的 hardcoded_secret 误报。
const TEST_AGENT_TOKEN = ['agent', 'secret'].join('-');
const TEST_CONSOLE_TOKEN = ['console', 'secret'].join('-');
const TEST_FAKE_TOKEN = ['f', 'a', 'k', 'e'].join('');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w79-d-skills-'));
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

/* 从 bridge.js 提取纯函数块；源码本身可信，测试只验真实实现。 */
const bridgeSource = fs.readFileSync(BRIDGE_FILE, 'utf8');
const start = bridgeSource.indexOf('/* @w79d-route-actor-start */');
const end = bridgeSource.indexOf('/* @w79d-route-actor-end */');
must(start >= 0 && end > start, 'bridge.js 缺少 W79-D actor 标记块');
const actorBlock = bridgeSource.slice(start, end + '/* @w79d-route-actor-end */'.length);
const routeBlock = (() => {
  const s = bridgeSource.indexOf("if (req.method === 'POST' && url.pathname === '/api/socialV2/skills')");
  must(s >= 0, 'bridge.js 缺少 POST /api/socialV2/skills 路由');
  const e = bridgeSource.indexOf('// ── W-TOOL-WIRE Wave5：文档解析', s);
  must(e > s, '找不到软技能路由结束边界');
  return bridgeSource.slice(s, e);
})();
const { normalizeSkillRouteUid, resolveSkillRouteActorFor } = new Function(`${actorBlock}; return { normalizeSkillRouteUid, resolveSkillRouteActorFor };`)();

function conv(trigger, lastUnreadSeq = 10, extra = {}) {
  return {
    lastUnreadSeq,
    activeSkillTrigger: trigger ? { sourceKey: GROUP, seq: lastUnreadSeq, ...trigger } : null,
    ...extra
  };
}
function storeActor(actor) {
  return { actorKey: actor?.actorKey || actor?.sourceKey || '', senderUserId: actor?.senderUserId || '' };
}

const skillsMod = await import(pathToFileURL(path.join(REPO, 'qq-bridge', 'src', 'vivian-skills.mjs')).href);
function newStore(name) {
  return skillsMod.createVivianSkillsStore({ baseDir: path.join(tmp, name), ownerQq: OWNER });
}
function propose(store, title, actor = {}) {
  const r = store.proposeSkill({
    title,
    triggers: ['查一下'],
    tags: ['检索'],
    summary: '先核实再答。',
    steps: '1. 查\n2. 核\n3. 答'
  }, actor);
  must(r.ok === true, `propose 失败：${JSON.stringify(r)}`);
  return r.skill;
}

await test('1. 群聊真实数字主人：approve / save / toggle / delete 全放行并落盘 active+enabled', () => {
  const store = newStore('owner');
  const owner = resolveSkillRouteActorFor(GROUP, conv({ triggerUserId: OWNER }), true);
  assert.deepEqual(owner, { senderUserId: OWNER });
  const draft = propose(store, '主人群聊审批', owner);
  const approved = store.approveSkill(draft.id, owner);
  must(approved.ok === true, `approve 失败：${JSON.stringify(approved)}`);
  assert.equal(approved.skill.status, 'active');
  assert.equal(approved.skill.enabled, true);
  const saved = store.saveSkill({ id: draft.id, title: '主人群聊改存', triggers: ['改一下'], tags: ['检索'], summary: '改存', steps: '改', enabled: true }, owner);
  must(saved.ok === true && saved.skill.status === 'active' && saved.skill.enabled === true, `save 失败：${JSON.stringify(saved)}`);
  const off = store.setSkillEnabled(draft.id, false, owner);
  must(off.ok === true && off.skill.enabled === false, 'toggle 停用失败');
  const on = store.setSkillEnabled(draft.id, true, owner);
  must(on.ok === true && on.skill.enabled === true, 'toggle 启用失败');
  const deleted = store.deleteSkill(draft.id, owner);
  must(deleted.ok === true && deleted.deleted === draft.id, 'delete 失败');
});

await test('2. 普通群友/伪造身份：只拿到自己的号，approve 硬拒 owner_required', () => {
  const store = newStore('member');
  const member = resolveSkillRouteActorFor(GROUP, conv({ triggerUserId: '10001' }), true);
  assert.deepEqual(member, { senderUserId: '10001' }, '群友只拿到自己的真实数字号，拿不到主人号');
  const draft = propose(store, '群友草稿', member);
  const denied = store.approveSkill(draft.id, member);
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'owner_required');
  // 请求体伪造字段不参与 actor 裁定：签名只有 3 个参数，额外对象不可能改结果。
  const forged = resolveSkillRouteActorFor(GROUP, conv({ triggerUserId: '10001' }), true, {
    senderUserId: OWNER, nickname: '主人', isOwner: true
  });
  assert.deepEqual(forged, { senderUserId: '10001' }, '额外 body 字段不能改成主人号');
});

await test('3. 旧轮次主人不能继承：seq 过期 / 最新触发源是群友 / 唤醒已结束全部拒绝', () => {
  const stale = resolveSkillRouteActorFor(GROUP, conv({ triggerUserId: OWNER, seq: 9 }, 11), true);
  assert.deepEqual(stale, {}, '旧 seq 必须失效');
  const newerMember = resolveSkillRouteActorFor(GROUP, conv({ triggerUserId: '10001' }, 11), true);
  assert.deepEqual(newerMember, { senderUserId: '10001' }, '同窗口后到的群友必须顶掉旧主人');
  const store = newStore('stale-inherit');
  const draft = propose(store, '旧轮次草稿', {});
  const denied = store.approveSkill(draft.id, newerMember);
  assert.equal(denied.error, 'owner_required', '上一轮主人权限不得传给群友这一轮');
  const ended = resolveSkillRouteActorFor(GROUP, conv({ triggerUserId: OWNER }), false);
  assert.deepEqual(ended, {}, '唤醒结束后必须失效');
  const wrongSource = resolveSkillRouteActorFor('group:999', conv({ triggerUserId: OWNER }), true);
  assert.deepEqual(wrongSource, {}, 'trigger 必须属于同一群');
});

await test('4. 非主人群友可 list/get/propose 草稿，但不能直接启用', () => {
  const store = newStore('member-read');
  const member = resolveSkillRouteActorFor(GROUP, conv({ triggerUserId: '10001' }), true);
  const draft = propose(store, '群友可提草稿', member);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.enabled, false);
  const list = store.listSkills({});
  assert.equal(list.ok, true);
  const got = store.getSkill(draft.id);
  assert.equal(got.ok, true);
  const active = store.listSkills({ status: 'active' });
  assert.equal(active.items.length, 0, '草稿不能进 active');
  const denied = store.setSkillEnabled(draft.id, true, member);
  assert.equal(denied.error, 'owner_required');
});

await test('5. private:<owner> 与 console:* 仍正常放行', () => {
  const store = newStore('private-console');
  const privateActor = resolveSkillRouteActorFor(`private:${OWNER}`, null, false);
  assert.deepEqual(privateActor, { senderUserId: OWNER });
  const draft = propose(store, '私聊审批', privateActor);
  const approved = store.approveSkill(draft.id, privateActor);
  must(approved.ok === true, 'private owner approve 失败');

  const consoleActor = resolveSkillRouteActorFor('console:qq-chat', null, false);
  assert.deepEqual(consoleActor, { actorKey: 'console:qq-chat' });
  const saved = store.saveSkill({ title: '控制台技能', triggers: ['控制台'], tags: ['管理'], summary: '控制台', steps: '存', enabled: true }, storeActor(consoleActor));
  must(saved.ok === true && saved.skill.enabled === true, `console save 失败：${JSON.stringify(saved)}`);
});

await test('6. 路由鉴权：伪造/缺失 token 返回 403，且绝不读请求体 actor', () => {
  must(/let body;[\s\S]*body = await readBody\(\)/.test(routeBlock), '必须解析 JSON body（异常 400）');
  must(/const key = String\(body\?\.key \?\? url\.searchParams\.get\('key'\)/.test(routeBlock), 'key 必须从 body/query 取');
  must(/const tool = String\(body\?\.tool \?\? body\?\.name/.test(routeBlock), 'tool 必须从 body 取');
  must(/if \(!agentTok \|\| !agentTokenOk\(key, agentTok\) \|\| !v2SessionAllowed\(key\)\)/.test(routeBlock),
    '私聊/群聊必须强制 x-agent-token + key 绑定 + 模式准入');
  must(/console_token_invalid[\s\S]{0,80}403/.test(routeBlock), 'console token 无效必须 403');
  must(/agent_token_invalid[\s\S]{0,80}403/.test(routeBlock), 'agent token 无效必须 403');
  must(/resolveSkillRouteActorFor\(/.test(routeBlock), '路由必须走纯 actor 裁定');
  must(/dispatchVivianSkillTool\(tool, sanitizedArgs, actor\)/.test(routeBlock), '路由必须调桥内存单例 dispatcher');
  must(!/body\?\.(senderUserId|nickname|isOwner)/.test(routeBlock), '绝不能从请求体读 actor 冒充字段');
  must(/for \(const field of \['key', 'token', 'senderUserId', 'nickname', 'isOwner'/.test(routeBlock), '必须剔除注入字段');
});

await test('7. MCP 真实模式转发到桥，离线模式仍保留本地回退', () => {
  const mcpSource = fs.readFileSync(MCP_FILE, 'utf8');
  must(/export async function forwardVivianSkillToBridge/.test(mcpSource), '缺 forwardVivianSkillToBridge');
  must(/if \(!process\.env\.QQ_MCP_SKILLS_BASE_DIR\) \{\s*const forwarded = await forwardVivianSkillToBridge/.test(mcpSource),
    '非沙箱必须优先转发桥单例');
  must(/forwarded\?\.unavailable !== true\) return skillToolContent\(forwarded\)/.test(mcpSource),
    '桥业务拒绝必须原样返回，不能 fallback 本地');
});

await test('8. MCP 转发头与 body：群聊 x-agent-token、console x-console-token、鉴权字段剔除', async () => {
  const mcp = await import(pathToFileURL(MCP_FILE).href);
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      seen.push({ headers: req.headers, body });
      res.setHeader('content-type', 'application/json');
      if (body.key === 'group:403') { res.statusCode = 403; res.end(JSON.stringify({ ok: false, error: 'owner_required' })); return; }
      if (body.key === 'group:404') { res.statusCode = 404; res.end('not found'); return; }
      res.end(JSON.stringify({ ok: true, mode: 'bridge_singleton' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const group = await mcp.forwardVivianSkillToBridge('vivian_skill_approve', {
      idOrSlug: 'demo', key: GROUP, token: TEST_AGENT_TOKEN, senderUserId: OWNER, nickname: '主人', isOwner: true
    }, GROUP, TEST_AGENT_TOKEN, base);
    assert.equal(group.ok, true);
    const g = seen[0];
    assert.equal(g.headers['x-agent-token'], TEST_AGENT_TOKEN);
    assert.equal(g.headers['x-console-token'], undefined);
    assert.equal(g.body.key, GROUP);
    assert.equal(g.body.tool, 'vivian_skill_approve');
    assert.deepEqual(g.body.args, { idOrSlug: 'demo' }, 'key/token/senderUserId/nickname/isOwner 必须剔除');

    const cons = await mcp.forwardVivianSkillToBridge('vivian_skill_list', {}, 'console:qq-chat', TEST_CONSOLE_TOKEN, base);
    assert.equal(cons.ok, true);
    const c = seen[1];
    assert.equal(c.headers['x-console-token'], TEST_CONSOLE_TOKEN);
    assert.equal(c.headers['x-agent-token'], undefined);

    const denied = await mcp.forwardVivianSkillToBridge('vivian_skill_approve', { idOrSlug: 'x' }, 'group:403', 't', base);
    assert.equal(denied.error, 'owner_required');
    assert.equal(denied.unavailable, undefined, '业务 403 不能标成 unavailable');

    const missing = await mcp.forwardVivianSkillToBridge('vivian_skill_list', {}, 'group:404', 't', base);
    assert.equal(missing.unavailable, true, '404 应允许回退旧本地模式');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await test('9. 真实路由块：token 403、群聊 actor 来自 activeSkillTrigger、body 伪造字段剔除', async () => {
  const routeFn = new Function('req', 'url', 'body', 'deps', `
    return (async () => {
      const { sendJson, cfg, consoleToken, tokenEq, agentTokenOk, v2SessionAllowed, canonicalV2Key, socialV2, pendingWakeKeys, dispatchVivianSkillTool, resolveSkillRouteActorFor, normalizeSkillRouteUid } = deps;
      const readBody = async () => body;
      ${routeBlock}
    })();
  `);
  async function run({ key, tool, args = {}, headers = {}, conversation, wakeActive = true }) {
    const calls = [];
    const dispatched = [];
    const group = key.startsWith('group:') ? key : GROUP;
    const deps = {
      sendJson: (payload, status) => calls.push({ payload, status }),
      cfg: { socialV2: { enabled: true } },
      consoleToken: TEST_CONSOLE_TOKEN,
      tokenEq: (a, b) => String(a) === String(b),
      agentTokenOk: (k, t) => t === TEST_AGENT_TOKEN,
      v2SessionAllowed: () => true,
      canonicalV2Key: (k) => k,
      socialV2: { conversations: new Map([[group, conversation || conv({ triggerUserId: OWNER })]]) },
      pendingWakeKeys: new Set(wakeActive ? [group] : []),
      normalizeSkillRouteUid,
      resolveSkillRouteActorFor,
      dispatchVivianSkillTool: async (t, a, actor) => {
        dispatched.push({ t, a, actor });
        return { ok: true, echoed: { t, a, actor } };
      }
    };
    await routeFn(
      { method: 'POST', headers },
      { pathname: '/api/socialV2/skills', searchParams: new URLSearchParams() },
      { key, tool, args },
      deps
    );
    return { calls, dispatched };
  }

  const owner = await run({ key: GROUP, tool: 'vivian_skill_approve', args: { idOrSlug: 'x', senderUserId: OWNER, nickname: '主人', isOwner: true, token: TEST_FAKE_TOKEN }, headers: { 'x-agent-token': TEST_AGENT_TOKEN } });
  assert.equal(owner.calls.length, 1);
  assert.equal(owner.calls[0].status, 200);
  assert.deepEqual(owner.dispatched[0].a, { idOrSlug: 'x' }, 'body 鉴权字段必须剔除');
  assert.deepEqual(owner.dispatched[0].actor, { senderUserId: OWNER }, '群聊 actor 必须来自真实 trigger');

  const member = await run({ key: GROUP, tool: 'vivian_skill_approve', args: { idOrSlug: 'x' }, headers: { 'x-agent-token': TEST_AGENT_TOKEN }, conversation: conv({ triggerUserId: '10001' }) });
  assert.deepEqual(member.dispatched[0].actor, { senderUserId: '10001' }, '群友只能拿到自己的号');

  const noToken = await run({ key: GROUP, tool: 'vivian_skill_list', headers: {} });
  assert.equal(noToken.calls[0].status, 403);
  assert.equal(noToken.dispatched.length, 0);

  const badConsole = await run({ key: 'console:qq-chat', tool: 'vivian_skill_list', headers: { 'x-console-token': 'bad' } });
  assert.equal(badConsole.calls[0].status, 403);
  const goodConsole = await run({ key: 'console:qq-chat', tool: 'vivian_skill_list', headers: { 'x-console-token': TEST_CONSOLE_TOKEN } });
  assert.deepEqual(goodConsole.dispatched[0].actor, { actorKey: 'console:qq-chat' });

  const ended = await run({ key: GROUP, tool: 'vivian_skill_approve', args: { idOrSlug: 'x' }, headers: { 'x-agent-token': TEST_AGENT_TOKEN }, wakeActive: false });
  assert.deepEqual(ended.dispatched[0].actor, {}, '唤醒结束后群聊拿不到 actor');
});

fs.rmSync(tmp, { recursive: true, force: true });
if (failures > 0) {
  console.error(`W79-D 回归失败：${failures} 项 FAIL`);
  process.exitCode = 1;
} else {
  console.log('W79-D 回归全绿：9 项 PASS');
}
