import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  handleLmcFailureFallback,
  probeLmcGateway,
  reconcileBrainRouteOnProbe,
  readBrainRouteState,
  switchBrainRoute,
} from './data/local/brain-route.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w248-br-'));
test.after(() => fs.promises.rm(root, { recursive: true, force: true }));

function makeTempDeps(fetchImpl) {
  const dir = fs.mkdtempSync(path.join(root, 'route-'));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      socialV2: {
        lowPower: {
          mode: 'vrr',
          profile: 'standalone',
          localModel: 'standalone:8085',
          baseURL: 'http://127.0.0.1:8085/v1',
          model: 'auto',
        },
      },
    }),
  );
  return {
    stateFilePath: path.join(dir, 'brain-route.json'),
    configFilePath: cfgPath,
    fetchImpl,
  };
}

test('W248-C: 冷启动恒为 CLOUD_PRIMARY，LMC 离线拒切', async () => {
  const deps = makeTempDeps(async () => {
    throw new Error('ECONNREFUSED');
  });
  const init = readBrainRouteState(deps);
  assert.equal(init.state, 'CLOUD_PRIMARY');
  assert.equal(init.effective, 'cloud');

  const res = await switchBrainRoute('local_lmc', deps);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'lmc_unavailable');
  assert.equal(readBrainRouteState(deps).state, 'CLOUD_PRIMARY');
});

test('W248-C: 手动切本地 512k 识别与断线锁存回云 (CLOUD_FALLBACK_LATCHED)', async () => {
  let lmcAlive = true;
  const posted = [];
  const deps = makeTempDeps(async (url, init) => {
    const u = String(url);
    if (u.includes(':8080/v1/models')) {
      if (!lmcAlive) throw new Error('ECONNREFUSED');
      return new Response(
        JSON.stringify({ data: [{ id: 'LMC CHAT', max_model_len: 524288 }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    posted.push({ url: u, body: JSON.parse(String(init?.body || '{}')) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  const probe = await probeLmcGateway(deps);
  assert.equal(probe.online, true);
  assert.equal(probe.tier, '512k');

  const sw = await switchBrainRoute('local_lmc', deps);
  assert.equal(sw.ok, true);
  assert.equal(sw.record.state, 'LOCAL_LMC_ACTIVE');
  assert.equal(sw.record.tier, '512k');
  assert.equal(sw.record.savedLowPower?.localModel, 'standalone:8085');
  const rotateReq = posted.find((p) => p.url.includes('/api/vivian/rotate-rooms'));
  assert.ok(rotateReq, '应先触发云端自适应压缩轮转');
  assert.equal(rotateReq.body.force, false);
  assert.equal(rotateReq.body.tokenThreshold, 262144);
  const bridgeReq = posted.find((p) => p.url.includes(':3100/api/socialV2/brain-route'));
  assert.equal(bridgeReq?.body.tokenThreshold, 262144);

  // 模拟 :8080 断连触发锁存回云
  lmcAlive = false;
  const fb = await handleLmcFailureFallback('lmc_conn_refused', deps);
  assert.equal(fb.latched, true);
  assert.equal(fb.record.state, 'CLOUD_FALLBACK_LATCHED');
  assert.equal(fb.record.effective, 'cloud');
  assert.equal(fb.record.savedLowPower?.localModel, 'standalone:8085');

  // 即使 :8080 恢复，状态仍锁存在云端，不自动切回本地
  lmcAlive = true;
  assert.equal(readBrainRouteState(deps).state, 'CLOUD_FALLBACK_LATCHED');
  assert.ok(posted.some((p) => p.url.includes(':3100/api/socialV2/brain-route') && p.body.effective === 'cloud'));
});

test('W248-D: reconcileBrainRouteOnProbe 在探活离线时自动熔断回云，在线时保持本地', async () => {
  const deps = makeTempDeps(async (url) => {
    if (String(url).includes(':8080/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'LMC CHAT', max_model_len: 737280 }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  await switchBrainRoute('local_lmc', deps);
  const keep = await reconcileBrainRouteOnProbe(
    { online: true, hasLmcChat: true, models: ['LMC CHAT'], tier: '256k', maxModelLen: 737280, error: null },
    deps,
  );
  assert.equal(keep.latched, false);
  assert.equal(keep.record.state, 'LOCAL_LMC_ACTIVE');

  const tripped = await reconcileBrainRouteOnProbe(
    { online: false, hasLmcChat: false, models: [], tier: '256k', maxModelLen: null, error: 'conn_refused' },
    deps,
  );
  assert.equal(tripped.latched, true);
  assert.equal(tripped.record.state, 'CLOUD_FALLBACK_LATCHED');
  assert.equal(tripped.record.effective, 'cloud');
  assert.equal(tripped.record.lastReason, 'lmc_gateway_offline');
});

test('W248-E2: 4-combo (cloud / cloud_merged / local_lmc / local_split) + cloudModel + fast probe', async () => {
  const posted = [];
  const deps = makeTempDeps(async (url, init) => {
    const u = String(url);
    if (u.includes(':8080/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'LMC CHAT', max_model_len: 262144 }] }), { status: 200 });
    }
    if (init?.body) posted.push({ url: u, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  const cfg = JSON.parse(fs.readFileSync(deps.configFilePath, 'utf8'));
  cfg.dsh = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' };
  fs.writeFileSync(deps.configFilePath, JSON.stringify(cfg));

  const cm = await switchBrainRoute('cloud_merged', deps);
  assert.equal(cm.ok, true);
  assert.equal(cm.record.effective, 'cloud_merged');
  assert.equal(cm.record.splitCerebellum, false);
  const vivianCm = posted.findLast((p) => p.url.includes(':3220/api/vivian/brain-route'));
  assert.equal(vivianCm?.body.splitCerebellum, false);
  assert.equal(vivianCm?.body.cloudModel?.model, 'deepseek-flash');

  const lm = await switchBrainRoute('local_lmc', deps);
  assert.equal(lm.ok, true);
  assert.equal(lm.record.state, 'LOCAL_LMC_ACTIVE');
  assert.equal(lm.record.splitCerebellum, false);

  const cs = await switchBrainRoute('cloud', deps);
  assert.equal(cs.ok, true);
  assert.equal(cs.record.state, 'CLOUD_PRIMARY');
  assert.equal(cs.record.splitCerebellum, true);
  const vivianCs = posted.findLast((p) => p.url.includes(':3220/api/vivian/brain-route'));
  assert.equal(vivianCs?.body.effective, 'cloud');
  assert.equal(vivianCs?.body.splitCerebellum, true);
  assert.equal(vivianCs?.body.cloudModel?.provider, 'deepseek-official');

  let calls = 0;
  const offlineDeps = makeTempDeps(async () => {
    calls += 1;
    throw new Error('ECONNREFUSED');
  });
  const fastProbe = await probeLmcGateway(offlineDeps, { fast: true });
  assert.equal(fastProbe.online, false);
  assert.equal(calls, 1);
});

test('W248-E: probeLmcGateway 动态识别 max_model_len (320k / 720k) 而非硬编码 512k', async () => {
  for (const [len, expectedTier] of [
    [327680, '320k'],
    [524288, '512k'],
    [737280, '720k'],
  ]) {
    const deps = makeTempDeps(async () => new Response(
      JSON.stringify({ data: [{ id: 'LMC CHAT', max_model_len: len, lmc_tier: 'vllm' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    const probe = await probeLmcGateway(deps);
    assert.equal(probe.online, true);
    assert.equal(probe.maxModelLen, len);
    assert.equal(probe.tier, expectedTier);
  }
});

test('W253-F: 从本地切回云端时自动触发 rotate-rooms 避免无 thought_signature 触发 Gemini 400', async () => {
  const posted = [];
  const deps = makeTempDeps(async (url, init) => {
    if (String(url).includes(':8080/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'LMC CHAT', max_model_len: 368640 }] }), { status: 200 });
    }
    if (init?.body) {
      posted.push({ url: String(url), body: JSON.parse(String(init.body)) });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  await switchBrainRoute('local_lmc', deps);
  posted.length = 0;
  const sw = await switchBrainRoute('cloud', deps);
  assert.equal(sw.ok, true);
  assert.equal(sw.record.state, 'CLOUD_PRIMARY');
  const rot = posted.find((p) => p.url.includes('/api/vivian/rotate-rooms'));
  assert.ok(rot, '本地切回云端应先轮转活跃会话');
  assert.equal(rot.body.includeMaster, true);
  assert.equal(rot.body.tokenThreshold, 100);
  assert.equal(rot.body.reason, 'pre_cloud_switch_local_tool_guard');
});
