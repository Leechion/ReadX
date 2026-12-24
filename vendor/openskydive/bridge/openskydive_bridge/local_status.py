"""Whether the local model's tools are offered on this machine, and why not, for the doctor and Settings.

The same checks ``jiuwen_local_tools.local_tools`` makes when the jiuwen agent starts, in the same order and with
the same reasons, without loading the model or needing openJiuwen. "Offered" is not "loads": the files' content,
the PyTorch build and the memory are found out at the first call. The answer names no user (``without_paths``):
it is shown in the app and printed by ``--doctor``, which people paste into issues.
"""

import re
import sys
from pathlib import Path
from typing import Mapping

from . import screen_text
from .agent_choice import AGENT_VARIABLE, CHOICE, CLASSIC, chosen
from .driver_options import background_input
from .locate_model import Unavailable, choose, cpu_named
from .watch_area import USER_FOLDER, home_names, without_user_folders
from .watch_click import input_watch

NO_TEXT = "the driver has no text recognition here"
ON_CPU = "on the CPU a picture is about 2 s old before the model answers"
NO_IDLE = "the desktop's idle time cannot be read here"
CLASSIC_CHOSEN = (f"the classic agent is chosen ({AGENT_VARIABLE}={CLASSIC}); only the default agent, {CHOICE}, "
                  "uses the local model")

# Characters that end a path in a sentence; a folder in the middle of one may hold spaces.
_END = r"\s;,()'\""
_STOP = r";,()'\"\n"
# A user's own folder, on any machine (the rule _no_paths uses too): written as ~.
_USERS = USER_FOLDER
# Other folders, kept to their last part: Windows (either slash), a UNC share, POSIX (not a URL's //, not ~).
_WINDOWS = re.compile(rf"\b[A-Za-z]:[\\/](?:[^\\/{_STOP}]+[\\/])*([^\\/{_END}]*)")
_UNC = re.compile(rf"\\\\[^\\{_END}]+\\(?:[^\\{_STOP}]+\\)*([^\\{_END}]*)")
_POSIX = re.compile(rf"(?<![\w.:/~\\])/(?:[^/{_STOP}]+/)+([^/{_END}]*)")


def without_paths(text: str, home: str | None = None) -> str:
    """``text`` with no user's folder in it: a home folder (this machine's ``home`` or any ``/Users/…``,
    ``/home/…``, ``C:\\Users\\…``) becomes ``~``, and any other absolute path its last part after ``…/``. A part
    of a URL that looks like one is changed too: a URL made harder to read, never a name let through."""
    home = home if home is not None else str(Path.home())
    # This machine's user name (``home_names``): left out wherever else it shows too.
    mine = home_names(home, text)
    if len(home) > 1:
        for form in {home, home.replace("\\", "/")}:
            text = re.sub(re.escape(form) + r"(?=[\\/]|\b|$)", "~", text, flags=re.IGNORECASE)
    text = without_user_folders(text, mine)
    text = _UNC.sub(lambda found: "…\\" + found.group(1), text)
    text = _WINDOWS.sub(lambda found: "…\\" + found.group(1), text)
    return _POSIX.sub(lambda found: "…/" + found.group(1), text)


def watch_unavailable(env: Mapping[str, str], system: str, recognizes: bool, idle) -> str | None:
    """Why ``watch_and_click`` is not offered where ``locate`` is, or None. ``recognizes``: the window's text can
    be read (the driver's own on macOS and Windows, ``screen_text`` on Linux); ``idle``: the desktop's idle time
    (``hands_off.desktop_idle``)."""
    if background_input(env, system):
        return "repeated clicks need global mouse input, disabled by background input"
    if system not in ("darwin", "win32") and not recognizes:
        why = screen_text.unavailable(system)
        return NO_TEXT + (f", and {why}" if system.startswith("linux") and why else "")
    if cpu_named(env):
        return ON_CPU
    if not input_watch(idle).readable():
        return NO_IDLE
    return None


def agent_unavailable(env: Mapping[str, str]) -> str | None:
    """Why the agent that runs is not the one that uses the local model, or None."""
    try:
        return None if chosen(env) else CLASSIC_CHOSEN
    except ValueError as error:
        return str(error)


def stream_effect(system: str, why: str | None) -> str | None:
    """What the area mode does without the screen stream (``why`` it has none), or None with it. Linux runs the
    area mode only with the stream; macOS and Windows read the window from the driver every cycle instead."""
    if why is None:
        return None
    if system.startswith("linux"):
        return f"the area mode (region) does not run: {why}"
    return f"the area mode reads the window every cycle, more slowly: {why}"


def status(env: Mapping[str, str], system: str | None = None, *, backend=None, recognizes: bool | None = None,
           idle=None, stream: str | None | bool = False) -> dict:
    """What the agent would offer here: ``locate`` and ``watch_and_click`` (bools), ``reason`` (why the first
    missing is not offered, or why neither is used), ``stream`` (what the area mode does without the screen
    stream, or None) and ``agent`` (whether the agent that runs, the default unless ``OPENSKYDIVE_AGENT=classic``,
    is the one that uses them). With ``agent`` false the tools say what this machine could offer; nothing uses
    them. The keyword arguments stand in for this machine in tests."""
    system = system or sys.platform
    not_used = agent_unavailable(env)
    found = backend if backend is not None else choose(env)
    if isinstance(found, Unavailable):
        return {"agent": not_used is None, "locate": False, "watch_and_click": False,
                "reason": without_paths(not_used or found.reason), "stream": None}
    if recognizes is None:
        recognizes = system in ("darwin", "win32") or screen_text.unavailable(system) is None
    if idle is None:
        from .hands_off import desktop_idle

        idle = desktop_idle()
    why = watch_unavailable(env, system, recognizes, idle)
    if stream is False:
        from .screen_stream import offered

        stream = offered(system)
    effect = stream_effect(system, stream) if why is None else None
    reason = not_used or why
    return {"agent": not_used is None, "locate": True, "watch_and_click": why is None,
            "reason": without_paths(reason) if reason else None,
            "stream": without_paths(effect) if effect else None}
