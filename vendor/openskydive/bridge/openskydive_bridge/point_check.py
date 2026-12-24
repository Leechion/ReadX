"""A cheap check of locate's candidate: what text the picture shows under the point.

The local model points at what looks most like the description even when the target is not
there (on real machines absent targets scored 0.65 to 0.92, as high as present ones), so its
answer is a candidate. This reads the app's window once more, with the driver's text
recognition (``read(view="image", visual="always")``: macOS Vision, Windows OCR), and says
which text line, if any, is under the candidate point. The model then judges whether that is
what it looks for: no Delete button, and the text under the point says "Cancel".

Why text and not the element from the app's tree: the driver (8f79c0b) has no way to ask
which element is at a point. Element positions exist only in each element's native details,
in screen coordinates, after a tree read, and a tree read here would move the tree the
model's own next read is compared with (it would get a diff against a tree it never saw).
A picture read does not touch that. So the check says what text is there, not what kind of
element; with no text under the point (an icon, a picture, empty space), or without text
recognition (Linux, or the driver could not run it), it says the point was not checked.

The text recognised is the app's own content: it is given to the model as quoted data. The reply
also shows it (recognised lines, titles), so the check's own line is found by a marker made anew
for each call, which no text on the screen can carry, and only when it is the one such line. The
picture's point is mapped to the capture as the driver maps it: through the window's part of the
picture, without the rulers the driver adds on the right and at the bottom.
"""

import ast
import asyncio
import json
import logging
import secrets
from dataclasses import dataclass
from typing import Any, Awaitable, Callable

from .plan_steps import app_handle
from .window_frames import RULERS, Frame

log = logging.getLogger(__name__)

MARK = "OSD_POINT_CHECK_"  # followed by a new random token for every check
MARGIN = 6  # px of the picture around a text line that still count as on it
# A model's point often falls on a button's edge, 8 to 10 px off its text line (Windows, line 4, 0aeb2d3): the
# nearest line within NEAR px of the picture is given with its distance, so the model still reads what is there.
NEAR = 24
LABEL = 80  # characters of a recognised line given to the model
# The most the check's one driver read (with text recognition) may take; past it the candidate is unchecked.
CHECK_TIMEOUT = 15.0
_PNG = [137, 80, 78, 71, 13, 10, 26, 10]

Call = Callable[[str, dict], Awaitable[Any]]
Authorize = Callable[..., Awaitable[str | None]]


@dataclass(frozen=True)
class Checked:
    note: str  # for the model, after the candidate
    result: str  # for the run log: text, no_text, unchecked
    text: str | None = None
    # The driver call failed or ran out of time. A cancelled call resets the driver's session, which drops the
    # names it was keeping (osd_locate_N), so the answer must not offer one.
    names_lost: bool = False


def new_mark() -> str:
    """A marker no app text can carry: the reply also shows text from the screen (recognised lines, titles)."""
    return MARK + secrets.token_hex(16)


def check_code(app: str | int, mark: str, window: int | None = None, settle: bool = True) -> str:
    """One driver call: read the window with text recognition and print the lines' boxes after ``mark``.

    OCR boxes use source pixels. MCP can resize the displayed screenshot and add rulers or labels.
    No imports and no hidden names, so Private mode lets it through as it does the picture read.
    ``window`` reads that window of the app (its number in the driver's caption) rather than its own pick.
    ``settle=False`` adds ``settle="none"`` (driver patch 0002): on Windows the picture is taken without first
    waiting until 500 ms after the driver's last input. Only watch_area's background check asks for it.
    """
    which = "" if window is None else f", window={int(window)}"
    which += "" if settle else ', settle="none"'
    return (
        f"osd_check = {app_handle(app)}.read(view=\"image\", visual=\"always\"{which})\n"
        "osd_check_v = osd_check.visual\n"
        f"print({mark!r}, repr([list((osd_check.source_screenshot or b\"\")[:24]), "
        "None if osd_check_v is None else [[e.label, *e.rect] for e in osd_check_v.elements], "
        "\"\" if osd_check_v is None else osd_check_v.detail]))"
    )


def parse(result: Any, mark: str) -> dict | None:
    """What ``check_code`` printed after ``mark``, or None: no such line, more than one, or not as printed."""
    lines = []
    for block in getattr(result, "content", None) or []:
        text = getattr(block, "text", None) if not isinstance(block, dict) else block.get("text")
        lines += [line for line in (text or "").splitlines() if line.startswith(mark + " ")]
    if len(lines) != 1:
        return None
    try:
        header, elements, detail = ast.literal_eval(lines[0][len(mark) + 1:])
    except (ValueError, SyntaxError, TypeError, MemoryError, RecursionError):
        return None
    source = None
    if isinstance(header, list) and len(header) == 24 and header[:8] == _PNG:
        width = int.from_bytes(bytes(header[16:20]), "big")
        height = int.from_bytes(bytes(header[20:24]), "big")
        source = [width, height] if width and height else None
    return {"source": source, "elements": elements, "detail": detail if isinstance(detail, str) else ""}


def content_of(frame: Frame, source: tuple[int, int]) -> tuple[int, int] | None:
    """The window's part of the delivered picture, given the capture's size, or None if it cannot be told.

    The driver scales the capture to fit, then adds its rulers (or none, when it must shrink an
    image to fit its output limit); its integer sizes leave at most a pixel of rounding. The
    margins that make both axes agree are the ones used.
    """
    for margins in (RULERS, (0, 0)):
        width, height = frame.width - margins[0], frame.height - margins[1]
        if width <= 0 or height <= 0:
            continue
        scale = source[0] / width
        if abs(source[1] / scale - height) <= 1.5:
            return width, height
    return None


def text_at(found: dict, frame: Frame, x: float, y: float) -> Checked:
    """Which recognised line holds (x, y) of ``frame``, from what ``check_code`` printed."""
    source, elements = found.get("source"), found.get("elements")
    if not elements:
        # The driver gives an index only with lines in it; with none (Linux at 8f79c0b: empty, with a detail
        # saying why) it has no text recognition here, which says nothing about what is under the point.
        why = " ".join(str(found.get("detail") or "").split())[:200]
        return Checked("Not checked: the driver gave no text recognition for this picture"
                       + (f" ({why})." if why else "."), "unchecked")
    if not (isinstance(source, list) and len(source) == 2 and all(isinstance(v, int) and v > 0 for v in source)):
        return Checked("Not checked: the size of the driver's capture is unknown.", "unchecked")
    content = content_of(frame, (source[0], source[1]))
    if content is None:
        return Checked("Not checked: the window changed size since its picture was read.", "unchecked")
    # The rulers are known from the delivered picture itself (window_frames), whatever the capture holds: on
    # Windows the capture came out in the delivered picture's proportions, so ``content`` alone missed them.
    if not (0 <= x < min(content[0], frame.content[0]) and 0 <= y < min(content[1], frame.content[1])):
        return Checked("Not checked: the point is on the picture's ruler, not on the window.", "unchecked")
    # As the driver maps a delivered point to its capture (ImageCoordinates.source_point).
    scale_x, scale_y = source[0] / content[0], source[1] / content[1]
    sx, sy, margin = x * scale_x, y * scale_y, MARGIN * scale_x
    under, near = [], []
    for item in elements:
        if not (isinstance(item, list) and len(item) == 5 and isinstance(item[0], str)
                and all(isinstance(v, (int, float)) for v in item[1:])):
            continue
        label, left, top, width, height = item
        if left - margin <= sx <= left + width + margin and top - margin <= sy <= top + height + margin:
            under.append((width * height, label))
        else:  # how far, in the picture's pixels, from the point to the line's box
            dx = max(left - sx, 0, sx - (left + width)) / scale_x
            dy = max(top - sy, 0, sy - (top + height)) / scale_y
            near.append(((dx * dx + dy * dy) ** 0.5, label))
    if not under:
        close = min((item for item in near if item[0] <= NEAR), default=None)
        if close is not None:
            label = " ".join(close[1].split())[:LABEL]
            return Checked(f"No text right under the point; the nearest text, {round(close[0])} px away in the "
                           f"picture, is {json.dumps(label, ensure_ascii=False)} (text recognition, which says "
                           "nothing of what kind of element it is). The point may be on that text's button or row, "
                           "or beside it: judge from it, and from the picture, whether this is the target before "
                           "clicking.", "near", label)
        return Checked("Not checked against a name: the picture shows no text under the point or within "
                       f"{NEAR} px of it (an icon, a picture or empty space); look at the picture before relying "
                       "on it.", "no_text")
    label = " ".join(min(under)[1].split())[:LABEL]
    return Checked(f"Under the point the picture shows the text {json.dumps(label, ensure_ascii=False)} (text "
                   "recognition, which says nothing of what kind of element it is). Judge from it whether this is "
                   "the target before clicking.", "text", label)


def text_checker(call: Call, authorize: Authorize, timeout: float = CHECK_TIMEOUT,
                 recognize=None) -> Callable[[str, Frame, int, int], Awaitable[Checked]]:
    """The check as locate takes it: asked about as any read, then one driver call (at most ``timeout`` s).

    ``recognize`` (``screen_text.recognizer``) reads the text where the driver gives none (Linux)."""

    async def check(app: str, frame: Frame, x: int, y: int) -> Checked:
        mark = new_mark()
        code = check_code(app, mark)
        note = await authorize("Check the point", code)
        if note is not None:
            return Checked("Not checked: reading the window again was not allowed.", "unchecked")
        try:
            result = await asyncio.wait_for(call("computer_use", {"title": "Check the point", "code": code}),
                                            timeout)
        except Exception:  # noqa: BLE001 - the candidate is still given, unchecked (a timeout too)
            log.warning("locate: could not read the window again to check the point")
            return Checked("Not checked: the window could not be read again.", "unchecked", names_lost=True)
        found = None if getattr(result, "isError", False) else parse(result, mark)
        if found is None:
            return Checked("Not checked: the driver did not say what text is in the window.", "unchecked")
        from .screen_text import filled

        found = await filled(found, result, recognize)
        if isinstance(found, str):
            return Checked(f"Not checked: {found}.", "unchecked")
        return text_at(found, frame, x, y)

    return check
