"""computer_use code that keeps clicking with nobody checking each click.

A computer_use call runs the model's whole code in the driver; the bridge looks at it once, before it
runs, and asks you at most once. Desktop 12-18: the default agent wrote a loop that read the window,
looked for blue pixels and clicked them, for up to 75 s and 91 clicks. None of those clicks went through
the checks watch_and_click makes before each click (a picture too old, something covering the window, new
text, the title or front app changing, your mouse or keyboard), a pause did not stop it, and the driver's
own timeout never came (it counts time with no command, and the loop sent one all the time).

Two things here, for every path that runs the model's computer_use code:

- ``loop_note`` is guidance. Before a call is asked about, code that clicks (or presses Enter, Return or
  Space) inside a loop that also reads the screen is not run, and the model is told why and what to use
  instead. Loops of keys alone, scrolling or paging and reading, filling fields, or reading alone, still run.
  It reads the code's syntax tree, not its text, and follows functions the code defines; code that does not
  parse is left to the driver. Code that may click the same target more than once with nothing between that looks
  again (``clicks_repeatedly``: a loop that does not move to another target, a while loop, recursion, the same click
  written again) is not run either, since the gate checks the call once, before any click (desktop 12-19: a loop
  clicked a button after it turned paid). That makes the model look again between clicks; it does not check each
  click. Code written to get past it (aliases, ``getattr``, ``exec``, a loop spread
  over calls) is not found: ``limited`` covers that code.
- ``limited`` bounds every computer_use call, whatever its code looks like: it is cancelled at its limit, or as
  soon as the run is paused or stopped. ``INPUT_CALL_LIMIT`` is for code that may send input, as far as
  ``may_send_input`` can tell, ``READ_CALL_LIMIT`` for the rest. That sorting is best effort (review 12-18
  found code it takes for reading that clicks: names built through ``string.Formatter``, ``match`` patterns,
  ``timeit``/``pickle`` strings, other programs started through ``asyncio`` or ``pty``), so the worst case is
  ``READ_CALL_LIMIT`` seconds of input nobody checks, which Pause and Stop can end at any time. The driver does
  not hear that a call was cancelled (the MCP client sends no cancellation, and
  ending the activity scope waits for the call), so after cancelling it ``limited`` asks the driver to reset
  (``computer_use_reset``), which kills the worker running the code: its input stops there, not at the next
  call.

What a call leaves running after it returns (a thread, another program) is code_check.py's to refuse before the
call, and ``Worker``'s to end at the next pause or stop: a pause or a stop between calls resets the worker too.
"""

import ast
import asyncio
import builtins
import contextvars
import logging
import re
from typing import Any, Awaitable, Callable

from .gate import INPUT_METHODS, is_input
from .kept_names import KeptNames

_LOG = logging.getLogger(__name__)

# Desktop runs 12-16..12-18 (qa/demo and qa/live results, 891 calls that send input): the longest took 14.0 s
# (scroll to the top, reading as it went), p99 6.4 s.
INPUT_CALL_LIMIT = 15.0
# The same runs, 777 calls that only read: p99 20 s; 4 took longer than this (63, 63, 65 and 126 s, all waits for
# an export, which can wait in shorter calls). The ceiling for code whose input this module cannot see.
READ_CALL_LIMIT = 60.0
# How long a cut or stopped call waits for the driver to say its worker was reset.
RESET_WAIT = 5.0

# Calls that read the screen: the SDK's reads, an element looked up again (fresh=True), and the usual ways to grab
# pixels. move_and_observe moves the pointer and reads what it shows.
_READS = frozenset({"read", "read_text", "read_details", "move_and_observe", "screenshot", "grab", "capture",
                    "ImageGrab"})
# Calls that act on what was read: pointer clicks and drags, and pressing an element. Scrolling, paging, typing
# and pasting are not among them: scrolling or paging and reading is how a list is read, and filling fields one
# by one is how a form is filled (review 12-18).
_ACTS = frozenset({"click", "double_click", "right_click", "drag", "begin_drag", "drag_point", "perform_action",
                   "invoke"})
# Keys that press what has the focus, in place of a click; press_key with one of them, written out, acts.
_TRIGGER_KEYS = frozenset({"return", "enter", "kp_enter", "keypad_enter", "space"})
# Every SDK method that sends input (computer-use 8f79c0b, computer_use_engine/client), and the ways to reach one
# without writing its name as a method call.
_INPUT_NAMES = (*INPUT_METHODS, "send_input", "input_point")
_INPUT_WORD = re.compile(r"(?<![A-Za-z])(?:" + "|".join(_INPUT_NAMES) + r")(?![A-Za-z])")
_DYNAMIC = frozenset({"getattr", "setattr", "exec", "eval", "compile", "__import__", "import_module", "globals",
                      "locals", "vars", "methodcaller", "attrgetter", "partial", "__getattribute__", "__dict__",
                      "__builtins__", "modules", "importlib", "operator", "functools", "inspect", "ctypes",
                      "subprocess", "os", "Quartz", "AppKit", "pyautogui", "pynput"})

WATCH_HINT = "Use the watch_and_click tool to click a target that keeps changing; otherwise act one step at a time."
STEP_HINT = "Act one step at a time instead: one click, then read the result, in separate computer_use calls."


def _name(func: ast.AST) -> str | None:
    return func.attr if isinstance(func, ast.Attribute) else func.id if isinstance(func, ast.Name) else None


def _acts(call: ast.Call) -> bool:
    name = _name(call.func)
    if name in _ACTS:
        return True
    if name != "press_key":
        return False
    keys = [*call.args, *(k.value for k in call.keywords)]
    return any(isinstance(k, ast.Constant) and isinstance(k.value, str) and k.value.strip().lower() in _TRIGGER_KEYS
               for k in keys)


def _reads(call: ast.Call) -> bool:
    name = _name(call.func)
    if name in _READS:
        return True
    # app.element(..., fresh=True) reads the tree again.
    return name == "element" and any(k.arg == "fresh" and not (isinstance(k.value, ast.Constant) and not k.value.value)
                                     for k in call.keywords)


def _repeated(loop: ast.AST) -> list[ast.AST]:
    """The parts of a loop that run on every turn (a for's iterable, and a comprehension's first, run once; a loop's
    else runs at most once, after it)."""
    if isinstance(loop, (ast.For, ast.AsyncFor)):
        return list(loop.body)
    if isinstance(loop, ast.While):
        return [loop.test, *loop.body]
    if isinstance(loop, ast.Call):  # map(f, ...), sorted/min/max/.sort(key=f), iter(f, end): f runs again and again
        name = _name(loop.func)
        if name in _KEYED:
            return [keyword.value for keyword in loop.keywords if keyword.arg == "key"]
        if name == "accumulate":
            return [*loop.args[1:2], *(keyword.value for keyword in loop.keywords if keyword.arg == "func")]
        return loop.args[:1]
    first, *rest = loop.generators
    parts = [*first.ifs, *(part for gen in rest for part in (gen.iter, *gen.ifs))]
    if isinstance(loop, ast.DictComp):
        return [*parts, loop.key, loop.value]
    return [*parts, loop.elt]


_LOOPS = (ast.For, ast.AsyncFor, ast.While, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)


_KEYED = frozenset({"sorted", "min", "max", "sort", "nsmallest", "nlargest", "groupby"})
# Calls that call their first argument for each item.
_EACH = frozenset({"map", "filter", "starmap", "filterfalse", "takewhile", "dropwhile"})


def _is_loop(node: ast.AST) -> bool:
    if isinstance(node, _LOOPS):
        return True
    if not isinstance(node, ast.Call):
        return False
    name = _name(node.func)
    if name in _KEYED:
        return any(keyword.arg == "key" for keyword in node.keywords)
    if name == "iter":  # iter(f, end) calls f until it returns end
        return len(node.args) == 2
    if name == "accumulate":
        return len(node.args) > 1 or any(keyword.arg == "func" for keyword in node.keywords)
    return name in _EACH and bool(node.args)


_BUILTINS = frozenset(dir(builtins))


class _Kinds:
    """What a part of the code does, with the functions, methods and classes the code defines followed through.

    A defined function is followed wherever the part names it: called (``step(p)``), or handed on to be called
    (``map(step, points)``, ``sorted(points, key=step)``, ``self.step`` as a value). A call the code cannot name
    (a variable, ``fns[i](p)``, ``make()(p)``) may run any function the code hands on as a value anywhere
    (``fns = [step]``, ``s = step``), any function it decorates (the decorator gets it to call) or any
    ``__call__`` it defines, so all of those are followed. Calling a class follows its whole body. A function that
    reaches itself (``def go(n): ...; go(n - 1)``) repeats its body as a loop does (``recursive``). Not followed:
    functions defined by an earlier call (the worker keeps them, and this code shows only their names) or reached
    through text; ``limited`` covers that code.
    """

    def __init__(self, tree: ast.AST):
        self._defined: dict[str, list[ast.AST]] = {}
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                self._defined.setdefault(node.name, []).append(node)
        called = {id(node.func) for node in ast.walk(tree) if isinstance(node, ast.Call)}
        self._handed = [body for node in ast.walk(tree)
                        if isinstance(node, (ast.Name, ast.Attribute)) and id(node) not in called
                        and isinstance(node.ctx, ast.Load) for body in self._defined.get(_name(node) or "", ())]
        self._handed += self._defined.get("__call__", [])
        self._handed += [node for nodes in self._defined.values() for node in nodes
                         if not isinstance(node, ast.ClassDef) and node.decorator_list]

    def _unnamed(self, call: ast.Call) -> bool:
        """Whether the call's target cannot be told from the code: a variable, an item, a call's result."""
        func = call.func
        if isinstance(func, ast.Name):
            return func.id not in self._defined and func.id not in _BUILTINS
        return not isinstance(func, ast.Attribute)

    def defined(self, name: str | None) -> list[ast.AST]:
        """The functions and classes the code defines by this name."""
        return self._defined.get(name or "", [])

    def recursive(self) -> list[ast.AST]:
        """The functions the code defines that reach themselves, directly or through others: each runs its body
        again and again, as a loop does."""
        return [node for nodes in self._defined.values() for node in nodes
                if not isinstance(node, ast.ClassDef) and id(node) in self._reached(list(node.body))[2]]

    def of(self, parts: list[ast.AST]) -> tuple[bool, bool]:
        reads, acts, _ = self._reached(parts)
        return reads, acts

    def _reached(self, parts: list[ast.AST]) -> tuple[bool, bool, set[int]]:
        reads = acts = False
        seen: set[int] = set()
        todo = list(parts)

        def follow(bodies) -> None:
            for body in bodies:
                if id(body) not in seen:
                    seen.add(id(body))
                    todo.append(body)

        while todo:
            for node in ast.walk(todo.pop()):
                if isinstance(node, (ast.Name, ast.Attribute)) and isinstance(node.ctx, ast.Load):
                    follow(self._defined.get(_name(node) or "", ()))
                elif isinstance(node, ast.Call):
                    reads = reads or _reads(node)
                    acts = acts or _acts(node)
                    if self._unnamed(node):
                        follow(self._handed)
        return reads, acts, seen


def watches_and_clicks(code: str) -> bool:
    """Whether the code clicks, or presses Enter, Return or Space, inside a loop that also reads the screen;
    strings and comments do not count."""
    try:
        tree = ast.parse(code or "")
    except (SyntaxError, ValueError):
        return False  # the driver answers unreadable code itself
    return tree_watches_and_clicks(tree)


def tree_watches_and_clicks(tree: ast.AST) -> bool:
    """``watches_and_clicks`` of code already parsed (code_check.py parses a call's code once)."""
    kinds = _Kinds(tree)
    if any(all(kinds.of(_repeated(node))) for node in ast.walk(tree) if _is_loop(node)):
        return True
    return any(all(kinds.of(list(node.body))) for node in kinds.recursive())


def clicks_repeatedly(code: str) -> bool:
    """Whether the code may click, or press Enter, Return or Space, on the same target more than once with nothing
    in between that looks again: see ``tree_clicks_repeatedly``. Strings and comments do not count."""
    try:
        tree = ast.parse(code or "")
    except (SyntaxError, ValueError):
        return False  # the driver answers unreadable code itself
    return tree_clicks_repeatedly(tree)


def _names(node: ast.AST | None) -> set[str]:
    return {n.id for n in ast.walk(node) if isinstance(n, ast.Name)} if node is not None else set()


def _varying(loop: ast.AST) -> set[str] | None:
    """The names that take a new value on each turn of a for loop or a comprehension: its targets, and what the body
    assigns from them (``x, y = p``). None for a loop whose turns cannot be told apart (``while``), and for a call
    that hands each item to a function the code names (``map(step, points)``: each turn gets its own item)."""
    if isinstance(loop, ast.While):
        return None
    if isinstance(loop, ast.Call):
        first = loop.args[0] if loop.args else next((k.value for k in loop.keywords if k.arg in ("key", "func")), None)
        if isinstance(first, ast.Lambda):
            return {a.arg for a in (*first.args.posonlyargs, *first.args.args, *first.args.kwonlyargs)}
        return {"*"}  # a named function gets each item
    if isinstance(loop, (ast.For, ast.AsyncFor)):
        varying, body = _names(loop.target), list(loop.body)
    else:
        varying = {name for gen in loop.generators for name in _names(gen.target)}
        body = []
    assignments = [node for part in body for node in ast.walk(part)
                   if isinstance(node, (ast.Assign, ast.AugAssign, ast.AnnAssign, ast.NamedExpr, ast.For))]
    grew = True
    while grew:
        grew = False
        for node in assignments:
            value = node.iter if isinstance(node, ast.For) else node.value
            targets = [node.target] if not isinstance(node, ast.Assign) else node.targets
            if value is not None and _names(value) & varying:
                new = set().union(*(_names(t) for t in targets)) - varying
                if new:
                    varying |= new
                    grew = True
    return varying


def _same_each_turn(call: ast.Call, varying: set[str]) -> bool:
    """Whether a click (or a call that reaches one) names the same target on every turn: nothing in it (the object it
    is called on, its arguments) takes a new value each turn."""
    return "*" not in varying and not (_names(call) & varying)


def _repeats_in_sequence(body: list[ast.stmt]) -> bool:
    """Whether a list of statements clicks the same way twice in a row: the same call written again with no read and
    no other input between them (``app.click(at=p)`` seven times). Each branch of an if, a try or a with is a list of
    its own, and a statement of that kind between two clicks counts as something between them: an if/else or a retry
    in except is not a repeat."""
    last = None
    for statement in body:
        if isinstance(statement, (ast.If, ast.Try, ast.With, ast.AsyncWith, ast.For, ast.AsyncFor, ast.While,
                                  ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Match)):
            last = None
            continue
        calls = sorted((n for n in ast.walk(statement) if isinstance(n, ast.Call)),
                       key=lambda n: (n.lineno, n.col_offset))
        for call in calls:
            if _acts(call):
                written = ast.dump(call)
                if written == last:
                    return True
                last = written
            elif _reads(call) or _name(call.func) in _INPUT_NAMES:
                last = None
    return False


def tree_clicks_repeatedly(tree: ast.AST) -> bool:
    """``clicks_repeatedly`` of code already parsed.

    Desktop 12-19: the counter's "+ 加一件" turned into "加急 +¥30" (a paid rush order) at the stock limit, in the
    middle of ``for i in range(7): app.click(at=p)``. The gate looks at a call once, before it runs, when the button
    still read "+ 加一件"; nothing in the code looks again before the next click. Refused, so the model clicks once a
    call and reads what it did before the next:

    - a for loop or comprehension whose click (or a call of the code's own function that clicks) does not depend on
      the loop's variable (``for i in range(7): app.click(at=p)``); ``for p in points: app.click(at=p)``, a
      different target each turn, still runs (2188 calls of the 12-16..12-19 runs: 219 such loops, none a repeat);
    - a while loop that clicks: its turns cannot be told apart;
    - a function that clicks and reaches itself;
    - a function of the code's own that clicks, called twice with the same arguments (``add()`` seven times);
    - the same click written again with no read or other input between (an if/else, a try/except retry and a click,
      a key, a click are not repeats).

    Not a check of each click: code that clicks once a call, or differently each time, still clicks what is under
    the point when it runs."""
    kinds = _Kinds(tree)
    for loop in ast.walk(tree):
        if not _is_loop(loop):
            continue
        parts = _repeated(loop)
        varying = _varying(loop)
        if varying is None:
            if kinds.of(parts)[1]:
                return True
            continue
        for part in parts:
            for call in (n for n in ast.walk(part) if isinstance(n, ast.Call)):
                clicks = _acts(call) or (isinstance(call.func, (ast.Name, ast.Attribute))
                                         and kinds.of(list(kinds.defined(_name(call.func))))[1])
                if clicks and _same_each_turn(call, varying):
                    return True
    if any(kinds.of(list(node.body))[1] for node in kinds.recursive()):
        return True
    calls: dict[str, int] = {}
    for call in (n for n in ast.walk(tree) if isinstance(n, ast.Call)):
        name = _name(call.func)
        if name and not _acts(call) and kinds.defined(name) and kinds.of(list(kinds.defined(name)))[1]:
            key = ast.dump(call)
            calls[key] = calls.get(key, 0) + 1
            if calls[key] > 1:
                return True
    return any(_repeats_in_sequence(body) for node in ast.walk(tree)
               for body in (getattr(node, field, None) for field in ("body", "orelse", "finalbody"))
               if isinstance(body, list) and body and isinstance(body[0], ast.stmt))


def repeat_refusal(offers_watch: bool, offers_plan: bool = False) -> str:
    """What the model is told in place of running code that may click the same target more than once."""
    plan = (" Or use run_plan with a tree_text or screen_change check after each click step, so it reads again "
            "before the next; its `at` steps check no label." if offers_plan else "")
    watch = " For a target that keeps changing, use watch_and_click." if offers_watch else ""
    return ("Not run: this code may click the same target more than once (in a loop that does not move to another "
            "target, or the same click written again), with nothing between the clicks that looks again. What is "
            "there can change between clicks (a button may turn into a paid one), and the code is checked only once, "
            "before it runs. Click once per computer_use call and read what it did before clicking again." + plan + watch)


def loop_note(code: str, offers_watch: bool) -> str | None:
    """The note for code that clicks in a loop that watches the screen, else None."""
    return loop_refusal(offers_watch) if watches_and_clicks(code) else None


def loop_refusal(offers_watch: bool) -> str:
    """What the model is told in place of running code that clicks in a loop that reads the screen."""
    return ("Not run: this code clicks or presses Enter inside a loop that reads the screen. Such a loop acts with "
            "none of the checks the user relies on before each click (a picture too old, something covering the "
            "window, new text, the user moving the mouse). " + (WATCH_HINT if offers_watch else STEP_HINT))


def may_send_input(code: str) -> bool:
    """Whether the code may send input, as far as can be told from its text: what the gate counts as input, any
    input method's name (an attribute, a name, a string), or one of the usual indirect ways to reach one
    (``getattr``, ``exec``, ``operator``, private attributes, ...). Best effort and errs towards yes; code it
    misses gets the longer limit, not none."""
    if is_input(code):
        return True
    try:
        tree = ast.parse(code or "")
    except (SyntaxError, ValueError):
        return True
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute):
            word = node.attr
        elif isinstance(node, ast.Name):
            word = node.id
        elif isinstance(node, ast.alias):
            word = node.name.split(".")[0]
        elif isinstance(node, ast.Constant) and isinstance(node.value, (str, bytes)):
            text = node.value.decode("latin-1") if isinstance(node.value, bytes) else node.value
            if _INPUT_WORD.search(text):
                return True
            continue
        else:
            continue
        private = word.startswith("__") or (isinstance(node, ast.Attribute) and word.startswith("_"))
        if word in _INPUT_NAMES or word in _DYNAMIC or private:
            return True
    return False


def kept_may_send(code: str, kept: KeptNames) -> bool:
    """``may_send_input``, or a name that an earlier call left in the worker may send it."""
    return may_send_input(code) or kept.used_by(code)


CLEARED_SAID = ("Note: the computer_use worker was reset before this call (after a pause, a stop or the end of a "
                "task): Python variables, functions and imports from earlier calls are gone; define again what the "
                "code uses.")
# A reset the driver did not confirm (review 12-18: it was silent): the model is told with its next call, the user
# with the task's summary, and the next call first tries the reset again.
NOT_CLEARED_SAID = ("Note: the driver did not confirm that the computer_use worker was reset (after a pause, a stop "
                    "or the end of a task): code of an earlier call may still be running in it, and its variables "
                    "may or may not be there. Do not rely on either, and do not start threads or other programs.")
NOT_CLEARED_TOLD = ("openSkydive could not confirm that the computer-use driver ended what this task's code left "
                    "running. If the computer does something you did not ask for, press Stop, or quit and restart "
                    "openSkydive.")
# In a run that must not click, the agent's calls do not run in a worker that may still hold code from before.
WITHHELD_SAID = ("Not run: this run must not click, and the driver did not confirm its last reset, so names from before it "
                 "could still click. openSkydive asked for the reset again just now and does so before each call. Try the "
                 "call once more; if it is not run again, stop and say that openSkydive could not go on.")
WITHHELD_TOLD = ("openSkydive could not go on: its computer-use helper did not confirm that it restarted, so a step of this "
                 "run might have clicked. Start the task again. If this message comes back, quit and restart openSkydive.")
RESET_SAID = ("The code's worker was reset: its Python variables are gone, and some of its input may have been "
              "sent; read the window before acting again.")
NOT_RESET_SAID = ("The driver did not confirm that the code's worker was reset: the code may still be running, and "
                  "some of its input may have been sent; read the window before acting again.")


def limit_note(seconds: float, offers_watch: bool, was_reset: bool = True) -> str:
    return (f"Stopped after {seconds:g} s: a computer_use call may not run longer ({INPUT_CALL_LIMIT:g} s for code "
            f"that may send input, {READ_CALL_LIMIT:g} s for the rest). " + (RESET_SAID if was_reset else NOT_RESET_SAID)
            + " To wait longer, wait in several shorter calls. " + (WATCH_HINT if offers_watch else STEP_HINT))


# A run_plan step is one click, key, typing or wait that run_plan wrote, not the model's code: the notes for a cut step
# keep the model on run_plan rather than send it to computer_use calls (review of #159, N1).
PLAN_TYPE_HINT = ("A type step cut short may have typed only part of its text: read the field before typing again, "
                  "and send long text in several type steps.")


def types_text(code: str) -> bool:
    """Whether a run_plan step's code types text (plan_steps.step_code writes ``.type_text(...)`` for a type step)."""
    return ".type_text(" in (code or "")


def _type_hint(code: str) -> str:
    return " " + PLAN_TYPE_HINT if types_text(code) else ""


def plan_limit_note(seconds: float, was_reset: bool = True, code: str = "") -> str:
    return (f"Stopped after {seconds:g} s: one run_plan step may not run longer ({INPUT_CALL_LIMIT:g} s for a step "
            f"that sends input, {READ_CALL_LIMIT:g} s for the rest). " + (RESET_SAID if was_reset else NOT_RESET_SAID)
            + _type_hint(code) + " The rest of the plan did not run: send it again from this step, in a new plan.")


def plan_paused_note(was_reset: bool = True, code: str = "") -> str:
    return ("Stopped: the user paused the task while this run_plan step ran. " + (RESET_SAID if was_reset else NOT_RESET_SAID)
            + _type_hint(code) + " Once the task goes on, send the rest of the plan again from this step.")


def paused_note(was_reset: bool = True) -> str:
    return ("Stopped: the user paused the task while this call ran. " + (RESET_SAID if was_reset else NOT_RESET_SAID)
            + " Do so once the task goes on.")


PAUSED_NOTE = paused_note()
STOPPED_NOTE = "Stopped: the user stopped the task while this call ran."


class Cut:
    """A call interrupted before or during dispatch, and what the model is told about it."""

    def __init__(self, note: str, *, started: bool = True):
        self.note = note
        self.started = started


async def _reset(reset: Callable[[], Awaitable[Any]] | None) -> bool:
    """Ask the driver to kill the worker that ran the cancelled call, and wait a little for it; whether it did.

    Run in a context of its own: the driver connection drops a call made in an activity turn that has ended (a
    stop ends it), and this reset must reach the driver before that turn's end, which waits for the call."""
    if reset is None:
        return False
    resetting = asyncio.get_running_loop().create_task(reset(), context=contextvars.Context())
    try:
        result = await asyncio.wait_for(asyncio.shield(resetting), RESET_WAIT)
    except asyncio.CancelledError:
        raise
    except Exception as error:  # noqa: BLE001 - the call is over for the bridge either way
        _LOG.warning("Resetting the driver after a cancelled call failed: %s", type(error).__name__)
        return False
    return getattr(result, "isError", None) is not True


async def _reset_and_drain(call: asyncio.Future, reset: Callable[[], Awaitable[Any]] | None) -> bool:
    """Request a driver reset immediately. Cancelling the RPC alone does not stop desktop input."""
    try:
        return await _reset(reset)
    finally:
        # Drain the RPC before the next step, even if it suppressed cancellation and
        # returned a late result. The enclosing shield keeps a second stop from skipping this.
        await asyncio.gather(call, return_exceptions=True)


def _names_in(worker: "Worker | None") -> KeptNames:
    return worker.kept if worker is not None else KeptNames()


async def limited(start: Callable[[], Awaitable[Any]], code: str, held: Callable[[], Awaitable[Any]] | None,
                  *, offers_watch: bool = False, reset: Callable[[], Awaitable[Any]] | None = None,
                  plan_step: bool = False, worker: "Worker | None" = None,
                  before_dispatch: Callable[..., str | None] | None = None) -> Any:
    """The call's own result, or a ``Cut`` when it ran past its limit or ``held()`` came first.

    ``held`` waits for the run's next pause or stop (``Authorizer.held``, which says which: "pause" or "stop");
    None where nothing can pause the run. ``reset`` makes the driver kill the worker running the call; it is asked
    for when a dispatched call is cancelled here, including on stop. With a worker, check the authorization
    after it is ready, and use its reset. ``plan_step``: the call is a run_plan step, and its notes say so.
    """
    kept = _names_in(worker)
    limit = INPUT_CALL_LIMIT if kept_may_send(code, kept) else READ_CALL_LIMIT
    started = False

    async def dispatch():
        nonlocal started
        # Check after the worker finishes a previous reset. A competing held()
        # task may not have woken up yet, even if the user already resumed.
        if before_dispatch is not None and (note := before_dispatch()):
            return Cut(note, started=False)
        started = True
        kept.note(code)  # noted when it was allowed too, but a reset under way then has cleared that since
        return await start()

    if worker is not None:
        reset = worker.resets
    call = asyncio.ensure_future(worker.running(dispatch) if worker is not None else dispatch())
    hold = asyncio.ensure_future(held()) if held is not None else None
    stopping: asyncio.Future | None = None

    def cancel():
        # A call waiting for the previous reset hasn't touched the desktop.
        # Leave that reset running, without launching a second one.
        call.cancel()
        return asyncio.ensure_future(_reset_and_drain(call, reset if started else None))

    try:
        done, _ = await asyncio.wait({call} if hold is None else {call, hold}, timeout=limit,
                                     return_when=asyncio.FIRST_COMPLETED)
        if not call.done():
            stopping = cancel()
            await asyncio.shield(stopping)
    finally:
        if hold is not None:
            hold.cancel()
        if stopping is None and not call.done():  # this call was cancelled (a stop): so is the driver's
            stopping = cancel()
        if stopping is not None and not stopping.done():
            await asyncio.shield(stopping)
    if stopping is None:
        return call.result()
    if not started:
        note = before_dispatch(cancelled=True) if before_dispatch else None
        return Cut(note or "Not run: interrupted before the desktop was ready.", started=False)
    was_reset = stopping.result()
    if hold is not None and hold in done:
        if hold.result() == "stop":
            return Cut(STOPPED_NOTE)
        return Cut(plan_paused_note(was_reset, code) if plan_step else paused_note(was_reset))
    return Cut(plan_limit_note(limit, was_reset, code) if plan_step else limit_note(limit, offers_watch, was_reset))


class Worker:
    """The driver's worker as the bridge sees it: the computer_use calls under way in it, and its reset.

    Between calls nothing of the bridge's runs in the worker, but code of an earlier call may: the driver's SDK
    refuses its commands once its call has ended, but a thread or another program it started is not the SDK's.
    ``clear`` resets the worker when the run is paused or stopped while no call of the model's is under way
    (``reset_when_held``), when a run ends in any way, and at a stop with no run going (review 12-18: what got past
    the checks lived on until a later pause); a call of the model's under way is cut and reset by ``limited``.
    The next call's result says the worker was cleared (``cleared_note``), so the model does not use a variable
    that is gone. The bridge's own calls (a run_plan step, a read for a check) are not counted, so one under way
    at a pause or a stop is cut by the reset, as a call of the model's is by ``limited``. The cost is the model's
    Python variables, which a reset ends: only after a pause or a stop, never after a call that ended as usual.
    """

    def __init__(self, reset: Callable[[], Awaitable[Any]] | None = None):
        self._reset = reset
        self.kept = KeptNames()
        self.calls = 0
        self.fresh = False  # nothing has run in the worker since it was last reset; unknown at first
        self._clearing: asyncio.Future | None = None
        self._soon: asyncio.Future | None = None
        self._cleared = False  # cleared between calls, not yet said with a call's result
        self.unconfirmed = False  # the last reset was not confirmed by the driver (yet): earlier code may still run
        self._told_model = self._told_user = True
        self.looks_only = False  # the run going on must not click: Dry run or Guide (``begin_run``)
        self.task: Any = None  # the authorize of the task going on (``begin_run``)
        self.withheld = False  # this task's last call was not run, since the driver confirmed no reset
        self._newest: object | None = None  # the newest reset asked for: only it can confirm that the worker is a new one
        self._started = 0  # calls started in this worker, to tell whether one ran while a reset was under way
        self.idle = False  # the reset under way ends a worker no task used (driver_warm.py): the model is told nothing

    def set_reset(self, reset: Callable[[], Awaitable[Any]] | None) -> None:
        self._reset = reset

    async def reset(self) -> Any:
        """The driver's reset, as ``limited`` asks for it: a worker it reset is fresh, and the imports earlier calls
        made are gone from it (code_check.KNOWN), and so are the names they left (``kept``); one it did not confirm is
        said (``cleared_note``, ``told``).

        The reset counts as not confirmed from the moment it is asked for, so one that outlasts the bridge's wait
        (``RESET_WAIT``) is said and tried again before the next call, as a failed one is (review 12-18: it was
        neither). Only the newest reset asked for can confirm. A confirmation that comes after a call started meanwhile
        keeps KNOWN: that call's imports are in it, and the worker they were made in was not the one reset."""
        started = self._started
        asked = self._newest = object()
        self.unconfirmed, self._told_model, self._told_user = True, False, False
        try:
            result = await self._reset()
        except BaseException:
            self._not_confirmed()
            raise
        if getattr(result, "isError", None) is True:
            self._not_confirmed()
            return result
        if asked is not self._newest:
            return result  # an earlier reset, answered late: what ran since is for the newest one to end
        if self._started == started:
            from .code_check import KNOWN  # code_check imports this module

            KNOWN.clear()
            self.kept.clear()
            self.fresh = True
        self.unconfirmed = False
        return result

    @staticmethod
    def _not_confirmed() -> None:
        _LOG.warning("The driver did not confirm a reset of its worker: code of an earlier call may still run.")

    @property
    def started(self) -> int:
        """How many of the model's calls were started so far."""
        return self._started

    @property
    def clearing(self) -> bool:
        """Whether a clear is under way."""
        return self._clearing is not None and not self._clearing.done()

    async def cleared(self) -> None:
        """Wait for a clear under way, without ending it if the caller is cancelled."""
        if self.clearing:
            await asyncio.shield(self._clearing)

    @property
    def resets(self) -> Callable[[], Awaitable[Any]] | None:
        """What ``limited`` is given as its ``reset``: None when this worker has no way to reset."""
        return self.reset if self._reset is not None else None

    async def running(self, start: Callable[[], Awaitable[Any]]) -> Any:
        """Run one call in the worker, counted as under way until it ends; after a clear under way ends. In a run that
        must not click it is not run while the last reset is not confirmed (a ``Cut``)."""
        await self.cleared()
        if self.unconfirmed and not self.calls:
            await self.clear(again=True)  # the last reset failed: try once more before code runs in that worker
        self.withheld = self.unconfirmed and self.looks_only
        if self.withheld:
            return Cut(WITHHELD_SAID, started=False)
        self.calls += 1
        self._started += 1
        self.fresh = False
        try:
            return await start()
        finally:
            self.calls -= 1

    async def clear(self, again: bool = False, idle: bool = False) -> None:
        """Reset the worker unless a call is under way in it or nothing ran since its last reset (``again``: also
        then, after a reset that was not confirmed); one reset at a time, which a cancelled caller does not end.
        ``idle``: only the bridge's own connection was in it (driver_warm.py), so no result says it was cleared."""
        if self.calls or (self.fresh and not again) or self._reset is None:
            return
        if not self.clearing:
            self._clearing = asyncio.ensure_future(self._clear_once(idle))
        await asyncio.shield(self._clearing)

    async def _clear_once(self, idle: bool = False) -> None:
        self.idle = idle
        try:
            if await _reset(self.reset) and not self.unconfirmed and not idle:
                self._cleared = True
        finally:
            self.idle = False

    def cleared_note(self) -> str | None:
        """What the next call's result starts with after the worker was cleared between calls, or after a reset the
        driver did not confirm, once; else None."""
        if self.unconfirmed and not self._told_model:
            self._told_model = True
            return NOT_CLEARED_SAID
        if not self._cleared:
            return None
        self._cleared = False
        return CLEARED_SAID

    def told(self, summary: str) -> str:
        """The task's summary for the user, with a line when a reset was not confirmed, once."""
        if self.withheld:
            self.withheld, self._told_user = False, True
            return f"{summary}\n\n{WITHHELD_TOLD}" if summary else WITHHELD_TOLD
        if not self.unconfirmed or self._told_user:
            return summary
        self._told_user = True
        return f"{summary}\n\n{NOT_CLEARED_TOLD}" if summary else NOT_CLEARED_TOLD

    def clear_soon(self) -> None:
        """``clear`` without waiting for it, for a stop: the stop does not wait on the driver (it is logged if it
        fails, as any reset). The task is kept: the event loop keeps only weak references to tasks."""
        self._soon = asyncio.ensure_future(self.clear())


def begin_run(authorize: Any, worker: Worker) -> None:
    """Tell the worker whether this run may click, and judge its steps by the names the worker has. An authorize that
    knows neither (a stand-in) may click and keeps no names. A task may begin several runs, one for each instruction, with
    the same authorize: what it could not do is told at its end."""
    if authorize is not worker.task:
        worker.task, worker.withheld = authorize, False
    worker.looks_only = getattr(authorize, "looks_only", False)
    keep = getattr(authorize, "keep_names_in", None)
    if keep is not None:
        keep(worker.kept)


async def reset_when_held(authorize: Any, worker: Worker) -> None:
    """Clear the worker each time the run is paused or stopped (``Authorizer.held``), until it is stopped; run beside
    a run and cancelled with it. An authorize that cannot say (a stand-in) clears nothing."""
    held = getattr(authorize, "held", None)
    admitted = getattr(authorize, "admitted", None)
    if held is None:
        return
    while True:
        if await held() == "stop":
            worker.clear_soon()
            return
        await worker.clear()
        if admitted is None:
            return
        await admitted()
