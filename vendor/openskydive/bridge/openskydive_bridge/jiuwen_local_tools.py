"""The jiuwen agent's tools that use the local model, wrapped as openJiuwen tools.

They need openJiuwen, so import this module only once it loads. What each does is in its own
module (``locate``), which is tested without it.

``local_tools`` is what the agent adds: nothing at all (no tool, no prompt text) when this
machine has no local model backend, so the agent then asks the model exactly as without them.
``watch_and_click`` is added only where the desktop's idle time can be read (it must stop for the
user's input), where the window's text can be read (the driver's on macOS and Windows; on Linux,
``screen_text``'s RapidOCR when installed: it tells one control from another by its text), and not on the CPU (a picture is about 2 s old when the model has answered).
Its ``region`` (the area mode) is offered only where the app in front can be read (``front``): that
mode must stop when another app comes to the front, and cannot run without it.
"""

import asyncio
import logging
import sys
from types import SimpleNamespace
from typing import Any, Callable, Mapping

from openjiuwen.core.foundation.tool import Tool, ToolCard
from openjiuwen.core.foundation.tool.schema import ToolOutput

from . import screen_text, watch_click
from .desk_input import desk_input
from .hands_off import desktop_idle
from .locate import PROMPT_SECTION, TOOL, TOOL_DESCRIPTION, TOOL_SCHEMA, Found, Locate, min_score, point_binder
from .local_status import watch_unavailable
from .locate_model import Unavailable, choose, preload
from .point_check import text_checker
from .watch_click import Clicked, TextFrames, WatchAndClick, input_watch
from .window_frames import DeliveredFrames

log = logging.getLogger(__name__)

# The run log's line for each of the area mode's cycles, written as it ends (watch_area.cycle_line).
CYCLE_EVENT = "watch_cycle"


def logged(record: dict) -> dict:
    """watch_and_click's run log line: the area mode's cycles are each on their own line already, so here only
    how many there were; the control mode's go here as before."""
    if record.get("mode") == "area" and isinstance(record.get("cycles"), list):
        return {**record, "cycles": len(record["cycles"])}
    return record


class LocateTool(Tool):
    def __init__(self, locate: Locate, record: Callable[[Found], None] = lambda found: None):
        super().__init__(
            ToolCard(id=f"openskydive.{TOOL}", name=TOOL, description=TOOL_DESCRIPTION, idempotent=True,
                     input_params=TOOL_SCHEMA)
        )
        self._locate = locate
        self._record = record

    async def invoke(self, inputs, **kwargs):
        found = await self._locate(inputs)
        self._record(found)
        return ToolOutput(success=found.point is not None, data={"content": found.text},
                          error=None if found.point is not None else found.text)

    async def stream(self, inputs, **kwargs):
        yield await self.invoke(inputs, **kwargs)

    def render_for_llm(self, output):
        return output.data["content"]


class WatchAndClickTool(Tool):
    def __init__(self, loop: WatchAndClick, record: Callable[[Clicked], None] = lambda done: None, *,
                 region: bool = True):
        schema, description, _ = watch_click.offered(region)
        super().__init__(
            ToolCard(id=f"openskydive.{watch_click.TOOL}", name=watch_click.TOOL, description=description,
                     input_params=schema)
        )
        self._loop = loop
        self._record = record
        self._region = region

    async def invoke(self, inputs, **kwargs):
        try:
            done = await self._loop(inputs)
        except asyncio.CancelledError:
            # Stopped from outside (a new instruction, the app closing): what it did so far still goes to the run log.
            partial = getattr(self._loop, "partial", lambda: None)()
            if partial is not None:
                partial.setdefault("ended", "stopped")
                self._record(watch_click.Clicked("", partial.get("clicks", 0), partial["ended"], partial))
            raise
        self._record(done)
        ran = done.ended not in ("invalid", "unsafe", "refused")
        text = done.text
        if self._region and done.ended == "changed":
            text += watch_click.MOVED_HINT  # the control mode stopped on a target that moved: the area mode follows it
        return ToolOutput(success=ran, data={"content": text}, error=None if ran else text)

    async def stream(self, inputs, **kwargs):
        yield await self.invoke(inputs, **kwargs)

    def render_for_llm(self, output):
        return output.data["content"]


def reported(step: Callable[[str, dict], Any]) -> Callable[[str, dict], Any]:
    """The toolkit's call (a ToolOutput), as the driver's result watch_and_click reads (isError, content)."""

    async def call(name: str, arguments: dict):
        output = await step(name, arguments)
        data = output.data if isinstance(output.data, dict) else {}
        text = str(data.get("content") or output.error or "")
        return SimpleNamespace(isError=not output.success, content=[SimpleNamespace(type="text", text=text)])

    return call


def area_frames():
    """The area mode's frame source opener this machine has (``frame_source.opener``), else None (a driver read
    per click)."""
    from .frame_source import opener

    found, what = opener()
    log.info("watch_and_click's area mode: %s", f"frames from the {what}" if found else
             f"a driver read every cycle ({what})")
    return found


def local_tools(env: Mapping[str, str], call: Callable[[str, dict], Any], authorize,
                record: Callable[[str, dict], None], *, step: Callable[[str, dict], Any] | None = None,
                holds: Callable[[], int] | None = None, system: str | None = None, front=None, revoke=None,
                user_moved=None, hands_busy=None, hands_free=None, look=None) -> tuple[list, str]:
    """The local-model tools this machine can offer, and the prompt text that goes with them.

    ``call`` reaches the agent's one driver connection; ``authorize`` is the bridge's answer for a call.
    ``look`` is its answer for a look of the bridge's own (``Authorizer.may_look``): watch_and_click's reads go
    through it, since one can run while the loop's click is in flight, and ``authorize`` would end that click's
    accounting as a step (its code, the front app it left, a pause giving your app back under it). Default:
    ``authorize``.
    ``step`` is the toolkit's call, which reports what it sends to the bridge as the agent's own input:
    watch_and_click clicks through it, and is offered only with it, ``holds`` (the run's pauses so far),
    a readable idle time, text recognition (``system``) and a model not on the CPU. ``front`` reads the
    app in front (``foreground.front_reader()``): its area mode (``region``) is offered only with it, ``revoke`` ends an agreement when a loop ends, ``user_moved``
    pauses the run when a loop stopped for your input. The area mode is offered only where the input by kind can
    be read too (``desk_input``); ``hands_busy`` and ``hands_free`` step the overlay's bar aside for it.
    """
    backend = choose(env)
    if isinstance(backend, Unavailable):
        log.info("locate is not offered: %s", backend.reason)
        return [], ""
    preload(env, backend)
    frames = DeliveredFrames(call, authorize)
    system = system or sys.platform
    recognize = screen_text.recognizer(system)  # Linux: the driver has no text recognition of its own
    locate = Locate(frames, backend, min_score=min_score(env), bind=point_binder(call, authorize),
                    check=text_checker(call, authorize, recognize=recognize))
    tools, prompt = [LocateTool(locate, lambda found: record(TOOL, found.record))], PROMPT_SECTION
    if step is None or holds is None:
        return tools, prompt
    idle = desktop_idle()
    why = watch_unavailable(env, system, recognize is not None, idle)  # what the doctor and Settings show too
    if why is not None:
        log.info("watch_and_click is not offered: %s", why)
        return tools, prompt
    watch = input_watch(idle)
    desk = desk_input(system) if front is not None else None
    loop = WatchAndClick(TextFrames(call, look or authorize, recognize=recognize), backend, reported(step), authorize, watch=watch, holds=holds,
                         min_score=min_score(env), front=front, revoke=revoke or (lambda agreement: None),
                         user_moved=user_moved, desk=desk, hands_busy=hands_busy, hands_free=hands_free,
                         frames=area_frames(), on_cycle=lambda line: record(CYCLE_EVENT, line))
    region = front is not None and desk is not None
    if front is None:
        log.info("watch_and_click is offered without `region`: the app in front cannot be read here")
    elif desk is None:
        log.info("watch_and_click is offered without `region`: the pointer and input by kind cannot be read here")
    _, _, section = watch_click.offered(region)
    tools.append(WatchAndClickTool(loop, lambda done: record(watch_click.TOOL, logged(done.record)), region=region))
    return tools, prompt + section
