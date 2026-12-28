// SPDX-License-Identifier: MIT
// Unit tests for Live HUD agent pure logic:
//   - dynamic model discovery (zero hardcoded model IDs)
//   - cross-monitor window/screen intent resolution
//   - [[ACTION:{...}]] parser + <think> stripping + CJK spacing normalization
//   - negative-X multi-monitor coordinate mapping
//   - subtitle session hydration & sequence safety
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createLiveHudBus,
  extractCompletedSentences,
  isLikelySelfEcho,
  parseHudReplyAndActions,
  pickDynamicModels,
  resolveMonitorIntent,
} from './core/live-hud-bus.ts';
import {
  buildDesktopToolDeclaration,
  createGeminiLiveSession,
} from './core/gemini-live-session.ts';
import {
  buildHudBrainPlan,
  classifyUserInterruptIntent,
  createHudTaskMemory,
  formatTaskMemoryForPrompt,
  recordTaskMemoryStep,
  shouldAutoEscalateToSystem2,
  updateTaskMemoryFromUser,
} from './core/hud-brain-router.ts';
import { mergeExternalMarks, parseUiTarsPoint } from './core/cua-backend.ts';
import { mapLocalToVirtualScreen } from './data/local/desktop-act-ops.ts';

test('pickDynamicModels selects resident vision and thinking aliases without hardcoding', () => {
  const m8080 = pickDynamicModels({
    data: [
      { id: 'qwen-35b-vlm', vision: true, resident: true },
      { id: 'CHAT', thinking_budget: 2048, resident: true },
      { id: 'CHAT FAST', thinking_budget: 512, resident: true },
      { id: 'CHAT NO-THINK', thinking_budget: 0, resident: true },
    ],
  });
  assert.equal(m8080.visionModel, 'qwen-35b-vlm');
  assert.equal(m8080.fastChatModel, 'CHAT NO-THINK');
  assert.equal(m8080.thinkChatModel, 'CHAT FAST');

  const m8085 = pickDynamicModels({
    data: [{ id: 'gemma-local', architecture: { input_modalities: ['text', 'image'] } }],
  });
  assert.equal(m8085.visionModel, 'gemma-local');
  assert.equal(m8085.fastChatModel, 'gemma-local');

  const empty = pickDynamicModels({ data: [] });
  assert.equal(empty.visionModel, null);
  assert.equal(empty.fastChatModel, null);
});

test('resolveMonitorIntent detects screen directions and window keywords', () => {
  const bili = resolveMonitorIntent('把左屏的B站视频继续播放');
  assert.equal(bili.scope, 'window');
  assert.equal(bili.screenHint, 'left');
  assert.ok(bili.windowHint && bili.windowHint.includes('bilibili'));

  const bottom = resolveMonitorIntent('看下下屏有什么');
  assert.equal(bottom.scope, 'screen');
  assert.equal(bottom.screenHint, 'bottom');

  assert.equal(resolveMonitorIntent('你在干嘛').scope, 'active');
});

test('parseHudReplyAndActions strips think tags, removes Pangu spaces, and parses actions safely', () => {
  const p1 = parseHudReplyAndActions(
    '<think>思考中</think>我帮你点 B 站视频 [[ACTION:{"kind":"mark","id":12,"label":"播放","continue":true}]]',
  );
  assert.equal(p1.cleanText, '我帮你点B站视频');
  assert.equal(p1.actions.length, 1);
  assert.equal(p1.actions[0].kind, 'mark');
  assert.equal(p1.actions[0].id, 12);
  assert.equal(p1.actions[0].continue, true);

  const p2 = parseHudReplyAndActions('好嘞 [[ACTION:{bad json}]] 没问题');
  assert.equal(p2.cleanText, '好嘞没问题');
  assert.equal(p2.actions.length, 0);

  const p3 = parseHudReplyAndActions('按空格播吧 [[ACTION:{"kind":"key","key":"space","label":"播放/暂停"}]]');
  assert.equal(p3.cleanText, '按空格播吧');
  assert.equal(p3.actions[0].key, 'space');

  // Tolerate VLM bracket typo: `[[ACTION]:{...}]]`
  const p4 = parseHudReplyAndActions('[[ACTION]:{"kind":"click","x":0.5,"y":0.5,"label":"视频播放区域"}]]');
  assert.equal(p4.cleanText, '');
  assert.equal(p4.actions.length, 1);
  assert.equal(p4.actions[0].kind, 'click');
  assert.equal(p4.actions[0].label, '视频播放区域');
});

test('mapLocalToVirtualScreen handles negative-X multi-monitor desktop accurately', () => {
  const mapped = mapLocalToVirtualScreen(
    0.5,
    0.5,
    { left: -2560, top: 0, width: 2560, height: 1440 },
    { left: -2560, top: 0, width: 5120, height: 2520 },
  );
  assert.equal(mapped.vsX, 0.25);
  assert.equal(Math.round(mapped.vsY * 1000) / 1000, 0.286);
});

test('hydrateSubtitles restores history and preserves monotonic ID sequence', () => {
  const bus = createLiveHudBus({ mode: 'control' });
  const loaded = bus.hydrateSubtitles([
    { id: 'sub-9', role: 'user', speaker: '你', text: '继续播放' },
    { id: 'sub-10', role: 'assistant', speaker: '伙伴', text: '好，我帮你点' },
  ]);
  assert.equal(loaded, 2);
  const next = bus.pushSubtitle({ role: 'user', speaker: '你', text: '再点一次' });
  assert.equal(next?.id, 'sub-11');
  assert.equal(bus.getSnapshot().subtitles.length, 3);
});

test('isLikelySelfEcho catches speaker bleed without dropping distinct commands', () => {
  assert.equal(isLikelySelfEcho('好的我帮你点播放', ['好的，我帮你点播放一下']), true);
  assert.equal(isLikelySelfEcho('切到下一集', ['好的，我帮你点播放一下']), false);
});

test('parseUiTarsPoint parses 0-1000 and 0-1 grounding strings accurately', () => {
  assert.deepEqual(parseUiTarsPoint("click(start_box='(412,680)')"), { x: 0.412, y: 0.68 });
  assert.deepEqual(parseUiTarsPoint("click(point='<point>250 500</point>')"), { x: 0.25, y: 0.5 });
  assert.deepEqual(parseUiTarsPoint('(0.35, 0.72)'), { x: 0.35, y: 0.72 });
  assert.equal(parseUiTarsPoint('no coordinates here'), null);
});

test('mergeExternalMarks appends non-overlapping OmniParser icons with negative-X VS mapping', () => {
  const uia = [
    {
      id: 1, name: '最小化', type: 'Button', isPassword: false,
      x: 0.85, y: 0.01, w: 0.02, h: 0.02, cx: 0.86, cy: 0.02,
      vsX: 0.43, vsY: 0.01, px: -358, py: 28,
    },
  ];
  const ext = [
    // Duplicate near UIA #1 -> should be skipped
    { bbox: [0.852, 0.012, 0.87, 0.03], content: 'min', type: 'icon', interactivity: true },
    // Unique Play button icon inside video canvas -> should be added as #2
    { bbox: [0.40, 0.60, 0.44, 0.66], content: 'play', type: 'icon', interactivity: true },
  ];
  const merged = mergeExternalMarks(
    uia, ext,
    { left: -2560, top: 0, width: 2560, height: 1440 },
    { left: -2560, top: 0, width: 5120, height: 2520 },
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[1].id, 2);
  assert.equal(merged[1].type, 'Omni:icon');
  assert.equal(merged[1].name, 'play');
  assert.ok(merged[1].px < 0);
});

test('HUD-01: leaving control mode bumps generation so late replies cannot revive actions', () => {
  const bus = createLiveHudBus({ mode: 'control' });
  const genBefore = bus.getSnapshot().generation;
  bus.setMode('companion');
  const genAfterExit = bus.getSnapshot().generation;
  assert.ok(genAfterExit > genBefore, 'generation must advance when exiting control mode');
  bus.setMode('control');
  assert.ok(bus.getSnapshot().generation > genBefore, 'returning to control must not restore old generation');
});

test('HUD-05: peekPendingRecap keeps failed recap retryable and ackRecap tracks destinations independently', () => {
  const bus = createLiveHudBus({ mode: 'companion' });
  bus.pushSubtitle({ role: 'user', speaker: '你', text: '刚才那个镜头不错' });
  bus.pushSubtitle({ role: 'assistant', speaker: '伙伴', text: '是啊挺好看' });

  // Un-acked -> both destinations see pending recap
  const s1 = bus.peekPendingRecap('save', 'manual');
  const b1 = bus.peekPendingRecap('bridge', 'manual');
  assert.ok(s1 && b1);
  assert.equal(s1.lastId, b1.lastId);

  // Only save succeeds -> bridge must still see the same pending recap on retry
  bus.ackRecap('save', s1.lastId);
  assert.equal(bus.peekPendingRecap('save', 'manual'), null);
  const b2 = bus.peekPendingRecap('bridge', 'manual');
  assert.ok(b2);
  assert.equal(b2.lastId, s1.lastId);

  // After bridge succeeds -> neither repeats
  bus.ackRecap('bridge', b2.lastId);
  assert.equal(bus.peekPendingRecap('bridge', 'manual'), null);
});

test('HUD-07: pending speech queue is bounded for slow/headless consumers', () => {
  const bus = createLiveHudBus({ mode: 'companion' });
  for (let i = 0; i < 100; i++) {
    bus.enqueueAssistantSpeech(`第${i}句回复。`);
  }
  assert.ok(bus.getSnapshot().pendingSpeechChunks <= 40, `expected <= 40 pending chunks, got ${bus.getSnapshot().pendingSpeechChunks}`);
});

test('extractCompletedSentences splits spoken sentences for streaming TTS while holding back think and action blocks', () => {
  // Normal multi-sentence split
  const r1 = extractCompletedSentences('这局节奏真快！你看左下角有个敌人，赶紧架住。还没说完');
  assert.deepEqual(r1.sentences, ['这局节奏真快！', '你看左下角有个敌人，赶紧架住。']);
  assert.equal(r1.rest, '还没说完');

  // Short sentence merges with next instead of firing tiny 2-char TTS bursts
  const r2 = extractCompletedSentences('好！我这就帮你盯着屏幕。尾巴');
  assert.deepEqual(r2.sentences, ['好！我这就帮你盯着屏幕。']);
  assert.equal(r2.rest, '尾巴');

  // Unclosed <think> block holds everything back
  const r3 = extractCompletedSentences('<think>先分析一下画面，右边有个按钮。');
  assert.deepEqual(r3.sentences, []);
  assert.equal(r3.rest, '<think>先分析一下画面，右边有个按钮。');

  // Closed <think> and [[ACTION:...]] are stripped cleanly before sentence extraction
  const r4 = extractCompletedSentences('<think>内部推理。</think>我看到你切到视频了！[[ACTION:{"kind":"key","key":"space"}]]继续播着呢');
  assert.deepEqual(r4.sentences, ['我看到你切到视频了！']);
  assert.equal(r4.rest, '继续播着呢');

  // Partial [[ACTION prefix is held back cleanly
  const r5 = extractCompletedSentences('画面刚切换过去。[[ACT');
  assert.deepEqual(r5.sentences, ['画面刚切换过去。']);
  assert.equal(r5.rest, '[[ACT');

  // [[DELEGATE:...]] is stripped cleanly and partial prefix is held back
  const r6 = extractCompletedSentences('好，我切主脑帮你查一下。[[DELEGATE:{"task":"查余额"}]]');
  assert.deepEqual(r6.sentences, ['好，我切主脑帮你查一下。']);
  assert.equal(r6.rest, '');
});

test('System 1/2 fusion: buildHudBrainPlan follows DSH route and blocks 4B tiny brain in control/think turns', () => {
  const online = [{ base: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'k', label: 'dsh-deepseek' }];

  // auto + DSH cloud -> online multimodal FIRST, tiny 4B blocked in control mode
  const pCloud = buildHudBrainPlan({
    routeMode: 'auto',
    hudMode: 'control',
    withVision: true,
    thinkMode: true,
    dshEffective: 'cloud',
    primaryBase: 'http://127.0.0.1:8080/v1',
    primaryModel: 'qwen-vlm',
    tinyBase: 'http://127.0.0.1:8085/v1',
    tinyModel: 'gemma-4-e4b',
    onlineCandidates: online,
  });
  // auto + hard/think turn with cloud available -> strictly online multimodal ONLY (never falls back to small local models)
  assert.equal(pCloud.length, 1);
  assert.equal(pCloud[0].lane, 'online-multimodal');
  assert.ok(pCloud.every((c) => c.lane !== 'local-tiny' && c.lane !== 'local-primary'));

  // local mode -> :8080 FIRST, then online multimodal
  const pLocal = buildHudBrainPlan({
    routeMode: 'local',
    hudMode: 'companion',
    withVision: false,
    thinkMode: false,
    dshEffective: 'cloud',
    primaryBase: 'http://127.0.0.1:8080/v1',
    primaryModel: 'qwen-vlm',
    tinyBase: 'http://127.0.0.1:8085/v1',
    tinyModel: 'gemma-4-e4b',
    onlineCandidates: online,
  });
  assert.equal(pLocal[0].lane, 'local-primary');
  assert.equal(pLocal[1].lane, 'online-multimodal');
  assert.equal(pLocal[2].lane, 'local-tiny');
});

test('System 1/2 fusion: DELEGATE tag parsing, auto-escalation, and desktop screen scope', () => {
  const d = parseHudReplyAndActions('好，我切主脑查一下！[[DELEGATE:{"task":"查一下DeepSeek余额","reason":"balance"}]]');
  assert.equal(d.cleanText, '好，我切主脑查一下！');
  assert.deepEqual(d.delegate, { task: '查一下DeepSeek余额', reason: 'balance' });

  assert.equal(shouldAutoEscalateToSystem2('帮我在QQ群里回一下消息').escalate, true);
  assert.equal(shouldAutoEscalateToSystem2('帮我查一下DeepSeek余额').escalate, true);
  assert.equal(shouldAutoEscalateToSystem2('把桌面的纪念碑谷打开').escalate, false);

  const desk = resolveMonitorIntent('桌面有个纪念碑谷，你把它打开');
  assert.equal(desk.scope, 'screen');
  assert.equal(desk.screenHint, 'primary');

  assert.equal(classifyUserInterruptIntent('停下'), 'stop');
  assert.equal(classifyUserInterruptIntent('别点了，先停一下'), 'stop');
  assert.equal(classifyUserInterruptIntent('你转90度应该就行了'), 'supplement');
  assert.equal(classifyUserInterruptIntent('对对对，就是第二排第三个'), 'supplement');
  assert.equal(classifyUserInterruptIntent('帮我打开浏览器看下B站'), 'command');

  const mem = createHudTaskMemory();
  updateTaskMemoryFromUser(mem, '帮我玩纪念碑谷第一关', 'command', 'Monument Valley');
  updateTaskMemoryFromUser(mem, '你转90度应该就行了', 'supplement');
  recordTaskMemoryStep(mem, { summary: '圆弧旋转 90°', ok: true, changed: true, windowTitle: 'Monument Valley' });
  const promptBlock = formatTaskMemoryForPrompt(mem);
  assert.ok(promptBlock.includes('当前总目标：帮我玩纪念碑谷第一关'));
  assert.ok(promptBlock.includes('Monument Valley'));
  assert.ok(promptBlock.includes('你转90度应该就行了'));
  assert.ok(promptBlock.includes('圆弧旋转 90°[画面已变]'));
});

test('Gemini Live v1beta session streams 1fps video frames, immediate text turns, transcripts, and tool calls', async () => {
  const sentFrames = [];
  let wsInstance = null;

  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.listeners = new Map();
      wsInstance = this;
      setTimeout(() => this.emit('open', {}), 0);
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send(raw) {
      sentFrames.push(JSON.parse(raw));
    }
    close() {
      this.readyState = 3;
      this.emit('close', {});
    }
    emit(type, ev = {}) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const fetchCalls = [];
  const mockFetch = async (url) => {
    fetchCalls.push(String(url));
    if (String(url).endsWith('/interactions')) {
      return { ok: true, status: 200, json: async () => ({ id: 'int-123' }), text: async () => '' };
    }
    if (String(url).includes('/auth_tokens')) {
      return { ok: true, status: 200, json: async () => ({ auth_token: 'auth_tokens/tok-xyz' }), text: async () => '' };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => 'not found' };
  };

  const deltas = [];
  let completed = '';
  let interrupted = false;
  let receivedCall = null;

  const session = createGeminiLiveSession({
    apiKey: 'test-key-mock',
    model: 'gemini-live-1',
    systemInstruction: '你是 Vivian',
    tools: [buildDesktopToolDeclaration()],
    fetchImpl: mockFetch,
    WebSocketCtor: MockWebSocket,
    onTranscriptDelta: (d) => deltas.push(d),
    onTurnComplete: (t) => { completed = t; },
    onInterrupted: () => { interrupted = true; },
    onFunctionCall: (c) => { receivedCall = c; },
  });

  const started = await session.start();
  assert.equal(started.ok, true);
  assert.equal(started.status.state, 'live');
  assert.equal(fetchCalls.length, 2);
  assert.equal(sentFrames[0].event_type, 'interaction.connect');
  assert.equal(sentFrames[0].id, 'int-123');

  assert.equal(session.sendVideoFrame('QUFB'), true);
  assert.equal(sentFrames[1].event_type, 'input.video.append');
  assert.equal(sentFrames[1].data, 'QUFB');

  assert.equal(session.sendUserText('打开纪念碑谷', true), true);
  assert.equal(sentFrames[2].event_type, 'input');
  assert.equal(sentFrames[2].mode, 'immediate');

  wsInstance.emit('message', { data: JSON.stringify({ event_type: 'output.transcript.delta', source: 'model', text: '好，我帮你双击' }) });
  wsInstance.emit('message', { data: JSON.stringify({ event_type: 'output.transcript.delta', source: 'model', text: '纪念碑谷。' }) });
  wsInstance.emit('message', { data: JSON.stringify({ event_type: 'interaction.status_update', status: 'idle' }) });
  assert.deepEqual(deltas, ['好，我帮你双击', '纪念碑谷。']);
  assert.equal(completed, '好，我帮你双击纪念碑谷。');

  wsInstance.emit('message', { data: JSON.stringify({ event_type: 'function_call', call_id: 'c1', name: 'desktop_action', arguments: { kind: 'dclick', x: 0.08, y: 0.14 } }) });
  assert.equal(receivedCall?.callId, 'c1');
  assert.equal(receivedCall?.args?.kind, 'dclick');
  assert.equal(session.sendFunctionResult('c1', 'desktop_action', { ok: true }), true);
  assert.equal(sentFrames[3].event_type, 'function_result');

  wsInstance.emit('message', { data: JSON.stringify({ event_type: 'output.interrupted' }) });
  assert.equal(interrupted, true);

  const stopped = session.stop('manual');
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.framesSent, 1);
  assert.equal(stopped.turnsSent, 1);
});
