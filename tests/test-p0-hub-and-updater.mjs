// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildEntityHubSnapshot } from '../server/core/entity-bridge.ts';
import { createHubStatusHandler } from '../server/routes/hub-status.ts';
import {
  createPluginUpdaterHandlers,
  parseOfficialPluginsManifest,
  planPluginUpdates,
  validateReleaseDownloadUrl,
  verifyPackageBytes,
} from '../server/plugins/package-updater.ts';
import { VectorMemoryStore } from '../server/memory/vector-store.ts';

function mockRes() {
  let status = 200;
  let body = '';
  return {
    writeHead(s) { status = s; },
    end(chunk) { body += chunk ? String(chunk) : ''; },
    get status() { return status; },
    json() { return JSON.parse(body); },
  };
}

test('buildEntityHubSnapshot clamps counts and computes activeAdapters', () => {
  const snap = buildEntityHubSnapshot({
    at: '2026-12-25T00:00:00.000Z',
    policyRev: 4,
    killSwitchActive: false,
    pendingDiscoveries: 2,
    activeGrants: 3,
    routingCounts: { zeroHop: 10, singleDomain: 5, superAgentPlan: 1, denied: -2 },
    adapters: [
      { id: 'console', label: 'Web', role: 'console', state: 'ok' },
      { id: 'bridge', label: 'QQ', role: 'adapter', state: 'ok' },
      { id: 'tts', label: 'TTS', role: 'actuator', state: 'down' },
    ],
  });
  assert.equal(snap.schema, 'tars-entity-hub-v1');
  assert.equal(snap.activeAdapters, 2);
  assert.equal(snap.routingCounts.zeroHop, 10);
  assert.equal(snap.routingCounts.denied, 0);
});

test('GET /api/hub/status returns DI snapshot and rejects POST with 405', async () => {
  const handler = createHubStatusHandler({
    getOverview: async () => ({
      services: [
        { id: 'snowluma', label: 'SnowLuma', state: 'ok', host: '127.0.0.1', port: 5099 },
        { id: 'bridge', label: 'QQ Bridge', state: 'ok', host: '127.0.0.1', port: 3100 },
        { id: 'tts', label: 'TTS', state: 'down', host: '127.0.0.1', port: 9881 },
      ],
    }),
    getPendingDiscoveryCount: async () => 3,
    getGrantSummary: async () => ({
      policyRev: 7,
      killSwitchActive: false,
      activeGrants: 2,
      routingCounts: { zeroHop: 12, singleDomain: 4, superAgentPlan: 1, denied: 2 },
    }),
  });

  const okRes = mockRes();
  assert.equal(await handler({ method: 'GET' }, okRes, '/api/hub/status'), true);
  assert.equal(okRes.status, 200);
  const data = okRes.json();
  assert.equal(data.ok, true);
  assert.equal(data.pendingDiscoveries, 3);
  assert.equal(data.activeGrants, 2);
  assert.equal(data.policyRev, 7);
  assert.equal(data.activeAdapters, 3); // console + snowluma + bridge

  const postRes = mockRes();
  assert.equal(await handler({ method: 'POST' }, postRes, '/api/hub/status'), true);
  assert.equal(postRes.status, 405);
});

test('package-updater validates URLs, SHA-256, size, and updatePolicy guardrails', () => {
  assert.ok(validateReleaseDownloadUrl('https://github.com/TonyVictor88/TARS-CONNECT-OSS/releases/download/v0.4.8/plugins-manifest.json'));
  assert.equal(validateReleaseDownloadUrl('http://github.com/a/b'), null);
  assert.equal(validateReleaseDownloadUrl('https://evil.example.com/a.zip'), null);
  assert.equal(validateReleaseDownloadUrl('https://user:pass@github.com/a.zip'), null);

  const bytes = Buffer.from('hello-plugin-zip', 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  assert.equal(verifyPackageBytes(bytes, { sizeBytes: bytes.length, sha256 }).ok, true);
  assert.equal(verifyPackageBytes(bytes, { sizeBytes: bytes.length + 1, sha256 }).error, 'size_mismatch');
  assert.equal(verifyPackageBytes(bytes, { sizeBytes: bytes.length, sha256: '0'.repeat(64) }).error, 'sha256_mismatch');

  const manifest = parseOfficialPluginsManifest({
    schema: 'tars-plugin-packages-v1',
    packages: [
      { id: 'chat', name: 'Chat', version: '1.2.0', file: 'chat-v1.2.0.zip', sizeBytes: bytes.length, sha256 },
      { id: 'contract', name: 'Contract', version: '2.0.0', file: 'contract-v2.0.0.zip', sizeBytes: bytes.length, sha256 },
      { id: 'tts', name: 'TTS', version: '0.9.0', file: 'tts-v0.9.0.zip', sizeBytes: bytes.length, sha256 },
      { id: 'see', name: 'See', version: '1.5.0', file: 'see-v1.5.0.zip', sizeBytes: bytes.length, sha256 },
      { id: 'bad', name: 'Bad', version: '1.0.0', file: '../escape.zip', sizeBytes: bytes.length, sha256 },
    ],
  });
  assert.equal(manifest.packages.length, 4);

  const plan = planPluginUpdates(manifest, [
    { id: 'chat', version: '1.0.0', protected: false, updatePolicy: 'verified_zip' },
    { id: 'contract', version: '1.1.0', protected: true, updatePolicy: 'verified_zip' },
    { id: 'tts', version: '0.2.0', protected: false, updatePolicy: 'external_managed' },
    { id: 'see', version: '1.1.0', protected: false, updatePolicy: 'manual' },
  ]);
  const byId = new Map(plan.map((x) => [x.id, x]));
  assert.equal(byId.get('chat')?.canApply, true);
  assert.equal(byId.get('chat')?.updateAvailable, true);
  assert.equal(byId.get('contract')?.blockedReason, 'protected_plugin');
  assert.equal(byId.get('tts')?.blockedReason, 'external_managed_runtime');
  assert.equal(byId.get('see')?.blockedReason, 'manual_policy_requires_review');
});

test('VectorMemoryStore.health exposes real watermark fields for unbounded and bounded stores', async () => {
  const embedStub = {
    embedOne: async () => null,
    getHealth: () => ({ mode: 'bm25_fallback', ready: true }),
  };

  const unbounded = new VectorMemoryStore(embedStub);
  const h1 = unbounded.health();
  assert.equal(h1.entries, 0);
  assert.equal(h1.maxEntries, null);
  assert.equal(h1.fillPercent, 0);
  assert.equal(h1.triggerPercent, 80);
  assert.equal(h1.shouldCompress, false);

  const bounded = new VectorMemoryStore(embedStub, { maxRecords: 5 });
  for (let i = 0; i < 4; i += 1) {
    await bounded.upsert({
      id: `m-${i}`,
      scope: 'public',
      content: `note ${i}`,
      caller: { channel: 'console', roomType: 'public' },
    });
  }
  const h2 = bounded.health();
  assert.equal(h2.entries, 4);
  assert.equal(h2.maxEntries, 5);
  assert.equal(h2.fillPercent, 80);
  assert.equal(h2.shouldCompress, true);
});

test('plugin updater falls back to direct release download URL when GitHub API returns 403', async () => {
  const bytes = Buffer.from('zip-bytes', 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const calls = [];
  const updater = createPluginUpdaterHandlers({
    loadInstalled: () => [{ id: 'chat', version: '1.0.0', protected: false, updatePolicy: 'verified_zip' }],
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).includes('api.github.com')) {
        return new Response('rate limited', { status: 403 });
      }
      return {
        ok: true,
        status: 200,
        url: 'https://github.com/TonyVictor88/TARS-CONNECT-OSS/releases/download/v0.4.8/plugins-manifest.json',
        json: async () => ({
          schema: 'tars-plugin-packages-v1',
          packages: [{ id: 'chat', name: 'Chat', version: '1.1.0', file: 'chat-v1.1.0.zip', sizeBytes: bytes.length, sha256 }],
        }),
      };
    },
  });

  const res = mockRes();
  await updater.handleCheck({ method: 'GET' }, res);
  assert.equal(res.status, 200);
  const data = res.json();
  assert.equal(data.ok, true);
  assert.equal(data.releaseTag, 'v0.4.8');
  assert.equal(data.updatesAvailableCount, 1);
  assert.ok(calls.some((u) => u.includes('/releases/latest/download/plugins-manifest.json')));
});
