import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'qq-bridge/src/bridge.js'), 'utf8');
const MCP_SOURCE = fs.readFileSync(path.join(ROOT, 'qq-bridge/src/mcp-snowluma-safe.js'), 'utf8');
const INSTRUCTIONS = path.join(ROOT, 'vivian/persona/instructions.md');
const PROFILE = path.join(ROOT, 'vivian/home/profiles/vivian/cordis.patch.yml');
const SNAPSHOT = path.join(ROOT, 'vivian/persona/persona-vivian.txt');

function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}
function stripTrailingNewlines(text) {
  return String(text).replace(/\n+$/g, '');
}
function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').toUpperCase();
}
function instructionsBody(file = INSTRUCTIONS) {
  const lines = readText(file).split('\n');
  const sep = lines.findIndex((line) => /^---\s*$/.test(line));
  const body = sep >= 0 ? lines.slice(sep + 1).join('\n') : readText(file);
  return stripTrailingNewlines(body.replace(/^\n+/, ''));
}
function findPrefixBlock(lines) {
  const start = lines.findIndex((line) => /^(\s*)prefix:\s*(\|-|\||>-|>)\s*$/.test(line));
  if (start < 0) throw new Error('profile prefix block missing');
  const indent = lines[start].match(/^\s*/)[0].length;
  let end = start + 1;
  for (; end < lines.length; end += 1) {
    if (lines[end].trim() === '') continue;
    if (lines[end].match(/^\s*/)[0].length <= indent) break;
  }
  return { start, end, indent };
}
function profileBody(file = PROFILE) {
  const lines = readText(file).split('\n');
  const { start, end, indent } = findPrefixBlock(lines);
  const childIndent = indent + 2;
  const block = lines.slice(start + 1, end).map((line) => (line.trim() === '' ? '' : line.slice(Math.min(line.length, childIndent))));
  return stripTrailingNewlines(block.join('\n'));
}
function extractMarked(startMarker, endMarker) {
  const start = SOURCE.indexOf(startMarker);
  const end = SOURCE.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `missing markers ${startMarker}`);
  return SOURCE.slice(start + startMarker.length, end);
}

const skillsCommand = new Function(`${extractMarked('/* @w82-skills-command-start */', '/* @w82-skills-command-end */')}; return runOwnerSkillsCommand;`)();
const MCP_START = MCP_SOURCE.indexOf('async function forwardVivianSkillToBridge');
const MCP_END = MCP_SOURCE.indexOf('\n}\n\n/** JSON Schema', MCP_START);
assert.ok(MCP_START >= 0 && MCP_END > MCP_START, 'forwardVivianSkillToBridge missing');
const forwardVivianSkillToBridge = new Function(`${MCP_SOURCE.slice(MCP_START, MCP_END + 2)}; return forwardVivianSkillToBridge;`)();
const fullGuideExpr = (() => {
  const start = SOURCE.indexOf('const WAKE_TOOL_GUIDE_FULL_V2 = [');
  const end = SOURCE.indexOf("].join('\\n') + '\\n\\n';", start);
  assert.ok(start >= 0 && end > start, 'full guide missing');
  return SOURCE.slice(SOURCE.indexOf('[', start), end + 1);
})();

test('W82-1 MCP forward sends x-vivian-csrf with session headers', async () => {
  const calls = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return { status: 200, ok: true, text: async () => JSON.stringify({ ok: true, items: [] }) };
  };
  try {
    const result = await forwardVivianSkillToBridge(
      'vivian_skill_list',
      { status: ['active', 'draft'] },
      'group:123456789',
      'SESSION-TOKEN',
      'http://127.0.0.1:3100'
    );
    assert.equal(result.ok, true, JSON.stringify({ result, calls: calls.length }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:3100/api/socialV2/skills');
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].options.headers['x-vivian-csrf'], '1');
    assert.equal(calls[0].options.headers['x-agent-token'], 'SESSION-TOKEN');
    assert.equal(JSON.parse(calls[0].options.body).key, 'group:123456789');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('W82-2 lite guide injects vivian_skill_* intent without hardcoding SKILL.md writes', () => {
  const start = SOURCE.indexOf('function buildLiteToolGuideV2');
  const end = SOURCE.indexOf('\n  // 「什么时候该用新工具」', start);
  assert.ok(start >= 0 && end > start, 'buildLiteToolGuideV2 missing');
  const code = SOURCE.slice(start, end);
  const build = new Function(
    'wakeNeedleTextV2',
    'seeWatchRunning',
    'v2ToolEnabled',
    `${code}; return buildLiteToolGuideV2;`
  )((st) => String(st.recentMessages?.[0]?.text ?? ''), () => false, () => false);
  const hit = build({ recentMessages: [{ text: '帮我搭一个记笔记技能' }] }, '');
  assert.match(hit, /vivian_skill_propose/);
  assert.match(hit, /vivian_skill_approve/);
  assert.match(hit, /vivian_skill_list/);
  assert.match(hit, /key \+ token/);
  assert.match(hit, /别写 SKILL\.md/);
  assert.equal(build({ recentMessages: [{ text: '今天天气不错' }] }, ''), '');

  const guide = new Function(`return ${fullGuideExpr};`)();
  const full = guide.join('\n') + '\n\n';
  assert.ok(full.length <= 900, `full guide too long: ${full.length}`);
  assert.ok(full.split('\n').filter(Boolean).length <= 5, 'full guide exceeds 5 lines');
  assert.match(full, /vivian_skill_propose/);
  assert.match(full, /vivian_skill_approve/);
});

test('W82-3 instructions / profile prefix / snapshot are one source and teach skill tools', () => {
  const body = instructionsBody();
  const profile = profileBody();
  const snapshot = stripTrailingNewlines(readText(SNAPSHOT));
  assert.equal(body.length, profile.length);
  assert.equal(body.length, snapshot.length);
  assert.equal(sha256(body), sha256(profile));
  assert.equal(sha256(body), sha256(snapshot));
  for (const needle of ['vivian_skill_propose', 'vivian_skill_approve', 'vivian_skill_list', '不要往磁盘写 SKILL.md', 'key,token']) {
    assert.ok(body.includes(needle), `instructions missing ${needle}`);
  }
});

test('W82-4 /skills and /skill owner command list/approve/toggle/delete', async () => {
  const calls = [];
  const dispatch = async (tool, args, actor) => {
    calls.push({ tool, args, actor });
    if (tool === 'vivian_skill_list') {
      return {
        ok: true,
        total: 2,
        items: [
          { slug: 'note-taking', title: '记笔记', status: 'draft', enabled: false, useCount: 2 },
          { slug: 'daily-review', title: '每日复盘', status: 'active', enabled: true, useCount: 5 }
        ]
      };
    }
    return { ok: true, skill: { slug: args.idOrSlug }, deleted: args.idOrSlug };
  };
  const opts = { dispatch, ownerQQ: '123456789', isOwner: true };

  const list = await skillsCommand('group:987654321', '/skills', opts);
  assert.equal(list.handled, true);
  assert.match(list.reply, /软技能（2 条）/);
  assert.match(list.reply, /\[草案\] note-taking｜记笔记｜用 2 次/);
  assert.match(list.reply, /\[启用\] daily-review｜每日复盘｜用 5 次/);
  assert.match(list.reply, /用法：\/skills list/);
  assert.equal(calls[0].tool, 'vivian_skill_list');
  assert.deepEqual(calls[0].args, { status: ['active', 'draft'] });
  assert.equal(calls[0].actor.senderUserId, '123456789');

  const alias = await skillsCommand('console:owner', '/skill list', opts);
  assert.equal(alias.handled, true);
  assert.equal(calls[calls.length - 1].actor.actorKey, 'console:owner');

  calls.length = 0;
  assert.match((await skillsCommand('private:123456789', '/skills approve note-taking', opts)).reply, /已审批并启用：note-taking/);
  assert.deepEqual(calls[0], { tool: 'vivian_skill_approve', args: { idOrSlug: 'note-taking' }, actor: { senderUserId: '123456789' } });

  calls.length = 0;
  assert.match((await skillsCommand('group:987654321', '/skills enable note-taking', opts)).reply, /已启用：note-taking/);
  assert.deepEqual(calls[0].args, { idOrSlug: 'note-taking', enabled: true });

  calls.length = 0;
  assert.match((await skillsCommand('group:987654321', '/skills disable note-taking', opts)).reply, /已停用：note-taking/);
  assert.deepEqual(calls[0].args, { idOrSlug: 'note-taking', enabled: false });

  calls.length = 0;
  assert.match((await skillsCommand('group:987654321', '/skills delete note-taking', opts)).reply, /已删除：note-taking/);
  assert.equal(calls[0].tool, 'vivian_skill_delete');

  calls.length = 0;
  assert.match((await skillsCommand('group:987654321', '/skills help', opts)).reply, /软技能管理/);
  assert.equal(calls.length, 0);

  const missing = await skillsCommand('group:987654321', '/skills approve', opts);
  assert.match(missing.reply, /用法：/);
  assert.equal(calls.length, 0);

  const denied = await skillsCommand('group:987654321', '/skills', { ...opts, isOwner: false });
  assert.match(denied.reply, /仅管理员可用/);
  assert.equal(calls.length, 0);

  const unknown = await skillsCommand('group:987654321', '/skills nope', opts);
  assert.match(unknown.reply, /未知子命令/);
});

test('W82-5 slash wiring is owner-gated and points at the real dispatcher', () => {
  assert.ok(SOURCE.includes('if (/^\\/skills?(?:\\s|$)/i.test(text))'));
  assert.ok(SOURCE.includes('dispatch: dispatchVivianSkillTool'));
  assert.ok(SOURCE.includes('ownerQQ: cfg.ownerQQ'));
  assert.ok(SOURCE.includes('isOwner: true'));
});

test('W82-6 missing key/token returns actionable hint with current key and token param', async () => {
  const start = MCP_SOURCE.indexOf('async function handleVivianSkillTool');
  const end = MCP_SOURCE.indexOf('function getConfig', start);
  assert.ok(start >= 0 && end > start, 'handleVivianSkillTool missing');
  const code = MCP_SOURCE.slice(start, end).trimEnd();
  const handle = new Function(
    'activeWatchKey',
    'verifySkillSession',
    'skillToolContent',
    'forwardVivianSkillToBridge',
    `${code}; return handleVivianSkillTool;`
  )(
    '',
    async (_key, token) => ({ ok: false, error: token ? 'session_token_invalid' : 'token_required' }),
    (result) => result,
    () => ({ unavailable: true })
  );
  const missingToken = await handle('vivian_skill_list', { key: 'group:123456789' });
  assert.equal(missingToken.ok, false);
  assert.equal(missingToken.error, 'token_required');
  assert.match(missingToken.hint, /当前 key=group:123456789/);
  assert.match(missingToken.hint, /token/);
  assert.equal(missingToken.tokenParam, 'token');
  assert.ok(!JSON.stringify(missingToken).includes('SESSION-TOKEN'), 'hint must not echo token value');
});

