"""Which local model finds a described target in a window's picture, if any on this machine can.

The model is GUI-Actor-2B, from the same files on every machine (``locate_weights``). Two backends:

* **MLX**, on Apple silicon with ``mlx-vlm`` installed (PR #6 measured about 284 ms a frame).
* **PyTorch**, wherever ``torch`` and ``transformers`` are installed: CUDA, Apple's MPS or the
  CPU, chosen when it loads (``locate_torch``).

By default the first that can run here, in that order; ``OPENSKYDIVE_LOCATE_BACKEND`` names one
(``mlx``, ``torch``). Both need numpy and Pillow. With none, the ``locate`` tool is not offered
and the agent works from the app's tree as before. ``OPENSKYDIVE_LOCATE=off`` turns it off.

Choosing is cheap (installed packages, files there with their pinned sizes). Loading is not:
the files' content is checked against the pinned SHA-256, only those files are staged, and the
model loads, which takes seconds and holds it in memory. By default that happens at the first
``locate`` call; ``OPENSKYDIVE_LOCATE_PRELOAD=1`` starts it in the background when the agent is
built (off by default until the two are measured against each other).

A load that fails is remembered and not tried again in this process (each try costs seconds);
every later call is told so at once (the reason goes to the bridge's log). Only "not now" (``NotNow``: too little free memory on
a shared card) is checked again at the next call.
"""

import importlib.metadata
import importlib.util
import re
import shutil
import logging
import os
import platform
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Protocol

from . import locate_weights
from .locate_weights import MANIFEST, REPO, REVISION, WEIGHTS_FILE, Pinned, WeightsError, hub_cache  # noqa: F401

SWITCH = "OPENSKYDIVE_LOCATE"
CHOICE = "OPENSKYDIVE_LOCATE_BACKEND"
WEIGHTS = locate_weights.WEIGHTS_SETTING
PRELOAD = "OPENSKYDIVE_LOCATE_PRELOAD"
# For measuring only: with 1 the MLX backend splits each look's time into its stages (Located.parts), forcing MLX's
# lazy work at each so it lands in its own stage. Off (the default) nothing is timed and nothing extra is forced.
TIMING = "OPENSKYDIVE_MODEL_TIMING"

_LOG = logging.getLogger(__name__)


@dataclass(frozen=True)
class Located:
    """Where the target is, in the picture's pixels, and the model's own score for it.

    ``confidence`` in [0, 1] is the model's probability inside the region the point comes from
    (0 when that region is most of the picture): not calibrated, only comparable between answers
    of the same model.
    """

    x: float
    y: float
    confidence: float
    # With OPENSKYDIVE_MODEL_TIMING=1 only: the monotonic time the look began ("entered") and ms per stage.
    parts: dict | None = field(default=None, compare=False)


def timing_on(env: Mapping[str, str]) -> bool:
    return (env.get(TIMING) or "").strip() == "1"


class Stopwatch:
    """A look's stages, timed only when ``on``: ms from the end of the stage before (or the look's start) to each
    ``lap``, after forcing the arrays it is given (``evaluate``: MLX's ``eval``, whose work is otherwise done later,
    in whichever stage first needs the numbers). Off, ``lap`` does nothing at all and ``parts`` is None."""

    def __init__(self, on: bool, evaluate: Callable[..., Any], clock: Callable[[], float] = time.monotonic):
        self.on, self._evaluate, self._clock = on, evaluate, clock
        self._parts: dict | None = None
        self._last = 0.0

    def start(self) -> None:
        if self.on:
            self._last = self._clock()
            self._parts = {"entered": self._last}

    def lap(self, name: str, *arrays) -> None:
        if not self.on or self._parts is None:
            return
        if arrays:
            self._evaluate(*arrays)
        now = self._clock()
        self._parts[name] = round((now - self._last) * 1000, 1)
        self._last = now

    def parts(self) -> dict | None:
        parts, self._parts = self._parts, None
        return parts


class Backend(Protocol):
    name: str

    def locate(self, image, description: str) -> Located:
        """``image``: an RGB Pillow image. Blocking; called off the event loop."""


@dataclass(frozen=True)
class Unavailable:
    reason: str


class BackendError(Exception):
    """The model cannot run, and why: the why goes to the bridge's log only (it can name this computer's folders);
    the model is told that it cannot run."""


class NotNow(BackendError):
    """The model cannot load at the moment (memory in use by others); worth trying again later."""


class ModelError(BackendError):
    """The model ran but gave nothing usable (scores not finite, no region)."""


def weights_folder(env: Mapping[str, str], manifest: Mapping[str, Pinned] = MANIFEST) -> Path | Unavailable:
    """The folder holding the pinned files, as far as can be told without reading them, or why not."""
    folder = locate_weights.folder_of(env)
    why = locate_weights.present(folder, manifest)
    return Unavailable(why) if why else folder


def _installed(name: str) -> bool:
    return importlib.util.find_spec(name) is not None


# The transformers releases the PyTorch backend is offered with: those it has run on with the real
# weights (5.27.1, on CUDA and the CPU), before 6. gui_actor_torch also has the 4.x paths (4.57.6 passed
# its tests with a tiny random model), but no 4.x has run the real model, so none is offered.
TRANSFORMERS = ((5, 27, 1), (6,))


def _version(name: str) -> str | None:
    try:
        return importlib.metadata.version(name)
    except importlib.metadata.PackageNotFoundError:
        return None


def release(text: str | None) -> tuple[int, ...] | None:
    """``5.27.1.dev0`` to (5, 27, 1); None when it is not a version."""
    found = re.match(r"(\d+)(?:\.(\d+))?(?:\.(\d+))?", text or "")
    return tuple(int(part or 0) for part in found.groups()) if found else None


def _why_not_transformers(text: str | None) -> str | None:
    low, high = TRANSFORMERS
    found = release(text)
    if found is not None and low <= found < high:
        return None
    return (f"the PyTorch backend needs transformers {'.'.join(map(str, low))} or later before {high[0]} "
            f"({text or 'no version'} is installed)")


def gpu_present(system: str = sys.platform, machine: str | None = None,
                which: Callable[[str], str | None] = shutil.which) -> bool:
    """Whether this machine has a GPU PyTorch could use, told without importing torch.

    Apple silicon has MPS; elsewhere an NVIDIA card comes with its driver's ``nvidia-smi``. A
    wrong yes is caught when the model loads (PyTorch then finds no GPU and refuses the CPU
    unless it is named); a wrong no only hides locate where the CPU could still be named.
    """
    machine = machine if machine is not None else platform.machine()
    if system == "darwin":
        return machine == "arm64"
    if which("nvidia-smi") is not None:
        return True
    folder = os.environ.get("ProgramFiles")
    return system == "win32" and bool(folder) and (Path(folder) / "NVIDIA Corporation" / "NVSMI" / "nvidia-smi.exe").is_file()


CPU_BY_NAME = ("no nvidia-smi; on the CPU a frame takes about 1.9 s, so it is used only with "
               "OPENSKYDIVE_LOCATE_DEVICE=cpu")


def _why_not(kind: str, system: str, machine: str, installed: Callable[[str], bool],
             version: Callable[[str], str | None], runs: Callable[[], bool]) -> str | None:
    """Why this backend cannot be used here, or None. ``runs``: PyTorch has something to run on, a GPU or the CPU by
    name; asked before it is installed too, so that nobody downloads gigabytes to be told so afterwards."""
    if kind == "mlx":
        if system != "darwin" or machine != "arm64":
            return f"MLX needs Apple silicon, not {system}/{machine}"
        needed = {"mlx": "mlx", "mlx_vlm": "mlx-vlm", "numpy": "numpy", "PIL": "Pillow"}
        missing = [package for module, package in needed.items() if not installed(module)]
        return f"MLX is not installed ({', '.join(missing)} missing)" if missing else None
    # torchvision: transformers' Qwen2-VL processor will not load without it (its video part needs it).
    needed = {"torch": "torch", "torchvision": "torchvision", "transformers": "transformers",
              "safetensors": "safetensors", "numpy": "numpy", "PIL": "Pillow"}
    missing = [package for module, package in needed.items() if not installed(module)]
    if missing:
        without = "" if runs() else f", and no GPU for it was found ({CPU_BY_NAME})"
        return (f"PyTorch is not installed ({', '.join(missing)} missing){without}; "
                f"how to add it: {locate_weights.GUIDE}")
    return _why_not_transformers(version("transformers")) or (
        None if runs() else f"PyTorch found no GPU ({CPU_BY_NAME})")


def choose(
    env: Mapping[str, str],
    *,
    system: str = sys.platform,
    machine: str | None = None,
    installed: Callable[[str], bool] = _installed,
    manifest: Mapping[str, Pinned] = MANIFEST,
    version: Callable[[str], str | None] = _version,
    gpu: Callable[[], bool] | None = None,
) -> Backend | Unavailable:
    """The backend this machine can run, not yet loaded, or why there is none."""
    if (env.get(SWITCH) or "").strip().lower() in ("off", "0", "false", "no"):
        return Unavailable(f"turned off with {SWITCH}")
    wanted = (env.get(CHOICE) or "auto").strip().lower()
    if wanted not in ("auto", "mlx", "torch"):
        return Unavailable(f"{CHOICE}={wanted}: use auto, mlx or torch")
    machine = machine if machine is not None else platform.machine()
    reasons = []

    def runs() -> bool:
        return cpu_named(env) or (gpu() if gpu is not None else gpu_present(system, machine))

    for kind in ("mlx", "torch") if wanted == "auto" else (wanted,):
        why = _why_not(kind, system, machine, installed, version, runs)
        if why is not None:
            reasons.append(why)
            continue
        folder = weights_folder(env, manifest)
        if isinstance(folder, Unavailable):
            return folder
        return OnFirstUse(f"gui-actor-2b-{kind}", lambda kind=kind: _load(kind, folder, env, manifest))
    return Unavailable("no local model backend: " + "; ".join(reasons))


def _load(kind: str, folder: Path, env: Mapping[str, str], manifest: Mapping[str, Pinned]) -> Backend:
    """Check the files' content, stage exactly them, and load the backend from there."""
    cache = locate_weights.own_cache(env)
    try:
        files = locate_weights.verify(folder, cache / "verified.json", manifest)
        staged = locate_weights.stage(files, cache / "staged" / REVISION, manifest)
    except WeightsError as error:
        raise BackendError(str(error)) from error
    if kind == "mlx":
        from .gui_actor_mlx import GuiActorMLX

        return GuiActorMLX(staged, timing=timing_on(env))
    import torch

    from .gui_actor_torch import GuiActorTorch
    from .locate_torch import settings

    return GuiActorTorch(staged, settings(env, torch), torch)


def _out_of_memory(error: BaseException) -> bool:
    """CUDA has its own error type; MPS and the CPU allocator say it in a RuntimeError."""
    said = str(error).lower()
    return (isinstance(error, MemoryError) or "OutOfMemory" in type(error).__name__
            or "out of memory" in said or "not enough memory" in said)


def cpu_named(env: Mapping[str, str]) -> bool:
    return (env.get("OPENSKYDIVE_LOCATE_DEVICE") or "").strip().lower() == "cpu"


class OnFirstUse:
    """A backend loaded at its first use, once, however many calls come at once.

    A failed load is kept (``failed``) and raised again at once on every later call, except
    ``NotNow``, which is tried again. ``load_ms`` is how long the load that succeeded took.
    """

    def __init__(self, name: str, load: Callable[[], Backend], clock: Callable[[], float] = time.monotonic):
        self.name = name
        self._load = load
        self._clock = clock
        self._loaded: Backend | None = None
        self.failed: BackendError | None = None
        self.load_ms: float | None = None
        self._lock = threading.Lock()

    @property
    def loaded(self) -> bool:
        return self._loaded is not None

    def load(self) -> Backend:
        with self._lock:
            if self._loaded is not None:
                return self._loaded
            if self.failed is not None:
                raise self.failed
            started = self._clock()
            try:
                self._loaded = self._load()
            except NotNow:
                raise
            except BackendError as error:
                self.failed = error
                raise
            except Exception as error:  # noqa: BLE001 - any failure to load ends here, said in one line
                if _out_of_memory(error):
                    raise NotNow(f"out of memory while loading the model ({_short(error)})") from error
                self.failed = BackendError(f"loading the model failed: {type(error).__name__}: {_short(error)}")
                raise self.failed from error
            self.load_ms = round((self._clock() - started) * 1000, 1)
            _LOG.info("Loaded the local model %s in %.0f ms", self.name, self.load_ms)
            return self._loaded

    def locate(self, image, description: str) -> Located:
        return self.load().locate(image, description)


def _short(error: BaseException) -> str:
    return " ".join(str(error).split())[:200]


def preload_asked(env: Mapping[str, str]) -> bool:
    """Whether the local model is to load with the agent; off unless the variable says 1."""
    return (env.get(PRELOAD) or "").strip() == "1"


def preload(env: Mapping[str, str], backend: Backend) -> threading.Thread | None:
    """With ``OPENSKYDIVE_LOCATE_PRELOAD=1``, start loading the model in the background now."""
    if not preload_asked(env) or not isinstance(backend, OnFirstUse):
        return None

    def load() -> None:
        try:
            backend.load()
        except BackendError as error:  # kept by the backend: the first locate call reports it
            _LOG.warning("Preloading the local model failed: %s", error)

    thread = threading.Thread(target=load, name="locate-preload", daemon=True)
    thread.start()
    return thread
