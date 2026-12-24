"""The names a driver's worker keeps between calls that may be able to send input.

``press = app.element(5).click`` in one call lets ``press()`` in the next one click. Which name got the method is not
followed: a value can go through lists, functions, exceptions and aliases. From the first call that takes an input method
without calling it, or defines code that uses one later, every name the worker has counts, until the worker is reset. Left
out are names that hold only what they were given by ``computer`` for looking (``app = computer.app("Mail")``,
``text = app.read().text``), a plain number or text, or an import.
"""

import ast
import builtins
import symtable
from collections.abc import Iterator
from typing import NamedTuple

from .gate import input_taken

# What a chain from ``computer`` may go through and still give a handle, a read or its text: nothing that can hold a method.
_LOOKS = frozenset(("app", "element", "window", "point", "read", "read_text", "text", "screenshot"))
_DEFINITIONS = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
_COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
_DEFERRED = (*_DEFINITIONS, ast.Lambda, ast.GeneratorExp)


class StoredStep(NamedTuple):
    """A step that left input for later: what the app showed on the controls it names, and the check that let it pass."""
    code: str
    labels: str
    check: object


class KeptNames:
    """One worker's names. ``clear`` when, and only when, the driver confirms that it reset that worker."""

    def __init__(self) -> None:
        self._allowed: StoredStep | None = None  # the step allowed last: a reset under way does not undo that
        self.clear()

    def clear(self) -> None:
        self._names: set[str] = set()  # every name calls used or bound
        self._other: set[str] = set()  # the ones bound to something else than a look, a plain value or an import
        self._plain: set[str] = {"computer"}
        self._imported: set[str] = set()
        self._attributes_set = False  # an object was given an attribute: any of them may hold a method now
        self._may_send: set[str] = set()
        self.stored: list[StoredStep] = []

    @property
    def may_send(self) -> frozenset[str]:
        return frozenset(self._may_send)

    def used_by(self, code: str) -> bool:
        """Whether the code uses one of these names, other than one it first gives a value of its own."""
        if not self._may_send:
            return False
        tree = _parsed(code)
        if tree is None:
            return True
        return any(name in self._may_send for name in _used(tree.body))

    def allow(self, step: StoredStep) -> None:
        """Note a step that was just allowed, with what it was allowed with."""
        self._allowed = step
        self.note(step.code)

    def note(self, code: str) -> None:
        """What this call leaves in the worker. Called for every call that may run, before it does."""
        tree = _parsed(code)
        if tree is None:
            return
        sends_later = self.used_by(code) or _leaves_input(tree)
        self._names |= _globals(code)
        before = None
        while before != self._other:  # a name copied from another one is as plain as that one is in the end
            before = set(self._other)
            self._bind(tree)
        if sends_later:
            exempt = set() if self._attributes_set else (self._plain | self._imported) - self._other
            self._may_send |= {name for name in self._names - exempt if name in self._other or not hasattr(builtins, name)}
        if _leaves_input(tree):
            self._store(code)

    def _store(self, code: str) -> None:
        step = self._allowed if self._allowed and self._allowed.code == code else StoredStep(code, "", None)
        if step not in self.stored:
            self.stored.append(step)

    def _bind(self, tree: ast.Module) -> None:
        for name, value in _bindings(tree):
            (self._plain if value is not None and self._is_plain(value) else self._other).add(name)
        for node in ast.walk(tree):
            if isinstance(node, ast.alias):
                self._imported.add((node.asname or node.name).split(".")[0])
            elif isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Store):
                self._attributes_set = True

    def _is_plain(self, value: ast.AST) -> bool:
        """Whether the value is a number, a text, or a chain of looks that starts at ``computer`` or a name for one. What
        an imported name makes is not: ``deque([app.click])`` holds what it is given."""
        if isinstance(value, (ast.Constant, ast.JoinedStr)):
            return True
        while isinstance(value, (ast.Attribute, ast.Call)):
            if isinstance(value, ast.Attribute) and value.attr not in _LOOKS:
                return False
            value = value.value if isinstance(value, ast.Attribute) else value.func
        return isinstance(value, ast.Name) and value.id in self._plain - self._other - self._imported


def _parsed(code: str) -> ast.Module | None:
    """The code's syntax tree; None for code that Python would not run at all."""
    try:
        symtable.symtable(code, "<step>", "exec")  # finds what the parser lets through: def f(a, a)
        return ast.parse(code)
    except (SyntaxError, ValueError):
        return None


def _bindings(tree: ast.Module) -> Iterator[tuple[str, ast.AST | None]]:
    """Each name the code binds, with its value where a plain assignment gives it one."""
    values = {id(target): node.value for node in ast.walk(tree) if isinstance(node, ast.Assign) for target in node.targets}
    for name in _outer_names(tree):
        if isinstance(name.ctx, ast.Store):
            yield name.id, values.get(id(name))
    for node in ast.walk(tree):
        match node:
            case ast.MatchMapping(rest=str(name)):
                yield name, None
            case ast.FunctionDef(name=str(name)) | ast.AsyncFunctionDef(name=str(name)) | ast.ClassDef(name=str(name)):
                yield name, None
            case ast.ExceptHandler(name=str(name)) | ast.MatchAs(name=str(name)) | ast.MatchStar(name=str(name)):
                yield name, None


def _outer_names(node: ast.AST, own: frozenset[str] = frozenset()) -> Iterator[ast.Name]:
    """Every name under ``node`` but the ones a comprehension binds for itself (``w`` in ``[w for w in rows]``)."""
    if isinstance(node, ast.Name):
        if node.id not in own:
            yield node
        return
    first = None
    if isinstance(node, _COMPREHENSIONS):
        first = node.generators[0].iter  # read before the comprehension's own names exist
        yield from _outer_names(first, own)
        own |= {name.id for part in node.generators for name in ast.walk(part.target) if isinstance(name, ast.Name)
                and isinstance(name.ctx, ast.Store)}
    for child in _children(node):
        if child is not first:
            yield from _outer_names(child, own)


def _children(node: ast.AST) -> Iterator[ast.AST]:
    for child in ast.iter_child_nodes(node):
        if isinstance(child, ast.comprehension):
            yield from ast.iter_child_nodes(child)
        else:
            yield child


def _leaves_input(tree: ast.Module) -> bool:
    """Whether the code takes an input method without calling it there, starts a drag, or defines code that uses one later."""
    called = {id(node.func) for node in ast.walk(tree) if isinstance(node, ast.Call)}
    if any(id(method) not in called or not isinstance(method, ast.Attribute) or method.attr == "begin_drag"
           for method in input_taken(tree)):
        return True
    return any(True for node in ast.walk(tree) if isinstance(node, _DEFERRED) for _ in input_taken(node))


def _globals(code: str) -> set[str]:
    """The worker's names the code uses or binds: not the parameters and names of its own functions."""
    tables = [symtable.symtable(code, "<step>", "exec")]
    names = {symbol.get_name() for symbol in tables[0].get_symbols()}
    while tables:
        table = tables.pop()
        names |= {symbol.get_name() for symbol in table.get_symbols() if symbol.is_global()}
        tables += table.get_children()
    return names


def _used(body: list[ast.stmt]) -> Iterator[str]:
    """The names the statements read, other than those an earlier one of them set for certain."""
    own: set[str] = set()
    for statement in body:
        yield from _loaded(statement) - own
        if isinstance(statement, ast.Assign):
            own |= {name for target in statement.targets for name in _stored(target)}
        elif isinstance(statement, ast.FunctionDef):
            own.add(statement.name)


def read_first(tree: ast.Module, code: str) -> set[str]:
    """The worker's names that the code may read before it gives them a value of its own: an earlier call's value."""
    return set(_used(tree.body)) & _globals(code)


def _loaded(statement: ast.stmt) -> set[str]:
    match statement:
        case ast.For(target=target, iter=given, body=body, orelse=orelse):
            inside = set().union(*map(_loaded, body)) - _stored(target)
            return _names(given, ast.Load) | _names(target, ast.Load) | inside | set().union(*map(_loaded, orelse))
        case ast.AugAssign(target=ast.Name(id=name)):
            return _names(statement, ast.Load) | {name}
    return _names(statement, ast.Load)


def _names(tree: ast.AST, context: type[ast.expr_context]) -> set[str]:
    return {name.id for name in _outer_names(tree) if isinstance(name.ctx, context)}


def _stored(target: ast.AST) -> set[str]:
    return _names(target, ast.Store)
