import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'TARS paths-'));
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, '中文 应用');
  for (const f of ['package.json', 'server/data/local/runtime-paths.ts', 'server/data/local/paths.ts',
    'server/config.ts', 'server/routes/gate.ts', 'server/core/action-gate-constants.ts']) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.copyFileSync(path.resolve(import.meta.dirname, '..', f), path.join(root, f));
  }
  return { tmp, root, load: f => import(pathToFileURL(path.join(root, f)).href) };
}

test('TARS-003 module root is independent of cwd and archive overrides', async t => {
  const { tmp, root, load } = fixture(t);
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env.TARS_ARCHIVE_ROOT = path.join(tmp, 'snapshots');
  process.env.TARS_LEGACY_ARCHIVE_DIR = path.join(tmp, 'old');
  fs.writeFileSync(path.join(root, 'launcher-config.json'), '{"ports":{"bridgeCtrl":3111}}');
  const p = await load('server/data/local/paths.ts');
  assert.equal(p.ROOT, root);
  assert.equal(p.BRIDGE_CONFIG, path.join(root, 'qq-bridge/config.json'));
  assert.equal(p.readPorts().bridgeCtrl, 3111);
  assert.equal(p.LEGACY_ARCHIVE_DIR, path.join(tmp, 'old'));
  assert.equal(p.NEW_ARCHIVE_DIR, path.join(tmp, 'snapshots/archives'));
});

test('TARS-003 actual server/config export routes gate writes to this copy only', async t => {
  const { root, load } = fixture(t);
  const file = path.join(root, 'qq-bridge/config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const cfg = JSON.parse(fs.readFileSync(new URL('../qq-bridge/config.example.json', import.meta.url)));
  fs.writeFileSync(file, JSON.stringify(cfg));
  const hooks = registerHooks({ resolve(spec, ctx, next) {
    const stub = {
      '../probe.ts': 'export const probeTcp=async()=>({up:false})',
      '../plugins/write-gate.ts': 'export const handleWrite=async(body,res,opts)=>opts.handler({body})',
    }[spec];
    if (stub && ctx.parentURL?.endsWith('/routes/gate.ts')) return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
    return next(spec, ctx);
  } });
  t.after(() => hooks.deregister());
  const { BRIDGE_CONFIG } = await load('server/config.ts');
  assert.equal(BRIDGE_CONFIG, file);
  const { handleGatePost } = await load('server/routes/gate.ts');
  let status;
  await handleGatePost({ allowSend: false }, { writeHead(code) { status = code; }, end() {} });
  assert.equal(status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).socialV2.actionGate, { ...cfg.socialV2.actionGate, allowSend: false });
});
