"""Keeps stdout for protocol events alone."""

import asyncio
import codecs
import io
import os
import queue
import sys
import threading
import time
from typing import Awaitable, Callable, TextIO


def claim_stdout() -> TextIO:
    """Return the only stream that reaches the real stdout.

    Everything else that writes to stdout afterwards, including libraries and
    child processes, lands on stderr, so stray text cannot corrupt the events.
    """
    sys.stdout.flush()
    events = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", newline="\n")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    sys.stdout = sys.stderr
    return events


def stdin_reader(on_end: Callable[[], object] = lambda: None) -> Callable[[], Awaitable[str]]:
    """Return the coroutine that reads the next command line from stdin; ``""`` is the end of input.

    A thread reads all the time and calls ``on_end`` itself at the end of input, so that it is noticed also while a
    command does not return or the event loop is blocked.

    Commands are UTF-8, as the app writes them, whatever code page or locale this process started with.
    """
    lines: queue.SimpleQueue[str | Exception] = queue.SimpleQueue()
    next_line = _line_source()

    def pump() -> None:
        end: str | Exception = ""
        try:
            while line := next_line():
                lines.put(line)
        except Exception as error:  # noqa: BLE001 - raised where the lines are read
            end = error
        on_end()
        lines.put(end)

    async def read_line() -> str:
        # Through a thread also when a line waits: a burst of commands must leave the event loop its turns.
        item = await asyncio.to_thread(lines.get)
        if isinstance(item, Exception):
            raise item
        return item

    threading.Thread(target=pump, name="stdin", daemon=True).start()
    return read_line


def _line_source() -> Callable[[], str]:
    """What waits for the next line of stdin.

    On Windows a thread blocked in ``ReadFile`` on the stdin pipe stalls every other call that asks about that
    handle. Loading a DLL that brings its own C runtime does ask (the runtime checks each standard handle while it
    starts), so the first ``import numpy`` in any thread hung until the app sent another line, and the first task
    sat at Thinking. There the pipe is polled with ``PeekNamedPipe`` and read only when bytes are waiting, so no
    read is ever left pending. A Windows console or file is read by ``sys.stdin``.
    """
    sys.stdin.reconfigure(encoding="utf-8", errors="strict")
    if sys.platform != "win32":
        # Not sys.stdin: Python aborts when it exits while a thread waits in there.
        return _Lines(sys.stdin.fileno(), _utf8()).read_line
    piped = _WindowsPipeLines.open(sys.stdin)
    return sys.stdin.readline if piped is None else piped.read_line


def _utf8() -> codecs.IncrementalDecoder:
    return codecs.getincrementaldecoder("utf-8")("strict")


class _Lines:
    """Lines of a file descriptor, each returned with its end; ``""`` once it has ended."""

    def __init__(self, fd: int, decoder) -> None:
        self._fd = fd
        self._decoder = decoder
        self._text = ""

    def read_line(self) -> str:
        while "\n" not in self._text:
            data = self._read()
            self._text += self._decoder.decode(data, final=not data)
            if not data:
                line, self._text = self._text, ""
                return line
        line, end, self._text = self._text.partition("\n")
        return line + end

    def _read(self) -> bytes:
        """Wait for bytes; none is the end."""
        return os.read(self._fd, 65536)


class _WindowsPipeLines(_Lines):
    """Lines from a Windows pipe, read without ever blocking in ``ReadFile``."""

    POLL_SECONDS = 0.01  # at most this much later than a blocking read; a stop is two key presses apart anyway
    _FILE_TYPE_PIPE = 3
    _ERROR_BROKEN_PIPE = 109

    def __init__(self, fd: int, handle: int, kernel32) -> None:
        super().__init__(fd, io.IncrementalNewlineDecoder(_utf8(), translate=True))  # as sys.stdin on Windows
        self._handle = handle
        self._kernel32 = kernel32

    @classmethod
    def open(cls, stream: TextIO) -> "_WindowsPipeLines | None":
        import ctypes
        import msvcrt
        from ctypes import wintypes

        try:
            fd = stream.fileno()
        except (AttributeError, OSError, ValueError):
            return None
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetFileType.argtypes = [wintypes.HANDLE]
        kernel32.GetFileType.restype = wintypes.DWORD
        kernel32.PeekNamedPipe.argtypes = [
            wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
            wintypes.LPDWORD, wintypes.LPDWORD, wintypes.LPDWORD,
        ]
        kernel32.PeekNamedPipe.restype = wintypes.BOOL
        handle = msvcrt.get_osfhandle(fd)
        if kernel32.GetFileType(handle) != cls._FILE_TYPE_PIPE:
            return None
        return cls(fd, handle, kernel32)

    def _read(self) -> bytes:
        while (waiting := self._waiting()) == 0:
            time.sleep(self.POLL_SECONDS)
        return b"" if waiting is None else os.read(self._fd, waiting)  # at once: the bytes are already there

    def _waiting(self) -> int | None:
        """Bytes waiting in the pipe, or None once the writer has closed it."""
        import ctypes
        from ctypes import wintypes

        available = wintypes.DWORD(0)
        if self._kernel32.PeekNamedPipe(self._handle, None, 0, None, ctypes.byref(available), None):
            return available.value
        if ctypes.get_last_error() == self._ERROR_BROKEN_PIPE:
            return None
        raise ctypes.WinError(ctypes.get_last_error())
