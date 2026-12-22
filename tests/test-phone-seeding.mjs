import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProcedureLibrary, ensureSeedProcedures } from '../qq-bridge/src/phone-evolve/library.mjs';
import { QQ_SEED_IDS } from '../qq-bridge/src/phone-evolve/seed-procedures.mjs';
import { section, source, loadBlock } from './source-fixture.mjs';

const bridge = source('bridge.js');
const block = section(bridge, '// W45：预置过程库', '// 自重更新（2026-11-05）：**listen');
async function boot(lib, config = {}, ensure = ensureSeedProcedures) {
  const logs = [];
  await loadBlock('', '(async () => { ' + block + '\n})()', {
    getProcedureLibrary: () => lib, ensureSeedProcedures: ensure,
    cfg: { socialV2: { phone: config } }, log: msg => logs.push(msg),
  });
  return logs.join('\n');
}

test('TARS-049 seed a temporary library twice and protect edited and unreadable files', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-procedures-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const library = createProcedureLibrary({ dir });
  assert.match(await boot(library), /新建 6/);
  assert.equal((await library.list()).length, 6);
  const [first, second] = QQ_SEED_IDS;
  const edited = await library.loadProcedure(first);
  await library.saveProcedure({ ...edited, title: 'modified by user' });
  fs.writeFileSync(library.procedurePath(second), '{');
  assert.match(await boot(library), /新建 0.*跳过 6/);
  assert.equal((await library.loadProcedure(first)).title, 'modified by user');
  assert.equal(fs.readFileSync(library.procedurePath(second), 'utf8'), '{');
});

test('TARS-049 disabled, missing seeds and partial writes are not logged as success', async () => {
  let calls = 0;
  const fail = async () => { calls++; throw new Error('missing seeds'); };
  assert.match(await boot({}, { seedProcedures: false }, fail), /已关闭/);
  assert.equal(calls, 0);
  assert.match(await boot({}, {}, fail), /预置过程失败.*missing seeds/);
  assert.equal(calls, 1);
  const lib = { list: async () => [], saveProcedure: async () => ({ ok: false }) };
  assert.match(await boot(lib), /失败 6/);
  await assert.rejects(() => ensureSeedProcedures(lib, { log() {} }), /数组/);
});

test('TARS-049 optional seed module may be absent when the library is loaded', async () => {
  const { withImports } = await import('./isolated-modules.mjs');
  await withImports({ '/phone-evolve/seed-procedures.mjs': "throw new Error('missing seed fixture')" }, async () => {
    const library = await import('../qq-bridge/src/phone-evolve/library.mjs?no-seed');
    const lib = { list: async () => [], saveProcedure: assert.fail };
    assert.match(await boot(lib, {}, library.ensureSeedProcedures), /预置过程失败.*missing seed fixture/);
    assert.match(await boot(lib, { enabled: false }, library.ensureSeedProcedures), /已关闭/);
  });
});
