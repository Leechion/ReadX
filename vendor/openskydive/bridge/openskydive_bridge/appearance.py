"""Does a control still look as it did: one of watch_and_click's checks of "the same control".

The whole control is compared, not a small square around a point: the box of the text line under
the point (or a square where there is no text, ``same_control``), with ``PAD`` px around it, at the
same place in the window, shifted at most ``SHIFT`` px each way (the place is already held by the
position check; the shift only absorbs a pixel or two of rendering). Two measures, both must pass:

* **shape**: the edges of the greyscale crops (Pillow's FIND_EDGES) compared in ``BLOCK`` px
  blocks; the block that differs most counts, so one different letter or icon part is enough.
* **tone**: the crops shrunk to 4x4 average colours, compared per channel: a pressed, selected or
  lit look changes colour where its edges do not.

The text itself is compared by the text recognition (``same_control``), not here; this catches
what keeps its words: a pressed or selected look, a toggle that changes colour, an icon swapped.
The limits come from the earlier 25 px square's calibration and are to be checked again on real
window pictures: a false stop is the safe mistake.
"""

from dataclasses import dataclass

PAD = 4  # px around the control's box
SHIFT = 3  # px each way
BLOCK = 6  # px
SHAPE_LIMIT = 18.0  # largest block's mean edge difference (0-255)
TONE_LIMIT = 26.0  # mean difference of the 4x4 average colours, per channel (0-255)

Box = tuple[int, int, int, int]  # left, top, right, bottom in picture px; right and bottom excluded


@dataclass(frozen=True)
class Look:
    box: Box  # the crop, padded and kept inside the picture
    edges: object  # greyscale edges of the crop (a Pillow image)
    tone: object  # RGB, 4 x 4


@dataclass(frozen=True)
class Compared:
    same: bool
    shape: float | None  # None when the crop no longer fits in the picture
    tone: float | None


def _crop(image, box: Box) -> tuple[object, object] | None:
    from PIL import Image, ImageFilter

    left, top, right, bottom = box
    if left < 1 or top < 1 or right + 1 > image.width or bottom + 1 > image.height:
        return None
    if right - left < 4 or bottom - top < 4:
        return None
    grey = image.crop((left - 1, top - 1, right + 1, bottom + 1)).convert("L")
    edges = grey.filter(ImageFilter.FIND_EDGES).crop((1, 1, right - left + 1, bottom - top + 1))
    tone = image.crop(box).convert("RGB").resize((4, 4), Image.BOX)
    return edges, tone


def look(image, box: Box, limit: tuple[int, int] | None = None) -> Look | None:
    """How the control in ``box`` looks, padded by ``PAD`` px inside ``limit`` (the window's part), or None."""
    width, height = limit or (image.width, image.height)
    left, top, right, bottom = box
    padded = (max(1, left - PAD), max(1, top - PAD), min(width - 1, right + PAD), min(height - 1, bottom + PAD))
    taken = _crop(image, padded)
    return None if taken is None else Look(padded, *taken)


def compare(kept: Look, image) -> Compared:
    """Whether ``image`` shows at ``kept``'s place what ``kept`` showed, at the best small shift."""
    from PIL import Image, ImageChops, ImageStat

    left, top, right, bottom = kept.box
    blocks = (max(1, (right - left) // BLOCK), max(1, (bottom - top) // BLOCK))
    best: tuple[float, float] | None = None
    for dy in range(-SHIFT, SHIFT + 1):
        for dx in range(-SHIFT, SHIFT + 1):
            other = _crop(image, (left + dx, top + dy, right + dx, bottom + dy))
            if other is None:
                continue
            edges = ImageChops.difference(kept.edges, other[0])
            shape = float(edges.resize(blocks, Image.BOX).getextrema()[1])
            tone = sum(ImageStat.Stat(ImageChops.difference(kept.tone, other[1])).mean) / 3
            if best is None or (shape, tone) < best:
                best = (shape, tone)
    if best is None:
        return Compared(False, None, None)
    shape, tone = best
    return Compared(shape <= SHAPE_LIMIT and tone <= TONE_LIMIT, round(shape, 2), round(tone, 2))
