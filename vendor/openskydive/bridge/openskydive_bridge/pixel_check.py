"""``run_plan``'s ``region_change`` check: did the pixels around a step's point change after it ran.

A picture of the app's window is taken just before the step: after the plan's own boundary
checks and after the bridge's yes (``Desktop.act``'s ``ready``), so neither a pause nor a change
while the question was open is taken for the step's. It is compared with fresh pictures
after it, around the step's ``at`` point, until enough of that box changed or time runs out
(``pixels.compare``). The pictures are the driver's per-window captures (``window_frames``), so
a window covered by another one is still compared on its own pixels.

The answer is one of three (``Verdict``): the pixels changed; they did not within the time; or
it cannot be told, because after the step there was no usable picture (none, the window not on
screen, its coordinates stale) or the picture changed size. "Cannot tell" is never a pass, and
it is not evidence that the step did nothing either: the model should look, not repeat the step.

``told`` says each of the three to the model (a step that cannot be told is said to have run,
with "do not repeat it, read the app once"), and ``logged`` names it for the run log (ok,
unchanged, cannot tell); run_plan ends the plan after a step that did not change or cannot tell.
The reads after the step are held to ``TIMEOUT`` plus ``READ_TIMEOUT`` and to the plan's own time:
a read that raises or does not answer is "cannot tell" too, so the model hears the step ran.
"""

import asyncio
import time
from dataclasses import dataclass
from typing import Awaitable, Callable

from .pixels import Unreadable, box_around, compare, decode
from .window_frames import Frame, FrameSource, unusable

KIND = "region_change"
TIMEOUT = 1.5  # PR #6's figure for this check
POLL = 0.1
# The most the reads after a step may take beyond TIMEOUT, in all: a read that hangs or fails there is
# "cannot tell", never a failed step (the step ran). One read of a window takes about 0.2 s (desktop, 12-16).
READ_TIMEOUT = 10.0


CHANGED, UNCHANGED, UNKNOWN = "changed", "unchanged", "cannot tell"


@dataclass(frozen=True)
class Verdict:
    state: str  # CHANGED, UNCHANGED or UNKNOWN
    detail: str


class NoPicture(Exception):
    """No usable picture of the window; the message says why."""


async def picture(frames: FrameSource | None, app: str) -> tuple[Frame, object]:
    """A fresh picture of the app's window and its decoded pixels, or NoPicture."""
    if frames is None:
        raise NoPicture("pictures of the window are not available here")
    frame = await frames.latest(app)
    if isinstance(frame, str):
        raise NoPicture(frame)
    try:
        return frame, decode(frame.data)
    except Unreadable as error:
        raise NoPicture(f"the window's picture could not be read ({error})") from error


async def region_verdict(
    frames: FrameSource | None,
    app: str,
    before: tuple[Frame, object],
    at: tuple[float, float],
    *,
    timeout: float = TIMEOUT,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> Verdict:
    """Whether the box around ``at`` changed from ``before``, read again until ``timeout``."""
    frame, image = before
    if not frame.holds(*at):
        return Verdict(UNKNOWN, f"the point {_point(at)} is outside the window's picture "
                                f"({frame.width}x{frame.height} px)")
    box = box_around(at[0], at[1], frame.width, frame.height)
    deadline = clock() + timeout
    while True:
        try:
            later, after = await picture(frames, app)
        except NoPicture as error:
            return Verdict(UNKNOWN, f"no picture to check against: {error}")
        why = unusable(later)
        if why is not None:
            return Verdict(UNKNOWN, f"no usable picture to check against: {why}")
        last = compare(image, after, box)
        if not last.comparable:
            return Verdict(UNKNOWN, f"the window's picture changed size ({frame.width}x{frame.height} to "
                                    f"{later.width}x{later.height} px), so its pixels cannot be compared")
        if last.changed:
            return Verdict(CHANGED, f"the pixels around {_point(at)} changed ({last.describe()})")
        if clock() >= deadline:
            return Verdict(UNCHANGED, f"the pixels around {_point(at)} did not change within {timeout:g} s "
                                      f"({last.describe()})")
        await sleep(POLL)


def told(verdict: Verdict) -> str:
    """What the model is told about a step with this check, after the step's number and title."""
    if verdict.state == CHANGED:
        return f"ran, and {verdict.detail}."
    if verdict.state == UNCHANGED:
        return (f"ran, but {verdict.detail}: it may not have taken effect. Read the app before trying it "
                "again.")
    return (f"ran; whether it took effect cannot be told: {verdict.detail}. Do not repeat this step because of "
            "this: read the app once to see what it did.")


def logged(verdict: Verdict) -> str:
    """The run log's result for a step with this check."""
    return {CHANGED: "ok", UNCHANGED: "unchanged"}.get(verdict.state, "cannot tell")


def _point(at: tuple[float, float]) -> str:
    return f"({at[0]:g}, {at[1]:g})"
