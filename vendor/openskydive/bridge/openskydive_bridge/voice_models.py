"""The two local speech models cloud voice needs: what is missing, and their download.

``python -m openskydive_bridge.voice_models`` prints one JSON line, the status. With ``--download`` it fetches what is
missing from GitHub, prints a ``done``/``total`` line per percent, and ends with ``ok`` or ``error``.
"""

import argparse
import hashlib
import importlib.util
import json
import os
import shutil
import ssl
import sys
import tarfile
import tempfile
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO, Callable, Iterator
from urllib.request import urlopen

import certifi  # comes with the agent; the bundled Python has no certificates of its own

from openskydive_bridge.local_words import MODEL_DIR, model_dir
from openskydive_bridge.speech_detect import silero_path

Open = Callable[[str], BinaryIO]
Progress = Callable[[int, int], None]


@dataclass(frozen=True)
class Download:
    url: str
    size: int
    sha256: str


RELEASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
# Sizes and digests as GitHub publishes them for these release files.
ASR = Download(f"{RELEASE}{MODEL_DIR}.tar.bz2", 134_370_008,
               "bdf2c0f2474d34bf479871b0f298c74a6f6bf15f24a492dc5401aa3041811915")
VAD = Download(f"{RELEASE}silero_vad.onnx", 643_854,
               "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6")
PACKAGES = ("sherpa_onnx", "numpy", "websockets")
CHUNK = 1 << 16
TIMEOUT_S = 30
WORK = "fetching-"  # how the folders of a download under way are named


class Refused(Exception):
    """Why the models were not downloaded, in words for the person."""


def folder() -> Path:
    return Path.home() / ".cache" / "openskydive" / "voice"


def missing() -> list[Download]:
    return [model for model, path in ((ASR, model_dir()), (VAD, silero_path())) if path is None]


def problem() -> str | None:
    """What a download cannot fix: a path of the person's own with no model in it, or packages not installed."""
    for variable, found in (("OPENSKYDIVE_VOICE_MODEL", model_dir), ("OPENSKYDIVE_VAD_MODEL", silero_path)):
        if os.environ.get(variable) and found() is None:
            return f"{variable} is set, but there is no speech model at its path."
    absent = [name for name in PACKAGES if importlib.util.find_spec(name) is None]
    return f"Python packages are not installed: {', '.join(absent)}. See docs/live-voice.md." if absent else None


def status() -> dict[str, int | str | None]:
    return {"missing_bytes": sum(model.size for model in missing()), "problem": problem()}


def open_url(url: str) -> BinaryIO:
    return urlopen(url, timeout=TIMEOUT_S, context=ssl.create_default_context(cafile=certifi.where()))


def fetch(model: Download, open_: Open, target: Path, progress: Callable[[int], None]) -> None:
    digest, done = hashlib.sha256(), 0
    with open_(model.url) as source, target.open("wb") as out:
        while done <= model.size and (chunk := source.read(CHUNK)):
            out.write(chunk)
            digest.update(chunk)
            done += len(chunk)
            progress(done)
    if digest.hexdigest() != model.sha256:
        raise Refused("What GitHub sent is not the expected file, so it was not kept. Try again.")


def put(model: Download, fetched: Path, work: Path) -> None:
    """Moves a checked file into place in one step, so a model is either whole or absent."""
    if model is VAD:
        os.replace(fetched, folder() / "silero_vad.onnx")
        return
    with tarfile.open(fetched, "r:bz2") as tar:
        tar.extractall(work, filter="data")
    target = folder() / MODEL_DIR
    if target.exists():  # without its tokens.txt, or the model would not be missing
        shutil.rmtree(target)
    for delay in (0.05, 0.1, 0.2, 0.4):
        try:
            os.replace(work / MODEL_DIR, target)
            return
        except OSError as error:
            if getattr(error, "winerror", None) not in (5, 32, 33):
                raise
            time.sleep(delay)
    os.replace(work / MODEL_DIR, target)


def _hold(file: BinaryIO) -> Callable[[], None]:
    """Locks the file without waiting, and returns what lets go of it. The system also does when the process ends."""
    if sys.platform == "win32":
        import msvcrt

        file.seek(0)
        msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
        return lambda: msvcrt.locking(file.fileno(), msvcrt.LK_UNLCK, 1)
    import fcntl

    fcntl.flock(file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    return lambda: fcntl.flock(file.fileno(), fcntl.LOCK_UN)


@contextmanager
def only_one() -> Iterator[None]:
    """One download at a time on this computer, whichever app runs it."""
    with open(folder() / "download.lock", "a+b") as file:
        try:
            release = _hold(file)
        except (BlockingIOError, PermissionError):  # macOS and Linux, Windows
            raise Refused("The speech models are already downloading.") from None
        try:
            yield
        finally:
            release()


def download(open_: Open, progress: Progress) -> None:
    blocked = problem()
    if blocked:
        raise Refused(blocked)
    folder().mkdir(parents=True, exist_ok=True)
    with only_one():
        for left in folder().glob(f"{WORK}*"):  # by a download that was killed
            shutil.rmtree(left, ignore_errors=True)
        fetch_all(missing(), open_, progress)


def fetch_all(models: list[Download], open_: Open, progress: Progress) -> None:
    before, total = 0, sum(model.size for model in models)
    for model in models:
        with tempfile.TemporaryDirectory(prefix=WORK, dir=folder()) as work:
            fetched = Path(work) / "download"
            fetch(model, open_, fetched, lambda done, start=before: progress(start + done, total))
            put(model, fetched, Path(work))
        before += model.size


def each_percent(say: Progress) -> Progress:
    last: int | None = None

    def tell(done: int, total: int) -> None:
        nonlocal last
        percent = done * 100 // total
        if percent != last:
            last = percent
            say(done, total)

    return tell


def _print(line: dict) -> None:
    print(json.dumps(line), flush=True)


def main(argv: list[str], open_: Open) -> int:
    parser = argparse.ArgumentParser(prog="python -m openskydive_bridge.voice_models")
    parser.add_argument("--download", action="store_true")
    if not parser.parse_args(argv).download:
        _print(status())
        return 0
    try:
        download(open_, each_percent(lambda done, total: _print({"done": done, "total": total})))
    except (Refused, OSError, tarfile.TarError) as error:
        _print({"error": str(error)})
        return 1
    _print({"ok": True})
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], open_url))
