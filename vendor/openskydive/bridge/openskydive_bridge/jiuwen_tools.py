"""The jiuwen agent's ``run_plan`` tool and the rail that ends a task or a reply after a plan.

They need openJiuwen, so import this module only once it loads. What a plan does is in
``plan_runner`` and ``plan_steps``, which are tested without it.
"""

from typing import Callable

from openjiuwen.core.foundation.llm import ToolMessage
from openjiuwen.core.foundation.tool import Tool, ToolCard
from openjiuwen.core.foundation.tool.schema import ToolOutput
from openjiuwen.core.single_agent.rail.base import AgentRail, ToolCallInputs

from .plan_runner import Desktop, Outcome, PlanRun, PlanState, Unwatched, Watch
from .plan_steps import TOOL, TOOL_DESCRIPTION, TOOL_SCHEMA
from .window_frames import FrameSource


class RunPlanTool(Tool):
    def __init__(self, desktop: Callable[[], Desktop], state: PlanState,
                 record: Callable[[Outcome], None] = lambda outcome: None,
                 watch: Callable[[], Watch] = Unwatched, frames: Callable[[], FrameSource | None] = lambda: None):
        super().__init__(
            ToolCard(id=f"openskydive.{TOOL}", name=TOOL, description=TOOL_DESCRIPTION, idempotent=False,
                     input_params=TOOL_SCHEMA,
                     # Out of the framework's 300 s tool timeout: a plan waits for the user's answers and
                     # pauses, which are not tool time. It keeps its own budget instead (PLAN_BUDGET).
                     properties={"resilience": {"timeout_s": None}})
        )
        self._desktop = desktop
        self._state = state
        self._record = record
        self._watch = watch
        self._frames = frames  # pictures of the window, for region_change checks

    async def invoke(self, inputs, **kwargs):
        try:
            outcome = await PlanRun(self._desktop(), watch=self._watch(), frames=self._frames(),
                                    state=self._state)(inputs)
        except BaseException:
            # Cut off from outside (a stop, the framework's hard limit): the reply's later calls were
            # written before it, so they do not run.
            self._state.halted = "an earlier run_plan in this reply did not finish"
            raise
        self._record(outcome)
        self._state.ran(outcome)
        return ToolOutput(success=outcome.complete, data={"content": outcome.text},
                          error=None if outcome.complete else outcome.text)

    async def stream(self, inputs, **kwargs):
        yield await self.invoke(inputs, **kwargs)

    def render_for_llm(self, output):
        return output.data["content"]


def skip(ctx, note: str) -> None:
    """Rejects a call by the shared rail contract, as real_agent's authorize rail does: the model gets the note."""
    inputs = ctx.inputs
    ctx.extra["_skip_tool"] = True
    inputs.tool_result = {"error": note}
    inputs.tool_msg = ToolMessage(content=note, tool_call_id=str(getattr(inputs.tool_call, "id", "") or ""))


class PlanRail(AgentRail):
    """After a plan that stopped early, the reply's later calls are not run; after one that finished, nothing is.

    A reply's calls were all written before any ran, on the screen as it was then. A plan that
    stopped early changed that premise, so the calls after it are skipped and the model sees the
    plan's result first. A plan that proved the task done ends the run without another model call.
    """

    def __init__(self, state: PlanState):
        super().__init__()
        self._state = state

    async def before_invoke(self, ctx):
        self._state.halted = self._state.finished = None
        self._state.invalid = False
        self._state.failed_click = None

    async def after_model_call(self, ctx):
        self._state.halted = None  # a new reply, written after the model saw every result

    async def before_tool_call(self, ctx):
        inputs = ctx.inputs
        note = self._state.blocked()
        if note is None or not isinstance(inputs, ToolCallInputs):
            return
        skip(ctx, note)

    async def after_tool_call(self, ctx):
        if self._state.finished is not None and not ctx.has_force_finish_request:
            ctx.request_force_finish({"output": self._state.finished, "result_type": "answer"})
