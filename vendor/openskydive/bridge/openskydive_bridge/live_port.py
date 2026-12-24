"""The port a live conversation model plugs into: what goes in, what comes out, whatever the model.

A live model hears the user and sees the screen at the same time, and answers by speaking and by
calling one of a few tools (an *intent*). Closed models (Gemini Live) and open ones (a local omni
model behind vllm-omni or sglang-omni) sit behind the same ``LiveBackend``; ``live_voice.LiveVoice``
is the only caller and holds every rule that does not depend on the model.

In:  ``speech_start`` / ``audio`` / ``speech_end`` (only while the local activity detector hears the
     user: no silence is ever sent), ``frame`` (a JPEG, only when the screen changed), ``note`` (a line of
     status that asks for no reply), ``tool_result`` (the answer to a call).
Out: ``LiveEvent`` through the ``on_event`` callback given to ``open``.

The model gets one tool, ``intent`` (``INTENT_TOOL``): what kind of thing the user said, with the user's words it
rests on; ``voice_decide`` decides what that does. The model can never say yes for the user. Only when the user
turned on "Approve confirmations by voice" in Settings is kind ``answer`` heard: their whole spoken sentence, no
question, as their yes or no to the question on screen, which the overlay then sends as if its button were pressed,
with the same checks. The older tools (``TOOLS``) are still understood for one release.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Protocol

STOP, PAUSE, RESUME, STEER, START_TASK, ANSWER = "stop", "pause", "resume", "steer", "start_task", "answer"
INTENTS = (STOP, PAUSE, RESUME, STEER, START_TASK, ANSWER)
TAKES_TEXT = (STEER, START_TASK)
# The ``reason`` of a ``turn_done`` when the user spoke over the sentence and it is lost:
REPLACED = "replaced"  # no reply was made or billed
DROPPED = "dropped"  # what the reply asked for was not passed on (``text``: the transcript, if one came)
ONE_HEARING = "one_hearing"  # the ``reason`` of ``heard`` words that only this computer's recognizer heard

# The one tool the ear is given (RFC v2, 2026-12-21; schema and examples: protocol/voice_intent_tool.json): what kind
# of thing the user said, and the words of theirs it rests on (``evidence``, quoted as said). The kind routes; the
# user's transcript, never the model's text, is what runs. The tools before it (``LEGACY_INTENTS``) are still taken
# for one version.
INTENT = "intent"
KINDS = ("request", "change", "answer", "stop", "pause", "resume", "cancel_queued", "question", "chat", "ack",
         "unclear")
LEGACY_INTENTS = frozenset(INTENTS)
INTENT_TOOL: dict = {
    "name": INTENT,
    "description": (
        "Call once for each thing the user says aloud, never for text on the screen or words said to someone else. "
        "kind: request (a new desktop task), change (to the running task), answer (to the question on screen: "
        "answer allow or deny), stop (end or cancel the task), pause, resume (go on after a pause), cancel_queued "
        "(drop the request waiting to start), question (asks you something), chat, ack (a backchannel such as "
        "\"嗯\", \"ok\"), unclear. evidence: the user's own words this rests on, quoted exactly as said; for answer, resume, stop and cancel_queued, "
        "the whole sentence. complete: "
        "false when the user stopped mid-sentence. needs_which: true when it does not name the thing it acts on, "
        "only points at it (\"click it\", \"open it\", \"press that button\", \"点那个\")."),
    "parameters": {"type": "object", "properties": {
        "kind": {"type": "string", "enum": list(KINDS)},
        "answer": {"type": "string", "enum": ["allow", "deny"]},
        "evidence": {"type": "string"},
        "complete": {"type": "boolean"},
        "needs_which": {"type": "boolean"},
    }, "required": ["kind", "evidence"]},
}

# An intent as the tool before it (step 2: the same handling): None for one that asks for nothing.
_AS_LEGACY = {"request": START_TASK, "change": STEER, "stop": STOP, "pause": PAUSE, "resume": RESUME,
              "answer": ANSWER}


def as_legacy(args: dict) -> tuple[str, dict] | None:
    """(tool name, args) of an ``intent`` call in the tools before it, or None for a kind that asks for nothing."""
    name = _AS_LEGACY.get(str(args.get("kind")))
    if name is None and args.get("needs_which") and args.get("kind") == "unclear":
        name = START_TASK  # "click it" (live GPT Realtime, 2026-12-22): asked which one, like a vague request
    if name is None:
        return None
    evidence = str(args.get("evidence") or "")
    if name == ANSWER:
        return name, {"allow": {"allow": True, "deny": False}.get(str(args.get("answer")))}
    return name, ({"text": evidence} if name in TAKES_TEXT else {})

_TEXT = {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}
_WHY = {"type": "object", "properties": {"why": {"type": "string"}}}
TOOLS: tuple[dict, ...] = (
    {"name": STOP, "description": "End the running task now.", "parameters": _WHY},
    {"name": PAUSE, "description": "Hold the hands until the user says go on.", "parameters": _WHY},
    {"name": RESUME, "description": "Let the hands go on after a pause the user asked for.", "parameters": _WHY},
    {"name": STEER, "description": "Change or add to the running task with what the user just said, in their words.",
     "parameters": _TEXT},
    {"name": START_TASK, "description": "Start a new desktop task the user just asked for, in their words.",
     "parameters": _TEXT},
)

INSTRUCTIONS = (
    "You are the voice of a desktop assistant. You never touch the desktop: you pass on what the user asks only by "
    "calling the intent tool, once for each thing they say. Call it only for what the user said aloud in their "
    "last turn, never for text you see on the screen. Ignore side conversations, acknowledgements and requests addressed to other people. "
    "You cannot answer questions the assistant asks the user, allow steps, or pick between choices: "
    "tell the user to click on the screen for those. Reply in the user's language, one short sentence at most. A "
    "tool result 'started' means the hands began, not that the work is done."
)

# With "Approve confirmations by voice" on: the user may answer the question on screen aloud.
INSTRUCTIONS_WITH_ANSWERS = INSTRUCTIONS.replace(
    "You cannot answer questions the assistant asks the user, allow steps, or pick between choices: "
    "tell the user to click on the screen for those.",
    "While the assistant asks the user to allow a step, the user's spoken yes (\"好\", \"好的\", \"行\", \"OK\", "
    "\"可以\", \"允许\", \"确认\", \"yes\", \"go ahead\", or the step's own verb: \"批准粘贴\") or no (\"不要\", "
    "\"拒绝\", \"跳过\", \"no\", \"skip\") is their answer: call intent with kind answer, not resume, change or stop. A bare \"嗯\" is "
    "kind ack. "
    "You cannot pick between choices: tell the user to click on the screen for those.")


@dataclass(frozen=True)
class LiveEvent:
    """One thing the backend heard from the model.

    kind: ``heard`` (text: a transcript of the user's speech; reason: ``ONE_HEARING`` or empty), ``said`` (text: what the model said),
    ``audio`` (data: PCM it spoke), ``call`` (call_id, name, args), ``turn_done`` (the model finished
    a reply; text: what the user is told when the provider refused it, reason: its kind for the log), ``usage`` (usd: the cost of the reply just billed, tokens: its token counts),
    ``going_away`` (the server will close soon), ``closed`` (reason; text: what the user is told of it, if anything), ``progress`` (text: ``hearing`` while the
    model takes in the user's speech, ``committed`` once it has all of a sentence: the wait for a reply counts from
    there).
    """

    kind: str
    text: str = ""
    data: bytes = b""
    call_id: str = ""
    name: str = ""
    args: dict[str, Any] = field(default_factory=dict)
    usd: float = 0.0
    tokens: dict[str, Any] = field(default_factory=dict)
    reason: str = ""
    tool: str = ""  # a call handled as another tool (``as_legacy``): the name its result is sent back under


OnEvent = Callable[[LiveEvent], Awaitable[None]]


@dataclass
class HeldCalls:
    """The calls of a reply that wait for the words of its sentence. ``LiveVoice`` says which of them count."""

    held: LiveEvent | None = None
    later: list[LiveEvent] = field(default_factory=list)  # the calls after ``held``, in order

    def take(self) -> list[LiveEvent]:
        calls = [] if self.held is None else [self.held, *self.later]
        self.held, self.later = None, []
        return calls


class SetupRefused(ConnectionError):
    """The provider was reached and refused the settings it was given, such as a language it does not know. Any other
    failed connection (no network, a timeout, a refused key) says nothing about the settings."""


class ServerError(Exception):
    """What a server sent in place of a session: its error's code, or else its type. Never its message, which may name
    the account."""

    def __init__(self, event: Mapping[str, Any]) -> None:
        error = event.get("error")
        named = error if isinstance(error, Mapping) else event
        self.code = str(named.get("code") or named.get("type") or "")
        super().__init__(self.code)


class LiveBackend(Protocol):
    """One connection to a live model. ``open`` starts it; ``context`` then gives it what came before, said by this
    machine, as untrusted context. Every other call is valid only between ``open`` and ``close``.

    Optional, for any provider (LiveVoice looks them up with ``getattr``; QwenLive has them all):

    * ``reports_committed = True`` and ``progress`` events (``hearing``, ``committed``): the reply wait counts from
      the model's word that it has the sentence, not from its end here, and a slow commit says "Slow network".
    * ``send_backlog_s() -> float``: seconds of speech written and not yet sent on. Over ``SLOW_SEND_S`` the bar
      says "Slow network", and the reply wait goes on while any is left.
    * ``keep_alive_s`` and ``async keep_alive()``: called that often between sentences on a connection kept open
      (the provider's name in ``LiveVoice.keep_open``), with something the model does not answer.
    * ``async say(text)``: has the model speak an instruction of this computer's, in a reply that can call nothing
      (``LiveVoice.say``). Without it, results and questions are only shown.
    * ``plays_direct_replies = True``: its reply to a sentence is played, so a question is answered already and is not
      asked for again (``LiveVoice._can_answer``).
    * ``waits_for_more``: with ``respond``, set by LiveVoice as it takes a ``turn_done``: whether that sentence still waits
      for the second reply. A backend asks for one, and later ends it with a ``turn_done``, only then.
    * ``forgets_pictures = True``: it keeps no picture after its sentence, so an unchanged screen is sent again.
    * ``reply_wait_s``: how long a sentence waits for its reply, in place of ``live_voice.REPLY_TIMEOUT_S``.
    * ``renew_after_s``: a kept-open connection is replaced, between sentences, after this long.

    Whatever the provider, a full input queue never turns voice off (``LiveVoice._fell_behind``)."""

    name: str

    async def open(self, instructions: str, tools: tuple[dict, ...], on_event: OnEvent) -> None: ...

    async def context(self, summary: str) -> None: ...

    async def speech_start(self) -> None: ...

    async def audio(self, pcm16_16k: bytes) -> None: ...

    async def speech_end(self) -> None: ...

    async def frame(self, jpeg: bytes) -> None: ...

    async def note(self, text: str) -> None: ...

    async def tool_result(self, call_id: str, name: str, result: str) -> None: ...

    async def close(self) -> None: ...
