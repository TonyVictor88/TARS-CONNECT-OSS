/**
 * W214-S · 共享底座离线验收（poll-guard / write-client / inline-confirm）
 *
 * 离线性口径：
 *  - 不 import 任何 server 路由 / 宿主内核，不监听 3210 或其它端口，不依赖 TARS 面板进程在跑；
 *  - 所有写请求走注入的 fake api.post（可按路径编排签发体 / 写响应）；
 *  - document 用最小 stub（hidden + 监听注册），不依赖真实浏览器窗口或 DOM 环境；
 *  - 不读写任何 runtime 数据文件。
 *
 * 覆盖：
 *  poll-guard  —— hidden 跳过、inflight 防重入、isConnected 断连自动停、回前台补刷、后台不补刷；
 *  write-client —— lockKey 防连点、按钮禁用与恢复、403/409/400 人话翻译、超时/网络错误翻译、
 *                  签发失败翻译、family 小写归一 + passthroughErrors；
 *  inline-confirm —— 首点 arm、ttlMs 内二点确认、超时复位、不调用 window.confirm。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

import { createPollGuard } from '../plugins/_shared/poll-guard.js';
import { postWithWriteGate, createInlineConfirm } from '../plugins/_shared/write-client.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const results = [];
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === false) throw new Error('断言为 false');
    results.push({ name, ok: true, detail: '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String((err && err.message) || err).slice(0, 240) });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 剥除块注释与行注释，红线只判有效代码（注释里提到的写法不算）。 */
function codeOnly(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
}

/* ---------------- 最小 stub ---------------- */

function makeDoc(hidden) {
  const listeners = {};
  return {
    hidden: !!hidden,
    listeners,
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    removeEventListener(type, fn) {
      listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
    },
  };
}

function makeButton(text) {
  const cls = new Set();
  return {
    textContent: text,
    disabled: false,
    listeners: {},
    classList: {
      add(c) { cls.add(c); },
      remove(c) { cls.delete(c); },
      contains(c) { return cls.has(c); },
    },
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
    removeEventListener(type, fn) {
      this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
    },
  };
}

/** fake api.post 响应体：扁平对象，带 status；ok 由状态码推导。 */
function res(status, json) {
  return { status, ok: status >= 200 && status < 300, ...(json || {}) };
}

/** 构造注入 ctx；handler(path, body, opts) 编排返回。 */
function makeCtx(handler) {
  return { api: { post: (path, body, opts) => handler(path, body, opts) } };
}

/* ---------------- A. poll-guard ---------------- */

await check('A1 · hidden 标签页跳过轮询，零后台请求', async () => {
  globalThis.document = makeDoc(true);
  let calls = 0;
  const g = createPollGuard({ root: null, intervalMs: 50, task: async () => { calls++; }, minResumeGapMs: 1500 });
  g.start();
  await sleep(130);
  g.stop();
  delete globalThis.document;
  assert.equal(calls, 0, 'hidden 时任务不得被执行');
});

await check('A2 · inflight 互斥：上一轮未返回时第二次触发被挡住', async () => {
  let enter = 0;
  let resolveTask;
  const task = () => {
    enter++;
    return new Promise((r) => { resolveTask = r; });
  };
  const g = createPollGuard({ root: null, intervalMs: 50, task });
  const p1 = g.trigger();
  const p2 = g.trigger();
  assert.equal(enter, 1, '在飞期间第二次触发必须被 inflight 挡住');
  resolveTask();
  await Promise.all([p1, p2]);
});

await check('A3 · root.isConnected === false 自动 stop，任务不再执行', async () => {
  const root = { isConnected: false };
  let calls = 0;
  const g = createPollGuard({ root, intervalMs: 50, task: async () => { calls++; } });
  g.start();
  await sleep(130);
  await sleep(130); /* 再跑一轮，确认已自动停止 */
  g.stop();
  assert.equal(calls, 0, '断连后任务不得执行，且定时器已自动停止');
});

await check('A4 · 切回前台且距上次 >= minResumeGapMs 补刷一次', async () => {
  const doc = makeDoc(false);
  globalThis.document = doc;
  let calls = 0;
  const g = createPollGuard({ root: null, intervalMs: 3000, task: async () => { calls++; }, minResumeGapMs: 1500 });
  g.start();
  const handlers = doc.listeners['visibilitychange'] || [];
  assert.equal(handlers.length, 1, '必须注册 visibilitychange 监听');
  handlers[0](); /* 模拟回前台 */
  await sleep(20);
  g.stop();
  delete globalThis.document;
  assert.equal(calls, 1, '回前台应补刷一次');
});

await check('A5 · 仍在后台时 visibilitychange 回调不补刷', async () => {
  const doc = makeDoc(true);
  globalThis.document = doc;
  let calls = 0;
  const g = createPollGuard({ root: null, intervalMs: 3000, task: async () => { calls++; } });
  g.start();
  (doc.listeners['visibilitychange'] || [])[0]();
  await sleep(20);
  g.stop();
  delete globalThis.document;
  assert.equal(calls, 0, '后台态不得补刷');
});

/* ---------------- B. write-client ---------------- */

await check('B1 · lockKey 防连点：在飞期间重复调用判 409 忙碌', async () => {
  let resolveToken;
  const tokenPending = new Promise((r) => { resolveToken = r; });
  const ctx = makeCtx(async (path) => {
    if (path === '/api/tokens') {
      await tokenPending;
      return res(200, { ok: true, token: 'tok-x' });
    }
    return res(200, { ok: true, saved: true });
  });
  const p1 = postWithWriteGate(ctx, { pluginId: 'demo', family: 'demo', url: '/api/demo', lockKey: 'k1' });
  const r2 = await postWithWriteGate(ctx, { pluginId: 'demo', family: 'demo', url: '/api/demo', lockKey: 'k1' });
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 409);
  assert.match(r2.error, /稍候再试|处理中/);
  resolveToken();
  const r1 = await p1;
  assert.equal(r1.ok, true);
});

await check('B2 · buttonEl 执行中禁用 + 临时文案，finally 必恢复原状', async () => {
  const btn = makeButton('保存');
  let resolveToken;
  const tokenPending = new Promise((r) => { resolveToken = r; });
  const ctx = makeCtx(async (path) => {
    if (path === '/api/tokens') {
      await tokenPending;
      return res(200, { ok: true, token: 'tok-x' });
    }
    return res(200, { ok: true, foo: 1 });
  });
  const p1 = postWithWriteGate(ctx, { pluginId: 'demo', family: 'demo', url: '/api/demo', buttonEl: btn, busyText: '执行中…' });
  await sleep(5); /* 等待按钮过渡态生效 */
  const busy = { disabled: btn.disabled, text: btn.textContent };
  resolveToken();
  const r1 = await p1;
  assert.equal(busy.disabled, true, '执行中必须禁用按钮');
  assert.equal(busy.text, '执行中…', '执行中必须显示临时文案');
  assert.equal(btn.disabled, false, 'finally 必须恢复原 disabled');
  assert.equal(btn.textContent, '保存', 'finally 必须恢复原文案');
  assert.equal(r1.ok, true);
  assert.equal(r1.data.foo, 1);
});

await check('B3 · 403 token_invalid 译为可读中文（不回原始码）', async () => {
  const ctx = makeCtx(async (path) => {
    if (path === '/api/tokens') return res(200, { ok: true, token: 'tok-x' });
    return res(403, { ok: false, error: 'token_invalid' });
  });
  const r = await postWithWriteGate(ctx, { pluginId: 'demo', family: 'demo', url: '/api/demo' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
  assert.notEqual(r.error, 'token_invalid');
  assert.match(r.error, /令牌|失效/);
});

await check('B4 · 409 busy 译为可读中文', async () => {
  const ctx = makeCtx(async (path) => {
    if (path === '/api/tokens') return res(200, { ok: true, token: 'tok-x' });
    return res(409, { ok: false, error: 'busy' });
  });
  const r = await postWithWriteGate(ctx, { pluginId: 'demo', family: 'demo', url: '/api/demo' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 409);
  assert.match(r.error, /稍候|处理中/);
});

await check('B5 · 400 action_not_allowed 译为可读中文', async () => {
  const ctx = makeCtx(async (path) => {
    if (path === '/api/tokens') return res(200, { ok: true, token: 'tok-x' });
    return res(400, { ok: false, error: 'action_not_allowed' });
  });
  const r = await postWithWriteGate(ctx, { pluginId: 'demo', family: 'demo', url: '/api/demo' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 400);
  assert.match(r.error, /未被允许|白名单/);
});

await check('B6 · 超时（AbortError）译为可读中文', async () => {
  const ctx = makeCtx(async () => {
    const e = new Error('aborted');
    e.name = 'AbortError';
    throw e;
  });
  const r = await postWithWriteGate(ctx, { pluginId: 'demo', family: 'demo', url: '/api/demo' });
  assert.equal(r.ok, false);
  assert.match(r.error, /超时|取消/);
});

await check('B7 · 网络异常（普通抛错）译为可读中文', async () => {
  const ctx = makeCtx(async () => { throw new Error('fetch failed'); });
  const r = await postWithWriteGate(ctx, { pluginId: 'demo', family: 'demo', url: '/api/demo' });
  assert.equal(r.ok, false);
  assert.match(r.error, /网络|在线/);
});

await check('B8 · 签发失败透出业务错误并翻译', async () => {
  const ctx = makeCtx(async (path) => {
    if (path === '/api/tokens') return res(400, { ok: false, error: 'action_not_declared' });
    return res(200, { ok: true });
  });
  const r = await postWithWriteGate(ctx, { pluginId: 'demo', family: 'demo', url: '/api/demo' });
  assert.equal(r.ok, false);
  assert.match(r.error, /action_not_declared|操作失败/);
});

await check('B9 · 签发 family 小写归一且带 passthroughErrors', async () => {
  let captured = null;
  const ctx = makeCtx(async (path, body, opts) => {
    if (path === '/api/tokens') captured = { body, opts };
    if (path === '/api/tokens') return res(200, { ok: true, token: 'tok-x' });
    return res(200, { ok: true });
  });
  await postWithWriteGate(ctx, { pluginId: 'demo', family: 'ContinuityBackup', action: '', url: '/api/demo' });
  assert.equal(captured.body.action, 'continuitybackup');
  assert.equal(captured.opts.passthroughErrors, true);
});

/* ---------------- C. inline-confirm ---------------- */

await check('C1 · 首点进入待确认态：文案切换 + is-confirming 类 + armed', async () => {
  const btn = makeButton('重启');
  const c = createInlineConfirm(btn, { confirmText: '再点确认', ttlMs: 30 });
  c.arm();
  assert.equal(btn.textContent, '再点确认');
  assert.ok(btn.classList.contains('is-confirming'));
  assert.equal(c.armed, true);
  c.reset();
});

await check('C2 · ttlMs 内第二点触发确认并复位原文案', async () => {
  let confirmed = 0;
  const btn = makeButton('重启');
  const c = createInlineConfirm(btn, { confirmText: '再点确认', ttlMs: 3000 });
  c.onClick(() => { confirmed++; });
  c.arm();
  c.arm(); /* 第二次点 */
  assert.equal(btn.textContent, '重启');
  assert.equal(c.armed, false);
  assert.equal(confirmed, 1);
});

await check('C3 · 超时自动复位原文案与样式', async () => {
  const btn = makeButton('重启');
  const c = createInlineConfirm(btn, { confirmText: '再点确认', ttlMs: 30 });
  c.arm();
  await sleep(60);
  assert.equal(btn.textContent, '重启');
  assert.ok(!btn.classList.contains('is-confirming'));
  assert.equal(c.armed, false);
});

await check('C4 · 底座源码零 innerHTML 系 / 裸色值，且不调用 window.confirm', async () => {
  const poll = readFileSync(join(ROOT, 'plugins/_shared/poll-guard.js'), 'utf8');
  const write = readFileSync(join(ROOT, 'plugins/_shared/write-client.js'), 'utf8');
  const src = codeOnly(poll) + '\n' + codeOnly(write);
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), false, '出现禁用 HTML 写法');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(src), false, '出现裸 #hex 色值');
  assert.equal(/rgba?\(\s*\d/.test(src), false, '出现数值 rgba() 色值');
  assert.equal(/window\.confirm\s*\(/.test(src), false, '不得调用 window.confirm');
});

/* ---------------- 汇总 ---------------- */

const failed = results.filter((r) => !r.ok);
results.forEach((r) => {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} · ${r.name}${r.ok ? '' : ' · ' + r.detail}`);
});
console.log('');
console.log(`结果：${results.length - failed.length}/${results.length} PASS，${failed.length} FAIL`);
process.exit(failed.length === 0 ? 0 : 1);
