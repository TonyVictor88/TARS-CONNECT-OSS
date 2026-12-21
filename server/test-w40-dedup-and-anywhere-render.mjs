#!/usr/bin/env node
/**
 * W40-B 回归：重复注册拦截 + anywhere / handoff 真调用 render(ctx)
 *
 * 纯原生 Node（>=18，实测 24.19），零副作用：
 *   - 只读 ui/app.js 源码与 runtime/plugins.json 原文，不 import 壳层；
 *   - 用轻量 DOM Mock（globalThis.Node / Element / document）真实跑插件 render，
 *     不访问网络、不写盘、不改任何持久状态。
 *
 * 因 W40-A 可能并行修改 ui/** 与 runtime/plugins.json，本脚本如实记录磁盘当前状态：
 * 未落地前允许 FAIL（不静默放宽断言），W40-A 落地后重跑应转 PASS。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const APP_JS = path.join(ROOT, 'ui', 'app.js');
const PLUGINS_JSON = path.join(ROOT, 'runtime', 'plugins.json');

/* ------------------------------------------------------------------ */
/* 极简 DOM Mock（只实现壳层 ui.el + 插件渲染真正用到的接口）            */
/* ------------------------------------------------------------------ */

class MockNode {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.nodeName = this.tagName;
    this.children = [];
    this.attributes = Object.create(null);
    this.style = Object.create(null);
    this.dataset = Object.create(null);
    this.listeners = Object.create(null);
    this.ownText = '';
    this.title = '';
    this.value = '';
    this.className = '';
    const self = this;
    this.classList = {
      add(...names) { names.forEach((n) => self._classAdd(n)); },
      remove(...names) { names.forEach((n) => self._classRemove(n)); },
      contains(n) { return self.className.split(/\s+/).filter(Boolean).includes(n); },
      toggle(n, force) {
        const has = self.classList.contains(n);
        const next = force === undefined ? !has : !!force;
        if (next) self._classAdd(n); else self._classRemove(n);
        return next;
      },
    };
  }

  _classAdd(n) { if (!this.classList.contains(n)) this.className = (this.className ? this.className + ' ' : '') + n; }

  _classRemove(n) { this.className = this.className.split(/\s+/).filter((x) => x && x !== n).join(' '); }

  appendChild(child) { if (child) this.children.push(child); return child; }

  replaceChildren(...kids) { this.children = []; kids.forEach((k) => this.appendChild(k)); }

  setAttribute(name, value) { this.attributes[String(name)] = String(value); }

  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, String(name)) ? this.attributes[String(name)] : null; }

  removeAttribute(name) { delete this.attributes[String(name)]; }

  addEventListener(type, fn) {
    const key = String(type);
    (this.listeners[key] = this.listeners[key] || []).push(fn);
  }

  removeEventListener(type, fn) {
    const key = String(type);
    const arr = this.listeners[key] || [];
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }

  dispatchEvent(evt) {
    const arr = this.listeners[(evt && evt.type) || ''] || [];
    arr.forEach((fn) => fn(evt));
    return true;
  }

  getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; }

  get textContent() {
    return (this.ownText || '') + this.children.map((c) => c.textContent || '').join('');
  }

  set textContent(v) {
    this.ownText = v == null ? '' : String(v);
    this.children = [];
  }
}

const MockElement = MockNode;
globalThis.Node = MockNode;
globalThis.Element = MockElement;
globalThis.HTMLElement = MockNode;
globalThis.document = { activeElement: null };

/** 壳层 ui.el(tag, className, text) 的最小等价实现。 */
function el(tag, cls, text) {
  const node = new MockNode(tag);
  if (cls) node.className = String(cls);
  if (text != null) node.textContent = String(text);
  return node;
}

/* ------------------------------------------------------------------ */
/* 源码/配置解析工具                                                    */
/* ------------------------------------------------------------------ */

function readAppJs() { return fs.readFileSync(APP_JS, 'utf8'); }

function modulesBlock(src) {
  const start = src.indexOf('const MODULES = [');
  if (start < 0) throw new Error('ui/app.js 未找到 MODULES 声明');
  const open = src.indexOf('[', start);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  throw new Error('MODULES 数组未闭合');
}

function moduleIds(src) {
  const block = modulesBlock(src);
  const ids = [];
  const re = /id:\s*'([^']+)'/g;
  let m;
  while ((m = re.exec(block)) !== null) ids.push(m[1]);
  return ids;
}

function occurrences(src, needle) {
  let n = 0;
  let i = 0;
  while ((i = src.indexOf(needle, i)) !== -1) { n += 1; i += needle.length; }
  return n;
}

function pluginsObjectRaw() {
  const text = fs.readFileSync(PLUGINS_JSON, 'utf8');
  const anchor = text.indexOf('"plugins"');
  if (anchor < 0) throw new Error('runtime/plugins.json 缺少 "plugins" 块');
  const open = text.indexOf('{', anchor);
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === '"') break;
        j += 1;
      }
      i = j;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error('runtime/plugins.json 的 "plugins" 块未闭合');
}

/* ------------------------------------------------------------------ */
/* 渲染 Mock：ctx.api.get 按路径返回典形数据                             */
/* ------------------------------------------------------------------ */

function makeCtx(dataByPath) {
  return {
    ui: { el },
    api: {
      async get(p) {
        if (Object.prototype.hasOwnProperty.call(dataByPath, p)) return dataByPath[p];
        return { ok: false, error: 'mock_missing_path:' + p };
      },
      async post(p) { return { ok: true, path: p }; },
    },
    refresh() {},
    goModule() {},
  };
}

const ANYWHERE_EMPTY = {
  ok: true,
  target: { host: '192.168.3.81', tarsPort: 3120, bridgePort: 3100, connectPort: 3210, dshPort: 3080 },
  targetSource: 'file',
  summary: { online: 3, total: 4 },
  ports: {
    tars: { online: true, auth: false, status: 200, port: 3120 },
    bridge: { online: true, auth: false, status: 200, port: 3100 },
    connect: { online: true, auth: true, status: 200, port: 3210 },
    dsh: { online: false, status: 0 },
  },
  bridge: { mode: 'allowlist', brake: false, shizuku: true, handoffOnline: true, handoffState: 'standby', freedomOnline: true },
  capabilities: { qq: true, wechat: true, sms: false, phone: false, others: [] },
  tokensPresent: { tars: true, console: false },
  fetchedAt: '2026-11-23T12:00:00.000Z',
  online: true,
  /* 故意不带 procedures 字段：验证 s.procedures 缺失时的兜底不抛 TypeError */
};

const ANYWHERE_RICH = {
  ...ANYWHERE_EMPTY,
  procedures: [
    { id: 'open-wechat', name: '打开微信', version: 'v1.2', safe: true },
    { id: 'send-sms', name: '发短信', version: 'v0.9', safe: false },
  ],
};

const ANYWHERE_AUTO = {
  ...ANYWHERE_RICH,
  autoTasks: [
    { id: 'night-inbox', title: '每晚整理群消息', procedureId: 'tidy-groups', periodType: 'daily', time: '22:30', safetyLevel: 'interactive', status: 'ready', lastResult: '上次成功' },
    { id: 'hourly-sync', title: '每小时同步通讯录', procedureId: 'sync-contacts', periodType: 'interval', intervalMs: 3600000, safetyLevel: 'outward', status: 'idle', lastError: 'upstream_timeout' },
  ],
  idleReview: {
    scannedAt: '2026-11-23T23:00:00.000Z',
    candidates: [
      { procedureId: 'open-wechat', name: '打开微信', consecutiveFailures: 3, successRate: 42, lastError: 'bad_key', suggestion: '回退到 v1.1' },
    ],
  },
};



const HANDOFF_STATE = {
  ok: true,
  hostPlatform: 'win32',
  status: {
    selfId: 'home-pc',
    platform: 'win32',
    holder: 'home-pc',
    mode: 'manual',
    active: true,
    peerOnline: true,
    lastHandoff: { at: '2026-11-23T11:00:00.000Z', from: 'office', to: 'home-pc' },
  },
  checkpoints: { checkpoints: [{ at: '2026-11-23T10:00:00.000Z', tier: 'daily', sha256: 'abc123', verified: true, mirrorStatus: 'ok' }] },
  lanWorkers: { workers: [{ id: 'lmc-vlm', url: 'http://192.168.3.81:8080', state: 'ok', latencyMs: 4 }, { id: 'tts', state: 'down' }] },
};

async function renderPlugin(id, dataByPath) {
  const file = path.join(ROOT, 'plugins', id, 'ui.js');
  /* 带查询串避免同一进程内两次 import 命中同一模块缓存（不影响插件逻辑） */
  const mod = await import(pathToFileURL(file).href + '?w40b=' + id + '-' + Date.now());
  if (!mod || typeof mod.default !== 'object' || !mod.default) throw new Error(id + ' 缺少 default 导出');
  if (typeof mod.default.render !== 'function') throw new Error(id + ' default.render 不是函数');
  return mod.default.render(makeCtx(dataByPath));
}

/** 每次都拿一份新的 anywhere 模块实例（避免 import 缓存掩盖 update 的行为）。 */
async function loadAnywhereUi() {
  const file = path.join(ROOT, 'plugins', 'anywhere', 'ui.js');
  const mod = await import(pathToFileURL(file).href + '?w40c=' + Math.random());
  if (!mod || !mod.default || typeof mod.default.render !== 'function') throw new Error('anywhere ui.js 缺 default.render');
  return mod;   // 返回模块命名空间，调用方照常走 mod.default.render / update
}

/** 去掉注释再断言（注释里提到 JSON.stringify(data) 不代表代码在用）。 */
function stripJsComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/** 可变的 ctx.api.get：用于模拟「2 秒后状态再取一次」。 */
function makeMutableCtx(initial) {
  const box = { data: initial, gets: 0 };
  const ctx = {
    ui: { el },
    api: {
      async get() { box.gets += 1; return box.data; },
      async post() { return { ok: true }; },
    },
    refresh() {},
    goModule() {},
  };
  return { ctx, box };
}

/** 结构变化的同形状状态：把某个端口改成离线（signature 必须因此变化）。 */
function withOnlineCount(n) {
  return {
    ...ANYWHERE_EMPTY,
    summary: { online: n, total: 4 },
    ports: {
      tars: { online: n >= 1, auth: false, status: n >= 1 ? 200 : 0, port: 3120 },
      bridge: { online: n >= 2, auth: false, status: n >= 2 ? 200 : 0, port: 3100 },
      connect: { online: n >= 3, auth: true, status: n >= 3 ? 200 : 0, port: 3210 },
      dsh: { online: n >= 4, status: n >= 4 ? 200 : 0 },
    },
  };
}

function requireText(node, needles, label) {
  const text = String(node.textContent || '');
  const missing = needles.filter((n) => !text.includes(n));
  if (missing.length > 0) throw new Error(label + ' 渲染产物缺少文案：' + missing.join(' / '));
  return needles.length + ' 处关键文案齐全';
}

const ANYWHERE_BLOCKS = ['目标设备', '实时画面与触控', '自由度与紧急刹车', 'phone-evolve 已学过程'];
const HANDOFF_BLOCKS = ['单 VIVIAN 活跃持有', '手动授权切换与异常接管', '自动存档点', '局域网重算力互通'];

/* ------------------------------------------------------------------ */
/* 用例表（sync / async 统一 await）                                    */
/* ------------------------------------------------------------------ */

const CASES = [
  ['ui/app.js MODULES 每个 id 全局唯一', () => {
    const ids = moduleIds(readAppJs());
    if (ids.length === 0) throw new Error('MODULES 中解析不到任何 id');
    const dup = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
    if (dup.length > 0) throw new Error('重复 id：' + dup.join(', ') + '（共 ' + ids.length + ' 条）');
    return ids.length + ' 条 id 唯一';
  }],

  ['handoff / anywhere 在 MODULES 中各仅出现 1 次', () => {
    const block = modulesBlock(readAppJs());
    const handoff = occurrences(block, "id: 'handoff'");
    const anywhere = occurrences(block, "id: 'anywhere'");
    if (handoff !== 1) throw new Error("id: 'handoff' 出现 " + handoff + ' 次（应为 1）');
    if (anywhere !== 1) throw new Error("id: 'anywhere' 出现 " + anywhere + ' 次（应为 1）');
    return 'handoff=1，anywhere=1';
  }],

  ['allEntries() 保留按 id 去重的兜底逻辑', () => {
    const src = readAppJs();
    const start = src.indexOf('function allEntries()');
    if (start < 0) throw new Error('未找到 function allEntries()');
    const body = src.slice(start, src.indexOf('\n}', start));
    if (!/new Set\(MODULES\.map/.test(body)) throw new Error('allEntries() 缺少 known-set 去重标记');
    if (!/enabled\.set\(p\.id/.test(body)) throw new Error('allEntries() 缺少 enabled Map 汇总');
    return 'allEntries() 含 known-set + enabled Map';
  }],

  ['visibleEntries() 保留 seen 去重（重复 id 只取首次）', () => {
    const src = readAppJs();
    const start = src.indexOf('function visibleEntries()');
    if (start < 0) throw new Error('未找到 function visibleEntries()');
    const body = src.slice(start, src.indexOf('\n}', start));
    if (!/const seen = new Set\(\)/.test(body)) throw new Error('visibleEntries() 缺少 seen 集合');
    if (!/seen\.has\(id\)/.test(body)) throw new Error('visibleEntries() 未按 seen 跳过重复 id');
    return 'seen 去重生效';
  }],

  ['runtime/plugins.json 无重复 JSON 键（handoff / anywhere 各 ≤1）', () => {
    const raw = pluginsObjectRaw();
    const re = /"([A-Za-z0-9_-]+)"\s*:\s*\{/g;
    const keys = [];
    let m;
    while ((m = re.exec(raw)) !== null) keys.push(m[1]);
    if (keys.length === 0) throw new Error('"plugins" 块内解析不到任何键');
    const dup = [...new Set(keys.filter((k, i) => keys.indexOf(k) !== i))];
    if (dup.length > 0) throw new Error('重复键：' + dup.join(', ') + '（共 ' + keys.length + ' 个键）');
    ['handoff', 'anywhere'].forEach((k) => {
      const n = keys.filter((x) => x === k).length;
      if (n > 1) throw new Error('键 ' + k + ' 出现 ' + n + ' 次');
    });
    return keys.length + ' 个键唯一';
  }],

  ['anywhere render(ctx)：procedures 缺失（空状态）不抛异常且四大区块齐', async () => {
    const node = await renderPlugin('anywhere', { '/api/anywhere/state': ANYWHERE_EMPTY });
    if (!(node instanceof MockNode)) throw new Error('render 返回的不是 Node');
    return requireText(node, ANYWHERE_BLOCKS, 'anywhere');
  }],

  ['anywhere render(ctx)：procedures 非空时列出过程与安全带', async () => {
    const node = await renderPlugin('anywhere', { '/api/anywhere/state': ANYWHERE_RICH });
    if (!(node instanceof MockNode)) throw new Error('render 返回的不是 Node');
    return requireText(node, ANYWHERE_BLOCKS.concat(['打开微信', 'v1.2', '需上行']), 'anywhere-proc');
  }],

  ['anywhere render(ctx)：状态接口失败降级不抛异常', async () => {
    const node = await renderPlugin('anywhere', { '/api/anywhere/state': { ok: false, error: 'bridge_unavailable' } });
    if (!(node instanceof MockNode)) throw new Error('render 返回的不是 Node');
    return requireText(node, ANYWHERE_BLOCKS, 'anywhere-degraded');
  }],

  /* ---- W42-A：画面跳动 / 破图（signature 排除 fetchedAt，<img> 按需显隐） ---- */

  ['anywhere ui.js 静态：signature 不再整包 JSON.stringify(data) 且不含 fetchedAt', () => {
    const src = stripJsComments(fs.readFileSync(path.join(ROOT, 'plugins', 'anywhere', 'ui.js'), 'utf8'));
    if (/JSON\.stringify\(data\)/.test(src)) {
      throw new Error('signature 仍对整包 data 做 JSON.stringify —— fetchedAt 每 2 秒变一次，整页必重建');
    }
    const at = src.indexOf('function stableSignature');
    if (at < 0) throw new Error('缺少 stableSignature()');
    const body = src.slice(at, src.indexOf('\n}', at));
    if (/fetchedAt/.test(body)) throw new Error('stableSignature 里不能出现 fetchedAt');
    ['ok', 'error', 'host', 'ports', 'procedures', 'capList', 'warnings', 'tokenText']
      .forEach((k) => { if (!body.includes(k)) throw new Error('stableSignature 缺少结构字段 ' + k); });
    return 'signature 只取稳定结构字段，fetchedAt 已排除';
  }],

  ['anywhere update()：仅 fetchedAt 变化不重建 DOM（<img src> / 节点身份不变）', async () => {
    const mod = await loadAnywhereUi();
    const { ctx, box } = makeMutableCtx({ ...ANYWHERE_EMPTY, fetchedAt: '2026-11-23T12:00:00.000Z' });
    const root = await mod.default.render(ctx);
    const page = root.__anywherePage;
    const img = page.shot;
    const srcBefore = img.src;
    const statusBefore = page.screenStatus;
    const fetchedBefore = page.fetchedCell.textContent;

    box.data = { ...ANYWHERE_EMPTY, fetchedAt: '2026-11-23T12:00:30.000Z' };
    await mod.default.update(ctx, root);

    if (page.shot !== img) throw new Error('<img> 被重建了（画面会闪）');
    if (img.src !== srcBefore) throw new Error('<img src> 被重设了（浏览器会重新拉图）');
    if (page.screenStatus !== statusBefore) throw new Error('状态行节点被重建了');
    if (page.fetchedCell.textContent === fetchedBefore) throw new Error('抓取时间没有原地刷新');
    if (!page.fetchedCell.textContent.endsWith(':30')) {
      throw new Error('抓取时间未更新到新值：' + page.fetchedCell.textContent);
    }
    return 'DOM 身份不变，仅抓取时间原地刷新';
  }],

  ['anywhere update()：结构变化（端口在线数）仍然整页重建（不能退化成永不更新）', async () => {
    const mod = await loadAnywhereUi();
    const { ctx, box } = makeMutableCtx(withOnlineCount(4));
    const root = await mod.default.render(ctx);
    const imgBefore = root.__anywherePage.shot;

    box.data = withOnlineCount(2);
    await mod.default.update(ctx, root);

    if (root.__anywherePage.shot === imgBefore) {
      throw new Error('结构变了却没重建：端口状态会永远停在旧值');
    }
    return '结构签名变化 ⇒ 重建一次';
  }],

  ['anywhere 画面：初始隐藏 <img>，load 后显示，error 隐藏（消掉裂图图标）', async () => {
    const mod = await loadAnywhereUi();
    const { ctx } = makeMutableCtx(ANYWHERE_EMPTY);
    const root = await mod.default.render(ctx);
    const page = root.__anywherePage;

    if (page.shot.hidden !== true) throw new Error('初始未隐藏 <img>：没字节时会露出浏览器裂图图标');

    page.shot.dispatchEvent({ type: 'load' });
    if (page.shot.hidden !== false) throw new Error('load 成功后应显示画面');
    if (!String(page.screenStatus.textContent).includes('画面已刷新')) {
      throw new Error('load 后状态行没报「画面已刷新」：' + page.screenStatus.textContent);
    }

    page.shot.dispatchEvent({ type: 'error' });
    if (page.shot.hidden !== true) throw new Error('error 后必须隐藏 <img>，只留状态行文案');
    if (!String(page.screenStatus.textContent).includes('画面不可用')) {
      throw new Error('error 后状态行没报「画面不可用」：' + page.screenStatus.textContent);
    }
    return '初始隐藏 → load 显示 → error 隐藏';
  }],

  ['anywhere 刷新画面：先「刷新中…」并保持当前显隐，src 每次都换', async () => {
    const mod = await loadAnywhereUi();
    const { ctx } = makeMutableCtx(ANYWHERE_EMPTY);
    const root = await mod.default.render(ctx);
    const page = root.__anywherePage;
    if (typeof page.refreshShot !== 'function') throw new Error('缺少 refreshShot()');

    const src0 = page.shot.src;
    page.refreshShot();
    if (!String(page.screenStatus.textContent).includes('刷新中')) {
      throw new Error('刷新时状态行应为「刷新中…」：' + page.screenStatus.textContent);
    }
    if (page.shot.hidden !== true) throw new Error('刷新时不该先亮出裂图（应保持隐藏等 load）');
    if (page.shot.src === src0) throw new Error('src 没变化，浏览器不会重新拉图');

    page.shot.dispatchEvent({ type: 'load' });
    if (page.shot.hidden !== false) throw new Error('刷新成功后应显示画面');
    const src1 = page.shot.src;
    page.refreshShot();
    if (page.shot.hidden !== false) throw new Error('已出图时刷新应继续显示旧帧，不能先隐藏');
    if (page.shot.src === src1) throw new Error('连续刷新的 src 必须不同（否则命中缓存）');
    return '刷新中 → load 显示 → 二次刷新不闪';
  }],

  /* ---- W48-AT4：自主任务队列 / 空闲复盘渲染回归 ---- */

  ['anywhere render(ctx)：无自主日程与复盘候选时给健康态与新增入口', async () => {
    const node = await renderPlugin('anywhere', { '/api/anywhere/state': ANYWHERE_EMPTY });
    if (!(node instanceof MockNode)) throw new Error('render 返回的不是 Node');
    return requireText(node, ANYWHERE_BLOCKS.concat([
      '自主任务队列与夜间复盘', '自主日程', '空闲 / 夜间复盘',
      '还没有自主日程', '暂无需要复盘的过程', '新增轻量日程', '立即复盘扫描',
    ]), 'anywhere-auto-empty');
  }],

  ['anywhere render(ctx)：autoTasks 与 idleReview 候选的周期/安全/连败/建议齐备', async () => {
    const node = await renderPlugin('anywhere', { '/api/anywhere/state': ANYWHERE_AUTO });
    if (!(node instanceof MockNode)) throw new Error('render 返回的不是 Node');
    return requireText(node, ANYWHERE_BLOCKS.concat([
      '每晚整理群消息', '每日 22:30', '间隔 60 分钟',
      'interactive（可交互）', 'outward（需上行）', '上次成功',
      '打开微信', '连败', '回退到 v1.1', '取消', '立即跑到期任务',
    ]), 'anywhere-auto-rich');
  }],

  ['anywhere update()：仅 fetchedAt 变化时 autoTasks 区块也不重建', async () => {
    const mod = await loadAnywhereUi();
    const { ctx, box } = makeMutableCtx({ ...ANYWHERE_AUTO, fetchedAt: '2026-11-23T12:00:00.000Z' });
    const root = await mod.default.render(ctx);
    const page = root.__anywherePage;
    const shot = page.shot;
    const autoStatus = page.autoStatus;
    if (!autoStatus) throw new Error('缺少自主日程状态行（autoStatus）');

    box.data = { ...ANYWHERE_AUTO, fetchedAt: '2026-11-23T12:00:30.000Z' };
    await mod.default.update(ctx, root);

    if (page.autoStatus !== autoStatus) throw new Error('自主日程区块被无条件重建（标题/列表会闪）');
    if (page.shot !== shot) throw new Error('<img> 被重建了');
    if (!String(page.fetchedCell.textContent).endsWith(':30')) throw new Error('抓取时间未原地刷新');
    return 'autoTasks 区块 DOM 身份不变，仅抓取时间原地刷新';
  }],

  ['anywhere ui.js 静态：signature 纳入 autoTasks/idle 候选计数且排除 lastRunAt/scannedAt', () => {
    const src = stripJsComments(fs.readFileSync(path.join(ROOT, 'plugins', 'anywhere', 'ui.js'), 'utf8'));
    const at = src.indexOf('function stableSignature');
    if (at < 0) throw new Error('缺少 stableSignature()');
    const body = src.slice(at, src.indexOf('\n}', at));
    ['autoTasksCount', 'idleCandidates', 'idleCount'].forEach((k) => {
      if (!body.includes(k)) throw new Error('signature 缺少自主任务/复盘结构指纹 ' + k);
    });
    ['lastRunAt', 'scannedAt'].forEach((k) => {
      if (body.includes(k)) throw new Error('signature 不能含易变时间戳 ' + k);
    });
    return 'signature 含 autoTasks/idle 计数，时间戳已排除';
  }],



  ['handoff render(ctx)：真渲染四大区块与持有端文案', async () => {
    const node = await renderPlugin('handoff', { '/api/handoff': HANDOFF_STATE });
    if (!(node instanceof MockNode)) throw new Error('render 返回的不是 Node');
    return requireText(node, HANDOFF_BLOCKS.concat(['active', 'lmc-vlm']), 'handoff');
  }],

  ['handoff render(ctx)：接口失败降级不抛异常', async () => {
    const node = await renderPlugin('handoff', { '/api/handoff': { ok: false, error: 'bridge_unavailable' } });
    if (!(node instanceof MockNode)) throw new Error('render 返回的不是 Node');
    return requireText(node, HANDOFF_BLOCKS, 'handoff-degraded');
  }],
];

async function main() {
  console.log('# W40-B 重复注册 + anywhere/handoff 真渲染回归');
  let pass = 0;
  let fail = 0;
  for (const [name, fn] of CASES) {
    try {
      const detail = await fn();
      pass += 1;
      console.log('PASS  ' + name + (detail ? ' — ' + detail : ''));
    } catch (err) {
      fail += 1;
      console.log('FAIL  ' + name + ' — ' + (err && err.message ? err.message : String(err)));
    }
  }
  console.log('----');
  console.log('合计 ' + (pass + fail) + ' 项：PASS ' + pass + '，FAIL ' + fail);
  if (fail > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.log('FAIL  运行器异常 — ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
});
