"""Which element numbers a computer_use call may act on, when the call does not write them in ``element`` itself.

The gate judges a button by the words the app showed on its number (element_labels.py), so it has to know the number
also when the call does not write it in ``element``. Here the numbers are found where the code says them. Where only
the running code knows them, ``known`` is False, and the Authorizer has the model write the number out instead.

The order of the statements is not followed inside a call: a name stands for everything the call gives it. So this may
find a number too many, which can ask one question too many, but does not take a value it cannot follow for a known one.
"""

import ast
from collections.abc import Iterable
from typing import NamedTuple

from .app_bindings import FILL, resolve
from .kept_names import read_first

MAX_NUMBERS = 5_000
_PASS_ON = frozenset({"list", "tuple", "set", "frozenset", "sorted", "reversed", "iter", "next", "min", "max", "dict", "zip"})
_READ_FROM = frozenset({"items", "values", "keys", "get", "copy"})
_CONTAINERS = (ast.List, ast.Tuple, ast.Set, ast.Dict, ast.ListComp, ast.SetComp, ast.DictComp)


class Numbers(NamedTuple):
    exact: tuple[int, ...]  # elements the call acts on, followed in the order it runs (app_bindings)
    possible: frozenset[int]  # every number an ``element`` of the call may be given
    known: bool  # whether that is all of them


class _Unknown(Exception):
    """A value only the running code knows."""


def element_numbers(code: str, names: dict | None = None) -> Numbers:
    """The numbers of this code's elements, given the names earlier calls of the driver session left."""
    names = names or {}
    resolved = resolve(code, names)
    exact = tuple(dict.fromkeys(element.number for element in resolved.elements))
    try:
        values = _Values(ast.parse(code), code, names)
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        return Numbers(exact, frozenset(exact), True)  # not run by Python, or judged by its text (element_labels.py)
    possible, known = set(exact), not resolved.earlier
    for target in values.targets:
        try:
            possible |= values.of(target)
        except (_Unknown, RecursionError):
            known = False
    return Numbers(exact, frozenset(possible), known)


class _Values:
    """The numbers each expression of one call may give, or hold."""

    def __init__(self, tree: ast.Module, code: str, names: dict):
        self._nodes = list(ast.walk(tree))
        self._names = names
        self._first = read_first(tree, code)  # names read before this call surely gives them a value of its own
        self._given: dict[str, list[ast.expr | None]] = {}  # each name's values; None: one this does not follow
        self._filled: list[ast.expr | None] = []  # what is put into any list, set or dict after it is made
        self._looped: set[str] = set()  # names that only ever stand for the items of what a loop goes through
        self._seen: dict[str, frozenset[int] | None] = {}
        self._bind_all()
        self.targets = self._targets()

    def _targets(self) -> list[ast.expr | None]:
        calls = {id(node.func): node for node in self._nodes if isinstance(node, ast.Call)}
        found: list[ast.expr | None] = []
        for node in self._nodes:
            if isinstance(node, ast.Attribute) and node.attr == "element":
                call = calls.get(id(node))
                given = [*call.args, *(k.value for k in call.keywords if k.arg in ("target", None))] if call else []
                spread = call is not None and any(k.arg is None for k in call.keywords)
                found.append(given[0] if given and not spread else None)
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "getattr":
                match node.args:
                    case [_, ast.Constant(value=str(name)), *_] if name != "element":
                        pass
                    case _:
                        found.append(None)
        return found

    # ---- what the code gives each name --------------------------------------------------------------------------

    def _bind_all(self) -> None:
        followed: set[int] = set()
        own = {*self._names, *(node.id for node in self._nodes if isinstance(node, ast.Name)
                               and isinstance(node.ctx, ast.Store)),
               *(node.name for node in self._nodes if isinstance(node, ast.FunctionDef))}

        def bind(target: ast.AST, value: ast.expr | None) -> None:
            match target:
                case ast.Name(id=name):
                    followed.add(id(target))
                    self._given.setdefault(name, []).append(value)
                case ast.Tuple(elts=parts) | ast.List(elts=parts):
                    match value:  # ``for i, n in enumerate(numbers)``: the count is not one of the numbers
                        case ast.Call(func=ast.Name(id="enumerate"), args=[inner, *_]) if (
                                len(parts) == 2 and "enumerate" not in own):
                            bind(parts[0], None)
                            bind(parts[1], inner)
                        case _:
                            for part in parts:
                                bind(part, value)
                case ast.Starred(value=inner):
                    bind(inner, value)
                case ast.Subscript() | ast.Attribute():
                    self._filled.append(value)

        functions: dict[str, ast.FunctionDef] = {}
        loops, others = set(), set()
        called = {id(node.func) for node in self._nodes if isinstance(node, ast.Call)}
        for node in self._nodes:
            if isinstance(node, (ast.For, ast.comprehension)):
                loops |= {id(name) for name in ast.walk(node.target)}
            match node:
                case ast.Assign(targets=targets, value=value):
                    for target in targets:
                        bind(target, value)
                case ast.AnnAssign(target=target, value=value) if value is not None:
                    bind(target, value)
                case ast.NamedExpr(target=target, value=value):
                    bind(target, value)
                case ast.For(target=target, iter=value) | ast.comprehension(target=target, iter=value):
                    bind(target, value)
                case ast.AugAssign(target=target, op=ast.Add(), value=ast.List() | ast.Tuple() as value):
                    bind(target, value)
                case ast.AugAssign(target=target):
                    bind(target, None)
                case ast.FunctionDef(name=name):
                    functions[name] = None if name in functions else node
                case ast.Lambda(args=arguments):
                    self._parameters_unknown(arguments)
                case ast.Call(func=ast.Attribute(attr=attr), args=arguments, keywords=keywords) if attr in FILL:
                    self._filled += [*arguments, *(keyword.value for keyword in keywords)]
                case ast.Attribute(attr=attr) if attr in FILL and id(node) not in called:
                    self._filled.append(None)  # ``put = numbers.append``: what it is given later is not followed
        for node in self._nodes:
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
                (self._looped if id(node) in loops else others).add(node.id)
            elif isinstance(node, ast.arg):
                others.add(node.arg)
        self._looped -= others
        for name, function in functions.items():
            if function is not None:
                self._bind_parameters(name, function)
        for node in self._nodes:
            match node:
                case ast.Name(id=name, ctx=ast.Store()) if id(node) not in followed:
                    self._given.setdefault(name, []).append(None)
                case ast.alias(name=name, asname=asname):
                    self._given.setdefault((asname or name).split(".")[0], []).append(None)
                case ast.ExceptHandler(name=str(name)) | ast.MatchAs(name=str(name)) | ast.MatchStar(name=str(name)):
                    self._given.setdefault(name, []).append(None)
                case ast.FunctionDef(name=name, args=arguments):
                    self._given.setdefault(name, []).append(None)
                    if functions[name] is None:  # two of one name: which one a call means is not followed
                        self._parameters_unknown(arguments)
                case ast.AsyncFunctionDef(args=arguments):
                    self._parameters_unknown(arguments)

    def _parameters_unknown(self, arguments: ast.arguments) -> None:
        for node in ast.walk(arguments):
            if isinstance(node, ast.arg):
                self._given.setdefault(node.arg, []).append(None)

    def _bind_parameters(self, name: str, function: ast.FunctionDef) -> None:
        """Each parameter stands for what the calls in this code give it; unknown when the function goes elsewhere."""
        arguments = function.args
        positional = [arg.arg for arg in [*arguments.posonlyargs, *arguments.args]]
        every = [*positional, *(arg.arg for arg in arguments.kwonlyargs)]
        calls = [node for node in self._nodes if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
                 and node.func.id == name]
        mentions = sum(isinstance(node, ast.Name) and node.id == name for node in self._nodes)
        spread = any(isinstance(arg, ast.Starred) for call in calls for arg in call.args) or any(
            keyword.arg is None for call in calls for keyword in call.keywords)
        if arguments.vararg or arguments.kwarg or function.decorator_list or spread or mentions != len(calls):
            self._parameters_unknown(arguments)
            return
        for parameter in every:
            self._given.setdefault(parameter, [])
        defaults = [*zip(reversed(positional), reversed(arguments.defaults)),
                    *((arg.arg, value) for arg, value in zip(arguments.kwonlyargs, arguments.kw_defaults) if value)]
        for parameter, value in defaults:
            self._given[parameter].append(value)
        for call in calls:
            for parameter, value in [*zip(positional, call.args), *((k.arg, k.value) for k in call.keywords)]:
                self._given.setdefault(parameter, []).append(value)

    # ---- what an expression may give ----------------------------------------------------------------------------

    def of(self, node: ast.expr | None) -> frozenset[int]:
        """The numbers this expression may give or hold; no number for a text. Raises _Unknown."""
        match node:
            case ast.Constant(value=value):
                return frozenset([int(value)] if isinstance(value, int) else [])
            case ast.JoinedStr():
                return frozenset()
            case ast.Name(id=name):
                return self._name(name)
            case ast.List(elts=parts) | ast.Tuple(elts=parts) | ast.Set(elts=parts) | ast.BoolOp(values=parts):
                return self._all(parts)
            case ast.Dict(keys=keys, values=values):
                return self._all([*(key for key in keys if key is not None), *values])
            case ast.IfExp(body=body, orelse=orelse):
                return self._all([body, orelse])
            case ast.Starred(value=value) | ast.NamedExpr(value=value) | ast.Subscript(value=value):
                return self.of(value)
            case ast.UnaryOp(op=ast.USub(), operand=operand):
                return frozenset(-number for number in self.of(operand))
            case ast.BinOp(left=left, op=ast.Add() | ast.Sub() | ast.Mult() as op, right=right):
                return self._worked_out(self.of(left), op, self.of(right))
            case ast.DictComp(key=key, value=value):
                return self._all([key, value])
            case ast.ListComp(elt=part) | ast.SetComp(elt=part) | ast.GeneratorExp(elt=part):
                return self.of(part)
            case ast.Call():
                return self._call(node)
        raise _Unknown

    def _all(self, parts: Iterable[ast.expr | None]) -> frozenset[int]:
        return _bounded(frozenset().union(*(self.of(part) for part in parts)))

    def _worked_out(self, left: frozenset[int], op: ast.operator, right: frozenset[int]) -> frozenset[int]:
        """Every result, and the numbers themselves: ``[41] + [42]`` and ``[41] * 2`` hold those they are made of."""
        if len(left) * len(right) > MAX_NUMBERS:
            raise _Unknown
        work = {ast.Add: int.__add__, ast.Sub: int.__sub__, ast.Mult: int.__mul__}[type(op)]
        return _bounded(left | right | {work(a, b) for a in left for b in right})

    def _call(self, node: ast.Call) -> frozenset[int]:
        match node:
            case ast.Call(func=ast.Name(id="range"), args=bounds, keywords=[]) if (
                    1 <= len(bounds) <= 3 and self._builtin("range")):
                ends = [sorted(self.of(bound)) for bound in bounds]
                if all(len(end) == 1 for end in ends):
                    try:
                        numbers = range(*(end[0] for end in ends))
                        if len(numbers) <= MAX_NUMBERS:
                            return frozenset(numbers)
                    except (ValueError, OverflowError):
                        pass
            case ast.Call(func=ast.Name(id=name), args=arguments, keywords=[]) if (
                    name in _PASS_ON and self._builtin(name)):
                return self._all(arguments)
            case ast.Call(func=ast.Name(id="str")) if self._builtin("str"):
                return frozenset()
            case ast.Call(func=ast.Attribute(value=value, attr=attr), args=arguments) if attr in _READ_FROM:
                return self._all([value, *arguments])
        raise _Unknown

    def _builtin(self, name: str) -> bool:
        """Whether the name is still Python's own: neither this call nor an earlier one gave it another value."""
        return not self._given.get(name) and name not in self._names

    def _name(self, name: str) -> frozenset[int]:
        if name not in self._seen:
            self._seen[name] = None  # a name that is given a value made of itself: unknown
            self._seen[name] = self._values_of(name)
        found = self._seen[name]
        if found is None:
            raise _Unknown
        return found

    def _values_of(self, name: str) -> frozenset[int]:
        given = self._given.get(name)
        found = frozenset() if given is None else self._all(given)
        if given is None or name in self._first:  # an earlier call's value may be the one
            earlier = self._names.get(name)
            if type(earlier) is not int:
                raise _Unknown
            found |= {earlier}
        if any(value is not None and _may_hold(value, name in self._looped) for value in given or ()):
            found |= self._all(self._filled)  # it may be a list that was filled later, under this name or another
        return _bounded(found)


def _may_hold(value: ast.expr, looped: bool) -> bool:
    """Whether a name given this value (or, ``looped``, each of its items in turn) may be a list, set or dict."""
    if looped:
        return any(isinstance(node, _CONTAINERS) for node in ast.walk(value) if node is not value)
    match value:
        case ast.Constant() | ast.UnaryOp() | ast.BinOp(op=ast.Sub()):
            return False
        case ast.BinOp(op=ast.Add(), left=left, right=right):
            return not any(isinstance(side, ast.Constant) for side in (left, right))
    return True


def _bounded(numbers: frozenset[int]) -> frozenset[int]:
    if len(numbers) > MAX_NUMBERS:
        raise _Unknown
    return numbers
