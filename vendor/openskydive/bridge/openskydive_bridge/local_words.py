"""The recognizer on this machine: it writes down a sentence as it is spoken, for the one word table (RFC v2,
``voice_decide.HOLD``): a short sentence with a holding word pauses the task at once, before any model hears it. On
2026-12-18 a synthetic "停一下" was heard as "轻一点" by the cloud model 3 times in 4: a hard pause cannot depend on a
model far away hearing two syllables right. Everything else is the ear's to decide.

A small streaming recognizer (``Spotter``, by default sherpa-onnx with the X-ASR 160 ms Chinese and English model,
open weights, Apache-2.0, run on this machine, nothing sent).

The model is fetched only when the person asks (voice_models.py). It is looked for in ``OPENSKYDIVE_VOICE_MODEL`` or
``~/.cache/openskydive/voice/``; without it, or without sherpa-onnx, there is no spotter and every sentence goes
to the cloud model as before.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Protocol


log = logging.getLogger(__name__)

RATE = 16000
MODEL_DIR = "sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-int8-2026-06-05"

class Spotter(Protocol):
    """Writes down one sentence at a time, as it is spoken. 16 kHz 16-bit mono PCM."""

    def begin(self) -> None: ...
    def accept(self, pcm16: bytes) -> str: ...  # the text so far
    def finish(self) -> str: ...  # the whole sentence


class SherpaSpotter:
    """A sherpa-onnx streaming transducer, greedy search. ``lead_s`` of silence starts each sentence (a word said
    alone, "停", was written down as nothing a fifth of the time without it; with 0.5 s, 271 of 400 commands right
    instead of 243), and ``tail_s`` ends it so the model's right context reaches the last syllable. Both are decoded
    at once, not waited for."""

    def __init__(self, model_dir: Path, threads: int = 2, lead_s: float = 0.5, tail_s: float = 0.48):
        import numpy as np
        import sherpa_onnx

        def pick(stem: str) -> str:
            for pattern in (f"{stem}*.int8.onnx", f"{stem}*.onnx"):
                if found := sorted(model_dir.glob(pattern)):
                    return str(found[0])
            raise FileNotFoundError(stem)

        self._np = np
        self._r = sherpa_onnx.OnlineRecognizer.from_transducer(
            tokens=str(model_dir / "tokens.txt"), encoder=pick("encoder"), decoder=pick("decoder"),
            joiner=pick("joiner"), num_threads=threads, sample_rate=RATE, decoding_method="greedy_search")
        self._lead = np.zeros(int(lead_s * RATE), np.float32)
        self._tail = np.zeros(int(tail_s * RATE), np.float32)
        self._s = None
        self._text = ""

    def begin(self) -> None:
        self._s, self._text = self._r.create_stream(), ""
        self._s.accept_waveform(RATE, self._lead)

    def _decode(self) -> str:
        decoded = False
        while self._r.is_ready(self._s):
            self._r.decode_stream(self._s)
            decoded = True
        if decoded:
            self._text = self._r.get_result(self._s).strip()
        return self._text

    def accept(self, pcm16: bytes) -> str:
        if self._s is None or not pcm16:
            return self._text
        self._s.accept_waveform(RATE, self._np.frombuffer(pcm16, self._np.int16).astype(self._np.float32) / 32768.0)
        return self._decode()

    def finish(self) -> str:
        if self._s is None:
            return ""
        self._s.accept_waveform(RATE, self._tail)
        self._s.input_finished()
        text = self._decode()
        self._s = None
        return text


def model_dir() -> Path | None:
    configured = os.environ.get("OPENSKYDIVE_VOICE_MODEL")
    path = Path(configured) if configured else Path.home() / ".cache" / "openskydive" / "voice" / MODEL_DIR
    return path if (path / "tokens.txt").is_file() else None


def available() -> bool:
    """Whether the spotter can be made here: the model on disk and sherpa-onnx and numpy installed. Cheap."""
    import importlib.util

    return model_dir() is not None and all(importlib.util.find_spec(name) for name in ("sherpa_onnx", "numpy"))


def default_spotter() -> Spotter | None:
    """The sherpa-onnx spotter when sherpa-onnx and the model are on this machine, else None. Slow (about a second):
    call it off the event loop."""
    path = model_dir()
    if path is None:
        return None
    try:
        return SherpaSpotter(path)
    except Exception as error:  # noqa: BLE001 - no spotter is a working state: the cloud model hears everything
        log.info("No local command spotter: %s", type(error).__name__)
        return None
