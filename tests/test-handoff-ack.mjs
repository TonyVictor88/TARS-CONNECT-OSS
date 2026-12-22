import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandoffCore } from '../qq-bridge/src/handoff.mjs';
import { source, section, loadBlock } from './source-fixture.mjs';

const request = { targetId: 'phone', targetUrl: 'http://fixture.invalid', confirm: true };
function pair(at, options = {}) {
  let a = 'active', b = 'standby', disk = null, calls = 0, generation = 6;
  const make = () => createHandoffCore({
    selfId: 'pc', getRole: () => a, getMode: () => 'manual', getGeneration: () => generation,
    setRole(role) { if (at === 'demote') throw Error('disk'); a = role; },
    checkpoint: { runCheckpoint: async () => ({ ok: true, id: 'sample' }) },
    collectBundle: () => [{ path: 'persona/soul.md', bytes: 'private-data' }],
    readHandoffRecord: () => disk,
    writeHandoffRecord(record) {
      if (at === 'record') throw Error('disk');
      disk = structuredClone(record);
    },
    async postToPeer(url, endpoint, data) {
      if (endpoint === '/api/sync/import') {
        if (at === 'import') throw Error('offline');
        if (at === 'changed') generation++;
        return { ok: true, digest: data.bundle.totalSha256 };
      }
      ++calls;
      b = 'active';
      if (at === 'lost') throw Error('lost acknowledgement');
      return { ok: true, role: b, holder: 'phone', ...(!options.legacy && {
        transactionId: at === 'wrong' ? 'stale' : data.transactionId
      }) };
    }
  });
  return { make, roles: () => [a, b], record: () => disk, count: () => calls };
}

test('TARS-046 lost acknowledgement remains ambiguous even after a restart', async () => {
  for (const mode of ['lost', 'wrong', 'demote']) {
    const p = pair(mode);
    const r = await p.make().executeManualHandoff(request);
    assert.deepEqual(p.roles(), ['active', 'active']); // known policy gap, not claiming single-writer
    assert.equal(r.ok, false);
    assert.equal(r.reconciliationRequired, true);
    assert.ok(r.transactionId);
    assert.equal(p.record().transactionId, r.transactionId);
    assert.equal(p.record().generation, 6);
    assert.equal((await p.make().getStatus()).lastHandoff.reconciliationRequired, true);
    assert.ok(!JSON.stringify(p.record()).includes('private-data'));
  }
});
test('TARS-046 failure before promotion or a changed generation cannot launch promotion', async () => {
  for (const mode of ['import', 'record', 'changed']) {
    const p = pair(mode);
    assert.equal((await p.make().executeManualHandoff(request)).ok, false);
    assert.deepEqual(p.roles(), ['active', 'standby']);
    assert.equal(p.count(), 0);
  }
});
test('TARS-046 concurrent switch requests serialize and accept old peers', async () => {
  for (const legacy of [true, false]) {
    const p = pair('normal', { legacy });
    const c = p.make();
    const [result, duplicate] = await Promise.all([c.executeManualHandoff(request), c.executeManualHandoff(request)]);
    assert.equal(result.ok, true);
    assert.equal(duplicate.ok, false);
    assert.equal(p.count(), 1);
    assert.deepEqual(p.roles(), ['standby', 'active']);
    assert.equal(p.record().reconciliationRequired, false);
  }
});
test('TARS-046 UI shows a pending transaction as unconfirmed', () => {
  const ui = source('../../plugins/handoff/ui.js');
  const fmt = loadBlock(section(ui, 'function pick(', 'function boolText('), 'fmtHandoff');
  const detail = fmt({ from: 'pc', to: 'phone', transactionId: 'case-1', reconciliationRequired: true });
  assert.match(detail, /待核对.*case-1/);
});

test('TARS-046 peer rejects a positive confirmation when role persistence fails', async () => {
  const src = source('bridge.js');
  const body = section(src, "if (req.method === 'POST' && url.pathname === '/api/lease/manual-promote')", '// 手动交接 / 连续态同步');
  const replies = [];
  await loadBlock('', '(async () => {' + body + '})()', {
    req: { method: 'POST' }, url: { pathname: '/api/lease/manual-promote' },
    readBody: async () => ({ confirm: true, holder: 'phone', from: 'pc', transactionId: 't-1' }),
    leaseRuntime: { cfg: { mode: 'manual' }, selfId: 'phone', local: {} },
    leaseSanitizeId: String, leasePersist: () => false, leaseSetLocal() {}, leaseApplyRole() {}, log() {},
    sendJson: (data, code) => replies.push({ data, code })
  });
  assert.equal(replies[0].data.ok, false);
  assert.equal(replies[0].data.reconciliationRequired, true);
});
