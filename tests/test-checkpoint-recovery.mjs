import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as handoffModule from '../qq-bridge/src/handoff.mjs';
import * as checkpointModule from '../qq-bridge/src/checkpoint.mjs';
import { source, section, loadBlock } from './source-fixture.mjs';

// Exercise the actual dependency wiring as well as the handoff core.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-'));
  const ROOT = path.join(dir, 'qq-bridge');
  const STATE_DIR = path.join(ROOT, 'state');
  fs.mkdirSync(STATE_DIR, { recursive: true });
  let role = 'standby';
  const leaseRuntime = { selfId: 'local', cfg: { platform: 'pc', mode: 'manual' }, local: {} };
  const build = loadBlock(section(source('bridge.js'), 'async function walkP1Files(', 'function p1Init('),
    'buildP1Runtime', {
      fs, path, ROOT, STATE_DIR, leaseRuntime, log() {}, fetch: assert.fail, leasePersist() {},
      isActiveRole: () => role === 'active',
      leaseSetLocal: value => { leaseRuntime.local = value; },
      leaseApplyRole: value => { role = value; }
    });
  const rt = build({ cfg: {}, handoffModule, checkpointModule, lanModule: { createLanWorkersCore: () => ({}) } });
  rt.checkpoint.stopIdleLoop();
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const save = () => rt.checkpoint.runCheckpoint({ force: true, reason: 'manual' });
  const recover = () => rt.handoff.recoverManualLease({ confirm: true });
  return { ...rt, save, recover, STATE_DIR, role: () => role };
}

test('TARS-045 bridge refuses recovery when only redacted bridge state exists', async t => {
  const f = fixture(t);
  for (const name of ['sessions.json', 'social-v2.json']) {
    fs.writeFileSync(path.join(f.STATE_DIR, name), '{"fixture":1}');
  }
  assert.ok((await f.save()).ok);
  const r = await f.recover();
  assert.equal(f.role(), 'standby');
  assert.equal(r.stage, 'restore');
  assert.equal(r.skipped.length, 2);
  assert.ok(r.skipped.every(i => i.why === 'redacted'));
});
test('TARS-045 restore callable must be wired and actually write before promotion', async t => {
  const f = fixture(t);
  const persona = path.join(f.vivianRoot, 'persona', 'soul.md');
  fs.mkdirSync(path.dirname(persona), { recursive: true });
  fs.writeFileSync(persona, 'snapshot');
  const creds = path.join(f.vivianRoot, 'VIVIAN.json');
  fs.writeFileSync(creds, '{"apiKey":"fixture"}');
  assert.ok((await f.save()).ok);
  fs.writeFileSync(persona, 'edited');
  fs.writeFileSync(creds, '{"apiKey":"local"}');
  const r = await f.recover();
  assert.equal(fs.readFileSync(persona, 'utf8'), 'snapshot');
  assert.ok(r.ok);
  assert.deepEqual(r.restored, ['vivian/persona/soul.md']);
  assert.equal(fs.readFileSync(creds, 'utf8'), '{"apiKey":"local"}');
  assert.equal(f.role(), 'active');
});
test('TARS-045 corrupt late file prevents publication and promotion', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.vivianRoot, 'persona'), { recursive: true });
  const src = name => path.join(f.vivianRoot, 'persona', name);
  fs.writeFileSync(src('a.md'), 'one');
  fs.writeFileSync(src('z.md'), 'two');
  const cp = await f.save();
  assert.ok(cp.ok);
  fs.writeFileSync(src('a.md'), 'current');
  fs.writeFileSync(path.join(f.checkpointsDir, cp.id, 'vivian', 'persona', 'z.md'), 'bad');
  const r = await f.recover();
  assert.equal(f.role(), 'standby');
  assert.equal(r.stage, 'restore');
  assert.equal(fs.readFileSync(src('a.md'), 'utf8'), 'current');
});
test('TARS-045 second publish failure restores prior content and leaves standby', async t => {
  const f = fixture(t);
  const dir = path.join(f.vivianRoot, 'persona');
  fs.mkdirSync(dir, { recursive: true });
  const a = path.join(dir, 'a.md');
  const z = path.join(dir, 'z.md');
  fs.writeFileSync(a, 'one');
  fs.writeFileSync(z, 'two');
  assert.ok((await f.save()).ok);
  fs.writeFileSync(a, 'current');
  fs.writeFileSync(z, 'other');
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', (src, dst) => dst === z ? Promise.reject(Error('busy')) : rename(src, dst));
  const r = await f.recover();
  assert.equal(r.stage, 'restore');
  assert.equal(f.role(), 'standby');
  assert.equal(fs.readFileSync(a, 'utf8'), 'current');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a.md', 'z.md']);
});

test('TARS-045 missing or empty recovery adapter cannot grant the role', async () => {
  for (const restoreCheckpoint of [undefined, () => ({ ok: true, restored: [] })]) {
    const core = handoffModule.createHandoffCore({
      getMode: () => 'manual', checkpoint: { listCheckpoints: () => [{ id: 'fixture' }] },
      restoreCheckpoint, setRole: assert.fail
    });
    assert.equal((await core.recoverManualLease({ confirm: true })).stage, 'restore');
  }
});
