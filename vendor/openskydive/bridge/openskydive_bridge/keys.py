"""Asks the app to get out of a step's way: to let go of Esc, or to let clicks through the bar.

While a task runs, the app holds Esc as a global shortcut so that Esc Esc can stop it.
A held shortcut never reaches other apps, so a step that presses keys first asks the
app to let go, waits until it has, and hands Esc back once the step is over.

The bar stays above every window, so a click the agent makes with the shared mouse where the bar is would land on
it. A step that uses that mouse asks the app to let its clicks through the bar in the same way.
"""

import asyncio
import logging
from typing import Any, Callable

log = logging.getLogger(__name__)

# How long a step waits for the app's answer before going ahead anyway.
READY_TIMEOUT = 1.0


class KeyHold:
    def __init__(self, kind: str, say: Callable[..., None], timeout: float):
        self._kind = kind  # the event that asks: "keys" or "pointer"
        self._say = say
        self._timeout = timeout
        self._ready = asyncio.Event()
        self.held = False

    async def hold(self) -> None:
        """Ask the app to get out of the way, and wait until it says it has. Asked for every step: the app may have
        taken back what it let go since a step that never ran."""
        self._ready.clear()
        self.held = True
        self._say(self._kind, active=True)
        try:
            await asyncio.wait_for(self._ready.wait(), self._timeout)
        except TimeoutError:
            log.warning("The app did not answer \"%s\" in time; the step goes ahead", self._kind)

    def ready(self) -> None:
        """The app is out of the way."""
        self._ready.set()

    def release(self, *_: Any) -> None:
        """The step is over: the app may take back what it let go."""
        if self.held:
            self.held = False
            self._say(self._kind, active=False)
