import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  buildAgentInterventionPrompt,
  checkLatestRelease,
  classifyAutoUpdatePreflight,
} from '../scripts/updater.mjs';
import { createUpdaterApiHandler } from '../server/routes/updater-api.ts';
import { buildSpec } from '../plugins/contract/index.ts';

function mockJsonReq(method, body = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function mockRes() {
  let status = 200;
  let body = '';
  return {
    writeHead(s) { status = s; },
    setHeader() {},
    end(chunk) { body += chunk ? String(chunk) : ''; },
    get status() { return status; },
    json() { return JSON.parse(body); },
  };
}

test('updater: checkLatestRelease picks main app ZIP instead of alphabetically-first plugin ZIP', async () => {
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        tag_name: 'v0.4.3',
        html_url: 'https://github.com/TonyVictor88/TARS-CONNECT-OSS/releases/tag/v0.4.3',
        body: 'release notes',
        assets: [
          { name: 'archive-v1.0.0.zip', browser_download_url: 'https://example.invalid/archive.zip', size: 10 },
          { name: 'manifest.json', browser_download_url: 'https://example.invalid/manifest.json', size: 10 },
          { name: 'tars-connect-oss-core-v0.4.3.zip', browser_download_url: 'https://example.invalid/core.zip', size: 20 },
          { name: 'tars-connect-oss-v0.4.3.zip', browser_download_url: 'https://example.invalid/full.zip', size: 30 },
        ],
      };
    },
  });
  const info = await checkLatestRelease({ repo: 'TonyVictor88/TARS-CONNECT-OSS', currentVersion: '0.4.2', fetchImpl: fakeFetch });
  assert.equal(info.ok, true);
  assert.equal(info.hasUpdate, true);
  assert.equal(info.zipUrl, 'https://example.invalid/full.zip');
});

test('updater: classifyAutoUpdatePreflight automates clean upgrades and escalates diverged forks or conflicts', () => {
  assert.equal(
    classifyAutoUpdatePreflight({ dryRunResult: { ok: true, upToDate: true } }).action,
    'up_to_date',
  );
  assert.equal(
    classifyAutoUpdatePreflight({
      dryRunResult: { ok: true, created: ['a.ts'], replaced: ['server/index.ts'], conflicts: [] },
      divergedFiles: ['qq-bridge/src/bridge.js'],
    }).action,
    'auto_safe',
  );
  const fork = classifyAutoUpdatePreflight({
    dryRunResult: { ok: true, created: [], replaced: ['qq-bridge/src/bridge.js'], conflicts: [] },
    divergedFiles: ['qq-bridge/src/bridge.js'],
    currentVersion: '0.4.2',
    targetVersion: '0.4.3',
  });
  assert.equal(fork.action, 'needs_agent');
  assert.equal(fork.reason, 'local_fork_diverged');
  assert.match(fork.agentPrompt, /qq-bridge\/src\/bridge\.js/);
  assert.doesNotMatch(fork.agentPrompt, /sk-|AIza|ghp_/);

  const prompt = buildAgentInterventionPrompt({
    currentVersion: '0.4.2',
    latestVersion: '0.4.3',
    reason: 'file_conflicts',
    conflicts: ['README.md'],
  });
  assert.match(prompt, /v0\.4\.2/);
  assert.match(prompt, /v0\.4\.3/);
  assert.match(prompt, /README\.md/);
});

test('updater-api: auto-upgrade runs cleanly on safe target and pauses with agentPrompt on local fork', async () => {
  const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-upd-clean-'));
  const forkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-upd-fork-'));
  try {
    fs.writeFileSync(path.join(cleanDir, 'package.json'), JSON.stringify({ version: '0.4.2' }));
    fs.writeFileSync(path.join(forkDir, 'package.json'), JSON.stringify({ version: '0.4.2' }));
    fs.mkdirSync(path.join(forkDir, 'vivian'), { recursive: true });
    fs.mkdirSync(path.join(forkDir, 'qq-bridge', 'src'), { recursive: true });
    fs.writeFileSync(path.join(forkDir, 'qq-bridge', 'src', 'bridge.js'), '// local custom fork');

    const calls = [];
    const cleanHandler = createUpdaterApiHandler({
      targetDir: cleanDir,
      upgradeImpl: async ({ dryRun }) => {
        calls.push(dryRun);
        if (dryRun) {
          return { ok: true, toVersion: '0.4.3', sha256: 'abc', created: ['a.ts'], replaced: ['server/index.ts'], conflicts: [], hasBaseline: true, modifiedFiles: [] };
        }
        fs.writeFileSync(path.join(cleanDir, 'package.json'), JSON.stringify({ version: '0.4.3' }));
        return { ok: true, toVersion: '0.4.3', created: ['a.ts'], replaced: ['server/index.ts'], backupDir: '.rollback/txn-1' };
      },
    });
    const resClean = mockRes();
    await cleanHandler(mockJsonReq('POST'), resClean, '/api/updater/auto-upgrade');
    assert.deepEqual(calls, [true, false]);
    assert.equal(resClean.json().ok, true);
    assert.equal(resClean.json().mode, 'auto_applied');
    assert.equal(resClean.json().toVersion, '0.4.3');

    const forkCalls = [];
    const forkHandler = createUpdaterApiHandler({
      targetDir: forkDir,
      upgradeImpl: async ({ dryRun }) => {
        forkCalls.push(dryRun);
        return { ok: true, toVersion: '0.4.3', created: [], replaced: ['qq-bridge/src/bridge.js'], conflicts: [] };
      },
    });
    const resFork = mockRes();
    await forkHandler(mockJsonReq('POST'), resFork, '/api/updater/auto-upgrade');
    assert.deepEqual(forkCalls, [true]); // Must NOT run real apply!
    assert.equal(resFork.json().ok, false);
    assert.equal(resFork.json().mode, 'needs_agent');
    assert.equal(resFork.json().reason, 'local_fork_diverged');
    assert.ok(resFork.json().agentPrompt.length > 40);
  } finally {
    fs.rmSync(cleanDir, { recursive: true, force: true });
    fs.rmSync(forkDir, { recursive: true, force: true });
  }
});

test('contract spec includes entityBridge and autoUpdater rules (single source of truth)', () => {
  const spec = buildSpec();
  assert.equal(spec.ok, true);
  assert.equal(spec.contractVersion, '1.6');
  assert.ok(Array.isArray(spec.capabilityContract?.entityBridge));
  assert.ok(spec.capabilityContract.entityBridge.length >= 5);
  assert.ok(Array.isArray(spec.capabilityContract?.autoUpdater));
  assert.ok(spec.capabilityContract.autoUpdater.length >= 3);
});
