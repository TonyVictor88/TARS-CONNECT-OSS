#!/usr/bin/env node
/**
 * test-see-obs-ui.mjs —— W213-A 陪看控制台纯模型层离线回归
 *
 * 覆盖：translateWatchError / computeOcrBoxStyle / buildObsViewModel / mergeWatchFeed，
 * 外加 obs-model.js 静态门禁（DOM 安全写法、裸色、美术铁律词、行数）与 manifest 契约。
 * 离线、不联网、不启服务、不写盘；同输入同输出。
 *
 * 用法：node server/test-see-obs-ui.mjs → 全 PASS 退出码 0，任一 FAIL 退出码 1
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(HERE, '..');
const MODEL_URL = pathToFileURL(join(ROOT, 'plugins', 'see', 'obs-model.js')).href;

const model = await import(MODEL_URL);
const {
  DEFAULT_OCR_REGION,
  SOURCE_META,
  SOURCE_IDS,
  normalizeSourceId,
  buildObsViewModel,
  translateWatchError,
  computeOcrBoxStyle,
  mergeWatchFeed,
} = model;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
}

function readModel() {
  return readFileSync(join(ROOT, 'plugins', 'see', 'obs-model.js'), 'utf8');
}

/* ------------------------------------------------------------------ */
/* 1) translateWatchError                                              */
/* ------------------------------------------------------------------ */
check('1.1 HTTP 400 精确映射为参数/上下文不匹配人话',
  translateWatchError('模型端点连续 3 跳失败 (HTTP 400)') ===
  '模型端点返回 HTTP 400（模型名或上下文参数不匹配），已触发连续失败保护停播');

check('1.2 HTTP 401 映射为令牌失效鉴权人话',
  /401|令牌/.test(translateWatchError('HTTP 401 unauthorized')) && translateWatchError('HTTP 401 unauthorized').includes('令牌'));

check('1.3 HTTP 403 映射为权限不足人话',
  translateWatchError('HTTP 403 forbidden').includes('权限'));

check('1.4 「连续 3 次失败」映射为连续 N 跳停播',
  translateWatchError('连续 3 次失败') === '连续 3 跳观察失败，已自动停播');

check('1.5 「时间到」映射为正常结束',
  translateWatchError('时间到') === '陪看时长到点，已正常结束');

check('1.6 「手动停止」映射为手动停止',
  translateWatchError('手动停止') === '已手动停止陪看');

check('1.7 空串 / null / 非字符串均返回空串',
  translateWatchError('') === '' && translateWatchError(null) === '' &&
  translateWatchError(undefined) === '' && translateWatchError(123) === '');

const longRaw = 'x'.repeat(150);
const longOut = translateWatchError(longRaw);
check('1.8 超长原文截断 120 字且不伪造 HTTP 码',
  longOut.length === 120 && !/HTTP\s*\d{3}/.test(longOut));

check('1.9 普通原文原样保留语义，不被改写为 HTTP 错误',
  translateWatchError('画面观察正常，无异常') === '画面观察正常，无异常');

/* ------------------------------------------------------------------ */
/* 2) computeOcrBoxStyle                                               */
/* ------------------------------------------------------------------ */
const defaultStyle = computeOcrBoxStyle(undefined);
check('2.1 缺省回默认框，精确等于 6%/80%/88%/16%',
  JSON.stringify(defaultStyle) === JSON.stringify({ left: '6%', top: '80%', width: '88%', height: '16%' }));

const small = computeOcrBoxStyle({ x: 0.1, y: 0.5, w: 0.5, h: 0.25 });
check('2.2 0~1 小数矩形换算为 10%/50%/50%/25%',
  JSON.stringify(small) === JSON.stringify({ left: '10%', top: '50%', width: '50%', height: '25%' }));

const pctIn = { left: '12%', top: '70%', width: '80%', height: '20%' };
const pctOut = computeOcrBoxStyle(pctIn);
check('2.3 已是百分比对象原样规范化',
  pctOut.left === '12%' && pctOut.top === '70%' && pctOut.width === '80%' && pctOut.height === '20%');

check('2.4 字符串名 / null / NaN / 非数值均回默认框',
  JSON.stringify(computeOcrBoxStyle('main')) === JSON.stringify(defaultStyle) &&
  JSON.stringify(computeOcrBoxStyle(null)) === JSON.stringify(defaultStyle) &&
  JSON.stringify(computeOcrBoxStyle({ x: NaN, y: 0.5, w: 0.5, h: 0.25 })) === JSON.stringify(defaultStyle) &&
  JSON.stringify(computeOcrBoxStyle({ x: 'a', y: 0.5, w: 0.5, h: 0.25 })) === JSON.stringify(defaultStyle));

const clamped = computeOcrBoxStyle({ x: -1, y: 2, w: 1.5, h: -0.5 });
check('2.5 越界值夹紧到 [0,1]（0%/100%/100%/0%）',
  clamped.left === '0%' && clamped.top === '100%' && clamped.width === '100%' && clamped.height === '0%');

check('2.6 输出键名与键序精确：left,top,width,height',
  Object.keys(defaultStyle).join(',') === 'left,top,width,height' &&
  Object.keys(small).join(',') === 'left,top,width,height');

check('2.7 输出不含裸色（无 #hex / rgba 数值）',
  !/#[0-9a-fA-F]{3,8}\b/.test(JSON.stringify(defaultStyle)) &&
  !/rgba?\(\s*\d/.test(JSON.stringify(defaultStyle)));

/* ------------------------------------------------------------------ */
/* 3) buildObsViewModel                                                */
/* ------------------------------------------------------------------ */
const standby = buildObsViewModel({ running: false, total: 4, said: 1, silent: 2, failed: 0 }, null, null);
check('3.1 running=false 且无错误 ⇒ standby / tone led',
  standby.status.level === 'standby' && standby.status.tone === 'led' && standby.status.retryable === false);

const live = buildObsViewModel({ running: true, total: 4, said: 2, silent: 1, failed: 0, sourceName: '主屏' }, null, null);
check('3.2 running=true 且无错 ⇒ live / tone ok',
  live.status.level === 'live' && live.status.tone === 'ok' && live.status.sourceName === '主屏');

const warn = buildObsViewModel({ running: true, consecutiveFailures: 2, failed: 0 }, null, null);
check('3.3 consecutiveFailures=2 ⇒ warn=true 且 level 非 error',
  warn.status.warn === true && warn.status.level !== 'error' && warn.status.tone === 'warn');

const err3 = buildObsViewModel({ running: true, consecutiveFailures: 3, failed: 3 }, null, null);
check('3.4 consecutiveFailures=3 ⇒ error / tone bad',
  err3.status.level === 'error' && err3.status.tone === 'bad' && err3.status.retryable === true);

const errStopped = buildObsViewModel({ running: false, failed: 2, total: 5 }, null, null);
check('3.5 停播且 failed>0 ⇒ error',
  errStopped.status.level === 'error' && errStopped.status.tone === 'bad');

const errLast = buildObsViewModel({ running: true, lastError: 'HTTP 400 boom', failed: 1 }, null, null);
check('3.6 lastError 非空 ⇒ error，detail 走人话翻译',
  errLast.status.level === 'error' && errLast.status.detail.includes('HTTP 400'));

const degraded = buildObsViewModel({
  running: true,
  subtitleOcr: null,
  audioSlice: null,
  captureBackend: 'unknown',
  lastError: null,
  consecutiveFailures: 0,
}, null, null);
check('3.7 subtitleOcr/audioSlice=null、backend=unknown 不抛且正常降级（ocr.alive 未知=null）',
  degraded.telemetry.audio.alive === false && degraded.telemetry.ocr.alive === null &&
  degraded.telemetry.ocr.enabled === false && degraded.telemetry.ocr.tone === 'muted' &&
  degraded.captureBackend === 'unknown' && degraded.stage.backendLabel === '未知后端');

check('3.8 sources 收敛为 4 项且 id/名称精确',
  [...SOURCE_IDS].join(',') === 'monitor,window,cinema,peer' &&
  JSON.stringify(SOURCE_META.map((s) => [s.id, s.name])) ===
    JSON.stringify([['monitor', '本机显示器'], ['window', '指定窗口'], ['cinema', '本地影片'], ['peer', '手机对端']]) &&
  degraded.sources.length === 4 &&
  degraded.sources.map((x) => x.id).join(',') === 'monitor,window,cinema,peer');

/* W218-01 旧来源值归一化：main/left/bottom/screen 一律归 monitor（两条入参路径） */
const LEGACY_IDS = ['main', 'left', 'bottom', 'screen'];
const legacyNormOk = LEGACY_IDS.every((legacy) => normalizeSourceId(legacy) === 'monitor');
const legacyWatchSourceOk = LEGACY_IDS.every((legacy) => {
  const vm = buildObsViewModel({ source: legacy }, null, null);
  const monitor = vm.sources.find((s) => s.id === 'monitor');
  const others = vm.sources.filter((s) => s.id !== 'monitor');
  return monitor.active === true && others.every((s) => s.active === false);
});
const legacyUiStateOk = LEGACY_IDS.every((legacy) => {
  const vm = buildObsViewModel({}, null, { activeSource: legacy, userSelectedSource: true });
  const monitor = vm.sources.find((s) => s.id === 'monitor');
  const others = vm.sources.filter((s) => s.id !== 'monitor');
  return monitor.active === true && others.every((s) => s.active === false);
});
check('W218-01 旧来源值 main/left/bottom/screen 归一化到 monitor（watch.source 与 uiState 两条路径，未知值回退 monitor）',
  legacyNormOk && legacyWatchSourceOk && legacyUiStateOk && normalizeSourceId('weird') === 'monitor');

/* W218-02 窗口实时标题：超长截断带 …、fullDetail 完整；空 hwnd/空标题回「未选择窗口」 */
const longTitle = '《绝区零》知更鸟角色展示超长窗口标题实测验证';
const vmWin = buildObsViewModel(
  { windowTitle: '' },
  null,
  { activeSource: 'window', userSelectedSource: true, hwnd: '123456', windowTitle: longTitle, monitorLabel: '显示器 3 (2560×1440 · 主)' },
);
const winSrc = vmWin.sources.find((s) => s.id === 'window');
const monSrc = vmWin.sources.find((s) => s.id === 'monitor');
const expectWinDetail = Array.from(longTitle).slice(0, 18).join('') + '…';
check('W218-02 窗口实时标题：超 18 字截断到 18 字并带 …、fullDetail 完整、ready；monitor 标签 <24 字原样不截',
  winSrc.active === true && winSrc.alive === true && winSrc.ready === true &&
  winSrc.detail !== '未选择窗口' && winSrc.detail.endsWith('…') &&
  winSrc.fullDetail === longTitle && winSrc.detail === expectWinDetail &&
  monSrc.detail === '显示器 3 (2560×1440 · 主)');

const vmEmpty = buildObsViewModel({}, null, { activeSource: 'window', userSelectedSource: true, hwnd: '', windowTitle: '' });
const emptyWin = vmEmpty.sources.find((s) => s.id === 'window');
check('W218-02 未选窗口（空 hwnd/空标题）⇒ detail「未选择窗口」且 ready=false',
  emptyWin.detail === '未选择窗口' && emptyWin.ready === false);

const strRegion = buildObsViewModel({ running: false, region: 'main' }, { region: 'main', shots: [] }, null);
check('3.9 region 字符串名（旧 main 别名）不污染 ocr.style，回默认框',
  JSON.stringify(strRegion.ocr.style) === JSON.stringify(defaultStyle));

check('3.10 返回对象顶层可直接读到五个增量字段',
  'captureBackend' in degraded && 'subtitleOcr' in degraded && 'audioSlice' in degraded &&
  'lastError' in degraded && 'consecutiveFailures' in degraded &&
  degraded.subtitleOcr === null && degraded.audioSlice === null && degraded.lastError === null);

check('3.11 counts 归一化数值',
  live.counts.total === 4 && live.counts.said === 2 && live.counts.silent === 1 &&
  live.counts.failed === 0 && live.counts.consecutiveFailures === 0);

check('3.12 remainMs/frameAgeMs 入参 null 原样透传为 null（持续/无帧不强转 0）',
  standby.status.remainMs === null && degraded.stage.frameAgeMs === null && degraded.stage.latencyMs === null);

check('3.13 DEFAULT_OCR_REGION 与默认框一致且冻结',
  DEFAULT_OCR_REGION.x === 0.06 && DEFAULT_OCR_REGION.y === 0.8 &&
  DEFAULT_OCR_REGION.w === 0.88 && DEFAULT_OCR_REGION.h === 0.16);

const shotUrlModel = buildObsViewModel(
  { running: true },
  { shots: [{ dir: '20261202-1635 10', at: '2026-12-02T16:35:10', text: 'A' }] },
  null,
);
check('3.14 stage.shotUrl 带 &n=1 且 dir 经 encodeURIComponent 编码',
  shotUrlModel.stage.shotUrl === '/api/see/shot?dir=20261202-1635%2010&n=1');

const ocrVisDefault = buildObsViewModel({ running: false }, null, null);
const ocrVisTrue = buildObsViewModel({ running: false }, null, { ocrVisible: true });
const ocrVisFalse = buildObsViewModel({ running: false }, null, { ocrVisible: false });
check('3.15 ocrVisible 缺省或 true ⇒ ocr.visible=true',
  ocrVisDefault.ocr.visible === true && ocrVisTrue.ocr.visible === true);
check('3.16 ocrVisible=false ⇒ ocr.visible=false',
  ocrVisFalse.ocr.visible === false);

const gdiModel = buildObsViewModel({ running: true, captureBackend: 'gdigrab' }, null, null);
check('3.17 后端别名 gdigrab 归一化为 gdi，标签含 GDI',
  gdiModel.captureBackend === 'gdi' && gdiModel.stage.backend === 'gdi' && gdiModel.stage.backendLabel.includes('GDI'));
const peerModel = buildObsViewModel({ running: true, captureBackend: 'push' }, null, null);
check('3.18 后端别名 push 归一化为 peer',
  peerModel.captureBackend === 'peer' && peerModel.stage.backend === 'peer');
const unknownModel = buildObsViewModel({ running: true, captureBackend: '' }, null, null);
const nullBackendModel = buildObsViewModel({ running: true, captureBackend: null }, null, null);
check('3.19 后端空串/null ⇒ unknown，原值留 captureBackendRaw（null）',
  unknownModel.captureBackend === 'unknown' && nullBackendModel.captureBackend === 'unknown' &&
  unknownModel.captureBackendRaw === null && nullBackendModel.captureBackendRaw === null);

check('3.20 subtitleOcr 缺省不亮绿灯：alive=null、tone=muted、lastLine=""',
  ocrVisDefault.telemetry.ocr.alive === null && ocrVisDefault.telemetry.ocr.tone === 'muted' &&
  ocrVisDefault.telemetry.ocr.lastLine === '');

/* ------------------------------------------------------------------ */
/* 4) mergeWatchFeed                                                   */
/* ------------------------------------------------------------------ */
const feedWatch = {
  events: [
    { at: '2026-12-02T16:35:01', text: 'Boss 进入二阶段' },
    { at: '2026-12-02T16:35:02', silent: true, text: '' },
    { at: '2026-12-02T16:35:03', failed: true, error: 'HTTP 400' },
  ],
  lastText: '小心左边红圈！',
};
const feed = mergeWatchFeed(feedWatch, { shots: [] });
check('4.1 事件映射：正常→说、silent→看、failed→误，标签正确',
  feed[0].kind === 'say' && feed[0].label === '💬 说：' &&
  feed[1].kind === 'see' && feed[1].label === '👁 看：' && feed[1].text === '（本跳静默观察）' &&
  feed[2].kind === 'error' && feed[2].label === '⚠ 误：' && feed[2].text === 'HTTP 400');

check('4.2 lastText 追加一条 say 且与已有 say 不重复',
  feed.some((i) => i.kind === 'say' && i.text === '小心左边红圈！') &&
  feed.filter((i) => i.kind === 'say' && i.text === '小心左边红圈！').length === 1);

check('4.3 ISO at 解析为 HH:mm:ss clock',
  /^\d{2}:\d{2}:\d{2}$/.test(feed[0].clock) && feed[0].clock === '16:35:01');

const shotsOnly = {
  shots: [
    { dir: '20261202-163510', at: '2026-12-02T16:35:10', text: '抓帧观察 A' },
    { dir: '20261202-163511', at: '2026-12-02T16:35:11', text: '抓帧观察 B' },
    { dir: 'bad', at: 'not-a-date', text: '应被丢弃' },
  ],
};
const feedShots = mergeWatchFeed({}, shotsOnly);
check('4.4 events 为空时由 shots 补齐，坏时间戳条目丢弃',
  feedShots.length === 2 && feedShots.every((i) => i.kind === 'see') &&
  feedShots[0].text === '抓帧观察 A' && feedShots[1].text === '抓帧观察 B');

const manyEvents = { events: Array.from({ length: 45 }, (_, i) => ({ at: 1000 + i, text: `条目 ${i}` })) };
const feedMany = mergeWatchFeed(manyEvents, null);
check('4.5 回显最多保留 40 条且按时间升序',
  feedMany.length === 40 && feedMany[0].at < feedMany[39].at);

const beforeWatch = JSON.stringify(feedWatch);
const beforeShots = JSON.stringify(shotsOnly);
mergeWatchFeed(feedWatch, shotsOnly);
buildObsViewModel(feedWatch, shotsOnly, null);
check('4.6 不修改入参（前后 JSON 深比较相等）',
  JSON.stringify(feedWatch) === beforeWatch && JSON.stringify(shotsOnly) === beforeShots);

const dirDedup = {
  events: [{ at: '2026-12-02T16:40:01', shotsDir: '20261202-164001', text: '事件观察' }],
};
const dirDedupShots = {
  shots: [
    { dir: '20261202-164001', at: '2026-12-02T16:40:01', text: '同帧抓帧' },
    { dir: '20261202-164002', at: '2026-12-02T16:40:02', text: '另一帧抓帧' },
  ],
};
const feedDir = mergeWatchFeed(dirDedup, dirDedupShots);
check('4.7 事件 shotsDir 与 shot.dir 相同 ⇒ 该 shot 不重复入 feed',
  feedDir.length === 2 && feedDir.some((i) => i.text === '事件观察') &&
  feedDir.some((i) => i.text === '另一帧抓帧') && !feedDir.some((i) => i.text === '同帧抓帧'));

/* ------------------------------------------------------------------ */
/* 5) 静态门禁（读 obs-model.js 原文）                                  */
/* ------------------------------------------------------------------ */
const src = readModel();

check('5.1 零 innerHTML / outerHTML / insertAdjacentHTML / document.write',
  !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src));

check('5.2 零裸 #hex 颜色',
  !/#[0-9a-fA-F]{3,8}\b/.test(src));

check('5.3 零数值 rgba()',
  !/rgba?\(\s*\d/.test(src));

check('5.4 零 border-radius / box-shadow / linear-gradient / backdrop-filter',
  !/border-radius|box-shadow|linear-gradient|backdrop-filter/.test(src));

const lineCount = src.split(/\r?\n/).length;
check('5.5 文件行数 >80 且 <=420',
  lineCount > 80 && lineCount <= 420, `行数=${lineCount}`);

/* ------------------------------------------------------------------ */
/* 6) manifest 契约（只读）                                             */
/* ------------------------------------------------------------------ */
const manifest = JSON.parse(readFileSync(join(ROOT, 'plugins', 'see', 'manifest.json'), 'utf8'));
const watchRoute = (manifest.routes || []).find((r) => r.method === 'GET' && r.path === '/api/see/watch');
check('6.1 manifest 仍声明 GET /api/see/watch 且 readOnly=true',
  !!watchRoute && watchRoute.readOnly === true);

/* ------------------------------------------------------------------ */
/* 汇总                                                                */
/* ------------------------------------------------------------------ */
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} · ${r.name}${r.ok || !r.detail ? '' : ' —— ' + r.detail}`);
}
const fail = results.filter((r) => !r.ok).length;
console.log(`\n结果：${results.length - fail}/${results.length} PASS，${fail} FAIL`);
process.exitCode = fail === 0 ? 0 : 1;
