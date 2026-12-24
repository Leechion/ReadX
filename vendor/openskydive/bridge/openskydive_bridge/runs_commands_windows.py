"""Which of a Windows computer's apps run their input as commands (runs_commands.py).

An app counts when one of these is true now:

- it has a visible window of a console or a terminal (by the window's class), or is a console program with one: its
  file's header says which kind it is;
- it hosts a pseudo console (ConPTY), as the terminal pane of an editor does. ``CreatePseudoConsole`` starts a
  conhost.exe or OpenConsole.exe as a child of the program that calls it, with ``--headless ... --signal 0x..
  --server 0x..`` (microsoft/terminal, src/winconpty/winconpty.cpp). The hidden console of a helper (git.exe, node.exe)
  has a host started with a bare handle (``0x4``) for the helper itself, so it does not count. The app is the nearest
  program above the caller that shows a window: an editor starts its terminal from a process without one. A pseudo
  console used for something else than a pane looks the same, and counts;
- it is a dialog of Explorer's: Run is one. Its other dialogs (a file's properties) have the same class and count too;
- its program is one named in runs_commands_fixed.py, by its file's name or by the names in its file (a portable copy
  is often renamed): PowerShell ISE shows none of the signs above.

openSkydive's own driver is a console program too, and shows a window once it has read some apps. It is no terminal the
person has open, so it does not count as one, when it is surely that process (``_our_driver``): the driver's own file, by
its full path, started by this process or by one this started. Its name still counts, and so does its window in front.

Those named there count by name also while closed, and a Start menu shortcut by the program it starts.
Not told: a pane whose session is on another machine or in WSL (an editor's remote window has no console here), and a
terminal that is closed, or draws itself with no console on this computer, and is not named there. Nor is another
program that runs code typed into its own window (IDLE, RStudio, a database tool): Windows says of none what it does
with its input, so it counts as an ordinary app.

Everything is read through ctypes, with no permission, and nothing is written. A program whose file cannot be read
(some Store apps) counts by its windows and pseudo consoles alone.
"""

import ctypes
import importlib
import logging
import os
import re
import struct
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable, Iterator

from .foreground import OWN_PROGRAM, PROCESS_QUERY_LIMITED_INFORMATION
from .runs_commands import Apps, Kind, names, plain
from .runs_commands_fixed import (
    WINDOWS_ALWAYS, WINDOWS_CONSOLE_HOSTS, WINDOWS_DIALOG, WINDOWS_HOSTS, WINDOWS_LAUNCHER_KEYS,
    WINDOWS_LAUNCHER_NAMES, WINDOWS_LAUNCHERS, WINDOWS_RUN_KEYS, WINDOWS_SWITCH_KEYS, WINDOWS_TERMINAL_WINDOWS)

log = logging.getLogger(__name__)

CONSOLE_PROGRAM = 3  # IMAGE_SUBSYSTEM_WINDOWS_CUI
START_MENUS = tuple(os.path.join(os.environ.get(root, ""), "Microsoft", "Windows", "Start Menu", "Programs")
                    for root in ("PROGRAMDATA", "APPDATA"))
ANSI = "mbcs" if os.name == "nt" else "utf-8"  # the computer's own code page, which older texts in a file are in
RESCAN = 60.0  # seconds the list of shortcuts is kept; an app installed since is asked about


@dataclass(frozen=True)
class Process:
    pid: int
    parent: int
    program: str  # its file's name


@dataclass(frozen=True)
class Window:
    handle: int
    pid: int
    kind: str  # its class
    title: str = ""


def stem(program: str) -> str:
    return plain(program.replace("\\", "/").rsplit("/", 1)[-1])


def subsystem(path: str) -> int | None:
    """What kind of program a file is, from its header (2: windows, 3: console); None when it cannot be read."""
    try:
        with open(path, "rb") as file:
            start = file.read(64)
            if start[:2] != b"MZ":
                return None
            file.seek(struct.unpack_from("<I", start, 60)[0])
            header = file.read(94)  # the signature (4), the file header (20), the optional header up to the field (70)
        return struct.unpack_from("<H", header, 92)[0] if header[:4] == b"PE\0\0" else None
    except (OSError, ValueError, struct.error):
        return None


def shortcut(data: bytes) -> str:
    """The program a ``.lnk`` file starts ([MS-SHLLINK]); "" when it names none (a Store app, an installer's)."""
    flags, at = struct.unpack_from("<I", data, 20)[0], 76
    if flags & 1:  # the target as the shell's own list of ids
        at += 2 + struct.unpack_from("<H", data, at)[0]
    if flags & 2:
        size, header, has, _, base = struct.unpack_from("<5I", data, at)
        info = data[at:at + size]
        at += size
        if has & 1:
            if header >= 0x24:  # also in Unicode
                wide = info[struct.unpack_from("<I", info, 28)[0]:].decode("utf-16-le", errors="replace")
                return wide.split("\0", 1)[0]
            return info[base:].split(b"\0", 1)[0].decode(ANSI, errors="replace")
    relative = ""
    for bit in (4, 8, 16, 32, 64):  # name, relative path, folder, arguments, icon
        if flags & bit:
            length = struct.unpack_from("<H", data, at)[0] * (2 if flags & 128 else 1)
            text, at = data[at + 2:at + 2 + length], at + 2 + length
            if bit == 8:
                relative = text.decode("utf-16-le" if flags & 128 else ANSI, errors="replace")
    while at + 8 <= len(data):  # a target with %windir% in it is in a block of its own
        size, signature = struct.unpack_from("<2I", data, at)
        if size < 8:
            break
        if signature == 0xA0000001:
            wide = data[at + 268:at + 788].decode("utf-16-le", errors="replace")
            return os.path.expandvars(wide.split("\0", 1)[0])
        at += size
    return relative


def _driver_file() -> str:
    return importlib.import_module("computer_use.paths").native_driver()["command"]


class WindowsApps:
    def __init__(self, system: "System | None" = None, folders: Iterable[str] = START_MENUS,
                 clock: Callable[[], float] = time.monotonic, driver: Callable[[], str] = _driver_file,
                 own_pid: int | None = None) -> None:
        self._system = system if system is not None else System()
        self._folders = tuple(folders)
        self._clock = clock
        self._driver = driver
        self._driver_path = ""  # kept once told: telling it may unpack files
        self._driver_unknown = False
        self._own_pid = os.getpid() if own_pid is None else own_pid
        self._files: dict[tuple[Callable, str], tuple[float, object]] = {}
        self._shortcuts: list[tuple[str, str]] = []  # the name shown, the program
        self._scanned: float | None = None

    def __call__(self) -> Apps:
        """Reads again when another window came to the front meanwhile: the input would go there."""
        in_front = self._system.front()
        for _ in range(2):
            apps, before = self._read(in_front), in_front
            in_front = self._system.front()
            if (in_front and in_front.handle) == (before and before.handle):
                return apps
        raise OSError("The window in front kept changing")

    def _read(self, in_front: Window | None) -> Apps:
        system = self._system
        # The processes last, so that the program of every window is among them.
        windows = system.windows()
        processes = {process.pid: process for process in system.processes()}
        if not processes or not windows:  # Explorer's desktop alone is one
            raise OSError("Windows listed no process or no window")
        paths = {pid: system.path(pid) for pid in processes}
        kinds = {pid: self._file(subsystem, path) for pid, path in paths.items()}
        launchers = {pid for pid, process in processes.items() if stem(process.program) in WINDOWS_LAUNCHERS}
        shown = {window.pid for window in windows}
        commands = {window.pid for window in windows if window.pid not in launchers
                    and (window.kind.casefold() in WINDOWS_TERMINAL_WINDOWS
                         or kinds.get(window.pid) == CONSOLE_PROGRAM
                         or window.pid in processes
                         and self._known(processes[window.pid].program, paths[window.pid]))}
        sessions = self._sessions(processes, kinds, shown, launchers)
        commands |= sessions

        def runs(window: Window) -> bool:
            return (window.pid in commands or window.kind.casefold() in WINDOWS_TERMINAL_WINDOWS
                    or window.kind == WINDOWS_DIALOG and window.pid in processes
                    and stem(processes[window.pid].program) == "explorer")

        def named(pid: int) -> frozenset[str]:
            if pid not in processes:
                return frozenset()
            about = self._file(system.about, paths[pid]) if pid in shown | commands else ()
            return names([processes[pid].program, stem(processes[pid].program)], about or (),
                         [system.app_id(pid)] if pid in shown else ())

        run_now = [window for window in windows if runs(window)]
        # Of the apps that count, only one with no sign but being a console program with a window can be our driver.
        plain_console = {window.pid for window in run_now if window.pid in processes} - sessions - {
            window.pid for window in run_now if window.kind.casefold() in WINDOWS_TERMINAL_WINDOWS
            or window.kind == WINDOWS_DIALOG}
        ours = {pid for pid in plain_console if kinds[pid] == CONSOLE_PROGRAM
                and not self._known(processes[pid].program, paths[pid])
                and self._our_driver(processes[pid], paths[pid], processes, launchers)}
        others = [window for window in windows if not runs(window)]
        command_paths = {paths[pid].casefold() for pid in commands if paths.get(pid)}
        menu: dict[bool | None, set[str]] = {True: set(), False: set(), None: set()}  # the last are asked about
        for name, program in self._start_menu():
            menu[self._starts_commands(program, command_paths)].add(name)
        # A console program without a window is left out of every set: opened by its name, it would be a console.
        quiet = {pid for pid in processes if pid not in commands | launchers
                 and (pid in shown or kinds[pid] not in (None, CONSOLE_PROGRAM))}
        running = names(WINDOWS_ALWAYS, menu[True], _titles(run_now), *map(named, commands))
        # A developer tool's window titles name it too: they are what the driver may show it by.
        developer = {pid for pid in quiet if named(pid) & WINDOWS_HOSTS}
        hosts = names(WINDOWS_HOSTS, *map(named, developer), _titles(w for w in others if w.pid in developer)) - running
        return Apps(
            commands=running,
            launchers=names(WINDOWS_LAUNCHER_NAMES, _titles(w for w in others if w.pid in launchers),
                            *map(named, launchers)),
            hosts=hosts,
            others=names(menu[False], _titles(w for w in others if w.pid not in launchers),
                         *map(named, quiet)) - hosts,
            open=bool(sessions or [window for window in run_now if window.pid not in ours]),
            run_keys=WINDOWS_RUN_KEYS | {WINDOWS_LAUNCHER_KEYS[name] for name in WINDOWS_LAUNCHER_KEYS.keys()
                                 & {stem(processes[pid].program) for pid in launchers}},
            switch_keys=WINDOWS_SWITCH_KEYS,
            **self._front(in_front, processes, launchers, developer, runs),
        )

    @staticmethod
    def _front(window: Window | None, processes: dict[int, Process], launchers: set[int],
               developer: set[int], runs: Callable[[Window], bool]) -> dict:
        """Not known when no window has the focus, or openSkydive's own bar has: keys then go to another app."""
        if window is None or not window.kind or window.pid not in processes:
            return {"front_known": False}
        program = processes[window.pid].program
        if stem(program) == OWN_PROGRAM:
            return {"front_known": False}
        kind = (Kind.COMMANDS if runs(window) else Kind.LAUNCHER if window.pid in launchers
                else Kind.HOST if window.pid in developer else None)
        return {"front": kind, "front_name": window.title if window.kind == WINDOWS_DIALOG and window.title
                else re.sub(r"\.exe$", "", program, flags=re.I)}

    def _sessions(self, processes: dict[int, Process], kinds: dict[int, int | None], shown: set[int],
                  launchers: set[int]) -> set[int]:
        """The processes of the apps that host a pseudo console."""
        found: set[int] = set()
        for process in processes.values():
            name = stem(process.program)
            if name in WINDOWS_CONSOLE_HOSTS:
                line = self._system.command_line(process.pid)
                # Unread: only a program that is not a console one starts a host for others.
                pane = ("--headless" in line or "--signal" in line) if line is not None \
                    else kinds.get(process.parent) != CONSOLE_PROGRAM
            else:
                pane = name == "winpty-agent"  # does the same for older editors, over a hidden console
            if not pane:
                continue
            above = list(_above(process, processes, launchers))
            # With no window shown (an app closed to the tray), any of them may be the app.
            found |= {next(pid for pid in above if pid in shown)} if shown.intersection(above) else set(above)
        return found

    def _our_driver(self, process: Process, path: str, processes: dict[int, Process], launchers: set[int]) -> bool:
        """Whether this is surely the driver this openSkydive runs; told anew at each read, as numbers are reused."""
        born = self._system.started(process.pid)
        for pid in _above(process, processes, launchers):
            # Windows keeps the number of a parent that is gone, and may give it to a later program.
            above = self._system.started(pid)
            if born is None or above is None or above > born:
                return False
            if pid == self._own_pid:
                break
            born = above
        else:
            return False
        try:
            self._driver_path = self._driver_path or self._driver()
        except Exception:  # noqa: BLE001 - not known: the window counts
            if not self._driver_unknown:  # said once: this is read at every step
                log.warning("Could not tell where openSkydive's driver is; its window counts as a terminal",
                            exc_info=True)
            self._driver_unknown = True
            return False
        return bool(path and self._driver_path) and _one_file(path) == _one_file(self._driver_path)

    def _starts_commands(self, program: str, command_paths: set[str]) -> bool | None:
        """None when that cannot be told."""
        folded = program.casefold()
        if stem(program) in WINDOWS_ALWAYS or folded in command_paths or folded.endswith((".bat", ".cmd")):
            return True
        if not program or program.startswith("\\\\"):  # on another computer: looking at it may take seconds
            return None
        kind = self._file(subsystem, program)
        if kind is None and folded.endswith(".exe"):
            return None
        return kind == CONSOLE_PROGRAM or kind is not None and self._known(program, program)

    def _known(self, program: str, path: str) -> bool:
        """Whether a program is one named in runs_commands_fixed.py."""
        return bool(names([stem(program)], self._file(self._system.about, path) or ()) & WINDOWS_ALWAYS)

    def _start_menu(self) -> list[tuple[str, str]]:
        if self._scanned is None or self._clock() - self._scanned > RESCAN:
            links = [os.path.join(folder, file) for root in self._folders if os.path.isabs(root)
                     for folder, _, files in os.walk(root) for file in files if file.casefold().endswith(".lnk")]
            read = ((Path(link).stem, self._file(_target, link)) for link in links)
            # One that cannot be read is left out, so its name is asked about.
            self._shortcuts = [(name, program) for name, program in read if isinstance(program, str)]
            self._scanned = self._clock()
        return self._shortcuts

    def _file(self, read: Callable, path: str):
        """What ``read`` says of a file, read again only when the file changed."""
        if not path:
            return None
        try:
            changed = os.stat(path).st_mtime
        except OSError:
            changed = 0.0
        known = self._files.get((read, path))
        if known is None or known[0] != changed:
            known = self._files[read, path] = (changed, read(path))
        return known[1]


def _one_file(path: str) -> str:
    return os.path.normcase(os.path.realpath(path)).casefold()


def _target(link: str) -> str | None:
    try:
        return shortcut(Path(link).read_bytes())
    except (OSError, ValueError, struct.error):
        return None


def _above(process: Process, processes: dict[int, Process], launchers: set[int]) -> Iterator[int]:
    """The processes above one, nearest first, up to Explorer: it starts most apps, and hosts none of them."""
    seen, pid = {process.pid}, process.parent
    while pid in processes and pid not in seen and pid not in launchers:
        yield pid
        seen.add(pid)
        pid = processes[pid].parent


def _titles(windows: Iterable[Window]) -> set[str]:
    """Titles, and the app's name most end with (``Untitled - Notepad``): Store apps show it only there."""
    return {name for window in windows for name in (window.title, re.split(r"\s[-–—|]\s", window.title)[-1])}


class System:
    """The calls to Windows. Those about one process or window say "" or None when it is gone or closed to us; those
    that list them raise."""

    def __init__(self) -> None:
        from ctypes import wintypes as w

        loader = getattr(ctypes, "WinDLL", None)
        if loader is None:
            raise OSError("This is not Windows")
        self._user, self._kernel, self._nt, self._version = (
            loader(name, use_last_error=True) for name in ("user32", "kernel32", "ntdll", "version"))

        class Entry(ctypes.Structure):  # PROCESSENTRY32W
            _fields_ = [("size", w.DWORD), ("usage", w.DWORD), ("pid", w.DWORD), ("heap", ctypes.c_size_t),
                        ("module", w.DWORD), ("threads", w.DWORD), ("parent", w.DWORD), ("priority", w.LONG),
                        ("flags", w.DWORD), ("program", w.WCHAR * 260)]

        self._Entry = Entry
        self._Each = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
        size, buffer, moment = ctypes.POINTER(w.DWORD), ctypes.c_void_p, ctypes.POINTER(w.FILETIME)
        for library, call, result, *arguments in (
            (self._user, "EnumWindows", w.BOOL, self._Each, w.LPARAM),
            (self._user, "GetForegroundWindow", w.HWND),
            (self._user, "IsWindowVisible", w.BOOL, w.HWND),
            (self._user, "GetClassNameW", ctypes.c_int, w.HWND, w.LPWSTR, ctypes.c_int),
            (self._user, "GetWindowTextW", ctypes.c_int, w.HWND, w.LPWSTR, ctypes.c_int),
            (self._user, "GetWindowThreadProcessId", w.DWORD, w.HWND, size),
            (self._kernel, "CreateToolhelp32Snapshot", w.HANDLE, w.DWORD, w.DWORD),
            (self._kernel, "Process32FirstW", w.BOOL, w.HANDLE, ctypes.POINTER(Entry)),
            (self._kernel, "Process32NextW", w.BOOL, w.HANDLE, ctypes.POINTER(Entry)),
            (self._kernel, "ProcessIdToSessionId", w.BOOL, w.DWORD, size),
            (self._kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD),
            (self._kernel, "CloseHandle", w.BOOL, w.HANDLE),
            (self._kernel, "GetProcessTimes", w.BOOL, w.HANDLE, moment, moment, moment, moment),
            (self._kernel, "QueryFullProcessImageNameW", w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, size),
            (self._kernel, "GetApplicationUserModelId", w.LONG, w.HANDLE, size, w.LPWSTR),
            (self._nt, "NtQueryInformationProcess", w.LONG, w.HANDLE, ctypes.c_int, buffer, w.ULONG, size),
            (self._version, "GetFileVersionInfoSizeW", w.DWORD, w.LPCWSTR, size),
            (self._version, "GetFileVersionInfoW", w.BOOL, w.LPCWSTR, w.DWORD, w.DWORD, buffer),
            (self._version, "VerQueryValueW", w.BOOL, buffer, w.LPCWSTR, ctypes.POINTER(buffer),
             ctypes.POINTER(w.UINT)),
        ):
            function = getattr(library, call)
            function.restype, function.argtypes = result, arguments

    def processes(self) -> list[Process]:
        """Those of this sign-in; services have no window here."""
        k = self._kernel
        listed = k.CreateToolhelp32Snapshot(2, 0)  # TH32CS_SNAPPROCESS
        if listed in (None, ctypes.c_void_p(-1).value):
            raise ctypes.WinError(ctypes.get_last_error())
        found, ours = [], self._session(os.getpid())
        try:
            entry = self._Entry(size=ctypes.sizeof(self._Entry))
            more = k.Process32FirstW(listed, ctypes.byref(entry))
            while more:
                if self._session(entry.pid) in (ours, None):
                    found.append(Process(entry.pid, entry.parent, entry.program))
                more = k.Process32NextW(listed, ctypes.byref(entry))
            if ctypes.get_last_error() != 18:  # ERROR_NO_MORE_FILES: the list's end; else it is cut short
                raise ctypes.WinError(ctypes.get_last_error())
        finally:
            k.CloseHandle(listed)
        return found

    def _session(self, pid: int) -> int | None:
        session = ctypes.c_ulong(0)
        return session.value if self._kernel.ProcessIdToSessionId(pid, ctypes.byref(session)) else None

    def windows(self) -> list[Window]:
        """The visible top-level windows, minimized ones too."""
        handles: list[int] = []

        def each(handle, _):
            handles.append(handle)
            return True

        if not self._user.EnumWindows(self._Each(each), 0):
            raise ctypes.WinError(ctypes.get_last_error())
        return [self._window(handle) for handle in handles if self._user.IsWindowVisible(handle)]

    def front(self) -> Window | None:
        handle = self._user.GetForegroundWindow()
        return self._window(handle) if handle else None

    def _window(self, handle: int) -> Window:
        pid, kind, title = ctypes.c_ulong(0), ctypes.create_unicode_buffer(257), ctypes.create_unicode_buffer(1024)
        self._user.GetWindowThreadProcessId(handle, ctypes.byref(pid))
        self._user.GetClassNameW(handle, kind, len(kind))
        # For another program's window this reads what the system keeps and sends no message, so it cannot hang.
        self._user.GetWindowTextW(handle, title, len(title))
        return Window(handle, pid.value, kind.value, title.value)

    def _ask(self, pid: int, question: Callable[[int], object]):
        process = self._kernel.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not process:
            return None
        try:
            return question(process)
        finally:
            self._kernel.CloseHandle(process)

    def path(self, pid: int) -> str:
        def read(process: int) -> str:
            size, text = ctypes.c_ulong(1024), ctypes.create_unicode_buffer(1024)
            return text.value if self._kernel.QueryFullProcessImageNameW(process, 0, text, ctypes.byref(size)) else ""

        return self._ask(pid, read) or ""

    def started(self, pid: int) -> int | None:
        """When it started, in Windows' own count."""
        def read(process: int) -> int | None:
            from ctypes import wintypes

            made, ended, kernel, user = (wintypes.FILETIME() for _ in range(4))
            read_ok = self._kernel.GetProcessTimes(process, ctypes.byref(made), ctypes.byref(ended),
                                                   ctypes.byref(kernel), ctypes.byref(user))
            return (made.dwHighDateTime << 32 | made.dwLowDateTime) or None if read_ok else None

        return self._ask(pid, read)

    def app_id(self, pid: int) -> str:
        """A Store app's id, which the driver may name it by."""
        def read(process: int) -> str:
            size, text = ctypes.c_ulong(256), ctypes.create_unicode_buffer(256)
            return "" if self._kernel.GetApplicationUserModelId(process, ctypes.byref(size), text) else text.value

        return self._ask(pid, read) or ""

    def command_line(self, pid: int) -> str | None:
        def read(process: int) -> str | None:
            # ProcessCommandLineInformation gives a UNICODE_STRING (a length in bytes, a pointer) and then its text.
            data = ctypes.create_string_buffer(8192)
            if self._nt.NtQueryInformationProcess(process, 60, data, len(data), None) < 0:
                return None
            length = ctypes.c_ushort.from_buffer(data).value
            text = ctypes.c_void_p.from_buffer(data, ctypes.sizeof(ctypes.c_void_p)).value
            return ctypes.wstring_at(text, length // 2) if text and length else None

        return self._ask(pid, read)

    def about(self, path: str) -> tuple[str, ...]:
        """The names a program's file gives it, in each language in it."""
        v = self._version
        size = v.GetFileVersionInfoSizeW(path, None)
        data = ctypes.create_string_buffer(size or 1)
        if not size or not v.GetFileVersionInfoW(path, 0, size, data):
            return ()

        def value(key: str) -> tuple[int | None, int]:
            at, length = ctypes.c_void_p(), ctypes.c_uint(0)
            found = v.VerQueryValueW(data, key, ctypes.byref(at), ctypes.byref(length))
            return (at.value, length.value) if found else (None, 0)

        at, length = value("\\VarFileInfo\\Translation")
        languages = struct.iter_unpack("<HH", ctypes.string_at(at, length // 4 * 4)) if at else ()
        found = []
        for language, page in languages:
            for key in ("FileDescription", "ProductName"):
                at, length = value(f"\\StringFileInfo\\{language:04x}{page:04x}\\{key}")
                if at and length:
                    found.append(ctypes.wstring_at(at, length).split("\0", 1)[0])
        return tuple(found)
