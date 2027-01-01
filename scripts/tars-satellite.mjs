#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Zero-dependency cross-platform Thin Satellite CLI agent (macOS / Windows / Linux).
// Runs with Node.js built-ins only; pairs once with home TARS host and forwards active
// window title heartbeats, optional on-demand screen snapshots, and interactive chat.
//
// Usage:
//   node scripts/tars-satellite.mjs --host http://192.168.1.10:3210 --pair 123456 --name "Office Mac"
//   node scripts/tars-satellite.mjs --host http://192.168.1.10:3210 --push-screen --speak

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFile } from 'node:child_process';

function parseArgs(argv) {
  const out = {
    host: 'http://127.0.0.1:3210',
    pair: '',
    name: os.hostname(),
    config: path.join(os.homedir(), '.tars-satellite.json'),
    noWindow: false,
    pushScreen: false,
    speak: false,
    asrWav: '',
    intervalMs: 20_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--host' && argv[i + 1]) out.host = argv[++i].replace(/\/+$/, '');
    else if (a === '--pair' && argv[i + 1]) out.pair = argv[++i].trim();
    else if (a === '--name' && argv[i + 1]) out.name = argv[++i].trim();
    else if (a === '--config' && argv[i + 1]) out.config = path.resolve(argv[++i]);
    else if (a === '--interval' && argv[i + 1]) out.intervalMs = Math.max(5000, Number(argv[++i]) || 20_000);
    else if (a === '--asr-wav' && argv[i + 1]) out.asrWav = path.resolve(argv[++i]);
    else if (a === '--no-window') out.noWindow = true;
    else if (a === '--push-screen') out.pushScreen = true;
    else if (a === '--speak') out.speak = true;
  }
  return out;
}

function loadConfig(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    void err;
    return null;
  }
}

function saveConfig(file, data) {
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

function readActiveWindow() {
  return new Promise((resolve) => {
    if (process.platform === 'darwin') {
      const script = 'tell application "System Events" to get name of first application process whose frontmost is true';
      execFile('osascript', ['-e', script], { timeout: 3000 }, (err, stdout) => {
        if (err) {
          resolve({ app: '', windowTitle: '' });
          return;
        }
        const app = String(stdout || '').trim();
        resolve({ app, windowTitle: app });
      });
      return;
    }
    if (process.platform === 'win32') {
      const ps = 'Add-Type -MemberDefinition "[DllImport(\\"user32.dll\\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\\"user32.dll\\")] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);" -Name W -Namespace T; $h=[T.W]::GetForegroundWindow(); $sb=New-Object System.Text.StringBuilder 256; [void][T.W]::GetWindowText($h,$sb,256); $sb.ToString()';
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 4000, windowsHide: true }, (err, stdout) => {
        if (err) {
          resolve({ app: '', windowTitle: '' });
          return;
        }
        const title = String(stdout || '').trim();
        resolve({ app: 'win32', windowTitle: title });
      });
      return;
    }
    resolve({ app: process.platform, windowTitle: '' });
  });
}

function captureScreenJpegBase64() {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin') {
      resolve(null);
      return;
    }
    const tmp = path.join(os.tmpdir(), `tars-sat-${process.pid}.jpg`);
    execFile('screencapture', ['-x', '-t', 'jpg', tmp], { timeout: 5000 }, (err) => {
      if (err || !fs.existsSync(tmp)) {
        resolve(null);
        return;
      }
      try {
        const b64 = fs.readFileSync(tmp).toString('base64');
        fs.unlinkSync(tmp);
        resolve(b64.length <= 1_100_000 ? b64 : null);
      } catch (readErr) {
        void readErr;
        resolve(null);
      }
    });
  });
}

function speakText(text) {
  if (!text) return;
  if (process.platform === 'darwin') {
    execFile('/usr/bin/say', [text], { timeout: 20_000 }, () => {});
  }
}

async function postClient(host, token, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${host}/api/satellite/client`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function transcribeWavFile(host, token, wavPath) {
  const full = path.resolve(wavPath);
  if (!fs.existsSync(full)) {
    return { ok: false, error: 'wav_not_found' };
  }
  const b64 = fs.readFileSync(full).toString('base64');
  const out = await postClient(host, token, {
    action: 'transcribe',
    audioBase64: b64,
    lang: 'zh-Hans',
    beam: 1,
  });
  return out.data || { ok: false, error: 'http_' + out.status };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let cfg = loadConfig(args.config) || {};
  let token = cfg.satToken || '';
  const host = args.host || cfg.host || 'http://127.0.0.1:3210';

  if (args.pair) {
    const out = await postClient(host, '', {
      action: 'exchange',
      code: args.pair,
      name: args.name,
      platform: process.platform,
    });
    if (!out.data?.ok || !out.data?.satToken) {
      console.error('[satellite] 配对失败:', out.data?.error || out.status);
      process.exit(1);
    }
    token = out.data.satToken;
    saveConfig(args.config, { host, satToken: token, name: args.name });
    console.log(`[satellite] 配对成功 (${out.data.satellite?.name})，凭据已写入 ${args.config}`);
  }

  if (!token) {
    console.error('[satellite] 尚未配对。请传入 --host <URL> --pair <6位配对码>');
    process.exit(1);
  }

  const sendBeat = async () => {
    const win = args.noWindow ? { app: '', windowTitle: '' } : await readActiveWindow();
    const hb = await postClient(host, token, { action: 'heartbeat', ...win }).catch(() => null);
    if (hb && hb.status === 401) {
      console.error('[satellite] 令牌已被吊销或失效，请重新配对。');
      process.exit(1);
    }
    if (args.pushScreen) {
      const b64 = await captureScreenJpegBase64();
      if (b64) {
        await postClient(host, token, { action: 'frame', base64: b64, mimeType: 'image/jpeg' }).catch(() => {});
      }
    }
  };

  if (args.asrWav) {
    const asr = await transcribeWavFile(host, token, args.asrWav);
    if (!asr?.ok) {
      console.error('[satellite] TinyASR 转写失败:', asr?.error || 'unknown');
      process.exit(1);
    }
    console.log(`[satellite:asr] (${asr.elapsedMs || 0}ms · ${asr.backend || 'tinyasr-wasm'}) ${asr.text}`);
    process.exit(0);
  }

  await sendBeat();
  const timer = setInterval(() => void sendBeat(), args.intervalMs);
  console.log(`[satellite] 已连接 ${host}，输入文字回车对话，或 /voice <wav路径> 调用 TinyASR 转写并发送（Ctrl+C 退出）。`);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('line', async (line) => {
    const raw = line.trim();
    if (!raw) return;
    let text = raw;
    if (raw.startsWith('/voice ')) {
      const wavPath = raw.slice(7).trim().replace(/^["']|["']$/g, '');
      const asr = await transcribeWavFile(host, token, wavPath).catch((err) => ({ ok: false, error: String(err) }));
      if (!asr?.ok || !asr.text) {
        console.log(`[satellite:asr] 失败: ${asr?.error || 'empty_text'}`);
        return;
      }
      console.log(`[satellite:asr] (${asr.elapsedMs || 0}ms) ${asr.text}`);
      text = asr.text;
    }
    const out = await postClient(host, token, { action: 'chat', text }).catch((err) => ({ status: 0, data: { reply: String(err) } }));
    const reply = out.data?.reply || '';
    console.log(`TARS> ${reply}`);
    if (args.speak && reply) speakText(reply);
  });
  process.on('SIGINT', () => {
    clearInterval(timer);
    rl.close();
    process.exit(0);
  });
}

void main();
