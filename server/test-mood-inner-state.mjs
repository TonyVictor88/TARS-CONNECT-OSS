#!/usr/bin/env node
/**
 * W182-B2 · 情绪页三层结构 + 契约 B innerState 只读审计。
 *
 * 覆盖三块：
 *  1. 服务端隐私闸（sanitizeInnerStateForMoodPanel）：master 域零明文、群号脱敏、念头排序/上限/TTL。
 *  2. 采集链路（collectInnerState）：:3220 HTTP 成功 → dsh-http；失败 → 文件回落 dsh-file；都没有 → none。
 *  3. 前端/接口静态红线：零 innerHTML、三层视图文案齐全、插件样式无裸色值、getMood 挂 innerState。
 *
 * 全部只读：不改任何文件、不写任何状态、不需要 :3210 / :3220 在线。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MOOD_TS = path.join(ROOT, 'server', 'data', 'local', 'mood.ts');
const MOOD_INDEX = path.join(ROOT, 'plugins', 'mood', 'index.ts');
const MOOD_UI = path.join(ROOT, 'plugins', 'mood', 'ui.js');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: ok === true, detail: ok === true ? '' : String(detail).slice(0, 220) });
}

const {
  sanitizeInnerStateForMoodPanel,
  collectInnerState,
  maskRoomKey,
  inNightWindowAt,
  sanitizeInnerStatePolicy,
  INNER_STATE_POLICY,
  MASTER_THOUGHT_MASKED,
} = await import(new URL('./data/local/mood.ts', import.meta.url).href);

/* ---------------- 1. 隐私闸 + 契约 B 形状 ---------------- */

// 夜间窗口按宿主本地时区计算。固定本地墙钟时间，让 CI 和开发机断言相同边界。
const NOW = new Date('2026-12-01T12:00:00').getTime();
const todayKey = (() => {
  const d = new Date(NOW);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();

const SECRET_MASTER = '私聊里主人说的那句绝不能出栈的原文';
const RAW_ROOM_KEY = 'group:200000001';

const fakeState = {
  version: 1,
  updatedAt: NOW - 30_000,
  moodTone: '轻松 · 略好奇',
  focusByDomain: {
    master: { text: SECRET_MASTER, updatedAt: NOW - 120_000 },
    public: { text: '刚巡逻看到新游预告', updatedAt: NOW - 240_000 },
    rooms: {
      [RAW_ROOM_KEY]: { text: '群里在聊周末开黑', updatedAt: NOW - 60_000 },
      'group:751537649': { text: '', updatedAt: NOW - 60_000 },
    },
  },
  pendingThoughts: [
    { id: 'a', domain: 'public', content: '想待会分享下刚看到的更新公告', sourceKind: 'patrol', priority: 2, createdAt: NOW - 60_000, expiresAt: NOW + 3_600_000 },
    { id: 'b', domain: 'master', content: SECRET_MASTER, sourceKind: 'chat', priority: 3, createdAt: NOW - 60_000, expiresAt: NOW + 600_000 },
    { id: 'c', domain: 'public', content: '过期了就没必要再挂', sourceKind: 'chat', priority: 1, createdAt: NOW - 900_000, expiresAt: NOW - 1_000 },
    { id: 'd', domain: 'room', content: '群里那句还没回完', sourceKind: 'unfinished', priority: 3, createdAt: NOW - 300_000, expiresAt: NOW + 1_200_000, consumedAt: NOW - 20_000 },
  ],
  spontaneous: {
    lastGlobalAt: NOW - 600_000,
    lastByRoom: { [RAW_ROOM_KEY]: NOW - 600_000 },
    unansweredByRoom: { [RAW_ROOM_KEY]: 1 },
    dailyCountByRoom: { master: 2, [RAW_ROOM_KEY]: 1 },
    dailyDateKey: todayKey,
  },
};

const panel = sanitizeInnerStateForMoodPanel(fakeState, {
  now: NOW,
  gear: 'active',
  source: 'dsh-http',
  policyConstants: { globalCooldownMs: 2_700_000, roomCooldownMs: 5_400_000, nightWindow: '01:30-07:30' },
});
const panelText = JSON.stringify(panel);

check('契约 B · available/source/gear 正确', panel.available === true && panel.source === 'dsh-http' && panel.gear === 'active', `${panel.available}/${panel.source}/${panel.gear}`);
check('契约 B · moodTone 透传', panel.moodTone === '轻松 · 略好奇', panel.moodTone);
check('隐私 · master 域原文零出栈', !panelText.includes(SECRET_MASTER) && !panelText.includes('绝不能出栈'), 'master 原文泄漏');
check('隐私 · master focus 只给 present/masked/charCount/updatedAt', panel.focus.master.present === true
  && panel.focus.master.masked === true
  && panel.focus.master.charCount === Array.from(SECRET_MASTER).length
  && Object.keys(panel.focus.master).sort().join(',') === 'charCount,masked,present,updatedAt', JSON.stringify(panel.focus.master));
check('隐私 · public 域原文透明', panel.focus.public.text === '刚巡逻看到新游预告', panel.focus.public.text);
check('隐私 · 群号脱敏为「群 · ****末4位」', panel.focus.rooms.length === 1
  && panel.focus.rooms[0].roomLabel === '群 · ****0001'
  && !panelText.includes('200000001'), JSON.stringify(panel.focus.rooms));

const thoughts = panel.pendingThoughts;
check('念头 · 过期未消费条目被剔除（4 → 3）', thoughts.length === 3, `得到 ${thoughts.length} 条`);
check('念头 · 按优先级降序（P3 在前）', thoughts[0].priority === 3 && thoughts[1].priority === 3 && thoughts[2].priority === 2, thoughts.map((t) => t.priority).join(','));
const masterThought = thoughts.find((t) => t.domain === 'master');
check('念头 · master 条目 content 固定折叠文案 + masked', !!masterThought
  && masterThought.masked === true
  && masterThought.content === MASTER_THOUGHT_MASKED
  && !panelText.includes(SECRET_MASTER), JSON.stringify(masterThought));
check('念头 · remainingMs 按 now 计算', thoughts.every((t) => Number.isInteger(t.remainingMs) && t.remainingMs >= 0), JSON.stringify(thoughts.map((t) => t.remainingMs)));
check('念头 · 已消费条目 consumed=true 保留', thoughts.some((t) => t.id === 'd' && t.consumed === true), JSON.stringify(thoughts.map((t) => t.id)));

const sp = panel.spontaneous;
check('冒泡 · active + 安静 10m ≥8m → 可冒泡', sp.gearAllowsBubble === true, String(sp.gearAllowsBubble));
check('冒泡 · 全局冷却剩余 45m-10m', sp.globalCooldownRemainingMs === 2_100_000, String(sp.globalCooldownRemainingMs));
check('冒泡 · 主人配额 2/6', sp.masterDaily.used === 2 && sp.masterDaily.cap === 6, JSON.stringify(sp.masterDaily));
check('冒泡 · 各房配额/锁/房间冷却', sp.rooms.length === 1
  && sp.rooms[0].roomLabel === '群 · ****0001'
  && sp.rooms[0].dailyUsed === 1
  && sp.rooms[0].dailyCap === 2
  && sp.rooms[0].unansweredLocked === true
  && sp.rooms[0].cooldownRemainingMs === 4_800_000, JSON.stringify(sp.rooms));
check('冒泡 · policyConstants 随结果下发', panel.policyConstants.globalCooldownMs === 2_700_000 && panel.policyConstants.nightWindow === '01:30-07:30', JSON.stringify(panel.policyConstants));

/* 挡位准入的三档口径 */
const mk = (gear, gapMs) => sanitizeInnerStateForMoodPanel(
  { ...fakeState, spontaneous: { ...fakeState.spontaneous, lastGlobalAt: NOW - gapMs } },
  { now: NOW, gear, source: 'dsh-file' },
).spontaneous;
check('挡位 · ambient + 安静 10m（<15m）不可冒泡', mk('ambient', 600_000).gearAllowsBubble === false);
check('挡位 · ambient + 安静 16m 可冒泡', mk('ambient', 960_000).gearAllowsBubble === true);
check('挡位 · sleep 一律暂停', mk('sleep', 86_400_000).gearAllowsBubble === false);
check('挡位 · active + 安静 5m（<8m）不可冒泡', mk('active', 300_000).gearAllowsBubble === false);
check('挡位 · unknown 不冒充可冒泡', mk('unknown', 86_400_000).gearAllowsBubble === false);

/* 深夜窗 */
const NIGHT_NOW = new Date('2026-12-01T03:00:00').getTime();
check('深夜窗 · 03:00 处于 01:30-07:30', inNightWindowAt(NIGHT_NOW) === true);
check('深夜窗 · 01:29 不在窗内', inNightWindowAt(new Date('2026-12-01T01:29:00').getTime()) === false);
check('深夜窗 · 01:30 起点算在窗内', inNightWindowAt(new Date('2026-12-01T01:30:00').getTime()) === true);
check('深夜窗 · 07:30 终点不算在窗内', inNightWindowAt(new Date('2026-12-01T07:30:00').getTime()) === false);
const nightPanel = sanitizeInnerStateForMoodPanel(fakeState, { now: NIGHT_NOW, gear: 'active', source: 'dsh-http' });
check('深夜窗 · 面板 inNightWindow 联动', nightPanel.spontaneous.inNightWindow === true, String(nightPanel.spontaneous.inNightWindow));

/* 房间键脱敏抽样 */
check('脱敏 · group 键', maskRoomKey('group:751537649') === '群 · ****7649', maskRoomKey('group:751537649'));
check('脱敏 · private 键末四位全零', maskRoomKey('private:100000000') === '私聊 · ****0000', maskRoomKey('private:100000000'));
check('脱敏 · private 键非零末四位', maskRoomKey('private:000004763') === '私聊 · ****4763', maskRoomKey('private:000004763'));
check('脱敏 · master 键', maskRoomKey('master') === '主人私域', maskRoomKey('master'));
check('脱敏 · 空键不炸', maskRoomKey(null) === '房间 · ****', maskRoomKey(null));

/* 缺数据 / 坏数据一律安全回落 */
const empty = sanitizeInnerStateForMoodPanel(null, { now: NOW, gear: 'active', source: 'none' });
check('回落 · 无数据 available=false 且形状完整', empty.available === false
  && empty.source === 'none'
  && empty.focus.master.masked === true
  && Array.isArray(empty.pendingThoughts)
  && empty.spontaneous.masterDaily.cap === INNER_STATE_POLICY.dailyCapMaster, JSON.stringify(empty).slice(0, 160));
check('回落 · 坏数据不抛（字符串/数组）', (() => {
  try {
    sanitizeInnerStateForMoodPanel('bad', { now: NOW });
    sanitizeInnerStateForMoodPanel([1, 2, 3], { now: NOW });
    return true;
  } catch { return false; }
})());
check('回落 · policyConstants 非法值逐项回落', (() => {
  const p = sanitizeInnerStatePolicy({ globalCooldownMs: -1, dailyCapRoom: 'x', nightWindow: '99:99-xx' });
  return p.globalCooldownMs === INNER_STATE_POLICY.globalCooldownMs
    && p.dailyCapRoom === INNER_STATE_POLICY.dailyCapRoom
    && p.nightWindow === INNER_STATE_POLICY.nightWindow;
})());

const staleDay = sanitizeInnerStateForMoodPanel(
  { ...fakeState, spontaneous: { ...fakeState.spontaneous, dailyDateKey: '2020-01-01' } },
  { now: NOW, gear: 'active', source: 'dsh-file' },
);
check('配额 · 跨日旧计数归零', staleDay.spontaneous.masterDaily.used === 0
  && staleDay.spontaneous.rooms[0].dailyUsed === 0, JSON.stringify(staleDay.spontaneous.masterDaily));

/* ---------------- 2. 采集链路（HTTP 优先 / 文件回落 / 都没有） ---------------- */

const httpCollected = await collectInnerState({
  getJson: async (port, pathname) => (pathname.includes('inner-state')
    ? { ok: true, data: { ok: true, state: fakeState, policyConstants: { globalCooldownMs: 2_700_000 } } }
    : { ok: true, data: { gear: 'ambient' } }),
  readLocalFile: () => null,
});
check('采集 · HTTP 成功 → dsh-http + 挡位', httpCollected.source === 'dsh-http' && httpCollected.gear === 'ambient', `${httpCollected.source}/${httpCollected.gear}`);

const fileCollected = await collectInnerState({
  getJson: async () => ({ ok: false, error: 'http_404' }),
  readLocalFile: () => fakeState,
});
check('采集 · HTTP 失败 → dsh-file 回落', fileCollected.source === 'dsh-file' && fileCollected.raw === fakeState, fileCollected.source);

const noneCollected = await collectInnerState({
  getJson: async () => ({ ok: false, error: 'econnrefused' }),
  readLocalFile: () => null,
});
check('采集 · 两路都无 → none', noneCollected.source === 'none' && noneCollected.raw === null, noneCollected.source);

const throwingCollected = await collectInnerState({
  getJson: async () => { throw new Error('boom'); },
  readLocalFile: () => null,
});
check('采集 · 上游抛错不炸整条 /api/mood', throwingCollected.source === 'none', JSON.stringify(throwingCollected).slice(0, 120));

/* ---------------- 3. 静态红线审计 ---------------- */

const uiSrc = fs.readFileSync(MOOD_UI, 'utf8');
const moodSrc = fs.readFileSync(MOOD_TS, 'utf8');
const indexSrc = fs.readFileSync(MOOD_INDEX, 'utf8');

check('前端 · 零 innerHTML / document.write / outerHTML', !/innerHTML|document\.write|outerHTML/.test(uiSrc));
check('前端 · 三层文案齐全（Hero / 心智 / 冒泡 / 折叠诊断）', uiSrc.includes('mood-hero-tone')
  && uiSrc.includes('连续心智与念头队列')
  && uiSrc.includes('主动冒泡与防刷屏护栏')
  && uiSrc.includes('底层情绪判定与影子统计')
  && uiSrc.includes('七维情绪量表'));
check('前端 · 空态文案「脑子里暂时清净，没有挂着的事」', uiSrc.includes('脑子里暂时清净，没有挂着的事'));
check('前端 · 1 秒本地倒计时（不新增轮询）', uiSrc.includes('startMoodTicker') && /setInterval\([\s\S]{0,600}?\},\s*1000\)/.test(uiSrc));
check('前端 · master 只显示折叠字数，不渲染原文', uiSrc.includes('已隐私折叠'));

const cssStart = uiSrc.indexOf('const MOOD_LAYER_CSS');
const cssEnd = uiSrc.indexOf("].join('\\n');", cssStart);
const cssBlock = cssStart >= 0 && cssEnd > cssStart ? uiSrc.slice(cssStart, cssEnd) : '';
check('样式 · 插件作用域样式块存在且幂等注入', cssBlock.length > 500 && uiSrc.includes("getElementById('mood-layer-css')"));
check('样式 · 无裸 #hex 色值', !/#[0-9a-fA-F]{3,8}\b/.test(cssBlock), (cssBlock.match(/#[0-9a-fA-F]{3,8}\b/) || [''])[0]);
check('样式 · 无数值 rgba（全走 var 令牌）', !/rgba?\(\s*\d/.test(cssBlock), (cssBlock.match(/rgba?\(\s*\d[^)]*/) || [''])[0]);
check('样式 · 只读发光令牌 var(--led-rgb)/var(--led)', /var\(--led(-rgb)?\)/.test(cssBlock));

check('接口 · mood.ts 导出隐私闸与采集器', /export function sanitizeInnerStateForMoodPanel/.test(moodSrc)
  && /export async function collectInnerState/.test(moodSrc)
  && /export function maskRoomKey/.test(moodSrc));
check('接口 · getMood 响应追加 innerState', /innerState,\s*\n\s*};/.test(moodSrc));
check('接口 · inner-state 端点与 800ms 超时', /\/orchestrator\/api\/inner-state/.test(moodSrc) && /INNER_STATE_TIMEOUT_MS = 800/.test(moodSrc));
check('接口 · 本地回落候选包含 vivian/state/superagent', /vivian/.test(moodSrc) && /entity-inner-state\.json/.test(moodSrc));
check('接口 · 降级分支也带 innerState（source=none）', /innerState: sanitizeInnerStateForMoodPanel\(null/.test(indexSrc));

/* ---------------- 汇总 ---------------- */

const failed = results.filter((r) => !r.ok);
results.forEach((r) => {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} · ${r.name}${r.ok ? '' : ' · ' + r.detail}`);
});
console.log('');
console.log(`结果：${results.length - failed.length} PASS / ${failed.length} FAIL`);
process.exit(failed.length ? 1 : 0);
