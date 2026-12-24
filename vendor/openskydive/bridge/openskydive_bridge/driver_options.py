"""Driver input policy and the options of patches 0002 and 0013 (scripts/computer-use-patches).

Setup and the installers apply the patch, but a Windows development setup made before it does not re-run on its
own (SETUP_VERSION is read by start.sh, on macOS and Linux), and a setup that stops after installing the driver
(an editable install) leaves it unpatched. An unpatched driver refuses the options with a TypeError: nothing is
clicked, and the loop ends with an error nobody can read. So the bridge looks first, and without them clicks
the slow way, saying why once.

It reads the driver's source rather than importing it: ``Computer.click`` must take ``observe`` and
``App.read`` must take ``settle`` (computer_use/client/computer.py, the package the agent itself runs).
"""

import ast
import functools
import importlib.util
import logging
import os
import sys
from pathlib import Path
from typing import Mapping

_LOG = logging.getLogger(__name__)

UNPATCHED = ("The computer-use driver installed here does not have openSkydive's patches "
             "(scripts/computer-use-patches), so watch_and_click clicks without its quick options, more slowly. "
             "Run the setup again (scripts\\setup-agent.ps1 on Windows).")


PLAN_QUICK_CLICKS = "OPENSKYDIVE_PLAN_QUICK_CLICKS"
UNPATCHED_ELEMENT = ("The computer-use driver installed here does not have openSkydive's patch 0013 "
                     "(scripts/computer-use-patches), so run_plan waits half a second after every click. "
                     "Run the setup again (scripts\\setup-agent.ps1).")


def background_input(env: Mapping[str, str] | None = None, system: str | None = None) -> bool:
    """Windows App/Element input only. The app restarts the bridge when this setting changes."""
    settings = os.environ if env is None else env
    return (system or sys.platform) == "win32" and settings.get("OPENSKYDIVE_BACKGROUND_INPUT") == "1"


def plan_quick_clicks(env: Mapping[str, str] | None = None, system: str | None = None) -> bool:
    """Whether the picture after a plan's click that nobody looks at may be taken before the driver's half second is
    over (``PlanRun._quick``): Windows only, where that wait is. On when the driver has patch 0013; 0 turns it off."""
    settings = os.environ if env is None else env
    return ((system or sys.platform) == "win32" and (settings.get(PLAN_QUICK_CLICKS) or "").strip() != "0"
            and element_click_supported())


def _source() -> Path | None:
    spec = importlib.util.find_spec("computer_use")  # the top-level package: nothing is imported
    if spec is None or not spec.submodule_search_locations:
        return None
    path = Path(next(iter(spec.submodule_search_locations))) / "client" / "computer.py"
    return path if path.is_file() else None


def _takes(tree: ast.Module, cls: str, method: str, name: str) -> bool:
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and node.name == cls:
            for item in node.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == method:
                    args = item.args
                    return any(a.arg == name for a in (*args.posonlyargs, *args.args, *args.kwonlyargs))
    return False


def _all_taken(source: Path | None, *options: tuple[str, str, str]) -> bool:
    """Whether the driver source at ``source`` has every (class, method, option)."""
    if source is None:
        return False
    try:
        tree = ast.parse(source.read_text(encoding="utf-8"))
    except (OSError, SyntaxError, ValueError, UnicodeDecodeError):
        return False
    return all(_takes(tree, *option) for option in options)


def takes_options(source: Path | None) -> bool:
    """Whether the driver source at ``source`` has both options of patch 0002."""
    return _all_taken(source, ("Computer", "click", "observe"), ("App", "read", "settle"))


def takes_element_click(source: Path | None) -> bool:
    """Whether the driver source at ``source`` takes ``Element.click(settle=)`` (patch 0013)."""
    return _all_taken(source, ("Element", "click", "settle"))


@functools.cache
def supported() -> bool:
    """Whether the installed driver takes ``click(observe=)`` and ``read(settle=)``; logged once when it does not."""
    try:
        found = takes_options(_source())
    except (ImportError, ValueError):
        found = False
    if not found:
        _LOG.warning(UNPATCHED)
    return found


@functools.cache
def element_click_supported() -> bool:
    """Whether the installed driver has patch 0013; logged once when it does not (asked only on Windows)."""
    try:
        found = takes_element_click(_source())
    except (ImportError, ValueError):
        found = False
    if not found:
        _LOG.warning(UNPATCHED_ELEMENT)
    return found
