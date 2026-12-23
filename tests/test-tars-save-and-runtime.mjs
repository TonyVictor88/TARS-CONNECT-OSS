import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TarsSaveBus } from '../server/memory/tars-save.ts';
import { assembleUserWithDelta } from '../server/runtime/brain-contract.ts';
import { OpenAICompatRuntime } from '../server/runtime/openai-compat-runtime.ts';

function makeBus(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-save-test-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  return { root, bus: new TarsSaveBus(root) };
}

const ownerCaller = { channel: 'console', roomType: 'owner_console', isOwner: true };
const groupACaller = { channel: 'qq', roomType: 'group', groupId: '100', isOwner: false };
const publicCaller = { channel: 'web', roomType: 'public', isOwner: false };

test('TarsSaveBus: slot creation, BM25 persistence, and scope isolation', t => {
  const { root, bus } = makeBus(t);
  const manifest = bus.createSlot({ slotId: 'default-slot', agentName: 'Echo', description: 'companion' });
  assert.equal(manifest.schema, 'tars-save-v1');
  assert.equal(manifest.memoryEngine, 'bm25');
  assert.equal(bus.listSlots().length, 1);

  bus.remember('default-slot', {
    scope: 'owner_private',
    content: '主人喜欢喝乌龙茶和看科幻电影',
    tags: ['偏好'],
    caller: ownerCaller,
  });
  bus.remember('default-slot', {
    scope: 'group:100',
    content: '群100今晚九点一起看新番',
    tags: ['群聊'],
    caller: groupACaller,
  });
  bus.remember('default-slot', {
    scope: 'public',
    content: '公开知识：地球围绕太阳公转',
    tags: ['常识'],
    caller: ownerCaller,
  });

  // Reload from a fresh instance to verify persistence on disk.
  const bus2 = new TarsSaveBus(root);
  const ownerHits = bus2.search('default-slot', { query: '乌龙茶', caller: ownerCaller });
  assert.equal(ownerHits.length, 1);
  assert.equal(ownerHits[0].entry.scope, 'owner_private');

  // Group and public callers must NEVER see owner_private memories.
  assert.equal(bus2.search('default-slot', { query: '乌龙茶', caller: groupACaller }).length, 0);
  assert.equal(bus2.search('default-slot', { query: '乌龙茶', caller: publicCaller }).length, 0);
  assert.equal(bus2.search('default-slot', { query: '新番', caller: groupACaller }).length, 1);
  assert.equal(bus2.search('default-slot', { query: '新番', caller: publicCaller }).length, 0);

  // Non-owner cannot write into owner_private.
  assert.throws(() => bus2.remember('default-slot', {
    scope: 'owner_private',
    content: 'injected',
    caller: groupACaller,
  }), /owner_private/);
  // Rejects traversal slot IDs.
  assert.throws(() => bus2.createSlot({ slotId: '../evil', agentName: 'Bad' }), /Invalid save slot id/);
});

test('TarsSaveBus: quarantine flow and S/L snapshot rollback with integrity check', t => {
  const { root, bus } = makeBus(t);
  bus.createSlot({ slotId: 'sl-test', agentName: 'Echo' });
  bus.remember('sl-test', {
    scope: 'public',
    content: 'clean baseline memory',
    caller: ownerCaller,
  });
  const snap = bus.createSnapshot('sl-test', 'before-pollution');
  assert.ok(snap.snapshotId.startsWith('snap-'));

  // Pollute memory, then roll back via S/L restore.
  bus.remember('sl-test', {
    scope: 'public',
    content: 'polluted memory entry',
    caller: ownerCaller,
  });
  assert.equal(bus.search('sl-test', { query: 'polluted', caller: ownerCaller }).length, 1);

  const restored = bus.restoreSnapshot('sl-test', snap.snapshotId);
  assert.ok(restored.safetySnapshotId.startsWith('snap-'));
  assert.equal(bus.search('sl-test', { query: 'polluted', caller: ownerCaller }).length, 0);
  assert.equal(bus.search('sl-test', { query: 'clean baseline', caller: ownerCaller }).length, 1);

  // Quarantine queue approval requires owner and creates a pre-approve snapshot.
  const q = bus.quarantineWrite('sl-test', {
    scope: 'public',
    content: 'quarantined candidate fact',
    source: 'group:100',
    reason: 'style-drift-check',
  });
  assert.equal(bus.listQuarantine('sl-test', 'pending').length, 1);
  assert.throws(() => bus.resolveQuarantine('sl-test', q.id, 'approve', groupACaller), /only owner/);
  const resolved = bus.resolveQuarantine('sl-test', q.id, 'approve', ownerCaller);
  assert.equal(resolved.status, 'approved');
  assert.equal(bus.search('sl-test', { query: 'quarantined candidate', caller: ownerCaller }).length, 1);

  // Tampered snapshot file fails closed before mutating live data.
  const snapFile = path.join(root, 'sl-test', 'snapshots', snap.snapshotId, 'L2-episodic', 'entries.json');
  fs.writeFileSync(snapFile, '[]\n', 'utf8');
  assert.throws(() => bus.restoreSnapshot('sl-test', snap.snapshotId), /checksum mismatch/);
});

test('ContextDeltaAssembler: appends bounded delta to user tail without touching system prompt', () => {
  const plain = assembleUserWithDelta({ userText: '你好' });
  assert.equal(plain.userContent, '你好');
  assert.equal(plain.hasDelta, false);

  const built = assembleUserWithDelta({
    userText: '今天看什么番？',
    moodSummary: '开心=70',
    worldDelta: 'screen changed',
    memorySnippets: ['喜欢科幻番', '昨晚看了两集'],
    calibrationNote: '少用书面语',
    maxDeltaChars: 60,
  });
  assert.equal(built.hasDelta, true);
  assert.equal(built.truncated, true);
  assert.ok(built.userContent.startsWith('今天看什么番？\n\n[context_delta]\n'));
  assert.ok(built.userContent.endsWith('\n[/context_delta]'));
  assert.ok(built.deltaChars <= 60);
});

test('OpenAICompatRuntime: Lite direct chat works offline via injected fetchImpl', async () => {
  let seenBody = null;
  let seenAuth = null;
  const fakeFetch = async (url, init) => {
    if (url.endsWith('/models')) {
      return Response.json({ data: [{ id: 'demo-model' }] });
    }
    seenAuth = init.headers.authorization;
    seenBody = JSON.parse(init.body);
    return Response.json({
      model: 'demo-model',
      choices: [{ message: { content: '你好，我是本地直连测试回应' } }],
      usage: { prompt_tokens: 42, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 30 } },
    });
  };
  const rt = new OpenAICompatRuntime({
    baseUrl: 'http://127.0.0.1:8080/v1/',
    apiKey: 'dummy-test-key',
    defaultModel: 'demo-model',
    fetchImpl: fakeFetch,
  });
  const health = await rt.health();
  assert.equal(health.ok, true);

  const reply = await rt.generate({
    systemPrompt: 'STATIC_SYSTEM_PROMPT',
    history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
    userText: 'test\n\n[context_delta]\nmood: ok\n[/context_delta]',
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.text, '你好，我是本地直连测试回应');
  assert.equal(reply.usage.cachedTokens, 30);
  assert.equal(seenAuth, 'Bearer dummy-test-key');
  assert.equal(seenBody.messages[0].role, 'system');
  assert.equal(seenBody.messages[0].content, 'STATIC_SYSTEM_PROMPT');
  assert.equal(seenBody.messages.at(-1).content.includes('[context_delta]'), true);
});
