#!/usr/bin/env node
/**
 * W48-AT5 · 自主日程（auto-tasks）与夜间闲时复盘（idle-review）全链路单测 + 静态契约审计
 *
 * 原则：
 *   - 纯原生 Node，零外部副作用：所有落盘/状态文件都在 os.tmpdir() 的 mkdtemp 夹具里；
 *   - 两个模块已落盘 ⇒ 真行为测试（校验 / 到点触发 / brake 硬拦 / outward 闸门 / 历史上限 / 原子恢复）；
 *   - 尚未落盘的 **上游接线**（bridge.js 路由、anywhere.ts 种类）只报明确 SKIP，不伪造 PASS；
 *   - 不 spawn 进程、不联网、不碰仓库里的 vivian/ 真实状态文件。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const AUTO_TASKS = path.join(ROOT, 'qq-bridge', 'src', 'phone-evolve', 'auto-tasks.mjs');
const IDLE_REVIEW = path.join(ROOT, 'qq-bridge', 'src', 'phone-evolve', 'idle-review.mjs');
const BRIDGE = path.join(ROOT, 'qq-bridge', 'src', 'bridge.js');
const ANYWHERE = path.join(ROOT, 'server', 'data', 'local', 'anywhere.ts');

let passCount = 0;
let failCount = 0;
let skipCount = 0;
const failures = [];

function pass(name, detail) {
  passCount += 1;
  console.log('PASS  ' + name + (detail ? ' — ' + detail : ''));
}
function fail(name, err) {
  failCount += 1;
  const msg = err && err.message ? err.message : String(err);
  failures.push(name + '：' + msg);
  console.log('FAIL  ' + name + ' — ' + msg);
}
function skip(name, reason) {
  skipCount += 1;
  console.log('SKIP  ' + name + ' — ' + reason);
  return { __skip: true };
}
async function test(name, fn) {
  try {
    const detail = await fn();
    if (detail && detail.__skip === true) return;
    pass(name, detail);
  } catch (err) {
    fail(name, err);
  }
}

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/* ------------------------------------------------------------------ */
/* 1. auto-tasks：真实行为                                              */
/* ------------------------------------------------------------------ */

await test('W48-1 auto-tasks：输入校验拒绝空标题 / 非法 kind / 非法 procedureId', async () => {
  if (!fs.existsSync(AUTO_TASKS)) return skip('auto-tasks.mjs 未落盘', 'AT1 待落盘');
  const mod = await import(pathToFileURL(AUTO_TASKS).href + '?w48=' + Date.now());
  assert.equal(typeof mod.validateAutoTaskInput, 'function', '缺少 validateAutoTaskInput');
  const bad = [
    [{}, null],
  ];
  const r1 = mod.validateAutoTaskInput({});
  assert.equal(r1.ok, false, '空任务必须拒绝');
  assert.ok(Array.isArray(r1.errors) && r1.errors.some((x) => x.includes('title')), '必须提示 title 必填');

  const r2 = mod.validateAutoTaskInput({ title: 'x', kind: 'cron', mode: 'procedure', procedureId: 'ok.proc' });
  assert.equal(r2.ok, false, '非法 kind 必须拒绝');

  const r3 = mod.validateAutoTaskInput({ title: 'x', kind: 'once', runAt: 1, mode: 'procedure', procedureId: 'bad id!' });
  assert.equal(r3.ok, false, '非法 procedureId 必须拒绝');

  const good = mod.validateAutoTaskInput({ title: '看消息', kind: 'interval', intervalMs: 120000, mode: 'procedure', procedureId: 'wechat.read' });
  assert.equal(good.ok, true);
  assert.equal(good.task.intervalMs, 120000);
  return '3 类非法输入全拒，合法输入归一';
});

await test('W48-2 auto-tasks：once / interval / daily 到点触发（未到点不跑）', async () => {
  if (!fs.existsSync(AUTO_TASKS)) return skip('auto-tasks.mjs 未落盘', 'AT1 待落盘');
  const mod = await import(pathToFileURL(AUTO_TASKS).href + '?w48=' + Date.now());
  const dir = makeTmp('w48-at-');
  const file = path.join(dir, 'auto-tasks.json');
  let now = 1_800_000_000_000;
  const store = mod.createAutoTaskStore({ file, clock: () => now });
  const ran = [];
  const runner = async (task) => { ran.push(task.title); return { ok: true }; };

  const once = await store.addTask({ title: '一次性', kind: 'once', runAt: now - 1000, mode: 'procedure', procedureId: 'demo.once' });
  assert.equal(once.ok, true);
  const interval = await store.addTask({ title: '周期', kind: 'interval', intervalMs: 60000, mode: 'procedure', procedureId: 'demo.interval' });
  const daily = await store.addTask({ title: '每日', kind: 'daily', dailyAt: '23:59', mode: 'procedure', procedureId: 'demo.daily' });
  assert.equal(interval.ok && daily.ok, true);

  /* 未到点：interval / daily 都不该在 t0 被跑。 */
  const early = store.dueTasks(now);
  assert.equal(early.some((t) => t.title === '周期'), false, 'interval 未到点不许跑');
  assert.equal(early.some((t) => t.title === '每日'), false, 'daily 未到点不许跑');
  assert.equal(early.some((t) => t.title === '一次性'), true, 'once 已到点必须进队列');

  const first = await store.runDueTasks({ now, runner });
  assert.equal(first.ok, true);
  assert.equal(first.ran, 1, '首跳只跑一次性');
  assert.deepEqual(ran, ['一次性']);

  now += 60000;
  const second = await store.runDueTasks({ now, runner });
  assert.ok(second.ran >= 1, 'interval 到点必须跑');
  assert.ok(ran.includes('周期'));
  const intervalTask = store.listTasks().tasks.find((t) => t.title === '周期');
  assert.ok(intervalTask.nextRunAt > now, 'interval 跑完必须推进下一次');

  const dailyTask = store.listTasks().tasks.find((t) => t.title === '每日');
  const atDaily = dailyTask.nextRunAt;
  assert.ok(atDaily > now, 'daily 必须给出下一次 HH:MM');
  now = atDaily;
  const third = await store.runDueTasks({ now, runner });
  assert.ok(ran.includes('每日'), 'daily 到点必须跑');
  assert.equal(third.ok, true);
  return 'once=1 / interval=1 / daily=1，未到点不跑';
});

await test('W48-3 auto-tasks：brakeActive=true 必硬拦（不进 runner、不写历史）', async () => {
  if (!fs.existsSync(AUTO_TASKS)) return skip('auto-tasks.mjs 未落盘', 'AT1 待落盘');
  const mod = await import(pathToFileURL(AUTO_TASKS).href + '?w48=' + Date.now());
  const dir = makeTmp('w48-brake-');
  const file = path.join(dir, 'auto-tasks.json');
  const now = 1_800_000_010_000;
  const store = mod.createAutoTaskStore({ file, clock: () => now });
  await store.addTask({ title: 'brake', kind: 'once', runAt: now - 1, mode: 'procedure', procedureId: 'demo.brake' });
  let calls = 0;
  const res = await store.runDueTasks({ now, runner: async () => { calls += 1; return { ok: true }; }, brakeActive: true });
  assert.equal(res.ok, false);
  assert.equal(res.aborted, true, '刹车必须 aborted');
  assert.equal(res.code, 'brake_active');
  assert.equal(calls, 0, '刹车时绝不调 runner');
  assert.equal(store.listTasks().history.length, 0, '刹车不留历史');
  return 'brake_active 硬拦、0 runner、0 历史';
});

await test('W48-4 auto-tasks：outward 默认严拦；full_freedom + authorizedChannel=true 才放行', async () => {
  if (!fs.existsSync(AUTO_TASKS)) return skip('auto-tasks.mjs 未落盘', 'AT1 待落盘');
  const mod = await import(pathToFileURL(AUTO_TASKS).href + '?w48=' + Date.now());
  const dir = makeTmp('w48-outward-');
  const file = path.join(dir, 'auto-tasks.json');
  let now = 1_800_000_020_000;
  const store = mod.createAutoTaskStore({ file, clock: () => now });
  let calls = 0;
  const runner = async () => { calls += 1; return { ok: true }; };

  const blockedTask = await store.addTask({
    title: '外发-未授权', kind: 'once', runAt: now - 1, mode: 'procedure', procedureId: 'demo.out',
    safetyLevel: 'outward', authorizedChannel: false,
  });
  assert.equal(blockedTask.ok, true);
  const blocked = await store.runDueTasks({ now, runner, policyMode: 'full_freedom', allowOutward: false });
  assert.equal(blocked.blocked, 1, 'outward 默认必须被闸门拦');
  assert.equal(blocked.ran, 0);
  const bTask = store.listTasks().tasks.find((t) => t.title === '外发-未授权');
  assert.equal(bTask.status, 'blocked');
  assert.match(String(bTask.lastResult), /blocked/);
  assert.equal(calls, 0, '拦截时绝不执行');

  const allowedTask = await store.addTask({
    title: '外发-已授权', kind: 'once', runAt: now - 1, mode: 'procedure', procedureId: 'demo.out',
    safetyLevel: 'outward', authorizedChannel: true,
  });
  assert.equal(allowedTask.ok, true);
  const allowed = await store.runDueTasks({ now, runner, policyMode: 'full_freedom', allowOutward: false });
  assert.equal(allowed.ran, 1, 'full_freedom + 授权通道必须放行');
  assert.equal(calls, 1);
  const aTask = store.listTasks().tasks.find((t) => t.title === '外发-已授权');
  assert.equal(aTask.status, 'done');
  return '默认拦 blocked；full_freedom+授权放行 ok';
});

await test('W48-5 auto-tasks：历史条数封顶 30、状态原子落盘且坏文件可恢复', async () => {
  if (!fs.existsSync(AUTO_TASKS)) return skip('auto-tasks.mjs 未落盘', 'AT1 待落盘');
  const mod = await import(pathToFileURL(AUTO_TASKS).href + '?w48=' + Date.now());
  const dir = makeTmp('w48-hist-');
  const file = path.join(dir, 'auto-tasks.json');
  let now = 1_800_000_030_000;
  const store = mod.createAutoTaskStore({ file, clock: () => now });
  const added = await store.addTask({ title: '连跑', kind: 'interval', intervalMs: 60000, mode: 'procedure', procedureId: 'demo.loop' });
  assert.equal(added.ok, true);
  for (let i = 0; i < 35; i += 1) {
    now += 60001;
    await store.runDueTasks({ now, runner: async () => ({ ok: true }) });
  }
  const listed = store.listTasks();
  assert.ok(listed.history.length <= mod.MAX_TASK_HISTORY, '历史不得超过 MAX_TASK_HISTORY');
  assert.equal(listed.history.length, mod.MAX_TASK_HISTORY, '35 跳后应正好封顶 30');

  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.schema, 1, '落盘必须带 schema');
  assert.equal(onDisk.tasks.length, 1);
  const leftovers = fs.readdirSync(dir).filter((n) => n.includes('.tmp-'));
  assert.equal(leftovers.length, 0, '原子写不得留 tmp 残片');

  const reopened = mod.createAutoTaskStore({ file, clock: () => now });
  assert.equal(reopened.listTasks().tasks.length, 1, '重启后必须恢复任务');

  fs.writeFileSync(file, '{坏 JSON', 'utf8');
  const recovered = mod.createAutoTaskStore({ file, clock: () => now });
  assert.equal(recovered.listTasks().tasks.length, 0, '坏文件按空库处理，不许抛');
  return '历史 30 封顶、无 tmp 残片、重开恢复、坏文件降级';
});

/* ------------------------------------------------------------------ */
/* 2. idle-review：候选识别 / 建议 / 冷却                                */
/* ------------------------------------------------------------------ */

await test('W48-6 idle-review：连续失败→回退建议；低成功率→重修建议；健康过程不入选', async () => {
  if (!fs.existsSync(IDLE_REVIEW)) return skip('idle-review.mjs 未落盘', 'AT1 待落盘');
  const mod = await import(pathToFileURL(IDLE_REVIEW).href + '?w48=' + Date.now());
  assert.equal(typeof mod.scanProceduresForReview, 'function', '缺少 scanProceduresForReview');

  const lib = {
    async list() {
      return [
        { id: 'wechat.read', title: '读消息', successCount: 2, failCount: 2, consecutiveFailures: 2 },
        { id: 'taobao.buy', title: '下单', runs: 4, successCount: 1, failCount: 3, consecutiveFailures: 0 },
        { id: 'ok.proc', title: '健康', runs: 5, successCount: 5, failCount: 0, consecutiveFailures: 0 },
      ];
    },
    async loadProcedure(id) { return { id, title: id + '-title', appPkg: 'com.demo', version: 3 }; },
    async loadRecord(id) {
      if (id === 'wechat.read') {
        return { currentVersion: 3, stats: { runs: 4, successCount: 2, failCount: 2, consecutiveFailures: 2, lastError: 'tap timeout' } };
      }
      if (id === 'taobao.buy') {
        return { currentVersion: 2, stats: { runs: 4, successCount: 1, failCount: 3, consecutiveFailures: 0, lastError: 'pay blocked' }, versions: [{ version: 2, stats: { successCount: 1, failCount: 3 } }] };
      }
      return { currentVersion: 1, stats: { runs: 5, successCount: 5, failCount: 0, consecutiveFailures: 0 } };
    },
    async getHistory(id) {
      if (id === 'wechat.read') {
        return { versions: [
          { version: 3, stats: { successCount: 1, failCount: 2 } },
          { version: 1, stats: { successCount: 4, failCount: 1 } },
        ] };
      }
      return { versions: [{ version: 2, stats: { successCount: 1, failCount: 3 } }] };
    },
  };

  const scan = await mod.scanProceduresForReview({ library: lib, now: 1_800_000_100_000, minSuccessRate: 0.75 });
  assert.equal(scan.ok, true);
  assert.equal(scan.needReview, true);
  const byId = Object.fromEntries(scan.candidates.map((c) => [c.id, c]));
  assert.ok(byId['wechat.read'], '连续失败必须入选');
  assert.equal(byId['wechat.read'].suggestion, 'rollback_recommended', '有稳定旧版 → 回退建议');
  assert.equal(byId['wechat.read'].hasStableFallback, true);
  assert.ok(byId['taobao.buy'], '低成功率必须入选');
  assert.equal(byId['taobao.buy'].suggestion, 'repair_needed', '无稳定旧版 → 重修建议');
  assert.equal(byId['ok.proc'], undefined, '健康过程不得入选');
  assert.match(scan.promptSummary, /wechat\.read/);
  assert.match(scan.promptSummary, /taobao\.buy/);
  return '2 候选（回退/重修）+ 健康过程不入选';
});

await test('W48-7 idle-review：冷却期内不重复触发；失败数新增或过冷却才放行', async () => {
  if (!fs.existsSync(IDLE_REVIEW)) return skip('idle-review.mjs 未落盘', 'AT1 待落盘');
  const mod = await import(pathToFileURL(IDLE_REVIEW).href + '?w48=' + Date.now());
  const dir = makeTmp('w48-idle-');
  const file = path.join(dir, 'idle-state.json');
  let now = 1_800_000_200_000;
  const tracker = mod.createIdleReviewTracker({ file, cooldownMs: 12 * 3600 * 1000, clock: () => now });
  const scan = { candidates: [{ id: 'wechat.read', consecutiveFailures: 2, successRate: 0.5 }] };

  assert.equal(tracker.shouldTriggerReview(scan), true, '首次必须触发');
  await tracker.markReviewed({ ids: ['wechat.read'], summary: '首轮', ok: true });
  assert.equal(tracker.shouldTriggerReview(scan), false, '冷却期同失败数不得重复触发');

  const worse = { candidates: [{ id: 'wechat.read', consecutiveFailures: 3, successRate: 0.5 }] };
  assert.equal(tracker.shouldTriggerReview(worse), true, '失败数新增必须放行');

  now += 13 * 3600 * 1000;
  assert.equal(tracker.shouldTriggerReview(scan), true, '过冷却必须放行');

  const state = tracker.getState();
  assert.equal(state.ok, true);
  assert.ok(state.reviews['wechat.read'], '状态必须落盘可读');
  return '冷却拦 / 新增放 / 过冷却放';
});

/* ------------------------------------------------------------------ */
/* 3. 静态契约：上游接线（未落盘只 SKIP，不伪造 PASS）                    */
/* ------------------------------------------------------------------ */

await test('W48-8 静态：bridge.js 含 /api/phone/auto-tasks 与 /api/phone/idle-review 路由', async () => {
  const src = fs.readFileSync(BRIDGE, 'utf8');
  const hasTasks = src.includes("'/api/phone/auto-tasks'");
  const hasReview = src.includes("'/api/phone/idle-review'");
  if (!hasTasks || !hasReview) {
    return skip('bridge 路由未落盘', 'AT2 待落盘：auto-tasks=' + hasTasks + ' idle-review=' + hasReview);
  }
  assert.match(src, /phone\/auto-tasks/, 'auto-tasks 路由');
  assert.match(src, /phone\/idle-review/, 'idle-review 路由');
  return '两条 /api/phone 路由齐备';
});

await test('W48-9 静态：anywhere.ts 覆盖 auto-task 与 idle-review 能力种类', async () => {
  const src = fs.readFileSync(ANYWHERE, 'utf8');
  const hasTask = /auto-task/.test(src);
  const hasReview = /idle-review/.test(src);
  if (!hasTask || !hasReview) {
    return skip('anywhere.ts 未覆盖新种类', 'AT2 待落盘：auto-task=' + hasTask + ' idle-review=' + hasReview);
  }
  assert.match(src, /auto-task/);
  assert.match(src, /idle-review/);
  return 'anywhere.ts 已覆盖两种能力';
});

console.log('');
console.log('W48 合计 ' + (passCount + failCount + skipCount) + ' 项：PASS ' + passCount + '，FAIL ' + failCount + '，SKIP ' + skipCount);
if (failCount > 0) {
  console.error('失败项：' + failures.join(' | '));
  process.exit(1);
}
console.log('W48 全绿（0 FAIL）');
