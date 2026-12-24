"""Gets the driver ready when the user starts to speak and no task runs, so that the task they say does not wait for it.

On Windows a task's first call waited 1.56 s (median of 29 tasks, 2026-12-23): 0.75 s for the worker's Python, 0.5 s to
connect to the native driver, 0.28 s for the listing itself. Since patch 0015 a reset starts the next worker's Python,
but not the native driver, which must not start before a call's input guard is set; and before the first task there is no
reset. So the first task still waits for both, and a later one for the connection. A spoken request took 4 s or more from
its first sound to its task, so both can be done by then.

``CONNECT_ONLY`` is one ordinary computer_use call, so the driver sets its input guard around it as around any other. It
starts the worker and connects, and that is all: it lists no app, reads no window, takes no picture and sends no input,
and no words or sound are given to it. The task still lists the apps itself, when it starts, under its own checks.

A driver that no task used within ``KEEP_S`` is let go again. Whatever fails here leaves the task as it was without it.
"""

import asyncio
import contextvars
import logging
import sys
import time
from typing import Any, Awaitable, Callable

from .code_loop import Worker

# Names inside the driver's SDK, at the commit in scripts/computer-use.ref: if one goes, this call fails and the task
# connects at its own first call, as before. The name is removed again: nothing is left for the model's code.
CONNECT_ONLY = """\
from computer_use.interaction.query.instances.scope import connected_platform
computer._executor.run(lambda: connected_platform(computer._controller))
del connected_platform
"""
CONNECT_TITLE = "Get ready"
KEEP_S = 60.0  # how long a connected worker is kept with no task
CONNECT_S = 10.0  # how long a connection may take: it holds the driver's lock, so a stop's reset waits behind it
WAIT_S = 2.0  # how long a task waits for a connection under way; the listing's own time limit starts after it

_LOG = logging.getLogger(__name__)


class Warmth:
    """``call()`` sends ``CONNECT_ONLY`` to the driver; ``busy()`` says whether a run goes on or waits to start."""

    def __init__(self, worker: Worker, busy: Callable[[], bool], platform: str = sys.platform):
        self.platform = platform
        self._worker = worker
        self._busy = busy
        self._call: Callable[[], Awaitable[Any]] | None = None  # None until the agent is built, and once it closed
        self._warming: asyncio.Future | None = None
        self._letting_go: asyncio.Future | None = None
        self._timer: asyncio.TimerHandle | None = None
        self._connected: int | None = None  # the worker's count of calls when it was connected here, else None
        self._ok: bool | None = None  # how the last connection ended, not yet said to a task
        self._ms = 0.0

    def use(self, call: Callable[[], Awaitable[Any]] | None) -> None:
        """The driver to connect, once there is one; None when it closes."""
        self._call = call
        if call is None:
            self._stop_timer()

    def warm(self) -> bool:
        """Start connecting, without waiting for it; False when there is nothing to do."""
        if self.platform != "win32" or self._call is None or self._busy() or _going(self._warming):
            return False
        clearing = self._worker.clearing or _going(self._letting_go)
        if not clearing:
            if self._holds():
                self._keep()  # connected already: kept for as long again
                return False
            if not self._clean():
                return False
        self._stop_timer()
        self._ok = None
        # In a context of its own: the driver's connection drops a call made in an activity turn that has ended.
        self._warming = asyncio.get_running_loop().create_task(self._connect(), context=contextvars.Context())
        return True

    async def ready(self, mark: Callable[..., None]) -> None:
        """Before a task's first call: wait a little for what is under way here. Nothing is cancelled then: the driver
        resets itself after a cancelled call, and the connection's lock holds the task's calls until this one ends."""
        self._stop_timer()
        going = [each for each in (self._warming, self._letting_go) if _going(each)]
        if not going and self._ok is None:
            return
        started = time.monotonic()
        if going:
            await asyncio.wait(going, timeout=WAIT_S)
        warmed = self._warming is not None
        ready = self._ok is True and self._holds()  # not one that a stop reset since
        if warmed:
            mark("driver_warm", ready=ready, waited_ms=round((time.monotonic() - started) * 1000, 1),
                 **({"connect_ms": self._ms} if self._ok is not None else {}))
        self._ok, self._warming = None, self._warming if _going(self._warming) else None

    def _holds(self) -> bool:
        """Whether the worker is the one connected here, with no call of a task's in it since."""
        return self._connected == self._worker.started and not self._worker.fresh

    def _clean(self) -> bool:
        """Whether the worker is a new one: reset, and the driver confirmed it, or never used."""
        worker = self._worker
        return not worker.unconfirmed and not worker.calls and (worker.fresh or worker.started == 0)

    async def _connect(self) -> None:
        await self._worker.cleared()  # a reset under way: the worker after it is the one to connect
        call = self._call
        if call is None or self._busy() or not self._clean():
            return
        started = time.monotonic()
        self._worker.fresh = False  # a stop, a pause and a task's end reset it from here on
        self._connected = self._worker.started
        hung = False
        try:
            ok = getattr(await asyncio.wait_for(call(), CONNECT_S), "isError", None) is not True
        except Exception as error:  # noqa: BLE001 - the task's own first call meets it again
            _LOG.info("Getting the driver ready failed: %s", type(error).__name__)
            ok, hung = False, isinstance(error, TimeoutError)
        self._ok, self._ms = ok, round((time.monotonic() - started) * 1000, 1)
        if hung:
            self._time_up()  # not kept: the driver resets the worker after a call given up
        elif not self._busy():
            self._keep()

    def _keep(self) -> None:
        self._stop_timer()
        if self._call is not None:
            self._timer = asyncio.get_running_loop().call_later(KEEP_S, self._time_up)

    def _stop_timer(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _time_up(self) -> None:
        self._timer = None
        if self._busy() or not self._holds():
            return  # a run resets the worker at its end
        self._ok = None
        self._letting_go = asyncio.get_running_loop().create_task(self._worker.clear(idle=True),
                                                                  context=contextvars.Context())


def _going(work: asyncio.Future | None) -> bool:
    return work is not None and not work.done()
