"""The wire format: one JSON object per line, events out and commands in."""

import json
from dataclasses import asdict, dataclass, field
from types import MappingProxyType
from typing import Any, Callable, Literal, Mapping

from .app_notes import is_app_notes
from .redact import scrub_tree

MODES = ("act", "dry", "guide")
Outcome = Literal["ran", "not_run", "stopped", "failed", "no_task"]

_STRING = (str,)
_BOOLEAN = (bool,)
_REQUIRED: Mapping[str, Mapping[str, tuple]] = {
    "start": {"task": _STRING, "text": _STRING, "mode": _STRING},
    "follow_up": {"task": _STRING, "text": _STRING},
    "stop": {"task": _STRING},
    "pause": {"task": _STRING},
    "resume": {"task": _STRING},
    "answer": {"task": _STRING, "id": _STRING, "allow": _BOOLEAN},
    "set_mode": {"mode": _STRING},
    "keys_ready": {"task": _STRING},
    "pointer_ready": {"task": _STRING},
    "hands_ready": {"task": _STRING, "agreement": _STRING, "ok": _BOOLEAN},
    "drive": {"task": _STRING, "text": _STRING, "mode": _STRING},
    "step": {"task": _STRING, "id": _STRING, "title": _STRING, "code": _STRING},
    "finish": {"task": _STRING, "summary": _STRING},
    # Only the overlay sends it, on the user's click: no remote action and no tool makes this line.
    "set_live_voice": {"on": _BOOLEAN},
    "voice_pcm": {"pcm": _STRING},
    # The microphone or speaker stopped by itself, as when headphones go on: what was said since is lost, and the frames
    # after this line are from the device opened again.
    "voice_device_reopens": {},
    "voice_device_failed": {},
    # Only the overlay sends it, on the user's click: drops the requests said while a task ran (``voice_queue``).
    "voice_queue_cancel": {},
    # Only the overlay sends it: the queue's request waits (on) until the user is through the guide on screen (off).
    "voice_queue_wait": {"on": _BOOLEAN},
    # Only the overlay sends it: whether voice may be heard. Off, it still listens, and says things on screen only.
    "voice_sound": {"on": _BOOLEAN},
    "private_mode": {"on": _BOOLEAN},
}
# Why the overlay turns cloud voice off: its switch, the overlay closing (it never listens unseen), Private mode,
# the overlay going away, no connection in time after it started with the bar, or a sentence that dictation had begun.
VOICE_OFF_WHY = ("switch", "overlay_closed", "private", "closing", "not_connected", "dictating")
# Fields the core may add to a request; a line that has one must have it in this shape.
_OPTIONAL: Mapping[str, Callable[[object], bool]] = {
    "voice_provider": lambda value: value in ("gemini", "qwen", "openai", "openrouter", "gpt-live", "asr-chat"),
    # The panel asks separately for continuous microphone streaming and the two picture permissions.
    "voice_continuous": lambda value: isinstance(value, bool),
    "voice_screen": lambda value: isinstance(value, bool),
    "voice_screen_idle": lambda value: isinstance(value, bool),
    # The Settings switch "Approve confirmations by voice": a spoken yes or no may answer the question on screen.
    "voice_answers": lambda value: isinstance(value, bool),
    # The speaker button as it stands when voice is turned on; without it the sound is on.
    "voice_sound": lambda value: isinstance(value, bool),
    # set_live_voice on: nobody heard quiet at the microphone before this, so a sentence may be under way.
    "voice_unheard": lambda value: isinstance(value, bool),
    "notes": is_app_notes,
    "front_app": lambda value: isinstance(value, str),
    "ui": lambda value: isinstance(value, list) and all(isinstance(item, str) for item in value),
    # A follow_up typed while the task ran: a new instruction for that run, never a new run.
    "steer": lambda value: isinstance(value, bool),
    # start, drive and set_mode in the overlay's Background mode: Act, with the task's app left where it is.
    "background": lambda value: isinstance(value, bool),
    # The core's own words. stop: why the core ends the task, which then says so (``failed``); none for a stop by the
    # user. voice_device_failed: why the microphone or speaker stopped, and whether it was the microphone permission
    # (only then does the panel point to System Settings).
    "reason": lambda value: isinstance(value, str) and len(value) <= 300,
    "denied": lambda value: isinstance(value, bool),
    # set_live_voice off: what the overlay turned voice off for (the run log says it; nothing else reads it).
    "why": lambda value: value in VOICE_OFF_WHY,
    # start, follow_up and set_live_voice: "My language" in Settings, added by the core; none means Automatic. A tag
    # this bridge does not know (``languages.TAGS``) is taken as Automatic, not as a broken line.
    "language": lambda value: isinstance(value, str) and 0 < len(value) <= 16,
}


@dataclass(frozen=True)
class Event:
    """Something the bridge tells the app."""

    type: str
    fields: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Command:
    """Something the app tells the bridge; its fields read as attributes."""

    type: str
    fields: Mapping[str, Any] = field(default_factory=dict)

    def __getattr__(self, name: str) -> Any:
        try:
            return self.fields[name]
        except KeyError:
            raise AttributeError(name) from None


@dataclass(frozen=True)
class StepAnswer:
    """What became of one step of a driven task, for the agent that sent it."""

    id: str
    outcome: Outcome
    content: tuple[Mapping[str, Any], ...] = ()
    is_error: bool = False
    note: str = ""


def encode_event(event: Event, scrub: Callable[[str], str]) -> str:
    return _line({"dir": "event", "type": event.type, **event.fields}, scrub)


def encode_reply(answer: StepAnswer, scrub: Callable[[str], str]) -> str:
    """A line for the one agent that sent a step; the app routes it by id and never shows it."""
    return _line({"dir": "reply", "type": "step_result", **asdict(answer)}, scrub)


def _line(message: Mapping[str, Any], scrub: Callable[[str], str]) -> str:
    return json.dumps(scrub_tree(message, scrub), ensure_ascii=False, separators=(",", ":"))


def _well_formed(data: Mapping[str, Any], required: Mapping[str, tuple]) -> bool:
    """Whether a command's fields have the types its kind needs, and any optional field its shape."""
    if any(not isinstance(data.get(name), types) for name, types in required.items()):
        return False
    if "mode" in required and data["mode"] not in MODES:
        return False
    return not any(name in data and not valid(data[name]) for name, valid in _OPTIONAL.items())


def parse_command(line: str) -> Command | None:
    """Return the command on this line, or None when it is not a valid one."""
    try:
        data = json.loads(line)
    except ValueError:
        return None
    if not isinstance(data, dict) or data.get("dir") != "command":
        return None
    kind = data.get("type")
    required = _REQUIRED.get(kind) if isinstance(kind, str) else None
    if required is None or not _well_formed(data, required):
        return None
    fields = {name: value for name, value in data.items() if name not in ("dir", "type")}
    return Command(kind, MappingProxyType(fields))
