// SPDX-License-Identifier: MIT
// Read/write backend for the 4-step onboarding wizard:
// environment probe + safe Lite chat config writer (never echoes apiKey back on GET).

import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const LITE_CONFIG_FILE = join(REPO_ROOT, 'user-data', 'lite-chat.json');

export const pageMeta = {
  title: '首次向导',
  sub: '4 步环境体检 · Lite 直连配置 · 建档与一键启用插件',
  icon: 'compass',
  stage: 'now',
  featureIds: [],
};

type Ctx = {
  addRoute: (
    method: 'GET' | 'POST',
    path: string,
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
    opts?: { readOnly?: boolean },
  ) => void;
  json: (res: ServerResponse, status: number, body: unknown) => void;
};

function hasCommand(name: string): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function probeOnboardingEnv() {
  const clis = {
    gemini: hasCommand('gemini'),
    codex: hasCommand('codex'),
    claude: hasCommand('claude'),
    ollama: hasCommand('ollama'),
    uv: hasCommand('uv'),
  };
  const recommendedFlavor = clis.ollama
    ? 'local-api'
    : (clis.gemini || clis.codex || clis.claude)
      ? 'external-cli'
      : 'lite-cloud-api';

  return {
    ok: true,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    totalMemGb: Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10,
    cpus: os.cpus().length,
    clis,
    recommendedFlavor,
  };
}

export function readLiteConfigSummary(filePath = LITE_CONFIG_FILE) {
  try {
    if (!fs.existsSync(filePath)) {
      return { configured: false, baseUrl: '', model: '', agentName: 'AI 伙伴', saveSlot: 'default', hasApiKey: false };
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      configured: Boolean(raw.baseUrl && raw.model),
      baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
      model: typeof raw.model === 'string' ? raw.model : '',
      agentName: typeof raw.agentName === 'string' && raw.agentName.trim() ? raw.agentName : 'AI 伙伴',
      saveSlot: typeof raw.saveSlot === 'string' && raw.saveSlot.trim() ? raw.saveSlot : 'default',
      hasApiKey: Boolean(raw.apiKey && String(raw.apiKey).trim()),
    };
  } catch {
    return { configured: false, baseUrl: '', model: '', agentName: 'AI 伙伴', saveSlot: 'default', hasApiKey: false };
  }
}

export function saveLiteConfig(input: Record<string, unknown>, filePath = LITE_CONFIG_FILE) {
  const baseUrl = String(input.baseUrl ?? '').trim();
  const model = String(input.model ?? '').trim();
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error('baseUrl 必须以 http:// 或 https:// 开头');
  if (!model) throw new Error('model 不能为空');
  let prev: Record<string, unknown> = {};
  if (fs.existsSync(filePath)) {
    try {
      prev = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    } catch {
      prev = {};
    }
  }
  const incomingKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  const payload = {
    baseUrl,
    model,
    agentName: String(input.agentName ?? prev.agentName ?? 'AI 伙伴').trim() || 'AI 伙伴',
    saveSlot: String(input.saveSlot ?? prev.saveSlot ?? 'default').trim() || 'default',
    apiKey: incomingKey || (typeof prev.apiKey === 'string' ? prev.apiKey : ''),
  };
  fs.mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
  return readLiteConfigSummary(filePath);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 64 * 1024) throw new Error('body_too_large');
    chunks.push(buf);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid_json');
  return parsed as Record<string, unknown>;
}

export default {
  register(ctx: Ctx) {
    ctx.addRoute('GET', '/api/onboarding/probe', (_req, res) => {
      ctx.json(res, 200, probeOnboardingEnv());
    }, { readOnly: true });

    ctx.addRoute('GET', '/api/onboarding/lite-config', (_req, res) => {
      ctx.json(res, 200, { ok: true, ...readLiteConfigSummary() });
    }, { readOnly: true });

    ctx.addRoute('POST', '/api/onboarding/lite-config', async (req, res) => {
      try {
        const body = await readJson(req);
        const summary = saveLiteConfig(body);
        ctx.json(res, 200, { ok: true, ...summary });
      } catch (err) {
        ctx.json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }, { readOnly: false });
  },
};
