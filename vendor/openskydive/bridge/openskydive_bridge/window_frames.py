"""Pictures of one app's window, for local checks and the local model: what the driver delivers.

The source is the driver's own window capture, through the one driver connection the agent
already uses: ``computer.app("<app>").read(view="image")`` answers with a PNG of the app's
window (captured per window, so it is right even when other windows cover it) and a caption
with its size and whether the window is on screen. Its pixels are the ones the driver's
``app.click(at=...)`` and ``app.point(...)`` take, so a point found in a frame needs no
conversion before it is clicked. Nothing here captures the screen itself, and PR #6's capture
by display is not used.

Every read is asked about first, through the same ``authorize`` as every other call (Private
mode, pause, Esc), and runs without a step on the overlay, as ``run_plan``'s reads do.

A read that is refused, fails, or brings no picture gives a short reason instead of a frame;
the caller decides what that means (a check is then unknown, never passed). So does a reply with
more than one picture: the driver's clicks use the app's latest delivered picture, and which one
that is cannot be told here.

What the driver does with these reads (driver ``8f79c0b``, read from its source and tests):

* Each read delivers the picture again, changed or not; only within one call are identical
  pictures sent once. When a reply has no room left, the line is ``Image: deferred ...`` with no
  picture, which is a reason here.
* The picture is in delivered pixels: at most 2048 px on the longer side and 1536x1536 px in all,
  so a Retina window is scaled down (a 1440x900 pt window comes as 1944x1215). ``app.click(at=)``
  and ``app.point()`` take points in the app's latest delivered picture and map them back.
* A window picture's caption starts ``Image: window WxH px``; an app overview, a desktop, or an
  image of unknown source says ``coordinate mapping=unavailable`` or is not a window: its points
  are marked unusable here, as with ``Coordinate mapping: stale.`` / ``unavailable.``.
* Reading a picture only does not move the driver's tree baseline (pictures and trees are kept
  under separate keys) and keeps element numbers resolvable.
"""

import asyncio
import base64
import binascii
import re
import struct
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Protocol

from .app_selector import ambiguous, explain
from .plan_steps import app_handle

TITLE = "Look at the app"
# The most one driver read of a window's picture may take, after the bridge's yes; the read takes about
# 0.2 s (desktop, 12-16: p50 179 ms). A read that does not answer, or raises, is a reason, never a frame.
READ_TIMEOUT = 10.0
_SIZE = re.compile(r"^Image: window (\d+)x(\d+) px", re.MULTILINE)
_ON_SCREEN = re.compile(r"onScreen=(true|false|unknown)")
_NO_MAPPING = re.compile(r"Coordinate mapping: (?:stale|unavailable)|coordinate mapping=unavailable")
_WINDOW = re.compile(r"^Image: window \d+x\d+ px", re.MULTILINE)
_PNG = b"\x89PNG\r\n\x1a\n"
# The driver frames every delivered window picture with rulers this wide on the right and this tall at the
# bottom (computer_use_engine/visual/rulers.py MARGINS at 8f79c0b; a 1280x800 window arrives as 1344x838).
# A point on them is refused ("coordinates are in the screenshot ruler margin").
RULERS = (64, 38)


@dataclass(frozen=True)
class Frame:
    """One delivered picture of a window, as encoded bytes."""

    data: bytes
    width: int
    height: int
    taken_at: float  # monotonic seconds, when the reply came back
    on_screen: bool | None = None  # the driver's own sample during capture; None when it does not say
    points_usable: bool = True  # False when the driver says its coordinate mapping is stale or unavailable
    caption: str = field(default="", repr=False)
    image_id: str | None = None  # the driver's id for this delivery (``Image 3.1``), when it gives one
    margins: tuple[int, int] = (0, 0)  # the rulers on the right and at the bottom, not part of the window

    @property
    def content(self) -> tuple[int, int]:
        """The window's part of the picture, from its top-left corner: the picture without the rulers."""
        return self.width - self.margins[0], self.height - self.margins[1]

    def holds(self, x: float, y: float) -> bool:
        """Whether (x, y), in this frame's pixels, is on the window's part of the picture (not on a ruler)."""
        width, height = self.content
        return 0 <= x < width and 0 <= y < height


def unusable(frame: Frame) -> str | None:
    """Why a picture cannot be used to point at anything in the window, or None if it can."""
    if frame.on_screen is False:
        return "the app's window is not on screen (minimized, hidden or on another desktop space)"
    if not frame.points_usable:
        return "the driver says the coordinates of the window's picture cannot be used now"
    return None


class FrameSource(Protocol):
    async def latest(self, app: str) -> Frame | str:
        """A fresh picture of the app's window, or why there is none."""


def image_code(app: str | int) -> str:
    return f"{app_handle(app)}.read(view=\"image\")"


Authorize = Callable[[str, str], Awaitable[str | None]]
Call = Callable[[str, dict], Awaitable[Any]]


class DeliveredFrames:
    """Frames read through the driver connection, each one asked about first.

    ``call`` is the connection's ``call(name, arguments)``; it answers with the MCP tool result.
    """

    def __init__(self, call: Call, authorize: Authorize, clock: Callable[[], float] = time.monotonic,
                 timeout: float = READ_TIMEOUT):
        self._call = call
        self._authorize = authorize
        self._clock = clock
        self._timeout = timeout

    async def latest(self, app: str | int) -> Frame | str:
        code = image_code(app)
        note = await self._authorize(TITLE, code)
        if note is not None:
            return note
        try:
            result = await asyncio.wait_for(self._call("computer_use", {"title": TITLE, "code": code}),
                                            self._timeout)
        except TimeoutError:
            return f"the driver did not answer with the app's window within {self._timeout:g} s"
        except Exception as error:  # noqa: BLE001 - a failed read is a reason, as a refused one is
            return f"could not read the app's window ({type(error).__name__})"
        if getattr(result, "isError", False) and ambiguous(_caption(result)):
            return await explain(self._call, self._authorize, app)
        return frame_from_result(result, self._clock())


def _caption(result: Any) -> str:
    return "\n".join(_field(block, "text") or "" for block in getattr(result, "content", None) or []
                     if _field(block, "type") == "text")


def frame_from_result(result: Any, taken_at: float) -> Frame | str:
    """The window's picture in a ``computer_use`` result, or why there is none."""
    blocks = list(getattr(result, "content", None) or [])
    texts = [_field(block, "text") or "" for block in blocks if _field(block, "type") == "text"]
    caption = "\n".join(texts)
    if getattr(result, "isError", False):
        return "could not read the app's window: " + _short(caption or "the driver gave no reason")
    images = [block for block in blocks if _field(block, "type") == "image"]
    if not images:
        return "the driver gave no picture of the app's window" + (f": {_short(caption)}" if caption else "")
    if len(images) > 1:
        return (f"the driver gave {len(images)} pictures for the app, and which one its clicks would use cannot be "
                "told; read one window instead")
    image = images[0]
    try:
        data = base64.b64decode(_field(image, "data") or "", validate=True)
    except (binascii.Error, ValueError):
        return "the driver's picture could not be decoded"
    size = _png_size(data)
    if size is None:
        found = _SIZE.search(caption)
        if found is None:
            return "the driver's picture has no size"
        size = int(found.group(1)), int(found.group(2))
    on_screen = _on_screen(caption)
    return Frame(
        data,
        size[0],
        size[1],
        taken_at,
        on_screen=on_screen,
        points_usable=_NO_MAPPING.search(caption) is None and _WINDOW.search(caption) is not None,
        caption=caption,
        image_id=_image_id(image),
        margins=RULERS if size[0] > RULERS[0] and size[1] > RULERS[1] else (0, 0),
    )


def _on_screen(caption: str) -> bool | None:
    """The driver's ``onScreen`` sample, judged so that other text in the caption can only make it worse.

    The caption also carries the window's title, which the app chooses: a title saying ``onScreen=true``
    must not hide the driver's ``false``. Every ``onScreen=`` in it counts; if any says false, or they
    disagree, the window is taken as not on screen. (Likewise a title saying ``Coordinate mapping: stale``
    marks the picture unusable: wrongly cautious, never wrongly usable.)
    """
    seen = set(_ON_SCREEN.findall(caption))
    if not seen or seen == {"unknown"}:
        return None
    if seen == {"true"}:
        return True
    return False


# The title is taken up to the last quote followed by ", App: " where there is one: on Linux the driver
# quotes the app's name too (``Window 0: "Title", App: "Google Chrome"; computer.app(...)``), which a plain greedy
# match took into the title, so two reads of one window differed (Linux desktop, 12-18).
_WINDOW_LINE = re.compile(r'^Window (\d+)(?:: "(.*)"(?=, App: )|: "(.*)")?(?:,| \(|$)', re.MULTILINE)


# The driver's own lines (plan_steps): its header ``App: "X".`` alone on a line, or its window line
# ``Window 0: "Title", App: "X"`` (plain in older drivers), at a line's start: text the window shows (its recognised
# lines are in the same caption, quoted inside a list) is not read for it.
_APP = re.compile(r'(?m)^(?:App: "([^"\n]+)"\.?$|Window \d+(?:: ".*")?, App: (?:"([^"\n]+)"|([^\n",]+)))')


def app_of(caption: str) -> str | None:
    """The app a driver picture is of, as its caption's window line names it (``Window 0: "Title", App: "X"``)."""
    found = _APP.search(caption or "")
    return next(name for name in found.groups() if name).strip() if found else None


def window_of(caption: str) -> tuple[int, str] | None:
    """The window a picture is of, as its caption names it (``Window 0: "Title", App: X``): number and title."""
    found = _WINDOW_LINE.search(caption or "")
    return None if found is None else (int(found.group(1)), found.group(2) or found.group(3) or "")


def _image_id(block: Any) -> str | None:
    meta = _field(block, "_meta") or _field(block, "meta") or {}
    found = meta.get("computer-use", {}).get("imageId") if isinstance(meta, dict) else None
    return found if isinstance(found, str) else None


def _field(block: Any, name: str) -> Any:
    """A content block's field, whether the block is the MCP type or a plain dict."""
    return block.get(name) if isinstance(block, dict) else getattr(block, name, None)


def _png_size(data: bytes) -> tuple[int, int] | None:
    if len(data) < 24 or not data.startswith(_PNG) or data[12:16] != b"IHDR":
        return None
    width, height = struct.unpack(">II", data[16:24])
    return (width, height) if width and height else None


def _short(text: str, limit: int = 300) -> str:
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: limit - 1] + "…"
