"""A continuous stream of one screen region's or one window's pixels, from a helper: **macOS, Linux on X11, Windows**.

The driver gives a picture only when asked (``window_frames``: one ``read`` per look, 0.2-0.6 s with
the PNG, the MCP round trip and the text recognition). This stream instead keeps the newest frame
ready: the helper (``bridge/native/screen-stream``, built by ``scripts/build-screen-stream.sh``,
adapted from PR #6's ``skydive-capture``) runs a ScreenCaptureKit stream and writes every frame, raw
BGRA, into POSIX shared memory that holds a small ring of slots; a pipe from the helper carries one
8-byte sequence number per frame so :meth:`ScreenStream.wait_newer` blocks in ``select`` instead of
polling. Nothing is copied across the process boundary but the one frame a caller takes.

It is offered on macOS, on Linux under X11 and on Windows (:func:`offered` says why not elsewhere, or when
the helper is not built). On macOS the helper needs Screen Recording, granted by the user to its app
(``OpenSkydiveScreenStream.app``) in System Settings; without it :meth:`ScreenStream.start` raises
:class:`ScreenRecordingPermission` and macOS adds the app to that list for the user to switch on.

**Linux** (``bridge/native/screen-stream-linux``, C, built by the same script): the same arguments, shared
memory and pipe, over X11. It captures a window by itself only (``window_id`` without ``region``), at its own
pixels (``scale`` 1: X has no points apart from pixels), from the Composite extension's pixmap of the window
(what the driver's Linux screenshot reads), copied with MIT-SHM when the Damage extension says the window
changed. Since those pixels do not show a window over it, the helper reads the stacking order before every frame
and confirmation, and a window above it that overlaps it makes its state ``WINDOW_COVERED`` (:func:`window_change`
then says why, so the area mode stops using the stream). Its confirmation (:meth:`ScreenStream.confirmed`) is a
round trip to the X server that brought no Damage event since the newest frame, while not covered; the app in front is the root window's ``_NET_ACTIVE_WINDOW`` and its
``_NET_WM_PID``. It needs no permission. A Wayland session is not offered (there, an X client sees only
other X clients' windows). Screen points there are X pixels on the root window, and window numbers X window
ids.

**Windows** (``bridge/native/screen-stream-win``, built by ``scripts/build-screen-stream-win.ps1``): the same
arguments, handshake and shared-memory layout (version 1), with three differences the reader handles here. The
shared memory is a named file mapping in the session's namespace (``Local\\``), made by the helper with the
user's default security and opened read-only here. ``select`` cannot wait on a pipe there, so a thread reads the
helper's notifications (:class:`_PipeReader`). Times are ``QueryPerformanceCounter`` nanoseconds
(``time.perf_counter_ns``), the clock of Windows.Graphics.Capture's frame times. The Windows helper streams a
region only (with ``window_id`` tracked), at the screen's pixels (``scale`` 1: Windows positions are pixels, so a
"point" here is a pixel), publishes no app in front and no confirmations, and gives each frame its capture time
(``info["capture_time"]``).

**Coordinates.** Three spaces:

* *frame pixels*: positions in ``Frame.pixels``, continuous (pixel ``i`` spans ``[i, i + 1)``;
  a pixel's centre is ``i + 0.5``);
* *screen points*: global, top-left origin, as CoreGraphics and the window list give them;
* *window picture pixels*: what the driver's ``point((x, y), window=n)`` takes
  (``watch_click.click_code``): ``(screen point - window's top-left point) * picture_scale``,
  where ``picture_scale`` is the driver's delivered picture width (without its rulers) over the
  window's width in points. It is 1 for the windows measured (the driver's picture is at window
  points); a window too big for the driver's picture limit comes smaller (``picture_scale`` < 1).

A frame carries the region it covers (points), its scale (pixels per point) and, when a window is
tracked, that window's bounds at the moment the frame was published, so a frame maps to the window
picture with the window where it was then. :func:`window_change` says when the tracked window moved,
changed size, went off screen or closed since the stream started; a region stream must then be
restarted around the window's new place.

A stream given ``cover_area`` (screen points, inside the tracked window) also publishes, read anew every 10 ms,
whether another window is over that area (:meth:`ScreenStream.cover`, a :class:`Cover`): a window capture shows the
window's own pixels even where another window covers it, so what is over it is read from the window list.
:func:`read_cover` asks the same of the system once, without a stream.

Times are ``CLOCK_UPTIME_RAW`` nanoseconds (:func:`now_ns`), the clock of ScreenCaptureKit's display
time; on Linux ``CLOCK_MONOTONIC``, the Linux helper's; on Windows ``QueryPerformanceCounter`` nanoseconds.

**Failures**, all :class:`ScreenStreamError`: no helper, or neither macOS nor X11 (:class:`ScreenStreamUnavailable`),
no Screen Recording (:class:`ScreenRecordingPermission`), a helper that does not start, refuses its
arguments or exits later (raised by the next read, with its own reason). :meth:`ScreenStream.close`
ends the helper (stdin EOF, then kill) and is safe to call twice.
"""

from __future__ import annotations

import json
import mmap
import os
import queue
import secrets
import select
import struct
import subprocess
import shutil
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# Shared-memory layout; must match bridge/native/screen-stream/Sources/openskydive-screen-stream/main.swift.
MAGIC = 0x5353534F  # "OSSS"
VERSION = 2
SLOT_TABLE = 512
SLOT_META = 96
_HEAD = struct.Struct("<8I2Q6d2Q3I4x")  # magic..displayID, slotOffset, slotStride, region, scale, latest, seen, pid, window, mode
_LATEST, _SEEN = 96, 104
_WINDOW = struct.Struct("<Q4dQQ")  # windowSeq, x, y, w, h, state, checked_ns at 128
_WINDOW_AT = 128
_CONFIRM = struct.Struct("<4Q")  # confirmSeq (lock), confirmed_seq, confirmed_ns, idle_count at 184
_CONFIRM_AT = 184
_FRONT = struct.Struct("<4Q")  # frontSeq (lock), pid, read_ns, flags (1: openSkydive's own) at 216 (``front_own``)
_FRONT_AT = 216
_COVER = struct.Struct("<6Q")  # coverSeq (lock), state, read_ns, count, first window, its pid at 248 (``cover_area``)
_COVER_AT = 248
_WINDOW_BY = struct.Struct("<2Q")  # Linux: the window over the area and its kind (WINDOW_BY_*), under windowSeq, at 296
_WINDOW_BY_AT = 296
WINDOW_BY_NONE, WINDOW_BY_INPUT_OUTPUT, WINDOW_BY_INPUT_ONLY, WINDOW_BY_UNREAD = 0, 1, 2, 3
_RULES_AT = 312  # Linux: the cover rules the helper follows (its RULES); 0 from a helper older than them
LINUX_RULES = 1  # the rules this bridge was written for: InputOnly windows, the window over the area named, the stamp
_WINDOW_STAMP_AT = 320  # Linux: the window's state and when its read began, one word: time_ns << 3 | state
_SLOT = struct.Struct("<6Q4dQ")  # gen, seq, display, publish, arrival, pts, window x, y, w, h, state

# Tracked window states.
# WINDOW_COVERED (the Linux helper): a window above it overlaps it (a menu or tooltip included), which its own
# pixels do not show; or the stacking order could not be read.
WINDOW_NONE, WINDOW_ON_SCREEN, WINDOW_OFF_SCREEN, WINDOW_GONE, WINDOW_COVERED = 0, 1, 2, 3, 4
_STATE_WORDS = {
    WINDOW_OFF_SCREEN: "the window is not on screen (minimized, hidden or on another desktop space)",
    WINDOW_GONE: "the window was closed",
    WINDOW_COVERED: "another window is over it (a menu, a tooltip or any window above it)",
}

# Cover states (``cover_area``): nothing over the area; a window over it; the area not all on one display; the
# window not on screen around the read (minimized, hidden, closed: what is in front of it says nothing).
COVER_CLEAR, COVER_COVERED, COVER_OFF_DISPLAY, COVER_NO_WINDOW = 1, 2, 3, 4

_SLICE = 0.25  # the longest wait_newer blocks before it looks whether the stream was closed

APP = "OpenSkydiveScreenStream.app"
EXE = "openskydive-screen-stream"
EXE_WINDOWS = "openskydive-screen-stream.exe"
ENV = "OPENSKYDIVE_SCREEN_STREAM"
IDENTIFIER = "dev.thinkflowlab.openskydive.capture"  # scripts/build-screen-stream.sh signs the helper with it
_REPO = Path(__file__).resolve().parents[2]
DEFAULT_HELPER = _REPO / "build" / "native" / APP / "Contents" / "MacOS" / EXE  # a checkout's build-screen-stream.sh
DEFAULT_HELPER_LINUX = _REPO / "build" / "native" / "linux" / EXE
DEFAULT_HELPER_WINDOWS = _REPO / "build" / "native" / "screen-stream-win" / EXE_WINDOWS
_BUILD = {"darwin": "scripts/build-screen-stream.sh", "linux": "scripts/build-screen-stream.sh",
          "win32": "scripts/build-screen-stream-win.ps1"}

# Windows: a thread reads the helper's pipe (``select`` takes sockets only there). A switch so tests run it elsewhere.
_PIPE_THREAD = sys.platform == "win32"


def now_ns() -> int:
    """Now on the clock of the frames' times."""
    if sys.platform == "win32":  # QueryPerformanceCounter, as the Windows helper's times (no clock_gettime there)
        return time.perf_counter_ns()
    clock = getattr(time, "CLOCK_UPTIME_RAW", time.CLOCK_MONOTONIC)
    return time.clock_gettime_ns(clock)


def bundled_helper(module_file: Path | str = __file__) -> Path | None:
    """Where the installed app keeps the helper: ``openSkydive.app/Contents/Helpers`` (build-dmg.sh puts it there;
    the bridge is ``Contents/Resources/bridge``). None when this bridge is not inside an app."""
    contents = Path(module_file).resolve().parents[3]
    if contents.name != "Contents" or contents.parent.suffix != ".app":
        return None
    return contents / "Helpers" / APP / "Contents" / "MacOS" / EXE


# Where the installed app runs the helper from. Inside openSkydive.app macOS counts the helper as part of the app for
# Screen Recording (desktop, 2026-12-17: refused there, the same bundle granted at once outside it), and the app's
# ad-hoc signature changes with every build; a copy of its own keeps its fixed identifier's grant across updates.
SUPPORT = Path.home() / "Library" / "Application Support" / "openSkydive"


def support_helper(support: Path | None = None) -> Path:
    return (support or SUPPORT) / APP / "Contents" / "MacOS" / EXE


def windows_app_helper(module_file: Path | str = __file__) -> Path:
    """Where the installed Windows app keeps the helper: beside its bridge, ``<app>/bridge/screen-stream-win``
    (build-exe.ps1 puts it there; the bridge is ``<app>/bridge/openskydive_bridge``)."""
    return Path(module_file).resolve().parents[1] / "screen-stream-win" / EXE_WINDOWS


def linux_app_helper(module_file: Path | str = __file__) -> Path:
    """Where the installed Linux app keeps the helper: beside its bridge, ``<app>/bridge/screen-stream-linux``
    (build-linux.sh puts it there; the bridge is ``<app>/bridge/openskydive_bridge``, /usr/lib/openskydive in the
    .deb)."""
    return Path(module_file).resolve().parents[1] / "screen-stream-linux" / EXE


def helper_path(system: str | None = None, module_file: Path | str = __file__) -> Path:
    """The helper to run: ``OPENSKYDIVE_SCREEN_STREAM``, else on Linux and Windows the app's own (when this bridge is
    in the app) or a checkout's build, else (in the macOS app) its copy in Application Support, else a checkout's
    build."""
    if os.environ.get(ENV):
        return Path(os.environ[ENV])
    system = system or sys.platform
    if system == "linux":
        shipped = linux_app_helper(module_file)
        return shipped if shipped.is_file() else DEFAULT_HELPER_LINUX
    if system == "win32":
        shipped = windows_app_helper(module_file)
        return shipped if shipped.is_file() else DEFAULT_HELPER_WINDOWS
    return support_helper() if bundled_helper() is not None else DEFAULT_HELPER


def _bundle_of(executable: Path) -> Path:
    return executable.parents[2]  # <name>.app/Contents/MacOS/<exe>


def _same_tree(a: Path, b: Path) -> bool:
    """Whether two bundles hold the same files with the same bytes, and the same links to the same targets."""
    def entries(root: Path) -> dict[str, Path]:
        return {str(f.relative_to(root)): f for f in root.rglob("*") if f.is_symlink() or f.is_file()}

    def same(x: Path, y: Path) -> bool:
        if x.is_symlink() or y.is_symlink():
            return x.is_symlink() and y.is_symlink() and os.readlink(x) == os.readlink(y)
        return x.read_bytes() == y.read_bytes()

    left, right = entries(a), entries(b)
    return left.keys() == right.keys() and all(same(left[k], right[k]) for k in left)


def _process_paths() -> list[str]:
    """The executable path of every process this user can see (macOS libproc; empty elsewhere)."""
    if sys.platform != "darwin":
        return []
    import ctypes

    lib = ctypes.CDLL("/usr/lib/libproc.dylib")
    count = lib.proc_listallpids(None, 0)
    if count <= 0:
        raise OSError(f"the process list could not be read (proc_listallpids gave {count})")
    pids = (ctypes.c_int * (count * 2))()
    count = lib.proc_listallpids(pids, ctypes.sizeof(pids))
    if count < 0:
        raise OSError(f"the process list could not be read (proc_listallpids gave {count})")
    path = ctypes.create_string_buffer(4096)
    found = []
    for pid in pids[:max(count, 0)]:
        if lib.proc_pidpath(pid, path, len(path)) > 0:
            found.append(path.value.decode(errors="replace"))
    return found


def _running(executable: Path, paths=_process_paths) -> bool:
    """Whether a process runs this very executable (its path, not a command line that mentions it)."""
    wanted = os.path.realpath(executable)
    return any(os.path.realpath(found) == wanted for found in paths())


def _verify(bundle: Path) -> str | None:
    """Why the bundle is not the helper (an intact signature with exactly the fixed identifier), or None."""
    check = subprocess.run(
        ["codesign", "--verify", "--strict", f"-R=identifier \"{IDENTIFIER}\"", str(bundle)],
        capture_output=True, text=True, timeout=30,
    )
    if check.returncode:
        return f"its signature does not verify as {IDENTIFIER}: {check.stderr.strip()[:200]}"
    return None


def _ditto(src: Path, dst: Path) -> None:
    """Copy a bundle without the quarantine attribute (or any other extended attribute)."""
    subprocess.run(["ditto", "--noqtn", str(src), str(dst)], check=True, capture_output=True, timeout=30)
    subprocess.run(["xattr", "-cr", str(dst)], capture_output=True, timeout=30)


def install_helper(source: Path, target: Path, running=_running, verify=_verify, copy=_ditto) -> str | None:
    """Make ``target`` (an executable in a bundle) a verified copy of ``source``'s bundle; why not, or None.

    Only a copy with the same files and bytes as the app's own helper is run. It is copied when the files differ,
    into a temporary folder first, checked (``verify``) and moved into place. A different copy that is running
    now is neither replaced nor used: whatever runs from there was not made from this app's helper (an older
    update's copy, or another program ad-hoc signed with the same identifier, which ``verify`` alone would let
    through); it is replaced at a start after it has exited. No temporary or old folder is left behind, whatever
    fails, and a failure is returned as a reason, never raised.
    """
    src, dst = _bundle_of(source), _bundle_of(target)
    parent = dst.parent
    tmp = parent / f".{dst.name}.{os.getpid()}.{secrets.token_hex(3)}"
    old = parent / f".{dst.name}.old.{secrets.token_hex(3)}"
    try:
        if dst.exists() and _same_tree(src, dst):
            return None
        if dst.exists() and running(target):
            return (f"the screen stream helper at {dst} cannot be used: a program that is not this app's helper "
                    "runs from there; it is replaced once it has exited")
        parent.mkdir(parents=True, exist_ok=True)
        copy(src, tmp)
        why = verify(tmp)
        if why:
            return f"the screen stream helper copied to {dst} cannot be used: {why}"
        if not _same_tree(src, tmp):  # changed after the copy: the signature check alone would let it through
            return f"the screen stream helper copied to {dst} cannot be used: it changed after it was copied"
        try:
            os.rename(dst, old)
        except FileNotFoundError:  # none yet, or another start moved it aside meanwhile
            pass
        try:
            os.rename(tmp, dst)
        except OSError:
            if old.exists() and not dst.exists():
                try:
                    os.rename(old, dst)
                except FileNotFoundError:
                    pass
            if not (dst.exists() and _same_tree(src, dst)):  # not another start that copied the same at once
                raise
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        return f"could not copy the screen stream helper to {dst}: {error}"
    finally:
        for leftover in (tmp, old):
            if leftover.is_symlink() or leftover.is_file():
                leftover.unlink(missing_ok=True)
            elif leftover.exists():
                shutil.rmtree(leftover, ignore_errors=True)
    return None


def offered(system: str | None = None, helper: Path | None = None, env=None) -> str | None:
    """Why the stream cannot be used here, or None when it can (macOS, Linux under X11 or Windows, with the helper
    built).

    In the installed macOS app this also brings the helper's copy in Application Support up to date
    (``install_helper``).
    """
    system = system or sys.platform
    if system not in _BUILD:
        return "the screen stream is offered on macOS, on Linux under X11 and on Windows only"
    if system == "linux":
        from .x11 import session_problem

        problem = session_problem(env)
        if problem is not None:
            return f"the screen stream is offered on X11 only, and this is {problem}"
    path = helper or helper_path(system)
    bundled = bundled_helper() if system == "darwin" else None
    if helper is None and not os.environ.get(ENV) and bundled is not None:
        if not os.access(bundled, os.X_OK):
            return f"the app's screen stream helper is missing ({bundled})"
        why = install_helper(bundled, path)
        if why:
            return why
    if not os.access(path, os.X_OK):
        return f"the screen stream helper is not built ({path}); run {_BUILD[system]}"
    return None


class ScreenStreamError(RuntimeError):
    """The stream could not start, or its helper stopped."""


class ScreenStreamUnavailable(ScreenStreamError):
    """Not macOS, or the helper is not built."""


class ScreenStreamLayout(ScreenStreamError):
    """The helper's shared memory is not the layout this bridge reads (its magic or version): a helper from
    another build, whose words cannot be trusted."""


class ScreenRecordingPermission(ScreenStreamError, PermissionError):
    """macOS refused the capture: Screen Recording is not granted to the helper's app."""


Rect = tuple[float, float, float, float]


@dataclass(frozen=True)
class Window:
    """A tracked window's bounds in screen points (top-left origin) and its state, as the helper last saw them."""

    x: float
    y: float
    width: float
    height: float
    state: int

    @property
    def origin(self) -> tuple[float, float]:
        return self.x, self.y

    @property
    def size(self) -> tuple[float, float]:
        return self.width, self.height


@dataclass(frozen=True)
class Confirmed:
    """The helper's latest ScreenCaptureKit callback that was complete or idle.

    At ``ns`` (helper arrival time, :func:`now_ns` clock) the screen still showed frame ``seq``: an idle
    callback means nothing changed since that frame. ``idle_count`` counts idle callbacks since the start.
    A frame ``f`` is known current up to ``ns`` when ``seq == f.seq``.
    """

    seq: int
    ns: int
    idle_count: int

    def age_ms(self, now: int | None = None) -> float:
        return ((now_ns() if now is None else now) - self.ns) / 1e6


@dataclass(frozen=True)
class FrontApp:
    """The app in front as the helper read it at ``ns`` (:func:`now_ns` clock): ``pid`` (0: none), and whether it is
    openSkydive's own bar (``own``). The helper reads it anew from Launch Services every 10 ms; ``ns`` is when that
    read began."""

    pid: int
    ns: int
    own: bool


@dataclass(frozen=True)
class Cover:
    """The windows over an area as the helper read them at ``ns`` (:func:`now_ns` clock; when the read began).

    ``state`` is ``COVER_CLEAR`` (no window in front of the tracked one overlaps the area), ``COVER_COVERED``
    (``count`` do; ``window`` and ``pid`` name the front-most), ``COVER_OFF_DISPLAY`` (the area is not all on one
    display) or ``COVER_NO_WINDOW`` (the window was not on screen: nothing can be told). Every window counts, whatever
    its transparency, except openSkydive's click-through overlays (``cover_own`` and ``cover_pass``)."""

    state: int
    ns: int
    count: int = 0
    window: int = 0
    pid: int = 0

    def why(self) -> str | None:
        """Why nothing may be clicked in the area, or None when nothing is over it."""
        if self.state == COVER_CLEAR:
            return None
        if self.state == COVER_OFF_DISPLAY:
            return "the area is not all on one display"
        if self.state == COVER_NO_WINDOW:
            return "the window was not on screen, so what is over the area cannot be told"
        if self.state == COVER_COVERED:
            more = f" and {self.count - 1} more" if self.count > 1 else ""
            return f"another window is over the area (window {self.window} of process {self.pid}{more})"
        return f"the helper gave an unknown cover state {self.state}"


@dataclass(frozen=True)
class Frame:
    """One captured frame.

    ``pixels`` is ``height`` rows of ``width * 4`` bytes, BGRA, in the display's colour space.
    ``region`` is the captured area in screen points; ``scale`` is frame pixels per point (x, y).
    ``window`` is the tracked window when the frame was published (None when none is tracked).
    """

    pixels: bytes
    width: int
    height: int
    seq: int
    capture_ns: int  # ScreenCaptureKit's display time: often 0-16 ms after arrival (the refresh it goes on glass)
    arrival_ns: int  # when the helper received it: use this for the frame's age
    publish_ns: int  # when the helper finished writing it to shared memory
    read_ns: int  # when this process took it
    region: Rect
    scale: tuple[float, float]
    mode: str  # "region" or "window"
    window: Window | None = None

    def age_ms(self, now: int | None = None) -> float:
        return ((now_ns() if now is None else now) - self.arrival_ns) / 1e6

    def image(self) -> Any:
        """The frame as an RGB Pillow image (Pillow imported here; the copy is one pass in C)."""
        from PIL import Image

        return Image.frombuffer("RGB", (self.width, self.height), self.pixels, "raw", "BGRX", 0, 1)

    def array(self) -> Any:
        """The frame as a ``(height, width, 4)`` uint8 NumPy view of ``pixels`` (BGRA; NumPy imported here)."""
        import numpy

        return numpy.frombuffer(self.pixels, numpy.uint8).reshape(self.height, self.width, 4)

    def bgr(self, x: int, y: int) -> tuple[int, int, int]:
        """The blue, green and red of the pixel at integer (x, y)."""
        at = (y * self.width + x) * 4
        return self.pixels[at], self.pixels[at + 1], self.pixels[at + 2]

    def to_screen(self, px: float, py: float) -> tuple[float, float]:
        return pixel_to_point(px, py, self.region, self.scale)

    def from_screen(self, x: float, y: float) -> tuple[float, float]:
        return point_to_pixel(x, y, self.region, self.scale)

    def to_window_picture(self, px: float, py: float, picture_scale: float = 1.0) -> tuple[float, float]:
        """A frame position in the driver's window picture pixels (what ``point((x, y), window=n)`` takes).

        A window stream's frame is the window itself, so it maps without the window's place. A region
        stream's frame maps through the tracked window's place when the frame was published; with no
        tracked window it raises ``ValueError``.
        """
        if self.mode == "window":
            return (px / self.scale[0] * picture_scale, py / self.scale[1] * picture_scale)
        return point_to_window_picture(*self.to_screen(px, py), self._origin(), picture_scale)

    def from_window_picture(self, wx: float, wy: float, picture_scale: float = 1.0) -> tuple[float, float]:
        """Inverse of :meth:`to_window_picture`: a window picture position in this frame's pixels."""
        if self.mode == "window":
            return (wx / picture_scale * self.scale[0], wy / picture_scale * self.scale[1])
        return self.from_screen(*window_picture_to_point(wx, wy, self._origin(), picture_scale))

    def _origin(self) -> tuple[float, float]:
        if self.window is None or self.window.state in (WINDOW_NONE, WINDOW_GONE):
            raise ValueError("no tracked window: start the stream with window_id to map to the window's picture")
        return self.window.origin


def pixel_to_point(px: float, py: float, region: Rect, scale: tuple[float, float]) -> tuple[float, float]:
    """A frame position (continuous pixels) as a screen point."""
    return region[0] + px / scale[0], region[1] + py / scale[1]


def point_to_pixel(x: float, y: float, region: Rect, scale: tuple[float, float]) -> tuple[float, float]:
    """A screen point as a frame position (continuous pixels; ``int()`` of it names the pixel)."""
    return (x - region[0]) * scale[0], (y - region[1]) * scale[1]


def point_to_window_picture(x: float, y: float, origin: tuple[float, float],
                            picture_scale: float = 1.0) -> tuple[float, float]:
    """A screen point in the driver's window picture pixels, for a window whose top-left is ``origin``."""
    return (x - origin[0]) * picture_scale, (y - origin[1]) * picture_scale


def window_picture_to_point(wx: float, wy: float, origin: tuple[float, float],
                            picture_scale: float = 1.0) -> tuple[float, float]:
    return origin[0] + wx / picture_scale, origin[1] + wy / picture_scale


def picture_scale(picture_content: tuple[int, int], window_size: tuple[float, float]) -> float:
    """The driver's window picture pixels per window point: its width without rulers over the window's width.

    ``picture_content`` is ``window_frames.Frame.content``; ``window_size`` the window's size in points.
    """
    return picture_content[0] / window_size[0]


def window_change(start: Window | None, now: Window | None, tolerance: float = 0.5) -> str | None:
    """Why the tracked window is no longer where the stream started with it, or None when it still is."""
    if start is None or now is None:
        return None
    if now.state in _STATE_WORDS:
        return _STATE_WORDS[now.state]
    if abs(now.width - start.width) > tolerance or abs(now.height - start.height) > tolerance:
        return (f"the window changed size from {start.width:g}x{start.height:g} "
                f"to {now.width:g}x{now.height:g} points")
    if abs(now.x - start.x) > tolerance or abs(now.y - start.y) > tolerance:
        return f"the window moved from ({start.x:g}, {start.y:g}) to ({now.x:g}, {now.y:g})"
    return None


def list_displays(helper: Path | None = None) -> list[dict]:
    """Active displays with their bounds in points (no Screen Recording needed)."""
    return _list("--list-displays", helper)


def list_windows(helper: Path | None = None) -> list[dict]:
    """On-screen windows: id, pid, app, title (empty without Screen Recording), layer, bounds in points."""
    return _list("--list-windows", helper)


def find_window(windows: list[dict], app: str, size: tuple[float, float] | None = None,
                title: str | None = None) -> dict | str:
    """The one normal window of ``app`` (by name, case ignored) matching ``size`` (points) and ``title``, or why not."""
    found = [w for w in windows if w.get("layer", 0) == 0 and str(w.get("app", "")).casefold() == app.casefold()]
    if title is not None:
        found = [w for w in found if w.get("title") == title]
    if size is not None:
        found = [w for w in found if abs(w["width"] - size[0]) <= 1 and abs(w["height"] - size[1]) <= 1]
    if len(found) == 1:
        return found[0]
    return f"{len(found)} windows of {app} match" if found else f"no on-screen window of {app} matches"


def read_cover(window_id: int, area: Rect, own: str | None = None, helper: Path | None = None,
               timeout: float = 10.0, passes: tuple[str, ...] = ()) -> Cover:
    """One read of the windows over ``area`` (screen points) in front of window ``window_id``, by the helper's
    one-shot ``--list-cover``: what a running stream publishes, asked of the system now (no Screen Recording needed).
    Raises :class:`ScreenStreamError` (or ``subprocess.TimeoutExpired``) when there is no answer."""
    args = ["--list-cover", str(int(window_id)), "--cover-area", ",".join(repr(float(v)) for v in area)]
    if own:
        args += ["--cover-own", own]
    for title in passes:
        args += ["--cover-pass", title]
    started = now_ns()
    try:
        said = _list(args, helper, timeout)
        return Cover(int(said["state"]), started, int(said["count"]), int(said["window"]), int(said["pid"]))
    except (subprocess.CalledProcessError, ValueError, KeyError, TypeError) as error:
        raise ScreenStreamError(f"the helper could not read the windows over the area ({type(error).__name__})") from error


def _list(flag: str | list[str], helper: Path | None, timeout: float = 10.0):
    reason = offered(helper=helper)
    if reason:
        raise ScreenStreamUnavailable(reason)
    flags = [flag] if isinstance(flag, str) else list(flag)
    out = subprocess.run([str(helper or helper_path()), *flags], check=True, capture_output=True,
                         timeout=timeout, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return json.loads(out.stdout)


def _shm():
    import _posixshmem  # CPython's, as multiprocessing.shared_memory uses; POSIX only

    return _posixshmem


def _shm_name() -> str:
    token = f"osss{os.getpid()}_{secrets.token_hex(4)}"  # macOS limit: 31 characters
    return "Local\\" + token if sys.platform == "win32" else "/" + token


def _map_shared(name: str, size: int) -> mmap.mmap:
    """The helper's shared memory, read-only.

    POSIX: unlinked as soon as it is mapped; the mapping stays valid and nothing is left behind on a crash.
    Windows: the helper's named file mapping (session namespace, the user's default security), opened by name; it
    goes when both processes have let go. A name that does not exist (any more) is made here, all zeros, and fails
    the header's magic check."""
    if sys.platform == "win32":
        return mmap.mmap(-1, size, tagname=name, access=mmap.ACCESS_READ)
    shm = _shm()
    fd = shm.shm_open(name, os.O_RDONLY, 0)
    try:
        return mmap.mmap(fd, size, mmap.MAP_SHARED, mmap.PROT_READ)
    finally:
        os.close(fd)
        shm.shm_unlink(name)


class _PipeReader:
    """The helper's stdout read by a thread (Windows: ``select`` cannot wait on a pipe): its handshake line, then
    one wake-up per notification. ``ended`` once the pipe closed (the helper exited)."""

    def __init__(self, pipe):
        # Its own copy of the descriptor, closed by the thread: a close() of the pipe cannot hand this number to
        # another stream's pipe while the thread still reads it.
        self._fd = os.dup(pipe.fileno())
        self._lines: queue.Queue = queue.Queue()
        self._wake = threading.Event()
        self.ended = False
        threading.Thread(target=self._pump, name="screen-stream-pipe", daemon=True).start()

    def _pump(self) -> None:
        line = b""
        try:
            while not line.endswith(b"\n"):
                byte = os.read(self._fd, 1)  # byte by byte: binary notifications follow the line
                if not byte:
                    return
                line += byte
            self._lines.put(line)
            line = b""
            while os.read(self._fd, 65536):
                self._wake.set()
        except OSError:
            pass
        finally:
            os.close(self._fd)
            self.ended = True
            self._lines.put(b"")  # the end, for a handshake still waiting
            self._wake.set()

    def line(self, timeout: float) -> bytes | None:
        """The handshake line; b"" when the pipe ended first; None on timeout."""
        try:
            return self._lines.get(timeout=max(0.0, timeout))
        except queue.Empty:
            return None

    def clear(self) -> None:
        self._wake.clear()

    def wait(self, timeout: float | None) -> None:
        self._wake.wait(timeout)


class ScreenStream:
    """Start the helper and read the newest frame.

    Give ``region`` (``(x, y, w, h)`` in screen points, clipped to the display holding its centre),
    optionally with ``window_id`` to track that window's place with every frame; or ``window_id``
    alone to capture that window by itself (its own pixels, even when covered; a resized window is
    scaled into the first size, so :func:`window_change` stops it). ``window_id`` is the CoreGraphics
    window number (:func:`list_windows`, :func:`find_window`). ``scale`` is pixels per point
    (default: the display's backing scale, 2 on Retina; 1 gives the window's points). ScreenCaptureKit
    delivers a frame only when the screen changed, so a still screen brings no new frames.
    """

    def __init__(self, region: Rect | None = None, window_id: int | None = None, fps: int = 60,
                 scale: float | None = None, cursor: bool = False, slots: int = 3,
                 helper: Path | str | None = None, synthetic: tuple[int, int] | None = None,
                 start_timeout: float = 10.0, extra_args: list[str] | None = None, front_own: str | None = None,
                 cover_area: Rect | None = None, cover_own: str | None = None, cover_pass: tuple[str, ...] = (),
                 own_pid: int | None = None):
        if region is None and window_id is None and synthetic is None:
            raise ValueError("give a region, a window, or both")
        self._explicit = helper is not None
        self._helper = Path(helper) if helper is not None else helper_path()
        args = [str(self._helper), "--fps", str(int(fps)), "--slots", str(int(slots))]
        if region is not None:
            args += ["--rect", ",".join(repr(float(v)) for v in region)]
        if window_id is not None:
            args += ["--track-window" if region is not None or synthetic else "--window", str(int(window_id))]
        if scale is not None:
            args += ["--scale", repr(float(scale))]
        if cursor:
            args.append("--cursor")
        if front_own:  # the helper also publishes the app in front; this bundle id is flagged as openSkydive's own
            args += ["--front-own", front_own]
        if cover_area is not None:  # the helper also publishes the windows over this area (screen points)
            if window_id is None:
                raise ValueError("cover_area needs the window it is in (window_id)")
            args += ["--cover-area", ",".join(repr(float(v)) for v in cover_area)]
            if cover_own:
                args += ["--cover-own", cover_own]
            for title in cover_pass:  # openSkydive's click-through overlays: a click goes through them
                args += ["--cover-pass", title]
        if own_pid:  # Linux: this process's click-through strips (the edge ring) are not over the window
            args += ["--own-pid", str(int(own_pid))]
        if synthetic is not None:
            args += ["--synthetic", f"{synthetic[0]}x{synthetic[1]}"]
        self._args = args + list(extra_args or [])
        self._start_timeout = start_timeout
        self._synthetic = synthetic is not None
        self._proc: subprocess.Popen | None = None
        self._mm: mmap.mmap | None = None
        self._closed_reason: str | None = None
        self._failure: ScreenStreamError | None = None  # the helper's own reason, once it has exited
        self._pipe: _PipeReader | None = None  # Windows: the thread that reads the helper's pipe
        self.info: dict = {}
        self.start_window: Window | None = None

    # -- lifecycle -------------------------------------------------------------------

    def start(self) -> "ScreenStream":
        if self._synthetic:  # the helper's own test source, or a stand-in helper in tests: any POSIX system
            reason = None if os.access(self._helper, os.X_OK) else f"no screen stream helper at {self._helper}"
        else:
            reason = offered(helper=self._helper if self._explicit else None)  # in the app: copies the helper out
        if reason:
            raise ScreenStreamUnavailable(reason)
        name = _shm_name()
        self._proc = subprocess.Popen(self._args + ["--shm", name], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                      creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        try:
            if _PIPE_THREAD:
                self._pipe = _PipeReader(self._proc.stdout)
            self.info = self._read_handshake()
            self._mm = _map_shared(name, int(self.info["size"]))
            self._map_header()
        except BaseException:
            self.close()
            raise
        self._notify = self._proc.stdout.fileno()
        if self._pipe is None:
            os.set_blocking(self._notify, False)
        if self.window_id:
            self.start_window = self.window()
        return self

    def _read_handshake(self) -> dict:
        fd = self._proc.stdout.fileno()
        deadline = time.monotonic() + self._start_timeout
        line = b""
        if self._pipe is not None:
            line = self._pipe.line(self._start_timeout)
            if line is None:
                raise ScreenStreamError(f"the screen stream helper did not start within {self._start_timeout:g} s")
            if not line:
                raise self._helper_error()
        while not line.endswith(b"\n"):
            left = deadline - time.monotonic()
            if left <= 0:
                raise ScreenStreamError(f"the screen stream helper did not start within {self._start_timeout:g} s")
            ready, _, _ = select.select([fd], [], [], left)
            if ready:
                byte = os.read(fd, 1)  # byte by byte: binary notifications follow the line
                if not byte:
                    raise self._helper_error()
                line += byte
        try:
            info = json.loads(line)
        except ValueError:
            raise ScreenStreamError(f"the screen stream helper said {line[:200]!r}") from None
        if not info.get("ready"):
            raise ScreenStreamError(f"the screen stream helper said {info}")
        return info

    def _helper_error(self) -> ScreenStreamError:
        """The helper ended: its own reason from stderr, as the right error."""
        proc = self._proc
        if self._failure is not None:
            return self._failure
        if proc is None:
            return ScreenStreamError(self._closed_reason or "the screen stream is closed")
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        err = proc.stderr.read().decode(errors="replace").strip() if proc.stderr else ""
        try:
            said = json.loads(err.splitlines()[-1])
        except (ValueError, IndexError):
            said = {"error": "exit", "message": err or "no reason given"}
        message = f"{said.get('message')} [helper {os.path.realpath(self._args[0])}, exit {proc.returncode}]"
        self._closed_reason = message
        if said.get("error") == "permission":
            self._failure = ScreenRecordingPermission(message)
        else:
            self._failure = ScreenStreamError(f"the screen stream helper stopped: {message}")
        return self._failure

    def _map_header(self):
        if len(self._mm) < max(_HEAD.size, _RULES_AT + 8):  # shorter than the header: not this layout either
            raise ScreenStreamLayout(f"the screen stream helper's shared memory is {len(self._mm)} bytes, shorter "
                                     "than the header this bridge reads")
        head = _HEAD.unpack_from(self._mm, 0)
        magic, version, self.width, self.height, row, _fmt, self.slots, self.display_id = head[:8]
        if magic != MAGIC or version != VERSION:
            raise ScreenStreamLayout("the screen stream helper's shared memory is not the layout this bridge reads")
        if row != self.width * 4:
            raise ScreenStreamError("unexpected row stride")
        self._slot_offset, self._slot_stride = head[8], head[9]
        self.region: Rect = tuple(head[10:14])
        self.scale: tuple[float, float] = (head[14], head[15])
        self.window_id: int = head[19]
        self.mode = "window" if head[20] == 1 else "region"
        self.rules: int = struct.unpack_from("<Q", self._mm, _RULES_AT)[0]
        self._size = self.width * self.height * 4

    def close(self) -> None:
        proc, self._proc = self._proc, None
        if proc is not None:
            try:
                proc.stdin.close()  # the helper exits on stdin EOF
                proc.wait(timeout=2)
            except (subprocess.TimeoutExpired, OSError):
                proc.kill()
                proc.wait()
            for pipe in (proc.stdout, proc.stderr):
                if pipe:
                    pipe.close()
        self._closed_reason = self._closed_reason or "the screen stream is closed"
        # Another thread may be inside latest(); the mapping is left to the garbage collector.
        self._mm = None

    def __enter__(self) -> "ScreenStream":
        return self.start()

    def __exit__(self, *exc) -> None:
        self.close()

    @property
    def pid(self) -> int | None:
        return self._proc.pid if self._proc else None

    @property
    def alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    # -- reading ---------------------------------------------------------------------

    def _live(self) -> mmap.mmap:
        if self._mm is None:
            raise ScreenStreamError(self._closed_reason or "the screen stream is not started")
        return self._mm

    @property
    def latest_seq(self) -> int:
        return struct.unpack_from("<Q", self._live(), _LATEST)[0]

    def window(self) -> Window | None:
        """The tracked window as the helper last saw it (polled 20 times a second), or None when none is tracked."""
        mm = self._live()
        if not self.window_id:
            return None
        for _ in range(100):
            seq, x, y, w, h, state, _checked = _WINDOW.unpack_from(mm, _WINDOW_AT)
            if seq & 1 == 0 and struct.unpack_from("<Q", mm, _WINDOW_AT)[0] == seq:
                return Window(x, y, w, h, state)
        raise ScreenStreamError("could not read the tracked window's place")

    def front(self) -> FrontApp | None:
        """The app in front as the helper last read it (started with ``front_own``), or None before its first read."""
        mm = self._live()
        for _ in range(100):
            lock, pid, ns, flags = _FRONT.unpack_from(mm, _FRONT_AT)
            if lock & 1 == 0 and struct.unpack_from("<Q", mm, _FRONT_AT)[0] == lock:
                return None if lock == 0 else FrontApp(pid, ns, bool(flags & 1))
        raise ScreenStreamError("could not read the helper's front app")

    def cover(self) -> Cover | None:
        """The windows over the area as the helper last read them (started with ``cover_area``), or None before its
        first read."""
        mm = self._live()
        for _ in range(100):
            lock, state, ns, count, window, pid = _COVER.unpack_from(mm, _COVER_AT)
            if lock & 1 == 0 and struct.unpack_from("<Q", mm, _COVER_AT)[0] == lock:
                return None if lock == 0 else Cover(state, ns, count, window, pid)
        raise ScreenStreamError("could not read the helper's windows over the area")

    def confirmed(self) -> Confirmed | None:
        """The latest complete-or-idle callback (see :class:`Confirmed`), or None before the first."""
        mm = self._live()
        for _ in range(100):
            lock, seq, ns, idle = _CONFIRM.unpack_from(mm, _CONFIRM_AT)
            if lock & 1 == 0 and struct.unpack_from("<Q", mm, _CONFIRM_AT)[0] == lock:
                return None if lock == 0 else Confirmed(seq, ns, idle)
        raise ScreenStreamError("could not read the helper's latest confirmation")

    def window_read(self) -> tuple[Window, int] | None:
        """The tracked window as the helper last saw it and when that read began (``now_ns``; the Linux helper reads
        it on every event about a top-level window, before every frame and confirmation, and at least every 50 ms),
        or None when none is tracked."""
        read = self.window_read_by()
        return None if read is None else read[:2]

    def window_stamp(self) -> tuple[int, int] | None:
        """The tracked window's state and when that read began (``now_ns``), from the Linux helper's one-word stamp,
        or None when none is tracked or the helper has written none yet. The word is loaded in one go (an aligned
        8-byte read; the helper stores it at once), so the two belong together without the window lock, whose
        reads here have no memory barrier between them."""
        mm = self._live()
        if not self.window_id:
            return None
        with memoryview(mm) as view, view[_WINDOW_STAMP_AT:_WINDOW_STAMP_AT + 8] as part, part.cast("Q") as words:
            word = words[0]  # every view let go: the mapping can still be closed
        return None if word == 0 else (word & 7, word >> 3)

    def window_read_by(self) -> tuple[Window, int, int, int] | None:
        """:meth:`window_read`, and from the same read (Linux) the window over the area when it is covered and its
        kind (``WINDOW_BY_*``; the macOS helper leaves both 0)."""
        mm = self._live()
        if not self.window_id:
            return None
        for _ in range(100):
            seq, x, y, w, h, state, checked = _WINDOW.unpack_from(mm, _WINDOW_AT)
            by, kind = _WINDOW_BY.unpack_from(mm, _WINDOW_BY_AT)
            if seq & 1 == 0 and struct.unpack_from("<Q", mm, _WINDOW_AT)[0] == seq:
                return Window(x, y, w, h, state), checked, by, kind
        raise ScreenStreamError("could not read the tracked window's place")

    def window_change(self) -> str | None:
        """Why the tracked window is not where it was when the stream started (None: it is, or none is tracked)."""
        return window_change(self.start_window, self.window())

    def latest(self) -> Frame | None:
        """The newest complete frame (a copy), or None before the first one."""
        mm = self._live()
        for _ in range(16):
            seq = self.latest_seq
            if seq == 0:
                return None
            slot = (seq - 1) % self.slots
            meta = SLOT_TABLE + slot * SLOT_META
            gen, mseq, capture, publish, arrival, _pts, wx, wy, ww, wh, wstate = _SLOT.unpack_from(mm, meta)
            if gen & 1 or mseq != seq:
                continue  # the writer has moved on to this slot; take the newer frame
            start = self._slot_offset + slot * self._slot_stride
            pixels = mm[start:start + self._size]
            if struct.unpack_from("<Q", mm, meta)[0] != gen:
                continue  # torn while copying
            window = Window(wx, wy, ww, wh, wstate) if self.window_id else None
            return Frame(pixels, self.width, self.height, seq, capture, arrival, publish, now_ns(),
                         self.region, self.scale, self.mode, window)
        raise ScreenStreamError("could not read a stable frame (the helper writes faster than this reads)")

    def _drain(self) -> None:
        try:
            while True:
                chunk = os.read(self._notify, 65536)
                if not chunk:
                    raise self._helper_error()
                if len(chunk) < 65536:
                    return
        except BlockingIOError:
            return

    def wait_newer(self, seq: int, timeout: float | None = None) -> Frame | None:
        """Block until a frame newer than ``seq`` exists and return the newest; None on timeout.

        Raises :class:`ScreenStreamError` when the helper has exited (with its reason) or the stream is closed.
        """
        self._live()
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            if self._proc is None:  # closed, perhaps from another thread
                raise ScreenStreamError(self._closed_reason or "the screen stream is closed")
            try:
                if self._pipe is not None:
                    self._pipe.clear()  # before looking: a notification after the look wakes the wait below
                    if self._pipe.ended:
                        raise self._helper_error()
                else:
                    self._drain()
                if self.latest_seq > seq:
                    frame = self.latest()
                    if frame is not None and frame.seq > seq:
                        return frame
                left = None if deadline is None else deadline - time.monotonic()
                if left is not None and left <= 0:
                    return None
                # In slices, so a close() from another thread is seen within one.
                if self._pipe is not None:
                    self._pipe.wait(_SLICE if left is None else min(left, _SLICE))
                else:
                    select.select([self._notify], [], [], _SLICE if left is None else min(left, _SLICE))
            except (OSError, ValueError) as error:  # the pipe or mapping went away under a close()
                if self._proc is None:
                    raise ScreenStreamError(self._closed_reason or "the screen stream is closed") from None
                raise ScreenStreamError(f"the screen stream failed ({type(error).__name__}: {error})") from error
