"""The bridge's loop: one command per line in, until the input ends."""

import asyncio
import logging
import os
import subprocess
import sys
import threading
from typing import Awaitable, Callable, Protocol

from .protocol import Command, parse_command

log = logging.getLogger(__name__)

# How long the bridge may take to let go once its input has ended, before it ends itself.
CLOSE_SECONDS = 3.0
# How long a run that was ended may take to let go: more than the clean-ups that have limits of their own, the driver's
# reset (code_loop.RESET_WAIT) and the agent's abort (jiuwen_agent.ABORT_WAIT). The driver's end of a turn (``activity_turn``)
# has none, so a driver that does not answer it ends here.
LET_GO_SECONDS = 10.0
NOT_LET_GO = "The last task did not end, so openSkydive ended its helper"
# How long what the bridge started may take to end after it: longer than the 5 s the driver allows its own clean-up.
ORPHAN_SECONDS = 6


class CommandHandler(Protocol):
    def arrived(self, command: Command) -> None: ...

    async def handle(self, command: Command) -> None: ...

    async def close(self) -> None: ...


async def serve(
    read_line: Callable[[], Awaitable[str]],
    session: CommandHandler,
    on_input_end: Callable[[], None] = lambda: None,
) -> None:
    """Hand each command line to the session, one after the other; an empty read is the end of input.

    Lines are read while a command is still at work, and the session is told of each as it is read (``arrived``): a stop
    or a pause halts the task then, not once the command before it is done (cloud voice took 5 s to close on a silent
    line, and the task went on typing meanwhile).

    The input ends when the app goes away, even when it was ended by force. ``on_input_end`` is called then, before
    the session is closed: a task can fail to let go (on Windows, one ended while it asked for a confirmation went
    on and its close never returned), and the bridge must not outlive the app.
    """
    commands: asyncio.Queue[Command | None] = asyncio.Queue()  # None: no more come

    async def read() -> None:
        try:
            while line := await read_line():
                command = parse_command(line)
                if command is None:
                    if line.strip():
                        log.warning("Ignored a line that is not a command (%d characters)", len(line))
                    continue
                try:
                    session.arrived(command)
                except Exception as error:  # noqa: BLE001 - it is still handled in its turn
                    log.error("Command %s failed as it arrived: %s", command.type, type(error).__name__)
                commands.put_nowait(command)
        finally:
            commands.put_nowait(None)

    reading = asyncio.create_task(read())
    try:
        while (command := await commands.get()) is not None:
            try:
                await session.handle(command)
            except Exception as error:  # noqa: BLE001 - one bad command must not end the bridge
                log.error("Command %s failed: %s", command.type, type(error).__name__)
        await reading  # a read that failed says so here
    finally:
        reading.cancel()
        on_input_end()
        await session.close()


# Kills each process that is still there after a while, and still the one it was: its id and its start agree.
_KILL_LATER = """
sleep "$1"; shift
while [ $# -gt 1 ]; do
  [ "$(echo $(LC_ALL=C ps -o lstart= -p "$1"))" = "$2" ] && kill -9 "$1"
  shift 2
done
"""


def _own_programs(parent: int) -> list[str]:
    """The id and the start of each program ``parent`` started, and of what runs below them on this Python: the driver's
    workers. Anything else below them may be an app the driver opened for the user, which stays."""
    english = {**os.environ, "LC_ALL": "C"}  # five words for the start, whatever the user's language
    table = subprocess.run(["ps", "-axo", "pid=,ppid=,lstart=,args="], capture_output=True, encoding="utf-8", errors="replace",
                           timeout=1, env=english)
    rows = [line.split(None, 7) for line in table.stdout.splitlines()]
    found: list[str] = []
    parents = {str(parent)}
    while parents:
        below = [row for row in rows if len(row) == 8 and row[1] in parents]
        own = [row for row in below if row[1] == str(parent) or row[7].startswith(f"{sys.prefix}{os.sep}")]
        found += [word for row in own for word in (row[0], " ".join(row[2:7]))]
        parents = {row[0] for row in own}
    return found


def leave(code: int) -> None:
    """End this process now, and what it started soon after.

    The programs it started read the end of their input then, and the driver lets go of a button or key it holds. One
    that does not read its input is killed after ``ORPHAN_SECONDS``: the driver has a process group of its own, so the end
    of ours does not reach it. On Windows it runs in a job that ends with this process.
    """
    try:
        if sys.platform != "win32":
            subprocess.Popen(
                ["/bin/sh", "-c", _KILL_LATER, "sh", str(ORPHAN_SECONDS), *_own_programs(os.getpid())],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
            )
    finally:
        os._exit(code)


def end_within(seconds: float, exit: Callable[[int], object] = leave) -> threading.Timer:
    """End the process unless it has ended by itself within ``seconds``.

    A thread, not a timeout on the event loop: the loop may be the thing that is stuck. Nothing is cleaned up then.
    """

    def give_up() -> None:
        log.error("The bridge did not end within %.0f s of its input ending; ending it now", seconds)
        logging.shutdown()
        exit(1)

    return _after(seconds, give_up)


def let_go_within(
    seconds: float, say_why: Callable[[], object], exit: Callable[[int], object] = leave
) -> Callable[[], None]:
    """End the process, and say why, unless the returned function is called within ``seconds``.

    An agent that ignores its cancellation could act again as soon as the arbiter opens for the next run: only the end of
    its process rules that out. No request and no step of the old one goes to a new one by itself.
    """

    def give_up() -> None:
        end_within(1.0, exit)  # whatever saying so does
        log.error("A run did not let go within %.0f s of its end; ending the bridge", seconds)
        say_why()
        exit(1)

    return _after(seconds, give_up).cancel


def _after(seconds: float, then: Callable[[], None]) -> threading.Timer:
    timer = threading.Timer(seconds, then)
    timer.daemon = True
    timer.start()
    return timer
