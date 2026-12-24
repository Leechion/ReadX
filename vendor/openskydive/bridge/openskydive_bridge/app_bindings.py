"""Which app an element a computer_use call acts on by number belongs to, read from the code as Python runs it.

The driver's worker keeps a call's names for the next call of the same driver session, and its prompt teaches the
model to keep them ("Preserve bindings across replies"): ``app = computer.app("Notes")`` once, ``app.element(12)
.click()`` later. So the element check (element_check.py) resolves a call's code against the names earlier calls
left (``Bindings``), and walks it in the order it runs: a use before a rebinding in the same call uses the old one.

One resolver for every form Python parses: an assignment, an annotated one, ``:=``, ``with ... as``, an alias
(``b = app``, ``c = computer``), ``computer.app(<literal>)`` or ``computer.app(name=<literal>)``, and
``.element(<number>)`` or ``.element(target=<number>)`` with other keywords whose values are literals (``window=0``,
``fresh=True``: kept, so the element is read as the call names it). A name is known only while every way the code can
run gives it the same value: a branch, a loop, ``try``, a call that failed, a deletion, a rebinding to anything else, a
new driver session make it unknown. A function's body is read with its parameters unknown; its locals stay inside.

An element is used when it is acted on: any attribute but ``read`` taken from it (``e.click()``, ``e.type_text``),
or passed anywhere (an argument, a container). Binding it to a name, or reading it, is not a use. An element by name
(``.element("Send")``, looked up when it runs) is not counted. An element by number whose app or number this cannot
name is counted by its shape only (``Resolved.unresolved``), never its text. A whole number bound to a name is kept as
an app is, and a sum of such numbers is worked out. ``Resolved.earlier`` says that an earlier call left the element, or
the function that acts on one: nothing in this call says its number. ``Bindings`` keeps that for every name that may
hold one, also where the value itself is unknown (a list that was filled, a branch, a lambda, a call that failed).
"""

import ast
from dataclasses import dataclass, field, replace

UNKNOWN = object()  # a value this cannot name
COMPUTER = object()  # the worker's ``computer``


@dataclass(frozen=True)
class App:
    literal: int | str


@dataclass(frozen=True)
class Element:
    app: int | str
    number: int
    options: tuple = ()  # (keyword, literal) pairs of the element call other than its number, in order


@dataclass(frozen=True)
class _Unresolved:
    shape: str
    element: bool = True  # an element, or a value that holds some; False: an app
    earlier: bool = False  # an earlier call left it


@dataclass(frozen=True)
class _Function:
    acts: bool  # its body acts on an element by number
    earlier: bool = False  # an earlier call defined it


# Builtins that can bind or unbind names in the worker (or run code that does). code_check refuses them; should one
# run anyway, every name is unknown after it. Any other call cannot rebind the worker's names: code_check refuses
# ``global``, ``nonlocal``, classes and the ways to the worker's namespace, so a function (``f()``) or a constructor
# of the driver (``ClickOption(count=2)``) leaves them as they were.
_MAY_REBIND = frozenset({"exec", "eval", "globals", "locals", "vars", "setattr", "delattr", "__import__",
                         "breakpoint"})


@dataclass
class Resolved:
    elements: list[Element] = field(default_factory=list)  # in order, each once
    unresolved: dict[str, int] = field(default_factory=dict)  # shape: how many uses
    earlier: bool = False  # an element, or a function that acts on one, of an earlier call whose number is unknown here
    names: dict = field(default_factory=dict)  # every name the code bound, to its value at the end


# Methods that put what they are given into a list, set or dict, and those that give out what one holds.
FILL = frozenset({"append", "appendleft", "add", "insert", "extend", "extendleft", "update", "setdefault",
                  "__setitem__", "__iadd__"})
_GIVE = frozenset({"get", "pop", "popleft", "popitem", "items", "keys", "values", "copy", "setdefault", "__getitem__",
                   "target"})  # the last one: where an element is, which a click takes too
_READS = frozenset({"read", "read_text", "text", "screenshot"})

_STATEMENT_LISTS = ("body", "orelse", "finalbody")


class _Scope:
    def __init__(self, base: dict, names: dict | None = None, earlier: frozenset = frozenset()):
        self.earlier = earlier  # the names of earlier calls
        self.base = base  # names from earlier calls (or the enclosing scope)
        self.names = dict(names or {})  # names bound here

    def get(self, name: str):
        if name in self.names:
            return self.names[name]
        if name in self.base:
            return self.base[name]
        return COMPUTER if name == "computer" else UNKNOWN

    def copy(self) -> "_Scope":
        return _Scope(self.base, self.names, self.earlier)

    def merge(self, *others: "_Scope") -> None:
        """This scope's names as any of the ways that end here leaves them: one value only where all agree."""
        every = set(self.names).union(*(other.names for other in others))
        merged = {}
        for name in every:
            values = [self.get(name), *(other.get(name) for other in others)]
            merged[name] = values[0] if all(value == values[0] for value in values) else UNKNOWN
        self.names = merged


class _Walk:
    def __init__(self, base: dict):
        self.scope = _Scope(base, earlier=frozenset(base))
        self.result = Resolved()
        self.recording = True
        self.depth = 0  # inside a function's body: it runs when called, with names this cannot know then
        self.inside = 0  # uses seen inside function bodies so far

    # ---- uses ---------------------------------------------------------------------------------------------------

    def _use(self, value) -> None:
        if not self.recording:
            return
        if isinstance(value, _Function) and value.earlier and value.acts:
            value = _Unresolved("called_function", earlier=True)  # handed on: called where this does not see
        if isinstance(value, _Unresolved) and value.earlier and value.element:
            self.result.earlier = True
        if self.depth and isinstance(value, (Element, _Unresolved)):
            self.inside += 1
            value = _Unresolved("inside_function")
        if isinstance(value, Element):
            if value not in self.result.elements:
                self.result.elements.append(value)
        elif isinstance(value, _Unresolved):
            self.result.unresolved[value.shape] = self.result.unresolved.get(value.shape, 0) + 1

    # ---- names --------------------------------------------------------------------------------------------------

    def _bind(self, target: ast.AST, value) -> None:
        if isinstance(target, ast.Name):
            self.scope.names[target.id] = (value if isinstance(value, (App, Element, _Unresolved, _Function))
                                           or value is COMPUTER or type(value) is int else UNKNOWN)
            return
        if isinstance(value, (Element, _Unresolved)):
            self._use(value)  # stored somewhere this does not follow
        for node in ast.walk(target):
            if isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
                self.scope.names[node.id] = UNKNOWN
            elif isinstance(node, (ast.Attribute, ast.Subscript)):
                for child in ast.iter_child_nodes(node):
                    if isinstance(child, ast.expr) and not isinstance(child, ast.Name):
                        self._value(child)

    def _unknown_names(self, node: ast.AST) -> None:
        for inner in ast.walk(node):
            if isinstance(inner, ast.Name) and not isinstance(inner.ctx, ast.Load):
                self.scope.names[inner.id] = UNKNOWN
            elif isinstance(inner, ast.NamedExpr):
                self.scope.names[inner.target.id] = UNKNOWN

    # ---- expressions --------------------------------------------------------------------------------------------

    def _value(self, node: ast.AST, *, binding: bool = False):
        """What the expression gives; uses are recorded as it is read. ``binding``: its value is only bound."""
        value = self._eval(node)
        if not binding:
            self._use(value)
        return value

    def _eval(self, node: ast.AST):
        match node:
            case ast.Name():
                value = self.scope.get(node.id)
                if node.id not in self.scope.names and node.id in self.scope.earlier and isinstance(
                        value, (_Unresolved, _Function)):
                    return replace(value, earlier=True)
                return value
            case ast.Constant():
                return node.value if type(node.value) is int else UNKNOWN
            case ast.BinOp(op=ast.Add() | ast.Sub() | ast.Mult() as op):
                left, right = self._value(node.left), self._value(node.right)
                if type(left) is int and type(right) is int and max(abs(left), abs(right)) < 1 << 31:
                    return left + right if isinstance(op, ast.Add) else (
                        left - right if isinstance(op, ast.Sub) else left * right)
                return UNKNOWN
            case ast.NamedExpr():
                value = self._value(node.value, binding=True)
                self._bind(node.target, value)
                return value
            case ast.Attribute():
                base = self._eval(node.value)
                if isinstance(base, (Element, _Unresolved)) and node.attr != "read":
                    self._use(base)
                return UNKNOWN
            case ast.Call():
                return self._call(node)
            case ast.Lambda():
                self._function(node.args, [ast.Expr(node.body)])
                return UNKNOWN
            case ast.ListComp() | ast.SetComp() | ast.GeneratorExp() | ast.DictComp():
                self._comprehension(node)
                return UNKNOWN
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.expr):
                self._value(child)
            elif isinstance(child, ast.keyword):
                self._value(child.value)
        return UNKNOWN

    def _call(self, node: ast.Call):
        func = node.func
        if isinstance(func, ast.Attribute) and func.attr in ("app", "element"):
            base = self._eval(func.value)
            if func.attr == "app" and base is COMPUTER:
                return self._app(node)
            if func.attr == "element" and (isinstance(base, App) or base is UNKNOWN or isinstance(base, _Unresolved)):
                return self._element(node, base)
            if isinstance(base, (Element, _Unresolved)):
                self._use(base)
            self._arguments(node)
            return UNKNOWN
        callee = self._eval(func)  # a method of an element (``e.click``) is its use; ``e.read`` is not
        self._arguments(node)
        if isinstance(callee, (_Function, _Unresolved)) and callee.earlier and _acts_or_is_element(callee):
            self._use(_Unresolved("called_function", earlier=True))  # one an earlier call defined: its uses were not read here
        called = func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else None
        if called in _MAY_REBIND or not isinstance(func, (ast.Name, ast.Attribute)):
            self._forget_all()  # it may rebind any name (a computed callee may be one of them)
        return UNKNOWN

    def _forget_all(self) -> None:
        """Every name bound so far is unknown; ``computer`` stays the worker's unless the code assigns to it."""
        self.scope.names = {name: UNKNOWN for name in {*self.scope.base, *self.scope.names}}

    def _forget_bound_in(self, statements: list[ast.stmt]) -> None:
        """Names these statements bind are unknown after them: they may have stopped part way (an exception caught
        or suppressed, a break, a loop that ran no time)."""
        for statement in statements:
            self._unknown_names(statement)
            for node in ast.walk(statement):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    self.scope.names[node.name] = UNKNOWN
                elif isinstance(node, (ast.Import, ast.ImportFrom)):
                    for alias in node.names:
                        self.scope.names[(alias.asname or alias.name).split(".")[0]] = UNKNOWN
                elif isinstance(node, ast.ExceptHandler) and node.name:
                    self.scope.names[node.name] = UNKNOWN

    def _arguments(self, node: ast.Call) -> None:
        for argument in node.args:
            self._value(argument.value if isinstance(argument, ast.Starred) else argument)
        for keyword in node.keywords:
            self._value(keyword.value)

    def _app(self, node: ast.Call):
        self._arguments(node)
        literal = None
        if len(node.args) == 1 and not node.keywords:
            literal = node.args[0]
        elif not node.args and len(node.keywords) == 1 and node.keywords[0].arg == "name":
            literal = node.keywords[0].value
        if isinstance(literal, ast.Constant) and type(literal.value) in (int, str):
            return App(literal.value)
        return _Unresolved("app_not_a_literal", element=False)

    def _element(self, node: ast.Call, base):
        given = [self._value(a.value if isinstance(a, ast.Starred) else a) for a in node.args]
        named = {keyword.arg: self._value(keyword.value) for keyword in node.keywords}
        number = node.args[0] if node.args else None
        which = given[0] if given else named.get("target")
        options = []
        for keyword in node.keywords:
            if keyword.arg == "target" and number is None:
                number = keyword.value
            elif keyword.arg is not None and isinstance(keyword.value, ast.Constant):
                options.append((keyword.arg, keyword.value.value))
            else:
                return _Unresolved("element_option_not_a_literal")
        if isinstance(number, ast.Constant) and isinstance(number.value, str):
            return UNKNOWN  # an element by name: looked up when it runs
        if len(node.args) > 1:
            return _Unresolved("element_with_more_arguments")
        if type(which) is not int or isinstance(number, ast.Starred):
            return _Unresolved("computed_number")
        if isinstance(base, _Unresolved):
            return _Unresolved(base.shape)
        if not isinstance(base, App):
            return _Unresolved("app_not_resolved")
        return Element(base.literal, which, tuple(options))

    def _comprehension(self, node) -> None:
        outer = self.scope
        self.scope = outer.copy()
        for generator in node.generators:
            self._value(generator.iter)
            self._bind(generator.target, UNKNOWN)
            for condition in generator.ifs:
                self._value(condition)
        for part in ("elt", "key", "value"):
            if getattr(node, part, None) is not None:
                self._value(getattr(node, part))
        self.scope = outer
        for inner in ast.walk(node):  # a := inside binds the enclosing scope, to a value only a loop knows
            if isinstance(inner, ast.NamedExpr):
                outer.names[inner.target.id] = UNKNOWN

    def _function(self, arguments: ast.arguments, body: list[ast.stmt]) -> bool:
        for default in [*arguments.defaults, *(d for d in arguments.kw_defaults if d is not None)]:
            self._value(default)
        outer = self.scope
        inner = _Scope({**outer.base, **outer.names}, earlier=outer.earlier - outer.names.keys())
        for argument in ast.walk(arguments):
            if isinstance(argument, ast.arg):
                inner.names[argument.arg] = UNKNOWN
        self.scope = inner
        inside, self.depth = self.inside, self.depth + 1
        self._statements(body)
        self.depth -= 1
        self.scope = outer
        for node in body:
            for statement in ast.walk(node):
                if isinstance(statement, (ast.Global, ast.Nonlocal)):
                    for name in statement.names:
                        outer.names[name] = UNKNOWN
        return self.inside > inside

    # ---- statements ---------------------------------------------------------------------------------------------

    def _statements(self, statements: list[ast.stmt]) -> None:
        for statement in statements:
            self._statement(statement)

    def _branches(self, *bodies: list[ast.stmt]) -> None:
        start = self.scope
        ends = []
        for body in bodies:
            self.scope = start.copy()
            self._statements(body)
            ends.append(self.scope)
        self.scope = start
        start.names = ends[0].names
        start.merge(*ends[1:])

    def _loop(self, target: ast.AST | None, body: list[ast.stmt], orelse: list[ast.stmt]) -> None:
        start = self.scope
        recording, self.recording = self.recording, False  # a first pass: what one run of the body leaves
        self.scope = start.copy()
        if target is not None:
            self._bind(target, UNKNOWN)
        self._statements(body)
        once = self.scope
        self.recording = recording
        entry = start.copy()
        entry.merge(once)  # the body runs after none, one or more runs of itself
        self.scope = entry
        if target is not None:
            self._bind(target, UNKNOWN)
        self._statements(body)
        after = self.scope
        start.merge(after)
        self.scope = start
        if target is not None:
            self._unknown_names(target)
        self._forget_bound_in(body)  # a break, or no run at all, may leave any of them as it was
        self._statements(orelse)

    def _statement(self, node: ast.stmt) -> None:
        match node:
            case ast.Assign():
                value = self._value(node.value, binding=True)
                if value is UNKNOWN and _holds_elements(node.value):
                    value = _Unresolved("kept_in_a_value")
                for target in node.targets:
                    self._bind(target, value)
            case ast.AnnAssign():
                if node.value is not None:
                    self._bind(node.target, self._value(node.value, binding=True))
                else:
                    self._unknown_names(node.target)
            case ast.AugAssign():
                self._value(node.value)
                self._bind(node.target, UNKNOWN)
            case ast.Delete():
                for target in node.targets:
                    self._bind(target, UNKNOWN)
            case ast.With() | ast.AsyncWith():
                for item in node.items:
                    value = self._value(item.context_expr, binding=item.optional_vars is not None)
                    if item.optional_vars is not None:
                        self._bind(item.optional_vars, value)
                self._statements(node.body)
                self._forget_bound_in(node.body)  # an exception its manager suppresses may stop the body part way
            case ast.If():
                self._value(node.test)
                self._branches(node.body, node.orelse)
            case ast.For() | ast.AsyncFor():
                self._value(node.iter)
                self._loop(node.target, node.body, node.orelse)
            case ast.While():
                self._value(node.test)
                self._loop(None, node.body, node.orelse)
            case ast.Try() | ast.TryStar():
                start = self.scope
                self.scope = start.copy()
                self._statements(node.body)
                body = self.scope
                anywhere = start.copy()
                anywhere.merge(body)  # a handler runs after any part of the body
                ends = []
                for handler in node.handlers:
                    self.scope = anywhere.copy()
                    if handler.type is not None:
                        self._value(handler.type)
                    if handler.name:
                        self.scope.names[handler.name] = UNKNOWN
                    self._statements(handler.body)
                    ends.append(self.scope)
                self.scope = body
                self._statements(node.orelse)
                ends.append(self.scope)
                start.names = anywhere.names
                start.merge(*ends)
                self.scope = start
                self._forget_bound_in([*node.body, *(h for h in node.handlers), *node.orelse])  # may stop part way
                self._statements(node.finalbody)
            case ast.FunctionDef() | ast.AsyncFunctionDef():
                for decorator in node.decorator_list:
                    self._value(decorator)
                self.scope.names[node.name] = _Function(self._function(node.args, node.body))
            case ast.ClassDef():
                for part in [*node.bases, *node.decorator_list, *(k.value for k in node.keywords)]:
                    self._value(part)
                self._function(ast.arguments(posonlyargs=[], args=[], kwonlyargs=[], kw_defaults=[], defaults=[]),
                               node.body)
                self.scope.names[node.name] = UNKNOWN
            case ast.Import() | ast.ImportFrom():
                for alias in node.names:
                    self.scope.names[(alias.asname or alias.name).split(".")[0]] = UNKNOWN
            case ast.Global() | ast.Nonlocal():
                for name in node.names:
                    self.scope.names[name] = UNKNOWN
            case ast.Expr():
                self._value(node.value, binding=True)  # a value left unused is not acted on
            case _:
                for child in ast.iter_child_nodes(node):
                    if isinstance(child, ast.expr):
                        self._value(child)
                for part in _STATEMENT_LISTS:  # statements this does not follow (match): their names unknown
                    for statement in getattr(node, part, []) or []:
                        self._unknown_names(statement)
                for case in getattr(node, "cases", []) or []:
                    self._unknown_names(case)


def _holds_elements(value: ast.expr) -> bool:
    """Whether a list, tuple, set or dict written here holds elements themselves, not what was read from them."""
    if not isinstance(value, (ast.List, ast.Tuple, ast.Set, ast.Dict, ast.ListComp, ast.SetComp, ast.DictComp)):
        return False
    taken_from = {id(node.value) for node in ast.walk(value) if isinstance(node, ast.Attribute)}
    return any(isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "element"
               and id(node) not in taken_from for node in ast.walk(value))


_ELEMENT = "."  # stands among the names for an element the code takes itself; no name is written like this


class _Holders:
    """The names that may hold an element, or a function that acts on one, once this code ran. The order of the
    statements is not followed: a name that anything in the code may have given one counts. Each part of the code is
    read once, as this runs where Stop is read."""

    def __init__(self, tree: ast.Module, earlier: dict):
        nodes = list(ast.walk(tree))
        self._called = {id(node.func) for node in nodes if isinstance(node, ast.Call)}
        self._lambdas: dict[int, set[str]] = {}
        gives: dict[str, set[str]] = {}  # a name, and the names that hold one if it does
        for node in nodes:
            targets, sources = self._binding(node)
            for source in sources if targets else ():
                gives.setdefault(source, set()).update(targets)
        self.names = {name for name, value in earlier.items() if _acts_or_is_element(value)}
        self.given: set[str] = set()  # those this code gave one
        waiting = [_ELEMENT, *self.names]
        while waiting:
            for name in gives.pop(waiting.pop(), ()):
                self.given.add(name)
                if name not in self.names:
                    self.names.add(name)
                    waiting.append(name)

    def _binding(self, node: ast.AST) -> tuple[set[str], set[str]]:
        """The names this gives a value, and the names (or ``_ELEMENT``) that value may be or act on."""
        match node:
            case ast.Assign(targets=targets, value=value):
                pass
            case (ast.AnnAssign(target=target, value=value) | ast.AugAssign(target=target, value=value)
                  | ast.NamedExpr(target=target, value=value) | ast.For(target=target, iter=value)
                  | ast.comprehension(target=target, iter=value)
                  | ast.withitem(optional_vars=target, context_expr=value)):
                targets = [target]
            case ast.FunctionDef(name=name, body=body) | ast.AsyncFunctionDef(name=name, body=body):
                return {name}, set().union(*(self._sources(statement, _READS) for statement in body))
            case ast.Call(func=ast.Attribute(attr=attr, value=filled), args=arguments, keywords=keywords) if attr in FILL:
                values = [*arguments, *(keyword.value for keyword in keywords)]
                return _roots(filled), set().union(*map(self._sources, values))
            case _:
                return set(), set()
        names = set().union(*(_roots(target) for target in targets if target is not None))
        return names, self._sources(value) if value is not None and names else set()

    def _sources(self, tree: ast.AST, reads: frozenset | None = None) -> set[str]:
        """The names that make what this gives an element, or something that acts on one; not what was taken from one,
        such as its text. ``reads``: in code that runs later, where only these are taken from an element without
        acting."""
        found: set[str] = set()
        apart: set[int] = set()  # what only gives something that is taken from it
        nodes = list(ast.walk(tree))
        for node in nodes:
            if isinstance(node, ast.Lambda):
                if id(node) not in self._lambdas:
                    self._lambdas[id(node)] = self._sources(node.body, _READS)
                found |= self._lambdas[id(node)]
            if isinstance(node, ast.Attribute) and node.attr not in _GIVE and (reads is None or node.attr in reads):
                base = node.value
                while isinstance(base, (ast.Attribute, ast.Subscript, ast.Call)) and id(base) not in apart:
                    apart.add(id(base))
                    base = base.func if isinstance(base, ast.Call) else base.value
                apart.add(id(base))
        for node in nodes:
            if id(node) in apart and not (isinstance(node, ast.Attribute) and node.attr == "element"
                                          and id(node) not in self._called):
                continue
            match node:
                case ast.Attribute(attr="element"):
                    found.add(_ELEMENT)
                case ast.Call(func=ast.Name(id="getattr"), args=[_, name, *_]) if not (
                        isinstance(name, ast.Constant) and name.value != "element"):
                    found.add(_ELEMENT)
                case ast.Name(id=name):
                    found.add(name)
        return found


def _acts_or_is_element(value) -> bool:
    match value:
        case _Unresolved(element=held) | _Function(acts=held):
            return held
    return isinstance(value, Element)


def _roots(target: ast.AST) -> set[str]:
    """The names a target binds, or whose value it changes: ``d`` in ``d["x"] = ...``."""
    if isinstance(target, (ast.Tuple, ast.List)):
        return set().union(*map(_roots, target.elts))
    while isinstance(target, (ast.Attribute, ast.Subscript, ast.Starred, ast.Call)):
        target = target.func if isinstance(target, ast.Call) else target.value
    return {target.id} if isinstance(target, ast.Name) else set()


def _left(code: str, before: dict, names: dict, whole: bool) -> dict:
    """``names`` after this code, those of unknown value that may hold an element marked as such."""
    try:
        tree = ast.parse(code)
        holders = _Holders(tree, before)
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        return names
    held = holders.names
    if whole:  # a name surely given a new value since, and never one that may hold an element
        given = {name for node in tree.body if isinstance(node, ast.Assign) for target in node.targets
                 for name in _roots(target) if not isinstance(target, (ast.Attribute, ast.Subscript))}
        held = held - (given - holders.given)
    return {name: _Unresolved("kept_in_a_value") if name in held and (value is UNKNOWN or value == _Function(False))
            else value for name, value in names.items()}


def resolve(code: str, names: dict | None = None) -> Resolved:
    """The elements this code acts on by number, with their apps, given the names earlier calls left (``names``)."""
    try:
        tree = ast.parse(code)
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        return Resolved()
    walk = _Walk(dict(names or {}))
    try:
        walk._statements(tree.body)
    except RecursionError:
        return Resolved(unresolved={"too_deep": 1})
    walk.result.names = dict(walk.scope.names)
    return walk.result


class Bindings:
    """The names the calls of one driver session left in its worker, as far as this can name them."""

    def __init__(self):
        self._session: object = None
        self._names: dict = {}

    def names(self, session: object) -> dict:
        if session != self._session:
            self._session, self._names = session, {}  # a new driver session: the worker's names are gone
        return dict(self._names)

    def ran(self, code: str, session: object, *, whole: bool) -> None:
        """A call was sent in this session. ``whole``: it ran to its end; else any of its bindings may or may not
        have happened, so every name it binds is unknown."""
        before = self.names(session)
        after = resolve(code, before).names
        if whole:
            self._names = _left(code, before, {**before, **after}, whole)
            return
        # It may have stopped anywhere.
        self._names = _left(code, before, {**before, **{name: UNKNOWN for name in after}}, whole)
