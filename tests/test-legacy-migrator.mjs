import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrateLegacyToSave } from '../scripts/migrate-legacy-to-save.mjs';
import { TarsSaveBus } from '../server/memory/tars-save.ts';

test('legacy migrator reads vivian-self & social-v2 read-only, deduplicates idempotently, and strips tokens', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-mig-test-'));
  const stateDir = path.join(tmp, 'state');
  const savesRoot = path.join(tmp, 'saves');
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    const selfFile = path.join(stateDir, 'vivian-self-memory.json');
    const selfRaw = JSON.stringify({
      version: 1,
      updatedAt: '2026-12-20T00:00:00Z',
      entries: [
        { id: 's1', category: 'pref', text: '主人偏好纯黑深色模式', pinned: true, tags: ['ui'] },
        { id: 's2', category: 'bad', text: '' },
      ],
    });
    fs.writeFileSync(selfFile, selfRaw, 'utf8');

    const socialFile = path.join(stateDir, 'social-v2.json');
    const socialRaw = JSON.stringify({
      conversations: {
        'private:123': { agentToken: 'SECRET_TOKEN_XYZ', recentMessages: [{ text: 'hi' }, { text: 'yo' }] },
      },
      workingMemory: {
        version: 1,
        events: [
          { id: 'w1', scope: 'group:888', text: '群里约好周五开黑' },
          { id: 'w2', scope: 'weird_scope', text: '归属不明的记录' },
        ],
      },
      crossRoom: { entries: [{ text: '跨房间摘要待人工确认' }] },
      groupPolicy: { sharedNotes: ['共享备注待审核'] },
    });
    fs.writeFileSync(socialFile, socialRaw, 'utf8');

    // Dry-run does not create slot
    const dry = migrateLegacyToSave({ stateDir, savesRoot, slotId: 'legacy-test', dryRun: true });
    assert.equal(dry.counts.imported, 2);
    assert.equal(dry.counts.quarantined, 4);
    assert.equal(dry.counts.secretsSkipped, 1);
    assert.equal(dry.details.recentMessagesSkipped, 2);
    assert.equal(fs.existsSync(path.join(savesRoot, 'legacy-test')), false);

    // Real run creates slot + snapshot
    const run1 = migrateLegacyToSave({ stateDir, savesRoot, slotId: 'legacy-test' });
    assert.equal(run1.counts.imported, 2);
    assert.equal(run1.counts.quarantined, 4);
    assert.ok(run1.snapshotId);

    // Source files completely untouched
    assert.equal(fs.readFileSync(selfFile, 'utf8'), selfRaw);
    assert.equal(fs.readFileSync(socialFile, 'utf8'), socialRaw);

    // No secret leaked anywhere in migrated slot
    const entriesText = fs.readFileSync(path.join(savesRoot, 'legacy-test', 'L2-episodic', 'entries.json'), 'utf8');
    assert.ok(!entriesText.includes('SECRET_TOKEN_XYZ'));

    // Second run is 100% idempotent (0 new imports)
    const run2 = migrateLegacyToSave({ stateDir, savesRoot, slotId: 'legacy-test' });
    assert.equal(run2.counts.imported, 0);
    assert.ok(run2.counts.duplicate >= 6);

    // Scope isolation preserved: group 888 cannot see owner_private s1
    const bus = new TarsSaveBus(savesRoot);
    const groupHits = bus.search('legacy-test', {
      query: '纯黑',
      caller: { channel: 'qq', roomType: 'group', groupId: '888' },
    });
    assert.equal(groupHits.length, 0);
    const ownerHits = bus.search('legacy-test', {
      query: '纯黑',
      caller: { channel: 'console', roomType: 'owner_console', isOwner: true },
    });
    assert.equal(ownerHits.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
