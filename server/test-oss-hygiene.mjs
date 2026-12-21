import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isProtectedRelPath, compareSemver, migrateConfigDefaults } from '../scripts/updater.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('OSS-1: 仓库内零本机绝对路径与疑似 API Key 泄漏', () => {
  const leakRe = /(?:[A-Z]:\\\\Users\\\\[^\\"<>\s]+|sk-[a-zA-Z0-9]{20,})/i;
  const exts = new Set(['.js', '.mjs', '.ts', '.json', '.yml', '.yaml', '.md', '.ps1', '.css', '.html']);
  const hits = [];

  const allowlist = new Set([
    'test-oss-hygiene.mjs',
    'self-memory-store.mjs', // 含通用路径过滤前缀 C:\Users\
    'test-embodiment-bus.mjs', // 含假测试路径 C:\Users\test\secret.png
  ]);

  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === 'release') continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(p); continue; }
      if (allowlist.has(ent.name)) continue;
      if (!exts.has(path.extname(ent.name).toLowerCase())) continue;
      const txt = fs.readFileSync(p, 'utf8');
      if (leakRe.test(txt)) hits.push(path.relative(ROOT, p));
    }
  }
  walk(ROOT);
  assert.deepEqual(hits, [], `发现未脱敏残留: ${hits.join(', ')}`);
});

test('OSS-2: 联网更新器严格保护用户数据目录不被覆盖', () => {
  assert.equal(isProtectedRelPath('qq-bridge/config.json'), true);
  assert.equal(isProtectedRelPath('qq-bridge/state/memory.json'), true);
  assert.equal(isProtectedRelPath('user-data/persona/instructions.md'), true);
  assert.equal(isProtectedRelPath('logs/bridge.log'), true);
  assert.equal(isProtectedRelPath('plugins/see/ui.js'), false);
  assert.equal(isProtectedRelPath('qq-bridge/src/desktop-control.mjs'), false);
});

test('OSS-3: 版本比较与配置幂等迁移（不覆盖用户已有值）', () => {
  assert.equal(compareSemver('0.2.0', '0.1.9'), 1);
  assert.equal(compareSemver('v0.1.0', '0.1.0'), 0);
  assert.equal(compareSemver('0.1.0', '0.2.0'), -1);

  const migrated = migrateConfigDefaults(
    { bot: { name: 'Alice' }, socialV2: { actionGate: { allowDesktop: true } } },
    { bot: { name: 'MyBot', qq: '200000000' }, socialV2: { actionGate: { allowDesktop: false, allowPhone: false } } },
  );
  assert.equal(migrated.bot.name, 'Alice');
  assert.equal(migrated.bot.qq, '200000000');
  assert.equal(migrated.socialV2.actionGate.allowDesktop, true);
  assert.equal(migrated.socialV2.actionGate.allowPhone, false);
});

test('OSS-4: 开源必备文件齐全（LICENSE / .gitignore / config.example.json / setup.ps1）', () => {
  for (const rel of ['LICENSE', '.gitignore', 'README.md', 'qq-bridge/config.example.json', 'scripts/setup.ps1', 'scripts/updater.mjs']) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `缺少 ${rel}`);
  }
});
