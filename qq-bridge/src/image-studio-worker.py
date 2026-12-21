#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""W60 image studio worker.

Reads one JSON object from stdin, performs a Pillow-only image operation, and
prints one JSON object to stdout. It never accepts a shell command line and
never resolves paths by itself: path sandboxing is enforced by image-studio.mjs.

Protocol:
  in : {action, inputPath, outputPath, region?, scale?, sharpen?, ops?}
  out: {ok, outPath, width, height, opsApplied, error}
"""
import json
import math
import os
import sys
import tempfile

try:
    from PIL import Image, ImageColor, ImageDraw, ImageFilter, ImageFont, ImageOps
except Exception as exc:  # pragma: no cover - dependency failure is reported as JSON
    print(json.dumps({"ok": False, "outPath": "", "width": 0, "height": 0, "opsApplied": [],
                      "error": "Pillow 未安装或无法加载：%s" % exc}, ensure_ascii=False))
    sys.exit(0)

MAX_SIDE = 4096
REGION_NAMES = {
    "top-left", "top", "top-right",
    "left", "center", "right",
    "bottom-left", "bottom", "bottom-right",
    "left-half", "right-half", "top-half", "bottom-half",
}


def clamp01(value, default=0.0):
    try:
        number = float(value)
    except Exception:
        number = default
    if not math.isfinite(number):
        number = default
    return max(0.0, min(1.0, number))


def overlap_margin(width, height):
    return max(8, int(round(min(width, height) * 0.06)))


def _clamp_box(box, width, height):
    x1, y1, x2, y2 = [float(v) for v in box]
    if x1 > x2:
        x1, x2 = x2, x1
    if y1 > y2:
        y1, y2 = y2, y1
    x1 = max(0, min(width, x1))
    x2 = max(0, min(width, x2))
    y1 = max(0, min(height, y1))
    y2 = max(0, min(height, y2))
    if x2 - x1 < 2 or y2 - y1 < 2:
        raise ValueError("裁剪区域为空（x1=%s y1=%s x2=%s y2=%s）" % (x1, y1, x2, y2))
    return (int(round(x1)), int(round(y1)), int(round(x2)), int(round(y2)))


def preset_box(name, width, height):
    m = overlap_margin(width, height)
    if name == "left-half":
        return (0.0, 0.0, width / 2.0 + m, float(height))
    if name == "right-half":
        return (width / 2.0 - m, 0.0, float(width), float(height))
    if name == "top-half":
        return (0.0, 0.0, float(width), height / 2.0 + m)
    if name == "bottom-half":
        return (0.0, height / 2.0 - m, float(width), float(height))
    third_w = width / 3.0
    third_h = height / 3.0
    columns = {
        "left": (0.0, third_w + m),
        "center": (third_w - m, 2 * third_w + m),
        "right": (2 * third_w - m, float(width)),
    }
    rows = {
        "top": (0.0, third_h + m),
        "center": (third_h - m, 2 * third_h + m),
        "bottom": (2 * third_h - m, float(height)),
    }
    if name in ("top-left", "left", "bottom-left"):
        x0, x1 = columns["left"]
    elif name == "center":
        x0, x1 = columns["center"]
    elif name in ("top", "bottom"):
        x0, x1 = 0.0, float(width)
    else:
        x0, x1 = columns["right"]
    if name in ("top-left", "top", "top-right"):
        y0, y1 = rows["top"]
    elif name == "center":
        y0, y1 = rows["center"]
    elif name in ("left", "right"):
        y0, y1 = 0.0, float(height)
    else:
        y0, y1 = rows["bottom"]
    return _clamp_box([x0, y0, x1, y1], width, height)


def parse_box(spec, width, height):
    """Accept [x1,y1,x2,y2] normalized, {x,y,w,h} pixels, or a nine-grid name."""
    if isinstance(spec, str):
        name = spec.strip().lower()
        if name not in REGION_NAMES:
            raise ValueError("未知九宫格区域：%s" % spec)
        return preset_box(name, width, height)
    if isinstance(spec, (list, tuple)):
        if len(spec) != 4:
            raise ValueError("区域数组必须是 4 元组 [x1,y1,x2,y2]")
        vals = [float(v) for v in spec]
        if any(v > 1.0 for v in vals):
            return _clamp_box(vals, width, height)
        return _clamp_box([
            clamp01(vals[0]) * width,
            clamp01(vals[1]) * height,
            clamp01(vals[2]) * width,
            clamp01(vals[3]) * height,
        ], width, height)
    if isinstance(spec, dict):
        if all(k in spec for k in ("x", "y", "w", "h")):
            x = float(spec.get("x", 0))
            y = float(spec.get("y", 0))
            w = float(spec.get("w", 0))
            h = float(spec.get("h", 0))
            return _clamp_box([x, y, x + w, y + h], width, height)
        if all(k in spec for k in ("x1", "y1", "x2", "y2")):
            return _clamp_box([spec["x1"], spec["y1"], spec["x2"], spec["y2"]], width, height)
    raise ValueError("无法识别的区域参数：%r" % (spec,))


def parse_point(spec, width, height):
    """Accept [nx,ny] normalized or {x,y} pixels."""
    if isinstance(spec, (list, tuple)) and len(spec) == 2:
        return (int(round(clamp01(spec[0]) * width)), int(round(clamp01(spec[1]) * height)))
    if isinstance(spec, dict) and "x" in spec and "y" in spec:
        px = int(round(float(spec["x"])))
        py = int(round(float(spec["y"])))
        return (max(0, min(width - 1, px)), max(0, min(height - 1, py)))
    raise ValueError("无法识别的坐标：%r" % (spec,))


def color_or(default, value):
    if value is None or str(value).strip() == "":
        return default
    try:
        return ImageColor.getrgb(str(value))
    except Exception:
        return default


def load_font(size):
    size = max(8, min(160, int(size)))
    windir = os.environ.get("WINDIR") or os.environ.get("SystemRoot") or r"C:\Windows"
    candidates = [
        os.path.join(windir, "Fonts", "msyh.ttc"),
        os.path.join(windir, "Fonts", "msyhbd.ttc"),
        os.path.join(windir, "Fonts", "simhei.ttf"),
        os.path.join(windir, "Fonts", "simsun.ttc"),
        os.path.join(windir, "Fonts", "arial.ttf"),
    ]
    for candidate in candidates:
        try:
            if os.path.isfile(candidate):
                return ImageFont.truetype(candidate, size)
        except Exception:
            continue
    try:
        return ImageFont.load_default(size=size)
    except Exception:
        return ImageFont.load_default()


def open_image(path):
    image = Image.open(path)
    image.load()
    image = ImageOps.exif_transpose(image)
    if image.mode not in ("RGB", "RGBA"):
        image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
    return image


def flatten(image):
    if image.mode == "RGBA":
        background = Image.new("RGB", image.size, (255, 255, 255))
        background.paste(image, mask=image.getchannel("A"))
        return background
    return image.convert("RGB")


def save_image(image, output_path):
    output_path = os.path.abspath(output_path)
    parent = os.path.dirname(output_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    ext = os.path.splitext(output_path)[1].lower()
    fd, tmp_path = tempfile.mkstemp(prefix="w60-", suffix=ext or ".png", dir=parent or None)
    os.close(fd)
    try:
        if ext == ".png":
            flatten(image).save(tmp_path, format="PNG", optimize=True)
        elif ext in (".webp",):
            flatten(image).save(tmp_path, format="WEBP", quality=92, method=4)
        else:
            flat = flatten(image)
            for q in (92, 85, 76, 65):
                flat.save(tmp_path, format="JPEG", quality=q, optimize=True)
                if os.path.getsize(tmp_path) <= 1_400_000:
                    break
        os.replace(tmp_path, output_path)
    finally:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except Exception:
            pass


def crop_image(image, box):
    return image.crop(box)


def resize_max_side(image, max_side):
    width, height = image.size
    longest = max(width, height)
    if longest <= 0:
        raise ValueError("图片尺寸非法")
    factor = float(max_side) / float(longest)
    if factor >= 1.0:
        return image
    return image.resize((max(1, int(round(width * factor))), max(1, int(round(height * factor))),
                         ), resample=Image.Resampling.LANCZOS)


def zoom_image(image, scale, sharpen):
    scale = float(scale)
    if not math.isfinite(scale) or scale <= 0:
        raise ValueError("scale 必须是正数")
    width, height = image.size
    longest = max(width, height)
    factor = min(scale, float(MAX_SIDE) / float(longest)) if longest else scale
    new_w = max(1, int(round(width * factor)))
    new_h = max(1, int(round(height * factor)))
    if max(new_w, new_h) > MAX_SIDE:
        shrink = MAX_SIDE / float(max(new_w, new_h))
        new_w = max(1, int(round(new_w * shrink)))
        new_h = max(1, int(round(new_h * shrink)))
    result = image if (new_w == width and new_h == height) else image.resize((new_w, new_h), resample=Image.Resampling.LANCZOS)
    if sharpen and factor > 1.0:
        result = result.filter(ImageFilter.UnsharpMask(radius=1.2, percent=80, threshold=2))
    return result


def draw_arrow(drawing, start, end, color, width):
    x1, y1 = start
    x2, y2 = end
    drawing.line((x1, y1, x2, y2), fill=color, width=max(1, int(width)))
    dx, dy = x2 - x1, y2 - y1
    length = math.hypot(dx, dy)
    if length < 1:
        return
    ux, uy = dx / length, dy / length
    head = max(8, int(width) * 3)
    left = (x2 - ux * head - uy * head * 0.55, y2 - uy * head + ux * head * 0.55)
    right = (x2 - ux * head + uy * head * 0.55, y2 - uy * head - ux * head * 0.55)
    drawing.polygon([(x2, y2), left, right], fill=color)


def apply_ops(image, ops):
    applied = []
    for index, op in enumerate(ops or []):
        if not isinstance(op, dict):
            raise ValueError("ops[%d] 不是对象" % index)
        kind = str(op.get("type") or op.get("op") or "").strip().lower()
        if not kind:
            raise ValueError("ops[%d] 缺少 type" % index)
        width, height = image.size

        if kind == "rotate":
            degrees = float(op.get("degrees", 0))
            if not math.isfinite(degrees):
                raise ValueError("rotate degrees 非法")
            normalized = degrees % 360.0
            if abs(normalized - 0.0) < 0.01:
                pass
            elif abs(normalized - 90.0) < 0.01:
                image = image.transpose(Image.Transpose.ROTATE_270)
            elif abs(normalized - 180.0) < 0.01:
                image = image.transpose(Image.Transpose.ROTATE_180)
            elif abs(normalized - 270.0) < 0.01:
                image = image.transpose(Image.Transpose.ROTATE_90)
            else:
                image = image.rotate(-normalized, resample=Image.Resampling.BICUBIC,
                                     expand=True, fillcolor=(255, 255, 255))
            applied.append("rotate(%g)" % degrees)

        elif kind == "resize":
            max_side = op.get("maxSide")
            target_w = op.get("width")
            target_h = op.get("height")
            if max_side is not None:
                image = resize_max_side(image, max(1, int(float(max_side))))
                applied.append("resize(maxSide=%d)" % int(float(max_side)))
            elif target_w is not None or target_h is not None:
                if target_w is not None and target_h is None:
                    ratio = float(target_w) / float(width)
                    target_h = int(round(height * ratio))
                if target_h is not None and target_w is None:
                    ratio = float(target_h) / float(height)
                    target_w = int(round(width * ratio))
                image = image.resize((max(1, int(float(target_w))), max(1, int(float(target_h))),
                                     ), resample=Image.Resampling.LANCZOS)
                applied.append("resize(%dx%d)" % (int(target_w), int(target_h)))
            else:
                raise ValueError("resize 需要 maxSide 或 width/height")

        elif kind == "rect":
            box_spec = op.get("box", op.get("region"))
            if box_spec is None:
                raise ValueError("rect 需要 box/region")
            box = parse_box(box_spec, *image.size)
            color = color_or((255, 45, 85), op.get("color"))
            line_width = max(1, int(float(op.get("width", 4))))
            drawing = ImageDraw.Draw(image)
            drawing.rectangle(box, outline=color, width=line_width)
            applied.append("rect")

        elif kind == "arrow":
            box_spec = op.get("box", op.get("region"))
            start_spec = op.get("from")
            end_spec = op.get("to")
            if start_spec is not None and end_spec is not None:
                start = parse_point(start_spec, *image.size)
                end = parse_point(end_spec, *image.size)
            elif box_spec is not None:
                x1, y1, x2, y2 = parse_box(box_spec, *image.size)
                start = (x1, (y1 + y2) // 2)
                end = ((x1 + x2) // 2, (y1 + y2) // 2)
            else:
                raise ValueError("arrow 需要 from/to 或 box")
            draw_arrow(ImageDraw.Draw(image), start, end,
                       color_or((255, 45, 85), op.get("color")),
                       max(1, int(float(op.get("width", 3)))))
            applied.append("arrow")

        elif kind in ("mosaic", "blur"):
            box_spec = op.get("box", op.get("region"))
            if box_spec is None:
                raise ValueError("%s 需要 box/region" % kind)
            box = parse_box(box_spec, *image.size)
            region = image.crop(box)
            if kind == "mosaic":
                block = max(3, int(float(op.get("blockSize", 12))))
                small = region.resize((max(1, region.width // block), max(1, region.height // block)),
                                     resample=Image.Resampling.BOX)
                region = small.resize(region.size, resample=Image.Resampling.NEAREST)
            else:
                radius = max(1.0, float(op.get("radius", 12)))
                region = region.filter(ImageFilter.GaussianBlur(radius=radius))
            image.paste(region, box)
            applied.append(kind)

        elif kind == "text":
            text = str(op.get("text") or "").strip()
            if not text:
                raise ValueError("text 内容为空")
            at_spec = op.get("at")
            if at_spec is not None:
                position = parse_point(at_spec, *image.size)
            elif op.get("box") is not None:
                position = (parse_box(op["box"], *image.size)[0], parse_box(op["box"], *image.size)[1])
            else:
                position = (16, 16)
            font = load_font(op.get("size", 28))
            drawing = ImageDraw.Draw(image)
            kwargs = {}
            try:
                bbox = drawing.textbbox(position, text, font=font)
                bg = op.get("bg")
                if bg is not None:
                    pad = max(4, int(float(op.get("padding", 6))))
                    drawing.rectangle((bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad),
                                     fill=color_or((0, 0, 0), bg))
            except Exception:
                pass
            drawing.text(position, text, font=font, fill=color_or((255, 45, 85), op.get("color")), **kwargs)
            applied.append("text")
        else:
            raise ValueError("不支持的 ops 类型：%s" % kind)
    return image, applied


def run(payload):
    action = str(payload.get("action") or "").strip().lower()
    input_path = os.path.abspath(str(payload.get("inputPath") or ""))
    output_path = os.path.abspath(str(payload.get("outputPath") or ""))
    if not input_path or not os.path.isfile(input_path):
        raise ValueError("输入图片不存在")
    if not output_path:
        raise ValueError("缺少 outputPath")
    if output_path == input_path:
        raise ValueError("输出路径不能与输入路径相同")

    image = open_image(input_path)
    applied = []
    box_spec = payload.get("region", payload.get("box"))

    if action == "info":
        output_path = input_path
    elif action == "crop":
        if box_spec is None:
            raise ValueError("crop 需要 region / box")
        image = crop_image(image, parse_box(box_spec, *image.size))
        applied = ["crop"]
    elif action == "zoom":
        scale = float(payload.get("scale", 2))
        if box_spec is not None:
            image = crop_image(image, parse_box(box_spec, *image.size))
            applied.append("crop")
        image = zoom_image(image, scale, bool(payload.get("sharpen", True)))
        applied.append("zoom(%gx)" % scale)
    elif action == "edit":
        ops = payload.get("ops")
        if not isinstance(ops, list) or not ops:
            raise ValueError("edit 需要非空 ops 数组")
        image, applied = apply_ops(image, ops)
    else:
        raise ValueError("未知 action：%s" % action)

    if action != "info":
        save_image(image, output_path)
    width, height = image.size
    return {"ok": True, "outPath": output_path, "width": width, "height": height,
            "opsApplied": applied, "error": ""}


def main():
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw or "{}")
        result = run(payload if isinstance(payload, dict) else {})
        print(json.dumps(result, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"ok": False, "outPath": "", "width": 0, "height": 0, "opsApplied": [],
                          "error": str(exc)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
