// SPDX-License-Identifier: MIT
// Lite zero-bridge OpenAI-compatible runtime (Tier 1/2 baseline).
// Uses only Node.js built-in fetch so TARS-CONNECT-OSS can chat without qq-bridge:3100.

import type { BrainTurnRequest, BrainTurnResponse, IBrainRuntime } from './brain-contract.ts';

export interface OpenAICompatConfig {
  baseUrl: string;
  apiKey?: string;
  defaultModel: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error('OpenAI-compatible baseUrl must start with http:// or https://');
  }
  return trimmed;
}

export class OpenAICompatRuntime implements IBrainRuntime {
  public readonly id = 'openai-compat';
  public readonly label = 'OpenAI 兼容 API（Lite 直连）';
  public readonly capabilities = Object.freeze({
    tier: 1 as const,
    streaming: false,
    mcpTools: false,
    multimodalImage: false,
    kvPrefixSlotControl: false,
  });

  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: OpenAICompatConfig) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.apiKey = String(config.apiKey ?? '');
    this.defaultModel = String(config.defaultModel || '').trim();
    if (!this.defaultModel) {
      throw new Error('defaultModel is required for OpenAICompatRuntime');
    }
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'content-type': 'application/json' };
    if (this.apiKey) h.authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  public async health(): Promise<{ ok: boolean; detail: string }> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/models`, {
        method: 'GET',
        headers: this.headers(),
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 8000)),
      });
      await res.body?.cancel();
      return res.ok
        ? { ok: true, detail: `HTTP ${res.status}` }
        : { ok: false, detail: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  public async generate(req: BrainTurnRequest): Promise<BrainTurnResponse> {
    const model = (req.model || this.defaultModel).trim();
    const messages = [
      { role: 'system', content: req.systemPrompt },
      ...req.history,
      { role: 'user', content: req.userText },
    ];
    const body: Record<string, unknown> = { model, messages, stream: false };
    if (typeof req.temperature === 'number') body.temperature = req.temperature;
    if (typeof req.maxTokens === 'number') body.max_tokens = req.maxTokens;

    const signal = req.signal
      ? AbortSignal.any([req.signal, AbortSignal.timeout(this.timeoutMs)])
      : AbortSignal.timeout(this.timeoutMs);

    try {
      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        await res.body?.cancel();
        return { ok: false, text: '', model, error: `HTTP ${res.status}` };
      }
      const data = (await res.json()) as {
        model?: string;
        choices?: { message?: { content?: string } }[];
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number };
        };
      };
      const first = Array.isArray(data.choices) ? data.choices[0] : undefined;
      if (!first) {
        return { ok: false, text: '', model: data.model || model, error: 'empty_choices' };
      }
      const text = typeof first.message?.content === 'string' ? first.message.content : '';
      if (!text.trim()) {
        return { ok: false, text: '', model: data.model || model, error: 'empty_content' };
      }
      return {
        ok: true,
        text,
        model: data.model || model,
        usage: data.usage
          ? {
            promptTokens: data.usage.prompt_tokens,
            completionTokens: data.usage.completion_tokens,
            cachedTokens: data.usage.prompt_tokens_details?.cached_tokens,
          }
          : undefined,
      };
    } catch (err) {
      return {
        ok: false,
        text: '',
        model,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
