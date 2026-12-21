/**
 * W79-A 单测：安卓包纳入 VIVIAN 全家桶 + 语音默认关闭 / Breeze / MiniMax 路由
 *
 * 只做真实打包到 os.tmpdir 夹具，不 adb push、不启停任何在线端口。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const PACK_SCRIPT = path.join(REPO, 'scripts', 'android', 'pack-tars-anywhere.mjs');
const ROUTER_SCRIPT = path.join(REPO, 'qq-bridge', 'src', 'android-voice-router.mjs');
const IGNORE_FILE = path.join(REPO, 'deepsec-ignore.yaml');

const P = await import(pathToFileURL(PACK_SCRIPT).href);
const R = await import(pathToFileURL(ROUTER_SCRIPT).href);
const VOICE = await import(pathToFileURL(path.join(REPO, 'qq-bridge', 'src', 'voice-tts-android.mjs')).href);

const results = [];
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function test(name, fn) {
  try {
    fn();
    results.push({ ok: true, name });
  } catch (e) {
    results.push({ ok: false, name, err: (e && e.message) || String(e) });
  }
}

test('语音路由：PC 宿主默认地址与合成路径均为 W94 口径', () => {
  assert(R.DEFAULT_PC_BASE_URL === 'http://192.168.3.50:9881', `default=${R.DEFAULT_PC_BASE_URL}`);
  assert(R.PC_SYNTH_PATH === '/v1/audio/speech', `path=${R.PC_SYNTH_PATH}`);
  assert(VOICE.ANDROID_TTS_DEFAULTS.synthPath === '/v1/audio/speech', 'voice-tts-android 未同步合成路径');
  assert(!R.DEFAULT_PC_BASE_URL.includes('192.168.3.81'), '默认地址仍误指盒子自身');
});

test('语音路由：默认关闭，不发任何请求', () => {
  const route = R.resolveAndroidVoiceRoute({ enabled: false, pcOnline: true, pcBaseUrl: 'http://192.168.3.50:9881' });
  assert(route.mode === 'disabled', `mode=${route.mode}`);
  assert(route.reason === 'voice_disabled_by_default', `reason=${route.reason}`);
  assert(!('targetUrl' in route), '关闭时不应带 targetUrl');
});

test('语音路由：开启 + PC 在线 => PC Breeze /v1/audio/speech', () => {
  const route = R.resolveAndroidVoiceRoute({
    enabled: true,
    pcOnline: true,
    pcBaseUrl: 'http://192.168.3.50:9881/',
    minimaxConfigured: true
  });
  assert(route.mode === 'pc_breeze', `mode=${route.mode}`);
  assert(route.targetUrl === 'http://192.168.3.50:9881/v1/audio/speech', `target=${route.targetUrl}`);
  assert(route.degradeToText === false, 'PC Breeze 不应降级文字');
});

test('语音路由：PC 在线但地址非法 => 不产坏 URL，MiniMax 兜底', () => {
  const route = R.resolveAndroidVoiceRoute({
    enabled: true,
    pcOnline: true,
    pcBaseUrl: 'ftp://user:pass@example.com/x',
    minimaxConfigured: true,
    minimaxModel: 'speech-02',
    voiceId: 'v1'
  });
  assert(route.mode === 'minimax_fallback', `mode=${route.mode}`);
  assert(route.provider === 'minimax_web', `provider=${route.provider}`);
  assert(route.model === 'speech-02' && route.voiceId === 'v1', 'MiniMax 参数未透传');
});

test('语音路由：PC 离线 + MiniMax 已配置 => minimax_web', () => {
  const route = R.resolveAndroidVoiceRoute({ enabled: true, pcOnline: false, minimaxConfigured: true });
  assert(route.mode === 'minimax_fallback', `mode=${route.mode}`);
  assert(route.targetUrl === R.MINIMAX_TTS_URL, 'MiniMax URL 不是单一真源');
  assert(route.model === 'speech-02-turbo', `默认 MiniMax 模型=${route.model}`);
  assert(route.degradeToText === true, 'MiniMax 不可达时必须允许降级文字');
});

test('语音路由：PC 离线 + MiniMax 未配置 => 降级文字', () => {
  const route = R.resolveAndroidVoiceRoute({ enabled: true, pcOnline: false, minimaxConfigured: false });
  assert(route.mode === 'degrade_text', `mode=${route.mode}`);
  assert(route.reason === 'no_tts_backend_available', `reason=${route.reason}`);
});

test('语音路由：严禁带凭据的 URL 当可用后端', () => {
  const normalized = R.normalizeBaseUrl('https://token:secret@example.com/base');
  assert(!normalized.ok && normalized.error === 'pc_base_url_credentials', JSON.stringify(normalized));
});

test('配置模板：voice 与 androidVoicePolicy 默认关闭', () => {
  const cfg = P.buildAndroidConfigTemplate();
  assert(cfg.voice.enabled === false && cfg.voice.tts.enabled === false, '顶层 voice 未默认关闭');
  assert(cfg.socialV2.voice.enabled === false && cfg.socialV2.voice.tts.enabled === false, 'socialV2.voice 未默认关闭');
  assert(cfg.androidVoicePolicy.defaultEnabled === false, 'defaultEnabled 应为 false');
  assert(cfg.androidVoicePolicy.primary === 'pc_breeze', '主路由应为 pc_breeze');
  assert(cfg.androidVoicePolicy.fallback === 'minimax_web', '兜底应为 minimax_web');
  assert(cfg.androidVoicePolicy.offlineDegradeToText === true, '离线必须降级文字');
  const lw = cfg.socialV2.lanWorkers;
  assert(JSON.stringify(lw.hosts) === JSON.stringify(['192.168.3.50']), `lanWorkers hosts=${JSON.stringify(lw.hosts)}`);
  const lwUrls = lw.workers.map((w) => w.url);
  assert(lwUrls.includes('http://192.168.3.50:8080'), 'lmc-vlm 未指向 PC 192.168.3.50');
  assert(lwUrls.includes('http://192.168.3.50:9881'), 'tts 未指向 PC 192.168.3.50');
  assert(lwUrls.includes('http://192.168.3.50:3100'), 'mirror-backup 未指向 PC 192.168.3.50');
  assert(!JSON.stringify(lw).includes('192.168.3.81'), 'lanWorkers 仍误指盒子自身');
  assert(P.scanTextForSecrets(JSON.stringify(cfg), 'voice-config').length === 0, '语音配置引入密钥');
});

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'w79-android-voice-pack-'));
const OUT = path.join(TMP, 'out');
const packed = P.packTo(OUT, { force: true });

test('真实打包成功且 manifest 可复算', () => {
  assert(packed.ok, `打包失败：${packed.error || ''}`);
  const v = P.verifyManifest(OUT);
  assert(v.ok, `verifyManifest 失败：${v.errors.join('；')}`);
  assert(v.manifest.counts.files === v.manifest.files.length, 'counts.files 与清单不一致');
});

test('包内纳入 VIVIAN 人格 / 软技能 / 安全拦截关键件', () => {
  const rels = new Set(packed.manifest.files.map((f) => f.path));
  for (const rel of [
    'connect/vivian/persona/instructions.md',
    'connect/vivian/persona/persona-vivian.txt',
    'connect/vivian/home/profiles/vivian/cordis.patch.yml',
    'connect/vivian/plugins/qq-agent-presets/qq-tool-restrict.mjs',
    'bridge/plugins/qq-agent-presets/qq-tool-restrict.mjs',
    'bridge/src/vivian-skills.mjs',
    'bridge/src/prompt-rules-v2.js',
    'bridge/src/bridge.js',
    'bridge/src/mcp-snowluma-safe.js',
    'bridge/src/android-voice-router.mjs'
  ]) {
    assert(rels.has(rel), `包里缺 ${rel}`);
  }
  assert(![...rels].some((rel) => rel.startsWith('vivian/')), '包里混进了 vivian/ 源树前缀');
  assert(![...rels].some((rel) => /test-.*\.mjs$/.test(rel)), '包里混进了测试文件');
});

test('包内语音配置：默认关闭 + 路由策略完整', () => {
  const cfgPath = path.join(OUT, 'config', 'config.android.template.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert(cfg.voice.enabled === false && cfg.voice.tts.enabled === false, '包内 voice 未默认关闭');
  assert(cfg.androidVoicePolicy.primary === 'pc_breeze', '包内主路由丢失');
  assert(cfg.androidVoicePolicy.fallback === 'minimax_web', '包内兜底丢失');
  assert(cfg.androidVoicePolicy.offlineDegradeToText === true, '包内离线降级丢失');
});

test('deepsec-ignore：bridge.js 豁免块唯一', () => {
  const text = fs.readFileSync(IGNORE_FILE, 'utf8');
  const bridgeKeys = text.match(/'<TARS_ROOT>\\qq-bridge\\src\\bridge\.js':/g) || [];
  assert(bridgeKeys.length === 1, `bridge.js key 出现 ${bridgeKeys.length} 次`);
  const comments = text.match(/# 豁免 2\) bridge\.js 的 5 条基线误报/g) || [];
  assert(comments.length === 1, `bridge.js 注释块出现 ${comments.length} 次`);
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  if (r.ok) console.log(`✅ ${r.name}`);
  else console.log(`❌ ${r.name}\n   ${r.err}`);
}
console.log(`\nW79-A 安卓语音/VIVIAN 打包单测：${results.length - failed.length}/${results.length} 通过`);
console.log(`夹具目录：${TMP}`);
if (failed.length) process.exit(1);
