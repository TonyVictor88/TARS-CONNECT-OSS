import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compactSelfMemory, rollbackSelfMemorySnapshot, querySelfMemories } from '../qq-bridge/src/self-memory-store.mjs';
import { loadBlock, section, source } from './source-fixture.mjs';

const now = Date.parse('2026-12-20T12:00:00Z');
const old = '2026-01-01T12:00:00Z';
function fixture(t, entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-compact-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'memory.json');
  if (entries) fs.writeFileSync(storePath, JSON.stringify({ entries }));
  return { storePath, now };
}

test('TARS-038 dry-run, apply, preserve privacy and metadata, restore snapshot', t => {
  const entries = [
    { id: 'p', text: 'pinned', pinned: true, updatedAt: old },
    { id: 'r', text: 'recent', importance: 0.7, hitCount: 8, updatedAt: new Date(now).toISOString() },
    { id: 's', text: 'private fixture', private: true, importance: 0.7, updatedAt: old },
    { id: 'd', text: 'stale', importance: 0.1, hitCount: 0, updatedAt: old },
  ];
  const opts = fixture(t, entries);
  const before = fs.readFileSync(opts.storePath);
  const plan = compactSelfMemory(opts);
  assert.equal(plan.stats.archived, 1);
  assert.equal(plan.stats.dropped, 1);
  assert.deepEqual(fs.readFileSync(opts.storePath), before);
  const out = compactSelfMemory({ ...opts, apply: true });
  assert.deepEqual(out.stats, plan.stats);
  assert.ok(out.snapshot);
  const q = query => querySelfMemories(query, opts).items;
  assert.equal(q('pinned')[0].id, 'p');
  assert.equal(q('recent')[0].hitCount, 8);
  assert.equal(q('private')[0].private, true);
  assert.equal(querySelfMemories('private', { ...opts, excludeOwnerPrivate: true }).total, 0);
  assert.equal(q('stale').length, 0);
  rollbackSelfMemorySnapshot(out.snapshot, opts);
  assert.deepEqual(JSON.parse(fs.readFileSync(opts.storePath)).entries, entries);
});

test('TARS-038 avoid large simultaneous removals or mixing visibility in summaries', t => {
  const entries = Array.from({ length: 40 }, (_, i) => ({
    id: 'm' + i, text: (i % 2 ? 'public sample ' : 'owner sample ') + i + 'x'.repeat(70),
    updatedAt: old, scope: i % 2 ? 'public' : 'owner_private',
  }));
  const opts = fixture(t, entries);
  for (let n = 0; n < 2; n++) {
    const out = compactSelfMemory({ ...opts, apply: true });
    assert.ok(out.stats.archived > 0 && out.stats.archived <= 7);
    assert.ok(!(out.summaryEntry.text.includes('public') && out.summaryEntry.text.includes('owner')));
    assert.equal(querySelfMemories('owner', { ...opts, excludeOwnerPrivate: true }).total, 0);
  }
  const rows = JSON.parse(fs.readFileSync(opts.storePath)).entries;
  assert.equal(new Set(rows.map(x => x.id)).size, rows.length);
});

test('TARS-038 missing and empty stores remain unchanged, damaged input fails visibly', t => {
  const opts = fixture(t);
  assert.equal(compactSelfMemory({ ...opts, apply: true }).changed, false);
  assert.equal(fs.existsSync(opts.storePath), false);
  fs.writeFileSync(opts.storePath, '{"entries":[]}');
  assert.equal(compactSelfMemory({ ...opts, apply: true }).changed, false);
  fs.writeFileSync(opts.storePath, '{');
  assert.throws(() => compactSelfMemory({ ...opts, apply: true }), { code: 'STORE_CORRUPT' });
  assert.equal(fs.readFileSync(opts.storePath, 'utf8'), '{');
});

test('TARS-038 a failed compaction does not suppress the nightly health appendix', () => {
  const src = source('bridge.js');
  const body = section(src, 'let reflectText = nightReflectPromptWithHint', 'const payload = {');
  const result = loadBlock(body, 'reflectText', {
    NIGHT_REFLECT_PROMPT: 'base', nightReflectPromptWithHint: x => x, nowMs: now,
    formatMemoryHealthReviewAppendix: () => 'appended',
    runMemoryHealthCheck: () => ({}), compactSelfMemory: () => { throw Error('unavailable'); }, log() {},
  });
  assert.equal(result, 'base\n\nappended');
});

test('TARS-038 incomplete memory audit is marked in both API and nightly reports', () => {
  const src = source('bridge.js');
  const { audit, appendix } = loadBlock(section(src, 'function runMemoryHealthCheck(', 'function isForegroundChatQuietForHealthCheck('),
    '{audit:runMemoryHealthCheck,appendix:formatMemoryHealthReviewAppendix}', {
      cfg: {}, log() {}, slangEntries: [], writeMemoryHealthReport() {}, readLastMemoryHealthReport: () => null,
      auditAndCleanSelfMemory: () => { throw Error('STORE_CORRUPT'); },
      auditAndCleanLightweightMemories: () => ({
        stats: { autoCleanedCount: 0, repairedCount: 0, suspiciousCount: 0 }, autoCleaned: [], suspicious: [],
      }),
    });
  const report = audit();
  assert.equal(report.ok, false);
  assert.deepEqual(report.incomplete, ['selfMemory']);
  assert.match(appendix(report), /未完成体检/);
  assert.doesNotMatch(appendix(report), /当前未检出/);
});
