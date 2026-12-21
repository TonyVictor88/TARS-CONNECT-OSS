"""Pure-logic safety guard, state machine, and coordinate/input clamping for the W252-A sidecar."""

from __future__ import annotations

from dataclasses import dataclass, field
import time
from typing import Callable, Iterable


STATES = ("idle", "watching", "playing", "paused_by_guard", "emergency_stopped")

DEFAULT_WATCHDOG_MS = 600
MIN_TTL_MS = 100
MAX_TTL_MS = 600
MAX_MOUSE_DELTA_PX = 400
DEFAULT_MOUSE_GUARD_PX = 28

HARD_BLOCKED_PROCESSES = frozenset({
    "explorer.exe",
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "wt.exe",
    "windowsterminal.exe",
    "taskmgr.exe",
    "regedit.exe",
    "mmc.exe",
    "conhost.exe",
    "csrss.exe",
    "winlogon.exe",
})

BLOCKED_SINGLE_KEYS = frozenset({"lwin", "rwin", "win", "meta", "super"})

BLOCKED_CHORDS = (
    frozenset({"alt", "f4"}),
    frozenset({"lalt", "f4"}),
    frozenset({"ralt", "f4"}),
    frozenset({"alt", "tab"}),
    frozenset({"lalt", "tab"}),
    frozenset({"ralt", "tab"}),
    frozenset({"ctrl", "alt", "delete"}),
    frozenset({"ctrl", "alt", "del"}),
    frozenset({"ctrl", "shift", "esc"}),
    frozenset({"ctrl", "shift", "escape"}),
    frozenset({"ctrl", "w"}),
    frozenset({"ctrl", "q"}),
)


def normalize_key_name(key: str) -> str:
    return str(key or "").strip().lower().replace("control", "ctrl")


def is_blocked_process(exe_name: str, extra_blocked: Iterable[str] = ()) -> tuple[bool, str]:
    clean = str(exe_name or "").strip().lower()
    if not clean:
        return True, "empty_process_name"
    if clean in HARD_BLOCKED_PROCESSES:
        return True, f"blocked_system_process:{clean}"
    extras = {str(x).strip().lower() for x in extra_blocked if x}
    if clean in extras:
        return True, f"blocked_host_process:{clean}"
    return False, ""


def is_blocked_hotkey(keys: Iterable[str]) -> tuple[bool, str]:
    norm = {normalize_key_name(k) for k in keys if str(k or "").strip()}
    for k in norm:
        if k in BLOCKED_SINGLE_KEYS:
            return True, f"blocked_key:{k}"
    for chord in BLOCKED_CHORDS:
        if chord.issubset(norm):
            return True, f"blocked_chord:{'+'.join(sorted(chord))}"
    return False, ""


def clamp_int(val: object, fallback: int, lo: int, hi: int) -> int:
    try:
        n = int(round(float(val)))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return fallback
    return max(lo, min(hi, n))


def clamp_float(val: object, fallback: float, lo: float, hi: float) -> float:
    try:
        n = float(val)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return fallback
    if n != n:  # NaN
        return fallback
    return max(lo, min(hi, n))


def client_norm_to_screen(
    nx: float,
    ny: float,
    client_rect: tuple[int, int, int, int],
) -> tuple[int, int]:
    """Map normalized client-area coordinates [0..1] to screen pixels (left, top, width, height)."""
    left, top, width, height = client_rect
    w = max(1, int(width))
    h = max(1, int(height))
    cx = clamp_float(nx, 0.5, 0.0, 1.0)
    cy = clamp_float(ny, 0.5, 0.0, 1.0)
    sx = int(round(left + cx * (w - 1)))
    sy = int(round(top + cy * (h - 1)))
    return sx, sy


def clamp_action_chunk(raw: dict) -> dict:
    """Validate and clamp an incoming ActionChunk payload."""
    ttl_ms = clamp_int(raw.get("ttlMs"), 400, MIN_TTL_MS, MAX_TTL_MS)
    keys_hold_raw = [normalize_key_name(k) for k in (raw.get("keysHold") or []) if str(k or "").strip()]
    keys_tap_raw = [normalize_key_name(k) for k in (raw.get("keysTap") or []) if str(k or "").strip()]

    blocked_hold, reason_h = is_blocked_hotkey(keys_hold_raw)
    blocked_tap, reason_t = is_blocked_hotkey(keys_tap_raw)
    blocked = blocked_hold or blocked_tap
    block_reason = reason_h or reason_t

    mouse_mode = "abs" if str(raw.get("mouseMode") or "rel").lower() == "abs" else "rel"
    move_raw = raw.get("mouseMove") if isinstance(raw.get("mouseMove"), dict) else {}
    dx = clamp_int(move_raw.get("dx"), 0, -MAX_MOUSE_DELTA_PX, MAX_MOUSE_DELTA_PX)
    dy = clamp_int(move_raw.get("dy"), 0, -MAX_MOUSE_DELTA_PX, MAX_MOUSE_DELTA_PX)

    abs_raw = raw.get("moveTo") or raw.get("clickAt")
    abs_pos = None
    if isinstance(abs_raw, dict) and "nx" in abs_raw and "ny" in abs_raw:
        abs_pos = {
            "nx": clamp_float(abs_raw.get("nx"), 0.5, 0.0, 1.0),
            "ny": clamp_float(abs_raw.get("ny"), 0.5, 0.0, 1.0),
        }

    buttons = [
        b.upper()
        for b in (raw.get("mouseButtons") or [])
        if str(b or "").strip().upper() in {"LMB", "RMB", "MMB"}
    ]

    return {
        "seq": clamp_int(raw.get("seq"), 0, 0, 10_000_000),
        "ttlMs": ttl_ms,
        "mouseMode": mouse_mode,
        "keysHold": [] if blocked else keys_hold_raw[:8],
        "keysTap": [] if blocked else keys_tap_raw[:8],
        "mouseMove": {"dx": dx, "dy": dy},
        "absPos": abs_pos,
        "mouseButtons": [] if blocked else buttons[:3],
        "intent": str(raw.get("intent") or "")[:120],
        "blocked": blocked,
        "blockReason": block_reason,
    }


@dataclass
class SafetyEvent:
    kind: str
    detail: str
    at_ms: int


@dataclass
class CompanionSafetyState:
    release_all_fn: Callable[[], None]
    clock_ms: Callable[[], int] = field(default_factory=lambda: lambda: int(time.monotonic() * 1000))
    state: str = "idle"
    epoch: int = 0
    bound_hwnd: int = 0
    bound_title: str = ""
    watchdog_ms: int = DEFAULT_WATCHDOG_MS
    mouse_threshold_px: int = DEFAULT_MOUSE_GUARD_PX
    last_ping_ms: int = 0
    last_chunk_ms: int = 0
    active_chunk_ttl_ms: int = 0
    held_keys: list[str] = field(default_factory=list)
    last_trip: SafetyEvent | None = None

    def arm(self, *, epoch: int, hwnd: int, title: str = "", watchdog_ms: int = DEFAULT_WATCHDOG_MS, mouse_threshold_px: int = DEFAULT_MOUSE_GUARD_PX) -> tuple[bool, str]:
        if self.state == "emergency_stopped":
            return False, "emergency_stopped_latched"
        if hwnd <= 0:
            return False, "invalid_hwnd"
        now = self.clock_ms()
        self.epoch = int(epoch)
        self.bound_hwnd = int(hwnd)
        self.bound_title = str(title or "")
        self.watchdog_ms = clamp_int(watchdog_ms, DEFAULT_WATCHDOG_MS, 200, 2000)
        self.mouse_threshold_px = clamp_int(mouse_threshold_px, DEFAULT_MOUSE_GUARD_PX, 8, 200)
        self.last_ping_ms = now
        self.last_chunk_ms = 0
        self.active_chunk_ttl_ms = 0
        self.held_keys = []
        self.state = "playing"
        return True, ""

    def disarm(self, target_state: str = "idle") -> None:
        self.release_all_fn()
        self.held_keys = []
        self.bound_hwnd = 0
        self.bound_title = ""
        self.active_chunk_ttl_ms = 0
        if self.state != "emergency_stopped":
            self.state = "watching" if target_state == "watching" else "idle"

    def lease_ping(self, epoch: int) -> bool:
        if self.state != "playing" or int(epoch) != self.epoch:
            return False
        self.last_ping_ms = self.clock_ms()
        return True

    def trip_guard(self, kind: str, detail: str) -> SafetyEvent:
        self.release_all_fn()
        self.held_keys = []
        self.active_chunk_ttl_ms = 0
        if self.state != "emergency_stopped":
            self.state = "paused_by_guard"
        ev = SafetyEvent(kind=kind, detail=detail, at_ms=self.clock_ms())
        self.last_trip = ev
        return ev

    def trip_emergency(self, kind: str, detail: str) -> SafetyEvent:
        self.release_all_fn()
        self.held_keys = []
        self.active_chunk_ttl_ms = 0
        self.state = "emergency_stopped"
        ev = SafetyEvent(kind=kind, detail=detail, at_ms=self.clock_ms())
        self.last_trip = ev
        return ev

    def reset_emergency(self) -> None:
        self.release_all_fn()
        self.held_keys = []
        self.bound_hwnd = 0
        self.bound_title = ""
        self.state = "idle"
        self.last_trip = None

    def check_watchdog_and_focus(self, foreground_hwnd: int) -> SafetyEvent | None:
        if self.state != "playing":
            return None
        now = self.clock_ms()
        if self.last_ping_ms > 0 and (now - self.last_ping_ms) > self.watchdog_ms:
            return self.trip_emergency("watchdog_timeout", f"lease_ping_expired:{now - self.last_ping_ms}ms")
        if self.bound_hwnd > 0 and int(foreground_hwnd) != self.bound_hwnd:
            return self.trip_guard("focus_lost", f"foreground={foreground_hwnd} expected={self.bound_hwnd}")
        if self.active_chunk_ttl_ms > 0 and self.last_chunk_ms > 0 and (now - self.last_chunk_ms) > self.active_chunk_ttl_ms:
            if self.held_keys:
                self.release_all_fn()
                self.held_keys = []
            self.active_chunk_ttl_ms = 0
        return None

    def check_mouse_guard(self, cursor_xy: tuple[int, int], expected_xy: tuple[int, int], client_rect: tuple[int, int, int, int]) -> SafetyEvent | None:
        if self.state != "playing":
            return None
        cx, cy = cursor_xy
        ex, ey = expected_xy
        left, top, width, height = client_rect
        if width > 0 and height > 0:
            if cx < left or cy < top or cx >= left + width or cy >= top + height:
                return self.trip_guard("out_of_bounds", f"cursor=({cx},{cy}) outside rect={client_rect}")
        dist = max(abs(cx - ex), abs(cy - ey))
        if dist >= self.mouse_threshold_px:
            return self.trip_guard("mouse_guard", f"human_delta={dist}px >= {self.mouse_threshold_px}px")
        return None

    def watchdog_remain_ms(self) -> int:
        if self.state != "playing" or self.last_ping_ms <= 0:
            return 0
        elapsed = max(0, self.clock_ms() - self.last_ping_ms)
        return max(0, self.watchdog_ms - elapsed)
