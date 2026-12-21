/**
 * W189-A · 纯框发光（theme.wireframeGlow）验收
 *
 * 覆盖五段：
 *   1. 设置键唯一真源：server/config.ts SETTINGS_SCHEMA 收录布尔键、默认 false、枚举 [true,false]；
 *   2. POST /api/settings 写闸：布尔 200 / 非布尔（'true' / 1 / 0 / null）400 fail-closed / set-reset 回 false；
 *   3. ui/index.html 首屏防闪：内联引导脚本必须在任何样式表之前，且读 localStorage 镜像写 dataset；
 *   4. ui/app.js applyWireframeGlow：dataset 增删 + localStorage 镜像 + applyShellSettings 接线；
 *   5. 设置面板：开关项文案齐全、拨动 0ms 预览走宿主口、零 innerHTML / outerHTML / document.write。
 *
 * 写闸段是**真跑 handler**（同一份 handleWrite 五道门 + 同一份 SETTINGS_SCHEMA），
 * 会把 runtime/settings.json 临时写一次 true 再写回 false，跑前备份、跑后原样还原。
 */

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, copyFileSync, unlinkSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { Readable } from 'node:stream';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const { SETTINGS_SCHEMA } = await import('../server/config.ts');
const { issueBoundToken } = await import('../server/plugins/runtime.ts');
const { handleSettingsPost } = await import('../server/routes/settings.ts');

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

/* ---------------- 0. 宿主探针：真跑 POST /api/settings ---------------- */

const SETTINGS_FILE = join(ROOT, 'runtime', 'settings.json');
const BACKUP = `${SETTINGS_FILE}.w189a-test-bak.${process.pid}`;
const LOCK_DIR = `${SETTINGS_FILE}.w189a-test-lock`;
const LOCK_PID_FILE = join(LOCK_DIR, 'pid');
const LOCK_WAIT_MAX_MS = 5000;
const LOCK_POLL_MS = 50;

/** pid 是否仍存活（EPERM 说明进程在但无权限发信号，按存活处理）。 */
function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 进程间互斥锁：mkdirSync 原子抢锁，死进程残留锁自动清理，最多等 5s。 */
function acquireSettingsTestLock() {
  const deadline = Date.now() + LOCK_WAIT_MAX_MS;
  for (;;) {
    try {
      mkdirSync(LOCK_DIR);
      writeFileSync(LOCK_PID_FILE, String(process.pid), 'utf8');
      return;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const holder = Number(readFileSync(LOCK_PID_FILE, 'utf8').trim());
        if (holder > 0 && !isPidAlive(holder)) {
          rmSync(LOCK_DIR, { recursive: true, force: true });
          continue;
        }
      } catch {
        // 另一进程刚建完目录、尚未写完 pid，继续短等
      }
      if (Date.now() >= deadline) {
        throw new Error(`等待并发 test-wireframe-glow 锁超时（>${LOCK_WAIT_MAX_MS}ms）：${LOCK_DIR}`);
      }
      sleepSync(LOCK_POLL_MS);
    }
  }
}

let hadOriginalSettings = false;
let restoredAndUnlocked = false;

function backupSettingsSafely() {
  acquireSettingsTestLock();
  hadOriginalSettings = existsSync(SETTINGS_FILE);
  if (hadOriginalSettings) {
    copyFileSync(SETTINGS_FILE, BACKUP);
  }
}

function restoreSettingsSafely() {
  if (restoredAndUnlocked) return;
  restoredAndUnlocked = true;
  try {
    if (hadOriginalSettings && existsSync(BACKUP)) {
      copyFileSync(BACKUP, SETTINGS_FILE);
    } else if (!hadOriginalSettings && existsSync(SETTINGS_FILE)) {
      rmSync(SETTINGS_FILE, { force: true });
    }
  } finally {
    try { rmSync(BACKUP, { force: true }); } catch {}
    try { rmSync(LOCK_DIR, { recursive: true, force: true }); } catch {}
  }
}

backupSettingsSafely();
const onAbortSignal = (sig) => {
  restoreSettingsSafely();
  process.exit(sig === 'SIGINT' ? 130 : 143);
};
process.once('SIGINT', onAbortSignal);
process.once('SIGTERM', onAbortSignal);
// 顶层线性脚本未套 try/finally：exit 钩子在正常结束与未捕获异常退出时都会触发还原，幂等守卫防重入。
process.once('exit', () => restoreSettingsSafely());

function mockRes() {
  const out = { status: 0, body: '' };
  out.writeHead = (code) => { out.status = code; };
  out.setHeader = () => {};
  out.getHeader = () => undefined;
  out.removeHeader = () => {};
  out.headersSent = false;
  out.end = (chunk) => { if (chunk) out.body = String(chunk); };
  out.writableEnded = false;
  out.write = () => true;
  return out;
}

function mockReq(payload, token) {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  const req = Readable.from([buf]);
  req.method = 'POST';
  req.url = '/api/settings';
  req.headers = {
    'content-type': 'application/json',
    'content-length': String(buf.length),
    'x-tars-token': token,
  };
  return req;
}

async function postSettings(payload) {
  const token = issueBoundToken('settings', 'settings').token;
  const res = mockRes();
  await handleSettingsPost(mockReq(payload, token), res);
  let json = null;
  try { json = JSON.parse(res.body || 'null'); } catch { json = null; }
  return { status: res.status, json };
}

/** 去注释后的有效代码（判红线只看代码，不看注释里提到的写法）。 */
function codeOnly(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
}

/* ---------------- 1. 设置键真源 ---------------- */

await check('1.1 SETTINGS_SCHEMA 收录 theme.wireframeGlow（boolean / 默认 false / 枚举 [true,false]）', () => {
  const entry = SETTINGS_SCHEMA['theme.wireframeGlow'];
  assert.ok(entry, 'SETTINGS_SCHEMA 缺 theme.wireframeGlow');
  assert.equal(entry.type, 'boolean');
  assert.equal(entry.default, false);
  assert.deepEqual([...entry.allowed], [true, false]);
  return true;
});

await check('1.2 设置键全仓只有一处真源：config.ts 定义，路由不重复声明键名/默认值', () => {
  const config = readFileSync(join(ROOT, 'server/config.ts'), 'utf8');
  const route = codeOnly(readFileSync(join(ROOT, 'server/routes/settings.ts'), 'utf8'));
  assert.ok(config.includes("'theme.wireframeGlow': { type: 'boolean'"), 'config.ts 未定义该键');
  assert.equal(/theme\.wireframeGlow/.test(route), false, '路由里不得出现第二份键名/默认值声明');
  return true;
});

/* ---------------- 2. POST 写闸（真跑 handler） ---------------- */

await check('2.1 布尔值写入 200，落盘值为 true', async () => {
  const r = await postSettings({ key: 'theme.wireframeGlow', value: true });
  assert.equal(r.status, 200, '应为 200，实际 ' + r.status + ' ' + JSON.stringify(r.json));
  assert.equal(r.json && r.json.ok, true);
  assert.equal(r.json.settings['theme.wireframeGlow'], true);
  return true;
});

await check('2.2 非布尔值一律 400 invalid_value（fail-closed，不静默强转）', async () => {
  for (const bad of ['true', 1, 0, null]) {
    const r = await postSettings({ key: 'theme.wireframeGlow', value: bad });
    assert.equal(r.status, 400, '传入 ' + JSON.stringify(bad) + ' 应 400，实际 ' + r.status);
    assert.equal(r.json && r.json.error, 'invalid_value');
    assert.deepEqual(r.json && r.json.allowed, [true, false]);
    assert.equal(r.json && r.json.key, 'theme.wireframeGlow');
  }
  return true;
});

await check('2.3 set-reset 口径：按 default 回写 false（面板「恢复默认」走这条）', async () => {
  const def = SETTINGS_SCHEMA['theme.wireframeGlow'].default;
  const r = await postSettings({ settings: { 'theme.wireframeGlow': def } });
  assert.equal(r.status, 200, 'reset 应 200');
  assert.equal(r.json.settings['theme.wireframeGlow'], false);
  const onDisk = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'));
  assert.equal(onDisk.settings['theme.wireframeGlow'], false, '落盘值应为 false');
  return true;
});

/* ---------------- 3. 首屏防闪（index.html） ---------------- */

const HTML = readFileSync(join(ROOT, 'ui/index.html'), 'utf8');

await check('3.1 内联引导脚本在任何 stylesheet 之前', () => {
  const scriptAt = HTML.indexOf("localStorage.getItem('tars.theme.wireframeGlow')");
  const firstCss = HTML.indexOf('<link rel="stylesheet"');
  assert.ok(scriptAt > 0, 'index.html 缺 wireframeGlow 引导脚本');
  assert.ok(firstCss > 0, 'index.html 缺样式表');
  assert.ok(scriptAt < firstCss, '引导脚本必须早于第一张样式表，否则首帧会闪');
  return true;
});

await check('3.2 命中即同步设 dataset，且 try/catch 包裹（存储被禁不炸首屏）', () => {
  const head = HTML.slice(0, HTML.indexOf('<link rel="stylesheet"'));
  assert.ok(/===\s*'1'/.test(head), '只认字符串 1 作为开启');
  assert.ok(/document\.documentElement\.dataset\.wireframeGlow\s*=\s*'on'/.test(head), '未设 dataset');
  const script = head.slice(head.lastIndexOf('<script>'), head.lastIndexOf('</script>'));
  assert.ok(/try\s*\{/.test(script) && /catch/.test(script), '必须 try/catch 包裹');
  return true;
});

await check('3.3 引导脚本不新增 innerHTML / document.write', () => {
  assert.ok(!/innerHTML|document\.write/.test(HTML), 'index.html 出现禁用写法');
  return true;
});

/* ---------------- 4. 宿主 applyWireframeGlow（app.js） ---------------- */

const APP = readFileSync(join(ROOT, 'ui/app.js'), 'utf8');

await check('4.1 applyWireframeGlow：开启设 dataset、关闭 delete dataset', () => {
  const at = APP.indexOf('function applyWireframeGlow(');
  assert.ok(at > 0, 'app.js 缺 applyWireframeGlow');
  const body = APP.slice(at, at + 700);
  assert.ok(/root\.dataset\.wireframeGlow\s*=\s*'on'/.test(body), '开启未设 dataset');
  assert.ok(/delete\s+root\.dataset\.wireframeGlow/.test(body), '关闭未删 dataset');
  return true;
});

await check('4.2 同一份 localStorage 键名，值与引导脚本口径一致（1/0）', () => {
  assert.ok(/const WIREFRAME_GLOW_STORAGE_KEY\s*=\s*'tars\.theme\.wireframeGlow'/.test(APP),
    '键名常量缺失或与 index.html 不一致');
  const at = APP.indexOf('function applyWireframeGlow(');
  const body = APP.slice(at, at + 700);
  assert.ok(/setItem\(WIREFRAME_GLOW_STORAGE_KEY,\s*on\s*\?\s*'1'\s*:\s*'0'\)/.test(body),
    'localStorage 镜像未按 1/0 写入');
  return true;
});

await check('4.3 applyShellSettings 接已保存值，且宿主句柄对外透出 applyWireframeGlow', () => {
  const shellAt = APP.indexOf('function applyShellSettings(');
  const shellBody = APP.slice(shellAt, shellAt + 1400);
  assert.ok(/applyWireframeGlow\(s\['theme\.wireframeGlow'\]\s*===\s*true\)/.test(shellBody),
    'applyShellSettings 未接 theme.wireframeGlow');
  assert.ok(/applyWireframeGlow,\s*\n/.test(APP) || /applyWireframeGlow,\s*$/.test(APP),
    'window.__tars 未透出 applyWireframeGlow');
  assert.ok(/previewRevert/.test(APP), '关弹窗回滚钩子未接');
  return true;
});

/* ---------------- 5. 设置面板（_shared/settings-panel.js） ---------------- */

const PANEL = readFileSync(join(ROOT, 'plugins/_shared/settings-panel.js'), 'utf8');

await check('5.1 开关项文案：标题「纯框发光」+ 说明齐全', () => {
  assert.ok(/key:\s*'theme\.wireframeGlow'/.test(PANEL), '面板未注册该键');
  assert.ok(PANEL.includes("label: '纯框发光'"), '标题不一致');
  assert.ok(PANEL.includes('隐藏深灰底与普通分割线，仅保留核心边界框并应用主题辉光'), '说明文案缺失');
  return true;
});

await check('5.2 拨动 0ms 预览走宿主 applyWireframeGlow，且回滚经 applyDatasets', () => {
  assert.ok(/applyHostWireframeGlow\(next\)/.test(PANEL), '开关未做即时预览');
  assert.ok(/function applyHostWireframeGlow/.test(PANEL), '缺宿主口封装');
  assert.ok(/applyHostWireframeGlow\(S\.settings\['theme\.wireframeGlow'\]\s*===\s*true\)/.test(PANEL),
    'applyDatasets 未按已保存值回填');
  assert.ok(/previewRevert\(\)/.test(PANEL), '缺 previewRevert 句柄');
  return true;
});

await check('5.3 面板零 innerHTML / outerHTML / document.write（按有效代码判，注解不算）', () => {
  assert.equal(/innerHTML|outerHTML|document\.write/.test(codeOnly(PANEL)), false, '面板有效代码出现禁用写法');
  return true;
});

/* ---------------- 还原 settings.json ---------------- */

restoreSettingsSafely();

/* ---------------- 汇总 ---------------- */

const failed = results.filter((r) => !r.ok);
results.forEach((r) => {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} · ${r.name}${r.ok ? '' : ' · ' + r.detail}`);
});
console.log('');
console.log(`结果：${results.length - failed.length}/${results.length} PASS，${failed.length} FAIL`);
process.exit(failed.length === 0 ? 0 : 1);

