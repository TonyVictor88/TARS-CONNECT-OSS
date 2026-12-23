import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSafetySupervisor } from '../server/data/local/safety-supervisor.ts';

function seedProposal(runtimeDir, id = 'p-conflict-1') {
  const proposalsPath = path.join(runtimeDir, 'proposals.json');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const existing = fs.existsSync(proposalsPath) ? JSON.parse(fs.readFileSync(proposalsPath, 'utf8')) : [];
  existing.push({
    id,
    createdAt: Date.now(),
    sessionKey: 'group:123456',
    kind: 'quarantine_memory',
    status: 'pending',
    store: 'vivian-self',
    entryId: 'mem-1',
    action: 'quarantine',
    originalText: 'test original',
    reason: 'synthetic_conflict_test',
  });
  fs.writeFileSync(proposalsPath, JSON.stringify(existing, null, 2));
  return createSafetySupervisor({ runtimeDir });
}

test('DDD-01: decideProposal rejects conflicting decisions (409), keeps idempotency, and persists resolution', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-ddd01-'));
  try {
    const supA = seedProposal(tmp, 'p-1');
    const supB = createSafetySupervisor({ runtimeDir: tmp });

    // Client B rejects first
    const r1 = supB.decideProposal('p-1', 'rejected');
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 'rejected');
    assert.equal(r1.resolution, 'rejected');

    // Same decision retry on stale Client A is idempotent
    const rRetry = supA.decideProposal('p-1', 'rejected');
    assert.equal(rRetry.ok, true);
    assert.equal(rRetry.idempotent, true);
    assert.equal(rRetry.status, 'rejected');

    // Conflicting decision (approved after rejected) returns conflict
    const rConflict = supA.decideProposal('p-1', 'approved');
    assert.equal(rConflict.ok, false);
    assert.equal(rConflict.conflict, true);
    assert.equal(rConflict.error, 'proposal_already_decided');
    assert.equal(rConflict.status, 'rejected');

    // Distinguishes rejected vs false_positive (different side effects!)
    const rFpConflict = supA.decideProposal('p-1', 'false_positive');
    assert.equal(rFpConflict.ok, false);
    assert.equal(rFpConflict.conflict, true);
    assert.equal(rFpConflict.resolution, 'rejected');

    // Restart reads persisted rejected state unchanged
    const restarted = createSafetySupervisor({ runtimeDir: tmp });
    const prop = restarted.getProposals().find((p) => p.id === 'p-1');
    assert.equal(prop?.status, 'rejected');
    assert.equal(prop?.resolution, 'rejected');

    // Reverse check: false_positive blocks later rejected and stays idempotent on retry
    const supC = seedProposal(tmp, 'p-2');
    assert.equal(supC.decideProposal('p-2', 'false_positive').ok, true);
    assert.equal(supC.decideProposal('p-2', 'false_positive').idempotent, true);
    assert.equal(supC.decideProposal('p-2', 'rejected').conflict, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('DDD-02/03/04: gate UI decouples supervisor polling, avoids .empty-state remount, and uses neutral missing-config copy', () => {
  const uiPath = path.resolve(import.meta.dirname, '..', 'plugins', 'gate', 'ui.js');
  const idxPath = path.resolve(import.meta.dirname, '..', 'plugins', 'gate', 'index.ts');
  const uiSrc = fs.readFileSync(uiPath, 'utf8');
  const idxSrc = fs.readFileSync(idxPath, 'utf8');

  // HTTP 409 wired in backend route
  assert.match(idxSrc, /resDec\.conflict[\s\S]{0,60}409/);
  // UI handles 409 conflict refresh
  assert.match(uiSrc, /res\.status === 409/);
  // DDD-02: update() calls refreshSafety() unconditionally after gate block
  assert.match(uiSrc, /await refreshSafety\(\);/);
  assert.doesNotMatch(uiSrc, /if \(st\.sig === sig\) return;/);
  // DDD-03: left offline block must not use ui.emptyState / .empty-state
  assert.doesNotMatch(uiSrc, /ui\.emptyState\(/);
  assert.match(uiSrc, /gate-offline-note/);
  // DDD-04: neutral copy for missing config
  assert.doesNotMatch(uiSrc, /未连接 QQ 桥（core 模式）/);
  assert.match(uiSrc, /未找到 QQ 桥配置（未连接）/);
  // W214/W38 hygiene checks
  assert.doesNotMatch(uiSrc, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(uiSrc, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(uiSrc, /rgba\(\s*\d/);
});
