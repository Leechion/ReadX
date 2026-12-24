"""The ``locate`` tool: where in an app's window a described target is, found by the local model.

It reads one fresh picture of the app's window through the driver (``window_frames``), runs the
local model on it off the event loop, and answers with a point in that picture's pixels. Those
are the pixels the driver's ``app.click(at=...)`` and ``run_plan``'s ``at`` take, so the point
can be clicked as it is. Nothing is clicked here.

The model always points somewhere, even when the target is not there, and its score does not
tell the two apart: on a real machine (Windows, CPU) absent targets scored 0.66 to 0.92, about
as high as present ones (0.69 to 0.996), each at the element most like the description. So a
point is said to be where the target, or what looks most like it, is, never proof that it is
there. Below ``MIN_SCORE`` (``OPENSKYDIVE_LOCATE_MIN_SCORE``) the answer is "not found with
enough confidence", with its score and no point at all (not even as a guess): that catches a
spread with nothing standing out, not an absent target. The score is the
model's probability inside the region it points at (``gui_actor.point_from_logits``), so it does
not change with the picture's or the target's size; an even spread scores 0. It is not
calibrated, and it cannot tell a target that is there from one that is not: on a Mac's GPU hits on
a synthetic grid scored 0.3 to 0.9 and a grid with nothing lit 0.00; on real windows (Linux GPU,
Windows CPU) absent targets scored 0.42 to 0.92, among the hits. So ``MIN_SCORE`` is 0.1, a floor
for "nothing stands out" only; any point above it is a candidate, checked by the text under it.
Below ``LOW_SCORE`` without a region, the answer suggests looking again with ``region`` around
the candidate: with one pass, in a large window a small target was hit 17 times in 100 in the whole
picture and 99 in 100 with a region around it (``qa/local-model/locate_bench.py``); the two passes
below close much of that gap, not all of it (small icons 20 of 24, rows of a list by their text less
than 70%).

The model sees the picture with its longer side at most 448 px, so in a large window a small
target is a few pixels. So when the picture (or the region) is larger than that, it takes two
passes: the whole picture scaled down finds a candidate, then a 448 x 448 crop of the original
pixels around it, seen unscaled, gives the point (``fine_box``; moved inside the window's part of
the picture near an edge, never into the rulers). Offline on a GB10 GPU this hit 166 of 166 targets
against 154 for one pass, the 21 px high Delete everything button 20 of 20 against 8, and did not
swap the adjacent Approve and Reject buttons; a call took about 177 ms against 72, with the same
memory. A larger single input side is not used: at 672 px every Approve went to the Reject beside
it. The fine pass's score is the answer's; a coarse point below ``MIN_SCORE`` takes no second pass.
``watch_and_click`` and the area mode call the model once (``locate_with``): their pictures are small
regions, seen at their own pixels already. ``region`` narrows the picture to a part of the window first. The part is
seen at its own pixels, scaled down only when its longer side is over 448 px (never up): a target
keeps its size, and a region of up to about 448 x 320 px costs no more than the whole picture.
A region must be at least 112 px (4 image tokens) each way: the score says "nothing" when the
target fills most of what the model sees.

A point found is kept by the driver for that picture: ``osd_locate_N = computer.app(<app>).point((x, y))``
right after the model answers, while that picture is still the app's latest (the agent's next
call waits for this one). The driver's Target holds its picture, so clicking
``computer.app(<app>).click(at=osd_locate_N)`` later means the same place even if the app's
picture was read again in between, when the bare (x, y) would be taken in the newer picture.
The driver keeps such names between calls on one connection.

It answers without a point when the picture cannot be had or used (refused, failed, the window
is not on screen, the driver says its coordinates are stale), and says why. When the model cannot
run (its files are not the pinned ones, it failed to load, too little free memory, scores that are
not numbers), it says "not available" and why; no failure of the model ends the agent's step.
"""

import asyncio
import logging
import math
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from .locate_model import Backend, BackendError, Located, ModelError, NotNow
from .pixels import Unreadable, decode
from .app_selector import DESCRIPTION as APP_DESCRIPTION
from .app_selector import selector
from .plan_steps import app_handle
from .window_frames import Frame, FrameSource, unusable  # noqa: F401 - unusable is also locate's

log = logging.getLogger(__name__)

TOOL = "locate"
TOOL_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["app", "target"],
    "properties": {
        "app": {"type": "string", "description": APP_DESCRIPTION},
        "target": {
            "type": "string",
            "description": "What to find, as you would tell a person: 'the Submit button', 'the third star'.",
        },
        "region": {
            "type": "array",
            "items": {"type": "number"},
            "minItems": 4,
            "maxItems": 4,
            "description": "Optional [x0, y0, x1, y1] in the picture's pixels: look only there. Give it first "
                           "for a small target in a large window, around where it should be (at least 112 px "
                           "each way).",
        },
    },
}
MIN_SCORE = 0.1  # a floor for "nothing stands out" (an even spread scores 0), not a test that the target is there
LOW_SCORE = 0.5  # below it, without a region, the answer suggests a region around the candidate
SCORE_SETTING = "OPENSKYDIVE_LOCATE_MIN_SCORE"
FINE_SIDE = 448  # the model's input side (gui_actor.SIDE): a crop this size is seen at its own pixels
MIN_REGION = 112  # px: 4 image tokens, so a target can be less than half of what the model sees
# Limits, so that no call of locate waits for ever. A timed-out driver call answers as a failed one; the
# model's thread cannot be stopped (by its limit or by a stop), so until it ends later calls answer "Not available:
# the local model is still working on an earlier picture" rather than run beside it.
BIND_TIMEOUT = 10.0  # keeping the point in the driver (the picture read and the text check have their own)
MODEL_TIMEOUT = 60.0  # one inference on a loaded model: measured 0.07 s (GB10) to 1.9 s (24-thread CPU)
LOAD_TIMEOUT = 300.0  # the call that also loads the model: measured 10 to 30 s, plus hashing the files once
TOOL_DESCRIPTION = (
    "Find a described target in an app's window with a local vision model, from a fresh picture of the "
    "window, in about 1 s on a GPU once the model is loaded, a few seconds on a CPU (two reads of the window and "
    "two passes of the model in a large window; the first call also loads it, which takes seconds). Answers "
    "with a point in that picture's pixels, which computer.app(...).click(at=(x, y)) and run_plan's `at` take "
    "as they are, or 'not found' when nothing stands out. The point is a candidate: what looks most like the "
    "description, given even when it is not there. The answer says what text the picture shows under it, or that "
    "it could not check. Use it for "
    "things the app's tree does not name well (icons, stars, canvas items). In a large window it looks twice: the "
    "whole picture scaled down, then the original pixels around that candidate. Among many similar small items "
    "(rows of a list, a palette) it can still pick the wrong one: give `region` around where it should be. "
    "It clicks nothing."
)
PROMPT_SECTION = """

## locate: a local model points at what you describe

`locate(app, target)`, a tool of its own (call it directly, never inside computer_use code), reads a fresh picture of the app's window and returns where the target is, in that
picture's pixels, and a name that keeps that point (`osd_locate_N`): click it as the answer says. When it
says "not found", it gives no point: do not click anything for it. Its point is a candidate: what looks most
like the target, given even when it is not there. The answer says what text the picture shows under the point (or that it could not
check): if that is not your target, do not click it.
In a large window it looks twice by itself: the whole picture scaled down, then the original pixels around
that candidate. Among many similar small items (rows of a list, a palette), pass `region=[x0, y0, x1, y1]` around
where the target should be, a few times its size each way (at least 112 px; it is seen at its own pixels, up to
448): it can pick the wrong one of them otherwise. Prefer an
element number from the tree when the tree names the target. When it does not (icons, small swatches, canvas
items), call locate rather than estimating the point from a screenshot yourself.
"""


@dataclass
class Found:
    """What one locate call did: the text for the model, the point if any, and a record for the run log."""

    text: str
    point: Located | None = None
    frame: Frame | None = None
    record: dict = field(default_factory=dict)


Run = Callable[..., Awaitable]
Bind = Callable[[str, int, int], Awaitable[str | None]]
Check = Callable[[str, Frame, int, int], Awaitable[Any]]  # point_check.text_checker


class Locate:
    def __init__(self, frames: FrameSource, backend: Backend, *, run: Run = asyncio.to_thread,
                 clock: Callable[[], float] = time.monotonic, min_score: float = MIN_SCORE,
                 bind: Bind | None = None, check: "Check | None" = None):
        self._frames = frames
        self._backend = backend
        self._run = run
        self._clock = clock
        self._min_score = min_score
        self._bind = bind
        self._check = check  # what is under a candidate point (point_check), or None
        self._busy: asyncio.Future | None = None  # an inference that outlived its limit and still runs

    async def __call__(self, arguments: object) -> Found:
        app, target = _read(arguments)
        if app is None or target is None:
            return Found("Not run: locate needs `app` (a name, or an app_id number) and a non-empty `target`.")
        region = arguments.get("region")
        if region is not None and not (isinstance(region, list) and len(region) == 4 and all(
                isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in region)):
            return Found("Not run: `region` must be four numbers [x0, y0, x1, y1].")
        record: dict = {"target_len": len(target)}  # its length only: a description can quote what is on screen
        started = self._clock()
        frame = await self._frames.latest(app)
        record["frame_ms"] = round((self._clock() - started) * 1000, 1)
        if isinstance(frame, str):
            record["result"] = "no picture"
            return Found(f"Not found: {frame}.", record=record)
        why = unusable(frame)
        if why is not None:
            record["result"] = "picture unusable"
            return Found(f"Not found: {why}.", frame=frame, record=record)
        try:
            image = decode(frame.data)
        except Unreadable as error:
            record["result"] = "picture unreadable"
            return Found(f"Not found: the window's picture could not be read ({error}).", frame=frame, record=record)
        offset = (0, 0)
        if region is not None:
            box = _box(region, frame)
            if isinstance(box, str):
                record["result"] = "bad region"
                return Found(f"Not run: {box}.", frame=frame, record=record)
            image, offset = image.crop(box), box[:2]
            record["region"] = [box[2] - box[0], box[3] - box[1]]  # its size only
        started = self._clock()
        if self._busy is not None and not self._busy.done():
            record["result"] = "model busy"
            return Found("Not available: the local model is still working on an earlier picture that took too "
                         "long. Try again in a while, or go on without it.", frame=frame, record=record)
        point = await locate_with(self._backend, image, target, self._limited, record)
        record["model_ms"] = round((self._clock() - started) * 1000, 1)
        # The model saw the picture (rulers included) scaled down: look again at the original pixels around its
        # point, inside the window's part only, never on the rulers.
        bounds = frame.content if region is None else image.size
        if not isinstance(point, str) and max(image.size) > FINE_SIDE and point.confidence >= self._min_score:
            crop = fine_box(point.x, point.y, *bounds)
            record["passes"] = 2
            started = self._clock()
            fine_record: dict = {}
            fine = await locate_with(self._backend, image.crop(crop), target, self._limited, fine_record)
            record["fine_ms"] = round((self._clock() - started) * 1000, 1)
            if isinstance(fine, str):
                record.update(result=fine_record.get("result"), fine_error=fine_record.get("error"))
                point = fine
            else:
                moved = Located(fine.x + crop[0], fine.y + crop[1], fine.confidence)
                # How far the fine pass moved the point: large shifts (another button?) show in the run log.
                record["fine_shift"] = [round(moved.x - point.x), round(moved.y - point.y)]
                point = moved
        if isinstance(point, str):
            return Found(point, frame=frame, record=record)
        point = Located(point.x + offset[0], point.y + offset[1], point.confidence)
        record["confidence"] = round(point.confidence, 3)
        if not frame.holds(point.x, point.y):
            record["result"] = "outside"
            log.warning("locate: the model answered a point outside the picture")
            return Found("Not found: the model answered a point outside the window's picture.", frame=frame,
                         record=record)
        x, y = round(point.x), round(point.y)
        size = f"{frame.width}x{frame.height} px"
        if point.confidence < self._min_score:
            record["result"] = "low score"
            # No coordinates: a point in the answer is one the model may click (review 4, N6).
            text = (f"Not found with enough confidence: nothing in the app's latest picture ({size}) stands out "
                    f"as {target!r}; the model's best score was {point.confidence:.2f}, below the "
                    f"{self._min_score:g} it needs. The target may not be in the window. Check the app's tree, or "
                    "look again with `region` around where it should be.")
            return Found(text, None, frame, record)
        record["result"] = "found"
        name = await self._bind(app, x, y) if self._bind is not None else None
        record["bound"] = name is not None
        text = (f"Candidate for {target!r}: ({x}, {y}) in the app's latest picture ({size}), score "
                f"{point.confidence:.2f}. It is what looks most like the description; the model gives one even when "
                "the target is not there, and its score does not tell. ")
        if self._check is not None:
            checked = await self._check(app, frame, x, y)
            record["checked"] = checked.result
            text += checked.note + " "
            if checked.names_lost and name is not None:  # the driver may have been reset: the name is gone
                name = None
                record["bound"] = False
        if region is None and point.confidence < LOW_SCORE:
            text += ("The score is low: if the target is small, look again with `region` around this candidate "
                     f"(at least {MIN_REGION} px each way) before clicking. ")
        if name is not None:
            text += (f"If it is the target, click it with {app_handle(app)}.click(at={name}): {name} keeps the point "
                     f"in this picture even if the app is read again. (x, y) as numbers, as in a run_plan step's "
                     "`at`, mean this place only while this picture is the app's latest.")
        else:
            text += f"If it is the target, click it with computer.app(...).click(at=({x}, {y})) or a run_plan step's `at`."
        return Found(text, Located(x, y, point.confidence), frame, record)

    async def _limited(self, function, *args):
        """``run(function, *args)``, at most MODEL_TIMEOUT (LOAD_TIMEOUT while the model is not loaded yet)."""
        limit = MODEL_TIMEOUT if getattr(self._backend, "loaded", True) else LOAD_TIMEOUT
        work = asyncio.ensure_future(self._run(function, *args))
        try:
            return await asyncio.wait_for(asyncio.shield(work), limit)
        except TimeoutError:
            self._hold(work)
            raise ModelTimeout(f"the local model did not answer within {limit:g} s") from None
        except asyncio.CancelledError:  # a stop: the thread runs on, so later calls must not run beside it
            self._hold(work)
            raise

    def _hold(self, work: asyncio.Future) -> None:
        if not work.done():
            self._busy = work
            work.add_done_callback(_quiet)


class ModelTimeout(Exception):
    """The model took longer than its limit; its thread goes on until it ends."""


def _quiet(work: asyncio.Future) -> None:
    if not work.cancelled():
        work.exception()  # read, so a late failure is not logged as never retrieved


async def locate_with(backend: Backend, image, target: str, run: Run, record: dict) -> Located | str:
    """The backend's point, or the sentence for the model when it cannot give one. Notes in ``record``.

    ``load_ms`` is noted on the call that loaded the model; ``result`` is ``model unavailable``
    or ``model failed`` when there is no point.
    """
    was_loaded = getattr(backend, "loaded", True)
    asked = time.monotonic()  # the clock Stopwatch uses: "entered" minus this is the wait for the model's thread
    try:
        point = await run(backend.locate, image, target)
    except BackendError as error:
        # Its words can name this computer's folders (the weights', the cache's), and the model may be a remote
        # one: the reason goes to the bridge's own log, the model gets a plain sentence.
        log.warning("locate: the local model cannot run: %s", error)
        record.update(result="model unavailable", error=type(error).__name__)
        if isinstance(error, ModelError):
            return "Not available: the local model gave no usable answer for this picture."
        if isinstance(error, NotNow):
            return ("Not available: the local model cannot load now (too little free memory); try again in a while, "
                    "or go on without it.")
        return "Not available: the local model cannot run here; go on without it."
    except ModelTimeout as error:
        log.warning("locate: %s", error)
        record.update(result="model timed out", error="timeout")
        return f"Not available: {error}."
    except Exception as error:  # noqa: BLE001 - a model failure is told to the model, not raised into the agent
        log.warning("locate: the model failed: %s", type(error).__name__)
        record.update(result="model failed", error=type(error).__name__)
        return f"Not available: the local model failed ({type(error).__name__})."
    finally:
        if not was_loaded and getattr(backend, "loaded", False):
            record["load_ms"] = getattr(backend, "load_ms", None)
    if not all(map(math.isfinite, (point.x, point.y, point.confidence))):
        record.update(result="model failed", error="not finite")
        return "Not available: the local model's answer was not a number."
    parts = getattr(point, "parts", None)
    if parts:  # OPENSKYDIVE_MODEL_TIMING=1 only
        record["model_parts"] = {"queue": round((parts["entered"] - asked) * 1000, 1),
                                 **{name: ms for name, ms in parts.items() if name != "entered"}}
    return point


def point_binder(call: Callable[[str, dict], Awaitable], authorize) -> Bind:
    """Keeps a point in the driver, in the app's latest picture, under a new name; None if it could not."""
    names = iter(range(1, 1 << 62))

    async def bind(app: str, x: int, y: int) -> str | None:
        name = f"osd_locate_{next(names)}"
        code = f"{name} = {app_handle(app)}.point(({x}, {y}))"
        if await authorize("Keep the point", code) is not None:
            return None
        try:
            result = await asyncio.wait_for(call("computer_use", {"title": "Keep the point", "code": code}),
                                            BIND_TIMEOUT)
        except Exception:  # noqa: BLE001 - the bare point is still given (a timeout too)
            log.warning("locate: could not keep the point in the driver")
            return None
        return None if getattr(result, "isError", False) else name

    return bind


def _box(region: list, frame: Frame) -> tuple[int, int, int, int] | str:
    """The region as a crop box inside the picture, or why it cannot be one."""
    x0, y0, x1, y1 = (round(v) for v in region)
    width, height = frame.content  # not into the driver's rulers
    x0, y0, x1, y1 = max(0, x0), max(0, y0), min(width, x1), min(height, y1)
    if x1 - x0 < MIN_REGION or y1 - y0 < MIN_REGION:
        return (f"`region` must be at least {MIN_REGION} px each way inside the picture "
                f"({frame.width}x{frame.height} px)")
    return x0, y0, x1, y1


def fine_box(x: float, y: float, width: int, height: int, side: int = FINE_SIDE) -> tuple[int, int, int, int]:
    """The fine pass's crop: ``side`` x ``side`` px centred on (x, y), moved inside ``width`` x ``height``.

    Shifted, never shrunk, near an edge, so the model always sees ``side`` px of picture (no padding); a picture
    narrower than ``side`` one way is taken whole that way.
    """
    w, h = min(side, width), min(side, height)
    x0 = min(max(0, round(x - w / 2)), width - w)
    y0 = min(max(0, round(y - h / 2)), height - h)
    return x0, y0, x0 + w, y0 + h


def min_score(env) -> float:
    """``OPENSKYDIVE_LOCATE_MIN_SCORE``, or ``MIN_SCORE``."""
    try:
        value = float(env.get(SCORE_SETTING) or MIN_SCORE)
    except ValueError:
        return MIN_SCORE
    return value if 0 <= value <= 1 else MIN_SCORE


def _read(arguments: object) -> tuple[str | int | None, str | None]:
    if not isinstance(arguments, dict):
        return None, None
    app, target = selector(arguments.get("app")), arguments.get("target")
    target = target.strip() if isinstance(target, str) and target.strip() else None
    return app, target
