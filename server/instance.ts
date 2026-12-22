import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { RUNTIME_DIR } from './data/local/runtime-paths.ts';

// 用于识别本次启动，不代替系统写门的一次性令牌。
export const instanceId = randomUUID();

export function recordInstance(server: Server, port: number, dir = join(RUNTIME_DIR, 'state')): void {
  const file = join(dir, 'console-' + port + '.json');
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ instanceId, pid: process.pid, port }), { mode: 0o600 });
  } catch {
    console.warn('[tars-connect] 实例记录写入失败，stop.bat 将拒绝关停');
    return;
  }
  server.once('close', () => {
    try {
      if (JSON.parse(readFileSync(file, 'utf8')).instanceId === instanceId) unlinkSync(file);
    } catch { /* 旧记录不会匹配下次启动 */ }
  });
}
