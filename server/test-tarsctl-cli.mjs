import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { mapFilesToVerifyPlan, parseGitStatusPorcelain } from './cli-verify-map.ts';
import { cmdProbe, cmdStatus, cmdSyncPresets, runCli } from './cli.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(here, 'cli.ts');

function startStubServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

describe('W234-A: mapFilesToVerifyPlan 路径映射与 Win32 Vitest 过滤', () => {
  it('解析 git status --short 并正确映射 low-power / ui / bridge / vivian', () => {
    const files = parseGitStatusPorcelain([
      ' M plugins/low-power/ui.js',
      ' M ui/styles.css',
      ' A qq-bridge/src/bridge.js',
      ' M vivian/plugins/dsh-superagent-vivian/src/app/runtime.ts',
    ].join('\n'));
    assert.deepEqual(files, [
      'plugins/low-power/ui.js',
      'ui/styles.css',
      'qq-bridge/src/bridge.js',
      'vivian/plugins/dsh-superagent-vivian/src/app/runtime.ts',
    ]);

    const winPlan = mapFilesToVerifyPlan(files, { platform: 'win32' });
    assert.deepEqual(winPlan.scopes, ['low-power', 'ui', 'bridge', 'vivian']);
    assert.equal(winPlan.steps.some(s => s.id === 'check:plugins/low-power/ui.js'), true);
    assert.equal(winPlan.steps.some(s => s.id === 'test:low-power'), true);
    assert.equal(winPlan.steps.some(s => s.id === 'test:ui'), true);
    assert.equal(winPlan.steps.some(s => s.id === 'test:bridge'), true);
    assert.equal(winPlan.steps.some(s => s.id === 'vivian:vitest-win32'), true);
    assert.deepEqual(winPlan.skippedOnWin32, ['service-script', 'environment']);

    const linuxPlan = mapFilesToVerifyPlan(
      ['vivian/plugins/dsh-superagent-vivian/src/app/runtime.ts'],
      { platform: 'linux' },
    );
    assert.equal(linuxPlan.steps.some(s => s.id === 'vivian:vitest-all'), true);
    assert.deepEqual(linuxPlan.skippedOnWin32, []);
  });
});

describe('W234-A: sync presets SHA256 校验与原子同步', () => {
  it('--check 在漂移时返回 exitCode=2，无 --check 原子同步后复检返回 exitCode=0', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tarsctl-sync-'));
    const src = path.join(tmpRoot, 'qq-bridge/plugins/qq-agent-presets/qq-tool-restrict.mjs');
    const dst = path.join(tmpRoot, 'vivian/plugins/qq-agent-presets/qq-tool-restrict.mjs');
    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(src, 'export const VERSION = 2;\n', 'utf8');
    fs.writeFileSync(dst, 'export const VERSION = 1;\n', 'utf8');

    try {
      const checkDrift = await cmdSyncPresets({ check: true }, { rootDir: tmpRoot });
      assert.equal(checkDrift.ok, false);
      assert.equal(checkDrift.exitCode, 2);
      assert.equal(checkDrift.data.inSync, false);
      assert.equal(checkDrift.nextHints.includes('tarsctl sync presets'), true);

      const applied = await cmdSyncPresets({ check: false }, { rootDir: tmpRoot });
      assert.equal(applied.ok, true);
      assert.equal(applied.exitCode, 0);
      assert.equal(applied.data.inSync, true);

      const checkAfter = await cmdSyncPresets({ check: true }, { rootDir: tmpRoot });
      assert.equal(checkAfter.ok, true);
      assert.equal(checkAfter.exitCode, 0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('W234-A: status / probe 端点探测、脱敏与超时退出码', () => {
  it('status 与 probe low-power 自动脱敏 token，probe 超时返回 exitCode=3', async () => {
    const { server, port } = await startStubServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/low-power') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          consoleToken: 'placeholder',
          runtime: { profile: 'standalone', baseURL: 'http://127.0.0.1:8085/v1', vramMiB: 8540, rssMiB: 3942 },
          awareness: { degradedFlags: [] },
        }));
        return;
      }
      if (req.url === '/slots') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ id: 0, is_processing: false }]));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const st = await cmdStatus({
        ports: { console: port, bridge: 1, vivian: 1, llm8084: 1, llm8085: 1, llm8080: 1, biliProxy: 1 },
        probeTimeoutMs: 500,
      });
      assert.equal(st.ok, true);
      assert.equal(st.exitCode, 0);
      assert.equal(st.data.lowPower.profile, 'standalone');
      assert.equal(st.data.lowPower.vramMiB, 8540);

      const lpProbe = await cmdProbe('low-power', {}, { ports: { console: port }, probeTimeoutMs: 500 });
      assert.equal(lpProbe.ok, true);
      assert.equal('consoleToken' in lpProbe.data.payload, false);

      const slotsProbe = await cmdProbe('slots', { port }, { probeTimeoutMs: 500 });
      assert.equal(slotsProbe.ok, true);

      const timeoutProbe = await cmdProbe(
        'slots',
        { port },
        {
          probeTimeoutMs: 50,
          fetchImpl: async () => {
            const err = new Error('The operation was aborted due to timeout');
            err.name = 'TimeoutError';
            throw err;
          },
        },
      );
      assert.equal(timeoutProbe.ok, false);
      assert.equal(timeoutProbe.exitCode, 3);
    } finally {
      server.close();
    }
  });
});

describe('W234-A: 统一信封、参数校验退出码与子进程 --json 洁净输出', () => {
  it('未知命令返回 exitCode=2 且子进程 stdout 为无 BOM 合法单 JSON', async () => {
    const unknown = await runCli(['unknown-subcmd', '--json']);
    assert.equal(unknown.ok, false);
    assert.equal(unknown.exitCode, 2);

    const child = spawnSync(process.execPath, [cliPath, 'unknown-subcmd', '--json'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(child.status, 2);
    assert.equal(child.stdout.startsWith('\uFEFF'), false);
    const parsed = JSON.parse(child.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.exitCode, 2);
    assert.ok(Array.isArray(parsed.errors));
    assert.ok(Array.isArray(parsed.nextHints));
  });
});

describe('W234-A: --help 退出码 0 且子进程输出合法 JSON', () => {
  it('runCli --help 返回 ok/exitCode=0/errors 为空，子进程 --help --json status=0 可解析', async () => {
    const help = await runCli(['--help', '--json']);
    assert.equal(help.ok, true);
    assert.equal(help.exitCode, 0);
    assert.equal(help.errors.length, 0);
    assert.ok(Array.isArray(help.data.commands));

    const child = spawnSync(process.execPath, [cliPath, '--help', '--json'], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, TARS_BASE_URL: '' },
    });
    assert.equal(child.status, 0);
    assert.equal(child.stdout.startsWith('\uFEFF'), false);
    const parsed = JSON.parse(child.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.exitCode, 0);
    assert.deepEqual(parsed.errors, []);
  });
});

describe('W234-A: --base-url / TARS_BASE_URL 覆盖 console 探测目标', () => {
  // 注意：不能用 spawnSync 跑需要命中本进程 mock 的子进程 —— spawnSync 会阻塞
  // 父进程事件循环，mock 无法应答，子探测一律超时。改用异步 spawn 保持端到端。
  function runCliChild(args, envExtra) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [cliPath, ...args], {
        windowsHide: true,
        env: { ...process.env, ...envExtra },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('error', err => resolve({ code: 1, stdout, stderr: String(err) }));
      child.on('exit', code => resolve({ code: code ?? 1, stdout, stderr }));
    });
  }

  it('显式 --base-url 与环境变量均可命中 mock，非法协议返回 2 + invalid_base_url', async () => {
    const { server, port } = await startStubServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/low-power') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          runtime: { profile: 'standalone', baseURL: 'http://127.0.0.1:8085/v1', vramMiB: 8540, rssMiB: 3942 },
          awareness: { degradedFlags: [] },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      // 显式 --base-url 覆盖 console 目标
      const byArg = await runCliChild(
        ['status', '--json', '--base-url', `http://127.0.0.1:${port}`],
        { TARS_BASE_URL: '' },
      );
      assert.equal(byArg.code, 0);
      const byArgParsed = JSON.parse(byArg.stdout);
      assert.equal(byArgParsed.ok, true);
      assert.ok(byArgParsed.data.lowPower, 'lowPower 应有值');
      assert.equal(byArgParsed.data.lowPower.profile, 'standalone');

      // 环境变量 TARS_BASE_URL 覆盖 console 目标
      const byEnv = await runCliChild(
        ['status', '--json'],
        { TARS_BASE_URL: `http://127.0.0.1:${port}` },
      );
      assert.equal(byEnv.code, 0);
      const byEnvParsed = JSON.parse(byEnv.stdout);
      assert.ok(byEnvParsed.data.lowPower, 'lowPower 应有值');

      // 非法协议环境变量 → exitCode 2 + invalid_base_url
      const badEnv = await runCliChild(
        ['status', '--json'],
        { TARS_BASE_URL: 'ftp://x' },
      );
      assert.equal(badEnv.code, 2);
      const badParsed = JSON.parse(badEnv.stdout);
      assert.equal(badParsed.ok, false);
      assert.ok(badParsed.errors.some(e => e.includes('invalid_base_url')));
    } finally {
      server.close();
    }
  });
});
