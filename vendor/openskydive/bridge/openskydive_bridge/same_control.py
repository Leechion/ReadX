"""Is the target at a new point the same control the user agreed to: watch_and_click's rules.

The user agrees to "keep clicking this control, here, in this window", not "whatever looks most
like the description": the model points at what looks most like it even when it is gone (see
``locate``). So the control is taken once, after the yes, and before every later click all of
these must hold, or the loop stops:

1. **Position**: the new point is inside the control's box, and the box found at the new point
   overlaps it by at least ``OVERLAP`` (intersection over union). Pictures are of the window, so
   the window moving does not matter; the control moving within it does.
2. **Text**: the text under the point is the same (spaces and case aside). Follow and Unfollow,
   Install and Uninstall, Save and Save As differ here.
3. **Row**: the text of the lines beside it (overlapping its height) is the same. A list where a
   row was deleted and the next moved into its place differs here, though its icon does not.
4. **Window**: at least ``WINDOW_SHARE`` of the window's text lines are shared (Jaccard). A
   wizard's next page with its button in the same place differs here, and so does a dialog whose
   one line changed ("Delete file A?" to "Delete file B?").

In 3 and 4 the digits of a line do not count: a counter, a score or a clock beside the control
changes with every click, and that is what repeated clicking is for. So rows or dialogs that
differ only in their numbers ("Invoice 1043", "Invoice 1044") are not told apart there.
5. **Look**: the control looks the same (``appearance``): pressed, selected or recoloured
   looks differ here.

The control's box is the text line under the point (the driver's text recognition), or, where
there is no text, a square of ``ICON`` px of the capture around it. Everything is in the delivered
picture's pixels, mapped from the capture's as the driver maps points (``point_check``). It needs
text recognition (macOS Vision, Windows OCR): without it, or in a window with no text at all,
there is no "same control" to hold to, and the loop does not start.

What it cannot tell apart: a control whose text, neighbours, window text and look are all the
same while its meaning changed. The click limit bounds that.
"""

import json
import math
import re
import sys
from dataclasses import dataclass

from .appearance import Box, Look, compare, look
from .point_check import LABEL, content_of
from .window_frames import Frame

# The window's own buttons (close, minimize, zoom or maximize), in points, from the corner they sit in: never clicked
# by a repeated click (a zoom clicked by mistake takes the window to full screen). macOS: top left; Windows: top right.
# Linux: the window manager's frame is not in the window's picture, but an app that draws its own title bar (Chrome,
# GTK header bars) puts them inside it, top right by default; kept out as on Windows, a little taller.
WINDOW_BUTTONS = {"darwin": ((84, 44), "left"), "win32": ((140, 32), "right"), "linux": ((140, 40), "right")}
BACKING = 2  # capture px per point assumed (the larger, so the corner kept out is never too small)
# Linux: X11 pictures are in screen px, and the screen stream refuses any scale but 1 (Xft.dpi scaling is per app).
BACKINGS = {"linux": 1}
ICON = 40  # px of the capture: the control's square where no text is under the point
SLACK = 3  # px of the picture around a line that still count as on it
OVERLAP = 0.6
WINDOW_SHARE = 0.7


@dataclass(frozen=True)
class Seen:
    """One picture of the window with its text lines, in the picture's pixels."""

    frame: Frame
    image: object  # RGB Pillow image
    content: tuple[int, int]  # the window's part of the picture
    scale: float  # capture px per picture px
    lines: tuple[tuple[str, Box], ...]  # (text, spaces and case aside; box)


@dataclass(frozen=True)
class Control:
    box: Box
    text: str
    row: frozenset[str]
    window: frozenset[str]
    look: Look
    size: tuple[int, int]  # the picture's

    def describe(self) -> str:
        return f"the text {quoted(self.text)}" if self.text else "no text"


def quoted(text: str) -> str:
    return json.dumps(text[:LABEL], ensure_ascii=False)


def _norm(text: str) -> str:
    return " ".join(text.split()).casefold()


def _kind(text: str) -> str:
    """A line with its numbers left out: what stays the same while a counter beside a control counts."""
    return re.sub(r"\d+", "#", text)


def seen(frame: Frame, image, found: dict, *, need_text: bool = True) -> Seen | str:
    """The picture with its text lines, or why it cannot be held to: no text recognition, or sizes that disagree.

    ``need_text=False`` (the area mode, where a game board may show no text at all): no lines is no lines.
    """
    elements, source = found.get("elements"), found.get("source")
    if not elements and need_text:
        why = " ".join(str(found.get("detail") or "").split())[:200]
        return ("the driver gave no text recognition for this window" + (f" ({why})" if why else "")
                + ", and without it the same control cannot be told from another")
    if not (isinstance(source, list) and len(source) == 2 and all(isinstance(v, int) and v > 0 for v in source)):
        return "the size of the driver's capture is unknown"
    content = content_of(frame, (source[0], source[1]))
    if content is None:
        return "the window changed size while it was read"
    scale = source[0] / content[0]
    lines = []
    for item in elements or []:
        if not (isinstance(item, list) and len(item) == 5 and isinstance(item[0], str)
                and all(isinstance(v, (int, float)) for v in item[1:])):
            continue
        label, left, top, width, height = item
        box = (int(left / scale), int(top / scale), int((left + width) / scale + 0.999),
               int((top + height) / scale + 0.999))
        lines.append((_norm(label), box))
    return Seen(frame, image, content, scale, tuple(lines))


def buttons_corner(content: tuple[int, int], scale: float, system: str | None = None) -> Box | None:
    """The corner of the window picture its own buttons are in, in the picture's pixels, or None on other systems."""
    found = WINDOW_BUTTONS.get(system or sys.platform)
    if found is None:
        return None
    (width, height), side = found
    backing = BACKINGS.get(system or sys.platform, BACKING)
    w, h = math.ceil(width * backing / scale), math.ceil(height * backing / scale)
    return (0, 0, w, h) if side == "left" else (content[0] - w, 0, content[0], h)


def touches(a: Box, b: Box | None) -> bool:
    return b is not None and a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def _at(view: Seen, x: float, y: float) -> tuple[Box, str]:
    """The control's box and text at (x, y): the smallest text line holding it, else a square around it."""
    under = [((b[2] - b[0]) * (b[3] - b[1]), text, b) for text, b in view.lines
             if b[0] - SLACK <= x <= b[2] + SLACK and b[1] - SLACK <= y <= b[3] + SLACK]
    if under:
        _, text, box = min(under)
        return box, text
    half = ICON / view.scale / 2
    width, height = view.content
    return (max(0, int(x - half)), max(0, int(y - half)), min(width, int(x + half + 1)),
            min(height, int(y + half + 1))), ""


def _row(view: Seen, box: Box) -> frozenset[str]:
    return frozenset(_kind(text) for text, (_, top, _, bottom) in view.lines if top < box[3] and bottom > box[1])


def control(view: Seen, x: float, y: float) -> Control | str:
    """The control at (x, y), as later points are held to it; or why it cannot be."""
    box, text = _at(view, x, y)
    looked = look(view.image, box, view.content)
    if looked is None:
        return "the target is too near the window's edge to keep its look"
    return Control(box, text, _row(view, box), _window(view), looked,
                   (view.frame.width, view.frame.height))


def _window(view: Seen) -> frozenset[str]:
    return frozenset(_kind(text) for text, _ in view.lines)


def _overlap(a: Box, b: Box) -> float:
    width = min(a[2], b[2]) - max(a[0], b[0])
    height = min(a[3], b[3]) - max(a[1], b[1])
    if width <= 0 or height <= 0:
        return 0.0
    shared = width * height
    return shared / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - shared)


def _share(a: frozenset, b: frozenset) -> float:
    return 1.0 if not a and not b else len(a & b) / len(a | b)


def differs(kept: Control, view: Seen, x: float, y: float, measured: dict) -> str | None:
    """Why (x, y) in ``view`` is not ``kept``'s control, or None when it is; notes the measures."""
    if (view.frame.width, view.frame.height) != kept.size:
        return f"the window's picture changed size from {kept.size[0]}x{kept.size[1]}"
    left, top, right, bottom = kept.box
    if not (left - SLACK <= x <= right + SLACK and top - SLACK <= y <= bottom + SLACK):
        return f"the point ({x:g}, {y:g}) is off the control agreed to"
    box, text = _at(view, x, y)
    measured["overlap"] = round(_overlap(box, kept.box), 2)
    if measured["overlap"] < OVERLAP:
        return "the control there is not where the agreed one was"
    if text != kept.text:
        now = f"the text {quoted(text)}" if text else "no text"
        return f"there is now {now} under the point, not {kept.describe()}"
    if _row(view, box) != kept.row:
        return "the text beside it changed (another row or item)"
    measured["window_share"] = round(_share(_window(view), kept.window), 2)
    if measured["window_share"] < WINDOW_SHARE:
        return "most of the window's text changed (another page or dialog)"
    looks = compare(kept.look, view.image)
    measured["shape"], measured["tone"] = looks.shape, looks.tone
    if not looks.same:
        return "it no longer looks the same (pressed, selected, or another control)"
    return None
