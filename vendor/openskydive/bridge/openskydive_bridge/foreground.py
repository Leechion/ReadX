"""Which app is in front, and bringing an app forward.

A click through ``computer`` brings the app it clicks forward and leaves it there, and keys typed
through ``computer`` then go to that app. The Authorizer reads the front app to know where keys
go, brings that app forward before keys or a click at a point when another came in front, and
brings your app back at the edges of the task (see its docstring). Only macOS can read and bring
apps forward here; elsewhere nothing is read or brought back.

In Act mode a task's app is brought forward, so you can see the agent work (in Background mode it is not), by
the name computer-use gives it (``app_shower``): macOS opens the running app's bundle as the Dock does
(``MacShow``), Windows restores and raises its window (``WindowsShow``). Neither sends a key or a click, so it
is no input of anyone's for hands_off to count. Elsewhere nothing is brought forward.

watch_and_click needs only to read which app is in front, to stop when another comes there
(``front_reader``): macOS reads it as above, Windows from the foreground window's process
(``WindowsFront``), Linux on X11 from the active window's process (``X11Front``), with nothing brought
back on either.
"""

import logging
import os
import re
import socket
import subprocess
import sys
from typing import Callable, Iterable, Protocol

log = logging.getLogger(__name__)

# Each pattern reads "key"="value" lines (macOS 26 and before) and the record macOS 27 prints for -only queries.
_PID = re.compile(r'"pid"\s*=\s*(\d+)|^\s*pid = (\d+)', re.M)
_BUNDLE = re.compile(r'"LSBundlePath"\s*=\s*"([^"]+)"|^\s*bundle path="([^"]+)"', re.M)
_NAME = re.compile(r'"LSDisplayName"\s*=\s*"([^"]+)"|^"([^"]+)" ASN:', re.M)
_BUNDLE_ID = re.compile(r'"CFBundleIdentifier"\s*=\s*"([^"]+)"|^\s*bundleID="([^"]+)"', re.M)
# openSkydive's own bar: clicking it to answer a question brings it to the front, but it is
# never the app keys should go to or the one to bring back (src-tauri/tauri.conf.json).
OWN_BUNDLE_ID = "dev.thinkflowlab.openskydive"
_TIMEOUT = 2.0


def _value(match: re.Match[str] | None) -> str | None:
    return None if match is None else next(group for group in match.groups() if group is not None)


class Foreground(Protocol):
    def front(self) -> int | None:
        """The process id of the app in front, or None if that cannot be told."""

    def bring_back(self, app: int) -> bool:
        """Ask for this app to be in front again; whether the request was made."""

    def name(self, app: int) -> str | None:
        """The name the app shows, or None if that cannot be told."""


class MacForeground:
    """Reads the front app from Launch Services and brings one forward the way the Dock does.

    ``open -a`` goes through Launch Services, as clicking the app in the Dock would; an app with
    no window open may open one. ``NSRunningApplication activateWithOptions:`` was tried first:
    from the bridge, a background process, it returned YES and left the other app in front
    (macOS 26). Neither needs a permission: no Accessibility, no Automation and no Apple events.
    """

    def front(self) -> int | None:
        """The app in front; None for openSkydive's own bar, or if it cannot be read."""
        try:
            asn = _lsappinfo("front").strip()
            if not asn:
                return None
            info = _lsappinfo("info", "-only", "pid", "-only", "bundleid", asn)  # one call for both (2 before)
            pid, bundle = _value(_PID.search(info)), _value(_BUNDLE_ID.search(info))
        except (OSError, subprocess.SubprocessError):
            return None
        if bundle == OWN_BUNDLE_ID:
            return None
        return int(pid) if pid else None

    def bring_back(self, app: int) -> bool:
        try:
            asn = _lsappinfo("find", f"pid={app}").strip()
            path = _value(_BUNDLE.search(_lsappinfo("info", "-only", "bundlepath", asn))) if asn else None
            if path is None:
                return False  # it has quit, or has no bundle to open
            opened = subprocess.run(["/usr/bin/open", "-a", path], capture_output=True, timeout=_TIMEOUT)
        except (OSError, subprocess.SubprocessError):
            return False
        return opened.returncode == 0

    def name(self, app: int) -> str | None:
        try:
            asn = _lsappinfo("find", f"pid={app}").strip()
            return _value(_NAME.search(_lsappinfo("info", "-only", "name", asn))) if asn else None
        except (OSError, subprocess.SubprocessError):
            return None


def _lsappinfo(*args: str) -> str:
    return subprocess.run(
        ["/usr/bin/lsappinfo", *args], capture_output=True, text=True, timeout=_TIMEOUT, check=False
    ).stdout


class WindowsFront:
    """Reads the app in front on Windows: the process of the foreground window (user32, through ctypes).

    ``GetForegroundWindow`` gives the window that has the focus (0 when none has, for instance while
    the focus is changing hands); ``GetWindowThreadProcessId`` gives the process id that owns it.
    Neither needs a permission. Nothing is brought forward here. ``user32`` is given for tests.
    """

    def __init__(self, user32=None):
        self._user32 = user32 if user32 is not None else _user32()

    def front(self) -> int | None:
        import ctypes

        try:
            window = self._user32.GetForegroundWindow()
            if not window:
                return None
            pid = ctypes.c_ulong(0)
            self._user32.GetWindowThreadProcessId(window, ctypes.byref(pid))
        except (OSError, AttributeError, ValueError, TypeError):
            return None
        return pid.value or None


def _user32():
    """Windows' user32 with the two calls' types declared, or None where there is none (macOS, Linux)."""
    import ctypes

    loader = getattr(ctypes, "WinDLL", None)
    if loader is None:
        return None
    from ctypes import wintypes

    try:
        user32 = loader("user32", use_last_error=True)
    except OSError:
        return None
    user32.GetForegroundWindow.restype = wintypes.HWND
    user32.GetForegroundWindow.argtypes = []
    user32.GetWindowThreadProcessId.restype = wintypes.DWORD
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    return user32


class X11Front:
    """Reads the app in front on Linux under X11: the process of the window the window manager says is active.

    The window manager names the active window in the root window's ``_NET_ACTIVE_WINDOW`` (EWMH), and the app
    sets its process id in that window's ``_NET_WM_PID``. Either can be missing (a window manager without EWMH,
    no window active, an app that does not set its pid): then it cannot be told, never a guess. A window whose
    ``WM_CLIENT_MACHINE`` names another machine runs there, so its pid says nothing here: also None. Nothing
    needs a permission; nothing is brought forward. ``display`` is an ``x11.Display`` (given for tests).
    """

    def __init__(self, display, host: str | None = None):
        self._x = display
        self._host = _short_host(host if host is not None else socket.gethostname())

    def front(self) -> int | None:
        try:
            active = self._x.cardinals(self._x.root, "_NET_ACTIVE_WINDOW")
            if not active or not active[0]:
                return None
            window = active[0]
            machine = self._x.text(window, "WM_CLIENT_MACHINE")
            if machine is not None and _short_host(machine) != self._host:
                return None
            pid = self._x.cardinals(window, "_NET_WM_PID")
        except (OSError, ValueError):
            return None
        return pid[0] if pid and 0 < pid[0] < 2 ** 31 else None


def _short_host(name: str) -> str:
    return name.split(".", 1)[0].casefold()


def _x11_front(display=None) -> Callable[[], int | None] | None:
    """The X11 reader, or None where it cannot read: no X11 session (Wayland), no display, or a window manager
    that does not name the active window."""
    if display is None:
        from . import x11

        display = x11.open_display()
        if display is None:
            return None
    try:
        supported = display.cardinals(display.root, "_NET_SUPPORTED") or []
    except (OSError, ValueError):
        supported = []
    if not display.atom("_NET_ACTIVE_WINDOW") or display.atom("_NET_ACTIVE_WINDOW") not in supported:
        log.info("Cannot read the app in front here: the window manager does not name the active window (EWMH)")
        display.close()
        return None
    return X11Front(display).front


def front_reader(platform: str | None = None, user32=None, display=None) -> Callable[[], int | None] | None:
    """What reads the app in front for watch_and_click (macOS, Windows, Linux on X11), or None where nothing can.

    Windows and Linux only read it: nothing is brought back there (``desktop_foreground`` stays None).
    """
    system = platform or sys.platform
    if system == "darwin":
        return MacForeground().front
    if system == "win32":
        user32 = user32 if user32 is not None else _user32()
        if user32 is None:
            log.info("Cannot read the app in front here: user32 could not be loaded")
            return None
        return WindowsFront(user32).front
    if system.startswith("linux"):
        return _x11_front(display)
    return None


def desktop_foreground() -> Foreground | None:
    """The front app of this desktop, or None where it cannot be brought back."""
    if sys.platform != "darwin":
        log.info("Cannot bring your app back to the front here after the agent uses the mouse and keyboard")
        return None
    return MacForeground()


# --- Bringing the app a task acts on forward, by its computer-use name ---------------------------------------------

Shower = Callable[[str, tuple[str, ...]], bool]
"""Bring the running app with this name (and, if known, these window titles) forward; whether it is in front."""

_ENTRY = re.compile(r'^\s*\d+\) "((?:[^"\\]|\\.)*)" ASN:', re.M)
_ENTRY_PATH = re.compile(r'^\s*bundle path="([^"]+)"', re.M)
_ENTRY_ID = re.compile(r'^\s*bundleID="([^"]+)"', re.M)


def running_bundle(listing: str, name: str) -> str | None:
    """The bundle of the running app ``lsappinfo list`` names ``name`` (case ignored), never openSkydive's own.

    computer-use names a running app as macOS shows it, in the person's language (访达); a name the model wrote
    itself may be the bundle's own (Finder), so that is tried after."""
    wanted = name.strip().casefold()
    if not wanted:
        return None
    starts = list(_ENTRY.finditer(listing))
    apps = []
    for i, entry in enumerate(starts):
        block = listing[entry.end(): starts[i + 1].start() if i + 1 < len(starts) else len(listing)]
        bundle_id, path = _ENTRY_ID.search(block), _ENTRY_PATH.search(block)
        if 'type="Foreground"' not in block or path is None:
            continue  # a background agent has no window to show
        if bundle_id is not None and bundle_id.group(1) == OWN_BUNDLE_ID:
            continue
        apps.append((entry.group(1).casefold(), path.group(1)))
    for shown, path in apps:
        if shown == wanted:
            return path
    for _, path in apps:
        if os.path.splitext(os.path.basename(path))[0].casefold() == wanted:
            return path
    return None


class MacShow:
    """Brings a running app forward by opening its bundle, as clicking it in the Dock does: macOS switches to the
    Space its window is on and shows a minimized window again. An app that is not running is not started here."""

    def __call__(self, name: str, titles: tuple[str, ...] = ()) -> bool:
        try:
            path = running_bundle(_lsappinfo("list"), name)
            if path is None:
                return False
            opened = subprocess.run(["/usr/bin/open", "-a", path], capture_output=True, timeout=_TIMEOUT)
        except (OSError, subprocess.SubprocessError):
            return False
        return opened.returncode == 0


Window = tuple[int, str, str]  # the window, its title, its program's file name without .exe


def pick_window(windows: Iterable[Window], name: str, titles: tuple[str, ...] = ()) -> int | None:
    """The window of the app named ``name``, front-most first: of its program, one with a title computer-use showed
    for it, then any; else one with such a title, else one titled just the name (a Store app's window belongs to
    ApplicationFrameHost). Never one whose title only holds the name (Notes - Google Docs): None rather than a guess."""
    windows = list(windows)
    wanted = name.strip().casefold()
    if not wanted:
        return None
    shown = {title.casefold() for title in titles}
    for matches in (lambda title, program: program.casefold() == wanted and title.casefold() in shown,
                    lambda title, program: program.casefold() == wanted,
                    lambda title, program: title.casefold() in shown,
                    lambda title, program: title.casefold() == wanted):
        for window, title, program in windows:
            if matches(title, program):
                return window
    return None


SW_RESTORE = 9
GW_OWNER = 4
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000


def instant_window(user32, window: int, cloaked: Callable[[int], bool]) -> bool:
    """Only direct shortcuts to normal windows on the current desktop. Explicit Show may still restore one."""
    return not (user32.IsIconic(window) or user32.GetWindowLongW(window, -20) & 0x80 or cloaked(window))


def is_cloaked(window: int) -> bool:
    import ctypes
    from ctypes import wintypes

    query = ctypes.windll.dwmapi.DwmGetWindowAttribute
    query.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
    query.restype = ctypes.c_long
    value = wintypes.DWORD()
    if query(window, 14, ctypes.byref(value), ctypes.sizeof(value)) != 0:  # DWMWA_CLOAKED
        raise OSError("Could not check the window's desktop")
    return bool(value.value)


class WindowsShow:
    """Restores the app's window if it is minimized and makes it the foreground window (user32, through ctypes).

    Windows lets a process that has not had the last input take the foreground only in some cases; when
    ``SetForegroundWindow`` is refused, this thread's input is joined to the foreground window's for that one call
    (``AttachThreadInput``), and parted again. No key or click is sent. ``windows`` lists the top-level windows,
    front-most first (given for tests, with ``user32`` and ``kernel32``).
    """

    def __init__(self, user32=None, kernel32=None, windows: Callable[[], list[Window]] | None = None):
        self._user32 = user32 if user32 is not None else _user32()
        self._kernel32 = kernel32 if kernel32 is not None else _kernel32()
        self._windows = windows if windows is not None else self._listed

    def __call__(self, name: str, titles: tuple[str, ...] = ()) -> bool:
        try:
            window = pick_window(self._windows(), name, titles)
            if window is None:
                return False
            u = self._user32
            if u.IsIconic(window):
                u.ShowWindow(window, SW_RESTORE)
            if u.SetForegroundWindow(window) and u.GetForegroundWindow() == window:
                return True
            front = u.GetForegroundWindow()
            theirs = u.GetWindowThreadProcessId(front, None) if front else 0
            mine = self._kernel32.GetCurrentThreadId()
            joined = bool(theirs) and theirs != mine and bool(u.AttachThreadInput(mine, theirs, True))
            try:
                u.BringWindowToTop(window)
                u.SetForegroundWindow(window)
            finally:
                if joined:
                    u.AttachThreadInput(mine, theirs, False)
            return u.GetForegroundWindow() == window
        except (OSError, AttributeError, ValueError, TypeError):
            return False

    def _listed(self) -> list[Window]:
        import ctypes
        from ctypes import wintypes

        u, found = self._user32, []

        def each(window, _):
            try:
                if not u.IsWindowVisible(window) or u.GetWindow(window, GW_OWNER):
                    return True
                length = u.GetWindowTextLengthW(window)
                if length <= 0:
                    return True
                text = ctypes.create_unicode_buffer(length + 1)
                u.GetWindowTextW(window, text, length + 1)
                found.append((window, text.value, self._program(window)))
            except (OSError, ValueError, TypeError):
                pass
            return True

        callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        u.EnumWindows.argtypes = [callback, wintypes.LPARAM]
        u.EnumWindows.restype = wintypes.BOOL
        u.EnumWindows(callback(each), 0)
        return found

    def _program(self, window) -> str:
        import ctypes

        pid = ctypes.c_ulong(0)
        self._user32.GetWindowThreadProcessId(window, ctypes.byref(pid))
        k = self._kernel32
        process = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
        if not process:
            return ""
        try:
            size = ctypes.c_ulong(1024)
            path = ctypes.create_unicode_buffer(size.value)
            if not k.QueryFullProcessImageNameW(process, 0, path, ctypes.byref(size)):
                return ""
        finally:
            k.CloseHandle(process)
        stem = os.path.basename(path.value.replace("\\", "/"))
        return stem[:-4] if stem.lower().endswith(".exe") else stem


def _kernel32():
    """Windows' kernel32, or None where there is none."""
    import ctypes

    loader = getattr(ctypes, "WinDLL", None)
    if loader is None:
        return None
    try:
        return loader("kernel32", use_last_error=True)
    except OSError:
        return None


OWN_PROGRAM = "openskydive"  # openSkydive's own program on Windows, without .exe


def bar_in_front_reader(own_pid: Callable[[], int | None], platform: str | None = None) -> Callable[[], bool] | None:
    """What tells whether openSkydive itself is in front, where no app can be brought back (Windows, Linux on X11);
    None on macOS (``desktop_foreground``) and where nothing can tell (Wayland). ``own_pid``: the app's process on Linux."""
    system = platform or sys.platform
    if system == "win32":
        user32, kernel32 = _user32(), _kernel32()
        if user32 is None or kernel32 is None:
            return None
        _declare_show(user32, kernel32)
        return WindowsBarInFront(user32, kernel32)
    own = own_pid() if system.startswith("linux") else None
    front = front_reader(system) if own is not None else None
    return None if front is None else lambda: front() == own


class WindowsBarInFront:
    """Whether the window in front on Windows is one of openSkydive's own. False when it cannot be read."""

    def __init__(self, user32, kernel32):
        self._user32 = user32
        self._program = WindowsShow(user32, kernel32, lambda: [])._program

    def __call__(self) -> bool:
        try:
            window = self._user32.GetForegroundWindow()
            return bool(window) and self._program(window).casefold() == OWN_PROGRAM
        except (OSError, AttributeError, ValueError, TypeError):
            return False


def app_shower(platform: str | None = None) -> Shower | None:
    """What brings a task's app forward here (macOS, Windows), or None where nothing can."""
    system = platform or sys.platform
    if system == "darwin":
        return MacShow()
    if system == "win32":
        user32, kernel32 = _user32(), _kernel32()
        if user32 is None or kernel32 is None:
            log.info("Cannot bring a task's app forward here: user32 could not be loaded")
            return None
        _declare_show(user32, kernel32)
        return WindowsShow(user32, kernel32)
    log.info("Cannot bring a task's app forward on this desktop")
    return None


def _declare_show(user32, kernel32) -> None:
    """The types of the calls ``WindowsShow`` makes, so a window handle passes whole on 64-bit Windows."""
    import ctypes
    from ctypes import wintypes

    for call, restype, argtypes in (
        ("GetWindowLongW", wintypes.LONG, [wintypes.HWND, ctypes.c_int]),
        ("IsIconic", wintypes.BOOL, [wintypes.HWND]),
        ("ShowWindow", wintypes.BOOL, [wintypes.HWND, ctypes.c_int]),
        ("SetForegroundWindow", wintypes.BOOL, [wintypes.HWND]),
        ("BringWindowToTop", wintypes.BOOL, [wintypes.HWND]),
        ("AttachThreadInput", wintypes.BOOL, [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]),
        ("IsWindowVisible", wintypes.BOOL, [wintypes.HWND]),
        ("GetWindow", wintypes.HWND, [wintypes.HWND, ctypes.c_uint]),
        ("GetWindowTextLengthW", ctypes.c_int, [wintypes.HWND]),
        ("GetWindowTextW", ctypes.c_int, [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]),
    ):
        getattr(user32, call).restype = restype
        getattr(user32, call).argtypes = argtypes
    kernel32.GetCurrentThreadId.restype = wintypes.DWORD
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
    kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                                    ctypes.POINTER(wintypes.DWORD)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
