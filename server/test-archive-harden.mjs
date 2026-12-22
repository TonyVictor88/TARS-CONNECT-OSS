/**
 * W12-ARCHIVE-HARDEN 单测（只写 os.tmpdir()，绝不碰正式 archives/）
 *
 * 覆盖：
 *  1. README 文件数必须是整数（不再出现 [object Object]）
 *  2. 明文凭据排除（full 档 + persona 档）+ bridge config 脱敏
 *  3. prune 只删 snap-/persona- 旧批次，保护最新 / pre-restore-* / .tmp-*
 *  4. archive.ts / guardian.ts / index.ts 在 Node 24 下语法与导入无误
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'w12-archive-中文-'));

/* 夹具全部落在 TMP：TARS_ARCHIVE_ROOT 让 vivian / archives 都指向 TMP */
process.env.TARS_ARCHIVE_ROOT = TMP;
process.env.TARS_BRIDGE_STATE_DIR = path.join(TMP, 'bridge-state-src');
process.env.TARS_BRIDGE_CONFIG_FILE = path.join(TMP, 'bridge-config.json');

function write(p, body) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body, 'utf8');
}

/* ---------- fixtures ---------- */
const VIV = path.join(TMP, 'vivian');
write(path.join(VIV, 'bin', 'credentials.env'), 'DB_PASSWORD=FAKE_SUPER_SECRET\n');
write(path.join(VIV, 'home', '.credentials.yaml'), 'token: FAKE_YAML_SECRET\n');
write(path.join(VIV, 'bin', 'agent.exe'), 'MZfake');
write(path.join(VIV, 'state', 'agent-tokens.json'), '{"tokens":["FAKE"]}');
write(path.join(VIV, 'state', 'mood.json'), '{"mood":"calm"}');
write(path.join(VIV, 'persona', 'soul.md'), '# soul\n');
write(path.join(VIV, 'VIVIAN.json'), '{"name":"vivian","apiKey":"VIV_KEY"}');

const bridgeSrc = process.env.TARS_BRIDGE_STATE_DIR;
write(path.join(bridgeSrc, 'social-v2.json'), '{"ts":1,"paused":false}');
write(path.join(bridgeSrc, 'sessions.json'), '{"sessions":[]}');
write(path.join(bridgeSrc, 'agent-tokens.json'), '{"tokens":["NEVER_COPY"]}');
write(path.join(bridgeSrc, 'console-token'), 'NEVER_COPY_CONSOLE');
write(path.join(bridgeSrc, 'mode.json'), '{"mode":"reserved2"}');
write(
  process.env.TARS_BRIDGE_CONFIG_FILE,
  JSON.stringify(
    {
      consoleToken: 'SECRET_CONSOLE_123',
      accessToken: 'SECRET_ACCESS_456',
      apiKey: 'SECRET_API_789',
      nested: { apiKey: 'SECRET_NESTED_000' },
      ownerQq: 'private:<owner>',
    },
    null,
    2,
  ),
);

/* ---------- import 被测模块（env 已设好） ---------- */
const archiveUrl = pathToFileURL(path.join(REPO, 'server/data/local/archive.ts')).href;
const guardianUrl = pathToFileURL(path.join(REPO, 'server/data/local/guardian.ts')).href;
const A = await import(archiveUrl);
const G = await import(guardianUrl);
const T = A.__w12Test;

const results = [];
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function test(name, fn) {
  try {
    fn();
    results.push({ ok: true, name });
  } catch (e) {
    results.push({ ok: false, name, err: e && e.message ? e.message : String(e) });
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    results.push({ ok: true, name });
  } catch (e) {
    results.push({ ok: false, name, err: e && e.message ? e.message : String(e) });
  }
}

/* ---------- 1. README 文件数是整数 ---------- */
test('README 文件数不带 [object Object]', () => {
  const readme = T.buildSnapshotReadme('snap-20261122-120000', { totalBytes: 4096, files: 3 }, []);
  assert(readme.includes('文件数: 3'), 'README 应输出 文件数: 3，实际：' + readme.slice(0, 200));
  assert(!readme.includes('[object Object]'), 'README 不应出现 [object Object]');
});
test('createSnapshot 调用点已传 planned.files.length', () => {
  const src = fs.readFileSync(path.join(REPO, 'server/data/local/archive.ts'), 'utf8');
  assert(src.includes('files: planned.files.length }'), '调用点未改成 .length');
  assert(!src.includes('files: planned.files }'), '旧 bug 调用点仍存在');
});

/* ---------- 2. 明文凭据排除（full 档） ---------- */
const plan = T.planSnapshot();
const planNames = plan.files.map((f) => f.rel);
test('full 档排除 credentials.env / .credentials.yaml / agent-tokens.json', () => {
  assert(!planNames.includes('bin/credentials.env'), 'credentials.env 进了包');
  assert(!planNames.includes('home/.credentials.yaml'), '.credentials.yaml 进了包');
  assert(!planNames.includes('state/agent-tokens.json'), 'agent-tokens.json 进了包');
  const cred = plan.excluded.filter((x) => x.reason === 'credential_excluded').map((x) => x.path);
  assert(cred.includes('bin/credentials.env'), 'missing excluded bin/credentials.env');
  assert(cred.includes('home/.credentials.yaml'), 'missing excluded .credentials.yaml');
  assert(cred.includes('state/agent-tokens.json'), 'missing excluded agent-tokens.json');
});
test('full 档仍收录普通文件与 persona 素材', () => {
  assert(planNames.includes('persona/soul.md'), 'persona/soul.md 应进包');
  assert(planNames.includes('VIVIAN.json'), 'VIVIAN.json 应进包');
  assert(plan.excluded.some((x) => x.path === 'bin/agent.exe' && x.reason === '可下载二进制'), 'bin/agent.exe 应按二进制排除');
});
test('无任何凭据内容泄漏进 files 清单', () => {
  const hit = planNames.filter((n) => /credentials|agent-tokens|console-token/i.test(n));
  assert(hit.length === 0, 'files 里仍有凭据类：' + hit.join(','));
});

/* ---------- 3. persona 档凭据排除 ---------- */
test('persona 档排除 state/agent-tokens.json 并记 excluded', () => {
  const p = T.collectPersonaEntries();
  const names = p.entries.map((e) => e.name);
  assert(!names.includes('state/agent-tokens.json'), 'persona 把 agent-tokens.json 收进了包');
  assert(p.excluded.some((x) => x.path === 'state/agent-tokens.json' && x.reason === 'credential_excluded'), 'persona excluded 缺 agent-tokens.json');
  assert(names.includes('persona/soul.md'), 'persona/soul.md 应进包');
});
test('persona README 明确披露已排除凭据', () => {
  const p = T.collectPersonaEntries();
  const readme = T.buildPersonaReadme('persona-20261122-120000', p.entries, p.skipped, p.excluded);
  assert(readme.includes('已排除凭据'), 'README 缺已排除凭据段');
  assert(readme.includes('state/agent-tokens.json'), 'README 未列出 agent-tokens.json');
});

/* ---------- 4. bridge-state 脱敏随档 ---------- */
await testAsync('bridge-state 复制 + config 脱敏 + 凭据不复制', async () => {
  const snapTmp = path.join(TMP, 'snap-tmp');
  fs.mkdirSync(snapTmp, { recursive: true });
  const files = [];
  const skipped = [];
  const redacted = { total: 0, byFile: {}, paths: [] };
  const copied = await T.collectBridgeState(snapTmp, files, skipped, redacted);
  assert(copied.includes('state-social-v2.json'), 'social-v2 未入包');
  assert(copied.includes('config.redacted.json'), 'config 脱敏件未入包');
  const social = path.join(snapTmp, 'bridge-state', 'state-social-v2.json');
  assert(fs.existsSync(social), 'bridge-state/state-social-v2.json 不存在');
  const cfgText = fs.readFileSync(path.join(snapTmp, 'bridge-state', 'config.redacted.json'), 'utf8');
  for (const secret of ['SECRET_CONSOLE_123', 'SECRET_ACCESS_456', 'SECRET_API_789', 'SECRET_NESTED_000']) {
    assert(!cfgText.includes(secret), 'config 明文泄漏：' + secret);
  }
  assert(cfgText.includes('<redacted>'), 'config 未出现脱敏占位');
  assert(!fs.existsSync(path.join(snapTmp, 'bridge-state', 'agent-tokens.json')), 'agent-tokens.json 被复制了');
  assert(!fs.existsSync(path.join(snapTmp, 'bridge-state', 'console-token')), 'console-token 被复制了');
  assert(skipped.some((s) => s.name === 'bridge-state/agent-tokens.json' && s.reason === 'credential_excluded'), 'skipped 未记 agent-tokens');
  assert(redacted.total > 0, 'redacted 统计为 0');
  assert(files.some((f) => f.name === 'bridge-state/config.redacted.json' && f.sha256.length === 64), 'config 件缺 SHA256');
});

/* ---------- 5. prune 轮转 ---------- */
test('prune keep=2 删旧留新，保护 pre-restore-* / .tmp-* / legacy', () => {
  const arch = path.join(TMP, 'archives');
  const mk = (name) => fs.mkdirSync(path.join(arch, name), { recursive: true });
  for (const n of [
    'snap-20261122-050000',
    'snap-20261122-060000',
    'snap-20261122-070000',
    'persona-20261122-040000',
    'persona-20261122-080000',
    'pre-restore-20261122-010000',
    '.tmp-snap-20261122-090000-1234',
    '20260101-010101',
  ]) {
    mk(n);
  }
  const r = T.pruneOldArchives(2);
  assert(r.ok, 'prune 返回 ok=false');
  const left = fs.readdirSync(arch);
  assert(left.includes('persona-20261122-080000'), '最新 persona 被删');
  assert(left.includes('snap-20261122-070000'), '最新 snap 被删');
  assert(!left.includes('snap-20261122-050000'), '旧 snap 未删');
  assert(!left.includes('snap-20261122-060000'), '旧 snap 未删');
  assert(!left.includes('persona-20261122-040000'), '旧 persona 未删');
  assert(left.includes('pre-restore-20261122-010000'), 'pre-restore 被误删');
  assert(left.includes('.tmp-snap-20261122-090000-1234'), '.tmp 临时目录被误删');
  assert(left.includes('20260101-010101'), 'legacy 形状目录被误删');
  assert(r.removed.length === 3, '应删 3 份，实际 ' + r.removed.length + '：' + r.removed.join(','));
});

/* ---------- 6. hardenArchiveAcl 纯容错 ---------- */
await testAsync('hardenArchiveAcl 不抛错且返回结构化结果', async () => {
  const dir = path.join(TMP, 'acl-target');
  fs.mkdirSync(dir, { recursive: true });
  const r = await T.hardenArchiveAcl(dir);
  assert(typeof r.ok === 'boolean', 'ok 不是布尔');
  assert(typeof r.detail === 'string', 'detail 不是字符串');
  assert(fs.readdirSync(dir).length === 0, '调用者无法列目录或检查文件遗留');
  if (r.ok) {
    const file = path.join(dir, 'readback.txt');
    fs.writeFileSync(file, 'probe');
    assert(fs.readFileSync(file, 'utf8') === 'probe', '创建者未保留读写权限');
  } else {
    assert(r.detail.length > 0, '加固失败缺少说明');
  }
  console.log('   [acl] ok=' + r.ok + ' detail=' + r.detail.slice(0, 120));
});

/* ---------- 7. guardian daily-archive 已改为真探 ---------- */
test('guardian daily-archive 走 probeDailyArchive', () => {
  const src = fs.readFileSync(path.join(REPO, 'server/data/local/guardian.ts'), 'utf8');
  assert(src.includes('probeDailyArchive(now)'), 'guardian 未调用 probeDailyArchive');
  assert(src.includes('alive: dailyArchive.alive'), 'daily-archive 未使用探测结果');
});

/* ---------- 8. Node 24 语法 / 导入 ---------- */
test('Node 24 --check 三文件', () => {
  for (const rel of ['server/data/local/archive.ts', 'server/data/local/guardian.ts', 'server/index.ts']) {
    const r = spawnSync(process.execPath, ['--check', path.join(REPO, rel)], { encoding: 'utf8' });
    assert(r.status === 0, rel + ' --check 失败：' + (r.stderr || '').slice(0, 300));
  }
});
test('两模块动态导入成功（含 index 依赖的 paths/bridge-client）', () => {
  assert(typeof A.createSnapshot === 'function', 'createSnapshot 缺失');
  assert(typeof A.pruneOldArchives === 'function', 'pruneOldArchives 缺失');
  assert(typeof G.getHealth === 'function', 'getHealth 缺失');
});

/* ---------- summary ---------- */
const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log((r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.ok ? '' : '\n      -> ' + r.err));
}
console.log('\n' + results.length + ' tests, ' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed');
console.log('fixtures dir: ' + TMP);

try {
  await fs.promises.rm(TMP, { recursive: true, force: true });
} catch (error) {
  console.error('archive fixture cleanup failed', error);
  process.exitCode = 1;
}

if (failed.length > 0) process.exitCode = 1;
