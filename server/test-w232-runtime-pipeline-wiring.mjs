// W232-A · 后端显卡 / RSS / b12648 解析 / pipeline 与 awareness 接线回归
//
// 覆盖任务书 §4.4 的六条契约：
//   1) WDDM `[N/A]` 按 gpu_uuid 命中整卡显存（vramScope='card'）+ 兼容旧 2 列 CSV；
//   2) sampleProcessRssMiB 兼容 Windows tasklist CSV 与 Linux /proc/<pid>/status；
//   3) llama-server b12648 /metrics 兼容解析（新键 + 既有键），空文本全 null 回归；
//   4) sanitizeStandaloneAwareness 仅在 standalone + activeOnline=true 剔除 lmc_offline；
//   5) enrichLowPowerResponse 透出 vramTotalMiB/vramScope/rssMiB、lastActivityAt、降序 Top5 recentSparks；
//   6) getLowPower 注入 fake fetchBridgeStatus 时透传 pipeline.schedule（如方便）。
//
// 纪律：全部走注入的 execFileImpl / readFileImpl / fetchImpl / deps 桩，不真跑 nvidia-smi、
// 不读真实 /proc、不监听固定端口（stub 一律 listen(0)），不依赖仓库外资源。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  parsePrometheusMetrics,
  probeStandaloneRuntimeMetrics,
  sampleProcessGpuMemoryDetails,
  sampleProcessGpuMemoryMiB,
  sampleProcessRssMiB,
} from './data/local/standalone-llm.ts';
import { getLowPower, sanitizeStandaloneAwareness } from './data/local/low-power.ts';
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

const ONLINE_LMC = { online: true, detectedModels: ['LMC-A', 'LMC CHAT'], activeModel: 'LMC-A', error: null };

/* ------------------------------------------------------------------ */
/* 1) WDDM 整卡显存兜底 + 旧 2 列 CSV；2) 进程 RSS 采样                 */
/* ------------------------------------------------------------------ */

describe('W232-A: WDDM GPU 显存兜底与进程 RSS 采样', () => {
  it('WDDM 返回 [N/A] 时按 gpu_uuid 命中整卡显存并标 vramScope=card，同时兼容旧 2 列 CSV', async () => {
    // 3 列 compute-apps：pid, gpu_uuid, used_memory（WDDM 下 used_memory 为 [N/A]）；
    // 第二发 --query-gpu=uuid,memory.used,memory.total,memory.free 命中同 uuid 整卡口径。
    const wddmDetails = await sampleProcessGpuMemoryDetails(33292, {
      bypassCache: true,
      execFileImpl: async (_file, args) => {
        if (args[0].includes('--query-compute-apps')) {
          return { stdout: '33292, GPU-96809e50-1111, [N/A]\n' };
        }
        return { stdout: 'GPU-96809e50-1111, 8540, 20480, 11714\n' };
      },
    });
    assert.deepEqual(wddmDetails, { vramMiB: 8540, vramTotalMiB: 20480, vramScope: 'card' });

    // 旧 2 列 (pid, used_memory) CSV：sampleProcessGpuMemoryMiB 委托返回该 pid 的 mem。
    const legacyMem = await sampleProcessGpuMemoryMiB(9999, {
      bypassCache: true,
      execFileImpl: async () => ({ stdout: '1234, 1024\n9999, 4096\n' }),
    });
    assert.equal(legacyMem, 4096);
  });

  it('sampleProcessRssMiB 兼容 Windows tasklist CSV 与 Linux /proc/<pid>/status', async () => {
    // Windows：第 5 列 KiB，千分位逗号；Math.round(kib / 1024)。
    const winRss = await sampleProcessRssMiB(33292, {
      bypassCache: true,
      platform: 'win32',
      execFileImpl: async () => ({
        stdout: '"llama-server.exe","33292","Console","1","4,036,328 K"\r\n',
      }),
    });
    assert.equal(winRss, Math.round(4036328 / 1024));

    // Linux：/proc/<pid>/status 的 VmRSS，kB → MiB。
    const linuxRss = await sampleProcessRssMiB(4444, {
      bypassCache: true,
      platform: 'linux',
      readFileImpl: () => 'Name:\tllama-server\nVmRSS:\t  204800 kB\n',
    });
    assert.equal(linuxRss, 200);
  });
});

/* ------------------------------------------------------------------ */
/* 3) llama-server b12648 /metrics 兼容解析（纯函数 + 端到端 stub）        */
/* ------------------------------------------------------------------ */

describe('W232-A: llama-server b12648 /metrics 兼容解析', () => {
  it('空文本全部字段返回 null（回归）', () => {
    const empty = parsePrometheusMetrics('');
    // 既有键
    assert.equal(empty.promptTokensTotal, null);
    assert.equal(empty.tokensPredictedTotal, null);
    assert.equal(empty.promptTokensSeconds, null);
    assert.equal(empty.predictedTokensSeconds, null);
    assert.equal(empty.kvCacheUsageRatio, null);
    assert.equal(empty.kvCacheTokens, null);
    // W232 新键
    assert.equal(empty.promptTokensCachedTotal, null);
    assert.equal(empty.promptSecondsTotal, null);
    assert.equal(empty.tokensPredictedSecondsTotal, null);
    assert.equal(empty.nTokensMax, null);
  });

  it('b12648 实况指标：新键与既有键都能解析', () => {
    const text = [
      'llamacpp:prompt_tokens_total 130',
      'llamacpp:prompt_tokens_cached_total 34',
      'llamacpp:prompt_seconds_total 0.292261',
      'llamacpp:tokens_predicted_total 192',
      'llamacpp:tokens_predicted_seconds_total 2.55189',
      'llamacpp:n_tokens_max 198',
      'llamacpp:prompt_tokens_seconds 0',
      'llamacpp:predicted_tokens_seconds 0',
    ].join('\n');
    const m = parsePrometheusMetrics(text);
    assert.equal(m.promptTokensTotal, 130);
    assert.equal(m.promptTokensCachedTotal, 34);
    assert.equal(m.promptSecondsTotal, 0.292261);
    assert.equal(m.tokensPredictedTotal, 192);
    assert.equal(m.tokensPredictedSecondsTotal, 2.55189);
    assert.equal(m.nTokensMax, 198);
    assert.equal(m.promptTokensSeconds, 0);
    assert.equal(m.predictedTokensSeconds, 0);
  });

  it('端到端：/slots + /metrics 补齐 ctxUsed / kvCacheRatio / kvPrefixHitRatio / 累计均速与显存透出', async () => {
    const { server, port } = await startStubServer((req, res) => {
      if (req.url === '/metrics') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end([
          'llamacpp:prompt_tokens_total 130',
          'llamacpp:prompt_tokens_cached_total 34',
          'llamacpp:prompt_seconds_total 0.292261',
          'llamacpp:tokens_predicted_total 192',
          'llamacpp:tokens_predicted_seconds_total 2.55189',
          'llamacpp:n_tokens_max 198',
          'llamacpp:prompt_tokens_seconds 0',
          'llamacpp:predicted_tokens_seconds 0',
        ].join('\n'));
        return;
      }
      if (req.url === '/slots') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([
          {
            id: 0,
            is_processing: false,
            n_ctx: 8192,
            n_prompt_tokens: 198,
            n_prompt_tokens_processed: 96,
            n_prompt_tokens_cache: 34,
          },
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
      const m = await probeStandaloneRuntimeMetrics(port, 33292, {
        bypassCache: true,
        sampleVramDetails: async () => ({ vramMiB: 8540, vramTotalMiB: 20480, vramScope: 'card' }),
        sampleRss: async () => 3942,
      });
      assert.equal(m.ok, true);
      assert.equal(m.ctxUsed, 198);
      assert.equal(m.ctxMax, 8192);
      assert.equal(m.kvCacheTokens, 198);
      assert.equal(m.kvCacheRatio, Number((198 / 8192).toFixed(4)));
      assert.equal(m.kvPrefixHitRatio, Number((34 / (34 + 96)).toFixed(4)));
      assert.equal(m.promptTokPerSec, Number((130 / 0.292261).toFixed(2)));
      assert.equal(m.genTokPerSec, Number((192 / 2.55189).toFixed(2)));
      assert.equal(m.vramMiB, 8540);
      assert.equal(m.vramTotalMiB, 20480);
      assert.equal(m.vramScope, 'card');
      assert.equal(m.rssMiB, 3942);
    } finally {
      server.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* 4) standalone awareness 过滤                                        */
/* ------------------------------------------------------------------ */

describe('W232-A: standalone awareness 过滤', () => {
  it('仅在 standalone 且 activeOnline=true 时过滤 lmc_offline，离线或 lmc 保持不变', () => {
    const raw = { degradedFlags: ['vivian_offline', 'lmc_offline'] };

    // standalone + 在线：剔除虚假的 lmc_offline。
    assert.deepEqual(
      sanitizeStandaloneAwareness(raw, 'standalone', true).degradedFlags,
      ['vivian_offline'],
    );
    // standalone + 离线：原样保留。
    assert.deepEqual(
      sanitizeStandaloneAwareness(raw, 'standalone', false).degradedFlags,
      ['vivian_offline', 'lmc_offline'],
    );
    // lmc 模式 + 在线：原样保留。
    assert.deepEqual(
      sanitizeStandaloneAwareness(raw, 'lmc', true).degradedFlags,
      ['vivian_offline', 'lmc_offline'],
    );
  });
});

/* ------------------------------------------------------------------ */
/* 5) enrichLowPowerResponse 字段补全                                   */
/* ------------------------------------------------------------------ */

describe('W232-A: enrichLowPowerResponse 字段补全', () => {
  it('透出 vramTotalMiB/vramScope/rssMiB、lastActivityAt 与降序 recentSparks Top 5（非最老 5 条）', async () => {
    // 6 条乱序 notes：按 at 降序应为 700(4) > 600(6) > 500(2) > 300(3) > 200(5) > 100(1)；
    // Top5 取最新 5 条，最老 100(id 1) 必须被排除。
    const enriched = await enrichLowPowerResponse(
      {
        ok: true,
        bridgeOnline: true,
        statsSource: 'live',
        config: { mode: 'vrr', localModel: 'standalone:8085', baseURL: 'http://127.0.0.1:8085/v1' },
        heartbeat: { rateSec: 5, mode: 'pulse', lastActivityAt: 1764730555000 },
        notes: [
          { id: 1, at: 100 },
          { id: 2, at: 500 },
          { id: 3, at: 300 },
          { id: 4, at: 700 },
          { id: 5, at: 200 },
          { id: 6, at: 600 },
        ],
      },
      {
        probeStandalone: async (port, pid) => ({
          ok: true,
          port,
          pid: pid ?? null,
          ctxUsed: 198,
          ctxMax: 8192,
          kvCacheRatio: 0.0242,
          kvCacheTokens: 198,
          kvPrefixHitRatio: 0.2615,
          promptTokPerSec: 444.81,
          genTokPerSec: 75.24,
          slotsBusy: 0,
          slotsTotal: 1,
          totalPromptTokens: 130,
          totalPredictedTokens: 192,
          requestsProcessing: 0,
          requestsDeferred: 0,
          vramMiB: 8540,
          vramTotalMiB: 20480,
          vramScope: 'card',
          rssMiB: 3942,
          fetchedAt: 1764730600000,
          error: null,
        }),
      },
    );

    assert.equal(enriched.runtime.vramTotalMiB, 20480);
    assert.equal(enriched.runtime.vramScope, 'card');
    assert.equal(enriched.runtime.rssMiB, 3942);
    assert.equal(enriched.pipeline.heartbeat.lastActionAt, 1764730555000);
    assert.deepEqual(
      enriched.pipeline.recentSparks.map((n) => n.id),
      [4, 6, 2, 3, 5],
    );
  });
});

/* ------------------------------------------------------------------ */
/* 6) getLowPower 注入 fake fetchBridgeStatus 透传 pipeline.schedule     */
/* ------------------------------------------------------------------ */

describe('W232-A: getLowPower pipeline 透传', () => {
  it('fake fetchBridgeStatus 返回 pipeline.schedule 时，最终结果透传该 schedule', async () => {
    const schedule = { cron: '*/5 * * * *', nextAt: 1764730600000 };
    const snapshot = await getLowPower({
      probeBridge: async () => true,
      probeLmc: async () => ONLINE_LMC,
      readConfig: () => ({ mode: 'vrr', model: 'auto' }),
      awareness: async () => ({
        degradedFlags: [],
        gear: 'active',
        gearPolicy: 'manual',
        telemetry: {},
        recentItems: [],
      }),
      fetchBridgeStatus: async () => ({
        ok: true,
        mode: 'vrr',
        pipeline: { schedule },
      }),
    });

    assert.ok(snapshot.pipeline, 'getLowPower 必须透传 bridgeState.pipeline');
    assert.deepEqual(snapshot.pipeline.schedule, schedule);
  });
});
