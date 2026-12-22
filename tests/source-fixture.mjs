import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

// Execute only the requested production block, never the bridge boot sequence.
// Keep all external I/O in injected doubles. Fail explicitly on marker drift.
export function source(file) {
  return readFileSync(new URL('../qq-bridge/src/' + file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

export function section(src, from, until) {
  const a = src.indexOf(from);
  assert.notEqual(a, -1, from);
  const b = src.indexOf(until, a + from.length);
  assert.notEqual(b, -1, until);
  return src.slice(a, b).replace(/^export /gm, '');
}

export function loadBlock(body, expression, env = {}) {
  return new Function(...Object.keys(env), '"use strict";\n' + body + '\nreturn (' + expression + ');')(...Object.values(env));
}
