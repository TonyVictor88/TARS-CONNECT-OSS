/**
 * W234-F · tarsctl restart <bridge|tars|vivian|all>
 * 封装 :3210 POST /api/tokens -> x-tars-token -> POST /api/<svc>/service { action: 'restart' } + 重启后就绪探活。
 * 红线：严格脱敏，任何返回体与日志均绝不打印或透出 token 原文；遵守 Node 24 strip-only TS 规范。
 */

export type RestartTarget = 'bridge' | 'tars' | 'vivian' | 'all';

export interface RestartOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  readyTimeoutMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface RestartSingleResult {
  target: Exclude<RestartTarget, 'all'>;
  ok: boolean;
  ready: boolean;
  httpStatus: number | null;
  elapsedMs: number;
  error: string | null;
}

export interface RestartCommandResult {
  ok: boolean;
  rc: number;
  command: string;
  results: RestartSingleResult[];
}

interface TargetSpec {
  readonly pluginId: string;
  readonly tokenAction: string;
  readonly restartPath: string;
  readonly restartBody: Record<string, unknown>;
  readonly probePath: string;
  readonly restartTimeoutMs: number;
  readonly readyTimeoutMs: number;
}

const TARGET_SPECS: Readonly<Record<Exclude<RestartTarget, 'all'>, TargetSpec>> = {
  bridge: {
    pluginId: 'bridge',
    tokenAction: 'service',
    restartPath: '/api/bridge/service',
    restartBody: { action: 'restart' },
    probePath: '/api/overview',
    restartTimeoutMs: 20_000,
    readyTimeoutMs: 20_000,
  },
  vivian: {
    pluginId: 'vivian',
    tokenAction: 'vivian',
    restartPath: '/api/vivian/restart',
    restartBody: {},
    probePath: '/api/overview',
    restartTimeoutMs: 45_000,
    readyTimeoutMs: 45_000,
  },
  tars: {
    pluginId: 'system',
    tokenAction: 'system',
    restartPath: '/api/system/restart',
    restartBody: { action: 'restart' },
    probePath: '/api/overview',
    restartTimeoutMs: 15_000,
    readyTimeoutMs: 15_000,
  },
};

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function sanitizeErrorText(raw: string, token: string): string {
  if (!token) return raw;
  return raw.split(token).join('[REDACTED_TOKEN]');
}

async function mintOneTimeToken(
  baseUrl: string,
  spec: TargetSpec,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; token: string } | { ok: false; status: number | null; error: string }> {
  try {
    const res = await fetchImpl(`${baseUrl}/api/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: spec.pluginId, action: spec.tokenAction }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: `token_mint_http_${res.status}` };
    }
    const data = (await res.json()) as Record<string, unknown>;
    const token = typeof data?.token === 'string' ? data.token.trim() : '';
    if (!token) {
      return { ok: false, status: res.status, error: 'token_missing_in_response' };
    }
    return { ok: true, token };
  } catch (err) {
    return { ok: false, status: null, error: err instanceof Error ? err.message : String(err) };
  }
}

async function waitServiceReady(
  baseUrl: string,
  target: Exclude<RestartTarget, 'all'>,
  probePath: string,
  fetchImpl: typeof fetch,
  sleepImpl: (ms: number) => Promise<void>,
  pollIntervalMs: number,
  readyTimeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + readyTimeoutMs;
  while (Date.now() <= deadline) {
    try {
      const res = await fetchImpl(`${baseUrl}${probePath}`, {
        method: 'GET',
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const services = Array.isArray(body?.services) ? (body.services as Array<Record<string, unknown>>) : null;
        if (!services || target === 'tars') return true;
        const match = services.find((s) => {
          const id = String(s?.id ?? '');
          return target === 'bridge' ? (id === 'bridge' || id === 'qq-bridge') : (id === 'vivian' || id === 'dsh-web');
        });
        if (!match || match.state === 'ok' || match.state === 'running') return true;
      }
    } catch (_err) {
      // 重启过渡期连接被拒属正常现象，继续轮询直至超时
    }
    await sleepImpl(pollIntervalMs);
  }
  return false;
}

async function restartOne(
  target: Exclude<RestartTarget, 'all'>,
  opts: RestartOptions,
): Promise<RestartSingleResult> {
  const started = Date.now();
  const baseUrl = (opts.baseUrl || 'http://127.0.0.1:3210').replace(/\/+$/, '');
  const fetchImpl = opts.fetchImpl || fetch;
  const sleepImpl = opts.sleepImpl || defaultSleep;
  const pollIntervalMs = Math.max(10, opts.pollIntervalMs ?? 500);
  const spec = TARGET_SPECS[target];
  const readyTimeoutMs = Math.max(50, opts.readyTimeoutMs ?? spec.readyTimeoutMs);

  const minted = await mintOneTimeToken(baseUrl, spec, fetchImpl);
  if (!minted.ok) {
    return { target, ok: false, ready: false, httpStatus: minted.status, elapsedMs: Date.now() - started, error: minted.error };
  }

  let restartStatus: number | null = null;
  try {
    const res = await fetchImpl(`${baseUrl}${spec.restartPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tars-token': minted.token,
      },
      body: JSON.stringify(spec.restartBody),
      signal: AbortSignal.timeout(spec.restartTimeoutMs),
    });
    restartStatus = res.status;
    if (!res.ok) {
      return {
        target,
        ok: false,
        ready: false,
        httpStatus: res.status,
        elapsedMs: Date.now() - started,
        error: `restart_http_${res.status}`,
      };
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      target,
      ok: false,
      ready: false,
      httpStatus: restartStatus,
      elapsedMs: Date.now() - started,
      error: sanitizeErrorText(rawMsg, minted.token),
    };
  }

  const ready = await waitServiceReady(baseUrl, target, spec.probePath, fetchImpl, sleepImpl, pollIntervalMs, readyTimeoutMs);
  return {
    target,
    ok: ready,
    ready,
    httpStatus: restartStatus,
    elapsedMs: Date.now() - started,
    error: ready ? null : 'readiness_timeout',
  };
}

export async function runTarsRestartCommand(
  rawTarget: string | undefined,
  opts: RestartOptions = {},
): Promise<RestartCommandResult> {
  const t = String(rawTarget || '').trim().toLowerCase();
  if (t !== 'bridge' && t !== 'tars' && t !== 'vivian' && t !== 'all') {
    return {
      ok: false,
      rc: 2,
      command: `restart:${t || ''}`,
      results: [],
    };
  }
  const order: Array<Exclude<RestartTarget, 'all'>> = t === 'all' ? ['bridge', 'vivian', 'tars'] : [t];
  const results: RestartSingleResult[] = [];
  for (const item of order) {
    results.push(await restartOne(item, opts));
  }
  const allOk = results.every((r) => r.ok);
  return {
    ok: allOk,
    rc: allOk ? 0 : 1,
    command: `restart:${t}`,
    results,
  };
}
