/**
 * W180-ARCHIVE 作用域发现 / walkFiles 兼容 / 逃逸防护 单测
 *
 * 边界：只写 os.tmpdir() 夹具，绝不碰正式 archives/；不改 archive.ts / paths.ts / plugins。
 *
 * 覆盖六用例：
 *  CASE-1 真实仓 persona 实测（独立子进程，去掉 TARS_ARCHIVE_ROOT）：总量 <10MB，
 *         另在临时根中验证 plugins/dsh-superagent-vivian/node_modules 的排除与字节数
 *  CASE-2 plugin scope：manifest.archiveScope 收录声明文件，排除 node_modules
 *  CASE-3 缺件不抛：state 文件在则有 scope，删除后 scope 消失
 *  CASE-4 walkFiles 兼容：默认跳过 dev/缓存；{skipDev:false} 全量
 *  CASE-5 getArchiveList 形状：9 既有键 + discoveredScopes/discoveredTotals
 *  CASE-6 逃逸防护：manifest paths 越界时不抛，且不生成 plugin:evil scope
 *
 * 跑法：node server/test-archive.mjs；rc=0 全过；rc=2 表示 archive.ts 待并入导出。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const ARCHIVE_TS = path.join(REPO, 'server/data/local/archive.ts');

/* 父进程夹具根；CASE-4/5 在父进程内跑，CASE-1/2/3/6 各起独立子进程 + 各自 env。 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'w180-archive-'));
process.env.TARS_ARCHIVE_ROOT = TMP;

let mod = null;
let T = {};
let importError = null;
try {
  mod = await import(pathToFileURL(ARCHIVE_TS).href);
  T = mod.__w12Test || {};
} catch (e) {
  importError = e && e.message ? e.message : String(e);
}

/* ---------- 能力探针：archive.ts 待并入的导出（T 钩子或顶层导出任一） ---------- */
const probe = {
  discoverArchiveScopes: !!mod && (typeof T.discoverArchiveScopes === 'function' || typeof mod.discoverArchiveScopes === 'function'),
  walkFiles: !!mod && (typeof T.walkFiles === 'function' || typeof mod.walkFiles === 'function'),
  getArchiveList: !!mod && (typeof T.getArchiveList === 'function' || typeof mod.getArchiveList === 'function'),
  collectPersonaEntries: !!mod && (typeof T.collectPersonaEntries === 'function' || typeof mod.collectPersonaEntries === 'function'),
};
const missing = Object.entries(probe).filter(([, ok]) => !ok).map(([n]) => n);

/* ---------- 断言与结果汇总 ---------- */
const results = [];
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function test(name, fn) {
  try {
    fn();
    results.push({ ok: true, name });
  } catch (e) {
    results.push({ ok: false, name, err: e && e.message ? e.message : String(e) });
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    results.push({ ok: true, name });
  } catch (e) {
    results.push({ ok: false, name, err: e && e.message ? e.message : String(e) });
  }
}

function writeFile(p, body) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}

/**
 * 起独立子进程跑被测模块。fixtureRoot 为 null 时不带 TARS_ARCHIVE_ROOT（读真实仓）；
 * 否则把 TARS_ARCHIVE_ROOT 指向该夹具根。子进程 stdout 必须是一段 JSON。
 */
function runChild(label, fixtureRoot, body) {
  const env = { ...process.env };
  delete env.TARS_ARCHIVE_ROOT;
  if (fixtureRoot) env.TARS_ARCHIVE_ROOT = fixtureRoot;
  const script = [
    `import { pathToFileURL } from 'node:url';`,
    `const mod = await import(pathToFileURL(${JSON.stringify(ARCHIVE_TS)}).href);`,
    `const T = mod.__w12Test || {};`,
    `const discoverArchiveScopes = T.discoverArchiveScopes || mod.discoverArchiveScopes;`,
    `const walkFiles = T.walkFiles || mod.walkFiles;`,
    body,
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env,
    encoding: 'utf8',
    cwd: REPO,
  });
  if (r.status !== 0) {
    throw new Error(`[${label}] 子进程退出 ${r.status}：${(r.stderr || '').slice(0, 500)}`);
  }
  const out = (r.stdout || '').trim();
  try {
    return JSON.parse(out);
  } catch {
    throw new Error(`[${label}] 子进程输出非 JSON：${out.slice(0, 300)} / stderr: ${(r.stderr || '').slice(0, 300)}`);
  }
}

/* ================================================================== */
/* 未就绪闸门：archive.ts 还缺导出时，如实报等待，不改 archive.ts、不伪造结果。 */
/* ================================================================== */
if (missing.length > 0) {
  console.log('WAIT archive.ts 就绪；当前缺失导出：' + missing.join(', '));
  if (importError) console.log('导入报错：' + importError.split('\n')[0]);
  for (const m of missing) results.push({ ok: false, name: m, err: '等待 archive.ts 并入该导出' });
} else {
  /* ---------- CASE-1 真实仓 persona 实测（独立子进程，env 去掉 TARS_ARCHIVE_ROOT） ---------- */
  await testAsync('CASE-1 真实仓 persona 总量 <10MB，排除 dsh-superagent-vivian/node_modules', () => {
    const inspect = `
      const p = (T.collectPersonaEntries || mod.collectPersonaEntries)();
      const bytes = p.entries.reduce((n, e) => n + e.size, 0);
      const excluded = p.excluded
        .filter((x) => x.reason === 'dev_or_cache_excluded')
        .map((x) => ({ path: x.path, bytes: Number(x.bytes) || 0 }));
      const includedDependency = p.entries.some(e => e.name.includes('/node_modules/'));
      process.stdout.write(JSON.stringify({ bytes, files: p.entries.length, excluded, includedDependency }));
    `;
    const live = runChild('CASE-1', null, inspect);
    assert(!live.includedDependency, '真实仓的依赖目录混入人格包');
    assert(live.bytes < 10 * 1024 * 1024, '真实仓 persona 总量 ≥ 10MB');
    const dep = 'plugins/dsh-superagent-vivian/node_modules';
    if (fs.existsSync(path.join(REPO, 'vivian', dep))) {
      assert(live.excluded.some(x => x.path.includes(dep)), '真实仓已有依赖未在 excluded 中报告');
    }
    // 无需私有插件或安装依赖。实际造出超过整个档案上限的缓存，另有一份必须保留的文件。
    const fixture = path.join(TMP, 'persona-fixture');
    const large = 11 * 1024 * 1024;
    writeFile(path.join(fixture, 'vivian', dep, 'sample.js'), Buffer.alloc(large));
    writeFile(path.join(fixture, 'vivian', 'persona', 'sample.md'), 'keep');
    const { bytes, files, excluded, includedDependency } = runChild('CASE-1-fixture', fixture, inspect);
    assert(!includedDependency && bytes === 4 && files === 1, '只应收录 4 字节的合成人设文件');
    assert(excluded.some(x => x.path === dep && x.bytes === large), '未准确报告被排除的依赖字节数');
    const exclBytes = excluded.reduce((n, x) => n + x.bytes, 0);
    assert(bytes < 10 * 1024 * 1024, `persona 总量 ${bytes} B（${(bytes / 1048576).toFixed(2)} MB）≥ 10MB`);
    assert(
      excluded.some((x) => x.path.includes('plugins/dsh-superagent-vivian/node_modules')),
      'excluded 未命中 dsh-superagent-vivian/node_modules；现有：' + excluded.map((x) => x.path).join(','),
    );
    console.log(`   [CASE-1] ${(bytes / 1048576).toFixed(2)} MB / ${files} 文件 / 排除 ${excluded.length} 条（${exclBytes} B）`);
  });

  /* ---------- CASE-2 plugin scope：收录 config.json，排除 node_modules ---------- */
  await testAsync('CASE-2 plugin scope 收录声明文件，排除 node_modules 1MB', () => {
    const TMP2 = fs.mkdtempSync(path.join(TMP, 'w180-archive-p2-'));
    const pluginDir = path.join(TMP2, 'plugins', 'demo-plugin');
    writeFile(
      path.join(pluginDir, 'manifest.json'),
      JSON.stringify({ name: 'demo', archiveScope: { paths: ['config.json'], kind: 'config' } }),
    );
    writeFile(path.join(pluginDir, 'config.json'), 'x'.repeat(200));
    writeFile(path.join(pluginDir, 'node_modules', 'big.js'), Buffer.alloc(1024 * 1024));
    const res = runChild('CASE-2', TMP2, `
      const scopes = discoverArchiveScopes();
      const hit = scopes.find((s) => s.id === 'plugin:demo-plugin') || null;
      process.stdout.write(JSON.stringify({
        all: scopes.map((s) => s.id),
        hit: hit ? { id: hit.id, kind: hit.kind, bytes: Number(hit.bytes) || 0, paths: hit.paths || [], raw: hit } : null,
      }));
    `);
    const hit = res.hit;
    assert(hit, '缺 plugin:demo-plugin scope；现有：' + res.all.join(','));
    assert(hit.kind === 'config', 'kind=' + hit.kind);
    assert(hit.bytes < 1024 * 1024, `bytes ${hit.bytes} 含 node_modules 1MB`);
    assert(!hit.paths.some((p) => p.includes('big.js')), 'scope 清单混入 node_modules/big.js');
  });

  /* ---------- CASE-3 缺件不抛：state 文件在则有 scope，删除后 scope 消失 ---------- */
  await testAsync('CASE-3 缺件不抛：entity-inner-state.json 在则有 scope，删除后消失', () => {
    const TMP3 = fs.mkdtempSync(path.join(TMP, 'w180-archive-p3-'));
    const stateFile = path.join(TMP3, 'vivian', 'plugins', 'dsh-superagent-vivian', 'state', 'entity-inner-state.json');
    writeFile(stateFile, JSON.stringify({ mood: 'calm' }).padEnd(123, ' '));
    const body = `
      const scopes = discoverArchiveScopes();
      const hit = scopes.find((s) => (s.paths || []).some((p) => String(p).includes('entity-inner-state'))) || null;
      process.stdout.write(JSON.stringify({ hit: hit ? { id: hit.id, bytes: Number(hit.bytes) || 0, paths: hit.paths || [] } : null }));
    `;
    const before = runChild('CASE-3a', TMP3, body);
    assert(before.hit, 'entity-inner-state.json 存在但无对应 scope');
    assert(before.hit.bytes > 0, 'scope bytes=0');
    fs.rmSync(stateFile, { force: true });
    const after = runChild('CASE-3b', TMP3, body);
    assert(!after.hit, '删除 entity-inner-state.json 后 scope 仍存在：' + JSON.stringify(after.hit));
  });

  /* ---------- CASE-4 walkFiles 兼容：默认跳过 dev/缓存，skipDev:false 全量 ---------- */
  test('CASE-4 walkFiles 默认仅 keep.js，{skipDev:false} 返回全部 10 个', () => {
    const A = path.join(TMP, 'walk-a');
    const files = {
      'node_modules/x.js': 'x',
      '.git/y': 'y',
      'dist/z.js': 'z',
      'tests/t.js': 't',
      '__pycache__/c.pyc': 'c',
      'coverage/c': 'c',
      '.turbo/t': 't',
      'keep.js': 'k',
      'app.log': 'l',
      'tmp.tmp': 'm',
    };
    for (const [rel, body] of Object.entries(files)) writeFile(path.join(A, rel), body);
    const walk = T.walkFiles || mod.walkFiles;
    const def = walk(A, '', {}).slice().sort();
    const all = walk(A, '', { skipDev: false }).slice().sort();
    assert(JSON.stringify(def) === JSON.stringify(['keep.js']), '默认仅 keep.js，实际：' + def.join(','));
    assert(all.length === 10, `skipDev:false 应 10 个，实际 ${all.length}：` + all.join(','));
  });

  /* ---------- CASE-5 getArchiveList 形状 ---------- */
  test('CASE-5 getArchiveList：9 既有键齐全，discoveredScopes 为数组且 totals 对齐', () => {
    const list = typeof T.getArchiveList === 'function' ? T.getArchiveList() : mod.getArchiveList();
    assert(list.ok === true, 'ok !== true');
    for (const k of ['ok', 'dir', 'target', 'legacyDir', 'keep', 'sourceRoot', 'testRoot', 'items', 'groups']) {
      assert(k in list, `缺既有键 ${k}`);
    }
    assert(Array.isArray(list.discoveredScopes), 'discoveredScopes 非数组');
    assert(
      list.discoveredTotals && list.discoveredTotals.scopes === list.discoveredScopes.length,
      'discoveredTotals.scopes(' + (list.discoveredTotals && list.discoveredTotals.scopes) +
        ') !== discoveredScopes.length(' + list.discoveredScopes.length + ')',
    );
  });

  /* ---------- CASE-6 逃逸防护：越界 paths 不抛，不生成 plugin:evil ---------- */
  await testAsync('CASE-6 逃逸防护：manifest paths 越界不抛，plugin:evil 不生成 scope', () => {
    const TMP5 = fs.mkdtempSync(path.join(TMP, 'w180-archive-p6-'));
    writeFile(
      path.join(TMP5, 'vivian', 'plugins', 'evil', 'manifest.json'),
      JSON.stringify({ name: 'evil', archiveScope: { paths: ['../../etc', 'C:/Windows', '../x'], kind: 'config' } }),
    );
    const res = runChild('CASE-6', TMP5, `
      let scopes = [];
      let threw = null;
      try { scopes = discoverArchiveScopes(); } catch (e) { threw = String(e && e.stack || e); }
      process.stdout.write(JSON.stringify({ threw, hasEvil: scopes.some((s) => s.id === 'plugin:evil') }));
    `);
    assert(res.threw === null, 'discoverArchiveScopes 抛错：' + res.threw);
    assert(!res.hasEvil, '逃逸 plugin:evil 生成了 scope');
  });
}

/* ---------- summary ---------- */
const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log((r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.ok ? '' : '\n      -> ' + r.err));
}
console.log('\n' + results.length + ' tests, ' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed');
console.log('fixtures dir: ' + TMP);

try {
  await fs.promises.rm(TMP, { recursive: true, force: true });
} catch {
  /* 清理失败不影响结论 */
}

process.exitCode = missing.length > 0 ? 2 : failed.length > 0 ? 1 : 0;
