#!/usr/bin/env node
/**
 * W54-A read-only verifier.
 *
 * 1. Compare the two qq-agent-presets copies by relative path + SHA256:
 *      - qq-bridge/plugins/qq-agent-presets
 *      - vivian/plugins/qq-agent-presets
 * 2. If adb + a device is available, read-only print:
 *      - device model / Android release / SDK / SoC
 *      - DSH Go package version / install timestamps
 *      - listen state of ports 3080, 3100, 3120, 3210, 9881
 *
 * This script never writes to the device and never calls am start/push/pull.
 *
 * Usage:
 *   node scripts/android/verify-dshgo.mjs
 *   node scripts/android/verify-dshgo.mjs --no-adb
 *   node scripts/android/verify-dshgo.mjs --serial 192.168.3.81:34439
 *   node scripts/android/verify-dshgo.mjs --json
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const PAIRS = [
  ['qq-bridge/plugins/qq-agent-presets', 'vivian/plugins/qq-agent-presets'],
];
const DSH_GO_PACKAGE = 'io.github.ccch1mneyyy.dsh_app';
const PORTS = [3080, 3100, 3120, 3210, 9881];

function parseArgs(argv) {
  const opts = { adb: true, serial: process.env.ANDROID_SERIAL || '', json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-adb') opts.adb = false;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--serial') {
      const next = argv[++i];
      if (!next) throw new Error('--serial requires a value');
      opts.serial = next;
    } else if (arg.startsWith('--serial=')) {
      opts.serial = arg.slice('--serial='.length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return { ok: false, files: [], reason: 'missing directory' };
  const files = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(path.relative(dir, full).split(path.sep).join('/'));
      } else if (entry.isSymbolicLink()) {
        try {
          if (fs.statSync(full).isFile()) {
            files.push(path.relative(dir, full).split(path.sep).join('/'));
          }
        } catch {
          // Broken symlink: skip; it is not a comparable regular file.
        }
      }
    }
  }
  files.sort();
  return { ok: true, files, reason: '' };
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

function comparePair(leftDir, rightDir) {
  const left = listFiles(leftDir);
  const right = listFiles(rightDir);
  if (!left.ok || !right.ok) {
    return {
      ok: false,
      leftOnly: [],
      rightOnly: [],
      different: [],
      leftFiles: left.files,
      rightFiles: right.files,
      reason: `${left.ok ? '' : 'left ' + left.reason}${!left.ok && !right.ok ? '; ' : ''}${right.ok ? '' : 'right ' + right.reason}`,
    };
  }

  const leftSet = new Set(left.files);
  const rightSet = new Set(right.files);
  const all = [...new Set([...left.files, ...right.files])].sort();
  const leftOnly = [];
  const rightOnly = [];
  const different = [];

  for (const rel of all) {
    if (!leftSet.has(rel)) {
      rightOnly.push(rel);
      continue;
    }
    if (!rightSet.has(rel)) {
      leftOnly.push(rel);
      continue;
    }
    const leftHash = sha256File(path.join(leftDir, rel));
    const rightHash = sha256File(path.join(rightDir, rel));
    if (leftHash !== rightHash) {
      different.push({ path: rel, left: leftHash, right: rightHash });
    }
  }

  return {
    ok: leftOnly.length === 0 && rightOnly.length === 0 && different.length === 0,
    leftOnly,
    rightOnly,
    different,
    leftFiles: left.files,
    rightFiles: right.files,
    reason: '',
  };
}

function resolveAdb() {
  const fromEnv = process.env.ADB || process.env.ANDROID_ADB || '';
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const common = 'E:\\APPS\\platform-tools\\adb.exe';
  if (process.platform === 'win32' && fs.existsSync(common)) return common;
  return 'adb';
}

function runAdb(adb, args) {
  try {
    const result = spawnSync(adb, args, {
      encoding: 'utf8',
      timeout: 12_000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    return {
      ok: !result.error && result.status === 0,
      status: result.status,
      out: result.stdout || '',
      err: result.stderr || '',
      error: result.error ? String(result.error.message || result.error) : '',
    };
  } catch (error) {
    return { ok: false, status: null, out: '', err: '', error: String(error.message || error) };
  }
}

function parseDevices(text) {
  const devices = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('List of devices')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const [serial, state] = parts;
    if (state !== 'device' && state !== 'unauthorized' && state !== 'offline') continue;
    const model = (trimmed.match(/\bmodel:([^\s]+)/) || [])[1] || '';
    const product = (trimmed.match(/\bproduct:([^\s]+)/) || [])[1] || '';
    const device = (trimmed.match(/\bdevice:([^\s]+)/) || [])[1] || '';
    devices.push({ serial, state, model, product, device });
  }
  return devices;
}

function prop(text, name) {
  const key = name.replace(/\./g, '\\.');
  const bracket = new RegExp(`\\[${key}\\]:\\s*\\[([^\\]]*)\\]`).exec(text);
  if (bracket) return bracket[1].trim();
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => line.trim() === name);
  if (index >= 0 && lines[index + 1]) return lines[index + 1].trim();
  const match = new RegExp(`^${name}=(.*)$`, 'm').exec(text);
  return match ? match[1].trim() : '';
}

function packageValue(text, key) {
  const valuePattern = key === 'versionCode' ? '(\\d+)' : '([^\\r\\n]+)';
  const match = new RegExp(`\\b${key}=${valuePattern}`).exec(text);
  return match ? match[1].trim() : '';
}

function portState(text, port) {
  return new RegExp(`[:.]${port}\\b`).test(text);
}

function readDevice(read) {
  const { adb, serial } = read;
  const device = { ok: false, serial, model: '', android: '', sdk: '', soc: '', dshGo: {}, ports: {}, portRaw: '', error: '' };

  const props = runAdb(adb, [
    '-s',
    serial,
    'shell',
    'getprop',
  ]);
  if (props.ok) {
    device.model = prop(props.out, 'ro.product.model');
    device.android = prop(props.out, 'ro.build.version.release');
    device.sdk = prop(props.out, 'ro.build.version.sdk');
    device.soc = prop(props.out, 'ro.soc.model');
  } else {
    device.error = props.error || props.err.trim() || `getprop exited ${props.status}`;
  }

  const pkg = runAdb(adb, ['-s', serial, 'shell', 'dumpsys package ' + DSH_GO_PACKAGE]);
  if (pkg.ok && pkg.out.includes(DSH_GO_PACKAGE)) {
    device.dshGo = {
      package: DSH_GO_PACKAGE,
      versionName: packageValue(pkg.out, 'versionName'),
      versionCode: packageValue(pkg.out, 'versionCode'),
      firstInstallTime: packageValue(pkg.out, 'firstInstallTime'),
      lastUpdateTime: packageValue(pkg.out, 'lastUpdateTime'),
      found: true,
    };
  } else {
    device.dshGo = { package: DSH_GO_PACKAGE, found: false, error: pkg.error || pkg.err.trim() || `dumpsys exited ${pkg.status}` };
  }

  let ports = runAdb(adb, ['-s', serial, 'shell', 'netstat -ltn']);
  if (!ports.ok || !ports.out.includes(':')) {
    ports = runAdb(adb, ['-s', serial, 'shell', 'ss -ltn']);
  }
  if (ports.ok) {
    device.portRaw = ports.out.trim();
    for (const port of PORTS) {
      device.ports[String(port)] = portState(ports.out, port) ? 'listen' : 'down';
    }
  } else {
    for (const port of PORTS) device.ports[String(port)] = 'unknown';
    device.portError = ports.error || ports.err.trim() || `port probe exited ${ports.status}`;
  }

  device.ok = device.dshGo.found === true;
  return device;
}

function adbRead(opts) {
  if (!opts.adb) return { ok: true, skipped: true, reason: '--no-adb' };
  const adb = resolveAdb();
  const list = runAdb(adb, ['devices', '-l']);
  if (!list.ok) {
    return { ok: true, skipped: true, reason: list.error || list.err.trim() || `adb devices exited ${list.status}` };
  }
  const devices = parseDevices(list.out);
  const usable = devices.filter((item) => item.state === 'device');
  if (usable.length === 0) {
    const reason = devices.length
      ? `no usable device; found: ${devices.map((item) => `${item.serial}=${item.state}`).join(', ')}`
      : 'no device attached';
    return { ok: true, skipped: true, reason };
  }
  let target = usable[0];
  if (opts.serial) {
    const hit = devices.find((item) => item.serial === opts.serial);
    if (!hit || hit.state !== 'device') {
      return { ok: true, skipped: true, reason: `device ${opts.serial} not usable` };
    }
    target = hit;
  }
  return { ok: true, skipped: false, adb, device: readDevice({ adb, serial: target.serial }) };
}

function printPair(index, pair, result) {
  const [left, right] = pair;
  if (result.ok) {
    console.log(`[PASS] pair ${index + 1}: ${left} == ${right} (${result.leftFiles.length} files)`);
    return;
  }
  console.log(`[FAIL] pair ${index + 1}: ${left} != ${right}`);
  if (result.reason) console.log(`  reason: ${result.reason}`);
  for (const rel of result.leftOnly) console.log(`  missing in right: ${rel}`);
  for (const rel of result.rightOnly) console.log(`  extra in right: ${rel}`);
  for (const item of result.different) console.log(`  different: ${item.path}`);
}

function printDevice(device) {
  if (!device) {
    console.log('[SKIP] adb device probe skipped');
    return;
  }
  if (device.error) console.log(`[WARN] device: ${device.error}`);
  console.log(`[INFO] device: ${device.model || 'unknown'} / Android ${device.android || '?'} / SDK ${device.sdk || '?'} / SoC ${device.soc || '?'}`);
  if (device.dshGo.found) {
    console.log(`[INFO] DSH Go: ${device.dshGo.package} ${device.dshGo.versionName || '?'} (code ${device.dshGo.versionCode || '?'})`);
    console.log(`[INFO] install: first=${device.dshGo.firstInstallTime || '?'} update=${device.dshGo.lastUpdateTime || '?'}`);
  } else {
    console.log(`[FAIL] DSH Go package not found: ${device.dshGo.error || DSH_GO_PACKAGE}`);
  }
  console.log(`[INFO] ports: ${PORTS.map((port) => `${port}=${device.ports[String(port)] || 'unknown'}`).join(' ')}`);
  if (device.portError) console.log(`[WARN] port probe: ${device.portError}`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const local = PAIRS.map(([left, right]) => comparePair(path.join(ROOT, left), path.join(ROOT, right)));
  const localOk = local.every((item) => item.ok);
  const adb = adbRead(opts);

  if (!opts.json) {
    console.log(`root: ${ROOT}`);
    local.forEach((item, index) => printPair(index, PAIRS[index], item));
    if (adb.skipped) console.log(`[SKIP] adb: ${adb.reason}`);
    else printDevice(adb.device);
    console.log(localOk ? '[PASS] local plugin copies are identical' : '[FAIL] local plugin copies differ');
    if (!adb.skipped && adb.device && adb.device.dshGo.found === false) {
      console.log('[FAIL] DSH Go package is not present on the selected device');
    }
  } else {
    console.log(JSON.stringify({
      root: ROOT,
      local: { ok: localOk, pairs: local.map((item, index) => ({ paths: PAIRS[index], ...item })) },
      adb,
      ok: localOk && (adb.skipped || Boolean(adb.device && adb.device.ok)),
    }, null, 2));
  }

  const deviceOk = adb.skipped || Boolean(adb.device && adb.device.ok);
  process.exitCode = localOk && deviceOk ? 0 : 1;
}

try {
  main();
} catch (error) {
  console.error(`[FAIL] ${error.message || error}`);
  process.exitCode = 1;
}
