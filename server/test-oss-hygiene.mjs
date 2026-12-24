import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isProtectedRelPath,
  compareSemver,
  migrateConfigDefaults,
  applyExtractedDir,
  rollbackFromBackup,
  upgradeFromRelease,
} from '../scripts/updater.mjs';
import { checkNodeVersion, validatePersonaText } from '../scripts/doctor.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('OSS-1: 仓库内零本机绝对路径与疑似 API Key 泄漏', () => {
  const leakRe = /(?:[A-Z]:\\\\Users\\\\[^\\"<>\s]+|sk-[a-zA-Z0-9]{20,})/i;
  const exts = new Set(['.js', '.mjs', '.ts', '.json', '.yml', '.yaml', '.md', '.ps1', '.css', '.html']);
  const hits = [];
  const allowlist = new Set([
    'test-oss-hygiene.mjs',
    'self-memory-store.mjs',
    'test-embodiment-bus.mjs',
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
  assert.equal(compareSemver('v0.2.0', '0.2.0'), 0);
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

test('OSS-4: 开源与新手体验必备文件齐全', () => {
  for (const rel of [
    'LICENSE',
    '.gitignore',
    'README.md',
    'CHANGELOG.md',
    'AGENT-SETUP.md',
    'start.bat',
    'stop.bat',
    'qq-bridge/config.example.json',
    'user-data/persona/instructions.example.md',
    'scripts/setup.ps1',
    'scripts/doctor.mjs',
    'scripts/updater.mjs',
    'scripts/pack-release.mjs',
    '.github/workflows/oss-ci.yml',
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `缺少 ${rel}`);
  }
});

test('OSS-5: applyExtractedDir 跳过受保护文件并支持 rollback 回滚', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-upd-test-'));
  const extDir = path.join(tmp, 'ext');
  const tgtDir = path.join(tmp, 'tgt');
  fs.mkdirSync(path.join(extDir, 'qq-bridge'), { recursive: true });
  fs.mkdirSync(path.join(extDir, 'user-data', 'persona'), { recursive: true });
  fs.mkdirSync(path.join(tgtDir, 'qq-bridge'), { recursive: true });
  fs.mkdirSync(path.join(tgtDir, 'user-data', 'persona'), { recursive: true });

  fs.writeFileSync(path.join(tgtDir, 'app.js'), 'v1');
  fs.writeFileSync(path.join(tgtDir, 'qq-bridge', 'config.json'), '{"bot":{"name":"UserBot"}}');
  fs.writeFileSync(path.join(tgtDir, 'user-data', 'persona', 'instructions.md'), 'my-persona');

  fs.writeFileSync(path.join(extDir, 'app.js'), 'v2');
  fs.writeFileSync(path.join(extDir, 'qq-bridge', 'config.json'), '{"bot":{"name":"OVERWRITE"}}');
  fs.writeFileSync(path.join(extDir, 'user-data', 'persona', 'instructions.md'), 'evil-overwrite');

  try {
    const res = applyExtractedDir({ extractedDir: extDir, targetDir: tgtDir });
    assert.equal(res.ok, true);
    assert.equal(res.updatedCount, 1);
    assert.equal(res.skippedProtected.length, 2);
    assert.equal(fs.readFileSync(path.join(tgtDir, 'app.js'), 'utf8'), 'v2');
    assert.equal(fs.readFileSync(path.join(tgtDir, 'qq-bridge', 'config.json'), 'utf8'), '{"bot":{"name":"UserBot"}}');
    assert.equal(fs.readFileSync(path.join(tgtDir, 'user-data', 'persona', 'instructions.md'), 'utf8'), 'my-persona');

    const rb = rollbackFromBackup({ backupDir: res.backupDir, targetDir: tgtDir });
    assert.equal(rb.ok, true);
    assert.equal(fs.readFileSync(path.join(tgtDir, 'app.js'), 'utf8'), 'v1');
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('OSS-6: doctor checkNodeVersion 拦截 Node < 24', () => {
  assert.equal(checkNodeVersion('20.18.0', 24).status, 'fail');
  assert.equal(checkNodeVersion('22.12.0', 24).status, 'fail');
  assert.equal(checkNodeVersion('24.1.0', 24).status, 'ok');
});

test('OSS-7: doctor validatePersonaText 校验占位符残留、长度与排版卫生', () => {
  assert.equal(validatePersonaText('').status, 'fail');
  assert.equal(validatePersonaText('你好我是 {{BOT_NAME}}，请叫我 {{OWNER_CALL}}。'.repeat(5)).status, 'fail');
  assert.equal(validatePersonaText('x'.repeat(16001)).status, 'fail');
  assert.equal(validatePersonaText('自然说话，比如这里用了——破折号和＝等号。'.repeat(6)).status, 'warn');
  assert.equal(validatePersonaText('我叫小北，是主人的日常搭子。平时说话自然随性，遇到不确定的事会直接坦承不确定，不凭印象乱编。聊到代码或设计时条理清楚，群聊里不主动操控电脑或手机。看图时会结合最近两句聊天抓重点，看不清就直说。').status, 'ok');
});

test('OSS-8: 静态图标、角色卡转换规范与契约总索引齐全', () => {
  for (const rel of [
    'assets/icons/32.png',
    'assets/icons/256.png',
    'assets/tars-connect.ico',
    'docs/persona-conversion-guide.md',
    'docs/templates-and-contracts.md',
    'plugins/_template/manifest.json',
    'plugins/contract/manifest.json',
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `缺少 ${rel}`);
  }
});

test('OSS-9: upgradeFromRelease 按更新包清单校验大小与 SHA-256 并安全应用', async () => {
  const crypto = await import('node:crypto');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-pkg-upd-'));
  const tgtDir = path.join(tmp, 'tgt');
  fs.mkdirSync(tgtDir, { recursive: true });
  fs.writeFileSync(path.join(tgtDir, 'package.json'), JSON.stringify({ version: '0.2.1', tarsVariant: 'full' }));
  fs.writeFileSync(path.join(tgtDir, 'app.js'), 'old');
  const fakeZip = Buffer.from('FAKE_ZIP_CONTENT_V022');
  const goodSha = crypto.createHash('sha256').update(fakeZip).digest('hex');

  const makeFetch = (manifestObj, zipBytes) => async (url) => {
    if (url.includes('/releases/latest')) {
      return {
        ok: true,
        json: async () => ({
          tag_name: 'v0.2.2',
          html_url: 'https://github.com/example/repo/releases/tag/v0.2.2',
          assets: [
            { name: 'manifest.json', browser_download_url: 'https://example.test/manifest.json' },
            { name: 'tars-connect-oss-v0.2.2.zip', browser_download_url: 'https://example.test/pkg.zip' },
          ],
        }),
      };
    }
    if (url.endsWith('/manifest.json')) {
      return { ok: true, json: async () => manifestObj };
    }
    return { ok: true, arrayBuffer: async () => zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength) };
  };

  try {
    // 1. 错误 SHA-256 必须拦截
    const badRes = await upgradeFromRelease({
      repo: 'example/repo',
      targetDir: tgtDir,
      fetchImpl: makeFetch({ version: '0.2.2', file: 'tars-connect-oss-v0.2.2.zip', sizeBytes: fakeZip.length, sha256: '0'.repeat(64) }, fakeZip),
    });
    assert.equal(badRes.ok, false);
    assert.equal(fs.readFileSync(path.join(tgtDir, 'app.js'), 'utf8'), 'old');

    // 2. 正确清单 + mock 解压器应成功应用
    const okRes = await upgradeFromRelease({
      repo: 'example/repo',
      targetDir: tgtDir,
      fetchImpl: makeFetch({ version: '0.2.2', file: 'tars-connect-oss-v0.2.2.zip', sizeBytes: fakeZip.length, sha256: goodSha }, fakeZip),
      extractImpl: (_zipPath, destDir) => {
        fs.mkdirSync(destDir, { recursive: true });
        fs.writeFileSync(path.join(destDir, 'app.js'), 'new-v022');
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.fromVersion, '0.2.1');
    assert.equal(okRes.toVersion, '0.2.2');
    assert.equal(fs.readFileSync(path.join(tgtDir, 'app.js'), 'utf8'), 'new-v022');
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});
