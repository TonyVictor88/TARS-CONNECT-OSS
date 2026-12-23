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
  // DDD-02: update() calls refreshSafety() unconditionally after gate block and guards stale responses via shared safetySeq
  assert.match(uiSrc, /await refreshSafety\(\);/);
  assert.doesNotMatch(uiSrc, /if \(st\.sig === sig\) return;/);
  assert.ok((uiSrc.match(/mySeq !== stObj\.safetySeq/g) || []).length >= 2, 'runDecision must discard stale responses via shared safetySeq');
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

test('R-02: write failure leaves memory & disk pending so subsequent retry actually persists', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-r02-'));
  const proposalsPath = path.join(tmp, 'proposals.json');
  const backupPath = path.join(tmp, 'proposals.saved.json');
  try {
    const sup = seedProposal(tmp, 'p-ebusy');
    // Move proposals.json aside and place a directory at its path so renameSync fails reliably.
    fs.renameSync(proposalsPath, backupPath);
    fs.mkdirSync(proposalsPath);

    assert.throws(() => sup.decideProposal('p-ebusy', 'approved'));

    // Restore proposals.json and retry the same decision in the SAME supervisor instance.
    fs.rmSync(proposalsPath, { recursive: true, force: true });
    fs.renameSync(backupPath, proposalsPath);

    // Must NOT falsely return idempotent: true from polluted memory!
    const retry = sup.decideProposal('p-ebusy', 'approved');
    assert.equal(retry.ok, true);
    assert.equal(retry.idempotent, undefined);

    // Restart reads persisted approved state from disk.
    const restarted = createSafetySupervisor({ runtimeDir: tmp });
    const prop = restarted.getProposals().find((p) => p.id === 'p-ebusy');
    assert.equal(prop?.status, 'approved');
    assert.equal(prop?.resolution, 'approved');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R-03: postWithWriteGate preserves numeric httpStatus and business errorCode even when body.status is a string', async () => {
  const { postWithWriteGate } = await import('../plugins/_shared/write-client.js');
  const fakeCtx = {
    api: {
      post: async (url) => {
        if (url === '/api/tokens') return { ok: true, token: 'tok-test' };
        return {
          ok: false,
          httpStatus: 409,
          status: 'rejected',
          resolution: 'rejected',
          error: 'proposal_already_decided',
        };
      },
    },
  };
  const res = await postWithWriteGate(fakeCtx, {
    pluginId: 'gate',
    family: 'safety-supervisor',
    action: 'safety-proposal',
    url: '/api/safety-supervisor/proposal-decision',
    body: { proposalId: 'p-1', decision: 'approved' },
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
  assert.equal(res.errorCode, 'proposal_already_decided');
});
