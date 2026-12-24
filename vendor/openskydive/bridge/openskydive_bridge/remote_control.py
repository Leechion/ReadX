"""Runs and follows tasks in the openSkydive app on behalf of another agent."""

import asyncio
import os
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Mapping
from uuid import uuid4

from .app_link import AppLink, AppUnavailable, is_event, is_mode_reply, is_reply, is_step_answer
from .local_status import without_paths
from .protocol import MODES
from .redact import Redactor, scrub_tree
from .remote_state import DONE, FAILED, STOPPED, RemoteState, TaskView

ACCEPT_TIMEOUT = 5.0
WAIT_TIMEOUT = 600.0
GIVE_UP_AFTER = 30.0  # docs/mcp.md and the tools' descriptions say so too
BUSY = "openSkydive is busy with another task"
NO_ANSWER = "openSkydive did not answer in time; check the app"
NO_TEXT = "Say what the task is."
STILL_RUNNING = "Still running. Call task_status to check on it, or stop to end it."
IDLE = {"phase": "idle"}
NOT_DRIVING = "No task is being driven. Call begin first."
NO_STEP_ANSWER = "openSkydive did not answer this step in time. Call task_status to see where the task is, or stop."
# The bridge's word for a step's fate, as the calling agent reads it; the user ended a stopped task.
STEP_OUTCOMES = {"ran": "ran", "not_run": "not_run", "stopped": "stopped_by_user", "failed": "failed", "no_task": "no_task"}
ENDED_AS = {STOPPED: "stopped_by_user", FAILED: "failed", DONE: "no_task"}


@dataclass(frozen=True)
class StepResult:
    """One step of a driven task: what became of it, and what the desktop showed, if it ran."""

    status: dict[str, Any]
    content: tuple[Mapping[str, Any], ...] = ()


class Busy(RuntimeError):
    """The app did not take the task up because another one is running."""

    def __init__(self) -> None:
        super().__init__(BUSY)


class Rejected(RuntimeError):
    """The app did not take the task up, for a reason other than being busy."""

    def __init__(self, reason: str) -> None:
        super().__init__(f"openSkydive did not take the task: {reason}")


class ModeKept(RuntimeError):
    """The app did not take the mode, for this reason."""

    def __init__(self, reason: str) -> None:
        super().__init__(f"openSkydive did not change its mode: {reason}")


class NoAnswer(RuntimeError):
    """The app did not say in time what became of the request."""

    def __init__(self) -> None:
        super().__init__(NO_ANSWER)


class BadRequest(ValueError):
    """The request cannot be sent as it is."""


def _usable(reply: dict[str, Any]) -> bool:
    """An acceptance is only an answer if it names the task."""
    return reply["type"] != "accepted" or isinstance(reply.get("task"), str)


def _checked_mode(mode: str) -> str:
    if mode not in MODES:
        raise BadRequest(f"Unknown mode {mode!r}. Use act, dry or guide.")
    return mode


# What an event is and what it belongs to: matched by the bridge, never text. A scrub that takes the user's name
# out wherever it shows would turn {"type": "done"} into {"type": "~"} on a machine whose user is "done".
PROTOCOL_FIELDS = frozenset({"dir", "type", "task", "id"})


def _texts_scrubbed(event: dict[str, Any], scrub: Callable[[str], str]) -> dict[str, Any]:
    return {name: value if name in PROTOCOL_FIELDS else scrub_tree(value, scrub) for name, value in event.items()}


def for_caller(redactor: Redactor) -> Callable[[str], str]:
    """Text as the calling agent, and so its model provider, may get it: no key (the bridge already took out the
    ones it knows) and no user's folder or other local path."""
    return lambda text: without_paths(redactor.scrub(text))


class RemoteControl:
    """Keeps one link to the app, follows its events, and sends it requests.

    The link is opened on first use and again after the app has gone away.
    """

    def __init__(
        self,
        connect: Callable[[], Awaitable[AppLink]],
        *,
        accept_timeout: float = ACCEPT_TIMEOUT,
        wait_timeout: float = WAIT_TIMEOUT,
        give_up_after: float = GIVE_UP_AFTER,
        scrub: Callable[[str], str] | None = None,
    ):
        self.state = RemoteState()
        self._scrub = scrub or for_caller(Redactor.from_env(os.environ))
        self._connect = connect
        self._accept_timeout = accept_timeout
        self._wait_timeout = wait_timeout
        self._give_up_after = give_up_after
        self._waiting = 0  # calls that wait for the app
        self._giving_up: asyncio.TimerHandle | None = None
        self._time_is_up = False
        self._link: AppLink | None = None
        self._reply: dict[str, Any] | None = None
        self._mode_reply: dict[str, Any] | None = None
        self._driven: TaskView | None = None
        self._awaited: dict[str, dict[str, Any] | None] = {}
        self._following: asyncio.Task | None = None
        self._changed = asyncio.Condition()
        self._connecting = asyncio.Lock()
        self._starting = asyncio.Lock()

    @property
    def connected(self) -> bool:
        return self._link is not None and not self._link.closed

    async def run_task(self, text: str, mode: str = "act", wait: bool = True) -> dict[str, Any]:
        _checked_mode(mode)
        if not text.strip():
            raise BadRequest(NO_TEXT)
        async with self._starting:
            view = await self._start("run_task", text.strip(), mode, wait)
        return await self._outcome(view) if wait else view.as_dict()

    async def begin(self, text: str, mode: str) -> dict[str, Any]:
        """Claim the overlay for a task this agent drives itself, one act at a time."""
        _checked_mode(mode)
        if not text.strip():
            raise BadRequest(NO_TEXT)
        async with self._starting:
            view = await self._start("begin", text.strip(), mode)
        self._driven = view
        return {"task": view.id, "mode": mode, "phase": view.phase}

    async def act(self, title: str, code: str) -> StepResult:
        """Send one step to the driven task and wait for what became of it."""
        view = self._driven_view()
        if view.finished:
            return StepResult(self._step_status(view, ENDED_AS.get(view.phase, "failed"), "", is_error=False))
        link = await self._called()
        answer = await self._step_answer(link, view, {"title": title, "code": code})
        if answer is not None:
            return self._answered(view, answer)
        if view.finished:
            return StepResult(self._step_status(view, ENDED_AS.get(view.phase, "failed"), "", is_error=False))
        return StepResult(self._step_status(view, "no_answer", NO_STEP_ANSWER, is_error=False))

    async def _step_answer(self, link: AppLink, view: TaskView, step: dict[str, str]) -> dict[str, Any] | None:
        """The bridge's answer to this step; None if the task ended (a closed link loses it) or time ran out."""
        step_id = uuid4().hex
        self._awaited[step_id] = None
        try:
            await link.send({"type": "step", "task": view.id, "id": step_id, **step})
            await self._until(
                lambda: self._awaited[step_id] is not None or link.closed or view.finished, self._wait_timeout
            )
            return self._awaited[step_id]
        finally:
            del self._awaited[step_id]

    def _answered(self, view: TaskView, answer: Mapping[str, Any]) -> StepResult:
        outcome = STEP_OUTCOMES.get(str(answer.get("outcome")), "failed")
        blocks = answer.get("content")
        content = tuple(b for b in blocks if isinstance(b, dict)) if isinstance(blocks, list) else ()
        # The note is the bridge's word on the step; what the step returned is what the caller asked to see.
        note = self._scrub(answer["note"]) if isinstance(answer.get("note"), str) else ""
        return StepResult(self._step_status(view, outcome, note, is_error=answer.get("is_error") is True), content)

    async def finish(self, summary: str) -> dict[str, Any]:
        """End the driven task with this summary, shown to the user, and return its outcome."""
        view = self._driven_view()
        link = await self._called()
        self._driven = None
        await link.send({"type": "finish", "task": view.id, "summary": summary})
        return await self._outcome(view)

    async def task_status(self) -> dict[str, Any]:
        await self._called()
        return self._status()

    async def stop(self) -> dict[str, Any]:
        link = await self._called()
        was_busy = self.state.busy
        await link.send({"type": "stop"})
        if was_busy:
            await self._until(lambda: not self.state.busy, self._accept_timeout)
        return self._status()

    async def set_mode(self, mode: str) -> dict[str, Any]:
        """Ask for this mode for the person's next tasks; the app takes none that clicks over one that does not."""
        _checked_mode(mode)
        async with self._starting:
            link = await self._called()
            self._mode_reply = None
            await link.send({"type": "set_mode", "mode": mode})
            await self._until(lambda: self._mode_reply is not None or link.closed, self._accept_timeout)
            reply = self._mode_reply
        if reply is None:
            raise AppUnavailable() if link.closed else NoAnswer()
        if reply["type"] == "mode_kept":
            raise ModeKept(str(reply.get("reason")))
        return {"mode": mode}

    async def close(self) -> None:
        if self._link is not None:
            await self._link.close()
        if self._following is not None:
            await self._following

    def _driven_view(self) -> TaskView:
        if self._driven is None:
            raise BadRequest(NOT_DRIVING)
        return self._driven

    @staticmethod
    def _step_status(view: TaskView, outcome: str, note: str, *, is_error: bool) -> dict[str, Any]:
        status = {"task": view.id, "outcome": outcome, "phase": view.phase}
        if is_error:
            status["is_error"] = True
        if view.failure:
            status["failure"] = view.failure
        return {**status, "note": note} if note else status

    def _status(self) -> dict[str, Any]:
        return self.state.current.as_dict() if self.state.current else dict(IDLE)

    async def _start(self, kind: str, text: str, mode: str, waits: bool = False) -> TaskView:
        """Have the app start a task. Until it does, the time of a task that the agent gave up before runs on."""
        try:
            view = await self._ask_to_start(kind, text, mode, waits)
        except (Busy, Rejected, NoAnswer, asyncio.CancelledError):
            if self._time_is_up:
                self._give_up()
            raise
        self._still_here()
        return view

    async def _ask_to_start(self, kind: str, text: str, mode: str, waits: bool) -> TaskView:
        """Ask the app to start a task; it answers with the task's id or a rejection."""
        link = await self._linked()
        self._reply = None
        wait = {"wait": int(self._wait_timeout)} if waits else {}
        await link.send({"type": kind, "text": text, "mode": mode, **wait})
        await self._until(lambda: self._reply is not None or link.closed, self._accept_timeout)
        reply, self._reply = self._reply, None
        if reply is None:
            raise AppUnavailable() if link.closed else NoAnswer()
        if reply["type"] == "rejected":
            raise Busy() if reply.get("reason") == "busy" else Rejected(str(reply.get("reason")))
        return self.state.accepted(reply["task"])

    async def _outcome(self, view: TaskView) -> dict[str, Any]:
        await self._until(lambda: view.finished, self._wait_timeout)
        result = view.as_dict()
        if not view.finished:
            return {**result, "outcome": "still_running", "note": STILL_RUNNING}
        phase = result.pop("phase")
        return {**result, "outcome": phase}

    async def _until(self, condition: Callable[[], bool], timeout: float) -> None:
        """Wait for the state to satisfy the condition, or for the time to run out."""
        self._waiting += 1
        try:
            async with self._changed, asyncio.timeout(timeout):
                await self._changed.wait_for(condition)
        except TimeoutError:
            pass
        except asyncio.CancelledError:
            if self._waiting == 1 and self._giving_up is None:  # no other call of this agent waits
                self._giving_up = asyncio.get_running_loop().call_later(self._give_up_after, self._give_up)
            raise
        finally:
            self._waiting -= 1

    def _give_up(self) -> None:
        """The agent cancelled its call and made no other since: the app ends the task it asked for."""
        if self._waiting:
            self._time_is_up = True  # a start is asked for: ``_start`` looks again
            return
        self._still_here()  # said once
        if self.connected:
            self._link.post({"type": "leave"})

    def _still_here(self) -> None:
        if self._giving_up is not None:
            self._giving_up.cancel()
            self._giving_up = None
        self._time_is_up = False

    async def _called(self) -> AppLink:
        """The link, for a call that shows that the agent is still there for its task."""
        self._still_here()
        return await self._linked()

    async def _linked(self) -> AppLink:
        async with self._connecting:
            if not self.connected:
                if self._following is not None:
                    await self._following
                self._link = await self._connect()
                self._following = asyncio.create_task(self._follow(self._link))
            return self._link

    async def _follow(self, link: AppLink) -> None:
        async for message in link.messages():
            await self._note(lambda: self._take(message))
        await self._note(self.state.lost)

    def _take(self, message: dict[str, Any]) -> None:
        if is_event(message):
            # Every text of a task (titles, question, reason, summary, failure) as the caller may get it.
            self.state.apply(_texts_scrubbed(message, self._scrub))
        elif is_step_answer(message):
            if message["id"] in self._awaited:
                self._awaited[message["id"]] = message
        elif is_mode_reply(message):
            self._mode_reply = message
        elif is_reply(message) and _usable(message):
            if message["type"] == "accepted":
                self.state.accepted(message["task"])
            self._reply = message

    async def _note(self, change: Callable[[], None]) -> None:
        async with self._changed:
            change()
            self._changed.notify_all()
