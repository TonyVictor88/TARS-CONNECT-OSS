/**
 * M3 GET /api/gate —— 文件值（config.json actionGate）为权威 + 桥在线时读回在线值。
 * 只做 GET 的数据源替换；写入仍走既有 server/routes/gate.ts，本模块只读 config.json。
 */
import fs from 'node:fs';
import { BRIDGE_CONFIG, readPorts } from './paths.ts';
import { bridgeApi, probePort } from './bridge-client.ts';

export type Gate = {
  enabled: boolean;
  lockAll: boolean;
  allowSend: boolean;
  allowVoice: boolean;
  allowFileWrite: boolean;
  allowExternalFile: boolean;
  allowMemoryWrite: boolean;
  allowPhone: boolean;
};

/** 与桥接 src/action-gate.js 口径逐字一致：enabled/lockAll 严格 true，细分项缺字段＝放行。 */
function normalizeGate(raw: unknown): Gate {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    enabled: o.enabled === true,
    lockAll: o.lockAll === true,
    allowSend: o.allowSend !== false,
    allowVoice: o.allowVoice !== false,
    allowFileWrite: o.allowFileWrite !== false,
    allowExternalFile: o.allowExternalFile !== false,
    allowMemoryWrite: o.allowMemoryWrite !== false,
    allowPhone: o.allowPhone !== false,
  };
}

/** 前端直接用这句人话，保证四种组合的说法一致。 */
export function gateSummary(gate: Gate): string {
  if (!gate.enabled) return '闸没开：她能看、能想、能说、能写，和以前一样。';
  if (gate.lockAll) return '完全限制中：她能看、能想、能对话，但发消息、发语音、写文件、外部文件、改记忆、动手机全部封死。';
  if (gate.allowSend && gate.allowVoice && gate.allowFileWrite && gate.allowExternalFile && gate.allowMemoryWrite && gate.allowPhone) {
    return '闸开了但所有门都还开着：实际行为与关闸时一致。';
  }
  const cut: string[] = [];
  if (!gate.allowSend) cut.push('发不出 QQ');
  if (!gate.allowVoice) cut.push('发不出语音');
  if (!gate.allowFileWrite) cut.push('写不了工作区文件');
  if (!gate.allowExternalFile) cut.push('看不了外部文件');
  if (!gate.allowMemoryWrite) cut.push('改不了记忆');
  if (!gate.allowPhone) cut.push('手机点不了、打不了字');
  return `她还能看、能想、能对话，但${cut.join('、')}。`;
}

function readActionGateFromConfig(): Gate {
  try {
    const obj = JSON.parse(fs.readFileSync(BRIDGE_CONFIG, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const sv2 = obj.socialV2 && typeof obj.socialV2 === 'object' ? (obj.socialV2 as Record<string, unknown>) : {};
    return normalizeGate(sv2.actionGate);
  } catch {
    return normalizeGate(null);
  }
}

/** GET /api/gate 装配响应。桥不在或读不到在线值不影响文件权威值。 */
export async function getGate(): Promise<Record<string, unknown>> {
  const ports = readPorts();
  const gate = readActionGateFromConfig();
  const online = await probePort(ports.bridgeCtrl);
  let live: Gate | null = null;
  let liveError: string | null = null;
  let supported: boolean | null = null;
  let liveHasVoice = false;
  if (online) {
    try {
      const r = (await bridgeApi('/api/socialV2/config')) as Record<string, unknown>;
      const cfg = r && r.config && typeof r.config === 'object' ? (r.config as Record<string, unknown>) : {};
      const rawLiveGate = cfg.actionGate;
      live = normalizeGate(rawLiveGate);
      liveHasVoice = !!(rawLiveGate && typeof rawLiveGate === 'object' && typeof (rawLiveGate as Record<string, unknown>).allowVoice === 'boolean');
      supported = r && r.gateSupported === true;
    } catch (e) {
      liveError = String((e as Error).message || e);
    }
  }
  return {
    ok: true,
    path: BRIDGE_CONFIG,
    actionGate: gate,
    bridge: { online, port: ports.bridgeCtrl, live, liveError, gateSupported: supported, liveHasVoice },
    summary: gateSummary(gate),
  };
}
