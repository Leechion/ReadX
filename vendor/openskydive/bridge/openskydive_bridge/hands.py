"""Asks the app to step its bar aside while an area agreement clicks, and says when that is over.

The overlay's bar stays above every window, so a click the area mode sends at a point on the screen
that the bar covers would land on the bar. Once you have allowed the clicking and the Authorizer holds
the agreement, the bridge says ``hands`` busy (with the agreement's id and when it ends, Unix ms). The
app holds Esc as the stop key, collapses to the pill and lets mouse events through the bar, and only
then answers ``hands_ready`` with ``ok: true``. No answer within ``READY_TIMEOUT``, ``ok: false``, or
only answers for another agreement (ignored): not one click. Every busy said is followed by exactly
one ``hands`` free, said even after the run has ended (a stop ends the run before its loop lets go).
"""

import asyncio
import time
from typing import Callable

from .protocol import Event

READY_TIMEOUT = 1.0  # s the bridge waits for the app to say the bar lets the clicks through
NO_ANSWER = "the overlay did not answer within {timeout:g} s, so it could not step aside and hold Esc as the stop key"
REFUSED = "the overlay could not step aside and hold Esc as the stop key"
ENDED = "the run had ended"
NO_OVERLAY = "nothing here can ask the overlay to step aside and hold Esc as the stop key"


class HandsHold:
    """The busy and free of one run's area agreements, and the app's answers to them."""

    def __init__(self, task: str, emit: Callable[[Event], None], live: Callable[[], bool],
                 timeout: float = READY_TIMEOUT, wall: Callable[[], float] = time.time):
        self._task = task
        self._emit = emit
        self._live = live
        self._timeout = timeout
        self._wall = wall
        self._pending: tuple[str, asyncio.Future] | None = None
        self._busy: set[str] = set()  # agreements said busy and not yet free

    async def busy(self, agreement: str, seconds: float) -> str | None:
        """Say busy for ``agreement``, which lasts ``seconds`` from about now, and wait for the app's answer.

        None once it says the bar lets the clicks through; else why not (the caller clicks nothing)."""
        if not self._live():
            return ENDED
        if agreement in self._busy or self._pending is not None:
            return REFUSED  # one agreement at a time, each said busy once
        # The loop's own time starts after the answer: the end said covers the wait too.
        until_ms = round((self._wall() + seconds + self._timeout) * 1000)
        future = asyncio.get_running_loop().create_future()
        self._pending = (agreement, future)
        self._busy.add(agreement)
        self._emit(Event("hands", {"task": self._task, "state": "busy", "agreement": agreement,
                                   "until_ms": until_ms}))
        try:
            ok = await asyncio.wait_for(future, self._timeout)
        except TimeoutError:
            return NO_ANSWER.format(timeout=self._timeout)
        finally:
            self._pending = None
        return None if ok else REFUSED

    def ready(self, agreement: str, ok: bool) -> None:
        """The app's ``hands_ready``: counts only for the agreement it is waiting on."""
        if self._pending is None:
            return
        waiting, future = self._pending
        if waiting == agreement and not future.done():
            future.set_result(bool(ok))

    def free(self, agreement: str) -> None:
        """The agreement is over: said once for each busy, whether the run goes on or not."""
        if agreement in self._busy:
            self._busy.discard(agreement)
            self._emit(Event("hands", {"task": self._task, "state": "free", "agreement": agreement}))


async def no_overlay(agreement: object, seconds: float) -> str:
    """Where nothing can ask the overlay: the answer is always no."""
    return NO_OVERLAY
