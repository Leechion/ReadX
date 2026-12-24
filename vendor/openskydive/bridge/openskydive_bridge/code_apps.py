"""Which apps the input in a step's code goes to, and what it types, read from the code before it runs.

The gate judges a step by its words. For an app that runs what is typed into it as a command (runs_commands.py) the
question is another one: which app does this ``type_text`` reach? The model often opens the app in one call and types
in a later one that only names a variable (``app.element(7).press_key("Enter")``), so the names a run's calls leave
in the worker are kept here too.

This is not an interpreter. Every expression stands for the *set* of things it may be: an app by its selector, a
text, "some app" (``UNKNOWN``), "an app this code picks as it runs" (``UNNAMED``). A name holds what any assignment
that may have run gave it. Where the code cannot be read the set says so, and the caller asks. So it errs towards
asking, never towards an app's name that is not there.

A method taken from an object counts where it is taken, called or not (``send = app.type_text``), as in the gate; and
calling a function whose body holds input counts as input to the apps of that body and of its arguments.

app_bindings.py answers a narrower question for the element check, which element *number* a step acts on, and gives up
("unknown") as soon as a name may be two things. Here input that names no element counts too (``app.type_text``,
``computer.press_key``, a kept method), and what a name may be is worth keeping: any one of them may be a terminal.
"""

from __future__ import annotations

import ast
from dataclasses import dataclass
from typing import Callable, Iterable

from .gate import INPUT_METHODS

TYPES = frozenset({"type_text", "paste", "press_key"})
# Input that neither types nor presses anything in the app: where a pointer is, what has the focus, a window closed.
HARMLESS = frozenset({"scroll", "focus", "reopen", "close", "close_window", "release"})
# Where a held drag goes next. Its release drops there, so the move is what counts: one held through ``computer`` may
# end in any app, one an app began stays in that app's window.
MOVES = frozenset({"move_to", "move_and_observe"})
POINTS = frozenset(INPUT_METHODS) - TYPES - HARMLESS - MOVES

# These leave the keys in another place than before, though they send nothing themselves.
REFOCUS = frozenset({"focus", "reopen", "close", "close_window"})

MAX_TEXTS = 50  # texts one expression may be; past it the text counts as unreadable


@dataclass(frozen=True)
class App:
    """An app as the code gives it to ``computer.app``: a name, a bundle id or a path (a number is looked up)."""

    selector: str


@dataclass(frozen=True)
class _Text:
    value: str


@dataclass(frozen=True)
class _Number:
    value: int


@dataclass(frozen=True)
class _Element:
    """Beside its app: the element of it this is, by the number or name the code gives."""

    ref: object


@dataclass(frozen=True)
class _Input:
    """An input method kept in a name, or a function whose body holds input."""


@dataclass(frozen=True)
class _Mark:
    name: str


UNKNOWN = _Mark("an open app")  # an app the code reaches in a way that is not read here
UNNAMED = _Mark("an app chosen as the code runs")  # may be a closed one, which computer.app then opens
FRONT = _Mark("the app in front")  # keys through computer go there
_COMPUTER = _Mark("computer")
_HELD = _Mark("a drag held through computer")
_MAKES_APP = _Mark("computer.app")
_LISTS_APPS = _Mark("computer.list_apps")
_LISTS_WINDOWS = _Mark("computer.list_windows")
_COMPUTED = _Mark("a text made as the code runs")
_PUT = " put"  # no name in code: what the functions read so far put into lists and objects

Values = frozenset
_NONE: Values = frozenset()
_IS_APP = (UNKNOWN, UNNAMED)


def _apps(values: Iterable) -> Values:
    return frozenset(v for v in values if isinstance(v, App) or v in _IS_APP)


@dataclass
class Site:
    """One place in the code that sends input: the method, the apps it may reach, and the text or key it sends
    (None when the code does not show it)."""

    method: str
    apps: Values
    text: str | None
    element: int | None  # the element it acts on, as ``.element(7).click()``
    place: tuple[int, int]
    shared: bool = False  # through ``computer``: with the shared mouse, or to the app in front
    elements: Values = _NONE  # every element it may act on, also one a name holds
    window: object = None  # the window the call names; ``UNKNOWN`` when that is not a plain number
    plain: bool = False  # a left click, once


@dataclass
class Reading:
    code: str
    sites: list[Site]
    names: dict[str, Values]  # what each name holds once the code ran to its end
    any: dict[str, Values]  # what each name may hold if it stopped anywhere
    named: Values = _NONE  # every app the code has in hand, whether or not input is sent through it
    refocuses: bool = False  # it may move the focus or close something
    holders: frozenset[str] = frozenset()  # names that may stand for a list or an object others hold too


class CodeApps:
    """The names one run's calls left in the driver's worker, and each new call read with them."""

    def __init__(self) -> None:
        self._names: dict[str, Values] = {}
        self._holders: frozenset[str] = frozenset()
        self._ran: Reading | None = None

    def read(self, code: str, name_of: Callable[[int], str | None] = lambda number: None) -> Reading:
        """``name_of``: the app a number of the driver's stands for, None when no app list showed it."""
        try:
            tree = ast.parse(code)
            return _Reader(self._names, name_of, self._holders).run(tree, code)
        except (SyntaxError, ValueError, RecursionError, MemoryError):
            # Python does not run most of these either; should the worker's Python do so, the input goes to some app.
            methods = [m for m in INPUT_METHODS if m in code and m not in HARMLESS]
            sites = [Site(m, frozenset({UNNAMED}), None, None, (0, 0)) for m in methods]
            return Reading(code, sites, dict(self._names), dict(self._names), frozenset({UNNAMED}), True,
                           self._holders)

    def left_before(self, names: Iterable[str]) -> None:
        """Names from before this run that may hold an input method of some app. One this run gave itself is known."""
        self._names = dict.fromkeys(names, frozenset({_Input(), UNKNOWN})) | self._names

    def allowed(self, reading: Reading) -> None:
        """The step may run now: from here on its names may hold what it gives them."""
        self._ran = reading
        self._holders = reading.holders
        self._names = _both(self._names, _opened(reading.any))

    def ran(self, code: str, whole: bool) -> None:
        """This code ended; ``whole``: it ran to its end, so what its last lines left is what the names hold."""
        if self._ran is None or self._ran.code != code:
            return
        ran, self._ran = self._ran, None
        if whole:
            self._names = _opened(ran.names)


def _opened(names: dict[str, Values]) -> dict[str, Values]:
    """An app picked as the code ran is open once it ran. Not one a kept function or method still has to pick."""
    return {name: frozenset(UNKNOWN if v == UNNAMED else v for v in values)
            if not values & {_Input(), _MAKES_APP, _LISTS_APPS} else values for name, values in names.items()}


def _both(a: dict[str, Values], b: dict[str, Values]) -> dict[str, Values]:
    return {name: a.get(name, _NONE) | b.get(name, _NONE) for name in a.keys() | b.keys()}


class _Reader:
    def __init__(self, names: dict[str, Values], name_of: Callable[[int], str | None],
                 holders: frozenset[str] = frozenset()) -> None:
        self.name_of = name_of
        self.holders = set(holders)
        self.refocuses = False
        self.env = dict(names)
        self.ever = dict(names)
        self.sites: dict[tuple[int, str], Site] = {}
        self.functions: list[ast.AST] = []
        self.in_play: Values = _NONE  # every app the code names, for a function's parameters
        self.module: dict[str, Values] | None = None  # inside a function: the names outside it

    def run(self, tree: ast.Module, code: str) -> Reading:
        self.block(tree.body, sure=True)
        # A function may run after names it uses were given again: read its body once more with all they ever held.
        for _ in range(2):
            for function in list(self.functions):
                self.function(function, final=True)
        return Reading(code, sorted(self.sites.values(), key=lambda s: s.place), self.env,
                       _both(self.env, self.ever), self.in_play, self.refocuses, frozenset(self.holders))

    # --- statements

    def block(self, body: list[ast.stmt], sure: bool) -> None:
        for statement in body:
            self.statement(statement, sure)

    def statement(self, node: ast.stmt, sure: bool) -> None:
        match node:
            case ast.Assign(targets=targets, value=value):
                values = self.value(value)
                for target in targets:
                    self.bind(target, values, sure, value)
            case ast.AnnAssign(target=target, value=value):
                if value is not None:
                    self.bind(target, self.value(value), sure, value)
            case ast.AugAssign(target=target, value=value):
                added = self.value(value)
                if isinstance(target, ast.Name):
                    self.bind_name(target.id, _apps(added) | {_COMPUTED}, False, _may_hold(value))
                else:
                    self.bind(target, _apps(added) | {_COMPUTED}, False, None)
                if not isinstance(target, ast.Name) or target.id in self.holders:
                    self.put(added)  # ``a += [x]`` changes the list, for every name it has
            case ast.For(target=target, iter=source, body=body, orelse=orelse) | \
                    ast.AsyncFor(target=target, iter=source, body=body, orelse=orelse):
                single = (isinstance(source, (ast.List, ast.Tuple, ast.Set)) and source.elts
                          and not any(map(_may_hold, source.elts)))
                self.bind(target, self.value(source), False, source.elts[0] if single else None)
                self.repeat(body)
                self.block(orelse, False)
            case ast.While(test=test, body=body, orelse=orelse):
                self.value(test)
                self.repeat(body, test)
                self.block(orelse, False)
            case ast.If(test=test, body=body, orelse=orelse):
                self.value(test)
                self.block(body, False)
                self.block(orelse, False)
            case ast.With(items=items, body=body) | ast.AsyncWith(items=items, body=body):
                for item in items:
                    values = self.value(item.context_expr)
                    if item.optional_vars is not None:
                        self.bind(item.optional_vars, values, sure, None)
                self.block(body, False)
            case ast.Try() | ast.TryStar():
                # Any part of it may run after any other part stopped.
                for _ in range(2):
                    self.block(node.body, False)
                    for handler in node.handlers:
                        self.block(handler.body, False)
                    self.block(node.orelse, False)
                    self.block(node.finalbody, False)
            case ast.Match(subject=subject, cases=cases):
                values = self.value(subject)
                for case in cases:
                    for part in ast.walk(case.pattern):
                        name = getattr(part, "name", None) or getattr(part, "rest", None)
                        if isinstance(name, str):
                            self.bind_name(name, values, False)
                    if case.guard is not None:
                        self.value(case.guard)
                    self.block(case.body, False)
            case ast.FunctionDef(name=name) | ast.AsyncFunctionDef(name=name) | ast.ClassDef(name=name):
                for part in node.decorator_list:
                    self.value(part)
                self.functions.append(node)
                self.bind_name(name, self.function(node), sure, holds=isinstance(node, ast.ClassDef))
            case ast.Global(names=names) | ast.Nonlocal(names=names):
                pass  # every name a function gives a value counts as given outside it too (see ``function``)
            case ast.Delete():
                pass
            case ast.ImportFrom(names=names):
                if any(one.name in _ADDS or one.name == "*" for one in names):
                    self.puts_unseen()
            case _:
                for part in ast.iter_child_nodes(node):
                    if isinstance(part, ast.expr):
                        self.value(part)

    def repeat(self, body: list[ast.stmt], test: ast.expr | None = None) -> None:
        """A loop's body: read until no name gains a value (a name given late in one round is used in the next)."""
        for _ in range(8):
            before = dict(self.env)
            self.block(body, False)
            if test is not None:
                self.value(test)
            if self.env == before:
                return

    def function(self, node: ast.AST, final: bool = False) -> Values:
        """What calling it may give, marked when its body holds input. Its parameters may be any app in play."""
        sites, outside, module = dict(self.sites), self.env, self.module
        if final:
            self.sites = {}
        found_before = set(self.sites)
        self.module = outside if module is None else module
        self.env = dict(self.ever) if final else {**self.ever, **self.env}
        arguments = getattr(node, "args", None)
        if isinstance(arguments, ast.arguments):
            every = [*arguments.posonlyargs, *arguments.args, *arguments.kwonlyargs]
            # A parameter left out has its default, which is read where the function is made.
            defaults = self.union(d for d in [*arguments.defaults, *arguments.kw_defaults] if d is not None)
            for one in [*every, *(a for a in (arguments.vararg, arguments.kwarg) if a is not None)]:
                self.env[one.arg] = self.in_play | defaults | {UNKNOWN, _COMPUTED}
                self.holders.add(one.arg)
        given: Values = _NONE
        if isinstance(node, ast.Lambda):
            given = self.value(node.body)
        else:
            self.block(node.body, False)
            for part in ast.walk(node):
                if isinstance(part, (ast.Return, ast.Yield, ast.YieldFrom)) and part.value is not None:
                    given |= self.value(part.value)
        if UNNAMED in given:  # it still picks an app at each call: a kept one is no app that is open by now
            given |= {_MAKES_APP}
        found = {key: site for key, site in self.sites.items() if key not in found_before or final}
        inner = frozenset(app for site in found.values() for app in site.apps)
        self.env, self.module = outside, module
        if final:
            for key, site in found.items():
                sites[key] = _merged(sites.get(key), site)
            self.sites = sites
        name = getattr(node, "name", None)
        values = given | (_input_to(inner) if found else _NONE)
        if final and name:
            self.bind_name(name, values, False, holds=False)
        return values

    def bind(self, target: ast.expr, values: Values, sure: bool, source: ast.expr | None) -> None:
        match target:
            case ast.Name(id=name):
                self.bind_name(name, values, sure, source is None or _may_hold(source))
            case ast.Tuple(elts=parts) | ast.List(elts=parts):
                same = (isinstance(source, (ast.Tuple, ast.List)) and len(source.elts) == len(parts)
                        and not any(isinstance(p, ast.Starred) for p in [*parts, *source.elts]))
                for index, part in enumerate(parts):
                    one = source.elts[index] if same else None
                    self.bind(part, self.value(one) if one is not None else values, sure, one)
            case ast.Starred(value=inner):
                self.bind(inner, values, sure, None)
            case ast.Attribute(value=inner) | ast.Subscript(value=inner):
                self.value(target)
                root = _root(inner)
                if root is not None:
                    self.bind_name(root, values, False)
                self.put(values)

    def put(self, values: Values) -> None:
        """Something is put into a list or an object. Any name that may hold one may be another name of the same."""
        if self.module is not None:  # in a function, which may do it again at each later call
            self.bind_name(_PUT, values, False, holds=False)
        for name in self.holders & self.env.keys():
            self.bind_name(name, values, False)

    def puts_unseen(self) -> None:
        """A way to put things into a list is kept under a name or handed on. From here on any call may use it."""
        self.bind_name(_PUT, frozenset({_COMPUTED}), False, holds=False)

    def bind_name(self, name: str, values: Values, sure: bool, holds: bool = True) -> None:
        if holds:
            self.holders.add(name)
        self.env[name] = values if sure else self.env.get(name, _NONE) | values
        self.ever[name] = self.ever.get(name, _NONE) | values
        if self.module is not None:  # inside a function, which may say ``global``
            self.module[name] = self.module.get(name, _NONE) | values

    # --- expressions

    def value(self, node: ast.expr) -> Values:
        values = self._value(node)
        self.in_play |= _apps(values)
        texts = sum(isinstance(v, _Text) for v in values)
        if texts > MAX_TEXTS:
            # Kept as "made as the code runs": an app named by one of so many texts counts as unnamed.
            values = frozenset(v for v in values if not isinstance(v, _Text)) | {_COMPUTED}
        return values

    def _value(self, node: ast.expr) -> Values:
        match node:
            case ast.Constant(value=str() as text):
                return frozenset({_Text(text)})
            case ast.Constant(value=int() as number) if not isinstance(number, bool):
                return frozenset({_Number(number)})
            case ast.Constant():
                return _NONE
            case ast.Name(id=name):
                values = self.env.get(name)
                if values is None and name in ("computer", "Computer"):
                    return frozenset({_COMPUTER})
                values = values if values is not None else _NONE
                if _Input() in values:  # an input method or a function with input in it, used here
                    self.site(node, "type_text", _apps(values) | (values & {FRONT}), None, None)
                return values
            case ast.Attribute(value=inner, attr=attribute):
                return self.attribute(node, self.value(inner), attribute, inner, None)
            case ast.Call():
                return self.call(node)
            case ast.Lambda():
                self.functions.append(node)
                return self.function(node)
            case ast.NamedExpr(target=target, value=value):
                values = self.value(value)
                self.bind(target, values, False, value)
                return values
            case ast.ListComp() | ast.SetComp() | ast.GeneratorExp() | ast.DictComp():
                return self.comprehension(node)
            case ast.IfExp(test=test, body=body, orelse=orelse):
                self.value(test)
                return self.value(body) | self.value(orelse)
            case ast.Dict(keys=keys, values=held):
                # Going through a dict gives its keys, so what it holds may be either.
                return self.union(key for key in keys if key is not None) | self.union(held)
            case ast.Subscript(value=inner, slice=index):
                self.value(index)
                values = self.value(inner)
                # A slice of one text is another text; an item of a list of texts is one of them.
                return values | {_COMPUTED} if isinstance(index, ast.Slice) and _has_text(values) else values
            case ast.Compare():
                self.union(ast.iter_child_nodes(node))
                return _NONE
            case ast.Slice():
                self.union(ast.iter_child_nodes(node))
                return _NONE
            case ast.BoolOp(values=held) | ast.List(elts=held) | ast.Tuple(elts=held) | ast.Set(elts=held):
                return self.union(held)
            case ast.Starred(value=inner) | ast.Await(value=inner):
                return self.value(inner)
            case _:  # an f-string, "a" + "b", …: apps in it stay, a text is another text now
                return _computed(self.union(ast.iter_child_nodes(node)))

    def union(self, nodes: Iterable[ast.AST]) -> Values:
        values: Values = _NONE
        for node in nodes:
            if isinstance(node, ast.expr):
                values |= self.value(node)
        return values

    def comprehension(self, node) -> Values:
        """Read as the loop it is, until no name gains a value. What it leaves in a name or a list stays."""
        values: Values = _NONE
        for _ in range(8):
            before = dict(self.env)
            for part in node.generators:
                self.bind(part.target, self.value(part.iter), False, None)
                for test in part.ifs:
                    self.value(test)
            values |= self.union([node.key, node.value]) if isinstance(node, ast.DictComp) else self.value(node.elt)
            if self.env == before:
                break
        return values

    def attribute(self, node: ast.expr, base: Values, name: str, inner: ast.expr, call: ast.Call | None) -> Values:
        self.refocuses = self.refocuses or name in REFOCUS
        if name in _ADDS and call is None:
            self.puts_unseen()
        if name in MOVES:
            self.move(node, base, name, inner, call)
            return _input_to(_apps(base))
        if name in TYPES or name in POINTS:
            self.input(node, base, name, inner, call)
            return _input_to(_apps(base) | ({FRONT} if _COMPUTER in base and name in TYPES else _NONE))
        if _COMPUTER in base:
            special = {"app": _MAKES_APP, "list_apps": _LISTS_APPS, "list_windows": _LISTS_WINDOWS}.get(name)
            if special is not None:
                return frozenset({special}) | _apps(base)
        return _computed(base - {_Input(), _COMPUTER, _MAKES_APP, FRONT})

    def move(self, node: ast.expr, base: Values, method: str, inner: ast.expr, call: ast.Call | None) -> None:
        if _HELD not in base and _only_apps(base):
            return  # held by one app, in its window
        targets = [self.value(a) for a in call.args[:1]] if call is not None else []
        targets += [self.value(k.value) for k in call.keywords if k.arg == "target"] if call is not None else []
        self.site(node, method, _each_told(targets), None, None, True)

    def input(self, node: ast.expr, base: Values, method: str, inner: ast.expr, call: ast.Call | None) -> None:
        given: Values = _NONE
        text = pointed = None
        if call is not None:
            text = self.text(method, call)
            # computer.click(target=...); the text itself, read from another app, is no target.
            aims = _arguments(call) if method in POINTS else [
                k.value for k in call.keywords if k.arg not in ("text", "key")]
            aimed = self.union(aims)
            given = _apps(aimed)
            if _COMPUTER in base and method == "click":  # its target is where the element is
                pointed = _one_element(aimed)
        apps = _apps(base) | given
        if _COMPUTER in base and method in ("drag", "drag_point"):  # from one app to another: both ends count
            apps |= _each_told([self.value(a) for a in _arguments(call)] if call is not None else [])
        if _COMPUTER in base and method in TYPES:
            apps |= {FRONT}
        if not apps:
            apps = frozenset({UNKNOWN})  # an object not followed here: a name from before this run, say
        elements = frozenset(v for v in base if isinstance(v, _Element))
        window = next((k.value for k in call.keywords if k.arg == "window"), None) if call is not None else None
        self.site(node, method, apps, text, pointed or _element_of(inner), _COMPUTER in base, elements,
                  window.value if isinstance(window, ast.Constant) else UNKNOWN if window is not None else None,
                  call is not None and _plain_click(call))

    def text(self, method: str, call: ast.Call) -> str | None:
        if method not in TYPES or any(isinstance(a, ast.Starred) for a in call.args):
            return None
        named = (k.value for k in call.keywords if k.arg in ("text", "key"))
        written = call.args[0] if call.args else next(named, None)
        values = self.value(written) if written is not None else _NONE
        texts = [v.value for v in values if isinstance(v, _Text)]
        return texts[0] if len(values) == 1 and texts else None

    def site(self, node: ast.AST, method: str, apps: Values, text: str | None, element: int | None,
             shared: bool = False, elements: Values = _NONE, window: object = None, plain: bool = False) -> None:
        place = (getattr(node, "end_lineno", 0) or 0, getattr(node, "end_col_offset", 0) or 0)
        new = Site(method, apps, text, element, place, shared, elements, window, plain)
        key = (id(node), method)
        self.sites[key] = _merged(self.sites.get(key), new)

    def call(self, node: ast.Call) -> Values:
        function = node.func
        if isinstance(function, ast.Attribute):
            base = self.value(function.value)
            what = self.attribute(function, base, function.attr, function.value, node)
        elif isinstance(function, ast.Name) and function.id in ("getattr", "methodcaller") and node.args:
            return self.looked_up(node)
        else:
            base, what = _NONE, self.value(function)
        given = self.union(_arguments(node))
        if (put := self.env.get(_PUT)) or isinstance(function, ast.Name) and function.id == "setattr":
            self.put(given | (put or _NONE))  # a function of the code's own may put its arguments anywhere
        if _Input() in what and not isinstance(function, ast.Attribute):  # a kept method, or a function with input
            self.site(function, "type_text", _apps(what) | (what & {FRONT}) | _apps(given), None, None)
        if _MAKES_APP in what:
            return self.app(node) | _apps(what)
        if _LISTS_WINDOWS in what or _LISTS_APPS in what:
            named = next((k.value for k in node.keywords if k.arg == "app_name"), None)
            if named is not None:
                return self.selected(self.value(named))
            return frozenset({UNKNOWN if _LISTS_WINDOWS in what else UNNAMED})
        if _Input() in what:
            if isinstance(function, ast.Attribute) and function.attr == "begin_drag" and _COMPUTER in base:
                return _apps(given) | {_HELD}
            return _apps(what) | _apps(given)  # what it answers with (an element, a result) belongs to that app
        if isinstance(function, ast.Attribute) and function.attr == "element" and _only_apps(base):
            # An app's element is in that app, whichever number it has.
            ref = ast.unparse(node.args[0]) if node.args else None
            return frozenset(v for v in base if isinstance(v, App)) | {_Element(ref)}
        if isinstance(function, ast.Attribute) and function.attr in _ADDS:
            if root := _root(function.value):
                self.bind_name(root, given, False)
            self.put(given)
        return _computed(what) | _apps(given)

    def looked_up(self, node: ast.Call) -> Values:
        """``getattr(obj, "name")``, or a name made as the code runs, which may be any method."""
        held = [self.value(argument) for argument in _arguments(node)]
        base = held[0] if held else _NONE
        name = node.args[1] if len(node.args) > 1 else None
        if isinstance(name, ast.Constant) and isinstance(name.value, str):
            return self.attribute(node, base, name.value, node.args[0], None)
        self.puts_unseen()
        apps = _apps(frozenset().union(*held)) | ({FRONT} if _COMPUTER in base else _NONE) or frozenset({UNKNOWN})
        self.site(node, "type_text", apps, None, None)
        return _input_to(apps)

    def app(self, node: ast.Call) -> Values:
        """What ``computer.app(...)`` may be."""
        if any(isinstance(a, ast.Starred) for a in node.args) or any(k.arg is None for k in node.keywords):
            return frozenset({UNNAMED})
        named = {k.arg: k.value for k in node.keywords}
        given = node.args[0] if node.args else named.get("selector", named.get("name"))
        if given is None:  # by a window's title: an open app
            return frozenset({UNKNOWN if "window_title" in named else UNNAMED})
        return self.selected(self.value(given))

    def selected(self, values: Values) -> Values:
        apps = {App(v.value) for v in values if isinstance(v, _Text)} | _apps(values)
        for number in (v.value for v in values if isinstance(v, _Number)):
            name = self.name_of(number)
            apps.add(App(name) if name else UNNAMED)
        read = all(isinstance(v, (_Text, _Number, App)) or v in _IS_APP for v in values)
        return frozenset(apps) if apps and read else frozenset(apps) | {UNNAMED}


# What puts a value into a container: the methods of Python's own, and the functions of heapq and bisect.
_ADDS = frozenset({
    "append", "appendleft", "add", "insert", "extend", "extendleft", "update", "symmetric_difference_update", "subtract",
    "setdefault", "put", "__setitem__", "__setattr__", "__init__", "__iadd__", "__ior__", "__ixor__", "heappush",
    "heappushpop", "heapreplace", "insort", "insort_left", "insort_right"})


def _merged(old: Site | None, new: Site) -> Site:
    if old is None:
        return new
    text = new.text if old.text == new.text else None
    window = new.window if old.window == new.window else UNKNOWN
    return Site(new.method, old.apps | new.apps, text, new.element, new.place, new.shared,
                old.elements | new.elements, window, old.plain and new.plain)


def _only_apps(values: Values) -> bool:
    """Whether these are apps the code names, or elements of them, and nothing else."""
    return bool(_apps(values)) and all(isinstance(v, (App, _Element)) for v in values)


def _plain_click(call: ast.Call) -> bool:
    """A left click, once. A right or middle one pastes in many terminals; an option made as the code runs may be one."""
    named = [k.value for k in call.keywords if k.arg not in ("at", "target", "window", "force_pointer")]
    options = [*call.args, *named]
    return all(isinstance(one, ast.Constant) and one.value in ("left", None) for one in options)


def _may_hold(node: ast.expr) -> bool:
    """Whether this may give a list or an object that something can be put into later, through another name too."""
    if isinstance(node, ast.Call):
        function = node.func
        return not (isinstance(function, ast.Attribute) and function.attr in ("app", "element", "read", "point")
                    or isinstance(function, ast.Name) and function.id in ("range", "str", "int", "len", "enumerate"))
    if isinstance(node, ast.IfExp):
        return _may_hold(node.body) or _may_hold(node.orelse)
    return not isinstance(node, (ast.Constant, ast.JoinedStr, ast.Compare))


def _each_told(targets: list[Values]) -> Values:
    """The apps these places are in; a place whose app the code does not name may be in any open one."""
    apps = [_apps(target) or frozenset({UNKNOWN}) for target in targets]
    return frozenset().union(*apps) if apps else frozenset({UNKNOWN})


def _input_to(apps: Values) -> Values:
    return frozenset(apps) | {_Input()}


def _has_text(values: Values) -> bool:
    return any(isinstance(v, _Text) for v in values)


def _computed(values: Values) -> Values:
    """What an operation on these gives: their apps stay, a text or a number is another one now."""
    kept = frozenset(v for v in values if not isinstance(v, (_Text, _Number)))
    return kept | {_COMPUTED} if kept != values else kept


def _arguments(call: ast.Call) -> list[ast.expr]:
    return [*call.args, *(keyword.value for keyword in call.keywords)]


def _root(node: ast.expr) -> str | None:
    while isinstance(node, (ast.Attribute, ast.Subscript, ast.Call)):
        node = node.func if isinstance(node, ast.Call) else node.value
    return node.id if isinstance(node, ast.Name) and node.id != "computer" else None


def _one_element(values: Values) -> int | None:
    """The number of the only element these may be, of one app."""
    refs = [v.ref for v in values if isinstance(v, _Element)]
    one = len(refs) == 1 and len(_apps(values)) == 1 and isinstance(refs[0], str) and refs[0].isdecimal()
    return int(refs[0]) if one else None


def _element_of(node: ast.expr) -> int | None:
    match node:
        case ast.Call(func=ast.Attribute(attr="element"), args=[ast.Constant(value=int() as number)]):
            return number
    return None
