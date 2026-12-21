import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EMERGENCY_STOP_LATENCY_BUDGET_MS,
  normalizePerceptEvent,
  validateActionIntent,
} from './data/local/embodiment-bus.ts';
import { guardAnywhereActionIntent } from '../plugins/anywhere/index.ts';
import { guardSeeControlAction, normalizeSeePercept } from '../plugins/see/index.ts';

test('P3-1: normalizePerceptEvent sanitizes local paths in room_public scope', () => {
  const res = normalizePerceptEvent({
    id: 'p-1',
    ts: 1700000000000,
    sourceChannel: 'see-sash',
    modality: 'vision',
    privacyScope: 'room_public',
    salience: 1.5,
    summary: '看到 C:\\Users\\test\\secret.png 与 /Volumes/970PRO/file.txt',
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.event.salience, 1);
    assert.equal(res.event.summary.includes('C:\\Users'), false);
    assert.equal(res.event.summary.includes('/Volumes/'), false);
  }
});

test('P3-2: normalizePerceptEvent rejects invalid modality or scope', () => {
  const bad = normalizePerceptEvent({
    id: 'p-2',
    sourceChannel: 'mic',
    modality: 'telepathy',
    privacyScope: 'owner_private',
    summary: 'test',
  });
  assert.deepEqual(bad, { ok: false, error: 'invalid_modality' });
});

test('P3-3: validateActionIntent blocks motion when safetyPaused, but always allows stop', () => {
  assert.equal(EMERGENCY_STOP_LATENCY_BUDGET_MS, 150);
  const blocked = validateActionIntent(
    { adapter: 'desktop-game', action: 'set_goal', goal: 'move forward' },
    { safetyPaused: true },
  );
  assert.deepEqual(blocked, { ok: false, error: 'blocked_by_safety_pause' });

  const estop = validateActionIntent(
    { adapter: 'physical-robot', action: 'stop' },
    { safetyPaused: true },
  );
  assert.equal(estop.ok, true);
  if (estop.ok) {
    assert.equal(estop.intent.emergencyStop, true);
  }
});

test('P3-4: plugins/anywhere and plugins/see runtime guards enforce safetyPaused and pass emergency stop', () => {
  const blockedAny = guardAnywhereActionIntent('freedom-mode', { mode: 'full_freedom' }, { safetyPaused: true });
  assert.deepEqual(blockedAny, { ok: false, error: 'blocked_by_safety_pause' });

  const estopAny = guardAnywhereActionIntent('cancel-run', {}, { safetyPaused: true });
  assert.equal(estopAny.ok, true);

  const blockedSee = guardSeeControlAction('start', {}, { safetyPaused: true });
  assert.deepEqual(blockedSee, { ok: false, error: 'blocked_by_safety_pause' });

  const estopSee = guardSeeControlAction('stop', {}, { safetyPaused: true });
  assert.equal(estopSee.ok, true);

  const percept = normalizeSeePercept('画面路径 C:\\Users\\secret\\a.png', { roomKey: 'group:123' });
  assert.equal(percept.ok, true);
  if (percept.ok) {
    assert.equal(percept.event.summary.includes('C:\\Users'), false);
  }
});
