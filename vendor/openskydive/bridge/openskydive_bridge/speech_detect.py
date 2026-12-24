"""Says when the user starts and stops speaking, from 16 kHz 16-bit mono PCM, as it comes, on this machine.

It is what holds the hands: the moment speech starts the run is held (``LiveVoice``), before any model has
heard a word, so how fast the hands stop does not depend on the network or on the model understanding.

Each 20 ms block is called voiced or not; speech starts at the first of ``onset_blocks`` voiced blocks in a row
and ends after ``end_ms`` without one. The last ``preroll_ms`` before a start are kept, so what is sent on starts
with the first syllable. What calls a block voiced:

* ``SpeechDetector`` (``energy``): loudness ``margin_db`` above a noise floor that follows quiet blocks only and
  starts at ``min_db``. In steady noise above about -38 dBFS it takes the noise for speech and never lets go:
  the floor stops following while it hears "speech" (2026-12-19, ``qa/replay/speech_detect_eval.py``).
* ``FloorDetector`` (``floor``): loudness ``margin_db`` above the floor, taken as the quietest tenth of the last
  ``floor_s`` of blocks, whatever was heard: steady noise becomes the floor within that time, so noise that comes
  on holds the hands once, then lets go.
* ``SileroDetector`` (``silero``): the Silero VAD model (MIT, open weights, ``silero_vad.onnx``) through
  sherpa-onnx, a decision every 32 ms. Needs the model file; see ``silero_path``.
* ``EitherDetector`` (``either``): voiced when either of ``floor`` and ``silero`` says so: it errs toward holding.
"""

from __future__ import annotations

import math
import os
from collections import deque
from dataclasses import dataclass
from pathlib import Path

RATE = 16000
BLOCK_MS = 20
BLOCK_BYTES = RATE * 2 * BLOCK_MS // 1000


@dataclass(frozen=True)
class Edge:
    kind: str  # "start", "end", or "cancel": a start that turned out to be no speech (``ConfirmDetector``)
    at_ms: float  # on the stream's clock: milliseconds of audio fed before it
    preroll: bytes = b""  # with "start": the audio just before and including the onset blocks


def _rms(block: bytes) -> float:
    samples = memoryview(block).cast("h")
    return math.sqrt(sum(s * s for s in samples) / len(samples))


class _Blocks:
    """Cuts audio into 20 ms blocks, asks ``_voiced`` of each, and turns runs of answers into edges."""

    def __init__(self, onset_blocks: int = 2, end_ms: float = 500.0, preroll_ms: float = 300.0):
        self.onset_blocks = onset_blocks
        self.end_blocks = max(1, round(end_ms / BLOCK_MS))
        self.continuation_blocks = 0  # optional longer deadline for an unfinished phrase
        self._buffer = b""
        self._blocks = 0
        self._start_block = 0
        self._loud_run = 0
        self._quiet_run = 0
        self.speaking = False
        self._preroll: deque[bytes] = deque(maxlen=max(onset_blocks, round(preroll_ms / BLOCK_MS)))

    def _voiced(self, block: bytes) -> bool:
        raise NotImplementedError

    @property
    def voiced_now(self) -> bool:
        """The last block contained speech, excluding the quiet tail before an end edge."""
        return self.speaking and self._quiet_run == 0

    @property
    def speech_s(self) -> float:
        """Time from first to last voiced block, including pauses between words but no padding at either end."""
        return (self._blocks - self._start_block - self._quiet_run) * BLOCK_MS / 1000 if self.speaking else 0.0

    def feed(self, pcm: bytes) -> list[Edge]:
        """The edges found in this audio (usually none)."""
        self._buffer += pcm
        edges: list[Edge] = []
        while len(self._buffer) >= BLOCK_BYTES:
            block, self._buffer = self._buffer[:BLOCK_BYTES], self._buffer[BLOCK_BYTES:]
            edge = self._block(block)
            if edge is not None:
                if edge.kind == "start":
                    self._start_block = self._blocks - self.onset_blocks
                edges.append(edge)
        return edges

    def _block(self, block: bytes) -> Edge | None:
        loud = self._voiced(block)
        self._blocks += 1
        self._preroll.append(block)
        if not self.speaking:
            self._loud_run = self._loud_run + 1 if loud else 0
            if self._loud_run >= self.onset_blocks:
                self.speaking, self._quiet_run = True, 0
                at = (self._blocks - self.onset_blocks) * BLOCK_MS
                preroll = b"".join(self._preroll)
                self._preroll.clear()
                return Edge("start", float(at), preroll)
            return None
        self._quiet_run = 0 if loud else self._quiet_run + 1
        if self._quiet_run >= max(self.end_blocks, self.continuation_blocks):
            self.continuation_blocks = 0
            self.speaking, self._loud_run = False, 0
            return Edge("end", float((self._blocks - self._quiet_run) * BLOCK_MS))
        return None


class SpeechDetector(_Blocks):
    """Loudness against a floor that follows quiet blocks only (the first version)."""

    def __init__(self, onset_blocks: int = 2, end_ms: float = 500.0, margin_db: float = 12.0, min_db: float = -50.0,
                 preroll_ms: float = 300.0):
        super().__init__(onset_blocks, end_ms, preroll_ms)
        self.margin = 10 ** (margin_db / 20)
        self.min_rms = 32768.0 * 10 ** (min_db / 20)
        self._floor = self.min_rms

    def _voiced(self, block: bytes) -> bool:
        rms = _rms(block)
        loud = rms > max(self.min_rms, self._floor) * self.margin
        if not loud:
            self._floor = max(self.min_rms, 0.95 * self._floor + 0.05 * rms)
        return loud


class FloorDetector(_Blocks):
    """Loudness against the quietest tenth of the last ``floor_s``: steady noise becomes the floor, speech does not
    (it has gaps between syllables and words)."""

    def __init__(self, onset_blocks: int = 2, end_ms: float = 500.0, margin_db: float = 9.0, min_db: float = -50.0,
                 floor_s: float = 3.0, preroll_ms: float = 300.0):
        super().__init__(onset_blocks, end_ms, preroll_ms)
        self.margin = 10 ** (margin_db / 20)
        self.min_rms = 32768.0 * 10 ** (min_db / 20)
        self._recent: deque[float] = deque(maxlen=max(10, round(floor_s * 1000 / BLOCK_MS)))

    def floor(self) -> float:
        if not self._recent:
            return self.min_rms
        ordered = sorted(self._recent)
        return max(self.min_rms, ordered[len(ordered) // 10])

    def _voiced(self, block: bytes) -> bool:
        rms = _rms(block)
        self._recent.append(rms)
        return rms > self.floor() * self.margin


def silero_path() -> Path | None:
    configured = os.environ.get("OPENSKYDIVE_VAD_MODEL")
    path = Path(configured) if configured else Path.home() / ".cache" / "openskydive" / "voice" / "silero_vad.onnx"
    return path if path.is_file() else None


class SileroDetector(_Blocks):
    """The Silero VAD model through sherpa-onnx: a block is voiced while the model hears speech (its own 32 ms
    windows, threshold ``threshold``)."""

    def __init__(self, onset_blocks: int = 2, end_ms: float = 500.0, threshold: float = 0.5, preroll_ms: float = 300.0,
                 model: Path | None = None):
        super().__init__(onset_blocks, end_ms, preroll_ms)
        import numpy as np
        import sherpa_onnx

        path = model or silero_path()
        if path is None:
            raise FileNotFoundError("silero_vad.onnx")
        config = sherpa_onnx.VadModelConfig()
        config.silero_vad.model = str(path)
        config.silero_vad.threshold = threshold
        config.silero_vad.min_silence_duration = 0.032
        config.silero_vad.min_speech_duration = 0.032
        config.silero_vad.window_size = 512
        config.silero_vad.max_speech_duration = 5.0  # cut long stretches: the model's buffer stays small
        config.sample_rate = RATE
        self._np = np
        self._vad = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=10)

    def _voiced(self, block: bytes) -> bool:
        np = self._np
        self._vad.accept_waveform(np.frombuffer(block, np.int16).astype(np.float32) / 32768.0)
        while not self._vad.empty():  # finished segments are not needed, only whether speech goes on
            self._vad.pop()
        return self._vad.is_speech_detected()


class EitherDetector(_Blocks):
    """Voiced when the floor or the model says so: the hands are held if either hears speech."""

    def __init__(self, onset_blocks: int = 2, end_ms: float = 500.0, preroll_ms: float = 300.0):
        super().__init__(onset_blocks, end_ms, preroll_ms)
        self._floor = FloorDetector()
        self._model = SileroDetector()

    def _voiced(self, block: bytes) -> bool:
        floor = self._floor._voiced(block)
        model = self._model._voiced(block)
        return floor or model


class ConfirmDetector(_Blocks):
    """Fast by loudness, kept by the model. Speech starts at the first of ``onset_blocks`` voiced blocks by either
    the floor or the model (the floor is the fast one, some 40 ms); unless the model hears speech within
    ``confirm_ms`` after that, it was a click, a knock or noise coming on, and the start is taken back ("cancel"):
    the hands were held for that long only. Once the model heard speech, speech ends after ``end_ms`` of the model
    hearing none. So noise holds the hands for a moment at most, and never for good."""

    def __init__(self, onset_blocks: int = 2, end_ms: float = 500.0, confirm_ms: float = 300.0, preroll_ms: float = 300.0,
                 model: _Blocks | None = None):
        super().__init__(onset_blocks, end_ms, preroll_ms)
        self.confirm_blocks = max(1, round(confirm_ms / BLOCK_MS))
        self._floor = FloorDetector()
        self._model = model or SileroDetector()
        self.confirmed = False
        self._since_start = 0

    def _block(self, block: bytes) -> Edge | None:
        floor = self._floor._voiced(block)
        model = self._model._voiced(block)
        self._blocks += 1
        self._preroll.append(block)
        if not self.speaking:
            self._loud_run = self._loud_run + 1 if floor or model else 0
            if self._loud_run >= self.onset_blocks:
                self.speaking, self._quiet_run, self._since_start = True, 0, 0
                self.confirmed = model
                preroll = b"".join(self._preroll)
                self._preroll.clear()
                return Edge("start", float((self._blocks - self.onset_blocks) * BLOCK_MS), preroll)
            return None
        self._since_start += 1
        if not self.confirmed:
            if model:
                self.confirmed = True
            elif self._since_start >= self.confirm_blocks:
                self.speaking, self._loud_run = False, 0
                return Edge("cancel", float(self._blocks * BLOCK_MS))
            return None
        self._quiet_run = 0 if model else self._quiet_run + 1
        if self._quiet_run >= self.end_blocks:
            self.speaking, self._loud_run, self.confirmed = False, 0, False
            return Edge("end", float((self._blocks - self._quiet_run) * BLOCK_MS))
        return None


KINDS = ("energy", "floor", "silero", "either", "confirm")


def make(kind: str) -> _Blocks:
    return {"energy": SpeechDetector, "floor": FloorDetector, "silero": SileroDetector, "either": EitherDetector,
            "confirm": ConfirmDetector}[kind]()


def default_detector() -> _Blocks:
    """``SileroDetector`` when the Silero model and sherpa-onnx are on this machine, else ``FloorDetector``.

    The model alone starts speech: some 70 ms later than loudness (median 102-259 ms against 36-112 ms in the
    replay), but a knock, a key or a fan never holds the hands, and so never cuts a click in flight or ends a
    watch_and_click loop (``ConfirmDetector`` held them 54-71 times a minute in keyboard noise, each a pause)."""
    try:
        return SileroDetector()
    except Exception:  # noqa: BLE001 - no model: loudness alone, which never sticks
        return FloorDetector()
