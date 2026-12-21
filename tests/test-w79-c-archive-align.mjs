/**
 * W79-C 存档白名单对齐回归（只读源码 + 临时夹具，不碰正式 archives/）。
 *
 * 覆盖：
 *  1. archive.ts 人格档白名单纳入 workspace/vivian-skills 与 vivian-skills；
 *  2. backup-vivian.sh 覆盖 cordis.patch.yml / plugins / 两种 vivian-skills 根，
 *     且 is_excluded 仍拦截 *.token / config.json / .env，保持 LF；
 *  3. bridge.js checkpoint 采集器纳入 <sessionCwd>/vivian-skills/skills.json。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'w79-c-archive-'));

function write(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, 'utf8');
}
function read(rel) {
  return fs.readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
}

/* 夹具：TARS_ARCHIVE_ROOT 让 archive.ts 的 VIVIAN_ROOT 指向临时 vivian。 */
process.env.TARS_ARCHIVE_ROOT = TMP;
const VIV = path.join(TMP, 'vivian');
write(path.join(VIV, 'persona', 'soul.md'), '# soul\n');
write(path.join(VIV, 'workspace', 'vivian-skills', 'skills.json'), '{"version":1,"skills":[]}\n');
write(path.join(VIV, 'vivian-skills', 'skills.json'), '{"version":1,"skills":[]}\n');
write(path.join(VIV, 'plugins', 'demo', 'plugin.json'), '{"name":"demo"}\n');

const A = await import(pathToFileURL(path.join(REPO, 'server/data/local/archive.ts')).href);
const T = A.__w12Test;

test('archive.ts 人格档白名单纳入两种软技能根且 JSON 走脱敏', () => {
  const src = read('server/data/local/archive.ts');
  assert.match(src, /'workspace\/vivian-skills'/);
  assert.match(src, /'vivian-skills'/);
  const p = T.collectPersonaEntries();
  const names = p.entries.map((e) => e.name);
  assert.ok(names.includes('workspace/vivian-skills/skills.json'), 'workspace/vivian-skills/skills.json 未入包');
  assert.ok(names.includes('vivian-skills/skills.json'), 'vivian-skills/skills.json 未入包');
  const soft = p.entries.find((e) => e.name === 'workspace/vivian-skills/skills.json');
  assert.equal(soft.redact, true, '软技能 skills.json 必须走脱敏');
  assert.ok(names.includes('plugins/demo/plugin.json'), 'plugins 兼容白名单丢失');
});

test('archive.ts 仍保留 10MB 上限与旧兼容源', () => {
  const src = read('server/data/local/archive.ts');
  assert.match(src, /PERSONA_MAX_BYTES = 10 \* 1024 \* 1024/);
  for (const rel of ["'persona'", "'home/profiles/vivian/cordis.patch.yml'", "'plugins'", "'state'", "'refs'", "'VIVIAN.json'"]) {
    assert.ok(src.includes(rel), `旧兼容源丢失：${rel}`);
  }
});

test('backup-vivian.sh 覆盖 cordis.patch.yml / plugins / vivian-skills 双根', () => {
  const src = fs.readFileSync(path.join(REPO, 'scripts/android/backup-vivian.sh'));
  const text = src.toString('utf8');
  assert.equal(text.includes('\r'), false, 'backup-vivian.sh 必须保持 LF（CRLF=0）');
  assert.ok(text.includes('home/profiles/vivian/cordis.patch.yml'), '缺 cordis.patch.yml');
  assert.ok(text.includes('home/profiles/vivian/cordis.yml'), '缺 cordis.yml 兼容');
  assert.ok(text.includes('home/profiles/vivian/package.json'), '缺 package.json 兼容');
  assert.ok(/for sub in [^\n]*plugins/.test(text), '目录枚举缺 plugins');
  assert.ok(text.includes('workspace/vivian-skills'), '缺 workspace/vivian-skills');
  assert.ok(text.includes('vivian-skills'), '缺 vivian-skills');
  assert.ok(text.includes('workspace/vivian-skills/ + vivian-skills/'), 'manifest.root 描述未更新');
});

test('backup-vivian.sh is_excluded 仍拦截 token / config.json / .env', () => {
  const text = read('scripts/android/backup-vivian.sh');
  const block = text.slice(text.indexOf('is_excluded()'), text.indexOf('sha_of()'));
  for (const pat of ['*.token', 'config.json', '.env', 'node_modules/', 'logs/', 'cache/', 'tmp/', '*.keystore']) {
    assert.ok(block.includes(pat), `is_excluded 丢失 ${pat}`);
  }
});

test('backup-vivian.sh 通过 sh -n（无 sh 时降级为文本契约）', (t) => {
  const script = path.join(REPO, 'scripts/android/backup-vivian.sh');
  const candidates = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\sh.exe', 'C:\\Program Files\\Git\\usr\\bin\\sh.exe', 'sh']
    : ['sh'];
  let r = null;
  for (const sh of candidates) {
    if (sh !== 'sh' && !fs.existsSync(sh)) continue;
    r = spawnSync(sh, ['-n', script], { encoding: 'utf8' });
    if (!r.error || r.error.code !== 'ENOENT') break;
  }
  if (!r || (r.error && r.error.code === 'ENOENT')) {
    t.diagnostic('本机无 sh，已用 LF/文本契约替代 sh -n；Linux/Termux 侧仍需跑 sh -n');
    return;
  }
  assert.equal(r.status, 0, `sh -n 失败：${(r.stderr || r.stdout || '').slice(0, 300)}`);
});

test('bridge.js checkpoint 采集器纳入 vivian-skills/skills.json 且脱敏', () => {
  const src = read('qq-bridge/src/bridge.js');
  const start = src.indexOf('async function collectCheckpointSources()');
  const end = src.indexOf('async function postPeer(', start);
  assert.ok(start > 0 && end > start, '找不到 collectCheckpointSources 区块');
  const block = src.slice(start, end);
  assert.ok(block.includes('collectBundle()'), '采集器丢失原 collectBundle');
  assert.ok(block.includes("'vivian-skills'"), '采集器未拼 vivian-skills');
  assert.ok(block.includes('skills.json'), '采集器未匹配 skills.json');
  assert.match(block, /redacted: true/, 'skills.json 未标脱敏');
  assert.ok(src.includes('collectSources: collectCheckpointSources'), 'createCheckpointManager 未接采集器');
});

test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});
