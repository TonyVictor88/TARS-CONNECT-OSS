"""W255-A · ViGEmBus virtual Xbox 360 gamepad driver (zero cursor/focus conflict)."""

from __future__ import annotations

from typing import Any, Iterable

XUSB_BUTTONS: dict[str, int] = {
    "UP": 0x0001,
    "DOWN": 0x0002,
    "LEFT": 0x0004,
    "RIGHT": 0x0008,
    "ENTER": 0x0010,
    "START": 0x0010,
    "TAB": 0x0020,
    "BACK": 0x0020,
    "SHIFT": 0x0100,
    "LB": 0x0100,
    "R": 0x0200,
    "RB": 0x0200,
    "SPACE": 0x1000,
    "A_BTN": 0x1000,
    "ESC": 0x2000,
    "B_BTN": 0x2000,
    "E": 0x4000,
    "X_BTN": 0x4000,
    "Q": 0x8000,
    "Y_BTN": 0x8000,
}


class VigemGamepadDriver:
    """Lazy-loading wrapper around vgamepad.VX360Gamepad with mock injection support."""

    def __init__(self, gamepad: Any = None) -> None:
        self._pad = gamepad
        self._init_failed = False

    def _ensure_pad(self) -> Any:
        if self._pad is not None:
            return self._pad
        if self._init_failed:
            return None
        try:
            import vgamepad as vg  # type: ignore

            self._pad = vg.VX360Gamepad()
            return self._pad
        except Exception:
            self._init_failed = True
            return None

    def available(self) -> bool:
        return self._ensure_pad() is not None

    def release_all(self) -> None:
        pad = self._pad
        if pad is None:
            return
        try:
            pad.reset()
            pad.update()
        except Exception:
            pass

    def apply_chunk(self, chunk: dict[str, Any]) -> bool:
        pad = self._ensure_pad()
        if pad is None:
            return False

        raw_hold = chunk.get("keysHold")
        held: set[str] = (
            {str(k).strip().upper() for k in raw_hold if str(k).strip()}
            if isinstance(raw_hold, Iterable) and not isinstance(raw_hold, (str, bytes))
            else set()
        )
        raw_tap = chunk.get("keysTap")
        tapped: list[str] = (
            [str(k).strip().upper() for k in raw_tap if str(k).strip()]
            if isinstance(raw_tap, Iterable) and not isinstance(raw_tap, (str, bytes))
            else []
        )

        lx = (1.0 if "D" in held else 0.0) - (1.0 if "A" in held else 0.0)
        ly = (1.0 if "W" in held else 0.0) - (1.0 if "S" in held else 0.0)

        try:
            pad.reset()
            pad.left_joystick_float(x_value_float=lx, y_value_float=ly)
            for k in held:
                btn = XUSB_BUTTONS.get(k)
                if btn is not None:
                    pad.press_button(button=btn)
            for k in tapped:
                btn = XUSB_BUTTONS.get(k)
                if btn is not None:
                    pad.press_button(button=btn)
            pad.update()
            if tapped:
                for k in tapped:
                    btn = XUSB_BUTTONS.get(k)
                    if btn is not None and k not in held:
                        pad.release_button(button=btn)
                pad.update()
            return True
        except Exception:
            return False
