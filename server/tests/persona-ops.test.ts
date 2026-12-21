/**
 * P1-2 人设编辑后端单测（/api/tars/persona 的纯逻辑 + 编排）
 *
 * 覆盖任务书要求：
 *  - 保存自动留底到 prompt-history/（快照名合正则、旧内容原样进快照）；
 *  - 回滚恢复快照内容，且回滚前先备份当前版本；
 *  - 路径穿越 `../evil.md` 等一律拒绝，不进文件系统；
 *  - 忙碌会话被安全跳过（skippedBusy），压缩失败不影响人设已保存；
 *  - 32KB 上限与空正文拒绝；快照 30 份上限与同秒撞名。
 *
 * 全部用临时目录 + 注入时钟 / 假压缩器，不联网、不碰真实人设文件。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  PERSONA_CONTENT_MAX_BYTES,
  checkPersonaContent,
  compactIdleSessions,
  createPersonaOps,
  handlePersonaCore,
  handlePersonaRollback,
  isValidSnapshotName,
  orderSnapshots,
  resolveSnapshotPath,
  snapshotNameFor,
  utcSnapshotStamp,
  type CompactCallResult,
  type SessionSnapshot,
} from '../routes/persona-ops.ts';
import { issueBoundToken } from '../plugins/runtime.ts';

function fixture(): { dir: string; personaPath: string; historyDir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'persona-ops-'));
  const personaPath = join(dir, 'vivian-persona-core.md');
  const historyDir = join(dir, 'prompt-history');
  return {
    dir,
    personaPath,
    historyDir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const FIXED = new Date(Date.UTC(2026, 10, 29, 14, 5, 6)); // 20261129T140506Z

test('P1-2-A 保存人设：旧版自动留底成 UTC 快照，正文原子写回', async () => {
  const f = fixture();
  try {
    writeFileSync(f.personaPath, '旧人设正文\n', 'utf8');
    const ops = createPersonaOps({ personaPath: f.personaPath, historyDir: f.historyDir, now: () => FIXED });

    const saved = await ops.save('新人设正文\n');
    assert.equal(saved.ok, true);
    assert.equal(saved.saved, true);
    assert.equal(saved.snapshot, '20261129T140506Z.md');
    assert.equal(isValidSnapshotName(saved.snapshot), true);
    assert.equal(readFileSync(f.personaPath, 'utf8'), '新人设正文\n');
    assert.equal(readFileSync(join(f.historyDir, saved.snapshot!), 'utf8'), '旧人设正文\n');

    const read = await ops.read();
    assert.equal(read.ok, true);
    assert.equal(read.exists, true);
    assert.equal(read.content, '新人设正文\n');
    assert.equal(read.bytes, Buffer.byteLength('新人设正文\n', 'utf8'));
    assert.deepEqual(read.snapshots.map((s) => s.name), ['20261129T140506Z.md']);
  } finally {
    f.cleanup();
  }
});

test('P1-2-B 空正文与超 32KB 拒绝，且原文件一个字节不动', async () => {
  const f = fixture();
  try {
    writeFileSync(f.personaPath, '原件\n', 'utf8');
    const ops = createPersonaOps({ personaPath: f.personaPath, historyDir: f.historyDir, now: () => FIXED });

    const empty = await ops.save('   \n\t ');
    assert.equal(empty.ok, false);
    assert.equal(empty.error, 'invalid_content');

    // 汉字 3 字节：32768 上限按字节算，10923 个汉字即超。
    const tooLarge = await ops.save('汉'.repeat(Math.ceil(PERSONA_CONTENT_MAX_BYTES / 3) + 1));
    assert.equal(tooLarge.ok, false);
    assert.equal(tooLarge.error, 'content_too_large');
    assert.ok(tooLarge.bytes > PERSONA_CONTENT_MAX_BYTES);

    const justFit = await ops.save('a'.repeat(PERSONA_CONTENT_MAX_BYTES));
    assert.equal(justFit.ok, true);

    assert.equal(checkPersonaContent(123 as unknown).ok, false);
    assert.equal(readFileSync(f.personaPath, 'utf8'), 'a'.repeat(PERSONA_CONTENT_MAX_BYTES));
  } finally {
    f.cleanup();
  }
});

test('P1-2-C 回滚：恢复快照原文，且回滚前把当前版本再备份一份', async () => {
  const f = fixture();
  try {
    writeFileSync(f.personaPath, 'v1\n', 'utf8');
    let clock = new Date(Date.UTC(2026, 10, 29, 10, 0, 0));
    const ops = createPersonaOps({ personaPath: f.personaPath, historyDir: f.historyDir, now: () => clock });

    const first = await ops.save('v2\n');
    assert.equal(first.snapshot, '20261129T100000Z.md');

    clock = new Date(Date.UTC(2026, 10, 29, 10, 0, 30));
    const back = await ops.rollback('20261129T100000Z.md');
    assert.equal(back.ok, true);
    assert.equal(back.restoredFrom, '20261129T100000Z.md');
    assert.equal(readFileSync(f.personaPath, 'utf8'), 'v1\n');
    // 回滚前 v2 已另存快照，回滚可逆。
    assert.equal(back.snapshot, '20261129T100030Z.md');
    assert.equal(readFileSync(join(f.historyDir, '20261129T100030Z.md'), 'utf8'), 'v2\n');

    const missing = await ops.rollback('20260101T000000Z.md');
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'snapshot_not_found');
  } finally {
    f.cleanup();
  }
});

test('P1-2-D 回滚强校验：路径穿越 / 绝对路径 / 非标准名一律 invalid_snapshot', async () => {
  const f = fixture();
  try {
    writeFileSync(f.personaPath, 'base\n', 'utf8');
    const ops = createPersonaOps({ personaPath: f.personaPath, historyDir: f.historyDir, now: () => FIXED });
    const evil = [
      '../evil.md',
      '..\\evil.md',
      '20260101T000000Z/../../evil.md',
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      '20260101T000000Z.md.txt',
      '20260101t000000z.md',
      '',
      'snapshot.md',
    ];
    for (const name of evil) {
      const result = await ops.rollback(name);
      assert.equal(result.ok, false, `应拒绝 ${JSON.stringify(name)}`);
      assert.equal(result.error, 'invalid_snapshot', `错误码应为 invalid_snapshot：${JSON.stringify(name)}`);
    }
    assert.equal(isValidSnapshotName('20260101T000000Z.md'), true);
    assert.equal(isValidSnapshotName('20260101T000000Z-ab12.md'), true);
    assert.equal(resolveSnapshotPath(f.historyDir, '../evil.md'), null);
    assert.equal(resolveSnapshotPath(f.historyDir, '20260101T000000Z.md'), join(f.historyDir, '20260101T000000Z.md'));
    assert.equal(readFileSync(f.personaPath, 'utf8'), 'base\n');
  } finally {
    f.cleanup();
  }
});

test('P1-2-E 快照只留最近 30 份，同秒撞名追加 -<4 位后缀', async () => {
  const f = fixture();
  try {
    mkdirSync(f.historyDir, { recursive: true });
    for (let i = 1; i <= 35; i += 1) {
      const stamp = `202610${String(i).padStart(2, '0')}T000000Z.md`;
      writeFileSync(join(f.historyDir, stamp), `old-${i}\n`, 'utf8');
    }
    writeFileSync(f.personaPath, 'current\n', 'utf8');
    const ops = createPersonaOps({ personaPath: f.personaPath, historyDir: f.historyDir, now: () => FIXED });
    const saved = await ops.save('next\n');
    assert.equal(saved.ok, true);

    const names = (readdirSync(f.historyDir) as string[]).filter((n: string) => isValidSnapshotName(n));
    assert.equal(names.length, 30);
    // 最旧的被清掉，最新的（本次备份）仍在。
    assert.equal(names.includes('20261001T000000Z.md'), false);
    assert.equal(names.includes(saved.snapshot!), true);

    const taken = new Set(['20261129T140506Z.md']);
    const collided = snapshotNameFor(FIXED, taken);
    assert.match(collided, /^20261129T140506Z-[a-z0-9]{4}\.md$/);
    assert.equal(utcSnapshotStamp(FIXED), '20261129T140506Z');
    assert.deepEqual(orderSnapshots(['bad.md', '20260101T000000Z.md', '20260201T000000Z.md'], 1), ['20260201T000000Z.md']);
  } finally {
    f.cleanup();
  }
});

test('P1-2-F 保存并空闲压缩：忙碌会话进 skippedBusy，压缩失败不影响已保存', async () => {
  const f = fixture();
  try {
    writeFileSync(f.personaPath, 'v1\n', 'utf8');
    const sessions: SessionSnapshot[] = [
      { sessionId: 's-idle', status: 'idle' },
      { sessionId: 's-busy', status: 'streaming' },
      { sessionId: 's-ready', status: 'ready' },
      { sessionId: 's-dead', status: 'error' },
    ];
    const calls: string[] = [];
    const ops = createPersonaOps({
      personaPath: f.personaPath,
      historyDir: f.historyDir,
      now: () => FIXED,
      listSessions: async () => sessions,
      compactSession: async (id): Promise<CompactCallResult> => {
        calls.push(id);
        if (id === 's-ready') return { sessionId: id, ok: false, error: 'http_500' };
        return { sessionId: id, ok: true };
      },
    });

    const saved = await ops.save('v2\n', { applyAndCompact: true });
    assert.equal(saved.ok, true);
    assert.equal(saved.saved, true);
    assert.equal(saved.compact.attempted, true);
    assert.deepEqual(saved.compact.compacted, ['s-idle']);
    assert.deepEqual(saved.compact.failed.map((f2) => f2.sessionId), ['s-ready']);
    assert.deepEqual(saved.compact.skippedBusy.map((s) => s.sessionId), ['s-busy', 's-dead']);
    assert.deepEqual(calls, ['s-idle', 's-ready']);
    // 压缩有失败，人设仍落盘。
    assert.equal(readFileSync(f.personaPath, 'utf8'), 'v2\n');
  } finally {
    f.cleanup();
  }
});

test('P1-2-G 无 DSH 令牌时不假装压缩成功，人设照常落盘', async () => {
  const f = fixture();
  try {
    writeFileSync(f.personaPath, 'v1\n', 'utf8');
    const ops = createPersonaOps({
      personaPath: f.personaPath,
      historyDir: f.historyDir,
      now: () => FIXED,
      dshTarget: null,
    });
    const saved = await ops.save('v2\n', { applyAndCompact: true });
    assert.equal(saved.ok, true);
    assert.equal(readFileSync(f.personaPath, 'utf8'), 'v2\n');
    assert.equal(saved.compact.attempted, false);
    assert.equal(saved.compact.error, 'dsh_auth_required');
    assert.deepEqual(saved.compact.compacted, []);
    assert.deepEqual(saved.compact.skippedBusy, []);
  } finally {
    f.cleanup();
  }
});

test('P1-2-H 会话列表读取失败时压缩整体降级为错误，不抛异常', async () => {
  const summary = await compactIdleSessions({
    listSessions: async () => {
      throw new Error('http_401');
    },
    compactSession: async (id) => ({ sessionId: id, ok: true }),
  });
  assert.equal(summary.attempted, true);
  assert.equal(summary.error, 'http_401');
  assert.deepEqual(summary.compacted, []);
  assert.deepEqual(summary.failed, []);
});

test('P1-2-I HTTP 端到端：GET 免 token；无 token 写被拒；带 token 保存 + 回滚成功', async () => {
  const f = fixture();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/api/tars/persona/core') {
      void handlePersonaCore(req, res, deps);
      return;
    }
    if (url.pathname === '/api/tars/persona/rollback') {
      void handlePersonaRollback(req, res, deps);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"ok":false,"error":"not_found"}');
  });
  let port = 0;
  const deps = {
    personaPath: f.personaPath,
    historyDir: f.historyDir,
    now: () => FIXED,
    dshTarget: null,
  };
  try {
    writeFileSync(f.personaPath, '旧版\n', 'utf8');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    port = address.port;
    const base = `http://127.0.0.1:${port}`;

    const getRes = await fetch(`${base}/api/tars/persona/core`);
    assert.equal(getRes.status, 200);
    const got = (await getRes.json()) as { ok: boolean; content: string; snapshots: unknown[] };
    assert.equal(got.ok, true);
    assert.equal(got.content, '旧版\n');
    assert.deepEqual(got.snapshots, []);

    const denied = await fetch(`${base}/api/tars/persona/core`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '新版\n' }),
    });
    assert.equal(denied.status, 403);
    assert.equal(readFileSync(f.personaPath, 'utf8'), '旧版\n');

    const token = issueBoundToken('settings', 'settings').token;
    const saved = await fetch(`${base}/api/tars/persona/core`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tars-token': token },
      body: JSON.stringify({ content: '新版\n', applyAndCompact: true }),
    });
    assert.equal(saved.status, 200);
    const savedBody = (await saved.json()) as { ok: boolean; snapshot: string; compact: { attempted: boolean; error?: string } };
    assert.equal(savedBody.ok, true);
    assert.equal(savedBody.snapshot, '20261129T140506Z.md');
    assert.equal(savedBody.compact.attempted, false);
    assert.equal(savedBody.compact.error, 'dsh_auth_required');
    assert.equal(readFileSync(f.personaPath, 'utf8'), '新版\n');

    const badName = await fetch(`${base}/api/tars/persona/rollback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tars-token': issueBoundToken('settings', 'settings').token },
      body: JSON.stringify({ snapshotName: '../evil.md' }),
    });
    assert.equal(badName.status, 400);

    const rollback = await fetch(`${base}/api/tars/persona/rollback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tars-token': issueBoundToken('settings', 'settings').token },
      body: JSON.stringify({ snapshotName: '20261129T140506Z.md' }),
    });
    assert.equal(rollback.status, 200);
    assert.equal(readFileSync(f.personaPath, 'utf8'), '旧版\n');

    const method = await fetch(`${base}/api/tars/persona/rollback`, { method: 'GET' });
    assert.equal(method.status, 405);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    f.cleanup();
  }
});
