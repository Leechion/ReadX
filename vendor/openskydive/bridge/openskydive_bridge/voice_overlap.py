"""Short listener responses during audible speech. Never grants permission to run or resume a task."""
from __future__ import annotations

from array import array
from math import ceil

from .voice_decide import hold

# Speech this short while a reply plays does not cut it (RFC v2: a duration, no word list): "嗯", "ok". Longer speech
# cuts it, and the ear decides what it was.
ACK_UNDER_S = 0.6
# The most of a reply that waits to be played: the longest text read aloud (600 characters) takes about 150 s in Chinese.
PLAYER_MAX_S = 180.0  # the core's player takes a little more (``MAX_QUEUED`` in duplex.rs), so it drops nothing of this
JITTER_S = 0.16  # sound is taken to play this much after it came, as the player may still wait for it
# Only sound that plays this soon after it came is lowered during a check: what plays later is heard after it. It leaves
# room for frames that a stalled line brings together, a quarter of a second of them.
DUCK_AHEAD_S = JITTER_S + 0.25
FRAME = 480  # samples in 20 ms: a frame has one level, as a step inside each would buzz
CONTINUATION_MS = 800  # how long the GPT-Live preview waits for more words it was told to expect


def possible_ack(text: str, speech_s: float, final: bool = False) -> bool:
    """Short speech, by its length alone; never a holding word (``voice_decide.HOLD``). Once the sentence has ended
    (``final``) it needs words heard: unrecognized speech may have been a "停" the recognizer missed."""
    return speech_s < ACK_UNDER_S and not hold(text) and (bool(text.strip()) or not final)


def faint_audio(pcm: bytes) -> bool:
    return all(abs(s) < 1024 for s in memoryview(pcm).cast("h"))


class Overlap:
    """Only duck a recent, audible reply. A final word decides whether to cut it."""

    def __init__(self):
        self.reset()

    def reset(self):
        self.until = 0.0  # when the last audible part of what was sent has been heard
        self.queued_until = 0.0  # when the player has nothing left, silence included
        self.full = False
        self.checking = False
        self.faint = False
        self.pending_words = False
        self.awaiting_until = 0.0
        self.protecting = False
        self.reply = None  # only this turn may continue sending audio, never tools

    def start(self, now: float, reply: int | None = None):
        self.checking = now < self.until
        self.faint = self.checking
        self.reply = reply if self.checking else None

    def observe(self, pcm: bytes, text: str, speech_s: float):
        self.pending_words = not text.strip()
        # A click can trip the detector. Exempt only a blank burst <=100 ms with every
        # sample below -30 dBFS. Never use this to release a task or to discard input.
        if self.faint and (text.strip() or speech_s > 0.1 or not faint_audio(pcm)):
            self.faint = False

    def delay(self, since: float, now: float):
        """No speaker played from ``since`` until ``now``: what was still to be heard is heard that much later."""
        if self.queued_until > since:
            self.until += now - since
            self.queued_until += now - since

    def playback(self, data: bytes, now: float) -> bytes:
        """What of ``data`` goes to the player: nothing once ``PLAYER_MAX_S`` wait, until they are played, so a reply
        that long ends early and never skips words."""
        # Providers may send several chunks in a burst. Count what is queued with one jitter margin.
        starts = max(now + JITTER_S, self.queued_until)
        ends = starts + len(data) / 48000
        self.full = ends > now + PLAYER_MAX_S or (self.full and now < self.queued_until)
        if self.full:
            return b""
        self.queued_until = ends
        samples = memoryview(data).cast("h")
        if any(abs(s) > 128 for s in samples):
            self.awaiting_until = 0.0
            self.until = ends
        if self.checking:
            low = max(0, ceil((now + DUCK_AHEAD_S - starts) * 24000 / FRAME)) * FRAME
            # Keep the live playout clock running instead of queueing a burst for an ack.
            # Duck 36 dB on onset, then 18 dB once a possible acknowledgement is heard.
            divisor = 64 if self.pending_words else 8
            return array("h", (s // divisor for s in samples[:low])).tobytes() + bytes(samples[low:])
        return data
