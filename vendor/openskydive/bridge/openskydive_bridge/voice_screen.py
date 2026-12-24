"""The picture cloud voice may get with a sentence: small, one per sentence, and only where the user turned it on.

Package C measured three ways to show the Qwen voice session the screen (qa/screen_probe, notes in the pull request):
a stream at 1 fps, one picture attached to each spoken sentence, and none. One picture a sentence answered every
"what is on the screen" question the stream did (8/8 against 0/8 without), at no extra delay when it is small
(640x360), and sends nothing while nobody speaks. So that is what goes, and nothing else:

* while a task runs (``voice_screen``): the newest picture the task's own model was given (a window the task may
  see, or a part of one). No new capture; with a cloud task model it already left the computer once, with a local
  one this is the first time.
* while no task runs (``voice_screen_idle``, a switch of its own): one read of the screen through the driver,
  never in Private mode and never while one app is shared.

The picture is scaled to fit ``SIZE`` (the task's) or ``IDLE_SIZE`` (the whole screen) and sent as a JPEG of
``QUALITY``. Which one goes, and when, is
decided by the session (``Session._voice_picture``) and by ``LiveVoice`` (one per sentence, only once the sentence
is the model's, never for a short command the computer keeps).
"""

from __future__ import annotations

import base64
import binascii
import io
import re
from typing import Any, Iterable, Mapping

SIZE = (640, 360)  # the largest the task's picture may be, each way
# The no-task picture is of the whole screen, so it is shrunk more: at 640x360 the model made up note labels in 2 of
# 12 answers, at 960x540 in none of 9 (qa/screen_probe, whiteboard seeds 12-14), for ~290 more tokens.
IDLE_SIZE = (960, 540)
QUALITY = 60
MAX_BYTES = 192 * 1024  # QwenLive.frame's own limit
IDLE_TITLE = "Showing the screen to cloud voice"
IDLE_CODE = 'computer.read(view="image")'
IDLE_TIMEOUT_S = 1.5  # a sentence is 1-3 s: a picture later than this would miss it

_DATA_URL = re.compile(r"^data:image/[a-z0-9.+-]+;base64,(.*)$", re.S | re.I)


def small_jpeg(data: bytes, size: tuple[int, int] = SIZE) -> bytes | None:
    """``data`` (PNG or JPEG) scaled down to fit ``size``, as a JPEG; None when it is not a picture."""
    try:
        from PIL import Image

        image = Image.open(io.BytesIO(data))
        image = image.convert("RGB")
        image.thumbnail(size)
        out = io.BytesIO()
        image.save(out, "JPEG", quality=QUALITY)
    except Exception:  # noqa: BLE001 - anything that is not a readable picture
        return None
    jpeg = out.getvalue()
    return jpeg if len(jpeg) <= MAX_BYTES else None


def _decoded(b64: str) -> bytes | None:
    try:
        return base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError):
        return None


def _pictures_in(content: Any) -> Iterable[str]:
    """Base64 of each picture given as a data URL in one message's content (OpenAI-style parts, as dicts)."""
    if not isinstance(content, list):
        return
    for part in content:
        if not isinstance(part, Mapping):
            continue
        url = part.get("image_url")
        url = url.get("url") if isinstance(url, Mapping) else url
        if not isinstance(url, str):
            url = part.get("image")
        found = _DATA_URL.match(url) if isinstance(url, str) else None
        if found:
            yield found.group(1)


class LatestPicture:
    """The newest picture the running task's model was given (``seen``: its messages as dicts, before each model
    call, from ``jiuwen_rails.PictureRail``)."""

    def __init__(self) -> None:
        self._b64: str | None = None

    def seen(self, messages: Iterable[Mapping[str, Any]]) -> None:
        newest = None
        for message in messages:
            for b64 in _pictures_in(message.get("content") if isinstance(message, Mapping) else None):
                newest = b64
        if newest is not None:
            self._b64 = newest

    def forget(self) -> None:
        self._b64 = None

    def take(self) -> bytes | None:
        """The picture, scaled down; None when the task's model has seen none yet."""
        data = _decoded(self._b64) if self._b64 else None
        return small_jpeg(data) if data else None


def picture_of_result(result: Mapping[str, Any]) -> bytes | None:
    """The one picture in a driver read's result (an MCP tool result as JSON), scaled down; None without exactly one
    (an error, no picture, or more than one, when which shows the screen cannot be told)."""
    if not isinstance(result, Mapping) or result.get("isError"):
        return None
    images = [block.get("data") for block in result.get("content") or []
              if isinstance(block, Mapping) and block.get("type") == "image"]
    if len(images) != 1 or not isinstance(images[0], str):
        return None
    data = _decoded(images[0])
    return small_jpeg(data, IDLE_SIZE) if data else None
