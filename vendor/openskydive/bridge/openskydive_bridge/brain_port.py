"""The port a live model plugs into when it chooses the actions: ``live_brain.LiveBrain`` is the only caller."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol


@dataclass
class Reply:
    text: str = ""
    calls: list[dict] = field(default_factory=list)  # {"id", "name", "args"}
    usd: float = 0.0
    ms: int = 0
    input_tokens: int = 0


class BrainWire(Protocol):
    """One conversation with the model. ``text``, ``output`` and ``picture`` add to it; only ``reply`` asks the model."""

    model: str  # the model's name, for the task's usage record
    reopen_at: int  # input tokens of the last reply past which the next call starts again from a record
    pictures_at: int  # pictures given since ``open`` past which it does too

    async def open(self, instructions: str, tools: tuple[dict, ...]) -> None: ...

    async def text(self, text: str) -> None: ...

    async def output(self, call_id: str, text: str) -> None: ...

    async def picture(self, b64: str) -> None: ...

    async def reply(self, timeout: float) -> Reply: ...

    async def close(self) -> None: ...
