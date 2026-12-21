import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SCRIPT = new URL('../scripts/android/notify-comm-agent.js', import.meta.url);
const source = fs.readFileSync(SCRIPT, 'utf8');

test('W79-E notify-comm-agent：只使用 ES5 语法风险面', () => {
  const forbidden = [
    { name: 'const', re: /\bconst\b/ },
    { name: 'let', re: /\blet\b/ },
    { name: '箭头函数', re: /=>/ },
    { name: '模板字符串', re: /`/ },
    { name: '可选链', re: /\?\./ },
    { name: '空值合并', re: /\?\?/ },
    { name: 'async', re: /\basync\b/ },
    { name: 'await', re: /\bawait\b/ },
    { name: '展开/剩余', re: /\.\.\./ },
    { name: 'class', re: /\bclass\b/ }
  ];
  for (const item of forbidden) {
    assert.equal(item.re.test(source), false, `发现 ES6+ 语法：${item.name}`);
  }
  assert.match(source, /^\(function \(\) \{/m, '缺少 ES5 IIFE 外壳');
  assert.match(source, /'use strict';/, '缺少 use strict');
});

test('W79-E 入站端点统一为 /api/comm/inbound，旧端点不再出现', () => {
  assert.equal(source.includes('/api/phone/inbound-comm'), false, '旧端点仍然存在');
  const matches = source.match(/\/api\/comm\/inbound/g) || [];
  assert.ok(matches.length >= 3, `新端点出现次数不足：${matches.length}`);
  assert.match(source, /postJson\('\/api\/comm\/inbound', event, function \(ok\)/);
});

test('W79-E observeNotification 首次 InternalError 后退避重试，第三次成功', () => {
  const logs = [];
  const retryTimers = [];
  let observeAttempts = 0;

  const sandbox = {
    console: {
      log: (...args) => logs.push(args.join(' ')),
      error: (...args) => logs.push(args.join(' '))
    },
    Date,
    JSON,
    Math,
    Object,
    String,
    Number,
    Array,
    parseInt,
    isNaN,
    events: {
      observeKey() {},
      on() {},
      observeNotification() {
        observeAttempts += 1;
        if (observeAttempts < 3) throw new Error('InternalError: listener not ready');
      }
    },
    http: {
      get(url, headers, cb) {
        if (typeof cb === 'function') cb({ statusCode: 200 }, null);
      },
      post() {},
      postJson() {}
    },
    files: {
      exists() { return false; },
      read() { return ''; },
      write() {},
      createWithDirs() {}
    },
    setTimeout(fn, ms) {
      retryTimers.push({ fn, ms });
      return retryTimers.length;
    },
    clearTimeout() {},
    setInterval(fn, ms) {
      return { fn, ms };
    },
    java: {
      lang: {
        System: {
          getenv() { return { get() { return null; } }; }
        }
      }
    },
    toast() {}
  };

  vm.runInNewContext(source, sandbox, { filename: 'notify-comm-agent.js', timeout: 5000 });
  assert.equal(observeAttempts, 1, '首次启动应调用一次 observeNotification');
  assert.equal(retryTimers.length, 1, '首次 InternalError 后应安排一次重试');
  assert.equal(retryTimers[0].ms, 1000, '首次重试延迟应为 1s');

  retryTimers.shift().fn();
  assert.equal(observeAttempts, 2, '第一次重试应再次调用');
  assert.equal(retryTimers.length, 1, '第二次失败后应继续安排重试');
  assert.equal(retryTimers[0].ms, 2000, '第二次重试延迟应为 2s');

  retryTimers.shift().fn();
  assert.equal(observeAttempts, 3, '第三次应成功挂载');
  assert.equal(retryTimers.length, 0, '成功后不应再安排重试');

  const joined = logs.join('\n');
  assert.match(joined, /通知监听失败（第 1 次）/);
  assert.match(joined, /通知监听失败（第 2 次）/);
  assert.match(joined, /通知监听已挂上/);
});
