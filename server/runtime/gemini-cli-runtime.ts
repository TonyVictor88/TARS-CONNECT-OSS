// SPDX-License-Identifier: MIT
// Tier 2 BYOB external CLI adapter for Gemini CLI (plus isomorphic config presets for Codex / Claude).
// Runs in an empty sandbox directory without host shell/file write privileges in chat mode.

import type { BrainTurnRequest, BrainTurnResponse, IBrainRuntime } from './brain-contract.ts';
import { runSandboxedCli, type CliRunRequest, type CliRunResult } from './cli-subprocess-runner.ts';

export const EXTERNAL_CLI_PRESETS = Object.freeze({
  gemini: { command: 'gemini', baseArgs: ['--sandbox'] as readonly string[] },
  codex: { command: 'codex', baseArgs: ['exec', '--sandbox', 'read-only'] as readonly string[] },
  claude: { command: 'claude', baseArgs: ['-p', '--permission-mode', 'plan'] as readonly string[] },
});

export class GeminiCliRuntime implements IBrainRuntime {
  public readonly id = 'gemini-cli';
  public readonly label = 'Gemini CLI（Tier 2 沙箱）';
  public readonly capabilities = Object.freeze({
    tier: 2 as const,
    streaming: false,
    mcpTools: true,
    multimodalImage: false,
    kvPrefixSlotControl: false,
  });

  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly runner: (req: CliRunRequest) => Promise<CliRunResult>;

  constructor(options: {
    command?: string;
    timeoutMs?: number;
    runner?: (req: CliRunRequest) => Promise<CliRunResult>;
  } = {}) {
    this.command = options.command || EXTERNAL_CLI_PRESETS.gemini.command;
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

    const args = [...EXTERNAL_CLI_PRESETS.gemini.baseArgs];
    if (req.model) args.push('-m', req.model);
    args.push('-p', transcript);

    const res = await this.runner({
      command: this.command,
      args,
      timeoutMs: this.timeoutMs,
    });
    if (!res.ok) {
      return {
        ok: false,
        text: '',
        model: req.model || 'gemini-cli',
        error: res.error || res.stderr || 'cli_failed',
      };
    }
    return {
      ok: true,
      text: res.stdout,
      model: req.model || 'gemini-cli',
    };
  }
}
