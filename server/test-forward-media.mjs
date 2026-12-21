import test from 'node:test';
import assert from 'node:assert/strict';

import { formatForwardResponse } from '../qq-bridge/src/forward.js';
import { checkUrl, computeFrameWindow, computeFramePlan, dedupFrameBuffers, selectHighChangeFrames, buildStreamingFrameMemory } from '../qq-bridge/src/video.js';

test('FWD-1 合并转发完整提取 video / record / file 媒体信息与 json 卡片标题', () => {
  const res = formatForwardResponse({
    messages: [
      {
        sender: { nickname: '溯夜', user_id: 1001 },
        content: [{ type: 'video', data: { file: 'demo.mp4', url: 'https://cdn.example/demo.mp4', file_name: '太银翼了.mp4' } }],
      },
      {
        sender: { nickname: '甲', user_id: 1002 },
        content: [{ type: 'record', data: { file: 'voice.silk', url: 'https://cdn.example/voice.silk' } }],
      },
      {
        sender: { nickname: '乙', user_id: 1003 },
        content: [{ type: 'file', data: { name: 'notes.pdf', file_id: 'f123' } }],
      },
      {
        sender: { nickname: '丙', user_id: 1004 },
        content: [{ type: 'json', data: { data: JSON.stringify({ prompt: '[哔哩哔哩] 银翼名场面' }) } }],
      },
    ],
  });

  assert.equal(res.total, 4);
  assert.equal(res.messages[0].text, '[视频 太银翼了.mp4]');
  assert.deepEqual(res.messages[0].media[0], {
    kind: 'video',
    file: 'demo.mp4',
    url: 'https://cdn.example/demo.mp4',
    name: '太银翼了.mp4',
  });
  assert.equal(res.messages[1].media[0].kind, 'record');
  assert.equal(res.messages[2].media[0].kind, 'file');
  assert.equal(res.messages[2].media[0].name, 'notes.pdf');
  assert.equal(res.messages[3].text, '[卡片消息 [哔哩哔哩] 银翼名场面]');
});

test('FWD-2 checkUrl 拒绝真实内网地址，但放行可信 QQ/B 站媒体 CDN（兼容 TUN fake-IP）', async () => {
  const local = await checkUrl('http://127.0.0.1:8080/video.mp4');
  assert.equal(local.ok, false);

  const lan = await checkUrl('http://192.168.1.5/test.mp4');
  assert.equal(lan.ok, false);

  const rawFakeIp = await checkUrl('http://198.18.0.5/test.mp4');
  assert.equal(rawFakeIp.ok, false);

  const qq = await checkUrl('https://multimedia.nt.qq.com.cn/download?appid=1402&fileid=abc');
  assert.equal(qq.ok, true);
});

test('FWD-3 computeFrameWindow 支持 Agent 主动时间窗局部放大与越界钳制', () => {
  const full = computeFrameWindow({ maxSeconds: 300, duration: 45 });
  assert.deepEqual(full, { startSec: 0, endSec: 45, spanSeconds: 45 });

  const zoom = computeFrameWindow({ startSec: 8, endSec: 15, maxSeconds: 300, duration: 45 });
  assert.deepEqual(zoom, { startSec: 8, endSec: 15, spanSeconds: 7 });

  const clamped = computeFrameWindow({ startSec: 40, endSec: 99, maxSeconds: 300, duration: 45 });
  assert.deepEqual(clamped, { startSec: 40, endSec: 45, spanSeconds: 5 });

  const pastEnd = computeFrameWindow({ startSec: 100, duration: 45 });
  assert.equal(pastEnd.startSec, 44);
  assert.equal(pastEnd.spanSeconds, 1);
});

test('FWD-4 computeFramePlan 默认按 >=3fps 采样细节，超上限时安全钳制并标记 capped', () => {
  const short = computeFramePlan({ spanSeconds: 8, fps: 3, maxFrames: 36 });
  assert.equal(short.frames, 24);
  assert.equal(short.effectiveFps, 3);
  assert.equal(short.capped, false);

  const long = computeFramePlan({ spanSeconds: 60, fps: 3, maxFrames: 36 });
  assert.equal(long.frames, 36);
  assert.equal(long.capped, true);
  assert.equal(long.effectiveFps, 0.6);

  const explicit = computeFramePlan({ spanSeconds: 10, count: 15, maxFrames: 36 });
  assert.equal(explicit.frames, 15);
  assert.equal(explicit.capped, false);
});

test('FWD-5 dedupFrameBuffers 压缩重复帧并保留首次出现时间点', () => {
  const a = Buffer.from('frame-A');
  const b = Buffer.from('frame-B');
  const res = dedupFrameBuffers([
    { buf: a, timestampSec: 0 },
    { buf: a, timestampSec: 0.3 },
    { buf: b, timestampSec: 0.6 },
    { buf: b, timestampSec: 0.9 },
  ]);
  assert.equal(res.rawCount, 4);
  assert.equal(res.dropped, 2);
  assert.deepEqual(res.kept.map((x) => x.timestampSec), [0, 0.6]);
});

test('FWD-6 buildStreamingFrameMemory 超 36 帧按变化量留帧并挂载语义摘要与分桶台词', () => {
  const frames = Array.from({ length: 100 }, (_, i) => ({
    buf: Buffer.from(`f-${i}`),
    timestampSec: Math.round((i / 3) * 10) / 10,
    changeScore: i === 15 ? 999 : (i % 7),
  }));
  const mem = buildStreamingFrameMemory(frames, {
    maxFrames: 36,
    chunkSeconds: 10,
    bucketVisualSummaries: { 0: '电驴进巷子摔倒' },
    bucketTranscripts: { 0: '小心点！' },
  });
  assert.equal(mem.retainedFrames.length, 36);
  assert.equal(mem.evictedCount, 64);
  assert.ok(mem.timelineSummary.length >= 2);
  assert.ok(mem.retainedFrames.some((f) => f.changeScore === 999));
  assert.ok(mem.summaryText.includes('按变化量保留 36 帧'));
  assert.ok(mem.summaryText.includes('电驴进巷子摔倒'));
  assert.ok(mem.summaryText.includes('小心点！'));
});

test('FWD-7 selectHighChangeFrames 始终保留首尾锚点与高变化帧并按时间升序返回', () => {
  const frames = [
    { id: 'start', timestampSec: 0, changeScore: 0 },
    { id: 'climax', timestampSec: 3, changeScore: 100 },
    { id: 'boring1', timestampSec: 6, changeScore: 1 },
    { id: 'boring2', timestampSec: 9, changeScore: 2 },
    { id: 'end', timestampSec: 12, changeScore: 0 },
  ];
  const res = selectHighChangeFrames(frames, { maxFrames: 3 });
  assert.deepEqual(res.retained.map((f) => f.id), ['start', 'climax', 'end']);
  assert.deepEqual(res.evicted.map((f) => f.id), ['boring1', 'boring2']);
});
