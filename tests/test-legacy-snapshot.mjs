import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import * as archiveData from '../qq-bridge/src/archive-data.mjs';
import { source, section, loadBlock } from './source-fixture.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-snapshot-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const ROOT = path.join(root, 'bridge');
  const STATE_DIR = path.join(ROOT, 'state');
  const ARCHIVES_DIR = path.join(root, 'archives');
  const SOCIAL_V2_FILE = path.join(STATE_DIR, 'social-v2.json');
  const ROLES_DIR = path.join(ROOT, 'roles');
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const src = source('bridge.js');
  const fns = loadBlock([
    section(src, 'const ARCHIVE_LIST_RE =', '\n'),
    section(src, 'function socialV2LooksUsable(', '// ── 断片感知'),
  ].join('\n'), '{createArchiveSnapshot,restoreArchiveFromSnapshot,recoverSocialV2IfCorrupt,archiveTarGzStream,archiveZipStream}', {
    ROOT, STATE_DIR, ARCHIVES_DIR, ROLES_DIR, SOCIAL_V2_FILE,
    fs, path, crypto, zlib, PassThrough, Readable, archiveData, log() {}, process: { exit: assert.fail },
    atomicWriteJson: (p, obj) => fs.writeFileSync(p, JSON.stringify(obj)),
  });
  const config = path.join(ROOT, 'config.json');
  const tokenMap = path.join(STATE_DIR, 'agent-tokens.json');
  const write = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj));
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const conf = (val, label) => ({ snowluma: { wsUrl: 'ws://fixture', accessToken: val }, label, peers: [{ id: 'pc', token: val }] });
  const session = agentToken => ({ conversations: { 'group:2': { agentToken, seq: 7 } } });
  write(config, conf('old-marker', 'old'));
  write(tokenMap, { 'group:2': 'flat-marker' });
  write(SOCIAL_V2_FILE, session('nested-marker'));
  return { ...fns, write, read, config, tokenMap, conf, session, ARCHIVES_DIR, SOCIAL_V2_FILE };
}

test('TARS-043 redact nested state and flat tokens, restore current credentials only', async t => {
  const f = fixture(t);
  const snap = await f.createArchiveSnapshot();
  const dir = path.join(f.ARCHIVES_DIR, snap.name);
  for (const name of fs.readdirSync(dir)) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, name), 'utf8'), /-marker/);
  }
  f.write(f.config, f.conf('live-marker', 'new'));
  f.write(f.tokenMap, { 'group:2': 'current-session' });
  const restored = await f.restoreArchiveFromSnapshot(snap.name);
  assert.deepEqual(f.read(f.config), f.conf('live-marker', 'old'));
  assert.equal(f.read(f.SOCIAL_V2_FILE).conversations['group:2'].agentToken, undefined);
  assert.deepEqual(f.read(f.tokenMap), { 'group:2': 'current-session' });
  assert.doesNotMatch(fs.readFileSync(path.join(f.ARCHIVES_DIR, restored.snapshot, 'config.json'), 'utf8'), /live-marker/);
});

test('TARS-043 legacy exports redact old plain secrets and automatic recovery never revives them', async t => {
  const f = fixture(t);
  const dir = path.join(f.ARCHIVES_DIR, '20261002-000000');
  fs.mkdirSync(dir, { recursive: true });
  f.write(path.join(dir, 'config.json'), f.conf('old-marker', 'old'));
  f.write(path.join(dir, 'state-social-v2.json'), f.session('nested-marker'));
  f.write(path.join(dir, 'state-agent-tokens.json'), { 'group:2': 'flat-marker' });
  const tar = zlib.gunzipSync(await buffer(f.archiveTarGzStream(dir)));
  const zip = await buffer(f.archiveZipStream(dir));
  for (const bytes of [tar, zip]) {
    assert.doesNotMatch(bytes.toString(), /-marker/);
    assert.ok(bytes.includes('group:2'));
  }
  fs.writeFileSync(f.SOCIAL_V2_FILE, '{');
  assert.equal(f.recoverSocialV2IfCorrupt(), true);
  assert.deepEqual(f.read(f.SOCIAL_V2_FILE).conversations['group:2'], { seq: 7 });
});

test('TARS-043 missing local keys and incompatible endpoint identity stop before writes', async t => {
  const f = fixture(t);
  const snap = await f.createArchiveSnapshot();
  for (const current of [{ label: 'incomplete' }, { ...f.conf('actual', 'live'), snowluma: { wsUrl: 'ws://other', accessToken: 'actual' } }]) {
    f.write(f.config, current);
    await assert.rejects(() => f.restoreArchiveFromSnapshot(snap.name), /凭据|端点/);
    assert.deepEqual(f.read(f.config), current);
    assert.deepEqual(f.read(f.SOCIAL_V2_FILE), f.session('nested-marker'));
  }
});

test('TARS-043 invalid state is never published as a partial safety snapshot', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.SOCIAL_V2_FILE, '{');
  await assert.rejects(() => f.createArchiveSnapshot(), /JSON/);
  assert.deepEqual(fs.readdirSync(f.ARCHIVES_DIR), []);
});
