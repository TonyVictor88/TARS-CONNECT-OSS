import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import {
  checkLatestRelease,
  classifyAutoUpdatePreflight,
  detectInstallVariant,
  loadOfficialHashes,
  normalizedFileHash,
  saveOfficialHashes,
} from '../scripts/updater.mjs';
import { createUpdaterApiHandler } from '../server/routes/updater-api.ts';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; },
    end(chunk) { this.body = String(chunk || ''); },
  };
}

test('V043-01: plugins/gate/ui.js never calls nonexistent ctx.actions.invoke', () => {
  const uiSrc = readFileSync(new URL('../plugins/gate/ui.js', import.meta.url), 'utf8');
  assert.equal(uiSrc.includes('ctx.actions.invoke'), false, 'must use postWithWriteGate instead of ctx.actions.invoke');
  assert.ok(uiSrc.includes("action: 'discovery-check'"));
  assert.ok(uiSrc.includes("action: 'discovery-reject'"));
});

test('MAIN43-01: detectInstallVariant locks core vs full vs portable and refuses cross-variant fallback', async () => {
  const coreDir = makeTempDir('tars-var-core-');
  const fullDir = makeTempDir('tars-var-full-');
  const portableCoreDir = makeTempDir('tars-var-pcore-');
  try {
    fs.writeFileSync(path.join(coreDir, 'package.json'), JSON.stringify({ version: '0.4.2' }));
    assert.equal(detectInstallVariant(coreDir), 'core');

    fs.mkdirSync(path.join(fullDir, 'qq-bridge'), { recursive: true });
    fs.writeFileSync(path.join(fullDir, 'package.json'), JSON.stringify({ version: '0.4.2' }));
    assert.equal(detectInstallVariant(fullDir), 'full');

    fs.mkdirSync(path.join(portableCoreDir, 'runtime', 'node'), { recursive: true });
    fs.writeFileSync(path.join(portableCoreDir, 'runtime', 'node', 'node.exe'), 'fake');
    assert.equal(detectInstallVariant(portableCoreDir), 'core-portable');

    // Release has ONLY full asset — checking for core must NOT fall back to full ZIP
    const fakeFetch = async () => ({
      ok: true,
      json: async () => ({
        tag_name: 'v0.4.4',
        html_url: 'https://example.invalid/r',
        assets: [
          { name: 'manifest.json', browser_download_url: 'https://example.invalid/manifest.json', size: 10 },
          { name: 'tars-connect-oss-v0.4.4.zip', browser_download_url: 'https://example.invalid/full.zip', size: 100 },
        ],
      }),
    });
    const res = await checkLatestRelease({ repo: 'a/b', currentVersion: '0.4.2', variant: 'core', fetchImpl: fakeFetch });
    assert.equal(res.ok, true);
    assert.equal(res.variant, 'core');
    assert.equal(res.manifestUrl, null);
    assert.equal(res.zipUrl, null);
  } finally {
    fs.rmSync(coreDir, { recursive: true, force: true });
    fs.rmSync(fullDir, { recursive: true, force: true });
    fs.rmSync(portableCoreDir, { recursive: true, force: true });
  }
});

test('MAIN43-02: local modified files and missing baseline pause auto-upgrade cleanly', () => {
  const targetDir = makeTempDir('tars-mod-');
  try {
    const fileRel = 'plugins/chat/ui.js';
    const abs = path.join(targetDir, fileRel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, '// official\n', 'utf8');
    saveOfficialHashes(targetDir, '0.4.2', 'full', { [fileRel]: normalizedFileHash(abs) });
    fs.writeFileSync(abs, '// official\n// local custom edit\n', 'utf8');

    const v1 = classifyAutoUpdatePreflight({
      dryRunResult: { ok: true, replaced: [fileRel], modifiedFiles: [fileRel], hasBaseline: true },
      currentVersion: '0.4.2',
      targetVersion: '0.4.4',
      requireBaseline: true,
    });
    assert.equal(v1.action, 'needs_agent');
    assert.equal(v1.reason, 'local_file_modified');
    assert.deepEqual(v1.affectedFiles, [fileRel]);

    const v2 = classifyAutoUpdatePreflight({
      dryRunResult: { ok: true, replaced: [fileRel], modifiedFiles: [], hasBaseline: false },
      currentVersion: '0.4.2',
      targetVersion: '0.4.4',
      requireBaseline: true,
    });
    assert.equal(v2.action, 'needs_agent');
    assert.equal(v2.reason, 'baseline_unverified');
  } finally {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
});

test('MAIN43-03: updater-api rejects silent upToDate or version mismatch after preflight', async () => {
  const dir = makeTempDir('tars-race-');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.4.2' }));
    let calls = 0;
    const handler = createUpdaterApiHandler({
      targetDir: dir,
      upgradeImpl: async ({ dryRun }) => {
        calls += 1;
        if (dryRun) {
          return { ok: true, dryRun: true, toVersion: '0.4.3', sha256: 'abc', replaced: ['ui/app.js'], hasBaseline: true, modifiedFiles: [] };
        }
        // Simulate latest changing to current version between step 1 and step 2
        return { ok: true, upToDate: true, currentVersion: '0.4.2', latestVersion: '0.4.2' };
      },
    });
    const res = fakeRes();
    await handler({ method: 'POST', headers: { 'content-type': 'application/json' } }, res, '/api/updater/auto-upgrade');
    const body = JSON.parse(res.body);
    assert.equal(calls, 2);
    assert.equal(body.ok, false);
    assert.equal(body.mode, 'needs_agent');
    assert.equal(body.reason, 'release_changed_since_preflight');

    // Also reject apply returning ok without actually updating on-disk package.json
    const handler2 = createUpdaterApiHandler({
      targetDir: dir,
      upgradeImpl: async ({ dryRun }) => (
        dryRun
          ? { ok: true, dryRun: true, toVersion: '0.4.3', sha256: 'abc', replaced: ['ui/app.js'], hasBaseline: true, modifiedFiles: [] }
          : { ok: true, toVersion: '0.4.3', created: [], replaced: ['ui/app.js'], backupDir: '.rollback/txn-1' }
      ),
    });
    const res2 = fakeRes();
    await handler2({ method: 'POST', headers: { 'content-type': 'application/json' } }, res2, '/api/updater/auto-upgrade');
    const body2 = JSON.parse(res2.body);
    assert.equal(body2.ok, false);
    assert.equal(body2.reason, 'post_apply_version_mismatch');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MAIN43-04..06: gate static contracts enforce atomic persist, error validation, and accurate audience text', () => {
  const idxSrc = readFileSync(new URL('../plugins/gate/index.ts', import.meta.url), 'utf8');
  const uiSrc = readFileSync(new URL('../plugins/gate/ui.js', import.meta.url), 'utf8');
  assert.ok(idxSrc.includes('discovery_persist_failed'), 'persist failures must return 500 error');
  assert.ok(idxSrc.includes('discovery.restore(before)'), 'persist failures must roll back in-memory state');
  assert.ok(idxSrc.includes('membership_business_error'), 'HTTP 200 ok:false must be rejected');
  assert.ok(idxSrc.includes('dsh_invalid_json'), 'corrupt JSON from DSH must not appear as online empty state');
  assert.ok(idxSrc.includes('dsh_business_error'), 'DSH ok:false must not appear as online empty state');
  assert.ok(uiSrc.includes("chosenAud = audSelect.value === 'public_groups' ? '仅公开群' : '全部外部通道'"), 'UI feedback must reflect selected audience');
});

test('v0.4.4: updater reads root official-hashes.json fallback for baseline and variant', () => {
  const dir = makeTempDir('tars-root-base-');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.4.4' }));
    fs.writeFileSync(path.join(dir, 'official-hashes.json'), JSON.stringify({
      schema: 'tars-official-hashes-v1',
      version: '0.4.4',
      variant: 'full-portable',
      files: { 'ui/app.js': 'deadbeef' },
    }));
    assert.equal(detectInstallVariant(dir), 'full-portable');
    assert.deepEqual(loadOfficialHashes(dir), { 'ui/app.js': 'deadbeef' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.4.4: OSS qq-bridge exposes discovery/pending and dynamic mention/wake metadata without 100000000 hardcode', () => {
  const bridgeSrc = readFileSync(new URL('../qq-bridge/src/bridge.js', import.meta.url), 'utf8');
  assert.equal(bridgeSrc.includes("'private:100000000'"), false, 'must not hardcode private:100000000 fallback');
  assert.ok(bridgeSrc.includes("url.pathname === '/api/discovery/pending'"), 'must expose /api/discovery/pending');
  assert.ok(bridgeSrc.includes('/get_group_list'), 'discovery scan must use OneBot POST /get_group_list');
  assert.ok(bridgeSrc.includes("membershipApi: 'available'"), 'discovery must advertise membershipApi');
  assert.ok(bridgeSrc.includes('botQQ:'), 'status must include dynamic botQQ');
  assert.ok(bridgeSrc.includes('wakeKeywords'), 'status/superagent events must forward dynamic wakeKeywords');
  assert.ok(bridgeSrc.includes('atSelf: atSelfV2'), 'inbound metadata must compute atSelf');
  assert.ok(bridgeSrc.includes('quoteSelf: !!quoteTargetIsSelf'), 'inbound metadata must compute quoteSelf');
  assert.ok(bridgeSrc.includes('atOthers: atOthersV2'), 'inbound metadata must compute atOthers');
});
