// W75-2B · bridge.js 接线软技能本 + 首轮动态段瘦身 + lite 静态规则短锚
//
// 只读 bridge.js 源码做静态/结构检查，不 import bridge.js（它会启动整个桥进程），
// 不碰 :3100 / :3210 / :3220 / :8084，也不读写真实 vivian-skills/。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ANTI_AI_RULE_V2, PROACTIVE_RULE_V2, preSleepRuleLineV2, replyRuleLineV2 } from '../qq-bridge/src/prompt-rules-v2.js';
import { SKILL_CATALOG_TOOLS } from '../qq-bridge/src/vivian-skills.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BRIDGE_FILE = path.join(ROOT, 'qq-bridge', 'src', 'bridge.js');
const source = fs.readFileSync(BRIDGE_FILE, 'utf8');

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

/** 从源码里取一个 `const NAME = '...'` 的单引号字面量（源码本身可信，测试只做静态取证）。 */
function constString(name) {
  const match = source.match(new RegExp(`const ${name} = '([^']*)';`));
  must(match, `找不到 ${name} 的单引号常量`);
  return match[1];
}

/** 从源码里取 `const NAME = [ ... ].join('\n') + '\n\n';` 的数组表达式并求值。 */
function constJoinedArray(name) {
  const start = source.indexOf(`const ${name} = [`);
  must(start >= 0, `找不到 ${name}`);
  const end = source.indexOf("].join('\\n')", start);
  must(end > start, `找不到 ${name} 的 join 结尾`);
  const arrayExpr = source.slice(start + `const ${name} = `.length, end + 1);
  return new Function(`return ${arrayExpr}.join('\\n') + '\\n\\n';`)();
}

await test('1. bridge 正确导入 W77 软技能本与工具目录', () => {
  must(/import \{ createVivianSkillsStore, matchSkillsForText, formatMatchedSkillsPrompt, SKILL_CATALOG_TOOLS \} from '\.\/vivian-skills\.mjs';/.test(source),
    '必须从 vivian-skills.mjs 导入 createVivianSkillsStore / matchSkillsForText / formatMatchedSkillsPrompt / SKILL_CATALOG_TOOLS');
});

await test('2. 启动期单例 store 使用 sessionCwd + cfg.ownerQQ', () => {
  must(/const skillsStore = createVivianSkillsStore\(\{/.test(source), '必须只建一个 skillsStore 单例');
  must(/baseDir: path\.resolve\(cfg\.sessionCwd \|\| path\.join\(ROOT, 'ws'\)\)/.test(source),
    'baseDir 必须取 sessionCwd（与 vivian-self 同级）');
  must(/ownerQq: cfg\.ownerQQ/.test(source), 'ownerQq 只能取 cfg.ownerQQ');
  must(!/createVivianSkillsStore\(\{[^}]*\}\s*\)[\s\S]{0,80}deliverPromptNow/.test(source),
    '不能在投递路径里重建 store');
});

await test('3. 按需召回：只认当前轮文本，命中才注入，无命中零注入', () => {
  must(/function buildSkillRecallBlockV2\(text\)/.test(source), '缺少 buildSkillRecallBlockV2');
  must(/skillsStore\.listSkills\(\{ status: 'active' \}\)\.items/.test(source),
    '必须从 store 取 active 列表');
  must(/matched = matchSkillsForText\(userText, \{ topK: 2, maxChars: 1200, skills: activeSkills \}\);/.test(source),
    '必须用 topK:2 / maxChars:1200 调纯函数召回');
  must(/block = formatMatchedSkillsPrompt\(matched, \{ maxChars: 1200 \}\);/.test(source),
    '必须用 1200 字硬预算格式化');
  must(/if \(!Array\.isArray\(matched\) \|\| matched\.length === 0\) return '';/.test(source),
    '无命中必须返回空串（零注入）');
  must(/const skillRecallBlock = buildSkillRecallBlockV2\(opts\.triggerText\);/.test(source),
    '召回只接当前轮 triggerText');
  must(/if \(skillRecallBlock\) promptText \+= `\\n\\n\$\{skillRecallBlock\}`;/.test(source),
    '命中时才追加动态提示');
});

await test('4. 当前轮把真实数字 userId / sourceKey 交给唤醒构建', () => {
  must(/scheduleWakeV2\(key, reason, \{/.test(source), '消息唤醒必须带 opts');
  must(/triggerText: plainContent/.test(source), 'triggerText 必须是当前消息自己的文字');
  must(/triggerUserId: event\.user_id/.test(source), 'triggerUserId 必须取真实事件 user_id');
  must(/sourceKey: key/.test(source), 'sourceKey 必须带当前会话 key');
});

await test('5. actor 只认真实数字号或 console:*，不认昵称', () => {
  must(/function skillActorOf\(\{ sourceKey, triggerUserId, senderUserId \} = \{\}\)/.test(source),
    '缺少 skillActorOf');
  must(/actorKey: source\.startsWith\('console:'\) \? source : ''/.test(source),
    '只有 console:* 才给 actorKey');
  must(/senderUserId: String\(rawUid \?\? ''\)\.replace\(\/\\D\/g, ''\)/.test(source),
    'senderUserId 必须剥离非数字，不能拿昵称');
  must(!/skillActorOf[\s\S]{0,200}(card|nickname)/.test(source), 'skillActorOf 不得读昵称/群名片');
});

await test('6. 七个软技能工具在目录清单里，dispatcher 全量接线且鉴权', () => {
  assert.equal(SKILL_CATALOG_TOOLS.length, 7, 'W77 目录必须 7 个工具');
  must(/const VIVIAN_SKILL_CATALOG = SKILL_CATALOG_TOOLS\.map/.test(source), '缺少目录清单映射');
  must(/async function dispatchVivianSkillTool\(name, args = \{\}, actorCtx = \{\}\)/.test(source),
    '缺少 dispatchVivianSkillTool');
  for (const name of ['list', 'get', 'propose', 'approve', 'save', 'toggle', 'delete']) {
    must(new RegExp(`case 'vivian_skill_${name}':`).test(source), `dispatcher 缺少 ${name}`);
  }
  must(/const actor = skillActorOf\(actorCtx\);/.test(source), 'dispatcher 必须先构造 actor');
  must(/return skillsStore\.approveSkill\(payload\.idOrSlug, actor\)/.test(source), 'approve 必须过 actor');
  must(/return skillsStore\.saveSkill\(payload, actor\)/.test(source), 'save 必须过 actor');
  must(/return skillsStore\.setSkillEnabled\(payload\.idOrSlug, payload\.enabled, actor\)/.test(source), 'toggle 必须过 actor');
  must(/return skillsStore\.deleteSkill\(payload\.idOrSlug, actor\)/.test(source), 'delete 必须过 actor');
});

await test('7. WAKE_TOOL_GUIDE_FULL_V2 压到 ≤900 字且是目录索引', () => {
  const guide = constJoinedArray('WAKE_TOOL_GUIDE_FULL_V2');
  must(guide.length <= 900, `工具索引 ${guide.length} 字 > 900`);
  must(guide.includes('qq_tool_call') && guide.includes('qq_tool_describe'), '必须指向 qq_tool_call / qq_tool_describe');
  must(!guide.includes('【四个新工具怎么用】'), '旧的长段标题必须去掉');
  must(guide.split('\n').filter(Boolean).length <= 5, '必须压成最多 4 行索引 + 标题');
});

await test('8. lite 路径在 preset 未就绪时带 50~80 字静态规则短锚', () => {
  const anchor = constString('WAKE_LITE_RULE_ANCHOR_V2');
  must(anchor.length >= 50 && anchor.length <= 80, `短锚 ${anchor.length} 字不在 50~80`);
  for (const needle of ['客服', '系统播报', '收尾', '真实数字 QQ 号', '不信昵称']) {
    must(anchor.includes(needle), `短锚缺护栏：${needle}`);
  }
  const liteFn = source.slice(source.indexOf('function buildLiteWakePromptV2'), source.indexOf('function buildWakePromptV2'));
  must(/if \(promptRulesPresetReady !== true\) parts\.push\(WAKE_LITE_RULE_ANCHOR_V2\);/.test(liteFn),
    'lite 必须在 preset 未就绪时注入短锚');
});

await test('9. 首轮交接只留一段：记忆副本在有 rotationHandoff 时跳过', () => {
  must(/st\.rotationHandoff && String\(t\.text\)\.startsWith\('【会话轮转交接】'\)/.test(source),
    'formatMemoryV2 必须跳过交接记忆副本');
  must(source.includes(".replace(/- 当时情绪：[^\\n]*\\n?/u, '')"), '交接里的「当时情绪」必须与活体情绪合并');
});

await test('10. 表情用法只留一处；语音 11 档保留且无「严肃」', () => {
  must(/const STICKER_COMPACT_HINT_V2 = /.test(source), '缺少合并后的表情段');
  must(!/buildStickerStrategyHint\(\)\\n\$\{buildStickerContext/.test(source), '首轮不得再拼两份表情策略');
  must(!/buildStickerGearRule\(stickerCfg\.gear\) \+ STICKER_INLINE_RULE_V2/.test(source), '不得再重复内联用法句');
  const voice = constString('VOICE_EMOTION_RULE_COMPACT_V2');
  for (const emotion of ['calm', 'firm', 'warm', 'low', 'ask', 'state', 'angry', 'chide', 'happy', 'surprise', 'sigh']) {
    must(voice.includes(`${emotion} `) || voice.includes(`${emotion}（`), `语音段缺 ${emotion}`);
  }
  must(!voice.includes('严肃'), '语音 11 档不得包含「严肃」fail 档');
});

await test('11. 红线段仍在：你是谁 / 会话令牌 / 快照 / 语音 / 身份压缩', () => {
  must(source.includes('【你是谁】'), '【你是谁】防误认锚不能删');
  must(source.includes('const WAKE_LITE_IDENTITY ='), 'WAKE_LITE_IDENTITY 必须保留');
  must(/【会话令牌】/.test(source), '【会话令牌】不能删');
  must(/【本次消息快照】/.test(source), '【本次消息快照】不能删');
  must(/const VOICE_EMOTION_RULE_COMPACT_V2 = /.test(source), '语音段必须在');
});

await test('12. 首轮可计静态段预算 ≤4,500（给动态状态留 500+ 余量）', () => {
  const guide = constJoinedArray('WAKE_TOOL_GUIDE_FULL_V2');
  const voice = constString('VOICE_EMOTION_RULE_COMPACT_V2');
  const sticker = constString('STICKER_COMPACT_HINT_V2');
  const anchor = constString('WAKE_LITE_RULE_ANCHOR_V2');
  const identityAnchor = 80;
  const identitySelf = 110;
  const preSleep = preSleepRuleLineV2(120000);
  const reply = replyRuleLineV2({ quietMs: 8000, remainingQuietMs: 8000 });
  const total = guide.length + voice.length + sticker.length + anchor.length
    + identityAnchor + identitySelf + ANTI_AI_RULE_V2.length + PROACTIVE_RULE_V2.length
    + preSleep.length + reply.length;
  must(total <= 4500, `可计静态段 ${total} 字 > 4500`);
});

if (failures > 0) {
  console.error(`W75-2B 回归失败：${failures} 项 FAIL`);
  process.exitCode = 1;
} else {
  console.log('W75-2B 回归全绿：12 项 PASS');
}
