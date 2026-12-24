"""The agent of a task that another agent drives: it carries out each step that agent sends."""

import asyncio
import inspect
import time
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Mapping, Protocol

from .agent_port import Authorize, OnEvent
from .app_bindings import Bindings
from .code_check import KNOWN, check
from .code_loop import Cut, Worker, begin_run, kept_may_send, limited, reset_when_held
from .protocol import Outcome, StepAnswer

TOOL = "computer_use"
STOPPED = "The user stopped the task. Steps already taken are not undone."
FAILED = "The desktop helper failed. Something may have changed; look before going on."
NO_TASK = "No task is being driven. Call begin first."


class Desktop(Protocol):
    """Runs computer-use code on the user's desktop."""

    def turn(self) -> AbstractAsyncContextManager[Any]:
        """The span in which one task uses the desktop's apps; its steps run inside it."""
        ...

    async def call(self, title: str, code: str) -> Mapping[str, Any]:
        """The computer_use tool's result as MCP sends it: ``content`` blocks and ``isError``."""
        ...

    async def close(self) -> None: ...


@dataclass(frozen=True)
class Driving:
    """What a session needs to let another agent drive: the desktop, and where step answers go."""

    desktop: Desktop
    answer: Callable[[StepAnswer], None]
    # The worker of the desktop's helper process, which outlives a task: reset on a pause or a stop between steps.
    worker: Worker = field(default_factory=Worker)
    bindings: Bindings = field(default_factory=Bindings)  # the names earlier steps left in that worker


@dataclass(frozen=True)
class _Step:
    id: str
    title: str
    code: str
    holds: int


@dataclass(frozen=True)
class _Finish:
    summary: str


@dataclass(frozen=True)
class StepExecution:
    """Result of executing one desktop step through code_check, authorize, before_dispatch and code_loop.limited."""

    outcome: Outcome
    content: tuple[Mapping[str, Any], ...] = ()
    is_error: bool = False
    note: str = ""
    uncertain: bool = False


def _content_blocks(result: Mapping[str, Any]) -> tuple[Mapping[str, Any], ...]:
    blocks = result.get("content")
    return tuple(block for block in blocks if isinstance(block, Mapping)) if isinstance(blocks, list) else ()


async def _run_recheck(
    recheck_target: Callable[[], Awaitable[str | None] | str | None],
    held: Callable[[], Awaitable[str]] | None,
) -> tuple[bool, str | None]:
    """Run ``recheck_target`` asynchronously, racing against pause/stop (``held``) so Stop never blocks.

    Returns ``(interrupted_by_hold, reason)``.
    """
    outcome = recheck_target()
    if not inspect.isawaitable(outcome):
        return (False, outcome)
    check_task = asyncio.ensure_future(outcome)
    if held is None:
        try:
            return (False, await check_task)
        except BaseException:
            check_task.cancel()
            raise
    hold_task = asyncio.ensure_future(held())
    try:
        done, _ = await asyncio.wait({check_task, hold_task}, return_when=asyncio.FIRST_COMPLETED)
        if check_task in done:
            return (False, check_task.result())
        check_task.cancel()
        return (True, None)
    except BaseException:
        check_task.cancel()
        raise
    finally:
        if not hold_task.done():
            hold_task.cancel()


async def run_step(
    desktop: Desktop,
    worker: Worker,
    title: str,
    code: str,
    on_event: OnEvent,
    authorize: Authorize,
    *,
    known: dict[str, str] | None = None,
    risky: bool = False,
    recheck_target: Callable[[], Awaitable[str | None] | str | None] | None = None,
    on_error: Callable[[], None] | None = None,
    timings: dict[str, float] | None = None,
    bridge_owned: bool = False,
    bindings: Bindings | None = None,
) -> StepExecution:
    """Shared single-step desktop execution for Driver and InstantAgent.

    ``bindings``: the names earlier steps left in the worker, told to ``authorize`` and kept up to date here.
    """
    t_auth = time.perf_counter() if timings is not None else 0.0
    try:
        note = check(code, known=known)
        if note is None:
            auth_kwargs: dict[str, Any] = {}
            if risky:
                auth_kwargs["risky"] = True
            if bridge_owned:
                try:
                    sig = inspect.signature(authorize)
                    if "bridge_owned" in sig.parameters:
                        auth_kwargs["bridge_owned"] = True
                except (TypeError, ValueError):
                    pass
            if bindings is not None and (names := bindings.names(None)):
                auth_kwargs["names"] = names
            note = await authorize(title, code, **auth_kwargs)
    finally:
        if timings is not None:
            timings["authorize_ms"] = round((time.perf_counter() - t_auth) * 1000.0, 1)
    if note is not None:
        return StepExecution("not_run", note=note)

    check_step = getattr(authorize, "before_dispatch", None)
    held = getattr(authorize, "held", None)

    if recheck_target is not None:
        t_recheck = time.perf_counter() if timings is not None else 0.0
        try:
            try:
                interrupted, reason = await _run_recheck(recheck_target, held)
            except asyncio.CancelledError:
                if check_step is not None:
                    check_step(cancelled=True)
                raise
            if interrupted:
                cancelled_note = check_step(cancelled=True) if check_step is not None else None
                return StepExecution("not_run", note=cancelled_note or "Not run: interrupted before dispatch.")
            if reason is not None:
                if check_step is not None:
                    check_step(cancelled=True)
                return StepExecution("not_run", note=reason)
            if check_step is not None and (reason := check_step()) is not None:
                return StepExecution("not_run", note=reason)
        finally:
            if timings is not None:
                timings["recheck_ms"] = round((time.perf_counter() - t_recheck) * 1000.0, 1)

    async def send() -> Mapping[str, Any]:
        on_event("tool_call", {"name": TOOL, "arguments": {"code": code, "title": title}})
        if timings is None:
            return await desktop.call(title, code)
        t_call = time.perf_counter()
        try:
            return await desktop.call(title, code)
        finally:
            timings["driver_call_ms"] = round((time.perf_counter() - t_call) * 1000.0, 1)

    whole = False
    try:
        # Cut at code_loop's limit, or when the run is paused or stopped; the desktop's worker is then reset.
        result = await limited(send, code, held, worker=worker, before_dispatch=check_step)
        whole = not isinstance(result, Cut) and dict(result).get("isError") is False
    except asyncio.CancelledError:
        on_event("tool_cancelled", {"name": TOOL, "effect": "possible"})
        raise
    except Exception as error:
        if on_error is not None:
            on_error()
        on_event("tool_error", {"name": TOOL, "error": str(error) or type(error).__name__})
        raise
    finally:
        if bindings is not None:
            bindings.ran(code, None, whole=whole)

    if isinstance(result, Cut):
        if not result.started:
            return StepExecution("not_run", note=result.note)
        on_event("tool_cancelled", {"name": TOOL, "effect": "possible"})
        return StepExecution(
            "ran",
            content=({"type": "text", "text": result.note},),
            is_error=True,
            note=result.note,
            uncertain=True,
        )

    ran = getattr(authorize, "code_ran", None)
    if ran is not None:
        ran(code, dict(result).get("isError") is False)
    on_event("tool_result", {"name": TOOL, "result": dict(result)})
    content = _content_blocks(result)
    cleared = worker.cleared_note()
    if cleared is not None:
        content = ({"type": "text", "text": cleared}, *content)
    return StepExecution("ran", content=content, is_error=result.get("isError") is True)


@dataclass
class Driver:
    """An AgentPort whose decisions come from outside, one step at a time, until it is told to finish."""

    driving: Driving
    _queue: asyncio.Queue = field(default_factory=asyncio.Queue)
    _current: _Step | None = None

    def step(self, step_id: str, title: str, code: str, *, holds: int = 0) -> None:
        self._queue.put_nowait(_Step(step_id, title, code, holds))

    def finish(self, summary: str) -> None:
        self._queue.put_nowait(_Finish(summary))

    async def run(self, query: str, conversation_id: str, on_event: OnEvent, authorize: Authorize) -> str:
        self.driving.worker.set_reset(getattr(self.driving.desktop, "reset", None))
        begin_run(authorize, self.driving.worker)
        # Code a step left running (a thread, another program) ends at a pause or a stop between steps too.
        watching = asyncio.ensure_future(reset_when_held(authorize, self.driving.worker))
        try:
            async with self.driving.desktop.turn():
                summary = await self._follow(on_event, authorize)
        except asyncio.CancelledError:
            self._answer_rest("stopped", STOPPED)
            self.driving.worker.clear_soon()  # a stop, which may have come before the watch above saw it
            raise
        except Exception:
            self._answer_rest("failed", FAILED)
            await self.driving.worker.clear()
            raise
        finally:
            watching.cancel()
        self._answer_rest("no_task", NO_TASK)
        await self.driving.worker.clear()  # the task ended: what its steps left running ends with it
        return self.driving.worker.told(summary)

    async def close(self) -> None:
        """Join the stop's pending reset before the bridge closes the driver connection."""
        await self.driving.worker.clear()

    async def _follow(self, on_event: OnEvent, authorize: Authorize) -> str:
        while True:
            match await self._queue.get():
                case _Finish(summary):
                    return summary
                case _Step() as step:
                    self._current = step
                    answer = await self._carry_out(step, on_event, authorize)
                    self._current = None
                    self.driving.answer(answer)

    async def _carry_out(self, step: _Step, on_event: OnEvent, authorize: Authorize) -> StepAnswer:
        # A queued click may target the old screen. Only a fresh step can send input
        # after an interruption. Observations still wait for the usual admission.
        if step.holds != getattr(authorize, "holds", 0) and kept_may_send(step.code, self.driving.worker.kept):
            return StepAnswer(step.id, "not_run", note="Not run: interrupted while queued. Observe again before acting.")

        def report_failed() -> None:
            # Answered here: the failure event cancels this task, which may land in the turn's cleanup.
            self._current = None
            self.driving.answer(StepAnswer(step.id, "failed", note=FAILED))

        execution = await run_step(
            self.driving.desktop,
            self.driving.worker,
            step.title,
            step.code,
            on_event,
            authorize,
            known=KNOWN,
            on_error=report_failed,
            bindings=self.driving.bindings,
        )
        return StepAnswer(
            step.id,
            execution.outcome,
            execution.content,
            is_error=execution.is_error,
            note=execution.note,
        )

    def _answer_rest(self, outcome: Outcome, note: str) -> None:
        """Every step not yet answered, the one under way first, gets this outcome."""
        waiting = [self._current] if self._current is not None else []
        self._current = None
        while not self._queue.empty():
            item = self._queue.get_nowait()
            if isinstance(item, _Step):
                waiting.append(item)
        for step in waiting:
            self.driving.answer(StepAnswer(step.id, outcome, note=note))
