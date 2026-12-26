// SPDX-License-Identifier: MIT
// Built-in brain providers registered into a BrainRegistry instance.
// Exposes OpenAI-compatible API (Tier 1) and sandboxed external CLI runtimes (Tier 2).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrainTurnRequest, BrainTurnResponse, IBrainRegistry, IBrainRuntime } from './brain-contract.ts';
import { OpenAICompatRuntime } from './openai-compat-runtime.ts';
import { EXTERNAL_CLI_PRESETS } from './gemini-cli-runtime.ts';
import { runSandboxedCli, type CliRunRequest, type CliRunResult } from './cli-subprocess-runner.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const DEFAULT_LITE_CONFIG_FILE = path.join(REPO_ROOT, 'user-data', 'lite-chat.json');

function optStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * Shared persisted Lite runtime config reader used by both built-in `openai-compat`
 * health probing and chat dispatch. Mirrors `plugins/chat/index.ts` key-clearing
 * semantics: once `lite-chat.json` declares `baseUrl` or `apiKeyCleared: true`,
 * never fall back to `process.env.OPENAI_API_KEY`.
 */
export function readPersistedLiteRuntimeConfig(
  liteConfigFile = DEFAULT_LITE_CONFIG_FILE,
): { baseUrl: string; apiKey: string; model: string } {
  let fileCfg: Record<string, unknown> = {};
  try {
    if (fs.existsSync(liteConfigFile)) {
      const parsed = JSON.parse(fs.readFileSync(liteConfigFile, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        fileCfg = parsed as Record<string, unknown>;
      }
    }
  } catch {
    fileCfg = {};
  }
  const fileBaseUrl = optStr(fileCfg.baseUrl);
  const baseUrl = fileBaseUrl || optStr(process.env.OPENAI_BASE_URL);
  const model = optStr(fileCfg.model) || optStr(process.env.OPENAI_MODEL);
  const fileApiKey = optStr(fileCfg.apiKey);
  const explicitlyCleared = fileCfg.apiKeyCleared === true;
  const apiKey = fileApiKey
    ? fileApiKey
    : (explicitlyCleared || Boolean(fileBaseUrl) ? '' : optStr(process.env.OPENAI_API_KEY));
  return { baseUrl, apiKey, model };
}

export type CliPresetKey = keyof typeof EXTERNAL_CLI_PRESETS;

export class ExternalCliRuntime implements IBrainRuntime {
  public readonly id: string;
  public readonly label: string;
  public readonly capabilities = Object.freeze({
    tier: 2 as const,
    streaming: false,
    mcpTools: true,
    multimodalImage: false,
    kvPrefixSlotControl: false,
  });

  private readonly preset: CliPresetKey;
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly runner: (req: CliRunRequest) => Promise<CliRunResult>;

  constructor(options: {
    id: string;
    label: string;
    preset: CliPresetKey;
    command?: string;
    timeoutMs?: number;
    runner?: (req: CliRunRequest) => Promise<CliRunResult>;
  }) {
    this.id = options.id;
    this.label = options.label;
    this.preset = options.preset;
    this.command = options.command || EXTERNAL_CLI_PRESETS[options.preset].command;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.runner = options.runner ?? runSandboxedCli;
  }

  public async health(): Promise<{ ok: boolean; detail: string }> {
    const res = await this.runner({
      command: this.command,
      args: ['--version'],
      timeoutMs: 8000,
    });
    return res.ok
      ? { ok: true, detail: res.stdout || 'ok' }
      : { ok: false, detail: res.error || res.stderr || 'unavailable' };
  }

  public async generate(req: BrainTurnRequest): Promise<BrainTurnResponse> {
    const transcript = [
      req.systemPrompt,
      ...req.history.map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`),
      `User: ${req.userText}`,
    ].join('\n\n');

    const args = [...EXTERNAL_CLI_PRESETS[this.preset].baseArgs];
    if (req.model && this.preset === 'gemini') args.push('-m', req.model);
    if (req.model && this.preset === 'codex') args.push('-m', req.model);
    if (this.preset === 'gemini') args.push('-p', transcript);
    else args.push(transcript);

    const res = await this.runner({
      command: this.command,
      args,
      timeoutMs: this.timeoutMs,
    });
    if (!res.ok) {
      return {
        ok: false,
        text: '',
        model: req.model || this.id,
        error: res.error || res.stderr || 'cli_failed',
      };
    }
    return {
      ok: true,
      text: res.stdout,
      model: req.model || this.id,
    };
  }
}

export function registerBuiltinBrains(
  registry: IBrainRegistry,
  options: { liteConfigFile?: string } = {},
): void {
  const liteConfigFile = options.liteConfigFile ?? DEFAULT_LITE_CONFIG_FILE;

  registry.register({
    id: 'openai-compat',
    label: 'OpenAI 兼容 API（Lite 直连）',
    description: '支持任意 OpenAI 兼容端点、本地 Ollama / llama.cpp / vLLM，无需安装 DSH。',
    tier: 1,
    capabilities: {
      tier: 1,
      streaming: false,
      mcpTools: false,
      multimodalImage: false,
      kvPrefixSlotControl: false,
    },
    create: (cfg = {}) => {
      const persisted = readPersistedLiteRuntimeConfig(liteConfigFile);
      const explicitBase = optStr(cfg.baseUrl);
      const explicitModel = optStr(cfg.model) || optStr(cfg.defaultModel);
      return new OpenAICompatRuntime({
        baseUrl: explicitBase || persisted.baseUrl,
        apiKey: cfg.apiKey !== undefined ? String(cfg.apiKey) : persisted.apiKey,
        defaultModel: explicitModel || persisted.model,
        timeoutMs: typeof cfg.timeoutMs === 'number' ? cfg.timeoutMs : undefined,
        fetchImpl: typeof cfg.fetchImpl === 'function' ? (cfg.fetchImpl as typeof fetch) : undefined,
      });
    },
  });

  registry.register({
    id: 'gemini-cli',
    label: 'Gemini CLI（Tier 2 沙箱）',
    description: '通过本地 gemini CLI 在只读沙箱目录执行对话推理。',
    tier: 2,
    capabilities: {
      tier: 2,
      streaming: false,
      mcpTools: true,
      multimodalImage: false,
      kvPrefixSlotControl: false,
    },
    create: (cfg = {}) => new ExternalCliRuntime({
      id: 'gemini-cli',
      label: 'Gemini CLI（Tier 2 沙箱）',
      preset: 'gemini',
      command: typeof cfg.command === 'string' && cfg.command.trim() ? cfg.command.trim() : undefined,
      timeoutMs: typeof cfg.timeoutMs === 'number' ? cfg.timeoutMs : undefined,
      runner: typeof cfg.runner === 'function' ? (cfg.runner as (r: CliRunRequest) => Promise<CliRunResult>) : undefined,
    }),
  });

  registry.register({
    id: 'codex-cli',
    label: 'Codex CLI（Tier 2 沙箱）',
    description: '通过本地 codex CLI（exec --sandbox read-only）执行对话推理。',
    tier: 2,
    capabilities: {
      tier: 2,
      streaming: false,
      mcpTools: true,
      multimodalImage: false,
      kvPrefixSlotControl: false,
    },
    create: (cfg = {}) => new ExternalCliRuntime({
      id: 'codex-cli',
      label: 'Codex CLI（Tier 2 沙箱）',
      preset: 'codex',
      command: typeof cfg.command === 'string' && cfg.command.trim() ? cfg.command.trim() : undefined,
      timeoutMs: typeof cfg.timeoutMs === 'number' ? cfg.timeoutMs : undefined,
      runner: typeof cfg.runner === 'function' ? (cfg.runner as (r: CliRunRequest) => Promise<CliRunResult>) : undefined,
    }),
  });

  registry.register({
    id: 'claude-cli',
    label: 'Claude CLI（Tier 2 沙箱）',
    description: '通过本地 claude CLI（-p --permission-mode plan）执行对话推理。',
    tier: 2,
    capabilities: {
      tier: 2,
      streaming: false,
      mcpTools: true,
      multimodalImage: false,
      kvPrefixSlotControl: false,
    },
    create: (cfg = {}) => new ExternalCliRuntime({
      id: 'claude-cli',
      label: 'Claude CLI（Tier 2 沙箱）',
      preset: 'claude',
      command: typeof cfg.command === 'string' && cfg.command.trim() ? cfg.command.trim() : undefined,
      timeoutMs: typeof cfg.timeoutMs === 'number' ? cfg.timeoutMs : undefined,
      runner: typeof cfg.runner === 'function' ? (cfg.runner as (r: CliRunRequest) => Promise<CliRunResult>) : undefined,
    }),
  });
}
