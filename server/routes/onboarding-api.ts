// SPDX-License-Identifier: MIT
// Core onboarding API mounted under /api/onboarding/* (used by the merged wizard inside contract).
// Never echoes apiKey back on GET.

import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const LITE_CONFIG_FILE = join(REPO_ROOT, 'user-data', 'lite-chat.json');
export const ONBOARDING_STATE_FILE = join(REPO_ROOT, 'user-data', 'onboarding.json');

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-cache',
  });
  res.end(payload);
}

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

export function normalizeApiBaseUrl(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const proto = u.protocol.toLowerCase();
    const host = u.hostname.toLowerCase();
    const defaultPort = (proto === 'https:' && u.port === '443') || (proto === 'http:' && u.port === '80');
    const port = u.port && !defaultPort ? `:${u.port}` : '';
    const pathname = u.pathname.replace(/\/+$/, '');
    return `${proto}//${host}${port}${pathname}`;
  } catch {
    return s.replace(/\/+$/, '');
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
  const clearApiKey = input.clearApiKey === true;
  const sameBaseUrl = Boolean(prev.baseUrl) && normalizeApiBaseUrl(prev.baseUrl) === normalizeApiBaseUrl(baseUrl);
  const keptKey = !clearApiKey && sameBaseUrl && typeof prev.apiKey === 'string' ? prev.apiKey : '';
  const finalApiKey = clearApiKey ? '' : (incomingKey || keptKey);
  // 区分「从未配置过文件密钥（纯 env 部署）」与「用户显式清空或切换到了不同服务地址」。
  const apiKeyCleared = clearApiKey
    ? true
    : incomingKey
      ? false
      : (!sameBaseUrl ? true : prev.apiKeyCleared === true);
  const payload = {
    baseUrl,
    model,
    agentName: String(input.agentName ?? prev.agentName ?? 'AI 伙伴').trim() || 'AI 伙伴',
    saveSlot: String(input.saveSlot ?? prev.saveSlot ?? 'default').trim() || 'default',
    apiKey: finalApiKey,
    ...(apiKeyCleared ? { apiKeyCleared: true } : {}),
  };
  fs.mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
  return readLiteConfigSummary(filePath);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > 64 * 1024) {
        req.resume();
        return null;
      }
      chunks.push(buf);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function readOnboardingStatus(filePath = ONBOARDING_STATE_FILE) {
  try {
    if (!fs.existsSync(filePath)) return { done: false, completedAt: null as string | null };
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      done: raw && raw.done === true,
      completedAt: raw && typeof raw.completedAt === 'string' ? raw.completedAt : null,
    };
  } catch {
    return { done: false, completedAt: null as string | null };
  }
}

export function saveOnboardingStatus(done: boolean, filePath = ONBOARDING_STATE_FILE) {
  const payload = {
    done: Boolean(done),
    completedAt: done ? new Date().toISOString() : null,
  };
  fs.mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8' });
  fs.renameSync(tmp, filePath);
  return readOnboardingStatus(filePath);
}

export function createOnboardingApiHandler(options?: { liteConfigFile?: string; stateFile?: string }) {
  const liteFile = options?.liteConfigFile ?? LITE_CONFIG_FILE;
  const stateFile = options?.stateFile ?? ONBOARDING_STATE_FILE;
  return async function handleOnboardingApi(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (!pathname.startsWith('/api/onboarding/')) return false;
    if (req.method === 'GET' && pathname === '/api/onboarding/status') {
      sendJson(res, 200, { ok: true, ...readOnboardingStatus(stateFile) });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/onboarding/status') {
      const body = await readJsonBody(req);
      if (!body) {
        sendJson(res, 400, { ok: false, error: 'invalid_json_object' });
        return true;
      }
      try {
        sendJson(res, 200, { ok: true, ...saveOnboardingStatus(body.done !== false, stateFile) });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/onboarding/probe') {
      sendJson(res, 200, probeOnboardingEnv());
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/onboarding/lite-config') {
      sendJson(res, 200, { ok: true, ...readLiteConfigSummary(liteFile) });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/onboarding/lite-config') {
      const body = await readJsonBody(req);
      if (!body) {
        sendJson(res, 400, { ok: false, error: 'invalid_json_object' });
        return true;
      }
      try {
        sendJson(res, 200, { ok: true, ...saveLiteConfig(body, liteFile) });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
    sendJson(res, 404, { ok: false, error: 'onboarding_route_not_found' });
    return true;
  };
}
