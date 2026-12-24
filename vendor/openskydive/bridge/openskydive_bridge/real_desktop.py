"""The computer-use helper behind the Desktop port, for tasks another agent drives.

Nothing here can run without the computer-use library, so it is kept to wiring.
"""

from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, Mapping

from . import driver_patches
from .driver_options import background_input
from .openjiuwen_shapes import AgentFailed
from .real_agent import GATED_TOOL, NOT_INSTALLED, RESET_TOOL


class ComputerUseDesktop:
    """Starts the helper on first use and keeps it for the life of the bridge.

    # ponytail: its own helper process beside RealAgent's; share one if both run in a session and memory matters.
    """

    def __init__(self) -> None:
        self._connection = None
        self._turn = None

    @asynccontextmanager
    async def turn(self) -> AsyncIterator[None]:
        async with self._connected().activity_turn() as turn:
            self._turn = turn
            try:
                yield
            finally:
                self._turn = None

    async def call(self, title: str, code: str) -> Mapping[str, Any]:
        connection = self._connected()
        calling = connection.call(GATED_TOOL, {"title": title, "code": code})
        result = await (self._turn.run(calling) if self._turn is not None else calling)
        return result.model_dump(mode="json", by_alias=True, exclude_none=True)

    async def reset(self) -> Any:
        """Kill the worker running the code of a call that was cancelled (code_loop.py): the driver is not told."""
        return await self._connected().call(RESET_TOOL, {})

    async def close(self) -> None:
        connection, self._connection = self._connection, None
        if connection is not None:
            await connection.close()

    def _connected(self):
        if self._connection is None:
            try:
                from computer_use_agent import AgentConfig
                from computer_use_agent.connection import McpConnection
            except ModuleNotFoundError as error:
                raise AgentFailed(NOT_INSTALLED) from error
            from .jiuwen_agent import with_driver_env

            driver_patches.require()
            config = with_driver_env(AgentConfig(allow_global_input=not background_input()),
                                     driver_patches.NO_SAVED_METHODS_ENV)
            self._connection = McpConnection(config.mcp_config())
        return self._connection
