"""Where a guide step points on screen.

The agent names a spot as `computer.point((x, y))` in pixels of the last desktop screenshot it was
given, which is usually smaller than the screen. Scaling by screen size over screenshot size puts the
overlay's circle on that spot.
"""

import base64
import binascii
import ctypes
import logging
import math
import re
import struct
import sys
from typing import Any, Callable

log = logging.getLogger(__name__)

_NUMBER = r"\s*(-?\d+(?:\.\d+)?)\s*"
# A spot named with computer.point((x, y)), or moved later with p.at((x, y)); the last one counts.
_POINT = re.compile(rf"(?:computer\.point|\.at)\(\({_NUMBER},{_NUMBER}\)")
# The SDK's desktop read says where each display sits in the picture, one a line, by the system's own name:
# "Display 1" (0, 0, 1982, 1115) captured on macOS, "\\\\.\\DISPLAY1" on Windows, "X11 screen" on Linux. A window's
# line names its app and title first, so it does not match.
_DISPLAY = re.compile(
    rf'^\s*"(?:[^"\\]|\\.)*" \({_NUMBER},{_NUMBER},{_NUMBER},{_NUMBER}\) (?:captured|unavailable)', re.MULTILINE)
_DESKTOP_READ = re.compile(r"computer\.read\s*\(")
_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
# The SDK draws coordinate rulers along the right and bottom of each desktop picture it gives the
# agent (computer_use_engine.visual.rulers.MARGINS); the screen fills the rest.
RULERS = (64, 38)

Box = tuple[float, float, float, float]

Size = tuple[float, float]


def point_in(code: str) -> tuple[float, float] | None:
    """The spot a step names in screenshot pixels, when it is written out as numbers."""
    if not (matches := _POINT.findall(code)):
        return None
    spot = (float(matches[-1][0]), float(matches[-1][1]))
    return spot if _finite(spot) else None


def _finite(numbers: tuple[float, ...]) -> bool:
    # Hundreds of digits read as infinity, which no later sum or round can use.
    return all(math.isfinite(n) for n in numbers)


def png_size(data: str) -> tuple[int, int] | None:
    """Width and height from the header of a base64 PNG."""
    try:
        head = base64.b64decode(data[:64] + "=" * (-len(data[:64]) % 4))
    except (binascii.Error, ValueError):
        return None
    if not head.startswith(_PNG_SIGNATURE) or head[12:16] != b"IHDR":
        return None
    width, height = struct.unpack(">II", head[16:24])
    return (width, height) if width and height else None


def image_size(result: Any) -> tuple[int, int] | None:
    """The size of the first PNG image anywhere in a tool's result."""
    if isinstance(result, str):
        return png_size(result) if result.startswith("iVBOR") else None
    if isinstance(result, dict):
        values = list(result.values())
    elif isinstance(result, (list, tuple)):
        values = list(result)
    else:
        return None
    for value in values:
        size = image_size(value)
        if size is not None:
            return size
    return None


def _images(result: Any):
    """Every image block in a tool's result, in order."""
    if isinstance(result, dict):
        if result.get("type") == "image":
            yield result
        for value in result.values():
            yield from _images(value)
    elif isinstance(result, (list, tuple)):
        for value in result:
            yield from _images(value)


def _scope(block: dict) -> str | None:
    meta = block.get("_meta")
    inner = meta.get("computer-use") if isinstance(meta, dict) else None
    scope = inner.get("observationScope") if isinstance(inner, dict) else None
    return scope if isinstance(scope, str) else None


def _texts(result: Any):
    if isinstance(result, dict):
        if result.get("type") == "text" and isinstance(result.get("text"), str):
            yield result["text"]
        for value in result.values():
            yield from _texts(value)
    elif isinstance(result, (list, tuple)):
        for value in result:
            yield from _texts(value)


def display_boxes(code: str, result: Any, desktop: Box | None = None) -> list[Box]:
    """Where each display sits in this result's desktop picture, in picture pixels, the main one first.

    Taken from the SDK's own description when it gives one, else the picture less its rulers. The description does
    not say which display is the main one: it is the one nearest to where ``desktop`` (``desktop_bounds``) puts it.
    """
    size = desktop_size(code, result)
    if size is None:
        return []
    picture = (0.0, 0.0, float(size[0] - RULERS[0]), float(size[1] - RULERS[1]))
    given = [tuple(float(value) for value in match) for text in _texts(result) for match in _DISPLAY.findall(text)]
    boxes = [box for box in given if box[2] > 0 and box[3] > 0 and _finite(box)] or [picture]
    if desktop is None:
        return boxes
    left, top = (-desktop[0] / desktop[2] * picture[2], -desktop[1] / desktop[3] * picture[3])
    return sorted(boxes, key=lambda box: math.dist(box[:2], (left, top)))


def desktop_size(code: str, result: Any) -> tuple[int, int] | None:
    """The size of a whole-desktop capture in this result, if it holds one.

    The SDK marks each capture with its scope; a capture of one window has its own coordinates and
    must not set the scale. Without a mark, a `computer.read` call is taken to be the desktop.
    """
    for block in _images(result):
        scope = _scope(block)
        if scope == "desktop" or (scope is None and _DESKTOP_READ.search(code)):
            size = png_size(str(block.get("data") or ""))
            if size is not None and size[0] > RULERS[0] and size[1] > RULERS[1]:
                return size
    return None


def _inside(point: tuple[float, float], box: Box) -> bool:
    return box[0] <= point[0] < box[0] + box[2] and box[1] <= point[1] < box[1] + box[3]


class Pointer:
    """Keeps the displays of the last desktop screenshot and turns its points into points of the main screen."""

    def __init__(self, screen: Size | None, desktop: Callable[[], Box | None] = lambda: None):
        """``desktop`` tells where all displays are now (``desktop_bounds``): one may be connected or moved while the bridge runs."""
        self._screen = screen
        self._desktop = desktop
        self._displays: list[Box] = []

    def saw(self, code: str, result: Any) -> None:
        """A tool call finished; if it was a desktop screenshot, its size sets the scale."""
        if desktop_size(code, result) is not None:
            self._displays = display_boxes(code, result, self._desktop())

    def on_another_screen(self, code: str) -> bool:
        """Whether the step names a spot on a display other than the main one, where nothing can be drawn."""
        point = point_in(code)
        on = [_inside(point, box) for box in self._displays] if point is not None else []
        return any(on) and not on[0]

    def place(self, code: str) -> tuple[float, float] | None:
        point = point_in(code)
        if point is None or not self._displays or self._screen is None or self.on_another_screen(code):
            log.info(
                "Guide step not placed: point %s, screenshot %s, screen %s",
                "found" if point else "missing", self._displays, self._screen,
            )
            return None
        x, y, width, height = self._displays[0]
        spot = ((point[0] - x) * self._screen[0] / width, (point[1] - y) * self._screen[1] / height)
        return spot if _finite(spot) else None


class _Rect(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double), ("w", ctypes.c_double), ("h", ctypes.c_double)]


def _system_metrics():
    metrics = ctypes.WinDLL("user32").GetSystemMetrics
    metrics.argtypes = [ctypes.c_int]
    metrics.restype = ctypes.c_int
    return metrics


def screen_size() -> Size | None:
    """The main screen's size in points, the units the overlay draws in; None where unknown."""
    try:
        if sys.platform == "darwin":
            graphics = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
            graphics.CGMainDisplayID.restype = ctypes.c_uint32
            graphics.CGDisplayBounds.restype = _Rect
            graphics.CGDisplayBounds.argtypes = (ctypes.c_uint32,)
            bounds = graphics.CGDisplayBounds(graphics.CGMainDisplayID())
            return (bounds.w, bounds.h)
        if sys.platform == "win32":
            metrics = _system_metrics()
            return (float(metrics(0)), float(metrics(1)))
        if sys.platform.startswith("linux"):
            return _x11_screen_size()
    except (OSError, AttributeError):
        return None
    return None


def desktop_bounds() -> Box | None:
    """All displays together, with the main one's top left at (0, 0), so another to its left starts below 0; None where
    unknown. X11 has one screen for all of them."""
    try:
        if sys.platform == "darwin":
            graphics = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
            graphics.CGDisplayBounds.restype = _Rect
            graphics.CGDisplayBounds.argtypes = (ctypes.c_uint32,)
            ids, count = (ctypes.c_uint32 * 32)(), ctypes.c_uint32()
            if graphics.CGGetActiveDisplayList(32, ids, ctypes.byref(count)) != 0 or not count.value:
                return None
            boxes = [graphics.CGDisplayBounds(ids[n]) for n in range(count.value)]
            left, top = min(box.x for box in boxes), min(box.y for box in boxes)
            return (left, top, max(box.x + box.w for box in boxes) - left, max(box.y + box.h for box in boxes) - top)
        if sys.platform == "win32":
            metrics = _system_metrics()
            left, top, width, height = (float(metrics(n)) for n in (76, 77, 78, 79))  # SM_XVIRTUALSCREEN and the next
            return (left, top, width, height) if width and height else None
    except (OSError, AttributeError):
        return None
    return None


def _x11_screen_size() -> Size | None:
    # ponytail: the whole X screen in pixels, right for one monitor at scale 1; XRandR's primary output and GDK_SCALE otherwise.
    x11 = ctypes.CDLL("libX11.so.6")
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XOpenDisplay.argtypes = (ctypes.c_char_p,)
    x11.XDefaultScreen.argtypes = (ctypes.c_void_p,)
    x11.XDisplayWidth.argtypes = x11.XDisplayHeight.argtypes = (ctypes.c_void_p, ctypes.c_int)
    x11.XCloseDisplay.argtypes = (ctypes.c_void_p,)
    display = x11.XOpenDisplay(None)
    if not display:
        return None
    try:
        screen = x11.XDefaultScreen(display)
        return (float(x11.XDisplayWidth(display, screen)), float(x11.XDisplayHeight(display, screen)))
    finally:
        x11.XCloseDisplay(display)
