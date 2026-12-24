import test from 'node:test';
import assert from 'node:assert/strict';
import plugin, { compareVersions } from '../plugins/marketplace/index.ts';

test('compareVersions compares dotted semver strings cleanly', () => {
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('v1.0.0', '1.0.1'), -1);
  assert.equal(compareVersions('1.2.0', '1.10.0'), -1);
  assert.equal(compareVersions('2.0.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.2', '1.2.0'), 0);
});

test('marketplace index merges installed, uninstalled, and local_only plugins with stats', async () => {
  let handler = null;
  plugin.register({
    addRoute(method, path, fn) {
      if (method === 'GET' && path === '/api/marketplace/index') handler = fn;
    },
    json() {},
  });
  assert.ok(handler);

  let statusCode = 0;
  let payload = null;
  const ctxJson = (_res, status, body) => { statusCode = status; payload = body; };

  // Re-register with capturing json helper
  plugin.register({
    addRoute(method, path, fn) {
      if (method === 'GET' && path === '/api/marketplace/index') handler = fn;
    },
    json: ctxJson,
  });

  await handler({}, {}, new URLSearchParams('category=all&q='));
  assert.equal(statusCode, 200);
  assert.equal(payload.ok, true);
  assert.ok(Array.isArray(payload.items) && payload.items.length > 0);
  assert.ok(payload.stats && typeof payload.stats.total === 'number');
  assert.equal(payload.stats.total, payload.items.length);
  assert.equal(payload.stats.installed, payload.stats.enabled + payload.stats.disabled);
  assert.equal(payload.stats.total, payload.stats.installed + payload.stats.uninstalled);
  // Every item carries versionStatus & liveStatus
  for (const it of payload.items) {
    assert.ok(['up_to_date', 'update_available', 'ahead', 'uninstalled', 'local_only'].includes(it.versionStatus));
    assert.ok(typeof it.liveStatus === 'string' && it.liveStatus.length > 0);
  }
});
