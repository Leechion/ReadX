"""The area mode's frame source: the newest picture of the agreed window, without a driver read per click.

``watch_area`` depends on this interface only. An implementation is opened for the window a driver picture is of
and hands out frames already mapped to that driver picture's pixels (the window's part, no rulers), so the loop's
coordinates, checks and clicks are the same as on a driver picture. The first implementation is the macOS screen
stream (``area_stream``, ScreenCaptureKit); Linux under X11 gets the same stream from its own helper (the window by
itself, ``area_stream.MODES``) and Windows from its Windows.Graphics.Capture helper (the window's place on screen).
Another source (the driver's own preview stream) needs only an opener here, not a change to the loop.

Where no source can be opened (no implementation on this system, no permission, the window not found), the opener
says why and the area mode reads the driver every cycle, as it always has.

Every method may block: the loop calls them through its ``run`` (a thread).
"""

import asyncio
import time
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Protocol


class WindowChanged(str):
    """A source's word that its window moved, changed size, went, or had another window over it, from a frame's
    own record. On Linux with the stream checks (``watch_area``) the loop ends on it: the driver's picture there is
    the window's own pixels even where another window covers them, so reading it instead would not see the cover."""


class Refused(str):
    """An opener's word that the area mode must not run at all, not merely without a source: the loop ends
    (``unsafe``) instead of reading the driver. On Linux the driver's picture is the window's own pixels even where
    another window covers them, and only the source tells covers; a helper whose cover rules are not the bridge's
    (``area_stream``) is such a case."""


@dataclass(frozen=True)
class Shot:
    """One frame, mapped to the driver picture: ``image`` (RGB) is the window's part of the picture at the driver
    picture's size and scale; ``got_at`` is when the source got it, on ``time.monotonic`` (the frame's time for
    ``watch_area.MAX_AGE``: no later than its capture, so a source subtracts what delivery it cannot see); ``seq``
    grows with every frame."""

    image: Any
    got_at: float
    seq: int

    def age(self, now: float | None = None) -> float:
        return max(0.0, (time.monotonic() if now is None else now) - self.got_at)


class FrameSource(Protocol):
    def next(self, after: int, wait: float) -> Shot | str | None:
        """The newest frame with ``seq`` above ``after``; None when none came within ``wait`` s (a still screen,
        the loop then reads the driver); or why the source cannot be used any more (also: a frame taken while the
        window was not where it was when the source opened). It may raise: the loop then stops using it."""

    # Optional: ``again(seq) -> Shot | None``, the frame ``seq`` (the newest handed out) once more, timed at the
    # latest moment the source itself confirmed the screen still showed it, or None when it cannot vouch for that.
    # A source without it is read anew from the driver on a still screen. (``watch_area`` asks with getattr.)
    # Optional: ``front() -> (known, pid)``, the app in front as ``foreground`` reads it, where the source can tell it
    # cheaply and currently; ``known`` False: the loop asks the system itself.
    # Optional: ``cover() -> (known, why, age)``, whether another window is over the area (``why`` None: nothing is),
    # and how many s ago the read that says so began.
    # A source whose frames are the window's own pixels (another window over it does not show) must offer it: the
    # loop asks before every click and stops when one is over it (``covered``) or it cannot be told
    # (``cover_unknown``). A source without it: the frames' pixels alone, as the driver's.

    def window_change(self) -> str | None:
        """Why the window is not where and as large as when the source opened (``moved``, ``changed size``, ``not
        on screen``, ``closed``), or None. Cheap: called every cycle."""

    def close(self) -> None:
        """Idempotent."""


# (driver picture's caption, window title, the window's part of the picture in px, the agreed area in its px:
# x0, y0, x1, y1) -> a source, or why there is none
Opener = Callable[[str, str, tuple[int, int], tuple[int, int, int, int]], "FrameSource | str"]


async def open_source(run: Callable[..., Awaitable], opener: Opener, *args) -> FrameSource | str:
    """What the opener gives, through the loop's ``run`` (a thread). A stop during it does not end the thread: the source
    it still opens is then closed, since nobody else has it and its helper would go on capturing the window."""
    opening = asyncio.ensure_future(run(opener, *args))
    try:
        return await asyncio.shield(opening)
    except asyncio.CancelledError:
        opening.add_done_callback(_close_unused)
        raise


def _close_unused(opening: asyncio.Future) -> None:
    if opening.cancelled() or opening.exception() is not None or isinstance(opening.result(), str):
        return
    asyncio.get_running_loop().run_in_executor(None, close_source, opening.result())  # it waits for the helper to end


def close_source(source: FrameSource) -> None:
    try:
        source.close()
    except Exception:  # noqa: BLE001 - the helper ends with its own exit
        pass


def missing(system: str | None = None) -> str:
    """Why this machine has no screen stream, in words for the person and the model (no file path), with how to
    get one. The bridge decides whether it has one when it starts, so a helper built or installed since needs a
    restart of openSkydive."""
    import os
    import sys
    from pathlib import Path

    system = system or sys.platform
    try:
        from . import screen_stream

        if system.startswith("linux"):
            from .x11 import session_problem

            problem = session_problem()
            if problem is not None:
                return f"the screen stream works on X11 only, and this is {problem}"
        if os.environ.get(screen_stream.ENV):
            if not os.access(screen_stream.helper_path(system), os.X_OK):
                return f"the helper {screen_stream.ENV} names cannot be run"
        elif not os.access(screen_stream.helper_path(system), os.X_OK):
            checkout = (Path(screen_stream.__file__).resolve().parents[1] / "native").is_dir()
            if checkout:
                script = "build-screen-stream-win.ps1" if system == "win32" else "build-screen-stream.sh"
                return f"the screen stream helper is not built: run scripts/{script}, then restart openSkydive"
            return "the screen stream helper is missing from this installation: reinstall openSkydive"
    except Exception as error:  # noqa: BLE001 - only the words depend on it
        return f"the screen stream could not be checked ({type(error).__name__})"
    return "the screen stream helper was not there when openSkydive started: restart openSkydive to use it"


def opener(system: str | None = None) -> tuple[Opener | None, str]:
    """The opener this machine has, and what it is (or why there is none: the driver every cycle)."""
    import sys

    if (system or sys.platform) in ("darwin", "linux", "win32"):
        from . import screen_stream

        why = screen_stream.offered(system)
        if why is None:
            from .area_stream import open_window_stream

            return open_window_stream, "screen stream"
        return None, why
    return None, f"no frame source on {system or sys.platform}"
