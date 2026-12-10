#!/usr/bin/env python3
"""Set the _NET_WM_ICON of the Cairn Chrome window from a PNG file.

Chrome names its top-level class `Cairn` (see --class in launcher.ts) but keeps
writing its own icon after the window is mapped, so the property is re-applied
for a couple of seconds. The script is best effort: every failure exits 0 so
`cairn open` is never affected.
"""

from __future__ import annotations

import argparse
import sys
import time
from array import array


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--png", required=True, help="path to a square PNG")
    parser.add_argument("--class", dest="wm_class", default="Cairn")
    parser.add_argument("--timeout", type=float, default=6.0)
    return parser.parse_args()


def load_icon(path: str) -> tuple[int, int, array]:
    from PIL import Image

    with Image.open(path) as image:
        rgba = image.convert("RGBA")
        # Keep ChangeProperty payload below X11's 65,535-word (262,140-byte)
        # 16-bit request-length limit so python-xlib never raises struct.error.
        if rgba.width * rgba.height > 65000:
            resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS", Image.LANCZOS)
            rgba = rgba.resize((128, 128), resample)
        width, height = rgba.size
        data = array("I", [width, height])
        data.extend((a << 24) | (r << 16) | (g << 8) | b for r, g, b, a in rgba.getdata())
    return width, height, data


def window_title(window) -> str:
    try:
        name = window.get_wm_name()
    except Exception:
        return ""
    if isinstance(name, bytes):
        return name.decode("utf-8", "replace")
    return name or ""


def parse_classes(raw: str) -> list[str]:
    return [item.strip() for item in raw.split(",") if item.strip()] or ["Cairn"]


def matches(window, wm_classes: list[str]) -> bool:
    try:
        geometry = window.get_geometry()
        # Chrome creates 10x10 helper windows next to the real one.
        if geometry.width <= 10 and geometry.height <= 10:
            return False
        wm = window.get_wm_class()
        if wm and (wm[1] in wm_classes or wm[0] in wm_classes):
            return True
        title = window_title(window)
        return any(f"{wm_class} - Google Chrome" in title for wm_class in wm_classes)
    except Exception:
        return False


def find_window(root, wm_classes: list[str], depth: int = 2):
    try:
        children = list(root.query_tree().children)
    except Exception:
        return None
    stack = [(child, depth) for child in children]
    while stack:
        window, remaining = stack.pop()
        if matches(window, wm_classes):
            return window
        if remaining > 1:
            try:
                stack.extend((child, remaining - 1) for child in window.query_tree().children)
            except Exception:
                pass
    return None


def main() -> int:
    args = parse_args()

    try:
        from Xlib import Xatom, display
        from Xlib.error import XError
    except Exception:
        # No python-xlib: leave the window untouched.
        return 0

    try:
        _, _, data = load_icon(args.png)
    except Exception as error:
        print(f"cairn: cannot read window icon: {error}", file=sys.stderr)
        return 0

    try:
        session = display.Display()
    except Exception as error:
        print(f"cairn: cannot open display: {error}", file=sys.stderr)
        return 0

    try:
        root = session.screen().root
        try:
            atom = session.intern_atom("_NET_WM_ICON")
        except Exception:
            return 0

        wm_classes = parse_classes(args.wm_class)
        deadline = time.monotonic() + max(0.0, args.timeout)
        window = None
        while window is None and time.monotonic() < deadline:
            window = find_window(root, wm_classes)
            if window is None:
                time.sleep(0.05)
        if window is None:
            print(f"cairn: no {args.wm_class} window found", file=sys.stderr)
            return 0

        start = time.monotonic()
        for offset in (0.0, 0.2, 0.6, 1.2, 2.0):
            delay = start + offset - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            try:
                window.change_property(atom, Xatom.CARDINAL, 32, data)
                session.flush()
            except XError:
                # The window went away; stopping is fine.
                break
    except Exception as error:
        print(f"cairn: cannot set window icon: {error}", file=sys.stderr)
    finally:
        try:
            session.close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
