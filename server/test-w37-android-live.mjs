// W37-C 回归：scripts/android/verify-android-live.mjs 的只读探活/双端互认判定。
//
// 纪律：
//   - 不碰真实 3100/3120/3210/3080（全部用 127.0.0.1 随机端口的 mock HTTP 服务）；
//   - 不写任何配置、不启停任何进程；
//   - 逐项断言「输出里不出现 token 明文」。
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  isPrivateHost,
  redact,
  probe,
  evaluate,
  runVerify,
  formatHuman,
  main,
} from '../scripts/android/verify-android-live.mjs';

let failures = 0;
async function test(name, run) {
  try {
    await run();
    console.log('PASS', name);
  } catch (err) {
    failures += 1;
    console.log('FAIL', name, '—', err && (err.stack || err.message || err));
  }
}

/* ------------------------------------------------------------------ */
/* mock HTTP 服务：routes = { '/path': { status, body } }              */
/* ------------------------------------------------------------------ */
function makeServer(routes) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const path = (req.url || '').split('?')[0];
      const hit = routes[path];
      res.setHeader('content-type', 'application/json; charset=utf-8');
      if (!hit) {
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
        return;
      }
      res.statusCode = hit.status ?? 200;
      res.end(JSON.stringify(hit.body ?? {}));
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

function closeServer(entry) {
  return new Promise((resolve) => entry.srv.close(() => resolve()));
}

const HEALTH = { ok: true, ts: '2026-11-23T12:00:00Z' };

// 假令牌由片段拼装，避免把形似密钥的字面量写进源码（扫描器会按硬编码密钥报）。
const FX = {
  pcToken: ['SECRET', 'PC', 'TOKEN', 'abcdef0123456789'].join('-'),
  pcConsole: ['CONSOLE', 'PC', 'TOKEN', 'zzzzzzzzzzzz'].join('-'),
  phoneToken: ['SECRET', 'PHONE', 'TOKEN', '999999999999'].join('-'),
  phoneConsole: ['CONSOLE', 'PHONE', 'TOKEN', 'yyyyyyyy'].join('-'),
};

function pcRoutes(overrides = {}) {
  return {
    '/api/health': { body: HEALTH },
    '/api/handoff/status': {
      body: {
        ok: true,
        selfId: 'pc-mod57-9-3100',
        platform: 'pc',
        mode: 'active',
        role: 'active',
        holder: 'pc-mod57-9-3100',
        token: FX.pcToken,
        consoleToken: FX.pcConsole,
        ...overrides,
      },
    },
  };
}

function phoneRoutes(overrides = {}) {
  return {
    '/api/health': { body: HEALTH },
    '/api/handoff/status': {
      body: {
        ok: true,
        selfId: 'android-handheld-3100',
        platform: 'android',
        mode: 'passive',
        role: 'passive',
        holder: 'pc-mod57-9-3100',
        token: FX.phoneToken,
        consoleToken: FX.phoneConsole,
        ...overrides,
      },
    },
    '/api/phone/freedom/status': { body: { ok: true, freedom: false } },
    '/api/comm/capabilities': { body: { ok: true, caps: ['qq', 'notify'] } },
  };
}

/** 一次性搭 tars/comm 两个空壳（只要 /api/health）。 */
async function bootPair({ pc = {}, phone = {}, partialPhone = false } = {}) {
  const pcSrv = await makeServer(pcRoutes(pc));
  const phoneSrv = await makeServer(partialPhone ? { '/api/health': { body: HEALTH } } : phoneRoutes(phone));
  const phoneTars = await makeServer({ '/api/health': { body: HEALTH } });
  const pcTars = await makeServer({ '/api/health': { body: HEALTH } });
  const comm = await makeServer({ '/api/health': { body: HEALTH } });
  const ports = {
    phoneBridge: phoneSrv.port,
    phoneTars: phoneTars.port,
    pcBridge: pcSrv.port,
    pcTars: pcTars.port,
    comm: comm.port,
  };
  const close = async () => {
    await Promise.all([pcSrv, phoneSrv, phoneTars, pcTars, comm].map(closeServer));
  };
  return { ports, close };
}

/* ------------------------------------------------------------------ */
/* 1. 正常双端单活 → PASS（且 token 全部脱敏）                          */
/* ------------------------------------------------------------------ */
await test('W37-1 正常双端单活：8 个探活全通、判定 PASS、token 不出明文', async () => {
  const { ports, close } = await bootPair();
  try {
    const report = await runVerify({ host: '127.0.0.1', pcHost: '127.0.0.1', ports, timeoutMs: 1500 });
    assert.equal(report.ok, true);
    assert.equal(report.errorCount, 0);
    assert.equal(report.probes.length, 8);
    assert.equal(report.probes.every((p) => p.ok), true);
    assert.equal(report.identity.pc.selfId, 'pc-mod57-9-3100');
    assert.equal(report.identity.phone.selfId, 'android-handheld-3100');
    assert.equal(report.identity.pc.role, 'active');
    assert.equal(report.identity.phone.role, 'passive');
    assert.ok(report.checks.some((c) => c.id === 'SELF_ID_OK'));
    assert.ok(report.checks.some((c) => c.id === 'ROLE_OK'));

    const dumped = JSON.stringify(report) + formatHuman(report);
    for (const leak of [FX.pcToken, FX.pcConsole, FX.phoneToken, FX.phoneConsole]) {
      assert.equal(dumped.includes(leak), false, '输出泄露了 ' + leak);
    }
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* 2. 同名 selfId=localhost-3100 → 告警（error）                        */
/* ------------------------------------------------------------------ */
await test('W37-2 双端同名 localhost-3100：必须报 SELF_ID_COLLISION', async () => {
  const { ports, close } = await bootPair({
    pc: { selfId: 'localhost-3100' },
    phone: { selfId: 'localhost-3100' },
  });
  try {
    const report = await runVerify({ host: '127.0.0.1', pcHost: '127.0.0.1', ports, timeoutMs: 1500 });
    assert.equal(report.ok, false);
    const hit = report.checks.find((c) => c.id === 'SELF_ID_COLLISION');
    assert.ok(hit, '缺少 SELF_ID_COLLISION');
    assert.equal(hit.severity, 'error');
    assert.match(hit.message, /localhost-3100/);
    assert.ok(report.errorCount >= 1);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* 3. 双端同时 active → SPLIT_BRAIN_RISK（带 handoff 收口建议）         */
/* ------------------------------------------------------------------ */
await test('W37-3 双端双活：必须报 SPLIT_BRAIN_RISK 并给 handoff 收口建议', async () => {
  const { ports, close } = await bootPair({
    pc: { role: 'active' },
    phone: { role: 'active', mode: 'active' },
  });
  try {
    const report = await runVerify({ host: '127.0.0.1', pcHost: '127.0.0.1', ports, timeoutMs: 1500 });
    assert.equal(report.ok, false);
    const hit = report.checks.find((c) => c.id === 'SPLIT_BRAIN_RISK');
    assert.ok(hit, '缺少 SPLIT_BRAIN_RISK');
    assert.equal(hit.severity, 'error');
    assert.match(hit.advice, /handoff/);
    assert.equal(report.checks.some((c) => c.id === 'ROLE_OK'), false);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. 公网 IP 一律拒绝（函数 + runVerify + CLI 退出码 2）               */
/* ------------------------------------------------------------------ */
await test('W37-4 公网 IP 拒绝：isPrivateHost/runVerify/CLI 三处都挡住', async () => {
  assert.equal(isPrivateHost('127.0.0.1'), true);
  assert.equal(isPrivateHost('localhost'), true);
  assert.equal(isPrivateHost('192.168.3.81'), true);
  assert.equal(isPrivateHost('10.1.2.3'), true);
  assert.equal(isPrivateHost('172.20.5.6'), true);
  assert.equal(isPrivateHost('8.8.8.8'), false);
  assert.equal(isPrivateHost('172.32.0.1'), false);
  assert.equal(isPrivateHost('example.com'), false);
  assert.equal(isPrivateHost(''), false);

  await assert.rejects(
    () => runVerify({ host: '8.8.8.8', ports: {}, timeoutMs: 500 }),
    (err) => err.code === 'HOST_REJECTED',
  );

  const code = await main(['node', 'verify-android-live.mjs', '--host', '8.8.8.8']);
  assert.equal(code, 2);

  const okCode = await main(['node', 'verify-android-live.mjs', '--help']);
  assert.equal(okCode, 0);
});

/* ------------------------------------------------------------------ */
/* 5. 手机侧只开 health、其余 404 → 优雅降级（warn，不抛、不判死）       */
/* ------------------------------------------------------------------ */
await test('W37-5 手机侧部分端口离线：降级为 warn，报告仍然产出', async () => {
  const { ports, close } = await bootPair({ partialPhone: true });
  try {
    const report = await runVerify({ host: '127.0.0.1', pcHost: '127.0.0.1', ports, timeoutMs: 1200 });
    assert.equal(report.probes.length, 8);
    const off = report.probes.filter((p) => !p.ok).map((p) => p.key);
    assert.ok(off.includes('phone:handoff'), '手机 handoff 应不可达');
    assert.ok(off.includes('phone:freedom'));
    assert.ok(report.warnCount >= 1);
    assert.equal(report.identity.phone, null);
    assert.equal(report.identity.pc.selfId, 'pc-mod57-9-3100');
    // 单侧不可达不构成阻断（双活/同名才是）
    assert.equal(report.ok, true);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* 6. 敏感键递归脱敏：纯函数边界（含嵌套数组/对象）                      */
/* ------------------------------------------------------------------ */
await test('W37-6 redact 递归脱敏：token/consoleToken/secret 全部 ***，非敏感键保留', async () => {
  const raw = {
    ok: true,
    token: 'AAA',
    nested: { consoleToken: 'BBB', cookie: 'CCC', keep: 'visible' },
    list: [{ authorization: 'DDD' }, { selfId: 'x' }],
    api_key: 'EEE',
    apiKey: 'FFF',
    password: 'GGG',
  };
  const out = redact(raw);
  assert.equal(out.token, '***');
  assert.equal(out.nested.consoleToken, '***');
  assert.equal(out.nested.cookie, '***');
  assert.equal(out.nested.keep, 'visible');
  assert.equal(out.list[0].authorization, '***');
  assert.equal(out.list[1].selfId, 'x');
  assert.equal(out.api_key, '***');
  assert.equal(out.apiKey, '***');
  assert.equal(out.password, '***');
  assert.equal(raw.token, 'AAA', 'redact 不能改原对象');
});

/* ------------------------------------------------------------------ */
/* 7. 超时/拒连/there is no token：probe 永不抛                          */
/* ------------------------------------------------------------------ */
await test('W37-7 probe 对拒连与超时都收敛为 ok:false', async () => {
  const dead = await probe('http://127.0.0.1:1', { path: '/api/health', timeoutMs: 1200 });
  assert.equal(dead.ok, false);
  assert.equal(dead.status, 0);
  assert.equal(typeof dead.error, 'string');

  // 用 fetch 桩模拟 AbortError
  const fakeFetch = () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  const to = await probe('http://127.0.0.1:9', { path: '/api/health', timeoutMs: 500, fetchImpl: fakeFetch });
  assert.equal(to.ok, false);
  assert.equal(to.status, 0);
});

/* ------------------------------------------------------------------ */
/* 8. evaluate 纯函数：只有 warn 时 ok 仍为 true；未知 mode 标 warn      */
/* ------------------------------------------------------------------ */
await test('W37-8 evaluate 纯函数：mode 未知 warn、无 error 则 ok', async () => {
  const rep = evaluate({
    probes: [],
    pcStatus: { selfId: 'pc', role: 'active', mode: 'weird-mode' },
    phoneStatus: { selfId: 'phone', role: 'passive', mode: 'passive' },
  });
  assert.equal(rep.ok, true);
  assert.ok(rep.checks.some((c) => c.id === 'MODE_UNKNOWN:PC' && c.severity === 'warn'));
});

/* ------------------------------------------------------------------ */
/* 9. 探测目标就是本机（--host == pcHost 且同口）→ SAME_TARGET，不误报双活   */
/* ------------------------------------------------------------------ */
await test('W37-9 目标即本机：报 SAME_TARGET 且不误报同名/双活', async () => {
  const { ports, close } = await bootPair();
  try {
    const samePorts = { ...ports, pcBridge: ports.phoneBridge };
    const report = await runVerify({ host: '127.0.0.1', pcHost: '127.0.0.1', ports: samePorts, timeoutMs: 1500 });
    assert.equal(report.ok, true);
    const hit = report.checks.find((c) => c.id === 'SAME_TARGET');
    assert.ok(hit, '缺少 SAME_TARGET');
    assert.equal(hit.severity, 'warn');
    assert.equal(report.checks.some((c) => c.id === 'SPLIT_BRAIN_RISK'), false);
    assert.equal(report.checks.some((c) => c.id === 'SELF_ID_COLLISION'), false);
  } finally {
    await close();
  }
});

if (failures > 0) {
  console.log(`\nW37-ANDROID-LIVE 回归：${failures} 项失败`);
  process.exit(1);
}
console.log('\nW37-ANDROID-LIVE 回归全绿（9 项）');
