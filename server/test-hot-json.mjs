import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createHotJsonReader as createServerHotJsonReader } from './data/local/paths.ts';
import { createHotJsonReader as createBridgeHotJsonReader } from '../qq-bridge/src/hot-json.js';
import { runTarsRestartCommand } from './cli-ops.ts';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-json-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testReaderContract(label, factory) {
  describe(`${label} createHotJsonReader`, () => {
    it('missing -> valid -> reload on change -> keep last-good on malformed/deleted', () => {
      withTempDir((dir) => {
        const file = path.join(dir, 'cfg.json');
        let calls = 0;
        const read = factory(
          file,
          (raw) => {
            calls += 1;
            const n = Number(raw?.limit);
            if (!Number.isFinite(n) || n <= 0) throw new Error('bad');
            return { limit: n };
          },
          { limit: 10 },
        );

        // Cold start missing file -> fallback
        assert.deepEqual(read(), { limit: 10 });
        assert.equal(calls, 0);

        // Valid write -> parses once
        fs.writeFileSync(file, JSON.stringify({ limit: 42 }), 'utf8');
        assert.deepEqual(read(), { limit: 42 });
        assert.equal(calls, 1);

        // Unchanged file -> cached hit (no extra normalize)
        assert.deepEqual(read(), { limit: 42 });
        assert.equal(calls, 1);

        // Malformed JSON -> keeps last-known-good (42)
        fs.writeFileSync(file, '{broken', 'utf8');
        assert.deepEqual(read(), { limit: 42 });
        assert.equal(calls, 1);

        // Deleted temporarily -> still keeps last-known-good (42)
        fs.rmSync(file);
        assert.deepEqual(read(), { limit: 42 });

        // Re-written with different size/value -> reloads
        fs.writeFileSync(file, JSON.stringify({ limit: 102400 }), 'utf8');
        assert.deepEqual(read(), { limit: 102400 });
        assert.equal(calls, 2);
      });
    });
  });
}

testReaderContract('server/paths.ts', createServerHotJsonReader);
testReaderContract('qq-bridge/hot-json.js', createBridgeHotJsonReader);

describe('cli-ops restart target token actions', () => {
  it('tars uses pluginId=system action=system and vivian uses action=vivian', async () => {
    const seen = [];
    const mockFetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/tokens')) {
        seen.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ ok: true, token: 'tok-test' }), { status: 200 });
      }
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
      return new Response(JSON.stringify({ services: [] }), { status: 200 });
    };
    const r = await runTarsRestartCommand('tars', { fetchImpl: mockFetch, pollIntervalMs: 10, readyTimeoutMs: 200 });
    assert.equal(r.ok, true);
    assert.deepEqual(seen[0], { pluginId: 'system', action: 'system' });

    const r2 = await runTarsRestartCommand('vivian', { fetchImpl: mockFetch, pollIntervalMs: 10, readyTimeoutMs: 200 });
    assert.equal(r2.ok, true);
    assert.deepEqual(seen[1], { pluginId: 'vivian', action: 'vivian' });
  });
});
