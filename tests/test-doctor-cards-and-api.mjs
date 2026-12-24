import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buildHandoff } from '../scripts/doctor.mjs';
import {
  createDoctorApiHandler,
  formatDoctorCardsReport,
  initMissingTemplate,
} from '../server/routes/doctor-api.ts';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mockJsonReq(method, body = {}, headers = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);
  req.method = method;
  req.headers = { 'content-type': 'application/json', ...headers };
  return req;
}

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

test('doctor: buildHandoff includes plugin_duplicates and strips details/paths/secrets', () => {
  const out = buildHandoff({
    ok: false,
    version: '0.4.4',
    runtime: 'unverified',
    checks: [
      { id: 'node_version', status: 'ok', detail: 'C:\\secret\\path sk-1234567890abcdef' },
      { id: 'plugin_duplicates', status: 'warn', detail: 'dup route /api/foo' },
      { id: 'unknown_secret', status: 'fail', detail: 'never leak' },
    ],
  }, { offline: true });

  assert.equal(out.schema, 'tars-handoff-v1');
  assert.equal(out.checks.node_version, 'ok');
  assert.equal(out.checks.plugin_duplicates, 'warn');
  assert.equal(Object.hasOwn(out.checks, 'unknown_secret'), false);
  const raw = JSON.stringify(out);
  assert.equal(raw.includes('secret'), false);
  assert.equal(raw.includes('sk-'), false);
});

test('doctor-api: GET /api/doctor/report enforces offline mode, groups cards, and redacts paths/keys', async () => {
  const dir = makeTempDir('tars-doc-api-');
  try {
    let seenOpts = null;
    const handler = createDoctorApiHandler({
      root: dir,
      runDoctorImpl: async (opts) => {
        seenOpts = opts;
        return {
          ok: false,
          version: '0.4.4',
          runtime: 'unverified',
          checks: [
            { id: 'node_version', required: true, status: 'ok', detail: 'Node v24', fix: '' },
            { id: 'plugin_duplicates', required: false, status: 'warn', detail: 'dup: x', fix: 'merge' },
            { id: 'console_files', required: true, status: 'fail', detail: 'missing J:\\private\\a.ts sk-123456789012345', fix: 'restore' },
            { id: 'safety_defaults', required: false, status: 'warn', detail: 'allowDesktop on', fix: 'check' },
            { id: 'persona', required: true, status: 'fail', detail: 'missing', fix: 'init' },
            { id: 'tool_ffmpeg', required: false, status: 'warn', detail: 'missing', fix: 'install' },
          ],
        };
      },
    });
    const res = mockRes();
    const handled = await handler(mockJsonReq('GET'), res, '/api/doctor/report');
    assert.equal(handled, true);
    assert.equal(res.status, 200);
    assert.equal(seenOpts.offline, true, 'doctor report API must stay strictly offline');
    const json = res.json();
    assert.equal(json.ok, true);
    assert.equal(json.doctorOk, false);
    assert.equal(json.summary.fail, 2);
    assert.equal(json.summary.warn, 3);
    assert.equal(json.summary.ok, 1);
    assert.equal(json.handoff.checks.plugin_duplicates, 'warn');
    const serialized = JSON.stringify(json);
    assert.equal(serialized.includes('J:\\private'), false);
    assert.equal(serialized.includes('sk-123456789012345'), false);

    // Runtime group must sort fail -> warn -> ok
    const rt = json.groups.find((g) => g.id === 'runtime');
    assert.deepEqual(rt.items.map((x) => x.status), ['fail', 'warn', 'ok']);
    const sec = json.groups.find((g) => g.id === 'bridge_security');
    assert.equal(sec.items[0].remediation.targetHash, '#gate');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor-api: POST /api/doctor/init-missing creates missing draft once and refuses overwrite (409)', async () => {
  const dir = makeTempDir('tars-doc-init-');
  try {
    fs.mkdirSync(path.join(dir, 'user-data', 'persona'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'user-data', 'persona', 'instructions.example.md'), '# example persona\n');
    const handler = createDoctorApiHandler({ root: dir });

    // Unknown template -> 400
    const bad = mockRes();
    await handler(mockJsonReq('POST', { template: 'arbitrary_file' }), bad, '/api/doctor/init-missing');
    assert.equal(bad.status, 400);

    // Origin mismatch -> 403
    const cross = mockRes();
    await handler(mockJsonReq('POST', { template: 'persona' }, { host: '127.0.0.1:3210', origin: 'https://evil.example' }), cross, '/api/doctor/init-missing');
    assert.equal(cross.status, 403);

    // First create -> 200
    const first = mockRes();
    await handler(mockJsonReq('POST', { template: 'persona' }), first, '/api/doctor/init-missing');
    assert.equal(first.status, 200);
    assert.equal(first.json().created, 'user-data/persona/instructions.md');

    // User customizes file; second call must NOT overwrite -> 409
    const target = path.join(dir, 'user-data', 'persona', 'instructions.md');
    fs.writeFileSync(target, '# my custom persona\n');
    const second = mockRes();
    await handler(mockJsonReq('POST', { template: 'persona' }), second, '/api/doctor/init-missing');
    assert.equal(second.status, 409);
    assert.equal(second.json().error, 'already_exists');
    assert.equal(fs.readFileSync(target, 'utf8'), '# my custom persona\n');

    // Direct helper check for missing example -> 404
    assert.equal(initMissingTemplate('bridge_config', dir).status, 404);
    assert.equal(formatDoctorCardsReport({ ok: true, checks: [] }, dir).summary.total, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor UI wiring: contract has doctor cards + manual brain selector; overview links to #help/doctor', () => {
  const contractUi = fs.readFileSync(new URL('../plugins/contract/ui.js', import.meta.url), 'utf8');
  const overviewUi = fs.readFileSync(new URL('../plugins/overview/ui.js', import.meta.url), 'utf8');
  assert.ok(contractUi.includes("{ id: 'doctor', title: '体检与修复' }"));
  assert.ok(contractUi.includes('/api/doctor/report'));
  assert.ok(contractUi.includes('/api/doctor/init-missing'));
  assert.ok(contractUi.includes('BRAIN_PROGRAMS'));
  assert.equal(contractUi.includes('qwen2.5:7b'), false, 'must not auto-fill a hardcoded model preset');
  assert.ok(overviewUi.includes('#help/doctor'));
  assert.ok(overviewUi.includes('/api/doctor/report'));
  assert.equal(contractUi.includes("ui.el('span', 'tool-btn is-active', rem.label || '初始化模板')"), false, 'init_template must not be highlighted as primary active button');
  assert.ok(contractUi.includes('确认仅在缺失时创建'), 'init_template must require explicit second-step confirmation');
});

test('doctor-api: existing vivian runtime persona downgrades missing edit template to warn + AI guidance', () => {
  const dir = makeTempDir('tars-doc-rtpersona-');
  try {
    fs.mkdirSync(path.join(dir, 'vivian', 'persona'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'vivian', 'persona', 'instructions.md'), '# active persona\n');
    const rep = formatDoctorCardsReport({
      ok: false,
      version: '0.4.5',
      checks: [
        { id: 'persona', required: true, status: 'fail', detail: '人设文件缺失或不可读', fix: '按人设指南初始化' },
        { id: 'persona_runtime', required: false, status: 'warn', detail: '存在 Vivian 人设，尚未验证生效版本', fix: '核对来源' },
      ],
    }, dir);
    const personaItem = rep.groups.flatMap((g) => g.items).find((x) => x.id === 'persona');
    assert.equal(personaItem.status, 'warn');
    assert.equal(personaItem.remediation.action, 'manual');
    assert.ok(personaItem.fix.includes('切勿') || personaItem.fix.includes('请勿'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
