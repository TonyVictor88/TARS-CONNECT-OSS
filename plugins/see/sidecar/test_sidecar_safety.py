"""Offline unit tests for W252-A safety_guard & companion_sidecar auth."""

from __future__ import annotations

import http.client
import json
from pathlib import Path
import sys
import threading
import unittest
from http.server import ThreadingHTTPServer

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from safety_guard import (  # noqa: E402
    CompanionSafetyState,
    clamp_action_chunk,
    client_norm_to_screen,
    is_blocked_hotkey,
    is_blocked_process,
)
from companion_sidecar import CompanionSidecarRuntime, compute_dhash_64, dhash_hamming, make_handler  # noqa: E402
from dual_input import DualBgDriver, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_MOUSEMOVE  # noqa: E402
from adb_driver import AdbPhoneDriver  # noqa: E402
from vigem_input import VigemGamepadDriver, XUSB_BUTTONS  # noqa: E402


class SafetyGuardTests(unittest.TestCase):
    def test_blocked_processes_and_hotkeys(self) -> None:
        self.assertTrue(is_blocked_process("explorer.exe")[0])
        self.assertTrue(is_blocked_process("PowerShell.exe")[0])
        self.assertFalse(is_blocked_process("GenshinImpact.exe")[0])

        self.assertTrue(is_blocked_hotkey(["alt", "f4"])[0])
        self.assertTrue(is_blocked_hotkey(["ctrl", "shift", "esc"])[0])
        self.assertTrue(is_blocked_hotkey(["lwin"])[0])
        self.assertFalse(is_blocked_hotkey(["w", "shift"])[0])

    def test_action_chunk_clamping_and_abs_coords(self) -> None:
        clamped = clamp_action_chunk({
            "seq": 5,
            "ttlMs": 9999,
            "mouseMode": "abs",
            "moveTo": {"nx": 1.5, "ny": -0.2},
            "mouseMove": {"dx": 1200, "dy": -900},
            "keysHold": ["w", "shift"],
            "mouseButtons": ["LMB", "INVALID"],
        })
        self.assertEqual(clamped["ttlMs"], 600)
        self.assertEqual(clamped["mouseMove"], {"dx": 400, "dy": -400})
        self.assertEqual(clamped["absPos"], {"nx": 1.0, "ny": 0.0})
        self.assertEqual(clamped["mouseButtons"], ["LMB"])
        self.assertFalse(clamped["blocked"])

        sx, sy = client_norm_to_screen(0.5, 0.5, (100, 200, 1281, 721))
        self.assertEqual((sx, sy), (740, 560))

    def test_watchdog_focus_mouse_guard_and_estop(self) -> None:
        now = [1000]
        released = [0]
        s = CompanionSafetyState(
            release_all_fn=lambda: released.__setitem__(0, released[0] + 1),
            clock_ms=lambda: now[0],
        )
        ok, _ = s.arm(epoch=1, hwnd=4242, title="Game", watchdog_ms=600, mouse_threshold_px=28)
        self.assertTrue(ok)
        self.assertEqual(s.state, "playing")

        # Focus loss -> paused_by_guard + release_all
        ev = s.check_watchdog_and_focus(foreground_hwnd=9999)
        self.assertIsNotNone(ev)
        self.assertEqual(ev.kind, "focus_lost")
        self.assertEqual(s.state, "paused_by_guard")
        self.assertEqual(released[0], 1)

        # Re-arm epoch 2 and trigger mouse_guard
        ok2, _ = s.arm(epoch=2, hwnd=4242, title="Game", watchdog_ms=600, mouse_threshold_px=28)
        self.assertTrue(ok2)
        ev_m = s.check_mouse_guard((200, 200), (160, 200), (0, 0, 1280, 720))
        self.assertIsNotNone(ev_m)
        self.assertEqual(ev_m.kind, "mouse_guard")
        self.assertEqual(s.state, "paused_by_guard")
        self.assertEqual(released[0], 2)

        # Re-arm epoch 3 and expire 600ms watchdog -> emergency_stopped latched
        s.arm(epoch=3, hwnd=4242, title="Game", watchdog_ms=600)
        now[0] += 650
        ev_w = s.check_watchdog_and_focus(foreground_hwnd=4242)
        self.assertIsNotNone(ev_w)
        self.assertEqual(ev_w.kind, "watchdog_timeout")
        self.assertEqual(s.state, "emergency_stopped")
        self.assertEqual(released[0], 3)

        # Cannot arm while emergency_stopped is latched
        ok4, err4 = s.arm(epoch=4, hwnd=4242)
        self.assertFalse(ok4)
        self.assertEqual(err4, "emergency_stopped_latched")

        # Reset emergency clears latch
        s.reset_emergency()
        self.assertEqual(s.state, "idle")

    def test_http_token_auth_and_emergency_stop(self) -> None:
        rt = CompanionSidecarRuntime(auth_token="secret-token-123")
        srv = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(rt))
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
            conn.request("GET", "/health")
            self.assertEqual(conn.getresponse().status, 401)
            conn.close()

            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
            conn.request("POST", "/emergency-stop", body=b"{}", headers={"X-Sidecar-Token": "secret-token-123"})
            resp = conn.getresponse()
            data = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 200)
            self.assertEqual(data["state"], "emergency_stopped")
            conn.close()
        finally:
            srv.shutdown()
            srv.server_close()

    def test_dual_bg_driver_touch_fallback_and_keys(self) -> None:
        calls: list[tuple[str, tuple[int, ...]]] = []

        class MockUser32:
            def InitializeTouchInjection(self, count: int, mode: int) -> int:
                calls.append(("init_touch", (count, mode)))
                return 0  # Force fallback to PostMessageW

            def PostMessageW(self, hwnd: int, msg: int, wparam: int, lparam: int) -> int:
                calls.append(("post", (hwnd, msg, wparam, lparam)))
                return 1

        driver = DualBgDriver(user32=MockUser32())
        next_held = driver.apply_chunk(
            hwnd=777,
            rect=(100, 200, 1000, 500),
            chunk={
                "mouseMode": "abs",
                "absPos": {"nx": 0.5, "ny": 0.5},
                "mouseButtons": ["LMB"],
                "keysHold": ["w", "shift"],
                "keysTap": ["e"],
            },
            prev_held={"A"},
        )
        self.assertEqual(next_held, {"W", "SHIFT"})
        self.assertTrue(any(c[0] == "init_touch" for c in calls))
        post_msgs = [c[1][1] for c in calls if c[0] == "post"]
        self.assertIn(WM_MOUSEMOVE, post_msgs)
        self.assertIn(WM_LBUTTONDOWN, post_msgs)
        self.assertIn(WM_KEYDOWN, post_msgs)
        self.assertIn(WM_KEYUP, post_msgs)

    def test_dual_bg_touch_success_skips_post_mouse(self) -> None:
        calls: list[str] = []

        class MockTouchUser32:
            def InitializeTouchInjection(self, count: int, mode: int) -> int:
                calls.append("init")
                return 1

            def InjectTouchInput(self, count: int, ptr: object) -> int:
                calls.append("touch")
                return 1

            def PostMessageW(self, hwnd: int, msg: int, wparam: int, lparam: int) -> int:
                calls.append("post_mouse")
                return 1

        driver = DualBgDriver(user32=MockTouchUser32())
        ok = driver.inject_touch_tap(640, 360, hold_ms=0)
        self.assertTrue(ok)
        self.assertEqual(calls, ["init", "touch", "touch"])


    def test_dhash_static_frame_detection(self) -> None:
        a = bytes([i % 256 for i in range(72)])
        b = bytes([i % 256 for i in range(72)])
        c = bytes([(255 - (i % 256)) for i in range(72)])
        ha = compute_dhash_64(a)
        hb = compute_dhash_64(b)
        hc = compute_dhash_64(c)
        self.assertEqual(dhash_hamming(ha, hb), 0)
        self.assertGreater(dhash_hamming(ha, hc), 10)


    def test_adb_phone_driver_screencap_and_input(self) -> None:
        cmds: list[list[str]] = []

        class MockCp:
            def __init__(self, rc: int = 0, stdout: object = "") -> None:
                self.returncode = rc
                self.stdout = stdout

        def fake_runner(cmd: list[str], **kwargs: object) -> MockCp:
            cmds.append(cmd)
            if "devices" in cmd:
                return MockCp(0, "List of devices attached\n192.168.1.50:5555\tdevice\n")
            if "screencap" in cmd:
                return MockCp(0, b"PNGDATA")
            return MockCp(0, "")

        adb = AdbPhoneDriver(adb_bin="adb", serial="192.168.1.50:5555", runner=fake_runner)
        self.assertEqual(adb.devices(), [{"serial": "192.168.1.50:5555", "state": "device"}])
        self.assertEqual(adb.screencap(), b"PNGDATA")
        adb.apply_chunk(1080, 1920, {"absPos": {"nx": 0.5, "ny": 0.5}, "mouseButtons": ["LMB"], "keysTap": ["BACK"]})
        self.assertTrue(any("tap" in c and "540" in c and "960" in c for c in cmds))
        self.assertTrue(any("keyevent" in c and "4" in c for c in cmds))


    def test_vigem_gamepad_driver_mapping_and_release(self) -> None:
        events: list[tuple[str, object]] = []

        class MockPad:
            def reset(self) -> None:
                events.append(("reset", None))

            def left_joystick_float(self, x_value_float: float, y_value_float: float) -> None:
                events.append(("lstick", (x_value_float, y_value_float)))

            def press_button(self, button: int) -> None:
                events.append(("press", button))

            def release_button(self, button: int) -> None:
                events.append(("release", button))

            def update(self) -> None:
                events.append(("update", None))

        drv = VigemGamepadDriver(gamepad=MockPad())
        ok = drv.apply_chunk({"keysHold": ["W"], "keysTap": ["SPACE"]})
        self.assertTrue(ok)
        self.assertIn(("lstick", (0.0, 1.0)), events)
        self.assertIn(("press", XUSB_BUTTONS["SPACE"]), events)
        self.assertIn(("release", XUSB_BUTTONS["SPACE"]), events)
        drv.release_all()
        self.assertEqual(events[-2:], [("reset", None), ("update", None)])


if __name__ == "__main__":
    unittest.main()
