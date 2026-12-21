import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('meow-memory preStepInject recognizes dsh-superagent relay user messages', () => {
  const meowPath = path.join(ROOT, 'vivian', 'home', 'profiles', 'vivian', 'node_modules', 'meow-memory', 'lib', 'index.js');
  const src = fs.readFileSync(meowPath, 'utf8');
  assert.match(src, /source\?\.kind === "dsh-superagent" && m\?\.source\?\.form === "relay"/,
    'meow-memory must treat dsh-superagent relay messages as user inputs for auto-recall and reinjection');
  assert.match(src, /filter\(\(m\) => isUserInputMsg\(m\)\)/,
    'preStepInject must use isUserInputMsg instead of strict source.kind === "user"');
  assert.match(src, /isUserInputMsg\(evt\.data\)/,
    'priorUser count must use isUserInputMsg');
  assert.match(src, /find\(\(m\) => isUserInputMsg\(m\)\)/,
    'hit-chain lastUser lookup must use isUserInputMsg');
});

test('qq-bridge soft wake gate and :8080 probe guards remain intact', () => {
  const bridgePath = path.join(ROOT, 'qq-bridge', 'src', 'bridge.js');
  const src = fs.readFileSync(bridgePath, 'utf8');
  assert.match(src, /GATE_SOFT_REASONS\s*=\s*new Set\(\[[^\]]*'preSleepObservation'[^\]]*\]\)/,
    'preSleepObservation must go through GATE_SOFT_REASONS');
  assert.match(src, /typeof cfg !== 'undefined' \? cfg : null/,
    'probeLmcGatewayInfo must guard against top-level cfg ReferenceError');
});
