import test from 'node:test';
import assert from 'node:assert/strict';
import { section, source, loadBlock } from './source-fixture.mjs';

const script = source('see.js');
const bridge = source('bridge.js');
const sessions = new Map();
const { normalize, find } = loadBlock([
  section(script, 'const CROP_RE =', '\n'),
  section(script, 'const LIVE_STREAM_LATEST_MAX_AGE_MS', '\n'),
  section(script, 'function liveInt(', '/**\n * 字节级 JPEG'),
  section(script, 'function getLivePreviewLatestFrame(', '/** 关掉全部预览流'),
].join('\n'), '{ normalize: normalizeLiveStreamTarget, find: getLivePreviewLatestFrame }', { _liveStreams: sessions });

const region = { monitorIndex: 1, crop: '320:240:0:0', fps: 10, maxWidth: 640 };
const windowRegion = { ...region, targetKind: 'window', hwnd: 14 };
function put(raw, label, age = 0) {
  const target = normalize(raw);
  sessions.set(target.key, { target, latest: { buffer: Buffer.from(label), at: Date.now() - age } });
}

test('TARS-022 no reuse across screens, crops, windows, widths or expired frames', () => {
  sessions.clear();
  put(region, 'monitor');
  put(windowRegion, 'window');
  for (const request of [
    { ...region, monitorIndex: 0 }, { ...region, crop: '' }, { ...region, maxWidth: 1280 },
    { ...windowRegion, crop: '320:240:2:2' }, { ...windowRegion, hwnd: 42 },
  ]) assert.equal(find(request), null);
  put(region, 'stale', 5000);
  assert.equal(find(region), null);
});

test('TARS-022 only fps may differ and source metadata is exact', () => {
  sessions.clear();
  put(region, 'fresh');
  const hit = find({ ...region, fps: 15 });
  assert.equal(hit.buf.toString(), 'fresh');
  assert.deepEqual(hit.target, normalize(region));
});

test('TARS-022 bridge includes the resolved monitor in both preview caches', async () => {
  const cfg = { ...region, window: { enabled: false } };
  const key = loadBlock(section(bridge, 'function seePreviewTargetKey(', '/** 读热缓存'), 'seePreviewTargetKey');
  assert.notEqual(key(cfg, 640), key({ ...cfg, monitorIndex: 0 }, 640));
  let received;
  const fn = loadBlock(section(bridge, 'async function grabSeePreviewShot(', '  const key = seePreviewTargetKey(') + '\n}',
    'grabSeePreviewShot', { getLivePreviewLatestFrame: target => { received = target; return { buf: Buffer.from('one') }; } });
  await fn(cfg, 640);
  assert.equal(received.monitorIndex, 1);
  assert.match(bridge, /monitorIndex:\s*shotTarget\.target\?\.monitorIndex/);
});
