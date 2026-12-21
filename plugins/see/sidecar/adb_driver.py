"""W255-B · ADB driver turning the Android box into VIVIAN's isolated physical phone."""

from __future__ import annotations

import os
import subprocess
from typing import Any, Callable, Iterable, Sequence

ANDROID_KEYCODE_MAP: dict[str, int] = {
    "HOME": 3,
    "BACK": 4,
    "ESC": 4,
    "ESCAPE": 4,
    "UP": 19,
    "DOWN": 20,
    "LEFT": 21,
    "RIGHT": 22,
    "SPACE": 62,
    "ENTER": 66,
    "RETURN": 66,
    "TAB": 61,
    "DEL": 67,
    "BACKSPACE": 67,
}


class AdbPhoneDriver:
    """Stateless ADB wrapper with injectable command runner for offline testing."""

    def __init__(
        self,
        adb_bin: str | None = None,
        serial: str | None = None,
        runner: Callable[..., Any] | None = None,
    ) -> None:
        self.adb_bin = (adb_bin or os.environ.get("ADB_BIN", "adb")).strip() or "adb"
        self.serial = (serial or os.environ.get("VIVIAN_ADB_SERIAL", "")).strip()
        self._runner = runner or subprocess.run

    def _base_cmd(self) -> list[str]:
        cmd = [self.adb_bin]
        if self.serial:
            cmd.extend(["-s", self.serial])
        return cmd

    def devices(self) -> list[dict[str, str]]:
        try:
            cp = self._runner([self.adb_bin, "devices"], capture_output=True, text=True, timeout=3)
            if getattr(cp, "returncode", 1) != 0:
                return []
            out: list[dict[str, str]] = []
            for line in str(getattr(cp, "stdout", "")).splitlines()[1:]:
                parts = line.strip().split()
                if len(parts) >= 2 and parts[1] == "device":
                    out.append({"serial": parts[0], "state": parts[1]})
            return out
        except Exception:
            return []

    def connect(self, target: str) -> bool:
        t = str(target or "").strip()
        if not t:
            return False
        try:
            cp = self._runner([self.adb_bin, "connect", t], capture_output=True, text=True, timeout=4)
            ok = getattr(cp, "returncode", 1) == 0 and "connected" in str(getattr(cp, "stdout", "")).lower()
            if ok and not self.serial:
                self.serial = t
            return ok
        except Exception:
            return False

    def screencap(self) -> bytes:
        try:
            cp = self._runner([*self._base_cmd(), "exec-out", "screencap", "-p"], capture_output=True, timeout=4)
            if getattr(cp, "returncode", 1) != 0:
                return b""
            raw = getattr(cp, "stdout", b"")
            return bytes(raw) if isinstance(raw, (bytes, bytearray)) else b""
        except Exception:
            return b""

    def tap(self, x: int, y: int) -> bool:
        try:
            cp = self._runner(
                [*self._base_cmd(), "shell", "input", "tap", str(int(x)), str(int(y))],
                capture_output=True,
                timeout=3,
            )
            return getattr(cp, "returncode", 1) == 0
        except Exception:
            return False

    def keyevent(self, key_name: str) -> bool:
        code = ANDROID_KEYCODE_MAP.get(str(key_name or "").strip().upper())
        if code is None:
            return False
        try:
            cp = self._runner(
                [*self._base_cmd(), "shell", "input", "keyevent", str(code)],
                capture_output=True,
                timeout=3,
            )
            return getattr(cp, "returncode", 1) == 0
        except Exception:
            return False

    def apply_chunk(self, width: int, height: int, chunk: dict[str, Any]) -> None:
        safe_w = max(1, int(width))
        safe_h = max(1, int(height))
        abs_pos = chunk.get("absPos")
        buttons = chunk.get("mouseButtons") or []
        if isinstance(abs_pos, dict) and "nx" in abs_pos and "ny" in abs_pos and buttons:
            px = int(round(float(abs_pos["nx"]) * safe_w))
            py = int(round(float(abs_pos["ny"]) * safe_h))
            self.tap(px, py)
        raw_tap: Any = chunk.get("keysTap")
        if isinstance(raw_tap, Iterable) and not isinstance(raw_tap, (str, bytes)):
            for key in raw_tap:
                self.keyevent(str(key))
