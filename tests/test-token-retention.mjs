import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { isolatedLoader, withImports, postJson } from './isolated-modules.mjs';

test('bound tokens are swept, limited, reusable only within a family and single-use', async t => {
  // Append a size-only probe in the isolated test loader. Never expose values over the API.
  const hooks = registerHooks({ load(url, ctx, next) {
    const r = next(url, ctx);
    if (!url.endsWith('/server/plugins/runtime.ts')) return r;
    return { ...r, source: String(r.source) + '\nexport const countInTest=()=>boundTokens.size;\n' };
  } });
  t.after(() => hooks.deregister());
  let now = 12345678;
  t.mock.method(Date, 'now', () => now);
  await withImports(isolatedLoader, async () => {
    const rt = await import('../server/plugins/runtime.ts');
    const { handleTokenIssue } = await import('../server/routes/tokens.ts');
    const { handleHandoffTokenIssue } = await import('../server/routes/handoff-ops.ts');
    for (let i = 0; i < 144; i++) {
      const a = rt.issueBoundToken('x', 'enable');
      assert.deepEqual(rt.issueBoundToken('x', 'stop'), a);
      assert.equal(a.expiresAt, now + 600000);
      now += 600001;
    }
    const live = rt.issueBoundToken('x', 'enabled');
    assert.equal(rt.countInTest(), 1);
    assert.equal(rt.verifyBoundToken(live.token, 'other', 'enabled'), false);
    assert.equal(rt.verifyBoundToken(live.token, 'x', 'reload'), false);
    assert.equal(rt.verifyBoundToken(live.token, 'x', 'enabled'), true);
    assert.equal(rt.verifyBoundToken(live.token, 'x', 'enabled'), false);
    const expired = rt.issueBoundToken('unused', 'enabled');
    now = expired.expiresAt + 1;
    for (let i = 0; i < 1024; i++) rt.issueBoundToken('case-' + i, 'enable');
    assert.equal(rt.countInTest(), 1024);
    const kept = rt.issueBoundToken('case-0', 'disable');
    assert.throws(() => rt.issueBoundToken('new', 'reload'), { code: 'token_capacity' });
    for (const [fn, pluginId] of [[handleTokenIssue, 'system'], [handleHandoffTokenIssue, 'handoff']]) {
      const res = await postJson(fn, '/api/tokens', { pluginId, action: pluginId });
      assert.equal(res.status, 429);
      assert.deepEqual(res.data, { ok: false, error: 'token_capacity' });
    }
    assert.equal(rt.verifyBoundToken(expired.token, 'unused', 'enabled'), false);
    assert.equal(rt.verifyBoundToken(kept.token, 'case-0', 'enabled'), true);
    const res = await postJson(handleTokenIssue, '/api/tokens', { pluginId: 'system', action: 'system' });
    assert.equal(res.status, 200);
    assert.equal(rt.verifyBoundToken(res.data.token, 'system', 'system'), true);
    assert.equal('token' in rt.lastTokenAudit('system'), false);
    now += 600001;
    rt.issueBoundToken('another', 'doctor');
    assert.equal(rt.countInTest(), 1);
  });
});
