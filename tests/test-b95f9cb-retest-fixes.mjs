// SPDX-License-Identifier: MIT
// Regression tests for the b95f9cb retest findings: R1..R6 and CP-03/07/09/11.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createGeminiLiveSession } from '../server/core/gemini-live-session.ts';
import { createLiveHudBus } from '../server/core/live-hud-bus.ts';
import { parseCompactActionBatch } from '../server/core/hud-stream-type.ts';
import {
  buildHudBrainPlan,
  createHudTaskMemory,
  isCasualChitchatUtterance,
  isLongHorizonOrGameTask,
  updateTaskMemoryFromUser,
} from '../server/core/hud-brain-router.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('R1: manifest declares hud-stop-all and UI surfaces partial receipts even when !res.ok', () => {
  const manifest = JSON.parse(readText('plugins/see/manifest.json'));
  const stopAll = (manifest.actions || []).find((a) => a.id === 'hud-stop-all');
  assert.ok(stopAll, 'hud-stop-all must be declared in plugins/see/manifest.json');
  assert.equal(stopAll.family, 'see');
  assert.equal(stopAll.path, '/api/see/hud/stop-all');
  assert.equal(stopAll.method, 'POST');

  const ui = readText('plugins/see/ui.js');
  assert.ok(ui.includes('const receipts = res && res.data && res.data.receipts'), 'UI must inspect receipts before failing on !res.ok');
  assert.ok(ui.includes('部分未确认'), 'UI must list unconfirmed subsystems on partial failure');
  assert.ok(ui.includes('不含麦克风/回环采音与全局动作闸'), 'stop-all tooltip must clarify coverage boundaries');
});

test('R2: strict local-only blocks all online/cloud bypasses while keeping auto mode intact', () => {
  const localOnlyPlan = buildHudBrainPlan({
    routeMode: 'local-only',
    hudMode: 'companion',
    withVision: true,
    thinkMode: true,
    longHorizon: true,
    dshEffective: 'cloud',
    primaryBase: 'http://127.0.0.1:8080/v1',
    primaryModel: 'local-qwen',
    tinyBase: 'http://127.0.0.1:8085/v1',
    tinyModel: null,
    onlineCandidates: [{ base: 'https://cloud.example/v1', model: 'cloud-model', apiKey: 'k', label: '云端' }],
  });
  assert.equal(localOnlyPlan.some((c) => c.isCloud), false);
  assert.equal(localOnlyPlan[0]?.model, 'local-qwen');

  const autoPlan = buildHudBrainPlan({
    routeMode: 'auto',
    hudMode: 'companion',
    withVision: true,
    thinkMode: true,
    longHorizon: true,
    dshEffective: 'cloud',
    primaryBase: 'http://127.0.0.1:8080/v1',
    primaryModel: 'local-qwen',
    tinyBase: 'http://127.0.0.1:8085/v1',
    tinyModel: null,
    onlineCandidates: [{ base: 'https://cloud.example/v1', model: 'cloud-model', apiKey: 'k', label: '云端' }],
  });
  assert.equal(autoPlan[0]?.isCloud, true);

  const src = readText('plugins/see/index.ts');
  assert.ok(src.includes("error: 'local_only_blocks_cloud_live'"), 'live-stream start must reject local-only');
  assert.ok(src.includes("cfg.brainRouteMode === 'local-only'") && src.includes('禁止在线并发'), 'parallel-qa must block online candidates in local-only');
  assert.ok(src.includes("const allowDshPassthrough = dshEffective !== null && (cfg.brainRouteMode !== 'local-only' || dshEffective === 'local');"), 'dsh-harness must require local effective route under local-only');
  assert.ok(src.includes("cfg.brainRouteMode !== 'local-only' &&\n            !autoEscCheck.escalate") || src.includes("cfg.brainRouteMode !== 'local-only' &&\r\n            !autoEscCheck.escalate"), 'utterance must not forward to gemini-live under local-only');
  assert.ok(src.includes("stopLiveStream('local_only_enforced')"), 'switching to local-only must stop active live stream');
  assert.ok(src.includes("error: isLocalOnlyGround ? 'local_only_no_grounding_backend' : 'no_grounding_backend'"), 'tool-ground must not fall back to cloud under local-only');
});

test('R3: createGeminiLiveSession aborts delayed start cleanly and ignores stale callbacks', async () => {
  let abortSeen = false;
  let releaseCreate = null;
  let wsCreated = 0;

  const session = createGeminiLiveSession({
    apiKey: 'test-key',
    model: 'gemini-live-1',
    systemInstruction: 'test',
    fetchImpl: async (_url, init) => {
      if (init?.signal) {
        init.signal.addEventListener('abort', () => { abortSeen = true; });
      }
      return await new Promise((resolve, reject) => {
        releaseCreate = () => resolve(new Response(JSON.stringify({ id: 'stale-int' }), { status: 200 }));
        if (init?.signal) {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }
      });
    },
    WebSocketCtor: class FakeWs {
      constructor() { wsCreated += 1; }
      addEventListener() {}
      send() {}
      close() {}
    },
  });

  const startPromise = session.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(session.getStatus().state, 'connecting');
  session.stop('slot_switch');
  if (releaseCreate) releaseCreate();
  const res = await startPromise;
  assert.equal(res.ok, false);
  assert.equal(session.getStatus().state, 'stopped');
  assert.equal(session.getStatus().running, false);
  assert.equal(abortSeen, true, 'stop() must abort pending fetch');
  assert.equal(wsCreated, 0, 'aborted start must never open a WebSocket');

  const src = readText('plugins/see/index.ts');
  assert.ok(src.includes("liveSession === sessionRef &&\n              liveStartSeq === mySeq") || src.includes("liveSession === sessionRef &&\r\n              liveStartSeq === mySeq"), 'live-stream callbacks must verify sessionRef + seq + slot');
  assert.ok(src.includes("session.stop('stale_start')"), 'stale start must only stop itself');
  assert.ok(src.includes('syncSlotIsolation();\n          const action = String') || src.includes('syncSlotIsolation();\r\n          const action = String'), 'live-stream handler must sync slot before reading/mutating state');
});

test('R4, CP-07, CP-09, CP-11: ui.js removes apiGet, isolates slot drafts, gates ASR UI, and orders steps', () => {
  const ui = readText('plugins/see/ui.js');
  assert.equal(/\bapiGet\s*\(/.test(ui), false, 'ui.js must not call undefined apiGet()');
  assert.ok(ui.includes('applyHudStateSnapshot') && ui.includes('refreshHudState'), 'ui.js must share apply/refresh helpers');
  assert.ok(ui.includes('hudStateReqSeq'), 'ui.js must discard out-of-order hud/state responses');
  assert.ok(ui.includes('slotDrafts'), 'ui.js must isolate drafts per slot');
  assert.ok(ui.includes('lastUsedBrain') && ui.includes('带图') && ui.includes('纯文'), 'ui.js must distinguish planned vs last used brain with vision tag');
  assert.ok(ui.includes('audioDevState.micListening = res.asrReachable === true && stDev.micListening === true;'), 'CP-07: offline ASR must keep duplex button stopped');
  assert.ok(ui.includes('已保留当前新输入，未覆盖') && ui.includes('取回失败草稿'), 'CP-09: failed send must preserve newer draft');
  assert.ok(ui.includes('自动避让') && !ui.includes("'固定底栏'"), 'R6: followMode bottom label must read 自动避让');
  assert.ok(ui.indexOf('watchPane.appendChild(buildSourcesDock') < ui.indexOf('watchPane.appendChild(buildModeTopbar'), 'CP-11: sources dock must precede mode bar');
  assert.ok(ui.includes('② 预览与模式') && ui.includes('③ 开始陪伴与控制') && ui.includes('④ 采集中继与节拍'), 'CP-11: sequential step numbering');
});

test('CP-03: casual chitchat never promotes to goal or escalates as active task', () => {
  assert.equal(isCasualChitchatUtterance('你好呀'), true);
  assert.equal(isCasualChitchatUtterance('今天天气挺好'), true);
  assert.equal(isCasualChitchatUtterance('嗯'), true);
  assert.equal(isCasualChitchatUtterance('帮我点开纪念碑谷第二关'), false);

  const mem = createHudTaskMemory();
  updateTaskMemoryFromUser(mem, '你好呀', 'command');
  updateTaskMemoryFromUser(mem, '今天天气挺好', 'command');
  updateTaskMemoryFromUser(mem, '嗯', 'command');
  assert.equal(mem.goal, '');
  assert.equal(isLongHorizonOrGameTask('今天天气挺好', { mode: 'companion', hasActiveGoal: false }), false);

  // Explicit task -> continue -> stop -> greeting
  updateTaskMemoryFromUser(mem, '帮我打开浏览器查资料', 'command');
  assert.ok(mem.goal.includes('浏览器'));
  updateTaskMemoryFromUser(mem, '继续', 'supplement');
  assert.equal(mem.paused, false);
  updateTaskMemoryFromUser(mem, '停一下', 'stop');
  assert.equal(mem.paused, true);
});

test('R5 & R6: Windows overlay script parses cleanly under PowerShell 5.1 and keeps caption 100% inside staggered monitor', () => {
  const scriptPath = path.join(ROOT, 'scripts', 'live-hud-overlay.ps1');
  if (process.platform !== 'win32') return;
  const psScript = [
    '$errors = $null; $tokens = $null;',
    `$ast = [System.Management.Automation.Language.Parser]::ParseFile('${scriptPath.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors);`,
    'if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 2 }',
    "$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Resolve-HudCaptionPlacement' }, $true);",
    'if (-not $fn) { Write-Error "Resolve-HudCaptionPlacement missing"; exit 3 }',
    'Invoke-Expression $fn.Extent.Text',
    '$pick = { param($x, $y) if ($x -ge 1920) { @{ Name="mon2"; Wa=[pscustomobject]@{ Left=1920; Top=360; Right=3200; Bottom=1040; Width=1280; Height=680 } } } else { @{ Name="mon1"; Wa=[pscustomobject]@{ Left=0; Top=0; Right=1920; Bottom=1040; Width=1920; Height=1040 } } } }',
    '$rOrb = Resolve-HudCaptionPlacement -FollowMode "orb" -AiAnchor "" -VcActive $true -OrbLeft 914 -OrbTop 14 -OrbWidth 92 -OrbHeight 92 -AiX 2200 -AiY 500 -HasMouse $false -MouseX 0 -MouseY 0 -CapWidth 460 -CapHeight 88 -SmoothL $null -SmoothT $null -LastScreenName "" -PickWorkingArea $pick',
    'if ($rOrb.ScreenName -ne "mon1" -or $rOrb.Top -lt 0 -or ($rOrb.Top + 88) -gt 1040 -or $rOrb.Left -lt 0 -or ($rOrb.Left + 460) -gt 1920) { Write-Error ("orb failed: " + ($rOrb | ConvertTo-Json -Compress)); exit 4 }',
    '$rVc = Resolve-HudCaptionPlacement -FollowMode "virtual-cursor" -AiAnchor "" -VcActive $true -OrbLeft 914 -OrbTop 14 -OrbWidth 92 -OrbHeight 92 -AiX 2200 -AiY 500 -HasMouse $false -MouseX 0 -MouseY 0 -CapWidth 460 -CapHeight 88 -SmoothL 764 -SmoothT 112 -LastScreenName "mon1" -PickWorkingArea $pick',
    'if ($rVc.ScreenName -ne "mon2" -or $rVc.Left -lt 1920 -or ($rVc.Left + 460) -gt 3200 -or $rVc.Top -lt 360 -or ($rVc.Top + 88) -gt 1040) { Write-Error ("vc failed: " + ($rVc | ConvertTo-Json -Compress)); exit 5 }',
    'Write-Output "OK"',
  ].join('\n');

  const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], { encoding: 'utf8' });
  assert.ok(out.includes('OK'));

  const psSrc = readText('scripts/live-hud-overlay.ps1');
  assert.ok(psSrc.includes("$pf.PSObject.Properties.Name -contains 'captionAnchor'"), 'R6: auto anchor must clear old aiCaptionAnchor');
  assert.ok(psSrc.includes('(-not [bool]$script:userHidden)'), 'R6: userHidden must gate caption visibility');
});

test('OPT-1: live_stream SSE event propagates through bus, plugin, and UI', () => {
  const bus = createLiveHudBus();
  const seen = [];
  const unsub = bus.subscribe((ev) => seen.push(ev));
  bus.notifyLiveStream({ state: 'live', running: true, model: 'gemini-live-1', framesSent: 5 });
  unsub();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].type, 'live_stream');
  assert.equal(seen[0].liveStream.running, true);
  assert.equal(seen[0].liveStream.framesSent, 5);

  const src = readText('plugins/see/index.ts');
  assert.ok(src.includes('hudBus.notifyLiveStream('), 'index.ts must emit live_stream SSE events');
  const ui = readText('plugins/see/ui.js');
  assert.ok(ui.includes("es.addEventListener('live_stream'"), 'ui.js must subscribe to live_stream SSE events');
});

test('OPT-2: verify-live-hud-overlay.ps1 validates 6 multi-monitor and mixed-DPI layouts', () => {
  if (process.platform !== 'win32') return;
  const verifier = path.join(ROOT, 'scripts', 'verify-live-hud-overlay.ps1');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', verifier], { encoding: 'utf8' });
  assert.ok(out.includes('VERIFY_HUD_OVERLAY_OK: 6/6'), out);
});

test('OPT-3: tool-ground includes local 8085 fallback and zero-model local-uia-marks fallback', () => {
  const src = readText('plugins/see/index.ts');
  assert.ok(src.includes('local8085:'), 'tool-ground must try local :8085 vision fallback');
  assert.ok(src.includes("backend: 'local-uia-marks'"), 'tool-ground must provide zero-model UIA marks fallback');
});

test('OPT-4: parseCompactActionBatch parses wrapped & semicolon syntax and MCP accepts compact', () => {
  const wrapped = parseCompactActionBatch('<<click!512,340>> <<arc!420,550,80,0,90>> <<wait!200>> <<key!space>>');
  assert.equal(wrapped.length, 4);
  assert.deepEqual(wrapped[0], { kind: 'click', x: 512, y: 340 });
  assert.deepEqual(wrapped[1], { kind: 'arc', cx: 420, cy: 550, radius: 0.08, startDeg: 0, sweepDeg: 90 });
  assert.deepEqual(wrapped[2], { kind: 'wait', ms: 200 });
  assert.deepEqual(wrapped[3], { kind: 'key', key: 'space' });

  const bare = parseCompactActionBatch('dclick!100,200; type_enter!hello; scroll!-360; release_all', 6);
  assert.equal(bare.length, 4);
  assert.equal(bare[0].kind, 'dclick');
  assert.deepEqual(bare[1], { kind: 'type', text: 'hello', submit: true });
  assert.deepEqual(bare[2], { kind: 'scroll', delta: -360 });
  assert.deepEqual(bare[3], { kind: 'release_all' });

  const mcpSrc = readText('server/mcp/tars-hud-mcp.mjs');
  assert.ok(mcpSrc.includes('compact:'), 'MCP hud_act schema must expose compact');
  const idxSrc = readText('plugins/see/index.ts');
  assert.ok(idxSrc.includes('pipelineOverlapMs') && idxSrc.includes('compactUsed'), 'tool-act must report pipelineOverlapMs and compactUsed');
});
