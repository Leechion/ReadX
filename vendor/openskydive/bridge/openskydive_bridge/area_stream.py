"""A frame source for the area mode (``frame_source``) on macOS, Linux (X11) and Windows: the agreed window as it
shows.

One driver read per click costs about 300 ms, which leaves no room in ``watch_area.MAX_AGE`` for the model and the
click. A stream of the window's place on screen (``screen_stream``, ScreenCaptureKit) has a new frame within a few
ms of every change. This module finds the window the driver read (its app, title and size: exactly one, never a
guess), starts the stream at the driver picture's scale, so a frame's pixels are the window picture's pixels, and
hands out frames as pictures the area loop can check like the driver's (``frame_source.Shot``).

On macOS the stream captures the window by itself (``MODE`` "window"): its own pixels, as the driver's picture is (the driver
captures the window by itself too, so a window of another app over it shows in neither). That keeps openSkydive's own
overlays out of the frames without hiding them from capture's cost: a region stream (the window's place on screen,
"region", kept to compare) of a screen that shows a capture-protected window made every look ~55 ms slower on the
desktop. Either tracks the window's place: a frame taken after it moved or changed size is not used.

What a window's own pixels cannot show is another window over the area. The helper reads that from the window list
every 10 ms (``screen_stream.Cover``: every window in front of this one that overlaps the area counts, transparent or
not, except openSkydive's click-through overlays; whether the area is all on one display; whether the window was on
screen at all), and the loop asks :meth:`CoveredWindowStream.cover`
before every click. A read older than ``COVER_GAP`` is not taken for "nothing over it": the system is asked once more
(``screen_stream.read_cover``), and with no answer within ``COVER_WAIT`` the loop stops.

On Linux the helper takes the window by itself only (``MODES``): a frame comes
when the window's contents change, and a still window is confirmed by the helper's round trips to the X server, so
``again`` works there as with a region stream. ``DELIVERY`` is still taken off its frames' times (it only makes them
older). A window the driver shows shrunk (``picture_scale`` below 1) is not offered there: the helper takes no scale.
The helper reads whether a window is over the area (``--cover-area``) on every event about a top-level window and at
least every 50 ms, and the loop asks :meth:`X11WindowStream.cover` before every click, as on macOS.

What it is not: the text in the window (no text recognition here) and the window's title. The loop still reads the
window from the driver for those, in the background (``watch_area.CHECK_EVERY``).

On Windows (Windows.Graphics.Capture) the stream is always "region": the display's pixels at the window's place, so a
window of another app that comes over it shows in the frames (on macOS the window-list read above stands in
for that). There a frame's time is its capture time, which the
helper reports (``info["capture_time"]``), when that is earlier than arrival less ``DELIVERY``. That helper gives no
confirmations (``again``: None, the loop reads the driver on a still screen) and no app in front (``front``: the loop
asks the system, ``foreground.WindowsFront``). A window the driver shrinks (picture scale below 1) gets no stream
there: the helper captures at the screen's pixels only.

Everything here blocks (a subprocess, a wait on shared memory): the loop calls it through its ``run``.
"""

import math
import os
import re
import subprocess
import sys
import time

from . import screen_stream, shell_ui
from .frame_source import Refused, WindowChanged, Shot
from .window_frames import app_of

SIZE_SLACK = 2  # px a frame may differ from the window picture's size each way (rounding); more: not the window
# s taken off a frame's arrival for its time: ScreenCaptureKit's delivery before the helper got it, which it does not
# report (its capture time is the refresh the frame goes on glass, often after arrival). One refresh at 60 Hz.
DELIVERY = 1 / 60
MODE = "window"  # what the stream captures: "region" (its place on screen) or "window" (the window by itself)
MODES = {"linux": "window"}  # where the helper offers only the other: Linux takes the window by itself
# s since the stream's latest confirmation beyond which it vouches for nothing: its callbacks have stopped. On a still
# region ScreenCaptureKit confirms ~26 times a second (screen-stream session: gap p50 32 ms).
CONFIRM_GAP = 0.1
# s since the helper's latest read of the app in front began beyond which its answer is not used: the loop then
# asks the system itself (``foreground``), as without a stream. The helper reads Launch Services anew every 10 ms
# (the source lsappinfo reads); the per-click lsappinfo read it replaces took ~14 ms on the desktop.
FRONT_GAP = 0.05
# s since the helper's latest read of the windows over the area began beyond which it is not taken for "nothing over
# it": the system is asked instead (``screen_stream.read_cover``, the helper run once: ~30 ms), and an answer that takes
# longer than COVER_WAIT s stops the loop. The helper reads the window list anew every 10 ms (~0.2 ms a read).
COVER_GAP = 0.05
COVER_WAIT = 0.5
# openSkydive's own windows a click goes through (src-tauri/src/app.rs: the edge ring's strips and the guide ink, both
# kept click-through): the only windows over the area that do not count. Its bar and questions take
# clicks, and its mascot does while the agent rests.
OVERLAY_TITLES = ("openSkydive ring", "openSkydive ink")


def match_window(windows: list[dict], app: str, title: str, content: tuple[int, int],
                 by_app: bool = True) -> tuple[dict, float] | str:
    """The one normal on-screen window of ``app`` with ``title`` whose size gives the driver's picture ``content``
    (at the scale the driver shrinks large windows by), and that scale; or why there is not exactly one.

    A window whose title cannot be read (empty: the helper's listing without Screen Recording for the process that
    runs it, as on the desktop run) is matched by app and size alone, still exactly one. A wrong one would not get
    past the loop's check of the first frame against the driver's picture.

    A window may list other names of its app (``names``: the Windows helper gives the program's description, product
    and file name, since the driver names an app by its Start menu entry); any of them matches.

    ``by_app=False`` (Linux): the driver's app name ("Google Chrome for Testing", from the app's desktop entry) is
    not the X11 class the helper lists ("Chromium-browser"), so the window is found by its title, which must be
    read and the same, and its size alone, still exactly one on the whole screen."""
    found = []
    for window in windows:
        if window.get("layer", 0) != 0 or not window.get("on_screen", True):
            continue
        if by_app and (not _names(window, app) or window.get("title") not in (title, "")):
            continue
        if not by_app and (not title or window.get("title") != title):
            continue
        size = (float(window.get("width", 0)), float(window.get("height", 0)))
        if min(size) <= 0:
            continue
        scale = screen_stream.picture_scale(content, size)
        if abs(size[0] * scale - content[0]) <= SIZE_SLACK and abs(size[1] * scale - content[1]) <= SIZE_SLACK:
            found.append((window, scale))
    if len(found) == 1:
        return found[0]
    if not by_app:
        return (f"{len(found)} windows with that title and size are on screen" if found
                else f"no on-screen window with that title and size ({content[0]}x{content[1]})")
    return (f"{len(found)} windows of {app} with that title and size are on screen" if found
            else f"no on-screen window of {app} with that title and size ({_sizes(windows, app)} for "
                 f"{content[0]}x{content[1]})")


def _names(window: dict, app: str) -> bool:
    """Whether the window's app is ``app`` (case ignored), by its name or one of its other names."""
    names = [window.get("app", ""), *(window.get("names") or [])]
    return any(str(name).casefold() == app.casefold() for name in names if name)


def _sizes(windows: list[dict], app: str) -> str:
    """The app's windows' sizes and layers, for why none matched (no titles: the window's own text)."""
    sizes = [f"{w.get('width', 0):g}x{w.get('height', 0):g}" + ("" if w.get("layer", 0) == 0 else f" layer {w['layer']}")
             + ("" if w.get("on_screen", True) else " off screen")
             for w in windows if _names(w, app)]
    return ", ".join(sizes) or "none of its windows listed"


class WindowStream:
    """One stream of the agreed window's place on screen (a ``frame_source.FrameSource``)."""

    def __init__(self, stream, content: tuple[int, int], now_ns=screen_stream.now_ns, monotonic=time.monotonic,
                 title=None):
        """``title``: reads the streamed window's title now (``x11_title``, Linux), or None where there is none."""
        self._stream = stream
        self._title = title
        self._content = content
        self._now_ns = now_ns
        self._monotonic = monotonic
        self._start = getattr(stream, "start_window", None)  # where the window was when the stream started
        self._last: tuple[int, object] | None = None  # the newest frame handed out: its seq and image

    def next(self, after: int, wait: float) -> Shot | str | None:
        """The newest frame after ``after``; None when none came within ``wait`` s (a still screen); or why the
        stream cannot be used any more."""
        try:
            frame = self._stream.wait_newer(after, timeout=wait)
        except screen_stream.ScreenStreamError as error:
            return f"the screen stream stopped: {error}"
        if frame is None:
            return None
        moved = screen_stream.window_change(self._start, getattr(frame, "window", None))
        if moved is not None:  # its pixels are not where the window picture's are
            return WindowChanged(f"a frame was taken after this: {moved}")
        image = frame.image()
        width, height = self._content
        if image.size != (width, height):
            if abs(image.width - width) > SIZE_SLACK or abs(image.height - height) > SIZE_SLACK:
                return f"the screen stream's frame is {image.width}x{image.height} px, not the window's {width}x{height}"
            image = image.resize((width, height))
        since = max(0.0, (self._now_ns() - frame.arrival_ns) / 1e9) + DELIVERY
        if getattr(self._stream, "info", {}).get("capture_time") and frame.capture_ns > 0:
            # The helper's capture time (Windows): the frame's time when it is earlier; never later than arrival less
            # DELIVERY, so a capture time on another clock can only make the frame older.
            since = max(since, (self._now_ns() - frame.capture_ns) / 1e9)
        self._last = (frame.seq, image)
        return Shot(image, self._monotonic() - since, frame.seq)

    def again(self, seq: int) -> Shot | None:
        """Frame ``seq`` (the newest handed out) once more, timed at the stream's latest confirmation that the screen
        still showed it; None when there is none to vouch for it.

        Only the helper's record of an explicit ScreenCaptureKit callback counts, *complete* or *idle* ("nothing
        changed since the last frame"), and only one for this very frame (a newer frame means the screen changed).
        Its time is the callback's arrival, less ``DELIVERY`` as for a frame. None as well when the latest is more than
        ``CONFIRM_GAP`` s old (the callbacks stopped: the stream may be stalled), when the window moved or changed
        size, or when the stream cannot be read: the loop then reads the driver, as with no source."""
        if self._last is None or self._last[0] != seq:
            return None
        confirmed = getattr(self._stream, "confirmed", None)
        try:
            latest = confirmed() if confirmed is not None else None
            moved = self._stream.window_change()
        except screen_stream.ScreenStreamError:
            return None
        if latest is None or latest.seq != seq or moved is not None:
            return None
        since = (self._now_ns() - latest.ns) / 1e9
        if since < 0 or since > CONFIRM_GAP:
            return None
        return Shot(self._last[1], self._monotonic() - since - DELIVERY, seq)

    def front(self) -> tuple[bool, int | None]:
        """The app in front, as ``foreground.MacForeground.front`` gives it (its pid; None for openSkydive's own bar
        or none), from the helper's latest read: ``(True, pid)``. ``(False, None)`` when the helper cannot vouch for
        it (no read yet, the latest older than ``FRONT_GAP``, the stream unreadable): ask the system instead."""
        read = getattr(self._stream, "front", None)
        try:
            latest = read() if read is not None else None
        except screen_stream.ScreenStreamError:
            return False, None
        if latest is None:
            return False, None
        since = (self._now_ns() - latest.ns) / 1e9
        if since < 0 or since > FRONT_GAP:
            return False, None
        return True, (None if latest.own or latest.pid <= 0 else latest.pid)

    def window_change(self) -> str | None:
        return self._stream.window_change()

    @property
    def title(self):
        """The streamed window's title, read anew at each call (None: it has none); None where it cannot be read
        here (macOS, Windows). The area mode's stream checks (``watch_area``) use it on Linux."""
        return self._title

    def close(self) -> None:
        try:
            self._stream.close()
        finally:
            closing = getattr(self._title, "close", None)
            if closing is not None:
                closing()


class CoveredWindowStream(WindowStream):
    """A macOS window stream that also says what is over the area (``frame_source.FrameSource.cover``): the window's
    own pixels show no other window over it. This kind and ``X11WindowStream`` have ``cover``; the loop asks it before
    every click."""

    def __init__(self, stream, content: tuple[int, int], *, ask_cover, **kwargs):
        super().__init__(stream, content, **kwargs)
        self._ask_cover = ask_cover  # () -> screen_stream.Cover, read from the system now (may raise)

    def cover(self) -> tuple[bool, str | None, float]:
        """Whether another window is over the area, and how old that answer is (s since its read began):
        ``(True, None, age)`` nothing is (a helper read at most ``COVER_GAP`` old, or the system asked now);
        ``(True, why, age)`` one is, or the area is not all on one display; ``(False, why, age)`` it cannot be told:
        the window was not on screen, or there is no fresh read from the helper and no answer from the system within
        ``COVER_WAIT``."""
        read = getattr(self._stream, "cover", None)
        try:
            latest = read() if read is not None else None
        except screen_stream.ScreenStreamError:  # unreadable (a torn read, a closed stream): the system is asked
            latest = None
        if latest is not None:
            since = (self._now_ns() - latest.ns) / 1e9
            if 0 <= since <= COVER_GAP:
                return self._said(latest, since)
        started = self._now_ns()
        try:
            asked = self._ask_cover()
        except (screen_stream.ScreenStreamError, OSError, subprocess.SubprocessError) as error:
            return False, f"the windows over the area could not be read ({type(error).__name__})", 0.0
        return self._said(asked, max(0.0, (self._now_ns() - started) / 1e9))

    @staticmethod
    def _said(read: screen_stream.Cover, age: float) -> tuple[bool, str | None, float]:
        return read.state != screen_stream.COVER_NO_WINDOW, read.why(), age


def _over_words(by: int, kind: int) -> str:
    """Why the Linux helper says the area is covered: the window it counted and its kind."""
    if kind == screen_stream.WINDOW_BY_INPUT_ONLY:
        return (f"another window is over the area (window {by:#x}, InputOnly: it shows nothing but takes the clicks "
                "sent there)")
    if kind == screen_stream.WINDOW_BY_INPUT_OUTPUT:
        return f"another window is over the area (window {by:#x}: a menu, a tooltip or any window above it)"
    if kind == screen_stream.WINDOW_BY_UNREAD:
        return "what is over the area could not be read, so it counts as covered"
    return "another window is over the area (a menu, a tooltip or any window above it)"


class X11WindowStream(WindowStream):
    """A Linux window stream that also says, from the helper's newest read, whether a window is over the area
    (``frame_source.FrameSource.cover``): the window's own pixels show no other window over it. The helper reads the
    stacking order on every event about a top-level window, before every frame and confirmation, and at least every
    50 ms; the loop asks before every click, as on macOS."""

    def __init__(self, stream, content: tuple[int, int], *, sleep=time.sleep, shell=None, **kwargs):
        """``shell``: a ``shell_ui.ShellCheck``, asked around every cover read; None (tests): not asked."""
        super().__init__(stream, content, **kwargs)
        self._nap = sleep
        self._shell = shell

    def close(self) -> None:
        try:
            super().close()
        finally:
            if self._shell is not None:
                self._shell.close()

    def cover(self) -> tuple[bool, str | None, float]:
        """As ``CoveredWindowStream.cover``: ``(True, None, age)`` nothing is over the area, by a helper read at most
        ``COVER_GAP`` old; ``(True, why, age)`` a window is; ``(False, why, age)`` it cannot be told: the window is not
        on screen, the state cannot be read, or no read newer than ``COVER_GAP`` comes within ``COVER_WAIT``.

        The desktop shell's own UI (``shell_ui``) is asked too: the overview before the helper's read, the pointer
        after it. Open counts as covered; cannot be told, as cannot be told."""
        if self._shell is not None:
            said = self._shell.overview()
            if said is not None:
                return said[0], said[1], 0.0
        known, why, since = self._window_cover()
        if known and why is None and self._shell is not None:
            said = self._shell.pointer()
            if said is not None:
                return said[0], said[1], 0.0
        return known, why, since

    def _window_cover(self) -> tuple[bool, str | None, float]:
        if self._stream.mode != "window":
            return False, "the stream is not of one window, so what is over the area cannot be told", 0.0
        started = self._now_ns()
        while True:
            try:
                read = self._stream.window_read_by()
                stamp = self._stream.window_stamp()
            except screen_stream.ScreenStreamError as error:
                return False, f"the window's state could not be read ({type(error).__name__})", 0.0
            if read is None or stamp is None:
                return False, "no window is tracked", 0.0
            window, _at, by, kind = read
            state, at = stamp  # one load: the state and its time together (the locked read is not ordered)
            since = (self._now_ns() - at) / 1e9 if at > 0 else math.inf
            if state == window.state and _at == at and 0 <= since <= COVER_GAP:
                break  # else torn, or written in between (the two carry one time): read again
            if (self._now_ns() - started) / 1e9 > COVER_WAIT:
                return False, f"no fresh read of the window came (the newest was {since:.3f} s old)", 0.0
            self._nap(0.002)
        if state == screen_stream.WINDOW_COVERED:
            return True, _over_words(by, kind), since
        if state != screen_stream.WINDOW_ON_SCREEN:
            why = screen_stream._STATE_WORDS.get(state, "the window's state is unknown")
            return False, f"{why}, so what is over the area cannot be told", since
        start = self._stream.start_window
        moved = screen_stream.window_change(start, window) if start is not None else "where it started is not known"
        if moved is not None:  # the area is an offset from where the window started: it is not where agreed
            return False, f"{moved}, so the area is not where it was agreed", since
        return True, None, since


def x11_title(window_id: int, display=None):
    """A reader of the X11 window's title as the helper lists it (``_NET_WM_NAME``, else ``WM_NAME``), on its own
    connection (closed by its ``close``); None without a display. A read that fails raises ``x11.X11Error``."""
    from . import x11

    display = display if display is not None else x11.open_display()
    if display is None:
        return None

    def title() -> str | None:
        name = display.text(window_id, "_NET_WM_NAME")
        return name if name is not None else display.text(window_id, "WM_NAME")

    title.close = display.close
    return title


def cover_area(window: dict, scale: float, area: tuple[int, int, int, int] | None) -> tuple[float, float, float, float]:
    """The area (``x0, y0, x1, y1`` in the driver's window picture pixels) in screen points: ``(x, y, w, h)``. No
    area: the whole window."""
    if area is None:
        return (float(window["x"]), float(window["y"]), float(window["width"]), float(window["height"]))
    x0, y0, x1, y1 = area
    return (window["x"] + x0 / scale, window["y"] + y0 / scale, (x1 - x0) / scale, (y1 - y0) / scale)


APP_PROGRAM = "openskydive"  # the app's program on Linux (src-tauri's binary)
APP_PID_VARIABLE = "OPENSKYDIVE_APP_PID"


def own_app_pid(environ=os.environ, parent=os.getppid, program=lambda pid: os.readlink(f"/proc/{pid}/exe")):
    """openSkydive's own process on Linux, whose click-through edge strips the stream helper does not count as over
    the window (``--own-pid``); None when there is none to name.

    The app starts the bridge, so it is the bridge's parent; a bridge started beside the app (a benchmark) names it
    with ``OPENSKYDIVE_APP_PID``. Either way only a process whose program is the app's is named."""
    raw = environ.get(APP_PID_VARIABLE, "").strip()
    try:
        pid = int(raw) if raw else parent()
    except ValueError:
        return None
    if pid <= 1:
        return None
    try:
        name = os.path.basename(program(pid))
    except OSError:
        return None
    return pid if name == APP_PROGRAM else None


def open_window_stream(caption: str, title: str, content: tuple[int, int], area=None, *, module=screen_stream,
                       mode: str | None = None, system: str | None = None) -> WindowStream | str:
    """A stream of the window the driver's picture (``caption``, ``title``, ``content``) is of, started; or why not.
    ``mode``: this system's (``MODES``, else ``MODE``) when not given. On macOS ``area`` (``x0, y0, x1, y1`` in the
    picture's pixels; None: the whole window) is where other windows are looked for (:class:`CoveredWindowStream`);
    on Linux the helper counts only a window over it as covering (``--cover-area``); the Windows helper does not
    read it."""
    system = system or sys.platform
    mode = mode or MODES.get(system, MODE)
    windows = system == "win32"
    if windows:
        mode = "region"  # the Windows helper streams the display at the window's place only
    why = module.offered()
    if why is not None:
        return why
    app = app_of(caption)
    if app is None:
        return "the driver's picture does not name its app"
    try:
        found = match_window(module.list_windows(), app, title, content, by_app=not sys.platform.startswith("linux"))
        if isinstance(found, str):
            return found
        window, scale = found
        region = (window["x"], window["y"], window["width"], window["height"]) if mode == "region" else None
        if windows:  # no app in front from that helper: the loop asks the system (foreground.WindowsFront)
            if abs(window["width"] - content[0]) > SIZE_SLACK or abs(window["height"] - content[1]) > SIZE_SLACK:
                return (f"the driver's picture of this window is scaled ({scale:.3f}); the Windows screen stream "
                        "captures at the screen's pixels only")
            stream = module.ScreenStream(region=region, window_id=window["id"])
        else:
            from .foreground import OWN_BUNDLE_ID

            if system == "darwin":
                over = cover_area(window, scale, area)
                stream = module.ScreenStream(region=region, window_id=window["id"], scale=scale,
                                             front_own=OWN_BUNDLE_ID, cover_area=over, cover_own=OWN_BUNDLE_ID,
                                             cover_pass=OVERLAY_TITLES)
            else:
                options = {}
                if system.startswith("linux") and (own := own_app_pid()) is not None:
                    options["own_pid"] = own  # the edge ring's strips are not over the window
                if system.startswith("linux") and area is not None:  # only a window over the area counts, as on
                    options["cover_area"] = cover_area(window, scale, area)  # macOS; any window there, ours too
                stream = module.ScreenStream(region=region, window_id=window["id"], scale=scale,
                                             front_own=OWN_BUNDLE_ID, **options)
        stream.start()
    except (module.ScreenStreamError, OSError, ValueError, subprocess.SubprocessError) as error:  # no permission, no helper, a bad answer
        if system.startswith("linux") and isinstance(error, screen_stream.ScreenStreamLayout):  # there, not trusted
            return Refused(f"the screen stream could not start: {error}: rebuild it (scripts/build-screen-stream.sh) "
                           "or reinstall openSkydive")
        return f"the screen stream could not start: {error}"
    rules = getattr(stream, "rules", 0)
    if system.startswith("linux") and rules != module.LINUX_RULES:  # an older helper: its older cover rules, unseen
        stream.close()  # and the area mode ends: without the stream nothing tells a window over the area
        return Refused(f"the screen stream helper follows cover rules {rules}, this bridge needs "
                       f"{module.LINUX_RULES}: rebuild it (scripts/build-screen-stream.sh) or reinstall openSkydive")
    if system.startswith("linux") and area is not None:
        # The area was put in root pixels from where the window list saw the window; the helper keeps it as an
        # offset from where it found the window when it started. A window that moved in between would have the
        # helper watch a place beside the area, and the stream's start (window_change's reference) would not show
        # it: the stream is not used.
        at = getattr(stream, "start_window", None)
        if at is None or abs(at.x - window["x"]) > 0.5 or abs(at.y - window["y"]) > 0.5:
            stream.close()
            return "the window moved while the screen stream started"
    if system == "darwin":
        window_id = window["id"]
        return CoveredWindowStream(stream, content, ask_cover=lambda: module.read_cover(
            window_id, over, OWN_BUNDLE_ID, timeout=COVER_WAIT, passes=OVERLAY_TITLES))
    if system.startswith("linux"):
        here = sys.platform.startswith("linux")
        return X11WindowStream(stream, content, title=x11_title(int(window["id"])) if here else None,
                               shell=shell_ui.open_check() if here else None)
    return WindowStream(stream, content)
