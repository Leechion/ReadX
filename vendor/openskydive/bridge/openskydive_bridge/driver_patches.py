"""Whether the computer-use driver in use has openSkydive's patches (scripts/computer-use-patches) that the
bridge relies on, read from the installed driver's own files, not from the setup's version number.

Without patch 0003 a reset kills the driver's worker only, and what a call's code left running (a thread, another
program) goes on acting with nobody checking; the bridge would rely on it and be wrong, so it says so and runs
nothing instead (review 12-18). ``scripts/setup-agent.sh`` applies the patches.
"""

import importlib.util
import re
from pathlib import Path

from .openjiuwen_shapes import AgentFailed

# Each patch the bridge relies on: a file of the driver's MCP package that only it adds, and the lowest REVISION
# written in that file that the bridge can rely on (an older patch passed a check for the file alone, review 12-18).
# Revision 7 knows the Windows driver's own exit watcher. Earlier cleanup can reset a healthy driver.
REQUIRED = {"0003-end-what-a-call-leaves-running.patch": ("leftover.py", 7)}
_REVISION = re.compile(r"^REVISION = (\d+)$", re.MULTILINE)

_find = importlib.util.find_spec  # where the driver's package is, without importing it (tests stand in for it)

UNPATCHED = ("The computer-use driver installed here lacks openSkydive's patch {names}, or has an older version of "
             "it. The driver needs compatible worker cleanup. Run scripts\\setup-agent.ps1 on Windows, "
             "or scripts/setup-agent.sh on macOS and Linux.")


def missing() -> list[str]:
    """The patches in ``REQUIRED`` the installed driver lacks, or has at an older revision; all of them when its MCP
    package is not found."""
    try:
        spec = _find("computer_use_mcp")
    except (ImportError, ValueError):
        spec = None
    folders = [Path(folder) for folder in (spec.submodule_search_locations or ())] if spec is not None else []
    return [patch for patch, (marker, revision) in REQUIRED.items()
            if not any(_revision(folder / marker) >= revision for folder in folders)]


def _revision(path: Path) -> int:
    """The REVISION written in the patch's file; 0 when the file or the line is not there."""
    try:
        found = _REVISION.search(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError):
        return 0
    return int(found.group(1)) if found else 0


# Patch 0009, which the bridge uses where the driver has it and does without where it does not: the driver keeps what
# the model last saw of each element number and refuses an action on one whose role or name changed since. Its file in
# the driver's engine package (``computer_use``), and the lowest revision the bridge's marks fit.
ELEMENT_BASELINE = ("session/element_baseline.py", 1)
ELEMENT_BASELINE_ENV = {"COMPUTER_USE_ELEMENT_BASELINE": "1"}

# The driver's own switch for its library of saved app methods, which the bridge does not use. Always
# off, whatever the environment the bridge starts in says.
NO_SAVED_METHODS_ENV = {"COMPUTER_USE_EXPERIENCE_DISABLED": "1"}


def offers_element_baseline() -> bool:
    """Whether the installed driver has patch 0009 (read from its files, not by importing it)."""
    try:
        spec = _find("computer_use")
    except (ImportError, ValueError):
        return False
    marker, revision = ELEMENT_BASELINE
    folders = [Path(folder) for folder in (spec.submodule_search_locations or ())] if spec is not None else []
    return any(_revision(folder / marker) >= revision for folder in folders)


def require() -> None:
    """Raise AgentFailed, saying which patch and what to do, when the installed driver lacks one."""
    gone = missing()
    if gone:
        raise AgentFailed(UNPATCHED.format(names=", ".join(gone)))
