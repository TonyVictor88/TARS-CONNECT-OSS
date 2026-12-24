/**
 * obs-model.js —— 陪看控制台纯数据投影层（W213-A / W218 来源收敛 6 → 4）
 * 浏览器 ESM 与 Node 直 import 双用：零 import、零 Node API、零 DOM，不改写入参。
 * 数据面见 GET /api/see/watch · GET /api/see/shots；增量字段一律缺省降级不抛。
 * 校正：region 是字符串名不是矩形；失败三档 >=3 / 停播且 failed>0 / lastError => error·bad。
 */
/** OCR 字幕条默认区域（0~1 小数），真源 qq-bridge/src/subtitle-ocr.js DEFAULT_REGION。 */
export const DEFAULT_OCR_REGION = Object.freeze({ x: 0.06, y: 0.8, w: 0.88, h: 0.16 });
const DEFAULT_PCT = Object.freeze({ left: '6%', top: '80%', width: '88%', height: '16%' });

/** W218：来源 6 → 4；历史值 main/left/bottom/screen/display 归一化到 monitor。 */
export const SOURCE_META = Object.freeze([
  Object.freeze({ id: 'monitor', name: '本机显示器' }),
  Object.freeze({ id: 'window', name: '指定窗口' }),
  Object.freeze({ id: 'cinema', name: '本地影片' }),
  Object.freeze({ id: 'peer', name: '手机对端' }),
]);

export const SOURCE_IDS = Object.freeze(SOURCE_META.map((item) => item.id));
const LEGACY_MONITOR_IDS = new Set(['monitor', 'main', 'left', 'bottom', 'screen', 'display']);

/** 旧来源标识归一化为 4 项规范 ID；空值/未知值回退 fallback（默认 monitor）。 */
export function normalizeSourceId(raw, fallback = 'monitor') {
  const key = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!key) return fallback;
  if (LEGACY_MONITOR_IDS.has(key)) return 'monitor';
  return SOURCE_IDS.includes(key) ? key : fallback;
}

/** 按码点截断展示文案（超长补省略号），不截坏 emoji / 代理对。 */
export function truncateLabel(text, maxChars = 18) {
  const chars = Array.from(String(text == null ? '' : text).replace(/\s+/g, ' ').trim());
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') + '…' : chars.join('');
}

const BACKEND_LABEL = {
  wgc: 'WGC 图形捕获',
  gdi: 'GDI 回退',
  cinema: '本地影片',
  peer: '手机对端',
  unknown: '未知后端',
};

/** 桥侧后端原值归一化：别名收敛到 wgc/gdi/cinema/peer，其它或空 => unknown。 */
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
/** 可选数值：入参 null/undefined 或非有限值一律返回 null，不把 null 强转成 0。 */
function optNum(v) {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
/** 解析事件时间戳：number 毫秒或 ISO 字符串；解析失败返回 null，不抛。 */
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
/** 翻译停播 / 失败原因为中文单行人话；空值返回 ''，其它截断 120 字。 */
export function translateWatchError(rawReason) {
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

/** 计算 OCR 字幕条百分比框样式：接受 0~1 小数矩形或已是百分比对象；非法/缺省回默认框，越界夹到 [0,1]。
 *  返回键序固定：left, top, width, height。 */
export function computeOcrBoxStyle(region) {
  if (region == null || typeof region !== 'object') return { ...DEFAULT_PCT };

  // 已是百分比对象：任一百分比键存在即走此路。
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

  // 0~1 小数矩形：四个值必须都是有限数值，否则整体回默认。
  const { x, y, w, h } = region;
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  if (!isNum(x) || !isNum(y) || !isNum(w) || !isNum(h)) {
    return { ...DEFAULT_PCT };
  }
  return {
    left: `${clamp01(x) * 100}%`,
    top: `${clamp01(y) * 100}%`,
    width: `${clamp01(w) * 100}%`,
    height: `${clamp01(h) * 100}%`,
  };
}

/** 显示器展示名：前端选中态优先（monitorLabel / monitors+monitorId），再退后端 watch。 */
function monitorLabelOf(u, w) {
  const live = String((u && (u.monitorLabel || u.selectedMonitorLabel)) || '').trim();
  if (live) return live;
  const list = Array.isArray(u && u.monitors) ? u.monitors : [];
  const want = String((u && (u.monitorId ?? u.monitorIndex)) ?? w.monitorIndex ?? '').trim();
  const hit = list.length
    ? list.find((m) => String(m && (m.id ?? m.index ?? '')) === want) || list.find((m) => m && m.primary === true) || list[0]
    : null;
  if (hit) {
    const label = String(hit.label || '').trim();
    if (label) return label;
    const idx = hit.index != null ? Number(hit.index) + 1 : 1;
    return hit.width && hit.height ? `显示器 ${idx} (${hit.width}×${hit.height})` : `显示器 ${idx}`;
  }
  if (w.monitorIndex != null && Number.isFinite(Number(w.monitorIndex))) return `显示器 ${Number(w.monitorIndex) + 1}`;
  return String(w.monitorLabel || w.sourceName || '').trim() || '主显示器';
}

function resolveActiveId(w, activeSource, uiState) {
  const u = uiState && typeof uiState === 'object' ? uiState : {};
  for (const raw of [activeSource, u.userSelectedSource === true ? u.activeSource : '', w.source]) {
    const id = raw ? normalizeSourceId(raw, '') : '';
    if (id) return id;
  }
  const kind = String(w.targetKind || '').toLowerCase();
  if (kind === 'window' || kind === 'cinema' || kind === 'peer') return kind;
  if (String(w.targetName || w.sourceName || '').toLowerCase().includes('window') || w.hwnd) return 'window';
  return 'monitor';
}

/** 单条来源实时描述：detail 优先取前端选中态（uiState），再退后端 watch。 */
function describeSource(id, w, activeId, uiState) {
  const ww = w && typeof w === 'object' ? w : {};
  const u = uiState && typeof uiState === 'object' ? uiState : {};
  const live = (v) => String(v == null ? '' : v).trim();
  switch (normalizeSourceId(id)) {
    case 'window': {
      const title = live(u.windowTitle) || live(ww.targetName) || live(ww.windowTitle);
      return { alive: activeId === 'window' || !!live(u.hwnd) || !!ww.hwnd, detail: truncateLabel(title, 18) || '未选择窗口', fullDetail: title || '未选择窗口', ready: !!title };
    }
    case 'cinema': {
      const path = live(u.cinemaPath || u.cinemaFile || (ww.cinema && ww.cinema.file));
      const parts = path.split(/[\\/]/).filter(Boolean);
      const name = parts.length ? parts[parts.length - 1] : '';
      return { alive: !!(ww.cinema && ww.cinema.active), detail: truncateLabel(name, 20) || '未选择影片', fullDetail: path || '未选择影片', ready: !!name };
    }
    case 'peer': {
      const label = live(u.peerLabel) || live(ww.peerLabel) || '手机推屏';
      return { alive: true, detail: truncateLabel(label, 18), fullDetail: label, ready: true };
    }
    default: {
      const label = monitorLabelOf(u, ww);
      return { alive: true, detail: truncateLabel(label, 24), fullDetail: label, ready: true };
    }
  }
}

/** 合并 watch.events（或 timeline）、shots 与 Lumine2 降噪轨迹，按时间升序最多 40 条；条目 {at, clock, kind, label, text}（看/做/说/误）。 */
export function mergeWatchFeed(watchData, shotsData, lumineMilestones) {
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

export const LUMINE_MODE_META = Object.freeze([
  { id: 'watch_only', label: '仅视觉陪看' },
  { id: 'takeover', label: '实时操作接管' },
  { id: 'confirm_sensitive', label: '敏感操作需确认' },
]);

/** 格式化 Lumine2 双 3080 算力档位、显存占用与 :8085 状态摘要（纯语义 tone，符合 W38）。 */
export function formatLumineComputeSummary(lumineStatus) {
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

/** 构建纯数据视图模型：只给语义 tone（ok/warn/bad/led/muted），不含颜色；增量字段缺省降级不抛。 */
export function buildObsViewModel(watchData, shotsData, uiState) {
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
    title = '陪看进行中';
    detail = sourceName ? `${sourceName} · ${BACKEND_LABEL[backendId]}` : BACKEND_LABEL[backendId];
  } else {
    title = '预览就绪';
    detail = '可先点「截一帧预检」确认画面与字幕框';
  }

  const activeId = resolveActiveId(w, u.activeSource, u);
  const sources = SOURCE_META.map((meta) => {
    const extra = describeSource(meta.id, w, activeId, u);
    return { id: meta.id, name: meta.name, active: meta.id === activeId, alive: extra.alive, detail: extra.detail, fullDetail: extra.fullDetail, ready: extra.ready };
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
  // GET /api/see/shot 必须带 n（1~6），缺省 n=1，否则 400 bad_params。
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

  // subtitleOcr 缺省时 alive 为 null（未知），不默认亮绿灯；enabled 不报开启。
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
    visible: u.ocrVisible === false ? false : true,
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

/* W229-D：本地桌面源（monitor / window 及旧别名）可走连续 MJPEG 视频流；cinema / peer 走快速轮询。 */
export function isStreamableObsSource(sourceId, targetKind) {
  const kind = String(targetKind == null ? '' : targetKind).trim().toLowerCase()
  const id = String(sourceId == null ? '' : sourceId).trim().toLowerCase()
  if (kind === 'cinema' || kind === 'peer' || id === 'cinema' || id === 'peer') return false
  if (LEGACY_MONITOR_IDS.has(id) || id === 'window') return true
  return kind === 'monitor' || kind === 'window'
}

/* W229-D：预览按钮文案，稳定含「预览：实时」/「预览：静止」前缀。 */
export function formatPreviewModeLabel(previewMode, streamState = 'idle') {
  if (previewMode !== 'live') return '预览：静止'
  const s = String(streamState == null ? '' : streamState)
  if (s === 'streaming') return '预览：实时 · 视频流'
  if (s === 'fallback') return '预览：实时 · 兼容模式'
  if (s === 'reconnecting') return '预览：实时 · 重连中'
  return '预览：实时 · 连接中'
}
