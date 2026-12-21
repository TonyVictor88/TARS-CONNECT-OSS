/**
 * M3 GET /api/bridge/switch —— 本机只读盘点线上 / 候选桥目录与上次切换记录。
 * 只 stat / readdir / 数行；执行与回滚是既有写路由，本模块不写任何东西。
 */
import fs from 'node:fs';
import {
  SW_LIVE,
  SW_CAND,
  SW_LIVE_JS,
  SW_CAND_JS,
  SW_LIVE_MERGE,
  SW_RECORD,
  SW_LOG,
} from './paths.ts';

function swLineCount(file: string): number {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return -1;
    if (st.size > 8 * 1024 * 1024) return -1;
    const buf = fs.readFileSync(file);
    let n = 0;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n += 1;
    if (buf.length && buf[buf.length - 1] !== 10) n += 1;
    return n;
  } catch {
    return -1;
  }
}

/** 现在线上跑的是 r1 还是 r2 —— 用「有没有 _MERGE-STATUS.md」判定（r2 才有）。 */
function swCurrentKind(): 'r1' | 'r2' | 'missing' {
  if (!fs.existsSync(SW_LIVE)) return 'missing';
  return fs.existsSync(SW_LIVE_MERGE) ? 'r2' : 'r1';
}

function swReadRecord(): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(SW_RECORD, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

/** GET 状态：busy / pendingTokens 是进程内运行时计数，新进程缺省 false / 0（与老面板启动初值一致）。 */
export function getSwitchStatus(): Record<string, unknown> {
  const cur = swCurrentKind();
  const rec = swReadRecord();
  return {
    ok: true,
    current: cur,
    label: cur === 'r2' ? 'r2（候选已上线）' : cur === 'r1' ? 'r1（线上原版）' : '线上目录缺失',
    live: {
      dir: SW_LIVE,
      bridgeLines: fs.existsSync(SW_LIVE_JS) ? swLineCount(SW_LIVE_JS) : -1,
      hasMergeStatus: fs.existsSync(SW_LIVE_MERGE),
    },
    candidate: {
      dir: SW_CAND,
      exists: fs.existsSync(SW_CAND),
      bridgeLines: fs.existsSync(SW_CAND_JS) ? swLineCount(SW_CAND_JS) : -1,
    },
    lastSwitch: rec,
    busy: false,
    pendingTokens: 0,
    auditLog: SW_LOG,
  };
}
