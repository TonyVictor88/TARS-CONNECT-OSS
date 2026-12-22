import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { Readable } from 'node:stream';

// Tests only: replace dependencies by resolved URLs, never write runtime resources.
export async function withImports(stubs, run) {
  const temp = stubs === isolatedLoader && !globalThis.__fixturePluginsDir
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-fixture-')) : null;
  if (temp) globalThis.__fixturePluginsDir = temp;
  const hooks = registerHooks({ resolve(spec, ctx, next) {
    if (spec.startsWith('.') && ctx.parentURL?.startsWith('file:')) {
      const path = new URL(spec, ctx.parentURL).pathname;
      for (const [suffix, code] of Object.entries(stubs)) {
        if (path.endsWith(suffix)) return { url: 'data:text/javascript,' + encodeURIComponent(code), shortCircuit: true };
      }
    }
    return next(spec, ctx);
  } });
  try { return await run(); } finally {
    hooks.deregister();
    if (temp) {
      delete globalThis.__fixturePluginsDir;
      await fs.promises.rm(temp, { recursive: true, force: true });
    }
  }
}

export const isolatedLoader = {
  '/server/plugins/loader.ts': [
    'export const PLUGIN_ID_RE=/^[a-z0-9-]{1,32}$/;',
    'export const PLUGINS_DIR=globalThis.__fixturePluginsDir;',
    'export function loadPlugins(){return {items:globalThis.__fixtureRecords ?? []}}',
  ].join('\n'),
};

export async function postJson(handler, url, body, token = '') {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.url = url;
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json', 'x-tars-token': token, host: '127.0.0.1' };
  const res = {
    writeHead(status) { this.status = status; },
    end(s) { this.data = JSON.parse(s); this.writableEnded = true; },
  };
  await handler(req, res);
  return res;
}
