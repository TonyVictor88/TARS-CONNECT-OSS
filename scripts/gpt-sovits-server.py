#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""
Lightweight local HTTP sidecar for GPT-SoVITS v2Pro checkpoints.
Matches the exact TARS sidecar contract (/health, /models, /v1/models/switch,
/v1/audio/speech) so users can hot-switch trained voice weights right from #tts.

Usage:
  CUDA_VISIBLE_DEVICES=1 python scripts/gpt-sovits-server.py \
      --gsv-dir /path/to/GPT-SoVITS \
      --output-dir /path/to/voice-lab/output \
      --default-model <model-name> \
      --default-ref /path/to/ref.wav \
      --default-ref-text "参考音频对应台词。" \
      --port 9880
"""

from __future__ import annotations

import argparse
import hashlib
import io
import os
import re
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path
from typing import Optional

import numpy as np
import soundfile as sf
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response


def _epoch_num(name: str) -> int:
    m = re.search(r"[-_]e(\d+)", name)
    return int(m.group(1)) if m else 0


def _discover_gsv_models(output_dir: Path) -> dict[str, tuple[str, str]]:
    """Discover (gpt_ckpt, sovits_pth) pairs under output_dir/<model>/logs_s1 + logs_s2_*."""
    found: dict[str, tuple[str, str]] = {}
    if not output_dir.is_dir():
        return found
    for entry in sorted(output_dir.iterdir(), key=lambda p: p.name.lower()):
        if not entry.is_dir():
            continue
        s1_dir = entry / "logs_s1"
        s2_dirs = sorted(entry.glob("logs_s2_*"))
        if not s1_dir.is_dir() or not s2_dirs:
            continue
        ckpts = sorted(s1_dir.glob("*.ckpt"), key=lambda p: (_epoch_num(p.stem), p.name))
        pths = sorted(
            [p for p in s2_dirs[0].glob("*.pth") if not p.name.startswith(("D_", "G_"))],
            key=lambda p: (_epoch_num(p.stem), p.name),
        )
        if not ckpts or not pths:
            continue
        # Prefer middle-high epoch (more stable than raw final epoch) when multiple exist.
        pick_ckpt = ckpts[min(len(ckpts) - 1, max(0, len(ckpts) // 2))]
        pick_pth = pths[min(len(pths) - 1, max(0, len(pths) // 2))]
        found[entry.name] = (str(pick_ckpt), str(pick_pth))
    return found


def _build_label(model_id: str) -> str:
    return model_id


def _samples_to_wav_bytes(samples: np.ndarray, sample_rate: int) -> bytes:
    arr = np.asarray(samples, dtype=np.float32)
    if arr.ndim > 1:
        arr = arr.mean(axis=1)
    if arr.size and (np.max(np.abs(arr)) > 1.5):
        arr = arr / 32768.0
    arr = np.clip(arr, -1.0, 1.0)
    pcm16 = (arr * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def _detect_lang(text: str) -> str:
    has_ascii = any(("a" <= ch.lower() <= "z") for ch in text)
    return "中英混合" if has_ascii else "中文"


def _normalize_ref_wav(raw_bytes: bytes, dest_path: Path) -> None:
    samples, sr = sf.read(io.BytesIO(raw_bytes), dtype="float32")
    if samples.ndim > 1:
        samples = samples.mean(axis=1)
    if samples.size == 0:
        raise ValueError("ref_audio_empty")
    sf.write(str(dest_path), np.ascontiguousarray(samples, dtype=np.float32), int(sr))


def main() -> None:
    parser = argparse.ArgumentParser(description="TARS GPT-SoVITS v2Pro Switchable HTTP Server")
    parser.add_argument("--gsv-dir", required=True, help="Installed GPT-SoVITS repository directory")
    parser.add_argument("--output-dir", required=True, help="Directory holding trained model subfolders")
    parser.add_argument("--default-model", default="", help="Initial model folder name (auto-picks first discovered if omitted)")
    parser.add_argument("--default-ref", default="", help="Optional fallback reference WAV path")
    parser.add_argument("--default-ref-text", default="", help="Transcript matching --default-ref")
    parser.add_argument("--default-ref-text-file", default="", help="UTF-8 file with --default-ref transcript")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=9880)
    parser.add_argument("--temperature", type=float, default=0.60)
    parser.add_argument("--top-p", type=float, default=0.65)
    parser.add_argument("--top-k", type=int, default=15)
    args = parser.parse_args()

    gsv_dir = Path(args.gsv_dir).expanduser().resolve()
    output_dir = Path(args.output_dir).expanduser().resolve()
    models_map = _discover_gsv_models(output_dir)
    if not models_map:
        raise SystemExit(f"No GPT-SoVITS (ckpt, pth) pairs found in: {output_dir}")

    active_name = args.default_model if args.default_model in models_map else sorted(models_map.keys())[0]
    default_ref_path = str(Path(args.default_ref).expanduser().resolve()) if args.default_ref else None
    default_ref_text = args.default_ref_text.strip()
    if not default_ref_text and args.default_ref_text_file:
        default_ref_text = Path(args.default_ref_text_file).read_text(encoding="utf-8").strip()

    sys.path.insert(0, str(gsv_dir))
    sys.path.insert(0, str(gsv_dir / "GPT_SoVITS"))
    os.chdir(str(gsv_dir))

    from GPT_SoVITS.inference_webui import (  # type: ignore[import-not-found]
        change_gpt_weights,
        change_sovits_weights,
        get_tts_wav,
    )

    gpt_p, s2_p = models_map[active_name]
    print(f"[gpt-sovits] Discovered models: {sorted(models_map.keys())}")
    print(f"[gpt-sovits] Loading initial model {active_name}: {gpt_p} | {s2_p}")
    change_gpt_weights(gpt_path=gpt_p)
    change_sovits_weights(sovits_path=s2_p)

    app = FastAPI(title="TARS GPT-SoVITS Switchable Local Sidecar")
    lock = threading.Lock()
    ref_cache: dict[str, str] = {}
    state = {"active": active_name, "sample_rate": 32000, "switching": False}

    def _models_payload() -> dict[str, object]:
        cur = str(state["active"])
        return {
            "ok": True,
            "active": cur,
            "switching": bool(state["switching"]),
            "models": [
                {"id": mid, "label": _build_label(mid), "active": mid == cur}
                for mid in sorted(models_map.keys())
            ],
        }

    with tempfile.TemporaryDirectory(prefix="tars-gsv-refs-") as tmp_dir:
        cache_dir = Path(tmp_dir)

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

        @app.get("/health")
        def health() -> JSONResponse:
            return JSONResponse(
                {
                    "status": "loading" if state["switching"] else "ok",
                    "engine": "gpt-sovits",
                    "provider": "cuda",
                    "model": str(state["active"]),
                    "available_models": sorted(models_map.keys()),
                    "sample_rate": int(state["sample_rate"]),
                },
                status_code=503 if state["switching"] else 200,
            )

        @app.get("/models")
        def list_models() -> JSONResponse:
            return JSONResponse(_models_payload())

        @app.post("/v1/models/switch")
        async def switch_model(request: Request) -> JSONResponse:
            body = await request.json()
            target = str((body or {}).get("model") or "").strip()
            if target not in models_map:
                raise HTTPException(status_code=404, detail=f"model_not_found: {target}")
            with lock:
                if target == state["active"]:
                    return JSONResponse({"ok": True, "switched": False, "active": target, "loadMs": 0})
                state["switching"] = True
                t0 = time.perf_counter()
                try:
                    gp, sp = models_map[target]
                    change_gpt_weights(gpt_path=gp)
                    change_sovits_weights(sovits_path=sp)
                    state["active"] = target
                    return JSONResponse(
                        {
                            "ok": True,
                            "switched": True,
                            "active": target,
                            "loadMs": int((time.perf_counter() - t0) * 1000),
                            "models": _models_payload()["models"],
                        }
                    )
                finally:
                    state["switching"] = False

        @app.post("/v1/audio/speech")
        async def synthesize(request: Request) -> Response:
            ct = (request.headers.get("content-type") or "").lower()
            raw_ref: Optional[bytes] = None
            ref_text = ""
            text = ""
            speed = 1.0
            if "multipart/form-data" in ct or "application/x-www-form-urlencoded" in ct:
                form = await request.form()
                text = str(form.get("text") or form.get("input") or "").strip()
                ref_text = str(form.get("ref_text") or "").strip()
                try:
                    speed = max(0.5, min(2.0, float(form.get("speed") or 1.0)))
                except (TypeError, ValueError):
                    speed = 1.0
                up = form.get("ref_audio")
                if up is not None and hasattr(up, "read"):
                    raw_ref = await up.read()  # type: ignore[union-attr]
            else:
                body = await request.json()
                text = str((body or {}).get("text") or (body or {}).get("input") or "").strip()
                ref_text = str((body or {}).get("ref_text") or "").strip()
                try:
                    speed = max(0.5, min(2.0, float((body or {}).get("speed") or 1.0)))
                except (TypeError, ValueError):
                    speed = 1.0

            if not text:
                raise HTTPException(status_code=400, detail="text_empty")
            ref_path, resolved_ref_text = _resolve_ref(raw_ref, ref_text)
            text_lang = _detect_lang(text)
            t0 = time.perf_counter()
            with lock:
                res = list(
                    get_tts_wav(
                        ref_wav_path=ref_path,
                        prompt_text=resolved_ref_text,
                        prompt_language="中文",
                        text=text,
                        text_language=text_lang,
                        how_to_cut="不切",
                        top_k=args.top_k,
                        top_p=args.top_p,
                        temperature=args.temperature,
                        speed=speed,
                    )
                )
            elapsed_ms = int((time.perf_counter() - t0) * 1000)
            if not res:
                raise HTTPException(status_code=502, detail="empty_audio")
            sr, wav = res[-1]
            state["sample_rate"] = int(sr)
            wav_bytes = _samples_to_wav_bytes(np.asarray(wav), int(sr))
            dur = len(wav) / max(1, int(sr))
            return Response(
                content=wav_bytes,
                media_type="audio/wav",
                headers={
                    "X-Sample-Rate": str(int(sr)),
                    "X-Model": str(state["active"]),
                    "X-Elapsed-Ms": str(elapsed_ms),
                    "X-Audio-Sec": f"{dur:.2f}",
                    "X-RTF": f"{(elapsed_ms/1000.0)/max(0.01,dur):.3f}",
                },
            )

        print(f"[gpt-sovits] Ready on http://{args.host}:{args.port} (active={active_name})")
        uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
