// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  parseGithubPluginSource,
  createPluginUpdaterHandlers,
} from './plugins/package-updater.ts';
import { tryIssueBoundToken } from './plugins/runtime.ts';

function mockPostReq(url, bodyObj, token) {
  const raw = Buffer.from(JSON.stringify(bodyObj), 'utf8');
  const req = Readable.from([raw]);
  req.method = 'POST';
  req.url = url;
  req.headers = {
    host: '127.0.0.1:3210',
    origin: 'http://127.0.0.1:3210',
    'content-type': 'application/json',
    'content-length': String(raw.length),
    ...(token ? { 'x-tars-token': token } : {}),
  };
  return req;
}

function mockRes() {
  let status = 200;
  let body = '';
  return {
    writeHead(code) { status = code; },
    end(chunk) { body += chunk ? String(chunk) : ''; },
    getStatus: () => status,
    getJson: () => JSON.parse(body || '{}'),
  };
}

test('parseGithubPluginSource accepts valid slugs, repo URLs, and GitHub Release ZIPs', () => {
  assert.deepEqual(parseGithubPluginSource('alice/tars-demo'), {
    kind: 'repo',
    repo: 'alice/tars-demo',
  });
  assert.deepEqual(parseGithubPluginSource('https://github.com/alice/tars-demo.git'), {
    kind: 'repo',
    repo: 'alice/tars-demo',
  });
  assert.deepEqual(parseGithubPluginSource('https://github.com/alice/tars-demo/releases/tag/v1.2.0'), {
    kind: 'repo',
    repo: 'alice/tars-demo',
    tag: 'v1.2.0',
  });
  assert.deepEqual(
    parseGithubPluginSource('https://github.com/alice/tars-demo/releases/download/v1.2.0/demo-1.2.0.zip'),
    {
      kind: 'zip_url',
      url: 'https://github.com/alice/tars-demo/releases/download/v1.2.0/demo-1.2.0.zip',
      repo: 'alice/tars-demo',
      assetName: 'demo-1.2.0.zip',
    },
  );
});

test('parseGithubPluginSource rejects non-GitHub hosts, http, credentials, and traversal', () => {
  assert.equal(parseGithubPluginSource('http://github.com/alice/demo'), null);
  assert.equal(parseGithubPluginSource('https://evil.example.com/demo.zip'), null);
  assert.equal(parseGithubPluginSource('https://user:pass@github.com/alice/demo'), null);
  assert.equal(parseGithubPluginSource('../etc/passwd'), null);
  assert.equal(parseGithubPluginSource('file:///C:/demo.zip'), null);
  assert.equal(parseGithubPluginSource(''), null);
});

test('handleInstallFromGithub verifies SHA-256 on direct Release ZIP and rejects mismatch', async () => {
  const fakeZip = Buffer.from('PK\x03\x04fake-community-plugin-zip', 'utf8');
  const goodSha = createHash('sha256').update(fakeZip).digest('hex');
  const badSha = '0'.repeat(64);
  let importedCount = 0;

  const handlers = createPluginUpdaterHandlers({
    fetchImpl: async (url) => {
      if (String(url).includes('demo-1.0.0.zip')) {
        return new Response(fakeZip, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
    importZip: async () => {
      importedCount += 1;
      return { ok: true, id: 'community-demo', registered: true, warnings: [] };
    },
  });

  // 1) Mismatched SHA-256 -> 422 and zero import calls
  const tok1 = tryIssueBoundToken('plugins', 'import').token;
  const resBad = mockRes();
  await handlers.handleInstallFromGithub(
    mockPostReq(
      '/api/plugins/install-github',
      {
        source: 'https://github.com/alice/tars-demo/releases/download/v1.0.0/demo-1.0.0.zip',
        sha256: badSha,
      },
      tok1,
    ),
    resBad,
    () => ({}),
  );
  assert.equal(resBad.getStatus(), 422);
  assert.equal(resBad.getJson().error, 'sha256_mismatch');
  assert.equal(importedCount, 0);

  // 2) Matching SHA-256 -> 200 and imported once
  const tok2 = tryIssueBoundToken('plugins', 'import').token;
  const resOk = mockRes();
  await handlers.handleInstallFromGithub(
    mockPostReq(
      '/api/plugins/install-github',
      {
        source: 'https://github.com/alice/tars-demo/releases/download/v1.0.0/demo-1.0.0.zip',
        sha256: goodSha,
      },
      tok2,
    ),
    resOk,
    () => ({}),
  );
  assert.equal(resOk.getStatus(), 200);
  const body = resOk.getJson();
  assert.equal(body.ok, true);
  assert.equal(body.id, 'community-demo');
  assert.equal(body.verifiedSha256, true);
  assert.equal(body.sha256, goodSha);
  assert.equal(importedCount, 1);
});

test('handleInstallFromGithub resolves owner/repo latest release ZIP asset', async () => {
  const fakeZip = Buffer.from('PK\x03\x04repo-release-zip', 'utf8');
  const handlers = createPluginUpdaterHandlers({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u === 'https://api.github.com/repos/bob/tars-weather/releases/latest') {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.3.0',
            assets: [
              {
                name: 'tars-weather-0.3.0.zip',
                browser_download_url: 'https://github.com/bob/tars-weather/releases/download/v0.3.0/tars-weather-0.3.0.zip',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u.endsWith('tars-weather-0.3.0.zip')) {
        return new Response(fakeZip, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
    importZip: async () => ({ ok: true, id: 'weather', registered: true, warnings: [] }),
  });

  const tok = tryIssueBoundToken('plugins', 'import').token;
  const res = mockRes();
  await handlers.handleInstallFromGithub(
    mockPostReq('/api/plugins/install-github', { source: 'bob/tars-weather' }, tok),
    res,
    () => ({}),
  );
  assert.equal(res.getStatus(), 200);
  const body = res.getJson();
  assert.equal(body.ok, true);
  assert.equal(body.id, 'weather');
  assert.equal(body.repo, 'bob/tars-weather');
  assert.equal(body.releaseTag, 'v0.3.0');
  assert.equal(body.assetName, 'tars-weather-0.3.0.zip');
});
