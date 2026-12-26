#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""
Lightweight local HTTP sidecar for k2-fsa ZipVoice-Distill via sherpa-onnx.
Zero GPU VRAM in CPU mode; reuses TARS refs.json 4-7s reference audio for zero-shot
Chinese/English voice cloning.

Usage:
  pip install sherpa-onnx fastapi uvicorn python-multipart soundfile numpy
  python scripts/zipvoice-server.py --model-dir /path/to/sherpa-onnx-zipvoice-distill-int8-zh-en-emilia --port 9886
"""

from __future__ import annotations

import argparse
import io
import os
import threading
import time
import wave
from pathlib import Path
from typing import Optional

import numpy as np
import soundfile as sf
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import JSONResponse, Response

try:
    import sherpa_onnx
except ImportError as exc:  # pragma: no cover - runtime dependency check
    raise SystemExit(
        "Missing sherpa-onnx. Install with: pip install sherpa-onnx fastapi uvicorn python-multipart soundfile numpy"
    ) from exc


def _pick_file(model_dir: Path, candidates: list[str]) -> str:
    for name in candidates:
        p = model_dir / name
        if p.is_file():
            return str(p)
    return ""


def build_zipvoice_tts(model_dir: Path, provider: str, num_threads: int) -> "sherpa_onnx.OfflineTts":
    encoder = _pick_file(model_dir, ["encoder-epoch-20-avg-1.int8.onnx", "encoder.int8.onnx", "encoder.onnx"])
    decoder = _pick_file(model_dir, ["decoder-epoch-20-avg-1.int8.onnx", "decoder.int8.onnx", "decoder.onnx"])
    vocoder = _pick_file(model_dir, ["vocos_24khz.onnx", "vocoder.onnx"])
    tokens = _pick_file(model_dir, ["tokens.txt"])
    lexicon = _pick_file(model_dir, ["lexicon.txt"])
    data_dir = "" if lexicon else (str(model_dir / "espeak-ng-data") if (model_dir / "espeak-ng-data").is_dir() else "")

    if not (encoder and decoder and vocoder and tokens):
        raise FileNotFoundError(
            f"Incomplete ZipVoice ONNX directory: {model_dir} "
            f"(need encoder/decoder/vocoder/tokens.txt)"
        )

    zipvoice_cfg = sherpa_onnx.OfflineTtsZipvoiceModelConfig(
        tokens=tokens,
        encoder=encoder,
        decoder=decoder,
        vocoder=vocoder,
        data_dir=data_dir,
        lexicon=lexicon,
        feat_scale=0.1,
        t_shift=0.5,
        target_rms=0.1,
        guidance_scale=1.0,
    )
    model_cfg = sherpa_onnx.OfflineTtsModelConfig(
        zipvoice=zipvoice_cfg,
        provider=provider,
        num_threads=max(1, num_threads),
        debug=False,
    )
    tts_cfg = sherpa_onnx.OfflineTtsConfig(model=model_cfg, max_num_sentences=1)
    if not tts_cfg.validate():
        raise ValueError("Invalid OfflineTtsConfig for ZipVoice")
    return sherpa_onnx.OfflineTts(tts_cfg)


def _decode_ref_audio(raw: bytes) -> tuple[np.ndarray, int]:
    samples, sr = sf.read(io.BytesIO(raw), dtype="float32")
    if samples.ndim > 1:
        samples = samples.mean(axis=1)
    return np.ascontiguousarray(samples, dtype=np.float32), int(sr)


def _samples_to_wav_bytes(samples: list[float] | np.ndarray, sample_rate: int) -> bytes:
    arr = np.asarray(samples, dtype=np.float32)
    arr = np.clip(arr, -1.0, 1.0)
    pcm16 = (arr * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def create_app(tts: "sherpa_onnx.OfflineTts", default_steps: int, provider_name: str) -> FastAPI:
    app = FastAPI(title="TARS ZipVoice-Distill Local Sidecar")
    lock = threading.Lock()

    @app.get("/health")
    def health() -> JSONResponse:
        return JSONResponse(
            {
                "status": "ok",
                "engine": "zipvoice-sherpa",
                "provider": provider_name,
                "sample_rate": int(tts.sample_rate),
                "default_steps": default_steps,
            }
        )

    @app.post("/v1/audio/speech")
    async def synthesize(
        text: str = Form(...),
        ref_audio: UploadFile = File(...),
        ref_text: str = Form(""),
        speed: float = Form(1.0),
        num_steps: Optional[int] = Form(None),
    ) -> Response:
        clean_text = text.strip()
        if not clean_text:
            raise HTTPException(status_code=400, detail="text_empty")
        raw_ref = await ref_audio.read()
        if not raw_ref:
            raise HTTPException(status_code=400, detail="ref_audio_empty")

        try:
            ref_samples, ref_sr = _decode_ref_audio(raw_ref)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"bad_ref_audio: {exc}") from exc

        steps = max(2, min(16, int(num_steps or default_steps)))
        spd = max(0.5, min(2.0, float(speed or 1.0)))

        t0 = time.perf_counter()
        with lock:
            gen_cfg = sherpa_onnx.GenerationConfig()
            gen_cfg.speed = spd
            gen_cfg.num_steps = steps
            gen_cfg.reference_audio = ref_samples.tolist()
            gen_cfg.reference_sample_rate = ref_sr
            gen_cfg.reference_text = ref_text.strip()
            audio = tts.generate(clean_text, gen_cfg)
        elapsed_ms = int((time.perf_counter() - t0) * 1000)

        if not audio.samples:
            raise HTTPException(status_code=502, detail="empty_audio")
        wav_bytes = _samples_to_wav_bytes(audio.samples, int(audio.sample_rate))
        dur = len(audio.samples) / max(1, int(audio.sample_rate))
        rtf = (elapsed_ms / 1000.0) / max(0.01, dur)
        return Response(
            content=wav_bytes,
            media_type="audio/wav",
            headers={
                "X-Sample-Rate": str(int(audio.sample_rate)),
                "X-Elapsed-Ms": str(elapsed_ms),
                "X-RTF": f"{rtf:.3f}",
            },
        )

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="TARS ZipVoice-Distill (sherpa-onnx) HTTP Server")
    parser.add_argument("--model-dir", required=True, help="Directory containing ZipVoice ONNX files")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (loopback recommended)")
    parser.add_argument("--port", type=int, default=9886, help="Bind port (default 9886)")
    parser.add_argument("--provider", default="cpu", choices=["cpu", "cuda"], help="ONNX Runtime provider")
    parser.add_argument("--num-threads", type=int, default=max(2, (os.cpu_count() or 4) // 2))
    parser.add_argument("--num-steps", type=int, default=4, help="Flow-matching steps (4 for ZipVoice-Distill)")
    args = parser.parse_args()

    model_dir = Path(args.model_dir).expanduser().resolve()
    print(f"[zipvoice] Loading ONNX model from {model_dir} (provider={args.provider}, threads={args.num_threads})...")
    tts = build_zipvoice_tts(model_dir, args.provider, args.num_threads)
    print(f"[zipvoice] Ready on http://{args.host}:{args.port} (sample_rate={tts.sample_rate})")
    app = create_app(tts, args.num_steps, args.provider)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
