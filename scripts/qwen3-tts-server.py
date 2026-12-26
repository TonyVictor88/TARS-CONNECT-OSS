#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""
Lightweight local HTTP sidecar for Qwen3-TTS (0.6B / 1.7B Base) via faster-qwen3-tts.
Uses PyTorch SDPA + CUDA Graphs for sub-real-time synthesis (~1.3-2.3s/sentence, RTF ~0.6,
~4.5 GB VRAM for 1.7B-Base, ~2.1 GB for 0.6B-Base), with live model hot-switching across
local sibling model directories.

Accepts both multipart/form-data (TARS plugins/tts default) and application/json
(OpenAI-compatible /v1/audio/speech) requests.

Usage:
  CUDA_VISIBLE_DEVICES=1 python scripts/qwen3-tts-server.py \
      --model-dir /path/to/qwen3-tts-1.7b-base \
      --default-ref /path/to/ref.wav \
      --default-ref-text "参考音频对应台词。" \
      --port 9888
"""

from __future__ import annotations

import argparse
import gc
import hashlib
import io
import os
import tempfile
import threading
import time
import wave
from pathlib import Path
from typing import Optional

import numpy as np
import soundfile as sf
import torch
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response

try:
    from faster_qwen3_tts import FasterQwen3TTS
except ImportError as exc:  # pragma: no cover - runtime dependency check
    raise SystemExit(
        "Missing faster-qwen3-tts. Install with: "
        "pip install --no-deps faster-qwen3-tts fastapi uvicorn python-multipart soundfile numpy"
    ) from exc


def _samples_to_wav_bytes(samples: np.ndarray, sample_rate: int) -> bytes:
    arr = np.asarray(samples, dtype=np.float32)
    if arr.ndim > 1:
        arr = arr.mean(axis=1)
    arr = np.clip(arr, -1.0, 1.0)
    pcm16 = (arr * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def _clamp_float(val: object, default: float, lo: float, hi: float) -> float:
    try:
        v = float(val)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default
    if not np.isfinite(v):
        return default
    return max(lo, min(hi, v))


def _clamp_int(val: object, default: int, lo: int, hi: int) -> int:
    try:
        v = int(float(val))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, v))


def _normalize_ref_wav(raw_bytes: bytes, dest_path: Path) -> None:
    """Validate and normalize uploaded reference audio to mono float32 WAV."""
    samples, sr = sf.read(io.BytesIO(raw_bytes), dtype="float32")
    if samples.ndim > 1:
        samples = samples.mean(axis=1)
    if samples.size == 0:
        raise ValueError("ref_audio_empty")
    sf.write(str(dest_path), np.ascontiguousarray(samples, dtype=np.float32), int(sr))


def _is_valid_qwen3_model_dir(d: Path) -> bool:
    if not d.is_dir():
        return False
    return (d / "config.json").is_file() and (
        (d / "model.safetensors").is_file() or (d / "pytorch_model.bin").is_file()
    )


def _dir_size_mb(d: Path) -> float:
    total = 0
    for f in d.rglob("*"):
        if f.is_file():
            try:
                total += f.stat().st_size
            except OSError:
                pass
    return round(total / (1024 * 1024), 1)


def _discover_models(initial_model_dir: Path, models_root: Optional[Path]) -> dict[str, Path]:
    found: dict[str, Path] = {}
    if _is_valid_qwen3_model_dir(initial_model_dir):
        found[initial_model_dir.name] = initial_model_dir
    scan_root = models_root or initial_model_dir.parent
    if scan_root.is_dir():
        for entry in sorted(scan_root.iterdir(), key=lambda p: p.name.lower()):
            if not entry.is_dir():
                continue
            name_low = entry.name.lower()
            if "qwen3" not in name_low and "tts" not in name_low:
                continue
            if _is_valid_qwen3_model_dir(entry):
                found[entry.name] = entry.resolve()
    return found


def _unload_model(model: object) -> None:
    if model is None:
        return
    if torch.cuda.is_available():
        torch.cuda.synchronize()
    for attr in ("predictor_graph", "talker_graph"):
        g = getattr(model, attr, None)
        if g is not None:
            for gattr in ("graph", "prefill_graph", "decode_graph", "_graph"):
                cg = getattr(g, gattr, None)
                if cg is not None and hasattr(cg, "reset"):
                    try:
                        cg.reset()
                    except Exception:
                        pass
            try:
                g.__dict__.clear()
            except Exception:
                pass
            try:
                setattr(model, attr, None)
            except Exception:
                pass
    cache = getattr(model, "_voice_prompt_cache", None)
    if isinstance(cache, dict):
        cache.clear()
    base = getattr(model, "model", None)
    if base is not None:
        for battr in ("model", "speech_tokenizer"):
            inner = getattr(base, battr, None)
            if inner is not None and hasattr(inner, "to"):
                try:
                    inner.to("cpu")
                except Exception:
                    pass
    try:
        model.__dict__.clear()
    except Exception:
        pass
    del base
    gc.collect()
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
        torch.cuda.ipc_collect()


def _load_and_warmup_model(
    model_dir: Path,
    device: str,
    dtype: torch.dtype,
    attn: str,
    skip_warmup: bool,
    default_ref_path: Optional[str],
    default_ref_text: str,
    language: str,
    temperature: float,
    top_p: float,
    top_k: int,
    rep_penalty: float,
) -> "FasterQwen3TTS":
    t0 = time.perf_counter()
    print(f"[qwen3-tts] Loading {model_dir} (device={device}, dtype={dtype}, attn={attn})...")
    model = FasterQwen3TTS.from_pretrained(
        str(model_dir),
        device=device,
        dtype=dtype,
        attn_implementation=attn,
        local_files_only=True,
    )
    print(f"[qwen3-tts] Loaded {model_dir.name} in {(time.perf_counter()-t0)*1000:.0f} ms")
    if not skip_warmup and default_ref_path and os.path.isfile(default_ref_path):
        tw = time.perf_counter()
        print(f"[qwen3-tts] Warming up CUDA Graphs for {model_dir.name}...")
        _ = model.generate_voice_clone(
            text="嗯，我在。",
            language=language,
            ref_audio=default_ref_path,
            ref_text=default_ref_text,
            temperature=temperature,
            top_p=top_p,
            top_k=top_k,
            repetition_penalty=rep_penalty,
        )
        vram_peak = (
            torch.cuda.max_memory_allocated() / (1024 * 1024)
            if torch.cuda.is_available()
            else 0.0
        )
        print(f"[qwen3-tts] Warmup done in {(time.perf_counter()-tw)*1000:.0f} ms | VRAM peak {vram_peak:.1f} MiB")
    return model


def _build_model_label(model_id: str) -> str:
    low = model_id.lower()
    if "1.7b" in low:
        return f"{model_id}（高质量 · ~4.5 GB）"
    if "0.6b" in low:
        return f"{model_id}（轻量低显存 · ~2.1 GB）"
    return model_id


def create_app(
    initial_model: "FasterQwen3TTS",
    initial_model_name: str,
    models_map: dict[str, Path],
    device: str,
    dtype: torch.dtype,
    attn: str,
    skip_warmup: bool,
    cache_dir: Path,
    default_ref_path: Optional[str],
    default_ref_text: str,
    default_language: str,
    default_temperature: float,
    default_top_p: float,
    default_top_k: int,
    default_rep_penalty: float,
    sample_rate_hint: int = 24000,
) -> FastAPI:
    app = FastAPI(title="TARS FasterQwen3TTS Local Sidecar")
    lock = threading.Lock()
    ref_cache: dict[str, str] = {}
    state: dict[str, object] = {
        "model": initial_model,
        "model_name": initial_model_name,
        "sample_rate": sample_rate_hint,
        "switching": False,
    }
    sizes_mb: dict[str, float] = {k: _dir_size_mb(v) for k, v in models_map.items()}

    def _resolve_ref(raw_bytes: Optional[bytes], ref_text: str) -> tuple[str, str]:
        if raw_bytes:
            digest = hashlib.sha256(raw_bytes).hexdigest()[:24]
            cached = ref_cache.get(digest)
            if not cached or not os.path.isfile(cached):
                dest = cache_dir / f"ref_{digest}.wav"
                _normalize_ref_wav(raw_bytes, dest)
                ref_cache[digest] = str(dest)
                cached = str(dest)
            return cached, ref_text.strip()
        if default_ref_path and os.path.isfile(default_ref_path):
            return default_ref_path, (ref_text.strip() or default_ref_text)
        raise HTTPException(status_code=400, detail="missing_ref_audio")

    def _models_payload() -> dict[str, object]:
        active = str(state["model_name"])
        items = [
            {
                "id": mid,
                "label": _build_model_label(mid),
                "sizeMb": sizes_mb.get(mid, 0.0),
                "active": mid == active,
            }
            for mid in sorted(models_map.keys())
        ]
        return {"ok": True, "active": active, "switching": bool(state["switching"]), "models": items}

    @app.get("/health")
    def health() -> JSONResponse:
        vram_mb = (
            round(torch.cuda.memory_allocated() / (1024 * 1024), 1)
            if torch.cuda.is_available()
            else 0.0
        )
        return JSONResponse(
            {
                "status": "loading" if state["switching"] else "ok",
                "engine": "faster-qwen3-tts",
                "provider": "cuda" if torch.cuda.is_available() else "cpu",
                "model": str(state["model_name"]),
                "available_models": sorted(models_map.keys()),
                "sample_rate": int(state["sample_rate"]),  # type: ignore[arg-type]
                "cuda_graphs": True,
                "vram_allocated_mb": vram_mb,
                "default_ref_loaded": bool(default_ref_path and os.path.isfile(default_ref_path)),
                "cached_refs": len(ref_cache),
            },
            status_code=503 if state["switching"] else 200,
        )

    @app.get("/models")
    def list_models() -> JSONResponse:
        return JSONResponse(_models_payload())

    @app.post("/v1/models/switch")
    async def switch_model(request: Request) -> JSONResponse:
        try:
            body = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"bad_json: {exc}") from exc
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="body_not_object")
        target = str(body.get("model") or "").strip()
        if not target or target not in models_map:
            raise HTTPException(
                status_code=404,
                detail=f"model_not_found: {target}",
            )

        with lock:
            current = str(state["model_name"])
            if target == current:
                return JSONResponse(
                    {
                        "ok": True,
                        "switched": False,
                        "active": current,
                        "loadMs": 0,
                        "vramAllocatedMb": round(torch.cuda.memory_allocated() / (1024 * 1024), 1)
                        if torch.cuda.is_available()
                        else 0.0,
                        "models": _models_payload()["models"],
                    }
                )
            old_dir = models_map[current]
            new_dir = models_map[target]
            state["switching"] = True
            t0 = time.perf_counter()
            try:
                old_model = state["model"]
                state["model"] = None
                _unload_model(old_model)
                del old_model
                gc.collect()
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                    torch.cuda.reset_peak_memory_stats()

                new_model = _load_and_warmup_model(
                    model_dir=new_dir,
                    device=device,
                    dtype=dtype,
                    attn=attn,
                    skip_warmup=skip_warmup,
                    default_ref_path=default_ref_path,
                    default_ref_text=default_ref_text,
                    language=default_language,
                    temperature=default_temperature,
                    top_p=default_top_p,
                    top_k=default_top_k,
                    rep_penalty=default_rep_penalty,
                )
                state["model"] = new_model
                state["model_name"] = target
                load_ms = int((time.perf_counter() - t0) * 1000)
                vram_mb = (
                    round(torch.cuda.memory_allocated() / (1024 * 1024), 1)
                    if torch.cuda.is_available()
                    else 0.0
                )
                return JSONResponse(
                    {
                        "ok": True,
                        "switched": True,
                        "previous": current,
                        "active": target,
                        "loadMs": load_ms,
                        "vramAllocatedMb": vram_mb,
                        "models": _models_payload()["models"],
                    }
                )
            except Exception as exc:
                print(f"[qwen3-tts] Switch to {target} failed: {exc}; restoring {current}")
                try:
                    restored = _load_and_warmup_model(
                        model_dir=old_dir,
                        device=device,
                        dtype=dtype,
                        attn=attn,
                        skip_warmup=skip_warmup,
                        default_ref_path=default_ref_path,
                        default_ref_text=default_ref_text,
                        language=default_language,
                        temperature=default_temperature,
                        top_p=default_top_p,
                        top_k=default_top_k,
                        rep_penalty=default_rep_penalty,
                    )
                    state["model"] = restored
                    state["model_name"] = current
                except Exception as restore_exc:
                    print(f"[qwen3-tts] Restore {current} also failed: {restore_exc}")
                raise HTTPException(status_code=500, detail=f"switch_failed: {exc}") from exc
            finally:
                state["switching"] = False

    @app.post("/v1/audio/speech")
    async def synthesize(request: Request) -> Response:
        content_type = (request.headers.get("content-type") or "").lower()
        raw_ref: Optional[bytes] = None
        ref_text = ""
        text = ""
        language = default_language
        instruction: Optional[str] = None
        temperature = default_temperature
        top_p = default_top_p
        top_k = default_top_k
        rep_penalty = default_rep_penalty

        if "multipart/form-data" in content_type or "application/x-www-form-urlencoded" in content_type:
            form = await request.form()
            text = str(form.get("text") or form.get("input") or "").strip()
            ref_text = str(form.get("ref_text") or "").strip()
            language = str(form.get("language") or default_language).strip() or default_language
            raw_inst = str(form.get("instruction") or "").strip()
            instruction = raw_inst or None
            temperature = _clamp_float(form.get("temperature"), default_temperature, 0.05, 1.5)
            top_p = _clamp_float(form.get("top_p"), default_top_p, 0.1, 1.0)
            top_k = _clamp_int(form.get("top_k"), default_top_k, 1, 200)
            rep_penalty = _clamp_float(form.get("repetition_penalty"), default_rep_penalty, 1.0, 2.0)
            upload = form.get("ref_audio")
            if upload is not None and hasattr(upload, "read"):
                raw_ref = await upload.read()  # type: ignore[union-attr]
        else:
            try:
                body = await request.json()
            except Exception as exc:
                raise HTTPException(status_code=400, detail=f"bad_json: {exc}") from exc
            if not isinstance(body, dict):
                raise HTTPException(status_code=400, detail="body_not_object")
            text = str(body.get("text") or body.get("input") or "").strip()
            ref_text = str(body.get("ref_text") or "").strip()
            language = str(body.get("language") or default_language).strip() or default_language
            raw_inst = str(body.get("instruction") or "").strip()
            instruction = raw_inst or None
            temperature = _clamp_float(body.get("temperature"), default_temperature, 0.05, 1.5)
            top_p = _clamp_float(body.get("top_p"), default_top_p, 0.1, 1.0)
            top_k = _clamp_int(body.get("top_k"), default_top_k, 1, 200)
            rep_penalty = _clamp_float(body.get("repetition_penalty"), default_rep_penalty, 1.0, 2.0)

        if not text:
            raise HTTPException(status_code=400, detail="text_empty")

        try:
            ref_path, resolved_ref_text = _resolve_ref(raw_ref, ref_text)
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"bad_ref_audio: {exc}") from exc

        t0 = time.perf_counter()
        with lock:
            active_model = state["model"]
            if active_model is None:
                raise HTTPException(status_code=503, detail="model_not_loaded")
            wavs, sr = active_model.generate_voice_clone(  # type: ignore[union-attr]
                text=text,
                language=language,
                ref_audio=ref_path,
                ref_text=resolved_ref_text,
                temperature=temperature,
                top_p=top_p,
                top_k=top_k,
                repetition_penalty=rep_penalty,
                instruct=instruction,
            )
            active_name = str(state["model_name"])
        elapsed_ms = int((time.perf_counter() - t0) * 1000)

        if not wavs:
            raise HTTPException(status_code=502, detail="empty_audio")
        samples = np.asarray(wavs[0], dtype=np.float32)
        if samples.size == 0:
            raise HTTPException(status_code=502, detail="empty_audio")

        sr_int = int(sr)
        state["sample_rate"] = sr_int
        wav_bytes = _samples_to_wav_bytes(samples, sr_int)
        dur = samples.size / max(1, sr_int)
        rtf = (elapsed_ms / 1000.0) / max(0.01, dur)
        return Response(
            content=wav_bytes,
            media_type="audio/wav",
            headers={
                "X-Sample-Rate": str(sr_int),
                "X-Model": active_name,
                "X-Elapsed-Ms": str(elapsed_ms),
                "X-Audio-Sec": f"{dur:.2f}",
                "X-RTF": f"{rtf:.3f}",
            },
        )

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="TARS FasterQwen3TTS HTTP Server")
    parser.add_argument("--model-dir", required=True, help="Initial local Qwen3-TTS model directory")
    parser.add_argument("--models-dir", default="", help="Optional parent dir to scan for sibling models")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (loopback recommended)")
    parser.add_argument("--port", type=int, default=9888, help="Bind port (default 9888)")
    parser.add_argument("--device", default="cuda", help="PyTorch device (default cuda)")
    parser.add_argument("--dtype", default="bfloat16", choices=["bfloat16", "float16", "float32"])
    parser.add_argument("--attn", default="sdpa", choices=["sdpa", "eager", "flash_attention_2"])
    parser.add_argument("--language", default="Chinese", help="Default language name")
    parser.add_argument("--default-ref", default="", help="Optional fallback reference WAV path")
    parser.add_argument("--default-ref-text", default="", help="Transcript matching --default-ref")
    parser.add_argument("--default-ref-text-file", default="", help="UTF-8 file containing --default-ref transcript")
    parser.add_argument("--temperature", type=float, default=0.65)
    parser.add_argument("--top-p", type=float, default=0.85)
    parser.add_argument("--top-k", type=int, default=35)
    parser.add_argument("--repetition-penalty", type=float, default=1.05)
    parser.add_argument("--skip-warmup", action="store_true", help="Skip startup CUDA Graph warmup")
    args = parser.parse_args()

    model_dir = Path(args.model_dir).expanduser().resolve()
    if not _is_valid_qwen3_model_dir(model_dir):
        raise SystemExit(f"Invalid Qwen3-TTS model directory: {model_dir}")

    models_root = Path(args.models_dir).expanduser().resolve() if args.models_dir else None
    models_map = _discover_models(model_dir, models_root)
    print(f"[qwen3-tts] Discovered models: {sorted(models_map.keys())}")

    default_ref_path = str(Path(args.default_ref).expanduser().resolve()) if args.default_ref else None
    default_ref_text = args.default_ref_text.strip()
    if not default_ref_text and args.default_ref_text_file:
        default_ref_text = Path(args.default_ref_text_file).read_text(encoding="utf-8").strip()

    dtype_map = {
        "bfloat16": torch.bfloat16,
        "float16": torch.float16,
        "float32": torch.float32,
    }
    dtype = dtype_map[args.dtype]

    initial_model = _load_and_warmup_model(
        model_dir=model_dir,
        device=args.device,
        dtype=dtype,
        attn=args.attn,
        skip_warmup=args.skip_warmup,
        default_ref_path=default_ref_path,
        default_ref_text=default_ref_text,
        language=args.language,
        temperature=args.temperature,
        top_p=args.top_p,
        top_k=args.top_k,
        rep_penalty=args.repetition_penalty,
    )

    with tempfile.TemporaryDirectory(prefix="tars-qwen3tts-refs-") as tmp_dir:
        app = create_app(
            initial_model=initial_model,
            initial_model_name=model_dir.name,
            models_map=models_map,
            device=args.device,
            dtype=dtype,
            attn=args.attn,
            skip_warmup=args.skip_warmup,
            cache_dir=Path(tmp_dir),
            default_ref_path=default_ref_path,
            default_ref_text=default_ref_text,
            default_language=args.language,
            default_temperature=args.temperature,
            default_top_p=args.top_p,
            default_top_k=args.top_k,
            default_rep_penalty=args.repetition_penalty,
        )
        print(f"[qwen3-tts] Ready on http://{args.host}:{args.port}")
        uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
