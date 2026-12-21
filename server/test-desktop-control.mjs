import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampCoords,
  validateKeyCombo,
  validateDesktopAction,
  buildWin32Script,
  createDesktopController,
} from '../qq-bridge/src/desktop-control.mjs';
import { gateCheck } from '../qq-bridge/src/action-gate.js';

test('DC-1: clampCoords clamps to screen bounds and rejects NaN', () => {
  assert.deepEqual(clampCoords(-50, 2000, 2560, 1440), { ok: true, x: 0, y: 1439, clamped: true });
  assert.deepEqual(clampCoords(100, 200, 2560, 1440), { ok: true, x: 100, y: 200, clamped: false });
  assert.equal(clampCoords('abc', 10).ok, false);
});

test('DC-2: validateKeyCombo parses safe combos and blocks dangerous hotkeys', () => {
  const okCombo = validateKeyCombo('Ctrl+Shift+S');
  assert.equal(okCombo.ok, true);
  assert.equal(okCombo.canonical, 'ctrl+s+shift');
  assert.deepEqual(okCombo.vks, [0x11, 0x10, 0x53]);

  assert.equal(validateKeyCombo('ctrl+alt+del').ok, false);
  assert.equal(validateKeyCombo('win+l').ok, false);
  assert.equal(validateKeyCombo('win+l', { allowDangerousHotkeys: true }).ok, true);
  assert.equal(validateKeyCombo('unknownkey').ok, false);
});

test('DC-3: validateDesktopAction enforces batch cap and forbids nesting', () => {
  const tooMany = Array.from({ length: 9 }, () => ({ action: 'wait', ms: 50 }));
  assert.equal(validateDesktopAction({ action: 'batch', steps: tooMany }).ok, false);

  const nested = [{ action: 'batch', steps: [{ action: 'wait', ms: 50 }] }];
  assert.equal(validateDesktopAction({ action: 'batch', steps: nested }).ok, false);

  const valid = validateDesktopAction({
    action: 'batch',
    steps: [
      { action: 'move', x: 100, y: 200 },
      { action: 'click', x: 100, y: 200 },
      { action: 'type', text: '你好世界', pressEnter: true },
    ],
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.spec.steps.length, 3);
});

test('DC-4: buildWin32Script safely base64-encodes arbitrary text without injection', () => {
  const evil = 'hello"; Remove-Item -Recurse C:\\; $(whoami) `ls`';
  const script = buildWin32Script([{ action: 'type', text: evil, pressEnter: false }]);
  assert.equal(script.includes('Remove-Item'), false);
  assert.equal(script.includes('FromBase64String'), true);
});

test('DC-5: createDesktopController deduplicates unchanged frames and surfaces Lumine2 note', async () => {
  const calls = [];
  const sameBuf = Buffer.from('same-frame-bytes');
  const diffBuf = Buffer.from('different-frame-bytes');
  let frameSeq = 0;

  const ctrl = createDesktopController({
    config: { minActionGapMs: 0, maxTrackerFrames: 12 },
    execWin32: async (steps) => {
      calls.push(steps);
      return { ok: true, screenWidth: 2560, screenHeight: 1440, results: steps.map((s) => ({ action: s.action, ok: true })) };
    },
    grabFrame: async () => {
      frameSeq += 1;
      const buf = frameSeq === 3 ? diffBuf : sameBuf;
      return { ok: true, buffer: buf, mime: 'image/jpeg', width: 1280, height: 720 };
    },
  });

  const st = await ctrl.execute({ action: 'status' });
  assert.equal(st.ok, true);
  assert.match(st.dedicatedModelNote, /Lumine 2/);

  const s1 = await ctrl.execute({ action: 'screenshot' });
  assert.equal(s1.ok, true);
  assert.equal(s1.frameDiff.changed, true);

  const c1 = await ctrl.execute({ action: 'click', x: 500, y: 500, verify: true });
  assert.equal(c1.ok, true);
  assert.equal(c1.frameDiff.reason, 'unchanged');
  assert.equal(c1.frame, undefined);
  assert.equal(c1.tracker.dedupedCount, 1);

  const c2 = await ctrl.execute({ action: 'click', x: 600, y: 600, verify: true });
  assert.equal(c2.ok, true);
  assert.equal(c2.frameDiff.changed, true);
  assert.ok(c2.frame?.base64);
});

test('DC-6: action-gate supports allowDesktop leg', () => {
  assert.equal(gateCheck('desktop', { enabled: true, allowDesktop: true }).allowed, true);
  const blocked = gateCheck('desktop', { enabled: true, allowDesktop: false });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.flag, 'allowDesktop');
});
