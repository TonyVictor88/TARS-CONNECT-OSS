"""W252-A · Autonomous Companion Python Physical I/O Sidecar.

Responsibilities (strictly physical I/O & local safety reflexes; zero LLM calls):
- 5Hz 720p window capture & atomic frame slot write (`play-*.jpg`)
- 30Hz keyboard/mouse injection reusing Lumine2 `windows_desktop` / `windows_input`
- Dual-mode mouse: `abs` (`ClientToScreen` normalized [0..1]) & `rel` (`MOVE` dx/dy)
- 600ms dead-man's switch watchdog thread, 30Hz focus lock, `mouse_guard`, `stop_hotkey`
- Loopback-only HTTP + RFC6455 WebSocket authenticated via `SIDECAR_AUTH_TOKEN`
"""

from __future__ import annotations

import base64
import ctypes
from ctypes import wintypes
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import socket
import struct
import sys
import threading
import time
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from safety_guard import (  # noqa: E402
    CompanionSafetyState,
    clamp_action_chunk,
    client_norm_to_screen,
    is_blocked_process,
)
from dual_input import DualBgDriver  # noqa: E402
from adb_driver import AdbPhoneDriver  # noqa: E402
from vigem_input import VigemGamepadDriver  # noqa: E402

LUMINE2_CLIENT = Path(os.environ.get("LUMINE2_CLIENT_DIR", r"J:\AI PG\llm-lab\Lumine2\client"))
if LUMINE2_CLIENT.exists() and str(LUMINE2_CLIENT) not in sys.path:
    sys.path.insert(0, str(LUMINE2_CLIENT))

try:
    from lumine2_client.env import windows_desktop, windows_input  # type: ignore
except Exception:  # pragma: no cover - allows headless test import on non-Win32
    windows_desktop = None
    windows_input = None


WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


class _POINT(ctypes.Structure):
    _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]


class _RECT(ctypes.Structure):
    _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG), ("right", wintypes.LONG), ("bottom", wintypes.LONG)]


def get_client_screen_rect(hwnd: int) -> tuple[int, int, int, int]:
    if sys.platform != "win32" or hwnd <= 0:
        return (0, 0, 1280, 720)
    u32 = ctypes.windll.user32
    rc = _RECT()
    if not u32.GetClientRect(wintypes.HWND(hwnd), ctypes.byref(rc)):
        return (0, 0, 1280, 720)
    pt = _POINT(0, 0)
    u32.ClientToScreen(wintypes.HWND(hwnd), ctypes.byref(pt))
    return (int(pt.x), int(pt.y), max(1, int(rc.right - rc.left)), max(1, int(rc.bottom - rc.top)))


def get_cursor_pos() -> tuple[int, int]:
    if sys.platform != "win32":
        return (0, 0)
    pt = _POINT()
    ctypes.windll.user32.GetCursorPos(ctypes.byref(pt))
    return (int(pt.x), int(pt.y))


def set_cursor_pos(x: int, y: int) -> None:
    if sys.platform == "win32":
        ctypes.windll.user32.SetCursorPos(int(x), int(y))


def enumerate_visible_windows(extra_blocked: tuple[str, ...] = ()) -> list[dict[str, Any]]:
    if sys.platform != "win32":
        return []
    u32 = ctypes.windll.user32
    k32 = ctypes.windll.kernel32
    psapi = ctypes.windll.psapi
    results: list[dict[str, Any]] = []

    EnumProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def _cb(hwnd: int, _lparam: int) -> bool:
        if not u32.IsWindowVisible(hwnd) or u32.IsIconic(hwnd):
            return True
        length = u32.GetWindowTextLengthW(hwnd)
        if length <= 0:
            return True
        buf = ctypes.create_unicode_buffer(length + 1)
        u32.GetWindowTextW(hwnd, buf, length + 1)
        title = buf.value.strip()
        if not title:
            return True
        pid = wintypes.DWORD(0)
        u32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        exe_name = ""
        hproc = k32.OpenProcess(0x0410, False, pid.value)
        if hproc:
            try:
                ebuf = ctypes.create_unicode_buffer(260)
                if psapi.GetModuleBaseNameW(hproc, None, ebuf, 260) > 0:
                    exe_name = ebuf.value
            finally:
                k32.CloseHandle(hproc)
        _, _, w, h = get_client_screen_rect(hwnd)
        if w < 160 or h < 120:
            return True
        blocked, reason = is_blocked_process(exe_name, extra_blocked)
        results.append({
            "hwnd": int(hwnd),
            "title": title[:160],
            "exeName": exe_name,
            "width": w,
            "height": h,
            "blocked": blocked,
            "blockReason": reason,
        })
        return True

    u32.EnumWindows(EnumProc(_cb), 0)
    return results


def compute_dhash_64(gray_9x8: bytes) -> int:
    """Compute 64-bit difference hash from 72 bytes (9 cols x 8 rows) of grayscale pixels."""
    if len(gray_9x8) < 72:
        return 0
    h = 0
    bit = 0
    for row in range(8):
        base = row * 9
        for col in range(8):
            if gray_9x8[base + col] > gray_9x8[base + col + 1]:
                h |= 1 << bit
            bit += 1
    return h


def dhash_hamming(a: int, b: int) -> int:
    return (a ^ b).bit_count()


class CompanionSidecarRuntime:
    def __init__(self, auth_token: str) -> None:
        self.auth_token = auth_token
        self.lock = threading.RLock()
        self.frame_dir: Path | None = None
        self.frame_seq = 0
        self.capture_fps = 5
        self.last_frame_dhash: int | None = None
        self.last_capture_ms: int = 0
        self.skipped_static_frames: int = 0
        self.last_expected_cursor: tuple[int, int] | None = None
        self.ws_clients: list[socket.socket] = []
        self.stop_event = threading.Event()
        self.input_driver: str = "sendinput"
        self.dual_driver = DualBgDriver()
        self.adb_driver = AdbPhoneDriver()
        self.adb_size: tuple[int, int] = (1080, 1920)
        self.vigem_driver = VigemGamepadDriver()
        self.safety = CompanionSafetyState(release_all_fn=self._physical_release_all)

    def _physical_release_all(self) -> None:
        if getattr(self, "input_driver", "sendinput") == "dual_bg" and self.safety.bound_hwnd:
            for k in list(self.safety.held_keys):
                try:
                    self.dual_driver.post_key(self.safety.bound_hwnd, k, False)
                except Exception:
                    pass
        if getattr(self, "input_driver", "sendinput") == "vigem":
            self.vigem_driver.release_all()
        if windows_input is not None:
            try:
                windows_input.release_all()
            except Exception:
                pass

    def _foreground_hwnd(self) -> int:
        if windows_desktop is not None:
            try:
                return int(windows_desktop.foreground_window() or 0)
            except Exception:
                return 0
        return 0

    def broadcast_ws(self, payload: dict[str, Any]) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        header = bytearray([0x81])
        n = len(data)
        if n < 126:
            header.append(n)
        elif n < 65536:
            header.append(126)
            header.extend(struct.pack("!H", n))
        else:
            header.append(127)
            header.extend(struct.pack("!Q", n))
        frame = bytes(header) + data
        with self.lock:
            alive: list[socket.socket] = []
            for sock in self.ws_clients:
                try:
                    sock.sendall(frame)
                    alive.append(sock)
                except OSError:
                    try:
                        sock.close()
                    except OSError:
                        pass
            self.ws_clients = alive

    def handle_ws_message(self, raw_text: str) -> None:
        try:
            msg = json.loads(raw_text)
        except Exception:
            return
        mtype = msg.get("type")
        with self.lock:
            if mtype == "lease_ping":
                self.safety.lease_ping(int(msg.get("epoch") or 0))
                return
            if mtype == "release_all":
                self._physical_release_all()
                self.safety.held_keys = []
                return
            if mtype == "action_chunk":
                if self.safety.state != "playing" or int(msg.get("epoch") or 0) != self.safety.epoch:
                    return
                chunk = clamp_action_chunk(msg)
                if chunk["blocked"]:
                    ev = self.safety.trip_guard("blocked_hotkey", chunk["blockReason"])
                    self.broadcast_ws({"type": "safety_trip", "kind": ev.kind, "detail": ev.detail, "releasedAtMs": ev.at_ms})
                    return
                self._apply_action_chunk(chunk)

    def _apply_action_chunk(self, chunk: dict[str, Any]) -> None:
        if self.input_driver == "vigem":
            self.vigem_driver.apply_chunk(chunk)
            self.safety.held_keys = list(chunk["keysHold"])
            self.safety.last_chunk_ms = self.safety.clock_ms()
            self.safety.active_chunk_ttl_ms = int(chunk["ttlMs"])
            return

        if self.input_driver == "adb":
            self.adb_driver.apply_chunk(self.adb_size[0], self.adb_size[1], chunk)
            self.safety.held_keys = []
            self.safety.last_chunk_ms = self.safety.clock_ms()
            self.safety.active_chunk_ttl_ms = int(chunk["ttlMs"])
            return

        if self.input_driver == "dual_bg":
            rect = get_client_screen_rect(self.safety.bound_hwnd)
            next_held = self.dual_driver.apply_chunk(
                self.safety.bound_hwnd,
                rect,
                chunk,
                set(self.safety.held_keys),
            )
            self.safety.held_keys = sorted(next_held)
            self.safety.last_chunk_ms = self.safety.clock_ms()
            self.safety.active_chunk_ttl_ms = int(chunk["ttlMs"])
            return

        if self._foreground_hwnd() != self.safety.bound_hwnd:
            ev = self.safety.trip_guard("focus_lost", "foreground_mismatch_before_inject")
            self.broadcast_ws({"type": "safety_trip", "kind": ev.kind, "detail": ev.detail, "releasedAtMs": ev.at_ms})
            return

        rect = get_client_screen_rect(self.safety.bound_hwnd)
        if chunk["mouseMode"] == "abs" and chunk["absPos"] is not None:
            sx, sy = client_norm_to_screen(chunk["absPos"]["nx"], chunk["absPos"]["ny"], rect)
            set_cursor_pos(sx, sy)
            self.last_expected_cursor = (sx, sy)
        else:
            dx = int(chunk["mouseMove"]["dx"])
            dy = int(chunk["mouseMove"]["dy"])
            if (dx or dy) and windows_input is not None:
                windows_input.move_mouse(dx, dy)
            cx, cy = get_cursor_pos()
            self.last_expected_cursor = (cx, cy)

        if getattr(self, "input_driver", "sendinput") == "vigem":
            self.vigem_driver.release_all()
        if windows_input is not None:
            prev_held = set(self.safety.held_keys)
            next_held = set(chunk["keysHold"])
            for k in prev_held - next_held:
                windows_input.set_key(k, False)
            for k in next_held - prev_held:
                windows_input.set_key(k, True)
            for k in chunk["keysTap"]:
                windows_input.set_key(k, True)
                windows_input.set_key(k, False)
            for btn in chunk["mouseButtons"]:
                windows_input.set_mouse_button(btn, True)
                windows_input.set_mouse_button(btn, False)

        self.safety.held_keys = list(chunk["keysHold"])
        self.safety.last_chunk_ms = self.safety.clock_ms()
        self.safety.active_chunk_ttl_ms = int(chunk["ttlMs"])

    def maybe_capture_frame(self, force: bool = False) -> bool:
        """Capture target HWND at capture_fps; skip disk write when dHash diff <= 2."""
        if self.safety.state != "playing" or self.frame_dir is None:
            return False
        if self.input_driver != "adb" and windows_desktop is None:
            return False
        now_ms = self.safety.clock_ms()
        interval_ms = max(100, int(1000 / max(1, self.capture_fps)))
        if not force and (now_ms - self.last_capture_ms) < interval_ms:
            return False
        self.last_capture_ms = now_ms
        try:
            if self.input_driver == "adb":
                raw_bytes = self.adb_driver.screencap()
            else:
                shot = windows_desktop.capture_window(self.safety.bound_hwnd, max_width=1280)
                if not shot:
                    return False
                raw_bytes = shot if isinstance(shot, (bytes, bytearray)) else getattr(shot, "jpeg_bytes", b"")
            if not raw_bytes:
                return False
            sample = bytes(raw_bytes[:72]).ljust(72, b"\x00")
            dh = compute_dhash_64(sample)
            if not force and self.last_frame_dhash is not None and dhash_hamming(dh, self.last_frame_dhash) <= 2:
                self.skipped_static_frames += 1
                return False
            self.last_frame_dhash = dh
            self.frame_dir.mkdir(parents=True, exist_ok=True)
            tmp_path = self.frame_dir / "play-latest.jpg.tmp"
            out_path = self.frame_dir / "play-latest.jpg"
            tmp_path.write_bytes(bytes(raw_bytes))
            os.replace(tmp_path, out_path)
            self.frame_seq += 1
            return True
        except Exception:
            return False

    def watchdog_loop(self) -> None:
        while not self.stop_event.wait(0.033):  # ~30Hz safety reflex
            with self.lock:
                if self.safety.state != "playing":
                    continue
                self.maybe_capture_frame()
                fg = self.safety.bound_hwnd if self.input_driver in ("dual_bg", "adb", "vigem") else self._foreground_hwnd()
                ev = self.safety.check_watchdog_and_focus(fg)
                if ev is not None:
                    self.broadcast_ws({"type": "safety_trip", "kind": ev.kind, "detail": ev.detail, "releasedAtMs": ev.at_ms})
                    continue
                if self.input_driver not in ("dual_bg", "adb", "vigem") and self.last_expected_cursor is not None and sys.platform == "win32":
                    rect = get_client_screen_rect(self.safety.bound_hwnd)
                    ev_m = self.safety.check_mouse_guard(get_cursor_pos(), self.last_expected_cursor, rect)
                    if ev_m is not None:
                        self.broadcast_ws({"type": "safety_trip", "kind": ev_m.kind, "detail": ev_m.detail, "releasedAtMs": ev_m.at_ms})

    def health_payload(self) -> dict[str, Any]:
        with self.lock:
            fg = self._foreground_hwnd()
            return {
                "ok": True,
                "state": self.safety.state,
                "inputDriver": self.input_driver,
                "pid": os.getpid(),
                "epoch": self.safety.epoch,
                "boundHwnd": self.safety.bound_hwnd,
                "boundTitle": self.safety.bound_title,
                "focused": bool(self.safety.bound_hwnd and fg == self.safety.bound_hwnd),
                "captureFps": self.capture_fps,
                "frameSeq": self.frame_seq,
                "skippedStaticFrames": self.skipped_static_frames,
                "inputHz": 30,
                "watchdogRemainMs": self.safety.watchdog_remain_ms(),
                "heldKeys": list(self.safety.held_keys),
            }


def make_handler(rt: CompanionSidecarRuntime):
    class SidecarHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _auth_ok(self) -> bool:
            tok = self.headers.get("X-Sidecar-Token", "")
            return bool(tok) and secrets.compare_digest(tok, rt.auth_token)

        def _send_json(self, status: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> dict[str, Any]:
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > 1024 * 1024:
                return {}
            return json.loads(self.rfile.read(n).decode("utf-8"))

        def do_GET(self) -> None:
            if not self._auth_ok():
                self._send_json(401, {"ok": False, "error": "unauthorized"})
                return
            if self.path == "/health":
                self._send_json(200, rt.health_payload())
                return
            if self.path == "/windows":
                self._send_json(200, {"ok": True, "windows": enumerate_visible_windows()})
                return
            if self.path == "/frame/latest":
                with rt.lock:
                    fdir = rt.frame_dir
                    seq = rt.frame_seq
                fpath = (fdir / "play-latest.jpg") if fdir is not None else None
                if fpath is None or not fpath.exists():
                    self._send_json(404, {"ok": False, "error": "no_frame"})
                    return
                raw = fpath.read_bytes()
                ctype = "image/png" if raw[:4] == b"\x89PNG" else "image/jpeg"
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("X-Frame-Seq", str(seq))
                self.end_headers()
                self.wfile.write(raw)
                return
            if self.path == "/ws/control" and self.headers.get("Upgrade", "").lower() == "websocket":
                key = self.headers.get("Sec-WebSocket-Key", "")
                accept = base64.b64encode(hashlib.sha1((key + WS_MAGIC).encode("ascii")).digest()).decode("ascii")
                self.send_response(101, "Switching Protocols")
                self.send_header("Upgrade", "websocket")
                self.send_header("Connection", "Upgrade")
                self.send_header("Sec-WebSocket-Accept", accept)
                self.end_headers()
                with rt.lock:
                    rt.ws_clients.append(self.connection)
                self._ws_read_loop()
                return
            self._send_json(404, {"ok": False, "error": "not_found"})

        def _ws_read_loop(self) -> None:
            conn = self.connection
            try:
                while not rt.stop_event.is_set():
                    hdr = conn.recv(2)
                    if len(hdr) < 2:
                        break
                    opcode = hdr[0] & 0x0F
                    masked = bool(hdr[1] & 0x80)
                    length = hdr[1] & 0x7F
                    if length == 126:
                        length = struct.unpack("!H", conn.recv(2))[0]
                    elif length == 127:
                        length = struct.unpack("!Q", conn.recv(8))[0]
                    mask = conn.recv(4) if masked else b""
                    payload = bytearray()
                    while len(payload) < length:
                        chunk = conn.recv(length - len(payload))
                        if not chunk:
                            return
                        payload.extend(chunk)
                    if masked:
                        payload = bytearray(b ^ mask[i % 4] for i, b in enumerate(payload))
                    if opcode == 0x8:
                        break
                    if opcode == 0x1:
                        rt.handle_ws_message(payload.decode("utf-8", errors="replace"))
            except OSError:
                pass
            finally:
                with rt.lock:
                    if rt.safety.state == "playing":
                        ev = rt.safety.trip_emergency("ws_disconnected", "control_websocket_closed")
                        rt.broadcast_ws({"type": "safety_trip", "kind": ev.kind, "detail": ev.detail, "releasedAtMs": ev.at_ms})

        def do_POST(self) -> None:
            if not self._auth_ok():
                self._send_json(401, {"ok": False, "error": "unauthorized"})
                return
            if self.path == "/emergency-stop":
                with rt.lock:
                    ev = rt.safety.trip_emergency("api_emergency_stop", "emergency_stop_endpoint")
                self._send_json(200, {"ok": True, "state": "emergency_stopped", "releasedAt": ev.at_ms})
                return
            if self.path == "/estop-reset":
                with rt.lock:
                    rt.safety.reset_emergency()
                self._send_json(200, {"ok": True, "state": "idle"})
                return
            if self.path == "/session/disarm":
                body = self._read_json()
                with rt.lock:
                    rt.safety.disarm(str(body.get("targetState") or "idle"))
                self._send_json(200, {"ok": True, "state": rt.safety.state})
                return
            if self.path == "/session/arm":
                body = self._read_json()
                hwnd = int(body.get("targetHwnd") or 0)
                exe_name = str(body.get("exeName") or "")
                blocked, reason = is_blocked_process(exe_name) if exe_name else (False, "")
                if blocked:
                    self._send_json(403, {"ok": False, "error": reason})
                    return
                with rt.lock:
                    ok, err = rt.safety.arm(
                        epoch=int(body.get("epoch") or 1),
                        hwnd=hwnd,
                        title=str(body.get("title") or ""),
                        watchdog_ms=int(body.get("watchdogMs") or 600),
                    )
                    if not ok:
                        self._send_json(409, {"ok": False, "error": err})
                        return
                    raw_driver = str(body.get("inputDriver") or "sendinput").strip().lower()
                    rt.input_driver = raw_driver if raw_driver in ("dual_bg", "adb", "vigem") else "sendinput"
                    if body.get("adbSerial"):
                        rt.adb_driver.serial = str(body.get("adbSerial")).strip()
                    rt.capture_fps = int(body.get("captureFps") or 5)
                    if body.get("frameDir"):
                        rt.frame_dir = Path(str(body["frameDir"]))
                    rect = get_client_screen_rect(hwnd)
                self._send_json(200, {"ok": True, "epoch": rt.safety.epoch, "boundRect": rect})
                return
            self._send_json(404, {"ok": False, "error": "not_found"})

    return SidecarHandler


def main() -> int:
    token = os.environ.get("SIDECAR_AUTH_TOKEN", "").strip()
    if not token:
        print("SIDECAR_AUTH_TOKEN is required", file=sys.stderr)
        return 2
    port = int(os.environ.get("SIDECAR_PORT", "3240"))
    rt = CompanionSidecarRuntime(auth_token=token)
    t_wd = threading.Thread(target=rt.watchdog_loop, daemon=True)
    t_wd.start()
    srv = ThreadingHTTPServer(("127.0.0.1", port), make_handler(rt))
    print(json.dumps({"ok": True, "listening": f"127.0.0.1:{port}"}), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        rt.stop_event.set()
        rt._physical_release_all()
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
