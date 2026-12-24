"""How many lines two whole trees of an app differ by, beside the numbers a driver session gives its elements anew.

After a pause the driver's worker is new: it knows the app by another id, which the tree shows, and may give its
elements other numbers, so the trees of an untouched window differ. This tells that apart from an app that changed. It
is only for what the model is told and for the run log. Whether a plan may go on is ``plan_runner._changed``'s, for
which a new number is a change.

The driver writes element numbers in many places (first on a line, ``[22 container]``, ``Selection [14]``,
``Menus unexpanded: 33–38``). So they are not cut out by pattern. Lines alike but for their numbers are paired, which
gives each old element its new number, and a number elsewhere may only have changed as its element's did. A number in
an app's own text must be the same, unless it stands where the driver writes an element's number or a reference: a
line of its own that reads "325 apples", or "Inbox | 325 unread", looks like an element. So the count is a lower bound.
"""

import re
from collections import defaultdict
from itertools import chain, zip_longest

from .tree_lines import Element, elements_on

# The most numbers read from one tree, whose text may hold any ("1–4999", again and again). This runs on the event loop,
# so the rest of a tree with more is compared as it is written: renumbered, it counts as changed.
MAX_READ = 50_000
MAX_NUMBER = 10**8  # an element's number has at most 8 digits here, as in _RANGE and _NESTED
_APP_ID = re.compile(r"computer\.app\([^()\n]*\)")  # another id of the same app in each driver session
_QUOTED = re.compile(r'(?<!\S)"[^"\n]*"')  # a window's title, a value
_NUMBERS = re.compile(r"[0-9]+(?:(?:–|, )[0-9]+)*")  # a number, or a set of them: "5", "5–7, 9"
_RANGE = re.compile(r"([0-9]{1,8})–([0-9]{1,8})")
_NESTED = re.compile(r" \[([0-9]{1,8}) (?=[^\[\]]*\]$)")
_REFERS = re.compile(r"(?:\[|\belements? |\blabel |\bLabels for: )$")
_REFERS_WITHIN = len("Labels for: ") + 1


def changed_lines(before: str, after: str) -> int:
    """The lines that say something else, are gone or are new; a line replaced by another counts once."""
    if before == after:
        return 0
    was, now = _lines(before), _lines(after)
    waiting = defaultdict(list)
    for line in reversed(was):
        waiting[line.shape].append(line)
    pairs = [(waiting[line.shape].pop(), line) for line in now if waiting[line.shape]]
    renumbered: dict[str, str] = {}
    for old, new in pairs:
        if len(old.elements) == len(new.elements):
            for number, other in zip(old.elements, new.elements):
                renumbered.setdefault(number, other)
    _learn_nested(pairs, renumbered)
    count = max(len(was), len(now)) - len(pairs) + sum(not old.same(new, renumbered) for old, new in pairs)
    if count == 0:  # the same lines, in another order
        count = sum(old.shape != new.shape for old, new in zip_longest(was, now))
    return count


def _learn_nested(pairs: "list[tuple[_Line, _Line]]", renumbered: dict[str, str]) -> None:
    """An element shown only inside another's line (``23 link Download [22 container]``): its number is below the
    highest the tree shows, which an app's own "[300 items]" mostly is not."""
    highest = max(map(int, renumbered), default=0), max(map(int, renumbered.values()), default=0)
    for old, new in pairs:
        if len(old.nested) == len(new.nested):
            for number, other in zip(old.nested, new.nested):
                if int(number) < highest[0] and int(other) < highest[1]:
                    renumbered.setdefault(number, other)


class _Line:
    __slots__ = ("elements", "nested", "numbers", "shape")

    def __init__(self, line: str, read: "_Reader") -> None:
        line = _APP_ID.sub("computer.app()", line)
        elements = read.elements(line)
        self.elements = [str(element.number) for element in elements]
        self.nested = _NESTED.findall(line)
        starts = {element.at for element in elements if element.at is not None}
        # Each number, and whether it may stand for an element. All may on a line that shows no element of its own.
        self.numbers = [
            (number, not starts or found.start() in starts
             or _REFERS.search(line, max(0, found.start() - _REFERS_WITHIN), found.start()) is not None)
            for found in _NUMBERS.finditer(line) for number in read.each(found[0])
        ]
        # The spaces that align columns go with the width of the numbers.
        self.shape = " ".join(_NUMBERS.sub("#", line).split())

    def same(self, new: "_Line", renumbered: dict[str, str]) -> bool:
        return len(self.numbers) == len(new.numbers) and all(
            number == other or (refers and renumbered.get(number) == other)
            for (number, refers), (other, _) in zip(self.numbers, new.numbers))


def _lines(tree: str) -> list[_Line]:
    read = _Reader()
    return [_Line(line, read) for line in tree.splitlines()]


class _Reader:
    """Reads the elements and the sets of numbers of one tree, up to MAX_READ numbers."""

    def __init__(self) -> None:
        self.left = MAX_READ

    def elements(self, line: str) -> list[Element]:
        """The line's elements, without those that only a quoted text of the app seems to show."""
        if self.left <= 0:
            return []
        try:
            found = elements_on(_QUOTED.sub(lambda text: "_" * len(text[0]), line))
        except ValueError:  # more digits than int() reads: no element's number
            return []
        self.left -= len(found)
        return [element for element in found if element.number < MAX_NUMBER]

    def each(self, numbers: str) -> list[str]:
        """The numbers of a set; a range that is none, or more than is left, as it is written."""
        return list(chain.from_iterable(map(self._span, numbers.split(", "))))

    def _span(self, part: str) -> list[str]:
        found = _RANGE.fullmatch(part)
        if found is None:
            return [part]
        first, last = int(found[1]), int(found[2])
        if not 0 <= last - first < self.left:
            return [part]
        self.left -= last - first + 1
        return [str(number) for number in range(first, last + 1)]
