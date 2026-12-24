"""The one place that decides whether the agent may go on: pause, resume and stop, whoever asks.

Every source of "hold on" (the pause button, your hands on the mouse or keyboard, a stop, and later
others such as noticing that you started to speak) sends the same kind of ``Signal``: where it comes
from, what it asks for, and how strong it is. The arbiter keeps the state, says ``paused`` and
``resumed`` to the app, and lets the next step through (``admit``) only while nothing holds the run.

It is outside the agent's loop on purpose: the loop asks it before each step (the Authorizer awaits
``admit``), and it does not wait for the loop to notice anything.

Rules, as the bridge had them before the arbiter (each has a test in test_session.py / test_hands_off.py):

* A pause applies only to a running, unpaused run; a second pause says nothing. Only the Pause button takes over
  your hands' pause, which its own press may have made, and says nothing either.
* Your input while a confirmation is open does not pause: you are answering it.
* Resume applies only to a paused run, and clears holds no stronger than itself.
* A stop ends the run for good; nothing is admitted after it.
* A new run starts unpaused.
* A pause also cancels the computer_use call under way (``held``, code_loop.limited), not only the
  step after it; a stop cancels the whole run, that call included.
* The hold kept while the user speaks (``VOICE_SOFT``) is soft: no new step is admitted, but it is not a hold for
  ``held`` (the call under way finishes, within its own limit, and the driver's worker is not reset) and it does not
  count in ``epoch`` (what was read before it stays good). It becomes a full pause the moment any other pause takes
  its place: a spoken pause or stop, your hands, the button (user's decision, 2026-12-21: a "嗯" cost 4 to 10 s).
* A new instruction for the running task (steer) goes to the agent if it can take one mid-run;
  it changes no hold. If the agent cannot, the run goes on as it was and the caller says so.
"""

from dataclasses import dataclass
from enum import Enum
from typing import Callable

import asyncio


class Action(Enum):
    PAUSE = "pause"
    RESUME = "resume"
    STOP = "stop"
    STEER = "steer"


# How strong each kind of signal is; a hold is cleared only by a resume at least as strong.
STOP_PRIORITY = 100
USER_INPUT_PRIORITY = 50  # your mouse or keyboard
BUTTON_PRIORITY = 40  # the pause and resume buttons
INSTRUCTION_PRIORITY = 30  # a new instruction while the task runs


@dataclass(frozen=True)
class Signal:
    """One request to the arbiter: who sends it, what it asks for, how strong it is, and why (said to the app)."""

    source: str
    action: Action
    priority: int
    reason: str = ""
    text: str = ""  # a steer's instruction


def pause_button(reason: str) -> Signal:
    return Signal("pause_button", Action.PAUSE, BUTTON_PRIORITY, reason)


def resume_button() -> Signal:
    # As strong as your own hands: Resume is how you hand control back after using them.
    return Signal("resume_button", Action.RESUME, USER_INPUT_PRIORITY)


def user_input(reason: str) -> Signal:
    return Signal("user_input", Action.PAUSE, USER_INPUT_PRIORITY, reason)


VOICE_SOFT = "voice_soft"  # held while the user speaks, let go when the reply asks for no pause
VOICE = "voice"  # a pause the user asked for aloud
VOICE_HOLDS = (VOICE_SOFT, VOICE)  # the only holds voice may clear


def voice_soft_hold() -> Signal:
    return Signal(VOICE_SOFT, Action.PAUSE, BUTTON_PRIORITY, "Holding…")  # no next step; the one under way finishes


def voice_pause() -> Signal:
    return Signal(VOICE, Action.PAUSE, BUTTON_PRIORITY, "Paused by voice")


def voice_resume() -> Signal:
    # Clears only a hold voice made: never one from the pause button, your hands, a stop or a question.
    return Signal(VOICE, Action.RESUME, BUTTON_PRIORITY)


def voice_resume_after_hands() -> Signal:
    # Spoken words undoing your hands' pause: as strong as the button (the user's decision, 2026-12-21).
    return Signal("voice_after_hands", Action.RESUME, USER_INPUT_PRIORITY)


def stop() -> Signal:
    return Signal("stop", Action.STOP, STOP_PRIORITY)


def new_instruction(text: str) -> Signal:
    return Signal("follow_up", Action.STEER, INSTRUCTION_PRIORITY, text=text)


class Arbiter:
    def __init__(self, confirming: Callable[[], bool] = lambda: False):
        self._confirming = confirming  # whether a question to you is open now
        self._free = asyncio.Event()
        self._free.set()
        self._held = asyncio.Event()  # set while something fully holds the run (not the soft hold of speaking)
        self._hold: Signal | None = None
        self._stopped = False
        self._say: Callable[..., None] = lambda kind, **fields: None
        self._on_resume: Callable[[], None] = lambda: None
        self._steer: Callable[[str], bool] | None = None
        self._on_change: Callable[[str, str], None] = lambda event, by: None
        self.epoch = 0  # counts the times the run was held: work begun before a hold can tell it was

    def begin(
        self,
        say: Callable[..., None],
        on_resume: Callable[[], None] = lambda: None,
        steer: Callable[[str], bool] | None = None,
        on_change: Callable[[str, str], None] = lambda event, by: None,
    ) -> None:
        """A new run: unpaused, its events said through ``say``; ``steer`` hands the agent a new instruction;
        ``on_change`` gets each "paused" and "resumed" with the source that did it."""
        self._say, self._on_resume, self._steer, self._on_change = say, on_resume, steer, on_change
        self._hold, self._stopped = None, False
        self._free.set()
        self._held.clear()

    @property
    def paused(self) -> bool:
        return self._hold is not None

    @property
    def holder(self) -> str | None:
        """The source of the hold in force, or None."""
        return None if self._hold is None else self._hold.source

    @property
    def stopped(self) -> bool:
        """Whether a stop ended the run."""
        return self._stopped

    @property
    def free(self) -> bool:
        """Whether a step would be let through now."""
        return self._hold is None and not self._stopped

    def signal(self, signal: Signal, *, running: bool = True) -> bool:
        """Apply one signal; True when it changed the state. ``running`` is False once the run has ended."""
        match signal.action:
            case Action.STOP:
                self._stopped = True
                self._free.clear()
                self._held.set()
                self.epoch += 1
                return True
            case Action.PAUSE:
                if not running or self._stopped:
                    return False
                if signal.source == "user_input" and self._confirming():
                    return False
                if self._hold is not None:
                    # Of the others, only voice's holds give way. The hold kept while the user speaks yields to any other pause (your
                    # hands, the button, a spoken pause); a spoken pause yields to your hands and the button. That one
                    # then holds, and nothing voice does lets it go.
                    if self._hold.source == "user_input" and signal.source == "pause_button":
                        # Your hand on its way to Pause may pause first: the press still counts, so that "继续" said
                        # aloud, which lets go of your hands' pause, does not let go of this one. Nothing to say.
                        self._hold = signal
                        return True
                    if self._hold.source == VOICE_SOFT:
                        gives_way = signal.source != VOICE_SOFT
                    else:
                        gives_way = self._hold.source == VOICE and signal.source not in VOICE_HOLDS
                    if not gives_way:
                        return False
                    self._hold = signal
                    self._held.set()  # a soft hold becoming a full pause: the call under way is cut now
                    self.epoch += 1
                    self._pausing(signal)
                    return True
                self._hold = signal
                self._free.clear()
                if signal.source != VOICE_SOFT:  # soft: no next step, but the call under way goes on (see above)
                    self._held.set()
                    self.epoch += 1
                self._pausing(signal)
                return True
            case Action.STEER:
                if not running or self._stopped or self._steer is None:
                    return False
                return self._steer(signal.text)
            case Action.RESUME:
                if not running or self._stopped or self._hold is None or signal.priority < self._hold.priority:
                    return False
                if signal.source == VOICE and self._hold.source not in VOICE_HOLDS:
                    return False
                self._resuming(signal.source)
                if signal.source != VOICE:  # a spoken resume gives no grace: input around it is still yours
                    self._on_resume()
                self._hold = None
                self._free.set()
                self._held.clear()
                return True
        return False

    def _pausing(self, signal: Signal) -> None:
        self._on_change("paused", signal.source)
        self._say("paused", reason=signal.reason, resumable=True)

    def _resuming(self, by: str) -> None:
        self._on_change("resumed", by)
        self._say("resumed")

    def let_go_of_speaking(self) -> bool:
        """End the hold kept while the user spoke, and only that one. Not a resume: nothing hands the desk back as
        if Resume had been pressed (no grace for input around it)."""
        if self._stopped or self._hold is None or self._hold.source != VOICE_SOFT:
            return False
        self._resuming(VOICE_SOFT)
        self._hold = None
        self._free.set()
        self._held.clear()
        return True

    async def admit(self) -> None:
        """Wait until nothing holds the run, also if it was held again before this waiter woke."""
        while not self._free.is_set():
            await self._free.wait()

    async def held(self) -> str:
        """Wait until something holds the run: "stop" or "pause". Work under way that must not go on then (a
        computer_use call, code_loop.limited) is cancelled when this returns."""
        await self._held.wait()
        return "stop" if self._stopped else "pause"
