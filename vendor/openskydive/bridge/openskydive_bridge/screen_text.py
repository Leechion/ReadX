"""Text recognition for a window picture where the driver has none (Linux): RapidOCR, run on this computer.

The driver reads text in a window picture on macOS (Vision) and Windows (Windows OCR) and puts it in the capture's
``visualText`` (computer-use 8f79c0b, ``protocol/captures.py``). Its Linux side has none, so ``watch_and_click`` was
not offered there: it holds to one control by its text, and its area mode stops for new words in the area.

``visual_text`` makes the same ``visualText`` from a picture, in that contract's shape (source, status, language,
truncated, lines of text and rect in the picture's pixels, at most ``MAX_LINES`` lines and ``MAX_UTF16`` UTF-16 units),
so it can move into the driver's Linux capture as it is. Until then ``fill`` puts its lines where the driver's would
be (``point_check.parse``'s ``elements``, in the capture's pixels), from the picture the same read delivered.

RapidOCR (``rapidocr_onnxruntime``, the ``local-ocr`` extra) is optional: without it ``recognizer`` is None, and
``watch_and_click`` stays off on Linux, saying why. Its models ship inside the package: nothing is downloaded, and no
picture or text leaves the computer. A recognition that fails is never taken for a window without text: ``fill``
then answers why, and the look that needed it fails (the area mode would otherwise miss new words).
"""

import asyncio
import logging
import os
import sys
import threading
from typing import Any, Callable

from .pixels import Unreadable, decode
from .window_frames import frame_from_result

log = logging.getLogger(__name__)

SOURCE = "linuxRapidOCR"  # the contract's provider name; the driver's enum has windowsOCR and macOSVision
MAX_LINES = 64  # computer-use's MAX_VISUAL_LINES
MAX_UTF16 = 8192  # computer-use's MAX_VISUAL_UTF16
MAX_TEXT = 256  # characters of a line, as the contract allows
MIN_SCORE = 0.5  # RapidOCR's confidence below which a line is left out (noise on icons and pictures)
THREADS = 8  # ONNX Runtime threads for one recognition
OCR_TIMEOUT = 10.0  # s for one recognition; past it the look that needed it fails
INSTALL = 'uv pip install --python bridge/.venv -e "bridge[local-ocr]"'

Engine = Callable[[Any], Any]  # RapidOCR: a picture in, (lines, timings) out
Recognizer = Callable[[Any], dict]  # a Pillow picture in, a visualText out


def unavailable(system: str | None = None, engine_class=None) -> str | None:
    """Why this machine has no text recognition of its own for the driver's pictures, or None when it has."""
    system = system or sys.platform
    if not system.startswith("linux"):
        return "the driver's own text recognition is used here"
    if engine_class is None:
        try:
            from rapidocr_onnxruntime import RapidOCR  # noqa: F401
        except Exception as error:  # noqa: BLE001 - missing, or a broken install: both leave it off
            return f"RapidOCR is not installed ({type(error).__name__}); install it with {INSTALL}"
    return None


def recognizer(system: str | None = None, engine_class=None) -> Recognizer | None:
    """The picture-to-``visualText`` function for this machine, or None (see ``unavailable``).

    The engine loads on first use (about 1 s), once, on one thread at a time: RapidOCR's sessions are not shared
    across threads here.
    """
    why = unavailable(system, engine_class)
    if why is not None:
        if (system or sys.platform).startswith("linux"):
            log.info("No text recognition for window pictures: %s", why)
        return None
    lock, engines = threading.Lock(), []

    def recognize(image) -> dict:
        with lock:
            if not engines:
                if engine_class is not None:
                    engines.append(engine_class())
                else:
                    from rapidocr_onnxruntime import RapidOCR

                    # No angle classifier (a window's text is not upside down) and up to THREADS threads: about
                    # 0.11 s instead of 0.2 s for a 900x880 window on a 20-core arm64 machine (12-18), which keeps
                    # a driver read and its text inside the area mode's CHECK_DEADLINE there.
                    threads = max(1, min(THREADS, os.cpu_count() or 1))
                    engines.append(RapidOCR(use_cls=False, intra_op_num_threads=threads))
            return visual_text(image, engines[0])

    return recognize


def visual_text(image, engine: Engine) -> dict:
    """The ``visualText`` of a Pillow picture, its rects in that picture's pixels, read top to bottom."""
    raw = engine(image)
    found = raw[0] if isinstance(raw, tuple) else raw
    lines = []
    for item in found or []:
        try:
            box, text, score = item[0], str(item[1]), float(item[2])
            xs, ys = [float(p[0]) for p in box], [float(p[1]) for p in box]
        except (TypeError, ValueError, IndexError):
            continue
        text = " ".join(text.split())[:MAX_TEXT]
        left, top = max(0.0, min(xs)), max(0.0, min(ys))
        width, height = max(xs) - left, max(ys) - top
        if not text or score < MIN_SCORE or width <= 0 or height <= 0:
            continue
        lines.append({"text": text, "rect": {"x": left, "y": top, "width": width, "height": height}})
    lines.sort(key=lambda line: (line["rect"]["y"], line["rect"]["x"]))
    kept, units, truncated = [], 0, False
    for line in lines:
        units += len(line["text"].encode("utf-16-le")) // 2
        if len(kept) == MAX_LINES or units > MAX_UTF16:
            truncated = True
            break
        kept.append(line)
    return {"source": SOURCE, "status": "partial" if truncated else "complete", "language": None,
            "truncated": truncated, "lines": kept}


def fill(found: dict, result: Any, recognize: Recognizer) -> dict | str:
    """``found`` (``point_check.parse``) with lines recognised in the picture ``result`` delivered, or why not.

    Only where the driver gave no lines: its own recognition is kept wherever it has one. The lines are put in the
    capture's pixels, as the driver's are, through the window's part of the delivered picture (no rulers).
    """
    if found.get("elements"):
        return found
    from .point_check import content_of

    frame = frame_from_result(result, 0.0)
    if isinstance(frame, str):
        return f"no picture to read the text of ({frame})"
    source = found.get("source")
    if not (isinstance(source, list) and len(source) == 2 and all(isinstance(v, int) and v > 0 for v in source)):
        source = list(frame.content)
    content = content_of(frame, (source[0], source[1]))
    if content is None:
        return "the picture's size does not agree with the capture's"
    try:
        image = decode(frame.data).crop((0, 0, content[0], content[1]))
        visual = recognize(image)
    except Unreadable as error:
        return f"the picture could not be read ({error})"
    except Exception as error:  # noqa: BLE001 - a recognition that failed is not a window without text
        log.warning("Text recognition failed: %s", type(error).__name__)
        return f"text recognition failed ({type(error).__name__})"
    sx, sy = source[0] / content[0], source[1] / content[1]
    elements = [[line["text"], line["rect"]["x"] * sx, line["rect"]["y"] * sy, line["rect"]["width"] * sx,
                 line["rect"]["height"] * sy] for line in visual["lines"]]
    return {**found, "source": source, "elements": elements, "detail": "", "provider": visual["source"]}



async def filled(found: dict, result: Any, recognize: Recognizer | None, timeout: float = OCR_TIMEOUT) -> dict | str:
    """``fill`` off the event loop, within ``timeout`` s; ``found`` as it is without a recognizer."""
    if recognize is None or found.get("elements"):
        return found
    try:
        return await asyncio.wait_for(asyncio.to_thread(fill, found, result, recognize), timeout)
    except TimeoutError:
        return f"text recognition took longer than {timeout:g} s"
