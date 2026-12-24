"""When watch_and_click's area mode must stop for what happens around and over the area.

Pictures are compared in blocks of ``BLOCK`` px of the picture, greyscale, by their mean
difference; a block differs above ``DIFFERS``. A changed block's neighbours are joined into patches.

* **Outside the area** (with ``MARGIN`` px around it left out), against the reference: a dialog or
  another page shows as many changed blocks (more than ``OUTSIDE_SHARE`` of them) or one patch
  wider or taller than ``OUTSIDE_SPAN`` of the window. A score or a timer changing is neither.
* **Over the area**, against the picture before (cells that stay lit after a click do not add up):
  a patch of more than ``INSIDE_SHARE`` of the area is something that came over it.
* **Text in the area** that the reference had not (numbers aside): a message over the area. Text
  recognition's misreadings are not new text: a line with no letter or digit (``||`` read off a grid
  line, but also ``?`` or ``✕``), or a line the reference had, read in its place with one letter
  swapped for a look-alike (``_misread``: "buy a lite" for "Buy a life").

What these cannot see is said to the user when asked: a dimming overlay on a dark page, a small
pop-up inside the area (the colour check of every click is what holds there), anything under
``BLOCK`` px.
"""

import re
from dataclasses import dataclass

from PIL import Image

BLOCK = 32  # px of the picture
DIFFERS = 26.0  # mean greyscale difference of a block (0-255)
MARGIN = 8  # px around the area left out of the outside comparison
OUTSIDE_SHARE = 0.10
OUTSIDE_SPAN = 0.25
INSIDE_SHARE = 0.30

Box = tuple[int, int, int, int]  # left, top, right, bottom in picture px; right and bottom excluded


@dataclass(frozen=True)
class Grid:
    """A picture's window part as greyscale block means."""

    columns: int
    rows: int
    means: tuple[float, ...]  # row by row


def grid(image, content: tuple[int, int]) -> Grid:
    width, height = content
    columns, rows = max(1, width // BLOCK), max(1, height // BLOCK)
    grey = image.crop((0, 0, columns * BLOCK, rows * BLOCK)).convert("L")
    small = grey.resize((columns, rows), resample=Image.Resampling.BOX)  # each block's mean
    return Grid(columns, rows, tuple(float(v) for v in small.getdata()))


def _changed(before: Grid, after: Grid) -> set[tuple[int, int]] | None:
    if (before.columns, before.rows) != (after.columns, after.rows):
        return None
    return {(i % before.columns, i // before.columns) for i, (a, b) in enumerate(zip(before.means, after.means))
            if abs(a - b) > DIFFERS}


def _blocks(area: Box, columns: int, rows: int, margin: int = 0) -> set[tuple[int, int]]:
    """The blocks that touch ``area`` (grown by ``margin``)."""
    left, top = max(0, (area[0] - margin) // BLOCK), max(0, (area[1] - margin) // BLOCK)
    right, bottom = min(columns, (area[2] + margin - 1) // BLOCK + 1), min(rows, (area[3] + margin - 1) // BLOCK + 1)
    return {(c, r) for c in range(left, right) for r in range(top, bottom)}


def _patches(cells: set[tuple[int, int]]) -> list[set[tuple[int, int]]]:
    left, found = set(cells), []
    while left:
        start = left.pop()
        patch, todo = {start}, [start]
        while todo:
            c, r = todo.pop()
            for n in ((c + 1, r), (c - 1, r), (c, r + 1), (c, r - 1)):
                if n in left:
                    left.discard(n)
                    patch.add(n)
                    todo.append(n)
        found.append(patch)
    return found


def differing(one: Grid, other: Grid) -> int | None:
    """How many blocks of two pictures of the same window differ (``DIFFERS``); None when their sizes differ."""
    changed = _changed(one, other)
    return None if changed is None else len(changed)


def outside(reference: Grid, now: Grid, area: Box) -> str | None:
    """Why the window around the area is no longer the one agreed to, or None."""
    changed = _changed(reference, now)
    if changed is None:
        return "the window changed size"
    inner = _blocks(area, now.columns, now.rows, MARGIN)
    out = {(c, r) for c in range(now.columns) for r in range(now.rows)} - inner
    moved = changed & out
    if not out:
        return None
    if len(moved) > OUTSIDE_SHARE * len(out):
        return f"{len(moved)} of {len(out)} parts of the window around the area changed (a dialog or another page)"
    for patch in _patches(moved):
        span_x = max(c for c, _ in patch) - min(c for c, _ in patch) + 1
        span_y = max(r for _, r in patch) - min(r for _, r in patch) + 1
        if span_x > OUTSIDE_SPAN * now.columns or span_y > OUTSIDE_SPAN * now.rows:
            return "something wide or tall appeared around the area (a dialog, a bar or another page)"
    return None


def over(before: Grid, now: Grid, area: Box) -> str | None:
    """Why something seems to have come over the area since the picture before, or None."""
    changed = _changed(before, now)
    if changed is None:
        return "the window changed size"
    inner = _blocks(area, now.columns, now.rows)
    for patch in _patches(changed & inner):
        if len(patch) > INSIDE_SHARE * len(inner):
            return f"something covering {len(patch)} of the area's {len(inner)} parts appeared over it"
    return None


def _words(text: str) -> str:
    return re.sub(r"\d+", "#", " ".join(text.split()).casefold())


def wordy(text: str) -> bool:
    """Whether a line is more than numbers (a score, a timer): it has a letter."""
    return any(ch.isalpha() for ch in text)


def placed_lines_in(lines, area: Box) -> list[tuple[str, Box]]:
    """The text lines inside the area (their middle in it), as recognised, each with its box."""
    found = []
    for text, box in lines:
        mx, my = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
        if area[0] <= mx < area[2] and area[1] <= my < area[3]:
            found.append((text, tuple(box)))
    return found


def lines_in(lines, area: Box) -> list[str]:
    """The text lines inside the area (their middle in it), as recognised."""
    return [text for text, _ in placed_lines_in(lines, area)]


# Letters text recognition swaps for each other, case folded: they differ by a small stroke or a
# gap. Only letters: a line with a digit is never taken as a misreading.
LOOK_ALIKE = ("il|!", "ft", "ce", "uv")
MISREAD_FROM = 6  # characters: a shorter line ("OK", "Win", "Start") must be read exactly


def _cjk(text: str) -> bool:
    """Whether a line has a Han, Hiragana, Katakana or Hangul character: one of them is a word."""
    return bool(re.search("[\u1100-\u11ff\u3040-\u30ff\u3130-\u318f\u31f0-\u31ff\u3400-\u4dbf"
                          "\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\U00020000-\U0003ffff]", text))


def _misread(now: str, known: str) -> bool:
    """Whether the line ``now`` can be the reference line ``known`` misread: no digit and no CJK
    character in either (digits are merged in the comparison, and a CJK character is a whole word),
    ``known`` at least ``MISREAD_FROM`` characters, and the two, case folded and spaces joined, the
    same but for one letter swapped for its look-alike (``LOOK_ALIKE``). Nothing added or taken away:
    "Cancel?" for "Cancel" or "You lost" for "You lose" is not a misreading."""
    if any(ch.isdigit() for ch in now + known) or _cjk(now + known):
        return False
    a, b = " ".join(now.split()).casefold(), " ".join(known.split()).casefold()
    if len(b) < MISREAD_FROM or len(a) != len(b):
        return False
    swapped = [(x, y) for x, y in zip(a, b) if x != y]
    return len(swapped) == 1 and any(swapped[0][0] in group and swapped[0][1] in group for group in LOOK_ALIKE)


def same_place(a: Box, b: Box) -> bool:
    """Whether two recognised lines' boxes are the same line read twice: their vertical middles within
    half the taller line's height (a line above or below is a whole line height away), and their widths
    overlapping by at least half the narrower one (a line beside it overlaps little or not at all).
    Recognition's boxes move by a few px between pictures; both bounds allow that for lines of 8 px and
    more, and text recognition reads nothing smaller."""
    height = max(a[3] - a[1], b[3] - b[1])
    if abs((a[1] + a[3]) - (b[1] + b[3])) / 2 > height / 2:
        return False
    overlap = min(a[2], b[2]) - max(a[0], b[0])
    return overlap >= 0.5 * min(a[2] - a[0], b[2] - b[0])


def new_text(reference: list[tuple[str, Box]], now: list[tuple[str, Box]]) -> str | None:
    """A line in the area the reference did not have, numbers aside (a score may count), or None. Both
    are (text, box) as ``placed_lines_in`` gives them.

    Not new: a line with no letter or digit (``||``, ``-``, ``?``, ``✕``: grid lines and symbols,
    wherever they are), and a reference line misread in its own place (``_misread`` and
    ``same_place``). Any other line with a letter is new, so a message over the area still stops: it
    is not one look-alike letter off a reference line of 6 or more characters without digits or CJK,
    or it is not where that line was ("buy a lite" as a new button under "Buy a life"). A line the same
    as a reference line, as compared (digits merged), is not new wherever it is, as before: an exact
    copy of an old line showing elsewhere is not caught, nor a number changing in a line.
    """
    known = [(text, _words(text), box) for text, box in reference]
    exact = {words for _, words, _ in known}
    for text, box in now:
        if not any(ch.isalnum() for ch in text):
            continue
        words = _words(text)
        if not words.strip("# ") or words in exact:
            continue
        if any(_misread(text, line) and same_place(box, place) for line, _, place in known):
            continue
        return f"new text appeared in the area ({text[:40]!r})"
    return None
