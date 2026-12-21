// ── see-motion.js ──────────────────────────────────────────────────────────
// 2026-11-21 契约 C4：陪看期间的常驻轻量运动画面采样。
//
// 职责边界：
//   · 单个常驻 ffmpeg 管道（gdigrab desktop，2 fps，rawvideo gray，低分辨率）把最近 6–8 秒
//     的帧留在纯内存环形缓冲里；
//   · 在缓冲上纯内存计算 motionScore(0..1) / sceneCut(boolean) / motionTrend；
//   · pullFrames(n, spanSec) 给陪看 tick 取跨度 3–5 秒的 3–4 帧。
//
// 容错：常驻流一旦起不来或中途异常退出，sampler 置为 unavailable，调用方必须平滑回退到
// 既有的单次抓帧路径（captureFrames / captureScreenBatch），陪看不能因此中断。
// stop() 必须干净回收子进程（Windows 下 taskkill /T /F 兜底），不留孤儿 ffmpeg。
//
// 本文件不投递 QQ、不碰 DSH、不读写 state 目录；只对外暴露采样与统计结果。

import { spawn, execFileSync } from 'node:child_process';
// ── ffmpeg 与抓屏后端：与 see.js 共用同一份真源 ──────────────────────────────
// 2026-11-24（W46）：原来这里有一份私有 resolveFfmpeg，只认仓库自带 5.1。
//   WGC（`gfxcapture`）只有 winget 9.x 才有，两处各写一份「找 ffmpeg」必然分叉
//   （see.js 已经切到 9.x，采样器还拿 5.1 ⇒ 采样器永远用不了 WGC）—— 所以改成共用。
//   注意：这个 import 只拉常量与几个纯函数/探测函数，不会触发网络或抓屏。
import {
  resolveFfmpeg,
  normalizeCaptureMode,
  probeGfxcaptureSync,
  listMonitorsSync
} from './see.js';

// 固定低分辨率灰度帧：宽 320、高 180（16:9）。rawvideo gray 每帧 = W × H 字节。
// 分辨率取舍（2026-11-21 复核）：缓冲保持 320×180 灰度，单帧 57.6 KB，2 fps × 8 s ≈ 0.92 MB；
// 若提到 640×360，单帧 230.4 KB、缓冲 ≈ 3.68 MB（×4），每帧像素处理量同步 ×4，常驻 gdigrab
// 与内存搬运的 CPU 代价随之上升。低分辨率对「谁在做什么动作 / 场景大色块」够用，但小字、
// 人脸表情、细密纹理看不清 —— 字幕另走 OCR 通道（subtitle-ocr），不靠本采样帧补偿。
// 喂模型的 JPEG 由 framesAsJpeg 从同一缓冲编码，不做上采样伪清晰。
const FRAME_W = 320;
const FRAME_H = 180;
const FRAME_BYTES = FRAME_W * FRAME_H;
// 环形缓冲按时间保留最近 8 秒（2 fps ⇒ 约 16 帧）。
const BUFFER_MS = 8000;

// 运动判定阈值（0..1，相对平均像素差）。
const STILL_MAX = 0.04;
const ACTIVE_MIN = 0.18;
const SCENE_CUT = 0.30;

function frameMotion(a, b) {
  if (!a || !b) return 0;
  const n = Math.min(a.length, b.length);
  let sum = 0;
  const step = 4;
  for (let i = 0; i < n; i += step) sum += Math.abs(a[i] - b[i]);
  const samples = Math.max(1, Math.ceil(n / step));
  return Math.min(1, sum / samples / 255);
}

// 把 image2pipe 流出的拼接 JPEG 按 SOI(FF D8) / EOI(FF D9) 切成独立帧。
function splitJpegStream(buf) {
  const out = [];
  let i = 0;
  const soi = Buffer.from([0xff, 0xd8]);
  const eoi = Buffer.from([0xff, 0xd9]);
  while (i < buf.length - 1) {
    const s = buf.indexOf(soi, i);
    if (s < 0) break;
    const e = buf.indexOf(eoi, s + 2);
    if (e < 0) break;
    out.push(Buffer.from(buf.subarray(s, e + 2)));
    i = e + 2;
  }
  return out;
}

/**
 * 采样帧此刻是否够用：采样器 available、缓冲帧数 ≥3。
 * 🔴 frames 是内存数组，必须读 .length；直接拿数组跟数字比较会走 ToPrimitive → NaN → 恒 false。
 * 纯函数、不触碰实例内部状态，便于单测。
 */
export function samplerFramesReady(sampler) {
  return !!sampler && sampler.available === true && Array.isArray(sampler.frames) && sampler.frames.length >= 3;
}

export class MotionSampler {
  constructor(opts = {}) {
    this.ffmpegPath = resolveFfmpeg(opts.ffmpegPath);
    this.framerate = Number(opts.framerate) > 0 ? Number(opts.framerate) : 2;
    // 抓屏后端（W46）：'auto' = 有 WGC 就用、没有就 gdigrab；'wgc' = 只肯 WGC（排障）；
    //   'gdi' = 不碰 WGC。默认 auto：Chrome 全屏在 GDI 下是黑帧，静止判据会把「黑」当「没动」。
    this.captureMode = normalizeCaptureMode(opts.captureMode, 'auto');
    // 抓哪块屏（gfxcapture 的 monitor_idx，0 起）。null = 主显示器的 index（构造时/启动时解析）。
    const idx = Number(opts.monitorIdx);
    this.monitorIdx = Number.isInteger(idx) && idx >= 0 && idx <= 15 ? idx : null;
    // 环形缓冲：{ at, gray, score }
    this.frames = [];
    this.proc = null;
    this.running = false;
    this.available = false;
    this.exitError = '';
    this.backend = '';            // 当前管道真用的后端：'wgc' | 'gdigrab'
    this.fallbackFromWgc = false; // true = WGC 起不来/早退，已自动降级到 gdigrab
    this._buf = Buffer.alloc(0);
    this._lastTrend = 'still';
    this._lastSceneCut = false;
    this._onExit = null;
    this._stopped = false;
    this._allowWgcFallback = false; // 只有 auto 模式且是 WGC 管道时才允许自动降级
  }

  /** 选后端并拼 args。返回 { ok, backend?, args?, reason? }；纯决策，不 spawn。 */
  _plan() {
    if (this.captureMode !== 'gdi') {
      const caps = probeGfxcaptureSync(this.ffmpegPath);
      if (!caps || !caps.gfxcapture) {
        if (this.captureMode === 'wgc') {
          return { ok: false, reason: '当前 ffmpeg 没有 gfxcapture（需要 8.1+ 的 full build，或 SEE_FFMPEG_LEGACY 被打开）' };
        }
      } else {
        let idx = this.monitorIdx;
        if (idx === null) {
          const monitors = listMonitorsSync();
          if (monitors && monitors.length) {
            const primary = monitors.find((m) => m.primary) ?? monitors[0];
            idx = primary.index;
          }
        }
        if (idx === null) {
          if (this.captureMode === 'wgc') return { ok: false, reason: '拿不到显示器序号（listMonitorsSync 失败）' };
        } else {
          this.monitorIdx = idx;
          return {
            ok: true,
            backend: 'wgc',
            args: [
              '-hide_banner', '-loglevel', 'error',
              '-filter_complex',
              `gfxcapture=monitor_idx=${Number(idx)}:max_framerate=${this.framerate},hwdownload,format=bgra,scale=${FRAME_W}:${FRAME_H}:flags=area,format=gray`,
              '-f', 'rawvideo',
              '-pix_fmt', 'gray',
              'pipe:1'
            ]
          };
        }
      }
    }
    return {
      ok: true,
      backend: 'gdigrab',
      args: [
        '-hide_banner',
        '-f', 'gdigrab',
        '-framerate', String(this.framerate),
        '-i', 'desktop',
        '-vf', `scale=${FRAME_W}:${FRAME_H}`,
        '-f', 'rawvideo',
        '-pix_fmt', 'gray',
        'pipe:1'
      ]
    };
  }

  /** 启动常驻管道。返回 { ok, backend?, reason? }；失败不抛，交由调用方回退单次抓帧。 */
  start() {
    if (this.running) return { ok: true, already: true, backend: this.backend };
    this._stopped = false;
    const plan = this._plan();
    if (!plan.ok) {
      this.exitError = plan.reason || '没有可用后端';
      return { ok: false, reason: this.exitError };
    }
    // 只有 auto + WGC 才允许「起不来就悄悄退 gdigrab」；wgc 模式必须如实失败（排障口径）。
    this._allowWgcFallback = plan.backend === 'wgc' && this.captureMode === 'auto';
    const started = this._spawn(plan.args, plan.backend);
    if (!started.ok) return started;
    return { ok: true, backend: this.backend };
  }

  /** 真正起进程并挂事件。失败只回 {ok:false}，不抛。 */
  _spawn(args, backend) {
    try {
      this.proc = spawn(this.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      this.exitError = `spawn 失败：${error?.message ?? error}`;
      this._markUnavailable();
      return { ok: false, reason: this.exitError };
    }
    this.backend = backend;
    this.running = true;
    this.available = true;
    this._buf = Buffer.alloc(0);
    const child = this.proc;

    child.stdout.on('data', (chunk) => this._consume(chunk));
    child.stderr.on('data', () => {}); // ffmpeg 抓屏信息走 stderr，这里不消费
    child.on('error', (error) => {
      this.exitError = `管道错误：${error?.message ?? error}`;
      if (this.proc === child) this._handleExit();
    });
    child.on('exit', (code, signal) => {
      this.exitError = `ffmpeg 退出 code=${code} signal=${signal ?? ''}`;
      if (this.proc === child) this._handleExit();
    });
    return { ok: true };
  }

  /**
   * 管道退出：WGC 在「还没出一帧就退」时视为启动失败，auto 模式悄悄换 gdigrab 重起；
   * 其余情况按老口径置 unavailable（调用方回退单次抓帧）。
   * 🔴 降级本身不许抛错：陪看不能因为一次后端挑错就整轮停。
   */
  _handleExit() {
    if (this._stopped) return;
    if (this._allowWgcFallback && this.backend === 'wgc' && this.frames.length === 0) {
      this._allowWgcFallback = false;
      this.fallbackFromWgc = true;
      this.exitError = `${this.exitError}（WGC 未出帧，已降级 gdigrab）`;
      const plan = {
        args: [
          '-hide_banner',
          '-f', 'gdigrab',
          '-framerate', String(this.framerate),
          '-i', 'desktop',
          '-vf', `scale=${FRAME_W}:${FRAME_H}`,
          '-f', 'rawvideo',
          '-pix_fmt', 'gray',
          'pipe:1'
        ],
        backend: 'gdigrab'
      };
      const restarted = this._spawn(plan.args, plan.backend);
      if (restarted.ok) return;
    }
    this._markUnavailable();
  }

  _consume(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    // 按固定帧长切帧；不足一帧的部分留到下次。
    while (this._buf.length >= FRAME_BYTES) {
      const gray = this._buf.subarray(0, FRAME_BYTES);
      this._buf = this._buf.subarray(FRAME_BYTES);
      this._pushFrame(Buffer.from(gray));
    }
    this._prune();
  }

  _pushFrame(gray) {
    const now = Date.now();
    const prev = this.frames[this.frames.length - 1];
    const score = prev ? frameMotion(prev.gray, gray) : 0;
    this.frames.push({ at: now, gray, score });
    this._lastSceneCut = prev ? score >= SCENE_CUT : false;
    this._lastTrend = this._trend();
  }

  _prune() {
    const cutoff = Date.now() - BUFFER_MS;
    while (this.frames.length && this.frames[0].at < cutoff) this.frames.shift();
  }

  _trend() {
    const recent = this.frames.slice(-6).map((f) => f.score);
    if (!recent.length) return 'still';
    const avg = recent.reduce((s, v) => s + v, 0) / recent.length;
    if (avg < STILL_MAX) {
      // 上一段高动态刚停下（active / 已进入 settled）⇒ settled「高动态回落」；
      // 本来就一直静止才算 still。bridge 的冷却缩短靠 settled / sceneCut / rising 命中。
      return this._lastTrend === 'active' || this._lastTrend === 'settled' ? 'settled' : 'still';
    }
    if (avg >= ACTIVE_MIN) return 'active';
    // still/rising 之后仍在动但没到 active ⇒ rising；active 之后回落 ⇒ settled。
    if (this._lastTrend === 'active') return 'settled';
    return 'rising';
  }

  /** 最近一帧到上一帧的运动分（0..1）。 */
  motionScore() {
    const last = this.frames[this.frames.length - 1];
    return last ? last.score : 0;
  }

  /** 最近一帧是否判为场景切换。 */
  sceneCut() {
    return this._lastSceneCut;
  }

  /** 当前画面运动趋势。 */
  motionTrend() {
    return this._lastTrend;
  }

  /**
   * 从缓冲里取帧。默认 3 帧、跨度 4 秒；返回 [{ at, gray, score }]，取不到返回空数组。
   */
  pullFrames(n = 3, spanSec = 4) {
    if (!this.frames.length) return [];
    const want = Math.max(1, Math.min(4, Number(n) || 3));
    const span = Math.max(3, Math.min(5, Number(spanSec) || 4)) * 1000;
    const recent = this.frames.filter((f) => Date.now() - f.at <= span);
    const pool = recent.length ? recent : this.frames;
    if (want === 1) return [ { ...pool[pool.length - 1] } ];
    const out = [];
    for (let i = 0; i < want; i += 1) {
      const idx = Math.round((pool.length - 1) * (i / (want - 1)));
      out.push({ ...pool[Math.max(0, Math.min(pool.length - 1, idx))] });
    }
    return out;
  }

  /**
   * 把选中的 gray 帧一次性编码成 JPEG，供陪看 tick 送视觉层（seeOnce 的 frameBuffers）。
   * 🔴 不新起常驻管道：每次调用 spawn 一个短生命周期 ffmpeg，编码完即退出；失败返回 []，
   *    调用方据此回退既有高清单次抓帧路径。
   * 返回 [{ at, jpeg, score, trend, motionScore, sceneCut }]；取不到 / 编码失败返回 []。
   * 分辨率沿用缓冲的 320×180 灰度（见文件头注释的取舍说明），不做上采样伪清晰。
   */
  async framesAsJpeg(n = 3, spanSec = 4) {
    const picked = this.pullFrames(n, spanSec);
    if (!picked.length) return [];
    const raw = Buffer.concat(picked.map((f) => f.gray));
    const args = [
      '-hide_banner',
      '-f', 'rawvideo',
      '-pixel_format', 'gray',
      '-video_size', `${FRAME_W}x${FRAME_H}`,
      '-i', 'pipe:0',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-q:v', '5',
      'pipe:1'
    ];
    let proc;
    try {
      proc = spawn(this.ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      return [];
    }
    const chunks = [];
    proc.stdout.on('data', (c) => chunks.push(c));
    proc.stderr.on('data', () => {});
    proc.stdin.on('error', () => {});
    const code = await new Promise((resolve) => {
      proc.on('error', () => resolve(-1));
      proc.on('exit', (c) => resolve(Number.isInteger(c) ? c : -1));
      try { proc.stdin.end(raw); } catch { resolve(-1); }
    });
    if (code !== 0) return [];
    const jpegs = splitJpegStream(Buffer.concat(chunks));
    if (!jpegs.length) return [];
    const count = Math.min(jpegs.length, picked.length);
    const stat = this.stats();
    const result = [];
    for (let i = 0; i < count; i += 1) {
      result.push({
        at: picked[i].at,
        jpeg: jpegs[i],
        score: picked[i].score,
        trend: stat.motionTrend,
        motionScore: stat.motionScore,
        sceneCut: stat.sceneCut
      });
    }
    return result;
  }

  /** 采样与统计快照，供 bridge 决策。 */
  stats() {
    return {
      running: this.running,
      available: this.available,
      frames: this.frames.length,
      motionScore: this.motionScore(),
      sceneCut: this.sceneCut(),
      motionTrend: this.motionTrend(),
      lastAt: this.frames.length ? this.frames[this.frames.length - 1].at : 0,
      exitError: this.exitError || '',
      // W46：这一轮真用的后端、是否从 WGC 降级过来（排障先看这两个字段）。
      backend: this.backend || '',
      monitorIdx: this.monitorIdx,
      fallbackFromWgc: this.fallbackFromWgc === true
    };
  }

  _markUnavailable() {
    this.running = false;
    this.available = false;
    if (this._onExit) this._onExit(this.exitError);
  }

  /** 干净停止：先 kill，Windows 下 taskkill /T /F 兜底；清空缓冲，不留孤儿。 */
  stop() {
    this._stopped = true;
    this._allowWgcFallback = false;
    this.running = false;
    this.available = false;
    const proc = this.proc;
    this.proc = null;
    this.frames = [];
    this._buf = Buffer.alloc(0);
    // 趋势 / 场景切换标记一并重置：stop 后 stats() 不能残留上一轮的 active / sceneCut。
    this._lastTrend = 'still';
    this._lastSceneCut = false;
    if (!proc) return;
    try {
      proc.kill('SIGTERM');
    } catch {}
    // Windows：taskkill 按进程树强杀，兜底防止 ffmpeg 挂在后台读屏。
    if (process.platform === 'win32' && proc.pid) {
      try {
        execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {}
    }
  }
}

export default MotionSampler;
