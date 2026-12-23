// SPDX-License-Identifier: MIT
// Read-only hardware & local CLI detector for the 4-step onboarding wizard.

import os from 'node:os';
import { execFileSync } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const pageMeta = {
  title: '首次向导',
  sub: '4 步环境体检 · 运行风味推荐 · 快速开聊',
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

export default {
  register(ctx: Ctx) {
    ctx.addRoute('GET', '/api/onboarding/probe', (_req, res) => {
      ctx.json(res, 200, probeOnboardingEnv());
    }, { readOnly: true });
  },
};
