"""Which of a Linux desktop's apps run their input as commands (runs_commands.py).

An app counts when it gave a command-line session its terminal device and that session runs now (a terminal, the
terminal pane of an editor); when its desktop entry is a ``TerminalEmulator``, open or not, because naming it may open
it; or when its entry is opened in a terminal (``Terminal=true``: vim, htop) or by naming one in its ``Exec``.

Read from /proc and the desktop entries, which every program can read: no permission is needed, no program is started
and nothing is written. Where two readings are possible the one that asks more is taken: an entry that a second one
replaces still counts, and an app found by any of its names or by its folder is that app.

Not seen: which Flatpak app a session on the host belongs to when Flatpak's helper started it (its terminals still
count by category), and the app in front on Wayland.
"""

import os
import re
import shlex
import shutil
import stat
from dataclasses import dataclass, field
from typing import Callable, Iterable, Mapping

from .foreground import front_reader
from .runs_commands import Apps, Kind, names, plain
from .runs_commands_fixed import LINUX_ALIASES, LINUX_LAUNCHERS, LINUX_RUN_KEYS, LINUX_SERVERS, LINUX_SWITCH_KEYS

OWN_PROGRAM = "openskydive"

_WRAPPERS = frozenset({"env", "pkexec", "sudo", "nice", "setsid", "nohup", "dbus-run-session", "gapplication"})
_INTERPRETER = re.compile(r"(python|perl|ruby|lua|electron|node|gjs|java)[\d.]*(-console)?|(ba|da|z|fi|k)?sh")
_HELPER = re.compile(r"(-server|-gui|-agent|-bin|\.bin|\.sh|\.py|\.js)$")  # gnome-terminal-server, soffice.bin
# Folders many apps share: a program in one says nothing about whose it is.
_SHARED = frozenset({"/", "/usr", "/usr/local", "/usr/lib", "/usr/lib64", "/usr/libexec", "/usr/share", "/usr/games",
                     "/opt", "/snap", "/app", "/var/lib/flatpak/exports"})
_PTS = range(136, 144)  # the major numbers of pseudo-terminals
_KERNEL_THREAD = 0x00200000
_NAME = re.compile(r"(?:Name|X-GNOME-FullName)(?:\[[^]]+\])?")  # the driver shows the full name where there is one


@dataclass(frozen=True)
class Process:
    pid: int
    comm: str
    parent: int
    session: int
    on_pts: bool
    started: str


@dataclass(frozen=True)
class Entry:
    title: str
    id: str
    names: frozenset[str] = field(repr=False)
    keys: frozenset[str]  # what its process may be called: its program, its id, its window class
    words: frozenset[str]  # every program its command line may name
    folder: str | None  # the folder that holds this app alone
    emulator: bool
    in_terminal: bool
    developer: bool = False


def _stat(text: str) -> Process | None:
    """A process from /proc/<pid>/stat; None for a kernel thread or one that has ended. Its name, in brackets, may
    hold spaces and brackets itself, so the fields are counted from the last one."""
    head, _, tail = text.rpartition(")")
    pid, _, comm = head.partition(" (")
    fields = tail.split()
    if len(fields) < 20 or fields[0] in "ZX" or int(fields[6]) & _KERNEL_THREAD:
        return None
    major = int(fields[4]) >> 8 & 0xFFF
    return Process(int(pid), comm, int(fields[1]), int(fields[3]), major in _PTS, fields[19])


def _base(path: str) -> str:
    return path.rstrip("/").rsplit("/", 1)[-1]


def _program(command: str) -> str:
    """The program an ``Exec`` line starts, past ``env``, ``flatpak run``, ``snap run`` and an interpreter."""
    try:
        words = shlex.split(command)
    except ValueError:
        words = command.split()
    first = ""
    while words:
        word = words.pop(0)
        name = _base(word)
        if name in ("flatpak", "snap") and "run" in words:
            inside = [w.removeprefix("--command=") for w in words if w.startswith("--command=")]
            words = inside or [w for w in words[words.index("run") + 1:] if not w.startswith("-")]
        elif word.startswith(("-", "%")) or name in _WRAPPERS or re.match(r"\w+=", word):
            continue
        elif _INTERPRETER.fullmatch(name) and not first:
            first = word
            if words and re.fullmatch(r"-\w*c", words[0]):  # a shell's own line: ``Entry.words`` looks into it
                return ""
        else:
            return word
    return first


def _folder(program: str) -> str | None:
    """The folder that is this app's own: /opt/idea for /opt/idea/bin/idea.sh. Its helpers lie in it too."""
    found = shutil.which(program) if program else None
    if found is None:
        return None
    folder = os.path.dirname(os.path.realpath(found))
    if _base(folder) in ("bin", "sbin"):
        folder = os.path.dirname(folder)
    home = os.path.expanduser("~")
    return None if folder in _SHARED or folder in (home, os.path.join(home, ".local")) else folder


def entry(path: str, id_: str) -> Entry:
    """A desktop entry, with its names in every language."""
    values: dict[str, str] = {}
    group = ""
    with open(path, encoding="utf-8", errors="replace") as lines:
        for line in lines:
            line = line.strip()
            if line.startswith("["):
                group = line
            elif group == "[Desktop Entry]" and not line.startswith("#"):
                key, _, value = line.partition("=")
                values.setdefault(key.strip(), value.strip())
    command = values.get("Exec", "")
    program = _program(command)
    called = [id_, _base(program), values.get("StartupWMClass", "")]
    shown = [value for key, value in values.items() if _NAME.fullmatch(key)]
    return Entry(
        title=values.get("Name") or id_, id=id_.removesuffix(".desktop"),
        names=names(called, shown, [path, os.path.realpath(path)]), keys=names(called),
        words=names(map(_base, re.split(r"[\s\"'`;|&()]+", command))), folder=_folder(program),
        emulator="TerminalEmulator" in values.get("Categories", "").split(";"),
        in_terminal=values.get("Terminal", "").casefold() in ("true", "1"),
        developer=bool({"IDE", "Development"} & set(values.get("Categories", "").split(";"))))


def data_dirs(env: Mapping[str, str] = os.environ) -> list[str]:
    """Where desktop entries are. The usual places are always read: a session may start without all of them set."""
    home = env.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    listed = [folder for folder in env.get("XDG_DATA_DIRS", "").split(":") if folder]
    return list(dict.fromkeys([home, *listed, "/usr/local/share", "/usr/share", f"{home}/flatpak/exports/share",
                               "/var/lib/flatpak/exports/share", "/var/lib/snapd/desktop"]))


class LinuxApps:
    def __init__(self, proc: str = "/proc", data: Iterable[str] | None = None,
                 front: Callable[[], int | None] | None = None) -> None:
        self._proc = proc
        self._data = list(data_dirs() if data is None else data)
        self._front = front or front_reader("linux") or (lambda: None)
        self._entries: dict[str, tuple[tuple[int, int], Entry]] = {}  # by path, with its file's time and size
        self._called: dict[tuple[int, str, str], frozenset[str]] = {}  # the names of processes already seen

    def __call__(self) -> Apps:
        processes = self._processes()
        entries = self._installed()
        front = self._front()
        owners, unread = self._owners(processes)
        called = self._names_of_all(processes)

        terminals = frozenset().union(LINUX_ALIASES, *(one.keys for one in entries if one.emulator))
        terminals = frozenset(name for name in terminals if not _INTERPRETER.fullmatch(name))
        running = [one for pid in owners for one in self._entries_of(processes, pid, entries)]
        commanding = {id(one) for one in running}
        commanding |= {id(one) for one in entries if one.emulator or one.in_terminal or one.words & terminals}
        commands = frozenset().union(terminals, *(self._names(processes[pid]) for pid in owners),
                                     *(one.names for one in entries if id(one) in commanding))
        hosts = frozenset().union(*(one.names for one in entries if one.developer)) - commands
        launching = (one.names for one in entries if one.keys & LINUX_LAUNCHERS)
        launchers = frozenset().union(LINUX_LAUNCHERS, *launching) - commands
        others = frozenset().union(
            *(one.names for one in entries),
            # What runs inside a terminal (a shell, ssh) is no ordinary app, whatever it is called.
            *(called[pid] for pid, one in processes.items() if not one.on_pts and not called[pid] & LINUX_SERVERS))
        kind, title = self._in_front(front, processes, owners, entries, commanding, launchers)
        return Apps(
            commands=commands,
            launchers=launchers,
            hosts=hosts - launchers,
            others=others - commands - launchers - hosts,
            open=bool(owners) or unread or any(one & terminals for one in called.values()),
            front=kind,
            front_known=title is not None,
            front_name=title or "",
            run_keys=LINUX_RUN_KEYS,
            switch_keys=LINUX_SWITCH_KEYS,
        )

    # --- processes

    def _processes(self) -> dict[int, Process]:
        found = {}
        for pid in filter(str.isdecimal, os.listdir(self._proc)):
            try:
                one = _stat(self._read(pid, "stat"))
            except OSError:  # it ended meanwhile
                continue
            if one is not None:
                found[one.pid] = one
        if not found:
            raise OSError(f"no process could be read in {self._proc}")
        return found

    def _read(self, pid: int | str, name: str) -> str:
        with open(f"{self._proc}/{pid}/{name}", "rb") as file:
            return os.fsdecode(file.read())

    def _owners(self, processes: dict[int, Process]) -> tuple[set[int], bool]:
        """The processes that gave a session its terminal, and whether one could not be told.

        A terminal opens a device and starts a shell on it in a new session, so the nearest ancestor in another
        session is what runs it. That is the nearest one on another device or none, but also holds in a container,
        whose devices have the same numbers as the host's."""
        owners, unread = set(), False
        for one in processes.values():
            if not one.on_pts:
                continue
            seen, parent = {one.pid}, one.parent
            while (above := processes.get(parent)) and above.session == one.session and parent not in seen:
                seen.add(parent)
                parent = above.parent
            if above is None:
                unread = unread or parent != 0  # hidden from this user, or it ended meanwhile
            elif above.session != one.session and not self._names(above) & LINUX_SERVERS:
                owners.add(above.pid)
        return owners, unread

    def _program_of(self, one: Process) -> tuple[str, list[str]]:
        """Its program's path (empty for another user's process) and its command line."""
        try:
            path = os.readlink(f"{self._proc}/{one.pid}/exe").removesuffix(" (deleted)")
        except OSError:
            path = ""
        try:
            words = self._read(one.pid, "cmdline").rstrip("\0").split("\0")
        except OSError:
            words = []
        if len(words) == 1 and words[0] != path:  # Chromium's helpers and servers write one line there
            words = words[0].split(" ")
        return path, words

    def _names(self, one: Process) -> frozenset[str]:
        """What a process is called: its program, and for one an interpreter runs, its script. An interpreter's own
        name is left out, since every app it runs would share it."""
        path, words = self._program_of(one)
        found = [_base(path), _base(words[0]).rstrip(":") if words else ""]
        if any(_INTERPRETER.fullmatch(name) for name in found):
            found += [_base(word) for word in words[1:] if not word.startswith("-") and " " not in word][:1]
        if not any(name.startswith(one.comm) for name in found):  # the kernel cuts it at 15 characters
            found.append(one.comm.partition(":")[0])  # "tmux: server"
        found += [_HELPER.sub("", name) for name in found]
        return frozenset(name for name in names(found) if not _INTERPRETER.fullmatch(name))

    def _names_of_all(self, processes: dict[int, Process]) -> dict[int, frozenset[str]]:
        known = {}
        for one in processes.values():
            key = (one.pid, one.started, one.comm)  # the last changes when it starts another program
            known[key] = self._called.get(key) or self._names(one)
        self._called = known
        return {key[0]: called for key, called in known.items()}

    # --- desktop entries

    def _installed(self) -> list[Entry]:
        found = {}
        for data in self._data:
            top = os.path.join(data, "applications")
            for folder, _, files in os.walk(top):
                for name in files:
                    if not name.endswith(".desktop"):
                        continue
                    path = os.path.join(folder, name)
                    try:
                        info = os.stat(path)
                        changed = (info.st_mtime_ns, info.st_size)
                        known = self._entries.get(path)
                        if known is None or known[0] != changed:
                            if not stat.S_ISREG(info.st_mode):
                                continue
                            known = changed, entry(path, os.path.relpath(path, top).replace(os.sep, "-"))
                    except OSError:  # a link to an app that was removed
                        continue
                    found[path] = known
        self._entries = found
        return [one for _, one in found.values()]

    def _entries_of(self, processes: dict[int, Process], pid: int, entries: list[Entry]) -> list[Entry]:
        """The entries a process belongs to: its own; else those its scope names, which the desktop makes for each app
        it starts; else those of the process that started it (an editor's helper)."""
        seen: set[int] = set()
        while (one := processes.get(pid)) and pid not in seen:
            seen.add(pid)
            called, path = self._names(one), self._program_of(one)[0]
            if called & LINUX_SERVERS or seen != {pid} and called & LINUX_LAUNCHERS:
                break
            if found := [e for e in entries if called & e.keys or e.folder and path.startswith(e.folder + "/")]:
                return found
            if found := self._by_scope(pid, entries):
                return found
            pid = one.parent
        return []

    def _by_scope(self, pid: int, entries: list[Entry]) -> list[Entry]:
        """app-gnome-code\\x2doss-123.scope, app-flatpak-org.x.Y-123.scope, snap.code.code-<id>.scope"""
        try:
            unit = _base(self._read(pid, "cgroup").strip())
        except OSError:
            return []
        unit = re.sub(r"\\x([0-9a-f]{2})", lambda match: chr(int(match[1], 16)), unit)
        if unit.startswith("snap."):
            called = {e.id: re.escape("snap." + e.id.replace("_", ".")) for e in entries}
            return [e for e in entries if re.match(called[e.id] + r"[-.][\da-f-]+\.", unit)]
        end = r"(-\d+)?(@.*)?\.(scope|service)$"
        return [e for e in entries if unit.startswith("app-") and re.search(f"-{re.escape(e.id)}{end}", unit)]

    def _in_front(self, pid: int | None, processes: dict[int, Process], owners: set[int], entries: list[Entry],
                  commanding: set[int], launchers: frozenset[str]) -> tuple[Kind | None, str | None]:
        """What the app in front is and its name; no name when it cannot be told. openSkydive's own bar tells nothing:
        keys then go to another app. Nor does a process no entry names: an app in a sandbox gives its window the
        process id it has inside, which here is some other process."""
        one = processes.get(pid) if pid else None
        if one is None:
            return None, None
        called = self._names(one)
        if OWN_PROGRAM in called:
            return None, None
        own = self._entries_of(processes, one.pid, entries)
        title = min((e.title for e in own), key=len, default=min(called, key=len, default=one.comm))
        if one.pid in owners or any(id(e) in commanding for e in own):
            return Kind.COMMANDS, title
        if called & launchers:
            return Kind.LAUNCHER, title
        if any(e.developer for e in own):
            return Kind.HOST, title
        return None, title if own else None
