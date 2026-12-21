// TARS-CONNECT/server/test-tarsctl-ui-and-patch.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTarsPatchCommand } from './cli-patch.ts';
import { runTarsUiCommand } from './cli-ui.ts';

function mockWsFactory() {
  return () => {
    const listeners = new Map();
    const emit = (ev, data) => {
      for (const fn of listeners.get(ev) || []) fn(data);
    };
    const ws = {
      addEventListener(ev, fn) {
        const list = listeners.get(ev) || [];
        list.push(fn);
        listeners.set(ev, list);
      },
      send(raw) {
        const msg = JSON.parse(raw);
        const result = msg.method === 'Page.captureScreenshot'
          ? { data: Buffer.from('png-ok').toString('base64') }
          : {};
        queueMicrotask(() => emit('message', { data: JSON.stringify({ id: msg.id, result }) }));
      },
      close() {},
    };
    queueMicrotask(() => emit('open', {}));
    return ws;
  };
}

test('W234-E TARS: runTarsPatchCommand enforces card/writes/unique-match and rolls back on syntax failure', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-patch-'));
  const target = path.join(repo, 'plugins', 'low-power', 'ui.js');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'const a = 1;\nconst b = 1;\n', 'utf8');

  const writeSpec = (obj) => {
    const p = path.join(repo, `spec-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    fs.writeFileSync(p, JSON.stringify(obj), 'utf8');
    return p;
  };

  try {
    // 1) 无 card 拒写
    const s1 = writeSpec({ writes: ['plugins/low-power/ui.js'], edits: [{ file: 'plugins/low-power/ui.js', search: 'const a = 1;', replace: 'const a = 2;' }] });
    const rNoCard = await runTarsPatchCommand('apply', ['--file', s1], { repoRoot: repo });
    assert.equal(rNoCard.exitCode, 2);

    // 2) 越界拒写
    const s2 = writeSpec({ writes: ['plugins/other/ui.js'], edits: [{ file: 'plugins/low-power/ui.js', search: 'const a = 1;', replace: 'const a = 2;' }] });
    const rOutside = await runTarsPatchCommand('apply', ['--card', 'W234-E', '--file', s2], { repoRoot: repo });
    assert.equal(rOutside.exitCode, 2);
    assert.deepEqual(rOutside.errors, ['outside_writes_whitelist']);

    // 3) 非唯一匹配拒写
    const s3 = writeSpec({ writes: ['plugins/low-power/ui.js'], edits: [{ file: 'plugins/low-power/ui.js', search: '= 1;', replace: '= 2;' }] });
    const rDup = await runTarsPatchCommand('apply', ['--card', 'W234-E', '--file', s3], { repoRoot: repo });
    assert.equal(rDup.exitCode, 2);
    assert.deepEqual(rDup.errors, ['search_not_unique']);

    // 4) 语法校验失败自动回滚
    const s4 = writeSpec({ writes: ['plugins/low-power/ui.js'], edits: [{ file: 'plugins/low-power/ui.js', search: 'const a = 1;', replace: 'const a = (;' }] });
    const rRollback = await runTarsPatchCommand('apply', ['--card', 'W234-E', '--file', s4], { repoRoot: repo });
    assert.equal(rRollback.ok, false);
    assert.equal(rRollback.exitCode, 2);
    assert.equal(rRollback.data.rolledBack, true);
    assert.equal(fs.readFileSync(target, 'utf8'), 'const a = 1;\nconst b = 1;\n');

    // 5) 合法补丁成功落盘
    const rOk = await runTarsPatchCommand('apply', ['--card', 'W234-E', '--file', s1], { repoRoot: repo });
    assert.equal(rOk.ok, true);
    assert.equal(fs.readFileSync(target, 'utf8'), 'const a = 2;\nconst b = 1;\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('W234-E TARS: runTarsUiCommand denies eval/non-frontend patch and supports mock CDP inspect + verify', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-ui-'));
  const outDir = path.join(repo, '_agent-tmp');
  const gateTest = path.join(repo, 'server', 'test-w214-plugins-hygiene.mjs');
  fs.mkdirSync(path.dirname(gateTest), { recursive: true });
  fs.writeFileSync(gateTest, '// stub\n', 'utf8');

  const badSpec = path.join(repo, 'bad.json');
  fs.writeFileSync(badSpec, JSON.stringify({ writes: ['server/index.ts'], edits: [{ file: 'server/index.ts', search: 'a', replace: 'b' }] }), 'utf8');

  const mockFetch = async (url) => {
    if (String(url).includes('/json/list')) {
      return { ok: true, status: 200, json: async () => [{ url: 'http://127.0.0.1:3210/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/page/1' }] };
    }
    return { ok: true, status: 200 };
  };

  try {
    const rEval = await runTarsUiCommand('eval', [], { repoRoot: repo });
    assert.equal(rEval.exitCode, 2);

    const rBadDir = await runTarsUiCommand('patch', ['--card', 'W234-E', '--file', badSpec], { repoRoot: repo });
    assert.equal(rBadDir.exitCode, 2);
    assert.deepEqual(rBadDir.errors, ['outside_frontend_dirs']);

    const rInspect = await runTarsUiCommand('inspect', ['--url', 'http://127.0.0.1:3210/', '--out-dir', outDir], {
      repoRoot: repo,
      fetchImpl: mockFetch,
      wsFactory: mockWsFactory(),
    });
    assert.equal(rInspect.ok, true);
    assert.equal(fs.existsSync(rInspect.data.screenshotPath), true);

    const rVerify = await runTarsUiCommand('verify', [], {
      repoRoot: repo,
      execFileImpl: (_cmd, _args, _opts, cb) => cb(null, 'ok 1', ''),
    });
    assert.equal(rVerify.ok, true);
    assert.equal(rVerify.data.passed, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
