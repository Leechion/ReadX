"""An MCP server that lets another agent use the user's desktop through the running openSkydive app.

The calling agent either drives a task itself (begin, observe, act, finish) or hands one over (run_task).
Either way the app shows each step in its overlay, asks the user before risky ones, and stops on Esc Esc.
This file is wiring; the behaviour is in remote_control, remote_state and app_link.
"""

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any, Mapping

from mcp.server.fastmcp import FastMCP
from mcp.types import ImageContent, TextContent

from .app_link import AppLink, mcp_file, read_endpoint
from .remote_control import RemoteControl, StepResult

DRIVE, HANDOFF = "drive", "handoff"
EVERY_TOOL_SET = frozenset((DRIVE, HANDOFF))

INSTRUCTIONS = (
    "openSkydive is a desktop app that operates the user's desktop apps visibly, on the user's own screen, "
    "and shows each step in an overlay. There are two ways to use it. Drive: call begin, then observe and act "
    "one step at a time with your own judgment, then finish. Hand off: run_task gives openSkydive's own agent "
    "a task in plain words and returns its result. "
    "Before a step that looks risky (sending, deleting, paying and the like) it asks the user in the overlay, "
    "so a step may wait on the user. Spotting such steps is best effort; the user can make it ask before every step. "
    "The user can stop any task with Esc Esc, and pauses it by using the mouse or keyboard."
)

SDK_FALLBACK = (
    "Write synchronous Python using the preloaded `computer` object of the openJiuwen computer-use SDK. "
    "`computer.list_apps()` lists apps; `app = computer.app('Mail')` then `app.read()` returns its "
    "accessibility tree and a screenshot; elements are clicked by number, e.g. `app.element(7).click()`, "
    "and text is typed with `type_text`. The session persists across calls."
)


def _sdk_guide() -> str:
    """The SDK's own usage guide when computer-use is installed beside this server, else a short one."""
    try:
        from computer_use_mcp import instructions
    except ModuleNotFoundError:
        return SDK_FALLBACK
    # Without its text on saved methods, which are off (driver_patches), as the driver leaves it out for its own agent.
    return instructions.DESCRIPTION.replace(getattr(instructions, "EXPERIENCE_HINT", ""), "")


ACT = """Carry out one step on the user's desktop through openSkydive, as computer-use Python code.

Call begin first. title is a short imperative phrase in the user's language that says what the
step does ("Click Send", "Type the subject"); the user sees it in openSkydive's overlay. If the step
sends, deletes, pays, buys, submits, posts, publishes or transfers something, or types a password,
start the title with that word: openSkydive reads titles and code to decide when it asks the user
first, and such a step waits until the user picks Allow or Skip.

The first content block is JSON: outcome is "ran", "not_run" (with a note: the user chose Skip, or
the task is a dry run or a guide, so the step was shown and not done), "stopped_by_user" (Esc Esc;
end your work), "failed", "no_task" or "no_answer". After it come the text and screenshots the code
produced. If the user moves the mouse the task pauses and this call waits until they resume.

In guide mode nothing is clicked: name the spot to click as computer.point((x, y)) in pixels of
your latest screenshot and openSkydive circles it for the user.

"""


def tool_sets(text: str) -> frozenset[str]:
    """The tool sets named in a --tools value such as "drive,handoff"."""
    names = frozenset(name.strip() for name in text.split(",") if name.strip())
    unknown = names - EVERY_TOOL_SET
    if unknown or not names:
        raise ValueError(f"Unknown tool set {', '.join(sorted(unknown)) or text!r}. Use drive, handoff or both.")
    return names


def _block(block: Mapping[str, Any]) -> TextContent | ImageContent | None:
    if block.get("type") == "text" and isinstance(block.get("text"), str):
        return TextContent(type="text", text=block["text"])
    if block.get("type") == "image" and isinstance(block.get("data"), str) and isinstance(block.get("mimeType"), str):
        return ImageContent(type="image", data=block["data"], mimeType=block["mimeType"])
    return None


def _content(result: StepResult) -> list[TextContent | ImageContent]:
    status = TextContent(type="text", text=json.dumps(result.status, ensure_ascii=False))
    return [status, *(shown for block in result.content if (shown := _block(block)) is not None)]


def _add_drive_tools(server: FastMCP, remote: RemoteControl) -> None:
    @server.tool()
    async def begin(goal: str, mode: str = "act") -> dict[str, Any]:
        """Start a task in openSkydive that you carry out yourself, step by step, with act.

        goal is what the task is for, in plain words; the user sees it in openSkydive's overlay.
        mode: "act" does the steps; "dry" shows each step as a plan and clicks nothing; "guide"
        shows the user where to click so they do it themselves. Refused while another task runs,
        whoever started it. End with finish. The task is ended when you disconnect,
        and 30 seconds after you cancel a call unless you make another; then call begin again.
        """
        return await remote.begin(goal, mode)

    @server.tool()
    async def observe(app: str = "") -> list[TextContent | ImageContent]:
        """Look at the screen through openSkydive: the accessibility tree and a screenshot.

        With app (an app name such as "Mail"), looks at that app's window; without, at the whole desktop.
        Same result as act, and it never clicks or types.
        """
        title = f"Looking at {app}" if app else "Looking at the screen"
        code = f"computer.app({app!r}).read()" if app else "computer.read()"
        return _content(await remote.act(title, code))

    @server.tool(description=ACT + _sdk_guide())
    async def act(title: str, code: str) -> list[TextContent | ImageContent]:
        return _content(await remote.act(title, code))

    @server.tool()
    async def finish(summary: str) -> dict[str, Any]:
        """End the task you began in openSkydive, with a one-line summary the user sees, and return its outcome."""
        return await remote.finish(summary)


def _add_handoff_tools(server: FastMCP, remote: RemoteControl) -> None:
    @server.tool()
    async def run_task(text: str, mode: str = "act", wait: bool = True) -> dict[str, Any]:
        """Ask openSkydive to carry out a task in the user's desktop apps.

        openSkydive operates the user's desktop apps visibly: it clicks and types on
        the user's real screen and shows each step in its overlay. Say what you want
        done in plain words, as you would to a person, e.g. "Export the open report
        as a PDF to the Desktop".

        mode: "act" does the task; "dry" plans it without clicking or typing and
        returns the steps it would take; "guide" shows the user each step to do
        themselves.

        Confirmations for steps that look risky (sending, deleting, paying,
        entering a password) are answered by the user in the overlay, not by you,
        so a run may wait on them. Spotting such steps is best effort. Only one task runs at a time.

        wait=True returns when the task is done, failed or stopped, with its
        outcome, summary and the titles of the steps taken; after 10 minutes it
        returns the status so far with outcome "still_running". The task is ended
        when you disconnect while you wait. If this call is cancelled or times out on your
        side, call task_status within 30 seconds, or the task is ended. wait=False returns
        the task id at once, and the task goes on without you; follow it with task_status.
        """
        return await remote.run_task(text, mode, wait)

    @server.tool()
    async def set_mode(mode: str) -> dict[str, Any]:
        """Set the mode openSkydive uses for tasks the user starts next: "act", "dry" or "guide".

        "act" operates the user's apps, "dry" only plans, "guide" shows the user
        what to do. While the user's mode is "dry" or "guide", "act" is refused: only the user can
        change it back. Refused too while a task runs. The error says why. run_task and begin take
        their own mode and do not need this.
        """
        return await remote.set_mode(mode)


def build_server(remote: RemoteControl, tool_set: frozenset[str]) -> FastMCP:
    server = FastMCP("openskydive", instructions=INSTRUCTIONS)
    if DRIVE in tool_set:
        _add_drive_tools(server, remote)
    if HANDOFF in tool_set:
        _add_handoff_tools(server, remote)

    @server.tool()
    async def task_status() -> dict[str, Any]:
        """Report the task openSkydive is running, or the last one it ran.

        Gives the task id, its phase (working, waiting_for_user, paused, done,
        failed, stopped, lost, or idle when nothing has run), the titles of the
        steps so far, and the summary or failure. "waiting_for_user" means the user
        has a question to answer in the overlay; "waiting_for" says which. Of a task
        the user started in openSkydive, only its id and phase are given.
        """
        return await remote.task_status()

    @server.tool()
    async def stop() -> dict[str, Any]:
        """Stop the task openSkydive is running, whoever started it, and report its status.

        Steps already taken in the user's apps are not undone.
        """
        return await remote.stop()

    return server


def _arguments(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="openskydive-mcp", description=__doc__.splitlines()[0])
    parser.add_argument("--tools", default="drive,handoff", help="Tool sets to offer: drive, handoff or both.")
    return parser.parse_args(argv)


def main() -> None:
    args = _arguments(sys.argv[1:])
    try:
        tool_set = tool_sets(args.tools)
    except ValueError as error:
        sys.exit(f"openskydive-mcp: {error}")
    location = mcp_file(os.environ, sys.platform, Path.home())
    build_server(RemoteControl(lambda: AppLink.open(read_endpoint(location))), tool_set).run()


if __name__ == "__main__":
    main()
