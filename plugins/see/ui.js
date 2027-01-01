'use strict';

import { createInlineConfirm, postWithWriteGate } from '../_shared/write-client.js';

/*
 * see · OBS 四区陪看控制台（W213-C）
 *
 * 布局：顶部全局状态 / 熔断告警条 + 中部 16:9 实时预览舞台（含 OCR 字幕框线叠加层与 HUD 角标）
 * + 底部三栏 Dock（来源 / 采集中继 / 主控与双流回显）。
 *
 * 数据投影走本文件内联的纯函数 buildObsViewModel（与 obs-model.js 同实现）；本文件只负责取数、DOM 拼装与受控写动作。
 *
 * 安全铁律：全部经 ctx.ui.el() 或 createElement + textContent 构建，不拼接 HTML 字符串，
 * 外部窗口标题、OCR 字幕、报错原文天然免疫 XSS。
 * 写令牌只走既有签发接口（signSeeToken → /api/tokens），不进 localStorage、不硬编码。
 *
 * 轮询：document.hidden 时暂停请求；根节点脱离文档（root.isConnected === false）自动清理定时器。
 */

/* ------------------------------------------------------------------ */
/* 内联纯数据投影层（与 plugins/see/obs-model.js 保持同一实现）。        */
/* 服务端前端通道只放行 /plugins/<id>/ui.js 与 /plugins/_shared/*.js， */
/* 未放行插件根级 .js；浏览器侧 import './obs-model.js' 会 404 断图，   */
/* 故在本文件内保留一致副本。待通道放行根级 .js 或模型层迁入 _shared/   */
/* 后，应回退单一真源、删除本副本。纯函数：零 import、零 DOM、零 API。  */
/* ------------------------------------------------------------------ */

const DEFAULT_OCR_REGION = Object.freeze({ x: 0.06, y: 0.8, w: 0.88, h: 0.16 });

const DEFAULT_PCT = Object.freeze({ left: '6%', top: '80%', width: '88%', height: '16%' });

/* W218-B：来源收敛为 4 项——本机三块屏合并为「本机显示器」，具体看哪块由显示器下拉决定。 */
const SOURCE_IDS = ['monitor', 'window', 'cinema', 'peer'];

const SOURCE_META = [
  { id: 'monitor', name: '本机显示器' },
  { id: 'window', name: '指定窗口' },
  { id: 'cinema', name: '本地影片' },
  { id: 'peer', name: '手机对端' },
];

const BACKEND_LABEL = {
  wgc: 'WGC 图形捕获',
  gdi: 'GDI 回退',
  cinema: '本地影片',
  peer: '手机对端',
  unknown: '未知后端',
};

function normalizeBackend(raw) {
  const b = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (b === 'wgc' || b === 'gfxcapture') return 'wgc';
  if (b === 'gdigrab' || b === 'copyfromscreen' || b === 'gdi') return 'gdi';
  if (b === 'cinema' || b === 'timeline') return 'cinema';
  if (b === 'push' || b === 'peer') return 'peer';
  return 'unknown';
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function optNum(v) {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function parseAt(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

function formatClock(at) {
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function translateWatchError(rawReason) {
  if (typeof rawReason !== 'string' || !rawReason.trim()) return '';
  const raw = rawReason;

  if (raw.includes('HTTP 400')) {
    return '模型端点返回 HTTP 400（模型名或上下文参数不匹配），已触发连续失败保护停播';
  }
  if (/HTTP\s*40[13]/i.test(raw)) {
    if (/401/i.test(raw)) return '模型端点鉴权失败：令牌缺失或已失效，请检查访问令牌后重试';
    return '模型端点权限不足：当前令牌无权访问该模型，请核对权限配置后重试';
  }
  const m = raw.match(/连续\s*(\d+)\s*次失败/);
  if (m) return `连续 ${m[1]} 跳观察失败，已自动停播`;
  if (raw.includes('时间到')) return '陪看时长到点，已正常结束';
  if (raw.includes('手动停止')) return '已手动停止陪看';
  return raw.slice(0, 120);
}

function computeOcrBoxStyle(region) {
  if (region == null || typeof region !== 'object') return { ...DEFAULT_PCT };

  if ('left' in region || 'top' in region || 'width' in region || 'height' in region) {
    const pick = (v, fallback) => {
      if (typeof v === 'string' && v.trim().endsWith('%')) return v.trim();
      if (typeof v === 'number' && Number.isFinite(v)) return `${clamp01(v) * 100}%`;
      return fallback;
    };
    return {
      left: pick(region.left, DEFAULT_PCT.left),
      top: pick(region.top, DEFAULT_PCT.top),
      width: pick(region.width, DEFAULT_PCT.width),
      height: pick(region.height, DEFAULT_PCT.height),
    };
  }

  const { x, y, w, h } = region;
  if (
    typeof x !== 'number' || !Number.isFinite(x) ||
    typeof y !== 'number' || !Number.isFinite(y) ||
    typeof w !== 'number' || !Number.isFinite(w) ||
    typeof h !== 'number' || !Number.isFinite(h)
  ) {
    return { ...DEFAULT_PCT };
  }
  return {
    left: `${clamp01(x) * 100}%`,
    top: `${clamp01(y) * 100}%`,
    width: `${clamp01(w) * 100}%`,
    height: `${clamp01(h) * 100}%`,
  };
}

/* W218-B：来源栏单一真源收敛为 4 项（monitor / window / cinema / peer）。 */
const DESKTOP_SOURCE_IDS = new Set(['monitor', 'window']);
const NON_DESKTOP_SOURCE_IDS = new Set(['cinema', 'peer']);
const LEGACY_MONITOR_SOURCE_IDS = new Set(['main', 'left', 'bottom', 'screen', 'desktop', 'display']);

/** 陈旧来源 ID 归一化：main/left/bottom/screen → monitor，其余落 4 项白名单（未知值回落 fallback）。 */
function normalizeSourceId(raw, fallback = 'monitor') {
  const id = String(raw ?? '').trim().toLowerCase();
  if (!id) return fallback;
  if (id === 'monitor' || LEGACY_MONITOR_SOURCE_IDS.has(id)) return 'monitor';
  if (id === 'window' || id === 'hwnd') return 'window';
  if (id === 'cinema' || id === 'film' || id === 'movie' || id === 'video') return 'cinema';
  if (id === 'peer' || id === 'push' || id === 'phone' || id === 'mobile') return 'peer';
  return fallback;
}

/* W229-D（obs-model.js 同实现）：本地桌面源可走连续 MJPEG 视频流；cinema / peer 走快速轮询。 */
function isStreamableObsSource(sourceId, targetKind) {
  const kind = String(targetKind == null ? '' : targetKind).trim().toLowerCase();
  const id = String(sourceId == null ? '' : sourceId).trim().toLowerCase();
  if (kind === 'cinema' || kind === 'peer' || id === 'cinema' || id === 'peer') return false;
  if (LEGACY_MONITOR_SOURCE_IDS.has(id) || id === 'monitor' || id === 'window') return true;
  return kind === 'monitor' || kind === 'window';
}

/* W229-D（obs-model.js 同实现）：预览按钮文案，稳定含「预览：实时」/「预览：静止」前缀。 */
function formatPreviewModeLabel(previewMode, streamState = 'idle') {
  if (previewMode !== 'live') return '预览：静止';
  const s = String(streamState == null ? '' : streamState);
  if (s === 'streaming') return '预览：实时 · 视频流';
  if (s === 'fallback') return '预览：实时 · 兼容模式';
  if (s === 'reconnecting') return '预览：实时 · 重连中';
  return '预览：实时 · 连接中';
}

/**
 * W220-A 写请求口径（根治抓屏 400）：后端 seeSrcPick 只认 'local' / 'peer'，
 * 本机显示器、本机窗口、本地影片一律 source:'local'，具体目标是靠 targetKind + monitorIndex/hwnd 透传；
 * 只有手机对端才回 peerId（缺省 'peer'）。
 */
function backendSourceOf(state) {
  const active = normalizeSourceId(state?.uiState?.activeSource, 'monitor');
  if (active === 'peer') {
    const pid = String(state?.peerId ?? '').trim();
    return pid || 'peer';
  }
  return 'local';
}

/** 从后端 watch 状态推导当前真实采集源 ID（4 项白名单）；无明确信息返回 ''。 */
function deriveSourceIdFromWatch(watch) {
  if (!watch || typeof watch !== 'object') return '';
  const kind = String(watch.targetKind ?? watch.sourceKind ?? watch.mode ?? '').trim().toLowerCase();
  if (kind === 'window' || (typeof watch.hwnd === 'string' && watch.hwnd.trim() !== '') || (typeof watch.hwnd === 'number' && watch.hwnd > 0)) {
    return 'window';
  }
  if (kind === 'cinema') return 'cinema';
  if (kind === 'peer' || kind === 'push') return 'peer';
  if (kind === 'monitor' || kind === 'screen') return 'monitor';
  /* 后端只回 source 字段时的兜底（本仓 /api/see/watch 就是按 source 记账）。 */
  const src = String(watch.source ?? '').trim();
  return src ? normalizeSourceId(src, '') : '';
}

/**
 * 解析当前高亮来源（单一真源）：
 * 1) 陪看运行中优先以真实后端 watch 为准（绝不被初始默认值遮盖）；
 * 2) 未开播时，用户显式点选优先；未点选则跟随后端上次来源，最后才兜底 'monitor'。
 */
function resolveActiveId(watch, uiState) {
  const fromWatch = deriveSourceIdFromWatch(watch);
  if (watch?.running === true && fromWatch) return fromWatch;
  if (uiState?.userSelectedSource === true && uiState?.activeSource) return normalizeSourceId(uiState.activeSource, 'monitor');
  if (fromWatch) return fromWatch;
  return normalizeSourceId(uiState?.activeSource, 'monitor');
}

/**
 * 4 项真实 detail：一律以「当前前端实时选择」优先、后端快照兜底，
 * 彻底消除「下拉里已选好窗口、来源行却还写未选择窗口」的假状态。
 */
function describeSource(id, w, u) {
  const ui = u && typeof u === 'object' ? u : {};
  switch (id) {
    case 'window': {
      const hwnd = String(ui.hwnd ?? w.hwnd ?? '').trim();
      const title = String(ui.windowTitle || w.targetName || w.windowTitle || '').trim();
      const picked = hwnd !== '' && hwnd !== '0';
      return { alive: picked || w.targetKind === 'window', detail: picked ? (title || `窗口 #${hwnd}`) : '未选择窗口' };
    }
    case 'cinema': {
      const raw = String(ui.cinemaPath || (w.cinema && typeof w.cinema === 'object' ? w.cinema.file : '') || '').trim();
      const name = raw.split(/[\\/]/).filter(Boolean).pop() || '';
      return { alive: !!(w.cinema && w.cinema.active), detail: name || '未选择影片' };
    }
    case 'peer': {
      const label = String(ui.peerLabel || w.peerLabel || '').trim();
      return { alive: true, detail: label || '手机推屏' };
    }
    default: {
      const label = String(ui.monitorLabel || '').trim();
      const idx = Number(ui.monitorIndex ?? w.monitorIndex);
      const byIndex = Number.isFinite(idx) && w.monitorIndex != null ? `第 ${idx + 1} 号显示器` : '';
      return { alive: true, detail: label || byIndex || '未选择显示器' };
    }
  }
}

/**
 * W218-B：汇总「当前前端实时选择态」。三个控件（显示器下拉 / 窗口下拉 / 影片路径输入框）
 * 的当前选中值在这里即时并入 uiState，再交给 buildObsViewModel —— 用户刚改选就能看到真实 detail，
 * 不必等后端 poll 回包，也不会出现「已选窗口却仍显示未选择窗口」。
 */
function collectLiveUiState(state) {
  const ui = { ...(state.uiState || {}), lumineStatus: state.lumineStatus || null };

  const monSel = state.monitorSelect;
  if (monSel && monSel.options && monSel.options.length > 0) {
    const idx = monSel.selectedIndex >= 0 ? monSel.selectedIndex : 0;
    const opt = monSel.options[idx];
    ui.monitorId = String(monSel.value || '').trim();
    ui.monitorLabel = String((opt && opt.textContent) || '').trim();
    const asIndex = Number(ui.monitorId);
    if (ui.monitorId !== '' && Number.isFinite(asIndex)) ui.monitorIndex = asIndex;
  } else {
    /* 下拉还没建好（首帧）：先吃后端回填的序号与缓存标签，避免一上来就写「未选择」。 */
    if (Number.isFinite(Number(state.monitorIndex))) ui.monitorIndex = Number(state.monitorIndex);
    ui.monitorLabel = String(state.monitorLabel || ui.monitorLabel || '').trim();
  }

  const winSel = state.windowSelect;
  if (winSel && winSel.options && winSel.options.length > 0) {
    const idx = winSel.selectedIndex >= 0 ? winSel.selectedIndex : 0;
    const opt = winSel.options[idx];
    const hwnd = String(winSel.value || '').trim();
    ui.hwnd = hwnd;
    /* 选回「不锁定窗口」时空串，detail 走未选择窗口。 */
    ui.windowTitle = hwnd && hwnd !== '0'
      ? String((opt && (opt.dataset?.title || opt.textContent)) || '').trim()
      : '';
  } else {
    ui.hwnd = String(state.hwnd ?? '').trim();
    ui.windowTitle = String(state.windowTitle || '').trim();
  }

  const cinemaInput = state.cinemaFile;
  if (cinemaInput) ui.cinemaPath = String(cinemaInput.value || '').trim();

  /* 回写 state.uiState：让「当前选中值」只有一份真源，后续写请求与 detail 都读同一份。 */
  if (state.uiState && typeof state.uiState === 'object') {
    state.uiState.monitorId = ui.monitorId || '';
    state.uiState.monitorLabel = ui.monitorLabel || '';
    state.uiState.hwnd = ui.hwnd || '';
    state.uiState.windowTitle = ui.windowTitle || '';
    state.uiState.cinemaPath = ui.cinemaPath || '';
  }

  return ui;
}

function mergeWatchFeed(watchData, shotsData, lumineMilestones) {
  const w = watchData && typeof watchData === 'object' ? watchData : {};
  const s = shotsData && typeof shotsData === 'object' ? shotsData : {};
  const rawEvents = Array.isArray(w.events) ? w.events : Array.isArray(w.timeline) ? w.timeline : [];
  const rawShots = Array.isArray(s.shots) ? s.shots : [];

  const seenTexts = new Set();
  const seenDirs = new Set();
  const items = [];

  for (const ev of rawEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const at = parseAt(ev.at);
    if (at == null) continue;
    let kind;
    let label;
    let text;
    if (ev.failed === true) {
      kind = 'error';
      label = '⚠ 误：';
      text = typeof ev.error === 'string' ? ev.error : '';
    } else if (ev.silent === true) {
      kind = 'see';
      label = '👁 看：';
      text = typeof ev.text === 'string' && ev.text ? ev.text : '（本跳静默观察）';
    } else {
      kind = 'say';
      label = '💬 说：';
      text = typeof ev.text === 'string' ? ev.text : '';
    }
    if (typeof ev.text === 'string' && ev.text) seenTexts.add(ev.text);
    if (ev.dir) seenDirs.add(ev.dir);
    if (ev.shotsDir) seenDirs.add(ev.shotsDir);
    items.push({ at, clock: formatClock(at), kind, label, text });
  }

  for (const sh of rawShots) {
    if (!sh || typeof sh !== 'object') continue;
    if (typeof sh.text !== 'string' || !sh.text) continue;
    const at = parseAt(sh.at);
    if (at == null) continue;
    if (seenDirs.has(sh.dir) || seenTexts.has(sh.text)) continue;
    seenDirs.add(sh.dir);
    seenTexts.add(sh.text);
    items.push({ at, clock: formatClock(at), kind: 'see', label: '👁 看：', text: sh.text });
  }

  const lastText = typeof w.lastText === 'string' ? w.lastText : '';
  if (lastText) {
    let lastSay = null;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i].kind === 'say') { lastSay = items[i]; break; }
    }
    if (!lastSay || lastSay.text !== lastText) {
      const baseAt = items.length ? items[items.length - 1].at : 0;
      items.push({ at: baseAt, clock: formatClock(baseAt), kind: 'say', label: '💬 说：', text: lastText });
    }
  }

  const rawLumine = Array.isArray(lumineMilestones) ? lumineMilestones : [];
  for (const lm of rawLumine) {
    if (!lm || typeof lm !== 'object') continue;
    const at = parseAt(lm.ts ?? lm.at);
    if (at == null) continue;
    const summary = typeof lm.summary === 'string' && lm.summary.trim() ? lm.summary.trim() : String(lm.kind || 'action');
    const isErr = lm.kind === 'error' || lm.kind === 'stuck_detected';
    items.push({
      at,
      clock: formatClock(at),
      kind: isErr ? 'error' : 'do',
      label: isErr ? '⚠ 误：' : '⚡ 做：',
      text: summary,
    });
  }

  items.sort((a, b) => a.at - b.at);
  return items.slice(-40);
}

const LUMINE_MODE_META = Object.freeze([
  { id: 'watch_only', label: '仅视觉陪看' },
  { id: 'takeover', label: '实时操作接管' },
  { id: 'confirm_sensitive', label: '敏感操作需确认' },
]);

function formatLumineComputeSummary(lumineStatus) {
  const st = lumineStatus && typeof lumineStatus === 'object' ? lumineStatus : null;
  if (!st) {
    return { tone: 'muted', text: '小脑：待连接 · 双 3080 遥测等待中', modeLabel: '仅视觉陪看' };
  }
  const modeMap = { watch_only: '仅视觉陪看', takeover: '实时操作接管', confirm_sensitive: '敏感操作需确认' };
  const tierMap = {
    TIER_A_COEXIST: 'A档·共存',
    TIER_B_GPU1_DEDICATED: 'B档·GPU1独占',
    TIER_C_FAIL_CLOSED: 'C档·Fail-Closed',
  };
  const r8085Map = { running: ':8085运行', paused: ':8085已挂起', resuming: ':8085恢复中', degraded: ':8085降级' };
  const c = st.compute && typeof st.compute === 'object' ? st.compute : {};
  const g0 = c.gpu0 && typeof c.gpu0 === 'object' ? c.gpu0 : null;
  const g1 = c.gpu1 && typeof c.gpu1 === 'object' ? c.gpu1 : null;
  const g0Txt = g0 ? `GPU0 ${Math.round(Number(g0.usedMiB || 0) / 1024 * 10) / 10}/${Math.round(Number(g0.totalMiB || 0) / 1024)}G` : 'GPU0 —';
  const g1Txt = g1 ? `GPU1 ${Math.round(Number(g1.usedMiB || 0) / 1024 * 10) / 10}/${Math.round(Number(g1.totalMiB || 0) / 1024)}G` : 'GPU1 —';
  const tierTxt = tierMap[c.tier] || String(c.tier || '待测');
  const r8085Txt = r8085Map[c.resident8085State] || ':8085未知';
  const lockTxt = st.lockedWindow && (st.lockedWindow.title || st.lockedWindow.exeName)
    ? ` · 锁窗:${truncateLabel(st.lockedWindow.title || st.lockedWindow.exeName, 14)}`
    : '';
  const pauseTxt = st.emergencyStopped ? ' · 急停锁存' : st.pausedByFocusLoss ? ' · 切出自动暂停' : '';
  const tone = st.emergencyStopped || c.tier === 'TIER_C_FAIL_CLOSED' || c.resident8085State === 'degraded'
    ? 'bad'
    : st.pausedByFocusLoss || c.tier === 'TIER_B_GPU1_DEDICATED'
      ? 'warn'
      : st.effectiveActive
        ? 'ok'
        : 'muted';
  return {
    tone,
    modeLabel: modeMap[st.mode] || '仅视觉陪看',
    text: `${tierTxt} · ${g0Txt} · ${g1Txt} · ${r8085Txt}${lockTxt}${pauseTxt}`,
  };
}

function buildObsViewModel(watchData, shotsData, uiState) {
  const w = watchData && typeof watchData === 'object' ? watchData : {};
  const s = shotsData && typeof shotsData === 'object' ? shotsData : {};
  const u = uiState && typeof uiState === 'object' ? uiState : {};

  const consecutiveFailures = Number.isFinite(Number(w.consecutiveFailures)) ? num(w.consecutiveFailures) : 0;
  const failed = num(w.failed);
  const running = w.running === true;
  const lastError = typeof w.lastError === 'string' && w.lastError ? w.lastError : null;

  const isError = consecutiveFailures >= 3 || (!running && failed > 0) || lastError != null;
  const isWarn = !isError && consecutiveFailures === 2;

  let level;
  let tone;
  if (isError) {
    level = 'error';
    tone = 'bad';
  } else if (isWarn) {
    level = running ? 'live' : 'standby';
    tone = 'warn';
  } else {
    level = running ? 'live' : 'standby';
    tone = running ? 'ok' : 'led';
  }

  const backendRaw = typeof w.captureBackend === 'string' && w.captureBackend ? w.captureBackend : null;
  const backendId = normalizeBackend(w.captureBackend);
  const sourceName = w.sourceName || w.targetName || '';
  let title;
  let detail;
  if (level === 'error') {
    title = '异常停播';
    detail = translateWatchError(lastError || w.reason) || `观察失败已停播（失败 ${failed} 跳）`;
  } else if (level === 'live') {
    title = '自主陪伴进行中';
    detail = sourceName ? `${sourceName} · ${BACKEND_LABEL[backendId]}` : BACKEND_LABEL[backendId];
  } else {
    title = '待预览';
    detail = '请先在「①」选择来源并点「立即抓取预览帧」确认画面与字幕框';
  }

  const activeId = resolveActiveId(w, u);
  const sources = SOURCE_META.map((meta) => {
    const extra = describeSource(meta.id, w, u);
    return { id: meta.id, name: meta.name, active: meta.id === activeId, alive: extra.alive, detail: extra.detail };
  });

  const rawShots = Array.isArray(s.shots) ? s.shots : [];
  // listSeeShots 返回最新在前；按时间戳兜底取最新一条，避免错取最旧的冷启动样本。
  const lastShot = rawShots.length
    ? rawShots.reduce((best, cur) => {
        if (!best) return cur;
        const bt = Date.parse(String(best.at || '')) || 0;
        const ct = Date.parse(String(cur.at || '')) || 0;
        return ct >= bt ? cur : best;
      }, null)
    : null;
  const shotUrl = lastShot && lastShot.dir
    ? `/api/see/shot?dir=${encodeURIComponent(lastShot.dir)}&n=1`
    : null;

  const subtitleOcr = w.subtitleOcr && typeof w.subtitleOcr === 'object' ? w.subtitleOcr : null;
  const audioSlice = w.audioSlice && typeof w.audioSlice === 'object' ? w.audioSlice : null;

  const ocrRegion = subtitleOcr && subtitleOcr.region ? subtitleOcr.region : DEFAULT_OCR_REGION;
  const ocrStyle = computeOcrBoxStyle(ocrRegion);
  const ocrLastLine = subtitleOcr && typeof subtitleOcr.lastLine === 'string' ? subtitleOcr.lastLine : '';

  const motionRaw = w.motion;
  const motionObj = motionRaw && typeof motionRaw === 'object' ? motionRaw : {};
  const motionPulse = !!(
    motionRaw === true ||
    motionObj.active === true ||
    motionObj.significant === true ||
    (typeof motionObj.score === 'number' && motionObj.score > 0)
  );
  const motionScore = typeof motionObj.score === 'number' ? motionObj.score : typeof motionRaw === 'number' ? motionRaw : null;

  const audioAlive = !!(audioSlice && audioSlice.alive);
  const audioEnabled = !!(audioSlice && audioSlice.enabled);
  const audioDetail = audioSlice && typeof audioSlice.detail === 'string' && audioSlice.detail
    ? audioSlice.detail
    : audioEnabled ? '录音中' : '已关闭';
  const audioTone = audioEnabled ? 'ok' : audioAlive ? 'muted' : 'warn';

  const ocrAlive = subtitleOcr ? !!subtitleOcr.alive : null;
  const ocrEnabled = subtitleOcr ? !!subtitleOcr.enabled : false;

  const stage = {
    shotUrl,
    hasFrame: w.hasFrame === true,
    frameAgeMs: optNum(w.frameAgeMs),
    latencyMs: lastShot ? optNum(lastShot.latencyMs) : null,
    blackFrames: lastShot && Array.isArray(lastShot.blackFrames) ? lastShot.blackFrames.length : 0,
    frozenFrames: lastShot && Array.isArray(lastShot.frozenFrames) ? lastShot.frozenFrames.length : 0,
    backend: backendId,
    backendLabel: BACKEND_LABEL[backendId],
    region: typeof w.region === 'string' ? w.region : typeof s.region === 'string' ? s.region : '',
    cropLabel: typeof s.cropLabel === 'string' && s.cropLabel ? s.cropLabel : typeof s.crop === 'string' ? s.crop : '',
  };

  const ocr = {
    visible: u.showOcrOverlay === false ? false : true,
    style: ocrStyle,
    label: `OCR 字幕采样带 (${ocrStyle.width}×${ocrStyle.height})`,
    lastLine: ocrLastLine,
  };

  const telemetry = {
    audio: { alive: audioAlive, enabled: audioEnabled, detail: audioDetail, tone: audioTone },
    ocr: { alive: ocrAlive, enabled: ocrEnabled, lastLine: ocrLastLine, tone: subtitleOcr && ocrEnabled ? 'ok' : 'muted' },
    motion: { pulse: motionPulse, score: motionScore, tone: motionPulse ? 'led' : 'muted' },
    vrr: { mode: typeof w.vrrMode === 'string' && w.vrrMode ? w.vrrMode : 'standard', tone: 'muted' },
  };

  return {
    status: {
      level,
      tone,
      warn: isWarn,
      title,
      detail,
      remainMs: optNum(w.remainMs),
      sourceName,
      retryable: level === 'error',
    },
    sources,
    stage,
    ocr,
    telemetry,
    feed: mergeWatchFeed(w, s, u.lumineStatus && Array.isArray(u.lumineStatus.milestones) ? u.lumineStatus.milestones : []),
    lumine: formatLumineComputeSummary(u.lumineStatus),
    counts: {
      total: num(w.total),
      said: num(w.said),
      silent: num(w.silent),
      failed,
      consecutiveFailures,
    },
    captureBackend: backendId,
    captureBackendRaw: backendRaw,
    subtitleOcr,
    audioSlice,
    lastError,
    consecutiveFailures,
  };
}

const POLL_MS = 1500;

/* W217-D：OBS 风格实时预览节奏（W229-D 起优先原生 MJPEG 视频流，回退时才走单帧快速轮询）。 */
const LIVE_PREVIEW_OK_DELAY_MS = 150;
const LIVE_PREVIEW_ERR_DELAY_MS = 3000;
const LIVE_PREVIEW_LOAD_TIMEOUT_MS = 7500;
const LIVE_PREVIEW_MAX_WIDTH = 640;
/* W229-D：浏览器原生 multipart 视频流的目标帧率（服务端 /api/see/stream 按此限速）。 */
const LIVE_PREVIEW_STREAM_FPS = 5;
/* W229-D：连续两次连不上视频流即降级单帧轮询；首帧 2s 无响应按一次失败处理。 */
const LIVE_PREVIEW_STREAM_MAX_FAILS = 3;
const LIVE_PREVIEW_STREAM_FIRST_FRAME_MS = 12000;

/* 当前 ctx 注入到模块级闭包供按钮回调取用；render/update 时刷新，按页隔离。 */
let ctxRef = null;

/* W219-C：陪看不再限时——不渲染时长下拉框，固定 0 = 持续运行，
   直到手动「停止陪看」或 VIVIAN 主动停播（服务端 durationMs=0 直返，不做上限夹取）。 */
const DEFAULT_DURATION_MS = 0;

const VRR_OPTIONS = [
  { label: '标准', mode: 'standard' },
  { label: '积极', mode: 'active' },
  { label: '省电', mode: 'power-save' },
];

/* ================================================================== */
/* 既有后端交互（函数名与调用路径保持不变，其他模块可能依赖）            */
/* ================================================================== */

/**
 * 签一次性 see 族 token（与 plugins/_shared/actions.js 同一条 /api/tokens 链路）。
 * token 只在局部变量持有、用完即丢；不进 localStorage、不留模块级残留。
 */
async function signSeeToken(ctx) {
  try {
    const tokenRes = await ctx.api.post('/api/tokens', { pluginId: ctx && ctx.tokenPlugin, action: 'see' });
    if (tokenRes && tokenRes.ok !== false && typeof tokenRes.token === 'string') return tokenRes.token;
  } catch {
    /* 取令牌失败按 token_failed 走 */
  }
  return null;
}

/** 受控 POST（同源相对路径 + 一次性 token）；失败一律 resolve 成 {ok:false,error}，不抛。 */
async function postSeeWrite(ctx, path, body, timeoutMs) {
  const token = await signSeeToken(ctx);
  if (!token) return { ok: false, error: 'token_failed' };
  try {
    return await ctx.api.post(path, body || {}, {
      token,
      timeoutMs,
      passthroughErrors: true,
    });
  } catch {
    return { ok: false, error: 'request_failed' };
  }
}

/**
 * 陪看问答：带一次性 token 打 POST /api/see/ask。
 * source 只是「问的是哪块屏」的说明字段；真正的画面由桥按当前陪看轮取。
 */
async function postSeeAsk(ctx, question, source) {
  const body = { question };
  if (source) body.source = source;
  return postSeeWrite(ctx, '/api/see/ask', body, 45_000);
}

/* ================================================================== */
/* 纯辅助（不碰 DOM 之外的副作用）                                      */
/* ================================================================== */

function fmtClock(ms) {
  const n = Math.max(0, Number(ms) || 0);
  const total = Math.floor(n / 1000);
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return mm + ':' + ss;
}

/** mm:ss 或 hh:mm:ss → 毫秒；空串当 0；形状不合返回 null（调用方提示重填）。 */
function parseClockMs(text) {
  const s = String(text == null ? '' : text).trim();
  if (!s) return 0;
  if (!/^\d{1,2}:\d{2}(?::\d{2})?$/.test(s)) return null;
  const parts = s.split(':').map((x) => Number(x));
  const sec = parts.length === 3
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts[0] * 60 + parts[1];
  return sec * 1000;
}

/** 客户端先挡一道：协议头 / .. 穿越 / 非盘符绝对路径；服务端仍会再校验一次。 */
function looksLikeLocalMediaPath(text) {
  const s = String(text || '').trim();
  if (!s) return '片源路径不能为空';
  if (/[a-z][a-z0-9+.-]*:\/\//i.test(s)) return '只填本机路径，不要 http(s) / file:// 这类地址';
  if (!/^[A-Za-z]:[\\/]/.test(s)) return '要盘符绝对路径，如 J:\\影库\\电影.mkv';
  if (/(^|[\\/])\.\.([\\/]|$)/.test(s)) return '路径里不能有 ..';
  return '';
}

/** tone（ok/warn/bad/led/muted）→ 修饰类名。 */
function toneClass(tone) {
  switch (tone) {
    case 'ok': return 'is-ok';
    case 'warn': return 'is-warn';
    case 'bad': return 'is-bad';
    case 'led': return 'is-led';
    default: return 'is-muted';
  }
}

/** 当前锁定目标：未锁定任何显示器/窗口时返回 null。 */
function currentWatchTarget(state) {
  if (state.targetKind === 'window' && Number(state.hwnd) > 0) {
    return { targetKind: 'window', hwnd: Number(state.hwnd), windowTitle: state.windowTitle || '' };
  }
  if (Number.isInteger(state.monitorIndex)) {
    return { targetKind: 'monitor', monitorIndex: state.monitorIndex };
  }
  return null;
}

/**
 * W229-D：把当前正在播放的视频帧定格成静态 JPEG data URL（离屏 canvas 一次绘制）。
 * 未解码完成 / 尺寸为 0 / 跨源污染 / 无 DOM 等任何异常一律静默返回空串，调用方保持原画面。
 */
function captureFrozenPreviewDataUrl(imgEl) {
  try {
    if (!imgEl || imgEl.complete !== true) return '';
    if (!(imgEl.naturalWidth > 0) || !(imgEl.naturalHeight > 0)) return '';
    const canvas = document.createElement('canvas');
    canvas.width = imgEl.naturalWidth;
    canvas.height = imgEl.naturalHeight;
    const g = canvas.getContext('2d');
    if (!g) return '';
    g.drawImage(imgEl, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
    return typeof dataUrl === 'string' && dataUrl.startsWith('data:image/') ? dataUrl : '';
  } catch {
    return ''; /* 定格失败不抛：交给上一张好帧 / 单次抓帧兜底 */
  }
}

/** W229-D：本地桌面源连续 MJPEG 视频流 URL（浏览器原生 multipart 解码，零逐帧 JS 定时器）。 */
function buildLiveStreamUrl(state) {
  const params = new URLSearchParams();
  params.set('source', 'local');
  params.set('maxWidth', String(LIVE_PREVIEW_MAX_WIDTH));
  params.set('fps', String(LIVE_PREVIEW_STREAM_FPS));
  const target = currentWatchTarget(state);
  if (target && typeof target === 'object') {
    for (const key of ['targetKind', 'monitorIndex', 'hwnd']) {
      const val = target[key];
      if (val != null && String(val).trim() !== '') params.set(key, String(val).trim());
    }
  }
  params.set('t', String(Date.now()));
  return '/api/see/stream?' + params.toString();
}

/** 拼 watch 请求体：原 extra（source 等）+ 当前目标 + 时长（0 = 持续到手动停止）。 */
function watchBodyWithTarget(state, extra) {
  const target = currentWatchTarget(state);
  return target
    ? { ...(extra || {}), ...target, durationMs: state.durationMs }
    : { ...(extra || {}), durationMs: state.durationMs };
}

function monitorLabelOf(m) {
  const w = Number(m.width) || 0;
  const h = Number(m.height) || 0;
  const size = w && h ? `（${w}×${h}${m.primary === true ? ' · 主' : ''}）` : '';
  return m.name || `显示器 ${Number(m.index) + 1}${size}`;
}

/* ================================================================== */
/* 状态容器（挂在 root.__seeState，按页实例隔离）                        */
/* ================================================================== */

function createState(root) {
  return {
    root,
    watch: null,
    shots: null,
    lumineStatus: null,
    desktopStatus: null,
    controlMode: 'watch',
    feedFilter: 'all',
    lumineEs: null,
    lumineKeyHandler: null,
    timer: null,
    busy: false,
    /* W217-D：实时预览代次（stop/重开自增，在途帧按代次作废）+ 双缓冲换帧序号 + 控制器句柄。 */
    _liveEpoch: 0,
    _previewSwapSeq: 0,
    livePreview: null,

    /* 本地 UI 态（不入参后端）。activeSource 留空：开局跟随后端真源，避免硬编码 'monitor' 遮盖实际采集源。 */
    uiState: {
      activeSource: '',
      userSelectedSource: false,
      showOcrOverlay: true,
      /* 默认静止预览（零抓屏、零 DWM 开销）；用户点「预览：实时」才拉 5fps/640px 低开销流。 */
      previewMode: 'still',
      previewModeManual: false,
      /* W218-B：下拉/输入框的实时选中值，每帧由 collectLiveUiState 覆盖后再进 buildObsViewModel。 */
      monitorId: '',
      monitorLabel: '',
      hwnd: '',
      windowTitle: '',
      cinemaPath: '',
    },
    /* 上一次从后端 watch 读到的源 ID（用于区分"后端真切换"与"用户刚点了一下"）。 */
    lastWatchSourceId: '',
    /* 当前显示器名（来源行 detail 用；随 monitorSelect 与后端快照更新）。 */
    monitorLabel: '',

    /* 捕获目标枚举与选择。 */
    monitors: [],
    windows: [],
    targetKind: 'monitor',
    monitorIndex: null,
    windowTitle: '',
    hwnd: 0,
    durationMs: DEFAULT_DURATION_MS,

    /* ---- 节点引用 ---- */
    banner: null,
    bannerLed: null,
    bannerTitle: null,
    bannerDetail: null,
    bannerRetry: null,

    stage: null,
    previewImg: null,
    previewEmpty: null,
    previewEmptyNote: null,
    ocrBox: null,
    ocrTag: null,
    hudSource: null,
    hudLatency: null,
    hudFrames: null,

    sourceList: null,
    sourceNote: null,
    backendBadge: null,
    monitorSelect: null,
    windowSelect: null,
    cinemaForm: null,
    cinemaFile: null,
    cinemaSub: null,
    cinemaStart: null,
    cinemaName: null,
    cinemaNote: null,

    audioRow: null,
    audioValue: null,
    ocrRow: null,
    ocrValue: null,
    ocrToggle: null,
    motionRow: null,
    motionValue: null,
    vrrSelect: null,

    startBtn: null,
    stopBtn: null,
    shotBtn: null,
    askInput: null,
    askBtn: null,
    askNote: null,
    feedList: null,
  };
}

/* ================================================================== */
/* 取数                                                                */
/* ================================================================== */

async function fetchSnapshot(ctx) {
  const [shots, watch] = await Promise.all([
    ctx.api.get('/api/see/shots').catch(() => null),
    ctx.api.get('/api/see/watch?diary=1').catch(() => null),
  ]);
  return { shots, watch };
}

/* ================================================================== */
/* DOM 拼装                                                            */
/* ================================================================== */

/** 受控按钮：span[role=button]，选中/警示态只挂公共修饰类，不自造样式。 */
function pseudoButton(ui, text, className, onClick) {
  const node = ui.el('span', className || 'opt-btn is-ghost', text);
  node.role = 'button';
  node.tabIndex = 0;
  const fire = (event) => {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    onClick();
  };
  node.addEventListener('click', fire);
  node.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') fire(event);
  });
  return node;
}

function buildBanner(ui, state) {
  const banner = ui.el('div', 'see-obs-banner');
  banner.dataset.wf = 'plain-row';
  const led = ui.el('span', 'obs-led');
  const title = ui.el('span', 'see-obs-banner__title');
  const detail = ui.el('span', 'see-obs-banner__detail');
  const retry = pseudoButton(ui, '重试启动', 'see-obs-btn is-ghost', () => {
    void startWatch(ctxRef, state);
  });
  retry.hidden = true;

  /* W218-B：预览模式按钮从舞台内部移出，挂到顶部状态条末尾（banner 右侧），舞台四角 HUD 零重叠。 */
  const livePreview = createLivePreviewController(state, {
    fetchFrameUrl: () => captureLiveFrameUrl(ctxRef, state),
    /* 静默降级：轮询失败只留控制台，不写 note、不清空 previewImg。 */
    onError: (err) => console.warn('[see] 实时预览暂不可用：' + ((err && err.message) || '连接中断')),
  });
  state.livePreview = livePreview;

  banner.appendChild(led);
  banner.appendChild(title);
  banner.appendChild(detail);
  banner.appendChild(retry);
  banner.appendChild(livePreview.button);
  state.banner = banner;
  state.bannerLed = led;
  state.bannerTitle = title;
  state.bannerDetail = detail;
  state.bannerRetry = retry;
  return banner;
}

/**
 * W217-D / W219-C / W222-C / W229-D OBS 风格「预览：实时 / 预览：静止」控制器。
 * - 默认 'live'：本地桌面源直接把 img.src 指向 /api/see/stream 的 MJPEG 视频流（浏览器原生解码，零逐帧 JS）；
 * - cinema / peer 或流连续两次连不上：平滑降级到 150ms 单帧兼容轮询，画面不断；
 * - 切 'still' / 页面隐藏：把当前视频帧经离屏 canvas 定格成静态图并置换 src，浏览器随即关闭 MJPEG socket；
 * - 换屏 / 换窗口 / 换来源：live 调 syncTarget() 立刻切新目标，still 只做一次单帧抓取。
 * - root 脱离 DOM 自停；面板卸载调 stop()。
 */

/**
 * W222-C：拼零 Token 的二进制预览 URL（优先 /api/see/preview；useFallbackPath 时走 GET /api/see?want=preview）。
 */
function buildLivePreviewBinaryUrl(state, useFallbackPath = false) {
  const params = new URLSearchParams();
  if (useFallbackPath) params.set('want', 'preview');
  params.set('source', backendSourceOf(state));
  params.set('maxWidth', String(LIVE_PREVIEW_MAX_WIDTH));
  const target = currentWatchTarget(state);
  if (target && typeof target === 'object') {
    for (const key of ['targetKind', 'monitorIndex', 'hwnd']) {
      const val = target[key];
      if (val != null && String(val).trim() !== '') params.set(key, String(val).trim());
    }
  }
  params.set('t', String(Date.now()));
  return (useFallbackPath ? '/api/see' : '/api/see/preview') + '?' + params.toString();
}

/**
 * W222-C：直连二进制预览，用原生 Image() 离屏解码（免 POST /api/tokens、免 Base64 JSON）。
 * 先用 fetch 取字节并转 objectURL（同一 URL 只走一次网络），再由 Image() 确认解码成功；
 * /api/see/preview 未挂载（404）时自动切 GET /api/see?want=preview 重试一次。
 * @returns {Promise<{ ok: boolean, url?: string, latencyMs: number, stale?: boolean, error?: string }>}
 */
async function loadBinaryFrameViaImage(state, isStale) {
  const t0 = Date.now();
  /* 本会话已确认二进制端点不可用（服务端 W222-B 未上线）⇒ 直接回落，不再每帧打 404。 */
  if (state._livePreviewBinaryUnsupported === true) {
    return { ok: false, latencyMs: 0, error: 'binary_unsupported' };
  }
  const staleNow = () => (typeof isStale === 'function' ? isStale() : false);
  const tries = state._livePreviewFallbackPath === true ? [true] : [false, true];
  let lastError = 'load_error';
  let permanent = false;

  for (const useFallbackPath of tries) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), LIVE_PREVIEW_LOAD_TIMEOUT_MS) : null;
    let objectUrl = '';
    let keep = false;
    try {
      const res = await fetch(buildLivePreviewBinaryUrl(state, useFallbackPath), {
        method: 'GET',
        cache: 'no-store',
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (!res.ok) {
        lastError = 'http_' + res.status;
        /* 路由未挂载 / 要求令牌 ⇒ 记住回落路径，后续帧先走 GET 兼容口，再不行用 POST 老链路。 */
        if (res.status === 404 || res.status === 405 || res.status === 401 || res.status === 403) {
          state._livePreviewFallbackPath = true;
          permanent = true;
        }
        continue;
      }
      const blob = await res.blob();
      if (!blob || blob.size < 256) { lastError = 'empty_frame'; continue; }
      objectUrl = URL.createObjectURL(blob);
      const decoded = await new Promise((resolve) => {
        const probe = new Image();
        probe.decoding = 'async';
        probe.onload = () => resolve(probe.naturalWidth > 0);
        probe.onerror = () => resolve(false);
        probe.src = objectUrl;
      });
      if (!decoded) { lastError = 'decode_failed'; continue; }
      if (staleNow()) {
        return { ok: false, stale: true, latencyMs: Date.now() - t0 };
      }
      keep = true;
      return { ok: true, url: objectUrl, latencyMs: Date.now() - t0 };
    } catch (err) {
      lastError = err && err.name === 'AbortError' ? 'timeout' : 'network_error';
    } finally {
      if (timer) clearTimeout(timer);
      if (objectUrl && !keep) {
        try { URL.revokeObjectURL(objectUrl); } catch { /* 已释放 */ }
      }
    }
    if (useFallbackPath === true) break; /* 兼容口也失败：收手，交上层回落 POST */
  }

  /* 两个 GET 口都被服务端拒绝（路由未挂载 / 要令牌）⇒ 本会话固定走 POST 老链路，避免 404 刷屏。 */
  if (permanent) state._livePreviewBinaryUnsupported = true;
  return { ok: false, latencyMs: Date.now() - t0, error: lastError };
}

/** W222-C：换入新帧后接管 objectURL 生命周期，释放上一帧（避免 blob 泄漏）。 */
function adoptLiveFrameObjectUrl(state, url) {
  if (!url || String(url).slice(0, 5) !== 'blob:') return;
  const prev = state._liveFrameObjectUrl;
  state._liveFrameObjectUrl = url;
  if (prev && prev !== url) {
    try { URL.revokeObjectURL(prev); } catch { /* 已释放 */ }
  }
}

function createLivePreviewController(state, { fetchFrameUrl, onError } = {}) {
  state.uiState = state.uiState || {};
  if (state.uiState.previewMode !== 'live') state.uiState.previewMode = 'still';

  const ui = state.ui;
  let timer = null;
  let visHandler = null;
  let badge = '';
  /* W229-D：视频流状态机 idle | connecting | streaming | fallback | reconnecting，只影响按钮文案与调度。 */
  let streamState = 'idle';
  let streamFailures = 0;

  function renderBtn() {
    const isLive = state.uiState.previewMode === 'live';
    const label = formatPreviewModeLabel(isLive ? 'live' : 'still', isLive ? streamState : 'idle');
    btn.textContent = label + (isLive && badge ? ' · ' + badge : '');
    btn.setAttribute('aria-pressed', String(isLive));
    btn.classList.toggle('is-active', isLive);
  }

  /* W222-C：轻量角标只落在「预览」按钮后缀，绝不污染 askNote / 错误横幅。 */
  function setBadge(text) {
    const next = String(text || '');
    if (next === badge) return;
    badge = next;
    renderBtn();
  }

  function clearStreamTimers() {
    if (state._streamProbeTimer) { clearTimeout(state._streamProbeTimer); state._streamProbeTimer = null; }
    if (state._streamRetryTimer) { clearTimeout(state._streamRetryTimer); state._streamRetryTimer = null; }
  }

  /* W229-D：撤掉流监听与超时探针（避免 syncTarget / 切模式时监听器叠加）。 */
  function detachStreamListeners() {
    const img = state.previewImg;
    if (img && state._streamLoadHandler) img.removeEventListener('load', state._streamLoadHandler);
    if (img && state._streamErrorHandler) img.removeEventListener('error', state._streamErrorHandler);
    state._streamLoadHandler = null;
    state._streamErrorHandler = null;
    clearStreamTimers();
  }

  function stop() {
    state._liveEpoch = (state._liveEpoch || 0) + 1; /* 作废在途帧：still 之后不再有任何回包换帧 */
    state._liveRunning = false;
    state._streamingPreview = false;
    if (timer) { clearTimeout(timer); timer = null; }
    detachStreamListeners();
    if (visHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', visHandler);
      visHandler = null;
    }
  }

  function schedule(delayMs) {
    if (state.uiState.previewMode !== 'live') return;
    if (state._streamingPreview === true) return; /* 流在跑时不排单帧轮询 */
    if (!state.root || !state.root.isConnected) { stop(); return; }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { void tick(); }, Math.max(0, Number(delayMs) || 0));
  }

  /* 串行单帧：上帧彻底落定后才返回，调度由 schedule 负责，永不并发。 */
  async function tick() {
    timer = null;
    if (state.uiState.previewMode !== 'live') return;
    if (state._streamingPreview === true) return;
    if (!state.root || !state.root.isConnected) { stop(); return; }
    if (typeof document !== 'undefined' && document.hidden) return; /* 后台挂起，等 visibilitychange 补一帧 */
    if (state.busy) { schedule(LIVE_PREVIEW_OK_DELAY_MS); return; } /* 手动写动作优先，绝不同时抓帧 */
    const epoch = state._liveEpoch;
    const stale = () => epoch !== state._liveEpoch || state.uiState.previewMode !== 'live';
    const t0 = Date.now();
    let ok = false;
    try {
      const bin = await loadBinaryFrameViaImage(state, stale);
      if (stale()) return;
      if (bin && bin.ok && bin.url) {
        ok = await swapPreviewImageSmooth(state, bin.url, { manual: false });
        if (ok) {
          adoptLiveFrameObjectUrl(state, bin.url);
          if (state.previewImg) state.previewImg.dataset.livePreview = '1'; /* W222-C：实时帧不许被归档帧覆盖 */
        }
      } else {
        /* 兼容旧链路：二进制端点不可用时回落 POST /api/see {want:'preview'}（W222-B 上线前画面不断）。 */
        const url = await fetchFrameUrl();
        if (stale()) return;
        if (url) {
          ok = await swapPreviewImageSmooth(state, url, { manual: false });
          if (ok && state.previewImg) state.previewImg.dataset.livePreview = '1';
        }
      }
    } catch (err) {
      ok = false;
      if (typeof onError === 'function') onError(err);
      else console.warn('[see] live preview failed:', (err && err.message) || err);
    }
    if (stale()) return;
    streamState = ok ? 'fallback' : 'reconnecting';
    setBadge(ok ? (Date.now() - t0) + 'ms' : '重连中');
    renderBtn();
    schedule(ok ? LIVE_PREVIEW_OK_DELAY_MS : LIVE_PREVIEW_ERR_DELAY_MS);
  }

  /* W229-D：换流前把当前画面定格成静态图垫着，避免 MJPEG 重连瞬间闪黑。 */
  function freezeCurrentDisplayedFrame() {
    const img = state.previewImg;
    if (!img) return;
    const cur = String(img.getAttribute('src') || '');
    const frozen = captureFrozenPreviewDataUrl(img);
    if (frozen) {
      img.src = frozen;
      state._lastGoodSrc = frozen;
      img.hidden = false;
      img.style.display = 'block';
      if (state.previewEmpty) state.previewEmpty.hidden = true;
      return;
    }
    if (cur && cur.indexOf('/api/see/stream') !== 0) state._lastGoodSrc = cur;
  }

  /* W229-D：本地可流源 —— img.src 直指 multipart 视频流，首帧到达即标 streaming。 */
  function startStream() {
    const img = state.previewImg;
    if (!img) return false;
    const epoch = state._liveEpoch;
    const alive = () => epoch === state._liveEpoch && state.uiState.previewMode === 'live';
    state._streamingPreview = true;
    streamState = 'connecting';
    streamFailures = 0;
    renderBtn();
    img.dataset.livePreview = '1';
    delete img.dataset.manualPreview;
    img.hidden = false;
    img.style.display = 'block';
    if (state.previewEmpty) state.previewEmpty.hidden = true;

    const onLoad = () => {
      if (!alive() || !(img.naturalWidth > 0)) return;
      streamState = 'streaming';
      setBadge('');
      renderBtn();
    };
    const onFail = () => {
      if (!alive() || state._streamingPreview !== true) return;
      streamFailures += 1;
      if (streamFailures >= LIVE_PREVIEW_STREAM_MAX_FAILS) {
        /* 连续两次连不上（路由未挂 / 非 local 源 / 断流）：平滑落回 150ms 单帧兼容轮询。 */
        state._streamingPreview = false;
        clearStreamTimers();
        streamState = 'fallback';
        setBadge('');
        if (typeof onError === 'function') onError(new Error('stream_unavailable'));
        renderBtn();
        schedule(0);
        return;
      }
      streamState = 'reconnecting';
      setBadge('重连中');
      if (state._streamRetryTimer) clearTimeout(state._streamRetryTimer);
      state._streamRetryTimer = setTimeout(() => {
        if (!alive() || state._streamingPreview !== true) return;
        if (state._streamProbeTimer) clearTimeout(state._streamProbeTimer);
        state._streamProbeTimer = setTimeout(() => {
          if (!alive() || state._streamingPreview !== true || streamState === 'streaming') return;
          onFail();
        }, LIVE_PREVIEW_STREAM_FIRST_FRAME_MS);
        img.src = buildLiveStreamUrl(state);
      }, 1200);
    };

    state._streamLoadHandler = onLoad;
    state._streamErrorHandler = onFail;
    img.addEventListener('load', onLoad);
    img.addEventListener('error', onFail);
    if (state._streamProbeTimer) clearTimeout(state._streamProbeTimer);
    /* 服务端没有 MJPEG 响应时 load / error 都可能不来：首帧超时按一次失败处理。 */
    state._streamProbeTimer = setTimeout(() => {
      if (!alive() || state._streamingPreview !== true || streamState === 'streaming') return;
      onFail();
    }, LIVE_PREVIEW_STREAM_FIRST_FRAME_MS);
    img.src = buildLiveStreamUrl(state);
    return true;
  }

  /* W229-D：页面隐藏 —— 定格当前帧并断流（:3100 侧随即关 ffmpeg），回前台由 visibilitychange 重拉。 */
  function pauseStream() {
    const img = state.previewImg;
    state._streamingPreview = false;
    state._liveRunning = false;
    state._liveEpoch = (state._liveEpoch || 0) + 1;
    if (timer) { clearTimeout(timer); timer = null; }
    detachStreamListeners();
    streamState = 'idle';
    if (!img) return;
    const cur = String(img.getAttribute('src') || '');
    const frozen = captureFrozenPreviewDataUrl(img);
    if (frozen) {
      img.src = frozen;
      state._lastGoodSrc = frozen;
      return;
    }
    if (cur.indexOf('/api/see/stream') === 0) {
      img.removeAttribute('src');
      img.hidden = true;
      img.style.display = 'none';
    }
  }

  /* W229-D：切静止 —— 定格当前视频帧为静态图并置换 src，浏览器随即关闭 MJPEG socket。 */
  function freezeAndDetachStream() {
    const img = state.previewImg;
    stop();
    streamState = 'idle';
    if (!img) return false;
    const cur = String(img.getAttribute('src') || '');
    const isBlob = cur.startsWith('blob:');
    const frozen = captureFrozenPreviewDataUrl(img);
    let keep = frozen || (cur.startsWith('data:') || isBlob ? cur : '');
    if (isBlob && keep !== cur) {
      try { URL.revokeObjectURL(cur); } catch { /* 已释放 */ }
      state._liveFrameObjectUrl = '';
    }
    if (!keep && state._lastGoodSrc) keep = state._lastGoodSrc;
    if (keep) {
      img.src = keep;
      state._lastGoodSrc = keep;
      state.shotUrl = '';
      img.dataset.manualPreview = '1';
      delete img.dataset.livePreview;
      img.hidden = false;
      img.style.display = 'block';
      if (state.previewEmpty) state.previewEmpty.hidden = true;
      return true;
    }
    /* 一条帧都还没有：断流后交单次抓帧，绝不启动后台轮询。 */
    img.removeAttribute('src');
    img.hidden = true;
    img.style.display = 'none';
    if (state.previewEmpty) state.previewEmpty.hidden = false;
    return false;
  }

  /* still 且没有可定格帧时：只发一次单帧预览，不启动轮询。 */
  async function refreshStillFrameOnce() {
    if (typeof fetchFrameUrl !== 'function') return;
    try {
      const url = await fetchFrameUrl();
      if (!url || state.uiState.previewMode !== 'still') return;
      await swapPreviewImageSmooth(state, url, { manual: true });
    } catch (err) {
      if (typeof onError === 'function') onError(err);
    }
  }

  function startLive() {
    stop();
    state._liveRunning = true;
    if (typeof document !== 'undefined') {
      visHandler = () => {
        if (state.uiState.previewMode !== 'live') return;
        if (document.hidden) { pauseStream(); return; }
        startLive();
      };
      document.addEventListener('visibilitychange', visHandler);
    }
    const activeId = normalizeSourceId(state.uiState.activeSource, 'monitor');
    if (isStreamableObsSource(activeId, state.targetKind)) {
      freezeCurrentDisplayedFrame();
      if (startStream()) return;
    }
    state._streamingPreview = false;
    streamState = 'fallback';
    renderBtn();
    schedule(0);
  }

  function setMode(mode) {
    state.uiState.previewMode = mode === 'live' ? 'live' : 'still';
    state.uiState.previewModeManual = true;
    setBadge('');
    if (state.uiState.previewMode === 'live') {
      startLive();
      return;
    }
    /* W229-D：切静止即定格当前视频帧并彻底断开 /api/see/stream 连接。 */
    const kept = freezeAndDetachStream();
    renderBtn();
    if (!kept) void refreshStillFrameOnce();
  }

  /* W229-D：换屏 / 换窗口 / 换来源后由外部调用：live 立刻切到新目标，still 保持静态不动。 */
  function syncTarget() {
    if (state.uiState.previewMode !== 'live') return;
    startLive();
  }

  /* W219-C：挂载后按当前模式补启动（render 时根节点还未入文档，tick 会立刻自停）。 */
  function ensureStarted() {
    if (state.uiState.previewMode !== 'live') return;
    if (!state.root || !state.root.isConnected) return;
    if (state._liveRunning === true) return;
    startLive();
  }

  const btn = ui.el('button', 'see-obs-btn is-ghost see-obs-preview-mode', '预览：静止');
  btn.type = 'button';
  btn.dataset.role = 'preview-mode-toggle';
  btn.addEventListener('click', () => {
    setMode(state.uiState.previewMode === 'live' ? 'still' : 'live');
  });

  renderBtn();
  return { button: btn, setMode, stop, ensureStarted, syncTarget, getMode: () => state.uiState.previewMode };
}

function buildStage(ui, state) {
  const stage = ui.el('div', 'see-obs-stage');
  stage.dataset.wf = 'frame';
  stage.style.flex = '1 1 auto';
  stage.style.minHeight = '420px';

  const preview = ui.el('div', 'see-obs-preview');
  preview.style.minHeight = '360px';
  preview.style.aspectRatio = '16 / 9';
  preview.style.maxHeight = '64vh';
  preview.style.width = '100%';
  const img = ui.el('img', 'see-obs-preview__img');
  img.style.width = '100%';
  img.style.height = '100%';
  img.style.objectFit = 'contain';
  img.alt = '自主陪伴实时预览';
  img.hidden = true;
  img.style.display = 'none';
  /* 破图防御：只有 load 确认解码出合法帧才显示；失败/空帧清 src 并隐藏，不暴露裂图 icon。 */
  img.addEventListener('load', () => {
    if (!state.root || !state.root.isConnected) return;
    if (img.naturalWidth > 0) {
      state._lastGoodSrc = img.getAttribute('src') || '';
      img.hidden = false;
      img.style.display = 'block';
    } else {
      img.removeAttribute('src');
      img.hidden = true;
      img.style.display = 'none';
    }
  });
  img.addEventListener('error', () => {
    if (!state.root || !state.root.isConnected) return;
    /* W217-D：新帧解码失败时回退上一张好帧，绝不闪黑。 */
    const lastGood = state._lastGoodSrc || '';
    if (lastGood && (img.getAttribute('src') || '') !== lastGood) {
      img.src = lastGood;
      img.hidden = false;
      img.style.display = 'block';
      return;
    }
    img.removeAttribute('src');
    img.hidden = true;
    img.style.display = 'none';
  });

  const empty = ui.el('div', 'see-obs-preview__empty');
  const emptyNote = ui.el('div', 'see-obs-preview__empty-note', '暂无最近抓帧，可先抓取一帧预检画面与字幕框。');
  const emptyBtn = pseudoButton(ui, '立即抓取预览帧', 'see-obs-btn is-ghost', () => {
    void grabShot(ctxRef, state);
  });
  empty.appendChild(emptyNote);
  empty.appendChild(emptyBtn);

  const ocrBox = ui.el('div', 'see-obs-ocr-box');
  const ocrTag = ui.el('span', 'see-obs-ocr-tag');
  ocrBox.appendChild(ocrTag);

  preview.appendChild(img);
  preview.appendChild(empty);
  preview.appendChild(ocrBox);
  stage.appendChild(preview);

  const hud = ui.el('div', 'see-obs-hud');
  const hudSource = ui.el('span', 'see-obs-hud__source');
  const hudLatency = ui.el('span', 'see-obs-hud__latency');
  const hudFrames = ui.el('span', 'see-obs-hud__frames');
  hud.appendChild(hudSource);
  hud.appendChild(hudLatency);
  hud.appendChild(hudFrames);
  // 一键急停已统一提升到顶部常驻控权栏（.see-obs-topbar），避免与左上分辨率标签重叠
  stage.appendChild(hud);

  state.stage = stage;
  state.previewImg = img;
  state.previewEmpty = empty;
  state.previewEmptyNote = emptyNote;
  state.ocrBox = ocrBox;
  state.ocrTag = ocrTag;
  state.hudSource = hudSource;
  state.hudLatency = hudLatency;
  state.hudFrames = hudFrames;
  return stage;
}

function buildSourcesDock(ui, state) {
  const dock = ui.el('div', 'see-obs-dock see-obs-dock-sources');
  dock.dataset.wf = 'frame';
  dock.appendChild(ui.el('div', 'see-obs-dock__title', '① 选择画面来源'));
  dock.appendChild(ui.el('div', 'see-obs-note', '选择来源后，在②确认预览画面'));

  const list = ui.el('div', 'see-obs-source-list');
  dock.appendChild(list);

  /* 显示器 / 窗口下拉：来源恒为 4 项之一，这里只换「看哪一块」，并把选中值即时并入 uiState。 */
  const selectWrap = ui.el('div', 'see-obs-source-select');
  const monitorSelect = ui.el('select', 'see-obs-source-select__control');
  const windowSelect = ui.el('select', 'see-obs-source-select__control');
  monitorSelect.addEventListener('change', () => {
    const idx = Number(monitorSelect.value);
    const opt = monitorSelect.selectedIndex >= 0 ? monitorSelect.options[monitorSelect.selectedIndex] : null;
    state.targetKind = 'monitor';
    state.hwnd = 0;
    state.windowTitle = '';
    state.monitorIndex = Number.isFinite(idx) ? idx : 0;
    state.uiState.activeSource = 'monitor';
    state.uiState.userSelectedSource = true;
    state.uiState.monitorId = String(monitorSelect.value || '');
    state.uiState.monitorLabel = opt ? String(opt.textContent || '').trim() : '';
    state.uiState.hwnd = '';
    state.uiState.windowTitle = '';
    if (windowSelect) windowSelect.value = '';
    void refresh(state);
    /* W229-D：实时模式立刻切到新屏幕的视频流；静止模式才做单次截帧。 */
    if (state.uiState && state.uiState.previewMode === 'live') state.livePreview?.syncTarget?.();
    else if (typeof refreshPreviewOnce === 'function') void refreshPreviewOnce(ctxRef, state);
  });
  windowSelect.addEventListener('change', () => {
    const val = String(windowSelect.value || '').trim();
    const opt = windowSelect.selectedIndex >= 0 ? windowSelect.options[windowSelect.selectedIndex] : null;
    state.uiState.userSelectedSource = true;
    if (!val) {
      /* 选回「不锁定窗口」：恢复显示器模式，来源行立刻回写当前显示器名。 */
      state.hwnd = 0;
      state.windowTitle = '';
      state.targetKind = 'monitor';
      state.uiState.activeSource = 'monitor';
      state.uiState.hwnd = '';
      state.uiState.windowTitle = '';
    } else {
      state.hwnd = val;
      state.windowTitle = opt ? String(opt.dataset.title || '') : '';
      state.targetKind = 'window';
      state.uiState.activeSource = 'window';
      state.uiState.hwnd = val;
      state.uiState.windowTitle = state.windowTitle;
    }
    /* 先重绘来源行（detail 立即变真），再刷预览。 */
    refresh(state);
    if (val) {
      /* W229-D：实时模式立刻切到新窗口的视频流；静止模式才做单次截帧。 */
      if (state.uiState && state.uiState.previewMode === 'live') state.livePreview?.syncTarget?.();
      else if (typeof refreshPreviewOnce === 'function') void refreshPreviewOnce(ctxRef, state);
    }
  });
  selectWrap.appendChild(monitorSelect);
  selectWrap.appendChild(windowSelect);
  dock.appendChild(selectWrap);
  state.sourceSelectWrap = selectWrap;

  /* 本地影片表单（选中 cinema 源时展开）。 */
  const cinemaForm = ui.el('div', 'see-obs-cinema-form');
  cinemaForm.hidden = true;
  const mkInput = (placeholder, aria) => {
    const input = ui.el('input', 'see-obs-cinema-input');
    input.type = 'text';
    input.placeholder = placeholder;
    input.setAttribute('aria-label', aria);
    return input;
  };
  state.cinemaName = mkInput('片源名称（可选，≤24 字）', 'Cinema 片源名称');
  state.cinemaName.maxLength = 24;
  state.cinemaFile = mkInput('片源本地路径，如 J:\\影库\\电影.mkv', 'Cinema 片源本地路径');
  state.cinemaSub = mkInput('字幕路径（可选，.srt/.ass/.vtt）', 'Cinema 字幕本地路径');
  state.cinemaStart = mkInput('起始 mm:ss（可选，如 12:30）', 'Cinema 起始时间戳');
  state.cinemaStart.maxLength = 8;
  const cinemaSubmit = pseudoButton(ui, '挂载并切到该片源', 'see-obs-btn is-ghost', () => {
    void submitCinema(ctxRef, ui, state);
  });
  state.cinemaNote = ui.el('div', 'see-obs-note');
  cinemaForm.appendChild(state.cinemaName);
  cinemaForm.appendChild(state.cinemaFile);
  /* W218-B：路径一改即回写 uiState 并刷新「本地影片」行 detail，不等 poll、也不整页 refresh（避免清画面）。 */
  const syncCinema = () => { syncCinemaSourceDetail(state); };
  state.cinemaFile.addEventListener('input', syncCinema);
  state.cinemaFile.addEventListener('change', syncCinema);
  cinemaForm.appendChild(state.cinemaSub);
  cinemaForm.appendChild(state.cinemaStart);
  cinemaForm.appendChild(cinemaSubmit);
  cinemaForm.appendChild(state.cinemaNote);
  dock.appendChild(cinemaForm);

  const badge = ui.el('span', 'see-obs-backend-badge');
  const note = ui.el('div', 'see-obs-note');
  dock.appendChild(badge);
  dock.appendChild(note);

  state.sourceList = list;
  state.backendBadge = badge;
  state.sourceNote = note;
  state.monitorSelect = monitorSelect;
  state.windowSelect = windowSelect;
  state.cinemaForm = cinemaForm;
  return dock;
}

function buildMetersDock(ui, state) {
  const dock = ui.el('div', 'see-obs-dock see-obs-dock-meters');
  dock.dataset.wf = 'frame';
  dock.appendChild(ui.el('div', 'see-obs-dock__title', '④ 采集中继与节拍'));

  const mkRow = (label) => {
    const row = ui.el('div', 'see-obs-row');
    row.dataset.wf = 'plain-row';
    const led = ui.el('span', 'obs-led');
    const lab = ui.el('span', 'see-obs-row__label', label);
    const value = ui.el('span', 'see-obs-row__value');
    row.appendChild(led);
    row.appendChild(lab);
    row.appendChild(value);
    dock.appendChild(row);
    return { row, led, value };
  };

  const audio = mkRow('音频切片');
  state.audioRow = audio.row;
  state.audioValue = audio.value;
  audio.row.dataset.tone = 'audio';

  const ocr = mkRow('字幕 OCR');
  state.ocrRow = ocr.row;
  state.ocrValue = ocr.value;
  const ocrToggle = pseudoButton(ui, '框线：显', 'see-obs-btn is-ghost', () => {
    /* W217-D：就地切换框线与文案，绝不 refresh(state) 清画面。 */
    state.uiState.showOcrOverlay = state.uiState.showOcrOverlay === false;
    applyOcrOverlayState(state);
  });
  ocr.row.appendChild(ocrToggle);
  state.ocrToggle = ocrToggle;

  const motion = mkRow('画面运动');
  state.motionRow = motion.row;
  state.motionValue = motion.value;

  /* VRR 节拍档位。 */
  const vrrRow = ui.el('div', 'see-obs-row');
  vrrRow.dataset.wf = 'plain-row';
  vrrRow.appendChild(ui.el('span', 'see-obs-row__label', 'VRR 节拍'));
  const vrrSelect = ui.el('select', 'see-obs-source-select__control');
  VRR_OPTIONS.forEach((opt) => {
    const o = ui.el('option', '', opt.label);
    o.value = opt.mode;
    vrrSelect.appendChild(o);
  });
  vrrSelect.addEventListener('change', () => {
    void submitVrr(ctxRef, state);
  });
  vrrRow.appendChild(vrrSelect);
  dock.appendChild(vrrRow);
  state.vrrSelect = vrrSelect;

  return dock;
}

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  return (v / (1024 * 1024)).toFixed(1) + ' MB';
}

/* W219-C：清理缓存按钮（两段确认）——POST /api/see/cache/clear，成功清空回显并复位非实时非手动画面。 */
function buildClearCacheButton(ui, state) {
  const btn = ui.el('button', 'see-obs-btn is-ghost', '清理缓存');
  btn.type = 'button';
  btn.dataset.role = 'clear-cache';
  const confirm = createInlineConfirm(btn, { confirmText: '再点确认', ttlMs: 4000 });
  confirm.onClick(async () => {
    const res = await postWithWriteGate(ctxRef, {
      pluginId: 'see',
      family: 'see',
      action: 'see',
      url: '/api/see/cache/clear',
      body: {},
      buttonEl: btn,
      lockKey: 'see:cache-clear',
      timeoutMs: 20000,
      busyText: '清理中…',
    });
    if (!res.ok) {
      setNote(state.askNote, false, '清理失败：' + (res.error || '未知错误'));
      return;
    }
    const d = (res.data && res.data.data) || res.data || {};
    const files = Number(d.clearedFiles) || 0;
    const bytes = Number(d.freedBytes) || 0;
    if (state.feedList) state.feedList.replaceChildren();
    const live = state.uiState && state.uiState.previewMode === 'live';
    const manual = state.uiState && state.uiState.previewModeManual === true;
    if (!live && !manual) {
      state.shotUrl = '';
      state._lastGoodSrc = '';
      const img = state.previewImg;
      if (img) {
        img.hidden = true;
        img.style.display = 'none';
        img.removeAttribute('src');
        delete img.dataset.manualPreview;
        delete img.dataset.livePreview;
      }
      if (state.previewEmpty) state.previewEmpty.hidden = false;
    }
    const tail = Number(d.skipped) > 0 ? '（跳过 ' + Number(d.skipped) + ' 项）' : '';
    setNote(state.askNote, true, '已清理 ' + files + ' 帧 / ' + formatBytes(bytes) + tail);
  });
  return btn;
}

function buildModeTopbar(ui, state) {
  const bar = ui.el('div', 'see-obs-topbar');
  const modes = ui.el('div', 'see-obs-topbar__modes');
  const stepLbl = ui.el('span', 'see-obs-note', '② 预览与模式');
  stepLbl.style.fontWeight = '600';
  modes.appendChild(stepLbl);
  const modeDefs = [
    { id: 'watch', label: '只陪看' },
    { id: 'desktop', label: '通用键鼠' },
    { id: 'lumine', label: 'Lumine 2 小脑' },
  ];
  const controlModeBtns = new Map();
  for (const def of modeDefs) {
    const mBtn = ui.el('button', 'see-obs-btn is-ghost', def.label);
    mBtn.type = 'button';
    mBtn.dataset.controlMode = def.id;
    mBtn.addEventListener('click', () => {
      state.controlMode = def.id;
      applyControlMode(state);
    });
    controlModeBtns.set(def.id, mBtn);
    modes.appendChild(mBtn);
  }
  bar.appendChild(modes);

  const safety = ui.el('div', 'see-obs-topbar__safety');
  const controlBadge = ui.el('span', 'see-obs-note', '只读（无键鼠控权）');
  safety.appendChild(controlBadge);
  const dockEstopBtn = ui.el('button', 'see-obs-btn is-danger', '一键急停 / 释放键鼠');
  dockEstopBtn.type = 'button';
  dockEstopBtn.dataset.alwaysEnabled = 'true';
  dockEstopBtn.title = '立即中断小脑动作流、释放键鼠并封控 allowDesktop（Ctrl+Shift+Esc）';
  dockEstopBtn.addEventListener('click', () => {
    void triggerUnifiedEmergencyStop(ctxRef, state, 'controls_dock_estop');
  });
  safety.appendChild(dockEstopBtn);
  bar.appendChild(safety);

  state.dockEstopBtn = dockEstopBtn;
  state.hudEstopBtn = dockEstopBtn;
  state.modeUi = {
    ...(state.modeUi || {}),
    modeBtns: controlModeBtns,
    badge: controlBadge,
  };
  return bar;
}

function buildFeedSection(ui, state) {
  const sec = ui.el('div', 'see-obs-feed-section');
  const head = ui.el('div', 'see-obs-feed-section__head');
  head.appendChild(ui.el('div', 'see-obs-dock__title', '统一四态时间线（看 / 说 / 动 / 误）'));
  const feedFilterRow = ui.el('div', 'see-obs-actions');
  const feedFilterBtns = new Map();
  for (const fk of ['all', '看', '说', '动', '误']) {
    const fBtn = ui.el('button', 'see-obs-btn is-ghost', fk === 'all' ? '全部' : fk);
    fBtn.type = 'button';
    fBtn.dataset.feedFilter = fk;
    fBtn.addEventListener('click', () => {
      state.feedFilter = fk;
      applyFeedFilter(state);
    });
    feedFilterBtns.set(fk, fBtn);
    feedFilterRow.appendChild(fBtn);
  }
  head.appendChild(feedFilterRow);
  sec.appendChild(head);
  state.feedFilterBtns = feedFilterBtns;

  const feed = ui.el('div', 'see-obs-feed');
  sec.appendChild(feed);
  state.feedList = feed;
  applyFeedFilter(state);
  return sec;
}

function buildControlsDock(ui, state) {
  const dock = ui.el('div', 'see-obs-dock see-obs-dock-controls');
  dock.dataset.wf = 'frame';
  dock.appendChild(ui.el('div', 'see-obs-dock__title', '③ 开始陪伴与控制'));

  // 卡片 A：只陪看（默认）
  const watchPanel = ui.el('div', 'see-obs-mode-panel');
  const watchActions = ui.el('div', 'see-obs-actions');
  const startBtn = pseudoButton(ui, '开始陪伴', 'see-obs-btn is-primary', () => {
    void startWatch(ctxRef, state);
  });
  const stopBtn = pseudoButton(ui, '停止陪伴', 'see-obs-btn is-danger', () => {
    void stopWatch(ctxRef, state);
  });
  stopBtn.hidden = true;
  watchActions.appendChild(startBtn);
  watchActions.appendChild(stopBtn);
  watchPanel.appendChild(watchActions);
  state.startBtn = startBtn;
  state.stopBtn = stopBtn;

  const askbar = ui.el('div', 'see-obs-askbar');
  const askInput = ui.el('input', 'see-obs-ask-input');
  askInput.type = 'text';
  askInput.placeholder = '指着当前画面快速提问…';
  askInput.setAttribute('aria-label', '快速提问');
  const askBtn = pseudoButton(ui, '问', 'see-obs-btn is-ghost', () => {
    void askQuestion(ctxRef, ui, state);
  });
  askbar.appendChild(askInput);
  askbar.appendChild(askBtn);
  watchPanel.appendChild(askbar);
  state.askInput = askInput;
  state.askBtn = askBtn;
  dock.appendChild(watchPanel);

  // 卡片 B：本机通用模型键鼠（desktop_control）
  const desktopPanel = ui.el('div', 'see-obs-mode-panel');
  desktopPanel.hidden = true;
  const desktopStatusBar = ui.el('div', 'see-obs-note', '本机键鼠：读取中…');
  desktopPanel.appendChild(desktopStatusBar);
  const desktopActions = ui.el('div', 'see-obs-actions');
  const desktopGateBtn = ui.el('button', 'see-obs-btn is-ghost', '本机键鼠：放行');
  desktopGateBtn.type = 'button';
  desktopGateBtn.title = '热切换本机通用模型 desktop_control 写动作闸（allowDesktop）；Lumine 2 专用模型保持未启用';
  desktopGateBtn.addEventListener('click', () => {
    void toggleDesktopGate(ctxRef, state);
  });
  const desktopRefreshBtn = ui.el('button', 'see-obs-btn is-ghost', '刷新桌面状态');
  desktopRefreshBtn.type = 'button';
  desktopRefreshBtn.addEventListener('click', () => {
    void (async () => {
      state.desktopStatus = await fetchDesktopStatus(ctxRef);
      refreshDesktopControls(state);
    })();
  });
  desktopActions.appendChild(desktopGateBtn);
  desktopActions.appendChild(desktopRefreshBtn);
  desktopPanel.appendChild(desktopActions);
  desktopPanel.appendChild(ui.el('div', 'see-obs-note', '执行器：LMC CHAT / Vivian → desktop_control（约 0.3~0.5 次/秒，batch≤8；群聊自动 403 拦截）'));
  dock.appendChild(desktopPanel);
  state.desktopUi = { statusBar: desktopStatusBar, gateBtn: desktopGateBtn };

  // 卡片 C：Lumine 2 专用小脑（预留未启用）
  const luminePanel = ui.el('div', 'see-obs-mode-panel');
  luminePanel.hidden = true;
  const lumineModeRow = ui.el('div', 'see-obs-actions');
  const lumineModeBtns = new Map();
  for (const m of LUMINE_MODE_META) {
    const mBtn = pseudoButton(ui, m.label, 'see-obs-btn is-ghost', () => {
      void switchLumineMode(ctxRef, state, m.id);
    });
    mBtn.dataset.lumineMode = m.id;
    lumineModeBtns.set(m.id, mBtn);
    lumineModeRow.appendChild(mBtn);
  }
  luminePanel.appendChild(lumineModeRow);
  const lumineComputeBar = ui.el('div', 'see-obs-note', '小脑：预留未启用 · 权重保留于 weights\\Lumine2（需量化 Q4_K_M/W4A16 → GPU 1）');
  luminePanel.appendChild(lumineComputeBar);
  const lumineConfirmBar = ui.el('div', 'see-obs-actions');
  lumineConfirmBar.hidden = true;
  luminePanel.appendChild(lumineConfirmBar);
  dock.appendChild(luminePanel);
  state.lumineUi = {
    modeBtns: lumineModeBtns,
    computeBar: lumineComputeBar,
    confirmBar: lumineConfirmBar,
  };

  // 低频工具行（与主控权与急停分离，防止误点）
  const utilRow = ui.el('div', 'see-obs-actions');
  const shotBtn = pseudoButton(ui, '截一帧', 'see-obs-btn is-ghost', () => {
    void grabShot(ctxRef, state);
  });
  const clearBtn = buildClearCacheButton(ui, state);
  utilRow.appendChild(shotBtn);
  utilRow.appendChild(clearBtn);
  dock.appendChild(utilRow);
  state.shotBtn = shotBtn;
  state.clearCacheBtn = clearBtn;

  state.askNote = ui.el('div', 'see-obs-note');
  dock.appendChild(state.askNote);

  state.modeUi = {
    ...(state.modeUi || {}),
    watchPanel,
    desktopPanel,
    luminePanel,
  };
  applyControlMode(state);
  return dock;
}

function applyControlMode(state) {
  const mui = state && state.modeUi;
  if (!mui) return;
  const mode = state.controlMode || 'watch';
  for (const [id, btn] of mui.modeBtns.entries()) {
    const active = id === mode;
    btn.classList.toggle('is-primary', active);
    btn.classList.toggle('is-ghost', !active);
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
  mui.watchPanel.hidden = mode !== 'watch';
  mui.desktopPanel.hidden = mode !== 'desktop';
  mui.luminePanel.hidden = mode !== 'lumine';
  updateControlBadge(state);
}

function updateControlBadge(state) {
  const mui = state && state.modeUi;
  if (!mui || !mui.badge) return;
  const mode = state.controlMode || 'watch';
  const badge = mui.badge;
  badge.classList.remove('is-ok', 'is-err');
  if (mode === 'watch') {
    badge.textContent = '只读（无键鼠控权）';
    return;
  }
  if (mode === 'lumine') {
    badge.textContent = 'Lumine 2 预留（未启用）';
    return;
  }
  const status = state.desktopStatus;
  const allow = status?.ok && status.gateEnabled && !status.lockAll && status.allowDesktop === true;
  badge.textContent = !status?.ok ? '键鼠状态未知' : !status.gateEnabled ? '总闸未启用' : allow ? '通用键鼠已放行' : '键鼠已封控';
  badge.classList.toggle('is-ok', allow);
  badge.classList.toggle('is-err', !allow);
}

function applyFeedFilter(state) {
  const fk = state.feedFilter || 'all';
  if (state.feedFilterBtns) {
    for (const [id, btn] of state.feedFilterBtns.entries()) {
      const active = id === fk;
      btn.classList.toggle('is-active', active);
      btn.classList.toggle('is-primary', active);
      btn.classList.toggle('is-ghost', !active);
    }
  }
  if (!state.feedList) return;
  const children = state.feedList.children || [];
  for (let i = 0; i < children.length; i += 1) {
    const el = children[i];
    if (fk === 'all') {
      el.hidden = false;
      continue;
    }
    const text = String(el.textContent || '');
    el.hidden = !text.includes(fk);
  }
}

async function triggerUnifiedEmergencyStop(ctx, state, reason) {
  const r = await postSeeWrite(ctx, '/api/see/emergency-stop', { reason }, 6000);
  const desk = r?.confirmed?.desktop === true;
  const play = r?.confirmed?.companion === true;
  if (desk && state.desktopStatus) state.desktopStatus = { ...state.desktopStatus, allowDesktop: false };
  const note = '桌面闸' + (desk ? '已关闭' : '未确认') + '，陪玩急停' + (play ? '已确认' : '未确认')
    + (desk && play ? '。' : '。请人工检查设备。');
  setNote(state.askNote, desk && play, note);
  setNote(state.playNote, desk && play, note);
  state.lumineStatus = r?.snapshot || await fetchLumineStatus(ctx);
  state.playStatus = await fetchPlayStatus(ctx);
  refresh(state);
  refreshCompanionPlay(state);
  refreshDesktopControls(state);
  updateControlBadge(state);
}

/* ================================================================== */
/* 渲染刷新（只改文本 / 显隐 / 列表项，不销毁输入控件）                   */
/* ================================================================== */

function refreshBanner(state, vm) {
  const b = state.banner;
  if (!b) return;
  const { level, tone, title, detail, retryable } = vm.status;
  b.classList.remove('is-live', 'is-standby', 'is-error');
  b.classList.add(level === 'error' ? 'is-error' : level === 'live' ? 'is-live' : 'is-standby');

  const led = state.bannerLed;
  led.classList.remove('is-ok', 'is-warn', 'is-bad', 'is-led', 'is-muted');
  led.classList.add(toneClass(tone));

  state.bannerTitle.textContent = title;
  state.bannerDetail.textContent = detail || '';
  if (state.bannerRetry) state.bannerRetry.hidden = !retryable;
}

/* W217-D：OCR 框线就地切换（不重刷舞台，避免点一下把已加载画面刷黑）。 */
function applyOcrOverlayState(state) {
  const show = state.uiState ? state.uiState.showOcrOverlay !== false : true;
  if (state.ocrBox) {
    state.ocrBox.hidden = !show;
    state.ocrBox.style.display = show ? '' : 'none';
  }
  if (state.ocrToggle) {
    state.ocrToggle.textContent = show ? '框线：显' : '框线：隐';
    state.ocrToggle.setAttribute('aria-pressed', String(show));
    state.ocrToggle.classList.toggle('is-active', show);
  }
}

/**
 * W217-D 双缓冲无闪黑换帧：离屏 Image 解码成功后再原子替换 img.src，
 * 解码失败保留上一帧；并发到达的新帧按 seq 丢弃旧的。
 */
function swapPreviewImageSmooth(state, url, { manual = false } = {}) {
  const img = state.previewImg;
  if (!img || !url) return Promise.resolve(false);
  const seq = (state._previewSwapSeq = (state._previewSwapSeq || 0) + 1);
  return new Promise((resolve) => {
    const loader = new Image();
    loader.decoding = 'async';
    loader.onload = () => {
      if (seq !== state._previewSwapSeq || !img.isConnected) { resolve(false); return; }
      if (!(loader.naturalWidth > 0)) { resolve(false); return; }
      img.src = url;
      img.hidden = false;
      img.style.display = 'block';
      if (manual) img.dataset.manualPreview = '1';
      else delete img.dataset.manualPreview;
      if (state.previewEmpty) state.previewEmpty.hidden = true;
      resolve(true);
    };
    loader.onerror = () => {
      if (seq === state._previewSwapSeq && !img.getAttribute('src') && state.previewEmpty) {
        state.previewEmpty.hidden = false;
      }
      resolve(false);
    };
    loader.src = url;
  });
}

/** 从 shots 清单末条推导帧 URL（无帧返回空串）。 */
function previewUrlFromShots(shots) {
  const list = shots && Array.isArray(shots.shots) ? shots.shots : [];
  const last = list.length ? list[list.length - 1] : null;
  return last && last.dir ? '/api/see/shot?dir=' + encodeURIComponent(last.dir) + '&n=1' : '';
}

function refreshStage(state, vm) {
  const stage = state.stage;
  if (!stage) return;
  const { shotUrl: shotUrlRaw, latencyMs, blackFrames, frozenFrames, backendLabel, cropLabel } = vm.stage;

  const img = state.previewImg;
  const empty = state.previewEmpty;
  const shotUrl = String(shotUrlRaw || '').trim();
  /* W220-A / W222-C / W229-D：当前画面是实时流、实时抓帧或手动帧（http 流 / data: / blob:）时，绝不拿旧归档帧盖回去。 */
  const srcNow = String(img.getAttribute('src') || '');
  const isLiveMode = state.uiState && state.uiState.previewMode === 'live';
  const pinned = img.dataset.manualPreview === '1' || img.dataset.livePreview === '1' || state._streamingPreview === true;
  const showingTrueTarget = pinned && (srcNow.startsWith('data:') || srcNow.startsWith('blob:') || srcNow.indexOf('/api/see/stream') === 0);
  if (showingTrueTarget) {
    img.hidden = false;
    img.style.display = 'block';
    empty.hidden = true;
  } else if (shotUrl && !isLiveMode) {
    /* 占位只在帧真正可见后再隐藏：预加载期间保持占位，避免舞台空白闪一下。 */
    if ((img.getAttribute('src') || '') === shotUrl) {
      if (img.complete && img.naturalWidth > 0) {
        img.hidden = false;
        img.style.display = 'block';
        empty.hidden = true;
      }
    } else {
      void swapPreviewImageSmooth(state, shotUrl, { manual: false });
    }
  } else if (pinned && srcNow) {
    /* 实时帧 / 手动「截一帧」的画面：后端暂未给出 shotUrl 时严禁删 src 藏黑。 */
    img.hidden = false;
    img.style.display = 'block';
  } else {
    img.hidden = true;
    img.style.display = 'none';
    img.removeAttribute('src');
    empty.hidden = false;
  }
  img.alt = '自主陪伴实时预览：' + (vm.status.sourceName || backendLabel);

  /* OCR 字幕框线叠加层：就地应用显隐，不触碰图片。 */
  const ocrBox = state.ocrBox;
  const ocrVisible = state.uiState ? state.uiState.showOcrOverlay !== false : vm.ocr.visible;
  ocrBox.hidden = !ocrVisible;
  ocrBox.style.display = ocrVisible ? '' : 'none';
  if (ocrVisible) {
    const s = vm.ocr.style;
    ocrBox.style.left = s.left;
    ocrBox.style.top = s.top;
    ocrBox.style.width = s.width;
    ocrBox.style.height = s.height;
    state.ocrTag.textContent = vm.ocr.label;
  }

  /* HUD 角标。 */
  state.hudSource.textContent = cropLabel || vm.status.sourceName || backendLabel || '';
  if (latencyMs == null) {
    state.hudLatency.textContent = '看屏响应 —';
    state.hudLatency.classList.remove('is-ok', 'is-warn');
  } else {
    state.hudLatency.textContent = '看屏响应 ' + latencyMs + 'ms';
    state.hudLatency.classList.toggle('is-warn', latencyMs > 1500);
    state.hudLatency.classList.toggle('is-ok', latencyMs <= 1500);
  }
  const bad = Number(blackFrames) > 0 || Number(frozenFrames) > 0;
  state.hudFrames.textContent = `黑帧 ${blackFrames} · 冻结 ${frozenFrames}`;
  state.hudFrames.classList.toggle('is-warn', bad);
}

/**
 * 反向同步：把后端 watch 里的真实 targetKind / hwnd / monitorIndex / 源 回填到本地状态。
 * 用户刚手动改选源且后端尚未变化时让位给用户选择，避免"点一下就跳回去"。
 */
function syncTargetStateFromWatch(state) {
  const watch = state.watch;
  if (!watch || typeof watch !== 'object') return;
  const fromWatch = deriveSourceIdFromWatch(watch);
  if (!fromWatch) return;

  const backendChanged = fromWatch !== state.lastWatchSourceId;
  state.lastWatchSourceId = fromWatch;
  if (state.uiState.userSelectedSource === true && !backendChanged) return;

  state.uiState.activeSource = fromWatch;
  if (fromWatch === 'window') {
    state.targetKind = 'window';
    if (watch.hwnd != null && String(watch.hwnd).trim() !== '') state.hwnd = String(watch.hwnd).trim();
  } else if (NON_DESKTOP_SOURCE_IDS.has(fromWatch)) {
    /* 本地影片 / 手机对端：清空桌面 targetKind 与残留 hwnd。 */
    state.targetKind = '';
    state.hwnd = 0;
    state.windowTitle = '';
  } else {
    state.targetKind = 'monitor';
    state.hwnd = 0;
    state.windowTitle = '';
    if (Number.isFinite(Number(watch.monitorIndex))) state.monitorIndex = Number(watch.monitorIndex);
  }
}

/**
 * 单一真源显隐与禁用互斥（refreshSources 与 refreshTargetSelectors 尾部统一调用，杜绝互相覆写）：
 * - monitor：只显示 monitorSelect，隐藏并禁用 windowSelect；
 * - window：只显示 windowSelect，隐藏并禁用 monitorSelect；
 * - cinema/peer：两个下拉框全部隐藏并禁用。
 */
function applySourceSelectorVisibility(state, activeId) {
  const monSel = state.monitorSelect;
  const winSel = state.windowSelect;
  const isMonitor = activeId === 'monitor';
  const isWindow = activeId === 'window';
  const hasMonitors = Array.isArray(state.monitors) && state.monitors.length > 0;
  const hasWindows = Array.isArray(state.windows) && state.windows.length > 0;

  if (monSel) {
    monSel.hidden = !isMonitor;
    monSel.disabled = !isMonitor || !hasMonitors;
  }
  if (winSel) {
    winSel.hidden = !isWindow;
    winSel.disabled = !isWindow || !hasWindows;
  }
  if (state.sourceSelectWrap) state.sourceSelectWrap.hidden = !(isMonitor || isWindow);
}

/** 来源列表项点击统一处理器：先落本地真源，再清/换目标，最后统一 refresh。 */
function selectObsSource(state, sourceId) {
  const id = normalizeSourceId(sourceId, '');
  if (!id) return;
  state.uiState.activeSource = id;
  state.uiState.userSelectedSource = true;

  if (id === 'monitor') {
    state.targetKind = 'monitor';
    state.hwnd = 0;
    state.windowTitle = '';
    state.uiState.hwnd = '';
    state.uiState.windowTitle = '';
    if (state.windowSelect) state.windowSelect.value = '';
    /* 显示器序号以当前下拉为准；下拉还没建好时保留现状，不硬写 0。 */
    const asIndex = Number(state.monitorSelect && state.monitorSelect.value);
    if (Number.isFinite(asIndex)) state.monitorIndex = asIndex;
  } else if (id === 'window') {
    state.targetKind = 'window';
  } else if (NON_DESKTOP_SOURCE_IDS.has(id)) {
    /* 本地影片 / 手机对端：清空桌面 targetKind 与残留 hwnd。 */
    state.targetKind = '';
    state.hwnd = 0;
    state.windowTitle = '';
    if (state.windowSelect) state.windowSelect.value = '';
  }

  void refresh(state);
  /* W229-D：实时模式立刻切到新来源的视频流；静止模式才做单次截帧。 */
  if (state.uiState && state.uiState.previewMode === 'live') state.livePreview?.syncTarget?.();
  else if (typeof refreshPreviewOnce === 'function') void refreshPreviewOnce(ctxRef, state);
}

/**
 * W218-B：把当前影片路径即时落到「本地影片」来源行。
 * 只改 uiState 与行内文案，不重建 DOM，避免清掉舞台画面。
 */
function syncCinemaSourceDetail(state) {
  if (!state || !state.uiState) return;
  const raw = String((state.cinemaFile && state.cinemaFile.value) || '').trim();
  state.uiState.cinemaPath = raw;
  const list = state.sourceList;
  if (!list || !list.children) return;
  const row = Array.from(list.children).find((n) => n && n.dataset && n.dataset.source === 'cinema');
  if (!row) return;
  const detail = row.querySelector('.see-obs-source-detail');
  if (!detail) return;
  const name = raw.split(/[\\/]/).filter(Boolean).pop() || '';
  detail.textContent = name || '未选择影片';
  if (name) detail.title = name;
  else detail.removeAttribute('title');
}

function refreshSources(state, vm) {
  const list = state.sourceList;
  if (!list) return;
  const activeId = resolveActiveId(state.watch, state.uiState);
  list.replaceChildren();
  vm.sources.forEach((src) => {
    const isActive = src.id === activeId;
    const row = state.ui.el('div', 'see-obs-source-row');
    row.classList.toggle('is-active', isActive);
    row.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    row.dataset.source = src.id;

    const radio = state.ui.el('span', 'obs-led' + (src.active ? ' is-led' : ' is-muted'));
    const name = state.ui.el('span', 'see-obs-source-name', src.name);
    const detail = state.ui.el('span', 'see-obs-source-detail', src.detail || '');
    /* 名称较长被截断时，hover 也能看到完整 detail。 */
    if (src.detail) detail.title = src.detail;
    row.appendChild(radio);
    row.appendChild(name);
    row.appendChild(detail);

    row.addEventListener('click', () => { selectObsSource(state, src.id); });
    list.appendChild(row);
  });

  if (state.cinemaForm) state.cinemaForm.hidden = activeId !== 'cinema';
  /* 统一交由单真源函数处理显隐与禁用互斥 */
  applySourceSelectorVisibility(state, activeId);

  state.backendBadge.textContent = vm.stage.backendLabel;
  state.backendBadge.setAttribute('data-tars-tip', '当前画面采集后端');
}

function refreshTargetSelectors(state) {
  const activeId = resolveActiveId(state.watch, state.uiState);
  const mono = state.monitorSelect;
  const win = state.windowSelect;
  const monitors = Array.isArray(state.monitors) ? state.monitors : [];
  const windows = Array.isArray(state.windows) ? state.windows : [];

  if (mono) {
    const monSig = monitors.map((m, i) => `${m?.index ?? i}:${m?.name ?? ''}`).join('|');
    if (mono.dataset.sig !== monSig) {
      mono.replaceChildren();
      monitors.forEach((m, i) => {
        const option = state.ui.el('option', '', monitorLabelOf(m));
        option.value = String(m?.index ?? i);
        mono.appendChild(option);
      });
      mono.dataset.sig = monSig;
    }
    const wantMon = String(Number.isFinite(Number(state.monitorIndex)) ? Number(state.monitorIndex) : '');
    if (wantMon && monitors.some((m, i) => String(m?.index ?? i) === wantMon)) mono.value = wantMon;
    /* 选中项文本缓存给来源行 detail 用（下拉隐藏时也能显示真实显示器名）。 */
    const selOpt = mono.selectedIndex >= 0 ? mono.options[mono.selectedIndex] : null;
    if (selOpt) state.monitorLabel = String(selOpt.textContent || '').trim();
  }

  if (win) {
    const curHwnd = String(state.hwnd || '').trim();
    const winSig = `${curHwnd}#` + windows.map((w) => `${w?.hwnd ?? ''}:${w?.title ?? ''}`).join('|');
    if (win.dataset.sig !== winSig) {
      win.replaceChildren();
      const none = state.ui.el('option', '', '不锁定窗口（跟随显示器）');
      none.value = '';
      win.appendChild(none);
      let matched = curHwnd === '';
      windows.forEach((w) => {
        const h = String(w?.hwnd ?? '').trim();
        if (!h) return;
        if (h === curHwnd) matched = true;
        const option = state.ui.el('option', '', String(w.title || '(无标题窗口)')
          + (w.processName ? ' · ' + String(w.processName) : ''));
        option.value = h;
        option.dataset.title = String(w.title || '');
        win.appendChild(option);
      });
      /* 反向同步兜底：后端正在看的窗口暂未出现在枚举里时补一项，别静默置空。 */
      if (curHwnd && !matched) {
        const fallback = state.ui.el('option', '', String(state.watch?.targetName || `当前锁定窗口 (${curHwnd})`));
        fallback.value = curHwnd;
        fallback.dataset.title = String(state.watch?.targetName || '');
        win.appendChild(fallback);
      }
      win.dataset.sig = winSig;
    }
    win.value = curHwnd;
  }

  /* 绝不覆写互斥状态：最后统一收敛 hidden 与 disabled */
  applySourceSelectorVisibility(state, activeId);
}

function refreshMeters(state, vm) {
  const t = vm.telemetry;

  state.audioRow.querySelector('.obs-led').classList.remove('is-ok', 'is-warn', 'is-bad', 'is-led', 'is-muted');
  state.audioRow.querySelector('.obs-led').classList.add(toneClass(t.audio.tone));
  state.audioValue.textContent = t.audio.detail || '';

  state.ocrRow.querySelector('.obs-led').classList.remove('is-ok', 'is-warn', 'is-bad', 'is-led', 'is-muted');
  state.ocrRow.querySelector('.obs-led').classList.add(toneClass(t.ocr.tone));
  state.ocrValue.textContent = t.ocr.lastLine ? `OCR: "${t.ocr.lastLine}"` : '等待字幕流…';
  if (state.ocrToggle) {
    state.ocrToggle.textContent = vm.ocr.visible ? '框线：显' : '框线：隐';
    state.ocrToggle.classList.toggle('is-active', vm.ocr.visible);
  }

  state.motionRow.querySelector('.obs-led').classList.remove('is-ok', 'is-warn', 'is-bad', 'is-led', 'is-muted');
  state.motionRow.querySelector('.obs-led').classList.add(toneClass(t.motion.tone));
  state.motionValue.textContent = t.motion.pulse ? '场景变化中' : '画面平稳';

  if (state.vrrSelect) state.vrrSelect.value = t.vrr.mode || 'standard';
}

function refreshControls(state, vm) {
  const running = !!(state.watch && state.watch.running === true);
  state.startBtn.hidden = running;
  state.stopBtn.hidden = !running;
  state.startBtn.classList.toggle('is-active', running);
}

function refreshFeed(state, vm) {
  const feed = state.feedList;
  if (!feed) return;
  feed.replaceChildren();
  if (!vm.feed.length) {
    const empty = state.ui.el('div', 'see-obs-feed-empty', '暂无回显。开始自主陪伴后，这里按时间归并「看 / 做 / 说 / 误」四流。');
    feed.appendChild(empty);
    return;
  }
  vm.feed.forEach((item) => {
    const row = state.ui.el('div', 'see-obs-feed-item');
    row.dataset.wf = 'plain-row';
    row.classList.toggle('is-see', item.kind === 'see');
    row.classList.toggle('is-do', item.kind === 'do');
    row.classList.toggle('is-say', item.kind === 'say');
    row.classList.toggle('is-error', item.kind === 'error');
    const clock = state.ui.el('span', 'see-obs-feed-clock', item.clock);
    const label = state.ui.el('span', 'see-obs-feed-label', item.label);
    const text = state.ui.el('span', 'see-obs-feed-text', item.text || '');
    row.appendChild(clock);
    row.appendChild(label);
    row.appendChild(text);
    feed.appendChild(row);
  });
}

function refresh(state) {
  if (!state.root || !state.root.isConnected) return;
  /* 先让后端真源回填本地状态，再渲染 —— 否则 poll 回来的源永远被本地默认值盖住。 */
  syncTargetStateFromWatch(state);
  /* W218-B：三个控件的当前选中值即时并入，来源行 detail 与真实选择永远同帧一致。 */
  const ui = collectLiveUiState(state);
  const vm = buildObsViewModel(state.watch, state.shots, ui);
  refreshBanner(state, vm);
  refreshGuideStrip(state, vm);
  refreshStage(state, vm);
  refreshSources(state, vm);
  refreshTargetSelectors(state);
  refreshMeters(state, vm);
  refreshControls(state, vm);
  refreshLumineControls(state, vm);
  refreshFeed(state, vm);
}

/* ================================================================== */
/* 写动作                                                              */
/* ================================================================== */

function setNote(node, ok, text) {
  if (!node) return;
  node.classList.toggle('is-ok', ok === true);
  node.classList.toggle('is-err', ok === false);
  node.textContent = text == null ? '' : String(text);
}

/** 开始（或切换）陪看：正在看别的源时先停再开，绝不并发两条轮次。 */
async function startWatch(ctx, state) {
  if (!ctx || state.busy) return;
  const running = !!(state.watch && state.watch.running === true);
  const source = backendSourceOf(state);
  if (running && String(state.watch.source || '') === source) {
    setNote(state.askNote, true, '已经在看这块源。');
    return;
  }
  state.busy = true;
  try {
    if (running) await postSeeWrite(ctx, '/api/see/watch/stop', {}, 10_000);
    const res = await postSeeWrite(ctx, '/api/see/watch', watchBodyWithTarget(state, { source }), 12_000);
    if (!state.root || !state.root.isConnected) return;
    if (res && res.ok === true) {
      setNote(state.askNote, true, '开始陪看。');
      await refreshWatchAfterAction(ctx, state);
    } else {
      setNote(state.askNote, false, '启动失败 · ' + ((res && res.error) || '未知错误'));
    }
  } finally {
    state.busy = false;
  }
}

async function stopWatch(ctx, state) {
  if (!ctx || state.busy) return;
  state.busy = true;
  try {
    await postSeeWrite(ctx, '/api/see/watch/stop', {}, 10_000);
    if (!state.root || !state.root.isConnected) return;
    setNote(state.askNote, true, '已停止陪看。');
    await refreshWatchAfterAction(ctx, state);
  } finally {
    state.busy = false;
  }
}

/**
 * 截一帧：W222-C 优先直连二进制预览（免 token / 免 Base64），端点未上线时自动降级到
 * 原 POST /api/see {want:'preview'} 归档链路。不上话。
 */
async function grabShot(ctx, state) {
  if (!ctx || state.busy) return;
  const source = backendSourceOf(state);
  const locked = currentWatchTarget(state);
  state.busy = true;
  const t0 = Date.now();
  try {
    /* W222-C：直连 GET 二进制帧；2xx 即用 Image() 解码换入，失败再走旧 POST。 */
    const bin = await loadBinaryFrameViaImage(state, () => !state.root || !state.root.isConnected).catch(() => null);
    if (!state.root || !state.root.isConnected) return;
    if (bin && bin.ok && bin.url) {
      const swapped = await swapPreviewImageSmooth(state, bin.url, { manual: true });
      if (swapped) { state.shotUrl = ''; adoptLiveFrameObjectUrl(state, bin.url); }
      setNote(state.askNote, true, '已刷新预览帧 · ' + (Date.now() - t0) + 'ms');
      return;
    }
    const res = locked
      ? await postSeeWrite(ctx, '/api/see', { want: 'preview', source, ...locked }, 15_000)
      : await postSeeWrite(ctx, '/api/see', { want: 'preview', source }, 15_000);
    if (!state.root || !state.root.isConnected) return;
    if (res && res.ok === true) {
      /* W220-A：preview 成功即回内存帧（data: URL），不再去读旧 see-shots 归档。 */
      if (typeof res.dataUrl === 'string' && res.dataUrl.startsWith('data:image/')) {
        const swapped = await swapPreviewImageSmooth(state, res.dataUrl, { manual: true });
        if (swapped) state.shotUrl = '';
        setNote(state.askNote, true, '已刷新预览帧。');
        return;
      }
      const { shots } = await fetchSnapshot(ctx);
      state.shots = shots;
      refresh(state);
    } else {
      setNote(state.askNote, false, '取画面失败 · ' + ((res && (res.reason || res.error)) || '抓屏失败'));
    }
  } finally {
    state.busy = false;
  }
}

/** 首次取一帧预览（切源后轻量刷新，不打断陪看轮）。 */
async function refreshPreviewOnce(ctx, state) {
  await grabShot(ctx, state);
}

/** W217-D / W220-A：实时预览抓一帧，成功直接返回内存帧 data: URL（失败返回空串，不改动画面）。 */
async function captureLiveFrameUrl(ctx, state) {
  if (!ctx) return '';
  const source = backendSourceOf(state);
  const locked = currentWatchTarget(state);
  const res = locked
    ? await postSeeWrite(ctx, '/api/see', { want: 'preview', source, ...locked }, 15_000)
    : await postSeeWrite(ctx, '/api/see', { want: 'preview', source }, 15_000);
  if (!state.root || !state.root.isConnected) return '';
  if (!(res && res.ok === true)) return '';
  /* W220-A：preview 已回内存帧，直接用它；不再 fetchSnapshot 读旧归档，也不拼 &t=（data: URL 不能带查询串）。 */
  if (typeof res.dataUrl === 'string' && res.dataUrl.startsWith('data:image/')) return res.dataUrl;
  return '';
}

async function askQuestion(ctx, ui, state) {
  if (!ctx || state.busy) return;
  const question = String((state.askInput && state.askInput.value) || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!question) {
    setNote(state.askNote, null, '先写一句想问的再发送');
    return;
  }
  state.busy = true;
  setNote(state.askNote, null, '她正在看…');
  try {
    const res = await postSeeAsk(ctx, question, backendSourceOf(state));
    if (!state.root || !state.root.isConnected) return;
    if (res && res.ok === true) {
      setNote(state.askNote, true, String(res.text || '（没有文字回复）')
        + (res.latencyMs != null ? ' · ' + res.latencyMs + ' ms' : ''));
      if (state.askInput) state.askInput.value = '';
      await refreshWatchAfterAction(ctx, state);
    } else {
      setNote(state.askNote, false, '没答上来 · ' + ((res && (res.error || res.reason)) || '未知错误'));
    }
  } finally {
    state.busy = false;
  }
}

/** VRR 节拍档位：POST /api/see/vrr { mode, source, ...target, durationMs }。 */
async function submitVrr(ctx, state) {
  if (!ctx || state.busy) return;
  const mode = String(state.vrrSelect && state.vrrSelect.value || 'standard');
  const source = backendSourceOf(state);
  state.busy = true;
  try {
    const res = await postSeeWrite(ctx, '/api/see/vrr', {
      mode,
      source,
      ...currentWatchTarget(state),
      durationMs: state.durationMs,
    }, 30_000);
    if (!state.root || !state.root.isConnected) return;
    if (res && res.ok !== true) {
      setNote(state.askNote, false, 'VRR 切换失败 · ' + ((res && res.error) || '未知错误'));
    }
  } finally {
    state.busy = false;
  }
}

/** 挂载本地影片：POST /api/see { cinema } → 刷新清单并切到该片源。 */
async function submitCinema(ctx, ui, state) {
  if (!ctx || state.busy) return;
  const file = String((state.cinemaFile && state.cinemaFile.value) || '').trim();
  const why = looksLikeLocalMediaPath(file);
  if (why) { setNote(state.cinemaNote, false, why); return; }
  const subtitle = String((state.cinemaSub && state.cinemaSub.value) || '').trim();
  if (subtitle) {
    const subWhy = looksLikeLocalMediaPath(subtitle);
    if (subWhy) { setNote(state.cinemaNote, false, '字幕' + subWhy.replace('片源', '')); return; }
  }
  const posMs = parseClockMs(state.cinemaStart && state.cinemaStart.value);
  if (posMs === null) { setNote(state.cinemaNote, false, '起始时间请填 mm:ss（例 12:30）或 hh:mm:ss'); return; }
  const name = String((state.cinemaName && state.cinemaName.value) || '').replace(/\s+/g, ' ').trim().slice(0, 24);

  const cinema = { file };
  if (subtitle) cinema.subtitle = subtitle;
  if (posMs > 0) cinema.positionMs = posMs;
  if (name) cinema.name = name;

  state.busy = true;
  setNote(state.cinemaNote, null, '正在交给桥登记片源…');
  try {
    const res = await postSeeWrite(ctx, '/api/see', { cinema }, 25_000);
    if (!state.root || !state.root.isConnected) return;
    if (!(res && res.ok === true)) {
      setNote(state.cinemaNote, false, '挂载失败 · ' + ((res && (res.reason || res.error)) || '未知错误'));
      return;
    }
    setNote(state.cinemaNote, true, '已挂载「' + ((res.source && res.source.name) || name || 'cinema') + '」'
      + (posMs > 0 ? ' · 起始 ' + fmtClock(posMs) : ''));
    state.uiState.activeSource = 'cinema';
    await refreshWatchAfterAction(ctx, state);
  } finally {
    state.busy = false;
  }
}

/** 拉捕获目标枚举（POST /api/see {want:'targets'}）；不可用时按整屏陪看降级。 */
async function refreshTargets(ctx, state) {
  if (!ctx) return;
  const res = await postSeeWrite(ctx, '/api/see', { want: 'targets' }, 12_000);
  if (!state.root || !state.root.isConnected) return;
  const monitors = res && res.ok === true && Array.isArray(res.monitors) ? res.monitors : [];
  const windows = res && res.ok === true && Array.isArray(res.windows) ? res.windows : [];
  state.monitors = monitors;
  state.windows = windows;
  if (!monitors.length && !windows.length) {
    state.targetsAvailable = false;
    state.monitorIndex = null;
    state.windowTitle = '';
    state.hwnd = 0;
  } else {
    state.targetsAvailable = true;
    const def = res.defaultTarget && typeof res.defaultTarget === 'object' ? res.defaultTarget : {};
    if (Number.isInteger(def.monitorIndex)) state.monitorIndex = def.monitorIndex;
    else {
      const primary = monitors.find((m) => m.primary === true) || monitors[0];
      state.monitorIndex = primary ? Number(primary.index) : null;
    }
  }
  refreshTargetSelectors(state);
}

/* ================================================================== */
/* 轮询（hidden 暂停 + isConnected 自动清理）                           */
/* ================================================================== */

function startPolling(state, ctx) {
  if (state.timer != null) return;
  state.timer = setInterval(() => { void pollWatch(ctx, state); }, POLL_MS);
}

function stopPolling(state) {
  if (state.timer != null) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

function syncPolling(state, ctx, watch) {
  if (watch && watch.running === true) startPolling(state, ctx);
  else stopPolling(state);
}

async function refreshWatchAfterAction(ctx, state) {
  const w = await ctx.api.get('/api/see/watch').catch(() => null);
  if (!state.root || !state.root.isConnected) return;
  state.watch = w;
  refresh(state);
  syncPolling(state, ctx, w);
}

async function pollWatch(ctx, state) {
  /* 切页/离开后节点脱离文档：停轮询，不挂全局 tick。 */
  if (!state.root || !state.root.isConnected) { stopPolling(state); return; }
  /* 页面隐藏（后台标签页）时暂停请求，回到前台再由下一轮 update 接管。 */
  if (typeof document !== 'undefined' && document.hidden) return;
  const w = await ctx.api.get('/api/see/watch').catch(() => null);
  state.watch = w;
  refresh(state);
  if (!w || w.running !== true) stopPolling(state);
}

/* ================================================================== */
/* 插件生命周期                                                         */
/* ================================================================== */

export default {
  stage: 'P4',

  async render(ctx) {
    ctxRef = ctx;
    const ui = ctx.ui;
    const root = ui.el('div', 'see-obs');
    const state = createState(root);
    root.__seeState = state;
    state.ui = ui;

    const { shots, watch } = await fetchSnapshot(ctx);
    state.shots = shots;
    state.watch = watch;
    state.playStatus = await fetchPlayStatus(ctx);
    state.lumineStatus = await fetchLumineStatus(ctx);
  state.desktopStatus = await fetchDesktopStatus(ctx);

    // Split #see cleanly into two focused sub-pages so neither scrolls awkwardly
    const subTabBar = ui.el('div');
    subTabBar.style.cssText = 'display:flex;gap:6px;align-items:center;border-bottom:1px solid var(--line);padding:0 0 8px 0;margin-bottom:8px;';
    const tabHudBtn = ui.el('button', 'see-obs-btn is-primary', '浮窗与语音');
    tabHudBtn.type = 'button';
    tabHudBtn.setAttribute('data-tars-tip', '桌面状态标、跟随字幕、双工语音设备与执行轨迹');
    const tabWatchBtn = ui.el('button', 'see-obs-btn is-ghost', '陪看与键鼠');
    tabWatchBtn.type = 'button';
    tabWatchBtn.setAttribute('data-tars-tip', '实时画面预览、陪看流程、通用键鼠总闸与游戏陪玩控制');
    subTabBar.append(tabHudBtn, tabWatchBtn);
    root.appendChild(subTabBar);

    const hudPane = ui.el('div');
    hudPane.style.cssText = 'display:flex;flex-direction:column;gap:8px;min-height:calc(100vh - 200px);';
    hudPane.appendChild(buildLiveHudDock(ui, ctx, state));

    const watchPane = ui.el('div');
    watchPane.style.cssText = 'display:flex;flex-direction:column;gap:8px;';
    watchPane.appendChild(buildBanner(ui, state));
    watchPane.appendChild(buildGuideStrip(ui, state));
    watchPane.appendChild(buildSourcesDock(ui, state));
    watchPane.appendChild(buildModeTopbar(ui, state));

    const mainGrid = ui.el('div', 'see-obs-main-grid');
    mainGrid.appendChild(buildStage(ui, state));
    mainGrid.appendChild(buildControlsDock(ui, state));
    watchPane.appendChild(mainGrid);

    const subdocks = ui.el('div', 'see-obs-subdocks');
    subdocks.appendChild(buildMetersDock(ui, state));
    watchPane.appendChild(subdocks);

    watchPane.appendChild(buildFeedSection(ui, state));
    watchPane.appendChild(buildCompanionPlayPanel(ui, state));

    const applySubTab = (tabId) => {
      const showWatch = tabId === 'watch';
      hudPane.style.display = showWatch ? 'none' : 'flex';
      watchPane.style.display = showWatch ? 'flex' : 'none';
      tabHudBtn.className = showWatch ? 'see-obs-btn is-ghost' : 'see-obs-btn is-primary';
      tabWatchBtn.className = showWatch ? 'see-obs-btn is-primary' : 'see-obs-btn is-ghost';
      tabHudBtn.setAttribute('aria-selected', showWatch ? 'false' : 'true');
      tabWatchBtn.setAttribute('aria-selected', showWatch ? 'true' : 'false');
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem('tars-see-subtab', showWatch ? 'watch' : 'hud');
      } catch { /* ignore storage quota */ }
      if (showWatch && state.livePreview) {
        setTimeout(() => { state.livePreview.ensureStarted(); }, 0);
      }
    };
    tabHudBtn.addEventListener('click', () => applySubTab('hud'));
    tabWatchBtn.addEventListener('click', () => applySubTab('watch'));
    let initialTab = 'hud';
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem('tars-see-subtab') === 'watch') initialTab = 'watch';
    } catch { /* ignore storage error */ }
    root.append(hudPane, watchPane);
    applySubTab(initialTab);

    refresh(state);
    refreshCompanionPlay(state);
    syncPolling(state, ctx, watch);
    ensureLumineStream(ctx, state);
    bindLumineHotkeys(ctx, state);

    /* W219-C：仅在「陪看与键鼠」子页可见时启动预览；切到该子页也会兜底启动。 */
    if (initialTab === 'watch' && state.livePreview) {
      const boot = state.livePreview;
      setTimeout(() => { boot.ensureStarted(); }, 0);
    }

    void refreshTargets(ctx, state);
    return root;
  },

  unmount(_ctx, host) {
    // CP-04: Cleanup browser-side EventSource/timers/listeners only; user-started background tasks keep running.
    const st = host && host.__seeState;
    if (!st) return;
    stopPolling(st);
    stopLumineStream(st);
    stopHudStream(st);
    unbindLumineHotkeys(st);
    if (st.livePreview) st.livePreview.stop();
  },

  async update(ctx, host) {
    ctxRef = ctx;
    const st = host && host.__seeState;
    if (!host || !st || !st.root || !host.isConnected) {
      if (st) {
        stopPolling(st);
        stopLumineStream(st);
        stopHudStream(st);
        unbindLumineHotkeys(st);
        if (st.livePreview) st.livePreview.stop();
      }
      return;
    }
    st.ui = ctx.ui;
    const { shots, watch } = await fetchSnapshot(ctx);
    st.shots = shots;
    st.watch = watch;
    st.playStatus = await fetchPlayStatus(ctx);
    if (!st.lumineEs) {
      st.lumineStatus = await fetchLumineStatus(ctx);
  st.desktopStatus = await fetchDesktopStatus(ctx);
    }
    refresh(st);
    refreshCompanionPlay(st);
    syncPolling(st, ctx, watch);
    /* W219-C：默认实时预览的兜底启动（首帧入文档后第一条 update 即拉起拉流）。 */
    if (st.livePreview) st.livePreview.ensureStarted();
  },
};

/* ================================================================== */
/* W252-C：自主陪伴四区扩展（陪玩总控、一键急停、Action HUD、SASH 回显）  */
/* ================================================================== */

const PLAY_STATE_LABEL = {
  idle: '空闲',
  watching: '陪看中',
  playing: '自主陪玩中',
  paused_by_guard: '护栏暂停·人类接管',
  emergency_stopped: '急停锁存',
};

const HUD_KEYS = ['W', 'A', 'S', 'D', 'Space', 'Shift', 'E', 'Q', 'LMB', 'RMB'];

async function fetchPlayStatus(ctx) {
  try {
    const r = await ctx.api.get('/api/see/play/status');
    if (r && r.ok !== false) return r;
  } catch {
    /* 状态拉取失败降级为空闲 */
  }
  return { ok: false, state: 'idle', heldKeys: [], sash: { episodes: [], recentCount: 0, foldTrigger: 6 }, auditTrail: [] };
}

function buildCompanionPlayPanel(ui, state) {
  const wrap = ui.el('details', 'see-obs-dock see-companion-panel');
  wrap.dataset.wf = 'frame';
  wrap.open = false;

  const header = ui.el('summary', 'see-obs-dock__title', '进阶：陪玩驱动、按键 HUD 与 SASH 审计日志（点击展开）');
  header.style.cursor = 'pointer';
  wrap.appendChild(header);

  const bar = ui.el('div', 'see-obs-actions');
  const badge = ui.el('span', 'see-obs-note', '状态：空闲');
  const backendSel = ui.el('select', 'see-obs-select');
  backendSel.setAttribute('aria-label', '决策模型');
  const placeholderOpt = ui.el('option', '', '加载可用模型中…');
  placeholderOpt.value = '';
  backendSel.appendChild(placeholderOpt);

  const mouseSel = ui.el('select', 'see-obs-select');
  mouseSel.setAttribute('aria-label', '鼠标模式');
  for (const [val, label] of [['abs', '绝对落点 (2D/UI)'], ['rel', '相对视角 (3D镜头)']]) {
    const opt = ui.el('option', '', label);
    opt.value = val;
    mouseSel.appendChild(opt);
  }
  const driverSel = ui.el('select', 'see-obs-select');
  driverSel.setAttribute('aria-label', '输入通道');
  const driverPlaceholder = ui.el('option', '', '后台双键鼠 (不抢主鼠)');
  driverPlaceholder.value = 'dual_bg';
  driverSel.appendChild(driverPlaceholder);

  const startPlayBtn = pseudoButton(ui, '开始自主陪玩', 'see-obs-btn is-primary', async () => {
    const hwnd = Number(state.windowSelect?.value || 0);
    const title = state.windowSelect?.selectedOptions?.[0]?.textContent || '';
    const r = await postSeeWrite(ctxRef, '/api/see/play/start', {
      hwnd,
      title,
      backend: backendSel.value,
      mouseMode: mouseSel.value,
      inputDriver: driverSel.value || 'dual_bg',
    }, 8000);
    setNote(state.playNote, r.ok !== false, r.ok !== false ? '已启动自主陪玩' : String(r.error || '启动失败'));
    state.playStatus = await fetchPlayStatus(ctxRef);
    refreshCompanionPlay(state);
  });

  const stopPlayBtn = pseudoButton(ui, '停止陪玩', 'see-obs-btn is-ghost', async () => {
    const r = await postSeeWrite(ctxRef, '/api/see/play/stop', { targetState: 'idle' }, 8000);
    setNote(state.playNote, r.ok !== false, r.ok !== false ? '已停止陪玩' : String(r.error || '停止失败'));
    state.playStatus = await fetchPlayStatus(ctxRef);
    refreshCompanionPlay(state);
  });

  const resumePlayBtn = pseudoButton(ui, '恢复托管', 'see-obs-btn is-primary', async () => {
    const r = await postSeeWrite(ctxRef, '/api/see/play/resume', {}, 8000);
    setNote(state.playNote, r.ok !== false, r.ok !== false ? '已恢复托管' : String(r.error || '恢复失败'));
    state.playStatus = await fetchPlayStatus(ctxRef);
    refreshCompanionPlay(state);
  });

  const estopResetBtn = pseudoButton(ui, '确认安全并复位', 'see-obs-btn is-ghost', async () => {
    const r = await postSeeWrite(ctxRef, '/api/see/estop-reset', {}, 4000);
    setNote(state.playNote, r.ok !== false, r.ok !== false ? '已复位急停锁存' : String(r.error || '复位失败'));
    state.playStatus = await fetchPlayStatus(ctxRef);
    refreshCompanionPlay(state);
  });

  /* 一键急停按钮：永不禁用 */
  const estopBtn = ui.el('button', 'see-obs-btn is-danger', '一键急停 RELEASE ALL (Ctrl+Alt+Pause)');
  estopBtn.type = 'button';
  estopBtn.dataset.alwaysEnabled = 'true';
  estopBtn.addEventListener('click', async () => {
    await triggerUnifiedEmergencyStop(ctxRef, state, 'ui_emergency_stop');
  });

  bar.appendChild(badge);
  bar.appendChild(backendSel);
  bar.appendChild(mouseSel);
  bar.appendChild(driverSel);
  bar.appendChild(startPlayBtn);
  bar.appendChild(stopPlayBtn);
  bar.appendChild(resumePlayBtn);
  bar.appendChild(estopResetBtn);
  bar.appendChild(estopBtn);
  wrap.appendChild(bar);

  const hudRow = ui.el('div', 'see-obs-actions');
  const keyNodes = new Map();
  for (const k of HUD_KEYS) {
    const kEl = ui.el('span', 'see-obs-note', k);
    keyNodes.set(k.toLowerCase(), kEl);
    hudRow.appendChild(kEl);
  }
  const intentEl = ui.el('span', 'see-obs-note', '意图：等待中');
  hudRow.appendChild(intentEl);
  wrap.appendChild(hudRow);

  const sashInfo = ui.el('div', 'see-obs-note', 'SASH 帧窗：0/6 · 情节：0/15');
  const episodeList = ui.el('div', 'see-obs-feed');
  const auditList = ui.el('div', 'see-obs-feed');
  const playNote = ui.el('div', 'see-obs-note');
  wrap.appendChild(sashInfo);
  wrap.appendChild(playNote);
  wrap.appendChild(episodeList);
  wrap.appendChild(auditList);

  state.companionUi = {
    panelDetails: wrap,
    badge,
    backendSel,
    backendSig: '',
    mouseSel,
    mouseSig: '',
    driverSel,
    driverSig: '',
    startPlayBtn,
    stopPlayBtn,
    resumePlayBtn,
    estopResetBtn,
    estopBtn,
    hudRow,
    hudSig: HUD_KEYS.join(','),
    keyNodes,
    intentEl,
    sashInfo,
    episodeList,
    auditList,
  };
  state.playNote = playNote;
  return wrap;
}

function refreshCompanionPlay(state) {
  const c = state.companionUi;
  if (!c) return;
  const ps = state.playStatus || {};
  const stName = String(ps.state || 'idle');
  const agentAct = ps.agentActivity && ps.agentActivity.active ? ps.agentActivity : null;
  const label = stName === 'idle' && agentAct
    ? `主脑自主操作中 (${String(agentAct.source || 'vivian')})`
    : (PLAY_STATE_LABEL[stName] || stName);
  const wd = Number(ps.watchdogRemainMs || 0);
  const focusTxt = ps.focusLocked ? '焦距锁:OK' : '焦距锁:OFF';
  c.badge.textContent = `状态：${label} · ${focusTxt} · 看门狗:${wd}ms`;

  if (c.panelDetails && (stName === 'playing' || stName === 'paused_by_guard' || stName === 'emergency_stopped')) {
    c.panelDetails.open = true;
  }
  c.startPlayBtn.hidden = stName === 'playing' || stName === 'paused_by_guard' || stName === 'emergency_stopped';
  c.stopPlayBtn.hidden = stName !== 'playing' && stName !== 'paused_by_guard';
  c.resumePlayBtn.hidden = stName !== 'paused_by_guard';
  c.estopResetBtn.hidden = stName !== 'emergency_stopped';
  c.estopBtn.disabled = false;

  if (state.previewImg) {
    if (stName === 'playing') {
      const frameUrl = `/api/see/play/frame?ts=${Date.now()}`;
      state.previewImg.dataset.livePreview = '1';
      void swapPreviewImageSmooth(state, frameUrl, { manual: false });
      if (state.hudSource) {
        state.hudSource.textContent = ps.inputDriver === 'adb'
          ? '安卓手机 (ADB 实时画面)'
          : (ps.boundTitle || '自主陪伴目标窗口');
      }
    } else if (state.previewImg.dataset.livePreview === '1' && state._streamingPreview !== true && !(state.uiState && state.uiState.previewMode === 'live')) {
      delete state.previewImg.dataset.livePreview;
    }
  }

  if (Array.isArray(ps.availableBackends) && ps.availableBackends.length > 0 && c.backendSel) {
    const sig = ps.availableBackends.map((b) => `${b.id}:${b.label}:${b.available ? 1 : 0}`).join('|');
    if (sig !== c.backendSig) {
      c.backendSig = sig;
      const prev = c.backendSel.value;
      c.backendSel.replaceChildren();
      for (const b of ps.availableBackends) {
        const opt = state.ui.el('option', '', String(b.label || b.id));
        opt.value = String(b.id || '');
        c.backendSel.appendChild(opt);
      }
      if (prev && ps.availableBackends.some((b) => b.id === prev)) {
        c.backendSel.value = prev;
      } else if (ps.playBackend && ps.availableBackends.some((b) => b.id === ps.playBackend)) {
        c.backendSel.value = ps.playBackend;
      }
    }
  }
  if (Array.isArray(ps.mouseModes) && ps.mouseModes.length > 0 && c.mouseSel) {
    const mSig = ps.mouseModes.map((m) => `${m.id}:${m.label}`).join('|');
    if (mSig !== c.mouseSig) {
      c.mouseSig = mSig;
      const prevM = c.mouseSel.value;
      c.mouseSel.replaceChildren();
      for (const m of ps.mouseModes) {
        const opt = state.ui.el('option', '', String(m.label || m.id));
        opt.value = String(m.id || '');
        c.mouseSel.appendChild(opt);
      }
      if (prevM && ps.mouseModes.some((m) => m.id === prevM)) {
        c.mouseSel.value = prevM;
      } else if (ps.mouseMode) {
        c.mouseSel.value = ps.mouseMode;
      }
    }
  }
  if (Array.isArray(ps.inputDrivers) && ps.inputDrivers.length > 0 && c.driverSel) {
    const dSig = ps.inputDrivers.map((d) => `${d.id}:${d.label}`).join('|');
    if (dSig !== c.driverSig) {
      c.driverSig = dSig;
      const prevD = c.driverSel.value;
      c.driverSel.replaceChildren();
      for (const d of ps.inputDrivers) {
        const opt = state.ui.el('option', '', String(d.label || d.id));
        opt.value = String(d.id || '');
        c.driverSel.appendChild(opt);
      }
      if (prevD && ps.inputDrivers.some((d) => d.id === prevD)) {
        c.driverSel.value = prevD;
      } else if (ps.inputDriver) {
        c.driverSel.value = ps.inputDriver;
      }
    }
  }
  if (ps.stopHotkey) {
    c.estopBtn.textContent = `一键急停 RELEASE ALL (${String(ps.stopHotkey)})`;
  }
  if (Array.isArray(ps.hudKeys) && ps.hudKeys.length > 0 && c.hudRow) {
    const hSig = ps.hudKeys.join(',');
    if (hSig !== c.hudSig) {
      c.hudSig = hSig;
      c.keyNodes.clear();
      c.hudRow.replaceChildren();
      for (const k of ps.hudKeys) {
        const kEl = state.ui.el('span', 'see-obs-note', String(k));
        c.keyNodes.set(String(k).toLowerCase(), kEl);
        c.hudRow.appendChild(kEl);
      }
      c.hudRow.appendChild(c.intentEl);
    }
  }

  const held = new Set((ps.heldKeys || []).map((k) => String(k).toLowerCase()));
  for (const [k, node] of c.keyNodes.entries()) {
    node.classList.toggle('is-active', held.has(k));
  }
  c.intentEl.textContent = `意图：${ps.lastIntent || (agentAct ? agentAct.intent : '') || '无'}`;

  const sash = ps.sash || {};
  const eps = Array.isArray(sash.episodes) ? sash.episodes : [];
  const maxEp = Number(sash.maxEpisodes || 15);
  c.sashInfo.textContent = `SASH 帧窗：${Number(sash.recentCount || 0)}/${Number(sash.foldTrigger || 6)} · 情节：${eps.length}/${maxEp} · 黑板同步：${Number(ps.blackboardSyncCount || 0)}`;

  c.episodeList.replaceChildren();
  for (const ep of eps.slice(-maxEp).reverse()) {
    c.episodeList.appendChild(state.ui.el('div', 'see-obs-feed-item', `#${ep.seq} [帧${ep.frameSpan?.[0] ?? 0}~${ep.frameSpan?.[1] ?? 0}] ${ep.summary || ''}`));
  }

  const audits = Array.isArray(ps.auditTrail) ? ps.auditTrail : [];
  c.auditList.replaceChildren();
  for (const au of audits.slice(0, 8)) {
    c.auditList.appendChild(state.ui.el('div', 'see-obs-feed-item', `[${au.kind}] ${au.detail || ''} -> ${au.state || ''}`));
  }
}


/* ================================================================== */
/* Lumine2 阶段2实时操作小脑前端接线（模式开关 / 算力条 / 双位急停 / SSE） */
/* ================================================================== */

async function fetchLumineStatus(ctx) {
  try {
    return await ctx.api.get('/api/see/lumine/status');
  } catch {
    return null;
  }
}

async function fetchDesktopStatus(ctx) {
  try {
    return await ctx.api.get('/api/see/desktop-status');
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'offline' };
  }
}

async function toggleDesktopGate(ctx, state) {
  if (!state.desktopStatus?.ok) {
    setNote(state.askNote, false, '无法核实桌面动作闸，先刷新状态。');
    return;
  }
  const cur = !state.desktopStatus.gateEnabled || state.desktopStatus.allowDesktop === true;
  const nextAllow = !cur;
  const r = await postSeeWrite(ctx, '/api/see/desktop-gate', { allowDesktop: nextAllow }, 8500);
  state.desktopStatus = await fetchDesktopStatus(ctx);
  const live = state.desktopStatus;
  if (r?.ok === true && r.allowDesktop === nextAllow && live?.ok && live.gateEnabled &&
      live.allowDesktop === nextAllow && !(nextAllow && live.lockAll)) {
    setNote(state.askNote, true, nextAllow ? '已放行本机通用模型键鼠操控（allowDesktop=true）。' : '已封住本机通用模型键鼠操控（allowDesktop=false）。');
  } else {
    setNote(state.askNote, false, String((r && r.error) || '切换本机键鼠动作闸失败'));
  }
  refreshDesktopControls(state);
}

function refreshDesktopControls(state) {
  const dui = state && state.desktopUi;
  if (!dui) return;
  const ds = state.desktopStatus;
  if (!ds || ds.ok === false) {
    dui.statusBar.textContent = `本机键鼠：离线${ds && ds.error ? `（${ds.error}）` : ''}`;
    dui.statusBar.classList.remove('is-ok');
    dui.statusBar.classList.add('is-err');
    dui.gateBtn.textContent = '本机键鼠：未知';
    return;
  }
  const d = ds.desktop || {};
  const tr = ds.tracker || {};
  const allow = !ds.gateEnabled || (ds.allowDesktop === true && !ds.lockAll);
  const win = d.activeWindow ? String(d.activeWindow).slice(0, 22) : '未知窗口';
  const resText = d.screenWidth && d.screenHeight ? `${d.screenWidth}x${d.screenHeight}` : '';
  const curText = Number.isFinite(d.cursorX) && Number.isFinite(d.cursorY) ? `(${d.cursorX},${d.cursorY})` : '';
  const trText = `滑窗${tr.activeCount || 0}/去重${tr.dedupedCount || 0}`;
  dui.statusBar.textContent = `本机键鼠：${[resText, curText, win, trText].filter(Boolean).join(' · ')}`;
  dui.statusBar.classList.toggle('is-ok', allow);
  dui.statusBar.classList.toggle('is-err', !allow);
  dui.gateBtn.textContent = !ds.gateEnabled ? '总闸未启用' : ds.lockAll ? '总闸全锁' : allow ? '本机键鼠：放行' : '本机键鼠：已封';
  dui.gateBtn.classList.toggle('is-primary', allow);
  dui.gateBtn.classList.toggle('is-danger', !allow);
  dui.gateBtn.classList.toggle('is-ghost', false);
}

async function switchLumineMode(ctx, state, nextMode) {
  const lockWin = state.uiState && state.uiState.hwnd && state.uiState.hwnd !== '0'
    ? { hwnd: Number(state.uiState.hwnd) || undefined, title: state.uiState.windowTitle || undefined }
    : undefined;
  const r = await postSeeWrite(ctx, '/api/see/lumine/mode', {
    mode: nextMode,
    reason: 'ui_mode_switch',
    ...(lockWin ? { lockWindow: lockWin } : {}),
  }, 6000);
  if (r && r.snapshot) state.lumineStatus = r.snapshot;
  else state.lumineStatus = await fetchLumineStatus(ctx);
  setNote(state.askNote, r && r.ok !== false, r && r.ok !== false ? '小脑接管模式已更新。' : String((r && r.error) || '模式切换失败'));
  refresh(state);
}

async function respondLumineConfirm(ctx, state, id, approved) {
  const r = await postSeeWrite(ctx, '/api/see/lumine/confirm', { id, approved }, 4000);
  if (r && r.snapshot) state.lumineStatus = r.snapshot;
  else state.lumineStatus = await fetchLumineStatus(ctx);
  setNote(state.askNote, r && r.ok !== false, approved ? '已批准该敏感操作。' : '已拒绝该敏感操作。');
  refresh(state);
}

function refreshLumineControls(state, vm) {
  const lui = state.lumineUi;
  refreshDesktopControls(state);
  updateControlBadge(state);
  applyFeedFilter(state);
  if (!lui) return;
  const st = state.lumineStatus || {};
  const activeMode = st.mode || 'watch_only';
  for (const [mId, btn] of lui.modeBtns.entries()) {
    btn.classList.toggle('is-primary', mId === activeMode);
    btn.classList.toggle('is-ghost', mId !== activeMode);
    btn.classList.toggle('is-active', mId === activeMode);
  }
  const summary = vm && vm.lumine ? vm.lumine : formatLumineComputeSummary(state.lumineStatus);
  lui.computeBar.textContent = summary.text;
  lui.computeBar.classList.toggle('is-ok', summary.tone === 'ok');
  lui.computeBar.classList.toggle('is-err', summary.tone === 'bad');

  const pending = Array.isArray(st.pendingConfirmations) ? st.pendingConfirmations : [];
  lui.confirmBar.replaceChildren();
  if (!pending.length) {
    lui.confirmBar.hidden = true;
    return;
  }
  lui.confirmBar.hidden = false;
  const top = pending[0];
  lui.confirmBar.appendChild(state.ui.el('span', 'see-obs-note is-err', `待确认敏感操作：${top.summary || top.actionKey}`));
  const okBtn = pseudoButton(state.ui, '允许执行', 'see-obs-btn is-primary', () => {
    void respondLumineConfirm(ctxRef, state, top.id, true);
  });
  const noBtn = pseudoButton(state.ui, '拒绝', 'see-obs-btn is-danger', () => {
    void respondLumineConfirm(ctxRef, state, top.id, false);
  });
  lui.confirmBar.appendChild(okBtn);
  lui.confirmBar.appendChild(noBtn);
}

function stopLumineStream(state) {
  if (state && state.lumineEs) {
    try { state.lumineEs.close(); } catch { /* ignore */ }
    state.lumineEs = null;
  }
}

function ensureLumineStream(ctx, state) {
  if (typeof EventSource === 'undefined' || state.lumineEs) return;
  try {
    const es = new EventSource('/api/see/lumine/stream');
    es.addEventListener('status', (ev) => {
      if (!state.root || !state.root.isConnected) {
        stopLumineStream(state);
        return;
      }
      try {
        state.lumineStatus = JSON.parse(ev.data);
        refresh(state);
      } catch { /* ignore */ }
    });
    es.addEventListener('emergency_stop', (ev) => {
      if (!state.root || !state.root.isConnected) {
        stopLumineStream(state);
        return;
      }
      try {
        state.lumineStatus = JSON.parse(ev.data);
        refresh(state);
      } catch { /* ignore */ }
    });
    es.addEventListener('error', () => {
      stopLumineStream(state);
    });
    state.lumineEs = es;
  } catch {
    state.lumineEs = null;
  }
}

function bindLumineHotkeys(ctx, state) {
  if (state.lumineKeyHandler || typeof window === 'undefined') return;
  const handler = (ev) => {
    if (!state.root || !state.root.isConnected) {
      unbindLumineHotkeys(state);
      return;
    }
    const isCtrlShiftEsc = ev.ctrlKey && ev.shiftKey && ev.key === 'Escape';
    const isCtrlAltPause = ev.ctrlKey && ev.altKey && (ev.key === 'Pause' || ev.code === 'Pause');
    if (isCtrlShiftEsc || isCtrlAltPause) {
      ev.preventDefault();
      void triggerUnifiedEmergencyStop(ctx, state, 'hotkey_estop');
    }
  };
  window.addEventListener('keydown', handler);
  state.lumineKeyHandler = handler;
}

function unbindLumineHotkeys(state) {
  if (state && state.lumineKeyHandler && typeof window !== 'undefined') {
    window.removeEventListener('keydown', state.lumineKeyHandler);
    state.lumineKeyHandler = null;
  }
}


/* ================================================================== */
/* 三步逻辑引导条（① 选来源 → ② 看预览/选模式 → ③ 开始陪伴或接管）      */
/* ================================================================== */

function buildGuideStrip(ui, state) {
  const strip = ui.el('div', 'see-obs-banner');
  strip.dataset.wf = 'plain-row';
  strip.style.paddingBlock = '6px';
  const steps = ui.el('span', 'see-obs-note', '陪看流程');
  const stepsTip = ui.el('span', 'tars-tip-dot', '?');
  stepsTip.tabIndex = 0;
  stepsTip.setAttribute('data-tars-tip', '① 选择画面来源 → ② 预览与模式 → ③ 开始陪伴 / 随时急停（Ctrl+Shift+Esc）');
  const jumpChat = ui.el('a', 'see-jump-chat', '去完整对话页');
  jumpChat.href = '#chat';
  const hint = ui.el('span', 'see-obs-note', '');
  hint.style.marginLeft = 'auto';
  strip.appendChild(steps);
  strip.appendChild(stepsTip);
  strip.appendChild(jumpChat);
  strip.appendChild(hint);
  state.guideStrip = strip;
  state.guideHint = hint;
  return strip;
}

function refreshGuideStrip(state, vm) {
  const hint = state.guideHint;
  if (!hint) return;
  const ls = state.lumineStatus || {};
  const running = Boolean(state.watch && state.watch.running);
  if (ls.emergencyStopped) {
    setNote(hint, false, '当前：急停锁存中，已释放键鼠，确认安全后在下方进阶面板复位');
  } else if (ls.pausedByFocusLoss) {
    setNote(hint, false, '当前：已切出白名单窗口并自动暂停，切回目标窗口即可恢复');
  } else if (ls.effectiveActive) {
    setNote(hint, true, '当前：小脑接管运行中 · 随时可点「一键急停」或按 Ctrl+Shift+Esc 接回控制权');
  } else if (running) {
    setNote(hint, true, '当前：视觉陪看中 · 可在「② 预览与模式」切换接管模式或敏感操作需确认');
  } else {
    const srcName = (vm && vm.status && vm.status.sourceName) ? vm.status.sourceName : '屏幕/窗口';
    setNote(hint, null, `下一步：在「①」确认「${srcName}」后，在「②」看预览选模式，再点「③ 开始陪伴」`);
  }
}

/* ================================================================== */
/* Skydive 伴随字幕浮窗 & 双工语音（原 plugins/live-hud 已并入本页）     */
/* ================================================================== */

function stopHudStream(state) {
  if (state && state.hudEs) {
    try { state.hudEs.close(); } catch { /* ignore */ }
    state.hudEs = null;
  }
  if (state && state.hudAudioEl) {
    try {
      state.hudAudioEl.pause();
      state.hudAudioEl.currentTime = 0;
    } catch { /* ignore */ }
  }
  if (state && state.hudSpeechRec) {
    try { state.hudSpeechRec.stop(); } catch { /* ignore */ }
    state.hudSpeechRec = null;
  }
}

function buildLiveHudDock(ui, ctx, state) {
  const HUD_MODE_LABEL = { companion: '伴随只读', control: '鼠标操控', passive: '静默旁观' };
  /* 伴随浮窗与双工语音面板（精简入口 + 高级设置折叠 + 悬停提示） */
  const makeTip = (text) => {
    const t = ui.el('span', 'tars-tip-dot', '?');
    t.tabIndex = 0;
    t.setAttribute('data-tars-tip', String(text || ''));
    return t;
  };

  const wrap = ui.el('section', 'see-obs-banner see-live-hud-dock');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.alignItems = 'stretch';
  wrap.style.textAlign = 'left';
  wrap.style.gap = '8px';
  wrap.style.padding = '10px 14px';
  wrap.style.marginTop = '0';
  wrap.style.border = '1px solid var(--line)';
  wrap.style.background = 'var(--bg)';

  const head = ui.el('div');
  head.style.display = 'flex';
  head.style.alignItems = 'center';
  head.style.justifyContent = 'space-between';
  head.style.gap = '8px';
  head.style.flexWrap = 'wrap';

  const titleWrap = ui.el('div');
  titleWrap.style.cssText = 'display:inline-flex;align-items:center;gap:4px;';
  const title = ui.el('strong', null, '伴随浮窗与双工语音');
  title.style.fontSize = '13px';
  title.style.color = 'var(--fg)';
  titleWrap.append(
    title,
    makeTip('一步上手：\n1. 点「开启双工语音」直接开口聊（自动打断 + 语音回复）\n2. 点「桌面浮窗」在游戏/视频上方显示透明字幕\n3. 点「原声字幕」识别电影或游戏系统音\n\n全局热键：Alt+Shift+H 显隐 · Alt+Shift+L 穿透 · Alt+Shift+X 打断 · Alt+Shift+Space 输入'),
  );

  const badgeRow = ui.el('div');
  badgeRow.style.display = 'flex';
  badgeRow.style.gap = '10px';
  badgeRow.style.flexWrap = 'wrap';
  badgeRow.style.fontFamily = 'var(--font-mono)';
  badgeRow.style.fontSize = '11px';
  const modeBadge = ui.el('span', null, '伴随');
  const overlayBadge = ui.el('span', null, '浮窗 关');
  const asrBadge = ui.el('span', null, 'ASR —');
  const ttsBadge = ui.el('span', null, 'TTS —');
  const brainBadge = ui.el('span', null, '大脑 —');
  badgeRow.append(modeBadge, overlayBadge, brainBadge, asrBadge, ttsBadge);
  head.append(titleWrap, badgeRow);

  const msgEl = ui.el('div', 'see-obs-note', '');
  const feed = ui.el('div', 'see-hud-feed');
  feed.style.cssText = 'min-height:220px;max-height:calc(100vh - 430px);overflow-y:auto;display:flex;flex-direction:column;gap:4px;padding:6px 4px;';

  /* --- 轻量执行轨迹折叠栏（看屏 / 思考 / 动作 / 复核 / 重试） --- */
  const traceDetails = ui.el('details');
  traceDetails.open = false;
  traceDetails.style.cssText = 'border:1px solid var(--line);background:var(--bg);padding:6px 10px;';
  const traceSummary = ui.el('summary', null, '执行轨迹（0）');
  traceSummary.style.cssText = 'cursor:pointer;font-family:var(--font-mono);font-size:11px;color:var(--fg-2);user-select:none;list-style:none;';
  traceSummary.setAttribute('data-tars-tip', '展开查看每步看屏窗口、模型思考摘要、点击编号与 diff 复核结果');
  const traceList = ui.el('div');
  traceList.style.cssText = 'margin-top:6px;min-height:110px;max-height:210px;overflow-y:auto;display:flex;flex-direction:column;gap:4px;border-top:1px solid var(--line);padding-top:6px;';
  traceDetails.append(traceSummary, traceList);

  const TRACE_BADGE = {
    observe: { text: '看屏', color: 'var(--led-hi)' },
    brain: { text: '思考', color: 'var(--ok)' },
    action: { text: '动作', color: 'var(--warn)' },
    loop: { text: '纠偏', color: 'var(--bad)' },
  };
  const renderTraces = () => {
    const items = Array.isArray(hudState.traces) ? hudState.traces.slice(-24) : [];
    traceSummary.textContent = `执行轨迹（${items.length}）`;
    traceList.replaceChildren();
    if (!items.length) {
      const emp = ui.el('div', null, '暂无执行记录。切到「鼠标操控」后让她看屏或点击，这里会显示每步详情。');
      emp.style.cssText = 'font-size:11px;color:var(--fg-3);';
      traceList.appendChild(emp);
      return;
    }
    for (const tr of items) {
      const row = ui.el('div');
      row.style.cssText = 'font-size:11px;line-height:1.45;font-family:var(--font-mono);color:var(--fg);padding-bottom:3px;border-bottom:1px solid var(--line);';
      const meta = TRACE_BADGE[tr.kind] || { text: String(tr.kind || '步骤'), color: 'var(--fg-2)' };
      const headLine = ui.el('div');
      headLine.style.cssText = 'display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;';
      const tag = ui.el('span', null, `[${meta.text}#${tr.step || 1}]`);
      tag.style.color = meta.color;
      const sum = ui.el('span', null, String(tr.summary || ''));
      sum.style.color = tr.ok === false ? 'var(--bad)' : 'var(--fg)';
      headLine.append(tag, sum);
      row.appendChild(headLine);
      if (tr.think) {
        const th = ui.el('div', null, `↳ ${String(tr.think)}`);
        th.style.cssText = 'margin-top:2px;padding-left:10px;color:var(--fg-3);font-size:10.5px;white-space:pre-wrap;word-break:break-word;';
        row.appendChild(th);
      }
      traceList.appendChild(row);
    }
    traceList.scrollTop = traceList.scrollHeight;
  };
  feed.style.minHeight = '52px';
  feed.style.maxHeight = '160px';
  feed.style.overflowY = 'auto';
  feed.style.padding = '8px';
  feed.style.border = '1px solid var(--line)';
  feed.style.background = 'var(--bg)';
  feed.style.display = 'flex';
  feed.style.flexDirection = 'column';
  feed.style.gap = '4px';

  const audioEl = ui.el('audio');
  audioEl.controls = false;
  audioEl.style.display = 'none';
  state.hudAudioEl = audioEl;

  const hudState = {
    config: null,
    subtitles: [],
    traces: [],
    probes: {},
    effectiveTts: null,
    overlay: { running: false, pid: null, platformSupported: true, scriptExists: true, hotkeys: [] },
    generation: 0,
    miniHud: null,
  };

  const stopLocalAudio = () => {
    try { audioEl.pause(); audioEl.currentTime = 0; } catch { /* ignore media reset */ }
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      try { window.speechSynthesis.cancel(); } catch { /* ignore speech cancel */ }
    }
  };

  const renderFeed = () => {
    feed.replaceChildren();
    if (!hudState.subtitles.length) {
      const empty = ui.el('div', 'see-obs-note', '暂无字幕');
      empty.setAttribute('data-tars-tip', '开启双工语音、原声字幕或发送文字后，对话与陪看旁白会实时出现在这里。');
      feed.appendChild(empty);
    } else {
      for (const item of hudState.subtitles.slice(-30)) {
        const row = ui.el('div');
        row.style.fontSize = '12px';
        row.style.lineHeight = '1.45';
        const who = ui.el('span', null, `[${item.speaker || item.role}] `);
        who.style.fontFamily = 'var(--font-mono)';
        who.style.color = item.role === 'assistant' ? 'var(--led-hi)' : item.role === 'user' ? 'var(--ok)' : 'var(--warn)';
        row.append(who, ui.el('span', null, String(item.text || '')));
        feed.appendChild(row);
      }
      feed.scrollTop = feed.scrollHeight;
    }
    if (hudState.miniHud && hudState.miniHud.win && !hudState.miniHud.win.closed) {
      hudState.miniHud.render(hudState.subtitles);
    }
  };

  const overlayBtn = pseudoButton(ui, '桌面浮窗', 'see-obs-btn is-ghost', () => { void toggleOverlay(); });
  const liveStreamBtn = pseudoButton(ui, '流式看屏', 'see-obs-btn is-ghost', () => { void toggleLiveStream(); });
  liveStreamBtn.setAttribute('data-tars-tip', '开启 Gemini Live 1fps 持续视频流（零盲区 + 亚秒级响应，闲置 3 分钟自动断开）');
  const lockBtn = pseudoButton(ui, '穿透：关', 'see-obs-btn is-ghost', () => { void toggleClickThrough(); });
  lockBtn.setAttribute('data-tars-tip', '切换桌面浮窗鼠标穿透锁（热键 Alt+Shift+L）');
  const voiceToggleBtn = pseudoButton(ui, '语音：开', 'see-obs-btn is-ghost', () => {
    const cur = !(hudState.config && hudState.config.autoSpeakReplies === false);
    void saveHudPatch({ autoSpeakReplies: !cur });
  });
  voiceToggleBtn.setAttribute('data-tars-tip', '关闭后仅显示字幕、不调用 TTS 生成语音（更快且省显存）');
  const popoutBtn = pseudoButton(ui, '浏览器小窗（兜底）', 'see-obs-btn is-ghost', () => { togglePopout(); });
  popoutBtn.setAttribute('data-tars-tip', '仅在非 Windows 或桌面浮窗无法启动时作为网页简化兜底窗使用');

  const voiceSelect = ui.el('select');
  voiceSelect.style.cssText = 'padding:3px 6px;border:1px solid var(--line-strong);background:var(--bg);color:var(--fg);font-family:var(--font-mono);font-size:11.5px;';

  const makeCheck = (labelText, onChange) => {
    const lbl = ui.el('label');
    lbl.style.cssText = 'display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--fg-2);font-family:var(--font-mono);cursor:pointer;';
    const cb = ui.el('input');
    cb.type = 'checkbox';
    cb.addEventListener('change', () => onChange(cb.checked));
    lbl.append(cb, ui.el('span', null, labelText));
    return { lbl, cb };
  };

  const autoSpeakCtl = makeCheck('自动朗读', (checked) => { void saveHudPatch({ autoSpeakReplies: checked }); });
  const mirrorWatchCtl = makeCheck('同步陪看旁白', (checked) => { void saveHudPatch({ autoMirrorWatch: checked }); });
  const overlayAudioCtl = makeCheck('桌面窗独占发声', (checked) => { void saveHudPatch({ overlayAudioEnabled: checked }); });
  const virtualCursorCtl = makeCheck('虚拟鼠标', (checked) => { void saveHudPatch({ virtualCursorEnabled: checked }); });
  virtualCursorCtl.lbl.setAttribute('data-tars-tip', '在桌面穿透层显示 AI 虚拟指针与点击涟漪动画');

  const followSelect = ui.el('select');
  followSelect.style.cssText = 'padding:3px 6px;border:1px solid var(--line-strong);background:var(--bg);color:var(--fg);font-family:var(--font-mono);font-size:11.5px;';
  for (const [val, lbl] of [['orb', '跟随状态标（推荐）'], ['virtual-cursor', '跟随虚拟鼠标'], ['mouse', '跟随本机鼠标'], ['bottom', '自动避让']]) {
    const opt = ui.el('option', null, lbl);
    opt.value = val;
    followSelect.append(opt);
  }
  followSelect.addEventListener('change', () => {
    void saveHudPatch({ followMode: followSelect.value });
  });

  const cuaSelect = ui.el('select');
  cuaSelect.style.cssText = 'padding:3px 6px;border:1px solid var(--line-strong);background:var(--bg);color:var(--fg);font-family:var(--font-mono);font-size:11.5px;';
  for (const [val, lbl] of [
    ['builtin-som', '内置 SoM+UIA'],
    ['omniparser-http', 'OmniParser V2'],
    ['ufo-sidecar', 'Microsoft UFO'],
    ['ui-tars-http', 'UI-TARS 定位'],
  ]) {
    const opt = ui.el('option', null, lbl);
    opt.value = val;
    cuaSelect.append(opt);
  }
  cuaSelect.addEventListener('change', () => {
    void saveHudPatch({ cuaBackend: cuaSelect.value });
  });

  const renderMeta = () => {
    const c = hudState.config;
    if (c) {
      modeBadge.textContent = HUD_MODE_LABEL[c.mode] || c.mode;
      modeBadge.style.color = c.mode === 'control' ? 'var(--warn)' : 'var(--led-hi)';
      modeBadge.setAttribute('data-tars-tip', c.mode === 'control' ? '鼠标操控模式：支持移动/点击/拖拽/滚轮/键盘/输入，受通用 allowDesktop 动作闸控制' : '伴随只读模式：可看全屏、对话与画圈/箭头指引，不动鼠标');
      lockBtn.textContent = c.clickThrough ? '穿透：开' : '穿透：关';
      lockBtn.className = c.clickThrough ? 'see-obs-btn is-warn' : 'see-obs-btn is-ghost';
      const isControl = c.mode === 'control';
      companionModeBtn.className = isControl ? 'see-obs-btn is-ghost' : 'see-obs-btn is-primary';
      controlModeBtn.className = isControl ? 'see-obs-btn is-warn' : 'see-obs-btn is-ghost';
      companionModeBtn.setAttribute('aria-pressed', isControl ? 'false' : 'true');
      controlModeBtn.setAttribute('aria-pressed', isControl ? 'true' : 'false');
      const speakOn = c.autoSpeakReplies !== false;
      voiceToggleBtn.textContent = speakOn ? '语音：开' : '仅字幕';
      voiceToggleBtn.className = speakOn ? 'see-obs-btn is-ghost' : 'see-obs-btn is-warn';
      autoSpeakCtl.cb.checked = speakOn;
      mirrorWatchCtl.cb.checked = c.autoMirrorWatch !== false;
      overlayAudioCtl.cb.checked = c.overlayAudioEnabled !== false;
      virtualCursorCtl.cb.checked = c.virtualCursorEnabled !== false;
      if (c.followMode && Array.from(followSelect.options).some((o) => o.value === c.followMode)) {
        followSelect.value = c.followMode;
      }
      if (c.cuaBackend && Array.from(cuaSelect.options).some((o) => o.value === c.cuaBackend)) {
        cuaSelect.value = c.cuaBackend;
      }
      if (c.ttsVoice && Array.from(voiceSelect.options).some((o) => o.value === c.ttsVoice)) {
        voiceSelect.value = c.ttsVoice;
      }
    }
    const ov = hudState.overlay || {};
    overlayBadge.textContent = ov.running ? '浮窗 开' : '浮窗 关';
    overlayBadge.style.color = ov.running ? 'var(--ok)' : 'var(--fg-3)';
    overlayBadge.setAttribute('data-tars-tip', ov.running ? `桌面透明置顶浮窗运行中（PID ${ov.pid || '-'}）` : '桌面浮窗未开启');
    overlayBtn.textContent = ov.running ? '关闭浮窗' : '桌面浮窗';
    overlayBtn.className = ov.running ? 'see-obs-btn is-warn' : 'see-obs-btn is-ghost';

    const ls = hudState.liveStream;
    const lsRunning = Boolean(ls && ls.running);
    liveStreamBtn.textContent = lsRunning ? '停止流式' : '流式看屏';
    liveStreamBtn.className = lsRunning ? 'see-obs-btn is-warn' : 'see-obs-btn is-ghost';
    if (lsRunning) {
      brainBadge.textContent = `流式 1fps · ${ls.model || 'gemini-live-1'}`;
      brainBadge.style.color = 'var(--ok)';
      brainBadge.setAttribute('data-tars-tip', `Gemini Live 实时视频流运行中\n已推帧：${ls.framesSent || 0} · 对话轮次：${ls.turnsSent || 0}`);
    } else {
      const ab = hudState.activeBrain;
      const lb = hudState.lastUsedBrain;
      const plannedModel = ab && ab.model ? String(ab.model) : '';
      const modeTag = ab && ab.routeMode === 'local-only' ? '仅本地' : '预计';
      const lastLine = lb && lb.model
        ? `\n上次实际：${lb.label || lb.model}（${lb.withVision ? '带图' : '纯文'}）`
        : '';
      if (plannedModel) {
        const tag = ab.lane === 'online-multimodal' ? '云端' : (ab.lane === 'local-primary' ? '本地' : '主脑');
        brainBadge.textContent = `${modeTag} ${plannedModel}`;
        brainBadge.style.color = ab.lane === 'online-multimodal' ? 'var(--led-hi)' : 'var(--ok)';
        brainBadge.setAttribute('data-tars-tip', `预计使用：${ab.label || plannedModel}（${tag}）\n路由模式：${ab.routeMode || 'auto'} · DSH：${ab.dshEffective || '离线'}${lastLine}`);
      } else if (lb && lb.model) {
        brainBadge.textContent = `上次 ${lb.model}`;
        brainBadge.setAttribute('data-tars-tip', `上次实际：${lb.label || lb.model}（${lb.withVision ? '带图' : '纯文'}）`);
      }
    }
    if (c && c.brainRouteMode && brainRouteSelect && brainRouteSelect.value !== c.brainRouteMode) {
      brainRouteSelect.value = c.brainRouteMode;
    }
    if (c && c.cursorMode && cursorModeSelect && cursorModeSelect.value !== c.cursorMode) {
      cursorModeSelect.value = c.cursorMode;
    }
    if (c && Number.isFinite(Number(c.captionFontSize)) && captionSizeSelect) {
      const targetSz = String(Math.round(Number(c.captionFontSize)));
      if (Array.from(captionSizeSelect.options).some((o) => o.value === targetSz) && captionSizeSelect.value !== targetSz) {
        captionSizeSelect.value = targetSz;
      }
    }
    const asrOk = Boolean(hudState.probes.asr && hudState.probes.asr.reachable);
    const asrBackendVal = (c && c.asrBackend) || '-';
    if (asrBackendVal === 'tinyasr-wasm') {
      asrBadge.textContent = asrOk ? 'TinyASR 就绪' : 'TinyASR 缺模型';
      asrBadge.setAttribute('data-tars-tip', '语音识别：TinyASR 本地 WASM（35.5MB · 零显存）');
    } else {
      asrBadge.textContent = asrOk ? 'ASR 就绪' : 'ASR 离线';
      asrBadge.setAttribute('data-tars-tip', `语音识别：${asrBackendVal}（${(c && c.asrEndpoint) || '-'}）`);
    }
    asrBadge.style.color = asrOk ? 'var(--ok)' : 'var(--fg-3)';
    if (c && c.asrBackend && typeof asrBackendSelect !== 'undefined' && asrBackendSelect && asrBackendSelect.value !== c.asrBackend) {
      asrBackendSelect.value = c.asrBackend;
    }

    const ttsOk = Boolean(hudState.probes.tts && hudState.probes.tts.reachable);
    const eff = hudState.effectiveTts;
    const effTag = eff && eff.provider ? `${eff.provider}` : ((c && c.ttsBackend) || '-');
    ttsBadge.textContent = ttsOk ? 'TTS 就绪' : 'TTS 待命';
    ttsBadge.style.color = ttsOk ? 'var(--ok)' : 'var(--fg-3)';
    ttsBadge.setAttribute('data-tars-tip', `语音合成：${effTag}`);

    const popOpen = Boolean(hudState.miniHud && hudState.miniHud.win && !hudState.miniHud.win.closed);
    const hidePopout = ov.platformSupported === true && ov.scriptExists !== false && !popOpen;
    popoutBtn.style.display = hidePopout ? 'none' : '';
    popoutBtn.textContent = popOpen ? '关闭小窗' : '浏览器小窗（兜底）';
  };

  let hudStateReqSeq = 0;
  let currentSlotId = '__default__';
  const slotDrafts = new Map();
  const slotFailedDrafts = new Map();
  const slotInputRev = new Map();
  let slotSwitchPending = false;
  let lastNoteKind = '';
  const setTrackedNote = (ok, text, kind = '') => {
    lastNoteKind = kind;
    setNote(msgEl, ok, text);
  };
  const syncRestoreDraftBtn = () => {
    if (typeof restoreDraftBtn !== 'undefined' && restoreDraftBtn) {
      restoreDraftBtn.hidden = !(slotFailedDrafts.get(currentSlotId));
    }
  };

  const applyHudStateSnapshot = (res) => {
    if (!res || res.ok === false) return;
    if (res.activePersona && res.activePersona.slotId) {
      const nextSlot = String(res.activePersona.slotId);
      if (nextSlot !== currentSlotId) {
        if (!slotSwitchPending && typeof inp !== 'undefined' && inp) {
          slotDrafts.set(currentSlotId, inp.value);
        }
        slotSwitchPending = false;
        currentSlotId = nextSlot;
        if (typeof inp !== 'undefined' && inp) {
          inp.value = slotDrafts.get(nextSlot) || '';
        }
        syncRestoreDraftBtn();
      } else if (slotSwitchPending) {
        slotSwitchPending = false;
        if (typeof inp !== 'undefined' && inp) {
          inp.value = slotDrafts.get(currentSlotId) || '';
        }
        syncRestoreDraftBtn();
      }
    }
    hudState.config = res.config || null;
    hudState.subtitles = Array.isArray(res.subtitles) ? res.subtitles : [];
    hudState.traces = Array.isArray(res.traces) ? res.traces : [];
    hudState.probes = res.probes || {};
    hudState.liveStream = res.liveStream || { state: 'stopped', running: false };
    hudState.activeBrain = res.activeBrain || null;
    hudState.lastUsedBrain = res.lastUsedBrain || null;
    hudState.effectiveTts = res.effectiveTts || null;
    hudState.overlay = res.overlay || hudState.overlay;
    hudState.generation = Number(res.generation || 0);
    renderMeta();
    renderFeed();
    renderTraces();
  };

  const refreshHudState = async () => {
    const reqSeq = ++hudStateReqSeq;
    try {
      const st = await ctx.api.get('/api/see/hud/state');
      if (reqSeq !== hudStateReqSeq || !wrap.isConnected) return null;
      applyHudStateSnapshot(st);
      return st;
    } catch {
      return null;
    }
  };

  async function saveHudPatch(patch) {
    const res = await postWithWriteGate(ctx, {
      pluginId: 'see', family: 'see', action: 'hud-config',
      url: '/api/see/hud/config', body: patch,
    });
    if (res.ok && res.data && res.data.config) {
      hudState.config = res.data.config;
      if (Object.prototype.hasOwnProperty.call(res.data, 'activeBrain')) {
        hudState.activeBrain = res.data.activeBrain;
      }
      if (Object.prototype.hasOwnProperty.call(res.data, 'liveStream')) {
        hudState.liveStream = res.data.liveStream || { state: 'stopped', running: false };
      }
      renderMeta();
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'brainRouteMode') && !res.data.activeBrain) {
        void refreshHudState();
      }
      if (res.data.persisted === false) {
        setNote(msgEl, false, '模式已临时生效，但落盘保存失败（重启后可能恢复旧值）。');
      }
    } else if (!res.ok) {
      setNote(msgEl, false, String(res.error || '配置保存失败'));
    }
    return res;
  }

  async function toggleOverlay() {
    const isRunning = Boolean(hudState.overlay && hudState.overlay.running);
    const url = isRunning ? '/api/see/hud/overlay/close' : '/api/see/hud/overlay/open';
    const action = isRunning ? 'hud-overlay-close' : 'hud-overlay-open';
    setNote(msgEl, null, isRunning ? '正在关闭桌面透明浮窗…' : '正在启动桌面透明浮窗…');
    const res = await postWithWriteGate(ctx, {
      pluginId: 'see', family: 'see', action, url, body: {}, buttonEl: overlayBtn, timeoutMs: 12_000,
    });
    if (res.data && res.data.overlay) {
      hudState.overlay = res.data.overlay;
    }
    renderMeta();
    if (!res.ok) {
      setNote(msgEl, false, String(res.error || '浮窗操作失败'));
      return;
    }
    const recapNote = res.data && res.data.recap && res.data.recap.written
      ? (res.data.recap.bridgeWritten ? '，并已沉淀本轮复盘至私有存档与 QQ 私聊工作记忆。' : '，并已沉淀本轮复盘至当前存档私有记忆。')
      : '。';
    setNote(
      msgEl,
      true,
      hudState.overlay.running
        ? `桌面透明置顶浮窗已开启（PID ${hudState.overlay.pid || '-'}），可用 Alt+Shift+H 显隐、Alt+Shift+L 穿透。`
        : `桌面透明浮窗已关闭${recapNote}`,
    );
  }

  async function triggerManualRecap() {
    setNote(msgEl, null, '正在沉淀本轮陪伴复盘…');
    const res = await postWithWriteGate(ctx, {
      pluginId: 'see', family: 'see', action: 'hud-recap',
      url: '/api/see/hud/recap', body: { trigger: 'manual' }, timeoutMs: 12_000,
    });
    if (!res.ok) {
      setNote(msgEl, false, String(res.error || '复盘沉淀失败'));
      return;
    }
    const d = res.data || {};
    if (!d.written) {
      if (d.reason === 'write_failed') {
        setNote(msgEl, false, '复盘写入失败（私有存档与 QQ 桥均未成功），内容已保留可稍后重试。');
      } else {
        setNote(msgEl, true, '本轮暂无新的互动字幕需要沉淀。');
      }
      return;
    }
    if (d.saveWritten && d.bridgeWritten) {
      setNote(msgEl, true, `已沉淀 ${d.count || 0} 条互动复盘至私有存档 + QQ 私聊工作记忆。`);
    } else if (d.saveWritten && !d.bridgeWritten) {
      setNote(msgEl, true, `已写入私有存档（${d.count || 0} 条）；QQ 桥暂不可用，可稍后重试补写。`);
    } else if (!d.saveWritten && d.bridgeWritten) {
      setNote(msgEl, false, `已写入 QQ 私聊工作记忆；私有存档写入失败，可稍后重试补写。`);
    } else {
      setNote(msgEl, true, `已沉淀 ${d.count || 0} 条互动复盘。`);
    }
  }

  async function toggleClickThrough() {
    const cur = Boolean(hudState.config && hudState.config.clickThrough);
    const res = await saveHudPatch({ clickThrough: !cur });
    if (res.ok) {
      setNote(msgEl, true, !cur ? '已开启鼠标点击穿透（Alt+Shift+L 可解锁）。' : '已关闭点击穿透，浮窗可拖动交互。');
    }
  }

  const doHudInterrupt = async () => {
    hudState.generation += 1;
    stopLocalAudio();
    const res = await postWithWriteGate(ctx, {
      pluginId: 'see', family: 'see', action: 'hud-interrupt',
      url: '/api/see/hud/interrupt', body: { reason: 'hud_barge_in' },
    });
    if (res.ok && res.data && res.data.generation != null) {
      hudState.generation = Number(res.data.generation);
    }
    setNote(msgEl, res.ok, res.ok ? `已触发语音打断（代次 #${res.data && res.data.generation != null ? res.data.generation : '?'}）` : String(res.error || '打断失败'));
  };

  const doHudMode = async (m) => {
    const res = await postWithWriteGate(ctx, {
      pluginId: 'see', family: 'see', action: 'hud-mode',
      url: '/api/see/hud/mode', body: { mode: m },
    });
    if (res.ok && res.data && res.data.config) {
      hudState.config = res.data.config;
      renderMeta();
      if (res.data.persisted === false) {
        setNote(msgEl, false, '模式已临时生效，但落盘保存失败（重启后可能恢复旧值）。');
        return;
      }
      setNote(msgEl, true, `浮窗模式已切至：${HUD_MODE_LABEL[m] || m}`);
      return;
    }
    if (res.data && res.data.error === 'desktop_gate_blocked') {
      setNote(msgEl, false, res.data.message || '通用动作闸（allowDesktop）当前已关闭，请先开启后再切到鼠标操控。');
      return;
    }
    setNote(msgEl, false, String(res.error || '切换失败'));
  };

  const synthChunk = async (text) => {
    const voice = (hudState.config && hudState.config.ttsVoice) || 'auto';
    const r = await postWithWriteGate(ctx, {
      pluginId: 'tts', family: 'tts', action: 'synth',
      url: '/api/tts/synth', body: { text, voice }, timeoutMs: 35_000,
    });
    return r.ok && r.data && r.data.id ? String(r.data.id) : null;
  };

  const playAudioId = (id, gen) => new Promise((resolve) => {
    if (!id || hudState.generation !== gen) { resolve(); return; }
    const onDone = () => {
      audioEl.removeEventListener('ended', onDone);
      audioEl.removeEventListener('error', onDone);
      resolve();
    };
    audioEl.addEventListener('ended', onDone);
    audioEl.addEventListener('error', onDone);
    audioEl.src = '/api/tts/audio?id=' + encodeURIComponent(id);
    void audioEl.play().catch(() => { onDone(); });
  });

  const speakQueuePipelined = async (chunks, generation) => {
    const cfg = hudState.config;
    if (!cfg || !cfg.autoSpeakReplies || !Array.isArray(chunks) || !chunks.length) return;
    // Prevent double-echo when the native Windows desktop overlay is handling TTS playback
    if (hudState.overlay && hudState.overlay.running && cfg.overlayAudioEnabled) return;
    const gen = generation != null ? Number(generation) : hudState.generation;
    if (cfg.ttsBackend === 'browser-speech' && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
        for (const ch of chunks) {
          if (hudState.generation !== gen) break;
          const u = new SpeechSynthesisUtterance(String(ch.text || ''));
          u.lang = 'zh-CN';
          window.speechSynthesis.speak(u);
        }
      } catch { /* ignore browser TTS error */ }
      return;
    }
    let nextPromise = synthChunk(String(chunks[0].text || '').trim());
    for (let i = 0; i < chunks.length; i += 1) {
      if (hudState.generation !== gen) break;
      const curId = await nextPromise;
      if (i + 1 < chunks.length && hudState.generation === gen) {
        nextPromise = synthChunk(String(chunks[i + 1].text || '').trim());
      }
      if (curId && hudState.generation === gen) {
        await playAudioId(curId, gen);
      }
    }
  };

  const seenSpeechKeys = new Set();
  const markSpeechSeen = (gen, chunk, idx) => {
    const cid = chunk && (chunk.id || chunk.seq != null) ? String(chunk.id || chunk.seq) : `${idx}:${String(chunk?.text || '').trim()}`;
    const key = `${gen}:${cid}`;
    if (seenSpeechKeys.has(key)) return false;
    seenSpeechKeys.add(key);
    if (seenSpeechKeys.size > 120) {
      const oldest = seenSpeechKeys.values().next().value;
      if (oldest !== undefined) seenSpeechKeys.delete(oldest);
    }
    return true;
  };
  const sendUtterance = async (text) => {
    const sendSlot = currentSlotId;
    const sendRev = slotInputRev.get(sendSlot) || 0;
    setTrackedNote(null, '正在发送伴随字幕至当前主脑…');
    const res = await postWithWriteGate(ctx, {
      pluginId: 'see', family: 'see', action: 'hud-utterance',
      url: '/api/see/hud/utterance', body: { text, forwardToBrain: true, fromMic: false }, timeoutMs: 120_000,
    });
    if (!res.ok) {
      const sameSlot = currentSlotId === sendSlot;
      const unchangedEmpty = sameSlot
        && typeof inp !== 'undefined'
        && inp
        && !inp.value.trim()
        && (slotInputRev.get(sendSlot) || 0) === sendRev;
      if (unchangedEmpty) {
        inp.value = text;
        slotDrafts.set(sendSlot, text);
        slotFailedDrafts.delete(sendSlot);
        syncRestoreDraftBtn();
        setTrackedNote(false, `${String(res.error || '发送失败')}（已恢复草稿）`);
      } else {
        slotFailedDrafts.set(sendSlot, text);
        if (sameSlot) {
          syncRestoreDraftBtn();
          setTrackedNote(false, `${String(res.error || '发送失败')}（已保留当前新输入，未覆盖）`);
        } else {
          setTrackedNote(false, '上一槽发送失败，切回后可取回草稿。');
        }
      }
      return;
    }
    if (res.data && res.data.usedBrain) {
      hudState.lastUsedBrain = res.data.usedBrain;
      renderMeta();
    }
    setNote(msgEl, true, res.data && res.data.interrupted ? '本轮回复已被打断。' : '伴随字幕已同步。');
    if (res.data && Array.isArray(res.data.speechChunks) && res.data.speechChunks.length) {
      const gen = res.data.generation != null ? Number(res.data.generation) : hudState.generation;
      hudState.generation = gen;
      const fresh = res.data.speechChunks.filter((c, i) => markSpeechSeen(gen, c, i));
      if (fresh.length) void speakQueuePipelined(fresh, gen);
    }
  };

  function togglePopout() {
    if (hudState.miniHud && hudState.miniHud.win && !hudState.miniHud.win.closed) {
      try { hudState.miniHud.win.close(); } catch { /* ignore already closed */ }
      hudState.miniHud = null;
      renderMeta();
      setNote(msgEl, true, '已关闭浏览器独立字幕小窗。');
      return;
    }
    const win = window.open('', 'tars_see_live_hud', 'width=520,height=300,menubar=no,toolbar=no,location=no,status=no');
    if (!win) {
      setNote(msgEl, false, '浏览器拦截了弹窗，请允许本机弹窗或直接使用「打开桌面浮窗」。');
      return;
    }
    const doc = win.document;
    doc.title = 'TARS · 实时伴随浮窗';
    doc.head.replaceChildren();
    doc.body.replaceChildren();
    const css = doc.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/styles.css';
    doc.head.appendChild(css);
    doc.body.style.cssText = 'margin:0;padding:10px;background:var(--bg);color:var(--fg);display:flex;flex-direction:column;height:100vh;box-sizing:border-box;gap:8px;';
    const top = doc.createElement('div');
    top.style.cssText = 'display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--line);padding-bottom:6px;';
    const lbl = doc.createElement('span');
    lbl.textContent = 'LIVE HUD · 实时伴随字幕';
    lbl.style.cssText = 'font-family:var(--font-mono);font-size:12px;color:var(--led-hi);';
    const bStop = doc.createElement('button');
    bStop.type = 'button';
    bStop.textContent = '一键打断';
    bStop.style.cssText = 'border:1px solid var(--bad);background:transparent;color:var(--bad);font-family:var(--font-mono);font-size:11px;padding:3px 8px;cursor:pointer;';
    bStop.addEventListener('click', () => { void doHudInterrupt(); });
    top.append(lbl, bStop);
    const box = doc.createElement('div');
    box.style.cssText = 'flex:1 1 auto;overflow-y:auto;border:1px solid var(--line);background:var(--bg-2);padding:8px;display:flex;flex-direction:column;gap:4px;';
    doc.body.append(top, box);
    win.addEventListener('beforeunload', () => {
      hudState.miniHud = null;
      renderMeta();
    });
    const render = (items) => {
      box.replaceChildren();
      for (const it of (items || []).slice(-14)) {
        const line = doc.createElement('div');
        line.style.fontSize = '12.5px';
        const w = doc.createElement('span');
        w.textContent = `[${it.speaker || it.role}] `;
        w.style.color = it.role === 'assistant' ? 'var(--led-hi)' : 'var(--ok)';
        line.append(w, doc.createTextNode(String(it.text || '')));
        box.appendChild(line);
      }
      box.scrollTop = box.scrollHeight;
    };
    render(hudState.subtitles);
    hudState.miniHud = { win, render };
    renderMeta();
    setNote(msgEl, true, '已弹出浏览器独立字幕小窗。');
  }

  const duplexBtn = pseudoButton(ui, '开启双工语音', 'see-obs-btn is-primary', () => {
    const next = !audioDevState.micListening;
    void applyAudioDevicePatch({
      micListening: next,
      ...(next ? { autoBargeIn: true } : {}),
    });
  });
  duplexBtn.setAttribute('data-tars-tip', '开启实时麦克风监听 + 开口自动打断（VAD）；是否合成语音由「语音：开 / 仅字幕」独立控制');

  const loopbackBtn = pseudoButton(ui, '原声字幕', 'see-obs-btn is-ghost', () => {
    void applyAudioDevicePatch({ loopbackListening: !audioDevState.loopbackListening });
  });
  loopbackBtn.setAttribute('data-tars-tip', '开启 WASAPI 系统音频回环，实时转写电影或游戏原声');

  const interruptBtn = pseudoButton(ui, '打断', 'see-obs-btn is-danger', () => { void doHudInterrupt(); });
  interruptBtn.setAttribute('data-tars-tip', '立即中止当前播报与准星动作（≤600ms，热键 Alt+Shift+X）');
  const stopAllBtn = pseudoButton(ui, '停止全部', 'see-obs-btn is-danger', async () => {
    setNote(msgEl, null, '正在逐项停止全部自主子系统…');
    const res = await postWithWriteGate(ctx, {
      pluginId: 'see', family: 'see', action: 'hud-stop-all',
      url: '/api/see/hud/stop-all', body: { reason: 'ui_stop_all' }, buttonEl: stopAllBtn, timeoutMs: 12_000,
    });
    const receipts = res && res.data && res.data.receipts && typeof res.data.receipts === 'object'
      ? res.data.receipts
      : null;
    if (res && res.data && Object.prototype.hasOwnProperty.call(res.data, 'liveStream')) {
      hudState.liveStream = res.data.liveStream || { state: 'stopped', running: false };
      renderMeta();
    }
    if (!receipts) {
      setNote(msgEl, false, `停止全部失败：${String((res && res.error) || '请求未确认')}`);
      return;
    }
    const fmt = (k, lbl) => {
      const item = receipts[k];
      if (!item) return `${lbl}:未知`;
      return `${lbl}:${item.ok ? '已停' : `未确认(${item.detail || 'err'})`}`;
    };
    const summary = [
      fmt('turnInterrupted', '回合'),
      fmt('dshCancelled', 'DSH'),
      fmt('liveStreamStopped', '实时流'),
      fmt('lumineEstop', '急停'),
      fmt('heldKeysReleased', '按键'),
    ].join(' · ');
    const allOk = Boolean(res.ok && res.data && res.data.partial !== true);
    setNote(msgEl, allOk, allOk ? summary : `部分未确认：${summary}`);
    void refreshHudState();
  });
  stopAllBtn.setAttribute('data-tars-tip', '一键停止当前回合、DSH 忙碌任务、1fps 实时视频流、小脑急停与释放按键并逐项汇报回执（不含麦克风/回环采音与全局动作闸）');

  const drawer = ui.el('div', 'see-hud-drawer');
  drawer.hidden = true;
  const settingsBtn = pseudoButton(ui, '设置 ▾', 'see-obs-btn is-ghost', () => {
    drawer.hidden = !drawer.hidden;
    settingsBtn.textContent = drawer.hidden ? '设置 ▾' : '设置 ▴';
  });
  settingsBtn.setAttribute('data-tars-tip', '展开设备选择、音色、模式、穿透锁、复盘与浏览器小窗');

  const ctrlRow = ui.el('div');
  ctrlRow.style.display = 'flex';
  ctrlRow.style.gap = '6px';
  ctrlRow.style.flexWrap = 'wrap';
  ctrlRow.style.alignItems = 'center';
  async function toggleLiveStream() {
    const running = Boolean(hudState.liveStream && hudState.liveStream.running);
    setTrackedNote(true, running ? '正在停止 1fps 实时视频流…' : '正在建立 Gemini Live 1fps 实时视频流…', 'live_stream');
    const res = running
      ? await postWithWriteGate(ctx, {
          pluginId: 'see', family: 'see', action: 'hud-live-stream-stop',
          url: '/api/see/hud/live-stream/stop', body: { reason: 'ui_stop_live_stream' }, buttonEl: liveStreamBtn, timeoutMs: 10_000,
        })
      : await postWithWriteGate(ctx, {
          pluginId: 'see', family: 'see', action: 'hud-live-stream',
          url: '/api/see/hud/live-stream', body: { action: 'start' }, buttonEl: liveStreamBtn, timeoutMs: 22_000,
        });
    if (res.ok) {
      hudState.liveStream = (res.data && res.data.liveStream) || null;
      renderMeta();
      setTrackedNote(
        true,
        running ? '已停止 1fps 实时视频流。' : '已开启 1fps 实时视频流（持续看屏，闲置 3 分钟自动断开）。',
        running ? '' : 'live_stream',
      );
    } else {
      const detail = (res.data && (res.data.detail || res.data.error)) || res.error || '连接失败';
      setTrackedNote(false, `实时流${running ? '停止' : '启动'}失败：${detail}`, 'live_stream');
    }
  }

  const asrQuickToggleBtn = pseudoButton(ui, '启动 ASR', 'see-obs-btn is-primary', () => {
    void runAsrService(audioDevState.asrReachable ? 'restart' : 'start', asrQuickToggleBtn);
  });
  asrQuickToggleBtn.setAttribute('data-tars-tip', '一键启动或重启本地 SenseVoice 语音识别服务 (:6006)');
  const asrQuickStopBtn = pseudoButton(ui, '停 ASR', 'see-obs-btn is-danger', () => {
    void runAsrService('stop', asrQuickStopBtn);
  });
  asrQuickStopBtn.style.display = 'none';
  asrQuickStopBtn.setAttribute('data-tars-tip', '停止本地 SenseVoice 语音识别服务 (:6006)');

  ctrlRow.append(asrQuickToggleBtn, asrQuickStopBtn, duplexBtn, overlayBtn, liveStreamBtn, lockBtn, loopbackBtn, voiceToggleBtn, interruptBtn, stopAllBtn, settingsBtn);

  const advRow = ui.el('div');
  advRow.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;';
  const companionModeBtn = pseudoButton(ui, '伴随只读', 'see-obs-btn is-ghost', () => { void doHudMode('companion'); });
  const controlModeBtn = pseudoButton(ui, '鼠标操控', 'see-obs-btn is-ghost', () => { void doHudMode('control'); });
  controlModeBtn.setAttribute('data-tars-tip', '支持鼠标移动/点击/拖拽/滚轮/键盘/输入；已并入通用动作闸（allowDesktop），未放行时自动拦截');
  const recapBtn = pseudoButton(ui, '沉淀复盘', 'see-obs-btn is-ghost', () => { void triggerManualRecap(); });
  recapBtn.setAttribute('data-tars-tip', '将本轮陪看/对话压缩写入私有存档与 QQ 私聊工作记忆');
  advRow.append(companionModeBtn, controlModeBtn, recapBtn, popoutBtn);

  const optsRow = ui.el('div');
  optsRow.style.cssText = 'display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:6px 0 0;border-top:1px solid var(--line);';
  const voiceWrap = ui.el('span');
  voiceWrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-family:var(--font-mono);color:var(--fg-2);';
  voiceWrap.append(ui.el('span', null, '播报音色'), voiceSelect);
  voiceWrap.setAttribute('data-tars-tip', '默认「跟随情绪自动」：零额外请求按语气切换缓存参考音（开心→bright · 平静→chat · 温柔→warm · 低落→soft）');
  voiceSelect.addEventListener('change', () => {
    void saveHudPatch({ ttsVoice: voiceSelect.value });
  });
  const followWrap = ui.el('span');
  followWrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-family:var(--font-mono);color:var(--fg-2);';
  followWrap.append(ui.el('span', null, '字幕位置'), followSelect);
  followWrap.setAttribute('data-tars-tip', '桌面浮窗停靠模式：跟随状态标 / 跟随 AI 虚拟鼠标 / 跟随本机鼠标 / 自动避让（约束在当前显示器工作区内）');
  const captionSizeWrap = ui.el('label');
  captionSizeWrap.style.cssText = 'display:inline-flex;align-items:center;gap:5px;font-family:var(--font-mono);font-size:11px;color:var(--fg-2);';
  const captionSizeSelect = ui.el('select');
  captionSizeSelect.className = 'nav-grp-select';
  captionSizeSelect.style.cssText = 'height:24px;padding:0 20px 0 6px;border:1px solid var(--line-strong);background:var(--surface);color:var(--fg);font-family:var(--font-mono);font-size:11px;';
  [
    ['12', '12px'],
    ['14', '14px'],
    ['15', '15px (默认)'],
    ['17', '17px'],
    ['20', '20px'],
    ['22', '22px'],
  ].forEach(([v, lbl]) => {
    const o = ui.el('option', null, lbl);
    o.value = v;
    captionSizeSelect.appendChild(o);
  });
  captionSizeSelect.value = '15';
  captionSizeSelect.addEventListener('change', async () => {
    const prev = String((hudState.config && hudState.config.captionFontSize) || 15);
    const next = Number(captionSizeSelect.value);
    const res = await saveHudPatch({ captionFontSize: next });
    if (res && res.ok) {
      setNote(msgEl, res.data && res.data.persisted !== false, `字幕字号已设为 ${next}px（Vivian 也可按需自动调整）。`);
    } else {
      captionSizeSelect.value = prev;
    }
  });
  captionSizeWrap.append(ui.el('span', null, '字幕字号'), captionSizeSelect);
  captionSizeWrap.setAttribute('data-tars-tip', '高对比纯黑背景字幕字号；Vivian 也可在对话中自动调整字号与何时隐藏');
  const cuaWrap = ui.el('span');
  cuaWrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-family:var(--font-mono);color:var(--fg-2);';
  cuaWrap.append(ui.el('span', null, '操控引擎'), cuaSelect);
  cuaWrap.setAttribute('data-tars-tip', '可热切成熟开源后端：内置 SoM+UIA / OmniParser V2 (:8000) / Microsoft UFO (:8008) / UI-TARS (:8010)；离线时自动回退内置引擎');
  overlayAudioCtl.lbl.setAttribute('data-tars-tip', '开启后桌面浮窗运行时由浮窗独占发声，避免与网页双响回声');
  const resetPosBtn = pseudoButton(ui, '重置浮窗位置', 'see-obs-btn is-ghost', async () => {
    const res = await postWithWriteGate(ctx, {
      pluginId: 'see', family: 'see', action: 'hud-overlay-reset-pos',
      url: '/api/see/hud/overlay/reset-position', body: {}, buttonEl: resetPosBtn, timeoutMs: 6000,
    });
    if (res.ok) setNote(msgEl, true, '浮窗位置已重置为默认右下角。');
    else setNote(msgEl, false, String(res.error || '重置浮窗位置失败'));
  });
  const brainRouteWrap = ui.el('label');
  brainRouteWrap.style.cssText = 'display:inline-flex;align-items:center;gap:5px;font-family:var(--font-mono);font-size:11px;color:var(--fg-2);';
  const brainRouteSelect = ui.el('select');
  brainRouteSelect.className = 'nav-grp-select';
  brainRouteSelect.style.cssText = 'height:24px;padding:0 20px 0 6px;border:1px solid var(--line-strong);background:var(--surface);color:var(--fg);font-family:var(--font-mono);font-size:11px;';
  [
    ['auto', '自动跟随 DSH (推荐)'],
    ['local', '本地优先（可回退在线）'],
    ['local-only', '仅本地（禁止回退云端）'],
    ['cloud', '强制在线多模态'],
  ].forEach(([v, lbl]) => {
    const o = ui.el('option', null, lbl);
    o.value = v;
    brainRouteSelect.appendChild(o);
  });
  brainRouteSelect.addEventListener('change', async () => {
    const prev = (hudState.config && hudState.config.brainRouteMode) || 'auto';
    const next = brainRouteSelect.value;
    const res = await saveHudPatch({ brainRouteMode: next });
    if (res && res.ok) {
      setNote(msgEl, res.data && res.data.persisted !== false, res.data && res.data.persisted === false
        ? '大脑路由已临时生效，但落盘保存失败（重启后可能恢复旧值）。'
        : '已切换自主陪伴大脑路由策略。');
    } else {
      brainRouteSelect.value = prev;
    }
  });
  brainRouteWrap.append(ui.el('span', null, '大脑路由'), brainRouteSelect);
  const cursorModeWrap = ui.el('label');
  cursorModeWrap.style.cssText = 'display:inline-flex;align-items:center;gap:5px;font-family:var(--font-mono);font-size:11px;color:var(--fg-2);';
  const cursorModeSelect = ui.el('select');
  cursorModeSelect.className = 'nav-grp-select';
  cursorModeSelect.style.cssText = 'height:24px;padding:0 20px 0 6px;border:1px solid var(--line-strong);background:var(--surface);color:var(--fg);font-family:var(--font-mono);font-size:11px;';
  [
    ['ai', '她的鼠标（不抢指针）'],
    ['user', '我的鼠标（真实指针）'],
  ].forEach(([v, lbl]) => {
    const o = ui.el('option', null, lbl);
    o.value = v;
    cursorModeSelect.appendChild(o);
  });
  cursorModeSelect.addEventListener('change', async () => {
    const prev = (hudState.config && hudState.config.cursorMode) || 'ai';
    const next = cursorModeSelect.value;
    const res = await saveHudPatch({ cursorMode: next });
    if (res && res.ok) {
      setNote(msgEl, res.data && res.data.persisted !== false, next === 'user'
        ? '已切换为「我的鼠标」：操作后不弹回指针，最兼容游戏与悬停菜单。'
        : '已切换为「她的鼠标」：使用虚拟准星，操作后自动恢复原指针位置。');
    } else {
      cursorModeSelect.value = prev;
    }
  });
  cursorModeWrap.append(ui.el('span', null, '鼠标控制'), cursorModeSelect);
  cursorModeWrap.setAttribute('data-tars-tip', '她的鼠标：操作后弹回原位不抢指针；我的鼠标：直接移动真实指针不弹回（游戏/拖拽/悬停更稳定），Vivian 也可按需自行切换');
  const asrBackendWrap = ui.el('label');
  asrBackendWrap.style.cssText = 'display:inline-flex;align-items:center;gap:5px;font-family:var(--font-mono);font-size:11px;color:var(--fg-2);';
  const asrBackendSelect = ui.el('select');
  asrBackendSelect.className = 'nav-grp-select';
  asrBackendSelect.style.cssText = 'height:24px;padding:0 20px 0 6px;border:1px solid var(--line-strong);background:var(--surface);color:var(--fg);font-family:var(--font-mono);font-size:11px;';
  [
    ['sherpa-onnx-sensevoice', 'SenseVoice (:6006)'],
    ['tinyasr-wasm', 'TinyASR（本地 WASM · 36MB）'],
    ['browser-webspeech', '浏览器原生语音'],
    ['whisper-cpp', 'Whisper.cpp HTTP'],
  ].forEach(([v, lbl]) => {
    const o = ui.el('option', null, lbl);
    o.value = v;
    asrBackendSelect.appendChild(o);
  });
  asrBackendSelect.addEventListener('change', async () => {
    const prev = (hudState.config && hudState.config.asrBackend) || 'sherpa-onnx-sensevoice';
    const next = asrBackendSelect.value;
    const res = await saveHudPatch({ asrBackend: next });
    if (res && res.ok) {
      setNote(msgEl, true, next === 'tinyasr-wasm'
        ? '已切换为 TinyASR（本地 WASM · 35.5MB 零显存）。'
        : `已切换语音识别后端：${next}`);
      await loadAudioDevices();
    } else {
      asrBackendSelect.value = prev;
    }
  });
  asrBackendWrap.append(ui.el('span', null, '语音识别'), asrBackendSelect);
  optsRow.append(voiceWrap, asrBackendWrap, brainRouteWrap, followWrap, captionSizeWrap, resetPosBtn, cuaWrap, cursorModeWrap, virtualCursorCtl.lbl, mirrorWatchCtl.lbl, overlayAudioCtl.lbl);

  /* --- 音频设备选择（收纳进设置抽屉） --- */
  const devPanel = ui.el('div');
  devPanel.style.cssText = 'display:flex;flex-direction:column;gap:8px;padding-top:8px;border-top:1px solid var(--line);';
  const devHead = ui.el('div');
  devHead.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;';
  const devTitle = ui.el('span', null, '语音设备（WASAPI）');
  devTitle.style.cssText = 'font-family:var(--font-mono);font-size:11.5px;color:var(--led-hi);';
  const devStatus = ui.el('span', null, '探测中…');
  devStatus.style.cssText = 'font-family:var(--font-mono);font-size:11px;color:var(--fg-2);';
  async function runAsrService(action, btnEl) {
    const labelMap = { start: '启动', stop: '停止', restart: '重启' };
    const lbl = labelMap[action] || action;
    const isTiny = hudState.config && hudState.config.asrBackend === 'tinyasr-wasm';
    devStatus.textContent = isTiny ? `TinyASR ${lbl}中…` : `正在${lbl} :6006…`;
    devStatus.style.color = 'var(--fg-2)';
    setNote(msgEl, null, isTiny ? `正在${lbl} TinyASR 本地 WASM…` : `正在${lbl} SenseVoice 语音识别 (:6006)…`);
    const res = await postWithWriteGate(ctx, {
      pluginId: 'see', family: 'see', action: 'hud-asr-service',
      url: '/api/see/hud/asr-service', body: { action },
      buttonEl: btnEl || asrQuickToggleBtn,
      lockKey: 'see-hud-asr-service',
      busyText: `${lbl}中…`,
      timeoutMs: 22_000,
    });
    if (!res.ok) {
      const detail = (res.data && (res.data.detail || res.data.error)) || res.detail || res.error || `语音引擎${lbl}失败`;
      setNote(msgEl, false, String(detail));
    } else {
      const okTxt = isTiny
        ? (action === 'stop' ? 'TinyASR 为进程内按需引擎，已切换待命。' : 'TinyASR 本地 WASM 已预热就绪。')
        : (action === 'stop' ? 'SenseVoice :6006 已停止。' : `SenseVoice :6006 已${lbl}并在线。`);
      setNote(msgEl, true, okTxt);
    }
    await loadAudioDevices();
  }
  const devRefreshBtn = pseudoButton(ui, '刷新设备', 'see-obs-btn is-ghost', () => { void loadAudioDevices(); });
  const devRight = ui.el('span');
  devRight.style.cssText = 'display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;';
  devRight.append(devStatus, devRefreshBtn);
  devHead.append(devTitle, devRight);

  const makeDevSelect = (labelTxt, onChange) => {
    const col = ui.el('label');
    col.style.cssText = 'display:grid;grid-template-columns:168px minmax(0,1fr);align-items:center;gap:8px;min-width:0;font-family:var(--font-mono);font-size:11px;color:var(--fg-2);';
    const sel = ui.el('select');
    sel.className = 'nav-grp-select';
    sel.style.cssText = 'width:100%;min-width:0;max-width:100%;box-sizing:border-box;height:28px;padding:0 24px 0 8px;border:1px solid var(--line-strong);background:var(--surface);color:var(--fg);font-family:var(--font-mono);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
    sel.addEventListener('change', () => onChange(sel.value));
    col.append(ui.el('span', null, labelTxt), sel);
    return { col, sel };
  };

  const micDev = makeDevSelect('输入设备（麦克风）', (v) => { void applyAudioDevicePatch({ micDevice: v }); });
  const outDev = makeDevSelect('输出设备（扬声器 / 耳机）', (v) => {
    void applyAudioDevicePatch({ outputDevice: v });
    if (typeof audioEl.setSinkId === 'function' && v && v !== 'default') {
      void audioEl.setSinkId(v).catch(() => { /* browser sinkId requires matching mediaDeviceId */ });
    }
  });
  const lbDev = makeDevSelect('系统原声回环（陪看/游戏）', (v) => { void applyAudioDevicePatch({ loopbackDevice: v }); });

  const devGrid = ui.el('div');
  devGrid.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
  devGrid.append(micDev.col, outDev.col, lbDev.col);

  const devActRow = ui.el('div');
  devActRow.style.cssText = 'display:flex;align-items:center;gap:12px;flex-wrap:wrap;';
  const bargeCtl = makeCheck('开口自动打断（VAD）', (checked) => {
    void applyAudioDevicePatch({ autoBargeIn: checked });
  });
  const vadWrap = ui.el('span');
  vadWrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;font-family:var(--font-mono);font-size:11px;color:var(--fg-2);';
  vadWrap.setAttribute('data-tars-tip', 'Silero VAD 触发阈值：值越低越敏感，嘈杂环境可调高至 0.60–0.75');
  const vadSlider = ui.el('input');
  vadSlider.type = 'range';
  vadSlider.min = '0.20';
  vadSlider.max = '0.90';
  vadSlider.step = '0.05';
  vadSlider.value = '0.50';
  vadSlider.style.width = '96px';
  const vadVal = ui.el('span', null, '0.50');
  vadSlider.addEventListener('input', () => { vadVal.textContent = Number(vadSlider.value).toFixed(2); });
  vadSlider.addEventListener('change', () => { void applyAudioDevicePatch({ vadThreshold: Number(vadSlider.value) }); });
  vadWrap.append(ui.el('span', null, 'VAD 阈值'), vadSlider, vadVal);
  devActRow.append(bargeCtl.lbl, vadWrap);
  devPanel.append(devHead, devGrid, devActRow);

  drawer.append(devPanel, optsRow, advRow);

  const audioDevState = {
    asrReachable: false,
    micListening: false,
    loopbackListening: false,
    prefMicListening: false,
    prefLoopbackListening: false,
  };

  function fillDevSelect(sel, list, selected, fallbackLabel) {
    sel.replaceChildren();
    const defOpt = ui.el('option', null, fallbackLabel);
    defOpt.value = 'default';
    sel.appendChild(defOpt);
    for (const d of Array.isArray(list) ? list : []) {
      const opt = ui.el('option', null, `${d.name}${d.isDefault ? ' [系统默认]' : ''}`);
      opt.value = String(d.id || d.name || '');
      opt.title = opt.textContent;
      sel.appendChild(opt);
    }
    if (selected && Array.from(sel.options).some((o) => o.value === selected)) {
      sel.value = selected;
    } else {
      sel.value = 'default';
    }
  }

  function renderAudioDevButtons() {
    asrQuickToggleBtn.textContent = audioDevState.asrReachable ? '重启 ASR' : '启动 ASR';
    asrQuickToggleBtn.className = audioDevState.asrReachable ? 'see-obs-btn is-ghost' : 'see-obs-btn is-primary';
    asrQuickStopBtn.style.display = audioDevState.asrReachable ? '' : 'none';
    duplexBtn.textContent = audioDevState.micListening ? '停止双工语音' : '开启双工语音';
    duplexBtn.className = audioDevState.micListening ? 'see-obs-btn is-warn' : 'see-obs-btn is-primary';
    loopbackBtn.textContent = audioDevState.loopbackListening ? '停止原声字幕' : '原声字幕';
    loopbackBtn.className = audioDevState.loopbackListening ? 'see-obs-btn is-warn' : 'see-obs-btn is-ghost';
  }

  async function loadAudioDevices() {
    devStatus.textContent = '正在扫描本机音频设备…';
    try {
      const res = await ctx.api.get('/api/see/hud/audio-devices');
      if (!res) return;
      audioDevState.asrReachable = res.asrReachable === true;
      const stDev = res.state || {};
      const prefDev = res.preferences || {};
      // CP-07: Live capture buttons strictly follow actual sidecar reachability & listening state.
      audioDevState.micListening = res.asrReachable === true && stDev.micListening === true;
      audioDevState.loopbackListening = res.asrReachable === true && stDev.loopbackListening === true;
      audioDevState.prefMicListening = prefDev.micListening === true;
      audioDevState.prefLoopbackListening = prefDev.loopbackListening === true;
      bargeCtl.cb.checked = stDev.autoBargeIn !== false;
      if (Number.isFinite(Number(stDev.vadThreshold))) {
        vadSlider.value = Number(stDev.vadThreshold).toFixed(2);
        vadVal.textContent = Number(stDev.vadThreshold).toFixed(2);
      }
      fillDevSelect(micDev.sel, res.inputs, stDev.micDevice, '系统默认麦克风');
      fillDevSelect(outDev.sel, res.outputs, stDev.outputDevice, '系统默认扬声器 / 耳机');
      fillDevSelect(lbDev.sel, res.loopbacks, stDev.loopbackDevice, '系统默认输出回环');
      renderAudioDevButtons();
      if (res.asrReachable) {
        devStatus.textContent = `:6006 在线`;
        devStatus.style.color = 'var(--ok)';
        devStatus.setAttribute('data-tars-tip', `已连接 SenseVoice :6006\n麦 ${res.inputs.length} · 输出 ${res.outputs.length} · 回环 ${res.loopbacks.length}`);
        asrBadge.textContent = 'ASR 就绪';
        asrBadge.style.color = 'var(--ok)';
      } else {
        devStatus.textContent = (audioDevState.prefMicListening || audioDevState.prefLoopbackListening)
          ? ':6006 未启动（已存监听偏好）'
          : ':6006 未启动';
        devStatus.style.color = 'var(--warn)';
        devStatus.setAttribute('data-tars-tip', '先启动本地 SenseVoice :6006 可启用 WASAPI 设备切换、双工语音与自动打断');
        asrBadge.textContent = 'ASR 离线';
        asrBadge.style.color = 'var(--fg-3)';
      }
      if (hudState.probes) {
        hudState.probes.asr = { ...(hudState.probes.asr || {}), reachable: res.asrReachable === true };
      }
    } catch {
      devStatus.textContent = '音频设备接口暂不可达';
      devStatus.style.color = 'var(--warn)';
    }
  }

  async function applyAudioDevicePatch(patch) {
    const res = await postWithWriteGate(ctx, {
      pluginId: 'see', family: 'see', action: 'hud-audio-devices',
      url: '/api/see/hud/audio-devices', body: patch, timeoutMs: 10_000,
    });
    if (!res.ok) {
      setNote(msgEl, false, String(res.error || '音频设备设置失败'));
      return;
    }
    const d = res.data || {};
    if (d.config) hudState.config = d.config;
    const s = d.sidecarState || {};
    audioDevState.micListening = d.sidecarSynced ? (s.micListening === true) : false;
    audioDevState.loopbackListening = d.sidecarSynced ? (s.loopbackListening === true) : false;
    renderAudioDevButtons();
    renderMeta();
    const persistWarn = d.persisted === false ? '（落盘失败，重启后可能恢复旧值）' : '';
    setNote(
      msgEl,
      Boolean(d.sidecarSynced) && d.persisted !== false,
      d.sidecarSynced
        ? `音频设备与监听设置已实时同步到 SenseVoice :6006${persistWarn}。`
        : `SenseVoice :6006 未就绪，当前未开始采集（偏好${d.persisted === false ? '未保存' : '已保存，待启动后生效'}）。`,
    );
  }

  const sendRow = ui.el('div');
  sendRow.style.cssText = 'display:flex;align-items:center;gap:6px;width:100%;flex-wrap:nowrap;';
  const inp = ui.el('input');
  inp.type = 'text';
  inp.placeholder = '输入对话，回车发送…';
  inp.style.cssText = 'flex:1 1 auto;min-width:0;width:auto;padding:5px 8px;border:1px solid var(--line-strong);background:var(--bg);color:var(--fg);font-family:var(--font-mono);font-size:12px;';
  const restoreDraftBtn = pseudoButton(ui, '取回失败草稿', 'see-obs-btn is-ghost', () => {
    const fd = slotFailedDrafts.get(currentSlotId) || '';
    if (!fd) { syncRestoreDraftBtn(); return; }
    inp.value = fd;
    slotDrafts.set(currentSlotId, fd);
    slotInputRev.set(currentSlotId, (slotInputRev.get(currentSlotId) || 0) + 1);
    slotFailedDrafts.delete(currentSlotId);
    syncRestoreDraftBtn();
    inp.focus();
  });
  restoreDraftBtn.hidden = true;
  const sendNow = () => {
    const v = inp.value.trim();
    if (!v) return;
    inp.value = '';
    slotDrafts.set(currentSlotId, '');
    void sendUtterance(v);
  };
  inp.addEventListener('input', () => {
    slotDrafts.set(currentSlotId, inp.value);
    slotInputRev.set(currentSlotId, (slotInputRev.get(currentSlotId) || 0) + 1);
  });
  inp.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || e.repeat) return;
    if (e.key === 'Enter') sendNow();
  });
  sendRow.append(inp, restoreDraftBtn, pseudoButton(ui, '发送', 'see-obs-btn is-primary', sendNow));

  // CP-10: Place collapsible settings drawer BELOW sendRow so expanding settings never pushes Send off-screen.
  wrap.append(head, ctrlRow, feed, sendRow, traceDetails, drawer, msgEl, audioEl);

  void loadAudioDevices();

  void ctx.api.get('/api/tts/voices').then((res) => {
    if (!res || !Array.isArray(res.items)) return;
    voiceSelect.replaceChildren();
    const autoOpt = ui.el('option', null, '跟随情绪自动（推荐） · auto');
    autoOpt.value = 'auto';
    voiceSelect.appendChild(autoOpt);
    for (const v of res.items) {
      const opt = ui.el('option', null, `${v.label || '音色'} · ${v.id}`);
      opt.value = String(v.id || '');
      voiceSelect.appendChild(opt);
    }
    const desired = (hudState.config && hudState.config.ttsVoice) || 'auto';
    if (Array.from(voiceSelect.options).some((o) => o.value === desired)) {
      voiceSelect.value = desired;
    } else {
      voiceSelect.value = 'auto';
    }
  }).catch(() => { /* keep empty selector if TTS offline */ });

  void refreshHudState().then((st) => {
    if (!st) setNote(msgEl, false, '伴随浮窗接口暂不可达');
  });

  if (typeof EventSource !== 'undefined') {
    try {
      const es = new EventSource('/api/see/hud/stream');
      state.hudEs = es;
      es.addEventListener('subtitle', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data && data.item) { hudState.subtitles.push(data.item); renderFeed(); }
        } catch { /* ignore malformed SSE */ }
      });
      es.addEventListener('trace', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data && data.item) {
            hudState.traces.push(data.item);
            if (hudState.traces.length > 40) hudState.traces = hudState.traces.slice(-40);
            renderTraces();
          }
        } catch { /* ignore malformed SSE */ }
      });
      es.addEventListener('speech', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data && Array.isArray(data.chunks) && data.chunks.length) {
            const gen = Number(data.generation || hudState.generation);
            hudState.generation = gen;
            const fresh = data.chunks.filter((c, i) => markSpeechSeen(gen, c, i));
            if (fresh.length) void speakQueuePipelined(fresh, gen);
          }
        } catch { /* ignore malformed SSE */ }
      });
      es.addEventListener('interrupt', (ev) => {
        let reason = '';
        try {
          const data = JSON.parse(ev.data);
          if (data && data.generation != null) hudState.generation = Number(data.generation);
          else hudState.generation += 1;
          reason = String((data && data.reason) || '');
        } catch {
          hudState.generation += 1;
        }
        stopLocalAudio();
        if (reason === 'slot_switch') {
          if (!slotSwitchPending) {
            slotDrafts.set(currentSlotId, inp.value);
          }
          slotSwitchPending = true;
          inp.value = '';
          restoreDraftBtn.hidden = true;
          if (lastNoteKind === 'live_stream') {
            setTrackedNote(null, '');
          }
          hudState.subtitles = [];
          hudState.traces = [];
          hudState.liveStream = { state: 'stopped', running: false };
          hudState.lastUsedBrain = null;
          seenSpeechKeys.clear();
          renderMeta();
          renderFeed();
          renderTraces();
          void refreshHudState();
        }
      });
      es.addEventListener('mode', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (hudState.config && data && data.mode) { hudState.config = { ...hudState.config, mode: data.mode }; renderMeta(); }
        } catch { /* ignore malformed SSE */ }
      });
      es.addEventListener('config', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data && data.config) {
            const prevRoute = hudState.config && hudState.config.brainRouteMode;
            hudState.config = data.config;
            renderMeta();
            if (prevRoute !== data.config.brainRouteMode) {
              void refreshHudState();
            }
          }
        } catch { /* ignore malformed SSE */ }
      });
      es.addEventListener('overlay', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data && data.overlay) {
            hudState.overlay = { ...hudState.overlay, running: data.overlay.running === true, pid: data.overlay.pid ?? null };
            renderMeta();
          }
        } catch { /* ignore malformed SSE */ }
      });
      es.addEventListener('live_stream', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data && Object.prototype.hasOwnProperty.call(data, 'liveStream')) {
            hudState.liveStream = data.liveStream || { state: 'stopped', running: false };
            renderMeta();
            if (!hudState.liveStream.running && lastNoteKind === 'live_stream') {
              setTrackedNote(null, '1fps 实时视频流已停止。');
            }
          }
        } catch { /* ignore malformed SSE */ }
      });
    } catch { /* ignore SSE error */ }
  }

  // 切回控制台标签时补做一次浮窗存活对账，防止异常退出导致按钮滞留；节点销毁自动解绑
  const onVisSync = () => {
    if (!wrap.isConnected) {
      document.removeEventListener('visibilitychange', onVisSync);
      return;
    }
    if (document.hidden) return;
    void ctx.api.get('/api/see/hud/overlay/status').then((res) => {
      if (res && res.overlay) {
        hudState.overlay = res.overlay;
        renderMeta();
      }
    }).catch(() => { /* ignore transient offline */ });
  };
  document.addEventListener('visibilitychange', onVisSync);

  return wrap;
}
