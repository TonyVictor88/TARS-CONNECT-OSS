import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { verifyVendorAssets } from '../../scripts/vendor-meow-memory.mjs';
import { assertCanWriteScope, type CallerContext } from '../memory/scope-guard.ts';
import { SelfHostedEmbedClient } from '../memory/embed-client.ts';
import { VectorMemoryStore } from '../memory/vector-store.ts';

const OWNER_CTX: CallerContext = { channel: 'console', roomType: 'owner_console', isOwner: true };
const GROUP_A_CTX: CallerContext = { channel: 'qq', roomType: 'group', groupId: '200001', isOwner: false };

test('W115-B enforces 3-scope read/write isolation and BM25 fallback', async () => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'w115-empty-ort-'));
  try {
    const embed = new SelfHostedEmbedClient({ modelDir: join(emptyDir, 'm'), ortRoot: join(emptyDir, 'o') });
    assert.equal(embed.getHealth().mode, 'bm25_fallback');
    assert.equal(await embed.embedOne('hello'), null);

    const store = new VectorMemoryStore(embed);
    await store.upsert({ id: 'm-priv', scope: 'owner_private', content: '密码约定 秘钥计划', caller: OWNER_CTX });
    await store.upsert({ id: 'm-ga', scope: 'group:200001', content: '周末聚餐 秘钥计划', caller: OWNER_CTX });
    await store.upsert({ id: 'm-gb', scope: 'group:200002', content: '别群秘密 秘钥计划', caller: OWNER_CTX });
    await store.upsert({ id: 'm-pub', scope: 'public', content: '公开通知 秘钥计划', caller: OWNER_CTX });

    const groupRes = await store.query({ query: '秘钥计划', caller: GROUP_A_CTX });
    assert.deepEqual(groupRes.hits.map((h) => h.scope).sort(), ['group:200001', 'public']);

    const ownerRes = await store.query({ query: '秘钥计划', caller: OWNER_CTX });
    assert.equal(ownerRes.hits.some((h) => h.scope === 'owner_private'), true);

    assert.throws(() => assertCanWriteScope('owner_private', GROUP_A_CTX), /Forbidden/);
    assert.throws(() => assertCanWriteScope('group:200002', GROUP_A_CTX), /Forbidden/);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('W115-B ranks hybrid vector similarity above low-cosine matches and verifies vendor assets', async () => {
  const vecA = new Float32Array([1, 0, 0, 0]);
  const vecB = new Float32Array([0, 1, 0, 0]);
  const mockEmbed = {
    embedOne: async () => vecA,
    getHealth: () => ({ ready: true, mode: 'onnx_bge' as const, dim: 4, modelDir: '', ortRoot: '', lastUsedAt: null }),
  };
  const store = new VectorMemoryStore(mockEmbed);
  await store.upsert({ id: 'low', scope: 'public', content: '测试关键词', caller: OWNER_CTX, embedding: vecB });
  await store.upsert({ id: 'high', scope: 'public', content: '测试关键词', caller: OWNER_CTX, embedding: vecA });
  const res = await store.query({ query: '测试关键词', caller: OWNER_CTX, vecWeight: 0.5 });
  assert.equal(res.hits[0]?.id, 'high');

  const dir = mkdtempSync(join(tmpdir(), 'w115-vendor-'));
  try {
    assert.equal(verifyVendorAssets(dir).ok, false);
    mkdirSync(join(dir, 'models', 'bge-small-zh-v1.5'), { recursive: true });
    mkdirSync(join(dir, 'node_modules', 'onnxruntime-node'), { recursive: true });
    mkdirSync(join(dir, 'node_modules', 'onnxruntime-common'), { recursive: true });
    for (const f of ['model.onnx', 'model.onnx_data', 'tokenizer.json']) {
      writeFileSync(join(dir, 'models', 'bge-small-zh-v1.5', f), 'ok');
    }
    assert.equal(verifyVendorAssets(dir).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
