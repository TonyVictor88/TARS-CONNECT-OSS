// W69 · 安卓盒子收尾回归（state 隔离 / handoff 鉴权头 / TARS_BIND_HOST）
//
// 纯离线条测：只读仓库文件、导入 server/index.ts 的纯函数、做 shell 语法校验；
// 不连真机、不启动 :3210 / :3100、不写业务数据。
//
// 覆盖：
//   ① start-android-connect.sh 探 handoff 只用 x-console-token，不再用 Authorization: Bearer
//   ② start-android-connect.sh 的 start_connect 显式传 TARS_BIND_HOST，Android 默认 0.0.0.0
//   ③ server/index.ts 默认回 127.0.0.1，显式 TARS_BIND_HOST 生效，非法地址拒绝
//   ④ 两个 shell 脚本保持 LF，并通过 POSIX sh -n（WSL 可用时）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const START_SH = path.join(REPO, 'scripts', 'android', 'start-android-connect.sh');
const SERVER_TS = path.join(REPO, 'server', 'index.ts');

const results = [];
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    results.push(`PASS ${name}`);
    console.log('PASS', name);
  } catch (error) {
    failed += 1;
    results.push(`FAIL ${name} — ${error?.message ?? error}`);
    console.error('FAIL', name, '—', error?.message ?? error);
  }
}

/* ① / ② 静态契约 */
await test('W69-1 start-android-connect.sh：handoff 只用 x-console-token', async () => {
  const src = fs.readFileSync(START_SH, 'utf8');
  assert.equal(src.includes('Authorization: Bearer'), false, '不得再出现 Authorization: Bearer');
  assert.match(src, /-H\s+"x-console-token:\s+\$_hb_token"/, 'curl 分支必须带 x-console-token');
  assert.match(src, /headers:\s*token\s*\?\s*\{\s*"x-console-token":\s*token\s*\}/, 'node 分支必须带 x-console-token');
  assert.ok(src.includes('/api/handoff/status'), 'handoff 探活路径不得丢');
});

await test('W69-2 start-android-connect.sh：start_connect 传 TARS_BIND_HOST 且默认 0.0.0.0', async () => {
  const src = fs.readFileSync(START_SH, 'utf8');
  assert.ok(
    src.includes('TARS_BIND_HOST="${TARS_BIND_HOST:-0.0.0.0}"'),
    'start_connect 必须显式传 TARS_BIND_HOST，Android 默认 0.0.0.0',
  );
  const startBody = src.slice(src.indexOf('start_connect()'), src.indexOf('autox_word()'));
  assert.ok(startBody.includes('TARS_BIND_HOST='), 'TARS_BIND_HOST 必须位于 start_connect 内');
});

/* ③ 真导入 server/index.ts 的纯函数（用测试开关跳过 boot/listen） */
process.env.TARS_W69_TEST_IMPORT = '1';
const serverMod = await import(pathToFileURL(SERVER_TS).href);

await test('W69-3 server/index.ts：默认 127.0.0.1，显式 TARS_BIND_HOST 生效', async () => {
  assert.equal(typeof serverMod.resolveBindHost, 'function', 'resolveBindHost 必须可测');
  assert.equal(serverMod.resolveBindHost(undefined), '127.0.0.1', '未设置时必须回落 127.0.0.1');
  assert.equal(serverMod.resolveBindHost(''), '127.0.0.1', '空值必须回落 127.0.0.1');
  assert.equal(serverMod.resolveBindHost('127.0.0.1'), '127.0.0.1', '回环地址应放行');
  assert.equal(serverMod.resolveBindHost('127.0.0.2'), '127.0.0.2', '127/8 回环应放行');
  assert.equal(serverMod.resolveBindHost('0.0.0.0'), '0.0.0.0', 'Android 显式值应放行');
  assert.equal(serverMod.resolveBindHost('::1'), '::1', 'IPv6 回环应放行');
  assert.equal(serverMod.resolveBindHost('localhost'), 'localhost', 'localhost 应放行');
});

await test('W69-4 server/index.ts：非法绑定地址必须拒绝', async () => {
  for (const bad of ['192.168.3.81', '10.0.0.1', '8.8.8.8', '0.0.0.1', 'example.com', '127.0.0.999']) {
    assert.throws(() => serverMod.resolveBindHost(bad), /TARS_BIND_HOST 非法/, `${bad} 应被拒绝`);
  }
});

await test('W69-5 server/index.ts：PC 启动默认仍是 127.0.0.1，测试开关不改变生产路径', async () => {
  const src = fs.readFileSync(SERVER_TS, 'utf8');
  assert.match(src, /const HOST = resolveBindHost\(process\.env\.TARS_BIND_HOST\)/, 'HOST 必须走显式解析');
  assert.match(src, /if \(process\.env\.TARS_W69_TEST_IMPORT !== '1'\) void boot\(\);/, '仅测试导入才跳过 boot');
  assert.ok(src.includes("if (!host) return '127.0.0.1';"), '空值分支必须是 127.0.0.1');
});

/* ④ LF + POSIX sh -n */
await test('W69-6 start-android-connect.sh：LF 换行 + sh -n', async () => {
  const bytes = fs.readFileSync(START_SH);
  assert.equal(bytes.includes(Buffer.from('\r\n')), false, '必须 LF');
  const probe = spawnSync('wsl', ['--', 'sh', '-n', '/mnt/j/AI PG/TARS-CONNECT/scripts/android/start-android-connect.sh'], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (probe.error || probe.status === null) {
    console.log('SKIP sh -n（无 WSL）：start-android-connect.sh');
    return;
  }
  assert.equal(probe.status, 0, 'sh -n 失败：' + (probe.stderr || '').slice(0, 400));
});

console.log(`\nW69 android-cleanup ${results.length - failed}/${results.length} PASS，${failed} FAIL`);
process.exit(failed ? 1 : 0);
