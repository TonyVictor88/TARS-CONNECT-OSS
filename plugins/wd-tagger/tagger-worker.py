#!/usr/bin/env python3
"""
WD Tagger v3 ONNX 常驻 JSONL Worker（STDIN/STDOUT 管道通信）。
复用 E:/APPS/PHP/python.exe 已安装的 Pillow / numpy / onnxruntime，零额外依赖。
"""
import base64
import csv
import hashlib
import io
import json
import os
import sys
import time
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import onnxruntime as ort
from PIL import Image


def compute_dhash(img: Image.Image) -> str:
    """计算 64-bit 感知差分哈希（hex 16 字符），用于抵抗 QQ 二次压缩。"""
    gray = img.convert("L").resize((9, 8), Image.Resampling.BILINEAR)
    pixels = np.asarray(gray, dtype=np.int16)
    diff = pixels[:, 1:] > pixels[:, :-1]
    bits = 0
    for b in diff.flatten():
        bits = (bits << 1) | int(bool(b))
    return f"{bits:016x}"


def extract_mid_frame(img: Image.Image) -> Image.Image:
    """动图（GIF/WebP）抽取中间帧，避开全黑或空白首帧。"""
    n_frames = getattr(img, "n_frames", 1)
    if isinstance(n_frames, int) and n_frames > 1:
        try:
            img.seek(n_frames // 2)
        except Exception:
            try:
                img.seek(0)
            except Exception:
                pass
    return img


def preprocess_wd_v3(img: Image.Image, target_size: int = 448) -> np.ndarray:
    """
    WD Tagger v3 标准预处理：
    RGBA 透明底贴纯白底 -> 等比缩放并居中填充至 448x448 -> 转 BGR float32 [0..255]。
    """
    img = extract_mid_frame(img)
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        rgba = img.convert("RGBA")
        canvas = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        canvas.alpha_composite(rgba)
        rgb = canvas.convert("RGB")
    else:
        rgb = img.convert("RGB")

    w, h = rgb.size
    max_dim = max(w, h, target_size)
    # 先居中贴到正方形白底，再缩放到 448x448
    pad_dim = max(w, h)
    square = Image.new("RGB", (pad_dim, pad_dim), (255, 255, 255))
    square.paste(rgb, ((pad_dim - w) // 2, (pad_dim - h) // 2))
    if pad_dim != target_size:
        resample = Image.Resampling.BICUBIC if pad_dim < target_size else Image.Resampling.LANCZOS
        square = square.resize((target_size, target_size), resample)

    arr = np.asarray(square, dtype=np.float32)
    # RGB -> BGR (keep 0..255 range for WD v3)
    bgr = arr[:, :, ::-1]
    return np.expand_dims(bgr, axis=0)


def load_tags(csv_path: str) -> List[Tuple[str, int]]:
    tags: List[Tuple[str, int]] = []
    with open(csv_path, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            name = (row.get("name") or "").strip()
            cat = int(row.get("category") or 0)
            tags.append((name, cat))
    return tags


def split_character_and_copyright(tag_name: str) -> Tuple[str, str]:
    """从 Danbooru character 标签（如 frieren_(sousou_no_frieren)）提取角色名与作品名。"""
    if tag_name.endswith(")") and "_(" in tag_name:
        idx = tag_name.rfind("_(")
        char_part = tag_name[:idx].strip()
        work_part = tag_name[idx + 2 : -1].strip()
        if char_part and work_part:
            return char_part, work_part
    return tag_name, ""


class TaggerEngine:
    def __init__(self, model_path: str, csv_path: str, device: str = "cpu") -> None:
        self.tags = load_tags(csv_path)
        available = ort.get_available_providers()
        if device == "cuda":
            providers = [p for p in ("CUDAExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider") if p in available]
        elif device == "auto":
            providers = [p for p in ("CUDAExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider") if p in available]
        else:
            providers = ["CPUExecutionProvider"]

        sess_opts = ort.SessionOptions()
        sess_opts.inter_op_num_threads = 2
        sess_opts.intra_op_num_threads = 4
        try:
            self.session = ort.InferenceSession(model_path, sess_options=sess_opts, providers=providers)
        except Exception:
            self.session = ort.InferenceSession(model_path, sess_options=sess_opts, providers=["CPUExecutionProvider"])

        self.provider_used = (self.session.get_providers() or ["CPUExecutionProvider"])[0]
        inp = self.session.get_inputs()[0]
        self.input_name = inp.name
        shape = inp.shape
        self.target_size = int(shape[1]) if len(shape) >= 3 and isinstance(shape[1], int) and shape[1] > 0 else 448
        self.output_name = self.session.get_outputs()[0].name

    def tag_image(
        self,
        raw_bytes: bytes,
        char_thresh: float = 0.65,
        gen_thresh: float = 0.45,
        max_general: int = 8,
    ) -> Dict[str, Any]:
        t0 = time.perf_counter()
        sha256 = hashlib.sha256(raw_bytes).hexdigest()
        img = Image.open(io.BytesIO(raw_bytes))
        dhash = compute_dhash(img)
        tensor = preprocess_wd_v3(img, self.target_size)
        probs = self.session.run([self.output_name], {self.input_name: tensor})[0][0]

        characters: List[Dict[str, Any]] = []
        copyrights: Dict[str, float] = {}
        generals: List[Dict[str, Any]] = []
        rating = ""
        best_rating_score = -1.0

        for i, score_val in enumerate(probs):
            if i >= len(self.tags):
                break
            name, cat = self.tags[i]
            score = float(score_val)
            if cat == 9:
                if score > best_rating_score:
                    best_rating_score = score
                    rating = name
            elif cat == 4 and score >= 0.35:
                char_name, work_name = split_character_and_copyright(name)
                characters.append({"name": char_name, "raw": name, "work": work_name, "score": round(score, 4)})
                if work_name and score > copyrights.get(work_name, 0.0):
                    copyrights[work_name] = round(score, 4)
            elif cat == 0 and score >= 0.30:
                generals.append({"name": name, "score": round(score, 4)})

        characters.sort(key=lambda x: x["score"], reverse=True)
        generals.sort(key=lambda x: x["score"], reverse=True)
        copyright_list = [
            {"name": k, "score": v}
            for k, v in sorted(copyrights.items(), key=lambda kv: kv[1], reverse=True)
        ]

        elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)
        return {
            "sha256": sha256,
            "dhash": dhash,
            "provider": self.provider_used,
            "elapsedMs": elapsed_ms,
            "rating": rating,
            "rawCharacters": characters[:10],
            "rawCopyrights": copyright_list[:6],
            "rawGenerals": generals[:24],
            "characters": [c for c in characters if c["score"] >= char_thresh][:5],
            "copyrights": [c for c in copyright_list if c["score"] >= char_thresh][:3],
            "generals": [g for g in generals if g["score"] >= gen_thresh][:max_general],
        }


def main() -> None:
    model_path = os.environ.get("WD_TAGGER_MODEL_PATH", "").strip()
    csv_path = os.environ.get("WD_TAGGER_CSV_PATH", "").strip()
    device = os.environ.get("WD_TAGGER_DEVICE", "cpu").strip().lower() or "cpu"

    if not model_path or not os.path.isfile(model_path) or not csv_path or not os.path.isfile(csv_path):
        sys.stdout.write(json.dumps({"ok": False, "ready": False, "error": "model_or_csv_missing"}) + "\n")
        sys.stdout.flush()
        sys.exit(1)

    engine = TaggerEngine(model_path, csv_path, device)
    sys.stdout.write(json.dumps({"ok": True, "ready": True, "provider": engine.provider_used, "tagsCount": len(engine.tags)}) + "\n")
    sys.stdout.flush()

    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue
        req_id: Optional[str] = None
        try:
            req = json.loads(raw)
            req_id = req.get("id")
            op = req.get("op", "tag")
            if op == "ping":
                resp = {"id": req_id, "ok": True, "pong": True, "provider": engine.provider_used}
            elif op == "shutdown":
                resp = {"id": req_id, "ok": True, "bye": True}
                sys.stdout.write(json.dumps(resp) + "\n")
                sys.stdout.flush()
                break
            elif op == "tag":
                img_path = req.get("imagePath")
                img_b64 = req.get("imageBase64")
                if isinstance(img_path, str) and img_path:
                    with open(img_path, "rb") as f:
                        data = f.read()
                elif isinstance(img_b64, str) and img_b64:
                    data = base64.b64decode(img_b64)
                else:
                    raise ValueError("missing imagePath or imageBase64")
                res = engine.tag_image(
                    data,
                    char_thresh=float(req.get("characterThreshold", 0.65)),
                    gen_thresh=float(req.get("generalThreshold", 0.45)),
                    max_general=int(req.get("maxGeneral", 6)),
                )
                resp = {"id": req_id, "ok": True, "result": res}
            else:
                resp = {"id": req_id, "ok": False, "error": f"unknown_op:{op}"}
        except Exception as exc:
            resp = {"id": req_id, "ok": False, "error": str(exc)}
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
