"""Turns the agent's own events into overlay events for one task."""

from typing import Any, Mapping

from .protocol import Event

MAX_TITLE = 160  # the pill cuts a title to its width itself; the panel shows it whole
PLAIN_TITLE = "Working"
USER_ACTIVE = "Waiting until you stop using the mouse and keyboard"
MAY_HAVE_CHANGED = "something may have changed; check the app"
UNKNOWN_TOTAL = 0
NO_SHAPE = "none"
GUIDE_RADIUS = 36  # the circle drawn around a spot to click, in screen points
GUIDE_FIELDS = ("n", "total", "title", "shape", "x", "y", "w", "h", "label")


def fit_title(title: Any, most: int = MAX_TITLE) -> str:
    """A title short enough for the pill; a missing one becomes a plain word."""
    text = " ".join(title.split()) if isinstance(title, str) else ""
    if not text:
        return PLAIN_TITLE
    if len(text) <= most:
        return text
    return text[: most - 1].rstrip() + "…"


class EventMapper:
    """Numbers the steps of one run and names what the overlay should show."""

    def __init__(self, task: str):
        self._task = task
        self.steps = 0
        self._guided = 0
        self._handlers = {
            "tool_call": self._tool_call,
            "tool_result": self._tool_result,
            "tool_error": self._tool_error,
            "desktop_paused": self._desktop_paused,
            "desktop_resumed": self._desktop_resumed,
            "guide": self._guide,
        }

    def map(self, kind: str, data: Mapping[str, Any]) -> list[Event]:
        handler = self._handlers.get(kind)
        return handler(data) if handler else []

    def dry_step(self, title: Any) -> Event:
        """A step that is shown as planned and not carried out."""
        return self._step(title, dry=True)

    def guide_step(self, title: Any, at: tuple[float, float] | None = None, note: str = "") -> Event:
        """A step the user is shown how to do themselves, circled at `at` on screen when that is known. `note` ends the
        title and is never cut."""
        self._guided += 1
        shown = fit_title(title, MAX_TITLE - len(note)) + note
        if at is None:
            place = {"shape": NO_SHAPE, "x": 0, "y": 0, "w": 0, "h": 0}
        else:
            r = GUIDE_RADIUS
            place = {"shape": "circle", "x": round(at[0] - r), "y": round(at[1] - r), "w": 2 * r, "h": 2 * r}
        return self._event("guide", n=self._guided, total=UNKNOWN_TOTAL, title=shown, label=shown, **place)

    def _event(self, kind: str, **fields: Any) -> Event:
        return Event(kind, {"task": self._task, **fields})

    def _step(self, title: Any, *, dry: bool) -> Event:
        self.steps += 1
        return self._event("step", n=self.steps, title=fit_title(title), dry=dry)

    def _tool_call(self, data: Mapping[str, Any]) -> list[Event]:
        arguments = data.get("arguments")
        title = arguments.get("title") if isinstance(arguments, Mapping) else None
        return [self._step(title, dry=False)]

    def _tool_result(self, data: Mapping[str, Any]) -> list[Event]:
        return [self._event("thinking")]

    def _tool_error(self, data: Mapping[str, Any]) -> list[Event]:
        reason = str(data.get("error") or "The tool stopped responding")
        return [self._event("failed", reason=reason, detail=MAY_HAVE_CHANGED)]

    def _desktop_paused(self, data: Mapping[str, Any]) -> list[Event]:
        # The agent ends this wait itself once the desktop is idle; the overlay cannot resume it.
        return [self._event("paused", reason=USER_ACTIVE, resumable=False)]

    def _desktop_resumed(self, data: Mapping[str, Any]) -> list[Event]:
        return [self._event("resumed")]

    def _guide(self, data: Mapping[str, Any]) -> list[Event]:
        if any(name not in data for name in GUIDE_FIELDS):
            return []
        return [self._event("guide", **{name: data[name] for name in GUIDE_FIELDS})]
