// W242 · DSH :3220 启动超时 / 单飞锁 / assessOwnership / MCP 孤儿清理 —— 离线回归
// 口径：只测真实导出与真实文件；所有断言都可在仓库现状下复跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as vivianPlugin from '../plugins/vivian/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const VIVIAN_INDEX_TS = path.join(ROOT, 'plugins', 'vivian', 'index.ts');
const START_BAT = path.join(ROOT, 'vivian', 'bin', 'start.bat');

const REPO = '<TARS_ROOT>';
const REAL_CMD =
  '"' + REPO + '\\dsh\\DeepSeek Harness.exe" --expose-internals ' +
  '"' + REPO + '\\dsh\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" ' +
  '--profile vivian --port 3220';

test('W242-1 assessOwnership: 认得桌面 Harness / 仓库运行时两种命令行，pid.json 缺失或陈旧不误判 foreign', () => {
  assert.equal(typeof vivianPlugin.assessOwnership, 'function', 'index.ts 必须导出 assessOwnership');

  for (const recordedPid of [null, 9999]) {
    const verdict = vivianPlugin.assessOwnership({
      pid: 4588,
      commandLine: REAL_CMD,
      repoRoot: REPO,
      expectedProfile: 'vivian',
      port: 3220,
      recordedPid,
    });
    assert.equal(verdict.owned, true, `recordedPid=${recordedPid} 应判 owned`);
    assert.equal(verdict.ownership, 'owned');
  }

  // 仓库隔离运行时（dsh\resources\runtime\cli\bin\dsh.cmd）同样认
  const runtimeCmd =
    '"C:\\Windows\\System32\\cmd.exe" /d /c "' + REPO + '\\dsh\\resources\\runtime\\cli\\bin\\dsh.cmd" --profile vivian --port 3220';
  assert.equal(vivianPlugin.assessOwnership({
    pid: 5000, commandLine: runtimeCmd, repoRoot: REPO, expectedProfile: 'vivian', port: 3220, recordedPid: null,
  }).owned, true);

  const cases = [
    { name: 'wrong-profile', cmd: REAL_CMD.replace('--profile vivian', '--profile other') },
    { name: 'wrong-port', cmd: REAL_CMD.replace('--port 3220', '--port 3399') },
    { name: 'other-repo', cmd: REAL_CMD.split(REPO).join('D:\\OtherRepo') },
    { name: 'unrelated-node', cmd: 'node.exe C:\\app\\server.js --profile vivian --port 3220' },
  ];
  for (const c of cases) {
    const verdict = vivianPlugin.assessOwnership({
      pid: 7777, commandLine: c.cmd, repoRoot: REPO, expectedProfile: 'vivian', port: 3220, recordedPid: null,
    });
    assert.equal(verdict.owned, false, `${c.name} 不应判 owned`);
    assert.equal(verdict.ownership, 'foreign', `${c.name} 应判 foreign`);
  }

  // 空命令行 / 非法 pid → unknown（不得当 foreign 拒停）
  assert.equal(vivianPlugin.assessOwnership({
    pid: 9001, commandLine: '   ', repoRoot: REPO, expectedProfile: 'vivian', port: 3220,
  }).ownership, 'unknown');
  assert.equal(vivianPlugin.assessOwnership({
    pid: 0, commandLine: REAL_CMD, repoRoot: REPO, expectedProfile: 'vivian', port: 3220,
  }).ownership, 'unknown');
});

test('W242-2 createLifecycleSingleFlight: 并发 start/stop/restart 一律 409 op_in_flight，异常后可靠释放', async () => {
  assert.equal(typeof vivianPlugin.createLifecycleSingleFlight, 'function');

  let clock = 1_764_760_000_000;
  const flight = vivianPlugin.createLifecycleSingleFlight(() => clock);

  let releaseFirst;
  const firstPending = flight.run('start', () => new Promise((resolve) => {
    releaseFirst = () => resolve({ ok: true, step: 'started' });
  }));

  for (const op of ['restart', 'stop', 'start']) {
    const clash = await flight.run(op, async () => {
      throw new Error('并发任务绝不应真正执行');
    });
    assert.deepEqual(clash, { ok: false, status: 409, error: 'op_in_flight', op: 'start', startedAt: clock });
  }

  releaseFirst();
  assert.deepEqual(await firstPending, { ok: true, step: 'started' });
  assert.equal(flight.current(), null);

  await assert.rejects(
    flight.run('restart', async () => {
      throw new Error('simulated_boom');
    }),
    /simulated_boom/,
  );
  assert.equal(flight.current(), null, '异常后必须释放锁');

  clock += 5000;
  assert.deepEqual(await flight.run('stop', async () => ({ ok: true, stopped: true })), { ok: true, stopped: true });
});

test('W242-3 executeOwnedStopSequence: 停根前采集子孙树，逆序清孤儿 MCP（不加 --profile/--port 守卫），foreign 拒停', async () => {
  assert.equal(typeof vivianPlugin.collectDescendantPidsFromTable, 'function');
  assert.equal(typeof vivianPlugin.executeOwnedStopSequence, 'function');

  const procTable = [
    { pid: 4588, parentPid: 100, commandLine: REAL_CMD },
    { pid: 5001, parentPid: 4588, commandLine: 'node.exe qq-bridge/src/mcp-snowluma-safe.js' },
    { pid: 5002, parentPid: 4588, commandLine: 'node.exe qq-bridge/src/mcp-web-search-safe.js' },
    { pid: 5003, parentPid: 5001, commandLine: 'python.exe bilibili-mcp' },
    { pid: 9001, parentPid: 1, commandLine: 'node.exe unrelated-service.js' },
  ];

  assert.deepEqual(vivianPlugin.collectDescendantPidsFromTable(4588, procTable), [5001, 5002, 5003]);
  assert.deepEqual(vivianPlugin.collectDescendantPidsFromTable(0, procTable), []);
  assert.deepEqual(vivianPlugin.collectDescendantPidsFromTable(4588, []), []);

  const callOrder = [];
  const aliveSet = new Set([4588, 5001, 5002, 5003]);
  const res = await vivianPlugin.executeOwnedStopSequence({
    rootPid: 4588,
    rootCmdLine: REAL_CMD,
    repoRoot: REPO,
    expectedProfile: 'vivian',
    port: 3220,
    collectDescendants: async (pid) => {
      callOrder.push(`collect:${pid}`);
      return vivianPlugin.collectDescendantPidsFromTable(pid, procTable);
    },
    stopRoot: async (pid) => {
      callOrder.push(`stopRoot:${pid}`);
      aliveSet.delete(pid);
      aliveSet.delete(5002); // 5002 随主进程退出，5001 / 5003 残留成孤儿
    },
    isAlive: (pid) => aliveSet.has(pid),
    killDescendant: async (pid) => {
      callOrder.push(`killChild:${pid}`);
      aliveSet.delete(pid);
      return true;
    },
  });

  assert.equal(res.ok, true);
  assert.equal(callOrder[0], 'collect:4588', '必须先采集子孙 PID 再停根进程');
  assert.equal(callOrder[1], 'stopRoot:4588');
  assert.deepEqual(res.killedDescendants, [5003, 5001], '自底向上清理存活孤儿，不要求子孙带 --profile/--port');

  let foreignTouched = false;
  const refused = await vivianPlugin.executeOwnedStopSequence({
    rootPid: 9001,
    rootCmdLine: 'node.exe unrelated-service.js',
    repoRoot: REPO,
    expectedProfile: 'vivian',
    port: 3220,
    collectDescendants: async () => { foreignTouched = true; return []; },
    stopRoot: async () => { foreignTouched = true; },
    killDescendant: async () => { foreignTouched = true; return false; },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'foreign_process_refused');
  assert.equal(foreignTouched, false, 'foreign 进程不得被采集或击杀');
});

test('W242-4 waitPortFree: 轮询期只跑轻量 probePort，仅末次确认查一次 findListeningPid', async () => {
  assert.equal(typeof vivianPlugin.waitPortFree, 'function');

  let probeCount = 0;
  let findPidCount = 0;
  let clock = 1_000_000;

  const res = await vivianPlugin.waitPortFree(3220, 5000, {
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    probePort: async () => {
      probeCount += 1;
      return probeCount < 3; // 前两次仍占口，第 3 次释放
    },
    findListeningPid: async () => {
      findPidCount += 1;
      return null;
    },
  });

  assert.equal(res.free, true);
  assert.equal(probeCount, 3);
  assert.equal(findPidCount, 1, '端口释放前不得每拍查监听 PID');

  // 端口一直占着：超时返回 free=false 且带监听 PID
  clock = 2_000_000;
  const busy = await vivianPlugin.waitPortFree(3220, 600, {
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    probePort: async () => true,
    findListeningPid: async () => 4321,
  });
  assert.equal(busy.free, false);
  assert.equal(busy.listenerPid, 4321);
});

test('W242-5 静态守卫: 路由超时提额、保留 normalizeBiliOverview、零空 catch、strip-only TS 通过、start.bat 零 PowerShell 冷启', () => {
  const indexSrc = fs.readFileSync(VIVIAN_INDEX_TS, 'utf8');

  const startMatch = indexSrc.match(/\/api\/vivian\/start['"][\s\S]{0,160}?timeoutMs\s*:\s*([\d_]+)/);
  const restartMatch = indexSrc.match(/\/api\/vivian\/restart['"][\s\S]{0,160}?timeoutMs\s*:\s*([\d_]+)/);
  const stopMatch = indexSrc.match(/\/api\/vivian\/stop['"][\s\S]{0,160}?timeoutMs\s*:\s*([\d_]+)/);
  assert.ok(startMatch, '缺少 /api/vivian/start timeoutMs');
  assert.ok(restartMatch, '缺少 /api/vivian/restart timeoutMs');
  assert.ok(stopMatch, '缺少 /api/vivian/stop timeoutMs');
  assert.ok(Number(startMatch[1].replace(/_/g, '')) >= 60000, `start timeoutMs 不足：${startMatch[1]}`);
  assert.ok(Number(restartMatch[1].replace(/_/g, '')) >= 60000, `restart timeoutMs 不足：${restartMatch[1]}`);
  assert.ok(Number(stopMatch[1].replace(/_/g, '')) >= 45000, `stop timeoutMs 不足：${stopMatch[1]}`);

  assert.ok(indexSrc.includes('op_in_flight'), 'index.ts 必须返回 op_in_flight');
  assert.ok(indexSrc.includes('normalizeBiliOverview'), '必须保留 W237-A normalizeBiliOverview');
  const emptyCatch = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\s*)*\}/.test(indexSrc);
  assert.equal(emptyCatch, false, 'index.ts 禁止空 catch {}');

  const check = spawnSync(process.execPath, ['--experimental-strip-types', '--check', VIVIAN_INDEX_TS], { encoding: 'utf8' });
  assert.equal(check.status, 0, `strip-types check 失败: ${check.stderr || check.stdout}`);

  assert.equal(fs.existsSync(START_BAT), true, `找不到 ${START_BAT}`);
  const batSrc = fs.readFileSync(START_BAT, 'latin1');
  assert.equal(/powershell(?:\.exe)?[^\r\n]*Get-Date/i.test(batSrc), false, 'start.bat 不得再冷启 powershell Get-Date');
  assert.equal(/Get-Date/i.test(batSrc), false);
  assert.ok(/set "STAMP=/.test(batSrc), 'start.bat 必须仍生成 STAMP 时间戳');
  assert.ok(/vivian-web-%STAMP%\.log/.test(batSrc), '日志文件名格式必须保持');
});
