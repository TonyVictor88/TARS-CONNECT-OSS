#!/usr/bin/env node
/**
 * test-tui-log-filter.mjs —— W182-C 三档视图 + 令牌脱敏静态回归
 * 只读 ui/tui-log.js（classic IIFE，import 即执行并挂 globalThis.__TuiLog），不联网、不写盘。
 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

await import(pathToFileURL(path.join(REPO, 'ui/tui-log.js')).href);
const T = globalThis.__TuiLog;

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS  ' + name); }
  catch (err) { fail += 1; console.log('FAIL  ' + name + '\n      ' + (err && err.message)); }
}

assert(T && typeof T.classifyTuiBlocks === 'function', '__TuiLog.classifyTuiBlocks 缺失');
assert(T && typeof T.filterBlocksForMode === 'function', '__TuiLog.filterBlocksForMode 缺失');
assert(T && typeof T.tierOfRecord === 'function', '__TuiLog.tierOfRecord 缺失');

/* ---------- CASE-1：T3 噪音三档处理 ---------- */
check('CASE-1 T3 噪音三档处理', () => {
  const t3Records = [
    { text: '> Time sampled: 0.42s' },
    { text: '► heartbeat' },
    { text: '心跳 ping' },
    { text: 'heartbeat ok' },
  ];
  const blocks = T.classifyTuiBlocks(t3Records);
  assert.equal(blocks.length, 4, '分类后应为 4 条');

  for (const mode of ['compact', 'full']) {
    const r = T.filterBlocksForMode(blocks, mode);
    assert.equal(r.hiddenCounts.T3, 4, `[${mode}] hiddenCounts.T3 === 4`);
    assert.ok(!r.blocks.some((b) => b.tier === 'T3'), `[${mode}] blocks 中不得残留 T3`);
  }

  const raw = T.filterBlocksForMode(blocks, 'raw');
  assert.equal(raw.blocks.length, 4, '[raw] blocks.length === 4');
  assert.equal(raw.hiddenCounts.T3, 0, '[raw] hiddenCounts.T3 === 0');
});

/* ---------- CASE-2：T2 折叠与展开 ---------- */
check('CASE-2 T2 折叠与展开', () => {
  const origA = '[orchestr] ' + '长注入'.repeat(80);
  const origB = 'thinking about the plan ' + 'x'.repeat(200);
  const t2Records = [
    { blockType: 'tool-call', text: origA },
    { text: origB },
  ];
  assert.equal(T.tierOfRecord(t2Records[0]), 'T2', '记录 A 应归 T2');
  assert.equal(T.tierOfRecord(t2Records[1]), 'T2', '记录 B 应归 T2');

  const blocks = T.classifyTuiBlocks(t2Records);

  const compact = T.filterBlocksForMode(blocks, 'compact');
  assert.equal(compact.compactedCounts.T2, 2, '[compact] compactedCounts.T2 === 2');
  for (const b of compact.blocks) {
    assert.equal(b.compacted, true, '[compact] 两条均应 compacted === true');
    assert.ok(b.text.length <= 121, `[compact] 折叠后长度 <= 121（实际 ${b.text.length}）`);
    assert.ok(b.text.endsWith('…'), '[compact] 折叠后应以 … 结尾');
  }

  const full = T.filterBlocksForMode(blocks, 'full');
  assert.equal(full.blocks.length, 2, '[full] 两条均保留');
  for (const b of full.blocks) {
    assert.ok(!b.compacted, '[full] compacted 应为 falsy');
  }
  assert.ok(full.blocks[0].text.length >= origA.length, '[full] A 文本不被截断');
  assert.ok(full.blocks[1].text.length >= origB.length, '[full] B 文本不被截断');
});

/* ---------- CASE-3：令牌脱敏 raw 也强制 ---------- */
check('CASE-3 令牌脱敏 raw 也强制', () => {
  const tokenRecords = [
    { text: '【会话令牌】SESS-abc-123' },
    { text: 'agent_token: SECRET1' },
    { text: 'x-console-token=SECRET2' },
    { text: 'Authorization: Bearer SECRET3.SECRET3.SECRET3' },
    { text: 'sk-SECRET4' },
    { text: 'see?token=SECRET5' },
  ];
  const secrets = ['SESS-abc-123', 'SECRET1', 'SECRET2', 'SECRET3', 'SECRET4', 'SECRET5'];
  const blocks = T.classifyTuiBlocks(tokenRecords);
  const raw = T.filterBlocksForMode(blocks, 'raw');
  assert.equal(raw.blocks.length, 6, '[raw] 六条均保留');
  for (const b of raw.blocks) {
    for (const secret of secrets) {
      assert.ok(!b.text.includes(secret), `[raw] 文本不得含原始令牌 ${secret}：${b.text}`);
    }
    assert.ok(b.text.includes('***'), `[raw] 文本应含 *** 脱敏占位：${b.text}`);
  }
});

/* ---------- CASE-4：T0 永不折叠永不丢弃 ---------- */
check('CASE-4 T0 永不折叠永不丢弃', () => {
  const orig0 = 'ERR 熔断 鉴权失败' + 'y'.repeat(300);
  const t0Record = { blockType: 'message', isError: true, text: orig0 };
  assert.equal(T.tierOfRecord(t0Record), 'T0');
  const blocks = T.classifyTuiBlocks([t0Record]);

  for (const mode of ['compact', 'full', 'raw']) {
    const r = T.filterBlocksForMode(blocks, mode);
    assert.equal(r.blocks.length, 1, `[${mode}] T0 必须保留`);
    const b = r.blocks[0];
    assert.equal(b.tier, 'T0', `[${mode}] tier === 'T0'`);
    assert.ok(!b.compacted, `[${mode}] T0 不得 compacted`);
    assert.ok(b.text.length >= orig0.length, `[${mode}] T0 文本不被截断（原 ${orig0.length}，实 ${b.text.length}）`);
  }
});

/* ---------- CASE-5：tierOfRecord 六种映射 ---------- */
check('CASE-5 tierOfRecord 六种映射', () => {
  const cases = [
    [{ text: 'ERR 连接失败' }, 'T0'],
    [{ text: '普通群消息：今天吃什么' }, 'T1'],
    [{ blockType: 'tool-call', text: 'ls -la' }, 'T2'],
    [{ text: 'Thinking: 我应该先看日志' }, 'T2'],
    [{ text: '> Time sampled: total 0.3s' }, 'T3'],
    [{ text: '► caret' }, 'T3'],
  ];
  for (const [rec, expected] of cases) {
    assert.equal(T.tierOfRecord(rec), expected, `记录 ${JSON.stringify(rec.text ?? rec.blockType)} 应归 ${expected}`);
  }
});

/* ---------- CASE-6：hiddenCounts 三档计数 ---------- */
check('CASE-6 hiddenCounts 三档计数', () => {
  const mix = [
    { text: 'ERR 故障甲' },
    { text: 'ERR 故障乙' },
    { text: '普通消息甲' },
    { text: '普通消息乙' },
    { text: '普通消息丙' },
    { blockType: 'tool-call', text: 'ls -la' },
    { text: 'Thinking: 先看日志' },
    { text: '> Time sampled: 0.1s' },
    { text: '► caret' },
    { text: 'heartbeat' },
    { text: '心跳 ping' },
  ];
  const blocks = T.classifyTuiBlocks(mix);
  assert.equal(blocks.length, 11, '夹具应为 11 条');

  const compact = T.filterBlocksForMode(blocks, 'compact');
  assert.equal(compact.hiddenCounts.T3, 4, '[compact] hiddenCounts.T3 === 4');
  assert.equal(compact.hiddenCounts.T0, 0, '[compact] hiddenCounts.T0 === 0');
  assert.equal(compact.hiddenCounts.T1, 0, '[compact] hiddenCounts.T1 === 0');
  assert.equal(compact.hiddenCounts.T2, 0, '[compact] hiddenCounts.T2 === 0');
  assert.equal(compact.compactedCounts.T2, 2, '[compact] compactedCounts.T2 === 2');
  assert.equal(compact.blocks.length, 7, '[compact] blocks.length === 7');

  const full = T.filterBlocksForMode(blocks, 'full');
  assert.equal(full.hiddenCounts.T3, 4, '[full] hiddenCounts.T3 === 4');
  assert.equal(full.compactedCounts.T2, 0, '[full] compactedCounts.T2 === 0');
  assert.equal(full.blocks.length, 7, '[full] blocks.length === 7');

  const raw = T.filterBlocksForMode(blocks, 'raw');
  assert.equal(raw.hiddenCounts.T0, 0, '[raw] hiddenCounts.T0 === 0');
  assert.equal(raw.hiddenCounts.T1, 0, '[raw] hiddenCounts.T1 === 0');
  assert.equal(raw.hiddenCounts.T2, 0, '[raw] hiddenCounts.T2 === 0');
  assert.equal(raw.hiddenCounts.T3, 0, '[raw] hiddenCounts.T3 === 0');
  assert.equal(raw.blocks.length, 11, '[raw] blocks.length === 11');

  const illegal = T.filterBlocksForMode(blocks, 'nope');
  assert.equal(illegal.hiddenCounts.T3, 4, '[nope] 回落 compact：hiddenCounts.T3 === 4');
  assert.equal(illegal.compactedCounts.T2, 2, '[nope] 回落 compact：compactedCounts.T2 === 2');
  assert.equal(illegal.blocks.length, 7, '[nope] 回落 compact：blocks.length === 7');
});

console.log(`\n${pass + fail} tests, ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
