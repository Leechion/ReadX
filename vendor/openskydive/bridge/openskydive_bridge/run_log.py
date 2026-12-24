"""A local record of one run's timings: one JSONL file per run, kept for seven days.

Each line is one moment of the run: ``{"event": ..., "t_ms": <since the task came in>, ...}``.
It is written for finding where a run's time went (preparing, the model, the driver, each step's
run and check), not for replaying it, so it holds no user content: no task text, typed text,
code, window title or tree, only their lengths where a length helps.

Where: ``OPENSKYDIVE_RUN_LOGS`` names a folder, or ``off``; by default ``runs`` beside the file the
app writes for the bridge (``app_link.mcp_file``). Writing never fails a run: a file that cannot
be written is given up on, once, with a log line.
"""

import json
import logging
import os
import re
import sys
import time
from pathlib import Path
from typing import Callable, Mapping

from .app_link import mcp_file

VARIABLE = "OPENSKYDIVE_RUN_LOGS"
MAX_AGE = 7 * 24 * 3600  # seconds a run is kept; older ones go when a new one starts
KEEP = 2000  # and at most this many runs, the oldest going first: a bound on the folder, not the usual limit
SUFFIX = ".jsonl"
# The name RunLog.start gives a run's file; only such files are ever removed from the folder.
_RUN_NAME = re.compile(r"\d{8}-\d{6}-\d+-\d{6}" + re.escape(SUFFIX))

_LOG = logging.getLogger(__name__)


def folder(env: Mapping[str, str], platform: str = sys.platform, home: Path | None = None) -> Path | None:
    """Where run logs go, or None when they are turned off."""
    chosen = (env.get(VARIABLE) or "").strip()
    if chosen.lower() in ("off", "0", "false", "no"):
        return None
    if chosen:
        return Path(chosen).expanduser()
    return mcp_file(env, platform, home or Path.home()).parent / "runs"


class RunLog:
    """One run's lines; ``RunLog.off()`` takes the same calls and writes nothing."""

    def __init__(self, path: Path | None, clock: Callable[[], float] = time.monotonic):
        self.path = path
        self._clock = clock
        self._start = clock()

    @classmethod
    def off(cls) -> "RunLog":
        return cls(None)

    @classmethod
    def start(
        cls,
        directory: Path | None,
        *,
        keep: int = KEEP,
        clock: Callable[[], float] = time.monotonic,
        now: Callable[[], float] = time.time,
    ) -> "RunLog":
        """A new run's file in ``directory``, after removing the runs older than ``MAX_AGE``, and the oldest
        beyond ``keep`` with it."""
        if directory is None:
            return cls.off()
        try:
            directory.mkdir(parents=True, exist_ok=True)
            _prune(directory, keep - 1, now() - MAX_AGE)
            stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(now()))
            path = directory / f"{stamp}-{os.getpid()}-{time.monotonic_ns() % 1_000_000:06d}{SUFFIX}"
            path.touch()
        except OSError as error:
            _LOG.info("Run log not written: %s", type(error).__name__)
            return cls.off()
        return cls(path, clock)

    def ms_since(self, started: float) -> float:
        return round((self._clock() - started) * 1000, 1)

    def now(self) -> float:
        return self._clock()

    def mark(self, event: str, **fields) -> None:
        if self.path is None:
            return
        line = {"event": event, "t_ms": self.ms_since(self._start), **fields}
        try:
            with self.path.open("a", encoding="utf-8") as file:
                file.write(json.dumps(line, ensure_ascii=False, default=str) + "\n")
        except OSError as error:
            _LOG.info("Run log given up: %s", type(error).__name__)
            self.path = None


def _prune(directory: Path, keep: int, oldest: float) -> None:
    runs = sorted((path for path in directory.glob("*" + SUFFIX) if _RUN_NAME.fullmatch(path.name)),
                  key=lambda path: (path.stat().st_mtime, path.name))
    for n, path in enumerate(runs):
        if n < len(runs) - keep or path.stat().st_mtime < oldest:
            path.unlink(missing_ok=True)
