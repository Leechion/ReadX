"""Which element numbers the model may use: one ledger for every brain (the jiuwen model, the realtime brain, any later
one), kept by the agent, not by the brain.

The driver numbers a window's elements per driver session, starting from 0 at a session's first read, and never anew
within one. A reset of its worker (a pause, a stop, a call cut at its limit) or a new connection starts a new session:
the next read numbers the elements again, and an old number then names a live, different element (the v5 voice test:
after a pause mid-sum every key was two buttons off). The driver itself refuses only a number used before any read in
the new session.

So a call that names an element number runs only if, when the model planned it, it had been given a read of that app
made in the driver session the call runs in. "When it planned it" is the model call before the call (``planned``):
openJiuwen runs a reply's calls in order, one at a time (``parallel_tool_calls`` off), so a reply's calls are all
planned at that call. A reset since then, or no read of that app in this session before it, refuses the call
(``STALE_IDS``). The first result after a reset says so (``RENUMBERED_SAID``), whichever call it is: a brain that
hands out a reply's actions one by one stops its queue there.

Apps are keyed as the code names them, ``computer.app(1)`` or ``computer.app("Calculator")``, and by the name a
read's header gives, so a read by number and a click by name (or the other way round) are the same app.
"""

import re
from dataclasses import dataclass, field

from .window_frames import app_of  # the app a read's header names: ``App: "X".`` or ``Window 0: "T", App: "X"``

STALE_IDS = ("Not run: this code names an element number, and no read of its app in the driver's current session was "
             "given to you before you wrote it. The driver's worker was reset since (a pause, a stop or a call cut at "
             "its limit), or the app was not read yet, so the numbers you have may name other elements. Read the window "
             "with app.read(full=True) and use only the numbers of that read.")
RENUMBERED_SAID = ("Discard all element numbers from before the reset. If this result includes the target window's "
                   "new full tree, use its numbers directly. Otherwise read it with app.read(full=True). "
                   "Plan only the remaining steps from the current state.")

# After STALE_IDS when openSkydive read the window for the model (real_agent): nothing of the refused call was run.
READ_FOR_YOU = ("\n(openSkydive made that read for you now, and ran nothing of the call. Only the numbers below are "
                "current; those of every earlier read, of any app, are not. Check in it what was done already, then "
                "write the remaining steps.)\n\n")

# The driver's refusals of input to a window it gave no read of in this session, or with a number of none; nothing sent.
UNREAD = re.compile(r"^ComputerUseError: [^\n]*(?:has no delivered input context|element reference (?:was not observed|"
                    r"expired))[^\n]*\nEffect: none\b", re.M)
# After such a refusal, when openSkydive read the window for the model.
UNREAD_READ = ("\n(openSkydive read the window for you now. The action that failed was not sent, and is not sent again. "
               "Actions before it, or in the handling of the error, may have run: check below what was done, then write "
               "the remaining steps. Only the numbers below are current.)\n\n")
# On Windows a read without window= does not tell the driver where an app's keys go (54 of 54 first reads, 12-23).
WINDOW_FOR_KEYS = ("Give app.press_key, app.type_text and app.paste the window number from the latest read, as "
                   "app.press_key(\"enter\", window=1), or use the element's own method: a read without window= does not "
                   "set where they go.")
# The same for a run_plan step, which has no window number.
WINDOW_FOR_STEP = ("nothing was sent: the driver does not know which window this step's keys go to. In run_plan give the "
                   "step the `element` and `label` that take them, or use computer_use with the window number from the "
                   "tree, as app.press_key(\"enter\", window=1)")
# To the other calls of a reply one of whose calls openSkydive began a new read after.
PLANNED_BEFORE = ("Not run: a call before this one in your reply failed, and openSkydive read the window again after it. "
                  "Write the remaining steps from what that call returned; read the window first if it shows none.")

_ELEMENT_NUMBER = re.compile(r"\.element\(\s*\d+\s*[,)]")
_APP = re.compile(r"computer\.app\(\s*(?:(\d+)|\"([^\"\n]*)\"|'([^'\n]*)')")
_ANY_APP = re.compile(r"computer\.app\b")
_READ = re.compile(r"\.read\(")
_TREE_WHOLE = re.compile(r"^Tree: full\b", re.M)
_ERROR_LINE = re.compile(r"^ComputerUseError", re.M)  # the driver's error, not a window's text in the tree
_FAILED = ("ComputerUseError", "Not run", "Stopped", "Error")
_LISTED = re.compile(r"app=(\d+) '([^'\n]*)'")  # an apps list's line: the session's number of an app, and its name


def shows_window(text: str) -> bool:
    """Whether a read's result has the whole tree of a window."""
    return _TREE_WHOLE.search(text) is not None and _ERROR_LINE.search(text) is None


def names_elements(code: str) -> bool:
    """Whether the code names an element by its number (``app.element(44)``)."""
    return bool(_ELEMENT_NUMBER.search(code))


def apps_of(code: str) -> set:
    """The apps the code names, as keys: ``("n", 1)`` for ``computer.app(1)``, ``("s", "calculator")`` for a name."""
    keys = set()
    for number, double, single in _APP.findall(code):
        keys.add(("n", int(number)) if number else ("s", (double or single).strip().lower()))
    return keys


def one_app(code: str) -> str | None:
    """The app's name when the code names one app, by that name, wherever it calls computer.app; else None."""
    names = {double or single for _, double, single in _APP.findall(code)}
    if len(names) != 1 or len(_APP.findall(code)) != len(_ANY_APP.findall(code)):
        return None
    name = next(iter(names))
    return None if "\\" in name else name.strip() or None


def plan_app(app: object) -> set:
    """A run_plan's app (a number or a name) as keys."""
    if isinstance(app, bool):
        return set()
    if isinstance(app, int):
        return {("n", app)}
    if isinstance(app, str) and app.strip():
        return {("s", app.strip().lower())}
    return set()


@dataclass(frozen=True)
class Planned:
    session: int
    read: frozenset  # the apps the model had been given a read of in that session


@dataclass
class IdLedger:
    session: int = 0
    _read: set = field(default_factory=set)  # apps read in this session and given to the model
    _names: dict = field(default_factory=dict)  # ("n", number) -> ("s", name), as a read's header named the app
    _planned: Planned | None = None
    _notice_due: bool = False
    _reread: bool = False  # a new read was due, for a refused call of this reply
    _superseded: bool = False  # and was begun: the reply's other calls were written before it
    _alias: dict = field(default_factory=dict)  # ("s", a name of an app) -> ("s", the name it is listed under)

    def know_apps(self, apps) -> None:
        """The apps running at a task's start, as (name, windows, other names) (first_look.running_apps): any of an
        app's names then keys the same app, so a read through one name and a click through another agree. A name
        two apps share joins neither."""
        owners: dict = {}
        for name, _windows, *others in apps:
            for alias in {name, *(others[0] if others else ())}:
                owners.setdefault(("s", alias.strip().lower()), set()).add(("s", name.strip().lower()))
        self._alias = {alias: next(iter(apps_)) for alias, apps_ in owners.items() if len(apps_) == 1}

    def renew(self, notice: bool = True) -> None:
        """A new driver session: its worker reset, or its connection replaced or restarted. ``notice``: the next result
        says so; not for a worker that no task used (driver_warm.py)."""
        self.session += 1
        self._read, self._names = set(), {}  # app numbers are the session's too
        self._notice_due = self._notice_due or notice

    def plan(self) -> None:
        """A model call starts: what it is given is what its calls are planned on."""
        self._planned = Planned(self.session, frozenset(self._read))
        self._reread = self._superseded = False

    def reread(self) -> bool:
        """Whether a refused call may be answered with a new read: once for a reply, whose other calls are refused too.
        Never where nothing notes what a reply was planned on (the classic agent): the new read would then make the old
        numbers of the reply's next call pass."""
        due, self._reread = self._planned is not None and not self._reread, True
        return due

    def reread_started(self) -> None:
        """The new read is sent, whether or not the model gets its text. In the driver it lifts the refusal of input to an app not read yet, so
        the reply's other calls, written before it, are not run (``superseded``)."""
        self._superseded = True

    def new_task(self) -> None:
        """The last task may have ended in a reply that was held back; this one's first look is before its first
        reply."""
        self._superseded = False

    def superseded(self) -> bool:
        return self._superseded

    def _same(self, keys: set) -> set:
        """The keys and the other keys of the same app: its number and its name, where the name is of one app."""
        keys = set(keys) | {self._alias.get(key, key) for key in keys}  # any name of a listed app: the listed one
        out = set(keys)
        for key in keys:
            name = self._names.get(key, key)
            numbers = {n for n, other in self._names.items() if other == name}
            if len(numbers) <= 1:  # two apps of one name (two Chromes): a read of one is not one of the other
                out |= {name} | numbers
        return out

    def stale(self, code: str) -> bool:
        """Whether a call's element numbers may name other elements than the model saw (``STALE_IDS``)."""
        if not names_elements(code):
            return False
        return not self.current(apps_of(code))

    def current(self, apps: set) -> bool:
        """Whether the model planned on a read, in this driver session, of each of these apps (of any, if none is
        known)."""
        planned = self._planned if self._planned is not None else Planned(self.session, frozenset(self._read))
        if planned.session != self.session:
            return False
        if not apps:
            return bool(planned.read)
        read = self._same(set(planned.read))
        return all(self._same({app}) & read for app in apps)

    def given(self, code: str, text: str) -> None:
        """A result given to the model: a read that went through, of a whole tree (asked for, or as the session's first
        read gives it), makes that app's numbers this session's. An apps list names the session's app numbers."""
        if text.lstrip()[:200].startswith(_FAILED):
            return
        if "list_apps" in code:
            for number, name in _LISTED.findall(text):
                self._names[("n", int(number))] = ("s", name.strip().lower())
        if not _READ.search(code) or not shows_window(text):
            return  # only a whole tree the model was given makes the numbers it shows the model's
        apps = apps_of(code)
        header = app_of(text)
        name = ("s", header.strip().lower()) if header else None
        if len(apps) > 1:  # one code with several apps: the read is of the app its header names, or none known
            self._read |= {name} if name and self._same({name}) & self._same(apps) else set()
            return
        if name is not None:
            for app in apps:
                if app[0] == "n":
                    self._names.setdefault(app, name)
            apps.add(name)
        self._read |= apps or {("s", "")}

    def given_plan(self, app: object, text: str) -> None:
        """A run_plan's report given to the model: it ends with the app's whole tree, read after its last step."""
        if not _TREE_WHOLE.search(text):
            return
        keys = plan_app(app)
        header = app_of(text)
        if header:
            name = ("s", header.strip().lower())
            for key in keys:
                if key[0] == "n":
                    self._names.setdefault(key, name)
            keys.add(name)
        self._read |= keys

    def notice(self) -> bool:
        """Whether this result is the first after a new session (``RENUMBERED_SAID``), once."""
        due, self._notice_due = self._notice_due, False
        return due


def planning(ledger: IdLedger, brain: object = None):
    """What the agent does at each of its model calls (jiuwen_rails.PlanningRail). A model behind the agent that
    hands one reply of its own out over several of the agent's calls (live_brain.LiveBrain) plans at its own model
    calls instead: it is given ``plan``, and the agent's calls take nothing."""
    if brain is not None and hasattr(brain, "plan"):
        brain.plan = ledger.plan
        return lambda: None
    return ledger.plan
