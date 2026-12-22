// 只通过当前安装的控制台写门关停，不向端口占用进程发送系统信号。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

export async function stopConsole({
  dir = path.resolve(import.meta.dirname, '../runtime/state'), port = 3210, fetchImpl = fetch,
  attempts = 30, delay = sleep,
} = {}) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return { ok: false, error: 'invalid_port' };
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(path.join(dir, 'console-' + port + '.json'), 'utf8'));
  } catch { return { ok: false, error: 'no_instance_record' }; }
  const call = (route, body, token) => fetchImpl('http://127.0.0.1:' + port + route, {
    redirect: 'error', signal: AbortSignal.timeout(1500),
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-tars-token': token } : {}) },
    body: body && JSON.stringify(body),
  });
  try {
    const res = await call('/api/health');
    const health = res.ok && await res.json();
    if (!health?.ok || health.service !== 'tars-connect-rewrite' || marker?.port !== port ||
        health.port !== port || !Number.isInteger(marker.pid) || marker.pid !== health.pid ||
        !marker.instanceId || marker.instanceId !== health.instanceId) {
      return { ok: false, error: 'instance_mismatch' };
    }
    const minted = await call('/api/tokens', { pluginId: 'system', action: 'system' });
    const data = minted.ok && await minted.json();
    if (!data?.ok || typeof data.token !== 'string' || !data.token) return { ok: false, error: 'token_unavailable' };
    const result = await call('/api/system/shutdown', { action: 'shutdown', instanceId: marker.instanceId }, data.token);
    const ack = result.status === 202 && await result.json();
    if (!ack?.ok || !ack.accepted || ack.pid !== marker.pid || ack.action !== 'shutdown') {
      return { ok: false, error: 'shutdown_not_accepted' };
    }
  } catch { return { ok: false, error: 'shutdown_unconfirmed' }; }
  for (let n = 0; n < attempts; n++) {
    await delay(200);
    try {
      const probe = await call('/api/health');
      await probe.body?.cancel();
    } catch (e) {
      if (e.cause?.code === 'ECONNREFUSED') return { ok: true, pid: marker.pid };
      return { ok: false, error: 'closure_unconfirmed' };
    }
  }
  return { ok: false, error: 'still_listening' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const r = await stopConsole({ port: Number(process.argv[2] || 3210) });
  if (r.ok) console.log('控制台已接受关停并停止监听。');
  else console.error('未确认控制台已停止，请核对启动目录、端口和进程。原因 ' + r.error);
  process.exitCode = r.ok ? 0 : 1;
}
