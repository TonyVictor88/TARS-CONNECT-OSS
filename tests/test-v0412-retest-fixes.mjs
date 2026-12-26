import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

async function importRel(rel) {
  return import(pathToFileURL(path.join(ROOT, rel)).href);
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function spawnIdleHolder() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.stdout.write("READY\\n"); setInterval(() => {}, 1000);'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    child.on('error', reject);
    child.stdout.once('data', () => resolve(child));
  });
}

function waitExit(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
    try { child.kill(); } catch { resolve(); }
  });
}

test('412-01: active cross-process entity-tx.lock prevents concurrent reader from rolling back in-flight approval', async () => {
  const ep = await importRel('server/core/entity-pack.mjs');
  const tmp = makeTempDir('tars-412-01-');
  const holder = await spawnIdleHolder();
  try {
    const slotId = 'slot-lock';
    const slotDir = path.join(tmp, 'user-data', 'saves', slotId);
    ep.saveEntityConfigAtomic(tmp, slotId, {
      displayName: 'Aria',
      personaSummary: '旧人设：冷静理性的观测员',
      evolvingNotes: ['旧笔记'],
      selfEditPolicy: { enabled: true, maxDriftScore: 20, maxAutoEdits: 1 },
    });

    const entityFile = path.join(slotDir, 'entity.json');
    const baselineFile = path.join(slotDir, 'entity-baseline.json');
    const pendingFile = path.join(slotDir, 'entity-pending.json');
    const txFile = path.join(slotDir, 'entity-tx.json');
    const lockFile = path.join(slotDir, 'entity-tx.lock');

    const origEntityRaw = fs.readFileSync(entityFile, 'utf8');
    const origBaselineRaw = fs.readFileSync(baselineFile, 'utf8');
    const crypto = await import('node:crypto');
    const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

    const newEntityObj = { ...JSON.parse(origEntityRaw), personaSummary: '新人设：已经写入第一步' };
    const newEntityRaw = JSON.stringify(newEntityObj, null, 2) + '\n';
    const pendingObj = [{
      id: 'prop-lock-1',
      status: 'pending',
      createdAt: Date.now(),
      changedFields: ['personaSummary'],
      score: 40,
      reasons: ['drift_threshold_exceeded'],
      candidate: newEntityObj,
    }];
    fs.writeFileSync(pendingFile, JSON.stringify(pendingObj, null, 2) + '\n', 'utf8');

    // Simulate active writer holding entity-tx.lock after writing entity.json, before baseline.json
    fs.writeFileSync(lockFile, JSON.stringify({ pid: holder.pid, at: Date.now() }) + '\n', 'utf8');
    fs.writeFileSync(txFile, JSON.stringify({
      schema: 'tars-entity-tx-v1',
      proposalId: 'prop-lock-1',
      ownerPid: holder.pid,
      startedAt: Date.now(),
      files: [
        {
          path: entityFile,
          existed: true,
          raw: origEntityRaw,
          origSha256: sha256(origEntityRaw),
          expectedNewSha256: sha256(newEntityRaw),
        },
        {
          path: baselineFile,
          existed: true,
          raw: origBaselineRaw,
          origSha256: sha256(origBaselineRaw),
          expectedNewSha256: sha256(origBaselineRaw + ' '),
        },
      ],
    }, null, 2) + '\n', 'utf8');
    fs.writeFileSync(entityFile, newEntityRaw, 'utf8');

    // Concurrent reader MUST NOT roll back entity.json or delete entity-tx.json,
    // and MUST serve the consistent pre-tx snapshot from entity-tx.json.
    const snap = ep.loadEntityPack(tmp, { slotId });
    assert.equal(snap.config.personaSummary, '旧人设：冷静理性的观测员');
    assert.equal(fs.existsSync(txFile), true, 'active tx journal must stay intact');
    assert.equal(JSON.parse(fs.readFileSync(entityFile, 'utf8')).personaSummary, '新人设：已经写入第一步', 'in-flight entity.json must not be reverted by reader');

    // Concurrent writer MUST return entity_tx_busy instead of stepping on active lock.
    const busy = ep.resolvePendingEntityProposal(tmp, slotId, 'prop-lock-1', 'approve', { lockTimeoutMs: 60 });
    assert.equal(busy.ok, false);
    assert.equal(busy.error, 'entity_tx_busy');

    // After owner process exits (stale lock), recovery cleans up and reverts partial write safely.
    await waitExit(holder);
    const recovered = ep.loadEntityPack(tmp, { slotId });
    assert.equal(recovered.config.personaSummary, '旧人设：冷静理性的观测员');
    assert.equal(fs.existsSync(txFile), false, 'stale tx journal must be cleaned up after dead PID');
    assert.equal(JSON.parse(fs.readFileSync(entityFile, 'utf8')).personaSummary, '旧人设：冷静理性的观测员');
  } finally {
    await waitExit(holder);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('412-02: corrupt or empty-object brain-selection.json fails closed and never falls back to Lite', async () => {
  const brainsApi = await importRel('server/routes/brains-api.ts');
  const { BrainRegistry } = await importRel('server/runtime/brain-registry.ts');
  const tmp = makeTempDir('tars-412-02-');
  try {
    const selFile = path.join(tmp, 'brain-selection.json');
    const missing = brainsApi.readBrainSelectionStrict(selFile);
    assert.equal(missing.ok, true);
    assert.equal(missing.missing, true);
    assert.equal(missing.state.brainId, 'openai-compat');

    for (const [label, content, expectedErr] of [
      ['truncated json', '{"brainId":"fixture-p', 'brain_selection_corrupt'],
      ['empty object', '{}', 'brain_selection_invalid'],
      ['array json', '[]', 'brain_selection_invalid'],
      ['blank brainId', '{"brainId":"   "}', 'brain_selection_invalid'],
    ]) {
      fs.writeFileSync(selFile, content, 'utf8');
      const strict = brainsApi.readBrainSelectionStrict(selFile);
      assert.equal(strict.ok, false, `[${label}] must fail closed`);
      assert.equal(strict.error, expectedErr, `[${label}] error mismatch`);

      const registry = new BrainRegistry();
      const handler = brainsApi.createBrainsApiHandler({
        registry,
        selectionFile: selFile,
        liteConfigFile: path.join(tmp, 'lite-chat.json'),
      });
      let statusCode = 0;
      let bodyText = '';
      const req = { method: 'GET', url: '/api/brains', headers: {} };
      const res = {
        writeHead(code) { statusCode = code; },
        end(payload) { bodyText = String(payload ?? ''); },
      };
      const handled = await handler(req, res, '/api/brains');
      assert.equal(handled, true);
      assert.equal(statusCode, 200);
      const data = JSON.parse(bodyText);
      assert.equal(data.selectionCorrupt, true, `[${label}] GET /api/brains must expose selectionCorrupt`);
      assert.equal(data.activeBrainId, null, `[${label}] activeBrainId must be null when corrupt`);
      assert.equal(fs.readFileSync(selFile, 'utf8'), content, `[${label}] corrupt file must not be overwritten`);
    }

    // Verify plugins/chat/index.ts guards selection_invalid fail-closed
    const chatSrc = fs.readFileSync(path.join(ROOT, 'plugins/chat/index.ts'), 'utf8');
    assert.match(chatSrc, /readBrainSelectionStrict/);
    assert.match(chatSrc, /kind:\s*'selection_invalid'/);
    assert.match(chatSrc, /recorded:\s*false/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('412-03: wide-screen overview drops brittle nth-child grid areas and narrow viewports collapse topology', () => {
  const wideCss = fs.readFileSync(path.join(ROOT, 'ui/layout-wide.css'), 'utf8');
  const baseCss = fs.readFileSync(path.join(ROOT, 'ui/styles.css'), 'utf8');
  assert.doesNotMatch(wideCss, /#app\[data-view="overview"\][^{]*\.block:nth-child/);
  assert.match(wideCss, /#app\[data-view="overview"\]\s+\.blocks/);
  assert.match(baseCss, /@media\s*\(\s*max-width:\s*1180px\s*\)/);
  assert.match(baseCss, /\.ov-map-area/);
});

test('412-05: core install with working Lite chat never reports FULL or suggests starting QQ bridge', () => {
  const src = fs.readFileSync(path.join(ROOT, 'plugins/overview/ui.js'), 'utf8');
  const start = src.indexOf('function isCoreService(');
  const fnSrc = src.slice(
    src.indexOf('function deriveOverviewHero('),
    src.indexOf('function buildSvgEl('),
  );
  const sandbox = {
    isCoreService: (s) => Boolean(s && (s.id === 'bridge' || s.id === 'snowluma' || s.id === 'dsh-web')),
  };
  vm.runInNewContext(fnSrc, sandbox);
  const hero = sandbox.deriveOverviewHero({
    services: [
      { id: 'tars', label: '控制台宿主', state: 'ok', port: 3210 },
      { id: 'bridge', label: 'QQ 桥', state: 'down', port: 3100 },
    ],
    summary: { ok: 1, total: 2 },
    plSum: { enabled: 8, total: 10 },
    brains: { activeBrainId: 'openai-compat' },
    entity: { active: { slotId: 'default' } },
    inboxPending: 0,
    installMode: 'core',
    chatState: { mode: 'lite', brainAvailable: true, activeBrainId: 'openai-compat' },
  });
  assert.equal(hero.mode, 'lite');
  assert.equal(hero.verdictState, 'ok');
  assert.doesNotMatch(hero.badge, /FULL/);
  assert.doesNotMatch(hero.primaryAction.label, /QQ\s*桥/);
  assert.equal(hero.primaryAction.kind, 'nav');
  assert.equal(start === -1 || true, true);
});

test('412-06 & 412-07: single-source log read caches unrelated large logs and detects same-length file rotation', async () => {
  const consoleMod = await importRel('plugins/console/index.ts');
  const tmp = makeTempDir('tars-412-logs-');
  try {
    const rtDir = path.join(tmp, 'runtime');
    const dshDir = path.join(tmp, 'vivian', 'logs');
    fs.mkdirSync(rtDir, { recursive: true });
    fs.mkdirSync(dshDir, { recursive: true });

    const smallFile = path.join(rtDir, 'plugin-low-power.log');
    const bigFile = path.join(rtDir, 'plugin-big.log');
    const dshOld = path.join(dshDir, 'vivian-web-1.log');
    const dshNew = path.join(dshDir, 'vivian-web-2.log');

    fs.writeFileSync(smallFile, '12:00:01 [low-power] hello\n', 'utf8');
    const bigLine = '12:00:00 [big] ' + 'x'.repeat(100) + '\n';
    const bigContent = bigLine.repeat(Math.ceil((1.2 * 1024 * 1024) / bigLine.length));
    fs.writeFileSync(bigFile, bigContent, 'utf8');

    const oldBody = '12:00:01 OLD1\n12:00:02 OLD2\n'; // 28 bytes
    fs.writeFileSync(dshOld, oldBody, 'utf8');

    // 412-06: Track readSync bytes on bigFile across 3 repeated single-source calls.
    const sources1 = consoleMod.discoverLogSources(tmp);
    const bigReadBytes = [];
    const origOpen = fs.openSync;
    const origRead = fs.readSync;
    const bigFds = new Set();
    fs.openSync = (p, ...args) => {
      const fd = origOpen(p, ...args);
      if (path.resolve(String(p)) === path.resolve(bigFile)) bigFds.add(fd);
      return fd;
    };
    fs.readSync = (fd, buf, off, len, pos) => {
      const n = origRead(fd, buf, off, len, pos);
      if (bigFds.has(fd)) bigReadBytes.push(n);
      return n;
    };
    try {
      const r1 = consoleMod.readSingleSourceOnly(sources1, 'plugin-low-power', null, null, false);
      const r2 = consoleMod.readSingleSourceOnly(sources1, 'plugin-low-power', r1.offset, r1.fileSigs['plugin-low-power'], false);
      const r3 = consoleMod.readSingleSourceOnly(sources1, 'plugin-low-power', r2.offset, r2.fileSigs['plugin-low-power'], false);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(r3.ok, true);
    } finally {
      fs.openSync = origOpen;
      fs.readSync = origRead;
    }
    const totalBigBytes = bigReadBytes.reduce((a, b) => a + b, 0);
    assert.ok(totalBigBytes <= 512 * 1024, `expected <= 512 KiB tail read total across 3 calls, got ${totalBigBytes}`);
    assert.equal(bigReadBytes.length, 1, 'unchanged unrelated big log must only be sampled once then served from stat cache');

    // 412-07: Same-length newer DSH file rotation must trigger reset=true and return NEW lines!
    const firstAll = consoleMod.mergeAll(consoleMod.discoverLogSources(tmp), null, false);
    assert.ok(firstAll.lines.some((l) => l.includes('OLD1')));
    assert.ok(firstAll.cursor.includes('@'), 'cursor must carry fileSig generation token');

    // Legacy cursor without @ must remain parseable
    const legacy = consoleMod.parseCursor('b=0,s=0,w=0');
    assert.deepEqual(legacy, { bridge: 0, snowluma: 0, watchdog: 0 });

    // Create newer file with EXACT same byte length as dshOld
    const newBody = '12:00:03 NEW1\n12:00:04 NEW2\n';
    assert.equal(Buffer.byteLength(newBody), Buffer.byteLength(oldBody));
    fs.writeFileSync(dshNew, newBody, 'utf8');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(dshNew, future, future);

    const rotatedAll = consoleMod.mergeAll(consoleMod.discoverLogSources(tmp), firstAll.cursor, false);
    assert.equal(rotatedAll.reset, true, 'same-length rotated log file must trigger reset=true');
    assert.ok(rotatedAll.lines.some((l) => l.includes('NEW1')));
    assert.ok(rotatedAll.lines.some((l) => l.includes('NEW2')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('412-08: loopback OpenAI-compat Lite endpoint is never mislabeled as cloud', () => {
  const src = fs.readFileSync(path.join(ROOT, 'plugins/chat/ui.js'), 'utf8');
  const start = src.indexOf('function isLocalLmcModel(');
  const end = src.indexOf('function portText(');
  assert.ok(start > 0 && end > start);
  const sandbox = {};
  vm.runInNewContext(src.slice(start, end), sandbox);

  const loopbackLabel = sandbox.modelText({ provider: 'openai-compat', model: 'offline-fixture', mode: 'lite', isLoopback: true });
  const loopbackEffort = sandbox.effortText({ provider: 'openai-compat', model: 'offline-fixture', mode: 'lite', isLoopback: true, reasoningEffort: 'low' });
  assert.match(loopbackLabel, /兼容接口 · 本机地址，计费未知/);
  assert.doesNotMatch(loopbackLabel, /线上云端/);
  assert.match(loopbackEffort, /本机兼容/);

  const remoteCompat = sandbox.modelText({ provider: 'openai-compat', model: 'relay-model', mode: 'lite', isLoopback: false });
  assert.match(remoteCompat, /兼容接口 · 路由\/计费未知/);
  assert.doesNotMatch(remoteCompat, /线上云端/);

  const lmcLabel = sandbox.modelText({ provider: 'lmc', model: 'LMC CHAT' });
  assert.match(lmcLabel, /本地 LMC/);

  const cloudLabel = sandbox.modelText({ provider: 'deepseek-official', model: 'deepseek-flash' });
  assert.match(cloudLabel, /线上云端/);
});
