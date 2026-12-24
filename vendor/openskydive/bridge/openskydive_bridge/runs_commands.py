"""Asking before input runs as a command: which apps do that, and what a step would run there.

In most apps typed text is text. In a terminal it is a command that reaches every file, past the checks on the
model's own code (code_check.py). So input to such an app is asked about each time, with the command itself in the
question, also with "ask me first" off. It only adds questions: nothing here lets a step through.

An app counts by what it is, never by the words typed into it:

- it has a command-line session under it now (on macOS and Linux a process on a terminal device the app gave it;
  on Windows a console window, a console program or a console host);
- or it tells the system it is for that (macOS: the Shell role for executables; Linux: ``TerminalEmulator``);
- or it is one of the system's own that does it without either, by its fixed id (macOS: Script Editor, Automator;
  Windows: PowerShell ISE and the Run dialog). Those ids are in runs_commands_fixed.py, each with the reason.

Launchers that take a command line beside their search (Linux: Alt+F2, KRunner, rofi; the Windows search) are
asked about for typing only. Developer tools (an editor with a terminal pane, none open yet) are asked about when one
step opens something there and types: the apps are read before a step, so a pane it opens itself is not seen.

``Apps`` is what a platform's reader says (runs_commands_mac.py, _linux.py, _windows.py), read just before each step
that sends input. ``CommandInput`` joins it with where the step's input goes (code_apps.py). Where either cannot be
told while a command app is open, the step is asked about.
"""

import ast
import json
import logging
import re
import sys
import unicodedata
from dataclasses import dataclass, field, replace
from enum import Enum
from typing import Callable, Iterable

from .code_apps import FRONT, HARMLESS, POINTS, TYPES, UNKNOWN, UNNAMED, App, CodeApps, Reading, Site

log = logging.getLogger(__name__)


class Kind(Enum):
    COMMANDS = "runs what is typed or clicked in it as commands"
    LAUNCHER = "may run a line typed into it"
    HOST = "may open a command line in itself"  # a developer tool: its terminal pane, a command palette


_MODIFIERS = {"cmd": "super", "command": "super", "win": "super", "windows": "super", "meta": "super",
              "control": "ctrl", "option": "alt", "opt": "alt"}


def chord(key: str) -> frozenset[str]:
    """A shortcut's keys, whatever their order and names: ``Win+R`` is ``super+r``."""
    parts = [part.strip().casefold() for part in key.split("+")]
    return frozenset(_MODIFIERS.get(part, part) for part in parts)


def plain(name: str) -> str:
    """An app's name as it is compared: case and spaces around it ignored, and the ending of its file."""
    text = unicodedata.normalize("NFC", name).strip().casefold().rstrip("/")
    for ending in (".app", ".exe", ".desktop"):
        text = text.removesuffix(ending)
    return text


@dataclass(frozen=True)
class Apps:
    """What the computer's apps do with input, now. Every name an app may be bound by is ``plain``: the names it
    shows, its file's name, its id, its path."""

    commands: frozenset[str] = frozenset()  # apps that run their input as commands, open or not
    launchers: frozenset[str] = frozenset()
    hosts: frozenset[str] = frozenset()  # developer tools with no command line open now
    others: frozenset[str] = frozenset()  # names of apps known to be none of these
    open: bool = False  # an app in ``commands`` is open
    front: Kind | None = None  # what the app in front is
    front_known: bool = True  # False: it could not be told
    front_name: str = ""
    # The system's own shortcuts that open a place to type a command: what the same step types after one goes there,
    # wherever its code sends it. Each is ``chord(...)``.
    run_keys: frozenset[frozenset[str]] = frozenset()
    switch_keys: frozenset[frozenset[str]] = frozenset()  # the system's shortcuts that put another app in front


# What a reader that failed stands for: any app may be one. (A name in none of the sets is always asked about.)
UNREAD = Apps(open=True, front_known=False)

Reader = Callable[[], Apps]
"""Reads ``Apps``. Runs off the event loop, before every step that sends input: it must be quick (tens of ms)."""

_ENTER = frozenset({"enter", "return"})
NOT_SHOWN = "text that cannot be shown before it runs"
# Shortcuts that paste: the question says that it does not show the clipboard's text (which is not read for it).
_PASTES = frozenset({frozenset({"super", "v"}), frozenset({"ctrl", "v"}), frozenset({"ctrl", "shift", "v"}),
                     frozenset({"shift", "insert"})})
# The driver's line above a window it read: the app's name as a JSON text, then the driver's own id for the open app,
# which code may bind it by ("instance:…", "application:…"). A title is a JSON text too, so it cannot start a line.
_WINDOW = re.compile(r'''^Window \d+(?:: "(?:[^"\\]|\\.)*")?, App: ("(?:[^"\\]|\\.)*")(?: \(window scope\))?; '''
                     r'''computer\.app\((['"])((?:instance|application):[^'"\s]+)\2\)\.read\(window=\d+\)\.$''', re.M)
# Shortcuts that work on the text where it is. Any other may open something: a pane, a palette, a dialog.
_EDITING = frozenset(chord(f"{one}+{key}") for one in ("cmd", "ctrl") for key in "acsvxz")
SOME_APP = "an app that may run it as a command"
# Roles of an element that a click only puts the focus or the cursor in; any other (a button, a menu item) may act.
_CLICK_IS_FOCUS = ("text area", "text field", "edit", "text entry", "text", "static text", "document", "scroll area",
                   "scroll pane", "group", "pane", "window", "terminal", "tab", "tab item", "radio button")


@dataclass
class Found:
    """What a step would run, for the question about it."""

    question: str | None  # the question's words in place of the step's title; None: the title, with ``note``
    note: str
    sites: list[Site] = field(default_factory=list)
    more: bool = False  # the step sends other input too, which ``question`` does not tell of


class CommandInput:
    """One run's view: which steps send input to an app that runs it as a command."""

    def __init__(self, read: Reader, scrub: Callable[[str], str], words_of: Callable[[int], list[str]]) -> None:
        self._read = read
        self._scrub = scrub
        self._words_of = words_of  # the labels an element number had
        self._apps = CodeApps()
        self._ids: dict[str, str | None] = {}  # the driver's id of an open app: its name, None when two were given
        self._open: set[str] = set()  # names of apps the driver showed a window of while no command app was open
        self._keys_app: str | None = None
        self._front_told = True
        self._pointed: frozenset = frozenset()  # the apps of the last click through ``computer``: keys may go there
        # The command the user just agreed to have typed, so the Enter that runs it is not asked about again.
        self._typed: tuple[_Place, object] | None = None

    def reading(self, code: str, name_of: Callable[[int], str | None]) -> Reading:
        return self._apps.read(code, name_of)

    def left_before(self, names: Iterable[str]) -> None:
        """Names an earlier run left in the worker that may send input: to which app is not known here."""
        self._apps.left_before(names)

    def saw(self, text: str) -> None:
        """Note the names of the apps whose ids this result shows. An id shown with two names stands for neither: a
        text on the screen that looks like the driver's line cannot give a terminal's id another app's name."""
        for name, _, selector in _WINDOW.findall(text):
            try:
                name = json.loads(name)
            except ValueError:
                name = None
            self._ids[selector] = name if self._ids.get(selector, name) == name else None
            if name:
                self._open.add(plain(name))

    def apps(self) -> Apps:
        """The computer's apps now; ``UNREAD`` when they cannot be read. Blocks."""
        try:
            return self._read()
        except Exception:  # noqa: BLE001 - whatever failed, the answer is to ask
            log.warning("Could not read which apps run commands; every input is asked about", exc_info=True)
            return UNREAD

    @staticmethod
    def sends(reading: Reading) -> bool:
        return any(site.method not in HARMLESS for site in reading.sites)

    def found(self, reading: Reading, apps: Apps, moment: object, keys_app: str | None = None) -> Found | None:
        """What this step would run as a command, or None. ``moment`` changes when the run is held or steered.
        ``keys_app``: the app the Authorizer will put in front before keys sent through ``computer``."""
        self._keys_app, self._front_told = keys_app, apps.front_known
        if apps.open:
            self._open.clear()  # one of these may be that app, under a name the system does not list
        opens = [site for site in reading.sites if _opens_a_command_line(site, apps)]
        sites = [site for site in reading.sites if self._runs(site, reading, apps)
                 or opens and site.method in TYPES and site not in opens]
        if not sites:
            return None
        if self._typed is not None and self._typed[1] == moment and self._only_enter(reading, sites, self._typed[0]):
            return None
        found = self._question(sites, reading, apps)
        found.more = any(site not in sites and site.method not in HARMLESS and not (
            site.method == "click" and self._only_focus(site)) for site in reading.sites)
        return found

    def allowed(self, reading: Reading, found: Found | None, moment: object) -> None:
        """The step runs now, asked about if ``found``."""
        self._apps.allowed(reading)
        if self.sends(reading):
            typed = self._only_typed(reading, found.sites) if found is not None else None
            self._typed = (typed, moment) if typed else None
        if reading.refocuses:  # the Enter would go somewhere else now
            self._typed = None
        pointed = [site.apps for site in reading.sites if site.shared and site.method not in TYPES]
        if pointed:
            self._pointed = frozenset().union(*pointed)

    def ran(self, code: str, whole: bool) -> None:
        self._apps.ran(code, whole)
        if not whole:  # only a part of the text may be there: "rm -rf /tmp/x" cut short is another command
            self._typed = None

    # --- which input

    def _targets(self, site: Site, reading: Reading) -> frozenset:
        """The apps a site may reach, an app bound by the driver's id under its name."""
        return frozenset(App(self._ids.get(app.selector) or app.selector) if isinstance(app, App) else app
                         for app in self._reached(site, reading))

    def _reached(self, site: Site, reading: Reading) -> frozenset:
        """Keys through ``computer`` may reach any app the code has in hand (reading one or giving it the focus may
        bring it forward) or the last click aimed at."""
        if FRONT not in site.apps:
            return site.apps
        apps = frozenset().union(site.apps, self._pointed, reading.named, *(other.apps for other in reading.sites))
        if self._keys_app is None:
            return apps
        # openSkydive's own bar is in front after an answer, which tells nothing; the app it gives way to is known.
        return (apps if self._front_told else apps - {FRONT}) | {App(self._keys_app)}

    def _runs(self, site: Site, reading: Reading, apps: Apps) -> bool:
        if site.method in HARMLESS:
            return False
        kinds = {self._kind(app, apps) for app in self._targets(site, reading)}
        if Kind.COMMANDS in kinds:
            return site.method != "click" or not self._only_focus(site)
        if site.method not in TYPES:
            return False
        if Kind.LAUNCHER in kinds or FRONT in site.apps and any(
                self._switches(other, apps) for other in _before(site, reading)):
            return True
        return Kind.HOST in kinds and any(map(self._may_open, _before(site, reading)))

    def _switches(self, site: Site, apps: Apps) -> bool:
        """Another app may be in front after it: a shortcut for that, a key the code does not show, or a click on a
        place of the screen or on something that may open an app (an icon of the Dock, a file)."""
        if site.method == "press_key":
            return site.text is None or chord(site.text) in apps.switch_keys
        return site.method in POINTS and not (site.method == "click" and self._only_focus(site))

    def _may_open(self, site: Site) -> bool:
        """Something new may have the keys after it, a terminal pane for one."""
        if site.method == "press_key":
            keys = chord(site.text) if site.text is not None else frozenset({"?", "ctrl"})
            shortcut = len(keys - {"shift"}) > 1 or any(re.fullmatch(r"f\d+", key) for key in keys)
            return shortcut and keys not in _EDITING
        return site.method in POINTS and not (site.method == "click" and self._only_focus(site))

    def _kind(self, app: object, apps: Apps) -> Kind | None:
        """An open app under a name the system does not list (Chrome for Testing on Linux) is none that runs commands
        while no such app is open. Any other name in no list may be a closed terminal, which ``computer.app`` opens."""
        if isinstance(app, App) and not apps.open:
            apps = replace(apps, others=apps.others | self._open - apps.commands - apps.launchers - apps.hosts)
        return _kind(app, apps)

    def _only_focus(self, site: Site) -> bool:
        """A plain click on an element whose every label seen says it only takes the focus."""
        if not site.plain:
            return False
        words = self._words_of(site.element) if site.element is not None else []
        return bool(words) and all(_focus_role(label) for label in words)

    @staticmethod
    def _one_app(sites: list[Site]) -> frozenset | None:
        """The one app all these go to, if the code names it."""
        targets = {site.apps for site in sites}
        only = next(iter(targets)) if len(targets) == 1 else frozenset()
        return only if len(only) == 1 and isinstance(next(iter(only)), App) else None

    def _only_typed(self, reading: Reading, sites: list[Site]) -> "_Place | None":
        """The place, when all a step does is type text it shows, with no line break, into it."""
        quiet = all(site.method in ("type_text", "paste") and site.text is not None
                    and "\n" not in site.text and "\r" not in site.text for site in sites)
        app = self._one_app(sites) if quiet and _straight(reading.code) else None
        places = {_Place(app, site.elements, site.window) for site in sites} if app is not None else set()
        place = next(iter(places)) if len(places) == 1 else None
        return place if place and len(place.elements) <= 1 and place.window != UNKNOWN else None

    def _only_enter(self, reading: Reading, sites: list[Site], typed: "_Place") -> bool:
        """Only Enter, where the text is: in the same window, and in its element or in no other."""
        enter = (len(sites) == 1 and sites[0].method == "press_key" and sites[0].text is not None
                 and sites[0].text.strip().casefold() in _ENTER)
        return (enter and _straight(reading.code) and not reading.refocuses and self._one_app(sites) == typed.app
                and sites[0].window == typed.window and sites[0].elements in (frozenset(), typed.elements))

    # --- the question

    def _question(self, sites: list[Site], reading: Reading, apps: Apps) -> Found:
        where = self._where(sites, reading, apps)
        typed = [site for site in sites if site.method in TYPES]
        note = f"(in {where}, which can run commands; what would run is not shown here)"
        if where == SOME_APP:
            note = f"(in {SOME_APP}; what would run is not shown here)"
        if not typed:
            return Found(None, note, sites)
        straight = _straight(reading.code)
        # A click may paste or press Run, a drop leaves its text or path there: neither can be shown.
        more = "" if len(typed) == len(sites) else ", and what a click or a drop runs there, which is not shown here"
        if not straight:
            more += (" (the code decides whether and how often it runs)" if len(typed) == 1 else
                     " (the code decides which of these run, how often and in what order)")
        if len(typed) == 1 and typed[0].method == "press_key" and typed[0].text is not None:
            pasted = " and paste text that is not shown here" if chord(typed[0].text) in _PASTES else ""
            return Found(f"Press {self._fit(typed[0].text)} in {where}{pasted}{more}", note, sites)
        groups: list[tuple[str, list[str | None]]] = []  # what goes to one app in a row, app by app
        for site in typed:
            place = self._where([site], reading, apps)
            if not groups or groups[-1][0] != place:
                groups.append((place, []))
            groups[-1][1].append(_shown(site))
        shown = "; then in ".join(f"{place}: {self._command(parts, straight)}" for place, parts in groups)
        return Found(f"Run in {shown}{more}", note, sites)

    def _command(self, parts: list[str | None], straight: bool) -> str:
        """The texts typed in a row. As one command only where they are sure to be typed so, with nothing between."""
        shown: list[str | None] = []
        for part in parts:
            if straight and part and shown and shown[-1]:
                shown[-1] += part
            elif part or part is None and (shown[-1:] != [None] if straight else None not in shown):
                shown.append(part)
        if not straight and None in shown:  # in no order anyway
            shown = [part for part in shown if part] + [None]
        words = [NOT_SHOWN if part is None else f'"{self._fit(part)}"' for part in shown or [None]]
        return (", then " if straight else ", ").join(words)

    def _where(self, sites: list[Site], reading: Reading, apps: Apps) -> str:
        named = [app for site in sites for app in self._targets(site, reading)]
        for app in sorted((a for a in named if isinstance(a, App)), key=lambda a: a.selector):
            if self._kind(app, apps) is not None and plain(app.selector) in apps.commands | apps.launchers | apps.hosts:
                return self._fit(app.selector)
        if FRONT in named and apps.front is not None and apps.front_name:
            return self._fit(apps.front_name)
        return SOME_APP

    def _fit(self, text: str) -> str:
        """The text with keys taken out, nothing invisible in it. Never cut: the person agrees to all of it."""
        return "".join(c if c == " " or c.isprintable() else "⏎" if c in "\r\n" else f"\\u{ord(c):04x}"
                       for c in self._scrub(text.replace("\r\n", "\n")))


def _kind(app: object, apps: Apps) -> Kind | None:
    """What an app does with input; an app that cannot be told counts as one that runs it."""
    if app == FRONT:
        return apps.front if apps.front_known else Kind.COMMANDS if apps.open else None
    if app == UNNAMED:
        return Kind.COMMANDS
    if app == UNKNOWN:
        return Kind.COMMANDS if apps.open else None
    name = plain(app.selector)
    for one in (name, name.replace("\\", "/").rsplit("/", 1)[-1]):  # a path also counts by its file's name
        if one in apps.commands:
            return Kind.COMMANDS
        if one in apps.launchers:
            return Kind.LAUNCHER
        if one in apps.hosts:
            return Kind.HOST
    return None if name in apps.others else Kind.COMMANDS


@dataclass(frozen=True)
class _Place:
    """Where typed text waits for its Enter."""

    app: frozenset
    elements: frozenset
    window: object


def _before(site: Site, reading: Reading) -> list[Site]:
    """The input that may come before this one: by its place in the code, or any where that is not the order."""
    if _straight(reading.code):
        return [other for other in reading.sites if other.place < site.place]
    return [other for other in reading.sites if other is not site]


def _opens_a_command_line(site: Site, apps: Apps) -> bool:
    return site.method == "press_key" and site.text is not None and chord(site.text) in apps.run_keys


def _shown(site: Site) -> str | None:
    """A typed text, or a key as a question shows it."""
    if site.text is None or site.method != "press_key":
        return site.text
    if chord(site.text) in _PASTES:
        return None
    return "\n" if site.text.strip().casefold() in _ENTER else f"[{site.text}]"


def _focus_role(label: str) -> bool:
    text = label.casefold()
    return any(text == role or (text.startswith(role) and not text[len(role)].isalnum()) for role in _CLICK_IS_FOCUS)


def _straight(code: str) -> bool:
    """Whether every line of the code runs once, in order: no loop, branch or function."""
    try:
        tree = ast.parse(code)
    except (SyntaxError, ValueError):
        return False
    repeats = (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
    return (all(isinstance(line, (ast.Expr, ast.Assign, ast.AnnAssign)) for line in tree.body)
            and not any(isinstance(node, repeats) for node in ast.walk(tree)))


def names(*several: Iterable[str]) -> frozenset[str]:
    """Names as ``Apps`` holds them."""
    return frozenset(name for group in several for name in map(plain, group) if name)


def command_apps_reader(platform: str | None = None) -> Reader:
    """This computer's reader."""
    system = platform or sys.platform
    if system == "darwin":
        from .runs_commands_mac import MacApps

        return MacApps()
    if system == "win32":
        from .runs_commands_windows import WindowsApps

        return WindowsApps()
    if system.startswith("linux"):
        from .runs_commands_linux import LinuxApps

        return LinuxApps()
    return lambda: UNREAD
