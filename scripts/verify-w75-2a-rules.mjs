// W75-2A 验收：人格单一真源、工具注册裁剪、主人数字 QQ 鉴权、旧雷归档。
// 只读检查 + 子进程调用 apply --check；不启动/重启 DSH，不改运行进程。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = (...parts) => path.join(ROOT, ...parts);
const require = createRequire(path.join(ROOT, 'qq-bridge', 'package.json'));
const yaml = require('js-yaml');

const INSTRUCTIONS = P('vivian', 'persona', 'instructions.md');
const SNAPSHOT = P('vivian', 'persona', 'persona-vivian.txt');
const PROFILE = P('vivian', 'home', 'profiles', 'vivian', 'cordis.patch.yml');
const GATE = P('vivian', 'plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs');
const GATE_MIRROR = P('qq-bridge', 'plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs');
const CONFIG = P('qq-bridge', 'config.json');
const APPLY = P('scripts', 'apply-vivian-persona.mjs');

const results = [];
function pass(label, detail = '') {
  results.push({ ok: true, label, detail });
  console.log(`PASS ${label}${detail ? ` | ${detail}` : ''}`);
}
function fail(label, error) {
  results.push({ ok: false, label, error });
  console.error(`FAIL ${label} | ${error?.stack || error}`);
}

function text(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}
function strip(textValue) {
  return String(textValue).replace(/\n+$/g, '');
}
function sha(textValue) {
  return crypto.createHash('sha256').update(textValue, 'utf8').digest('hex').toUpperCase();
}

function instructionsBody() {
  const lines = text(INSTRUCTIONS).split('\n');
  const sep = lines.findIndex((line) => /^---\s*$/.test(line));
  return strip((sep >= 0 ? lines.slice(sep + 1).join('\n') : lines.join('\n')).replace(/^\n+/, ''));
}
function findPrefixBlock(lines) {
  const start = lines.findIndex((line) => /^(\s*)prefix:\s*(\|-|\||>-|>)\s*$/.test(line));
  if (start < 0) throw new Error('profile 无 prefix 块');
  const indent = lines[start].match(/^\s*/)[0].length;
  let end = start + 1;
  for (; end < lines.length; end += 1) {
    if (lines[end].trim() === '') continue;
    if (lines[end].match(/^\s*/)[0].length <= indent) break;
  }
  return { start, end, indent };
}
function profileBody() {
  const lines = text(PROFILE).split('\n');
  const { start, end, indent } = findPrefixBlock(lines);
  return strip(lines.slice(start + 1, end).map((line) => (line.trim() === '' ? '' : line.slice(Math.min(line.length, indent + 2)))).join('\n'));
}
function snapshotBody() {
  return strip(text(SNAPSHOT));
}
function fileHash(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

async function main() {
  try {
    const body = instructionsBody();
    assert.ok(body.length > 11000, `人格正文过短: ${body.length}`);
    assert.ok(!body.includes('不能读写文件'), '仍含旧口径“不能读写文件”');
    for (const term of ['你是谁', '小v', 'Vivian', '真实数字 QQ 号', '不凭昵称认主人', '群聊防假冒主人', '常驻/目录工具口径']) {
      assert.ok(body.includes(term), `人格正文缺少 ${term}`);
    }
    assert.equal(profileBody(), body, 'profile prefix 与 instructions 不一致');
    assert.equal(snapshotBody(), body, 'persona-vivian.txt 与 instructions 不一致');
    execFileSync(process.execPath, [APPLY, '--check'], { cwd: ROOT, stdio: 'pipe' });
    pass('人格单一真源', `chars=${body.length} sha256=${sha(body)}`);
  } catch (error) {
    fail('人格单一真源', error);
  }

  try {
    const doc = yaml.load(text(PROFILE));
    assert.ok(Array.isArray(doc), 'profile 不是 YAML 列表');
    const preset = doc.find((item) => item?.insert?.some((entry) => entry.id === 'preset-vivian')).insert.find((entry) => entry.id === 'preset-vivian');
    const toolFs = preset.config.plugins.find((item) => item.id === 'tool-fs');
    assert.ok(toolFs, '找不到 tool-fs');
    assert.equal(toolFs.config?.write, false, 'tool-fs write 未关闭');
    assert.equal(toolFs.config?.edit, false, 'tool-fs edit 未关闭');
    const disabled = new Map(doc.filter((item) => item.id).map((item) => [item.id, item.disabled === true]));
    for (const id of ['tool-subagent-control', 'tool-subagent-list-agents', 'tool-subagent', 'tool-subagent-fork', 'agent-team', 'tool-agent-team', 'ui-agent-team']) {
      assert.equal(disabled.get(id), true, `${id} 未 disabled`);
    }
    pass('工具注册裁剪', 'tool-fs write/edit=false；agent-team/subagent control disabled');
  } catch (error) {
    fail('工具注册裁剪', error);
  }

  try {
    const config = JSON.parse(text(CONFIG));
    const owner = String(config.ownerQQ ?? '').trim();
    assert.match(owner, /^\d+$/, 'ownerQQ 不是纯数字');
    assert.equal(config.socialV2?.see?.enabled, true, 'see.enabled 不是 true');
    assert.match(String(config.socialV2?.see?.note ?? ''), /enabled=true/, 'see.note 未说明 enabled=true');
    assert.match(String(config.socialV2?.see?.note ?? ''), /403/, 'see.note 未说明 403');
    assert.doesNotMatch(String(config.socialV2?.see?.note ?? ''), /默认 enabled:false/, 'see.note 仍有错误默认值');
    const tts = config.socialV2?.voice?.tts;
    assert.equal(tts?.enabled, true, 'tts.enabled 不是 true');
    assert.equal(tts?.provider, 'tars', 'tts.provider 不是 tars');
    assert.equal(tts?.tarsUrl, 'http://127.0.0.1:3210', 'tts.tarsUrl 不是 3210');
    assert.equal(tts?.state, 'retired', 'tts.state 不是 retired');
    assert.match(String(tts?._comment ?? ''), /3210/, 'tts._comment 缺少当前端点说明');
    assert.equal(config.role?.maxInjectChars, 20000, 'role.maxInjectChars 不应被改动');
    assert.match(String(config.role?._comment ?? ''), /8000/, 'role._comment 缺少实际默认值说明');
    pass('config 注释与实态', `ownerQQ=${owner}；see=true/403；tts=tars:3210/state=retired`);
  } catch (error) {
    fail('config 注释与实态', error);
  }

  try {
    const gate = await import(pathToFileURL(GATE).href);
    const evaluate = gate.evaluateSensitiveCall;
    const owner = JSON.parse(text(CONFIG)).ownerQQ;
    const cases = [
      ['console 放行', evaluate({ key: 'console:owner', ownerQQ: owner }), true],
      ['主人私聊放行', evaluate({ key: `private:${owner}`, ownerQQ: owner }), true],
      ['群聊主人数字号放行', evaluate({ key: 'group:1', ownerQQ: owner, latestIncoming: { userId: String(owner), sender: '随便改的名字' } }), true],
      ['群友冒充主人硬拒', evaluate({ key: 'group:1', ownerQQ: owner, latestIncoming: { userId: '1821511742', sender: '主人', isOwner: true } }), false],
      ['改名冒充者硬拒', evaluate({ key: 'group:1', ownerQQ: owner, latestIncoming: { userId: '999999', sender: '主人', isOwner: true } }), false],
      ['非主人私聊硬拒', evaluate({ key: 'private:123', ownerQQ: owner }), false],
      ['无来源硬拒', evaluate({}), false],
    ];
    for (const [label, verdict, expected] of cases) {
      assert.equal(verdict.allowed, expected, `${label}: ${JSON.stringify(verdict)}`);
    }
    assert.equal(gate.sensitiveToolName({ name: 'read' }), 'read');
    assert.equal(gate.sensitiveToolName({ name: 'mcp__snowluma__qq_screenshot' }), 'qq_screenshot');
    assert.equal(gate.sensitiveToolName({ name: 'mcp__snowluma-host__tts_service' }), 'tts_service');
    assert.equal(gate.sensitiveToolName({ name: 'mcp__snowluma__qq_tool_call', arguments: { name: 'screen_view' } }), 'screen_view');
    assert.equal(gate.sensitiveToolName({ name: 'mcp__snowluma__qq_tool_call', arguments: { name: 'qq_watch_together' } }), 'qq_watch_together');
    const key = gate.resolveSessionKey({ agent: { session: { id: 'session-05de9eef-236d-4e6d-9280-f8f8d621eaf9' } } });
    assert.equal(key, 'console:owner', `session 映射失败: ${key}`);
    pass('主人真实数字 QQ 鉴权', 'console/owner 放行；群友/改名冒充者/无来源硬拒');
  } catch (error) {
    fail('主人真实数字 QQ 鉴权', error);
  }

  try {
    assert.ok(!fs.existsSync(P('vivian', 'workspace', 'AGENTS.md')), 'AGENTS.md 仍存在');
    assert.ok(fs.existsSync(P('vivian', 'workspace', 'AGENTS.legacy-20261110.md')), 'AGENTS 旧件未归档');
    assert.ok(!fs.existsSync(P('vivian', 'persona', 'presets')), '旧 persona presets 仍存在');
    assert.ok(fs.existsSync(P('vivian', 'persona', '_legacy', 'presets', 'qq-chat-v2.patch.yml')), '旧 presets 未归档');
    assert.ok(!fs.existsSync(P('vivian', 'persona', 'tool-restrict.mjs')), '旧 persona gate 仍存在');
    assert.ok(fs.existsSync(P('vivian', 'persona', '_legacy', 'tool-restrict.mjs')), '旧 gate 未归档');
    assert.ok(!fs.existsSync(P('qq-bridge', 'roles', '小鲸鱼.md')), '旧角色卡仍存在');
    assert.ok(fs.existsSync(P('qq-bridge', 'roles', '_legacy', '小鲸鱼.md')), '旧角色卡未归档');
    const currentRole = JSON.parse(text(P('qq-bridge', 'state', 'current-role.json')));
    assert.equal(currentRole.role, null, 'current-role 不应启用');
    assert.equal(currentRole.mode, 'active', 'current-role.mode 不应改动');
    pass('旧雷归位', 'AGENTS/presets/tool-restrict/角色卡归档；current-role=null');
  } catch (error) {
    fail('旧雷归位', error);
  }

  try {
    assert.ok(fs.existsSync(GATE_MIRROR), '镜像 gate 不存在');
    assert.equal(fileHash(GATE), fileHash(GATE_MIRROR), '双目录 gate SHA 不一致');
    execFileSync(process.execPath, ['--check', GATE], { cwd: ROOT, stdio: 'pipe' });
    execFileSync(process.execPath, ['--check', GATE_MIRROR], { cwd: ROOT, stdio: 'pipe' });
    pass('双目录 gate 对齐', sha(text(GATE)));
  } catch (error) {
    fail('双目录 gate 对齐', error);
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
