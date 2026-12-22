import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rotationFixture } from './social-state-fixture.mjs';

function setup(t, count) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-rotation-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return rotationFixture(dir, count);
}

for (const n of [1, 10]) test('one complete handoff and one token update for ' + n + ' member(s)', t => {
  const f = setup(t, n);
  const first = f.conversations.get(f.keys[0]);
  const old = first.agentToken;
  assert.equal(f.rotate().from, 'shared');
  assert.deepEqual(f.stats.errors, []);
  assert.deepEqual(f.stats.stopped, ['shared']);
  const { conversations } = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal(Object.keys(conversations).length, n);
  for (const k of f.keys) {
    const st = conversations[k];
    assert.equal(st.rotationPending.from, 'shared');
    assert.equal(st.rotationHandoff.from, 'shared');
    assert.equal(st.activeTopics.filter(x => x.text.startsWith('【会话轮转交接】')).length, 1);
    assert.equal(st.activeTopics[0].text, 'keep');
    assert.equal(st.rotateTurns, undefined);
    assert.deepEqual(st.unread, [{ seq: 37, text: 'unread' }]);
    assert.equal(st.lastReadThroughSeq, 36);
    assert.equal(st.recentMessages.length, 200);
  }
  assert.notEqual(first.agentToken, old);
  assert.equal(conversations[f.keys[0]].agentToken, first.agentToken);
  assert.equal(f.stats.writes, 2);
});

test('a busy file leaves all members and old session intact, no wait after last attempt', t => {
  const f = setup(t, 3);
  f.saveSocialV2State();
  const prior = fs.readFileSync(f.file);
  const memory = structuredClone(f.conversations);
  f.control.fail = true;
  assert.throws(f.rotate, /交接/);
  assert.deepEqual(f.conversations, memory);
  assert.deepEqual(Object.values(f.state.sessions), ['shared', 'shared', 'shared']);
  assert.deepEqual(f.stats.stopped, []);
  assert.equal(f.stats.errors.length, 1);
  assert.deepEqual(f.stats.waits, [40, 80, 120]);
  assert.deepEqual(fs.readFileSync(f.file), prior);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['social-v2.json']);
});

test('standby refuses the rotation and normal memory writes still commit immediately', t => {
  const f = setup(t, 2);
  f.control.active = false;
  assert.throws(f.rotate, /交接/);
  assert.equal(f.stats.writes, 0);
  assert.deepEqual(f.stats.stopped, []);
  f.control.active = true;
  f.appendMemoryV2(f.conversations.get(f.keys[0]), 'activeTopic', 'ordinary', { persist: false });
  assert.equal(f.stats.writes, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.file)).conversations[f.keys[0]].activeTopics.at(-1).text, 'ordinary');
});

test('a failed token write retries once and reports failure after retirement', t => {
  for (const permanent of [false, true]) {
    const f = setup(t, 2);
    f.control.busy = n => n === 2 || (permanent && n > 2);
    if (permanent) assert.throws(f.rotate, /已退役.*令牌/);
    else {
      f.rotate();
      const saved = JSON.parse(fs.readFileSync(f.file)).conversations[f.keys[0]];
      assert.equal(saved.agentToken, f.conversations.get(f.keys[0]).agentToken);
    }
    assert.equal(f.stats.writes, 3);
    assert.deepEqual(f.stats.stopped, ['shared']);
    assert.equal(f.stats.errors.length, permanent ? 2 : 1);
  }
});

test('rotation restores only alarms which were armed at retirement', t => {
  const f = setup(t, 3);
  const alarm = { id: 'later', version: 3, at: Date.now() + 60000 };
  for (const st of f.conversations.values()) st.selfWake = alarm;
  f.conversations.get(f.keys[1]).selfWakeTimer = {};
  f.rotate();
  assert.deepEqual(f.stats.alarms, [[f.keys[1], alarm]]);
});
