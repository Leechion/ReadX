"""Comparing two pictures of one window: did the pixels around a point change, and where.

Pure image differencing for local checks; nothing here knows about colours, layouts or targets.
It is PR #6's change gate (``streams/gate.py``) rebuilt on Pillow, which the driver already
depends on, so no array library is needed.

What counts as a change is measured in the picture's own pixels, not as a share of the window:
a checkbox of 22 pt is about 30 delivered pixels a side however large its window is, so a box or
threshold that grows with the window misses it. The box is a fixed size around the point, and
a change is at least ``MIN_PIXELS`` changed pixels spread over at least ``MIN_SIDE`` pixels each
way, so a blinking text caret (one or two pixels wide) is not one.

The box is small (25 px a side, about 18 pt on Retina): what changed must be under the point.
A focus ring drawn around the control, or a spinner or tooltip beside it, is outside the box
and does not count, since it says nothing about whether the click did what it was for. A tick
in a 22 pt checkbox, an icon that changes colour or a selection behind a row is under the
point. The other side: a click whose only effect is away from the point (a menu that opens
below a button that does not change itself) is seen as no change. The delivered pictures are
PNG, without compression noise, so a small difference per channel already counts: a light
selection colour (white to #e8f0fe differs by 23) is seen.
"""

from dataclasses import dataclass
from io import BytesIO

# A pixel counts as changed when one of its channels differs by more than this (0-255).
CHANNEL_THRESHOLD = 10
# A region changed when at least this many of its pixels did, over at least MIN_SIDE px each way.
MIN_PIXELS = 16
MIN_SIDE = 4
# The box around a point: this many pixels on each side of it.
RADIUS = 12


class Unreadable(ValueError):
    """The bytes are not a picture Pillow can read, or Pillow is not there."""


@dataclass(frozen=True)
class Change:
    changed: bool
    share: float  # of the compared region's pixels
    bbox: tuple[int, int, int, int] | None  # (x0, y0, x1, y1) of what changed, in the window's pixels
    pixels: int = 0  # how many changed
    comparable: bool = True  # False: the pictures differ in size, so nothing can be said

    def describe(self) -> str:
        if not self.comparable:
            return "the pictures differ in size"
        if self.changed:
            x0, y0, x1, y1 = self.bbox
            return f"{self.pixels} pixels changed over {x1 - x0}x{y1 - y0} px"
        return f"only {self.pixels} pixels changed" if self.pixels else "no pixel changed"


def decode(data: bytes):
    """A PNG or JPEG as an RGB Pillow image."""
    try:
        from PIL import Image, UnidentifiedImageError
    except ModuleNotFoundError as error:
        raise Unreadable("Pillow is not installed") from error
    try:
        with Image.open(BytesIO(data)) as image:
            return image.convert("RGB")
    except (UnidentifiedImageError, OSError, ValueError) as error:
        raise Unreadable(f"not a picture: {type(error).__name__}") from error


def box_around(x: float, y: float, width: int, height: int, radius: int = RADIUS) -> tuple[int, int, int, int]:
    """The region a check at (x, y) looks at, kept inside a width x height picture."""
    return (
        max(0, int(x) - radius),
        max(0, int(y) - radius),
        min(width, int(x) + radius + 1),
        min(height, int(y) + radius + 1),
    )


def compare(before, after, box: tuple[int, int, int, int] | None = None, *,
            threshold: int = CHANNEL_THRESHOLD, min_pixels: int = MIN_PIXELS, min_side: int = MIN_SIDE) -> Change:
    """How much of ``box`` (the whole picture without one) changed between two RGB images.

    Pictures of different sizes cannot be compared pixel for pixel (the window was resized, or
    delivered at another scale): ``comparable`` is False and nothing counts as changed.
    """
    from PIL import ImageChops

    if before.size != after.size:
        return Change(False, 0.0, None, comparable=False)
    if box is not None:
        before, after = before.crop(box), after.crop(box)
    x0, y0 = (box[0], box[1]) if box is not None else (0, 0)
    width, height = after.size
    total = width * height
    if total == 0:
        return Change(False, 0.0, None)
    red, green, blue = ImageChops.difference(before, after).split()
    largest = ImageChops.lighter(ImageChops.lighter(red, green), blue)
    mask = largest.point(lambda value: 255 if value > threshold else 0)
    count = mask.histogram()[255]
    share = count / total
    found = mask.getbbox()
    bbox = None if found is None else (found[0] + x0, found[1] + y0, found[2] + x0, found[3] + y0)
    spread = found is not None and min(found[2] - found[0], found[3] - found[1]) >= min_side
    return Change(count >= min_pixels and spread, share, bbox, count)
