// SPDX-License-Identifier: MIT
// Runtime lifecycle manager for the standalone MiniCPM-o 5.5 full-duplex companion plugin.
// Owns llama-omni-server.exe (GPU 1 VRAM-guarded, zero LMC dependency), WebSocket /backend
// full-duplex session, SSE fan-out to UI, and bidirectional TARS Information Hub integration.

import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { SELF_PORT } from '../config.ts';
import { TarsSaveBus } from '../memory/tars-save.ts';
import { loadBrainSystemPromptForSlot } from './cognitive-layers.mjs';
import {
  DEFAULT_OMNI_CONFIG,
  buildCompanionSystemPrompt,
  buildOmniInputAppendPayload,
  buildOmniServerArgs,
  buildOmniSessionInitPayload,
  evaluateGpuVramGuard,
  normalizeOmniConfig,
  parseNvidiaSmiCsv,
  parseProtocolMetrics,
  resolveEffectiveModelPath,
  summarizeCompanionTranscript,
  type CompanionTurn,
  type GpuVramInfo,
  type OmniPluginConfig,
  type OmniRuntimeMetrics,
} from './minicpm-omni-core.ts';

const execFileAsync = promisify(execFile);

export interface OmniManagerDeps {
  repoRoot: string;
  configPath: string;
  selfPort?: number;
}

export interface AgentBusEvent {
  id: string;
  ts: number;
  topic: 'brain.task.started' | 'brain.task.front_reply' | 'brain.task.done' | 'brain.task.failed' | 'hub.notify';
  summary: string;
}

export type OmniDuplexPhase = 'offline' | 'starting' | 'ready' | 'listening' | 'speaking' | 'hub_busy';

export interface OmniStatusSnapshot {
  config: OmniPluginConfig;
  effectiveModelPath: string;
  modelExists: boolean;
  serverBinExists: boolean;
  availableModels: string[];
  availableVoices: string[];
  server: {
    running: boolean;
    healthy: boolean;
    pid: number | null;
    startedAt: number | null;
    lastError: string;
    lastArgs: string[];
    recentLogs: string[];
  };
  gpu: {
    selectedIndex: number;
    list: GpuVramInfo[];
    guardOk: boolean;
    guardReason: string;
  };
  session: {
    active: boolean;
    sessionId: string;
    phase: OmniDuplexPhase;
    startedAt: number | null;
    turnCount: number;
    recentTurns: CompanionTurn[];
    metrics: OmniRuntimeMetrics | null;
  };
  hub: {
    activeSlotId: string;
    loadedMemoryCount: number;
    lastMemoryWriteAt: number | null;
    agentBusEvents: AgentBusEvent[];
  };
}

type SseListener = (event: string, data: unknown) => void;

export function createMiniCpmOmniManager(deps: OmniManagerDeps) {
  const selfPort = deps.selfPort ?? SELF_PORT;
  const savesRoot = path.join(deps.repoRoot, 'user-data', 'saves');
  const activeSavePath = path.join(deps.repoRoot, 'runtime', 'active-save.json');

  let config: OmniPluginConfig = loadConfigFromDisk(deps.configPath);
  let child: ChildProcess | null = null;
  let serverStartedAt: number | null = null;
  let serverHealthy = false;
  let lastError = '';
  let lastArgs: string[] = [];
  const recentLogs: string[] = [];

  let ws: WebSocket | null = null;
  let sessionActive = false;
  let sessionId = '';
  let sessionStartedAt: number | null = null;
  let phase: OmniDuplexPhase = 'offline';
  let turns: CompanionTurn[] = [];
  let metrics: OmniRuntimeMetrics | null = null;
  let loadedMemoryCount = 0;
  let lastMemoryWriteAt: number | null = null;
  let agentBusEvents: AgentBusEvent[] = [];
  let pendingTextBuf = '';
  let pendingToolName = '';
  let pendingToolCallId = '';
  let pendingToolArgs = '';
  let frameSeq = 0;

  const listeners = new Set<SseListener>();

  function emit(event: string, data: unknown): void {
    for (const fn of listeners) {
      try {
        fn(event, data);
      } catch (err) {
        void err;
      }
    }
  }

  function pushLog(line: string): void {
    const clean = String(line || '').trim();
    if (!clean) return;
    recentLogs.push(clean.slice(0, 300));
    while (recentLogs.length > 40) recentLogs.shift();
  }

  function pushBusEvent(topic: AgentBusEvent['topic'], summary: string): AgentBusEvent {
    const ev: AgentBusEvent = {
      id: `bus-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      topic,
      summary: summary.slice(0, 300),
    };
    agentBusEvents.push(ev);
    while (agentBusEvents.length > 20) agentBusEvents.shift();
    emit('agentbus', ev);
    return ev;
  }

  function readActiveSlotId(): string {
    try {
      if (fs.existsSync(activeSavePath)) {
        const parsed = JSON.parse(fs.readFileSync(activeSavePath, 'utf8')) as { slotId?: string };
        if (typeof parsed?.slotId === 'string' && parsed.slotId.trim()) {
          return parsed.slotId.trim();
        }
      }
    } catch (err) {
      void err;
    }
    return 'default';
  }

  function listFilesByExt(dir: string, exts: string[]): string[] {
    if (!dir || !fs.existsSync(dir)) return [];
    try {
      return fs.readdirSync(dir)
        .filter((f) => exts.some((e) => f.toLowerCase().endsWith(e)))
        .sort();
    } catch (err) {
      void err;
      return [];
    }
  }

  async function probeGpus(): Promise<GpuVramInfo[]> {
    try {
      const { stdout } = await execFileAsync(
        'nvidia-smi',
        ['--query-gpu=index,name,memory.used,memory.free,memory.total', '--format=csv,noheader,nounits'],
        { timeout: 3000, windowsHide: true },
      );
      return parseNvidiaSmiCsv(stdout);
    } catch (err) {
      void err;
      return [];
    }
  }

  async function probeHealth(): Promise<boolean> {
    try {
      const res = await fetch(`http://${config.host}:${config.port}/health`, {
        signal: AbortSignal.timeout(1500),
      });
      serverHealthy = res.ok;
      return res.ok;
    } catch (err) {
      void err;
      serverHealthy = false;
      return false;
    }
  }

  function updateConfig(patch: unknown): OmniPluginConfig {
    const src = patch && typeof patch === 'object' && !Array.isArray(patch)
      ? (patch as Record<string, unknown>)
      : {};
    const merged: Record<string, unknown> = {
      ...config,
      ...src,
      perf: {
        ...config.perf,
        ...(src.perf && typeof src.perf === 'object' && !Array.isArray(src.perf)
          ? (src.perf as Record<string, unknown>)
          : {}),
      },
    };
    config = normalizeOmniConfig(merged, config);
    saveConfigToDisk(deps.configPath, config);
    emit('config', config);
    return config;
  }

  async function startServer(opts: { bypassVramGuard?: boolean } = {}): Promise<{ ok: boolean; error?: string; pid?: number }> {
    if (child && child.exitCode === null) {
      const healthy = await probeHealth();
      return { ok: true, pid: child.pid ?? undefined, error: healthy ? undefined : 'server_starting' };
    }

    const effectiveModel = resolveEffectiveModelPath(config, path.sep);
    if (!config.serverBin || !fs.existsSync(config.serverBin)) {
      lastError = '未找到 llama-omni-server.exe，请在插件配置中指定可执行文件路径';
      return { ok: false, error: lastError };
    }
    if (!effectiveModel || !fs.existsSync(effectiveModel)) {
      lastError = `未找到模型权重文件：${effectiveModel || '(未配置)'}`;
      return { ok: false, error: lastError };
    }

    if (!opts.bypassVramGuard) {
      const gpus = await probeGpus();
      if (gpus.length > 0) {
        const guard = evaluateGpuVramGuard(gpus, config.gpuIndex, config.minFreeVramMiB);
        if (!guard.ok) {
          lastError = guard.reason || 'gpu_vram_insufficient';
          return { ok: false, error: lastError };
        }
      }
    }

    const args = buildOmniServerArgs(config, effectiveModel);
    lastArgs = args;
    lastError = '';
    phase = 'starting';
    emit('phase', { phase });

    const proc = spawn(config.serverBin, args, {
      cwd: path.dirname(config.serverBin),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CUDA_VISIBLE_DEVICES: String(config.gpuIndex),
      },
    });
    child = proc;
    serverStartedAt = Date.now();

    proc.stdout?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) pushLog(line);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) pushLog(line);
    });
    proc.on('exit', (code, sig) => {
      pushLog(`[exit] code=${code ?? 'null'} signal=${sig ?? 'null'}`);
      if (child === proc) {
        child = null;
        serverHealthy = false;
        serverStartedAt = null;
        sessionActive = false;
        phase = 'offline';
        emit('phase', { phase });
      }
    });

    // Poll /health for up to 25 seconds
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      if (!child || child.exitCode !== null) {
        lastError = 'llama-omni-server 启动后提前退出，请查看日志';
        phase = 'offline';
        return { ok: false, error: lastError };
      }
      if (await probeHealth()) {
        phase = 'ready';
        emit('phase', { phase });
        return { ok: true, pid: proc.pid ?? undefined };
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    return { ok: true, pid: proc.pid ?? undefined, error: 'health_timeout_still_loading' };
  }

  async function stopServer(): Promise<{ ok: boolean }> {
    await stopSession({ writeMemory: config.autoWriteMemory });
    const proc = child;
    child = null;
    serverHealthy = false;
    serverStartedAt = null;
    phase = 'offline';
    if (proc && proc.exitCode === null) {
      try {
        proc.kill();
      } catch (err) {
        void err;
      }
    }
    emit('phase', { phase });
    return { ok: true };
  }

  function loadHubContext(): { slotId: string; systemPrompt: string; memoryCount: number } {
    const slotId = readActiveSlotId();
    let basePrompt = '';
    try {
      const loaded = loadBrainSystemPromptForSlot({
        repoRoot: deps.repoRoot,
        slotId,
        maxPersonaChars: 4000,
      }) as { systemPrompt?: string } | null;
      basePrompt = String(loaded?.systemPrompt || '');
    } catch (err) {
      void err;
    }

    const recentMemories: string[] = [];
    if (config.injectRecentMemories > 0 && fs.existsSync(savesRoot)) {
      try {
        const bus = new TarsSaveBus(savesRoot);
        const list = bus.listMemories(slotId, { limit: config.injectRecentMemories });
        for (const item of list) {
          if (item && typeof item.content === 'string' && item.content.trim()) {
            recentMemories.push(item.content.trim().slice(0, 140));
          }
        }
      } catch (err) {
        void err;
      }
    }

    loadedMemoryCount = recentMemories.length;
    return {
      slotId,
      systemPrompt: buildCompanionSystemPrompt({ basePersonaPrompt: basePrompt, slotId, recentMemories }),
      memoryCount: recentMemories.length,
    };
  }

  async function writeCompanionMemoryToHub(): Promise<boolean> {
    const summary = summarizeCompanionTranscript(turns);
    if (!summary) return false;
    try {
      const slotId = readActiveSlotId();
      const bus = new TarsSaveBus(savesRoot);
      bus.remember(slotId, {
        content: summary,
        tags: ['omni-companion', 'voice', 'desktop'],
        source: 'minicpm-omni',
      });
      lastMemoryWriteAt = Date.now();
      pushBusEvent('brain.task.done', `已将陪伴摘要写回信息中枢记忆库（槽位 ${slotId}）`);
      return true;
    } catch (err) {
      pushLog(`[memory-write-error] ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  async function executeHubTool(toolName: string, callId: string, rawArgs: string): Promise<void> {
    let args: Record<string, unknown> = {};
    try {
      args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
    } catch (err) {
      void err;
    }

    phase = 'hub_busy';
    emit('phase', { phase });

    let resultText = '';
    if (toolName === 'recall_entity_memory') {
      const query = String(args.query || '').trim();
      const topK = Math.max(1, Math.min(8, Number(args.topK) || 4));
      pushBusEvent('brain.task.started', `检索记忆：${query}`);
      try {
        const slotId = readActiveSlotId();
        const bus = new TarsSaveBus(savesRoot);
        const hits = bus.search(slotId, query, topK);
        resultText = hits.length > 0
          ? hits.map((h, i) => `${i + 1}. ${h.entry.content}`).join('\n')
          : '未检索到相关历史记忆。';
        pushBusEvent('brain.task.done', `命中 ${hits.length} 条记忆`);
      } catch (err) {
        resultText = `记忆检索失败：${err instanceof Error ? err.message : String(err)}`;
        pushBusEvent('brain.task.failed', resultText);
      }
    } else if (toolName === 'ask_tars_hub') {
      const task = String(args.task || '').trim();
      const screenContext = String(args.screenContext || '').trim();
      const prompt = screenContext ? `[桌面陪伴转发] ${task}\n（当前画面：${screenContext}）` : `[桌面陪伴转发] ${task}`;
      pushBusEvent('brain.task.started', `转发至 TARS 信息中枢：${task.slice(0, 80)}`);
      try {
        const res = await fetch(`http://127.0.0.1:${selfPort}/api/chat/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: prompt, source: 'minicpm-omni' }),
          signal: AbortSignal.timeout(45_000),
        });
        const data = (await res.json().catch(() => ({}))) as { reply?: string; text?: string; error?: string };
        resultText = String(data.reply || data.text || '').trim()
          || (res.ok ? '已投递给 TARS 信息中枢处理。' : `信息中枢返回状态 ${res.status}: ${data.error || 'unknown'}`);
        turns.push({ role: 'hub', text: resultText.slice(0, 240), ts: Date.now() });
        pushBusEvent('brain.task.front_reply', resultText.slice(0, 140));
      } catch (err) {
        resultText = `连接 TARS 信息中枢失败：${err instanceof Error ? err.message : String(err)}`;
        pushBusEvent('brain.task.failed', resultText);
      }
    } else {
      resultText = `未知工具：${toolName}`;
    }

    // Feed tool result back to llama-omni-server WS if still active
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({
          type: 'input.tool_result',
          tool_call_id: callId,
          name: toolName,
          content: resultText.slice(0, 1200),
        }));
      } catch (err) {
        void err;
      }
    }
    phase = sessionActive ? 'listening' : 'ready';
    emit('phase', { phase });
  }

  async function startSession(): Promise<{ ok: boolean; error?: string; sessionId?: string }> {
    const healthy = await probeHealth();
    if (!healthy) {
      return { ok: false, error: 'llama-omni-server 尚未就绪，请先启动引擎' };
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      return { ok: true, sessionId };
    }

    const hubCtx = loadHubContext();
    let voiceRefBase64 = '';
    if (config.voiceRefPath && fs.existsSync(config.voiceRefPath)) {
      try {
        voiceRefBase64 = fs.readFileSync(config.voiceRefPath).toString('base64');
      } catch (err) {
        pushLog(`[voice-ref-warn] ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const initMsg = buildOmniSessionInitPayload({
      perf: config.perf,
      systemPrompt: hubCtx.systemPrompt,
      voiceRefBase64,
    });

    turns = [];
    pendingTextBuf = '';
    frameSeq = 0;

    return await new Promise((resolve) => {
      let settled = false;
      const wsUrl = `ws://${config.host}:${config.port}/backend`;
      const socket = new WebSocket(wsUrl);
      ws = socket;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve({ ok: false, error: 'WebSocket session.init 超时（20s）' });
        }
      }, 20_000);

      socket.addEventListener('open', () => {
        socket.send(JSON.stringify(initMsg));
      });

      socket.addEventListener('message', (ev) => {
        let msg: Record<string, unknown> | null = null;
        try {
          msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = String(msg.type || '');
        const parsedMetrics = parseProtocolMetrics(msg.metrics);
        if (parsedMetrics) {
          metrics = parsedMetrics;
          emit('metrics', parsedMetrics);
        }

        if (type === 'session.created') {
          sessionActive = true;
          sessionId = String(msg.session_id || `omni-${Date.now()}`);
          sessionStartedAt = Date.now();
          phase = 'listening';
          emit('phase', { phase, sessionId });
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ ok: true, sessionId });
          }
          return;
        }

        if (type === 'response.output.delta') {
          const kind = String(msg.kind || '');
          if (kind === 'text' && typeof msg.text === 'string' && msg.text) {
            phase = 'speaking';
            pendingTextBuf += msg.text;
            emit('text_delta', { text: msg.text });
          } else if (kind === 'audio' && typeof msg.audio === 'string' && msg.audio) {
            phase = 'speaking';
            emit('audio_delta', { audio: msg.audio });
          } else if (kind === 'listen') {
            if (phase !== 'hub_busy') phase = 'listening';
            emit('phase', { phase });
          }
          return;
        }

        if (type === 'response.done') {
          const fullText = String(msg.text || pendingTextBuf || '').trim();
          pendingTextBuf = '';
          if (fullText) {
            turns.push({ role: 'assistant', text: fullText, ts: Date.now() });
            while (turns.length > 60) turns.shift();
          }
          phase = 'listening';
          emit('response_done', { text: fullText, reason: String(msg.reason || '') });
          return;
        }

        if (type === 'response.tool_call.begin') {
          pendingToolName = String(msg.name || '');
          pendingToolCallId = String(msg.tool_call_id || `tc-${Date.now()}`);
          pendingToolArgs = '';
          return;
        }
        if (type === 'response.tool_call.delta') {
          pendingToolArgs += String(msg.arguments || msg.delta || '');
          return;
        }
        if (type === 'response.tool_call.done') {
          const name = String(msg.name || pendingToolName);
          const id = String(msg.tool_call_id || pendingToolCallId || `tc-${Date.now()}`);
          const argsStr = String(msg.arguments || pendingToolArgs || '{}');
          pendingToolName = '';
          pendingToolCallId = '';
          pendingToolArgs = '';
          void executeHubTool(name, id, argsStr);
          return;
        }

        if (type === 'session.closed') {
          sessionActive = false;
          phase = serverHealthy ? 'ready' : 'offline';
          const diag = msg.diagnostic && typeof msg.diagnostic === 'object'
            ? String((msg.diagnostic as { message?: string }).message || '')
            : '';
          if (diag) lastError = diag;
          emit('session_closed', { reason: String(msg.reason || ''), diagnostic: diag });
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ ok: false, error: diag || String(msg.reason || 'session_closed') });
          }
        }
      });

      socket.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ ok: false, error: `无法连接 ${wsUrl}` });
        }
      });

      socket.addEventListener('close', () => {
        if (ws === socket) {
          ws = null;
          sessionActive = false;
          phase = serverHealthy ? 'ready' : 'offline';
          emit('phase', { phase });
        }
      });
    });
  }

  async function stopSession(opts: { writeMemory?: boolean } = {}): Promise<{ ok: boolean; memoryWritten: boolean }> {
    const shouldWrite = opts.writeMemory ?? config.autoWriteMemory;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'session.close' }));
        }
        ws.close();
      } catch (err) {
        void err;
      }
      ws = null;
    }
    sessionActive = false;
    sessionId = '';
    sessionStartedAt = null;
    phase = serverHealthy ? 'ready' : 'offline';
    const memoryWritten = shouldWrite ? await writeCompanionMemoryToHub() : false;
    emit('phase', { phase });
    return { ok: true, memoryWritten };
  }

  async function interruptSpeaking(): Promise<{ ok: boolean }> {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'response.cancel' }));
      } catch (err) {
        void err;
      }
    }
    try {
      await fetch(`http://${config.host}:${config.port}/v1/stream/break`, {
        method: 'POST',
        signal: AbortSignal.timeout(1500),
      });
    } catch (err) {
      void err;
    }
    phase = sessionActive ? 'listening' : phase;
    emit('barge_in', { ts: Date.now() });
    return { ok: true };
  }

  function pushFrame(input: {
    audioBase64?: string;
    videoFrameBase64?: string;
    sampleRate?: number;
    transcriptNote?: string;
  }): { ok: boolean; error?: string } {
    if (!ws || ws.readyState !== WebSocket.OPEN || !sessionActive) {
      return { ok: false, error: 'session_not_active' };
    }
    frameSeq += 1;
    const msg = buildOmniInputAppendPayload({
      inputId: `u-${frameSeq}`,
      audioBase64: input.audioBase64,
      videoFramesBase64: input.videoFrameBase64 ? [input.videoFrameBase64] : undefined,
      sampleRate: input.sampleRate ?? 16000,
      maxSliceNums: config.perf.maxSliceNums,
    });
    ws.send(JSON.stringify(msg));
    if (input.transcriptNote && input.transcriptNote.trim()) {
      turns.push({ role: 'user', text: input.transcriptNote.trim(), ts: Date.now() });
      while (turns.length > 60) turns.shift();
    }
    return { ok: true };
  }

  async function notifyFromHub(input: { summary: string; forwardToHub?: boolean }): Promise<{ ok: boolean; error?: string }> {
    const summary = String(input.summary || '').trim();
    if (!summary) return { ok: false, error: 'empty_summary' };
    if (input.forwardToHub) {
      void executeHubTool('ask_tars_hub', `manual-${Date.now()}`, JSON.stringify({ task: summary }));
      return { ok: true };
    }
    pushBusEvent('hub.notify', summary);
    if (ws && ws.readyState === WebSocket.OPEN && sessionActive) {
      ws.send(JSON.stringify({
        type: 'input.standalone_event',
        content: summary.slice(0, 600),
      }));
      return { ok: true };
    }
    return { ok: true, error: 'session_inactive_buffered' };
  }

  async function getStatus(): Promise<OmniStatusSnapshot> {
    const [gpus, healthy] = await Promise.all([probeGpus(), probeHealth()]);
    const guard = gpus.length > 0
      ? evaluateGpuVramGuard(gpus, config.gpuIndex, config.minFreeVramMiB)
      : { ok: true, gpu: null, requiredMiB: config.minFreeVramMiB, reason: '' };
    const effectiveModelPath = resolveEffectiveModelPath(config, path.sep);
    return {
      config,
      effectiveModelPath,
      modelExists: Boolean(effectiveModelPath && fs.existsSync(effectiveModelPath)),
      serverBinExists: Boolean(config.serverBin && fs.existsSync(config.serverBin)),
      availableModels: listFilesByExt(config.modelDir, ['.gguf']),
      availableVoices: listFilesByExt(config.voiceRefDir, ['.wav']),
      server: {
        running: Boolean(child && child.exitCode === null),
        healthy,
        pid: child?.pid ?? null,
        startedAt: serverStartedAt,
        lastError,
        lastArgs,
        recentLogs: recentLogs.slice(-15),
      },
      gpu: {
        selectedIndex: config.gpuIndex,
        list: gpus,
        guardOk: guard.ok,
        guardReason: guard.reason || '',
      },
      session: {
        active: sessionActive,
        sessionId,
        phase,
        startedAt: sessionStartedAt,
        turnCount: turns.length,
        recentTurns: turns.slice(-12),
        metrics,
      },
      hub: {
        activeSlotId: readActiveSlotId(),
        loadedMemoryCount,
        lastMemoryWriteAt,
        agentBusEvents: agentBusEvents.slice(-10),
      },
    };
  }

  function subscribe(fn: SseListener): () => void {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }

  process.once('exit', () => {
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // best-effort cleanup on host exit
      }
    }
  });

  return {
    getStatus,
    updateConfig,
    startServer,
    stopServer,
    startSession,
    stopSession,
    interruptSpeaking,
    pushFrame,
    notifyFromHub,
    subscribe,
  };
}

function loadConfigFromDisk(filePath: string): OmniPluginConfig {
  if (!fs.existsSync(filePath)) return { ...DEFAULT_OMNI_CONFIG, perf: { ...DEFAULT_OMNI_CONFIG.perf } };
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return normalizeOmniConfig(parsed, DEFAULT_OMNI_CONFIG);
  } catch {
    return { ...DEFAULT_OMNI_CONFIG, perf: { ...DEFAULT_OMNI_CONFIG.perf } };
  }
}

function saveConfigToDisk(filePath: string, cfg: OmniPluginConfig): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}
