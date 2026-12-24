"""What the app showed on the elements a step acts on, for the gate to read besides the step's title.

The gate asks before a step whose title names something hard to take back. The title is the model's
words, in whatever language it chose: on the desktop (12-16) a Spanish form task's submit step was
titled "Envía el formulario" and ran unasked. The button it clicked said so in the app's own words.
So the Authorizer keeps, from every tree a run's calls and run_plan's own reads brought back, each
element's words, and hands the gate those of the elements a step's code names (``.element(5)``).

The tree is read as the driver writes it (tree_lines.py finds the elements on a line): a line may start with "+" or "~" (what
changed since the last read: "~\t\t105 [x] 切换按钮 (collapsed) Banana, ...", desktop 12-16), with a
heading ("Region: 8 HTML 内容 ...", or "Elements [button]: 5 Enviar | 6 Limpiar", whose role goes with each
element on it), and several elements on one line after " | ". Three or more like siblings the driver groups
under a heading on a line of its own, "Elements [button]:", and writes each member on a following line one
tab deeper, without its role (line_layout.rs group_leaf_headers; render/geometric.rs, an inline block, puts
them on one line joined by " | "): every line deeper than such a heading, up to the next line that is not,
takes the heading's role, and is kept as written too.

Erring towards asking: element numbers are the app's, and a run may read several apps; every label a
number had counts (the latest PER_ELEMENT), so a number some text on screen also shows does not hide a
button's label. A label the gate asks about (risky_element) is kept apart and is not pushed out by later
ordinary labels, nor by the oldest numbers being let go: up to RISKY_PER_ELEMENT of them a number, for up to
MAX_RISKY numbers, twice MAX_ELEMENTS, ordered like the ordinary ones by when the number was last seen, with
or without a risky label; one is enough for the gate to ask. So a number the ordinary table still holds keeps
its risky label (at most MAX_ELEMENTS - 1 numbers were seen since), and one it let go may still keep it. The
verdict on each label is remembered (up to MAX_VERDICTS labels), since a tree repeats its labels. The table is built in one pass over a tree and holds at
most MAX_ELEMENTS ordinary numbers, each label cut to MAX_LABEL characters: it runs on the event loop, which
must stay free to pause or stop. Nothing here makes a step run that would otherwise be asked about.

A step may name an element by its text too (``.element("Confirm")``, or a path of roles and names): the gate is handed
the name as a button's (or as the role the code gives) and the labels that elements of that name had in the trees.
"""

import ast
import re
from collections import Counter, OrderedDict
from collections.abc import Iterable, Iterator
from functools import lru_cache
from itertools import chain
from typing import Any

from .gate import _role_and_name, risky_element
from .tree_lines import HEADING, LEAD, Columns, columns_of, elements_on, shared_roles

_ELEMENT = re.compile(r"\.element\(\s*(\d+)\s*\)")
MAX_TEXT = 2_000_000  # a result larger than this is not read for labels
MAX_LABEL = 200
MAX_NAME = 256  # the driver takes no longer name or role in a call of element
MAX_ELEMENTS = 5_000
PER_ELEMENT = 4
MAX_RISKY = 2 * MAX_ELEMENTS
MAX_VERDICTS = 20_000
RISKY_PER_ELEMENT = 2
_MARK = re.compile(LEAD)
_CAMEL = re.compile(r"(?<=[a-z])(?=[A-Z])")
_HEADING = re.compile(rf"^{HEADING}(?=\d+ )")
_HEADING_ALONE = re.compile(r"^[A-Za-z][A-Za-z ]*(?: \[([^\]\n]*)\])?:\s*$")
# The driver's headings of a read's parts, at a line's start (computer-use 8f79c0b, presentation/headers.py): a menu
# or popup that belongs to a window ("Menu for window=0: ..."), and the other parts that end one.
_HOSTED_MENU = re.compile(r"^(?:Menu|Popup) for window=\d+:")
_PART = re.compile(r"^(?:Window \d+[:,; ]|(?:Menu|Popup|Content) (?:for window=\d+|source \d+):|Application content source "
                   r"|Interface source |Application content$|App: )")
# A read's header starts it (headers.interface_header): one result may hold several reads.
_HEADER_START = re.compile(r"^(?:App: |Window \d+[^\n]*, App: )")
_MENU_ITEM = re.compile(r"(?:^|\s)menu item\b")  # the role the driver gives an item of a menu (semantics.py)
# A member the header only lists (headers.interface_header: not in scope or not expanded): no body follows it, and
# with one window in scope the window's body comes after such lines, under no heading of its own (Opus, a12cf31b).
# A member out of scope but expanded ("App-level supplement") is listed in the header too, and heads its own body
# after it: only in the header, before the read's first tree, is its line a listing.
_LISTED_ONLY = re.compile(r"\((?:[^()\n]*, )?(?:outside read scope|not expanded)[,)]")
_SUPPLEMENT = re.compile(r"\((?:[^()\n]*, )?App-level supplement[,)]")
_TREE_LINE = re.compile(r"^Tree: ")


class _Labels:
    """One number's labels: the latest PER_ELEMENT ordinary ones, oldest first, and the risky ones apart."""

    __slots__ = ("ordinary", "risky")

    def __init__(self):
        self.ordinary: list[str] = []
        self.risky: list[str] = []

    def add(self, words: str) -> None:
        if words in self.risky:
            return
        if words in self.ordinary:
            self.ordinary.remove(words)
            self.ordinary.append(words)
        elif _risky(words):
            if len(self.risky) < RISKY_PER_ELEMENT:
                self.risky.append(words)
        else:
            self.ordinary.append(words)
            if len(self.ordinary) > PER_ELEMENT:
                del self.ordinary[0]

    def all(self) -> list[str]:
        return self.risky + self.ordinary


_verdicts: dict[str, bool] = {}


def _risky(words: str) -> bool:
    verdict = _verdicts.get(words)
    if verdict is None:
        if len(_verdicts) >= MAX_VERDICTS:
            _verdicts.clear()
        verdict = _verdicts[words] = risky_element(words)
    return verdict


def _tree_labels(tree: str) -> dict[int, _Labels]:
    found: dict[int, _Labels] = {}
    headings: list[tuple[int, str]] = []  # (indent, role) of the headings on lines of their own around here
    shared: dict[int, str] = {}
    records: list[tuple[int, Columns]] = []  # (indent, columns) of the last heading of records
    for line in tree.splitlines():
        mark = _MARK.match(line)
        indent, line = len(mark["tabs"]), line[mark.end():]
        if not line:
            continue
        while headings and headings[-1][0] >= indent:
            headings.pop()
        alone = _HEADING_ALONE.match(line)
        if alone:
            headings.append((indent, (alone.group(1) or "").strip()))
            continue
        records = [above for above in records if above[0] < indent]
        columns = columns_of(line)
        if columns is not None:
            records = [(indent, columns)]
            continue
        shared.update(shared_roles(line))
        above = next((r for _, r in reversed(headings) if r), "")
        for number, words in chain(_labels_on(line, above, shared), _cells_on(line, indent, records)):
            found.setdefault(number, _Labels()).add(words[:MAX_LABEL])
    return found


def _labels_on(line: str, above: str, shared: dict[int, str]) -> Iterator[tuple[int, str]]:
    """Each element on a line with its words, with the role a heading gives it and without."""
    heading = _HEADING.match(line)
    given = heading is not None and bool(heading["role"]) and line.startswith("Elements ")
    for element in elements_on(line):
        role = heading["role"] if heading else above or shared.get(element.number)
        if role:
            yield element.number, f"{role} {element.words}"
        if not given:  # a heading may name a place instead of a role: "Region [top]"
            yield element.number, element.words


def _cells_on(line: str, indent: int, records: list[tuple[int, Columns]]) -> Iterator[tuple[int, str]]:
    """Each cell on a line with the role that the heading of its column gives it."""
    for above, columns in records:
        for element, role in columns.cells(line, indent - above):
            yield element.number, f"{role} {element.words}"


def tree_labels(tree: str) -> dict[int, list[str]]:
    """Each element number the tree shows and its words (role first), every time it shows it: one pass."""
    return {number: labels.all() for number, labels in _tree_labels(tree).items()}


class ElementLabels:
    def __init__(self):
        self._words: OrderedDict[int, list[str]] = OrderedDict()  # ordinary labels, latest first
        self._risky: OrderedDict[int, list[str]] = OrderedDict()  # labels the gate asks about
        # Numbers last seen as items of a menu or popup that belongs to a window (a context menu): it closes when the
        # person answers a question about one of them, so such an item is not asked about (authorizer.MENU_CLOSES).
        self._menu: OrderedDict[int, None] = OrderedDict()

    def saw(self, result: Any, *, element: bool | None = None) -> None:
        """A call's or a read's result: the words of each element in the tree it holds, if any.

        A read of one element (``element``, or a part of the result ``without_element_reads`` leaves out) gives its words
        only: it shows nothing around the element, so it does not say whether the element is still an item of a menu."""
        text = _text(result)
        if "Tree:" not in text or len(text) > MAX_TEXT:
            return
        windows = "" if element else without_element_reads(text)  # where a menu can be seen whole
        for number, labels in _tree_labels(text).items():
            if labels.ordinary:
                earlier = self._words.pop(number, [])
                latest = labels.ordinary[::-1]
                self._words[number] = (latest + [w for w in earlier if w not in latest])[:PER_ELEMENT]
            elif number in self._words:
                self._words.move_to_end(number)
            if labels.risky:
                earlier = self._risky.pop(number, [])
                self._risky[number] = (earlier + [w for w in labels.risky if w not in earlier])[:RISKY_PER_ELEMENT]
            elif number in self._risky:
                self._risky.move_to_end(number)  # seen again: let go no sooner than the ordinary table would
        for number, in_menu in (_menu_items(windows) if "Tree:" in windows else {}).items():
            self._menu.pop(number, None)
            if in_menu:
                self._menu[number] = None
        while len(self._menu) > MAX_ELEMENTS:
            self._menu.popitem(last=False)
        while len(self._words) > MAX_ELEMENTS:
            self._words.popitem(last=False)  # the numbers not seen for longest
        while len(self._risky) > MAX_RISKY:
            self._risky.popitem(last=False)

    def words(self, number: int) -> list[str]:
        """Every label this element number had in the trees seen so far."""
        return self._risky.get(number, []) + self._words.get(number, [])

    def of(self, code: str) -> str:
        """Every label the elements this code names had in the trees seen so far, one line each: what the code surely acts
        on, for a rule that stops a step without asking."""
        return self._lines(_written_numbers(code))

    def to_ask_about(self, code: str, possible: Iterable[int] = ()) -> str:
        """The same, with the elements the code may act on (``_guessed_numbers``, and ``possible``, those found by
        element_numbers.py): one question too many is safe."""
        names, unsaid = _names(code)
        named = self._named(names)
        # Which element is not said: any that a tree showed, so one that is asked about is enough.
        shown = [words for labels in self._risky.values() for words in labels[:1]][:1] if unsaid else []
        lines = self._lines([*_written_numbers(code), *_guessed_numbers(code), *possible])
        return "\n".join(filter(None, [lines, *named, *shown]))

    def asked_about(self) -> str:
        """Every label seen so far that the gate asks about, one line each."""
        return "\n".join(dict.fromkeys(w for words in self._risky.values() for w in words))

    def _lines(self, numbers: list[int]) -> str:
        return "\n".join(w for n in dict.fromkeys(numbers) for w in self.words(n))

    def _named(self, names: set[tuple[str, str]]) -> list[str]:
        """What elements of these names show: each name as the code writes it, as a button's when the code gives no
        role, and the labels the gate asks about that elements of the name had in the trees seen so far. A tree that
        showed only a heading or a field of a name does not rule out a button: it may be from another window, or be
        cut short."""
        wanted: dict[str, set[str]] = {}
        for role, name in names:
            wanted.setdefault(_name_of(f"button {name}"), set()).add(role)
        wanted.pop("", None)  # a name of brackets only: no label is looked up by it
        found = [words for labels in (self._risky.values() if wanted else ()) for words in labels
                 if (roles := wanted.get(_name_of(words))) and ("" in roles or _role_and_name(words)[0] in roles)]
        return [*(f"{role or 'button'} {name}" for role, name in sorted(names)), *dict.fromkeys(found)]

    def in_menu(self, code: str, numbers: Iterable[int] = ()) -> bool:
        """Whether this code (or ``numbers``, those it was found to act on) names an element last seen as an item of a
        menu or popup that belongs to a window."""
        return any(n in self._menu for n in [*_written_numbers(code), *numbers])


def _written_numbers(code: str) -> list[int]:
    """The element numbers written in the code's calls of ``element``, whatever options go with them."""
    as_text = [int(n) for n in _ELEMENT.findall(code)]  # also in code that does not parse
    return [*as_text, *(n for target in _targets(_nodes(code)) if target is not None for n in _numbers_in(target))]


def _guessed_numbers(code: str) -> list[int]:
    """What an ``element`` given something else than a number may stand for: the one number that the variable is set to in
    this code, or else every number in it."""
    nodes = _nodes(code)
    unknown = [target for target in _targets(nodes) if not isinstance(target, ast.Constant)]
    _, only = _variables(code, nodes)
    values = [only.get(target.id) if isinstance(target, ast.Name) else None for target in unknown]
    if not all(isinstance(value, int) for value in values):
        return [n for node in nodes for n in _numbers_in(node)]
    return values


def _names(code: str) -> tuple[set[tuple[str, str]], bool]:
    """The (role, name) of each element the code names by its text, "" for a role it does not give; and whether the text
    of one is worked out, or not given, so that the code does not say which element it is."""
    nodes = _nodes(code)
    given, only = _variables(code, nodes)
    names: list[tuple[str, str]] = []
    unsaid = unknown = False
    made: set[str] = set()  # the variables looked through already
    for target in _targets(nodes):
        match target:
            case ast.Name(id=variable) if variable in only:
                names += [("", value)] if isinstance(value := only[variable], str) else []
            case ast.Constant(value=str(name)):
                names.append(("", name))
            case ast.Constant():
                pass
            case ast.List(elts=[*_, ast.Constant(value=str(name))]):  # the segments before it are places around it
                names.append(("", name))
            case ast.List(elts=[*_, ast.Dict() as last]) if (segment := _segment(last)) is not None:
                names.append(segment)
                unsaid = unsaid or not segment[1]
            case ast.Name(id=variable):
                unknown = True
                unsaid = unsaid or variable not in made and any(map(_makes_text, given.get(variable, ())))
                made.add(variable)
            case other:
                unknown = True
                unsaid = unsaid or _makes_text(other)
    if unknown:  # as for a number: whatever text the code has may be the name
        names += [("", node.value) for node in nodes if _is_text(node)]
    written = {(role[:MAX_NAME], " ".join(name[:MAX_NAME].split())) for role, name in names}
    return {(role, name) for role, name in written if name}, unsaid


def _segment(last: ast.Dict) -> tuple[str, str] | None:
    """The role, as a tree writes it, and the name that a path's last segment gives, "" for one it does not; None when
    they are not written out."""
    try:
        given = ast.literal_eval(last)
    except (ValueError, TypeError):
        return None
    role, name = (value if isinstance(value := given.get(key), str) else "" for key in ("role", "name"))
    # The driver takes "checkBox" and "check box" for the same role.
    return " ".join(_CAMEL.sub(" ", role).replace("_", " ").casefold().split()), name


def _makes_text(value: ast.AST | None) -> bool:
    """Whether a value puts a text together: from parts, in an f-string, or by a method of a text."""
    return value is not None and any(
        isinstance(node, ast.JoinedStr)
        or isinstance(node, ast.BinOp) and any(map(_is_text, (node.left, node.right)))
        or isinstance(node, ast.Attribute) and _is_text(node.value)
        for node in ast.walk(value))


def _is_text(node: ast.AST) -> bool:
    return isinstance(node, ast.Constant) and isinstance(node.value, str)


def _nodes(code: str) -> list[ast.AST]:
    """The code's syntax tree; empty when it does not parse."""
    try:
        return list(ast.walk(ast.parse(code)))
    except (SyntaxError, ValueError):
        return []


def _variables(code: str, nodes: list[ast.AST]) -> tuple[dict[str, list[ast.expr]], dict[str, int | str]]:
    """What the code sets each variable to with ``=``; and the number or text of each that is set once, at the start of
    a line, when all that follows of it in the code is reading it."""
    settings: dict[str, list[ast.Assign]] = {}
    reads: dict[str, list[int]] = {}
    for node in nodes:
        if isinstance(node, ast.Assign):
            for name in set(filter(None, map(_name, node.targets))):
                settings.setdefault(name, []).append(node)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            reads.setdefault(node.id, []).append(node.lineno)
    mentions = Counter(re.findall(r"\w+", code))  # however else a variable may be bound, it is named there
    only: dict[str, int | str] = {}
    for name, lines in reads.items():
        match settings.get(name):
            case [ast.Assign(targets=[_], value=ast.Constant(value=int(value) | str(value)), col_offset=0, lineno=line)
                  ] if mentions[name] == len(lines) + 1 and line <= min(lines):
                only[name] = value
    return {name: [node.value for node in found] for name, found in settings.items()}, only


def _name(node: ast.AST) -> str | None:
    return node.id if isinstance(node, ast.Name) else None


def _targets(nodes: list[ast.AST]) -> list[ast.expr | None]:
    """What each ``element`` in the code is given as its element; None where it is not called there, or with nothing."""
    calls = {id(node.func): _target(node) for node in nodes if isinstance(node, ast.Call)}
    return [calls.get(id(node)) for node in nodes if isinstance(node, ast.Attribute) and node.attr == "element"]


def _target(call: ast.Call) -> ast.expr | None:
    """What a call of ``element`` is given as its element: the first argument, or ``target=``."""
    given = [*call.args, *(option.value for option in call.keywords if option.arg == "target")]
    return given[0] if given else None


def _numbers_in(node: ast.AST) -> Iterator[int]:
    match node:
        case ast.Constant(value=int(number)):
            yield number
        case ast.Call(func=ast.Name(id="range"), args=[ast.Constant(value=int(first)), ast.Constant(value=int(end)), *_]):
            yield from range(first, min(end, first + MAX_ELEMENTS))


def _menu_items(tree: str) -> dict[int, bool]:
    """Each element number of a tree, and whether it is under a menu or popup heading that belongs to a window."""
    found: dict[int, bool] = {}
    part: list[str] = []
    hosted, in_header = False, True

    def close():
        for number, labels in _tree_labels("\n".join(part)).items():
            found[number] = hosted and any(_MENU_ITEM.search(words) for words in labels.all())

    for line in tree.splitlines():
        if _TREE_LINE.match(line):
            in_header = False
        elif _HEADER_START.match(line):
            in_header = True
        listed = _LISTED_ONLY.search(line) or (in_header and _SUPPLEMENT.search(line))
        if _PART.match(line) and not listed:
            close()
            part, hosted = [], bool(_HOSTED_MENU.match(line))
        else:
            part.append(line)
    close()
    return found


_ELEMENT_HEAD = re.compile(r"^Element \d+[ \t]*:[ \t]*$")
_TREE_LINE = re.compile(r"^Tree: ")


def without_element_reads(text: str) -> str:
    """The text without its reads of one element: each runs from an "Element N:" line (unindented, any line ending,
    spaces around the colon) that a "Tree: " line follows, as the driver writes one, to the next window, app or
    section heading, or the next such read. What is left is what shows whole windows; a result can hold both
    (``print(app.element(26).read())`` and then a click's observation). Page text that only looks like such a head
    (indented, or with no "Tree: " line after it) cuts nothing."""
    kept: list[str] = []
    inside = False
    lines = text.splitlines()
    for index, line in enumerate(lines):
        if _ELEMENT_HEAD.match(line) and index + 1 < len(lines) and _TREE_LINE.match(lines[index + 1]):
            inside = True
        elif _HEADER_START.match(line) or _PART.match(line):
            inside = False
        if not inside:
            kept.append(line)
    return "\n".join(kept)


def result_text(result: Any) -> str:
    """The text of a call's or a read's result, as ``saw`` reads it (an image block's data is not text)."""
    return _text(result)


def _text(result: Any) -> str:
    if isinstance(result, str):
        return result
    if isinstance(result, dict):
        # The raw MCP result (computer_use_agent/toolkit.py): text blocks; an image block's data is not text.
        return "\n".join(_text(value) for key, value in result.items() if key in ("content", "text"))
    if isinstance(result, (list, tuple)):
        return "\n".join(_text(value) for value in result)
    for name in ("content", "text", "data"):
        value = getattr(result, name, None)
        if value is not None:
            return _text(value)
    return ""


# The driver's attributes after an element's name ("Value: ...", "Secondary Actions: ..."), and a child written
# on the same line ("[24 container ...]"): what changes as the element is used, not which element it is.
_ATTRIBUTE = re.compile(r", [A-Z][A-Za-z ]*: ")
# The driver's fields that change as an element is used. With no name before them they follow the role with a space,
# not a comma ('text field Value: "abc"'), so they are cut wherever they start.
_USED_FIELD = re.compile(r"(?:^| )(?:Value|Selected text): ")
_INLINE_CHILD = re.compile(r" \[\d+ .*$")
_STATES = re.compile(r" ?\([^()]*\)")


def identity(words: str) -> str:
    """An element's role and name (what identifies it), as the driver writes them before its attributes, without its
    states and without what changes as it is used (a field's value, its selected text)."""
    head = _ATTRIBUTE.split(_INLINE_CHILD.sub("", words), 1)[0]
    head = _USED_FIELD.split(head, 1)[0]
    return " ".join(_STATES.sub("", head, count=1).split())


@lru_cache(maxsize=MAX_VERDICTS)  # a tree repeats its labels, and each call looks through them
def _name_of(words: str) -> str:
    """The name in an element's words, to compare: without its role, states and attributes, whatever its case."""
    return " ".join(_role_and_name(identity(words))[1].casefold().split())


def same_element(before: list[str], now: list[str]) -> bool:
    """Whether two reads show the same element: a role and name in common."""
    return bool({identity(w) for w in before} & {identity(w) for w in now})
