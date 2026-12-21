/**
 * M4 自检 / 健康 —— 本机探活 + 读看守意图账本（.watchdog.json）。
 *
 * 与老面板 runSelfCheck() / /api/health 同口径：
 *  - 端口 TCP 探活；DSH 数本机 DeepSeek 进程；
 *  - 托管目标（桥 / 网关）的看守意图来自 .watchdog.json（只读）；
 *  - 进程内运行时标记（events / tries / spawnAt / resumePending）新进程缺省为初始值，
 *    与老面板刚启动时的初值一致；账本里落盘的字段（desired / desiredAt / restarts / enabled）如实反映。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { WD_FILE, readPorts } from './paths.ts';
import { probePort } from './bridge-client.ts';
import { probeService, type ProbeResult } from '../../probe.ts';
import { SELF_PORT, resolveDshPortInfo } from '../../config.ts';

const HOST = '127.0.0.1';
const MIRROR_PORT = 3111;
const DSH_CACHE_MS = 2000;
const SELF_DESIRE_STALE_MS = 6 * 60 * 60 * 1000;

type Desired = 'running' | 'stopped' | 'unknown';

type ManagedState = {
  desired: Desired;
  desiredAt: number | null;
  enabled: boolean;
  restarts: number;
  gaveUp: boolean;
  tries: number;
  spawnAt: number;
  events: unknown[];
  lastAt: number;
  lastWhy: string;
  resumePending: boolean;
};

function defaultState(): ManagedState {
  return {
    desired: 'unknown',
    desiredAt: null,
    enabled: true,
    restarts: 0,
    gaveUp: false,
    tries: 0,
    spawnAt: 0,
    events: [],
    lastAt: 0,
    lastWhy: '',
    resumePending: false,
  };
}

type Watchbook = {
  bridge: ManagedState;
  gateway: ManagedState;
  panelDesired: Desired;
};

function asDesired(v: unknown): Desired {
  return v === 'running' || v === 'stopped' ? v : 'unknown';
}

/** 读 .watchdog.json；缺失 / 写坏按默认（未接管）走，绝不抛。 */
function loadWatchbook(): Watchbook {
  const base = defaultState();
  const gw = defaultState();
  let panelDesired: Desired = 'running';
  let raw: Record<string, unknown> | null = null;
  try {
    const text = fs.readFileSync(WD_FILE, 'utf8');
    raw = JSON.parse(text.replace(/^\uFEFF/, '').trim() || 'null') as Record<string, unknown> | null;
  } catch {
    raw = null;
  }
  if (raw && typeof raw === 'object') {
    base.desired = asDesired(raw.desired);
    if (Number.isFinite(Number(raw.desiredAt)) && Number(raw.desiredAt) > 0) base.desiredAt = Number(raw.desiredAt);
    base.enabled = raw.enabled !== false;
    if (Number.isInteger(Number(raw.restarts)) && Number(raw.restarts) >= 0) base.restarts = Number(raw.restarts);
    if (raw.panelDesired === 'stopped') panelDesired = 'stopped';

    const sub = (key: string): Record<string, unknown> | null => {
      const v = raw[key];
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    };
    const gwRaw = sub('gateway');
    if (gwRaw) {
      gw.desired = asDesired(gwRaw.desired);
      gw.restarts = Number.isInteger(Number(gwRaw.restarts)) && Number(gwRaw.restarts) >= 0 ? Number(gwRaw.restarts) : 0;
      gw.desiredAt = Number.isFinite(Number(gwRaw.desiredAt)) && Number(gwRaw.desiredAt) > 0 ? Number(gwRaw.desiredAt) : base.desiredAt;
    } else if (raw.desired === 'stopped') {
      gw.desired = 'stopped';
      gw.desiredAt = base.desiredAt;
    }
  }
  return { bridge: base, gateway: gw, panelDesired };
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function clip(s: string, n: number): string {
  const str = String(s ?? '').replace(/\s+/g, ' ').trim();
  return str.length > n ? str.slice(0, n) + '…' : str;
}

/** 相对时间：'之前' / '刚刚' / '3 分钟前' / '10 小时前' / '2 天前'。 */
function fmtRel(at: number | null): string {
  if (!Number.isFinite(at) || (at as number) <= 0) return '之前';
  const min = Math.floor(Math.max(0, Date.now() - (at as number)) / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  return `${Math.floor(hr / 24)} 天前`;
}

/** 绝对时间：yyyy-mm-dd hh:mm（本地时区）。 */
function fmtAbs(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

type Action = { kind: string; target: string | null; label: string } | null;

type SelfItem = {
  id: string;
  label: string;
  port: number | null;
  state: string;
  headline: string;
  detail: string;
  impact: string;
  action: Action;
};

/** 统一收口：ok 时 impact 一定是空串、action 一定是 null。 */
function selfItem(o: {
  id: string;
  label: string;
  port: number | null;
  state: string;
  headline: string;
  detail: string;
  impact?: string;
  action?: Action;
}): SelfItem {
  return {
    id: o.id,
    label: o.label,
    port: o.port,
    state: o.state,
    headline: clip(o.headline || '', 40),
    detail: o.detail || '',
    impact: o.state === 'ok' ? '' : o.impact || '',
    action: o.state === 'ok' ? null : o.action || null,
  };
}

let dshCache: { at: number; count: number } = { at: 0, count: 0 };

/** 数本机 DeepSeek 进程；tasklist 贵，缓存两秒。失败按 0 计。 */
function countDshProcs(): Promise<number> {
  const now = Date.now();
  if (now - dshCache.at < DSH_CACHE_MS) return Promise.resolve(dshCache.count);
  return new Promise((resolve) => {
    execFile(
      'tasklist.exe',
      ['/FO', 'CSV', '/NH'],
      { windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        let n = 0;
        if (!err && stdout) {
          for (const line of stdout.split(/\r?\n/)) {
            if (/^"DeepSeek/i.test(line.trim())) n += 1;
          }
        }
        dshCache = { at: Date.now(), count: n };
        resolve(n);
      },
    );
  });
}

type ManagedDef = {
  label: string;
  stopWord: string;
  impact: string;
  healMs: number;
  downNote?: string;
};

const MANAGED: Record<'bridge' | 'gateway', ManagedDef> = {
  bridge: {
    label: 'qq-bridge',
    stopWord: '停桥',
    impact: '桥不在 ⇒ 她收不到消息、陪看和面板的大部分按钮都用不了',
    healMs: 60 * 1000,
  },
  gateway: {
    label: 'LMC 网关',
    stopWord: '停网关',
    impact: '网关不在 ⇒ 本地模型调不了，所有客户端立刻断',
    healMs: 60 * 1000,
  },
};

/** 托管目标判定顺序：在听 → 看守关 → 你停的 → 已停手 → 正在拉 → 没接管过 → 未运行。 */
function selfManagedItem(
  id: 'bridge' | 'gateway',
  up: boolean,
  state: ManagedState,
  port: number,
  allEnabled: boolean,
): SelfItem {
  const t = MANAGED[id];
  const healMs = t.healMs;

  if (up) {
    return selfItem({
      id,
      label: t.label,
      port,
      state: 'ok',
      headline: '在听',
      detail: `${port} 在听 · 看守意图 desired=${state.desired}` + (state.desiredAt ? `（${fmtRel(state.desiredAt)}设的）` : ''),
    });
  }

  if (allEnabled === false) {
    return selfItem({
      id,
      label: t.label,
      port,
      state: 'watchdog-off',
      headline: '看守已关闭，没人看它',
      detail: `端口 ${port} 没在听，而且看守（总开关）是关的 —— 没有任何东西会替你把它拉回来。`
        + '要恢复请点右边的「启动全部」，它会重新打开看守并拉起服务。',
      impact: t.impact,
      action: { kind: 'start-all', target: null, label: '启动全部' },
    });
  }

  if (state.desired === 'stopped') {
    const rel = fmtRel(state.desiredAt);
    const stale = Number.isFinite(state.desiredAt) && Date.now() - (state.desiredAt as number) > SELF_DESIRE_STALE_MS;
    const head =
      rel === '刚刚'
        ? `你刚刚按了${t.stopWord}，看守不会自动拉起它`
        : `你 ${rel}按了${t.stopWord}，看守不会自动拉起它`;
    return selfItem({
      id,
      label: t.label,
      port,
      state: 'stopped-by-user',
      headline: stale ? `⚠️ 陈旧：${head}` : head,
      detail:
        `停止意图设于 ${Number.isFinite(state.desiredAt) ? fmtAbs(state.desiredAt as number) : '未知时间'}（${rel === '刚刚' ? '刚刚' : `已 ${rel}`}）；` +
        '要开请点右边的按钮，或点面板上的「启动全部」' +
        (stale ? '。这是隔夜的旧意图，不是你现在停的' : ''),
      impact: t.impact,
      action: { kind: 'watchdog-resume', target: id, label: '恢复看护（10 秒内自愈）' },
    });
  }

  if (state.gaveUp) {
    return selfItem({
      id,
      label: t.label,
      port,
      state: 'gave-up',
      headline: `一小时内拉了 ${state.events.length} 次仍不活，看守已停手`,
      detail: `最近一小时已尝试拉起 ${state.events.length} 次（端口 ${port} 始终没 bind），看守不再空转。`
        + '点「恢复看护」会清零重试计数并立刻重新开始。',
      impact: t.impact,
      action: { kind: 'watchdog-resume', target: id, label: '恢复看护（10 秒内自愈）' },
    });
  }

  if (state.spawnAt && Date.now() - state.spawnAt < healMs) {
    const sec = Math.max(1, Math.round((Date.now() - state.spawnAt) / 1000));
    return selfItem({
      id,
      label: t.label,
      port,
      state: 'healing',
      headline: `正在拉起（${sec} 秒前启动），等它 bind`,
      detail: `看守在 ${sec} 秒前拉起了 ${t.label}，端口 ${port} 还没开始监听 —— `
        + '属于正常启动窗口，再等十几秒；超过一分钟仍不在听会继续按退避重试。',
      impact: t.impact,
    });
  }

  if (state.desired === 'unknown') {
    return selfItem({
      id,
      label: t.label,
      port,
      state: 'idle',
      headline: '看守没接管过（从没启动过）',
      detail: `端口 ${port} 没在听，而看守的 desired 还是 unknown —— 说明这个目标从没在 TARS 里启动过，`
        + '看守按设计不会自作主张去拉。',
      impact: t.impact,
      action: { kind: 'start-all', target: null, label: '启动全部' },
    });
  }

  return selfItem({
    id,
    label: t.label,
    port,
    state: 'down',
    headline: '异常退出（看守在按退避重试）',
    detail:
      t.downNote ||
      (`端口 ${port} 没在听，desired=${state.desired}，已试 ${state.tries} 次 —— `
        + '看守会在退避窗口结束后再拉一次；连续多次失败会转为「已停手」。'),
    impact: t.impact,
  });
}

/* Breeze TTS 2：由外部守卫（tts-launch）管理，自检只读探 9881 /health；
   不读旧停护账本、不提供「恢复看护」动作，不再报 stopped-by-user 陈旧假异常。 */
function ttsSelfItem(res: ProbeResult, port: number): SelfItem {
  if (res.state === 'ok') {
    return selfItem({
      id: 'tts',
      label: 'Breeze TTS 2',
      port,
      state: 'ok',
      headline: '在听',
      detail: `${res.detail} · /health`,
    });
  }
  if (res.state === 'down') {
    return selfItem({
      id: 'tts',
      label: 'Breeze TTS 2',
      port,
      state: 'down',
      headline: '连不上（外部守卫管理，自检不拉起）',
      detail: res.detail,
      impact: 'TTS 不在 ⇒ 她只能打字，说不出声',
    });
  }
  return selfItem({
    id: 'tts',
    label: 'Breeze TTS 2',
    port,
    state: 'degraded',
    headline: 'Breeze TTS 2 降级',
    detail: res.detail,
    impact: 'TTS 降级 ⇒ 语音可能不可用',
  });
}

/** 真正跑一次自检（每次都现探）。 */
export async function runSelfCheck(): Promise<Record<string, unknown>> {
  const ports = { ...readPorts(), dsh: resolveDshPortInfo().port };
  const book = loadWatchbook();
  const [pDsh, pSnow, pHttp, pWs, pBridge, pModel, pMirror, dshProcs] = await Promise.all([
    probePort(ports.dsh),
    probePort(ports.snowluma),
    probePort(ports.onebotHttp),
    probePort(ports.onebotWs),
    probePort(ports.bridgeCtrl),
    probePort(ports.localModel),
    probePort(MIRROR_PORT),
    countDshProcs(),
  ]);
  const ttsRes = await probeService(
    { id: 'tts', label: 'Breeze TTS 2', host: HOST, port: ports.tts, mode: 'http', httpPath: '/health' },
    ports.tts,
  );

  const items: SelfItem[] = [];

  items.push(
    selfItem({
      id: 'panel',
      label: '面板自身',
      port: SELF_PORT,
      state: 'ok',
      headline: '在跑（就是这一页的服务）',
      detail: `${HOST}:${SELF_PORT} · pid ${process.pid} · 已运行 ${Math.round(process.uptime())} 秒`,
    }),
  );

  items.push(
    pMirror
      ? selfItem({
          id: 'mirror',
          label: 'SnowLuma 镜像',
          port: MIRROR_PORT,
          state: 'ok',
          headline: '在听',
          detail: `${HOST}:${MIRROR_PORT} 在听（页面里的 SnowLuma 走这条）`,
        })
      : selfItem({
          id: 'mirror',
          label: 'SnowLuma 镜像',
          port: MIRROR_PORT,
          state: 'degraded',
          headline: '镜像源没起，面板里内嵌的 SnowLuma 会白屏',
          detail: `${HOST}:${MIRROR_PORT} 连不上。若 ${SELF_PORT} 已被别的实例占用，镜像源会起不来（EADDRINUSE）。`,
          impact: '面板里内嵌的 SnowLuma 页会打不开，其他功能不受影响',
        }),
  );

  items.push(selfManagedItem('bridge', pBridge, book.bridge, ports.bridgeCtrl, book.bridge.enabled));
  items.push(selfManagedItem('gateway', pModel, book.gateway, ports.localModel, book.bridge.enabled));
  items.push(ttsSelfItem(ttsRes, ports.tts));

  if (dshProcs > 0 && pDsh) {
    items.push(
      selfItem({
        id: 'dsh',
        label: 'DSH',
        port: ports.dsh,
        state: 'ok',
        headline: '在跑（进程和调试口都对上）',
        detail: `${dshProcs} 个 DeepSeek 进程 · 调试口 ${ports.dsh} 在听`,
      }),
    );
  } else if (dshProcs > 0) {
    items.push(
      selfItem({
        id: 'dsh',
        label: 'DSH',
        port: ports.dsh,
        state: 'degraded',
        headline: '进程在但调试口没开',
        detail: `${dshProcs} 个 DeepSeek 进程在跑，但 ${ports.dsh} 没在听（调试口没开，或还在启动）。`,
        impact: '面板看不到她的思考过程，可能也发不出话',
      }),
    );
  } else {
    items.push(
      selfItem({
        id: 'dsh',
        label: 'DSH',
        port: ports.dsh,
        state: 'down',
        headline: '没在跑',
        detail: `找不到 DeepSeek 进程，${ports.dsh} 也没在听。`,
        impact: 'DSH 不在 ⇒ 她（Vivian）无法思考/回话',
      }),
    );
  }

  items.push(
    pSnow
      ? selfItem({
          id: 'snowluma',
          label: 'SnowLuma',
          port: ports.snowluma,
          state: 'ok',
          headline: '在跑',
          detail: `${ports.snowluma} 在听（WebUI 与 OneBot 的宿主）`,
        })
      : selfItem({
          id: 'snowluma',
          label: 'SnowLuma',
          port: ports.snowluma,
          state: 'down',
          headline: '没在跑（她离线）',
          detail: `${ports.snowluma} 没在听。它要登录 QQ 小号才能工作，所以**故意不提供一键拉起**。`,
          impact: 'SnowLuma 不在 ⇒ 她收不到也发不出 QQ 消息',
        }),
  );

  const onebot = [
    { id: 'onebot-http', label: 'OneBot HTTP', port: ports.onebotHttp, up: pHttp },
    { id: 'onebot-ws', label: 'OneBot WS', port: ports.onebotWs, up: pWs },
  ];
  for (const o of onebot) {
    if (o.up) {
      items.push(
        selfItem({ id: o.id, label: o.label, port: o.port, state: 'ok', headline: '在听', detail: `${o.port} 在听` }),
      );
    } else if (!pSnow) {
      items.push(
        selfItem({
          id: o.id,
          label: o.label,
          port: o.port,
          state: 'down',
          headline: '没在听（随 SnowLuma 一起）',
          detail: `${o.port} 没在听，而 SnowLuma 本体也不在 —— 它是随 SnowLuma 一起起落的。`,
          impact: '随 SnowLuma 一起（雪不在，OneBot 自然也起不来）',
        }),
      );
    } else {
      items.push(
        selfItem({
          id: o.id,
          label: o.label,
          port: o.port,
          state: 'degraded',
          headline: '雪本体在，但这个口没开',
          detail: `SnowLuma（${ports.snowluma}）在听，但 ${o.port} 不在 —— 可能账号掉线或实例重复。`,
          impact: 'OneBot 不在 ⇒ 她收发不了 QQ 消息',
        }),
      );
    }
  }

  const hardDown = (['dsh', 'snowluma'] as const)
    .map((id) => items.find((i) => i.id === id))
    .find((i) => i && i.state === 'down');
  const stoppedItem = items.find((i) => i.state === 'stopped-by-user');
  const bridgeItem = items.find((i) => i.id === 'bridge');
  const justResumed = book.bridge.resumePending;

  let verdict: { level: string; text: string; action: Action };
  let vItem: SelfItem | undefined;

  if (stoppedItem) {
    vItem = stoppedItem;
    const who = stoppedItem.id === 'bridge' ? '桥' : '网关';
    const rel = fmtRel(stoppedItem.id === 'bridge' ? book.bridge.desiredAt : book.gateway.desiredAt);
    const when = rel === '刚刚' ? '刚刚' : ` ${rel}`;
    verdict = stoppedItem.headline.startsWith('⚠️')
      ? { level: 'warn', text: clip(`⚠️ 隔夜停用：${rel}按了停${who}，点右边恢复看护`, 40), action: null }
      : { level: 'warn', text: clip(`你${when}按了停${who}，点右边恢复看护`, 40), action: null };
  } else if (bridgeItem && bridgeItem.state === 'healing') {
    vItem = bridgeItem;
    verdict = justResumed
      ? { level: 'warn', text: '正在拉起桥（刚恢复看护），稍等', action: null }
      : { level: 'down', text: '桥异常退出，看守正在自动重启', action: null };
  } else if (bridgeItem && bridgeItem.state === 'down') {
    vItem = bridgeItem;
    verdict = { level: 'down', text: '桥异常退出，看守正在按退避重试', action: null };
  } else if (bridgeItem && bridgeItem.state === 'gave-up') {
    vItem = bridgeItem;
    verdict = { level: 'warn', text: '桥一小时内拉不起来，看守停手了', action: null };
  } else if (hardDown) {
    vItem = hardDown;
    const txt = hardDown.id === 'dsh' ? 'DSH 不在，她没法思考回话' : 'SnowLuma 不在，她离线了';
    verdict = { level: 'down', text: clip(txt, 40), action: null };
  } else if (items.some((i) => i.state === 'watchdog-off')) {
    vItem = items.find((i) => i.state === 'watchdog-off');
    verdict = { level: 'warn', text: '看守已关闭，没人看护服务', action: null };
  } else if (items.some((i) => i.state === 'gave-up')) {
    vItem = items.find((i) => i.state === 'gave-up');
    verdict = { level: 'warn', text: clip(`${vItem!.label}拉不起来，看守停手了`, 40), action: null };
  } else if (items.some((i) => i.state === 'degraded')) {
    vItem = items.find((i) => i.state === 'degraded');
    verdict = { level: 'warn', text: clip(`${vItem!.label} 降级：${vItem!.headline}`, 40), action: null };
  } else if (items.some((i) => i.state === 'healing')) {
    vItem = items.find((i) => i.state === 'healing');
    verdict = { level: 'ok', text: clip(`${vItem!.label} 异常退出，正在自动重启`, 40), action: null };
  } else if (items.some((i) => i.state === 'idle')) {
    vItem = items.find((i) => i.state === 'idle');
    verdict = { level: 'ok', text: clip(`${vItem!.label} 从没启动过`, 40), action: null };
  } else if (items.find((i) => i.id === 'gateway' && i.state === 'down')) {
    verdict = { level: 'ok', text: '网关不在，本地模型调不了', action: null };
  } else {
    verdict = { level: 'ok', text: '环境齐全', action: null };
  }

  verdict.action = vItem && vItem.action ? { kind: vItem.action.kind, target: vItem.action.target, label: vItem.action.label } : null;

  return { ranAt: Date.now(), verdict, items };
}

/** GET /api/health 口径：面板 + 看守账本 + 桥/网关/TTS 在听状态。 */
export async function getHealth(): Promise<Record<string, unknown>> {
  const ports = readPorts();
  const book = loadWatchbook();
  const [bridgeUp, gatewayUp] = await Promise.all([
    probePort(ports.bridgeCtrl),
    probePort(ports.localModel),
  ]);
  const ttsRes = await probeService(
    { id: 'tts', label: 'Breeze TTS 2', host: HOST, port: ports.tts, mode: 'http', httpPath: '/health' },
    ports.tts,
  );
  return {
    ok: true,
    ts: Date.now(),
    panel: { port: SELF_PORT, pid: process.pid, uptimeSec: Math.round(process.uptime()) },
    watchdog: {
      desired: book.bridge.desired,
      desiredAt: book.bridge.desiredAt,
      enabled: book.bridge.enabled,
      gaveUp: book.bridge.gaveUp,
      tries: book.bridge.tries,
      restarts: book.bridge.restarts,
      bridgePort: ports.bridgeCtrl,
    },
    panelWatchdog: { desired: book.panelDesired, revives: book.panelDesired !== 'stopped' },
    bridge: {
      port: ports.bridgeCtrl,
      up: bridgeUp,
      state: bridgeUp ? 'running' : book.bridge.desired === 'stopped' ? 'stopped-by-user' : 'down',
    },
    gateway: { port: ports.localModel, up: gatewayUp, desired: book.gateway.desired },
    tts: {
      port: ports.tts,
      up: ttsRes.state === 'ok',
      state: ttsRes.state,
      detail: ttsRes.detail,
    },
  };
}
