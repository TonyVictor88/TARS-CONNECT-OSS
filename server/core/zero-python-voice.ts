// SPDX-License-Identifier: MIT
// Zero-Python local voice fallback (TTS + ASR).
// Works out-of-the-box on clean Windows / macOS hosts with zero Python/CUDA setup:
//   1. Prefers single-binary sherpa-onnx / whisper.cpp executables under tools/voice/ when present.
//   2. Falls back to built-in OS speech engines (Windows System.Speech / macOS /usr/bin/say)
//      passing text via base64/env args (zero shell-injection risk).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export interface ZeroPythonVoiceHealth {
  readonly platform: NodeJS.Platform;
  readonly sherpaTtsBin: string | null;
  readonly sherpaAsrBin: string | null;
  readonly whisperCliBin: string | null;
  readonly nativeTtsAvailable: boolean;
  readonly nativeAsrAvailable: boolean;
  readonly recommendedDir: string;
}

export interface SynthResult {
  readonly ok: boolean;
  readonly engine: 'sherpa-onnx' | 'win-sapi' | 'macos-say' | 'none';
  readonly wavBuffer?: Buffer;
  readonly contentType?: 'audio/wav';
  readonly error?: string;
}

export interface AsrResult {
  readonly ok: boolean;
  readonly engine: 'sherpa-onnx' | 'whisper-cli' | 'win-sapi' | 'none';
  readonly text?: string;
  readonly error?: string;
}

function probeBinary(candidates: readonly string[]): string | null {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

export function getZeroPythonVoiceHealth(opts: {
  voiceToolsDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
} = {}): ZeroPythonVoiceHealth {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const dir = opts.voiceToolsDir ? path.resolve(opts.voiceToolsDir) : path.resolve('tools', 'voice');
  const ext = platform === 'win32' ? '.exe' : '';

  const sherpaTtsBin = probeBinary([
    env.TARS_SHERPA_TTS_BIN ?? '',
    path.join(dir, `sherpa-onnx-offline-tts${ext}`),
  ]);
  const sherpaAsrBin = probeBinary([
    env.TARS_SHERPA_ASR_BIN ?? '',
    path.join(dir, `sherpa-onnx-offline${ext}`),
  ]);
  const whisperCliBin = probeBinary([
    env.TARS_WHISPER_CLI_BIN ?? '',
    path.join(dir, `whisper-cli${ext}`),
    path.join(dir, `main${ext}`),
  ]);

  return {
    platform,
    sherpaTtsBin,
    sherpaAsrBin,
    whisperCliBin,
    nativeTtsAvailable: Boolean(sherpaTtsBin) || platform === 'win32' || platform === 'darwin',
    nativeAsrAvailable: Boolean(sherpaAsrBin || whisperCliBin) || platform === 'win32',
    recommendedDir: dir,
  };
}

type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; windowsHide?: boolean; env?: NodeJS.ProcessEnv },
  cb: (err: Error | null, stdout: string, stderr: string) => void,
) => void;

export async function synthesizeZeroPythonTts(
  text: string,
  opts: {
    rate?: number;
    voice?: string;
    platform?: NodeJS.Platform;
    voiceToolsDir?: string;
    execFileImpl?: ExecFileFn;
  } = {},
): Promise<SynthResult> {
  const cleanText = String(text ?? '').trim().slice(0, 1200);
  if (!cleanText) return { ok: false, engine: 'none', error: 'empty_text' };

  const platform = opts.platform ?? process.platform;
  const execFn: ExecFileFn = opts.execFileImpl ?? (execFile as unknown as ExecFileFn);
  const health = getZeroPythonVoiceHealth({ platform, voiceToolsDir: opts.voiceToolsDir });
  const tmpWav = path.join(os.tmpdir(), `tars-zptts-${randomUUID()}.wav`);

  const runExec = (file: string, args: readonly string[], env?: NodeJS.ProcessEnv) => new Promise<{ ok: boolean; err?: string }>((resolve) => {
    execFn(file, args, { timeout: 20_000, windowsHide: true, ...(env ? { env } : {}) }, (err) => {
      resolve(err ? { ok: false, err: err.message } : { ok: true });
    });
  });

  try {
    // 1. Optional single-binary sherpa-onnx-offline-tts (0 Python)
    if (health.sherpaTtsBin && process.env.TARS_SHERPA_TTS_MODEL && process.env.TARS_SHERPA_TTS_TOKENS) {
      const r = await runExec(health.sherpaTtsBin, [
        `--vits-model=${process.env.TARS_SHERPA_TTS_MODEL}`,
        `--vits-tokens=${process.env.TARS_SHERPA_TTS_TOKENS}`,
        `--output-filename=${tmpWav}`,
        cleanText,
      ]);
      if (r.ok && fs.existsSync(tmpWav)) {
        return { ok: true, engine: 'sherpa-onnx', wavBuffer: fs.readFileSync(tmpWav), contentType: 'audio/wav' };
      }
    }

    // 2. Windows built-in System.Speech (passes text via env var — zero injection!)
    if (platform === 'win32') {
      const rate = Math.max(-5, Math.min(5, Math.round(Number(opts.rate ?? 0))));
      const ps = [
        'Add-Type -AssemblyName System.Speech;',
        '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
        `$s.Rate = ${rate};`,
        '$s.SetOutputToWaveFile($env:TARS_TTS_OUT);',
        '$s.Speak($env:TARS_TTS_TEXT);',
        '$s.Dispose();',
      ].join(' ');
      const r = await runExec(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', ps],
        { ...process.env, TARS_TTS_TEXT: cleanText, TARS_TTS_OUT: tmpWav },
      );
      if (r.ok && fs.existsSync(tmpWav)) {
        return { ok: true, engine: 'win-sapi', wavBuffer: fs.readFileSync(tmpWav), contentType: 'audio/wav' };
      }
      return { ok: false, engine: 'win-sapi', error: r.err || 'win_sapi_failed' };
    }

    // 3. macOS built-in /usr/bin/say (0 Python)
    if (platform === 'darwin') {
      const args = ['-o', tmpWav, '--data-format=LEI16@22050'];
      if (opts.voice && /^[A-Za-z0-9 _-]+$/.test(opts.voice)) args.push('-v', opts.voice);
      args.push(cleanText);
      const r = await runExec('/usr/bin/say', args);
      if (r.ok && fs.existsSync(tmpWav)) {
        return { ok: true, engine: 'macos-say', wavBuffer: fs.readFileSync(tmpWav), contentType: 'audio/wav' };
      }
      return { ok: false, engine: 'macos-say', error: r.err || 'macos_say_failed' };
    }

    return { ok: false, engine: 'none', error: 'no_zero_python_tts_backend' };
  } finally {
    try {
      if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav);
    } catch (err) {
      void err;
    }
  }
}

export async function transcribeZeroPythonAsr(
  wavPath: string,
  opts: {
    platform?: NodeJS.Platform;
    voiceToolsDir?: string;
    execFileImpl?: ExecFileFn;
  } = {},
): Promise<AsrResult> {
  const absWav = path.resolve(String(wavPath ?? ''));
  if (!fs.existsSync(absWav)) return { ok: false, engine: 'none', error: 'wav_not_found' };

  const platform = opts.platform ?? process.platform;
  const execFn: ExecFileFn = opts.execFileImpl ?? (execFile as unknown as ExecFileFn);
  const health = getZeroPythonVoiceHealth({ platform, voiceToolsDir: opts.voiceToolsDir });

  const runExec = (file: string, args: readonly string[], env?: NodeJS.ProcessEnv) => new Promise<{ ok: boolean; stdout: string; err?: string }>((resolve) => {
    execFn(file, args, { timeout: 30_000, windowsHide: true, ...(env ? { env } : {}) }, (err, stdout) => {
      resolve(err ? { ok: false, stdout: '', err: err.message } : { ok: true, stdout: String(stdout ?? '') });
    });
  });

  if (health.whisperCliBin && process.env.TARS_WHISPER_MODEL) {
    const r = await runExec(health.whisperCliBin, ['-m', process.env.TARS_WHISPER_MODEL, '-f', absWav, '-nt']);
    if (r.ok) return { ok: true, engine: 'whisper-cli', text: r.stdout.trim() };
  }

  if (platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Speech;',
      '$r = New-Object System.Speech.Recognition.SpeechRecognitionEngine;',
      '$r.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar));',
      '$r.SetInputToWaveFile($env:TARS_ASR_IN);',
      '$res = $r.Recognize();',
      'if ($res) { Write-Output $res.Text };',
      '$r.Dispose();',
    ].join(' ');
    const r = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { ...process.env, TARS_ASR_IN: absWav });
    if (r.ok) return { ok: true, engine: 'win-sapi', text: r.stdout.trim() };
    return { ok: false, engine: 'win-sapi', error: r.err || 'win_sapi_asr_failed' };
  }

  return { ok: false, engine: 'none', error: 'no_zero_python_asr_backend' };
}
