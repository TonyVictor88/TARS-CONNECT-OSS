import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { section, loadBlock, source } from './source-fixture.mjs';

function locks(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '技能 写入-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const lock = path.join(root, 'skills', '.write.lock');
  let now = Date.now(), attempts = 0;
  const code = section(source('mcp-snowluma-safe.js'), 'async function withSkillWriteLock(', 'async function handleVivianSkillTool');
  const write = loadBlock(code, 'withSkillWriteLock', {
    fs: {
      ...fs, rmSync() { /* Simulate a silent Windows cleanup failure. */ },
      mkdirSync(dir, opts) {
        if (++attempts > 15) throw new Error('retry-limit-exceeded');
        return fs.mkdirSync(dir, opts);
      },
    },
    path, SKILL_WRITE_LOCK_DIR: lock, Date: { now: () => now },
    skillSleep: async ms => { now += ms; await new Promise(resolve => setImmediate(resolve)); },
  });
  return { lock, write };
}

test('MCP serializes writes and releases its own empty lock after success and failure', async t => {
  const { lock, write } = locks(t);
  const order = [];
  await Promise.all([
    write(async () => { order.push(1); await new Promise(resolve => setImmediate(resolve)); order.push(2); }),
    write(async () => { order.push(3); }),
  ]);
  assert.deepEqual(order, [1, 2, 3]);
  await assert.rejects(write(() => { throw new Error('write-failed'); }), /write-failed/);
  assert.equal(fs.existsSync(lock), false);
});

test('MCP reclaims empty stale locks, waits on fresh locks and preserves unexpected contents', async t => {
  const { lock, write } = locks(t);
  fs.mkdirSync(lock, { recursive: true });
  await assert.rejects(write(assert.fail, 40), /skill_write_lock_timeout/);
  const other = path.join(lock, 'keep');
  fs.writeFileSync(other, 'unrelated');
  fs.utimesSync(lock, 1, 1);
  await assert.rejects(write(assert.fail, 40), /skill_write_lock_timeout/);
  assert.equal(fs.readFileSync(other, 'utf8'), 'unrelated');
  fs.unlinkSync(other);
  fs.utimesSync(lock, 1, 1);
  assert.equal(await write(() => 'recovered', 40), 'recovered');
  assert.equal(fs.existsSync(lock), false);
});

test('MCP a late writer leaves a successor lock intact', async t => {
  const { lock, write } = locks(t);
  await write(async () => {
    fs.renameSync(lock, lock + '.old');
    fs.mkdirSync(lock);
  });
  assert.equal(fs.existsSync(lock), true);
});
