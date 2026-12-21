"""W253-A · Background dual-mode input driver (Win32 Touch Injection + PostMessageW fallback)."""

from __future__ import annotations

import ctypes
import sys
import time
from typing import Any, Iterable, Sequence

PT_TOUCH = 2
TOUCH_FEEDBACK_DEFAULT = 0x1

TOUCH_MASK_CONTACTAREA = 0x00000001
TOUCH_MASK_ORIENTATION = 0x00000002
TOUCH_MASK_PRESSURE = 0x00000004

POINTER_FLAG_NONE = 0x00000000
POINTER_FLAG_INRANGE = 0x00000002
POINTER_FLAG_INCONTACT = 0x00000004
POINTER_FLAG_DOWN = 0x00010000
POINTER_FLAG_UP = 0x00040000

WM_KEYDOWN = 0x0100
WM_KEYUP = 0x0101
WM_MOUSEMOVE = 0x0200
WM_LBUTTONDOWN = 0x0201
WM_LBUTTONUP = 0x0202
WM_RBUTTONDOWN = 0x0204
WM_RBUTTONUP = 0x0205

MK_LBUTTON = 0x0001
MK_RBUTTON = 0x0002


class POINT(ctypes.Structure):
    _fields_ = [
        ("x", ctypes.c_long),
        ("y", ctypes.c_long),
    ]


class RECT(ctypes.Structure):
    _fields_ = [
        ("left", ctypes.c_long),
        ("top", ctypes.c_long),
        ("right", ctypes.c_long),
        ("bottom", ctypes.c_long),
    ]


class POINTER_INFO(ctypes.Structure):
    _fields_ = [
        ("pointerType", ctypes.c_uint32),
        ("pointerId", ctypes.c_uint32),
        ("frameId", ctypes.c_uint32),
        ("pointerFlags", ctypes.c_uint32),
        ("sourceDevice", ctypes.c_void_p),
        ("hwndTarget", ctypes.c_void_p),
        ("ptPixelLocation", POINT),
        ("ptHimetricLocation", POINT),
        ("ptPixelLocationRaw", POINT),
        ("ptHimetricLocationRaw", POINT),
        ("dwTime", ctypes.c_uint32),
        ("historyCount", ctypes.c_uint32),
        ("InputData", ctypes.c_int32),
        ("dwKeyStates", ctypes.c_uint32),
        ("PerformanceCount", ctypes.c_uint64),
        ("ButtonChangeType", ctypes.c_int32),
    ]


class POINTER_TOUCH_INFO(ctypes.Structure):
    _fields_ = [
        ("pointerInfo", POINTER_INFO),
        ("touchFlags", ctypes.c_uint32),
        ("touchMask", ctypes.c_uint32),
        ("rcContact", RECT),
        ("rcContactRaw", RECT),
        ("orientation", ctypes.c_uint32),
        ("pressure", ctypes.c_uint32),
    ]


def _build_vk_map() -> dict[str, int]:
    vk: dict[str, int] = {
        "SPACE": 0x20,
        "ENTER": 0x0D,
        "RETURN": 0x0D,
        "ESC": 0x1B,
        "ESCAPE": 0x1B,
        "TAB": 0x09,
        "SHIFT": 0x10,
        "CTRL": 0x11,
        "CONTROL": 0x11,
        "ALT": 0x12,
        "MENU": 0x12,
        "LEFT": 0x25,
        "UP": 0x26,
        "RIGHT": 0x27,
        "DOWN": 0x28,
    }
    for code in range(ord("A"), ord("Z") + 1):
        vk[chr(code)] = code
    for code in range(ord("0"), ord("9") + 1):
        vk[chr(code)] = code
    for n in range(1, 13):
        vk[f"F{n}"] = 0x6F + n
    return vk


VK_MAP: dict[str, int] = _build_vk_map()


def _make_lparam(client_x: int, client_y: int) -> int:
    return ((int(client_y) & 0xFFFF) << 16) | (int(client_x) & 0xFFFF)


def _extract_xy(abs_pos: Any) -> tuple[float, float] | None:
    if isinstance(abs_pos, dict):
        if "nx" in abs_pos and "ny" in abs_pos:
            return float(abs_pos["nx"]), float(abs_pos["ny"])
        if "x" in abs_pos and "y" in abs_pos:
            return float(abs_pos["x"]), float(abs_pos["y"])
        return None
    if isinstance(abs_pos, (list, tuple)) and len(abs_pos) >= 2:
        return float(abs_pos[0]), float(abs_pos[1])
    return None


class DualBgDriver:
    """Background dual-mode input driver: Win32 Touch Injection with PostMessageW fallback."""

    def __init__(self, user32: Any = None) -> None:
        if user32 is None and sys.platform == "win32":
            self._user32: Any = getattr(ctypes, "windll").user32
        else:
            self._user32 = user32
        self._touch_initialized: bool = False
        self._touch_failed: bool = False

    def ensure_touch_ready(self) -> bool:
        if self._touch_initialized:
            return True
        if self._touch_failed or self._user32 is None:
            return False
        init_fn = getattr(self._user32, "InitializeTouchInjection", None)
        if init_fn is None:
            self._touch_failed = True
            return False
        try:
            ok = bool(init_fn(10, TOUCH_FEEDBACK_DEFAULT))
        except Exception:
            ok = False
        if ok:
            self._touch_initialized = True
        else:
            self._touch_failed = True
        return ok

    def inject_touch_tap(self, x: int, y: int, hold_ms: int = 25) -> bool:
        if not self.ensure_touch_ready() or self._user32 is None:
            return False
        inject_fn = getattr(self._user32, "InjectTouchInput", None)
        if inject_fn is None:
            return False

        ix = int(x)
        iy = int(y)
        info = POINTER_TOUCH_INFO()
        info.pointerInfo.pointerType = PT_TOUCH
        info.pointerInfo.pointerId = 0
        info.pointerInfo.ptPixelLocation = POINT(ix, iy)
        info.pointerInfo.pointerFlags = (
            POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT
        )
        info.touchFlags = 0
        info.touchMask = (
            TOUCH_MASK_CONTACTAREA | TOUCH_MASK_ORIENTATION | TOUCH_MASK_PRESSURE
        )
        info.rcContact = RECT(ix - 2, iy - 2, ix + 2, iy + 2)
        info.orientation = 90
        info.pressure = 32000

        try:
            if not bool(inject_fn(1, ctypes.byref(info))):
                return False
            if hold_ms > 0:
                time.sleep(hold_ms / 1000.0)
            info.pointerInfo.pointerFlags = POINTER_FLAG_UP
            return bool(inject_fn(1, ctypes.byref(info)))
        except Exception:
            return False

    def post_mouse(
        self,
        hwnd: int,
        client_x: int,
        client_y: int,
        buttons: Sequence[str],
    ) -> bool:
        if self._user32 is None or not hwnd:
            return False
        post_fn = getattr(self._user32, "PostMessageW", None)
        if post_fn is None:
            return False

        lparam = _make_lparam(client_x, client_y)
        norm_buttons = [str(b).strip().lower() for b in (buttons or []) if str(b).strip()]
        try:
            ok = bool(post_fn(int(hwnd), WM_MOUSEMOVE, 0, lparam))
            for btn in norm_buttons:
                if btn in ("left", "l", "lmb", "lbutton", "primary"):
                    ok = bool(post_fn(int(hwnd), WM_LBUTTONDOWN, MK_LBUTTON, lparam)) and ok
                    ok = bool(post_fn(int(hwnd), WM_LBUTTONUP, 0, lparam)) and ok
                elif btn in ("right", "r", "rmb", "rbutton", "secondary"):
                    ok = bool(post_fn(int(hwnd), WM_RBUTTONDOWN, MK_RBUTTON, lparam)) and ok
                    ok = bool(post_fn(int(hwnd), WM_RBUTTONUP, 0, lparam)) and ok
            return ok
        except Exception:
            return False

    def post_key(self, hwnd: int, key_name: str, down: bool) -> bool:
        if self._user32 is None or not hwnd:
            return False
        post_fn = getattr(self._user32, "PostMessageW", None)
        if post_fn is None:
            return False

        vk = VK_MAP.get(str(key_name or "").strip().upper())
        if vk is None:
            return False
        msg = WM_KEYDOWN if down else WM_KEYUP
        try:
            return bool(post_fn(int(hwnd), msg, vk, 1))
        except Exception:
            return False

    def apply_chunk(
        self,
        hwnd: int,
        rect: tuple[int, int, int, int],
        chunk: dict[str, Any],
        prev_held: set[str],
    ) -> set[str]:
        left, top, width, height = (int(rect[0]), int(rect[1]), int(rect[2]), int(rect[3]))
        safe_w = max(1, width)
        safe_h = max(1, height)

        mouse_mode = str(chunk.get("mouseMode") or "").strip().lower()
        abs_pos = _extract_xy(chunk.get("absPos"))
        raw_buttons = chunk.get("mouseButtons")
        buttons: list[str] = (
            [str(b).strip().lower() for b in raw_buttons if str(b).strip()]
            if isinstance(raw_buttons, (list, tuple))
            else []
        )

        if mouse_mode == "abs" and abs_pos is not None:
            ax, ay = abs_pos
            if 0.0 <= ax <= 1.0 and 0.0 <= ay <= 1.0:
                cx = int(round(ax * safe_w))
                cy = int(round(ay * safe_h))
                sx = left + cx
                sy = top + cy
            else:
                sx = int(round(ax))
                sy = int(round(ay))
                cx = sx - left
                cy = sy - top

            if buttons:
                if not self.inject_touch_tap(sx, sy):
                    self.post_mouse(hwnd, cx, cy, buttons)
            else:
                self.post_mouse(hwnd, cx, cy, [])

        raw_hold = chunk.get("keysHold")
        next_held: set[str] = (
            {str(k).strip().upper() for k in raw_hold if str(k).strip()}
            if isinstance(raw_hold, Iterable) and not isinstance(raw_hold, (str, bytes))
            else set()
        )
        prev_norm = {str(k).strip().upper() for k in (prev_held or set()) if str(k).strip()}

        for key in sorted(prev_norm - next_held):
            self.post_key(hwnd, key, False)
        for key in sorted(next_held - prev_norm):
            self.post_key(hwnd, key, True)

        raw_tap = chunk.get("keysTap")
        if isinstance(raw_tap, Iterable) and not isinstance(raw_tap, (str, bytes)):
            for key in raw_tap:
                key_str = str(key).strip().upper()
                if not key_str:
                    continue
                self.post_key(hwnd, key_str, True)
                self.post_key(hwnd, key_str, False)

        return next_held
