"""An agent that plays a fixed script, for tests and for running without a model."""

import asyncio
from contextlib import AbstractAsyncContextManager, nullcontext
from typing import Any, Mapping, Sequence

from .agent_port import Authorize, OnEvent

TOOL = "computer_use"

DEMO_SCRIPT: tuple[tuple[str, str], ...] = (
    ("Reading the window", "app.read()"),
    ("Opening the File menu", "app.element(2).click()"),
    ("Clicking Export", "app.element(7).click()"),
    ("Checking the saved file", "app.read()"),
)


class FakeAgent:
    """Makes each scripted (title, code) call that is authorized, in order."""

    def __init__(self, script: Sequence[tuple[str, str]], step_delay: float = 0.0):
        self._script = tuple(script)
        self._step_delay = step_delay

    async def run(self, query: str, conversation_id: str, on_event: OnEvent, authorize: Authorize) -> str:
        made = 0
        for title, code in self._script:
            if await authorize(title, code) is not None:
                continue
            on_event("tool_call", {"name": TOOL, "arguments": {"code": code, "title": title}})
            await asyncio.sleep(self._step_delay)
            on_event("tool_result", {"name": TOOL, "result": {}})
            made += 1
        total = len(self._script)
        return f"Finished all {total} steps" if made == total else f"Finished {made} of {total} steps"

    async def close(self) -> None:
        """Nothing to let go of."""


class DemoDesktop:
    """A desktop that clicks nothing: each step takes a moment and says what it would have run."""

    def __init__(self, step_delay: float = 0.0):
        self._step_delay = step_delay

    def turn(self) -> AbstractAsyncContextManager[Any]:
        return nullcontext()

    async def call(self, title: str, code: str) -> Mapping[str, Any]:
        await asyncio.sleep(self._step_delay)
        return {"content": [{"type": "text", "text": f"Demo: nothing was clicked. Would have run:\n{code}"}], "isError": False}

    async def close(self) -> None:
        """Nothing to let go of."""
