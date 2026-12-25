// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeEntityConfig,
  saveEntityConfigAtomic,
  loadEntityPack,
  listEntitySlots,
  setActiveSlotAtomic,
  buildEntityIdentityLine,
  isValidSlotId,
} from '../qq-bridge/src/entity-pack.mjs';

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tars-entity-test-'));
}

test('normalizes entity config strictly and strips invalid entries', () => {
  const cfg = normalizeEntityConfig({
    displayName: '  Nova\n ',
    nicknames: ['nova', 'NOVA', '小星', ''],
    mustReplyKeywords: ['Nova', '小星'],
    customDates: [
      { mmdd: '03-15', label: '纪念日' },
      { mmdd: '13-99', label: 'bad' },
      { mmdd: '03-15', label: '纪念日' },
    ],
    ownerLabel: '',
  });
  assert.equal(cfg.displayName, 'Nova');
  assert.deepEqual(cfg.nicknames, ['nova', '小星']);
  assert.deepEqual(cfg.customDates, [{ mmdd: '03-15', label: '纪念日' }]);
  assert.equal(cfg.ownerLabel, '主人');
});

test('saves, loads, switches slots, and lists assets safely', () => {
  const root = makeTempRepo();
  try {
    assert.equal(isValidSlotId('../evil'), false);
    assert.equal(isValidSlotId('alice_1'), true);

    saveEntityConfigAtomic(root, 'alice_1', {
      displayName: 'Alice',
      nicknames: ['阿梨'],
      mustReplyKeywords: ['Alice', '阿梨'],
      customDates: [{ mmdd: '08-08', label: '测试日' }],
      personaSummary: '安静但好奇。',
    });
    const pDir = path.join(root, 'user-data', 'saves', 'alice_1', 'L1-self');
    fs.mkdirSync(pDir, { recursive: true });
    fs.writeFileSync(path.join(pDir, 'persona.md'), '# Alice\n你好世界');
    const eDir = path.join(root, 'user-data', 'saves', 'alice_1', 'L2-episodic');
    fs.mkdirSync(eDir, { recursive: true });
    fs.writeFileSync(path.join(eDir, 'entries.json'), JSON.stringify([{ id: '1' }, { id: '2' }]));

    setActiveSlotAtomic(root, 'alice_1');
    const pack = loadEntityPack(root);
    assert.equal(pack.slotId, 'alice_1');
    assert.equal(pack.hasEntityFile, true);
    assert.equal(pack.config.displayName, 'Alice');
    assert.equal(pack.stats.hasPersona, true);
    assert.equal(pack.stats.episodicCount, 2);

    const slots = listEntitySlots(root);
    assert.equal(slots.length, 1);
    assert.equal(slots[0].isActive, true);
    assert.equal(slots[0].displayName, 'Alice');

    const line = buildEntityIdentityLine(pack.config);
    assert.match(line, /Alice/);
    assert.match(line, /阿梨/);
    assert.match(buildEntityIdentityLine({}), /以当前角色卡\/人设为准/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing entity slot degrades cleanly without throwing', () => {
  const root = makeTempRepo();
  try {
    const pack = loadEntityPack(root);
    assert.equal(pack.slotId, 'default');
    assert.equal(pack.hasEntityFile, false);
    assert.equal(pack.config.displayName, '');
    assert.equal(pack.stats.episodicCount, 0);
    assert.throws(() => saveEntityConfigAtomic(root, '../escape', { displayName: 'x' }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
