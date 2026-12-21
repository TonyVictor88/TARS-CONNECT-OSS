import test from 'node:test';
import assert from 'node:assert/strict';
import { runTarsRestartCommand } from './cli-ops.ts';
import { executeVerifyPlan, mapFilesToVerifyPlan } from './cli-verify-map.ts';
import { dispatchTarsCli } from './cli.ts';

test('T1: tarsctl restart bridge 完成签发令牌 -> x-tars-token 重启 -> 就绪探活，且绝不泄露令牌原文', async () => {
  const SECRET = 'tars-one-time-secret-998877';
  const calls = [];
  let probeCount = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', headers: init.headers || {}, body: init.body || '' });

    if (u.endsWith('/api/tokens')) {
      const reqBody = JSON.parse(String(init.body || '{}'));
      assert.equal(reqBody.pluginId, 'bridge');
      assert.equal(reqBody.action, 'service');
      return new Response(JSON.stringify({ ok: true, token: SECRET }), { status: 200 });
    }
    if (u.endsWith('/api/bridge/service')) {
      assert.equal(init.headers['x-tars-token'], SECRET);
      const reqBody = JSON.parse(String(init.body || '{}'));
      assert.equal(reqBody.action, 'restart');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u.endsWith('/api/overview')) {
      probeCount += 1;
      const state = probeCount === 1 ? 'down' : 'ok';
      return new Response(JSON.stringify({ ok: true, services: [{ id: 'bridge', state }] }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const res = await runTarsRestartCommand('bridge', {
    baseUrl: 'http://127.0.0.1:3210',
    fetchImpl: mockFetch,
    pollIntervalMs: 10,
    readyTimeoutMs: 500,
    sleepImpl: async () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(res.rc, 0);
  assert.equal(res.results[0].ready, true);
  assert.equal(probeCount, 2);
  assert.ok(!JSON.stringify(res).includes(SECRET), '返回体严禁泄露一次性令牌原文');
});

test('T2: tarsctl restart 遇重启异常时对错误文案执行令牌脱敏', async () => {
  const SECRET = 'tars-secret-leak-check-1234';
  const mockFetch = async (url) => {
    if (String(url).endsWith('/api/tokens')) {
      return new Response(JSON.stringify({ ok: true, token: SECRET }), { status: 200 });
    }
    throw new Error(`network fail with ${SECRET}`);
  };

  const res = await runTarsRestartCommand('bridge', {
    baseUrl: 'http://127.0.0.1:3210',
    fetchImpl: mockFetch,
    sleepImpl: async () => {},
  });

  assert.equal(res.ok, false);
  assert.equal(res.rc, 1);
  assert.ok(!JSON.stringify(res).includes(SECRET));
  assert.match(res.results[0].error || '', /\[REDACTED_TOKEN\]/);
});

test('T3: executeVerifyPlan 在 win32 自动过滤 .sh 用例并串跑其余测试', async () => {
  const plan = mapFilesToVerifyPlan(['server/cli-ops.ts', 'scripts/smoke-unix.sh']);
  const ran = [];
  const res = await executeVerifyPlan(plan, {
    platform: 'win32',
    runner: async (cmd, args) => {
      ran.push(`${cmd} ${args.join(' ')}`);
      return { code: 0, stdout: 'ok', stderr: '' };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.rc, 0);
  assert.equal(res.skipped, 1);
  assert.equal(res.passed, 1);
  assert.equal(ran.length, 1);
  assert.equal(res.results.find((r) => r.id.startsWith('sh:'))?.reason, 'win32_shell_script_filtered');
});

test('T4: cli.ts 保留 Wave 1 命令并正确路由 verify --full 与 restart', async () => {
  const w1 = await dispatchTarsCli(['doctor'], { wave1Handler: async (c) => ({ ok: true, rc: 0, from: c }) });
  assert.equal(w1.from, 'doctor');

  const vFull = await dispatchTarsCli(['verify', '--full', 'scripts/only-linux.sh', 'server/cli.ts'], {
    platform: 'win32',
    verifyRunner: async () => ({ code: 0, stdout: 'pass', stderr: '' }),
  });
  assert.equal(vFull.ok, true);
  assert.equal(vFull.skipped, 1);
  assert.equal(vFull.passed, 1);
});
