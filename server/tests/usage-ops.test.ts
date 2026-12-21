import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aggregateJsonlUsage } from '../routes/usage-ops.ts';

/** deepseek-flash 空闲时段单价（元/百万 token）：cacheMiss 1 / cacheHit 0.02 / output 4。 */
const SUNDAY_T = Date.UTC(2026, 10, 29, 4, 0, 0); // 2026-11-29 12:00 北京，周日 ⇒ 空闲时段

type TurnSpec = {
  key: string;
  t: number;
  turn: number;
  step?: number;
  model?: string;
  cacheMiss?: number;
  cacheHit?: number;
  cacheWrite?: number;
  output?: number;
  reasoning?: number;
};

function turnLine(spec: TurnSpec): string {
  return JSON.stringify({
    k: 'turn',
    t: spec.t,
    sid: 'session-test',
    key: spec.key,
    seq: 1,
    turn: spec.turn,
    step: spec.step ?? 1,
    retry: 0,
    model: spec.model ?? 'deepseek-flash',
    provider: 'deepseek-official',
    b: {
      cacheMiss: spec.cacheMiss ?? 0,
      cacheHit: spec.cacheHit ?? 0,
      cacheWrite: spec.cacheWrite ?? 0,
      output: spec.output ?? 0,
      reasoning: spec.reasoning ?? 0,
    },
  });
}

function near(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-12, `期望 ${expected}，实际 ${actual}`);
}

test('JSONL 降级聚合：按 key 折叠成 conversation，steps/token/cost 求和并按 ts 倒序', () => {
  const lines = [
    // 非 turn 记录与坏行必须被忽略（base=基线、evict=淘汰快照，都不是一次调用）
    JSON.stringify({ k: 'base', t: SUNDAY_T + 9000, sid: 'session-test', key: 'group:100001', seq: 1 }),
    '{ broken json',
    '',
    turnLine({ key: 'group:100001', t: SUNDAY_T, turn: 1, cacheMiss: 1000, cacheHit: 2000, output: 100 }),
    JSON.stringify({
      k: 'evict',
      t: SUNDAY_T + 9000,
      sid: 'session-test',
      key: 'group:100001',
      b: { cacheMiss: 999999, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0 },
      cost: 12,
      dropped: 3,
      maxSeq: 9,
    }),
    turnLine({ key: 'group:100001', t: SUNDAY_T + 2000, turn: 2, cacheMiss: 500, cacheHit: 1500, output: 50 }),
    turnLine({ key: 'private:200002', t: SUNDAY_T + 1000, turn: 1, cacheMiss: 100, cacheHit: 900, output: 10 }),
    turnLine({ key: 'internal:黑话学习', t: SUNDAY_T + 3000, turn: 5, cacheMiss: 50, cacheHit: 950, output: 20 }),
  ];

  const out = aggregateJsonlUsage(lines, { limit: 10, lowCacheThreshold: 0.5 });

  assert.equal(out.length, 3);
  // ts 倒序：internal(+3000) → group(+2000) → private(+1000)
  assert.deepEqual(out.map((c) => c.sessionKey), ['internal:黑话学习', 'group:100001', 'private:200002']);

  const group = out[1];
  assert.equal(group.steps, 2);
  assert.equal(group.inputTokens, 5000); // 1000+2000+500+1500
  assert.equal(group.cacheReadTokens, 3500); // 2000+1500
  assert.equal(group.outputTokens, 150); // 100+50
  // (1000+500)*1e-6 + (2000+1500)*0.02e-6 + 150*4e-6 = 0.00217
  near(group.cost, 0.00217);

  const priv = out[2];
  assert.equal(priv.steps, 1);
  assert.equal(priv.inputTokens, 1000);
  assert.equal(priv.outputTokens, 10);
  near(priv.cost, 100 * 1e-6 + 900 * 0.02e-6 + 10 * 4e-6);

  // limit 生效
  assert.equal(aggregateJsonlUsage(lines, { limit: 2, lowCacheThreshold: 0.5 }).length, 2);
});

test('正常字段映射：label/triggerSource/model/steps/各类 token/命中率/ts 逐字段正确', () => {
  const t = SUNDAY_T + 5000;
  const lines = [
    turnLine({
      key: 'group:751537649',
      t,
      turn: 190,
      step: 1,
      cacheMiss: 304936,
      cacheHit: 7936,
      output: 101,
    }),
  ];

  const [conv] = aggregateJsonlUsage(lines, { limit: 10, lowCacheThreshold: 0.5 });

  assert.equal(conv.sessionKey, 'group:751537649');
  assert.equal(conv.label, '群 751537649');
  assert.equal(conv.triggerSource, 'group');
  assert.equal(conv.model, 'deepseek-flash');
  assert.equal(conv.steps, 1);
  assert.equal(conv.inputTokens, 304936 + 7936); // input = cacheMiss + cacheHit + cacheWrite
  assert.equal(conv.cacheReadTokens, 7936);
  assert.equal(conv.outputTokens, 101);
  assert.equal(conv.ts, t);
  near(conv.cacheHitRate, 7936 / (304936 + 7936));
  near(conv.cost, 304936 * 1e-6 + 7936 * 0.02e-6 + 101 * 4e-6);
  assert.equal(conv.lowCacheAlert, true); // 2.5% 命中率 < 0.5

  // 前缀直译：console 一律显示「控制台」，private/internal 直译
  const [consoleConv] = aggregateJsonlUsage(
    [turnLine({ key: 'console:owner', t, turn: 1, cacheMiss: 10, cacheHit: 990 })],
    { limit: 10, lowCacheThreshold: 0.5 },
  );
  assert.equal(consoleConv.label, '控制台');
  assert.equal(consoleConv.triggerSource, 'console');

  const [internalConv] = aggregateJsonlUsage(
    [turnLine({ key: 'internal:黑话学习', t, turn: 1, cacheMiss: 10, cacheHit: 990 })],
    { limit: 10, lowCacheThreshold: 0.5 },
  );
  assert.equal(internalConv.label, '内部 黑话学习');
  assert.equal(internalConv.triggerSource, 'internal');

  const [otherConv] = aggregateJsonlUsage(
    [turnLine({ key: 'weird-key', t, turn: 1, cacheMiss: 10, cacheHit: 990 })],
    { limit: 10, lowCacheThreshold: 0.5 },
  );
  assert.equal(otherConv.triggerSource, 'other');
});

test('cacheHit=42 / cacheMiss=58 ⇒ 命中率 0.42，阈值 0.5 下 lowCacheAlert === true', () => {
  const lines = [turnLine({ key: 'group:1', t: SUNDAY_T, turn: 1, cacheMiss: 58, cacheHit: 42 })];
  const [conv] = aggregateJsonlUsage(lines, { limit: 10, lowCacheThreshold: 0.5 });
  near(conv.cacheHitRate, 0.42);
  assert.equal(conv.lowCacheAlert, true);
});

test('cacheHit=78 / cacheMiss=22 ⇒ 命中率 0.78，阈值 0.5 下 lowCacheAlert === false', () => {
  const lines = [turnLine({ key: 'group:2', t: SUNDAY_T, turn: 1, cacheMiss: 22, cacheHit: 78 })];
  const [conv] = aggregateJsonlUsage(lines, { limit: 10, lowCacheThreshold: 0.5 });
  near(conv.cacheHitRate, 0.78);
  assert.equal(conv.lowCacheAlert, false);
});

test('同一 (sessionKey,turn,step) 内 token 完全相同的重复记录只算一次，token 不同的全部累加', () => {
  const lines = [
    // 同一调用重复落盘：只算一条
    turnLine({ key: 'group:9', t: SUNDAY_T, turn: 7, step: 1, cacheMiss: 100, cacheHit: 900, output: 10 }),
    turnLine({ key: 'group:9', t: SUNDAY_T + 1, turn: 7, step: 1, cacheMiss: 100, cacheHit: 900, output: 10 }),
    // 同 turn 同 step 但 token 不同：两条独立调用，都要累加
    turnLine({ key: 'group:9', t: SUNDAY_T + 2, turn: 7, step: 2, cacheMiss: 100, cacheHit: 900, output: 10 }),
    turnLine({ key: 'group:9', t: SUNDAY_T + 3, turn: 7, step: 2, cacheMiss: 300, cacheHit: 700, output: 30 }),
  ];

  const [conv] = aggregateJsonlUsage(lines, { limit: 10, lowCacheThreshold: 0.5 });
  assert.equal(conv.steps, 3); // 1（去重后）+ 2（独立调用）
  assert.equal(conv.inputTokens, 1000 + 1000 + 1000); // 去重那条只算一次
  assert.equal(conv.outputTokens, 10 + 10 + 30);
});

test('limit 与 lowCacheThreshold 夹取：非法值回退缺省，越界值夹到范围', () => {
  const lines = [
    turnLine({ key: 'group:a', t: SUNDAY_T, turn: 1, cacheMiss: 22, cacheHit: 78 }),
    turnLine({ key: 'group:b', t: SUNDAY_T + 1, turn: 1, cacheMiss: 58, cacheHit: 42 }),
  ];

  // limit 非法 → 缺省 10；limit 0 → 夹到 1
  assert.equal(aggregateJsonlUsage(lines, { limit: Number.NaN, lowCacheThreshold: 0.5 }).length, 2);
  assert.equal(aggregateJsonlUsage(lines, { limit: 0, lowCacheThreshold: 0.5 }).length, 1);

  // 阈值非法（0 / 1.5 / NaN）一律回退 0.5：0.42 命中率仍应告警、0.78 不告警
  for (const bad of [0, 1.5, Number.NaN]) {
    const out = aggregateJsonlUsage(lines, { limit: 10, lowCacheThreshold: bad });
    const low = out.find((c) => c.sessionKey === 'group:b');
    const high = out.find((c) => c.sessionKey === 'group:a');
    assert.equal(low?.lowCacheAlert, true);
    assert.equal(high?.lowCacheAlert, false);
  }
});
