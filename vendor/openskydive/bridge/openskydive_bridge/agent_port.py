"""The one thing a session knows about an agent."""

from typing import Any, Awaitable, Callable, Protocol, runtime_checkable

OnEvent = Callable[[str, dict[str, Any]], None]
# Resolves to why the call may not run, which the model is told, or None to run it.
# Called with (title, code); the bridge's Authorizer also takes risky=True for a step the agent marks risky.
Authorize = Callable[[str, str], Awaitable[str | None]]


@runtime_checkable
class AgentPort(Protocol):
    """An agent that works on the desktop one tool call at a time.

    Cancelling the asyncio task that awaits ``run`` stops the agent.
    """

    async def run(self, query: str, conversation_id: str, on_event: OnEvent, authorize: Authorize) -> str:
        """Work until done and return the final answer.

        ``on_event(kind, data)`` reports progress: ``tool_call`` with
        ``{"name", "arguments": {"code", "title"}}``, ``tool_result``,
        ``tool_error``, ``desktop_paused`` and so on. ``authorize(title, code)``
        is awaited before each tool call runs; a note means the call is refused.
        """
        ...

    async def close(self) -> None:
        """Let go of whatever the agent holds; called once when the bridge ends."""
        ...


# An agent may also have ``steer(text) -> bool``: take a new instruction while ``run`` is going,
# without ending it. False (or no such method) means it cannot: the run goes on as it was, and the app is told.
# An agent that can may report ``steer_read`` through ``on_event`` once its model has the instruction.
# It may also have ``clear()``: awaited at a stop, with or without a task going, to reset what runs the agent's
# code (the default agent: the driver's worker, code_loop.Worker).
# It may also have ``hold_changed(event, by)``: told of each "paused" and "resumed" of its run, and what did it.
# It may also have ``warm()``: called once when the bridge starts, to get ready before the first task without
# looking at the screen, acting or asking a model.
# It may also have ``warm_driver() -> bool``: called when the user starts to speak and no task goes on, with every app
# shared, to get what runs its steps ready. It reads nothing on screen, acts on nothing and is given no words.
