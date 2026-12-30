// SPDX-License-Identifier: MIT
// Regression checks for independent retest 6466d81 (28-01 .. 28-11, HUD-02).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('28-01: streaming type queue re-checks authorization & aborts on failure, real enter ok', () => {
  const see = read('plugins/see/index.ts');
  assert.match(see, /if \(typeChainAborted \|\| !canActNow\(\)\) \{\s*typeChainAborted = true;\s*return null;/);
  assert.match(see, /const enterRes = await performDesktopKey\('enter'/);
  assert.match(see, /ok: Boolean\(enterRes\?\.ok\)/);
  assert.doesNotMatch(see, /execRes\.push\(\{ kind: 'type_enter', ok: true, streamed: true \}\)/);
});

test('28-02: local shortcuts require control mode and desktop action gate', () => {
  const see = read('plugins/see/index.ts');
  assert.match(see, /if \(scMatch\.matched && hudBus\.getConfig\(\)\.mode === 'control' && isDesktopGateAllowed\(\)\)/);
  assert.doesNotMatch(see, /const needGate = scMatch\.action\.kind === 'hotkey'/);
});

test('28-03: UI calls saveHudPatch (no updateHudConfig) and fast-direct uses buildHudBrainPlan', () => {
  const seeUi = read('plugins/see/ui.js');
  assert.doesNotMatch(seeUi, /updateHudConfig\s*\(/);
  assert.match(seeUi, /const res = await saveHudPatch\(\{ brainRouteMode: next \}\)/);

  const see = read('plugins/see/index.ts');
  assert.match(see, /const fastPlan = buildHudBrainPlan\(/);
  assert.match(see, /for \(const fdCand of fastPlan\)/);
  assert.match(see, /lastUsedBrain,/);
});

test('28-04: attachWatchContext gates frame pipeline & interrupt/mode/slot share cleanup helper', () => {
  const see = read('plugins/see/index.ts');
  assert.match(see, /if \(wantsVisualOrAct\) \{\s*startFramePipeline\(/);
  assert.match(see, /const cleanupHudActiveExecution = \(\): void => \{\s*stopFramePipeline\(\);\s*clearPrefetchedObserve\(\);/);
  const calls = see.match(/cleanupHudActiveExecution\(\)/g) || [];
  assert.ok(calls.length >= 5, `expected >= 5 cleanupHudActiveExecution() calls, got ${calls.length}`);
});

test('28-05: slot switch resets hudTaskMemory, interrupts inflight turn & re-checks slot before acting', () => {
  const see = read('plugins/see/index.ts');
  assert.match(see, /const resetHudTaskMemory = \(\): void => \{\s*Object\.assign\(hudTaskMemory, createHudTaskMemory\(\)\);/);
  assert.match(see, /hudBus\.interrupt\('slot_switch'\);\s*cleanupHudActiveExecution\(\);\s*resetHudTaskMemory\(\);/);
  assert.match(see, /readCurrentSlotId\(\) === slotBefore/);
});

test('28-06: runtime supports allowConcurrent & utterance route enables it so stop works while busy', () => {
  const rt = read('server/plugins/runtime.ts');
  assert.match(rt, /allowConcurrent\?: boolean;/);
  assert.match(rt, /const allowConcurrent = internal\.opts\.allowConcurrent === true;/);
  assert.match(rt, /if \(!allowConcurrent\) inflight\.set\(flightKey, \{ startedAt \}\);/);

  const see = read('plugins/see/index.ts');
  assert.match(see, /timeoutMs: 120_000, delegateTokenGate: true, allowConcurrent: true/);
});

test('28-07: observeDesktop unwraps {status,value} & frame pipeline invalidates stale scope/action frames', () => {
  const ops = read('server/data/local/desktop-act-ops.ts');
  assert.match(ops, /mode: 'observe'[\s\S]{0,220}if \(fast\.status === 'ok' && fast\.value && typeof fast\.value\.ok === 'boolean'\) \{[\s\S]{0,1200}return res;\s*\}/);
  assert.match(ops, /export function clearPrefetchedObserve\(\): void/);
  assert.match(ops, /let actionSeq = 0;/);
  assert.match(ops, /let pipelineGen = 0;/);
  assert.match(ops, /pipelineGen \+= 1;\s*pipelineLatest = null;/);
});

test('28-08: key_down, open_app, open_uri return daemon_timeout_unknown without double-dispatching', () => {
  const ops = read('server/data/local/desktop-act-ops.ts');
  const keyDownBlock = ops.slice(ops.indexOf('export async function performDesktopKeyDown'), ops.indexOf('export async function performDesktopKeyUp'));
  assert.match(keyDownBlock, /if \(fast\.status === 'timeout'\) return \{ ok: false, error: 'daemon_timeout_unknown' \};/);

  const scBlock = ops.slice(ops.indexOf('export async function performLocalShortcutAction'), ops.indexOf('// Pipelined Prefetch Cache'));
  const timeoutGuards = scBlock.match(/if \(fast\.status === 'timeout'\) return \{ ok: false, error: 'daemon_timeout_unknown' \};/g) || [];
  assert.ok(timeoutGuards.length >= 2, `expected timeout guards on open_app & open_uri, got ${timeoutGuards.length}`);
});

test('28-09: install-github route is POST-only before detail match & marketplace mints import token', () => {
  const srv = read('server/index.ts');
  const matchIdx = srv.indexOf("if (pathname === '/api/plugins/install-github') return { kind: 'install-github' };");
  const detailIdx = srv.indexOf("if (parts.length === 1) return { kind: 'detail', id: parts[0] };");
  assert.ok(matchIdx > 0 && detailIdx > 0 && matchIdx < detailIdx, 'install-github must match before :id detail');
  assert.match(srv, /pluginRoute\.kind === 'install-github'/);

  const mkt = read('plugins/marketplace/ui.js');
  assert.match(mkt, /url: '\/api\/plugins\/install-github'/);
  assert.doesNotMatch(mkt, /action: 'install-github'/);
  assert.match(mkt, /action: 'import'/);
});

test('28-10: pack-plugins & registry mark vivian/wd-tagger/see as full-bundle', () => {
  const pack = read('scripts/pack-plugins.mjs');
  assert.match(pack, /findCoreZipIncompatibleFiles/);
  assert.match(pack, /const distribution = coreZipCompatible \? 'core-zip' : 'full-bundle';/);

  const reg = JSON.parse(read('registry/index.json'));
  const byId = new Map(reg.plugins.map((p) => [p.id, p]));
  for (const id of ['vivian', 'wd-tagger', 'see']) {
    assert.equal(byId.get(id)?.distribution, 'full-bundle', `${id} must be marked full-bundle`);
  }
});

test('28-11 & HUD-02: fast-direct supports non-streaming JSON + fallback & built-in loop stops repeated side-effects', () => {
  const see = read('plugins/see/index.ts');
  assert.match(see, /else if \(r\.ok\) \{\s*const j = \(await r\.json\(\)\.catch/);
  assert.match(see, /const isRepeatedSideEffect = Boolean\(stepSig && stepSig === lastSideEffectSig && !explicitDone\);/);
});

test('hud redesign: minimal geometric diamond, hover controls, deep black caption, adjustable font, agent lifetime & long-horizon cloud guard', () => {
  const ov = read('scripts/live-hud-overlay.ps1');
  assert.match(ov, /<RotateTransform Angle="45"\/>/);
  assert.match(ov, /x:Name="GeoCore"/);
  assert.doesNotMatch(ov, /x:Name="EyeOutline"/);
  assert.doesNotMatch(ov, /x:Name="ControlCrosshair"/);
  assert.match(ov, /companion\s*=\s*\[System\.Windows\.Media\.Geometry\]::Parse\('M 14,6 L 22,14 L 14,22 L 6,14 Z'\)/);
  assert.match(ov, /\$isHovering = \(\$orbWin\.Visibility/);
  assert.match(ov, /function Position-MenuPopover/);
  assert.match(ov, /Background="#F704060A"/);
  assert.doesNotMatch(ov, /\$idleSec -lt 25\.0/);

  const bus = read('server/core/live-hud-bus.ts');
  assert.match(bus, /readonly captionFontSize: number;/);
  assert.match(bus, /readonly captionVisible: boolean;/);
  assert.match(bus, /if \(config\.captionVisible === false\)/);

  const router = read('server/core/hud-brain-router.ts');
  assert.match(router, /export function isLongHorizonOrGameTask\(/);
  assert.match(router, /if \(forceCloudForHardTask\) \{\s*[\s\S]{0,160}return \[\.\.\.onlineList\];/);

  const see = read('plugins/see/index.ts');
  assert.match(see, /\/api\/see\/hud\/tool-caption-style/);
  assert.match(see, /CAPTION_HIDE/);
  assert.match(see, /CAPTION_STYLE/);
  assert.match(see, /longHorizon: isLongHorizon,/);
});
