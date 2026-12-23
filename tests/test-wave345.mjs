import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { loadRegistry, checkEntryCompatibility, queryRegistry, verifyArtifactSha256 } from '../server/plugins/registry.ts';
import { encodeWordPiece, SelfHostedEmbedClient } from '../server/memory/embed-client.ts';
import { WorldStateBlackboard } from '../server/runtime/world-blackboard.ts';
import { parseNdjsonLines, runSandboxedCli } from '../server/runtime/cli-subprocess-runner.ts';
import { GeminiCliRuntime } from '../server/runtime/gemini-cli-runtime.ts';
import { createMcpMemoryDispatcher } from '../server/runtime/mcp-memory-server.ts';
import { TarsSaveBus } from '../server/memory/tars-save.ts';
import { probeOnboardingEnv } from '../server/routes/onboarding-api.ts';

test('Wave 3: registry index loads, filters by category/query, checks compat and SHA-256', () => {
  const reg = loadRegistry();
  assert.equal(reg.schema, 'tars-registry-v1');
  assert.equal(reg.categories.length, 5);
  assert.ok(reg.plugins.length >= 10);

  const cognition = queryRegistry(reg, { category: 'cognition' });
  assert.ok(cognition.some(p => p.id === 'archive'));
  assert.ok(cognition.some(p => p.id === 'safety-supervisor'));
  assert.ok(cognition.some(p => p.id === 'marketplace'));
  assert.ok(cognition.some(p => p.id === 'contract'));

  const tts = reg.plugins.find(p => p.id === 'tts');
  assert.equal(checkEntryCompatibility(tts, { platform: 'win32', nodeMajor: 24, gpuVramMb: 2048 }).compatible, false);
  assert.equal(checkEntryCompatibility(tts, { platform: 'win32', nodeMajor: 24, gpuVramMb: 8192 }).compatible, true);

  assert.equal(verifyArtifactSha256(Buffer.from('hello'), '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'), true);
  assert.equal(verifyArtifactSha256(Buffer.from('hello'), 'bad'), false);
});

test('Wave 3: WordPiece tokenizer encodes CJK/ASCII and embed client degrades gracefully', async () => {
  const tok = {
    vocab: { '[UNK]': 0, '[CLS]': 101, '[SEP]': 102, '[PAD]': 0, '你': 1, '好': 2, 'hi': 3 },
    unkId: 0,
    clsId: 101,
    sepId: 102,
    padId: 0,
    maxChars: 100,
  };
  const enc = encodeWordPiece('你好 hi', tok);
  assert.deepEqual(Array.from(enc.inputIds), [101n, 1n, 2n, 3n, 102n]);

  const client = new SelfHostedEmbedClient({ modelDir: path.join(os.tmpdir(), 'missing-bge'), ortRoot: path.join(os.tmpdir(), 'missing-ort') });
  assert.equal(client.getHealth().mode, 'bm25_fallback');
  assert.equal(await client.embedOne('hello'), null);
});

test('Wave 4: WorldStateBlackboard enforces salience gate, cooldown, and adaptive cadence', () => {
  let now = 100_000;
  const bb = new WorldStateBlackboard({ minSalienceToWake: 0.6, wakeCooldownMs: 10_000, now: () => now });
  assert.equal(bb.recommendedCadenceMs(), 60_000);
  bb.pushEvent({ source: 'screen', summary: 'tiny flicker', salience: 0.2 });
  assert.equal(bb.shouldWake(), false);
  assert.equal(bb.recommendedCadenceMs(), 5_000);

  bb.pushEvent({ source: 'chat', summary: 'owner asked a question', salience: 0.9 });
  assert.equal(bb.shouldWake(), true);
  const delta = bb.consumeDelta();
  assert.ok(delta.includes('owner asked a question'));
  assert.equal(bb.shouldWake(), false);

  bb.pushEvent({ source: 'chat', summary: 'second ping within cooldown', salience: 0.9 });
  now += 5_000;
  assert.equal(bb.shouldWake(), false);
  now += 6_000;
  assert.equal(bb.shouldWake(), true);
});

test('Wave 4: sandboxed CLI runner, NDJSON parser, and GeminiCliRuntime', async () => {
  const parsed = parseNdjsonLines('noise\n{"type":"text","msg":"hi"}\n{"bad');
  assert.deepEqual(parsed, [{ type: 'text', msg: 'hi' }]);

  const fakeSpawn = (_cmd, _args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.write('sandboxed-reply\n');
      child.stdout.end();
      child.emit('close', 0);
    });
    return child;
  };
  const runRes = await runSandboxedCli({ command: 'fake-cli', args: ['--sandbox'], spawnImpl: fakeSpawn });
  assert.equal(runRes.ok, true);
  assert.equal(runRes.stdout, 'sandboxed-reply');

  let seenArgs = [];
  const rt = new GeminiCliRuntime({
    runner: async (req) => {
      seenArgs = req.args;
      return { ok: true, exitCode: 0, stdout: 'gemini-ok', stderr: '', timedOut: false };
    },
  });
  const reply = await rt.generate({ systemPrompt: 'SYS', history: [], userText: 'hello' });
  assert.equal(reply.ok, true);
  assert.equal(reply.text, 'gemini-ok');
  assert.ok(seenArgs.includes('--sandbox'));
});

test('Wave 4: MCP memory dispatcher enforces scope isolation on group callers', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-mcp-save-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const bus = new TarsSaveBus(root);
  bus.createSlot({ slotId: 's1', agentName: 'Echo' });
  bus.remember('s1', { scope: 'owner_private', content: '私密密钥说明', caller: { channel: 'console', roomType: 'owner_console', isOwner: true } });

  const groupDispatch = createMcpMemoryDispatcher({
    bus,
    slotId: 's1',
    caller: { channel: 'qq', roomType: 'group', groupId: '999', isOwner: false },
  });
  const list = await groupDispatch({ id: 1, method: 'tools/list' });
  assert.equal(list.result.tools.length, 3);

  const searchRes = await groupDispatch({ id: 2, method: 'tools/call', params: { name: 'memory_search', arguments: { query: '私密' } } });
  const hits = JSON.parse(searchRes.result.content[0].text);
  assert.equal(hits.length, 0);

  const forbidden = await groupDispatch({
    id: 3,
    method: 'tools/call',
    params: { name: 'memory_remember', arguments: { scope: 'owner_private', content: 'attack' } },
  });
  assert.equal(forbidden.result.isError, true);
});

test('Wave 5: onboarding probe returns structured environment report', () => {
  const report = probeOnboardingEnv();
  assert.equal(report.ok, true);
  assert.ok(['local-api', 'external-cli', 'lite-cloud-api'].includes(report.recommendedFlavor));
  assert.equal(typeof report.clis.gemini, 'boolean');
});
