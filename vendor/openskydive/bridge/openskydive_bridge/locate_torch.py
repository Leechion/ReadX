"""How the PyTorch backend runs here: which device, which precision, how many threads, and whether it fits.

Nothing is fixed to one device. By default the first that is there: CUDA, then Apple's MPS, then
the CPU. ``OPENSKYDIVE_LOCATE_DEVICE`` names one instead (``cuda``, ``cuda:1``, ``mps``, ``cpu``);
a named device that is not there makes the backend unavailable, it does not fall back.

Precision follows the device unless ``OPENSKYDIVE_LOCATE_DTYPE`` says otherwise (``float32``,
``float16``, ``bfloat16``): bfloat16 on a CUDA card that supports it, else float16; float16 on
MPS; float32 on the CPU, where bfloat16 halves the memory but is slow without bf16 instructions.

Before loading, the free memory is checked against what the model needs at that precision plus
working room. A CUDA card shared with other programs may have less free than it has; then the
answer is "not now, only N GB free", not a crash halfway through loading. Where free memory
cannot be read (macOS), loading goes ahead.

``OPENSKYDIVE_LOCATE_THREADS`` limits the CPU threads PyTorch uses (default: PyTorch's own).

Everything here takes the ``torch`` module as an argument, so it is tested without PyTorch.
"""

import ctypes
import sys
from dataclasses import dataclass
from typing import Callable, Mapping

from .locate_model import BackendError, NotNow

DEVICE = "OPENSKYDIVE_LOCATE_DEVICE"
DTYPE = "OPENSKYDIVE_LOCATE_DTYPE"
THREADS = "OPENSKYDIVE_LOCATE_THREADS"

PARAMETERS = 2_227_495_156  # model.safetensors holds them in bfloat16: 4454990312 bytes / 2
WORKING = 1_500_000_000  # activations for one window picture, the processor, the allocator's slack
BYTES = {"float32": 4, "float16": 2, "bfloat16": 2}
GB = 1e9


@dataclass(frozen=True)
class Settings:
    device: str
    dtype: str  # a name in BYTES; the backend turns it into torch's dtype
    threads: int | None

    @property
    def needs(self) -> int:
        """Bytes of free memory the model needs on its device."""
        return PARAMETERS * BYTES[self.dtype] + WORKING


def pick_device(env: Mapping[str, str], torch) -> str:
    wanted = (env.get(DEVICE) or "auto").strip().lower()
    if wanted == "auto":
        if torch.cuda.is_available():
            return "cuda"
        if _mps(torch):
            return "mps"
        raise BackendError(f"no GPU found for PyTorch; on the CPU a frame takes about 1.9 s (a 24-thread Xeon), "
                           f"so it is used only when named: {DEVICE}=cpu")
    kind, _, index = wanted.partition(":")
    if kind == "cuda" and torch.cuda.is_available():
        if not index or (index.isdigit() and int(index) < torch.cuda.device_count()):
            return wanted
        raise BackendError(f"{DEVICE}={wanted}: this machine has {torch.cuda.device_count()} CUDA device(s)")
    if kind == "mps" and not index and _mps(torch):
        return "mps"
    if kind == "cpu" and not index:
        return "cpu"
    if kind in ("cuda", "mps"):
        raise BackendError(f"{DEVICE}={wanted}: that device is not available to PyTorch here")
    raise BackendError(f"{DEVICE}={wanted}: not a device (use auto, cuda, cuda:N, mps or cpu)")


def pick_dtype(env: Mapping[str, str], torch, device: str) -> str:
    wanted = (env.get(DTYPE) or "").strip().lower()
    if wanted:
        if wanted not in BYTES:
            raise BackendError(f"{DTYPE}={wanted}: use float32, float16 or bfloat16")
        return wanted
    if device.startswith("cuda"):
        return "bfloat16" if torch.cuda.is_bf16_supported() else "float16"
    if device == "mps":
        return "float16"
    return "float32"


def pick_threads(env: Mapping[str, str]) -> int | None:
    value = (env.get(THREADS) or "").strip()
    if not value:
        return None
    if not value.isdigit() or int(value) < 1:
        raise BackendError(f"{THREADS}={value}: a whole number from 1")
    return int(value)


def free_bytes(torch, device: str, system: Callable[[], int | None]) -> int | None:
    """Free memory where the model would go, or None where it cannot be read.

    A card that shares the system's memory (``is_integrated``, as GB10) reports only the
    system's unused memory, not the page cache the system gives back on demand: there the
    system's own figure (MemAvailable) is what can be had, when it can be read.
    """
    if device.startswith("cuda"):
        index = int(device.partition(":")[2] or 0)
        free, _total = torch.cuda.mem_get_info(index)
        if _shares_system_memory(torch, index):
            shared = system()
            if shared is not None:
                return max(int(free), shared)
        return int(free)
    return system()


def _shares_system_memory(torch, index: int) -> bool:
    """Whether the card uses the system's memory; False when torch cannot say."""
    try:
        return bool(getattr(torch.cuda.get_device_properties(index), "is_integrated", False))
    except (AttributeError, RuntimeError, AssertionError):
        return False


def system_available() -> int | None:
    """Memory the system can give a program now: Linux and Windows; None elsewhere."""
    if sys.platform.startswith("linux"):
        try:
            with open("/proc/meminfo") as info:
                for line in info:
                    if line.startswith("MemAvailable:"):
                        return int(line.split()[1]) * 1024
        except (OSError, ValueError, IndexError):
            return None
        return None
    if sys.platform == "win32":
        class Status(ctypes.Structure):
            _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong), ("total", ctypes.c_ulonglong),
                        ("available", ctypes.c_ulonglong), ("page_total", ctypes.c_ulonglong),
                        ("page_available", ctypes.c_ulonglong), ("virtual_total", ctypes.c_ulonglong),
                        ("virtual_available", ctypes.c_ulonglong), ("extended", ctypes.c_ulonglong)]

        status = Status(length=ctypes.sizeof(Status))
        query = ctypes.WinDLL("kernel32").GlobalMemoryStatusEx
        query.argtypes = [ctypes.POINTER(Status)]
        query.restype = ctypes.c_int
        if query(ctypes.byref(status)):
            return int(status.available)
        return None
    return None


def settings(env: Mapping[str, str], torch, system: Callable[[], int | None] = system_available) -> Settings:
    """How to run here; ``BackendError`` if a setting cannot be met, ``NotNow`` if memory is short now."""
    device = pick_device(env, torch)
    chosen = Settings(device, pick_dtype(env, torch, device), pick_threads(env))
    free = free_bytes(torch, device, system)
    if free is not None and free < chosen.needs:
        raise NotNow(f"only {free / GB:.1f} GB free on {device}; the model needs about {chosen.needs / GB:.1f} GB "
                     f"in {chosen.dtype}")
    return chosen


def _mps(torch) -> bool:
    backends = getattr(torch, "backends", None)
    mps = getattr(backends, "mps", None)
    return bool(mps is not None and mps.is_available())
