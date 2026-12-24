"""What the overlay hears about one run of the agent."""

from typing import Any, Callable, Mapping

from .failure import reason_for
from .gate import is_input
from .hands import READY_TIMEOUT as HANDS_TIMEOUT, HandsHold
from .hands_off import may_drag
from .keys import READY_TIMEOUT, KeyHold
from .mapping import MAY_HAVE_CHANGED, EventMapper
from .pointer import Box, Pointer, point_in
from .protocol import Event
from .request_language import LATIN, language_of

NOTHING_CHANGED = "nothing changed"
# The agent's events that say a tool call is over, whichever way it went.
CALL_ENDED = ("tool_result", "tool_error", "tool_cancelled")

# After the title of a guide step whose spot is on a display that shows no circle.
_OTHER_SCREEN = {LATIN: " (on your other screen)", "Chinese": "（在另一块屏幕上）", "Japanese": "（別の画面）",
                 "Korean": " (다른 화면)"}


class Run:
    """One run for one task. It goes silent the moment it ends."""

    def __init__(
        self,
        task: str,
        emit: Callable[[Event], None],
        keys_timeout: float = READY_TIMEOUT,
        screen: tuple[float, float] | None = None,
        hands_timeout: float = HANDS_TIMEOUT,
        desktop: Callable[[], Box | None] = lambda: None,
    ):
        self.task = task
        self._emit = emit
        self.keys = KeyHold("keys", self.say, keys_timeout)
        self.bar = KeyHold("pointer", self.say, keys_timeout)
        self.hands = HandsHold(task, lambda event: self._emit(event), lambda: not self.ended, hands_timeout)
        self._mapper = EventMapper(task)
        self._acted = False
        self.counts_as_input: Callable[[str], bool] = is_input  # the Authorizer's, which knows what earlier steps left
        self.counts_as_drag: Callable[[str], bool] = may_drag  # the same, for a step that may drag
        self._pointer = Pointer(screen, desktop)
        self._last_code = ""
        self.last_step: tuple[int, str] | None = None  # the newest step shown: its number and title (cloud voice's progress)
        self._last_spot: tuple[float, float] | None = None
        self.ended = False
        self.asked_for = ""  # the user's own words; "" for a task another agent drives

    def say(self, kind: str, **fields: Any) -> None:
        if not self.ended:
            if kind == "steer" and fields.get("state") == "taken":
                self._last_spot = None  # the overlay drops the old guide: the same spot is a new step again
            self._emit(Event(kind, {"task": self.task, **fields}))

    def planned(self, title: str) -> None:
        """Show a step that is not being carried out."""
        if not self.ended:
            self._emit(self._mapper.dry_step(title))

    def guided(self, title: str, code: str = "") -> None:
        """Show a step for the user to do themselves, circled on screen where the agent can say where."""
        if self.ended:
            return
        spot = self._pointer.place(code)
        elsewhere = self._pointer.on_another_screen(code)
        named = point_in(code) if elsewhere else spot
        if named is not None and named == self._last_spot:
            return
        self._last_spot = named
        note = _OTHER_SCREEN.get(language_of(self.asked_for), _OTHER_SCREEN[LATIN]) if elsewhere else ""
        self._emit(self._mapper.guide_step(title, at=spot, note=note))

    def pointed(self, title: str, code: str) -> None:
        """A call that runs but names a spot, such as a preview: in Guide mode, circle it as a step."""
        if self._pointer.place(code) is not None or self._pointer.on_another_screen(code):
            self.guided(title, code)

    def sends_input(self, data: Mapping[str, Any]) -> bool:
        """Whether this ``tool_call`` may send input."""
        return self.counts_as_input(_code(data))

    def may_drag(self, data: Mapping[str, Any]) -> bool:
        """Whether this ``tool_call`` may move the pointer bit by bit, as a hand does."""
        return self.counts_as_drag(_code(data))

    def heard(self, kind: str, data: Mapping[str, Any]) -> None:
        """Pass on one of the agent's own events; a failure among them ends the run."""
        if self.ended:
            return
        if kind == "steer_read":  # the agent's model has the new instruction (Steering.on_read)
            self.say("steer", state="read")
            return
        if kind == "tool_call":
            self._last_code = _code(data)
            self._acted = self._acted or self.sends_input(data)
        if kind == "tool_result":
            self._pointer.saw(self._last_code, data.get("result"))
        if kind in CALL_ENDED:
            self.step_over()
        for event in self._mapper.map(kind, data):
            if event.type == "step":
                self.last_step = (event.fields.get("n", 0), event.fields.get("title", ""))
            self._emit(event)
            if event.type == "failed":
                self.ended = True
                return

    def done(self, summary: str) -> None:
        self._end("done", summary=summary, steps=self._mapper.steps)

    def failed(self, error: BaseException) -> None:
        self.incomplete(reason_for(error))

    def incomplete(self, reason: str) -> None:
        detail = MAY_HAVE_CHANGED if self._acted else NOTHING_CHANGED
        self._end("failed", reason=reason, detail=detail)

    def stopped(self) -> None:
        self._end("stopped")

    def step_over(self) -> None:
        """Nothing of the step is left to run: the app may take back Esc and the bar."""
        self.keys.release()
        self.bar.release()

    def _end(self, kind: str, **fields: Any) -> None:
        self.step_over()
        self.say(kind, **fields)
        self.ended = True


def _code(data: Mapping[str, Any]) -> str:
    arguments = data.get("arguments")
    code = arguments.get("code") if isinstance(arguments, Mapping) else None
    return code if isinstance(code, str) else ""


