// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  loadPlugins,
  normalizePluginUpstream,
  normalizePluginUpdatePolicy,
} from '../server/plugins/loader.ts';
import marketplacePlugin from '../plugins/marketplace/index.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

test('normalizePluginUpstream validates https repos and rejects unsafe URLs without throwing', () => {
  const w1 = [];
  assert.equal(normalizePluginUpstream(undefined, w1), null);
  assert.equal(normalizePluginUpstream(null, w1), null);
  assert.equal(w1.length, 0);

  const w2 = [];
  const good = normalizePluginUpstream({
    name: '  WhaleLife  ',
    repo: 'https://github.com/iinukami/whalelife',
    license: 'AGPL-3.0-only',
    version: '0.5.0',
    author: 'iinukami',
    notice: 'Reference only',
  }, w2);
  assert.deepEqual(good, {
    name: 'WhaleLife',
    repo: 'https://github.com/iinukami/whalelife',
    license: 'AGPL-3.0-only',
    version: '0.5.0',
    author: 'iinukami',
    notice: 'Reference only',
  });
  assert.equal(w2.length, 0);

  for (const badRepo of [
    'http://example.com/repo',
    'javascript:alert(1)',
    'data:text/html,hi',
    'https://user:pass@github.com/a/b',
    'not-a-url',
  ]) {
    const warnings = [];
    const res = normalizePluginUpstream({ name: 'Demo', repo: badRepo }, warnings);
    assert.deepEqual(res, { name: 'Demo' }, `badRepo must be stripped: ${badRepo}`);
    assert.ok(warnings.length > 0, `warning expected for badRepo: ${badRepo}`);
  }

  const w3 = [];
  assert.equal(normalizePluginUpstream({ repo: 'https://github.com/a/b' }, w3), null);
  assert.ok(w3.length > 0);
  const w4 = [];
  assert.equal(normalizePluginUpstream('not-an-object', w4), null);
  assert.ok(w4.length > 0);
});

test('normalizePluginUpdatePolicy enforces enum and defaults safely to manual', () => {
  const w = [];
  assert.equal(normalizePluginUpdatePolicy(undefined, w), 'manual');
  assert.equal(normalizePluginUpdatePolicy(null, w), 'manual');
  assert.equal(normalizePluginUpdatePolicy('VERIFIED_ZIP', w), 'verified_zip');
  assert.equal(normalizePluginUpdatePolicy('external_managed', w), 'external_managed');
  assert.equal(normalizePluginUpdatePolicy('manual', w), 'manual');
  assert.equal(w.length, 0);

  const badW = [];
  assert.equal(normalizePluginUpdatePolicy('git_pull_auto', badW), 'manual');
  assert.ok(badW.length > 0);
});

test('loadPlugins loads verified upstream metadata and stays backward-compatible', () => {
  const res = loadPlugins();
  assert.equal(res.ok, true);
  assert.equal(res.summary.broken, 0, res.items.filter((p) => p.status === 'broken').map((p) => `${p.id}: ${p.error}`).join('; '));

  const byId = new Map(res.items.map((p) => [p.id, p]));
  assert.equal(byId.get('see')?.upstream?.repo, 'https://github.com/iinukami/whalelife');
  assert.equal(byId.get('see')?.updatePolicy, 'manual');
  assert.equal(byId.get('wd-tagger')?.upstream?.repo, 'https://huggingface.co/SmilingWolf/wd-swinv2-tagger-v3');
  assert.equal(byId.get('wd-tagger')?.updatePolicy, 'manual');
  assert.equal(byId.get('mood')?.upstream?.repo, 'https://github.com/Yuuyuko-uu/dsh-feiyu-mood');
  assert.equal(byId.get('mood')?.updatePolicy, 'manual');
  assert.equal(byId.get('snowluma')?.upstream?.name, '@snowluma/runtime');
  assert.equal(byId.get('snowluma')?.upstream?.repo, undefined);
  assert.equal(byId.get('snowluma')?.updatePolicy, 'external_managed');
  if (byId.has('tts')) {
    assert.equal(byId.get('tts')?.upstream?.repo, 'https://github.com/breezeblue-ai/breeze-tts');
    assert.equal(byId.get('tts')?.updatePolicy, 'external_managed');
  }
  // Backward compatibility: plugins without upstream default to null + manual
  assert.equal(byId.get('marketplace')?.upstream, null);
  assert.equal(byId.get('marketplace')?.updatePolicy, 'manual');
});

test('marketplace API returns upstream metadata and policy stats', async () => {
  let handler = null;
  let statusCode = 0;
  let payload = null;
  marketplacePlugin.register({
    addRoute(method, routePath, fn) {
      if (method === 'GET' && routePath === '/api/marketplace/index') handler = fn;
    },
    json(_res, status, body) {
      statusCode = status;
      payload = body;
    },
  });
  await handler({}, {}, new URLSearchParams('category=all&q='));
  assert.equal(statusCode, 200);
  assert.equal(payload.ok, true);
  assert.ok(payload.stats.upstreamBacked >= 4);
  assert.ok(payload.stats.updatePolicies && typeof payload.stats.updatePolicies.manual === 'number');
  const sum =
    payload.stats.updatePolicies.manual +
    payload.stats.updatePolicies.verified_zip +
    payload.stats.updatePolicies.external_managed;
  assert.equal(sum, payload.items.length);
  const seeItem = payload.items.find((x) => x.id === 'see');
  assert.equal(seeItem?.upstream?.license, 'AGPL-3.0-only');
  assert.equal(seeItem?.updatePolicy, 'manual');
});

test('overview and marketplace UIs reflect Entity-First Hub topology and safe upstream controls', () => {
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  const ovSrc = strip(fs.readFileSync(path.join(ROOT, 'plugins/overview/ui.js'), 'utf8'));
  assert.match(ovSrc, /id:\s*'entity-hub'/);
  assert.match(ovSrc, /server\/core\/entity-bridge\.ts/);
  assert.match(ovSrc, /QQ 桥 Adapter/);
  assert.match(ovSrc, /summarizeUpstreamPlugins/);
  assert.match(ovSrc, /formatUpstreamSummary/);
  assert.doesNotMatch(ovSrc, /innerHTML|git pull|pip install -U/);

  const mkSrc = strip(fs.readFileSync(path.join(ROOT, 'plugins/marketplace/ui.js'), 'utf8'));
  assert.match(mkSrc, /UPDATE_POLICY_LABELS/);
  assert.match(mkSrc, /safeHttpsUrl/);
  assert.match(mkSrc, /noopener noreferrer/);
  assert.match(mkSrc, /id:\s*'upstream'/);
  assert.doesNotMatch(mkSrc, /innerHTML|outerHTML|insertAdjacentHTML/);
});
