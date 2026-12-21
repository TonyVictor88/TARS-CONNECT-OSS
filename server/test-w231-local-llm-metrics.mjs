import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parsePrometheusMetrics,
  probeStandaloneRuntimeMetrics,
  sampleProcessGpuMemoryMiB,
} from './data/local/standalone-llm.ts';
import {
  buildOfflineLowPowerSnapshot,
  resolveActiveLowPowerProfile,
} from './data/local/low-power.ts';
import { enrichLowPowerResponse } from '../plugins/low-power/index.ts';

function startStubServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

describe('W231-A: parsePrometheusMetrics', () => {
  it('兼容 llamacpp: 与 llamacpp_ 两种前缀及标签解析', () => {
    const colonSample = [
      '# HELP llamacpp:prompt_tokens_total total prompt tokens',
      'llamacpp:prompt_tokens_total 12450',
      'llamacpp:tokens_predicted_total 3210',
      'llamacpp:prompt_tokens_seconds 412.5',
      'llamacpp:predicted_tokens_seconds 68.4',
      'llamacpp:kv_cache_usage_ratio 0.375',
      'llamacpp:kv_cache_tokens 3072',
      'llamacpp:requests_processing{slot="0"} 1',
      'llamacpp:requests_deferred 0',
    ].join('\n');

    const p1 = parsePrometheusMetrics(colonSample);
    assert.equal(p1.promptTokensTotal, 12450);
    assert.equal(p1.tokensPredictedTotal, 3210);
    assert.equal(p1.promptTokensSeconds, 412.5);
    assert.equal(p1.predictedTokensSeconds, 68.4);
    assert.equal(p1.kvCacheUsageRatio, 0.375);
    assert.equal(p1.kvCacheTokens, 3072);
    assert.equal(p1.requestsProcessing, 1);
    assert.equal(p1.requestsDeferred, 0);

    const underscoreSample = [
      'llamacpp_prompt_tokens_total 900',
      'llamacpp_tokens_predicted_total 120',
      'llamacpp_kv_cache_usage_ratio 0.12',
    ].join('\n');

    const p2 = parsePrometheusMetrics(underscoreSample);
    assert.equal(p2.promptTokensTotal, 900);
    assert.equal(p2.tokensPredictedTotal, 120);
    assert.equal(p2.kvCacheUsageRatio, 0.12);
  });
});

describe('W231-A: probeStandaloneRuntimeMetrics & sampleProcessGpuMemoryMiB', () => {
  it('并发抓取 /metrics + /slots + /props 并返回完整运行态指标与显存', async () => {
    const { server, port } = await startStubServer((req, res) => {
      if (req.url === '/metrics') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end([
          'llamacpp:prompt_tokens_total 8888',
          'llamacpp:tokens_predicted_total 1024',
          'llamacpp:prompt_tokens_seconds 300.2',
          'llamacpp:predicted_tokens_seconds 55.8',
          'llamacpp:kv_cache_usage_ratio 0.25',
          'llamacpp:kv_cache_tokens 2048',
        ].join('\n'));
        return;
      }
      if (req.url === '/slots') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([
          { id: 0, is_processing: true, n_past: 2048, n_ctx: 8192, n_cache: 1500, n_prompt: 500 },
        ]));
        return;
      }
      if (req.url === '/props') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ default_generation_settings: { n_ctx: 8192 }, total_slots: 1 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const m = await probeStandaloneRuntimeMetrics(port, 4321, {
        bypassCache: true,
        sampleVram: async () => 5120,
      });
      assert.equal(m.ok, true);
      assert.equal(m.ctxUsed, 2048);
      assert.equal(m.ctxMax, 8192);
      assert.equal(m.slotsBusy, 1);
      assert.equal(m.slotsTotal, 1);
      assert.equal(m.kvPrefixHitRatio, 0.75);
      assert.equal(m.promptTokPerSec, 300.2);
      assert.equal(m.genTokPerSec, 55.8);
      assert.equal(m.vramMiB, 5120);
      assert.equal(m.error, null);
    } finally {
      server.close();
    }
  });

  it('端点超时或不可达时静默降级且零抛错', async () => {
    const m = await probeStandaloneRuntimeMetrics(1, null, {
      bypassCache: true,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    assert.equal(m.ok, false);
    assert.equal(m.error, 'standalone_1_unreachable');
    assert.equal(m.ctxUsed, null);
  });

  it('sampleProcessGpuMemoryMiB 正确解析 nvidia-smi 输出并在异常时返回 null', async () => {
    const okVal = await sampleProcessGpuMemoryMiB(9999, {
      bypassCache: true,
      execFileImpl: async () => ({ stdout: '1234, 1024\n9999, 4096\n' }),
    });
    assert.equal(okVal, 4096);

    const errVal = await sampleProcessGpuMemoryMiB(9999, {
      bypassCache: true,
      execFileImpl: async () => {
        throw new Error('nvidia-smi not found');
      },
    });
    assert.equal(errVal, null);
  });
});

describe('W231-A: offlineSnapshot 读盘回填与 standalone profile 隔离', () => {
  it(':3100 离线时从 qq-bridge/state/low-power.json 回填历史 stats 与最近 30 条 notes', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w231-lp-'));
    const stateFile = path.join(tmpDir, 'low-power.json');
    const notes = Array.from({ length: 35 }, (_, i) => ({ id: i + 1, note: `n-${i + 1}` }));
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        stats: { ticks: 42, gateSkipped: 30, heartbeats: 6, llmCalls: 12, softWakes: 2, errors: 1 },
        notes,
        lastActionAt: 1764730000000,
      }),
      'utf8',
    );

    try {
      const snap = buildOfflineLowPowerSnapshot({ ok: true, mode: 'vrr' }, stateFile);
      assert.equal(snap.bridgeOnline, false);
      assert.equal(snap.statsSource, 'disk_cache');
      assert.equal(snap.stats.ticks, 42);
      assert.equal(snap.stats.llmCalls, 12);
      assert.equal(snap.notes.length, 30);
      assert.equal(snap.notes[0].id, 6);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('profile=standalone (:8084) 停止时绝不误报 lmc_offline_backoff，且 GET 响应包含 runtime + pipeline', async () => {
    const resolved = resolveActiveLowPowerProfile({
      localModel: 'standalone:8084',
      baseURL: 'http://127.0.0.1:8084/v1',
      defaultLmcBaseUrl: 'http://127.0.0.1:8080/v1',
    });
    assert.equal(resolved.profile, 'standalone');
    assert.equal(resolved.port, 8084);

    const enriched = await enrichLowPowerResponse(
      {
        ok: true,
        bridgeOnline: false,
        statsSource: 'disk_cache',
        lastError: 'lmc_offline_backoff',
        config: { mode: 'vrr', localModel: 'standalone:8084', baseURL: 'http://127.0.0.1:8084/v1' },
        stats: { ticks: 10, gateSkipped: 7, heartbeats: 2, llmCalls: 3, softWakes: 1, errors: 0 },
        notes: [{ note: '观察 1' }],
        standaloneManaged: [],
      },
      {
        probeStandalone: async (port, pid) => ({
          ok: false,
          port,
          pid: pid ?? null,
          ctxUsed: null,
          ctxMax: null,
          kvCacheRatio: null,
          kvCacheTokens: null,
          kvPrefixHitRatio: null,
          promptTokPerSec: null,
          genTokPerSec: null,
          slotsBusy: null,
          slotsTotal: null,
          totalPromptTokens: null,
          totalPredictedTokens: null,
          requestsProcessing: null,
          requestsDeferred: null,
          vramMiB: null,
          fetchedAt: 1764730100000,
          error: `standalone_${port}_unreachable`,
        }),
      },
    );

    assert.equal(enriched.runtime.profile, 'standalone');
    assert.equal(enriched.runtime.status, 'stopped');
    assert.equal(enriched.runtime.activeError, 'standalone_8084_stopped');
    assert.notEqual(enriched.lastError, 'lmc_offline_backoff');
    assert.equal(enriched.pipeline.bridgeOnline, false);
    assert.equal(enriched.pipeline.statsSource, 'disk_cache');
    assert.equal(enriched.pipeline.heartbeat.rateSec, 5);
    assert.equal(enriched.pipeline.counters.ticks, 10);
  });
});
