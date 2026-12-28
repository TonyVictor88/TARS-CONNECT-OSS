#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""
Lightweight local CPU duplex-audio sidecar for TARS-CONNECT:
  - FunAudioLLM SenseVoiceSmall (int8 ONNX via sherpa-onnx, ~70ms/utterance, 0 GB GPU VRAM)
  - Silero VAD for real-time auto barge-in (cuts off AI TTS the moment you start speaking)
  - Windows WASAPI loopback capture (hears movie/game dialogue directly as live HUD captions)
  - Real-time input / output / loopback audio device enumeration & hot-switching

Exposes:
  GET  /health
  GET  /devices
  POST /control
  POST /v1/audio/transcriptions  (multipart WAV -> JSON { text, rawText, lang, emotion, elapsedMs })

Usage:
  python scripts/sensevoice-server.py \
      --model-dir /path/to/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17 \
      --vad-model /path/to/silero_vad.onnx \
      --tars-origin http://127.0.0.1:3210 \
      --port 6006
"""

from __future__ import annotations

import argparse
import atexit
import io
import os
import re
import sys
import threading
import time
from pathlib import Path
from typing import Any, Optional

import numpy as np
import requests
import soundfile as sf
import uvicorn
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse

try:
    import sherpa_onnx
except ImportError as exc:  # pragma: no cover
    raise SystemExit("Missing sherpa-onnx. Install with: pip install sherpa-onnx") from exc

try:
    import pyaudiowpatch as pyaudio  # type: ignore[import-not-found]
except ImportError:
    pyaudio = None  # Graceful fallback: HTTP /v1/audio/transcriptions still works without live capture

TARGET_SR = 16000
TAG_RE = re.compile(r"<\|([^|]+)\|>")


def _clean_sensevoice_text(raw: str) -> tuple[str, str, str]:
    """Strip <|zh|><|NEUTRAL|><|Speech|><|woitn|> metadata tokens."""
    tags = TAG_RE.findall(raw or "")
    lang = tags[0] if len(tags) > 0 else ""
    emotion = tags[1] if len(tags) > 1 else ""
    text = TAG_RE.sub("", raw or "").strip()
    return text, lang, emotion


_LP_KERNEL_CACHE: dict[int, np.ndarray] = {}


def _get_lowpass_kernel(src_sr: int, cutoff_hz: float = 7200.0) -> np.ndarray:
    cached = _LP_KERNEL_CACHE.get(src_sr)
    if cached is not None:
        return cached
    factor = max(2, int(round(src_sr / float(TARGET_SR))))
    num_taps = min(129, 8 * factor + 1)
    if num_taps % 2 == 0:
        num_taps += 1
    fc = min(0.45, cutoff_hz / float(src_sr))
    n = np.arange(num_taps, dtype=np.float32) - (num_taps - 1) / 2.0
    h = np.sinc(2.0 * fc * n) * np.hanning(num_taps).astype(np.float32)
    h /= np.sum(h)
    _LP_KERNEL_CACHE[src_sr] = np.ascontiguousarray(h, dtype=np.float32)
    return _LP_KERNEL_CACHE[src_sr]


class _StreamingResampler:
    """Stateful overlap-save low-pass resampler (zero chunk-boundary clicks)."""

    def __init__(self, src_sr: int) -> None:
        self.src_sr = int(src_sr)
        self.kernel = _get_lowpass_kernel(self.src_sr) if self.src_sr > TARGET_SR else None
        self.pad = (self.kernel.size - 1) if self.kernel is not None else 0
        self.tail = np.zeros(self.pad, dtype=np.float32)
        self.phase = 0

    def reset(self) -> None:
        if self.pad > 0:
            self.tail.fill(0.0)
        self.phase = 0

    def process(self, samples: np.ndarray) -> np.ndarray:
        if samples.size == 0:
            return np.empty(0, dtype=np.float32)
        x = np.ascontiguousarray(samples, dtype=np.float32)
        if self.src_sr == TARGET_SR:
            return x
        if self.kernel is not None:
            buf = np.concatenate((self.tail, x))
            self.tail = buf[-self.pad:].copy()
            filtered = np.convolve(buf, self.kernel, mode="valid")
            if self.src_sr % TARGET_SR == 0:
                step = self.src_sr // TARGET_SR
                out = filtered[self.phase::step]
                self.phase = (self.phase - filtered.size) % step
                return np.ascontiguousarray(out, dtype=np.float32)
            x = filtered
        duration = x.size / float(self.src_sr)
        target_len = max(1, int(round(duration * TARGET_SR)))
        x_old = np.linspace(0.0, 1.0, num=x.size, endpoint=False)
        x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
        return np.ascontiguousarray(np.interp(x_new, x_old, x), dtype=np.float32)


def _prepare_for_sensevoice(seg: np.ndarray) -> np.ndarray:
    """Gentle peak normalization + 160ms silence padding so SenseVoice never clips edge syllables."""
    if seg.size == 0:
        return seg
    x = np.ascontiguousarray(seg, dtype=np.float32)
    x = x - float(np.mean(x))
    peak = float(np.max(np.abs(x)))
    if 0.008 < peak < 0.65:
        gain = min(4.5, 0.65 / peak)
        x = np.clip(x * gain, -0.98, 0.98)
    pad = np.zeros(int(TARGET_SR * 0.16), dtype=np.float32)
    return np.concatenate((pad, x, pad))


def _resample_to_16k(samples: np.ndarray, src_sr: int) -> np.ndarray:
    if src_sr == TARGET_SR or samples.size == 0:
        return np.ascontiguousarray(samples, dtype=np.float32)
    # Apply Hann-windowed sinc anti-alias low-pass filter before downsampling
    # (prevents 96kHz/48kHz high-frequency energy from folding into the 0-8kHz speech band)
    x = np.ascontiguousarray(samples, dtype=np.float32)
    if src_sr > TARGET_SR:
        kernel = _get_lowpass_kernel(src_sr)
        if x.size >= kernel.size:
            x = np.convolve(x, kernel, mode="same")
        if src_sr % TARGET_SR == 0:
            step = src_sr // TARGET_SR
            return np.ascontiguousarray(x[::step], dtype=np.float32)
    duration = x.size / float(src_sr)
    target_len = max(1, int(round(duration * TARGET_SR)))
    x_old = np.linspace(0.0, 1.0, num=x.size, endpoint=False)
    x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
    return np.ascontiguousarray(np.interp(x_new, x_old, x), dtype=np.float32)


_BUILTIN_HOTWORDS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?:逼站|毕站|比站|避站|b站)", re.IGNORECASE), "B站"),
]
_ACTIVE_HOTWORDS: list[tuple[re.Pattern[str], str]] = list(_BUILTIN_HOTWORDS)


def _load_hotwords(path: Optional[Path]) -> int:
    global _ACTIVE_HOTWORDS
    rules = list(_BUILTIN_HOTWORDS)
    if path and path.is_file():
        try:
            import json
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                for src, dst in raw.items():
                    if isinstance(src, str) and src.strip() and isinstance(dst, str):
                        rules.append((re.compile(re.escape(src.strip()), re.IGNORECASE), dst))
        except Exception as exc:
            print(f"[sensevoice] hotwords load skipped: {exc}")
    _ACTIVE_HOTWORDS = rules
    return len(rules)


def _apply_hotwords(text: str) -> str:
    out = text
    for pat, repl in _ACTIVE_HOTWORDS:
        out = pat.sub(repl, out)
    return out


def _fix_device_name(raw: Any) -> str:
    """Repair PortAudio UTF-8 bytes decoded as Latin-1 on Windows."""
    name = str(raw or "").strip()
    if not name:
        return ""
    try:
        fixed = name.encode("latin-1").decode("utf-8").strip()
        if fixed:
            return fixed
    except (UnicodeEncodeError, UnicodeDecodeError):
        pass
    return name


_PA_LOCK = threading.Lock()
_PA_SINGLETON: Any = None
_DEVICE_CACHE: dict[str, Any] = {"ts": 0.0, "data": None}
_DEVICE_CACHE_TTL_S = 10.0


def _get_pa_unlocked() -> Any:
    """Return the process-wide PortAudio singleton (caller must hold _PA_LOCK).
    Never call Pa_Terminate concurrently with active WASAPI streams on Windows —
    doing so causes [Errno -9996] Invalid device or native Access Violations."""
    global _PA_SINGLETON
    if _PA_SINGLETON is None and pyaudio is not None:
        _PA_SINGLETON = pyaudio.PyAudio()
    return _PA_SINGLETON


def _shutdown_pa() -> None:
    global _PA_SINGLETON
    with _PA_LOCK:
        if _PA_SINGLETON is not None:
            try:
                _PA_SINGLETON.terminate()
            except Exception:
                pass
            _PA_SINGLETON = None


atexit.register(_shutdown_pa)


def _list_audio_devices_unlocked(force_refresh: bool = False) -> dict[str, Any]:
    if pyaudio is None:
        return {
            "available": False,
            "reason": "pyaudiowpatch_not_installed",
            "inputs": [],
            "outputs": [],
            "loopbacks": [],
            "defaultInput": None,
            "defaultOutput": None,
            "defaultLoopback": None,
        }
    now = time.time()
    cached = _DEVICE_CACHE.get("data")
    if not force_refresh and cached is not None and (now - float(_DEVICE_CACHE.get("ts") or 0.0)) < _DEVICE_CACHE_TTL_S:
        return cached
    pa = _get_pa_unlocked()
    try:
        wasapi = pa.get_host_api_info_by_type(pyaudio.paWASAPI)
        wasapi_idx = wasapi.get("index")
        def_in_idx = wasapi.get("defaultInputDevice", -1)
        def_out_idx = wasapi.get("defaultOutputDevice", -1)
    except Exception:
        wasapi_idx = None
        def_in_idx = -1
        def_out_idx = -1

    inputs: list[dict[str, Any]] = []
    outputs: list[dict[str, Any]] = []
    loopbacks: list[dict[str, Any]] = []
    seen_in: set[str] = set()
    seen_out: set[str] = set()

    for dev in pa.get_device_info_generator():
        host_idx = dev.get("hostApi")
        # Prefer WASAPI devices for crisp device switching & loopback matching
        if wasapi_idx is not None and host_idx != wasapi_idx:
            continue
        name = _fix_device_name(dev.get("name"))
        if not name:
            continue
        idx = int(dev.get("index"))
        is_lb = bool(dev.get("isLoopbackDevice", False))
        max_in = int(dev.get("maxInputChannels", 0))
        max_out = int(dev.get("maxOutputChannels", 0))
        sr = int(round(float(dev.get("defaultSampleRate", 48000))))

        if is_lb and max_in > 0:
            loopbacks.append({
                "id": f"lb:{idx}",
                "index": idx,
                "name": name,
                "channels": max_in,
                "sampleRate": sr,
            })
        elif max_in > 0 and name not in seen_in:
            seen_in.add(name)
            inputs.append({
                "id": f"in:{idx}",
                "index": idx,
                "name": name,
                "channels": max_in,
                "sampleRate": sr,
                "isDefault": idx == def_in_idx,
            })
        if max_out > 0 and name not in seen_out:
            seen_out.add(name)
            outputs.append({
                "id": f"out:{idx}",
                "index": idx,
                "name": name,
                "channels": max_out,
                "sampleRate": sr,
                "isDefault": idx == def_out_idx,
            })

    def_out_name = next((o["name"] for o in outputs if o.get("isDefault")), "")
    def_lb = next(
        (lb["id"] for lb in loopbacks if def_out_name and def_out_name in lb["name"]),
        loopbacks[0]["id"] if loopbacks else None,
    )
    result = {
        "available": True,
        "inputs": inputs,
        "outputs": outputs,
        "loopbacks": loopbacks,
        "defaultInput": next((i["id"] for i in inputs if i.get("isDefault")), inputs[0]["id"] if inputs else None),
        "defaultOutput": next((o["id"] for o in outputs if o.get("isDefault")), outputs[0]["id"] if outputs else None),
        "defaultLoopback": def_lb,
    }
    _DEVICE_CACHE["ts"] = now
    _DEVICE_CACHE["data"] = result
    return result


def _list_audio_devices(force_refresh: bool = False) -> dict[str, Any]:
    with _PA_LOCK:
        return _list_audio_devices_unlocked(force_refresh=force_refresh)


def _parse_device_index(device_id: Optional[str]) -> Optional[int]:
    if not device_id or device_id in ("default", "auto"):
        return None
    raw = str(device_id).split(":")[-1].strip()
    try:
        return int(raw)
    except ValueError:
        return None


def _build_recognizer(model_dir: Path, num_threads: int, language: str = "zh") -> "sherpa_onnx.OfflineRecognizer":
    model_path = model_dir / "model.int8.onnx"
    if not model_path.is_file():
        model_path = model_dir / "model.onnx"
    tokens_path = model_dir / "tokens.txt"
    if not (model_path.is_file() and tokens_path.is_file()):
        raise FileNotFoundError(f"Incomplete SenseVoice directory: {model_dir}")
    lang = (language or "zh").strip().lower()
    if lang not in {"zh", "en", "ja", "ko", "yue", "auto"}:
        lang = "zh"
    return sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model_path),
        tokens=str(tokens_path),
        num_threads=max(1, num_threads),
        use_itn=True,
        language=lang,
        provider="cpu",
    )


def _build_vad(vad_model_path: Optional[Path], threshold: float, min_silence: float = 0.32) -> Optional["sherpa_onnx.VoiceActivityDetector"]:
    if not vad_model_path or not vad_model_path.is_file():
        return None
    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = str(vad_model_path)
    cfg.silero_vad.threshold = max(0.15, min(0.95, float(threshold)))
    cfg.silero_vad.min_silence_duration = min_silence
    cfg.silero_vad.min_speech_duration = 0.20
    cfg.silero_vad.window_size = 512
    cfg.sample_rate = TARGET_SR
    cfg.num_threads = 1
    return sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=30)


_NOISE_HALLUCINATIONS = {
    "yeah", "yep", "yes", "yup", "ok", "okay", "co", "go", "oh", "ah", "uh", "um", "hm", "hmm", "mm",
    "thank", "thanks", "thankyou", "bye", "huh", "woo", "wow", "sigh", "hey", "uhhuh", "aha", "mmm", "hmph",
    "the", "and", "you", "for", "are", "but", "not", "all", "can", "had", "was", "one", "our", "out",
    "嗯", "啊", "哦", "呃", "唉", "哼", "嘛", "唔", "呜", "嘶", "哈",
}


def _is_noise_hallucination(text: str) -> bool:
    cleaned = re.sub(r"[\s\.,!?;:。，！？；：、·\"'()\[\]]+", "", str(text or "")).lower()
    if len(cleaned) < 2:
        return True
    # Pure ASCII words under 3 letters (e.g. "It.", "Co.", "Ok.", "Is.") are almost always ambient noise spikes
    if len(cleaned) <= 2 and re.fullmatch(r"[a-z]+", cleaned):
        return True
    return cleaned in _NOISE_HALLUCINATIONS


class _OptionalVoiceprintGate:
    """Optional 3-zone adaptive CAM++ voiceprint gate (auto-enrolls from first 2 accepted commands).
    Gracefully becomes a no-op if 3dspeaker_campplus.onnx or sherpa_onnx extractor is unavailable.
    """

    def __init__(self, vad_model_path: Optional[Path]) -> None:
        self.enabled = False
        self._extractor = None
        self._owner_vec: Optional[np.ndarray] = None
        self._enroll_count = 0
        try:
            candidates = []
            if vad_model_path is not None:
                candidates.append(vad_model_path.parent / "3dspeaker_campplus.onnx")
                candidates.append(vad_model_path.parent.parent / "3dspeaker_campplus.onnx")
            model_file = next((c for c in candidates if c.is_file()), None)
            if model_file is None or not hasattr(sherpa_onnx, "SpeakerEmbeddingExtractor"):
                return
            cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                model=str(model_file),
                num_threads=1,
                debug=False,
            )
            self._extractor = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)
            self.enabled = True
            print(f"[sensevoice:vp] CAM++ enabled from {model_file.name}")
        except Exception as exc:
            print(f"[sensevoice:vp] disabled: {exc}")

    def score_and_adapt(self, audio16: np.ndarray) -> tuple[float, str]:
        if not self.enabled or self._extractor is None or audio16.size < int(TARGET_SR * 0.45):
            return 1.0, "allow"
        try:
            st = self._extractor.create_stream()
            st.accept_waveform(TARGET_SR, audio16.tolist())
            st.input_finished()
            if not self._extractor.is_ready(st):
                return 1.0, "allow"
            vec = np.asarray(self._extractor.compute(st), dtype=np.float32)
            norm = float(np.linalg.norm(vec))
            if norm <= 1e-6:
                return 1.0, "allow"
            vec = vec / norm
            if self._enroll_count < 2:
                self._owner_vec = vec if self._owner_vec is None else (self._owner_vec * 0.5 + vec * 0.5)
                self._owner_vec = self._owner_vec / max(1e-6, float(np.linalg.norm(self._owner_vec)))
                self._enroll_count += 1
                return 1.0, "allow"
            score = float(np.dot(self._owner_vec, vec))
            if score >= 0.48:
                self._owner_vec = 0.90 * self._owner_vec + 0.10 * vec
                self._owner_vec = self._owner_vec / max(1e-6, float(np.linalg.norm(self._owner_vec)))
                return score, "allow"
            if score >= 0.30:
                return score, "uncertain"
            return score, "reject"
        except Exception:
            return 1.0, "allow"


class TarsNotifier:
    """Thread-safe loopback client pushing VAD transcripts into TARS :3210 (zero shared-session contention)."""

    def __init__(self, origin: str) -> None:
        self.origin = origin.rstrip("/")

    def _get_token(self, action: str) -> Optional[str]:
        try:
            r = requests.post(
                f"{self.origin}/api/tokens",
                json={"pluginId": "see", "family": "see", "action": action},
                timeout=3,
            )
            if r.ok:
                return str(r.json().get("token") or "") or None
        except Exception as exc:
            print(f"[sensevoice:notify] token err ({action}): {exc}")
        return None

    def interrupt(self, reason: str = "vad_barge_in") -> None:
        tok = self._get_token("hud-interrupt")
        headers = {"X-Tars-Token": tok} if tok else {}
        try:
            requests.post(
                f"{self.origin}/api/see/hud/interrupt",
                json={"reason": reason},
                headers=headers,
                timeout=3,
            )
        except Exception as exc:
            print(f"[sensevoice:notify] interrupt err: {exc}")

    def push_partial(self, text: str, speaker: str, from_mic: bool = True) -> None:
        tok = self._get_token("hud-utterance")
        headers = {"X-Tars-Token": tok} if tok else {}
        try:
            requests.post(
                f"{self.origin}/api/see/hud/partial",
                json={"text": text, "speaker": speaker, "fromMic": from_mic, "isPartial": True},
                headers=headers,
                timeout=1.5,
            )
        except Exception:
            pass

    def push_utterance(self, text: str, speaker: str, forward_to_brain: bool, from_mic: bool = False) -> None:
        tok = self._get_token("hud-utterance")
        headers = {"X-Tars-Token": tok} if tok else {}
        try:
            r = requests.post(
                f"{self.origin}/api/see/hud/utterance",
                json={"text": text, "speaker": speaker, "forwardToBrain": forward_to_brain, "fromMic": from_mic},
                headers=headers,
                timeout=120 if forward_to_brain else 5,
            )
            if not r.ok:
                print(f"[sensevoice:notify] utterance HTTP {r.status_code}: {r.text[:120]}")
        except Exception as exc:
            print(f"[sensevoice:notify] utterance err: {exc}")


class AudioCaptureWorker:
    """Manages one continuous WASAPI input or loopback stream feeding Silero VAD + SenseVoice."""

    def __init__(
        self,
        name: str,
        recognizer: "sherpa_onnx.OfflineRecognizer",
        rec_lock: threading.Lock,
        vad_model_path: Optional[Path],
        notifier: TarsNotifier,
        is_loopback: bool,
    ) -> None:
        self.name = name
        self.recognizer = recognizer
        self.rec_lock = rec_lock
        self.vad_model_path = vad_model_path
        self.notifier = notifier
        self.is_loopback = is_loopback
        self._stop_ev = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self.device_id: Optional[str] = None
        self.auto_barge_in = not is_loopback
        self.vad_threshold = 0.50
        self.speaker_playing = False
        self.speaking_since = 0.0
        self.echo_cooldown_until = 0.0
        self.need_vad_reset = False
        self.echo_ducking = True
        self.last_error: Optional[str] = None
        self.utterances = 0

    def is_running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def start(self, device_id: Optional[str], vad_threshold: float, auto_barge_in: bool) -> None:
        self.stop()
        if pyaudio is None:
            self.last_error = "pyaudiowpatch_not_installed"
            return
        self.device_id = device_id
        self.vad_threshold = vad_threshold
        self.auto_barge_in = auto_barge_in and (not self.is_loopback)
        self.last_error = None
        self._stop_ev.clear()
        self._thread = threading.Thread(target=self._run, name=f"sv-{self.name}", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_ev.set()
        if self._thread is not None:
            self._thread.join(timeout=2.5)
            self._thread = None

    def _run(self) -> None:
        stream = None
        try:
            with _PA_LOCK:
                pa = _get_pa_unlocked()
                if pa is None:
                    self.last_error = "pyaudiowpatch_not_installed"
                    return
                dev_idx = _parse_device_index(self.device_id)
                info = None
                if dev_idx is not None:
                    try:
                        info = pa.get_device_info_by_index(dev_idx)
                        if int(info.get("maxInputChannels", 0)) <= 0:
                            print(f"[sensevoice:{self.name}] Saved device [{dev_idx}] has no input channels; falling back to default")
                            dev_idx = None
                            info = None
                    except Exception as exc:
                        print(f"[sensevoice:{self.name}] Saved device [{dev_idx}] invalid ({exc}); falling back to default")
                        dev_idx = None
                        info = None
                if dev_idx is None:
                    devs = _list_audio_devices_unlocked(force_refresh=True)
                    fallback_id = devs["defaultLoopback"] if self.is_loopback else devs["defaultInput"]
                    dev_idx = _parse_device_index(fallback_id)
                if dev_idx is None:
                    self.last_error = "no_device_found"
                    return
                if info is None:
                    info = pa.get_device_info_by_index(dev_idx)
                sr = int(round(float(info.get("defaultSampleRate", 48000))))
                ch = max(1, min(2, int(info.get("maxInputChannels", 1))))
                chunk_frames = max(512, int(sr * 0.032))  # ~32ms frames
                stream = pa.open(
                    format=pyaudio.paFloat32,
                    channels=ch,
                    rate=sr,
                    input=True,
                    input_device_index=dev_idx,
                    frames_per_buffer=chunk_frames,
                )

            vad = _build_vad(
                self.vad_model_path,
                threshold=self.vad_threshold,
                min_silence=0.60 if self.is_loopback else 0.32,
            )
            if vad is None:
                self.last_error = "vad_model_missing"
                return

            resampler = _StreamingResampler(sr)
            partial_chunks: list[np.ndarray] = []
            partial_samples = 0
            last_partial_at = 0.0
            last_partial_text = ""
            partial_inflight = False
            vp_gate = _OptionalVoiceprintGate(self.vad_model_path)

            speech_active = False
            last_barge_ts = 0.0
            print(f"[sensevoice:{self.name}] Started capture on [{dev_idx}] {info.get('name')} ({sr}Hz, {ch}ch)")

            while not self._stop_ev.is_set():
                try:
                    raw = stream.read(chunk_frames, exception_on_overflow=False)
                except Exception as exc:
                    self.last_error = str(exc)
                    time.sleep(0.05)
                    continue

                arr = np.frombuffer(raw, dtype=np.float32)
                if arr.size == 0:
                    continue
                if ch > 1:
                    arr = arr.reshape(-1, ch).mean(axis=1)
                mono16 = resampler.process(arr)

                if self.need_vad_reset:
                    self.need_vad_reset = False
                    resampler.reset()
                    try:
                        vad.reset()
                    except Exception:
                        pass
                    speech_active = False

                now = time.time()
                # Allow user speech to be transcribed even while Vivian is speaking or acting
                # (text-level self-echo suppression in TARS plugins/see filters out speaker bleed
                # without blocking live user supplements or stop commands).
                if self.speaker_playing and self.speaking_since > 0.0 and (now - self.speaking_since) > 15.0:
                    self.speaker_playing = False
                    self.speaking_since = 0.0
                    self.echo_cooldown_until = 0.0

                vad.accept_waveform(mono16.tolist())
                rms = float(np.sqrt(np.mean(mono16 * mono16))) if mono16.size > 0 else 0.0
                # Smart barge-in: wait ~70ms for SenseVoice transcript so TARS can distinguish
                # explicit stop commands ("停/别动/住手") from supplemental guidance ("再转90度/对对对")
                # instead of blindly killing active actions on every sound.
                if vad.is_speech_detected() and not speech_active and rms >= 0.025:
                    speech_active = True
                    partial_chunks.clear()
                    partial_samples = 0
                    last_partial_text = ""
                elif not vad.is_speech_detected():
                    speech_active = False
                    partial_chunks.clear()
                    partial_samples = 0
                    last_partial_text = ""

                # Mid-sentence partial transcript emission (QwenDive v0.2: every ~350ms)
                # Enables live streaming subtitle, mid-sentence stop abort, and speculative frame prefetch.
                if speech_active and not self.is_loopback:
                    partial_chunks.append(mono16)
                    partial_samples += int(mono16.size)
                    max_p = int(TARGET_SR * 8.0)
                    while partial_samples > max_p and len(partial_chunks) > 1:
                        dropped = partial_chunks.pop(0)
                        partial_samples -= int(dropped.size)
                    if (
                        not partial_inflight
                        and partial_samples >= int(TARGET_SR * 0.32)
                        and (now - last_partial_at) >= 0.35
                    ):
                        last_partial_at = now
                        snap = np.concatenate(partial_chunks)
                        partial_inflight = True

                        def _run_partial(audio_snap: np.ndarray) -> None:
                            nonlocal partial_inflight, last_partial_text
                            try:
                                seg_p = _prepare_for_sensevoice(audio_snap)
                                with self.rec_lock:
                                    sp = self.recognizer.create_stream()
                                    sp.accept_waveform(TARGET_SR, seg_p.tolist())
                                    self.recognizer.decode_stream(sp)
                                    raw_p = sp.result.text
                                txt_p, _l, _e = _clean_sensevoice_text(raw_p)
                                txt_p = _apply_hotwords(txt_p)
                                if txt_p and not _is_noise_hallucination(txt_p) and txt_p != last_partial_text:
                                    last_partial_text = txt_p
                                    self.notifier.push_partial(txt_p, "你", from_mic=True)
                            except Exception:
                                pass
                            finally:
                                partial_inflight = False

                        threading.Thread(target=_run_partial, args=(snap,), daemon=True).start()

                while not vad.empty():
                    seg = np.asarray(vad.front.samples, dtype=np.float32)
                    vad.pop()
                    if seg.size < int(TARGET_SR * 0.22):
                        continue
                    seg_ready = _prepare_for_sensevoice(seg)
                    with self.rec_lock:
                        s = self.recognizer.create_stream()
                        s.accept_waveform(TARGET_SR, seg_ready.tolist())
                        self.recognizer.decode_stream(s)
                        raw_text = s.result.text
                    clean_text, _lang, _emo = _clean_sensevoice_text(raw_text)
                    clean_text = _apply_hotwords(clean_text)
                    if not clean_text or _is_noise_hallucination(clean_text):
                        continue
                    # Optional CAM++ 3-zone adaptive voiceprint gate (graceful no-op if model absent)
                    if not self.is_loopback and vp_gate.enabled:
                        score, decision = vp_gate.score_and_adapt(seg_ready)
                        if decision == "reject":
                            print(f"[sensevoice:{self.name}] vp_reject score={score:.2f} text={clean_text}")
                            continue
                    self.utterances += 1
                    print(f"[sensevoice:{self.name}] #{self.utterances}: {clean_text}")
                    threading.Thread(
                        target=self.notifier.push_utterance,
                        args=(
                            clean_text,
                            "系统原声" if self.is_loopback else "你",
                            not self.is_loopback,
                            not self.is_loopback,
                        ),
                        daemon=True,
                    ).start()
        except Exception as exc:
            self.last_error = str(exc)
            print(f"[sensevoice:{self.name}] Capture error: {exc}")
        finally:
            if stream is not None:
                with _PA_LOCK:
                    try:
                        stream.stop_stream()
                        stream.close()
                    except Exception:
                        pass
            print(f"[sensevoice:{self.name}] Stopped.")


def create_app(
    recognizer: "sherpa_onnx.OfflineRecognizer",
    vad_model_path: Optional[Path],
    tars_origin: str,
) -> FastAPI:
    app = FastAPI(title="TARS SenseVoice + Silero VAD + WASAPI Sidecar")
    rec_lock = threading.Lock()
    notifier = TarsNotifier(tars_origin)

    mic_worker = AudioCaptureWorker("mic", recognizer, rec_lock, vad_model_path, notifier, is_loopback=False)
    lb_worker = AudioCaptureWorker("loopback", recognizer, rec_lock, vad_model_path, notifier, is_loopback=True)

    initial_devs = _list_audio_devices()
    state: dict[str, Any] = {
        "micDevice": "default",
        "outputDevice": initial_devs.get("defaultOutput") or "default",
        "loopbackDevice": initial_devs.get("defaultLoopback") or "default",
        "micListening": False,
        "loopbackListening": False,
        "autoBargeIn": True,
        "vadThreshold": 0.50,
        "speaking": False,
        "echoDucking": True,
    }

    @app.get("/health")
    def health() -> JSONResponse:
        return JSONResponse(
            {
                "status": "ok",
                "engine": "sherpa-onnx-sensevoice",
                "provider": "cpu",
                "vad": bool(vad_model_path and vad_model_path.is_file()),
                "wasapi": pyaudio is not None,
                "micListening": mic_worker.is_running(),
                "loopbackListening": lb_worker.is_running(),
                "autoBargeIn": bool(state["autoBargeIn"]),
                "vadThreshold": float(state["vadThreshold"]),
                "micDevice": state["micDevice"],
                "outputDevice": state["outputDevice"],
                "loopbackDevice": state["loopbackDevice"],
                "micUtterances": mic_worker.utterances,
                "loopbackUtterances": lb_worker.utterances,
                "micError": mic_worker.last_error,
                "loopbackError": lb_worker.last_error,
            }
        )

    @app.get("/devices")
    def devices() -> JSONResponse:
        devs = _list_audio_devices()
        return JSONResponse(
            {
                "ok": True,
                **devs,
                "state": {
                    **state,
                    "micListening": mic_worker.is_running(),
                    "loopbackListening": lb_worker.is_running(),
                    "micError": mic_worker.last_error,
                    "loopbackError": lb_worker.last_error,
                },
            }
        )

    @app.post("/control")
    async def control(request: Request) -> JSONResponse:
        try:
            body = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"bad_json: {exc}") from exc
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="body_not_object")

        restart_mic = False
        restart_lb = False

        for key in ("micDevice", "outputDevice", "loopbackDevice"):
            if key in body and body[key] is not None:
                val = str(body[key]).strip()[:80]
                if val and val != state[key]:
                    state[key] = val
                    if key == "micDevice":
                        restart_mic = True
                    elif key == "loopbackDevice":
                        restart_lb = True

        if "autoBargeIn" in body:
            val = bool(body["autoBargeIn"])
            if val != state["autoBargeIn"]:
                state["autoBargeIn"] = val
                mic_worker.auto_barge_in = val

        if "speaking" in body:
            s_val = bool(body["speaking"])
            was_speaking = bool(state.get("speaking"))
            state["speaking"] = s_val
            mic_worker.speaker_playing = s_val
            if s_val:
                mic_worker.speaking_since = time.time()
                mic_worker.need_vad_reset = True
            elif was_speaking:
                mic_worker.speaking_since = 0.0
                mic_worker.echo_cooldown_until = time.time() + 0.45
                mic_worker.need_vad_reset = True
            else:
                mic_worker.speaking_since = 0.0

        if "echoDucking" in body:
            e_val = bool(body["echoDucking"])
            state["echoDucking"] = e_val
            mic_worker.echo_ducking = e_val

        if "vadThreshold" in body:
            try:
                th = max(0.20, min(0.90, float(body["vadThreshold"])))
                if abs(th - float(state["vadThreshold"])) > 0.01:
                    state["vadThreshold"] = round(th, 2)
                    restart_mic = True
                    restart_lb = True
            except (TypeError, ValueError):
                pass

        if "micListening" in body:
            want_mic = bool(body["micListening"])
            state["micListening"] = want_mic
            if want_mic and (restart_mic or not mic_worker.is_running()):
                mic_worker.start(state["micDevice"], float(state["vadThreshold"]), bool(state["autoBargeIn"]))
            elif not want_mic:
                mic_worker.stop()
        elif restart_mic and mic_worker.is_running():
            mic_worker.start(state["micDevice"], float(state["vadThreshold"]), bool(state["autoBargeIn"]))

        if "loopbackListening" in body:
            want_lb = bool(body["loopbackListening"])
            state["loopbackListening"] = want_lb
            if want_lb and (restart_lb or not lb_worker.is_running()):
                lb_worker.start(state["loopbackDevice"], float(state["vadThreshold"]), False)
            elif not want_lb:
                lb_worker.stop()
        elif restart_lb and lb_worker.is_running():
            lb_worker.start(state["loopbackDevice"], float(state["vadThreshold"]), False)

        return JSONResponse(
            {
                "ok": True,
                "state": {
                    **state,
                    "micListening": mic_worker.is_running(),
                    "loopbackListening": lb_worker.is_running(),
                    "micError": mic_worker.last_error,
                    "loopbackError": lb_worker.last_error,
                },
            }
        )

    @app.post("/v1/audio/transcriptions")
    async def transcribe(file: UploadFile = File(...)) -> JSONResponse:
        raw = await file.read()
        if not raw:
            raise HTTPException(status_code=400, detail="audio_empty")
        try:
            samples, sr = sf.read(io.BytesIO(raw), dtype="float32")
            if samples.ndim > 1:
                samples = samples.mean(axis=1)
            mono16 = _resample_to_16k(samples, int(sr))
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"bad_audio: {exc}") from exc

        t0 = time.perf_counter()
        with rec_lock:
            s = recognizer.create_stream()
            s.accept_waveform(TARGET_SR, mono16.tolist())
            recognizer.decode_stream(s)
            raw_text = s.result.text
        elapsed_ms = int((time.perf_counter() - t0) * 1000)
        text, lang, emotion = _clean_sensevoice_text(raw_text)
        text = _apply_hotwords(text)
        return JSONResponse(
            {
                "ok": True,
                "text": text,
                "rawText": raw_text,
                "lang": lang,
                "emotion": emotion,
                "elapsedMs": elapsed_ms,
            }
        )

    return app


def main() -> None:
    # Guard against pythonw.exe / detached headless launches where sys.stdout/stderr are None,
    # which otherwise crashes uvicorn.logging.DefaultFormatter (NoneType has no attribute 'isatty').
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")

    parser = argparse.ArgumentParser(description="TARS SenseVoice + Silero VAD + WASAPI Sidecar")
    parser.add_argument("--model-dir", required=True, help="SenseVoice ONNX directory")
    parser.add_argument("--vad-model", default="", help="Optional silero_vad.onnx path")
    parser.add_argument("--tars-origin", default="http://127.0.0.1:3210", help="TARS loopback origin")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=6006)
    parser.add_argument("--language", default="zh", help="Recognition language lock (zh/en/ja/ko/yue/auto)")
    parser.add_argument("--hotwords-file", default="", help="Optional JSON mapping of misheard words -> replacements")
    parser.add_argument("--num-threads", type=int, default=max(2, min(6, (os.cpu_count() or 4) // 2)))
    args = parser.parse_args()

    model_dir = Path(args.model_dir).expanduser().resolve()
    vad_path = Path(args.vad_model).expanduser().resolve() if args.vad_model else None
    hw_path = Path(args.hotwords_file).expanduser().resolve() if args.hotwords_file else None
    hw_count = _load_hotwords(hw_path)

    print(f"[sensevoice] Loading {model_dir} (CPU threads={args.num_threads}, lang={args.language}, hotwords={hw_count})...")
    t0 = time.perf_counter()
    recognizer = _build_recognizer(model_dir, args.num_threads, args.language)
    print(f"[sensevoice] Ready in {(time.perf_counter()-t0)*1000:.0f} ms | VAD={bool(vad_path and vad_path.is_file())} | WASAPI={pyaudio is not None}")
    app = create_app(recognizer, vad_path, args.tars_origin)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning", use_colors=False)


if __name__ == "__main__":
    main()
