"""What watch_and_click's area mode clicks: a solid block of one colour, the one the user agreed to.

The local model's score cannot tell the target from what looks like it, so in the area mode every
click is held to what the user saw when asked (the swatch and size from the first candidate):

* the block is grown from the point over pixels within ``TOLERANCE`` of the point's colour, inside
  a box it may not outgrow (``grow``); a block that reaches that box is too big;
* the block's whole box must be **even** (a button with words or an icon on it is not: each
  channel's spread over the box at most ``SPREAD``), of the **swatch's colour** (each channel's
  median within ``COLOUR`` of it: a dimming overlay changes it), of the **same size** (each side
  within ``SIZE`` of the agreed one, at least ``SIZE_PX``), and **without a text line** in it.

Pixels are read through Pillow only (CI has no numpy), and the growing is bounded, so a block costs
a few thousand pixel reads.
"""

from collections import deque
from collections.abc import Iterator
from dataclasses import dataclass

from PIL import ImageStat

TOLERANCE = 24  # per channel, from the point's colour, for a pixel to be in the block
SPREAD = 18.0  # per channel standard deviation over the block's box
COLOUR = 30  # per channel, the block's median from the swatch
SIZE = 0.15  # each side within this share of the agreed one
SIZE_PX = 2  # and at least this many px
MIN_SIDE = 6  # px: smaller is not a block that can be told
MAX_SHARE = 0.25  # of the area: a larger block is not a target

Box = tuple[int, int, int, int]  # left, top, right, bottom in picture px; right and bottom excluded


class Why(str):
    """Why a point is not a block of the agreed kind: the text says it (it may quote the window's text), ``code``
    names it without any of the window's text, for the run log."""

    code: str

    def __new__(cls, text: str, code: str) -> "Why":
        why = super().__new__(cls, text)
        why.code = code
        return why


@dataclass(frozen=True)
class Block:
    box: Box
    colour: tuple[int, int, int]  # median
    spread: float  # the largest channel's standard deviation over the box

    @property
    def size(self) -> tuple[int, int]:
        return self.box[2] - self.box[0], self.box[3] - self.box[1]

    @property
    def middle(self) -> tuple[int, int]:
        return (self.box[0] + self.box[2]) // 2, (self.box[1] + self.box[3]) // 2

    def describe(self) -> str:
        width, height = self.size
        r, g, b = self.colour
        return f"a block of about {width}x{height} px of colour #{r:02x}{g:02x}{b:02x}"


def grow(image, x: int, y: int, bound: Box) -> Block | Why:
    """The block of the point's colour around (x, y), not outgrowing ``bound``; or why there is none."""
    left, top, right, bottom = bound
    if not (left <= x < right and top <= y < bottom):
        return Why("the point is outside the area", "outside_area")
    pixels = image.load()
    seed = pixels[x, y][:3]
    seen = {(x, y)}
    queue = deque([(x, y)])
    x0 = x1 = x
    y0 = y1 = y
    while queue:
        px, py = queue.popleft()
        for nx, ny in ((px + 1, py), (px - 1, py), (px, py + 1), (px, py - 1)):
            if (nx, ny) in seen:
                continue
            if not (left <= nx < right and top <= ny < bottom):
                if _near(pixels[nx, ny][:3] if 0 <= nx < image.width and 0 <= ny < image.height else None, seed):
                    return Why("the block of the point's colour is larger than a target can be here", "too_large")
                continue
            if _near(pixels[nx, ny][:3], seed):
                seen.add((nx, ny))
                queue.append((nx, ny))
                x0, x1, y0, y1 = min(x0, nx), max(x1, nx), min(y0, ny), max(y1, ny)
    box = (x0, y0, x1 + 1, y1 + 1)
    if box[2] - box[0] < MIN_SIDE or box[3] - box[1] < MIN_SIDE:
        return Why("the point is on something too small to be told by its colour", "too_small")
    crop = image.crop(box).convert("RGB")
    stat = ImageStat.Stat(crop)
    return Block(box, tuple(int(v) for v in stat.median), max(stat.stddev))


def _near(colour, seed) -> bool:
    return colour is not None and all(abs(a - b) <= TOLERANCE for a, b in zip(colour, seed))


def agreed(image, x: int, y: int, area: Box, lines) -> Block | Why:
    """The first candidate's block, to show the user and hold every click to; or why it is not one."""
    width, height = area[2] - area[0], area[3] - area[1]
    block = grow(image, x, y, area)
    if isinstance(block, str):
        return PAST_EDGE if getattr(block, "code", None) == "too_large" else block  # grown up to the area's edge
    w, h = block.size
    if w * h > MAX_SHARE * width * height:
        return Why("the block at the point fills too much of the area to be a target", "too_large")
    why = _not_solid(block, lines)
    return why if why is not None else block


# The block at the point runs over the area's edge: it may be a target the area cuts off (a region a column short).
# Only the reason differs from "too_large"; it is not clicked either way.
PAST_EDGE = Why("the block of the point's colour runs past the area's edge", "past_edge")


def _past_edge(image, x: int, y: int, area: Box, kept: Block) -> Why | None:
    """``PAST_EDGE`` when the block at (x, y) grew too large only because the area cut it: grown without the area,
    it is a block of the agreed size that crosses the area's edge. Else None."""
    whole = grow(image, x, y, _reach(kept, x, y, (0, 0, image.width, image.height)))
    if isinstance(whole, str) or _other_size(whole, kept):
        return None
    box = whole.box
    inside = area[0] <= box[0] and area[1] <= box[1] and box[2] <= area[2] and box[3] <= area[3]
    return None if inside else PAST_EDGE


def _reach(kept: Block, x: int, y: int, within: Box) -> Box:
    """The box a block of the agreed size around (x, y) may grow in, with room to show it is larger, inside ``within``."""
    w, h = kept.size
    reach_x, reach_y = int(w * (1 + SIZE)) + SIZE_PX + 1, int(h * (1 + SIZE)) + SIZE_PX + 1
    return (max(within[0], x - reach_x), max(within[1], y - reach_y), min(within[2], x + reach_x + 1),
            min(within[3], y + reach_y + 1))


def _other_size(block: Block, kept: Block) -> bool:
    """Whether a side differs from the agreed one by more than ``SIZE`` of it (and ``SIZE_PX``)."""
    (bw, bh), (w, h) = block.size, kept.size
    return abs(bw - w) > max(SIZE * w, SIZE_PX) or abs(bh - h) > max(SIZE * h, SIZE_PX)


def matches(image, x: int, y: int, area: Box, kept: Block, lines) -> Block | Why:
    """The block at (x, y) when it is the agreed kind (even, same colour, same size, no text), else what differs."""
    w, h = kept.size
    block = grow(image, x, y, _reach(kept, x, y, area))
    if isinstance(block, str):
        return _past_edge(image, x, y, area, kept) or block
    if any(abs(a - b) > COLOUR for a, b in zip(block.colour, kept.colour)):
        return Why(f"the colour there (#{bytes(block.colour).hex()}) is not the agreed one (#{bytes(kept.colour).hex()})",
                   "other_colour")
    bw, bh = block.size
    if _other_size(block, kept):
        return Why(f"the block there is {bw}x{bh} px, not about {w}x{h} px as agreed", "other_size")
    why = _not_solid(block, lines)
    return why if why is not None else block


def _not_solid(block: Block, lines) -> Why | None:
    if block.spread > SPREAD:
        return Why("the block is not of one even colour (words or an icon may be on it)", "uneven")
    for text, box in lines:
        if box[0] < block.box[2] and block.box[0] < box[2] and box[1] < block.box[3] and block.box[1] < box[3]:
            return Why(f"there is text on the block ({text[:40]!r})", "text_on_block")
    return None


def changed(image, kept: Block) -> bool:
    """Whether the block's place no longer shows it: another colour there, not even any more, or a block of
    another size (grown from its middle: a side off by more than ``SIZE``, or no block that can be told)."""
    crop = image.crop(kept.box).convert("RGB")
    stat = ImageStat.Stat(crop)
    colour = tuple(int(v) for v in stat.median)
    if any(abs(a - b) > COLOUR for a, b in zip(colour, kept.colour)) or max(stat.stddev) > SPREAD:
        return True
    x, y = (kept.box[0] + kept.box[2]) // 2, (kept.box[1] + kept.box[3]) // 2
    block = grow(image, x, y, _reach(kept, x, y, (0, 0, image.width, image.height)))
    return isinstance(block, str) or _other_size(block, kept)


def find(image, area: Box, kept: Block, lines) -> Block | None:
    """A block of the agreed kind anywhere in the area, or None."""
    return next(_each(image, area, kept, lines), None)


def only(image, area: Box, kept: Block, lines) -> Block | None:
    """The block of the agreed kind in the area when there is exactly one, else None."""
    found = _each(image, area, kept, lines)
    first = next(found, None)
    return first if first is not None and next(found, None) is None else None


def _each(image, area: Box, kept: Block, lines) -> Iterator[Block]:
    """The blocks of the agreed kind in the area (``matches`` at points no farther apart than half its shorter side, so
    every such block holds one). Points already in a block looked at are skipped."""
    step = max(1, min(kept.size) // 2)
    pixels = image.load()
    looked: list[Box] = []
    for y in range(area[1], area[3], step):
        for x in range(area[0], area[2], step):
            if any(b[0] <= x < b[2] and b[1] <= y < b[3] for b in looked):
                continue
            if any(abs(a - b) > COLOUR for a, b in zip(pixels[x, y][:3], kept.colour)):
                continue
            block = matches(image, x, y, area, kept, lines)
            if not isinstance(block, str):
                looked.append(block.box)
                yield block
                continue
            grown = grow(image, x, y, _reach(kept, x, y, area))
            if not isinstance(grown, str):
                looked.append(grown.box)
